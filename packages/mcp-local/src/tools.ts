import {
  type ArchLane,
  type BlastRadiusResult,
  type BoundaryLeakReason,
  type EdgeConfidence,
  type EdgeKind,
  type GraphEdge,
  type GraphIR,
  GraphIRSchema,
  type GraphNode,
  type ImpactDirection,
  type NodeKind,
  type RiskLevel,
  type RunCoverage,
  appKeyOfFilePath,
  areaDisplayName,
  areaDisplayNames,
  areaNameFromId,
  computeBlastRadius,
  computePrArchitectureDiff,
  countTestClientFilesLeftOut,
  describeTableQueryEvidence,
  describeTestClientFilesLeftOut,
  describeUnconfirmedClientToServerLeaks,
  detectClientToServerLeaks,
  detectCycles,
  detectUnconfirmedClientToServerLeaks,
  fileLimitNotice,
  parseGraphIR,
  projectSemanticZoom,
  runCoverageNotices,
  sharedHelperIds,
} from "@gittopo/graph-ir";
import { z } from "zod";

export const DEFAULT_GITTOPO_BASE_URL = "https://gittopo.com";

/**
 * The most text one answer sends, counted in UTF-8 bytes.
 *
 * The agent programs the README names give these documented limits for one tool answer:
 * - Codex cuts a tool answer longer than the model's output truncation budget
 *   (https://developers.openai.com/codex/mcp, output_token_limit). Its model catalog sets that
 *   budget to 10,000 tokens for every model (truncation_policy in
 *   https://github.com/openai/codex/blob/219674a394f68f29af6b2a10225c5bd176c9b74c/codex-rs/models-manager/models.json).
 * - Claude Code warns when a tool answer passes 10,000 tokens and moves an answer past
 *   25,000 tokens out of the conversation into a file
 *   (https://code.claude.com/docs/en/mcp#mcp-output-limits-and-warnings).
 * - Antigravity documents no size limit for a tool answer (https://antigravity.google/docs/mcp).
 *
 * The smallest of these is 10,000 tokens. A token stands for at least one byte of text, so an
 * answer of at most 10,000 bytes stays inside 10,000 tokens.
 */
export const MAX_TOOL_OUTPUT_BYTES = 10_000;

export interface ToolContext {
  ir: GraphIR;
  baseUrl?: string;
  publicGitHub?: boolean;
  droppedCodeFiles?: number;
  coverage?: RunCoverage;
}

export interface FileLimitFields {
  fileLimitNotice?: string;
  baseFileLimitNotice?: string;
  coverageNotices?: string[];
  baseCoverageNotices?: string[];
  namesNotRead?: NamesNotRead;
}

/** The names of what the run did not read, by the kind of RunCoverage list they come from. */
export type NamesNotRead = Partial<
  Record<
    "ignoredFolders" | "unreadableFiles" | "unreadableFolders" | "unreadablePackageJsons",
    string[]
  >
>;

const FILE_LIMIT_KEYS = [
  "fileLimitNotice",
  "baseFileLimitNotice",
  "coverageNotices",
  "baseCoverageNotices",
] as const;

/** Asks for the entries of one shortened list from an offset on, as its `next` gives them. */
const listPageFields = {
  list: z
    .string()
    .optional()
    .describe(
      "Asks for the rest of a list that an earlier answer shortened. Send the same arguments as before, plus list and offset from that list's next in shortened.lists.",
    ),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("With list: the position of the first entry to send. Defaults to 0."),
};

export interface ListPage {
  list?: string | undefined;
  offset?: number | undefined;
}

export const GetArchitectureOverviewInputSchema = z.object({
  zoom_level: z.enum(["L0", "L1"]).optional(),
  domain: z
    .string()
    .min(1)
    .optional()
    .describe(
      "An area id or name, or part of one. When several areas match, the answer lists them in matchingAreas and shows no area; ask again with one of their ids. When none matches, the answer says so and lists every area name in areaNames.",
    ),
  ...listPageFields,
});
export type GetArchitectureOverviewInput = z.infer<typeof GetArchitectureOverviewInputSchema>;

export const GetBlastRadiusInputSchema = z.object({
  targets: z.array(z.string().min(1)).min(1),
  max_hops: z.number().int().min(0).optional(),
  downstream_hops: z.number().int().min(0).optional(),
  ...listPageFields,
});
export type GetBlastRadiusInput = z.infer<typeof GetBlastRadiusInputSchema>;

export const TracePathInputSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  max_depth: z.number().int().min(1).optional(),
  ...listPageFields,
});
export type TracePathInput = z.infer<typeof TracePathInputSchema>;

export const GetPrArchitectureDiffInputSchema = z.object({
  changed_files: z.array(z.string().min(1)).min(1),
  base_ir: GraphIRSchema.optional(),
  pr_number: z.number().int().positive().optional(),
  ...listPageFields,
});
export type GetPrArchitectureDiffInput = z.infer<typeof GetPrArchitectureDiffInputSchema>;

export const CheckBoundaryHealthInputSchema = z.object({
  exclude_utilities: z
    .boolean()
    .optional()
    .describe(
      "Leave a true shared helper out of the loop check and the coupling list. Does not change which files change impact lists. Defaults to true.",
    ),
  ...listPageFields,
});
export type CheckBoundaryHealthInput = z.infer<typeof CheckBoundaryHealthInputSchema>;

export interface ArchitectureOverviewResult extends FileLimitFields {
  repo: { owner: string; name: string; commitSha: string };
  /**
   * Says why no area or another area is shown: several areas match the requested domain
   * (listed in matchingAreas), none does (all names in areaNames), or the map names the
   * area by an older form of id.
   */
  note?: string;
  matchingAreas?: Array<{ id: string; label: string; nodeCount: number }>;
  areaNames?: string[];
  zoomLevel: "L0" | "L1" | "L2";
  focusDomain?: string;
  areaTotals?: AreaTotals;
  stats: GraphIR["stats"];
  domains: Array<{ id: string; label: string; lane: ArchLane; nodeCount: number }>;
  dbTables: Array<{ id: string; label: string }>;
  externalSdks: Array<{ id: string; label: string }>;
  domainNodes?: Array<{
    id: string;
    label: string;
    kind: NodeKind;
    filePath?: string;
    isGhost?: boolean;
  }>;
  topSuperEdges: Array<{
    source: string;
    target: string;
    kind: EdgeKind;
    edgeCount: number;
    confidence: EdgeConfidence;
    queryNote?: string;
  }>;
  utilityCount: number;
  hiddenNodeCount: number;
  canvasUrl?: string;
}

/**
 * Totals of one area, not counts of one answer: they stay true however the answer is cut.
 * Shared helpers are counted in neither total.
 */
export interface AreaTotals {
  /** How many files the area has. */
  ownFiles: number;
  /**
   * How many items outside the area link to its files or are linked from them;
   * domainNodes marks them isGhost.
   */
  outsideItems: number;
}

export interface BlastRadiusHopEntry {
  id: string;
  label: string;
  kind: NodeKind;
  direction: ImpactDirection;
  filePath?: string;
  queryNote?: string;
}

export interface BuildTimeImpactSummary {
  count: number;
  files: string[];
  note: string;
  hopLimit?: { maxHops: number; truncated: boolean };
}

export interface TestImpactSummary {
  count: number;
  files: string[];
  note: string;
}

export interface BlastRadiusToolResult extends FileLimitFields {
  repo: { owner: string; name: string; commitSha: string };
  riskLevel: RiskLevel;
  riskNote?: string;
  targets: string[];
  unresolvedTargets: string[];
  maxHops?: number;
  hopLimits?: BlastRadiusResult["hopLimits"];
  summary: {
    totalImpactedNodes: number;
    totalImpactedEdges: number;
    routesCount: number;
    apiRoutesCount: number;
    tablesCount: number;
    externalsCount: number;
    crossedDomainsCount: number;
  };
  impactedRoutes: Array<{ id: string; label: string; filePath?: string; hops: number }>;
  impactedApiRoutes: Array<{
    id: string;
    label: string;
    kind: NodeKind;
    filePath?: string;
    hops: number;
  }>;
  impactedTables: Array<{ id: string; label: string; hops: number; queryNote?: string }>;
  impactedExternals: Array<{ id: string; label: string; hops: number }>;
  crossedDomains: Array<{ id: string; label: string }>;
  hopBreakdown: Record<string, BlastRadiusHopEntry[]>;
  testImpact?: TestImpactSummary;
  buildTimeImpact?: BuildTimeImpactSummary;
  canvasUrl?: string;
}

