import { access, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import {
  type EdgeConfidence,
  type EdgeKind,
  GRAPH_IR_SCHEMA_VERSION,
  type GraphEdge,
  type GraphIR,
  type GraphNode,
  type RunCoverage,
  applyUtilityScoring,
  canonicalizeGraphIR,
  isNodeModuleWithoutBrowserBuild,
  isServerClientUse,
  parseGraphIR,
  serverClientExports,
} from "@gittopo/graph-ir";
import manifest from "../package.json" with { type: "json" };
import { BarrelSymbolResolver } from "./barrel-resolver.js";
import { buildDomains, classifyCodeFile, matchApiRouteUrl } from "./classifier.js";
import {
  DatabaseOrigins,
  isDrizzleClient,
  isDrizzleQuery,
  isDrizzleRelationalRoot,
  isPrismaClient,
} from "./database-client.js";
import { extractDrizzleSchemas } from "./drizzle-extractor.js";
import { extractModuleInfo, tableDialect } from "./oxc-extractor.js";
import { extractPrismaSchemas } from "./prisma-extractor.js";
import { redactGraphIR } from "./redactor.js";
import { ModuleResolver } from "./resolver.js";
import { BABEL_CONFIG_FILES, scanRepositoryFiles } from "./scanner.js";
import { matchExternalSdk } from "./sdk-registry.js";
import { extractSqlSchemas } from "./sql-extractor.js";
import type {
  AnalyzeRepositoryOptions,
  DatabaseRef,
  ExtractedForeignKey,
  ExtractedTable,
  ParsedImport,
  ParsedModule,
} from "./types.js";

export const ANALYZER_VERSION = manifest.version;

function leadingVersion(segment: string): bigint | undefined {
  const match = /^(\d+)/.exec(segment);
  return match?.[1] ? BigInt(match[1]) : undefined;
}

/** Version order within a path. Equal-width timestamps keep path order. Unnumbered names stay in path order. */
function compareSqlMigrationOrder(a: string, b: string): number {
  const left = a.split("/");
  const right = b.split("/");
  const count = Math.max(left.length, right.length);
  for (let i = 0; i < count; i += 1) {
    const x = left[i] ?? "";
    const y = right[i] ?? "";
    const xn = leadingVersion(x);
    const yn = leadingVersion(y);
    if (xn !== undefined && yn !== undefined && xn !== yn) return xn < yn ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

const LIVE_SECRET_GUARD =
  /\b(?:sk_live_|rk_live_|gh[pousr]_|github_pat_|AIza[0-9A-Za-z_-]{20}|AKIA[0-9A-Z]{16})|-----BEGIN [A-Z ]*PRIVATE KEY-----/;

/** Hide a key-shaped name. The link that carried the name stays. */
function maskSecretDisplayName(symbol: string): string {
  const masked = symbol.replace(
    /(?:\b(?:sk_live_|rk_live_|gh[pousr]_|github_pat_|AIza[0-9A-Za-z_-]{20}|AKIA[0-9A-Z]{16})[A-Za-z0-9_+/=-]*)|-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
    "[redacted]",
  );
  const cleaned = masked.trim();
  return cleaned.length > 0 ? cleaned : "[redacted]";
}

function directoryOf(filePath: string): string {
  const slash = filePath.lastIndexOf("/");
  return slash === -1 ? "" : filePath.slice(0, slash);
}

function nearestBasePath(
  routeFile: string,
  configs: ReadonlyMap<string, string>,
): string | undefined {
  let dir = directoryOf(routeFile);
  for (;;) {
    const found = configs.get(dir);
    if (found !== undefined) return found;
    if (dir === "") return undefined;
    const slash = dir.lastIndexOf("/");
    dir = slash === -1 ? "" : dir.slice(0, slash);
  }
}

function withBasePath(basePath: string | undefined, pattern: string): string {
  if (!basePath) return pattern;
  const rest = pattern === "/" ? "" : pattern;
  return `${basePath}${rest}`;
}

/** Project directory of a root `app/layout` file, or null when the layout is nested. */
function rootLayoutProject(layoutFile: string): string | null {
  const src = layoutFile.match(/^(?:(.+)\/)?src\/app\/layout\.(?:t|j)sx?$/i);
  if (src) return src[1] ?? "";
  const root = layoutFile.match(/^(?:(.+)\/)?app\/layout\.(?:t|j)sx?$/i);
  if (root) return root[1] ?? "";
  return null;
}

function routeCoveredByLayout(routeFile: string, layoutFile: string): boolean {
  const project = rootLayoutProject(layoutFile);
  if (project !== null) {
    if (project === "") {
      return !routeFile.startsWith("apps/") && !routeFile.startsWith("packages/");
    }
    return routeFile === project || routeFile.startsWith(`${project}/`);
  }
  const dir = directoryOf(layoutFile);
  const routeDir = directoryOf(routeFile);
  return routeDir === dir || routeDir.startsWith(`${dir}/`);
}

function routeClaimsHost(
  routeFile: string,
  host: string,
  layouts: ReadonlyArray<{ filePath: string; hosts: ReadonlySet<string> }>,
): boolean {
  for (const layout of layouts) {
    if (!routeCoveredByLayout(routeFile, layout.filePath)) continue;
    if (layout.hosts.has(host)) return true;
  }
  return false;
}

interface EdgeAccumulator {
  source: string;
  target: string;
  kind: EdgeKind;
  confidence: EdgeConfidence;
  symbols: Set<string>;
  line?: number;
  typeOnly: boolean;
}

function addEdge(
  edges: Map<string, EdgeAccumulator>,
  params: {
    source: string;
    target: string;
    kind: EdgeKind;
    confidence: EdgeConfidence;
    symbol: string;
    line?: number;
    typeOnly?: boolean;
  },
): void {
  if (params.source === params.target) return;
  const rawSymbol = params.symbol.trim();
  if (!rawSymbol) return;
  const cleanSymbol = maskSecretDisplayName(rawSymbol);

  const id = `${params.source}->${params.target}:${params.kind}`;
  const existing = edges.get(id);
  if (existing) {
    existing.symbols.add(cleanSymbol);
    existing.typeOnly = existing.typeOnly && params.typeOnly === true;
    if (params.kind === "db_query" && params.confidence === "inferred") {
      existing.confidence = "inferred";
    } else if (params.kind !== "db_query" && params.confidence === "deterministic") {
      existing.confidence = "deterministic";
    }
    if (params.line !== undefined && (existing.line === undefined || params.line < existing.line)) {
      existing.line = params.line;
    }
  } else {
    edges.set(id, {
      source: params.source,
      target: params.target,
      kind: params.kind,
      confidence: params.confidence,
      symbols: new Set([cleanSymbol]),
      ...(params.line !== undefined ? { line: params.line } : {}),
      typeOnly: params.typeOnly === true,
    });
  }
}

/** True when the import keeps code at run time: it is not declared or used only as a type. */
function isRuntimeImport(imp: ParsedImport): boolean {
  if (imp.isTypeOnly) return false;
  if (imp.isSideEffect) return true;
  if (imp.isNamespace && imp.namespaceUsedOnlyAsType !== true) return true;
  return imp.bindings.some((b) => !b.isType && b.usedOnlyAsType !== true);
}

/** Server client exports (such as PrismaClient) read from a default or namespace import. */
function serverClientMembers(sdkId: string, members: string[] | undefined): string[] {
  const exports = serverClientExports(sdkId);
  if (!exports || !members) return [];
  return members.filter((m) => exports.includes(m));
}

/**
 * True when a folder above the analyzed root, up to the repository root (the first folder that
 * holds `.git`, or the file system root when there is none), has a Babel config. A Next.js app
 * there would build the analyzed files with Babel.
 */
async function babelConfigAboveRoot(rootDir: string): Promise<boolean> {
  const exists = (file: string) =>
    access(file).then(
      () => true,
      () => false,
    );
  let dir = rootDir;
  while (true) {
    const parent = path.dirname(dir);
    if (await exists(path.join(dir, ".git"))) return false;
    if (parent === dir) return false;
    dir = parent;
    const hits = await Promise.all(BABEL_CONFIG_FILES.map((name) => exists(path.join(dir, name))));
    if (hits.some(Boolean)) return true;
  }
}

function buildEnvSummary(envKeys: string[]): string | undefined {
  const safeKeys = envKeys.filter((k) => k.length > 0 && !LIVE_SECRET_GUARD.test(k));
  if (safeKeys.length === 0) return undefined;
  const prefix = "Env keys: ";
  const joined = `${prefix}${safeKeys.join(", ")}`;
  return joined.length <= 400 ? joined : `${joined.slice(0, 397)}...`;
}

export async function analyzeRepository(options: AnalyzeRepositoryOptions): Promise<GraphIR> {
  return (await analyzeRepositoryWithCoverage(options)).ir;
}

export async function analyzeRepositoryWithCoverage(
  options: AnalyzeRepositoryOptions,
): Promise<{ ir: GraphIR; droppedCodeFiles: number; coverage: RunCoverage }> {
  const resolvedInput = path.resolve(options.rootDir);
  const rootDir = await realpath(resolvedInput).catch(() => resolvedInput);
  const scanned = await scanRepositoryFiles(rootDir, options.maxFiles);

  const moduleResolver = await ModuleResolver.create(
    rootDir,
    scanned.codeFiles,
    scanned.packageJsonFiles,
  );
  moduleResolver.adoptScanFindings(scanned.unreadableTsconfigs, scanned.readableTsconfigDirs);
  const unreadableFiles: string[] = [];

  // Step 1: Parse all TS/JS code files via Oxc
  const modules = new Map<string, ParsedModule>();
  const usesBabel = scanned.babelConfigFiles.length > 0 || (await babelConfigAboveRoot(rootDir));
  const readSource = async (relPath: string): Promise<string | undefined> => {
    try {
      return await readFile(path.join(rootDir, relPath), "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (
        code === "EACCES" ||
        code === "EPERM" ||
        code === "EISDIR" ||
        code === "ELOOP" ||
        code === "ENOTDIR" ||
        code === "ENOENT" ||
        code === "EIO"
      ) {
        unreadableFiles.push(relPath);
        return undefined;
      }
      throw err;
    }
  };
  const parseFile = async (relPath: string, resolveDialect = tableDialect) => {
    const sourceText = await readSource(relPath);
    if (sourceText === undefined) return undefined;
    return extractModuleInfo(
      relPath,
      sourceText,
      moduleResolver.typeScriptEmitOptions(relPath),
      { typeofWindow: !usesBabel, nextRuntime: !usesBabel },
      resolveDialect,
    );
  };
  for (const relPath of scanned.codeFiles) {
    const parsed = await parseFile(relPath);
    if (parsed) modules.set(relPath, parsed);
  }

  // Step 2: Parse Prisma schemas and SQL migrations
  const allTables = new Map<string, ExtractedTable>();
  const allForeignKeys: ExtractedForeignKey[] = [];
  const prismaDelegateToTableId = new Map<string, string | null>();
  const generatedEntries = new Set<string>();

  const prismaSources = [];
  for (const prismaRel of scanned.prismaFiles) {
    const content = await readSource(prismaRel);
    if (content === undefined) continue;
    prismaSources.push({ filePath: prismaRel, sourceText: content });
  }
  const prismaResult = extractPrismaSchemas(prismaSources);
  for (const entry of prismaResult.clientEntries) generatedEntries.add(entry);
  for (const table of prismaResult.tables) {
    if (table.modelName) {
      const delegate = table.modelName.charAt(0).toLowerCase() + table.modelName.slice(1);
      const previous = prismaDelegateToTableId.get(delegate);
      prismaDelegateToTableId.set(
        delegate,
        previous === undefined || previous === table.id ? table.id : null,
      );
    }
    if (!allTables.has(table.id)) {
      allTables.set(table.id, table);
    }
  }
  allForeignKeys.push(...prismaResult.foreignKeys);

  // Step 3: 2-pass barrel symbol resolver over the oxc-resolver + workspace map
  const barrelResolver = new BarrelSymbolResolver(modules, moduleResolver);

  // Run-time re-exports from external packages, such as `export { PrismaClient } from "@prisma/client"`
  const externalReExports = new Map<string, Map<string, string[]>>();
  const externalStarExports = new Map<string, Array<{ specifier: string; alias?: string }>>();
  for (const [filePath, mod] of modules) {
    for (const re of mod.reExports) {
      if (re.isType || moduleResolver.resolve(filePath, re.specifier).kind !== "external") continue;
      const exportsOwnImport = mod.imports.some(
        (imp) =>
          imp.specifier === re.specifier &&
          imp.bindings.some((b) => b.importedName === re.importedName),
      );
      if (exportsOwnImport) continue;
      const named = externalReExports.get(filePath) ?? new Map<string, string[]>();
      named.set(re.exportedName, [re.specifier, re.importedName]);
      externalReExports.set(filePath, named);
    }
    for (const star of mod.starExports) {
      if (star.isType || moduleResolver.resolve(filePath, star.specifier).kind !== "external")
        continue;
      const stars = externalStarExports.get(filePath) ?? [];
      stars.push({
        specifier: star.specifier,
        ...(star.namespaceAlias ? { alias: star.namespaceAlias } : {}),
      });
      externalStarExports.set(filePath, stars);
    }
  }

  /**
   * The external package export that a local file passes on under `name`: a named or default
   * re-export, `export * as name`, or `export *`, also through local re-export files of any
   * length. `importedName` is "*" for a whole-package namespace; `viaFile` is the file that
   * re-exports the package.
   */
  type ReExportedPackageExport = {
    sdk: { id: string; label: string };
    importedName: string;
    viaFile: string;
  };
  const findReExportedPackageExport = (
    filePath: string,
    name: string,
    visited = new Set<string>(),
  ): ReExportedPackageExport[] => {
    const key = `${filePath}::${name}`;
    if (visited.has(key)) return [];
    visited.add(key);
    const named = externalReExports.get(filePath)?.get(name);
    if (named) {
      const [specifier, importedName] = named;
      const sdk = specifier ? matchExternalSdk(specifier) : undefined;
      return sdk && importedName ? [{ sdk, importedName, viaFile: filePath }] : [];
    }
    const mod = modules.get(filePath);
    const localReExport = mod?.reExports.find((re) => re.exportedName === name && !re.isType);
    if (localReExport) {
      const target = moduleResolver.resolve(filePath, localReExport.specifier);
      return target.kind === "internal"
        ? findReExportedPackageExport(target.filePath, localReExport.importedName, visited)
        : [];
    }
    const found: ReExportedPackageExport[] = [];
    for (const star of externalStarExports.get(filePath) ?? []) {
      if (star.alias !== undefined ? star.alias !== name : name === "default") continue;
      const sdk = matchExternalSdk(star.specifier);
      if (sdk)
        found.push({ sdk, importedName: star.alias !== undefined ? "*" : name, viaFile: filePath });
    }
    if (name !== "default") {
      for (const star of barrelResolver.getEntry(filePath)?.starExports ?? []) {
        if (star.isType || star.namespaceAlias) continue;
        found.push(...findReExportedPackageExport(star.targetFile, name, visited));
      }
    }
    return found;
  };

  // Step 4: Extract Drizzle schemas (resolved across imports & barrels)
  const factories = new DatabaseOrigins(modules, moduleResolver, generatedEntries);
  for (const [file, mod] of modules) {
    const resolveDialect = (ref: DatabaseRef | undefined) => {
      const origin = ref && factories.resolve(file, ref);
      if (origin?.kind === "package") return tableDialect({ ...origin, specifier: origin.source });
    };
    if (mod.schemaFactoryRefs.some((ref) => resolveDialect(ref) !== tableDialect(ref))) {
      const parsed = await parseFile(file, resolveDialect);
      if (parsed) modules.set(file, parsed);
    }
  }
  const drizzleResult = extractDrizzleSchemas(modules, moduleResolver, barrelResolver);
  for (const table of drizzleResult.tables) {
    if (!allTables.has(table.id)) {
      allTables.set(table.id, table);
    }
  }
  allForeignKeys.push(...drizzleResult.foreignKeys);

  // Step 5: Extract Raw SQL schemas & FKs
  const sqlSources = [];
  for (const sqlRel of scanned.sqlFiles) {
    const content = await readSource(sqlRel);
    if (content === undefined) continue;
    sqlSources.push({ filePath: sqlRel, sourceText: content });
  }
  // A leading number is the migration version, applied in numeric order, not dictionary order.
  // golang-migrate: https://github.com/golang-migrate/migrate/blob/master/MIGRATIONS.md
  // dbmate records "all leading numeric characters" as the version: https://github.com/amacneil/dbmate#creating-migrations
  sqlSources.sort((a, b) => compareSqlMigrationOrder(a.filePath, b.filePath));
  const sqlResult = extractSqlSchemas(sqlSources);
  for (const table of sqlResult.tables) {
    if (!allTables.has(table.id)) {
      allTables.set(table.id, table);
    }
  }
  allForeignKeys.push(...sqlResult.foreignKeys);

  // Step 6: Classify all code files into GraphNodes + build Next.js API route URL table
  const nodeMap = new Map<string, GraphNode>();
  const apiRoutes: Array<{ nodeId: string; pattern: string; filePath: string }> = [];
  const serverActionFileSet = new Set<string>();

  for (const [filePath, mod] of modules) {
    const isPureBarrel = barrelResolver.isPureBarrel(filePath);
    const classification = classifyCodeFile(mod, isPureBarrel);
    const nodeId = `file:${filePath}`;
    const envSummary = buildEnvSummary(mod.envKeys);
    const hasServerOnlyMark =
      mod.imports.some(
        (imp) =>
          (imp.specifier === "server-only" && imp.isSideEffect) ||
          (isNodeModuleWithoutBrowserBuild(imp.specifier) &&
            isRuntimeImport(imp) &&
            !imp.droppedFromBrowserBuild),
      ) ||
      mod.dynamicImports.some(
        (dyn) => !dyn.droppedFromBrowserBuild && isNodeModuleWithoutBrowserBuild(dyn.specifier),
      ) ||
      [...mod.reExports, ...mod.starExports].some(
        (re) => !re.isType && isNodeModuleWithoutBrowserBuild(re.specifier),
      );

    if (classification.kind === "server_action") {
      serverActionFileSet.add(filePath);
    }

    if (classification.kind === "api_route" && classification.apiRoutePattern) {
      apiRoutes.push({
        nodeId,
        pattern: classification.apiRoutePattern,
        filePath,
      });
    }

    const exportedSymbols = [
      ...new Set(
        mod.allExportedSymbols.filter((s) => s.length > 0).map((s) => maskSecretDisplayName(s)),
      ),
    ].sort();

    const node: GraphNode = {
      id: nodeId,
      label: classification.label,
      kind: classification.kind,
      lane: classification.lane,
      filePath,
      domainId: classification.domainId,
      appId: classification.appId,
      exportedSymbols,
      loc: mod.loc,
      ...(mod.directive ? { directive: mod.directive } : {}),
      ...(classification.kind === "api_route" && mod.httpMethods.length > 0
        ? { httpMethods: mod.httpMethods }
        : {}),
      ...(classification.isUtility ? { isUtility: true } : {}),
      ...(hasServerOnlyMark ? { serverOnly: true } : {}),
      ...(envSummary ? { summary: envSummary } : {}),
    };

    nodeMap.set(nodeId, node);
  }

  // Step 7: Emit db_table nodes & fk_relation edges
  const edges = new Map<string, EdgeAccumulator>();
  const unmatchedPackages = new Set<string>();

  for (const table of allTables.values()) {
    nodeMap.set(table.id, {
      id: table.id,
      label: table.name,
      kind: "db_table",
      lane: "data",
      filePath: table.filePath,
      exportedSymbols: [],
    });
  }

  for (const fk of allForeignKeys) {
    if (!nodeMap.has(fk.sourceTableId) || !nodeMap.has(fk.targetTableId)) {
      continue;
    }
    addEdge(edges, {
      source: fk.sourceTableId,
      target: fk.targetTableId,
      kind: "fk_relation",
      confidence: "deterministic",
      symbol: fk.symbol,
      ...(fk.line !== undefined ? { line: fk.line } : {}),
    });
  }

  // Helper to ensure an External SDK node exists
  const ensureExternalSdkNode = (sdk: { id: string; label: string }) => {
    if (!nodeMap.has(sdk.id)) {
      nodeMap.set(sdk.id, {
        id: sdk.id,
        label: sdk.label,
        kind: "external_sdk",
        lane: "external",
        exportedSymbols: [],
      });
    }
  };

  const basePaths = new Map<string, string>();
  const layoutHosts: { filePath: string; hosts: ReadonlySet<string> }[] = [];
  for (const [configPath, configMod] of modules) {
    if (configMod.hasNextConfig) {
      basePaths.set(directoryOf(configPath), configMod.configuredBasePath ?? "");
    }
    if (configMod.originHosts && configMod.originHosts.length > 0) {
      layoutHosts.push({ filePath: configPath, hosts: new Set(configMod.originHosts) });
    }
  }

  // Step 8: Emit file -> file (with 2-pass barrel bypass!), file -> server_action,
  // file -> api_route (fetch), file -> db_table (Prisma & Drizzle), and file -> external_sdk edges
  const databaseOrigins = new DatabaseOrigins(modules, moduleResolver, generatedEntries);
  databaseOrigins.connectImportedCalls();
  let unlinkedDatabaseCalls = 0;
  // Links that import only types. They are added after every run-time link, so they never change one.
  const typeLinks: Array<{ source: string; target: string; symbol: string; line: number }> = [];
  for (const [filePath, mod] of modules) {
    const sourceNodeId = `file:${filePath}`;
    const possible = new Set<number>();
    const linked = new Set<number>();
    for (const call of mod.rawDatabaseCalls) {
      if (
        databaseOrigins.resolve(
          filePath,
          call.client,
          call.library === "prisma" ? isPrismaClient : isDrizzleClient,
        )
      )
        possible.add(call.start);
    }
    for (const call of mod.prismaCalls) {
      const receiver = call.client ?? mod.parameterReceivers.get(call.start);
      let origin =
        receiver &&
        databaseOrigins.resolve(
          filePath,
          receiver,
          (candidate) => isPrismaClient(candidate) || isDrizzleRelationalRoot(candidate),
        );
      let model = call.modelDelegate;
      if (call.delegate) {
        const delegate = databaseOrigins.resolve(filePath, call.delegate, (candidate) => {
          const base = { ...candidate, steps: candidate.steps.slice(0, -1) };
          return isPrismaClient(base) || isDrizzleRelationalRoot(base);
        });
        const member = delegate?.steps.at(-1);
        if (!delegate || !member?.startsWith(".")) continue;
        origin = { ...delegate, steps: delegate.steps.slice(0, -1) };
        model = member.slice(1);
      }
      const client = isPrismaClient(origin);
      const relational = origin !== undefined && isDrizzleRelationalRoot(origin);
      const relationalTables =
        origin && relational ? databaseOrigins.relationalTables(origin, model) : [];
      const table = client ? prismaDelegateToTableId.get(model) : undefined;
      if (client || relational || prismaDelegateToTableId.has(model)) possible.add(call.start);
      if (table) {
        const symbol = call.operation ? `${model}.${call.operation}` : model;
        linked.add(call.start);
        addEdge(edges, {
          source: sourceNodeId,
          target: table,
          kind: "db_query",
          confidence: origin?.conditional ? "inferred" : "deterministic",
          symbol,
          line: call.line,
        });
      }
      for (const relationalTable of relationalTables) {
        const symbol = call.operation ? `${model}.${call.operation}` : model;
        linked.add(call.start);
        addEdge(edges, {
          source: sourceNodeId,
          target: relationalTable.source,
          kind: "db_query",
          confidence:
            origin?.conditional || relationalTable.conditional ? "inferred" : "deterministic",
          symbol,
          line: call.line,
        });
      }
    }
    for (const call of mod.drizzleCalls) {
      const receiver =
        call.receiver &&
        databaseOrigins.resolve(filePath, call.receiver, (candidate) =>
          isDrizzleQuery(candidate, call.operation),
        );
      const table = call.table && databaseOrigins.resolve(filePath, call.table);
      const query = isDrizzleQuery(receiver, call.operation);
      if (query || table?.kind === "table") possible.add(call.start);
      if (query && table?.kind === "table" && !table.steps.length) {
        linked.add(call.start);
        addEdge(edges, {
          source: sourceNodeId,
          target: table.source,
          kind: "db_query",
          confidence: receiver?.conditional || table.conditional ? "inferred" : "deterministic",
          symbol: table.name,
          line: call.line,
        });
      }
    }
    unlinkedDatabaseCalls += possible.size - linked.size;

    /**
     * A run-time use of a server client export taken through a local re-export file, such as
     * `new PrismaClient()` where PrismaClient comes from `export * from "@prisma/client"`.
     */
    const addServerClientUseThroughReExport = (
      source: string,
      linkedFile: string,
      originFile: string,
      originName: string,
      localName: string,
      accessedMembers: string[] | undefined,
      line: number,
    ) => {
      for (const { sdk, importedName, viaFile } of findReExportedPackageExport(
        originFile,
        originName,
      )) {
        // The client's link to a file that re-exports such a package is already a leak of that file.
        if (viaFile === linkedFile && serverClientExports(sdk.id) === undefined) continue;
        const base = importedName === "default" || importedName === "*" ? localName : importedName;
        const symbols = [base, ...serverClientMembers(sdk.id, accessedMembers)];
        if (!isServerClientUse(sdk.id, symbols)) continue;
        ensureExternalSdkNode(sdk);
        for (const symbol of symbols) {
          addEdge(edges, {
            source,
            target: sdk.id,
            kind: "sdk_call",
            confidence: "deterministic",
            symbol,
            line,
            typeOnly: false,
          });
        }
      }
    };

    // 8a. Static imports (2-pass symbol-level barrel bypass; type-only imports become type links)
    for (const imp of mod.imports) {
      const typeBindings = imp.isTypeOnly ? imp.bindings : imp.bindings.filter((b) => b.isType);
      if (typeBindings.length > 0 || (imp.isTypeOnly && imp.isNamespace)) {
        const resolved = moduleResolver.resolve(filePath, imp.specifier);
        if (resolved.kind === "internal") {
          if (imp.isTypeOnly && imp.isNamespace) {
            typeLinks.push({
              source: sourceNodeId,
              target: resolved.filePath,
              symbol: imp.namespaceLocalName ?? "*",
              line: imp.line,
            });
          }
          for (const binding of typeBindings) {
            const origin = barrelResolver.resolveSymbolOrigin(
              resolved.filePath,
              binding.importedName,
            );
            typeLinks.push({
              source: sourceNodeId,
              target: origin.filePath,
              symbol: binding.importedName === "default" ? binding.localName : binding.importedName,
              line: imp.line,
            });
          }
        }
      }
      if (imp.isTypeOnly) {
        continue;
      }

      const runtimeBindings = imp.bindings.filter((b) => !b.isType);
      const hasRuntimeNamespaceOrSideEffect = imp.isNamespace || imp.isSideEffect;
      if (!hasRuntimeNamespaceOrSideEffect && runtimeBindings.length === 0) {
        continue;
      }

      const resolved = moduleResolver.resolve(filePath, imp.specifier);

      if (resolved.kind === "internal") {
        // Namespace or side-effect import points directly to resolved file
        if (hasRuntimeNamespaceOrSideEffect) {
          const targetNodeId = `file:${resolved.filePath}`;
          if (nodeMap.has(targetNodeId)) {
            const edgeKind: EdgeKind = serverActionFileSet.has(resolved.filePath)
              ? "server_action_call"
              : "import";
            addEdge(edges, {
              source: sourceNodeId,
              target: targetNodeId,
              kind: edgeKind,
              confidence: "deterministic",
              symbol: imp.namespaceLocalName ?? "*",
              line: imp.line,
              typeOnly: imp.namespaceUsedOnlyAsType === true,
            });
          }
        }

        if (imp.isNamespace && imp.namespaceUsedOnlyAsType !== true) {
          for (const member of imp.namespaceAccessedMembers ?? []) {
            const origin = barrelResolver.resolveSymbolOrigin(resolved.filePath, member);
            addServerClientUseThroughReExport(
              sourceNodeId,
              resolved.filePath,
              origin.filePath,
              origin.symbolName,
              member,
              undefined,
              imp.line,
            );
          }
        }

        // Individual runtime bindings resolve through barrels to their true defining module!
        for (const binding of runtimeBindings) {
          const origin = barrelResolver.resolveSymbolOrigin(
            resolved.filePath,
            binding.importedName,
          );
          const targetNodeId = `file:${origin.filePath}`;

          if (nodeMap.has(targetNodeId)) {
            const edgeKind: EdgeKind = serverActionFileSet.has(origin.filePath)
              ? "server_action_call"
              : "import";
            addEdge(edges, {
              source: sourceNodeId,
              target: targetNodeId,
              kind: edgeKind,
              confidence: "deterministic",
              symbol: binding.importedName === "default" ? binding.localName : binding.importedName,
              line: imp.line,
              typeOnly: binding.usedOnlyAsType === true,
            });
          }

          if (binding.usedOnlyAsType !== true) {
            addServerClientUseThroughReExport(
              sourceNodeId,
              origin.filePath,
              origin.filePath,
              origin.symbolName,
              binding.localName,
              binding.accessedMembers,
              imp.line,
            );
          }
        }
      } else if (resolved.kind === "external") {
        const sdk = matchExternalSdk(imp.specifier);
        if (sdk) {
          const symbols =
            runtimeBindings.length > 0
              ? runtimeBindings.flatMap((b) => [
                  {
                    name: b.importedName === "default" ? b.localName : b.importedName,
                    typeOnly: b.usedOnlyAsType === true,
                  },
                  ...serverClientMembers(sdk.id, b.accessedMembers).map((name) => ({
                    name,
                    typeOnly: b.usedOnlyAsType === true,
                  })),
                ])
              : [
                  {
                    name: imp.namespaceLocalName ?? resolved.packageName,
                    typeOnly: imp.namespaceUsedOnlyAsType === true,
                  },
                  ...serverClientMembers(sdk.id, imp.namespaceAccessedMembers).map((name) => ({
                    name,
                    typeOnly: imp.namespaceUsedOnlyAsType === true,
                  })),
                ];

          ensureExternalSdkNode(sdk);

          for (const sym of symbols) {
            addEdge(edges, {
              source: sourceNodeId,
              target: sdk.id,
              kind: "sdk_call",
              confidence: "deterministic",
              symbol: sym.name,
              line: imp.line,
              typeOnly: sym.typeOnly,
            });
          }
        } else if (!resolved.inRepository && isRuntimeImport(imp)) {
          unmatchedPackages.add(resolved.packageName);
        }
      }
    }

    // 8a'. Run-time re-exports of a package whose every run-time use is server code (such as
    // `export { Pool } from "pg"` or `export * from "pg"`): loading this file loads the package.
    // Packages with browser-safe exports (Prisma, Drizzle, Kysely) are judged by the names a
    // client takes through the re-export instead.
    for (const re of [
      ...mod.reExports.map((r) => ({ ...r, symbol: r.importedName })),
      ...mod.starExports.map((r) => ({ ...r, symbol: "*" })),
    ]) {
      if (re.isType) continue;
      const resolved = moduleResolver.resolve(filePath, re.specifier);
      if (resolved.kind !== "external") continue;
      const sdk = matchExternalSdk(re.specifier);
      if (!sdk && !resolved.inRepository) unmatchedPackages.add(resolved.packageName);
      if (!sdk || serverClientExports(sdk.id) !== undefined || !isServerClientUse(sdk.id, []))
        continue;
      ensureExternalSdkNode(sdk);
      addEdge(edges, {
        source: sourceNodeId,
        target: sdk.id,
        kind: "sdk_call",
        confidence: "deterministic",
        symbol: re.symbol,
        line: re.line,
        typeOnly: false,
      });
    }

    // 8b. Dynamic imports
    for (const dyn of mod.dynamicImports) {
      const resolved = moduleResolver.resolve(filePath, dyn.specifier);
      if (resolved.kind === "internal") {
        const targetNodeId = `file:${resolved.filePath}`;
        if (nodeMap.has(targetNodeId)) {
          addEdge(edges, {
            source: sourceNodeId,
            target: targetNodeId,
            kind: serverActionFileSet.has(resolved.filePath) ? "server_action_call" : "import",
            confidence: "deterministic",
            symbol: "import()",
            line: dyn.line,
          });
        }
      } else if (resolved.kind === "external") {
        const sdk = matchExternalSdk(dyn.specifier);
        if (sdk) {
          ensureExternalSdkNode(sdk);
          addEdge(edges, {
            source: sourceNodeId,
            target: sdk.id,
            kind: "sdk_call",
            confidence: "deterministic",
            symbol: resolved.packageName,
            line: dyn.line,
          });
        } else if (!resolved.inRepository) {
          unmatchedPackages.add(resolved.packageName);
        }
      }
    }

    // 8c. Re-exports on non-pure-barrel files (pure barrels stay bypassed so they don't cause star-hubs;
    // non-pure modules re-exporting from another file still carry their explicit dependency)
    if (!barrelResolver.isPureBarrel(filePath)) {
      const barrelEntry = barrelResolver.getEntry(filePath);
      if (barrelEntry) {
        for (const re of barrelEntry.reExports.values()) {
          const origin = barrelResolver.resolveSymbolOrigin(re.targetFile, re.importedName);
          if (re.isType) {
            typeLinks.push({
              source: sourceNodeId,
              target: origin.filePath,
              symbol: re.exportedName,
              line: re.line,
            });
            continue;
          }
          const targetNodeId = `file:${origin.filePath}`;
          if (nodeMap.has(targetNodeId)) {
            addEdge(edges, {
              source: sourceNodeId,
              target: targetNodeId,
              kind: "import",
              confidence: "deterministic",
              symbol: re.exportedName,
              line: re.line,
            });
          }
        }
        for (const star of barrelEntry.starExports) {
          if (star.isType) {
            typeLinks.push({
              source: sourceNodeId,
              target: star.targetFile,
              symbol: star.namespaceAlias ?? "*",
              line: star.line,
            });
            continue;
          }
          const targetNodeId = `file:${star.targetFile}`;
          if (nodeMap.has(targetNodeId)) {
            addEdge(edges, {
              source: sourceNodeId,
              target: targetNodeId,
              kind: "import",
              confidence: "deterministic",
              symbol: star.namespaceAlias ?? "*",
              line: star.line,
            });
          }
        }
      }
    }

    // 8d. fetch() calls matched to route handlers this run found
    for (const fetchCall of mod.fetchCalls) {
      for (const apiRoute of apiRoutes) {
        if (fetchCall.host && !routeClaimsHost(apiRoute.filePath, fetchCall.host, layoutHosts)) {
          continue;
        }
        const pattern = withBasePath(
          nearestBasePath(apiRoute.filePath, basePaths),
          apiRoute.pattern,
        );
        if (matchApiRouteUrl(fetchCall.path, pattern)) {
          addEdge(edges, {
            source: sourceNodeId,
            target: apiRoute.nodeId,
            kind: "route_call",
            confidence: "inferred",
            symbol: fetchCall.path,
            line: fetchCall.line,
          });
        }
      }
    }
  }

  for (const link of typeLinks) {
    const target = `file:${link.target}`;
    if (!nodeMap.has(target)) continue;
    const kind: EdgeKind = serverActionFileSet.has(link.target) ? "server_action_call" : "import";
    if (edges.get(`${link.source}->${target}:${kind}`)?.typeOnly === false) continue;
    addEdge(edges, {
      source: link.source,
      target,
      kind,
      confidence: "deterministic",
      symbol: link.symbol,
      line: link.line,
      typeOnly: true,
    });
  }

  const nodes = [...nodeMap.values()];
  const edgeList: GraphEdge[] = [...edges.entries()].map(([id, acc]) => ({
    id,
    source: acc.source,
    target: acc.target,
    kind: acc.kind,
    confidence: acc.confidence,
    symbols: [...acc.symbols],
    ...(acc.line !== undefined ? { line: acc.line } : {}),
    ...(acc.typeOnly ? { typeOnly: true } : {}),
  }));

  const domains = buildDomains(nodes);

  let ir: GraphIR = {
    schemaVersion: GRAPH_IR_SCHEMA_VERSION,
    repo: {
      owner: options.owner,
      name: options.name,
      commitSha: options.commitSha,
      ...(options.defaultBranch ? { defaultBranch: options.defaultBranch } : {}),
      ...(options.ref ? { ref: options.ref } : {}),
    },
    generatedAt: new Date().toISOString(),
    analyzerVersion: ANALYZER_VERSION,
    redacted: false,
    stats: {
      totalFiles: scanned.codeFiles.length + scanned.prismaFiles.length + scanned.sqlFiles.length,
      totalNodes: nodes.length,
      totalEdges: edgeList.length,
      truncated: scanned.truncated,
    },
    domains,
    nodes,
    edges: edgeList,
  };

  // Apply gravity-sink utility scoring
  ir = applyUtilityScoring(ir);

  // Optional salted SHA-256 redaction
  if (options.redact) {
    ir = redactGraphIR(ir);
  }

  // Deterministic canonicalization + strict zero-trust schema validation
  ir = canonicalizeGraphIR(ir);
  const coverage: RunCoverage = {
    skippedFolders: scanned.skippedFolders,
    ignoredFiles: scanned.ignoredFiles,
    skippedLinks: scanned.skippedLinks,
    otherTypeFiles: scanned.otherTypeFiles,
    unparsedFiles: [...modules.values()]
      .filter((mod) => mod.parseErrors !== undefined)
      .map((mod) => mod.filePath),
    unreadableFiles: [...new Set(unreadableFiles)].sort(),
    unreadableFolders: scanned.unreadableFolders,
    unreadableTsconfigs: moduleResolver.unreadableTsconfigFiles(),
    unreadablePackageJsons: moduleResolver.unreadablePackageJsonFiles(),
    unmatchedPackages: [...unmatchedPackages].sort(),
    stoppedChains: barrelResolver.stoppedChainCount(),
    ignoredFolders: scanned.ignoredFolders,
  };
  const validated = parseGraphIR(ir);
  options.onReport?.({ unlinkedDatabaseCalls });
  return { ir: validated, droppedCodeFiles: scanned.droppedCodeFiles, coverage };
}
