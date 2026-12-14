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
export const MAX_TOOL_OUTPUT_CHARS = 7600;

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
}

const FILE_LIMIT_KEYS = [
  "fileLimitNotice",
  "baseFileLimitNotice",
  "coverageNotices",
  "baseCoverageNotices",
] as const;

/** Fields a cut answer keeps whole ahead of its preview, in this order. */
const KEPT_WHEN_CUT = ["areaTotals", ...FILE_LIMIT_KEYS] as const;

export const GetArchitectureOverviewInputSchema = z.object({
  zoom_level: z.enum(["L0", "L1"]).optional(),
  domain: z
    .string()
    .min(1)
    .optional()
    .describe(
      "An area id or name, or part of one. When several areas match, the answer lists them in matchingAreas and shows no area; ask again with one of their ids. When none matches, the answer says so and lists every area name in areaNames.",
    ),
});
export type GetArchitectureOverviewInput = z.infer<typeof GetArchitectureOverviewInputSchema>;

export const GetBlastRadiusInputSchema = z.object({
  targets: z.array(z.string().min(1)).min(1).max(50),
  max_hops: z.number().int().min(0).optional(),
  downstream_hops: z.number().int().min(0).optional(),
});
export type GetBlastRadiusInput = z.infer<typeof GetBlastRadiusInputSchema>;

export const TracePathInputSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  max_depth: z.number().int().min(1).max(12).optional(),
});
export type TracePathInput = z.infer<typeof TracePathInputSchema>;

export const GetPrArchitectureDiffInputSchema = z.object({
  changed_files: z.array(z.string().min(1)).min(1).max(200),
  base_ir: GraphIRSchema.optional(),
  pr_number: z.number().int().positive().optional(),
});
export type GetPrArchitectureDiffInput = z.infer<typeof GetPrArchitectureDiffInputSchema>;

export const CheckBoundaryHealthInputSchema = z.object({
  exclude_utilities: z
    .boolean()
    .optional()
    .describe(
      "Leave a true shared helper out of the loop check and the coupling list. Does not change which files change impact lists. Defaults to true.",
    ),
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
  changedCycles: Array<{ before: string[][]; after: string[][]; grew: boolean }>;
  /** Present when the change removes items from the base map, scored on that map. */
  formerImpact?: { changedNodes: string[]; users: string[]; uses: string[] };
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

function formerImpact(blast: BlastRadiusResult, baseNodeMap: Map<string, GraphNode>) {
  const byDirection = (direction: ImpactDirection) =>
    blast.subgraphNodeIds
      .filter((id) => blast.impactByNodeId[id]?.direction === direction)
      .map((id) => formatNodeRef(baseNodeMap.get(id), id));
  return {
    changedNodes: byDirection("changed"),
    users: byDirection("upstream"),
    uses: byDirection("downstream"),
  };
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
      files: impact.nodeIds.slice(0, 20).map((id) => formatNodeRef(nodeMap.get(id), id)),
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
      files: impact.nodeIds.slice(0, 20).map((id) => formatNodeRef(nodeMap.get(id), id)),
      note: impact.note,
      ...(impact.hopLimit && { hopLimit: impact.hopLimit }),
    },
  };
}

function stripExtension(value: string): string {
  return value.replace(/\.(?:[cm]?[tj]sx?)$/i, "");
}

