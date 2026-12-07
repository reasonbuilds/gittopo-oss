import { detectCycles } from "./cycles.js";
import type {
  BlastRadiusResult,
  GraphEdge,
  GraphIR,
  GraphNode,
  NodeImpact,
  PrArchitectureDiff,
  RiskLevel,
} from "./schema.js";

export interface BlastRadiusOptions {
  changedNodeIds: string[];
  maxUpstreamHops?: number;
  maxDownstreamHops?: number;
  includeUtilities?: boolean;
}

const HIGH_SENSITIVITY_PATH =
  /(^|\/)(auth|middleware|proxy|billing|payments?|stripe|security|rbac|session)/i;

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function computeBlastRadius(ir: GraphIR, options: BlastRadiusOptions): BlastRadiusResult {
  const maxUpstreamHops = options.maxUpstreamHops ?? 3;
  const maxDownstreamHops = options.maxDownstreamHops ?? 1;
  const includeUtilities = options.includeUtilities ?? false;

  const nodeMap = new Map<string, GraphNode>();
  for (const node of ir.nodes) {
    nodeMap.set(node.id, node);
  }

  const changedNodeIds = [...new Set(options.changedNodeIds)]
    .filter((id) => nodeMap.has(id))
    .sort(compareLex);

  const forwardAdj = new Map<string, GraphEdge[]>();
  const reverseAdj = new Map<string, GraphEdge[]>();

  for (const edge of ir.edges) {
    const srcNode = nodeMap.get(edge.source);
    const tgtNode = nodeMap.get(edge.target);
    if (!srcNode || !tgtNode) continue;

    if (!includeUtilities) {
      const srcIsUtil = srcNode.isUtility === true || srcNode.kind === "utility";
      const tgtIsUtil = tgtNode.isUtility === true || tgtNode.kind === "utility";
      if (
        (srcIsUtil || tgtIsUtil) &&
        !changedNodeIds.includes(edge.source) &&
        !changedNodeIds.includes(edge.target)
      ) {
        continue;
      }
    }

    const fList = forwardAdj.get(edge.source) ?? [];
    fList.push(edge);
    forwardAdj.set(edge.source, fList);

    const rList = reverseAdj.get(edge.target) ?? [];
    rList.push(edge);
    reverseAdj.set(edge.target, rList);
  }

  const impactByNodeId: Record<string, NodeImpact> = {};
  const subgraphEdgeIdSet = new Set<string>();

  for (const id of changedNodeIds) {
    impactByNodeId[id] = { direction: "changed", hops: 0 };
  }

  // Upstream BFS: who imports/calls the changed nodes (reverse edge traversal)
  const upstreamQueue: Array<{ id: string; hops: number }> = changedNodeIds.map((id) => ({
    id,
    hops: 0,
  }));
  const upstreamVisited = new Set<string>(changedNodeIds);

  while (upstreamQueue.length > 0) {
    const current = upstreamQueue.shift();
    if (!current) break;
    if (current.hops >= maxUpstreamHops) continue;

    const incoming = reverseAdj.get(current.id) ?? [];
    for (const edge of incoming) {
      subgraphEdgeIdSet.add(edge.id);
      if (!upstreamVisited.has(edge.source)) {
        upstreamVisited.add(edge.source);
        const nextHops = current.hops + 1;
        if (!impactByNodeId[edge.source]) {
          impactByNodeId[edge.source] = { direction: "upstream", hops: nextHops };
        }
        upstreamQueue.push({ id: edge.source, hops: nextHops });
      }
    }
  }

  // Downstream BFS: direct dependencies / DB tables / SDKs touched by changed nodes
  const downstreamQueue: Array<{ id: string; hops: number }> = changedNodeIds.map((id) => ({
    id,
    hops: 0,
  }));
  const downstreamVisited = new Set<string>(changedNodeIds);

  while (downstreamQueue.length > 0) {
    const current = downstreamQueue.shift();
    if (!current) break;
    if (current.hops >= maxDownstreamHops) continue;

    const outgoing = forwardAdj.get(current.id) ?? [];
    for (const edge of outgoing) {
      subgraphEdgeIdSet.add(edge.id);
      if (!downstreamVisited.has(edge.target)) {
        downstreamVisited.add(edge.target);
        const nextHops = current.hops + 1;
        if (!impactByNodeId[edge.target]) {
          impactByNodeId[edge.target] = { direction: "downstream", hops: nextHops };
        }
        downstreamQueue.push({ id: edge.target, hops: nextHops });
      }
    }
  }

  const subgraphNodeIds = Object.keys(impactByNodeId).sort(compareLex);
  const impactedRoutes: string[] = [];
  const impactedApiRoutes: string[] = [];
  const impactedTables: string[] = [];
  const impactedExternals: string[] = [];
  const domainSet = new Set<string>();
  let touchesSensitivePath = false;

  for (const id of subgraphNodeIds) {
    const node = nodeMap.get(id);
    if (!node) continue;

    if (node.domainId) {
      domainSet.add(node.domainId);
    }

    if (node.filePath && HIGH_SENSITIVITY_PATH.test(node.filePath)) {
      touchesSensitivePath = true;
    }

    if (node.kind === "route") {
      impactedRoutes.push(id);
    } else if (node.kind === "api_route" || node.kind === "server_action") {
      impactedApiRoutes.push(id);
    } else if (node.kind === "db_table") {
      impactedTables.push(id);
    } else if (node.kind === "external_sdk") {
      impactedExternals.push(id);
    }
  }

  const crossedDomains = [...domainSet].sort(compareLex);
  const totalRouteSurfaces = impactedRoutes.length + impactedApiRoutes.length;

  let riskLevel: RiskLevel = "low";
  if (
    impactedTables.length > 0 ||
    touchesSensitivePath ||
    crossedDomains.length >= 3 ||
    totalRouteSurfaces >= 3
  ) {
    riskLevel = "high";
  } else if (
    crossedDomains.length >= 2 ||
    totalRouteSurfaces >= 1 ||
    impactedExternals.length >= 1
  ) {
    riskLevel = "medium";
  }

  return {
    changedNodeIds,
    impactByNodeId,
    impactedRoutes: impactedRoutes.sort(compareLex),
    impactedApiRoutes: impactedApiRoutes.sort(compareLex),
    impactedTables: impactedTables.sort(compareLex),
    impactedExternals: impactedExternals.sort(compareLex),
    crossedDomains,
    subgraphNodeIds,
    subgraphEdgeIds: [...subgraphEdgeIdSet].sort(compareLex),
    riskLevel,
  };
}

