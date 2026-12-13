import {
  appDisplayName,
  areaDisplayName,
  areaDisplayNames,
  rootAppHoldsOnlyRootFiles,
} from "./area-names.js";
import {
  ARCH_LANE_PARTITION,
  type EdgeConfidence,
  type EdgeKind,
  type GraphEdge,
  type GraphIR,
  type GraphNode,
  MAX_MOUNTED_NODES,
  type NodeKind,
  type ProjectedEdge,
  type ProjectedGraph,
  type ProjectedNode,
  type ZoomLevel,
  type ZoomQuery,
} from "./schema.js";
import { scoreUtilities } from "./utility-scorer.js";

const KIND_PRIORITY: Record<NodeKind, number> = {
  app: 100,
  domain: 95,
  api_route: 90,
  route: 88,
  server_action: 85,
  db_table: 84,
  external_sdk: 82,
  service: 60,
  component: 50,
  file: 40,
  utility: 10,
};

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function aggregateSuperEdges(
  rawEdges: GraphEdge[],
  mapNodeId: (nodeId: string) => string | null,
  allowedProjectedIds: Set<string>,
): ProjectedEdge[] {
  const buckets = new Map<
    string,
    {
      source: string;
      target: string;
      kind: EdgeKind;
      confidence: EdgeConfidence;
      underlyingEdgeIds: string[];
    }
  >();

  for (const edge of rawEdges) {
    const src = mapNodeId(edge.source);
    const tgt = mapNodeId(edge.target);
    if (!src || !tgt || src === tgt) continue;
    if (!allowedProjectedIds.has(src) || !allowedProjectedIds.has(tgt)) continue;

    const key = `${src}->${tgt}:${edge.kind}`;
    const existing = buckets.get(key);
    if (existing) {
      existing.underlyingEdgeIds.push(edge.id);
      if (edge.confidence === "deterministic") {
        existing.confidence = "deterministic";
      }
    } else {
      buckets.set(key, {
        source: src,
        target: tgt,
        kind: edge.kind,
        confidence: edge.confidence,
        underlyingEdgeIds: [edge.id],
      });
    }
  }

  return [...buckets.entries()]
    .map(([id, b]) => ({
      id,
      source: b.source,
      target: b.target,
      kind: b.kind,
      confidence: b.confidence,
      edgeCount: b.underlyingEdgeIds.length,
      underlyingEdgeIds: b.underlyingEdgeIds.sort(compareLex),
    }))
    .sort((a, b) => compareLex(a.id, b.id));
}

function enforceNodeCap(
  candidates: ProjectedNode[],
  maxNodes: number,
  degreeMap: Map<string, number>,
): { kept: ProjectedNode[]; hiddenCount: number } {
  if (candidates.length <= maxNodes) {
    return { kept: candidates, hiddenCount: 0 };
  }

  const ranked = [...candidates].sort((a, b) => {
    // Prioritize blast-radius changed/closest nodes first
    const aHops = a.impact ? a.impact.hops : 999;
    const bHops = b.impact ? b.impact.hops : 999;
    if (aHops !== bHops) return aHops - bHops;

    const kindDiff = KIND_PRIORITY[b.kind] - KIND_PRIORITY[a.kind];
    if (kindDiff !== 0) return kindDiff;

    const degDiff = (degreeMap.get(b.id) ?? 0) - (degreeMap.get(a.id) ?? 0);
    if (degDiff !== 0) return degDiff;

    return compareLex(a.id, b.id);
  });

  const kept = ranked.slice(0, maxNodes).sort((a, b) => compareLex(a.id, b.id));
  return { kept, hiddenCount: candidates.length - kept.length };
}

function buildDegreeMap(ir: GraphIR): Map<string, number> {
  const degrees = new Map<string, number>();
  for (const edge of ir.edges) {
    degrees.set(edge.source, (degrees.get(edge.source) ?? 0) + 1);
    degrees.set(edge.target, (degrees.get(edge.target) ?? 0) + 1);
  }
  return degrees;
}

function toProjectedNode(node: GraphNode, extra?: Partial<ProjectedNode>): ProjectedNode {
  return {
    id: node.id,
    label: node.label,
    kind: node.kind,
    lane: node.lane,
    partition: ARCH_LANE_PARTITION[node.lane],
    ...(node.filePath ? { filePath: node.filePath } : {}),
    ...(node.summary ? { summary: node.summary } : {}),
    ...extra,
  };
}

function isOutsideAnyArea(node: GraphNode): boolean {
  return node.kind === "db_table" || node.kind === "external_sdk";
}

function areaIdOf(node: GraphNode): string {
  return node.domainId ?? "domain:core";
}

function notFoundView(
  level: ZoomLevel,
  notFound: string,
  utilityDock: GraphNode[],
): ProjectedGraph {
  return { level, nodes: [], edges: [], utilityDock, hiddenNodeCount: 0, notFound };
}

