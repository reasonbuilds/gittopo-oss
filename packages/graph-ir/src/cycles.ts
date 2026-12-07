import type { EdgeKind, GraphIR } from "./schema.js";

export interface CycleDetectOptions {
  edgeKinds?: EdgeKind[];
  excludeUtilities?: boolean;
}

export interface CycleReport {
  hasCycles: boolean;
  cycles: string[][];
  cycleEdgeIds: string[];
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function detectCycles(ir: GraphIR, options: CycleDetectOptions = {}): CycleReport {
  const allowedKinds = options.edgeKinds ? new Set(options.edgeKinds) : null;
  const excludeUtilities = options.excludeUtilities ?? false;

  const excludedNodeIds = new Set<string>();
  if (excludeUtilities) {
    for (const node of ir.nodes) {
      if (node.isUtility || node.kind === "utility") {
        excludedNodeIds.add(node.id);
      }
    }
  }

  const nodeIds = ir.nodes
    .map((n) => n.id)
    .filter((id) => !excludedNodeIds.has(id))
    .sort(compareLex);

  const adjacency = new Map<string, string[]>();
  const selfLoops = new Set<string>();
  for (const id of nodeIds) {
    adjacency.set(id, []);
  }

  const activeEdges = ir.edges.filter((edge) => {
    if (allowedKinds && !allowedKinds.has(edge.kind)) {
      return false;
    }
    if (excludedNodeIds.has(edge.source) || excludedNodeIds.has(edge.target)) {
      return false;
    }
    return adjacency.has(edge.source) && adjacency.has(edge.target);
  });

  for (const edge of activeEdges) {
    if (edge.source === edge.target) {
      selfLoops.add(edge.source);
    }
    const list = adjacency.get(edge.source);
    if (list) {
      list.push(edge.target);
    }
  }

  for (const list of adjacency.values()) {
    list.sort(compareLex);
  }

  // Iterative-safe recursive Tarjan's SCC over deterministic node order
  let indexCounter = 0;
  const indices = new Map<string, number>();
  const lowLink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const rawSccs: string[][] = [];

  function strongConnect(v: string): void {
    indices.set(v, indexCounter);
    lowLink.set(v, indexCounter);
    indexCounter += 1;
    stack.push(v);
    onStack.add(v);

    const neighbors = adjacency.get(v) ?? [];
    for (const w of neighbors) {
      const wIdx = indices.get(w);
      if (wIdx === undefined) {
        strongConnect(w);
        const vLow = lowLink.get(v) ?? 0;
        const wLow = lowLink.get(w) ?? 0;
        lowLink.set(v, Math.min(vLow, wLow));
      } else if (onStack.has(w)) {
        const vLow = lowLink.get(v) ?? 0;
        lowLink.set(v, Math.min(vLow, wIdx));
      }
    }

    if (lowLink.get(v) === indices.get(v)) {
      const component: string[] = [];
      while (stack.length > 0) {
        const w = stack.pop();
        if (w === undefined) break;
        onStack.delete(w);
        component.push(w);
        if (w === v) break;
      }

      if (component.length > 1 || (component.length === 1 && selfLoops.has(component[0] ?? ""))) {
        component.sort(compareLex);
        rawSccs.push(component);
      }
    }
  }

  for (const id of nodeIds) {
    if (!indices.has(id)) {
      strongConnect(id);
    }
  }

  rawSccs.sort((a, b) => compareLex(a[0] ?? "", b[0] ?? ""));

  const nodeToScc = new Map<string, number>();
  for (let i = 0; i < rawSccs.length; i++) {
    const scc = rawSccs[i];
    if (!scc) continue;
    for (const id of scc) {
      nodeToScc.set(id, i);
    }
  }

  const cycleEdgeIds = activeEdges
    .filter((edge) => {
      const srcScc = nodeToScc.get(edge.source);
      const tgtScc = nodeToScc.get(edge.target);
      return srcScc !== undefined && srcScc === tgtScc;
    })
    .map((edge) => edge.id)
    .sort(compareLex);

  return {
    hasCycles: rawSccs.length > 0,
    cycles: rawSccs,
    cycleEdgeIds,
  };
}
