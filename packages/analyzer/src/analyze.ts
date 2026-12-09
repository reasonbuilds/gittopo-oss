import { access, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import {
  type EdgeConfidence,
  type EdgeKind,
  GRAPH_IR_SCHEMA_VERSION,
  type GraphEdge,
  type GraphIR,
  type GraphNode,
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
import { extractDrizzleSchemas } from "./drizzle-extractor.js";
import { extractModuleInfo } from "./oxc-extractor.js";
import { extractPrismaSchema } from "./prisma-extractor.js";
import { redactGraphIR } from "./redactor.js";
import { ModuleResolver } from "./resolver.js";
import { scanRepositoryFiles } from "./scanner.js";
import { matchExternalSdk } from "./sdk-registry.js";
import { extractSqlSchema } from "./sql-extractor.js";
import type {
  AnalyzeRepositoryOptions,
  ExtractedForeignKey,
  ExtractedTable,
  ParsedImport,
  ParsedModule,
} from "./types.js";

export const ANALYZER_VERSION = manifest.version;

const LIVE_SECRET_GUARD =
  /\b(?:sk_live_|rk_live_|gh[pousr]_|github_pat_|AIza[0-9A-Za-z_-]{20}|AKIA[0-9A-Z]{16})|-----BEGIN [A-Z ]*PRIVATE KEY-----/;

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
  const cleanSymbol = params.symbol.trim();
  if (!cleanSymbol || LIVE_SECRET_GUARD.test(cleanSymbol)) return;

  const id = `${params.source}->${params.target}:${params.kind}`;
  const existing = edges.get(id);
  if (existing) {
    existing.symbols.add(cleanSymbol);
    existing.typeOnly = existing.typeOnly && params.typeOnly === true;
    if (params.confidence === "deterministic") {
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
 * Source: next 15.5.8 dist/build/get-babel-config-file.js. Next.js uses Babel instead of SWC when
 * one exists, and then its webpack builds (15.5.8 and 16.5.1) keep guarded imports on both
 * `typeof window` and `process.env.NEXT_RUNTIME`.
 */
const BABEL_CONFIG_FILES = [
  ".babelrc",
  ".babelrc.json",
  ".babelrc.js",
  ".babelrc.mjs",
  ".babelrc.cjs",
  "babel.config.js",
  "babel.config.json",
  "babel.config.mjs",
  "babel.config.cjs",
];

/** True when the file's folder or any folder above it, up to the repository root, has a Babel config. */
async function underBabelConfig(
  rootDir: string,
  relPath: string,
  cache: Map<string, Promise<boolean>>,
): Promise<boolean> {
  const dirHasConfig = (dir: string): Promise<boolean> => {
    let found = cache.get(dir);
    if (!found) {
      found = Promise.all(
        BABEL_CONFIG_FILES.map((name) =>
          access(path.join(rootDir, dir, name)).then(
            () => true,
            () => false,
          ),
        ),
      ).then((hits) => hits.some(Boolean));
      cache.set(dir, found);
    }
    return found;
  };
  let dir = path.posix.dirname(relPath);
  while (true) {
    if (await dirHasConfig(dir === "." ? "" : dir)) return true;
    if (dir === "." || dir === "") return false;
    dir = path.posix.dirname(dir);
  }
}

function buildEnvSummary(envKeys: string[]): string | undefined {
  const safeKeys = envKeys.filter((k) => k.length > 0 && !LIVE_SECRET_GUARD.test(k));
  if (safeKeys.length === 0) return undefined;
  const prefix = "Env keys: ";
  const joined = `${prefix}${safeKeys.join(", ")}`;
  return joined.length <= 400 ? joined : `${joined.slice(0, 397)}...`;
}

function hasRuntimePrismaSymbol(specifier: string, symbols: string[]): boolean {
  if (specifier !== "@prisma/client" && !specifier.startsWith("@prisma/client/")) {
    return true;
  }
  return symbols.some(
    (sym) =>
      sym === "PrismaClient" ||
      sym === "default" ||
      sym === "*" ||
      sym === "prisma" ||
      sym.startsWith("@prisma/") ||
      /(?:Client|Adapter|Extension|Accelerate|Pool|Driver|Engine)/.test(sym) ||
      /^[a-z]/.test(sym),
  );
}

export async function analyzeRepository(options: AnalyzeRepositoryOptions): Promise<GraphIR> {
  const resolvedInput = path.resolve(options.rootDir);
  const rootDir = await realpath(resolvedInput).catch(() => resolvedInput);
  const scanned = await scanRepositoryFiles(rootDir, options.maxFiles);

  const moduleResolver = await ModuleResolver.create(
    rootDir,
    scanned.codeFiles,
    scanned.packageJsonFiles,
  );

  // Step 1: Parse all TS/JS code files via Oxc
  const modules = new Map<string, ParsedModule>();
  const babelConfigByDir = new Map<string, Promise<boolean>>();
  for (const relPath of scanned.codeFiles) {
    const sourceText = await readFile(path.join(rootDir, relPath), "utf8");
    const usesBabel = await underBabelConfig(rootDir, relPath, babelConfigByDir);
    const parsed = extractModuleInfo(
      relPath,
      sourceText,
      moduleResolver.typeScriptEmitOptions(relPath),
      { typeofWindow: !usesBabel, nextRuntime: !usesBabel },
    );
    modules.set(relPath, parsed);
  }

  // Step 2: Parse Prisma schemas and SQL migrations
  const allTables = new Map<string, ExtractedTable>();
  const allForeignKeys: ExtractedForeignKey[] = [];
  const prismaDelegateToTableId = new Map<string, string>();

  for (const prismaRel of scanned.prismaFiles) {
    const content = await readFile(path.join(rootDir, prismaRel), "utf8");
    const prismaResult = extractPrismaSchema(prismaRel, content);
    for (const table of prismaResult.tables) {
      if (!allTables.has(table.id)) {
        allTables.set(table.id, table);
      }
    }
    allForeignKeys.push(...prismaResult.foreignKeys);
    for (const [delegate, tableId] of prismaResult.delegateToTableId) {
      prismaDelegateToTableId.set(delegate, tableId);
    }
  }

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
   * re-export, `export * as name`, or `export *` (also through local `export *` files).
   * `importedName` is "*" for a whole-package namespace.
   */
  const findReExportedPackageExport = (
    filePath: string,
    name: string,
    visited = new Set<string>(),
  ): Array<{ sdk: { id: string; label: string }; importedName: string }> => {
    if (visited.has(filePath)) return [];
    visited.add(filePath);
    const named = externalReExports.get(filePath)?.get(name);
    if (named) {
      const [specifier, importedName] = named;
      const sdk = specifier ? matchExternalSdk(specifier) : undefined;
      return sdk && importedName ? [{ sdk, importedName }] : [];
    }
    const found: Array<{ sdk: { id: string; label: string }; importedName: string }> = [];
    for (const star of externalStarExports.get(filePath) ?? []) {
      if (star.alias !== undefined ? star.alias !== name : name === "default") continue;
      const sdk = matchExternalSdk(star.specifier);
      if (sdk) found.push({ sdk, importedName: star.alias !== undefined ? "*" : name });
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
  const drizzleResult = extractDrizzleSchemas(modules, moduleResolver, barrelResolver);
  for (const table of drizzleResult.tables) {
    if (!allTables.has(table.id)) {
      allTables.set(table.id, table);
    }
  }
  allForeignKeys.push(...drizzleResult.foreignKeys);

  // Step 5: Extract Raw SQL schemas & FKs
  for (const sqlRel of scanned.sqlFiles) {
    const content = await readFile(path.join(rootDir, sqlRel), "utf8");
    const sqlResult = extractSqlSchema(sqlRel, content);
    for (const table of sqlResult.tables) {
      if (!allTables.has(table.id)) {
        allTables.set(table.id, table);
      }
    }
    allForeignKeys.push(...sqlResult.foreignKeys);
  }

  // Step 6: Classify all code files into GraphNodes + build Next.js API route URL table
  const nodeMap = new Map<string, GraphNode>();
  const apiRoutes: Array<{ nodeId: string; pattern: string }> = [];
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
      );

    if (classification.kind === "server_action") {
      serverActionFileSet.add(filePath);
    }

    if (classification.kind === "api_route" && classification.apiRoutePattern) {
      apiRoutes.push({ nodeId, pattern: classification.apiRoutePattern });
    }

    const exportedSymbols = mod.allExportedSymbols.filter(
      (s) => s.length > 0 && !LIVE_SECRET_GUARD.test(s),
    );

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

  // Step 8: Emit file -> file (with 2-pass barrel bypass!), file -> server_action,
  // file -> api_route (fetch), file -> db_table (Prisma & Drizzle), and file -> external_sdk edges
  for (const [filePath, mod] of modules) {
    const sourceNodeId = `file:${filePath}`;

    /**
     * A run-time use of a server client export taken through a local re-export file, such as
     * `new PrismaClient()` where PrismaClient comes from `export * from "@prisma/client"`.
     */
    const addServerClientUseThroughReExport = (
      source: string,
      originFile: string,
      originName: string,
      localName: string,
      accessedMembers: string[] | undefined,
      line: number,
    ) => {
      for (const { sdk, importedName } of findReExportedPackageExport(originFile, originName)) {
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

    // 8a. Static imports (2-pass symbol-level barrel bypass; ignore type-only imports!)
    for (const imp of mod.imports) {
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
              origin.symbolName,
              binding.localName,
              binding.accessedMembers,
              imp.line,
            );
          }

          // If the resolved origin symbol is a Drizzle table, emit a direct db_query edge!
          const drizzleTableId = drizzleResult.symbolToTableId.get(
            `${origin.filePath}::${origin.symbolName}`,
          );
          if (drizzleTableId && nodeMap.has(drizzleTableId)) {
            addEdge(edges, {
              source: sourceNodeId,
              target: drizzleTableId,
              kind: "db_query",
              confidence: "deterministic",
              symbol: origin.symbolName,
              line: imp.line,
              typeOnly: binding.usedOnlyAsType === true,
            });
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

          // Skip type/enum-only `@prisma/client` imports (e.g. `import { User, Role, Prisma } from "@prisma/client"`
          // in shared `lib/types.ts`) when the file neither imports a runtime Prisma client/driver symbol nor runs Prisma queries.
          if (
            sdk.id === "sdk:prisma" &&
            !imp.isNamespace &&
            !imp.isSideEffect &&
            mod.prismaCalls.length === 0 &&
            !hasRuntimePrismaSymbol(imp.specifier, symbols)
          ) {
            continue;
          }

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
        }
      }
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
        }
      }
    }

    // 8c. Re-exports on non-pure-barrel files (pure barrels stay bypassed so they don't cause star-hubs;
    // non-pure modules re-exporting from another file still carry their explicit dependency)
    if (!barrelResolver.isPureBarrel(filePath)) {
      const barrelEntry = barrelResolver.getEntry(filePath);
      if (barrelEntry) {
        for (const re of barrelEntry.reExports.values()) {
          if (re.isType) continue;
          const origin = barrelResolver.resolveSymbolOrigin(re.targetFile, re.importedName);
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
          if (star.isType) continue;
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

    // 8d. Inferred fetch('/api/...') route_call edges
    for (const fetchCall of mod.fetchCalls) {
      for (const apiRoute of apiRoutes) {
        if (matchApiRouteUrl(fetchCall.path, apiRoute.pattern)) {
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

    // 8e. Prisma client query edges (`prisma.<model>.<op>(...)`)
    for (const prismaCall of mod.prismaCalls) {
      const tableId =
        prismaDelegateToTableId.get(prismaCall.modelDelegate) ??
        prismaDelegateToTableId.get(prismaCall.modelDelegate.toLowerCase());
      if (tableId && nodeMap.has(tableId)) {
        addEdge(edges, {
          source: sourceNodeId,
          target: tableId,
          kind: "db_query",
          confidence: "deterministic",
          symbol: `${prismaCall.modelDelegate}.${prismaCall.operation}`,
          line: prismaCall.line,
        });
      }
    }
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
  return parseGraphIR(ir);
}
