import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import type { GraphEdge, GraphIR, GraphNode } from "@gittopo/graph-ir";

function sha256Hex(salt: string, namespace: string, value: string, length: number): string {
  return createHash("sha256")
    .update(`${salt}:${namespace}:${value}`)
    .digest("hex")
    .slice(0, length);
}

export function redactGraphIR(
  ir: GraphIR,
  saltOverride?: string,
  nodeIdMap = new Map<string, string>(),
): GraphIR {
  const salt = saltOverride ?? randomBytes(16).toString("hex");

  const redactedNodes: GraphNode[] = ir.nodes.map((node) => {
    const hashSymbol = (sym: string) => `sym_${sha256Hex(salt, "sym", sym, 12)}`;

    if (node.filePath) {
      const ext = path.extname(node.filePath);
      const pathHash = sha256Hex(salt, "path", node.filePath, 16);
      const redactedPath = `redacted/${pathHash}${ext}`;
      const isFileNode = node.id.startsWith("file:");
      const redactedId = isFileNode ? `file:${redactedPath}` : node.id;
      nodeIdMap.set(node.id, redactedId);

      const { summary: _omitSummary, ...rest } = node;
      return {
        ...rest,
        id: redactedId,
        label: isFileNode ? `${pathHash.slice(0, 12)}${ext}` : node.label,
        filePath: redactedPath,
        exportedSymbols: node.exportedSymbols.map(hashSymbol),
      };
    }

    nodeIdMap.set(node.id, node.id);
    const { summary: _omitSummary, ...rest } = node;
    return {
      ...rest,
      exportedSymbols: node.exportedSymbols.map(hashSymbol),
    };
  });

  const edgeBuckets = new Map<string, GraphEdge>();
  for (const edge of ir.edges) {
    const newSource = nodeIdMap.get(edge.source) ?? edge.source;
    const newTarget = nodeIdMap.get(edge.target) ?? edge.target;
    const newId = `${newSource}->${newTarget}:${edge.kind}`;
    const newSymbols =
      edge.kind === "sdk_call"
        ? edge.symbols
        : edge.symbols.map((sym) => `sym_${sha256Hex(salt, "sym", sym, 12)}`);

    const existing = edgeBuckets.get(newId);
    if (existing) {
      const merged = new Set([...existing.symbols, ...newSymbols]);
      existing.symbols = [...merged];
      if (edge.line !== undefined && (existing.line === undefined || edge.line < existing.line)) {
        existing.line = edge.line;
      }
      if (existing.namesReachNoServerCall && !edge.namesReachNoServerCall) {
        const { namesReachNoServerCall: _notOnBoth, ...unmarked } = existing;
        edgeBuckets.set(newId, unmarked);
      }
    } else {
      edgeBuckets.set(newId, {
        ...edge,
        id: newId,
        source: newSource,
        target: newTarget,
        symbols: newSymbols,
      });
    }
  }

  const redactedDomains = ir.domains.map((domain) => {
    const { summary: _omitSummary, ...rest } = domain;
    return rest;
  });

  const nodes = redactedNodes;
  const edges = [...edgeBuckets.values()];

  return {
    ...ir,
    redacted: true,
    domains: redactedDomains,
    nodes,
    edges,
    stats: {
      ...ir.stats,
      totalNodes: nodes.length,
      totalEdges: edges.length,
    },
  };
}
