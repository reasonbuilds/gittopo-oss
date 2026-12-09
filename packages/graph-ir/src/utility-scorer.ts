import {
  HELPER_IMPORTER_RATIO,
  HELPER_MIN_IMPORTERS,
  codeNodeCount,
  importerCounts,
  matchesHelperName,
  sharedHelperIds,
} from "./helper-rule.js";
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

export function scoreUtilities(ir: GraphIR, options: UtilityScoreOptions = {}): UtilityReport {
  const counts = importerCounts(ir);
  const inDegreeByNodeId: Record<string, number> = {};
  for (const [id, count] of counts) inDegreeByNodeId[id] = count;

  const utilityNodeIds = usesDefaultThreshold(options)
    ? sharedHelperIds(ir)
    : helperIdsAtThreshold(ir, counts, options);
  const utilityDock = dock(ir, utilityNodeIds, inDegreeByNodeId);
  return { utilityNodeIds, utilityDock, inDegreeByNodeId };
}

function usesDefaultThreshold(options: UtilityScoreOptions): boolean {
  return (
    (options.minInDegree === undefined || options.minInDegree === HELPER_MIN_IMPORTERS) &&
    (options.fanInRatio === undefined || options.fanInRatio === HELPER_IMPORTER_RATIO)
  );
}

function helperIdsAtThreshold(
  ir: GraphIR,
  counts: Map<string, number>,
  options: UtilityScoreOptions,
): Set<string> {
  const threshold = Math.max(
    options.minInDegree ?? HELPER_MIN_IMPORTERS,
    Math.ceil(codeNodeCount(ir.nodes) * (options.fanInRatio ?? HELPER_IMPORTER_RATIO)),
  );
  const ids = new Set<string>();
  for (const node of ir.nodes) {
    if (PROTECTED_KINDS.has(node.kind)) continue;
    if (!matchesHelperName(node.filePath ?? node.label)) continue;
    if ((counts.get(node.id) ?? 0) >= threshold) ids.add(node.id);
  }
  return ids;
}

function dock(
  ir: GraphIR,
  utilityNodeIds: Set<string>,
  inDegreeByNodeId: Record<string, number>,
): GraphNode[] {
  const utilityDock = ir.nodes.filter((node) => utilityNodeIds.has(node.id));
  utilityDock.sort((a, b) => {
    const degDiff = (inDegreeByNodeId[b.id] ?? 0) - (inDegreeByNodeId[a.id] ?? 0);
    if (degDiff !== 0) return degDiff;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return utilityDock;
}

export function applyUtilityScoring(ir: GraphIR, options: UtilityScoreOptions = {}): GraphIR {
  const { utilityNodeIds } = scoreUtilities(ir, options);

  return {
    ...ir,
    nodes: ir.nodes.map((node) => {
      if (utilityNodeIds.has(node.id)) {
        return { ...node, kind: "utility", isUtility: true };
      }
      if (node.isUtility !== true) return node;
      const { isUtility: _ignored, ...rest } = node;
      return rest;
    }),
  };
}
