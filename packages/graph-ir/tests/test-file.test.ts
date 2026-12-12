import { describe, expect, it } from "vitest";
import {
  GRAPH_IR_SCHEMA_VERSION,
  type GraphEdge,
  type GraphIR,
  GraphIRSchema,
  type GraphNode,
  computeBlastRadius,
  computePrArchitectureDiff,
  describeTestFilesLeftOut,
  parseGraphIR,
  scoreRepoHealth,
} from "../src/index.js";
import { GraphIRSchema as GraphIRSchemaAt2837ba6 } from "./fixtures/schema-at-2837ba6.js";

function node(
  filePath: string,
  kind: GraphNode["kind"] = "service",
  extra: Partial<GraphNode> = {},
): GraphNode {
  return {
    id: `file:${filePath}`,
    label: filePath.split("/").at(-1) ?? filePath,
    kind,
    lane: kind === "route" ? "ui" : "domain",
    filePath,
    exportedSymbols: [],
    ...extra,
  };
}

function edge(source: string, target: string): GraphEdge {
  return {
    id: `${source}->${target}`,
    source: `file:${source}`,
    target: `file:${target}`,
    kind: "import",
    confidence: "deterministic",
    symbols: ["pay"],
  };
}

function graph(nodes: GraphNode[], edges: GraphEdge[], totalFiles = nodes.length): GraphIR {
  return {
    schemaVersion: GRAPH_IR_SCHEMA_VERSION,
    repo: {
      owner: "acme",
      name: "shop",
      commitSha: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
    },
    generatedAt: "2026-12-09T00:00:00.000Z",
    analyzerVersion: "0.1.0",
    redacted: false,
    stats: { totalFiles, totalNodes: nodes.length, totalEdges: edges.length, truncated: false },
    domains: [],
    nodes,
    edges,
  };
}

const checks = Array.from({ length: 8 }, (_, index) => `src/checks/case-${index}.ts`);

function payGraph(marked: boolean): GraphIR {
  return graph(
    [
      node("src/pay.ts"),
      node("app/pay/page.tsx", "route"),
      ...checks.map((filePath) => node(filePath, "service", marked ? { testFile: true } : {})),
    ],
    [
      edge("app/pay/page.tsx", "src/pay.ts"),
      ...checks.map((filePath) => edge(filePath, "src/pay.ts")),
    ],
  );
}

