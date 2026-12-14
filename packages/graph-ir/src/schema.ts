import { z } from "zod";

export const GRAPH_IR_SCHEMA_VERSION = "1.1.0" as const;
export const READABLE_GRAPH_IR_SCHEMA_VERSIONS = ["1.0.0", "1.1.0"] as const;
export const MAX_MOUNTED_NODES = 150 as const;

export const ArchLaneSchema = z.enum(["ui", "api", "domain", "data", "external"]);
export type ArchLane = z.infer<typeof ArchLaneSchema>;

export const ARCH_LANE_PARTITION: Record<ArchLane, number> = {
  ui: 0,
  api: 1,
  domain: 2,
  data: 3,
  external: 4,
};

export const NodeKindSchema = z.enum([
  "app",
  "domain",
  "route",
  "api_route",
  "server_action",
  "component",
  "service",
  "utility",
  "db_table",
  "external_sdk",
  "file",
]);
export type NodeKind = z.infer<typeof NodeKindSchema>;

export const EdgeKindSchema = z.enum([
  "import",
  "route_call",
  "server_action_call",
  "db_query",
  "fk_relation",
  "sdk_call",
]);
export type EdgeKind = z.infer<typeof EdgeKindSchema>;

export const EdgeConfidenceSchema = z.enum(["deterministic", "inferred"]);
export type EdgeConfidence = z.infer<typeof EdgeConfidenceSchema>;

export const HttpMethodSchema = z.enum([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);
export type HttpMethod = z.infer<typeof HttpMethodSchema>;

export const DirectiveSchema = z.enum(["use_client", "use_server"]);
export type Directive = z.infer<typeof DirectiveSchema>;

export const GraphNodeSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1),
    kind: NodeKindSchema,
    lane: ArchLaneSchema,
    filePath: z.string().min(1).optional(),
    domainId: z.string().min(1).optional(),
    appId: z.string().min(1).optional(),
    exportedSymbols: z.array(z.string().min(1)),
    loc: z.number().int().nonnegative().optional(),
    directive: DirectiveSchema.optional(),
    httpMethods: z.array(HttpMethodSchema).optional(),
    isUtility: z.boolean().optional(),
    /**
     * True when the file can run only on the server: it imports "server-only", or at run time it
     * imports a Node module that browser builds cannot provide (see server-code-rule.ts).
     */
    serverOnly: z.boolean().optional(),
    /**
     * True when the file is a test file. Imports from it do not make another file high-impact, and
     * change impact lists it under its own heading while keeping it in the impact.
     */
    testFile: z.boolean().optional(),
    /**
     * True when the file is test material by isTestMaterialPath in health-score.ts: in a test,
     * story or fixture folder, or with a test or story name, and not a file that isServedByNextjs
     * calls served. Meant for maps with hidden names, which no longer hold folder and file names.
     * The client-to-server check reads this field when the map's `redacted` flag is true, and reads
     * the path and ignores this field when the flag is false or absent; the flag alone picks the
     * rule. A map with hidden names is read as its writer made it: someone who edits one by hand
     * can hide a warning with this mark, as they could by deleting a link. The same holds for a map
     * that keeps real paths and says `redacted: true`, which only a hand edit makes.
     */
    testMaterial: z.boolean().optional(),
    /**
     * Marks for maps with hidden names. Each says what a rule of the readers decided from the real
     * name before it was hidden. They are read only when the map's `redacted` flag is true, and
     * then only add to what the names in the map still show; on other maps they are ignored.
     * A map with hidden names is read as its writer made it: a hand edit that sets one of these
     * marks changes the answer, as deleting a link does.
     * `helperName`: the path is named like a shared helper (matchesHelperName in helper-rule.ts).
     */
    helperName: z.boolean().optional(),
    /** The path is in a test, story, fixture or example folder or has a test or story name (isTestOrExamplePath in health-score.ts). */
    testOrExample: z.boolean().optional(),
    /** The path or the area names a file that is never a high-impact file (isHotspotExemptName in health-score.ts). */
    hotspotExemptName: z.boolean().optional(),
    /** The path holds a name that raises the risk of a change (hasSensitiveName in blast-radius.ts). */
    sensitiveName: z.boolean().optional(),
    /** The outside package is an AI package (KNOWN_AI_SDK_IDS in health-score.ts). */
    aiSdk: z.boolean().optional(),
    summary: z.string().max(400).optional(),
    blobSha: z.string().min(7).max(64).optional(),
  })
  .strict();

export type GraphNode = z.infer<typeof GraphNodeSchema>;

