import { detectCycles } from "./cycles.js";
import type {
  BlastRadiusResult,
  BuildTimeImpact,
  GraphEdge,
  GraphIR,
  GraphNode,
  NodeImpact,
  PrArchitectureDiff,
  RiskLevel,
  TableQueryEvidence,
  TestImpact,
} from "./schema.js";

export interface BlastRadiusOptions {
  changedNodeIds: string[];
  maxUpstreamHops?: number;
  maxDownstreamHops?: number;
}

const sensitivePrefixes = [
  "auth", // Checks identity and access.
  "middleware", // Applies request checks before handlers run.
  "proxy", // Forwards requests across trust boundaries.
  "billing", // Determines customer charges.
  "payment", // Handles money transfers, including payments modules.
  "stripe", // Integrates with the payment processor.
  "security", // Enforces security controls.
  "rbac", // Grants access based on roles.
  "session", // Maintains signed-in user state.
];
const sensitivePrefix = new RegExp(`^(${sensitivePrefixes.join("|")})`, "i");

const firstWordExceptions = new Set([
  "author", // A person who wrote something.
  "authors", // A list of writers.
  "authoring", // The activity of writing.
  "authored", // Describes who wrote something.
  "authorship", // Attribution of written work.
  "stripes", // A visual pattern.
  "striped", // Describes a striped appearance.
  "proxyquire", // A test helper for replacing dependencies.
]);