describe("test files in the map", () => {
  it("reads the optional test-file field and still reads a map that omits it", () => {
    const marked = parseGraphIR(payGraph(true));
    expect(marked.nodes.filter((item) => item.testFile === true)).toHaveLength(8);
    const plain = parseGraphIR(payGraph(false));
    expect(plain.nodes.every((item) => item.testFile === undefined)).toBe(true);

    const bad = payGraph(true);
    (bad.nodes[2] as unknown as Record<string, unknown>).testFile = "yes";
    expect(GraphIRSchema.safeParse(bad).success).toBe(false);
    expect(() => parseGraphIR(bad)).toThrow();
  });

  it("shows that an older reader refuses a map that records a test file", () => {
    const marked = GraphIRSchemaAt2837ba6.safeParse({ ...payGraph(true), schemaVersion: "1.0.0" });
    expect(marked.success).toBe(false);
    const unknownKeys = marked.error?.issues.flatMap((issue) =>
      issue.code === "unrecognized_keys" ? issue.keys : [],
    );
    expect(unknownKeys).toContain("testFile");
    expect(
      GraphIRSchemaAt2837ba6.safeParse({ ...payGraph(false), schemaVersion: "1.0.0" }).success,
    ).toBe(true);
  });

  it("leaves marked test files out of importer counts and says how many", () => {
    const marked = scoreRepoHealth(payGraph(true));
    const plain = scoreRepoHealth(payGraph(false));

    expect(marked.metrics.testFilesLeftOut).toBe(8);
    expect(marked.summary).toBe(
      "No client-to-server leaks, circular imports, or high-impact hotspots across 10 files. Imports from test files do not count toward high-impact files. 8 test files were left out.",
    );
    expect(marked.summary).toContain(describeTestFilesLeftOut(8));
    expect(marked.issues.some((issue) => issue.id === "high_blast_radius:src/pay.ts")).toBe(false);
    expect(plain.issues.some((issue) => issue.id === "high_blast_radius:src/pay.ts")).toBe(true);
    expect(plain.metrics.testFilesLeftOut).toBeUndefined();
    expect(plain.summary).not.toContain("left out");
  });

  it("uses the mark when file names are hidden", () => {
    const hide = (ir: GraphIR): GraphIR => {
      const ids = new Map(ir.nodes.map((item, index) => [item.id, `file:redacted/${index}.ts`]));
      return {
        ...ir,
        redacted: true,
        nodes: ir.nodes.map((item, index) => ({
          ...item,
          id: ids.get(item.id) ?? item.id,
          label: `${index}.ts`,
          filePath: `redacted/${index}.ts`,
        })),
        edges: ir.edges.map((link) => ({
          ...link,
          id: `${ids.get(link.source)}->${ids.get(link.target)}`,
          source: ids.get(link.source) ?? link.source,
          target: ids.get(link.target) ?? link.target,
        })),
      };
    };
    const marked = scoreRepoHealth(hide(payGraph(true)));
    expect(marked.metrics.highBlastRadiusFiles).toBe(0);
    expect(marked.metrics.testFilesLeftOut).toBe(8);
    expect(scoreRepoHealth(hide(payGraph(false))).metrics.highBlastRadiusFiles).toBe(1);
  });

  it("counts a test file as left out only when it imports a file that would have been counted", () => {
    const table: GraphNode = {
      id: "table:orders",
      label: "orders",
      kind: "db_table",
      lane: "data",
      exportedSymbols: [],
    };
    const ir = graph(
      [
        node("src/pay.ts"),
        table,
        node("src/checks/pay.ts", "service", { testFile: true }),
        node("src/checks/twice.ts", "service", { testFile: true }),
        node("src/checks/setup.ts", "service", { testFile: true }),
        node("src/checks/query.ts", "service", { testFile: true }),
        node("src/checks/types.ts", "service", { testFile: true }),
        node("examples/demo.ts", "service"),
        node("src/checks/demo.ts", "service", { testFile: true }),
      ],
      [
        edge("src/checks/pay.ts", "src/pay.ts"),
        edge("src/checks/twice.ts", "src/pay.ts"),
        { ...edge("src/checks/twice.ts", "src/pay.ts"), id: "twice-call", kind: "route_call" },
        edge("src/checks/setup.ts", "src/checks/pay.ts"),
        {
          id: "query",
          source: "file:src/checks/query.ts",
          target: "table:orders",
          kind: "db_query",
          confidence: "deterministic",
          symbols: [],
        },
        { ...edge("src/checks/types.ts", "src/pay.ts"), typeOnly: true },
        edge("src/checks/demo.ts", "examples/demo.ts"),
      ],
    );
    expect(scoreRepoHealth(ir).metrics.testFilesLeftOut).toBe(2);
  });

  it("does not treat a missing field as a test file, including a served route in a folder named test", () => {
    const ir = graph(
      [
        node("src/pay.ts"),
        node("app/test/page.tsx", "route"),
        node("app/latest/page.tsx", "route"),
        node("pages/contest.tsx", "route"),
        node("src/billing.test.ts", "service"),
      ],
      [
        edge("app/test/page.tsx", "src/pay.ts"),
        edge("app/latest/page.tsx", "src/pay.ts"),
        edge("pages/contest.tsx", "src/pay.ts"),
        edge("src/billing.test.ts", "src/pay.ts"),
      ],
    );
    const health = scoreRepoHealth(ir);
    expect(health.metrics.testFilesLeftOut).toBeUndefined();
    expect(health.summary).not.toContain("left out");
    const blast = computeBlastRadius(ir, { changedNodeIds: ["file:src/pay.ts"] });
    expect(blast.testImpact).toBeUndefined();
    expect(blast.subgraphNodeIds).toEqual(
      expect.arrayContaining([
        "file:app/test/page.tsx",
        "file:app/latest/page.tsx",
        "file:pages/contest.tsx",
        "file:src/billing.test.ts",
      ]),
    );
  });

  it("lists tests a change touches under their own heading and does not hide one that exercises the change", () => {
    const ir = graph(
      [
        node("src/pay.ts"),
        node("src/helper.ts"),
        node("app/pay/page.tsx", "route"),
        node("src/checks/pay.ts", "service", { testFile: true }),
        node("src/checks/through-helper.ts", "service", { testFile: true }),
      ],
      [
        edge("app/pay/page.tsx", "src/pay.ts"),
        edge("src/helper.ts", "src/pay.ts"),
        edge("src/checks/pay.ts", "src/pay.ts"),
        edge("src/checks/through-helper.ts", "src/helper.ts"),
      ],
    );
    const blast = computeBlastRadius(ir, { changedNodeIds: ["file:src/pay.ts"] });
    expect(blast.testImpact).toEqual({
      nodeIds: ["file:src/checks/pay.ts", "file:src/checks/through-helper.ts"],
      note: "2 test files are touched by this change.",
    });
    expect(blast.subgraphNodeIds).toEqual(
      expect.arrayContaining([
        "file:src/pay.ts",
        "file:src/helper.ts",
        "file:app/pay/page.tsx",
        "file:src/checks/pay.ts",
        "file:src/checks/through-helper.ts",
      ]),
    );
    expect(blast.impactedRoutes).toEqual(["file:app/pay/page.tsx"]);

    const unmarked = graph(
      ir.nodes.map((item) => {
        const { testFile: _omit, ...rest } = item;
        return rest;
      }),
      ir.edges,
    );
    const plain = computeBlastRadius(unmarked, { changedNodeIds: ["file:src/pay.ts"] });
    expect(plain.testImpact).toBeUndefined();
    expect(plain.subgraphNodeIds).toEqual(blast.subgraphNodeIds);
    expect(plain.riskLevel).toBe(blast.riskLevel);
    expect(computePrArchitectureDiff(ir, ir, ["src/pay.ts"]).blastRadius.testImpact).toEqual(
      blast.testImpact,
    );
  });

  it("uses one test file in the singular, and ignores a false value", () => {
    const ir = graph(
      [node("src/pay.ts"), node("src/checks/one.ts", "service", { testFile: true })],
      [edge("src/checks/one.ts", "src/pay.ts")],
    );
    expect(scoreRepoHealth(ir).summary).toContain(
      "Imports from test files do not count toward high-impact files. 1 test file was left out.",
    );
    expect(computeBlastRadius(ir, { changedNodeIds: ["file:src/pay.ts"] }).testImpact?.note).toBe(
      "1 test file is touched by this change.",
    );

    const falsy = graph(
      [node("src/pay.ts"), node("src/checks/one.ts", "service", { testFile: false })],
      [edge("src/checks/one.ts", "src/pay.ts")],
    );
    expect(scoreRepoHealth(falsy).metrics.testFilesLeftOut).toBeUndefined();
    expect(
      computeBlastRadius(falsy, { changedNodeIds: ["file:src/pay.ts"] }).testImpact,
    ).toBeUndefined();
  });
});
