import type { EdgeKind, GraphIR } from "./schema.js";

const SOURCE_IMPORT_KINDS = [
  "import", // A module imports or re-exports another module.
  "server_action_call", // The analyzer labels imports of server action modules this way.
] as const satisfies readonly EdgeKind[];

export function isSourceImport(kind: EdgeKind): kind is (typeof SOURCE_IMPORT_KINDS)[number] {
  return SOURCE_IMPORT_KINDS.some((importKind) => importKind === kind);
}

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
  const allowedKinds = new Set(options.edgeKinds ?? SOURCE_IMPORT_KINDS);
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
    // TypeScript removes a link that imports only types, so it closes no loop when the code runs.
    if (edge.typeOnly === true) return false;
    if (!allowedKinds.has(edge.kind)) {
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

  const indices = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const frames: { id: string; low: number; neighbors: IterableIterator<string> }[] = [];
  const rawSccs: string[][] = [];

  function discover(id: string): void {
    const index = indices.size;
    indices.set(id, index);
    stack.push(id);
    onStack.add(id);
    frames.push({ id, low: index, neighbors: (adjacency.get(id) ?? []).values() });
  }

  for (const id of nodeIds) {
    if (indices.has(id)) continue;
    discover(id);
    for (let frame = frames.at(-1); frame; frame = frames.at(-1)) {
      const next = frame.neighbors.next();
      if (!next.done) {
        const index = indices.get(next.value);
        if (index === undefined) {
          discover(next.value);
        } else if (onStack.has(next.value)) {
          frame.low = Math.min(frame.low, index);
        }
        continue;
      }

      frames.pop();
      const parent = frames.at(-1);
      if (parent) parent.low = Math.min(parent.low, frame.low);
      if (frame.low !== indices.get(frame.id)) continue;
      const component: string[] = [];
      while (stack.length > 0) {
        const w = stack.pop();
        if (w === undefined) break;
        onStack.delete(w);
        component.push(w);
        if (w === frame.id) break;
      }

      if (component.length > 1 || (component.length === 1 && selfLoops.has(component[0] ?? ""))) {
        component.sort(compareLex);
        rawSccs.push(component);
      }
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