export const GraphEdgeSchema = z
  .object({
    id: z.string().min(1),
    source: z.string().min(1),
    target: z.string().min(1),
    kind: EdgeKindSchema,
    confidence: EdgeConfidenceSchema,
    symbols: z.array(z.string().min(1)),
    line: z.number().int().positive().optional(),
    /** True when every name behind this link is used only as a type, so TypeScript removes it. */
    typeOnly: z.boolean().optional(),
    /**
     * On a map with hidden names (`redacted: true`): this link to an outside package uses names
     * that prove server code (isServerClientUse in server-code-rule.ts). See the marks of GraphNode.
     */
    serverClientUse: z.boolean().optional(),
  })
  .strict();

export type GraphEdge = z.infer<typeof GraphEdgeSchema>;

export const GraphDomainSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1),
    appId: z.string().min(1).optional(),
    lane: ArchLaneSchema,
    summary: z.string().max(400).optional(),
    nodeCount: z.number().int().nonnegative(),
    /**
     * On a map with hidden names (`redacted: true`): the area is a shared or foundation area
     * (isSharedArea in health-score.ts). See the marks of GraphNode.
     */
    sharedArea: z.boolean().optional(),
  })
  .strict();

export type GraphDomain = z.infer<typeof GraphDomainSchema>;

export const RepoMetaSchema = z
  .object({
    owner: z.string().min(1),
    name: z.string().min(1),
    commitSha: z.string().min(7).max(64),
    defaultBranch: z.string().min(1).optional(),
    ref: z.string().min(1).optional(),
  })
  .strict();

export type RepoMeta = z.infer<typeof RepoMetaSchema>;

export const GraphStatsSchema = z
  .object({
    totalFiles: z.number().int().nonnegative(),
    totalNodes: z.number().int().nonnegative(),
    totalEdges: z.number().int().nonnegative(),
    truncated: z.boolean(),
    droppedCodeFiles: z.number().int().positive().safe().optional(),
    skippedFolders: z.number().int().positive().safe().optional(),
    ignoredFiles: z.number().int().positive().safe().optional(),
    skippedLinks: z.number().int().positive().safe().optional(),
    otherTypeFiles: z.number().int().positive().safe().optional(),
    unparsedFiles: z.number().int().positive().safe().optional(),
    unreadableFiles: z.number().int().positive().safe().optional(),
    unreadableFolders: z.number().int().positive().safe().optional(),
    unreadablePackageJsons: z.number().int().positive().safe().optional(),
    unreadableTsconfigs: z.number().int().positive().safe().optional(),
    unmatchedPackages: z.number().int().positive().safe().optional(),
    stoppedChains: z.number().int().positive().safe().optional(),
  })
  .strict();

export type GraphStats = z.infer<typeof GraphStatsSchema>;

export const GraphIRSchema = z
  .object({
    schemaVersion: z.enum(READABLE_GRAPH_IR_SCHEMA_VERSIONS),
    repo: RepoMetaSchema,
    generatedAt: z.string().datetime(),
    analyzerVersion: z.string().min(1),
    redacted: z.boolean(),
    stats: GraphStatsSchema,
    domains: z.array(GraphDomainSchema),
    nodes: z.array(GraphNodeSchema),
    edges: z.array(GraphEdgeSchema),
  })
  .strict();

export type GraphIR = z.infer<typeof GraphIRSchema>;

export function fileLimitNotice(
  ir: GraphIR,
  droppedCodeFiles = ir.stats.droppedCodeFiles,
): string | undefined {
  if (!ir.stats.truncated) return undefined;
  if (droppedCodeFiles === undefined)
    return "File limit: code files were dropped, but this map does not record how many.";
  return `File limit: ${droppedCodeFiles} code ${droppedCodeFiles === 1 ? "file" : "files"} dropped.`;
}

/** What one run did not read, or could not read in full. */
export interface RunCoverage {
  skippedFolders: number;
  ignoredFiles: number;
  skippedLinks: number;
  otherTypeFiles: number;
  /** Code files with a syntax error, read only as far as the parser could recover. */
  unparsedFiles: string[];
  /** Source files the run could not open. */
  unreadableFiles: string[];
  /** Folders whose listing could not be opened. */
  unreadableFolders: string[];
  /** package.json files the run could not open. The package name is not used. */
  unreadablePackageJsons: string[];
  /** tsconfig.json files that could not be read; imports there were found by plain file lookup. */
  unreadableTsconfigs: string[];
  /** Outside packages imported at run time that match no known service, so they get no link. */
  unmatchedPackages: string[];
  /** Chains of index files that the 25-step guard stopped. */
  stoppedChains: number;
  /**
   * Folders the repository's own .gitignore skipped. They are already counted in skippedFolders.
   * Tool folders skipped by name are not listed here. This list is not a map statistic.
   */
  ignoredFolders: string[];
}

