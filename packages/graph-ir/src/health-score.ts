import { computeBlastRadius } from "./blast-radius.js";
import { detectCycles, isSourceImport } from "./cycles.js";
import type { BlastRadiusResult, EdgeKind, GraphEdge, GraphIR, GraphNode } from "./schema.js";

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
}

export interface RepoHealthMetrics {
  clientToServerLeaks: number;
  circularDeps: number;
  highBlastRadiusFiles: number;
  crossDomainEdges: number;
  totalFiles: number;
  totalRoutes: number;
  totalTables: number;
  aiSdksDetected: string[];
}

export interface RepoHealthScore {
  score: number;
  grade: HealthGrade;
  summary: string;
  metrics: RepoHealthMetrics;
  issues: RepoHealthIssue[];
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
  targetServerEnvKeys: string[];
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

const SERVER_ONLY_SDK_IDS: ReadonlySet<string> = new Set([
  "sdk:prisma",
  "sdk:drizzle",
  "sdk:postgres",
  "sdk:mysql",
  "sdk:mongodb",
  "sdk:neon",
  "sdk:planetscale",
  "sdk:turso",
  "sdk:kysely",
  "sdk:typeorm",
  "sdk:redis",
  "sdk:bullmq",
  "sdk:nodemailer",
]);

const LAYERED_SHARED_DOMAINS: ReadonlySet<string> = new Set([
  "domain:shared",
  "domain:data",
  "domain:core",
  "domain:ui",
]);

const MAX_BOUNDARY_LEAK_DEDUCTION = 40;
const MAX_CIRCULAR_DEP_DEDUCTION = 30;
const MAX_HIGH_BLAST_DEDUCTION = 20;
const MAX_CROSS_DOMAIN_DEDUCTION = 15;

const SEVERITY_ORDER: Record<RepoHealthIssueSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
};

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isUtilityNode(node: GraphNode): boolean {
  return node.isUtility === true || node.kind === "utility";
}