export function resolveNodeCandidates(ir: GraphIR, rawQuery: string): GraphNode[] {
  const trimmed = rawQuery.trim();
  if (!trimmed) return [];

  const normalized = normalizePathQuery(trimmed);
  const lower = normalized.toLowerCase();

  // Tier 1: Exact node ID match
  const exactId = ir.nodes.find((n) => n.id === trimmed || n.id === normalized);
  if (exactId) return [exactId];

  // Tier 2: Exact filePath or `file:<path>` match
  const byFileId = ir.nodes.find(
    (n) =>
      n.id === `file:${normalized}` ||
      (n.filePath !== undefined && normalizePathQuery(n.filePath) === normalized),
  );
  if (byFileId) return [byFileId];

  // Tier 3: Exact sdk:<slug>, table:<slug>, or domain:<slug>
  const prefixedMatches = ir.nodes.filter(
    (n) =>
      n.id.toLowerCase() === `sdk:${lower}` ||
      n.id.toLowerCase() === `table:${lower}` ||
      n.id.toLowerCase() === `domain:${lower}`,
  );
  if (prefixedMatches.length > 0) {
    return prefixedMatches.sort((a, b) => compareLex(a.id, b.id));
  }

  // Tier 4: Case-insensitive label or filename stem match
  const labelMatches = ir.nodes.filter((n) => {
    if (n.label.toLowerCase() === lower) return true;
    if (n.filePath) {
      const normPath = normalizePathQuery(n.filePath).toLowerCase();
      if (stripExtension(normPath) === stripExtension(lower)) return true;
      const baseName = normPath.split("/").pop() ?? "";
      if (baseName === lower || stripExtension(baseName) === lower) return true;
    }
    return false;
  });
  if (labelMatches.length > 0) {
    return labelMatches.sort((a, b) => {
      const prioDiff = NODE_RESOLUTION_PRIORITY[b.kind] - NODE_RESOLUTION_PRIORITY[a.kind];
      if (prioDiff !== 0) return prioDiff;
      return compareLex(a.id, b.id);
    });
  }

  // Tier 5: Path segment or substring match (e.g. "checkout" -> app/checkout/page.tsx)
  const segmentMatches = ir.nodes.filter((n) => {
    if (n.id.toLowerCase().includes(lower) || n.label.toLowerCase().includes(lower)) {
      return true;
    }
    if (n.filePath) {
      const segments = normalizePathQuery(n.filePath)
        .toLowerCase()
        .split("/")
        .map((seg) => stripExtension(seg));
      if (segments.includes(lower)) return true;
    }
    return false;
  });

  return segmentMatches.sort((a, b) => {
    const prioDiff = NODE_RESOLUTION_PRIORITY[b.kind] - NODE_RESOLUTION_PRIORITY[a.kind];
    if (prioDiff !== 0) return prioDiff;
    return compareLex(a.id, b.id);
  });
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
    .slice(0, 30)
    .map((d) => ({
      id: d.id,
      label: areaDisplayName(names, d.id),
      lane: d.lane,
      nodeCount: d.nodeCount,
    }));

  const dbTables = ctx.ir.nodes
    .filter((n) => n.kind === "db_table")
    .sort((a, b) => compareLex(a.id, b.id))
    .slice(0, 30)
    .map((n) => ({ id: n.id, label: n.label }));

  const externalSdks = ctx.ir.nodes
    .filter((n) => n.kind === "external_sdk")
    .sort((a, b) => compareLex(a.id, b.id))
    .slice(0, 30)
    .map((n) => ({ id: n.id, label: n.label }));

  const likelyQueries = new Set(
    ctx.ir.edges
      .filter((edge) => edge.kind === "db_query" && edge.confidence === "inferred")
      .map((edge) => edge.id),
  );
  const topSuperEdges = [...projected.edges]
    .sort((a, b) => b.edgeCount - a.edgeCount || compareLex(a.id, b.id))
    .slice(0, 25)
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
        .slice(0, 30)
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

  const build = (totals?: AreaTotals): ArchitectureOverviewResult =>
    noteShownPartOfList({
      ...(totals !== undefined ? { areaTotals: totals } : {}),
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
    });

  const answer = build();
  if (!domainNodes) return answer;
  const ownFiles = projected.nodes[0]?.memberCount ?? 0;
  const outsideItems =
    projected.nodes.filter((n) => n.isGhost).length + (projected.hiddenGhostCount ?? 0);
  const listsAll = domainNodes.length === ownFiles + outsideItems;
  if (listsAll && JSON.stringify(answer).length <= MAX_TOOL_OUTPUT_CHARS) return answer;
  return build({ ownFiles, outsideItems });
}

/** How many entries of a list in the answer stay whole when the answer is cut to its preview. */
function shownListEntries(
  answer: ArchitectureOverviewResult,
  key: "matchingAreas" | "areaNames",
): number {
  const list: readonly unknown[] = answer[key] ?? [];
  const output = serializeCompactToolOutput(answer);
  const cut = JSON.parse(output) as { truncated?: boolean; preview?: string };
  if (cut.truncated !== true) return list.length;
  const previewLength = cut.preview?.length ?? 0;
  let end = JSON.stringify(answer).indexOf(`"${key}":[`) + key.length + 4;
  let shown = 0;
  for (const entry of list) {
    end += JSON.stringify(entry).length + (shown > 0 ? 1 : 0);
    if (end > previewLength) break;
    shown += 1;
  }
  return shown;
}