export interface TracePathHop {
  step: number;
  from: string;
  fromLabel: string;
  to: string;
  toLabel: string;
  edgeKind: EdgeKind;
  confidence: EdgeConfidence;
  queryNote?: string;
  typeOnly?: true;
  note?: string;
  symbols: string[];
  line?: number;
}

export interface TracePathEndpoint {
  query: string;
  nodeId: string;
  label: string;
  kind: NodeKind;
  filePath?: string;
}

export interface TracePathResult extends FileLimitFields {
  repo: { owner: string; name: string; commitSha: string };
  found: boolean;
  from: TracePathEndpoint | null;
  to: TracePathEndpoint | null;
  hopCount: number | null;
  hops: TracePathHop[];
  reason?: string;
  canvasUrl?: string;
}

export interface PrArchitectureDiffToolResult extends FileLimitFields {
  repo: { owner: string; name: string; commitSha: string };
  mode: "full_diff" | "blast_radius_only";
  riskLevel: RiskLevel;
  riskNote?: string;
  shouldComment: boolean;
  changedNodes: string[];
  addedNodesCount: number;
  removedNodesCount: number;
  introducedCycles: string[][];
  resolvedCyclesCount: number;
  newCrossDomainEdges: Array<{
    source: string;
    target: string;
    kind: EdgeKind;
    symbols: string[];
    queryNote?: string;
  }>;
  impactedSurfaces: {
    routes: string[];
    apiRoutes: string[];
    tables: string[];
    externals: string[];
    crossedDomains: string[];
  };
  testImpact?: TestImpactSummary;
  buildTimeImpact?: BuildTimeImpactSummary;
  prUrl?: string;
  canvasUrl?: string;
}

export interface ClientToServerLeak {
  source: string;
  target: string;
  edgeKind: EdgeKind;
  reason: BoundaryLeakReason;
  symbols: string[];
  line?: number;
  queryNote?: string;
}

export interface CoupledNodeMetric {
  id: string;
  label: string;
  kind: NodeKind;
  filePath?: string;
  inDegree: number;
  outDegree: number;
  totalDegree: number;
}

export interface BoundaryHealthResult extends FileLimitFields {
  repo: { owner: string; name: string; commitSha: string };
  status: "healthy" | "unhealthy";
  excludeUtilities: boolean;
  cycleCount: number;
  cycles: Array<{ nodes: string[]; size: number }>;
  clientToServerLeakCount: number;
  likelyLeakNote?: string;
  clientToServerLeaks: ClientToServerLeak[];
  /** Possible leaks in a map made before type-only links were marked; they do not make the status unhealthy. */
  unconfirmedClientToServerLeakCount: number;
  unconfirmedClientToServerLeakNote?: string;
  /** Present when the client-to-server check left out client files in tests, stories or fixtures. */
  testClientFilesLeftOutNote?: string;
  topCoupledNodes: CoupledNodeMetric[];
  /** Present when links to or from test files were left out of the coupling list. */
  testFilesLeftOutNote?: string;
  canvasUrl?: string;
}

const NODE_RESOLUTION_PRIORITY: Record<NodeKind, number> = {
  route: 100,
  api_route: 95,
  server_action: 90,
  service: 85,
  db_table: 80,
  external_sdk: 78,
  component: 70,
  domain: 60,
  app: 55,
  file: 40,
  utility: 20,
};

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeBaseUrl(baseUrl?: string): string {
  return (baseUrl ?? DEFAULT_GITTOPO_BASE_URL).replace(/\/+$/, "");
}

