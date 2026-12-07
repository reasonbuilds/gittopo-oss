import { describe, expect, it } from "vitest";
import { GRAPH_IR_SCHEMA_VERSION, type GraphIR, detectCycles } from "../src/index.js";

function buildGraph(nodeIds: string[], edgePairs: Array<[string, string]>): GraphIR {
  return {
    schemaVersion: GRAPH_IR_SCHEMA_VERSION,
    repo: { owner: "acme", name: "app", commitSha: "1111111111111111111111111111111111111111" },
    generatedAt: "2026-12-06T21:00:00.000Z",
    analyzerVersion: "0.1.0",
    redacted: false,
    stats: {
      totalFiles: nodeIds.length,
      totalNodes: nodeIds.length,
      totalEdges: edgePairs.length,
      truncated: false,
    },
    domains: [],
    nodes: nodeIds.map((id) => ({
      id,
      label: id,
      kind: "service" as const,
      lane: "domain" as const,
      exportedSymbols: [],
    })),
    edges: edgePairs.map(([source, target]) => ({
      id: `${source}->${target}:import`,
      source,
      target,
      kind: "import" as const,
      confidence: "deterministic" as const,
      symbols: [],
    })),
  };
}

describe("Tarjan SCC cycle detection", () => {
  it("reports zero cycles for an acyclic DAG", () => {
    const ir = buildGraph(
      ["a", "b", "c", "d"],
      [
        ["a", "b"],
        ["b", "c"],
        ["a", "d"],
        ["d", "c"],
      ],
    );

    const report = detectCycles(ir);

    expect(report.hasCycles).toBe(false);
    expect(report.cycles).toEqual([]);
    expect(report.cycleEdgeIds).toEqual([]);
  });

  it("detects multiple disjoint strongly connected components deterministically", () => {
    const ir = buildGraph(
      ["a", "b", "c", "x", "y", "leaf"],
      [
        ["a", "b"],
        ["b", "c"],
        ["c", "a"],
        ["c", "x"],
        ["x", "y"],
        ["y", "x"],
        ["y", "leaf"],
      ],
    );

    const report = detectCycles(ir);

    expect(report.hasCycles).toBe(true);
    expect(report.cycles).toEqual([
      ["a", "b", "c"],
      ["x", "y"],
    ]);
    expect(report.cycleEdgeIds).toContain("c->a:import");
    expect(report.cycleEdgeIds).toContain("y->x:import");
    expect(report.cycleEdgeIds).not.toContain("c->x:import");
    expect(report.cycleEdgeIds).not.toContain("y->leaf:import");
  });

  it("detects direct self-loops", () => {
    const ir = buildGraph(["self"], [["self", "self"]]);

    const report = detectCycles(ir);

    expect(report.hasCycles).toBe(true);
    expect(report.cycles).toEqual([["self"]]);
    expect(report.cycleEdgeIds).toEqual(["self->self:import"]);
  });
});