/**
 * An answer longer than the tool's output limit comes back cut. When the cut ends a list
 * of areas early, the note says how many of the areas the answer still shows.
 *
 * Every count written with the same number of characters gives the note the same length,
 * so the cut falls in the same place. The note takes the count that fits its own width.
 * Where no width fits, such as 100 areas shown with a count of two digits and 99 with a
 * count of three, the count is written with a space before it to the width of the total.
 */
function noteShownPartOfList(answer: ArchitectureOverviewResult): ArchitectureOverviewResult {
  const key = answer.matchingAreas ? "matchingAreas" : answer.areaNames ? "areaNames" : undefined;
  if (!key || answer.note === undefined) return answer;
  const total = (answer[key] ?? []).length;
  if (shownListEntries(answer, key) >= total) return answer;
  const withNote = (shown: string): ArchitectureOverviewResult => ({
    ...answer,
    note: `${answer.note} This answer is longer than the tool's output limit, so it is cut and ${key} shows only the first ${shown} of these ${total} areas.`,
  });
  const width = String(total).length;
  for (let digits = width; digits > 0; digits -= 1) {
    const shown = String(shownListEntries(withNote("0".repeat(digits)), key));
    if (shown.length === digits) return withNote(shown);
  }
  return withNote(String(shownListEntries(withNote("0".repeat(width)), key)).padStart(width));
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
    if (bucket.length < 20) {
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
    }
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
    impactedRoutes: blast.impactedRoutes.slice(0, 20).map((id) => {
      const node = nodeMap.get(id);
      return {
        id,
        label: node?.label ?? id,
        ...(node?.filePath !== undefined ? { filePath: node.filePath } : {}),
        hops: blast.impactByNodeId[id]?.hops ?? 0,
      };
    }),
    impactedApiRoutes: blast.impactedApiRoutes.slice(0, 20).map((id) => {
      const node = nodeMap.get(id);
      return {
        id,
        label: node?.label ?? id,
        kind: node?.kind ?? "api_route",
        ...(node?.filePath !== undefined ? { filePath: node.filePath } : {}),
        hops: blast.impactByNodeId[id]?.hops ?? 0,
      };
    }),
    impactedTables: blast.impactedTables.slice(0, 20).map((id) => {
      const queryNote = describeTableQueryEvidence(blast.tableQueryEvidence, id);
      return {
        id,
        label: nodeMap.get(id)?.label ?? id,
        hops: blast.impactByNodeId[id]?.hops ?? 0,
        ...(queryNote && { queryNote }),
      };
    }),
    impactedExternals: blast.impactedExternals.slice(0, 20).map((id) => ({
      id,
      label: nodeMap.get(id)?.label ?? id,
      hops: blast.impactByNodeId[id]?.hops ?? 0,
    })),
    crossedDomains: blast.crossedDomains.slice(0, 20).map((id) => ({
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
  const maxDepth = input.max_depth ?? 8;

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
      reason: `No directed path found within ${maxDepth} hops`,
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
    symbols: edge.symbols.slice(0, 10),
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
    blast.impactedTables.slice(0, 20).map((id) => {
      const label = nodeMap.get(id)?.label ?? id;
      const note = describeTableQueryEvidence(blast.tableQueryEvidence, id);
      return note ? `${label} (${note})` : label;
    });

  if (input.base_ir) {
    const baseIr = parseGraphIR(input.base_ir);
    const diff = computePrArchitectureDiff(baseIr, ctx.ir, input.changed_files);
    const baseNodeMap = new Map(baseIr.nodes.map((n) => [n.id, n]));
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
      changedNodes: diff.changedNodeIds
        .slice(0, 30)
        .map((id) => formatNodeRef(nodeMap.get(id), id)),
      addedNodesCount: diff.addedNodeIds.length,
      removedNodesCount: diff.removedNodeIds.length,
      introducedCycles: diff.introducedCycles
        .slice(0, 10)
        .map((cycle) => cycle.map((id) => formatNodeRef(nodeMap.get(id), id))),
      resolvedCyclesCount: diff.resolvedCycles.length,
      changedCycles: diff.changedCycles.map(({ before, after, grew }) => ({
        before: before.map((cycle) => cycle.map((id) => formatNodeRef(baseNodeMap.get(id), id))),
        after: after.map((cycle) => cycle.map((id) => formatNodeRef(nodeMap.get(id), id))),
        grew,
      })),
      ...(diff.baseImpact && { formerImpact: formerImpact(diff.baseImpact, baseNodeMap) }),
      newCrossDomainEdges: diff.newCrossDomainEdges.slice(0, 20).map((edge) => ({
        source: formatNodeRef(nodeMap.get(edge.source), edge.source),
        target: formatNodeRef(nodeMap.get(edge.target), edge.target),
        kind: edge.kind,
        ...(edge.kind === "db_query" &&
          edge.confidence === "inferred" && { queryNote: "Likely database query, not proven." }),
        symbols: edge.symbols.slice(0, 6),
      })),
      impactedSurfaces: {
        routes: diff.blastRadius.impactedRoutes
          .slice(0, 20)
          .map((id) => formatNodeRef(nodeMap.get(id), id)),
        apiRoutes: diff.blastRadius.impactedApiRoutes
          .slice(0, 20)
          .map((id) => formatNodeRef(nodeMap.get(id), id)),
        tables: tableLabels(diff.blastRadius),
        externals: diff.blastRadius.impactedExternals
          .slice(0, 20)
          .map((id) => nodeMap.get(id)?.label ?? id),
        crossedDomains: diff.blastRadius.crossedDomains.slice(0, 20),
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
    changedNodes: blast.changedNodeIds.slice(0, 30).map((id) => formatNodeRef(nodeMap.get(id), id)),
    addedNodesCount: 0,
    removedNodesCount: 0,
    introducedCycles: [],
    resolvedCyclesCount: 0,
    changedCycles: [],
    newCrossDomainEdges: [],
    impactedSurfaces: {
      routes: blast.impactedRoutes.slice(0, 20).map((id) => formatNodeRef(nodeMap.get(id), id)),
      apiRoutes: blast.impactedApiRoutes
        .slice(0, 20)
        .map((id) => formatNodeRef(nodeMap.get(id), id)),
      tables: tableLabels(blast),
      externals: blast.impactedExternals.slice(0, 20).map((id) => nodeMap.get(id)?.label ?? id),
      crossedDomains: blast.crossedDomains.slice(0, 20),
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
    symbols: leak.symbols.slice(0, 6),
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
    )
    .slice(0, 10);

  const cycles = cycleReport.cycles.slice(0, 15).map((scc) => ({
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
    clientToServerLeaks: clientToServerLeaks.slice(0, 20),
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

export function fileLimitFields(ctx: ToolContext, baseIr?: GraphIR): FileLimitFields {
  const notice = fileLimitNotice(ctx.ir, ctx.droppedCodeFiles);
  const baseNotice = baseIr !== undefined ? fileLimitNotice(baseIr) : undefined;
  const coverageNotices = runCoverageNotices(ctx.ir, ctx.coverage);
  const baseCoverageNotices = baseIr !== undefined ? runCoverageNotices(baseIr) : [];
  return {
    ...(notice !== undefined ? { fileLimitNotice: notice } : {}),
    ...(baseNotice !== undefined ? { baseFileLimitNotice: baseNotice } : {}),
    ...(coverageNotices.length > 0 ? { coverageNotices } : {}),
    ...(baseCoverageNotices.length > 0 ? { baseCoverageNotices } : {}),
  };
}

export function serializeCompactToolOutput(
  payload: unknown,
  maxChars = MAX_TOOL_OUTPUT_CHARS,
): string {
  const serialized = JSON.stringify(payload);
  if (serialized.length <= maxChars) {
    return serialized;
  }

  const kept: Record<string, unknown> = {};
  if (typeof payload === "object" && payload !== null) {
    for (const key of KEPT_WHEN_CUT) {
      const value = (payload as Record<string, unknown>)[key];
      if (value !== undefined) {
        kept[key] = value;
      }
    }
  }

  const build = (previewLen: number): string =>
    JSON.stringify({
      truncated: true,
      maxChars,
      ...kept,
      preview: serialized.slice(0, previewLen),
    });

  const suffix = ',"truncated":true}';
  let previewLen = Math.max(0, maxChars - suffix.length - 64);
  let output = build(previewLen);
  if (Object.keys(kept).length === 0) return output;
  while (output.length > maxChars && previewLen > 0) {
    previewLen = Math.max(0, previewLen - (output.length - maxChars));
    output = build(previewLen);
  }
  return output;
}