export function hasSensitiveName(filePath: string): boolean {
  return filePath.split("/").some((part) => {
    if (!sensitivePrefix.test(part)) return false;
    const [firstWord] = part.split(
      /[^\p{L}]|(?<=\p{Ll})(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/u,
      1,
    );
    return !firstWordExceptions.has(firstWord?.toLowerCase() ?? "");
  });
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function describeQueryRisk(
  riskLevel: RiskLevel,
  riskDependsOnLikelyQueries: boolean,
): string {
  return riskDependsOnLikelyQueries
    ? `The ${riskLevel} risk level depends on a likely database query that is not proven.`
    : `Likely database queries are not proven. Other evidence is enough for the ${riskLevel} risk level.`;
}

export function describeTableQueryEvidence(
  evidence: TableQueryEvidence | undefined,
  tableId: string,
): string | undefined {
  if (!evidence) return undefined;
  const likelyOnly = evidence.likelyOnlyTableIds.includes(tableId);
  const direct = evidence.links.filter((link) => link.tableId === tableId);
  if (direct.some((link) => link.confidence === "likely")) {
    return likelyOnly && !direct.some((link) => link.confidence === "certain")
      ? "Likely database query, not proven"
      : "Includes a likely database query, not proven";
  }
  return likelyOnly ? "Reached through a likely database query, not proven" : undefined;
}

export function computeBlastRadius(ir: GraphIR, options: BlastRadiusOptions): BlastRadiusResult {
  const nodeMap = new Map<string, GraphNode>();
  for (const node of ir.nodes) {
    nodeMap.set(node.id, node);
  }

  const changedNodeIds = [...new Set(options.changedNodeIds)]
    .filter((id) => nodeMap.has(id))
    .sort(compareLex);

  const forwardAdj = new Map<string, GraphEdge[]>();
  const reverseAdj = new Map<string, GraphEdge[]>();
  const typeReverseAdj = new Map<string, GraphEdge[]>();
  const queryEdges = new Map<string, GraphEdge>();
  let hasLikelyQuery = false;

  for (const edge of ir.edges) {
    const srcNode = nodeMap.get(edge.source);
    const tgtNode = nodeMap.get(edge.target);
    if (!srcNode || !tgtNode) continue;

    if (edge.typeOnly === true) {
      const tList = typeReverseAdj.get(edge.target) ?? [];
      tList.push(edge);
      typeReverseAdj.set(edge.target, tList);
      continue;
    }

    const fList = forwardAdj.get(edge.source) ?? [];
    fList.push(edge);
    forwardAdj.set(edge.source, fList);

    const rList = reverseAdj.get(edge.target) ?? [];
    rList.push(edge);
    reverseAdj.set(edge.target, rList);

    if (edge.kind === "db_query" && tgtNode.kind === "db_table") {
      queryEdges.set(edge.id, edge);
      if (edge.confidence === "inferred") hasLikelyQuery = true;
    }
  }

  const isSensitive = (node: GraphNode) =>
    (node.filePath !== undefined && hasSensitiveName(node.filePath)) ||
    (ir.redacted && node.sensitiveName === true);
  const measure = (excluded?: Set<string>) =>
    measureImpact(nodeMap, changedNodeIds, options, forwardAdj, reverseAdj, isSensitive, excluded);
  const result = measure();
  const testImpact = collectTestImpact(nodeMap, result);
  if (testImpact) result.testImpact = testImpact;
  const buildTimeImpact =
    typeReverseAdj.size > 0
      ? measureBuildTimeImpact(
          changedNodeIds,
          reverseAdj,
          typeReverseAdj,
          result,
          options.maxUpstreamHops,
          () =>
            measureImpact(
              nodeMap,
              changedNodeIds,
              { changedNodeIds },
              forwardAdj,
              reverseAdj,
              isSensitive,
            ),
        )
      : undefined;
  if (buildTimeImpact) result.buildTimeImpact = buildTimeImpact;
  if (!hasLikelyQuery || !result.impactedTables.length) return result;

  const links: TableQueryEvidence["links"] = [];
  const likelyEdges = new Set<string>();
  for (const edgeId of result.subgraphEdgeIds) {
    const edge = queryEdges.get(edgeId);
    if (!edge) continue;
    const likely = edge.confidence === "inferred";
    if (likely) likelyEdges.add(edgeId);
    links.push({
      edgeId,
      sourceId: edge.source,
      tableId: edge.target,
      confidence: likely ? "likely" : "certain",
    });
  }
  if (!likelyEdges.size) return result;

  const independent = measure(likelyEdges);
  const independentTables = new Set(independent.impactedTables);
  const riskDependsOnLikelyQueries = result.riskLevel !== independent.riskLevel;
  result.tableQueryEvidence = {
    links,
    likelyOnlyTableIds: result.impactedTables.filter((id) => !independentTables.has(id)),
    riskDependsOnLikelyQueries,
    riskNote: describeQueryRisk(result.riskLevel, riskDependsOnLikelyQueries),
  };
  return result;
}

export function describeTestImpact(count: number): string {
  return count === 1
    ? "1 test file is touched by this change."
    : `${count} test files are touched by this change.`;
}

/**
 * Test files reached by the change, other than the changed files themselves. They stay in the
 * impact subgraph. Listing them here keeps a test that exercises the changed code visible.
 */
function collectTestImpact(
  nodeMap: Map<string, GraphNode>,
  result: BlastRadiusResult,
): TestImpact | undefined {
  const changed = new Set(result.changedNodeIds);
  const nodeIds = result.subgraphNodeIds.filter((id) => {
    if (changed.has(id)) return false;
    return nodeMap.get(id)?.testFile === true;
  });
  if (nodeIds.length === 0) return undefined;
  return { nodeIds, note: describeTestImpact(nodeIds.length) };
}

function describeBuildTimeImpact(count: number): string {
  if (count === 0) {
    return "The step limit stopped the walk before it reached any file that depends on the change only through imports of types.";
  }
  return `${count} ${count === 1 ? "file depends" : "files depend"} on the change only through imports of types. This is a build-time impact. The change can break their build, but it does not change what runs, so it does not raise the risk level.`;
}

/**
 * Callers reached only through a link that imports types. TypeScript removes such a link, so a
 * change can break the caller's build but not what it runs. Only callers are followed: importing
 * a type from a file does not make that file depend on the change.
 */
function collectBuildTimeCallers(
  changedNodeIds: string[],
  reverseAdj: Map<string, GraphEdge[]>,
  typeReverseAdj: Map<string, GraphEdge[]>,
  runtimeImpact: Record<string, NodeImpact>,
  maxHops: number | undefined,
): { impactByNodeId: Record<string, NodeImpact>; edgeIds: Set<string> } {
  const impactByNodeId: Record<string, NodeImpact> = Object.create(null);
  const edgeIds = new Set<string>();
  const queue = changedNodeIds.map((id) => ({ id, hops: 0 }));
  const visited = new Set(changedNodeIds);
  for (const { id, hops } of queue) {
    if (maxHops !== undefined && hops >= maxHops) continue;
    for (const edge of [...(reverseAdj.get(id) ?? []), ...(typeReverseAdj.get(id) ?? [])]) {
      const next = edge.source;
      if (!runtimeImpact[next]) edgeIds.add(edge.id);
      if (visited.has(next)) continue;
      visited.add(next);
      if (!runtimeImpact[next]) impactByNodeId[next] = { direction: "upstream", hops: hops + 1 };
      queue.push({ id: next, hops: hops + 1 });
    }
  }
  return { impactByNodeId, edgeIds };
}

/** With a caller step limit, the walk is cut only when the whole walk finds a file the limited one missed. */
function measureBuildTimeImpact(
  changedNodeIds: string[],
  reverseAdj: Map<string, GraphEdge[]>,
  typeReverseAdj: Map<string, GraphEdge[]>,
  runtime: BlastRadiusResult,
  maxHops: number | undefined,
  measureWholeRuntime: () => BlastRadiusResult,
): BuildTimeImpact | undefined {
  const { impactByNodeId, edgeIds } = collectBuildTimeCallers(
    changedNodeIds,
    reverseAdj,
    typeReverseAdj,
    runtime.impactByNodeId,
    maxHops,
  );
  const truncated =
    maxHops !== undefined &&
    Object.keys(
      collectBuildTimeCallers(
        changedNodeIds,
        reverseAdj,
        typeReverseAdj,
        measureWholeRuntime().impactByNodeId,
        undefined,
      ).impactByNodeId,
    ).some((id) => !impactByNodeId[id]);
  const nodeIds = Object.keys(impactByNodeId).sort(compareLex);
  if (!nodeIds.length && !truncated) return undefined;
  return {
    nodeIds,
    edgeIds: [...edgeIds].sort(compareLex),
    impactByNodeId,
    ...(maxHops !== undefined && { hopLimit: { maxHops, truncated } }),
    note: describeBuildTimeImpact(nodeIds.length),
  };
}

function measureImpact(
  nodeMap: Map<string, GraphNode>,
  changedNodeIds: string[],
  options: BlastRadiusOptions,
  forwardAdj: Map<string, GraphEdge[]>,
  reverseAdj: Map<string, GraphEdge[]>,
  isSensitive: (node: GraphNode) => boolean,
  excluded?: Set<string>,
): BlastRadiusResult {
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
        if (excluded?.has(edge.id)) continue;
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
          if (excluded?.has(edge.id)) continue;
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

    if (!touchesSensitivePath && isSensitive(node)) {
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
  if (introducedCycles.length > 0 && blastRadius.tableQueryEvidence?.riskDependsOnLikelyQueries) {
    blastRadius.tableQueryEvidence = {
      ...blastRadius.tableQueryEvidence,
      riskDependsOnLikelyQueries: false,
      riskNote: describeQueryRisk(riskLevel, false),
    };
  }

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
