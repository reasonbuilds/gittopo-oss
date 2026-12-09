import type { GraphIR, GraphNode, NodeKind } from "./schema.js";

export interface UtilityScoreOptions {
  minInDegree?: number;
  fanInRatio?: number;
}

export interface UtilityReport {
  utilityNodeIds: Set<string>;
  utilityDock: GraphNode[];
  inDegreeByNodeId: Record<string, number>;
}

const PROTECTED_KINDS = new Set<NodeKind>([
  "app",
  "domain",
  "route",
  "api_route",
  "server_action",
  "db_table",
  "external_sdk",
]);

const UTILITY_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  /(^|\/)(utils?|helpers?|common|shared|constants?|types?|logger|logging|formatters?|cn)(\/|\.|$)/i,
  /(^|\/)components\/ui\//i,
  /(^|\/)ui\/primitives?\//i,
];

function matchesUtilityHeuristic(node: GraphNode): boolean {
  if (node.kind === "utility" || node.isUtility === true) {
    return true;
  }
  const candidate = node.filePath ?? node.label;
  return UTILITY_PATH_PATTERNS.some((regex) => regex.test(candidate));
}

export function scoreUtilities(ir: GraphIR, options: UtilityScoreOptions = {}): UtilityReport {
  const minInDegree = options.minInDegree ?? 8;
  const fanInRatio = options.fanInRatio ?? 0.05;

  const inDegreeByNodeId: Record<string, number> = {};
  for (const node of ir.nodes) {
    inDegreeByNodeId[node.id] = 0;
  }

  for (const edge of ir.edges) {
    if (edge.typeOnly === true) continue;
    inDegreeByNodeId[edge.target] = (inDegreeByNodeId[edge.target] ?? 0) + 1;
  }

  const codeNodeCount = ir.nodes.filter(
    (n) =>
      n.kind !== "db_table" && n.kind !== "external_sdk" && n.kind !== "domain" && n.kind !== "app",
  ).length;
  const dynamicThreshold = Math.max(minInDegree, Math.ceil(codeNodeCount * fanInRatio));

  const utilityNodeIds = new Set<string>();
  const utilityDock: GraphNode[] = [];

  for (const node of ir.nodes) {
    if (PROTECTED_KINDS.has(node.kind)) {
      continue;
    }

    const inDegree = inDegreeByNodeId[node.id] ?? 0;
    const explicitlyMarked = node.isUtility === true || node.kind === "utility";
    const isGravitySink = inDegree >= dynamicThreshold && matchesUtilityHeuristic(node);

    if (explicitlyMarked || isGravitySink) {
      utilityNodeIds.add(node.id);
      utilityDock.push(node);
    }
  }

  utilityDock.sort((a, b) => {
    const degDiff = (inDegreeByNodeId[b.id] ?? 0) - (inDegreeByNodeId[a.id] ?? 0);
    if (degDiff !== 0) return degDiff;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  return {
    utilityNodeIds,
    utilityDock,
    inDegreeByNodeId,
  };
}

export function applyUtilityScoring(ir: GraphIR, options: UtilityScoreOptions = {}): GraphIR {
  const { utilityNodeIds } = scoreUtilities(ir, options);

  return {
    ...ir,
    nodes: ir.nodes.map((node) => {
      if (utilityNodeIds.has(node.id)) {
        return { ...node, isUtility: true };
      }
      return { ...node };
    }),
  };
}
