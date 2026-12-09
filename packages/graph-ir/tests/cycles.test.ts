import { describe, expect, it } from "vitest";
import {
  type EdgeKind,
  GRAPH_IR_SCHEMA_VERSION,
  type GraphIR,
  detectCycles,
  generateFixPrompts,
  scoreRepoHealth,
} from "../src/index.js";

function buildGraph(nodeIds: string[], edgePairs: Array<[string, string, EdgeKind?]>): GraphIR {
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
    edges: edgePairs.map(([source, target, kind = "import"]) => ({
      id: `${source}->${target}:${kind}`,
      source,
      target,
      kind,
      confidence: "deterministic" as const,
      symbols: [],
    })),
  };
}

describe("Tarjan SCC cycle detection", () => {
  it("reports an import loop through a file under shared/", () => {
    const ir = buildGraph(
      ["file:lib/orders.ts", "file:lib/shared/money.ts"],
      [
        ["file:lib/orders.ts", "file:lib/shared/money.ts"],
        ["file:lib/shared/money.ts", "file:lib/orders.ts"],
      ],
    );
    const money = ir.nodes.find((node) => node.id === "file:lib/shared/money.ts");
    if (money) {
      money.kind = "utility";
      money.isUtility = true;
      money.filePath = "lib/shared/money.ts";
    }
    const orders = ir.nodes.find((node) => node.id === "file:lib/orders.ts");
    if (orders) orders.filePath = "lib/orders.ts";

    const report = detectCycles(ir, { excludeUtilities: true });
    const health = scoreRepoHealth(ir);

    expect(report.cycles).toEqual([["file:lib/orders.ts", "file:lib/shared/money.ts"]]);
    expect(health.score).toBeLessThan(100);
    expect(health.metrics.circularDeps).toBe(1);
  });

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

  it("checks and scores a 50,000-file import chain and finds a loop at its far end", () => {
    const size = 50_000;
    const id = (n: number) => `file:${String(n).padStart(5, "0")}.ts`;
    const ir = buildGraph(
      Array.from({ length: size }, (_, i) => id(i)),
      Array.from({ length: size - 1 }, (_, i) => [id(i), id(i + 1)]),
    );
    expect(detectCycles(ir)).toEqual({ hasCycles: false, cycles: [], cycleEdgeIds: [] });
    expect(scoreRepoHealth(ir).metrics.circularDeps).toBe(0);

    const tail = id(size - 1);
    const prev = id(size - 2);
    ir.edges.push({
      id: `${tail}->${prev}:import`,
      source: tail,
      target: prev,
      kind: "import",
      confidence: "deterministic",
      symbols: [],
    });
    ir.stats.totalEdges++;
    expect(detectCycles(ir).cycles).toEqual([[prev, tail]]);
  });

  it("reports only import links by default, even inside a real import loop", () => {
    const ir = buildGraph(
      ["a", "b", "c"],
      [
        ["a", "b"],
        ["b", "a"],
        ["a", "b", "route_call"],
        ["b", "c"],
        ["c", "b", "route_call"],
      ],
    );
    expect(detectCycles(ir)).toEqual({
      hasCycles: true,
      cycles: [["a", "b"]],
      cycleEdgeIds: ["a->b:import", "b->a:import"],
    });
    expect(detectCycles(ir, { edgeKinds: ["import", "route_call"] }).cycles).toEqual([
      ["a", "b", "c"],
    ]);
  });

  it.each(["route_call", "db_query", "fk_relation", "sdk_call"] as const)(
    "does not count or score an import chain closed only by %s",
    (kind) => {
      const ir = buildGraph(
        ["a", "b", "c"],
        [
          ["a", "b"],
          ["b", "c", "server_action_call"],
          ["c", "a", kind],
        ],
      );
      expect(detectCycles(ir)).toEqual({ hasCycles: false, cycles: [], cycleEdgeIds: [] });
      expect(scoreRepoHealth(ir).score).toBe(100);
    },
  );

  it("does not deduct twice when two files in an import loop also make a route call", () => {
    const ir = buildGraph(
      ["a", "b"],
      [
        ["a", "b"],
        ["b", "a"],
        ["a", "b", "route_call"],
        ["b", "a", "route_call"],
      ],
    );
    for (const node of ir.nodes) node.domainId = `domain:${node.id}`;

    const health = scoreRepoHealth(ir);
    expect(health.issues.map((issue) => issue.category)).toEqual(["circular_dep"]);
    expect(health.score).toBe(92);
  });

  it("scores a route request back across two areas as coupling and describes it as a request", () => {
    const ir = buildGraph(
      ["alpha", "alpha-helper", "beta", "beta-helper"],
      [
        ["alpha", "beta"],
        ["alpha", "beta-helper"],
        ["alpha-helper", "beta"],
        ["beta", "alpha", "route_call"],
      ],
    );
    for (const node of ir.nodes) {
      node.domainId = node.id.startsWith("alpha") ? "domain:alpha" : "domain:beta";
    }
    const call = ir.edges.find((edge) => edge.kind === "route_call");
    if (!call) throw new Error("Missing test route request");
    call.symbols = ["/api/alpha"];

    const health = scoreRepoHealth(ir);
    expect(health.score).toBe(96);
    expect(health.metrics.circularDeps).toBe(0);
    expect(health.issues).toMatchObject([{ category: "cross_domain_tangle", pointsDeducted: 4 }]);
    expect(health.issues[0]?.summary).not.toContain("import");
    const [repair] = generateFixPrompts(ir, health);
    expect(repair?.estimatedImpact).not.toContain("import");
    expect(repair?.prompt).toContain("`alpha` imports exports from `beta`");
    expect(repair?.prompt).toContain("`beta` requests `/api/alpha`");
    expect(repair?.prompt).not.toContain("`beta` imports");
    expect(repair?.prompt).not.toContain("4 imports");
  });

  it("lists only the actual imports in the loop repair text", () => {
    const ir = buildGraph(
      ["alpha", "beta"],
      [
        ["alpha", "beta", "route_call"],
        ["alpha", "beta", "server_action_call"],
        ["beta", "alpha"],
      ],
    );
    for (const edge of ir.edges) edge.symbols = [edge.kind === "route_call" ? "/api/beta" : "run"];
    const [repair] = generateFixPrompts(ir);
    expect(repair?.prompt).toContain("`alpha` imports `run` from `beta`");
    expect(repair?.prompt).toContain("`beta` imports `run` from `alpha`");
    expect(repair?.prompt).not.toContain("/api/beta");
  });

  it("does not count mutual table references as circular imports or deduct points", () => {
    const ir = buildGraph(
      ["table:users", "table:teams"],
      [
        ["table:users", "table:teams", "fk_relation"],
        ["table:teams", "table:users", "fk_relation"],
      ],
    );
    for (const node of ir.nodes) {
      node.kind = "db_table";
      node.lane = "data";
    }
    expect(detectCycles(ir)).toEqual({ hasCycles: false, cycles: [], cycleEdgeIds: [] });
    const health = scoreRepoHealth(ir);
    expect(health.metrics.circularDeps).toBe(0);
    expect(health.score).toBe(100);
  });

  it("does not count a loop that closes only through an import of types, and counts it when the import runs", () => {
    const loop = (typeOnly: boolean) => {
      const ir = buildGraph(
        ["a", "b"],
        [
          ["a", "b"],
          ["b", "a", "server_action_call"],
        ],
      );
      ir.edges = ir.edges.map((edge) =>
        typeOnly && edge.source === "b" ? { ...edge, typeOnly: true } : edge,
      );
      return ir;
    };
    const typeLoop = loop(true);
    expect(detectCycles(typeLoop)).toEqual({ hasCycles: false, cycles: [], cycleEdgeIds: [] });
    expect(scoreRepoHealth(typeLoop).metrics.circularDeps).toBe(0);
    expect(scoreRepoHealth(typeLoop).score).toBe(100);
    expect(detectCycles(loop(false)).cycles).toEqual([["a", "b"]]);
  });
});
