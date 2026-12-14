import { areaDisplayName, areaDisplayNames, areaNameFromId } from "./area-names.js";
import { computeBlastRadius } from "./blast-radius.js";
import { detectCycles, isSourceImport } from "./cycles.js";
import { sharedHelperIds } from "./helper-rule.js";
import type {
  BlastRadiusResult,
  EdgeConfidence,
  EdgeKind,
  GraphEdge,
  GraphIR,
  GraphNode,
  TableQueryEvidence,
} from "./schema.js";
import { findServerClientRule, isServerClientUse } from "./server-code-rule.js";

export type HealthGrade = "A+" | "A" | "B" | "C" | "D" | "F";

export type RepoHealthIssueSeverity = "critical" | "high" | "medium";

export type RepoHealthIssueCategory =
  | "boundary_leak"
  | "circular_dep"
  | "high_blast_radius"
  | "cross_domain_tangle";

export interface RepoHealthIssue {
  id: string;
  severity: RepoHealthIssueSeverity;
  category: RepoHealthIssueCategory;
  title: string;
  summary: string;
  affectedFiles: string[];
  impactCount: number;
  pointsDeducted: number;
  likelyOnly?: true;
}

export interface RepoHealthMetrics {
  clientToServerLeaks: number;
  /** Included in clientToServerLeaks. The only evidence is a likely database query. */
  likelyClientToServerLeaks?: number;
  circularDeps: number;
  highBlastRadiusFiles: number;
  crossDomainEdges: number;
  totalFiles: number;
  totalRoutes: number;
  totalTables: number;
  aiSdksDetected: string[];
  /** Test files whose imports were left out when finding high-impact files. */
  testFilesLeftOut?: number;
  /** Client files in tests, stories or fixtures that the client-to-server check left out. */
  testClientFilesLeftOut?: number;
}

export interface RepoHealthScore {
  score: number;
  grade: HealthGrade;
  summary: string;
  metrics: RepoHealthMetrics;
  issues: RepoHealthIssue[];
  /**
   * Possible client-to-server leaks that cannot be confirmed because the map was made before
   * GitTopo marked type-only links (format 1.0.0). They cost no points and are not issues.
   */
  unconfirmedClientToServerLeaks: number;
}

export type BoundaryLeakReason = "db_table" | "api_route" | "server_module" | "server_sdk";

export interface ClientToServerLeakDetail {
  sourceNodeId: string;
  sourceRef: string;
  targetNodeId: string;
  targetRef: string;
  edgeKind: EdgeKind;
  reason: BoundaryLeakReason;
  symbols: string[];
  line?: number;
  targetTables: string[];
  /** Tables with at least one likely query, even when another query is proven. */
  likelyTargetTables?: string[];
  /** The only evidence for this leak is one or more likely database queries. */
  likelyOnly?: true;
  queryNote?: string;
  targetServerClients: string[];
  targetServerOnlyMark: boolean;
}

export interface HighBlastRadiusDetail {
  nodeId: string;
  filePath: string;
  label: string;
  severity: "high" | "medium";
  impactCount: number;
  upstreamCount: number;
  impactedRoutes: string[];
  impactedApiRoutes: string[];
  impactedTables: string[];
  /** Table ids correspond to the labels in impactedTables, in the same order. */
  tableQueryEvidence?: TableQueryEvidence & { impactedTableIds: string[] };
  impactedExternals: string[];
  directCallers: string[];
  crossedDomains: string[];
  exportedSymbols: string[];
}

export interface CrossDomainTangleDetail {
  domainAId: string;
  domainALabel: string;
  domainBId: string;
  domainBLabel: string;
  bidirectional: boolean;
  edgeCount: number;
  edges: Array<{
    sourceRef: string;
    targetRef: string;
    symbols: string[];
    line?: number;
    likelyQuery?: true;
  }>;
  affectedFiles: string[];
}

export const KNOWN_AI_SDK_IDS: ReadonlySet<string> = new Set([
  "sdk:openai",
  "sdk:anthropic",
  "sdk:google-genai",
  "sdk:vercel-ai",
  "sdk:langchain",
  "sdk:mastra",
  "sdk:replicate",
  "sdk:groq",
  "sdk:cohere",
  "sdk:pinecone",
  "sdk:qdrant",
  "sdk:mistral",
  "sdk:ollama",
  "sdk:together-ai",
  "sdk:openrouter",
  "sdk:aws-bedrock",
]);

const SHARED_FOUNDATION_DOMAIN_SLUGS: ReadonlySet<string> = new Set([
  "ui",
  "components",
  "lib",
  "utils",
  "shared",
  "common",
  "types",
  "config",
  "constants",
  "hooks",
  "styles",
  "data",
  "schema",
  "schemas",
  "core",
  "db",
  "database",
  "prisma",
  "drizzle",
  "swr",
  "state",
  "layout",
  "layouts",
  "context",
  "test",
  "tests",
  "e2e",
  "examples",
  "tooling",
]);

const EXEMPT_HOTSPOT_DOMAIN_SLUGS: ReadonlySet<string> = new Set([
  "ui",
  "components",
  "lib",
  "utils",
  "shared",
  "common",
  "types",
  "config",
  "constants",
  "hooks",
  "styles",
  "theme",
  "icons",
  "locale",
  "i18n",
  "dayjs",
  "date",
  "errors",
  "error",
  "schema",
  "schemas",
  "generated",
  "context",
  "swr",
  "tests",
  "test",
  "e2e",
  "examples",
  "app-tests",
  "test-server",
]);

const TEST_OR_STORY_PATH_RE =
  /\.(?:test|spec|stories|story|e2e)\.[cm]?[tj]sx?$|(^|\/)(?:__tests__|__mocks__|tests?|e2e|cypress|playwright|fixtures?|mocks?|testcontainers?|test-server|app-tests|seeds?|stories|storybook)(\/|$)/i;

const EXAMPLE_PATH_RE = /(^|\/)(?:examples?|demos?)(\/|$)/i;

const EXEMPT_HOTSPOT_PATH_RE =
  /(^|[/._-])(ui|design-system|components?|primitives?|buttons?|icons?|badges?|tooltips?|spinners?|modals?|dialogs?|inputs?|hooks?|utils?|utilities|helpers?|cn|classnames|clsx|types?|constants?|consts?|styles?|themes?|locales?|i18n|translations?|dayjs|dates?|errors?|errorHandler|generated|generated-metadata|__generated__|schema|schemas|version|isomorphic|params|swr)([/._-]|$)/i;

const REACT_HOOK_FILE_RE = /(^|\/)(?:use[A-Z]|use-)[^/]*\.[cm]?[tj]sx?$/;

const MAX_BOUNDARY_LEAK_DEDUCTION = 35;
const MAX_CIRCULAR_DEP_DEDUCTION = 25;
const MAX_HIGH_BLAST_DEDUCTION = 12;
const MAX_CROSS_DOMAIN_DEDUCTION = 12;
const MIN_TANGLE_EDGE_COUNT = 4;
const MIN_TANGLE_EDGE_RATIO = 0.015;

const SEVERITY_ORDER: Record<RepoHealthIssueSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
};

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isUtilityNode(helpers: ReadonlySet<string>, node: GraphNode): boolean {
  return helpers.has(node.id);
}

function isCodeNode(node: GraphNode): boolean {
  return (
    node.kind !== "db_table" &&
    node.kind !== "external_sdk" &&
    node.kind !== "domain" &&
    node.kind !== "app"
  );
}