function mapLinks(ctx: ToolContext, canvasPath: string, prPath?: string) {
  const { owner, name } = ctx.ir.repo;
  if (
    !ctx.publicGitHub ||
    !/^[a-z0-9-]+$/i.test(owner) ||
    !/^[a-z0-9_.-]+$/i.test(name) ||
    name === "." ||
    name === ".."
  )
    return {};
  const root = `${normalizeBaseUrl(ctx.baseUrl)}/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  return { canvasUrl: root + canvasPath, ...(prPath ? { prUrl: root + prPath } : {}) };
}

function normalizePathQuery(raw: string): string {
  return raw.trim().replace(/^\.\//, "").replace(/^\/+/, "");
}

function formatNodeRef(node: GraphNode | undefined, fallbackId: string): string {
  if (!node) return fallbackId;
  return node.filePath ?? node.id;
}

function summarizeTestImpact(
  blast: BlastRadiusResult,
  nodeMap: Map<string, GraphNode>,
): { testImpact: TestImpactSummary } | undefined {
  const impact = blast.testImpact;
  if (!impact) return undefined;
  return {
    testImpact: {
      count: impact.nodeIds.length,
      files: impact.nodeIds.map((id) => formatNodeRef(nodeMap.get(id), id)),
      note: impact.note,
    },
  };
}

function summarizeBuildTimeImpact(
  blast: BlastRadiusResult,
  nodeMap: Map<string, GraphNode>,
): { buildTimeImpact: BuildTimeImpactSummary } | undefined {
  const impact = blast.buildTimeImpact;
  if (!impact) return undefined;
  return {
    buildTimeImpact: {
      count: impact.nodeIds.length,
      files: impact.nodeIds.map((id) => formatNodeRef(nodeMap.get(id), id)),
      note: impact.note,
      ...(impact.hopLimit && { hopLimit: impact.hopLimit }),
    },
  };
}

function stripExtension(value: string): string {
  return value.replace(/\.(?:[cm]?[tj]sx?)$/i, "");
}

/**
 * The suffixes of a text in sorted order, by prefix doubling with counting sorts, so that every
 * place where a word occurs in the text is found by two binary searches.
 */
function suffixArray(codes: Uint16Array): Int32Array {
  const add = (counts: Int32Array, at: number, by: number) => {
    counts[at] = (counts[at] as number) + by;
  };
  const n = codes.length;
  const order = new Int32Array(n);
  let rank = new Int32Array(n);
  let next = new Int32Array(n);
  const byCode = new Int32Array(0x10001);
  for (let i = 0; i < n; i += 1) add(byCode, (codes[i] as number) + 1, 1);
  for (let c = 1; c < byCode.length; c += 1) add(byCode, c, byCode[c - 1] as number);
  for (let i = 0; i < n; i += 1) {
    const code = codes[i] as number;
    order[byCode[code] as number] = i;
    add(byCode, code, 1);
  }
  for (let i = 1; i < n; i += 1) {
    const here = order[i] as number;
    const before = order[i - 1] as number;
    rank[here] = (rank[before] as number) + (codes[here] === codes[before] ? 0 : 1);
  }
  const counts = new Int32Array(n + 1);
  for (let step = 1; n > 0 && (rank[order[n - 1] as number] as number) < n - 1; step *= 2) {
    let at = 0;
    for (let i = n - step; i < n; i += 1) {
      if (i >= 0) next[at++] = i;
    }
    for (let i = 0; i < n; i += 1) {
      const start = order[i] as number;
      if (start >= step) next[at++] = start - step;
    }
    counts.fill(0);
    for (let i = 0; i < n; i += 1) add(counts, (rank[i] as number) + 1, 1);
    for (let r = 1; r <= n; r += 1) add(counts, r, counts[r - 1] as number);
    for (let i = 0; i < n; i += 1) {
      const start = next[i] as number;
      const r = rank[start] as number;
      order[counts[r] as number] = start;
      add(counts, r, 1);
    }
    const later = (start: number) => (start + step < n ? (rank[start + step] as number) : -1);
    next[order[0] as number] = 0;
    for (let i = 1; i < n; i += 1) {
      const here = order[i] as number;
      const before = order[i - 1] as number;
      const same = rank[here] === rank[before] && later(here) === later(before);
      next[here] = (next[before] as number) + (same ? 0 : 1);
    }
    [rank, next] = [next, rank];
  }
  return order;
}

/** Lookups by every key the node search compares whole, built once for a map. */
interface NodeIndex {
  nodes: GraphNode[];
  count: number;
  firstById: Map<string, number>;
  firstByPath: Map<string, number>;
  byLowerId: Map<string, number[]>;
  byLowerLabel: Map<string, number[]>;
  byPathStem: Map<string, number[]>;
  byBaseName: Map<string, number[]>;
  byBaseStem: Map<string, number[]>;
  bySegment: Map<string, number[]>;
  text?: { codes: Uint16Array; owner: Int32Array; order: Int32Array };
}

/** Separates the ids and labels in the text of the substring search. */
const TEXT_SEPARATOR = "\u0000";

const nodeIndexes = new WeakMap<GraphNode[], NodeIndex>();

function nodeIndexOf(ir: GraphIR): NodeIndex {
  const known = nodeIndexes.get(ir.nodes);
  if (known !== undefined && known.count === ir.nodes.length) return known;
  const first = (map: Map<string, number>, key: string, index: number) => {
    if (!map.has(key)) map.set(key, index);
  };
  const add = (map: Map<string, number[]>, key: string, index: number) => {
    const list = map.get(key);
    if (list === undefined) map.set(key, [index]);
    else list.push(index);
  };
  const index: NodeIndex = {
    nodes: ir.nodes,
    count: ir.nodes.length,
    firstById: new Map(),
    firstByPath: new Map(),
    byLowerId: new Map(),
    byLowerLabel: new Map(),
    byPathStem: new Map(),
    byBaseName: new Map(),
    byBaseStem: new Map(),
    bySegment: new Map(),
  };
  ir.nodes.forEach((node, i) => {
    first(index.firstById, node.id, i);
    add(index.byLowerId, node.id.toLowerCase(), i);
    add(index.byLowerLabel, node.label.toLowerCase(), i);
    if (node.filePath === undefined) return;
    const path = normalizePathQuery(node.filePath);
    first(index.firstByPath, path, i);
    const lowerPath = path.toLowerCase();
    add(index.byPathStem, stripExtension(lowerPath), i);
    const baseName = lowerPath.split("/").pop() ?? "";
    add(index.byBaseName, baseName, i);
    add(index.byBaseStem, stripExtension(baseName), i);
    for (const segment of lowerPath.split("/")) add(index.bySegment, stripExtension(segment), i);
  });
  nodeIndexes.set(ir.nodes, index);
  return index;
}

/** The nodes whose lower-case id or label holds `lower`, by a search of the sorted suffixes. */
function nodesHolding(index: NodeIndex, lower: string): number[] {
  if (index.text === undefined) {
    const parts: string[] = [];
    const owners: number[] = [];
    index.nodes.forEach((node, i) => {
      const part = `${node.id.toLowerCase()}${TEXT_SEPARATOR}${node.label.toLowerCase()}${TEXT_SEPARATOR}`;
      parts.push(part);
      owners.push(part.length);
    });
    const joined = parts.join("");
    const codes = new Uint16Array(joined.length);
    for (let i = 0; i < joined.length; i += 1) codes[i] = joined.charCodeAt(i);
    const owner = new Int32Array(joined.length);
    let at = 0;
    owners.forEach((length, i) => {
      owner.fill(i, at, at + length);
      at += length;
    });
    index.text = { codes, owner, order: suffixArray(codes) };
  }
  const { codes, owner, order } = index.text;
  const compare = (start: number) => {
    for (let k = 0; k < lower.length; k += 1) {
      const difference = (codes[start + k] as number) - lower.charCodeAt(k);
      if (difference !== 0) return difference;
    }
    return 0;
  };
  const firstWhere = (holds: (start: number) => boolean) => {
    let low = 0;
    let high = order.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (holds(order[middle] as number)) high = middle;
      else low = middle + 1;
    }
    return low;
  };
  const from = firstWhere((start) => compare(start) >= 0);
  const to = firstWhere((start) => compare(start) > 0);
  const found = new Set<number>();
  for (let i = from; i < to; i += 1) found.add(owner[order[i] as number] as number);
  return [...found];
}

function unionOf(...lists: Array<number[] | undefined>): number[] {
  return [...new Set(lists.flatMap((list) => list ?? []))].sort((a, b) => a - b);
}

function byKindThenId(a: GraphNode, b: GraphNode): number {
  const prioDiff = NODE_RESOLUTION_PRIORITY[b.kind] - NODE_RESOLUTION_PRIORITY[a.kind];
  if (prioDiff !== 0) return prioDiff;
  return compareLex(a.id, b.id);
}

/**
 * The nodes a name can mean, best first. Each step looks names up in an index built once for
 * the map, so a name costs about the same on any map, apart from the nodes it finds.
 */
export function resolveNodeCandidates(ir: GraphIR, rawQuery: string): GraphNode[] {
  const trimmed = rawQuery.trim();
  if (!trimmed) return [];

  const index = nodeIndexOf(ir);
  const nodesAt = (list: number[]) => list.map((i) => ir.nodes[i] as GraphNode);
  const earliest = (...found: Array<number | undefined>) => {
    const known = found.filter((i): i is number => i !== undefined);
    return known.length > 0 ? (ir.nodes[Math.min(...known)] as GraphNode) : undefined;
  };
  const normalized = normalizePathQuery(trimmed);
  const lower = normalized.toLowerCase();

  // Tier 1: Exact node ID match
  const exactId = earliest(index.firstById.get(trimmed), index.firstById.get(normalized));
  if (exactId) return [exactId];

  // Tier 2: Exact filePath or `file:<path>` match
  const byFileId = earliest(
    index.firstById.get(`file:${normalized}`),
    index.firstByPath.get(normalized),
  );
  if (byFileId) return [byFileId];

  // Tier 3: Exact sdk:<slug>, table:<slug>, or domain:<slug>
  const prefixedMatches = unionOf(
    index.byLowerId.get(`sdk:${lower}`),
    index.byLowerId.get(`table:${lower}`),
    index.byLowerId.get(`domain:${lower}`),
  );
  if (prefixedMatches.length > 0) {
    return nodesAt(prefixedMatches).sort((a, b) => compareLex(a.id, b.id));
  }

  // Tier 4: Case-insensitive label or filename stem match
  const labelMatches = unionOf(
    index.byLowerLabel.get(lower),
    index.byPathStem.get(stripExtension(lower)),
    index.byBaseName.get(lower),
    index.byBaseStem.get(lower),
  );
  if (labelMatches.length > 0) return nodesAt(labelMatches).sort(byKindThenId);

  // Tier 5: Path segment or substring match (e.g. "checkout" -> app/checkout/page.tsx)
  const holding = !lower.includes(TEXT_SEPARATOR)
    ? nodesHolding(index, lower)
    : ir.nodes.flatMap((n, i) =>
        n.id.toLowerCase().includes(lower) || n.label.toLowerCase().includes(lower) ? [i] : [],
      );
  return nodesAt(unionOf(holding, index.bySegment.get(lower))).sort(byKindThenId);
}

export function resolvePrimaryNode(ir: GraphIR, rawQuery: string): GraphNode | null {
  const candidates = resolveNodeCandidates(ir, rawQuery);
  return candidates[0] ?? null;
}

type DomainLookup =
  | { id: string; note?: string }
  | { matches: GraphIR["domains"] }
  | { none: true };

function byId(a: { id: string }, b: { id: string }): number {
  return compareLex(a.id, b.id);
}

/** The folder of a file's app as the file's path writes it, such as `apps/Web App`. */
function appFolderOfFilePath(filePath: string): { appKey: string; folder: string } {
  const appKey = appKeyOfFilePath(filePath);
  return {
    appKey,
    folder: appKey === "main" ? "the root folder" : filePath.split("/").slice(0, 2).join("/"),
  };
}

function listWords(items: readonly string[]): string {
  return items.length > 1
    ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`
    : (items[0] ?? "");
}

/**
 * An id that carries its app, such as `domain:main:mcp`, asked of a map whose area ids
 * do not carry one. Its area is the one area with that area part that, by the map's own
 * file paths, holds a file of that app's folder. A map whose paths are hidden cannot
 * show this, so no area is found there.
 */