export function projectSemanticZoom(ir: GraphIR, query: ZoomQuery): ProjectedGraph {
  const requestedMaxNodes = query.maxNodes ?? MAX_MOUNTED_NODES;
  const maxNodes = requestedMaxNodes > 0 ? Math.min(requestedMaxNodes, MAX_MOUNTED_NODES) : 0;
  const includeUtilities = query.includeUtilities ?? false;
  const { utilityNodeIds, utilityDock } = scoreUtilities(ir);
  const degreeMap = buildDegreeMap(ir);

  const visibleRawNodes = includeUtilities
    ? ir.nodes
    : ir.nodes.filter((n) => !utilityNodeIds.has(n.id));

  const rawNodeMap = new Map<string, GraphNode>(visibleRawNodes.map((n) => [n.id, n]));

  // L0: System & Boundary Map (Apps + DB Layer + External SDKs)
  if (query.level === "L0") {
    const appCounts = new Map<string, number>();
    for (const node of visibleRawNodes) {
      if (node.kind === "db_table" || node.kind === "external_sdk") continue;
      const appId = node.appId ?? "app:main";
      appCounts.set(appId, (appCounts.get(appId) ?? 0) + 1);
    }

    const rootFolderOnly = rootAppHoldsOnlyRootFiles(ir);
    const candidates: ProjectedNode[] = [];
    for (const [appId, count] of [...appCounts.entries()].sort((a, b) => compareLex(a[0], b[0]))) {
      candidates.push({
        id: appId,
        label: appDisplayName(appId, rootFolderOnly),
        kind: "app",
        lane: "domain",
        partition: ARCH_LANE_PARTITION.domain,
        memberCount: count,
      });
    }

    const tables = visibleRawNodes.filter((n) => n.kind === "db_table");
    if (tables.length > 0) {
      candidates.push({
        id: "layer:database",
        label: `Database (${tables.length} tables)`,
        kind: "db_table",
        lane: "data",
        partition: ARCH_LANE_PARTITION.data,
        memberCount: tables.length,
      });
    }

    for (const sdk of visibleRawNodes.filter((n) => n.kind === "external_sdk")) {
      candidates.push(toProjectedNode(sdk));
    }

    const { kept, hiddenCount } = enforceNodeCap(candidates, maxNodes, degreeMap);
    const allowed = new Set(kept.map((n) => n.id));
    const mapL0 = (nodeId: string): string | null => {
      const node = rawNodeMap.get(nodeId);
      if (!node) return null;
      if (node.kind === "db_table") return "layer:database";
      if (node.kind === "external_sdk") return node.id;
      return node.appId ?? "app:main";
    };

    return {
      level: "L0",
      nodes: kept,
      edges: aggregateSuperEdges(ir.edges, mapL0, allowed),
      utilityDock,
      hiddenNodeCount: hiddenCount,
    };
  }

  // L1: Architecture Layers & Feature Domains (Domains + DB Tables + External SDKs)
  if (query.level === "L1") {
    const domainNodeCounts = new Map<string, number>();
    for (const node of visibleRawNodes) {
      if (node.kind === "db_table" || node.kind === "external_sdk") continue;
      const domainId = node.domainId ?? "domain:core";
      domainNodeCounts.set(domainId, (domainNodeCounts.get(domainId) ?? 0) + 1);
    }

    const domainMeta = new Map(ir.domains.map((d) => [d.id, d]));
    const domainNames = areaDisplayNames(ir.domains);
    const candidates: ProjectedNode[] = [];

    for (const [domainId, count] of [...domainNodeCounts.entries()].sort((a, b) =>
      compareLex(a[0], b[0]),
    )) {
      const meta = domainMeta.get(domainId);
      const lane = meta?.lane ?? "domain";
      candidates.push({
        id: domainId,
        label: areaDisplayName(domainNames, domainId),
        kind: "domain",
        lane,
        partition: ARCH_LANE_PARTITION[lane],
        ...(meta?.summary ? { summary: meta.summary } : {}),
        memberCount: count,
      });
    }

    for (const table of visibleRawNodes.filter((n) => n.kind === "db_table")) {
      candidates.push(toProjectedNode(table));
    }
    for (const sdk of visibleRawNodes.filter((n) => n.kind === "external_sdk")) {
      candidates.push(toProjectedNode(sdk));
    }

    const { kept, hiddenCount } = enforceNodeCap(candidates, maxNodes, degreeMap);
    const allowed = new Set(kept.map((n) => n.id));
    const mapL1 = (nodeId: string): string | null => {
      const node = rawNodeMap.get(nodeId);
      if (!node) return null;
      if (node.kind === "db_table" || node.kind === "external_sdk") return node.id;
      return node.domainId ?? "domain:core";
    };

    return {
      level: "L1",
      nodes: kept,
      edges: aggregateSuperEdges(ir.edges, mapL1, allowed),
      utilityDock,
      hiddenNodeCount: hiddenCount,
    };
  }

  // L2: Compound Domain Drill-Down + Boundary Ghost Stubs
  if (query.level === "L2") {
    const focusDomainId = query.focusDomainId ?? ir.domains[0]?.id ?? "domain:core";
    const domainMeta = ir.domains.find((d) => d.id === focusDomainId);
    if (
      query.focusDomainId !== undefined &&
      !domainMeta &&
      !ir.nodes.some((n) => !isOutsideAnyArea(n) && areaIdOf(n) === focusDomainId)
    ) {
      return notFoundView(
        "L2",
        `No area matches "${focusDomainId}", so no area is shown.`,
        utilityDock,
      );
    }
    const domainLane = domainMeta?.lane ?? "domain";

    const insideNodes = visibleRawNodes.filter(
      (n) => !isOutsideAnyArea(n) && areaIdOf(n) === focusDomainId,
    );
    const insideIds = new Set(insideNodes.map((n) => n.id));

    const ghostIds = new Set<string>();
    for (const edge of ir.edges) {
      if (
        insideIds.has(edge.source) &&
        !insideIds.has(edge.target) &&
        rawNodeMap.has(edge.target)
      ) {
        ghostIds.add(edge.target);
      } else if (
        insideIds.has(edge.target) &&
        !insideIds.has(edge.source) &&
        rawNodeMap.has(edge.source)
      ) {
        ghostIds.add(edge.source);
      }
    }

    const parentContainer: ProjectedNode = {
      id: focusDomainId,
      label: areaDisplayName(areaDisplayNames(ir.domains), focusDomainId),
      kind: "domain",
      lane: domainLane,
      partition: ARCH_LANE_PARTITION[domainLane],
      ...(domainMeta?.summary ? { summary: domainMeta.summary } : {}),
      memberCount: insideNodes.length,
    };

    const childCandidates = insideNodes.map((n) => toProjectedNode(n, { parentId: focusDomainId }));
    const ghostCandidates: ProjectedNode[] = [];
    for (const ghostId of [...ghostIds].sort(compareLex)) {
      const ghostNode = rawNodeMap.get(ghostId);
      if (!ghostNode) continue;
      ghostCandidates.push(toProjectedNode(ghostNode, { isGhost: true }));
    }

    const remainingBudget = Math.max(0, maxNodes - 1);
    const children = enforceNodeCap(childCandidates, remainingBudget, degreeMap);
    const ghosts = enforceNodeCap(
      ghostCandidates,
      remainingBudget - children.kept.length,
      degreeMap,
    );

    const nodes = maxNodes > 0 ? [parentContainer, ...children.kept, ...ghosts.kept] : [];
    const allowed = new Set(nodes.map((n) => n.id));

    const edges = aggregateSuperEdges(
      ir.edges.filter((e) => insideIds.has(e.source) || insideIds.has(e.target)),
      (id) => (allowed.has(id) ? id : null),
      allowed,
    );

    return {
      level: "L2",
      nodes,
      edges,
      utilityDock,
      hiddenNodeCount: (maxNodes > 0 ? 0 : 1) + children.hiddenCount + ghosts.hiddenCount,
      hiddenGhostCount: ghosts.hiddenCount,
    };
  }

  // L3: Focused File / PR Blast-Radius Slice
  const blast = query.blastRadius;
  const targetIds = new Set<string>(blast ? blast.subgraphNodeIds : (query.focusNodeIds ?? []));
  if (!blast && targetIds.size === 0) {
    return notFoundView("L3", "No file is given, so no file is shown.", utilityDock);
  }

  const nodeById = new Map(ir.nodes.map((n) => [n.id, n]));
  const sliceCandidates: ProjectedNode[] = [];
  for (const id of [...targetIds].sort(compareLex)) {
    const node = nodeById.get(id);
    if (!node) continue;
    const impact = blast?.impactByNodeId[id];
    sliceCandidates.push(toProjectedNode(node, impact ? { impact } : undefined));
  }
  if (!blast && sliceCandidates.length === 0) {
    const given = [...targetIds].map((id) => `"${id}"`).join(" or ");
    return notFoundView("L3", `No file matches ${given}, so no file is shown.`, utilityDock);
  }

  const { kept, hiddenCount } = enforceNodeCap(sliceCandidates, maxNodes, degreeMap);
  const allowed = new Set(kept.map((n) => n.id));
  const subgraphEdgeIds = new Set(blast?.subgraphEdgeIds);
  const sliceEdges = blast
    ? ir.edges.filter((e) => subgraphEdgeIds.has(e.id))
    : ir.edges.filter((e) => allowed.has(e.source) && allowed.has(e.target));

  return {
    level: "L3",
    nodes: kept,
    edges: aggregateSuperEdges(sliceEdges, (id) => (allowed.has(id) ? id : null), allowed),
    utilityDock,
    hiddenNodeCount: hiddenCount,
  };
}
