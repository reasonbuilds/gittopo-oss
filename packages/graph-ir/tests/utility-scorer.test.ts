import { describe, expect, it } from "vitest";
import {
  GRAPH_IR_SCHEMA_VERSION,
  type GraphEdge,
  type GraphIR,
  type GraphNode,
  applyUtilityScoring,
  scoreUtilities,
} from "../src/index.js";

function makeStarGraph(): GraphIR {
  const nodes: GraphNode[] = [
    {
      id: "file:lib/utils.ts",
      label: "utils.ts",
      kind: "file",
      lane: "domain",
      filePath: "lib/utils.ts",
      exportedSymbols: ["cn"],
    },
    {
      id: "file:components/ui/button.tsx",
      label: "button.tsx",
      kind: "component",
      lane: "ui",
      filePath: "components/ui/button.tsx",
      exportedSymbols: ["Button"],
    },
    {
      id: "table:users",
      label: "users",
      kind: "db_table",
      lane: "data",
      exportedSymbols: [],
    },
    {
      id: "sdk:stripe",
      label: "Stripe",
      kind: "external_sdk",
      lane: "external",
      exportedSymbols: [],
    },
  ];

  const edges: GraphEdge[] = [];

  for (let i = 0; i < 12; i++) {
    const id = `file:features/f${i}/page.tsx`;
    nodes.push({
      id,
      label: `f${i}/page.tsx`,
      kind: "route",
      lane: "ui",
      filePath: `features/f${i}/page.tsx`,
      exportedSymbols: ["default"],
    });
    edges.push(
      {
        id: `${id}->file:lib/utils.ts:import`,
        source: id,
        target: "file:lib/utils.ts",
        kind: "import",
        confidence: "deterministic",
        symbols: ["cn"],
      },
      {
        id: `${id}->file:components/ui/button.tsx:import`,
        source: id,
        target: "file:components/ui/button.tsx",
        kind: "import",
        confidence: "deterministic",
        symbols: ["Button"],
      },
      {
        id: `${id}->table:users:db_query`,
        source: id,
        target: "table:users",
        kind: "db_query",
        confidence: "deterministic",
        symbols: ["users"],
      },
      {
        id: `${id}->sdk:stripe:sdk_call`,
        source: id,
        target: "sdk:stripe",
        kind: "sdk_call",
        confidence: "deterministic",
        symbols: ["stripe"],
      },
    );
  }

  return {
    schemaVersion: GRAPH_IR_SCHEMA_VERSION,
    repo: { owner: "acme", name: "app", commitSha: "2222222222222222222222222222222222222222" },
    generatedAt: "2026-12-06T21:00:00.000Z",
    analyzerVersion: "0.1.0",
    redacted: false,
    stats: {
      totalFiles: nodes.length,
      totalNodes: nodes.length,
      totalEdges: edges.length,
      truncated: false,
    },
    domains: [],
    nodes,
    edges,
  };
}

describe("Gravity-sink utility demotion", () => {
  it("demotes high-fan-in utility and UI primitive files while protecting architectural pillars", () => {
    const ir = makeStarGraph();
    const report = scoreUtilities(ir);

    expect(report.utilityNodeIds.has("file:lib/utils.ts")).toBe(true);
    expect(report.utilityNodeIds.has("file:components/ui/button.tsx")).toBe(true);

    // Architectural pillars (DB tables, external SDKs, routes) must never be demoted
    expect(report.utilityNodeIds.has("table:users")).toBe(false);
    expect(report.utilityNodeIds.has("sdk:stripe")).toBe(false);
    expect(report.utilityNodeIds.has("file:features/f0/page.tsx")).toBe(false);
  });

  it("populates isUtility without mutating the input GraphIR", () => {
    const ir = makeStarGraph();
    const scored = applyUtilityScoring(ir);

    const originalUtils = ir.nodes.find((n) => n.id === "file:lib/utils.ts");
    const scoredUtils = scored.nodes.find((n) => n.id === "file:lib/utils.ts");

    expect(originalUtils?.isUtility).toBeUndefined();
    expect(scoredUtils?.isUtility).toBe(true);
  });

  it("counts only callers that use a file at run time, not imports of its types", () => {
    const ir = makeStarGraph();
    const typeOnly = {
      ...ir,
      edges: ir.edges.map((edge) =>
        edge.target === "file:lib/utils.ts" ? { ...edge, typeOnly: true } : edge,
      ),
    };
    const report = scoreUtilities(typeOnly);
    expect(report.inDegreeByNodeId["file:lib/utils.ts"]).toBe(0);
    expect(report.utilityNodeIds.has("file:lib/utils.ts")).toBe(false);
    expect(report.utilityNodeIds.has("file:components/ui/button.tsx")).toBe(true);
  });

  it("does not treat a folder name or a stored helper mark as enough", () => {
    const nodes: GraphNode[] = [
      {
        id: "file:lib/orders.ts",
        label: "orders.ts",
        kind: "service",
        lane: "domain",
        filePath: "lib/orders.ts",
        exportedSymbols: ["place"],
      },
      {
        id: "file:lib/shared/money.ts",
        label: "money.ts",
        kind: "utility",
        lane: "domain",
        filePath: "lib/shared/money.ts",
        isUtility: true,
        exportedSymbols: ["format"],
      },
      {
        id: "file:lib/env.ts",
        label: "env.ts",
        kind: "file",
        lane: "domain",
        filePath: "lib/env.ts",
        exportedSymbols: ["env"],
      },
      {
        id: "file:lib/plain.ts",
        label: "plain.ts",
        kind: "file",
        lane: "domain",
        filePath: "lib/plain.ts",
        exportedSymbols: ["plain"],
      },
    ];
    const edges: GraphEdge[] = [
      {
        id: "orders->money",
        source: "file:lib/orders.ts",
        target: "file:lib/shared/money.ts",
        kind: "import",
        confidence: "deterministic",
        symbols: ["format"],
      },
    ];
    for (let i = 0; i < 12; i++) {
      const id = `file:caller/c${i}.ts`;
      nodes.push({
        id,
        label: `c${i}.ts`,
        kind: "file",
        lane: "domain",
        filePath: `caller/c${i}.ts`,
        exportedSymbols: [],
      });
      edges.push(
        {
          id: `${id}->env`,
          source: id,
          target: "file:lib/env.ts",
          kind: "import",
          confidence: "deterministic",
          symbols: ["env"],
        },
        {
          id: `${id}->plain`,
          source: id,
          target: "file:lib/plain.ts",
          kind: "import",
          confidence: "deterministic",
          symbols: ["plain"],
        },
      );
    }
    const ir: GraphIR = {
      ...makeStarGraph(),
      nodes,
      edges,
      stats: {
        totalFiles: nodes.length,
        totalNodes: nodes.length,
        totalEdges: edges.length,
        truncated: false,
      },
    };
    const report = scoreUtilities(ir);
    expect(report.utilityNodeIds.has("file:lib/shared/money.ts")).toBe(false);
    expect(report.utilityNodeIds.has("file:lib/env.ts")).toBe(false);
    expect(report.utilityNodeIds.has("file:lib/plain.ts")).toBe(false);
>>>>>>> 3face1e (fix: read a shared helper only when its name matches and enough files link to it)
  });
});