/**
 * Files Next.js serves by its file conventions, found below an `app` or `pages` folder: the files
 * by which it answers a request.
 *
 * App Router (nextjs.org/docs/app/getting-started/project-structure, "Routing Files" and
 * "Metadata file conventions"; nextjs.org/docs/app/api-reference/file-conventions/metadata):
 * - routing files: layout, page, loading, not-found, error, global-error, route, template and
 *   default; forbidden and unauthorized (file-conventions/forbidden, file-conventions/unauthorized);
 *   global-not-found (file-conventions/not-found);
 * - metadata files made by code: icon and apple-icon (metadata/app-icons), opengraph-image and
 *   twitter-image (metadata/opengraph-image), each also with a number such as icon1 or
 *   opengraph-image2, sitemap (metadata/sitemap), robots (metadata/robots) and manifest
 *   (metadata/manifest). The docs name the number only for icons. Next.js's own matcher,
 *   lib/metadata/is-metadata-route.js, takes it for all four names; it takes one digit, Turbopack
 *   takes more, and this rule takes any number of digits.
 * Outside private `_folder` folders, which the project-structure page says opt the folder and all
 * its subfolders out of routing.
 *
 * Pages Router: every file below `pages`, `pages/api` included
 * (nextjs.org/docs/pages/building-your-application/routing/pages-and-layouts and
 * nextjs.org/docs/pages/building-your-application/routing/api-routes).
 *
 * Each with the endings Next.js accepts by default: .tsx, .ts, .jsx and .js
 * (nextjs.org/docs/app/api-reference/config/next-config-js/pageExtensions). The map does not
 * record a custom pageExtensions setting, so a file served only through one is not covered.
 *
 * The route folder is any path segment named `app` or `pages` with no test, story or fixture folder
 * before it; such a folder holds a test app, so its files are test material and not served here.
 * The map does not record which folders are Next.js projects, so this also takes `app` and `pages`
 * folders that Next.js does not route. Where the rule says served and Next.js does not serve the
 * file, such as robots or manifest below the root of `app`, the client-to-server check covers more
 * files.
 */
const APP_ROUTER_SERVED_FILE_RE =
  /^(?:(?!_)[^/]*\/)*(?:layout|page|loading|not-found|error|global-error|global-not-found|route|template|default|forbidden|unauthorized|(?:icon|apple-icon|opengraph-image|twitter-image)\d*|sitemap|robots|manifest)\.(?:tsx|ts|jsx|js)$/;
const PAGES_ROUTER_SERVED_FILE_RE = /\.(?:tsx|ts|jsx|js)$/;

export function isServedByNextjs(filePath: string): boolean {
  const segments = filePath.split("/");
  return segments.some((segment, index) => {
    const servedFileRe =
      segment === "app"
        ? APP_ROUTER_SERVED_FILE_RE
        : segment === "pages"
          ? PAGES_ROUTER_SERVED_FILE_RE
          : undefined;
    if (servedFileRe === undefined) return false;
    if (TEST_OR_STORY_PATH_RE.test(`${segments.slice(0, index).join("/")}/`)) return false;
    return servedFileRe.test(segments.slice(index + 1).join("/"));
  });
}

/**
 * The one rule for test, story or fixture material by path: a file in a test, story or fixture
 * folder, or with a test or story name, that Next.js does not serve. The client-to-server check
 * uses it on maps with real names, and the analyzer writes it as `testMaterial` when it hides
 * names.
 */
export function isTestMaterialPath(filePath: string): boolean {
  return TEST_OR_STORY_PATH_RE.test(filePath) && !isServedByNextjs(filePath);
}

/**
 * Test material for the client-to-server check. The map's `redacted` flag alone picks the rule.
 * When it is false or absent, the path decides and marks are ignored. When it is true, only the
 * `testMaterial` mark decides, because the analyzer hides every path; a map that keeps real paths
 * and says `redacted: true` was edited by hand.
 */
function isLeakCheckTestMaterial(graph: GraphIR, node: GraphNode): boolean {
  return graph.redacted ? node.testMaterial === true : isTestMaterialPath(node.filePath ?? "");
}

/** A link that loads the target at run time: an import, or an import of a server action file. */
function loadsAtRunTime(edge: GraphEdge): boolean {
  return (edge.kind === "import" || edge.kind === "server_action_call") && edge.typeOnly !== true;
}

/**
 * Whether a file may pass on imports the map does not record. An import of a name that a file
 * re-exports is recorded from the importer straight to the file that defines the name, and a file
 * that only re-exports records no links of its own. The analyzer gives such a file the kind
 * utility, route or API route. A file with a directive, such as "use client", has code of its own,
 * so the map records its re-exports as links.
 */
function mayPassOnUnrecordedImports(node: GraphNode): boolean {
  return node.kind === "utility" || node.kind === "route" || node.kind === "api_route";
}

/**
 * Decides whether the map records no importer of a test-material file outside test material. A
 * file outside test material can import it directly, through a chain of imports, or by importing a
 * name the file re-exports, which the map records as a link to a file the test-material file
 * imports. So the map records no such importer when no recorded run-time import from outside test
 * material reaches the file or any file it imports, and no file on that way may pass on imports
 * the map does not record. This covers only imports the map records.
 */
function recordsNoImporterOutsideTestMaterial(
  graph: GraphIR,
  nodeMap: Map<string, GraphNode>,
): (node: GraphNode) => boolean {
  const imports = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (!loadsAtRunTime(edge)) continue;
    const targets = imports.get(edge.source) ?? [];
    targets.push(edge.target);
    imports.set(edge.source, targets);
  }
  const reachedFromOutside = new Set<string>();
  const queue = graph.nodes
    .filter((node) => !isLeakCheckTestMaterial(graph, node))
    .map((node) => node.id);
  for (const id of queue) {
    for (const target of imports.get(id) ?? []) {
      if (reachedFromOutside.has(target)) continue;
      reachedFromOutside.add(target);
      queue.push(target);
    }
  }
  return (node) => {
    if (reachedFromOutside.has(node.id)) return false;
    const seen = new Set([node.id]);
    const way = [node.id];
    for (const id of way) {
      for (const target of imports.get(id) ?? []) {
        if (seen.has(target)) continue;
        seen.add(target);
        const imported = nodeMap.get(target);
        if (!imported || reachedFromOutside.has(target)) return false;
        if (mayPassOnUnrecordedImports(imported)) return false;
        way.push(target);
      }
    }
    return true;
  };
}

/**
 * Stats a map records when its run did not read code files it would have read, read one only in
 * part, or could not follow its imports: the file limit, syntax errors, files, folders,
 * package.json and tsconfig.json files that could not be opened, and chains of index files that
 * were stopped. Folders, files and links that GitTopo does not read by design are not in this list.
 */
const UNREAD_CODE_STATS = [
  "unparsedFiles",
  "unreadableFiles",
  "unreadableFolders",
  "unreadablePackageJsons",
  "unreadableTsconfigs",
  "stoppedChains",
] as const;

function mapSaysCodeWasNotRead(graph: GraphIR): boolean {
  return graph.stats.truncated || UNREAD_CODE_STATS.some((key) => (graph.stats[key] ?? 0) > 0);
}

/**
 * The client files in tests, stories or fixtures that the client-to-server check leaves out: test
 * material that Next.js does not serve as a route file and that no recorded import from outside
 * test material reaches. A map that says its run did not read every code file leaves out none.
 */
function testClientFilesLeftOutOfLeakCheck(
  graph: GraphIR,
  nodeMap: Map<string, GraphNode>,
): Set<string> {
  if (mapSaysCodeWasNotRead(graph)) return new Set();
  const candidates = graph.nodes.filter(
    (node) => node.directive === "use_client" && isLeakCheckTestMaterial(graph, node),
  );
  if (candidates.length === 0) return new Set();
  const leftOut = recordsNoImporterOutsideTestMaterial(graph, nodeMap);
  return new Set(candidates.filter(leftOut).map((node) => node.id));
}

export function countTestClientFilesLeftOut(graph: GraphIR): number {
  const nodeMap = new Map<string, GraphNode>(graph.nodes.map((n) => [n.id, n]));
  return testClientFilesLeftOutOfLeakCheck(graph, nodeMap).size;
}

export function describeTestClientFilesLeftOut(count: number): string {
  return `The client-to-server check left out ${pluralize(count, "client file")} in tests, stories or fixtures, because this map records no import of ${count === 1 ? "it" : "them"} from outside such files.`;
}

function isTestOrExampleNode(node: GraphNode): boolean {
  if (node.testFile === true) return true;
  const filePath = node.filePath ?? "";
  return (
    filePath.length > 0 && (TEST_OR_STORY_PATH_RE.test(filePath) || EXAMPLE_PATH_RE.test(filePath))
  );
}

/**
 * Whether an area is one that many parts of an app build on: a shared, foundation,
 * test or example area such as Ui, Lib, Config, Core, Tests or Examples. Works for
 * area ids with and without their app, such as `domain:ui` and `domain:apps:web:ui`.
 */