/** Counts a map can record. Name lists stay out of the map. */
export type RunCoverageCounts = {
  skippedFolders: number;
  ignoredFiles: number;
  skippedLinks: number;
  otherTypeFiles: number;
  unparsedFiles: number;
  unreadableFiles: number;
  unreadableFolders: number;
  unreadablePackageJsons: number;
  unreadableTsconfigs: number;
  unmatchedPackages: number;
  stoppedChains: number;
};

export function runCoverageCounts(coverage: RunCoverage): RunCoverageCounts {
  return {
    skippedFolders: coverage.skippedFolders,
    ignoredFiles: coverage.ignoredFiles,
    skippedLinks: coverage.skippedLinks,
    otherTypeFiles: coverage.otherTypeFiles,
    unparsedFiles: coverage.unparsedFiles.length,
    unreadableFiles: coverage.unreadableFiles.length,
    unreadableFolders: coverage.unreadableFolders.length,
    unreadablePackageJsons: coverage.unreadablePackageJsons.length,
    unreadableTsconfigs: coverage.unreadableTsconfigs.length,
    unmatchedPackages: coverage.unmatchedPackages.length,
    stoppedChains: coverage.stoppedChains,
  };
}

const COVERAGE_STAT_KEYS = [
  "skippedFolders",
  "ignoredFiles",
  "skippedLinks",
  "otherTypeFiles",
  "unparsedFiles",
  "unreadableFiles",
  "unreadableFolders",
  "unreadablePackageJsons",
  "unreadableTsconfigs",
  "unmatchedPackages",
  "stoppedChains",
] as const satisfies ReadonlyArray<keyof RunCoverageCounts>;

const COVERAGE_NOTICES: Array<[(typeof COVERAGE_STAT_KEYS)[number], string]> = [
  [
    "skippedFolders",
    "Folders not read (listed in .gitignore, or tool folders such as node_modules)",
  ],
  ["ignoredFiles", "Files not read because .gitignore lists them"],
  ["skippedLinks", "Symbolic links not followed"],
  [
    "otherTypeFiles",
    "Files not read because they are not TypeScript, JavaScript, SQL or Prisma files",
  ],
  ["unparsedFiles", "Code files with a syntax error, read only in part"],
  ["unreadableFiles", "Files that could not be read"],
  ["unreadableFolders", "Folders that could not be listed"],
  ["unreadablePackageJsons", "package.json files that could not be read"],
  [
    "unreadableTsconfigs",
    "tsconfig.json files that could not be read (imports there were found by plain file lookup, without path aliases)",
  ],
  ["unmatchedPackages", "Outside packages that match no known service and get no link"],
  ["stoppedChains", "Chains of index files stopped after 25 steps"],
];

export const UNRECORDED_COVERAGE_NOTICE =
  "This map does not record what the run skipped or could not read.";

function mapRecordsCoverage(ir: GraphIR): boolean {
  return COVERAGE_STAT_KEYS.some((key) => ir.stats[key] !== undefined);
}

export interface RunCoverageNoticeOptions {
  /** When set, folder and file names are left out. Counts stay. */
  hideNames?: boolean;
}

/**
 * One line for each count above zero. The counts come from the run when it is given, otherwise
 * from the map, which records them from the run that made it. A saved map that holds none of
 * the counts says so, because silence would look the same as a run that skipped nothing.
 */
export function runCoverageNotices(
  ir: GraphIR,
  coverage?: RunCoverage,
  options?: RunCoverageNoticeOptions,
): string[] {
  if (!coverage && !mapRecordsCoverage(ir)) return [UNRECORDED_COVERAGE_NOTICE];
  const counts: { [K in keyof RunCoverageCounts]?: number | undefined } = coverage
    ? runCoverageCounts(coverage)
    : ir.stats;
  const hideNames = options?.hideNames === true || ir.redacted;
  const lines: string[] = [];
  for (const [key, label] of COVERAGE_NOTICES) {
    const count = counts[key] ?? 0;
    if (count > 0) lines.push(`${label}: ${count}.`);
    if (!coverage || hideNames || count === 0) continue;
    if (key === "skippedFolders" && coverage.ignoredFolders.length > 0) {
      lines.push(
        `  Folders not read because .gitignore lists them: ${coverage.ignoredFolders.join(", ")}`,
      );
    }
    if (key === "unreadableFiles" && coverage.unreadableFiles.length > 0) {
      lines.push(`  Files that could not be read: ${coverage.unreadableFiles.join(", ")}`);
    }
    if (key === "unreadableFolders" && coverage.unreadableFolders.length > 0) {
      lines.push(`  Folders that could not be listed: ${coverage.unreadableFolders.join(", ")}`);
    }
    if (key === "unreadablePackageJsons" && coverage.unreadablePackageJsons.length > 0) {
      lines.push(
        `  package.json files that could not be read: ${coverage.unreadablePackageJsons.join(", ")}`,
      );
    }
  }
  return lines;
}