function olderFormArea(
  ir: GraphIR,
  names: ReadonlyMap<string, string>,
  query: string,
): { id: string; note: string } | undefined {
  if (ir.redacted || !query.startsWith("domain:")) return undefined;
  const body = query.slice("domain:".length);
  const colon = body.lastIndexOf(":");
  if (colon === -1) return undefined;
  const appKey = body.slice(0, colon);
  const area = body.slice(colon + 1);
  const foldersOf = (domainId: string) => {
    const folders = new Map<string, string>();
    for (const node of ir.nodes) {
      if (node.domainId !== domainId || node.filePath === undefined) continue;
      const { appKey: key, folder } = appFolderOfFilePath(node.filePath);
      folders.set(folder, key);
    }
    return [...folders]
      .map(([folder, key]) => ({ folder, appKey: key }))
      .sort((a, b) => compareLex(a.appKey, b.appKey) || compareLex(a.folder, b.folder));
  };
  const candidates = ir.domains.filter(
    (d) =>
      !d.id.slice("domain:".length).includes(":") &&
      areaNameFromId(d.id).toLowerCase() === area &&
      foldersOf(d.id).some((f) => f.appKey === appKey),
  );
  const [match] = candidates;
  if (!match || candidates.length > 1) return undefined;
  const folders = foldersOf(match.id);
  const asked = folders.filter((f) => f.appKey === appKey).map((f) => f.folder);
  const others = folders.filter((f) => f.appKey !== appKey).map((f) => f.folder);
  const shown = areaDisplayName(names, match.id);
  return {
    id: match.id,
    note: `This map has no area ${query}, because its area ids do not carry their app. Shown instead: ${match.id} ("${shown}"), the area of that name that holds files of ${listWords(asked)}.${
      others.length > 0
        ? ` It also holds files of ${others.length === 1 ? "1 other folder" : `${others.length} other folders`}: ${others.join(", ")}.`
        : ""
    }`,
  };
}

function resolveDomain(
  ir: GraphIR,
  names: ReadonlyMap<string, string>,
  query: string,
): DomainLookup {
  const trimmed = query.trim();
  if (!trimmed) return { none: true };
  const lower = trimmed.toLowerCase();

  const exact = ir.domains.find((d) => d.id === trimmed || d.id.toLowerCase() === lower);
  if (exact) return { id: exact.id };

  const name = lower.startsWith("domain:") ? lower.slice("domain:".length) : lower;
  const named = ir.domains
    .filter(
      (d) =>
        d.label.toLowerCase() === name ||
        areaDisplayName(names, d.id).toLowerCase() === name ||
        areaNameFromId(d.id).toLowerCase() === name,
    )
    .sort(byId);
  if (named.length > 1) return { matches: named };
  if (named[0]) return { id: named[0].id };

  const older = olderFormArea(ir, names, lower);
  if (older) return older;

  const partial = ir.domains
    .filter((d) => d.id.toLowerCase().includes(lower) || d.label.toLowerCase().includes(lower))
    .sort(byId);
  if (partial.length > 1) return { matches: partial };
  return partial[0] ? { id: partial[0].id } : { none: true };
}

function areaChoice(
  ir: GraphIR,
  names: ReadonlyMap<string, string>,
  query: string,
  lookup: DomainLookup,
): Pick<ArchitectureOverviewResult, "note" | "matchingAreas" | "areaNames"> | undefined {
  if ("matches" in lookup) {
    return {
      note: `${lookup.matches.length} areas match "${query}", so no single area is shown. Ask again with domain set to one of the ids in matchingAreas.`,
      matchingAreas: lookup.matches.map((d) => ({
        id: d.id,
        label: areaDisplayName(names, d.id),
        nodeCount: d.nodeCount,
      })),
    };
  }
  if ("none" in lookup) {
    return {
      note: `No area matches "${query}", so no area is shown. areaNames lists every area of this map; ask again with domain set to one of these names or to an id from domains.`,
      areaNames: ir.domains.map((d) => areaDisplayName(names, d.id)).sort(compareLex),
    };
  }
  return lookup.note ? { note: lookup.note } : undefined;
}

export function getArchitectureOverview(
  ctx: ToolContext,
  rawInput: GetArchitectureOverviewInput = {},
): ArchitectureOverviewResult {
  const input = GetArchitectureOverviewInputSchema.parse(rawInput);
  const requestedZoom = input.zoom_level ?? "L1";
  const names = areaDisplayNames(ctx.ir.domains);
  const repo = {
    owner: ctx.ir.repo.owner,
    name: ctx.ir.repo.name,
    commitSha: ctx.ir.repo.commitSha,
  };

  const lookup = input.domain ? resolveDomain(ctx.ir, names, input.domain) : undefined;
  const choice =
    input.domain && lookup ? areaChoice(ctx.ir, names, input.domain, lookup) : undefined;
  const focusDomainId = lookup && "id" in lookup ? lookup.id : undefined;

  const projected = focusDomainId
    ? projectSemanticZoom(ctx.ir, { level: "L2", focusDomainId })
    : projectSemanticZoom(ctx.ir, { level: requestedZoom });

  const domains = [...ctx.ir.domains]
    .sort((a, b) => b.nodeCount - a.nodeCount || compareLex(a.id, b.id))
    .map((d) => ({
      id: d.id,
      label: areaDisplayName(names, d.id),
      lane: d.lane,
      nodeCount: d.nodeCount,
    }));

  const dbTables = ctx.ir.nodes
    .filter((n) => n.kind === "db_table")
    .sort((a, b) => compareLex(a.id, b.id))
    .map((n) => ({ id: n.id, label: n.label }));

  const externalSdks = ctx.ir.nodes
    .filter((n) => n.kind === "external_sdk")
    .sort((a, b) => compareLex(a.id, b.id))
    .map((n) => ({ id: n.id, label: n.label }));

  const likelyQueries = new Set(
    ctx.ir.edges
      .filter((edge) => edge.kind === "db_query" && edge.confidence === "inferred")
      .map((edge) => edge.id),
  );
  const topSuperEdges = [...projected.edges]
    .sort((a, b) => b.edgeCount - a.edgeCount || compareLex(a.id, b.id))
    .map((e) => ({
      source: e.source,
      target: e.target,
      kind: e.kind,
      edgeCount: e.edgeCount,
      confidence: e.confidence,
      ...(e.underlyingEdgeIds.some((id) => likelyQueries.has(id)) && {
        queryNote: "Includes a likely database query, not proven.",
      }),
    }));

  const domainNodes = focusDomainId
    ? projected.nodes
        .filter((n) => n.id !== focusDomainId)
        .map((n) => ({
          id: n.id,
          label: n.label,
          kind: n.kind,
          ...(n.filePath !== undefined ? { filePath: n.filePath } : {}),
          ...(n.isGhost !== undefined ? { isGhost: n.isGhost } : {}),
        }))
    : undefined;

  const canvasPath = focusDomainId
    ? `?zoom=L2&domain=${encodeURIComponent(focusDomainId)}`
    : `?zoom=${requestedZoom}`;

  const areaTotals: AreaTotals | undefined = domainNodes
    ? {
        ownFiles: projected.nodes[0]?.memberCount ?? 0,
        outsideItems:
          projected.nodes.filter((n) => n.isGhost).length + (projected.hiddenGhostCount ?? 0),
      }
    : undefined;

  return {
    ...(areaTotals !== undefined ? { areaTotals } : {}),
    ...fileLimitFields(ctx),
    repo,
    ...choice,
    zoomLevel: focusDomainId ? "L2" : requestedZoom,
    ...(focusDomainId !== undefined ? { focusDomain: focusDomainId } : {}),
    stats: ctx.ir.stats,
    domains,
    dbTables,
    externalSdks,
    ...(domainNodes !== undefined ? { domainNodes } : {}),
    topSuperEdges,
    utilityCount: projected.utilityDock.length,
    hiddenNodeCount: projected.hiddenNodeCount,
    ...mapLinks(ctx, canvasPath),
  };
}