export function isSharedArea(domainId: string): boolean {
  return SHARED_FOUNDATION_DOMAIN_SLUGS.has(areaNameFromId(domainId));
}

function isExemptHotspotModule(helpers: ReadonlySet<string>, node: GraphNode): boolean {
  if (isUtilityNode(helpers, node)) return true;
  if (node.kind === "component" || node.lane === "ui") return true;
  if (isTestOrExampleNode(node)) return true;
  const domainSlug = node.domainId ? areaNameFromId(node.domainId) : "";
  if (EXEMPT_HOTSPOT_DOMAIN_SLUGS.has(domainSlug)) return true;
  const candidatePath = node.filePath ?? node.label ?? "";
  if (REACT_HOOK_FILE_RE.test(candidatePath)) return true;
  return EXEMPT_HOTSPOT_PATH_RE.test(candidatePath);
}

function computeLeakPerTargetDeduction(totalFiles: number): number {
  const scaleFactor = Math.max(1, totalFiles / 400);
  return Math.max(6, Math.round(15 / scaleFactor ** 0.25));
}

function computeCycleDeductionTotal(cycleCount: number, totalFiles: number): number {
  if (cycleCount <= 0) return 0;
  const scaleFactor = Math.max(1, totalFiles / 400);
  const normalizedCycles = cycleCount / scaleFactor ** 0.6;
  return Math.min(
    MAX_CIRCULAR_DEP_DEDUCTION,
    Math.max(2, Math.round(8 * normalizedCycles ** 0.82)),
  );
}

export function formatNodeRef(node: GraphNode | undefined, fallbackId: string): string {
  if (!node) return fallbackId;
  return node.filePath ?? node.label ?? node.id;
}

export const PUBLIC_OR_BUNDLER_ENV_KEYS: ReadonlySet<string> = new Set([
  "NODE_ENV",
  "NEXT_RUNTIME",
  "VERCEL_ENV",
  "VERCEL_URL",
  "BROWSER",
  "MODE",
  "DEV",
  "PROD",
  "SSR",
  "BASE_URL",
  "CI",
  "VERCEL",
  "VERCEL_PROJECT_PRODUCTION_URL",
  "VERCEL_BRANCH_URL",
  "VERCEL_GIT_COMMIT_SHA",
  "VERCEL_GIT_COMMIT_REF",
  "VERCEL_REGION",
  "VERCEL_TARGET_ENV",
  "PLAYWRIGHT",
  "CI_PLAYWRIGHT",
  "PLAYWRIGHT_TEST_BASE_URL",
  "TEST",
  "VITEST",
  "JEST_WORKER_ID",
  "INTEGRATION_TEST_MODE",
  "GITHUB_ACTIONS",
  "TURBO_HASH",
  "NEXT_PHASE",
  "ANALYZE",
  "SKIP_ENV_VALIDATION",
  "PORT",
  "HOST",
  "TZ",
  "DEBUG",
  "LOG_LEVEL",
  "ENVIRONMENT",
  "APP_URL",
  "WEBAPP_URL",
  "SITE_URL",
  "BASE_PATH",
  "RAILWAY_PUBLIC_DOMAIN",
  "IS_DEV",
  "IS_PROD",
  "IS_DEMO",
  "IS_CALCOM",
  "APP_NAME",
  "npm_package_version",
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_LOGS_ENABLED",
  "OTEL_SERVICE_NAME",
  "basePath",
  "currentVersion",
  "defaultLocale",
  "defaultCurrency",
  "cloudMode",
  "cloudUrl",
]);

export const PUBLIC_ENV_PREFIXES: ReadonlyArray<string> = [
  "NEXT_PUBLIC_",
  "PUBLIC_",
  "VITE_",
  "REACT_APP_",
  "EXPO_PUBLIC_",
  "NUXT_PUBLIC_",
];

export function isPublicOrBundlerEnvKey(key: string): boolean {
  const cleaned = key.trim().replace(/\.{3}$/, "");
  if (!cleaned) return true;
  if (PUBLIC_OR_BUNDLER_ENV_KEYS.has(cleaned)) return true;
  return PUBLIC_ENV_PREFIXES.some((prefix) => cleaned.startsWith(prefix));
}

export function extractServerEnvKeys(node: GraphNode | undefined): string[] {
  if (!node?.summary || !node.summary.startsWith("Env keys:")) {
    return [];
  }
  return node.summary
    .slice("Env keys:".length)
    .split(",")
    .map((key) => key.trim().replace(/\.{3}$/, ""))
    .filter((key) => key.length > 0 && !isPublicOrBundlerEnvKey(key))
    .sort(compareLex);
}

function pluralize(count: number, singular: string, plural?: string): string {
  return `${count} ${count === 1 ? singular : (plural ?? `${singular}s`)}`;
}

function joinList(items: string[]): string {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0] ?? "";
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

export function computeHealthGrade(score: number): HealthGrade {
  if (score >= 95) return "A+";
  if (score >= 88) return "A";
  if (score >= 75) return "B";
  if (score >= 60) return "C";
  if (score >= 45) return "D";
  return "F";
}

export function detectAiSdks(graph: GraphIR): string[] {
  const labels = new Set<string>();
  for (const node of graph.nodes) {
    if (node.kind === "external_sdk" && KNOWN_AI_SDK_IDS.has(node.id)) {
      labels.add(node.label);
    }
  }
  return [...labels].sort(compareLex);
}

function isRuntimeServerClientUse(edge: GraphEdge): boolean {
  return (
    edge.kind === "sdk_call" &&
    edge.typeOnly !== true &&
    isServerClientUse(edge.target, edge.symbols)
  );
}

interface TableQueries {
  certain: Set<string>;
  likely: Set<string>;
}

interface ServerCodeEvidence {
  tablesBySource: Map<string, TableQueries>;
  serverClientsBySource: Map<string, Set<string>>;
}

function collectServerCodeEvidence(
  graph: GraphIR,
  nodeMap: Map<string, GraphNode>,
): ServerCodeEvidence {
  const tablesBySource = new Map<string, TableQueries>();
  const serverClientsBySource = new Map<string, Set<string>>();
  for (const edge of graph.edges) {
    if (edge.typeOnly === true) continue;
    if (edge.kind === "db_query") {
      const tableLabel = nodeMap.get(edge.target)?.label ?? edge.target.replace(/^table:/, "");
      const tables = tablesBySource.get(edge.source) ?? {
        certain: new Set<string>(),
        likely: new Set<string>(),
      };
      tables[edge.confidence === "inferred" ? "likely" : "certain"].add(tableLabel);
      tablesBySource.set(edge.source, tables);
    } else if (isRuntimeServerClientUse(edge)) {
      const set = serverClientsBySource.get(edge.source) ?? new Set<string>();
      set.add(nodeMap.get(edge.target)?.label ?? edge.target);
      serverClientsBySource.set(edge.source, set);
    }
  }
  return { tablesBySource, serverClientsBySource };
}

function serverCodeConfidence(
  node: GraphNode,
  evidence: ServerCodeEvidence,
): EdgeConfidence | undefined {
  const tables = evidence.tablesBySource.get(node.id);
  if (node.serverOnly || evidence.serverClientsBySource.has(node.id) || tables?.certain.size)
    return "deterministic";
  return tables?.likely.size ? "inferred" : undefined;
}

/**
 * Evidence from table queries, runtime server clients, and server-only marks.
 * A module with only inferred queries is likely server code, not proven server code.
 */
export function findServerCodeConfidence(graph: GraphIR): Map<string, EdgeConfidence> {
  const nodeMap = new Map<string, GraphNode>(graph.nodes.map((n) => [n.id, n]));
  const evidence = collectServerCodeEvidence(graph, nodeMap);
  const byId = new Map<string, EdgeConfidence>();
  for (const node of graph.nodes) {
    const confidence = serverCodeConfidence(node, evidence);
    if (confidence) byId.set(node.id, confidence);
  }
  return byId;
}

export function findServerCodeNodeIds(graph: GraphIR): Set<string> {
  return new Set(findServerCodeConfidence(graph).keys());
}

/** Maps at format 1.0.0 were written before type-only links were marked, so a link there may be type-only. */
export function marksTypeOnlyLinks(graph: GraphIR): boolean {
  return graph.schemaVersion !== "1.0.0";
}

