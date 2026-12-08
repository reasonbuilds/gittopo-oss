import type { BarrelSymbolResolver } from "./barrel-resolver.js";
import { normalizeTableId } from "./prisma-extractor.js";
import type { ModuleResolver } from "./resolver.js";
import type { ExtractedForeignKey, ExtractedTable, ParsedModule } from "./types.js";

export interface DrizzleExtractionResult {
  tables: ExtractedTable[];
  foreignKeys: ExtractedForeignKey[];
  /** Maps `<schemaFilePath>::<exportedVarName>` -> table node ID */
  symbolToTableId: Map<string, string>;
}

export function extractDrizzleSchemas(
  modules: Map<string, ParsedModule>,
  resolver: ModuleResolver,
  barrelResolver: BarrelSymbolResolver,
): DrizzleExtractionResult {
  const tables: ExtractedTable[] = [];
  const foreignKeys: ExtractedForeignKey[] = [];
  const symbolToTableId = new Map<string, string>();
  const localVarMapByFile = new Map<string, Map<string, string>>();

  // Pass 1: register all Drizzle table definitions
  for (const [filePath, mod] of modules) {
    if (mod.drizzleTables.length === 0) continue;

    const localVars = new Map<string, string>();
    for (const def of mod.drizzleTables) {
      const tableId = normalizeTableId(def.tableName);
      localVars.set(def.varName, tableId);
      if (def.exported) {
        symbolToTableId.set(`${filePath}::${def.varName}`, tableId);
      }

      tables.push({
        id: tableId,
        name: def.tableName,
        source: "drizzle",
        filePath,
        varName: def.varName,
      });
    }
    localVarMapByFile.set(filePath, localVars);
  }

  // Pass 2: resolve `.references(() => targetVar.col)` both within-file and across imported schema files
  for (const [filePath, mod] of modules) {
    if (mod.drizzleTables.length === 0) continue;

    const localVars = localVarMapByFile.get(filePath) ?? new Map<string, string>();
    const importedVarToTableId = new Map<string, string>();

    for (const imp of mod.imports) {
      if (imp.isTypeOnly) continue;
      const resolved = resolver.resolve(filePath, imp.specifier);
      if (resolved.kind !== "internal") continue;

      for (const binding of imp.bindings) {
        if (binding.isType) continue;
        const origin = barrelResolver.resolveSymbolOrigin(resolved.filePath, binding.importedName);
        const targetTableId = symbolToTableId.get(`${origin.filePath}::${origin.symbolName}`);
        if (targetTableId) {
          importedVarToTableId.set(binding.localName, targetTableId);
        }
      }
    }

    for (const def of mod.drizzleTables) {
      const sourceTableId = normalizeTableId(def.tableName);
      for (const ref of def.references) {
        const targetTableId =
          localVars.get(ref.targetVarName) ?? importedVarToTableId.get(ref.targetVarName);
        if (!targetTableId || targetTableId === sourceTableId) continue;

        foreignKeys.push({
          sourceTableId,
          targetTableId,
          symbol: ref.columnName,
          line: ref.line,
        });
      }
    }
  }

  return { tables, foreignKeys, symbolToTableId };
}