export function getBlastRadius(
  ctx: ToolContext,
  rawInput: GetBlastRadiusInput,
): BlastRadiusToolResult {
  const input = GetBlastRadiusInputSchema.parse(rawInput);
  const maxHops = input.max_hops;
  const downstreamHops = input.downstream_hops;

  const nodeMap = new Map(ctx.ir.nodes.map((n) => [n.id, n]));
  const domainNames = areaDisplayNames(ctx.ir.domains);

  const resolvedIds: string[] = [];
  const unresolvedTargets: string[] = [];

  for (const target of input.targets) {
    const resolved = resolvePrimaryNode(ctx.ir, target);
    if (resolved) {
      resolvedIds.push(resolved.id);
    } else {
      unresolvedTargets.push(target);
    }
  }

  const blast = computeBlastRadius(ctx.ir, {
    changedNodeIds: resolvedIds,
    ...(maxHops !== undefined && { maxUpstreamHops: maxHops }),
    ...(downstreamHops !== undefined && { maxDownstreamHops: downstreamHops }),
  });

  const hopBreakdown: Record<string, BlastRadiusHopEntry[]> = {};
  const sortedImpactEntries = Object.entries(blast.impactByNodeId).sort((a, b) => {
    const hopDiff = a[1].hops - b[1].hops;
    if (hopDiff !== 0) return hopDiff;
    return compareLex(a[0], b[0]);
  });

  for (const [nodeId, impact] of sortedImpactEntries) {
    const key = String(impact.hops);
    const bucket = hopBreakdown[key] ?? [];
    const node = nodeMap.get(nodeId);
    const queryNote =
      node?.kind === "db_table"
        ? describeTableQueryEvidence(blast.tableQueryEvidence, nodeId)
        : undefined;
    bucket.push({
      id: nodeId,
      label: node?.label ?? nodeId,
      kind: node?.kind ?? "file",
      direction: impact.direction,
      ...(queryNote && { queryNote }),
      ...(node?.filePath !== undefined ? { filePath: node.filePath } : {}),
    });
    hopBreakdown[key] = bucket;
  }

  const primaryFocusId = blast.changedNodeIds[0] ?? input.targets[0] ?? "";
  const primaryFocusNode = nodeMap.get(primaryFocusId);
  const focusParam = primaryFocusNode?.filePath ?? primaryFocusId;
  const canvasPath = `?focus=${encodeURIComponent(focusParam)}${maxHops !== undefined ? `&hops=${maxHops}` : ""}`;

  return {
    ...fileLimitFields(ctx),
    repo: {
      owner: ctx.ir.repo.owner,
      name: ctx.ir.repo.name,
      commitSha: ctx.ir.repo.commitSha,
    },
    riskLevel: blast.riskLevel,
    ...(blast.tableQueryEvidence && { riskNote: blast.tableQueryEvidence.riskNote }),
    ...(blast.hopLimits && { hopLimits: blast.hopLimits }),
    targets: blast.changedNodeIds,
    unresolvedTargets,
    ...(maxHops !== undefined && { maxHops }),
    summary: {
      totalImpactedNodes: blast.subgraphNodeIds.length,
      totalImpactedEdges: blast.subgraphEdgeIds.length,
      routesCount: blast.impactedRoutes.length,
      apiRoutesCount: blast.impactedApiRoutes.length,
      tablesCount: blast.impactedTables.length,
      externalsCount: blast.impactedExternals.length,
      crossedDomainsCount: blast.crossedDomains.length,
    },
    impactedRoutes: blast.impactedRoutes.map((id) => {
      const node = nodeMap.get(id);
      return {
        id,
        label: node?.label ?? id,
        ...(node?.filePath !== undefined ? { filePath: node.filePath } : {}),
        hops: blast.impactByNodeId[id]?.hops ?? 0,
      };
    }),
    impactedApiRoutes: blast.impactedApiRoutes.map((id) => {
      const node = nodeMap.get(id);
      return {
        id,
        label: node?.label ?? id,
        kind: node?.kind ?? "api_route",
        ...(node?.filePath !== undefined ? { filePath: node.filePath } : {}),
        hops: blast.impactByNodeId[id]?.hops ?? 0,
      };
    }),
    impactedTables: blast.impactedTables.map((id) => {
      const queryNote = describeTableQueryEvidence(blast.tableQueryEvidence, id);
      return {
        id,
        label: nodeMap.get(id)?.label ?? id,
        hops: blast.impactByNodeId[id]?.hops ?? 0,
        ...(queryNote && { queryNote }),
      };
    }),
    impactedExternals: blast.impactedExternals.map((id) => ({
      id,
      label: nodeMap.get(id)?.label ?? id,
      hops: blast.impactByNodeId[id]?.hops ?? 0,
    })),
    crossedDomains: blast.crossedDomains.map((id) => ({
      id,
      label: domainNames.get(id) ?? id,
    })),
    ...summarizeTestImpact(blast, nodeMap),
    hopBreakdown,
    ...summarizeBuildTimeImpact(blast, nodeMap),
    ...mapLinks(ctx, canvasPath),
  };
}

function toEndpoint(query: string, node: GraphNode): TracePathEndpoint {
  return {
    query,
    nodeId: node.id,
    label: node.label,
    kind: node.kind,
    ...(node.filePath !== undefined ? { filePath: node.filePath } : {}),
  };
}

export function tracePath(ctx: ToolContext, rawInput: TracePathInput): TracePathResult {
  const input = TracePathInputSchema.parse(rawInput);
  const maxDepth = input.max_depth ?? Number.POSITIVE_INFINITY;

  const fromNode = resolvePrimaryNode(ctx.ir, input.from);
  const toNode = resolvePrimaryNode(ctx.ir, input.to);

  const canvasPath = `?traceFrom=${encodeURIComponent(fromNode?.filePath ?? fromNode?.id ?? input.from)}&traceTo=${encodeURIComponent(toNode?.filePath ?? toNode?.id ?? input.to)}`;

  if (!fromNode || !toNode) {
    const missing: string[] = [];
    if (!fromNode) missing.push(`from="${input.from}"`);
    if (!toNode) missing.push(`to="${input.to}"`);
    return {
      ...fileLimitFields(ctx),
      repo: {
        owner: ctx.ir.repo.owner,
        name: ctx.ir.repo.name,
        commitSha: ctx.ir.repo.commitSha,
      },
      found: false,
      from: fromNode ? toEndpoint(input.from, fromNode) : null,
      to: toNode ? toEndpoint(input.to, toNode) : null,
      hopCount: null,
      hops: [],
      reason: `Could not resolve endpoint(s): ${missing.join(", ")}`,
      ...mapLinks(ctx, canvasPath),
    };
  }

  if (fromNode.id === toNode.id) {
    return {
      ...fileLimitFields(ctx),
      repo: {
        owner: ctx.ir.repo.owner,
        name: ctx.ir.repo.name,
        commitSha: ctx.ir.repo.commitSha,
      },
      found: true,
      from: toEndpoint(input.from, fromNode),
      to: toEndpoint(input.to, toNode),
      hopCount: 0,
      hops: [],
      ...mapLinks(ctx, canvasPath),
    };
  }

  const nodeMap = new Map(ctx.ir.nodes.map((n) => [n.id, n]));
  const adjacency = new Map<string, GraphEdge[]>();

  for (const edge of ctx.ir.edges) {
    const list = adjacency.get(edge.source) ?? [];
    list.push(edge);
    adjacency.set(edge.source, list);
  }
  for (const list of adjacency.values()) {
    list.sort(
      (a, b) =>
        compareLex(a.target, b.target) || compareLex(a.kind, b.kind) || compareLex(a.id, b.id),
    );
  }

  // Deterministic BFS for shortest directed path
  const visited = new Set<string>([fromNode.id]);
  const parentEdge = new Map<string, GraphEdge>();
  const queue: Array<{ nodeId: string; depth: number }> = [{ nodeId: fromNode.id, depth: 0 }];
  let found = false;

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) break;
    if (current.depth >= maxDepth) continue;

    const outgoing = adjacency.get(current.nodeId) ?? [];
    for (const edge of outgoing) {
      if (visited.has(edge.target)) continue;
      visited.add(edge.target);
      parentEdge.set(edge.target, edge);
      if (edge.target === toNode.id) {
        found = true;
        break;
      }
      queue.push({ nodeId: edge.target, depth: current.depth + 1 });
    }
    if (found) break;
  }

  if (!found) {
    return {
      ...fileLimitFields(ctx),
      repo: {
        owner: ctx.ir.repo.owner,
        name: ctx.ir.repo.name,
        commitSha: ctx.ir.repo.commitSha,
      },
      found: false,
      from: toEndpoint(input.from, fromNode),
      to: toEndpoint(input.to, toNode),
      hopCount: null,
      hops: [],
      reason:
        input.max_depth !== undefined
          ? `No directed path found within ${input.max_depth} hops`
          : "No directed path found",
      ...mapLinks(ctx, canvasPath),
    };
  }

  const chain: GraphEdge[] = [];
  let current = toNode.id;
  while (current !== fromNode.id) {
    const edge = parentEdge.get(current);
    if (!edge) break;
    chain.push(edge);
    current = edge.source;
  }
  chain.reverse();

  const hops: TracePathHop[] = chain.map((edge, index) => ({
    step: index + 1,
    from: edge.source,
    fromLabel: nodeMap.get(edge.source)?.label ?? edge.source,
    to: edge.target,
    toLabel: nodeMap.get(edge.target)?.label ?? edge.target,
    edgeKind: edge.kind,
    confidence: edge.confidence,
    ...(edge.kind === "db_query" &&
      edge.confidence === "inferred" && { queryNote: "Likely database query, not proven." }),
    ...(edge.typeOnly === true && {
      typeOnly: true as const,
      note: "Imports types only. It matters when the code is built, not when it runs.",
    }),
    symbols: edge.symbols,
    ...(edge.line !== undefined ? { line: edge.line } : {}),
  }));

  return {
    ...fileLimitFields(ctx),
    repo: {
      owner: ctx.ir.repo.owner,
      name: ctx.ir.repo.name,
      commitSha: ctx.ir.repo.commitSha,
    },
    found: true,
    from: toEndpoint(input.from, fromNode),
    to: toEndpoint(input.to, toNode),
    hopCount: hops.length,
    hops,
    ...mapLinks(ctx, canvasPath),
  };
}

