import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { ResolverFactory } from "oxc-resolver";
import { isSupportedCodeFile } from "./scanner.js";
import { extractPackageName, isOutsidePackageSpecifier } from "./sdk-registry.js";
import type { TypeScriptEmitOptions } from "./types.js";

const AUTOMATIC_JSX_MODES = new Set(["react-jsx", "react-jsxdev"]);

export type ResolvedImport =
  | { kind: "internal"; filePath: string }
  | {
      kind: "external";
      packageName: string;
      specifier: string;
      /** The name led to a file of this repository that the run does not read, not to a package. */
      inRepository?: true;
    }
  | { kind: "builtin"; name: string }
  | { kind: "unresolved"; specifier: string };

interface WorkspacePackageEntry {
  name: string;
  dirRel: string;
  entryFileRel: string | null;
}

function toPosixPath(p: string): string {
  return p.split(path.sep).join("/");
}

function findEntryInCodeSet(
  dirRel: string,
  candidates: string[],
  codeFileSet: Set<string>,
): string | null {
  for (const candidate of candidates) {
    const cleaned = candidate.replace(/^\.\//, "");
    const joined = dirRel ? `${dirRel}/${cleaned}` : cleaned;
    if (codeFileSet.has(joined)) {
      return joined;
    }
    // Map dist/*.js or dist/*.d.ts back to src/*.ts / src/*.tsx
    const distMatch = cleaned.match(/^dist\/(.+?)(?:\.d\.ts|\.js|\.mjs|\.cjs)$/);
    if (distMatch?.[1]) {
      for (const ext of [".ts", ".tsx", ".mts", ".js", ".jsx"]) {
        const srcCandidate = dirRel
          ? `${dirRel}/src/${distMatch[1]}${ext}`
          : `src/${distMatch[1]}${ext}`;
        if (codeFileSet.has(srcCandidate)) {
          return srcCandidate;
        }
      }
    }
  }
  return null;
}

function extractExportTargets(exportsField: unknown): string[] {
  const results: string[] = [];
  if (typeof exportsField === "string") {
    results.push(exportsField);
    return results;
  }
  if (!exportsField || typeof exportsField !== "object") {
    return results;
  }

  const obj = exportsField as Record<string, unknown>;
  const rootEntry = obj["."] ?? obj;
  if (typeof rootEntry === "string") {
    results.push(rootEntry);
  } else if (rootEntry && typeof rootEntry === "object") {
    const rec = rootEntry as Record<string, unknown>;
    for (const key of ["source", "import", "default", "types", "require"]) {
      const val = rec[key];
      if (typeof val === "string") {
        results.push(val);
      }
    }
  }
  return results;
}

const TSCONFIG_LOAD_ERROR = /Failed to load tsconfig "([^"]+)"/;

export class ModuleResolver {
  private readonly rootDir: string;
  private readonly codeFileSet: Set<string>;
  private readonly resolver: ResolverFactory;
  /** Finds files by plain lookup, without tsconfig.json, for folders whose tsconfig.json cannot be read. */
  private readonly plainResolver: ResolverFactory;
  private readonly workspacePackages: Map<string, WorkspacePackageEntry>;
  private readonly unreadableTsconfigs = new Set<string>();
  private readonly readableTsconfigDirs = new Set<string>();
  private readonly unreadablePackageJsons = new Set<string>();

  private constructor(
    rootDir: string,
    codeFileSet: Set<string>,
    workspacePackages: Map<string, WorkspacePackageEntry>,
  ) {
    this.rootDir = path.resolve(rootDir);
    this.codeFileSet = codeFileSet;
    this.workspacePackages = workspacePackages;
    const options = {
      extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"],
      extensionAlias: {
        ".js": [".ts", ".tsx", ".js", ".jsx"],
        ".jsx": [".tsx", ".jsx"],
        ".mjs": [".mts", ".mjs"],
        ".cjs": [".cts", ".cjs"],
      },
      conditionNames: ["types", "import", "node", "default"],
      mainFields: ["module", "main"],
      builtinModules: true,
    };
    this.resolver = new ResolverFactory({ ...options, tsconfig: "auto" });
    this.plainResolver = new ResolverFactory(options);
  }

  /** tsconfig.json files that could not be read, relative to the scanned root, in name order. */
  unreadableTsconfigFiles(): string[] {
    return [...this.unreadableTsconfigs].sort();
  }

  /** Takes the settings-file findings from the scan. Later lookups do not stat those folders again. */
  adoptScanFindings(unreadableTsconfigs: string[], readableTsconfigDirs: string[]): void {
    for (const file of unreadableTsconfigs) this.unreadableTsconfigs.add(file);
    for (const dir of readableTsconfigDirs) this.readableTsconfigDirs.add(dir);
  }

  unreadablePackageJsonFiles(): string[] {
    return [...this.unreadablePackageJsons].sort();
  }

