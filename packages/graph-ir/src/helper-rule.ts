import type { GraphIR, GraphNode, NodeKind } from "./schema.js";

/**
 * One rule for every place that decides a file is a shared helper.
 *
 * A file is a helper only when both of these hold:
 * - its path is named like a helper (HELPER_NAME_PATTERNS)
 * - at least helperImporterThreshold files link to it at run time
 *
 * A link that imports types only does not count, and neither does a link from a file the map
 * marks as a test, because tests do not make a file shared. The floor of 8 and the 5% of
 * code files are the gravity-sink floors this package already used. A folder
 * name, or a stored helper mark, is not enough. `env` is not a helper name.
 */
export const HELPER_NAME_PATTERNS: readonly RegExp[] = [
  /(^|\/)(utils?|helpers?|common|shared|constants?|types?|logger|logging|formatters?|cn)(\/|\.|$)/i,
  /(^|\/)components\/ui\//i,
  /(^|\/)ui\/primitives?\//i,
];

export const HELPER_MIN_IMPORTERS = 8;
export const HELPER_IMPORTER_RATIO = 0.05;

const PROTECTED_KINDS = new Set<NodeKind>([
  "app",
  "domain",
  "route",
  "api_route",
  "server_action",
  "db_table",
  "external_sdk",
]);

const NON_CODE_KINDS = new Set<NodeKind>(["db_table", "external_sdk", "domain", "app"]);

export function matchesHelperName(filePath: string): boolean {
  return HELPER_NAME_PATTERNS.some((pattern) => pattern.test(filePath));
}

export function codeNodeCount(nodes: readonly GraphNode[]): number {
  return nodes.filter((node) => !NON_CODE_KINDS.has(node.kind)).length;
}

export function helperImporterThreshold(codeNodes: number): number {
  return Math.max(HELPER_MIN_IMPORTERS, Math.ceil(codeNodes * HELPER_IMPORTER_RATIO));
}

export function importerCounts(
  ir: GraphIR,
  options: { countTestLinks?: boolean } = {},
): Map<string, number> {
  const counts = new Map<string, number>();
  const tests = new Set<string>();
  for (const node of ir.nodes) {
    counts.set(node.id, 0);
    if (node.testFile === true && options.countTestLinks !== true) tests.add(node.id);
  }
  for (const edge of ir.edges) {
    if (edge.typeOnly === true || tests.has(edge.source)) continue;
    counts.set(edge.target, (counts.get(edge.target) ?? 0) + 1);
  }
  return counts;
}

/** Named like a helper by its path, or on a map with hidden names also by its helperName mark. */
export function hasHelperName(node: GraphNode, hiddenNames = false): boolean {
  return (
    matchesHelperName(node.filePath ?? node.label) || (hiddenNames && node.helperName === true)
  );
}

export function isSharedHelper(
  node: GraphNode,
  importers: number,
  codeNodes: number,
  hiddenNames = false,
): boolean {
  if (PROTECTED_KINDS.has(node.kind)) return false;
  if (!hasHelperName(node, hiddenNames)) return false;
  return importers >= helperImporterThreshold(codeNodes);
}

export function sharedHelperIds(ir: GraphIR): Set<string> {
  const counts = importerCounts(ir);
  const codeNodes = codeNodeCount(ir.nodes);
  const ids = new Set<string>();
  for (const node of ir.nodes) {
    if (isSharedHelper(node, counts.get(node.id) ?? 0, codeNodes, ir.redacted)) ids.add(node.id);
  }
  return ids;
}