export function getPrArchitectureDiff(
  ctx: ToolContext,
  rawInput: GetPrArchitectureDiffInput,
): PrArchitectureDiffToolResult {
  const input = GetPrArchitectureDiffInputSchema.parse(rawInput);
  const nodeMap = new Map(ctx.ir.nodes.map((n) => [n.id, n]));
  const tableLabels = (blast: BlastRadiusResult) =>
    blast.impactedTables.map((id) => {
      const label = nodeMap.get(id)?.label ?? id;
      const note = describeTableQueryEvidence(blast.tableQueryEvidence, id);
      return note ? `${label} (${note})` : label;
    });

  if (input.base_ir) {
    const baseIr = parseGraphIR(input.base_ir);
    const diff = computePrArchitectureDiff(baseIr, ctx.ir, input.changed_files);
    const primaryFocus =
      formatNodeRef(nodeMap.get(diff.changedNodeIds[0] ?? ""), diff.changedNodeIds[0] ?? "") ||
      input.changed_files[0] ||
      "";
    const prPath =
      input.pr_number !== undefined
        ? `/pull/${input.pr_number}`
        : `/compare/${encodeURIComponent(diff.baseCommitSha)}...${encodeURIComponent(diff.headCommitSha)}`;
    const canvasPath =
      input.pr_number !== undefined ? prPath : `?focus=${encodeURIComponent(primaryFocus)}&hops=3`;

    return {
      ...fileLimitFields(ctx, baseIr),
      repo: {
        owner: ctx.ir.repo.owner,
        name: ctx.ir.repo.name,
        commitSha: ctx.ir.repo.commitSha,
      },
      mode: "full_diff",
      riskLevel: diff.blastRadius.riskLevel,
      ...(diff.blastRadius.tableQueryEvidence && {
        riskNote: diff.blastRadius.tableQueryEvidence.riskNote,
      }),
      shouldComment: diff.shouldComment,
      changedNodes: diff.changedNodeIds.map((id) => formatNodeRef(nodeMap.get(id), id)),
      addedNodesCount: diff.addedNodeIds.length,
      removedNodesCount: diff.removedNodeIds.length,
      introducedCycles: diff.introducedCycles.map((cycle) =>
        cycle.map((id) => formatNodeRef(nodeMap.get(id), id)),
      ),
      resolvedCyclesCount: diff.resolvedCycles.length,
      newCrossDomainEdges: diff.newCrossDomainEdges.map((edge) => ({
        source: formatNodeRef(nodeMap.get(edge.source), edge.source),
        target: formatNodeRef(nodeMap.get(edge.target), edge.target),
        kind: edge.kind,
        ...(edge.kind === "db_query" &&
          edge.confidence === "inferred" && { queryNote: "Likely database query, not proven." }),
        symbols: edge.symbols,
      })),
      impactedSurfaces: {
        routes: diff.blastRadius.impactedRoutes.map((id) => formatNodeRef(nodeMap.get(id), id)),
        apiRoutes: diff.blastRadius.impactedApiRoutes.map((id) =>
          formatNodeRef(nodeMap.get(id), id),
        ),
        tables: tableLabels(diff.blastRadius),
        externals: diff.blastRadius.impactedExternals.map((id) => nodeMap.get(id)?.label ?? id),
        crossedDomains: diff.blastRadius.crossedDomains,
      },
      ...summarizeTestImpact(diff.blastRadius, nodeMap),
      ...summarizeBuildTimeImpact(diff.blastRadius, nodeMap),
      ...mapLinks(ctx, canvasPath, prPath),
    };
  }

  const changedNodeIds: string[] = [];
  for (const file of input.changed_files) {
    const resolved = resolvePrimaryNode(ctx.ir, file);
    if (resolved) {
      changedNodeIds.push(resolved.id);
    }
  }

  const blast = computeBlastRadius(ctx.ir, { changedNodeIds });
  const shouldComment =
    blast.riskLevel !== "low" ||
    blast.impactedTables.length > 0 ||
    blast.impactedApiRoutes.length > 0;

  const primaryFocus =
    formatNodeRef(nodeMap.get(blast.changedNodeIds[0] ?? ""), blast.changedNodeIds[0] ?? "") ||
    input.changed_files[0] ||
    "";
  const prPath =
    input.pr_number !== undefined
      ? `/pull/${input.pr_number}`
      : `?focus=${encodeURIComponent(primaryFocus)}&hops=3`;

  return {
    ...fileLimitFields(ctx),
    repo: {
      owner: ctx.ir.repo.owner,
      name: ctx.ir.repo.name,
      commitSha: ctx.ir.repo.commitSha,
    },
    mode: "blast_radius_only",
    riskLevel: blast.riskLevel,
    ...(blast.tableQueryEvidence && { riskNote: blast.tableQueryEvidence.riskNote }),
    shouldComment,
    changedNodes: blast.changedNodeIds.map((id) => formatNodeRef(nodeMap.get(id), id)),
    addedNodesCount: 0,
    removedNodesCount: 0,
    introducedCycles: [],
    resolvedCyclesCount: 0,
    newCrossDomainEdges: [],
    impactedSurfaces: {
      routes: blast.impactedRoutes.map((id) => formatNodeRef(nodeMap.get(id), id)),
      apiRoutes: blast.impactedApiRoutes.map((id) => formatNodeRef(nodeMap.get(id), id)),
      tables: tableLabels(blast),
      externals: blast.impactedExternals.map((id) => nodeMap.get(id)?.label ?? id),
      crossedDomains: blast.crossedDomains,
    },
    ...summarizeTestImpact(blast, nodeMap),
    ...summarizeBuildTimeImpact(blast, nodeMap),
    ...mapLinks(ctx, prPath, prPath),
  };
}

function describeTestLinksLeftOut(count: number): string {
  return `Links to and from test files do not count toward coupling. ${count} test ${count === 1 ? "file was" : "files were"} left out.`;
}