  /** The nearest tsconfig.json cannot be opened, so resolution must not depend on it. */
  private nearestTsconfigUnreadable(absFile: string): boolean {
    let dir = path.dirname(absFile);
    while (dir.startsWith(this.rootDir)) {
      const relDir = toPosixPath(path.relative(this.rootDir, dir));
      const relFile = relDir === "" ? "tsconfig.json" : `${relDir}/tsconfig.json`;
      if (this.unreadableTsconfigs.has(relFile)) return true;
      if (this.readableTsconfigDirs.has(relDir === "" ? "." : relDir)) return false;
      if (dir === this.rootDir) break;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return false;
  }

  /** Records the tsconfig.json named in a resolver error, and returns true when there is one. */
  private noteTsconfigError(message: string | undefined): boolean {
    const file = message ? TSCONFIG_LOAD_ERROR.exec(message)?.[1] : undefined;
    if (!file) return false;
    this.unreadableTsconfigs.add(toPosixPath(path.relative(this.rootDir, file)));
    return true;
  }

  static async create(
    rootDir: string,
    codeFiles: string[],
    packageJsonFiles: string[],
  ): Promise<ModuleResolver> {
    const absInput = path.resolve(rootDir);
    const resolvedRoot = await realpath(absInput).catch(() => absInput);
    const codeFileSet = new Set(codeFiles);
    const workspacePackages = new Map<string, WorkspacePackageEntry>();
    const unreadablePackageJsons: string[] = [];

    for (const pkgRel of packageJsonFiles) {
      let raw: string;
      try {
        raw = await readFile(path.join(resolvedRoot, pkgRel), "utf8");
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (
          code === "EACCES" ||
          code === "EPERM" ||
          code === "EIO" ||
          code === "ELOOP" ||
          code === "EISDIR" ||
          code === "ENOTDIR"
        ) {
          unreadablePackageJsons.push(pkgRel);
          continue;
        }
        throw err;
      }
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (typeof parsed.name !== "string" || parsed.name.length === 0) {
          continue;
        }
        const dirRel = toPosixPath(path.dirname(pkgRel)).replace(/^\.$/, "");
        const candidates: string[] = [
          "src/index.ts",
          "src/index.tsx",
          "src/index.js",
          "index.ts",
          "index.tsx",
          "index.js",
          ...extractExportTargets(parsed.exports),
        ];
        if (typeof parsed.module === "string") candidates.push(parsed.module);
        if (typeof parsed.main === "string") candidates.push(parsed.main);

        const entryFileRel = findEntryInCodeSet(dirRel, candidates, codeFileSet);
        workspacePackages.set(parsed.name, {
          name: parsed.name,
          dirRel,
          entryFileRel,
        });
      } catch {
        // Ignore malformed package.json files in fixture/target repos
      }
    }

    const resolver = new ModuleResolver(resolvedRoot, codeFileSet, workspacePackages);
    for (const file of unreadablePackageJsons) resolver.unreadablePackageJsons.add(file);
    return resolver;
  }

  private mapResolvedAbsToRepoFile(absPath: string): string | null {
    const rel = toPosixPath(path.relative(this.rootDir, absPath));
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      return null;
    }
    if (rel.includes("/node_modules/") || rel.startsWith("node_modules/")) {
      return null;
    }
    if (this.codeFileSet.has(rel)) {
      return rel;
    }

    // If oxc-resolver followed a workspace package into its dist/ folder, map back to src/
    const distMatch = rel.match(/^(.*?\/)?dist\/(.+?)(?:\.d\.ts|\.js|\.mjs|\.cjs)$/);
    if (distMatch) {
      const prefix = distMatch[1] ?? "";
      const stem = distMatch[2] ?? "";
      for (const ext of [".ts", ".tsx", ".mts", ".js", ".jsx"]) {
        const srcPath = `${prefix}src/${stem}${ext}`;
        if (this.codeFileSet.has(srcPath)) {
          return srcPath;
        }
      }
    }

