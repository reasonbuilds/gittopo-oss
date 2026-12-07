import {
  type ArchLane,
  type EdgeConfidence,
  type EdgeKind,
  type GraphEdge,
  type GraphIR,
  GraphIRSchema,
  type GraphNode,
  type ImpactDirection,
  type NodeKind,
  type RiskLevel,
  computeBlastRadius,
  computePrArchitectureDiff,
  detectCycles,
  parseGraphIR,
  projectSemanticZoom,
} from "@gittopo/graph-ir";
import { z } from "zod";

export const DEFAULT_GITTOPO_BASE_URL = "https://gittopo.com";
export const MAX_TOOL_OUTPUT_CHARS = 7600;

export interface ToolContext {
  ir: GraphIR;
  baseUrl?: string;
}

export const GetArchitectureOverviewInputSchema = z.object({
  zoom_level: z.enum(["L0", "L1"]).optional(),
  domain: z.string().min(1).optional(),
});
export type GetArchitectureOverviewInput = z.infer<typeof GetArchitectureOverviewInputSchema>;

export const GetBlastRadiusInputSchema = z.object({
  targets: z.array(z.string().min(1)).min(1).max(50),
  max_hops: z.number().int().min(0).max(6).optional(),
  downstream_hops: z.number().int().min(0).max(4).optional(),
  include_utilities: z.boolean().optional(),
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
  exclude_utilities: z.boolean().optional(),
});
export type CheckBoundaryHealthInput = z.infer<typeof CheckBoundaryHealthInputSchema>;

export interface ArchitectureOverviewResult {
  repo: { owner: string; name: string; commitSha: string };
  zoomLevel: "L0" | "L1" | "L2";
  focusDomain?: string;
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
  }>;
  utilityCount: number;
  hiddenNodeCount: number;
  canvasUrl: string;
}

export interface BlastRadiusHopEntry {
  id: string;
  label: string;
  kind: NodeKind;
  direction: ImpactDirection;
  filePath?: string;
}

export interface BlastRadiusToolResult {
  repo: { owner: string; name: string; commitSha: string };
  riskLevel: RiskLevel;
  targets: string[];
  unresolvedTargets: string[];
  maxHops: number;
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
  impactedTables: Array<{ id: string; label: string; hops: number }>;
  impactedExternals: Array<{ id: string; label: string; hops: number }>;
  crossedDomains: Array<{ id: string; label: string }>;
  hopBreakdown: Record<string, BlastRadiusHopEntry[]>;
  canvasUrl: string;
}

export interface TracePathHop {
  step: number;
  from: string;
  fromLabel: string;
  to: string;
  toLabel: string;
  edgeKind: EdgeKind;
  confidence: EdgeConfidence;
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

export interface TracePathResult {
  repo: { owner: string; name: string; commitSha: string };
  found: boolean;
  from: TracePathEndpoint | null;
  to: TracePathEndpoint | null;
  hopCount: number | null;
  hops: TracePathHop[];
  reason?: string;
  canvasUrl: string;
}

export interface PrArchitectureDiffToolResult {
  repo: { owner: string; name: string; commitSha: string };
  mode: "full_diff" | "blast_radius_only";
  riskLevel: RiskLevel;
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
  }>;
  impactedSurfaces: {
    routes: string[];
    apiRoutes: string[];
    tables: string[];
    externals: string[];
    crossedDomains: string[];
  };
  prUrl: string;
  canvasUrl: string;
}