export function checkBoundaryHealth(
  ctx: ToolContext,
  rawInput: CheckBoundaryHealthInput = {},
): BoundaryHealthResult {
  const input = CheckBoundaryHealthInputSchema.parse(rawInput);
  const excludeUtilities = input.exclude_utilities ?? true;
  const nodeMap = new Map(ctx.ir.nodes.map((n) => [n.id, n]));

  const cycleReport = detectCycles(ctx.ir, { excludeUtilities });

  const leakDetails = detectClientToServerLeaks(ctx.ir);
  const likelyOnly = leakDetails.filter((leak) => leak.likelyOnly).length;
  const clientToServerLeaks: ClientToServerLeak[] = leakDetails.map((leak) => ({
    source: leak.sourceRef,
    target: leak.targetRef,
    edgeKind: leak.edgeKind,
    reason: leak.reason,
    ...(leak.queryNote && { queryNote: leak.queryNote }),
    symbols: leak.symbols,
    ...(leak.line !== undefined ? { line: leak.line } : {}),
  }));

  // Coupling analysis (in-degree + out-degree)
  const excludedIds = new Set<string>();
  if (excludeUtilities) {
    for (const id of sharedHelperIds(ctx.ir)) excludedIds.add(id);
  }

  const inDegrees = new Map<string, number>();
  const outDegrees = new Map<string, number>();
  const leftOutTests = new Set<string>();
  for (const edge of ctx.ir.edges) {
    if (excludedIds.has(edge.source) || excludedIds.has(edge.target)) continue;
    const tests = [edge.source, edge.target].filter((id) => nodeMap.get(id)?.testFile === true);
    if (tests.length > 0) {
      for (const id of tests) leftOutTests.add(id);
      continue;
    }
    outDegrees.set(edge.source, (outDegrees.get(edge.source) ?? 0) + 1);
    inDegrees.set(edge.target, (inDegrees.get(edge.target) ?? 0) + 1);
  }

  const topCoupledNodes: CoupledNodeMetric[] = ctx.ir.nodes
    .filter((n) => !excludedIds.has(n.id))
    .map((n) => {
      const inDegree = inDegrees.get(n.id) ?? 0;
      const outDegree = outDegrees.get(n.id) ?? 0;
      return {
        id: n.id,
        label: n.label,
        kind: n.kind,
        ...(n.filePath !== undefined ? { filePath: n.filePath } : {}),
        inDegree,
        outDegree,
        totalDegree: inDegree + outDegree,
      };
    })
    .filter((m) => m.totalDegree > 0)
    .sort(
      (a, b) => b.totalDegree - a.totalDegree || b.inDegree - a.inDegree || compareLex(a.id, b.id),
    );

  const cycles = cycleReport.cycles.map((scc) => ({
    nodes: scc.map((id) => formatNodeRef(nodeMap.get(id), id)),
    size: scc.length,
  }));

  const unconfirmedLeakCount = detectUnconfirmedClientToServerLeaks(ctx.ir).length;
  const testClientFilesLeftOut = countTestClientFilesLeftOut(ctx.ir);
  const status =
    cycleReport.cycles.length > 0 || clientToServerLeaks.length > 0 ? "unhealthy" : "healthy";

  return {
    ...fileLimitFields(ctx),
    repo: {
      owner: ctx.ir.repo.owner,
      name: ctx.ir.repo.name,
      commitSha: ctx.ir.repo.commitSha,
    },
    status,
    excludeUtilities,
    cycleCount: cycleReport.cycles.length,
    cycles,
    clientToServerLeakCount: clientToServerLeaks.length,
    ...(likelyOnly > 0 && {
      likelyLeakNote: `${likelyOnly} of ${clientToServerLeaks.length} findings rely only on likely database queries, not proven queries.`,
    }),
    clientToServerLeaks,
    unconfirmedClientToServerLeakCount: unconfirmedLeakCount,
    ...(unconfirmedLeakCount > 0
      ? {
          unconfirmedClientToServerLeakNote:
            describeUnconfirmedClientToServerLeaks(unconfirmedLeakCount),
        }
      : {}),
    ...(testClientFilesLeftOut > 0 && {
      testClientFilesLeftOutNote: describeTestClientFilesLeftOut(testClientFilesLeftOut),
    }),
    topCoupledNodes,
    ...(leftOutTests.size > 0 && {
      testFilesLeftOutNote: describeTestLinksLeftOut(leftOutTests.size),
    }),
    ...mapLinks(ctx, "?view=health"),
  };
}

/**
 * The names of what the run that made the map did not read, one list for each kind the notices
 * count. The notices only count them, so that every answer and page can carry the notices whole.
 * Like the notice lines, the names are left out of a map with hidden names.
 */
function namesNotRead(ctx: ToolContext): NamesNotRead | undefined {
  const coverage = ctx.coverage;
  if (coverage === undefined || ctx.ir.redacted) return undefined;
  const named = (
    [
      ["ignoredFolders", coverage.ignoredFolders],
      ["unreadableFiles", coverage.unreadableFiles],
      ["unreadableFolders", coverage.unreadableFolders],
      ["unreadablePackageJsons", coverage.unreadablePackageJsons],
    ] as const
  ).filter(([, names]) => names.length > 0);
  return named.length > 0 ? Object.fromEntries(named) : undefined;
}

export function fileLimitFields(ctx: ToolContext, baseIr?: GraphIR): FileLimitFields {
  const notice = fileLimitNotice(ctx.ir, ctx.droppedCodeFiles);
  const baseNotice = baseIr !== undefined ? fileLimitNotice(baseIr) : undefined;
  const coverageNotices = runCoverageNotices(ctx.ir, ctx.coverage, { hideNames: true });
  const baseCoverageNotices = baseIr !== undefined ? runCoverageNotices(baseIr) : [];
  const names = namesNotRead(ctx);
  return {
    ...(notice !== undefined ? { fileLimitNotice: notice } : {}),
    ...(baseNotice !== undefined ? { baseFileLimitNotice: baseNotice } : {}),
    ...(coverageNotices.length > 0 ? { coverageNotices } : {}),
    ...(baseCoverageNotices.length > 0 ? { baseCoverageNotices } : {}),
    ...(names !== undefined ? { namesNotRead: names } : {}),
  };
}

/** A list that an answer holds only part of, and the arguments that ask for the entries after it. */
export interface ShortenedList {
  /** Where the list stands in the whole answer, as a JSON Pointer (RFC 6901). */
  list: string;
  total: number;
  shown: number;
  next: { list: string; offset: number };
}

const SHORTENED_NOTE =
  "These lists are longer than one answer can hold, so this answer holds only part of each: shown of total entries. To get the entries after them, call this tool again with the same arguments plus list and offset from that list's next.";

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

function pointerPart(key: string): string {
  return key.replace(/~/g, "~0").replace(/\//g, "~1");
}

/** An object keyed by whole numbers, such as hopBreakdown, which is a list of its entries in key order. */
function isNumberedMap(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.keys(value).every((key) => /^\d+$/.test(key))
  );
}

/**
 * Which part of an answer a list belongs to. The notices are shortened only when nothing else
 * makes the answer fit, and the names of what the run did not read get the room that the other
 * lists leave.
 */
type ListGroup = "notices" | "names" | "content";

function groupOf(key: string): ListGroup {
  if ((FILE_LIMIT_KEYS as readonly string[]).includes(key)) return "notices";
  return key === "namesNotRead" ? "names" : "content";
}

/** How many entries each list keeps: one count for each group, or a count for one list. */
interface Caps {
  group: Record<ListGroup, number>;
  list: Map<string, number>;
}

interface Shortened extends ShortenedList {
  group: ListGroup;
}

/** Keeps the first entries of every list, at any depth, as `caps` says, and records each list it shortens. */
function shortenLists(
  value: unknown,
  cap: (list: string) => number,
  pointer: string,
  from: number,
  group: ListGroup,
  shortened: Shortened[],
): unknown {
  const keep = (list: string, total: number) => {
    const shown = Math.min(cap(list), total);
    if (shown < total) {
      shortened.push({
        list,
        total: from + total,
        shown,
        next: { list, offset: from + shown },
        group,
      });
    }
    return shown;
  };
  const inner = (entry: unknown, key: string) =>
    shortenLists(entry, cap, `${pointer}/${key}`, 0, group, shortened);
  if (Array.isArray(value)) {
    return value
      .slice(0, keep(pointer, value.length))
      .map((entry, index) => inner(entry, String(from + index)));
  }
  if (isNumberedMap(value)) {
    const entries = Object.entries(value);
    return Object.fromEntries(
      entries
        .slice(0, keep(pointer, entries.length))
        .map(([key, entry]) => [key, inner(entry, key)]),
    );
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, inner(entry, pointerPart(key))]),
    );
  }
  return value;
}

