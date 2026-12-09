import type { ModuleResolver } from "./resolver.js";
import type { ParsedModule } from "./types.js";

export interface ResolvedReExport {
  exportedName: string;
  importedName: string;
  targetFile: string;
  isType: boolean;
  line: number;
}

export interface ResolvedStarExport {
  targetFile: string;
  namespaceAlias?: string;
  isType: boolean;
  line: number;
}

export interface ExportIndexEntry {
  filePath: string;
  definedExports: Set<string>;
  reExports: Map<string, ResolvedReExport>;
  starExports: ResolvedStarExport[];
  isPureBarrel: boolean;
}

export interface SymbolOrigin {
  filePath: string;
  symbolName: string;
  resolvedThroughBarrel: boolean;
}

export class BarrelSymbolResolver {
  private readonly index = new Map<string, ExportIndexEntry>();
  /** Files and names where a chain of re-exports was stopped after 25 steps. */
  private readonly stoppedChains = new Set<string>();

  constructor(modules: Map<string, ParsedModule>, resolver: ModuleResolver) {
    // Pass 1: build export & re-export tables for every parsed file
    for (const [filePath, mod] of modules) {
      const definedExports = new Set(mod.definedExports);
      const reExports = new Map<string, ResolvedReExport>();
      const starExports: ResolvedStarExport[] = [];

      for (const re of mod.reExports) {
        const resolved = resolver.resolve(filePath, re.specifier);
        if (resolved.kind === "internal") {
          reExports.set(re.exportedName, {
            exportedName: re.exportedName,
            importedName: re.importedName,
            targetFile: resolved.filePath,
            isType: re.isType,
            line: re.line,
          });
        }
      }

      for (const star of mod.starExports) {
        const resolved = resolver.resolve(filePath, star.specifier);
        if (resolved.kind === "internal") {
          starExports.push({
            targetFile: resolved.filePath,
            ...(star.namespaceAlias ? { namespaceAlias: star.namespaceAlias } : {}),
            isType: star.isType,
            line: star.line,
          });
        }
      }

      const isPureBarrel =
        !mod.hasLocalDeclarations &&
        definedExports.size === 0 &&
        (reExports.size > 0 || starExports.length > 0);

      this.index.set(filePath, {
        filePath,
        definedExports,
        reExports,
        starExports,
        isPureBarrel,
      });
    }
  }

  isPureBarrel(filePath: string): boolean {
    return this.index.get(filePath)?.isPureBarrel ?? false;
  }

  getEntry(filePath: string): ExportIndexEntry | undefined {
    return this.index.get(filePath);
  }

  /** Number of distinct places where a chain of index files was stopped after 25 steps. */
  stoppedChainCount(): number {
    return this.stoppedChains.size;
  }

  /**
   * Pass 2: deterministically trace an imported symbol through any chain of
   * named re-exports (`export { a as b } from './x'`) and star re-exports
   * (`export * from './y'`) to its true defining module.
   */
  resolveSymbolOrigin(
    targetFile: string,
    symbolName: string,
    visited = new Set<string>(),
    depth = 0,
  ): SymbolOrigin {
    const visitKey = `${targetFile}::${symbolName}`;
    if (!visited.has(visitKey) && depth > 25) this.stoppedChains.add(visitKey);
    if (visited.has(visitKey) || depth > 25) {
      return {
        filePath: targetFile,
        symbolName,
        resolvedThroughBarrel: depth > 0,
      };
    }

    const entry = this.index.get(targetFile);
    if (!entry) {
      return {
        filePath: targetFile,
        symbolName,
        resolvedThroughBarrel: depth > 0,
      };
    }

    // 1. Symbol is directly defined in this file
    if (entry.definedExports.has(symbolName)) {
      return {
        filePath: targetFile,
        symbolName,
        resolvedThroughBarrel: depth > 0,
      };
    }

    visited.add(visitKey);

    // 2. Named re-export: `export { importedName as exportedName } from './other'`
    const namedReExport = entry.reExports.get(symbolName);
    if (namedReExport) {
      return this.resolveSymbolOrigin(
        namedReExport.targetFile,
        namedReExport.importedName,
        visited,
        depth + 1,
      );
    }

    // 3. Namespace star re-export: `export * as ns from './other'`
    for (const star of entry.starExports) {
      if (star.namespaceAlias && star.namespaceAlias === symbolName) {
        return {
          filePath: star.targetFile,
          symbolName,
          resolvedThroughBarrel: true,
        };
      }
    }

    // 4. Wildcard star re-export: `export * from './other'` (never forwards `default`)
    if (symbolName !== "default") {
      for (const star of entry.starExports) {
        if (star.namespaceAlias) continue;
        if (this.definesOrReExportsSymbol(star.targetFile, symbolName, new Set(visited), depth)) {
          return this.resolveSymbolOrigin(star.targetFile, symbolName, visited, depth + 1);
        }
      }
    }

    // Fallback: symbol not found via re-export; keep direct edge to targetFile
    return {
      filePath: targetFile,
      symbolName,
      resolvedThroughBarrel: depth > 0,
    };
  }

  private definesOrReExportsSymbol(
    filePath: string,
    symbolName: string,
    visited: Set<string>,
    depth: number,
  ): boolean {
    const key = `${filePath}::${symbolName}`;
    if (!visited.has(key) && depth > 25) this.stoppedChains.add(key);
    if (visited.has(key) || depth > 25) return false;
    visited.add(key);

    const entry = this.index.get(filePath);
    if (!entry) return false;

    if (entry.definedExports.has(symbolName)) return true;

    const named = entry.reExports.get(symbolName);
    if (named) {
      return this.definesOrReExportsSymbol(
        named.targetFile,
        named.importedName,
        visited,
        depth + 1,
      );
    }

    for (const star of entry.starExports) {
      if (star.namespaceAlias) {
        if (star.namespaceAlias === symbolName) return true;
        continue;
      }
      if (this.definesOrReExportsSymbol(star.targetFile, symbolName, visited, depth + 1)) {
        return true;
      }
    }

    return false;
  }
}