function isCodeNode(node: GraphNode): boolean {
  return (
    node.kind !== "db_table" &&
    node.kind !== "external_sdk" &&
    node.kind !== "domain" &&
    node.kind !== "app"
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

export function detectClientToServerLeaks(graph: GraphIR): ClientToServerLeakDetail[] {
  const nodeMap = new Map<string, GraphNode>(graph.nodes.map((n) => [n.id, n]));

  const tablesBySource = new Map<string, Set<string>>();
  const nodesWithServerSdk = new Set<string>();

  for (const edge of graph.edges) {
    if (edge.kind === "db_query") {
      const tableLabel = nodeMap.get(edge.target)?.label ?? edge.target.replace(/^table:/, "");
      const set = tablesBySource.get(edge.source) ?? new Set<string>();
      set.add(tableLabel);
      tablesBySource.set(edge.source, set);
    } else if (edge.kind === "sdk_call" && SERVER_ONLY_SDK_IDS.has(edge.target)) {
      nodesWithServerSdk.add(edge.source);
    }
  }

  const leakByPair = new Map<string, ClientToServerLeakDetail>();

  for (const edge of graph.edges) {
    if (edge.kind !== "import" && edge.kind !== "db_query" && edge.kind !== "sdk_call") {
      continue;
    }

    const src = nodeMap.get(edge.source);
    const tgt = nodeMap.get(edge.target);
    if (!src || !tgt) continue;
    if (src.directive !== "use_client") continue;
    if (tgt.kind === "server_action" || tgt.directive === "use_client") continue;

    let reason: BoundaryLeakReason | null = null;
    if (edge.kind === "sdk_call") {
      if (SERVER_ONLY_SDK_IDS.has(tgt.id)) {
        reason = "server_sdk";
      }
    } else if (tgt.kind === "db_table") {
      reason = "db_table";
    } else if (tgt.kind === "api_route") {
      reason = "api_route";
    } else if (
      tgt.lane === "data" ||
      tgt.directive === "use_server" ||
      tablesBySource.has(tgt.id) ||
      nodesWithServerSdk.has(tgt.id) ||
      extractServerEnvKeys(tgt).length > 0
    ) {
      reason = "server_module";
    }

    if (!reason) continue;

    const pairKey = `${src.id}->${tgt.id}`;
    const existing = leakByPair.get(pairKey);
    const symbols = [...new Set(edge.symbols)].sort(compareLex);
    if (existing) {
      existing.symbols = [...new Set([...existing.symbols, ...symbols])].sort(compareLex);
      if (edge.line !== undefined && (existing.line === undefined || edge.line < existing.line)) {
        existing.line = edge.line;
      }
      continue;
    }

    const targetTables =
      tgt.kind === "db_table"
        ? [tgt.label]
        : [...(tablesBySource.get(tgt.id) ?? new Set<string>())].sort(compareLex);
    const targetServerEnvKeys = extractServerEnvKeys(tgt);

    leakByPair.set(pairKey, {
      sourceNodeId: src.id,
      sourceRef: formatNodeRef(src, src.id),
      targetNodeId: tgt.id,
      targetRef: formatNodeRef(tgt, tgt.id),
      edgeKind: edge.kind,
      reason,
      symbols,
      ...(edge.line !== undefined ? { line: edge.line } : {}),
      targetTables,
      targetServerEnvKeys,
    });
  }

  return [...leakByPair.values()].sort(
    (a, b) => compareLex(a.sourceRef, b.sourceRef) || compareLex(a.targetRef, b.targetRef),
  );
}

export function findHighBlastRadiusHotspots(graph: GraphIR): HighBlastRadiusDetail[] {
  const nodeMap = new Map<string, GraphNode>(graph.nodes.map((n) => [n.id, n]));
  const inDegree = new Map<string, number>();
  const outDegree = new Map<string, number>();
  const directCallersByTarget = new Map<string, Set<string>>();

  for (const edge of graph.edges) {
    const src = nodeMap.get(edge.source);
    const tgt = nodeMap.get(edge.target);
    if (!src || !tgt) continue;
    if (isUtilityNode(src) || isUtilityNode(tgt)) continue;

    outDegree.set(src.id, (outDegree.get(src.id) ?? 0) + 1);
    inDegree.set(tgt.id, (inDegree.get(tgt.id) ?? 0) + 1);
    const callers = directCallersByTarget.get(tgt.id) ?? new Set<string>();
    callers.add(src.id);
    directCallersByTarget.set(tgt.id, callers);
  }

  // Evaluate top 40 candidate non-utility code nodes that have at least 2 dependents
  const candidates = graph.nodes
    .filter((node) => isCodeNode(node) && !isUtilityNode(node) && (inDegree.get(node.id) ?? 0) >= 2)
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
      includeUtilities: false,
    });

    let upstreamCount = 0;
    for (const impact of Object.values(blast.impactByNodeId)) {
      if (impact.direction === "upstream") {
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
    const crossedDomainsCount = blast.crossedDomains.length;
    const impactCount = Math.max(0, blast.subgraphNodeIds.length - 1);

    const directCallers = [...(directCallersByTarget.get(node.id) ?? new Set<string>())]
      .map((id) => formatNodeRef(nodeMap.get(id), id))
      .sort(compareLex);

    const directCount = directCallers.length;
    const isUiComponent = node.kind === "component";

    const qualifies = isUiComponent
      ? directCount >= 6 || upstreamCount >= 10
      : (directCount >= 3 &&
          blast.riskLevel === "high" &&
          (routeSurfaces >= 3 || tableCount >= 2 || (routeSurfaces >= 2 && tableCount >= 1))) ||
        directCount >= 6 ||
        (directCount >= 4 && upstreamCount >= 10 && crossedDomainsCount >= 3);

    if (!qualifies) continue;

    const severity: "high" | "medium" =
      routeSurfaces >= 3 ||
      tableCount >= 2 ||
      directCount >= 8 ||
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
      impactedExternals,
      directCallers,
      crossedDomains: blast.crossedDomains,
      exportedSymbols: node.exportedSymbols,
    });
  }

  return hotspots.sort((a, b) => {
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
  const domainLabelMap = new Map<string, string>(graph.domains.map((d) => [d.id, d.label]));
  const domainAppMap = new Map<string, string | undefined>(
    graph.domains.map((d) => [d.id, d.appId]),
  );
  const knownCycleEdges =
    cycleEdgeIds ?? new Set(detectCycles(graph, { excludeUtilities: true }).cycleEdgeIds);

  const directedEdgesByPair = new Map<string, GraphEdge[]>();
  let crossDomainEdgeCount = 0;

  for (const edge of graph.edges) {
    const src = nodeMap.get(edge.source);
    const tgt = nodeMap.get(edge.target);
    if (!src || !tgt) continue;
    if (!isCodeNode(src) || !isCodeNode(tgt)) continue;
    if (isUtilityNode(src) || isUtilityNode(tgt)) continue;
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

    const involvesSharedLayer =
      LAYERED_SHARED_DOMAINS.has(pairA) || LAYERED_SHARED_DOMAINS.has(pairB);
    const sameApp = domainAppMap.get(pairA) === domainAppMap.get(pairB);

    // Flag either:
    // 1. Any two-way dependency between domains (even across workspace packages)
    // 2. Heavy one-way coupling (>= 5 distinct cross-domain edges) between peer feature domains within the same app
    const isTangle = bidirectional || (sameApp && !involvesSharedLayer && totalEdges >= 5);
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
        sourceRef,
        targetRef,
        symbols: [...new Set(edge.symbols)].sort(compareLex),
        ...(edge.line !== undefined ? { line: edge.line } : {}),
      };
    });

    tangles.push({
      domainAId: pairA,
      domainALabel: domainLabelMap.get(pairA) ?? pairA.replace(/^domain:/, ""),
      domainBId: pairB,
      domainBLabel: domainLabelMap.get(pairB) ?? pairB.replace(/^domain:/, ""),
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

function buildBoundaryLeakSummary(leak: ClientToServerLeakDetail): string {
  const details: string[] = [];
  if (leak.targetTables.length > 0) {
    details.push(`queries ${joinList(leak.targetTables.slice(0, 3))}`);
  }
  if (leak.targetServerEnvKeys.length > 0) {
    details.push(`reads server env ${leak.targetServerEnvKeys.slice(0, 2).join(", ")}`);
  }

  if (leak.reason === "db_table") {
    return `"use client" file ${leak.sourceRef} directly references database table ${leak.targetRef}, which cannot run safely in a browser bundle.`;
  }
  if (leak.reason === "api_route") {
    return `"use client" file ${leak.sourceRef} imports API route ${leak.targetRef} directly instead of calling it over HTTP or a Server Action.`;
  }
  if (leak.reason === "server_sdk") {
    return `"use client" file ${leak.sourceRef} imports server-only service ${leak.targetRef}, which can break client builds or expose backend credentials.`;
  }

  const extra = details.length > 0 ? ` (${details.join("; ")})` : "";
  return `"use client" file ${leak.sourceRef} imports server-only module ${leak.targetRef}${extra}, risking build failures or leaking server logic to browsers.`;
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
    highlights.push(pluralize(hotspot.impactedTables.length, "database table"));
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
    parts.push(pluralize(metrics.clientToServerLeaks, "client-to-server boundary leak"));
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
  const cycleReport = detectCycles(graph, { excludeUtilities: true });
  const hotspots = findHighBlastRadiusHotspots(graph);
  const { crossDomainEdgeCount, tangles } = findTanglesWithLinkKinds(
    graph,
    new Set(cycleReport.cycleEdgeIds),
  );
  const aiSdksDetected = detectAiSdks(graph);

  const totalRoutes = graph.nodes.filter(
    (n) => n.kind === "route" || n.kind === "api_route" || n.kind === "server_action",
  ).length;
  const totalTables = graph.nodes.filter((n) => n.kind === "db_table").length;

  const issues: RepoHealthIssue[] = [];

  // 1. Client-to-server boundary leaks
  let leakPointsUsed = 0;
  for (const leak of leaks.slice(0, 10)) {
    const rawPts = 15;
    const pointsDeducted = Math.min(
      rawPts,
      Math.max(0, MAX_BOUNDARY_LEAK_DEDUCTION - leakPointsUsed),
    );
    leakPointsUsed += pointsDeducted;

    issues.push({
      id: `boundary_leak:${leak.sourceRef}->${leak.targetRef}`,
      severity: "critical",
      category: "boundary_leak",
      title: `Client file imports server-only code: ${leak.sourceRef} -> ${leak.targetRef}`,
      summary: buildBoundaryLeakSummary(leak),
      affectedFiles: [...new Set([leak.sourceRef, leak.targetRef])],
      impactCount: 1 + leak.targetTables.length + leak.targetServerEnvKeys.length,
      pointsDeducted,
    });
  }

  // 2. Circular dependency loops
  let cyclePointsUsed = 0;
  for (const cycle of cycleReport.cycles.slice(0, 10)) {
    const files = cycle.map((id) => formatNodeRef(nodeMap.get(id), id));
    const severity: RepoHealthIssueSeverity = files.length >= 4 ? "critical" : "high";
    const rawPts = 10;
    const pointsDeducted = Math.min(
      rawPts,
      Math.max(0, MAX_CIRCULAR_DEP_DEDUCTION - cyclePointsUsed),
    );
    cyclePointsUsed += pointsDeducted;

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

  // 3. High blast-radius files
  let blastPointsUsed = 0;
  for (const hotspot of hotspots.slice(0, 5)) {
    const rawPts = hotspot.severity === "high" ? 6 : 4;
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
      surfaceParts.push(pluralize(hotspot.impactedTables.length, "database table"));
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

  // 4. Cross-domain tangles
  let tanglePointsUsed = 0;
  for (const tangle of tangles.slice(0, 5)) {
    const severity: RepoHealthIssueSeverity =
      tangle.bidirectional && tangle.edgeCount >= 4 ? "high" : "medium";
    const rawPts = tangle.bidirectional ? 6 : 4;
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

  const metrics: RepoHealthMetrics = {
    clientToServerLeaks: leaks.length,
    circularDeps: cycleReport.cycles.length,
    highBlastRadiusFiles: hotspots.length,
    crossDomainEdges: crossDomainEdgeCount,
    totalFiles: graph.stats.totalFiles,
    totalRoutes,
    totalTables,
    aiSdksDetected,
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

  return {
    score,
    grade,
    summary,
    metrics,
    issues,
  };
}