function listAt(answer: object, pointer: string): unknown[] | Record<string, unknown> {
  const missing = new Error(
    `This answer has no list at "${pointer}". Ask with a list from shortened.lists of an earlier answer to the same arguments.`,
  );
  if (!pointer.startsWith("/")) throw missing;
  let value: unknown = answer;
  for (const part of pointer.slice(1).split("/")) {
    const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!Object.hasOwn(Object(value), key)) throw missing;
    value = (value as Record<string, unknown>)[key];
  }
  if (!Array.isArray(value) && !isNumberedMap(value)) throw missing;
  return value;
}

/**
 * The entries of one list from `offset` on, with the area totals, the notices and the repository.
 * A notice list asked for is sent only once, as the entries. The names of what the run did not
 * read are not repeated on a page: the notices already say that the map leaves something out.
 */
function pageOf(answer: Record<string, unknown>, list: string, offset: number) {
  const value = listAt(answer, list);
  const entries = Array.isArray(value)
    ? value.slice(offset)
    : Object.fromEntries(Object.entries(value).slice(offset));
  const context = Object.fromEntries(
    ["areaTotals", ...FILE_LIMIT_KEYS, "repo"]
      .filter((key) => answer[key] !== undefined && list !== `/${key}`)
      .map((key) => [key, answer[key]]),
  );
  const total = Array.isArray(value) ? value.length : Object.keys(value).length;
  return { ...context, list, offset, total, entries };
}

/**
 * Sends an answer as JSON of at most `maxBytes` bytes. With `page.list`, it sends that list of
 * the whole answer from `page.offset` on in `entries`. A longer answer keeps the first entries
 * of each list and names each shortened list in `shortened` with its total and the arguments
 * that ask for the entries after it. A page always holds at least one entry of the list asked
 * for when any is left, so asking for the next part always moves on.
 *
 * The room is filled in this order, each list starting from its least: one entry of the list a
 * page asks for, and none of any other, or all of it when that is no longer than its record in
 * shortened.lists.
 * 1. The notices stay whole when the answer fits with every other list at its least. Otherwise
 *    they are filled as in step 2.
 * 2. Every list of the answer itself gets the same count of first entries, the largest count
 *    found by doubling and then halving the step. Then each shortened list in turn takes more
 *    entries while they fit. Both are done again, round after round, until a round adds none.
 *    A list inside an entry gets the count of the other lists, or more in its own turn.
 * 3. The names of what the run did not read get the room left, in the same way.
 * So when the answer is sent, no shortened list of steps 2 and 3 can take its next entry within
 * `maxBytes`, where that entry is one that holds no list of its own. What shortening cannot bring within `maxBytes`, such as one long entry or notice,
 * takes the answer past it, with the notices whole; the answer stays valid.
 */
export function serializeCompactToolOutput(
  payload: object,
  page: ListPage = {},
  maxBytes = MAX_TOOL_OUTPUT_BYTES,
): string {
  if (page.offset !== undefined && page.list === undefined) {
    throw new Error("offset asks for a part of a list, so it needs list as well.");
  }
  const answer = payload as Record<string, unknown>;
  const offset = page.offset ?? 0;
  const source = page.list === undefined ? answer : pageOf(answer, page.list, offset);
  const whole = JSON.stringify(source);
  if (utf8Length(whole) <= maxBytes) return whole;

  const withNote = (body: Array<readonly [string, unknown]>, lists: Shortened[]) => {
    if (lists.length === 0) return JSON.stringify(Object.fromEntries(body));
    const records = lists.map(({ group, ...list }) => list);
    const note = ["shortened", { note: SHORTENED_NOTE, lists: records }] as const;
    const at = body.findIndex(([key]) => key === "areaTotals") + 1;
    return JSON.stringify(Object.fromEntries([...body.slice(0, at), note, ...body.slice(at)]));
  };
  const render = (caps: Caps) => {
    const shortened: Shortened[] = [];
    const cap = (group: ListGroup) => (list: string) =>
      Math.max(list === page.list ? 1 : 0, caps.list.get(list) ?? caps.group[group]);
    const body = Object.entries(source).map(([key, value]) => {
      const isEntries = page.list !== undefined && key === "entries";
      const group = groupOf(key);
      return [
        key,
        shortenLists(
          value,
          cap(group),
          isEntries ? (page.list as string) : `/${pointerPart(key)}`,
          isEntries ? offset : 0,
          group,
          shortened,
        ),
      ] as const;
    });
    return { text: withNote(body, shortened), body, shortened };
  };
  const fits = (text: string) => utf8Length(text) <= maxBytes;

  /**
   * The largest count from `low` on, where `low` fits, found by doubling and then halving the
   * step. `rest` picks the records that a count large enough to send them whole removes. A list
   * sent whole has no record, so it can be shorter than a part of it: when a count does not
   * fit, the whole of those lists is tried as well, unless the text without their records plus
   * the least that the entries left out add is already too long. A count tried shows at least
   * one entry of each such list, so each entry left out adds at least one character and a comma.
   */
  const largest = (
    low: number,
    at: (count: number) => Caps,
    rest: (list: Shortened) => boolean,
  ) => {
    let bottom = low;
    let top = Number.POSITIVE_INFINITY;
    let step = 1;
    let triedWhole = false;
    while (top - bottom > 1) {
      const count =
        top === Number.POSITIVE_INFINITY ? bottom + step : Math.floor((bottom + top) / 2);
      const tried = render(at(count));
      const isWhole = !tried.shortened.some(rest);
      if (fits(tried.text)) {
        if (isWhole) return count;
        bottom = count;
        step *= 2;
        continue;
      }
      top = count;
      if (isWhole || triedWhole) continue;
      const left = tried.shortened.filter(rest);
      const without = withNote(
        tried.body,
        tried.shortened.filter((list) => !rest(list)),
      );
      const least = left.reduce((sum, list) => sum + 2 * (list.total - list.next.offset), 0);
      if (utf8Length(without) + least <= maxBytes) {
        triedWhole = true;
        const all = render(at(Number.POSITIVE_INFINITY));
        if (fits(all.text)) return Number.POSITIVE_INFINITY;
      }
    }
    return bottom;
  };

  /**
   * Fills one group: the same count for each of its lists, then more for each in turn, and
   * again from the same count while a round adds entries.
   */
  const fill = (caps: Caps, group: ListGroup) => {
    const inGroup = (list: Shortened) => list.group === group;
    let added = true;
    while (added && render(caps).shortened.some(inGroup)) {
      const same = caps.group[group];
      caps.group[group] = largest(
        same,
        (count) => ({ ...caps, group: { ...caps.group, [group]: count } }),
        inGroup,
      );
      added = caps.group[group] > same;
      for (const list of render(caps).shortened.filter(inGroup)) {
        const more = largest(
          list.shown,
          (count) => ({ ...caps, list: new Map(caps.list).set(list.list, count) }),
          (other) => other.list === list.list,
        );
        if (more > list.shown) {
          caps.list.set(list.list, more);
          added = true;
        }
      }
    }
  };

  const caps: Caps = {
    group: { notices: Number.POSITIVE_INFINITY, names: 0, content: 0 },
    list: new Map(),
  };
  for (const list of render(caps).shortened) {
    if (list.group === "notices" || list.shown > 0) continue;
    if (2 * list.total - 1 > utf8Length(JSON.stringify(list))) continue;
    const whole: Caps = {
      ...caps,
      list: new Map(caps.list).set(list.list, Number.POSITIVE_INFINITY),
    };
    if (utf8Length(render(whole).text) <= utf8Length(render(caps).text)) {
      caps.list.set(list.list, Number.POSITIVE_INFINITY);
    }
  }
  if (!fits(render(caps).text)) {
    caps.group.notices = 0;
    if (!fits(render(caps).text)) {
      caps.group.notices = Number.POSITIVE_INFINITY;
      return render(caps).text;
    }
    fill(caps, "notices");
  }
  fill(caps, "content");
  fill(caps, "names");
  return render(caps).text;
}