export interface ClientToServerLeak {
  source: string;
  target: string;
  edgeKind: EdgeKind;
  reason: "db_table" | "api_route" | "server_module";
  symbols: string[];
  line?: number;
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

export interface BoundaryHealthResult {
  repo: { owner: string; name: string; commitSha: string };
  status: "healthy" | "unhealthy";
  excludeUtilities: boolean;
  cycleCount: number;
  cycles: Array<{ nodes: string[]; size: number }>;
  clientToServerLeakCount: number;
  clientToServerLeaks: ClientToServerLeak[];
  topCoupledNodes: CoupledNodeMetric[];
  canvasUrl: string;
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

function buildRepoBaseUrl(ir: GraphIR, baseUrl?: string): string {
  const root = normalizeBaseUrl(baseUrl);
  return `${root}/${encodeURIComponent(ir.repo.owner)}/${encodeURIComponent(ir.repo.name)}`;
}

function normalizePathQuery(raw: string): string {
  return raw.trim().replace(/^\.\//, "").replace(/^\/+/, "");
}

function formatNodeRef(node: GraphNode | undefined, fallbackId: string): string {
  if (!node) return fallbackId;
  return node.filePath ?? node.id;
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

function resolveDomainId(ir: GraphIR, query: string): string | null {
  const trimmed = query.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();

  const exact = ir.domains.find(
    (d) =>
      d.id === trimmed ||
      d.id.toLowerCase() === lower ||
      d.id.toLowerCase() === `domain:${lower}` ||
      d.label.toLowerCase() === lower,
  );
  if (exact) return exact.id;

  const partial = ir.domains
    .filter((d) => d.id.toLowerCase().includes(lower) || d.label.toLowerCase().includes(lower))
    .sort((a, b) => compareLex(a.id, b.id));
  return partial[0]?.id ?? null;
}

export function getArchitectureOverview(
  ctx: ToolContext,
  rawInput: GetArchitectureOverviewInput = {},
): ArchitectureOverviewResult {
  const input = GetArchitectureOverviewInputSchema.parse(rawInput);
  const requestedZoom = input.zoom_level ?? "L1";
  const repoUrl = buildRepoBaseUrl(ctx.ir, ctx.baseUrl);

  const focusDomainId = input.domain
    ? (resolveDomainId(ctx.ir, input.domain) ??
      (input.domain.startsWith("domain:") ? input.domain : `domain:${input.domain.toLowerCase()}`))
    : undefined;

  const projected = focusDomainId
    ? projectSemanticZoom(ctx.ir, { level: "L2", focusDomainId })
    : projectSemanticZoom(ctx.ir, { level: requestedZoom });

  const domains = [...ctx.ir.domains]
    .sort((a, b) => b.nodeCount - a.nodeCount || compareLex(a.id, b.id))
    .slice(0, 30)
    .map((d) => ({
      id: d.id,
      label: d.label,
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

  const topSuperEdges = [...projected.edges]
    .sort((a, b) => b.edgeCount - a.edgeCount || compareLex(a.id, b.id))
    .slice(0, 25)
    .map((e) => ({
      source: e.source,
      target: e.target,
      kind: e.kind,
      edgeCount: e.edgeCount,
      confidence: e.confidence,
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

  const canvasUrl = focusDomainId
    ? `${repoUrl}?zoom=L2&domain=${encodeURIComponent(focusDomainId)}`
    : `${repoUrl}?zoom=${requestedZoom}`;

  return {
    repo: {
      owner: ctx.ir.repo.owner,
      name: ctx.ir.repo.name,
      commitSha: ctx.ir.repo.commitSha,
    },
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
    canvasUrl,
  };
}

export function getBlastRadius(
  ctx: ToolContext,
  rawInput: GetBlastRadiusInput,
): BlastRadiusToolResult {
  const input = GetBlastRadiusInputSchema.parse(rawInput);
  const maxHops = input.max_hops ?? 3;
  const downstreamHops = input.downstream_hops ?? 1;
  const includeUtilities = input.include_utilities ?? false;

  const nodeMap = new Map(ctx.ir.nodes.map((n) => [n.id, n]));
  const domainMap = new Map(ctx.ir.domains.map((d) => [d.id, d.label]));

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
    maxUpstreamHops: maxHops,
    maxDownstreamHops: downstreamHops,
    includeUtilities,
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
      bucket.push({
        id: nodeId,
        label: node?.label ?? nodeId,
        kind: node?.kind ?? "file",
        direction: impact.direction,
        ...(node?.filePath !== undefined ? { filePath: node.filePath } : {}),
      });
    }
    hopBreakdown[key] = bucket;
  }

  const primaryFocusId = blast.changedNodeIds[0] ?? input.targets[0] ?? "";
  const primaryFocusNode = nodeMap.get(primaryFocusId);
  const focusParam = primaryFocusNode?.filePath ?? primaryFocusId;
  const repoUrl = buildRepoBaseUrl(ctx.ir, ctx.baseUrl);
  const canvasUrl = `${repoUrl}?focus=${encodeURIComponent(focusParam)}&hops=${maxHops}`;

  return {
    repo: {
      owner: ctx.ir.repo.owner,
      name: ctx.ir.repo.name,
      commitSha: ctx.ir.repo.commitSha,
    },
    riskLevel: blast.riskLevel,
    targets: blast.changedNodeIds,
    unresolvedTargets,
    maxHops,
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
    impactedTables: blast.impactedTables.slice(0, 20).map((id) => ({
      id,
      label: nodeMap.get(id)?.label ?? id,
      hops: blast.impactByNodeId[id]?.hops ?? 0,
    })),
    impactedExternals: blast.impactedExternals.slice(0, 20).map((id) => ({
      id,
      label: nodeMap.get(id)?.label ?? id,
      hops: blast.impactByNodeId[id]?.hops ?? 0,
    })),
    crossedDomains: blast.crossedDomains.slice(0, 20).map((id) => ({
      id,
      label: domainMap.get(id) ?? id,
    })),
    hopBreakdown,
    canvasUrl,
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
  const repoUrl = buildRepoBaseUrl(ctx.ir, ctx.baseUrl);

  const fromNode = resolvePrimaryNode(ctx.ir, input.from);
  const toNode = resolvePrimaryNode(ctx.ir, input.to);

  const canvasUrl = `${repoUrl}?traceFrom=${encodeURIComponent(fromNode?.filePath ?? fromNode?.id ?? input.from)}&traceTo=${encodeURIComponent(toNode?.filePath ?? toNode?.id ?? input.to)}`;

  if (!fromNode || !toNode) {
    const missing: string[] = [];
    if (!fromNode) missing.push(`from="${input.from}"`);
    if (!toNode) missing.push(`to="${input.to}"`);
    return {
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
      canvasUrl,
    };
  }

  if (fromNode.id === toNode.id) {
    return {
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
      canvasUrl,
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
      canvasUrl,
    };
  }

  const chain: GraphEdge[] = [];
  let cursor = toNode.id;
  while (cursor !== fromNode.id) {
    const edge = parentEdge.get(cursor);
    if (!edge) break;
    chain.push(edge);
    cursor = edge.source;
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
    symbols: edge.symbols.slice(0, 10),
    ...(edge.line !== undefined ? { line: edge.line } : {}),
  }));

  return {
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
    canvasUrl,
  };
}

export function getPrArchitectureDiff(
  ctx: ToolContext,
  rawInput: GetPrArchitectureDiffInput,
): PrArchitectureDiffToolResult {
  const input = GetPrArchitectureDiffInputSchema.parse(rawInput);
  const nodeMap = new Map(ctx.ir.nodes.map((n) => [n.id, n]));
  const repoUrl = buildRepoBaseUrl(ctx.ir, ctx.baseUrl);

  if (input.base_ir) {
    const baseIr = parseGraphIR(input.base_ir);
    const diff = computePrArchitectureDiff(baseIr, ctx.ir, input.changed_files);
    const primaryFocus =
      formatNodeRef(nodeMap.get(diff.changedNodeIds[0] ?? ""), diff.changedNodeIds[0] ?? "") ||
      input.changed_files[0] ||
      "";
    const prUrl =
      input.pr_number !== undefined
        ? `${repoUrl}/pull/${input.pr_number}`
        : `${repoUrl}/compare/${encodeURIComponent(diff.baseCommitSha)}...${encodeURIComponent(diff.headCommitSha)}`;
    const canvasUrl =
      input.pr_number !== undefined
        ? prUrl
        : `${repoUrl}?focus=${encodeURIComponent(primaryFocus)}&hops=3`;

    return {
      repo: {
        owner: ctx.ir.repo.owner,
        name: ctx.ir.repo.name,
        commitSha: ctx.ir.repo.commitSha,
      },
      mode: "full_diff",
      riskLevel: diff.blastRadius.riskLevel,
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
      newCrossDomainEdges: diff.newCrossDomainEdges.slice(0, 20).map((edge) => ({
        source: formatNodeRef(nodeMap.get(edge.source), edge.source),
        target: formatNodeRef(nodeMap.get(edge.target), edge.target),
        kind: edge.kind,
        symbols: edge.symbols.slice(0, 6),
      })),
      impactedSurfaces: {
        routes: diff.blastRadius.impactedRoutes
          .slice(0, 20)
          .map((id) => formatNodeRef(nodeMap.get(id), id)),
        apiRoutes: diff.blastRadius.impactedApiRoutes
          .slice(0, 20)
          .map((id) => formatNodeRef(nodeMap.get(id), id)),
        tables: diff.blastRadius.impactedTables
          .slice(0, 20)
          .map((id) => nodeMap.get(id)?.label ?? id),
        externals: diff.blastRadius.impactedExternals
          .slice(0, 20)
          .map((id) => nodeMap.get(id)?.label ?? id),
        crossedDomains: diff.blastRadius.crossedDomains.slice(0, 20),
      },
      prUrl,
      canvasUrl,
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
  const prUrl =
    input.pr_number !== undefined
      ? `${repoUrl}/pull/${input.pr_number}`
      : `${repoUrl}?focus=${encodeURIComponent(primaryFocus)}&hops=3`;

  return {
    repo: {
      owner: ctx.ir.repo.owner,
      name: ctx.ir.repo.name,
      commitSha: ctx.ir.repo.commitSha,
    },
    mode: "blast_radius_only",
    riskLevel: blast.riskLevel,
    shouldComment,
    changedNodes: blast.changedNodeIds.slice(0, 30).map((id) => formatNodeRef(nodeMap.get(id), id)),
    addedNodesCount: 0,
    removedNodesCount: 0,
    introducedCycles: [],
    resolvedCyclesCount: 0,
    newCrossDomainEdges: [],
    impactedSurfaces: {
      routes: blast.impactedRoutes.slice(0, 20).map((id) => formatNodeRef(nodeMap.get(id), id)),
      apiRoutes: blast.impactedApiRoutes
        .slice(0, 20)
        .map((id) => formatNodeRef(nodeMap.get(id), id)),
      tables: blast.impactedTables.slice(0, 20).map((id) => nodeMap.get(id)?.label ?? id),
      externals: blast.impactedExternals.slice(0, 20).map((id) => nodeMap.get(id)?.label ?? id),
      crossedDomains: blast.crossedDomains.slice(0, 20),
    },
    prUrl,
    canvasUrl: prUrl,
  };
}

function hasServerOnlyEnvSummary(node: GraphNode): boolean {
  if (!node.summary || !node.summary.startsWith("Env keys:")) return false;
  const rawKeys = node.summary
    .slice("Env keys:".length)
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);
  return rawKeys.some(
    (key) =>
      !key.startsWith("NEXT_PUBLIC_") && !key.startsWith("VITE_") && !key.startsWith("PUBLIC_"),
  );
}

export function checkBoundaryHealth(
  ctx: ToolContext,
  rawInput: CheckBoundaryHealthInput = {},
): BoundaryHealthResult {
  const input = CheckBoundaryHealthInputSchema.parse(rawInput);
  const excludeUtilities = input.exclude_utilities ?? true;
  const nodeMap = new Map(ctx.ir.nodes.map((n) => [n.id, n]));

  const cycleReport = detectCycles(ctx.ir, { excludeUtilities });

  // Identify nodes that query DB tables directly
  const nodesWithDbQuery = new Set<string>();
  for (const edge of ctx.ir.edges) {
    if (edge.kind === "db_query") {
      nodesWithDbQuery.add(edge.source);
    }
  }

  const clientToServerLeaks: ClientToServerLeak[] = [];
  for (const edge of ctx.ir.edges) {
    if (edge.kind !== "import" && edge.kind !== "db_query") continue;

    const src = nodeMap.get(edge.source);
    const tgt = nodeMap.get(edge.target);
    if (!src || !tgt) continue;
    if (src.directive !== "use_client") continue;
    if (tgt.kind === "server_action" || tgt.directive === "use_client") continue;

    let reason: ClientToServerLeak["reason"] | null = null;
    if (tgt.kind === "db_table") {
      reason = "db_table";
    } else if (tgt.kind === "api_route") {
      reason = "api_route";
    } else if (
      tgt.lane === "data" ||
      tgt.directive === "use_server" ||
      nodesWithDbQuery.has(tgt.id) ||
      hasServerOnlyEnvSummary(tgt)
    ) {
      reason = "server_module";
    }

    if (reason) {
      clientToServerLeaks.push({
        source: formatNodeRef(src, src.id),
        target: formatNodeRef(tgt, tgt.id),
        edgeKind: edge.kind,
        reason,
        symbols: edge.symbols.slice(0, 6),
        ...(edge.line !== undefined ? { line: edge.line } : {}),
      });
    }
  }

  clientToServerLeaks.sort(
    (a, b) => compareLex(a.source, b.source) || compareLex(a.target, b.target),
  );

  // Coupling analysis (in-degree + out-degree)
  const excludedIds = new Set<string>();
  if (excludeUtilities) {
    for (const node of ctx.ir.nodes) {
      if (node.isUtility === true || node.kind === "utility") {
        excludedIds.add(node.id);
      }
    }
  }

  const inDegrees = new Map<string, number>();
  const outDegrees = new Map<string, number>();
  for (const edge of ctx.ir.edges) {
    if (excludedIds.has(edge.source) || excludedIds.has(edge.target)) continue;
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

  const repoUrl = buildRepoBaseUrl(ctx.ir, ctx.baseUrl);
  const status =
    cycleReport.cycles.length > 0 || clientToServerLeaks.length > 0 ? "unhealthy" : "healthy";

  return {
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
    clientToServerLeaks: clientToServerLeaks.slice(0, 20),
    topCoupledNodes,
    canvasUrl: `${repoUrl}?view=health`,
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

  const suffix = ',"truncated":true}';
  const sliceLen = Math.max(0, maxChars - suffix.length - 64);
  return JSON.stringify({
    truncated: true,
    maxChars,
    preview: serialized.slice(0, sliceLen),
  });
}