export type RiskLevel = "low" | "medium" | "high";

export type ImpactDirection = "changed" | "upstream" | "downstream";

export interface NodeImpact {
  direction: ImpactDirection;
  hops: number;
}

export interface TableQueryEvidence {
  links: { edgeId: string; sourceId: string; tableId: string; confidence: "likely" | "certain" }[];
  likelyOnlyTableIds: string[];
  riskDependsOnLikelyQueries: boolean;
  riskNote: string;
}

/** Test files a change touches. They stay in the impact subgraph and are listed on their own. */
export interface TestImpact {
  nodeIds: string[];
  note: string;
}

/** Files that depend on the change only through links that import types, which TypeScript removes. */
export interface BuildTimeImpact {
  nodeIds: string[];
  edgeIds: string[];
  impactByNodeId: Record<string, NodeImpact>;
  hopLimit?: { maxHops: number; truncated: boolean };
  note: string;
}

export interface BlastRadiusResult {
  hopLimits?: Partial<Record<"upstream" | "downstream", { maxHops: number; truncated: boolean }>>;
  changedNodeIds: string[];
  impactByNodeId: Record<string, NodeImpact>;
  impactedRoutes: string[];
  impactedApiRoutes: string[];
  impactedTables: string[];
  tableQueryEvidence?: TableQueryEvidence;
  impactedExternals: string[];
  crossedDomains: string[];
  subgraphNodeIds: string[];
  subgraphEdgeIds: string[];
  riskLevel: RiskLevel;
  /** Present when a file depends on the change only through imports of types. It never raises the risk level. */
  buildTimeImpact?: BuildTimeImpact;
  /**
   * Present when a test file is touched by the change and is not itself one of the changed files.
   * The file also stays in the impact subgraph, so a test that exercises the change is not hidden.
   */
  testImpact?: TestImpact;
}

export interface PrArchitectureDiff {
  baseCommitSha: string;
  headCommitSha: string;
  changedNodeIds: string[];
  addedNodeIds: string[];
  removedNodeIds: string[];
  addedEdgeIds: string[];
  removedEdgeIds: string[];
  newCrossDomainEdges: GraphEdge[];
  introducedCycles: string[][];
  resolvedCycles: string[][];
  blastRadius: BlastRadiusResult;
  shouldComment: boolean;
}

export type ZoomLevel = "L0" | "L1" | "L2" | "L3";

export interface ZoomQuery {
  level: ZoomLevel;
  /**
   * The area an area view (L2) shows. Without it the view shows the first area the map
   * lists, or the area with no folder (`domain:core`) on a map that lists none.
   */
  focusDomainId?: string;
  focusNodeIds?: string[];
  blastRadius?: BlastRadiusResult;
  includeUtilities?: boolean;
  maxNodes?: number;
}

export interface ProjectedNode {
  id: string;
  label: string;
  kind: NodeKind;
  lane: ArchLane;
  partition: number;
  parentId?: string;
  filePath?: string;
  summary?: string;
  memberCount?: number;
  isGhost?: boolean;
  impact?: NodeImpact;
}

export interface ProjectedEdge {
  id: string;
  source: string;
  target: string;
  kind: EdgeKind;
  confidence: EdgeConfidence;
  edgeCount: number;
  underlyingEdgeIds: string[];
}

export interface ProjectedGraph {
  level: ZoomLevel;
  nodes: ProjectedNode[];
  edges: ProjectedEdge[];
  utilityDock: GraphNode[];
  hiddenNodeCount: number;
  /** In an area view (L2), how many of the hidden boxes are outside items. */
  hiddenGhostCount?: number;
  /**
   * Set when the view has nothing to show for its input, and the view then has no
   * boxes and no links: an area view (L2) whose area, given or by default, no area of
   * the map has, and a file view (L3) of focusNodeIds that has no file or none the map
   * has. A file view drawn from a change impact (blastRadius) shows the impact's files
   * that the map has; when it has none, the view has no boxes and no notFound.
   * Up to its box budget, a file view shows every file it was asked for or that the
   * change impact names, shared helpers too, whatever includeUtilities says.
   */
  notFound?: string;
}