function cycleKey(cycle: string[]): string {
  return [...cycle].sort(compareLex).join("|");
}

export function computePrArchitectureDiff(
  baseIr: GraphIR,
  headIr: GraphIR,
  changedFilePaths: string[],
): PrArchitectureDiff {
  const baseNodeIds = new Set(baseIr.nodes.map((n) => n.id));
  const headNodeMap = new Map(headIr.nodes.map((n) => [n.id, n]));
  const baseEdgeIds = new Set(baseIr.edges.map((e) => e.id));
  const headEdgeIds = new Set(headIr.edges.map((e) => e.id));

  const addedNodeIds = headIr.nodes
    .filter((n) => !baseNodeIds.has(n.id))
    .map((n) => n.id)
    .sort(compareLex);
  const removedNodeIds = baseIr.nodes
    .filter((n) => !headNodeMap.has(n.id))
    .map((n) => n.id)
    .sort(compareLex);

  const addedEdges = headIr.edges.filter((e) => !baseEdgeIds.has(e.id));
  const addedEdgeIds = addedEdges.map((e) => e.id).sort(compareLex);
  const removedEdgeIds = baseIr.edges
    .filter((e) => !headEdgeIds.has(e.id))
    .map((e) => e.id)
    .sort(compareLex);

  const newCrossDomainEdges = addedEdges
    .filter((edge) => {
      const src = headNodeMap.get(edge.source);
      const tgt = headNodeMap.get(edge.target);
      return Boolean(src?.domainId && tgt?.domainId && src.domainId !== tgt.domainId);
    })
    .sort((a, b) => compareLex(a.id, b.id));

  const baseCycles = detectCycles(baseIr, { excludeUtilities: true }).cycles;
  const headCycles = detectCycles(headIr, { excludeUtilities: true }).cycles;
  const baseCycleKeys = new Set(baseCycles.map(cycleKey));
  const headCycleKeys = new Set(headCycles.map(cycleKey));

  const introducedCycles = headCycles.filter((c) => !baseCycleKeys.has(cycleKey(c)));
  const resolvedCycles = baseCycles.filter((c) => !headCycleKeys.has(cycleKey(c)));

  const normalizedChanged = new Set(changedFilePaths.map((p) => p.replace(/^\/+/, "")));
  const matchedChangedNodeIds = headIr.nodes
    .filter(
      (n) =>
        (n.filePath && normalizedChanged.has(n.filePath.replace(/^\/+/, ""))) ||
        normalizedChanged.has(n.id),
    )
    .map((n) => n.id);

  const changedNodeIds = [...new Set([...matchedChangedNodeIds, ...addedNodeIds])].sort(compareLex);
  const baseBlast = computeBlastRadius(headIr, { changedNodeIds });

  const riskLevel: RiskLevel = introducedCycles.length > 0 ? "high" : baseBlast.riskLevel;

  const blastRadius: BlastRadiusResult = {
    ...baseBlast,
    riskLevel,
  };

  const shouldComment =
    riskLevel !== "low" ||
    introducedCycles.length > 0 ||
    newCrossDomainEdges.length > 0 ||
    blastRadius.impactedTables.length > 0 ||
    blastRadius.impactedApiRoutes.length > 0;

  return {
    baseCommitSha: baseIr.repo.commitSha,
    headCommitSha: headIr.repo.commitSha,
    changedNodeIds,
    addedNodeIds,
    removedNodeIds,
    addedEdgeIds,
    removedEdgeIds,
    newCrossDomainEdges,
    introducedCycles,
    resolvedCycles,
    blastRadius,
    shouldComment,
  };
}