/**
 * Client-to-server findings that count in the score, including likely-only queries.
 * For maps without type-only marks (1.0.0), only the client file's own database calls count.
 */
export function detectClientToServerLeaks(graph: GraphIR): ClientToServerLeakDetail[] {
  const marked = marksTypeOnlyLinks(graph);
  return collectClientToServerLeaks(graph)
    .filter((found) => marked || found.isOwnDatabaseCall)
    .map((found) => found.leak);
}

/**
 * Possible leaks in a map made before type-only links were marked (format 1.0.0). Each goes
 * through an import that may be type-only, which TypeScript removes, so none is confirmed.
 */
export function detectUnconfirmedClientToServerLeaks(graph: GraphIR): ClientToServerLeakDetail[] {
  if (marksTypeOnlyLinks(graph)) return [];
  return collectClientToServerLeaks(graph)
    .filter((found) => !found.isOwnDatabaseCall)
    .map((found) => found.leak);
}

const DATABASE_CALL_SYMBOL_RE = /^[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*$/;

/**
 * A database call written in the file itself, such as `prisma.user.count()`. The analyzer writes
 * a `model.method` symbol only for such a call, never for an import, so no type-only mark applies.
 */
function isOwnDatabaseCall(edge: GraphEdge): boolean {
  return edge.kind === "db_query" && edge.symbols.some((s) => DATABASE_CALL_SYMBOL_RE.test(s));
}

interface FoundClientToServerLeak {
  leak: ClientToServerLeakDetail;
  isOwnDatabaseCall: boolean;
  importsTable: boolean;
}

export function describeUnconfirmedClientToServerLeaks(count: number): string {
  return `${pluralize(count, "possible client-to-server leak")} could not be confirmed, because this map was made by an older GitTopo version that did not mark imports used only as types. Analyse the repository again to know.`;
}

function describeLikelyQueries(likely: string[], certain: Set<string> | undefined): string {
  const note =
    likely.length === 1
      ? `The query to ${likely[0]} is likely, not proven.`
      : `The queries to ${joinList(likely)} are likely, not proven.`;
  const both = likely.filter((table) => certain?.has(table));
  return both.length ? `${note} There is also a proven query to ${joinList(both)}.` : note;
}

function collectClientToServerLeaks(graph: GraphIR): FoundClientToServerLeak[] {
  const nodeMap = new Map<string, GraphNode>(graph.nodes.map((n) => [n.id, n]));
  const evidence = collectServerCodeEvidence(graph, nodeMap);
  const testClientFilesLeftOut = testClientFilesLeftOutOfLeakCheck(graph, nodeMap);

  const leakByPair = new Map<string, FoundClientToServerLeak>();

  for (const edge of graph.edges) {
    if (edge.kind !== "import" && edge.kind !== "db_query" && edge.kind !== "sdk_call") {
      continue;
    }
    if (edge.typeOnly === true) continue;

    const src = nodeMap.get(edge.source);
    const tgt = nodeMap.get(edge.target);
    if (!src || !tgt) continue;
    if (src.directive !== "use_client") continue;
    if (testClientFilesLeftOut.has(src.id)) continue;
    if (tgt.kind === "server_action" || tgt.directive === "use_client") continue;

    let reason: BoundaryLeakReason | null = null;
    if (edge.kind === "sdk_call") {
      if (isRuntimeServerClientUse(edge)) {
        reason = "server_sdk";
      }
    } else if (tgt.kind === "db_table") {
      reason = "db_table";
    } else if (tgt.kind === "api_route") {
      reason = "api_route";
    } else if (serverCodeConfidence(tgt, evidence)) {
      reason = "server_module";
    }

    if (!reason) continue;

    const pairKey = `${src.id}->${tgt.id}`;
    const found = leakByPair.get(pairKey);
    const symbols = [...new Set(edge.symbols)].sort(compareLex);
    if (found) {
      const existing = found.leak;
      found.importsTable ||= reason === "db_table" && edge.kind === "import";
      existing.symbols = [...new Set([...existing.symbols, ...symbols])].sort(compareLex);
      if (edge.line !== undefined && (existing.line === undefined || edge.line < existing.line)) {
        existing.line = edge.line;
      }
      found.isOwnDatabaseCall ||= isOwnDatabaseCall(edge);
      continue;
    }

    const direct = tgt.kind === "db_table";
    const queries = evidence.tablesBySource.get(direct ? src.id : tgt.id);
    const targetTables = direct
      ? [tgt.label]
      : [...new Set([...(queries?.certain ?? []), ...(queries?.likely ?? [])])].sort(compareLex);
    const targetServerClients = [
      ...(evidence.serverClientsBySource.get(tgt.id) ?? new Set<string>()),
    ].sort(compareLex);

    leakByPair.set(pairKey, {
      leak: {
        sourceNodeId: src.id,
        sourceRef: formatNodeRef(src, src.id),
        targetNodeId: tgt.id,
        targetRef: formatNodeRef(tgt, tgt.id),
        edgeKind: edge.kind,
        reason,
        symbols,
        ...(edge.line !== undefined ? { line: edge.line } : {}),
        targetTables,
        targetServerClients,
        targetServerOnlyMark: tgt.serverOnly === true,
      },
      isOwnDatabaseCall: isOwnDatabaseCall(edge),
      importsTable: reason === "db_table" && edge.kind === "import",
    });
  }

  for (const { leak, importsTable } of leakByPair.values()) {
    const direct = leak.reason === "db_table";
    const queries = evidence.tablesBySource.get(direct ? leak.sourceNodeId : leak.targetNodeId);
    if (!queries?.likely.size) continue;
    const likelyTargets = leak.targetTables.filter((table) => queries.likely.has(table));
    if (!likelyTargets.length) continue;
    leak.likelyTargetTables = likelyTargets;
    const provenImport = direct && importsTable && marksTypeOnlyLinks(graph);
    leak.queryNote = describeLikelyQueries(likelyTargets, queries.certain);
    if (provenImport) leak.queryNote += " The file also imports the table at run time.";
    const onlyLikely = direct
      ? !provenImport && !likelyTargets.some((table) => queries.certain.has(table))
      : leak.reason === "server_module" &&
        !leak.targetServerOnlyMark &&
        !leak.targetServerClients.length &&
        !queries.certain.size;
    if (onlyLikely) {
      leak.likelyOnly = true;
      leak.queryNote += " This is the only evidence of a leak.";
    } else if (leak.reason === "server_module") {
      const proof = describeServerCodeProof(leak);
      if (proof.length)
        leak.queryNote += ` ${leak.targetRef} holds server code because it ${joinList(proof)}.`;
    }
  }

  return [...leakByPair.values()].sort(
    (a, b) =>
      compareLex(a.leak.sourceRef, b.leak.sourceRef) ||
      compareLex(a.leak.targetRef, b.leak.targetRef),
  );
}

export function describeTestFilesLeftOut(count: number): string {
  return `Imports from test files do not count toward high-impact files. ${count} test ${count === 1 ? "file was" : "files were"} left out.`;
}

function tallyImporters(
  graph: GraphIR,
  nodeMap: Map<string, GraphNode>,
  helpers: ReadonlySet<string>,
) {
  const inDegree = new Map<string, number>();
  const outDegree = new Map<string, number>();
  const directCallersByTarget = new Map<string, Set<string>>();
  const leftOutTestFiles = new Set<string>();
  const counted = (node: GraphNode) =>
    isCodeNode(node) && !isUtilityNode(helpers, node) && !isTestOrExampleNode(node);

  for (const edge of graph.edges) {
    if (edge.typeOnly === true) continue;
    const src = nodeMap.get(edge.source);
    const tgt = nodeMap.get(edge.target);
    if (!src || !tgt) continue;
    if (src.testFile === true) {
      if (counted(tgt)) leftOutTestFiles.add(src.id);
      continue;
    }
    if (isUtilityNode(helpers, src) || isUtilityNode(helpers, tgt)) continue;
    if (isTestOrExampleNode(src) || isTestOrExampleNode(tgt)) continue;

    outDegree.set(src.id, (outDegree.get(src.id) ?? 0) + 1);
    inDegree.set(tgt.id, (inDegree.get(tgt.id) ?? 0) + 1);
    const callers = directCallersByTarget.get(tgt.id) ?? new Set<string>();
    callers.add(src.id);
    directCallersByTarget.set(tgt.id, callers);
  }

  return { inDegree, outDegree, directCallersByTarget, testFilesLeftOut: leftOutTestFiles.size };
}

function measureHighImpact(graph: GraphIR): {
  hotspots: HighBlastRadiusDetail[];
  testFilesLeftOut: number;
} {
  const nodeMap = new Map<string, GraphNode>(graph.nodes.map((n) => [n.id, n]));
  const totalFiles = Math.max(1, graph.stats.totalFiles);
  const directThreshold = Math.max(8, Math.round(Math.sqrt(totalFiles) * 1.5));
  const minCandidateInDegree = totalFiles <= 250 ? 3 : directThreshold;

  const helpers = sharedHelperIds(graph);
  const { inDegree, outDegree, directCallersByTarget, testFilesLeftOut } = tallyImporters(
    graph,
    nodeMap,
    helpers,
  );

  // Evaluate top 40 candidate business-logic, server, API, auth, billing, or data-access modules
  const candidates = graph.nodes
    .filter(
      (node) =>
        isCodeNode(node) &&
        !isExemptHotspotModule(helpers, node) &&
        (inDegree.get(node.id) ?? 0) >= minCandidateInDegree,
    )
    .sort((a, b) => {
      const scoreA = (inDegree.get(a.id) ?? 0) * 2 + (outDegree.get(a.id) ?? 0);
      const scoreB = (inDegree.get(b.id) ?? 0) * 2 + (outDegree.get(b.id) ?? 0);
      return scoreB - scoreA || compareLex(a.id, b.id);
    })
    .slice(0, 40);

  const hotspots: HighBlastRadiusDetail[] = [];

  for (const node of candidates) {
    const blast: BlastRadiusResult = computeBlastRadius(graph, {
      changedNodeIds: [node.id],
      maxUpstreamHops: 3,
      maxDownstreamHops: 1,
    });

    const marked = new Set(blast.testImpact?.nodeIds);
    let upstreamCount = 0;
    for (const [id, impact] of Object.entries(blast.impactByNodeId)) {
      if (impact.direction === "upstream" && !marked.has(id)) {
        upstreamCount += 1;
      }
    }

    if (upstreamCount < 2) continue;

    const impactedRoutes = blast.impactedRoutes
      .filter((id) => id !== node.id)
      .map((id) => formatNodeRef(nodeMap.get(id), id));
    const impactedApiRoutes = blast.impactedApiRoutes
      .filter((id) => id !== node.id)
      .map((id) => formatNodeRef(nodeMap.get(id), id));
    const impactedTables = blast.impactedTables.map((id) => nodeMap.get(id)?.label ?? id);
    const impactedExternals = blast.impactedExternals.map((id) => nodeMap.get(id)?.label ?? id);

    const routeSurfaces = impactedRoutes.length + impactedApiRoutes.length;
    const tableCount = impactedTables.length;
    const impactCount = Math.max(0, blast.subgraphNodeIds.length - 1 - marked.size);

    const directCallers = [...(directCallersByTarget.get(node.id) ?? new Set<string>())]
      .map((id) => formatNodeRef(nodeMap.get(id), id))
      .sort(compareLex);

    const directCount = directCallers.length;

    const qualifies =
      directCount >= directThreshold ||
      (totalFiles <= 250 &&
        directCount >= 3 &&
        blast.riskLevel === "high" &&
        tableCount >= 2 &&
        routeSurfaces >= 2);

    if (!qualifies) continue;

    const severity: "high" | "medium" =
      routeSurfaces >= 3 ||
      tableCount >= 2 ||
      directCount >= Math.round(directThreshold * 2) ||
      (routeSurfaces >= 2 && tableCount >= 1)
        ? "high"
        : "medium";

    hotspots.push({
      nodeId: node.id,
      filePath: formatNodeRef(node, node.id),
      label: node.label,
      severity,
      impactCount,
      upstreamCount,
      impactedRoutes,
      impactedApiRoutes,
      impactedTables,
      ...(blast.tableQueryEvidence
        ? {
            tableQueryEvidence: {
              ...blast.tableQueryEvidence,
              impactedTableIds: blast.impactedTables,
            },
          }
        : {}),
      impactedExternals,
      directCallers,
      crossedDomains: blast.crossedDomains,
      exportedSymbols: node.exportedSymbols,
    });
  }

  hotspots.sort((a, b) => {
    const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (sevDiff !== 0) return sevDiff;
    const impactDiff = b.impactCount - a.impactCount;
    if (impactDiff !== 0) return impactDiff;
    const surfaceDiff =
      b.impactedRoutes.length +
      b.impactedApiRoutes.length -
      (a.impactedRoutes.length + a.impactedApiRoutes.length);
    if (surfaceDiff !== 0) return surfaceDiff;
    return compareLex(a.filePath, b.filePath);
  });
  return { hotspots, testFilesLeftOut };
}

export function findHighBlastRadiusHotspots(graph: GraphIR): HighBlastRadiusDetail[] {
  return measureHighImpact(graph).hotspots;
}

export function detectCrossDomainTangles(
  graph: GraphIR,
  cycleEdgeIds?: ReadonlySet<string>,
): {
  crossDomainEdgeCount: number;
  tangles: CrossDomainTangleDetail[];
} {
  const { crossDomainEdgeCount, tangles } = findTanglesWithLinkKinds(graph, cycleEdgeIds);
  return {
    crossDomainEdgeCount,
    tangles: tangles.map((tangle) => ({
      ...tangle,
      edges: tangle.edges.map(({ kind, ...edge }) => edge),
    })),
  };
}

export type TangleWithLinkKinds = Omit<CrossDomainTangleDetail, "edges"> & {
  edges: Array<CrossDomainTangleDetail["edges"][number] & { kind: EdgeKind }>;
};

export function findTanglesWithLinkKinds(graph: GraphIR, cycleEdgeIds?: ReadonlySet<string>) {
  const nodeMap = new Map<string, GraphNode>(graph.nodes.map((n) => [n.id, n]));
  const domainNames = areaDisplayNames(graph.domains);
  const knownCycleEdges =
    cycleEdgeIds ?? new Set(detectCycles(graph, { excludeUtilities: true }).cycleEdgeIds);

  const helpers = sharedHelperIds(graph);
  const directedEdgesByPair = new Map<string, GraphEdge[]>();
  let totalModuleEdges = 0;
  let crossDomainEdgeCount = 0;

  for (const edge of graph.edges) {
    if (edge.typeOnly === true) continue;
    const src = nodeMap.get(edge.source);
    const tgt = nodeMap.get(edge.target);
    if (!src || !tgt) continue;
    if (!isCodeNode(src) || !isCodeNode(tgt)) continue;
    if (isUtilityNode(helpers, src) || isUtilityNode(helpers, tgt)) continue;
    if (isTestOrExampleNode(src) || isTestOrExampleNode(tgt)) continue;

    totalModuleEdges += 1;
    if (!src.domainId || !tgt.domainId || src.domainId === tgt.domainId) continue;

    crossDomainEdgeCount += 1;
    const dirKey = `${src.domainId}->${tgt.domainId}`;
    const list = directedEdgesByPair.get(dirKey) ?? [];
    list.push(edge);
    directedEdgesByPair.set(dirKey, list);
  }

  const visitedUndirectedPairs = new Set<string>();
  const tangles: TangleWithLinkKinds[] = [];

  const sortedDirKeys = [...directedEdgesByPair.keys()].sort(compareLex);
  for (const dirKey of sortedDirKeys) {
    const [fromDomain, toDomain] = dirKey.split("->");
    if (!fromDomain || !toDomain) continue;

    const [pairA, pairB] =
      compareLex(fromDomain, toDomain) <= 0 ? [fromDomain, toDomain] : [toDomain, fromDomain];
    const undirectedKey = `${pairA}<->${pairB}`;
    if (visitedUndirectedPairs.has(undirectedKey)) continue;
    visitedUndirectedPairs.add(undirectedKey);

    const forwardEdges = directedEdgesByPair.get(`${pairA}->${pairB}`) ?? [];
    const reverseEdges = directedEdgesByPair.get(`${pairB}->${pairA}`) ?? [];
    const bidirectional = forwardEdges.length > 0 && reverseEdges.length > 0;
    const totalEdges = forwardEdges.length + reverseEdges.length;

    const involvesSharedLayer = isSharedArea(pairA) || isSharedArea(pairB);
    const edgeDensity = totalModuleEdges > 0 ? totalEdges / totalModuleEdges : 0;

    // Flag only meaningful bidirectional coupling between peer feature domains,
    // normalized by total module-to-module edges and excluding shared/foundation layers.
    const isTangle =
      bidirectional &&
      !involvesSharedLayer &&
      totalEdges >= MIN_TANGLE_EDGE_COUNT &&
      edgeDensity >= MIN_TANGLE_EDGE_RATIO;
    if (!isTangle) continue;

    const combinedEdges = [...forwardEdges, ...reverseEdges].sort(
      (a, b) => compareLex(a.source, b.source) || compareLex(a.target, b.target),
    );
    // Calls between the same two files don't make their import loop a separate tangle.
    const cycleEdge = combinedEdges.find((edge) => knownCycleEdges.has(edge.id));
    if (
      cycleEdge &&
      combinedEdges.every(
        (edge) =>
          (edge.source === cycleEdge.source && edge.target === cycleEdge.target) ||
          (edge.source === cycleEdge.target && edge.target === cycleEdge.source),
      )
    ) {
      continue;
    }
    const affectedFileSet = new Set<string>();
    const formattedEdges = combinedEdges.map((edge) => {
      const sourceRef = formatNodeRef(nodeMap.get(edge.source), edge.source);
      const targetRef = formatNodeRef(nodeMap.get(edge.target), edge.target);
      affectedFileSet.add(sourceRef);
      affectedFileSet.add(targetRef);
      return {
        kind: edge.kind,
        ...(edge.kind === "db_query" && edge.confidence === "inferred"
          ? { likelyQuery: true as const }
          : {}),
        sourceRef,
        targetRef,
        symbols: [...new Set(edge.symbols)].sort(compareLex),
        ...(edge.line !== undefined ? { line: edge.line } : {}),
      };
    });

    tangles.push({
      domainAId: pairA,
      domainALabel: areaDisplayName(domainNames, pairA),
      domainBId: pairB,
      domainBLabel: areaDisplayName(domainNames, pairB),
      bidirectional,
      edgeCount: totalEdges,
      edges: formattedEdges,
      affectedFiles: [...affectedFileSet].sort(compareLex),
    });
  }

  tangles.sort((a, b) => {
    if (a.bidirectional !== b.bidirectional) return a.bidirectional ? -1 : 1;
    if (b.edgeCount !== a.edgeCount) return b.edgeCount - a.edgeCount;
    return compareLex(a.domainAId, b.domainAId) || compareLex(a.domainBId, b.domainBId);
  });

  return { crossDomainEdgeCount, tangles };
}

export function describeServerCodeProof(
  leak: ClientToServerLeakDetail,
  limits: { tables?: number; clients?: number } = {},
): string[] {
  const capped = (items: string[], max: number | undefined) =>
    max === undefined ? items : items.slice(0, max);
  const cappedWithCount = (items: string[], max: number | undefined) =>
    max === undefined || items.length <= max
      ? items
      : [...items.slice(0, max), `${items.length - max} more`];
  const proof: string[] = [];
  const certainTables = leak.targetTables.filter(
    (table) => !leak.likelyTargetTables?.includes(table),
  );
  if (certainTables.length > 0) {
    proof.push(`queries ${joinList(capped(certainTables, limits.tables))}`);
  }
  if (leak.targetServerClients.length > 0) {
    proof.push(
      `loads the server client ${joinList(cappedWithCount(leak.targetServerClients, limits.clients))}`,
    );
  }
  if (leak.targetServerOnlyMark) {
    proof.push(
      `has a server-only mark (it loads "server-only" or one of the Node.js built-in modules GitTopo counts as server only, such as fs or net)`,
    );
  }
  return proof;
}

/**
 * How the client file loads the target. The map holds the names of a static import, "import()" for
 * a dynamic import, and "*" for a side-effect import, a require() call or an `export * from` (see
 * analyzeRepository in packages/analyzer/src/analyze.ts). The "*" mark cannot tell these apart, so
 * it reads only "loads". With `namesHidden` (see mapHidesLinkNames) the map cannot show which of
 * these it is, so the text says only "imports".
 */
export function describeHowImported(
  leak: ClientToServerLeakDetail,
  options: { namesHidden?: boolean } = {},
): string {
  if (options.namesHidden) return `imports ${leak.targetRef}`;
  const ways: string[] = [];
  if (importedNames(leak).length > 0) ways.push(`imports ${leak.targetRef}`);
  if (leak.symbols.includes("import()"))
    ways.push(`loads ${leak.targetRef} with a dynamic import()`);
  if (leak.symbols.includes("*")) ways.push(`loads ${leak.targetRef}`);
  if (ways.length === 0) ways.push(`imports ${leak.targetRef}`);
  return joinList(ways);
}

/**
 * The client file calls the database itself, such as `prisma.user.count()`, rather than importing a
 * table object. A Prisma model has no table object to import, so a link to a table defined in a
 * Prisma schema is a call even when the map holds only the model, as for `prisma.user[op]()`.
 */
export function leakCallsDatabase(leak: ClientToServerLeakDetail): boolean {
  return (
    leak.reason === "db_table" &&
    (leak.symbols.some((s) => s.includes(".")) || leak.targetRef.endsWith(".prisma"))
  );
}

/**
 * The map holds an import link from the client file to the table, so the client imports a table
 * object. The analyzer links a file to a table only for a database call (a db_query link), so
 * such a link comes from a map made another way, and a db_query link without a proven call reads
 * only "uses the database table".
 */
export function leakImportsTable(leak: ClientToServerLeakDetail): boolean {
  return leak.reason === "db_table" && leak.edgeKind === "import";
}

export function describeDatabaseTableUse(
  leak: ClientToServerLeakDetail,
  namesHidden = false,
): string {
  const table = leak.targetTables[0] ?? leak.targetRef;
  if (leak.queryNote) {
    return `${leak.likelyOnly ? "may use" : "uses"} the database table ${table} (defined in ${leak.targetRef})`;
  }
  if (namesHidden) return `uses the database table ${table} (defined in ${leak.targetRef})`;
  if (leakCallsDatabase(leak)) {
    return `calls the database itself on table ${table} (defined in ${leak.targetRef})`;
  }
  if (leakImportsTable(leak)) {
    return `imports the database table ${table} (defined in ${leak.targetRef})`;
  }
  return `uses the database table ${table} (defined in ${leak.targetRef})`;
}

/**
 * True when the names on the map's import and query links cannot be read. A map made with hidden
 * names (`redacted: true`) holds a salted hash in place of every name on every link except a
 * server client link (sdk_call): the imported names, the "import()" mark of a dynamic import, the
 * "*" mark of a whole-module load, and the "model.operation" of a database call alike (see
 * redactGraphIR in packages/analyzer/src/redactor.ts). The salt is not kept, so no reader can tell
 * a name from a mark or a database call from a table import on such a map.
 */
export function mapHidesLinkNames(graph: GraphIR): boolean {
  return graph.redacted === true;
}

function importedNames(leak: ClientToServerLeakDetail): string[] {
  return leak.symbols.filter((s) => s !== "*" && s !== "import()");
}

/**
 * The names the map holds for the client's static imports of the target. For a named import the
 * map holds the exported name (`import { fmt as f }` holds fmt); for a default or namespace import
 * it holds the local name (`import p from` holds p, `import * as u from` holds u); a name used only
 * as a type can sit beside value names (see analyzeRepository in packages/analyzer/src/analyze.ts).
 * The map cannot tell these apart, so the text lists them as names in the imports and never says
 * the target exports them.
 */
function describeImportNames(leak: ClientToServerLeakDetail, namesHidden: boolean): string {
  const names = namesHidden ? [] : importedNames(leak);
  return names.length > 0 ? ` Names in its imports of ${leak.targetRef}: ${joinList(names)}.` : "";
}

/**
 * What GitTopo cannot tell about an import of server code, and what to do to be safe. GitTopo reads
 * source files and never runs the app's build, so it states nothing about what a build keeps or drops.
 */
function describeServerImportLimit(leak: ClientToServerLeakDetail, namesHidden: boolean): string {
  const names = namesHidden ? [] : importedNames(leak);
  const keep = `keep the server code in a file that no "use client" file imports or loads`;
  const call =
    names.length > 0
      ? "; if the imported code runs server code itself, call it through a server route or Server Action instead"
      : "";
  return `GitTopo reads the source and does not run the build, so it cannot tell whether a build keeps that server code out of the browser. To be safe, ${keep}${call}.`;
}

function buildBoundaryLeakSummary(leak: ClientToServerLeakDetail, namesHidden: boolean): string {
  if (leak.reason === "db_table") {
    return `"use client" file ${leak.sourceRef} ${describeDatabaseTableUse(leak, namesHidden)}.${leak.queryNote ? ` ${leak.queryNote}` : ""} GitTopo counts database tables as server code. To be safe, use database tables only in server code and call that code through a server route or Server Action.`;
  }
  if (leak.reason === "api_route") {
    const how = describeHowImported(
      { ...leak, targetRef: `API route ${leak.targetRef}` },
      { namesHidden },
    );
    return `"use client" file ${leak.sourceRef} ${how} directly instead of calling it over HTTP or a Server Action.${leak.queryNote ? ` ${leak.queryNote}` : ""}`;
  }
  if (leak.reason === "server_sdk") {
    const reason = findServerClientRule(leak.targetNodeId)?.reason ?? "";
    const names = namesHidden ? [] : importedNames(leak);
    const held =
      names.length > 0 ? ` The map holds these names for that link: ${joinList(names)}.` : "";
    return `"use client" file ${leak.sourceRef} loads ${leak.targetRef}, which GitTopo counts as a server client.${held} ${reason}`.trim();
  }
  const proof = describeServerCodeProof(leak, { tables: 3, clients: 2 });
  if (leak.queryNote && leak.likelyOnly)
    return `"use client" file ${leak.sourceRef} ${describeHowImported(leak, { namesHidden })}. ${leak.queryNote}`;
  const introduction = `"use client" file ${leak.sourceRef} ${describeHowImported(leak, { namesHidden })}`;
  const names = describeImportNames(leak, namesHidden);
  const limit = describeServerImportLimit(leak, namesHidden);
  if (leak.queryNote) return `${introduction}.${names} ${leak.queryNote} ${limit}`;
  return `${introduction}, which holds server code: it ${joinList(proof)}.${names} ${limit}`;
}

function buildBoundaryLeakTitle(leak: ClientToServerLeakDetail): string {
  if (leak.likelyOnly) {
    return `Possible client-to-server leak: ${leak.sourceRef} -> ${leak.targetRef}`;
  }
  if (leak.reason === "db_table") {
    return `Client file uses a database table: ${leak.sourceRef} -> ${leak.targetTables[0] ?? leak.targetRef}`;
  }
  return `Client file imports server code: ${leak.sourceRef} -> ${leak.targetRef}`;
}

function describeHotspotTableCount(hotspot: HighBlastRadiusDetail): string {
  const count = pluralize(hotspot.impactedTables.length, "database table");
  const likely = hotspot.tableQueryEvidence?.likelyOnlyTableIds.length;
  return likely ? `${count} (${likely} based only on likely queries, not proven)` : count;
}

function buildHighBlastSummary(hotspot: HighBlastRadiusDetail): string {
  const highlights: string[] = [];
  if (hotspot.impactedRoutes.length > 0) {
    highlights.push(pluralize(hotspot.impactedRoutes.length, "page"));
  }
  if (hotspot.impactedApiRoutes.length > 0) {
    highlights.push(pluralize(hotspot.impactedApiRoutes.length, "API endpoint"));
  }
  if (hotspot.impactedTables.length > 0) {
    highlights.push(describeHotspotTableCount(hotspot));
  }

  const examples: string[] = [
    ...hotspot.impactedRoutes.slice(0, 2),
    ...hotspot.impactedApiRoutes.slice(0, 1),
  ].slice(0, 3);
  const exampleSuffix = examples.length > 0 ? `, including ${joinList(examples)}` : "";

  if (highlights.length > 0) {
    return `Editing ${hotspot.filePath} affects ${hotspot.impactCount} connected files and services (${joinList(highlights)})${exampleSuffix}.`;
  }
  return `Editing ${hotspot.filePath} affects ${hotspot.upstreamCount} dependent files (${hotspot.impactCount} connected items total)${exampleSuffix}.`;
}

function buildHealthSummary(metrics: RepoHealthMetrics): string {
  const parts: string[] = [];
  if (metrics.clientToServerLeaks > 0) {
    const likely = metrics.likelyClientToServerLeaks ?? 0;
    const certain = metrics.clientToServerLeaks - likely;
    if (certain) parts.push(pluralize(certain, "client-to-server boundary leak"));
    if (likely)
      parts.push(
        `${pluralize(likely, "possible client-to-server boundary leak")} based only on likely queries (not proven)`,
      );
  }
  if (metrics.circularDeps > 0) {
    parts.push(pluralize(metrics.circularDeps, "circular import loop"));
  }
  if (metrics.highBlastRadiusFiles > 0) {
    parts.push(pluralize(metrics.highBlastRadiusFiles, "high-impact file"));
  }

  if (parts.length === 0) {
    return `No client-to-server leaks, circular imports, or high-impact hotspots across ${pluralize(metrics.totalFiles, "file")}.`;
  }

  return `Found ${joinList(parts)} across ${pluralize(metrics.totalFiles, "file")}.`;
}

export function scoreRepoHealth(graph: GraphIR): RepoHealthScore {
  const nodeMap = new Map<string, GraphNode>(graph.nodes.map((n) => [n.id, n]));

  const leaks = detectClientToServerLeaks(graph);
  const unconfirmedLeakCount = detectUnconfirmedClientToServerLeaks(graph).length;
  const cycleReport = detectCycles(graph, { excludeUtilities: true });
  const { hotspots, testFilesLeftOut } = measureHighImpact(graph);
  const testClientFilesLeftOut = countTestClientFilesLeftOut(graph);
  const { crossDomainEdgeCount, tangles } = findTanglesWithLinkKinds(
    graph,
    new Set(cycleReport.cycleEdgeIds),
  );
  const aiSdksDetected = detectAiSdks(graph);

  const totalRoutes = graph.nodes.filter(
    (n) => n.kind === "route" || n.kind === "api_route" || n.kind === "server_action",
  ).length;
  const totalTables = graph.nodes.filter((n) => n.kind === "db_table").length;

  const totalFiles = Math.max(1, graph.stats.totalFiles);
  const issues: RepoHealthIssue[] = [];

  // 1. Client-to-server boundary leaks
  // Deduplicate point deductions by unique leaked server target module and prioritize
  // surfacing one representative issue per unique leaked server target first.
  const leaksByTarget = new Map<string, ClientToServerLeakDetail[]>();
  for (const leak of leaks) {
    const group = leaksByTarget.get(leak.targetNodeId) ?? [];
    group.push(leak);
    leaksByTarget.set(leak.targetNodeId, group);
  }
  const orderedTargetGroups = [...leaksByTarget.values()].sort(
    (a, b) =>
      b.length - a.length ||
      compareLex(a[0]?.targetRef ?? "", b[0]?.targetRef ?? "") ||
      compareLex(a[0]?.sourceRef ?? "", b[0]?.sourceRef ?? ""),
  );
  const prioritizedLeaks: ClientToServerLeakDetail[] = [];
  for (const group of orderedTargetGroups) {
    if (group[0]) {
      prioritizedLeaks.push(group[0]);
    }
  }
  for (const group of orderedTargetGroups) {
    for (let i = 1; i < group.length; i += 1) {
      const extra = group[i];
      if (extra) {
        prioritizedLeaks.push(extra);
      }
    }
  }

  const perTargetLeakPts = computeLeakPerTargetDeduction(totalFiles);
  const penalizedTargets = new Set<string>();
  let leakPointsUsed = 0;
  for (const leak of prioritizedLeaks.slice(0, 10)) {
    let pointsDeducted = 0;
    if (!penalizedTargets.has(leak.targetNodeId)) {
      penalizedTargets.add(leak.targetNodeId);
      pointsDeducted = Math.min(
        perTargetLeakPts,
        Math.max(0, MAX_BOUNDARY_LEAK_DEDUCTION - leakPointsUsed),
      );
      leakPointsUsed += pointsDeducted;
    }

    issues.push({
      id: `boundary_leak:${leak.sourceRef}->${leak.targetRef}`,
      severity: "critical",
      category: "boundary_leak",
      title: buildBoundaryLeakTitle(leak),
      summary: buildBoundaryLeakSummary(leak, mapHidesLinkNames(graph)),
      ...(leak.likelyOnly ? { likelyOnly: true } : {}),
      affectedFiles: [...new Set([leak.sourceRef, leak.targetRef])],
      impactCount: 1 + leak.targetTables.length + leak.targetServerClients.length,
      pointsDeducted,
    });
  }

  // 2. Circular dependency loops (size-normalized by total repo files)
  const displayedCycles = cycleReport.cycles.slice(0, 10);
  const totalCycleDeduction = computeCycleDeductionTotal(cycleReport.cycles.length, totalFiles);
  const baseCyclePts =
    displayedCycles.length > 0 ? Math.floor(totalCycleDeduction / displayedCycles.length) : 0;
  const cycleRemainder =
    displayedCycles.length > 0 ? totalCycleDeduction % displayedCycles.length : 0;

  for (let i = 0; i < displayedCycles.length; i += 1) {
    const cycle = displayedCycles[i];
    if (!cycle) continue;
    const files = cycle.map((id) => formatNodeRef(nodeMap.get(id), id));
    const severity: RepoHealthIssueSeverity = files.length >= 4 ? "critical" : "high";
    const pointsDeducted = baseCyclePts + (i < cycleRemainder ? 1 : 0);

    const preview =
      files.length <= 3
        ? files.join(" <-> ")
        : `${files.slice(0, 3).join(" <-> ")} (+${files.length - 3} more)`;
    issues.push({
      id: `circular_dep:${files.join("+")}`,
      severity,
      category: "circular_dep",
      title: `Circular import loop across ${pluralize(files.length, "file")}: ${preview}`,
      summary: `${joinList(files.slice(0, 4))} import each other in a loop, which can cause undefined exports at startup and makes safe refactors harder.`,
      affectedFiles: files,
      impactCount: files.length,
      pointsDeducted,
    });
  }

  // 3. High blast-radius files (capped at -12)
  let blastPointsUsed = 0;
  for (const hotspot of hotspots.slice(0, 5)) {
    const rawPts = hotspot.severity === "high" ? 4 : 3;
    const pointsDeducted = Math.min(
      rawPts,
      Math.max(0, MAX_HIGH_BLAST_DEDUCTION - blastPointsUsed),
    );
    blastPointsUsed += pointsDeducted;

    const surfaceParts: string[] = [];
    if (hotspot.impactedRoutes.length > 0) {
      surfaceParts.push(pluralize(hotspot.impactedRoutes.length, "page"));
    }
    if (hotspot.impactedApiRoutes.length > 0) {
      surfaceParts.push(pluralize(hotspot.impactedApiRoutes.length, "API endpoint"));
    }
    if (hotspot.impactedTables.length > 0) {
      surfaceParts.push(describeHotspotTableCount(hotspot));
    }
    const titleDetail =
      surfaceParts.length > 0
        ? `affects ${joinList(surfaceParts)}`
        : `used by ${pluralize(hotspot.upstreamCount, "file")}`;

    const affectedFiles = [
      hotspot.filePath,
      ...hotspot.impactedRoutes,
      ...hotspot.impactedApiRoutes,
      ...hotspot.directCallers,
    ];
    const uniqueAffected = [...new Set(affectedFiles)].slice(0, 8);

    issues.push({
      id: `high_blast_radius:${hotspot.filePath}`,
      severity: hotspot.severity,
      category: "high_blast_radius",
      title: `High-impact file: ${hotspot.filePath} ${titleDetail}`,
      summary: buildHighBlastSummary(hotspot),
      affectedFiles: uniqueAffected,
      impactCount: hotspot.impactCount,
      pointsDeducted,
    });
  }

  // 4. Cross-domain tangles (capped at -12)
  let tanglePointsUsed = 0;
  for (const tangle of tangles.slice(0, 5)) {
    const severity: RepoHealthIssueSeverity =
      tangle.bidirectional && tangle.edgeCount >= 4 ? "high" : "medium";
    const rawPts = 4;
    const pointsDeducted = Math.min(
      rawPts,
      Math.max(0, MAX_CROSS_DOMAIN_DEDUCTION - tanglePointsUsed),
    );
    tanglePointsUsed += pointsDeducted;

    const importsOnly = tangle.edges.every((edge) => isSourceImport(edge.kind));
    const link = importsOnly ? "import" : "connection";
    const title = tangle.bidirectional
      ? `Two-way coupling between ${tangle.domainALabel} and ${tangle.domainBLabel}`
      : `Heavy coupling between ${tangle.domainALabel} and ${tangle.domainBLabel} (${pluralize(tangle.edgeCount, link)})`;
    const summary = tangle.bidirectional
      ? `${tangle.domainALabel} and ${tangle.domainBLabel} ${importsOnly ? "import directly from" : "depend on"} each other across ${pluralize(tangle.edgeCount, "connection")}, making changes in either area prone to unintended side effects.`
      : `${tangle.domainALabel} and ${tangle.domainBLabel} share ${pluralize(tangle.edgeCount, `direct cross-area ${link}`)}, coupling both feature areas directly.`;

    issues.push({
      id: `cross_domain_tangle:${tangle.domainAId}<->${tangle.domainBId}`,
      severity,
      category: "cross_domain_tangle",
      title,
      summary,
      affectedFiles: tangle.affectedFiles.slice(0, 10),
      impactCount: tangle.edgeCount,
      pointsDeducted,
    });
  }

  issues.sort((a, b) => {
    const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (sevDiff !== 0) return sevDiff;
    const ptsDiff = b.pointsDeducted - a.pointsDeducted;
    if (ptsDiff !== 0) return ptsDiff;
    const impactDiff = b.impactCount - a.impactCount;
    if (impactDiff !== 0) return impactDiff;
    return compareLex(a.id, b.id);
  });

  const totalDeduction = issues.reduce((acc, issue) => acc + issue.pointsDeducted, 0);
  const score = Math.max(0, Math.min(100, Math.round(100 - totalDeduction)));
  const grade = computeHealthGrade(score);

  const likelyClientToServerLeaks = leaks.filter((leak) => leak.likelyOnly).length;
  const metrics: RepoHealthMetrics = {
    clientToServerLeaks: leaks.length,
    ...(likelyClientToServerLeaks ? { likelyClientToServerLeaks } : {}),
    circularDeps: cycleReport.cycles.length,
    highBlastRadiusFiles: hotspots.length,
    crossDomainEdges: crossDomainEdgeCount,
    totalFiles: graph.stats.totalFiles,
    totalRoutes,
    totalTables,
    aiSdksDetected,
    ...(testFilesLeftOut > 0 ? { testFilesLeftOut } : {}),
    ...(testClientFilesLeftOut > 0 ? { testClientFilesLeftOut } : {}),
  };

  let summary = buildHealthSummary(metrics);
  if (
    issues.length > 0 &&
    metrics.clientToServerLeaks === 0 &&
    metrics.circularDeps === 0 &&
    metrics.highBlastRadiusFiles === 0
  ) {
    summary = `Found ${pluralize(tangles.length, "cross-feature coupling issue")} across ${pluralize(metrics.totalFiles, "file")}.`;
  }
  if (unconfirmedLeakCount > 0) {
    summary = `${summary} ${describeUnconfirmedClientToServerLeaks(unconfirmedLeakCount)}`;
  }
  if (testFilesLeftOut > 0) {
    summary = `${summary} ${describeTestFilesLeftOut(testFilesLeftOut)}`;
  }
  if (testClientFilesLeftOut > 0) {
    summary = `${summary} ${describeTestClientFilesLeftOut(testClientFilesLeftOut)}`;
  }

  return {
    score,
    grade,
    summary,
    metrics,
    issues,
    unconfirmedClientToServerLeaks: unconfirmedLeakCount,
  };
}
