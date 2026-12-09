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

const sensitiveNames = new Map<string, "word" | "name">([
  ["auth", "word"], // Checks identity and access.
  ["authentication", "word"], // Verifies identity.
  ["authorization", "word"], // Decides what an identity may access.
  ["authn", "word"], // Short name for authentication.
  ["authz", "word"], // Short name for authorization.
  ["middleware", "word"], // Applies request checks before handlers run.
  ["middlewares", "word"], // Names a collection of middleware handlers.
  ["proxy", "word"], // Forwards requests across trust boundaries.
  ["billing", "word"], // Determines customer charges.
  ["payment", "word"], // Handles money transfers.
  ["payments", "word"], // Names a collection of payment handlers.
  ["stripe", "word"], // Integrates with the payment processor.
  ["security", "word"], // Enforces security controls.
  ["rbac", "word"], // Grants access based on roles.
  ["session", "word"], // Maintains signed-in user state.
  ["sessions", "name"], // A sessions module or directory manages sessions. A sessions-list page need not.
]);

function hasSensitiveName(filePath: string): boolean {
  return filePath.split(/[/\\]/).some((part, i, parts) => {
    const name = i === parts.length - 1 ? part.replace(/\.[^.]+$/, "") : part;
    if (sensitiveNames.has(name.toLowerCase())) return true;
    const words = name
      .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
      .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
      .toLowerCase()
      .split(/[^\p{L}]+/u);
    return words.some((word) => sensitiveNames.get(word) === "word");
  });
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function computeBlastRadius(ir: GraphIR, options: BlastRadiusOptions): BlastRadiusResult {
  const includeUtilities = options.includeUtilities ?? false;

  const nodeMap = new Map<string, GraphNode>();
  for (const node of ir.nodes) {
    nodeMap.set(node.id, node);
  }

  const changedNodeIds = [...new Set(options.changedNodeIds)]
    .filter((id) => nodeMap.has(id))
    .sort(compareLex);
  const changed = new Set(changedNodeIds);

  const forwardAdj = new Map<string, GraphEdge[]>();
  const reverseAdj = new Map<string, GraphEdge[]>();

  for (const edge of ir.edges) {
    const srcNode = nodeMap.get(edge.source);
    const tgtNode = nodeMap.get(edge.target);
    if (!srcNode || !tgtNode) continue;

    if (!includeUtilities) {
      const srcIsUtil = srcNode.isUtility === true || srcNode.kind === "utility";
      const tgtIsUtil = tgtNode.isUtility === true || tgtNode.kind === "utility";
      if ((srcIsUtil || tgtIsUtil) && !changed.has(edge.source) && !changed.has(edge.target)) {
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

  const impactByNodeId: Record<string, NodeImpact> = Object.create(null);
  const subgraphEdgeIdSet = new Set<string>();

  for (const id of changedNodeIds) {
    impactByNodeId[id] = { direction: "changed", hops: 0 };
  }

  function walk(direction: "upstream" | "downstream", maxHops: number | undefined) {
    const adjacency = direction === "upstream" ? reverseAdj : forwardAdj;
    const endpoint = direction === "upstream" ? "source" : "target";
    const queue = changedNodeIds.map((id) => ({ id, hops: 0 }));
    const visited = new Set(changedNodeIds);
    const frontier: GraphEdge[][] = [];
    for (const { id, hops } of queue) {
      const edges = adjacency.get(id);
      if (!edges) continue;
      if (maxHops !== undefined && hops >= maxHops) {
        frontier.push(edges);
        continue;
      }
      for (const edge of edges) {
        subgraphEdgeIdSet.add(edge.id);
        const next = edge[endpoint];
        if (visited.has(next)) continue;
        visited.add(next);
        impactByNodeId[next] ??= { direction, hops: hops + 1 };
        queue.push({ id: next, hops: hops + 1 });
      }
    }
    return () => {
      if (maxHops === undefined) return undefined;
      for (const edges of frontier) {
        for (const edge of edges) {
          if (!subgraphEdgeIdSet.has(edge.id)) return { maxHops, truncated: true };
          const next = edge[endpoint];
          if (visited.has(next)) continue;
          visited.add(next);
          const covered = adjacency.get(next);
          if (covered) frontier.push(covered);
        }
      }
      return { maxHops, truncated: false };
    };
  }

  const upstreamLimit = walk("upstream", options.maxUpstreamHops);
  const downstreamLimit = walk("downstream", options.maxDownstreamHops);
  const upstream = upstreamLimit();
  const downstream = downstreamLimit();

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

    if (!touchesSensitivePath && node.filePath && hasSensitiveName(node.filePath)) {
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
    ...(upstream || downstream
      ? { hopLimits: { ...(upstream && { upstream }), ...(downstream && { downstream }) } }
      : {}),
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