    return null;
  }

  private resolveWorkspaceSpecifier(specifier: string): string | null {
    const pkgName = extractPackageName(specifier);
    if (!pkgName) return null;

    const ws = this.workspacePackages.get(pkgName);
    if (!ws) return null;

    if (specifier === pkgName) {
      return ws.entryFileRel;
    }

    const subpath = specifier.slice(pkgName.length + 1);
    const candidates = [
      `src/${subpath}.ts`,
      `src/${subpath}.tsx`,
      `src/${subpath}/index.ts`,
      `src/${subpath}/index.tsx`,
      `${subpath}.ts`,
      `${subpath}.tsx`,
      `${subpath}/index.ts`,
    ];
    return findEntryInCodeSet(ws.dirRel, candidates, this.codeFileSet);
  }

  /** The folder of the workspace package with this name, relative to the root, or undefined. */
  workspacePackageDir(packageName: string): string | undefined {
    return this.workspacePackages.get(packageName)?.dirRel;
  }

  /** The tsconfig.json that applies to the file, relative to the root, or undefined when none does. */
  nearestTsconfig(relPath: string): string | undefined {
    try {
      const found = this.resolver.findTsconfigSync(path.join(this.rootDir, relPath));
      const file = found?.tsconfigFilePaths[0];
      return file ? toPosixPath(path.relative(this.rootDir, file)) : undefined;
    } catch (err) {
      this.noteTsconfigError(err instanceof Error ? err.message : String(err));
      return undefined;
    }
  }

  typeScriptEmitOptions(relPath: string): TypeScriptEmitOptions {
    let options: Record<string, unknown> = {};
    try {
      const found = this.resolver.findTsconfigSync(path.join(this.rootDir, relPath));
      options = (found?.tsconfig.compilerOptions ?? {}) as Record<string, unknown>;
    } catch (err) {
      this.noteTsconfigError(err instanceof Error ? err.message : String(err));
      options = {};
    }
    const importsNotUsedAsValues = String(options.importsNotUsedAsValues ?? "").toLowerCase();
    const keepsValueImports =
      options.verbatimModuleSyntax === true ||
      options.preserveValueImports === true ||
      importsNotUsedAsValues === "preserve" ||
      importsNotUsedAsValues === "error";
    const jsxMode = String(options.jsx ?? "").toLowerCase();
    const jsxFactoryNames = AUTOMATIC_JSX_MODES.has(jsxMode)
      ? []
      : [
          String(options.jsxFactory ?? "React.createElement"),
          String(options.jsxFragmentFactory ?? "React.Fragment"),
        ].map((name) => name.split(".")[0] ?? name);
    return { keepsValueImports, jsxFactoryNames: [...new Set(jsxFactoryNames)] };
  }

  resolve(fromRelPath: string, specifier: string): ResolvedImport {
    if (specifier.startsWith("node:")) {
      return { kind: "builtin", name: specifier };
    }

    // Check internal workspace package mapping first (works even without dist/ or node_modules)
    const workspaceFile = this.resolveWorkspaceSpecifier(specifier);
    if (workspaceFile) {
      return { kind: "internal", filePath: workspaceFile };
    }

    const absFromFile = path.join(this.rootDir, fromRelPath);
    const plain = this.unreadableTsconfigs.size > 0 && this.nearestTsconfigUnreadable(absFromFile);
    let result = plain
      ? this.plainResolver.resolveFileSync(absFromFile, specifier)
      : this.resolver.resolveFileSync(absFromFile, specifier);
    if (!plain && this.noteTsconfigError(result.error)) {
      result = this.plainResolver.resolveFileSync(absFromFile, specifier);
    }

    if (result.builtin) {
      return { kind: "builtin", name: result.builtin.resolved };
    }

    let inRepository = false;
    if (result.path) {
      const repoFile = this.mapResolvedAbsToRepoFile(result.path);
      if (repoFile) {
        return { kind: "internal", filePath: repoFile };
      }
      const rel = toPosixPath(path.relative(this.rootDir, result.path));
      inRepository =
        !rel.startsWith("..") &&
        !path.isAbsolute(rel) &&
        !rel.startsWith("node_modules/") &&
        !rel.includes("/node_modules/");
    }

    const pkgName = extractPackageName(specifier);
    if (pkgName && isOutsidePackageSpecifier(specifier)) {
      return {
        kind: "external",
        packageName: pkgName,
        specifier,
        ...(inRepository ? { inRepository: true as const } : {}),
      };
    }

    return { kind: "unresolved", specifier };
  }

  isGeneratedEntry(
    fromFile: string,
    specifier: string,
    entries: Set<string>,
    target: ResolvedImport,
  ): boolean {
    const matches = (candidate: string) => {
      const rel = toPosixPath(path.relative(this.rootDir, candidate));
      return (
        entries.has(rel) ||
        entries.has(path.posix.join(rel, "index")) ||
        (isSupportedCodeFile(rel) && entries.has(rel.slice(0, -path.posix.extname(rel).length)))
      );
    };
    if (target.kind === "internal") return matches(path.join(this.rootDir, target.filePath));
    const importer = path.join(this.rootDir, fromFile);
    if (specifier.startsWith(".")) return matches(path.resolve(path.dirname(importer), specifier));
    let found: ReturnType<ResolverFactory["findTsconfigSync"]>;
    try {
      found = this.resolver.findTsconfigSync(importer);
    } catch (err) {
      this.noteTsconfigError(err instanceof Error ? err.message : String(err));
      return false;
    }
    const config = found?.tsconfig.compilerOptions;
    if (!config) return false;
    const paths = config.paths ?? {};
    const exact = paths[specifier];
    if (exact) return exact.length === 1 && !!exact[0] && matches(exact[0]);
    const patterns = Object.keys(paths)
      .filter((key) => {
        const star = key.indexOf("*");
        return (
          star >= 0 &&
          specifier.startsWith(key.slice(0, star)) &&
          specifier.endsWith(key.slice(star + 1))
        );
      })
      .sort((a, b) => b.indexOf("*") - a.indexOf("*"));
    const pattern = patterns[0];
    if (!pattern) return !!config.baseUrl && matches(path.resolve(config.baseUrl, specifier));
    const replacements = paths[pattern];
    if (replacements?.length !== 1 || !replacements[0]) return false;
    const star = pattern.indexOf("*");
    return matches(
      replacements[0].replace("*", () =>
        specifier.slice(star, specifier.length - (pattern.length - star - 1)),
      ),
    );
  }
}
