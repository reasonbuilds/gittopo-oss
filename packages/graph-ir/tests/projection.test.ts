import { describe, expect, it } from "vitest";
import {
  GRAPH_IR_SCHEMA_VERSION,
  type GraphDomain,
  type GraphEdge,
  type GraphIR,
  type GraphNode,
  MAX_MOUNTED_NODES,
  computeBlastRadius,
  projectSemanticZoom,
} from "../src/index.js";

function makeLargeMonorepoIR(fileCount: number): GraphIR {
  const domainCount = 20;
  const domains: GraphDomain[] = [];
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];

  for (let d = 0; d < domainCount; d++) {
    domains.push({
      id: `domain:d${d}`,
      label: `Domain ${d}`,
      appId: d < 10 ? "app:web" : "app:admin",
      lane: d % 2 === 0 ? "api" : "domain",
      nodeCount: Math.ceil(fileCount / domainCount),
    });
  }

  // Shared gravity-sink utility
  nodes.push({
    id: "file:lib/utils.ts",
    label: "utils.ts",
    kind: "file",
    lane: "domain",
    filePath: "lib/utils.ts",
    domainId: "domain:d0",
    exportedSymbols: ["cn"],
    isUtility: true,
  });

  // External SDK + DB table
  nodes.push(
    {
      id: "table:orders",
      label: "orders",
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
  );

  for (let i = 0; i < fileCount; i++) {
    const domainIdx = i % domainCount;
    const isRoute = i % 25 === 0;
    const id = `file:src/d${domainIdx}/mod${i}.ts`;
    nodes.push({
      id,
      label: `mod${i}.ts`,
      kind: isRoute ? "api_route" : "service",
      lane: isRoute ? "api" : "domain",
      filePath: `src/d${domainIdx}/mod${i}.ts`,
      domainId: `domain:d${domainIdx}`,
      appId: domainIdx < 10 ? "app:web" : "app:admin",
      exportedSymbols: [`fn${i}`],
    });

    edges.push({
      id: `${id}->file:lib/utils.ts:import`,
      source: id,
      target: "file:lib/utils.ts",
      kind: "import",
      confidence: "deterministic",
      symbols: ["cn"],
    });

    if (i > 0) {
      const prevId = `file:src/d${(i - 1) % domainCount}/mod${i - 1}.ts`;
      edges.push({
        id: `${id}->${prevId}:import`,
        source: id,
        target: prevId,
        kind: "import",
        confidence: "deterministic",
        symbols: [`fn${i - 1}`],
      });
    }

    if (i % 50 === 0) {
      edges.push({
        id: `${id}->table:orders:db_query`,
        source: id,
        target: "table:orders",
        kind: "db_query",
        confidence: "deterministic",
        symbols: ["orders"],
      });
      edges.push({
        id: `${id}->sdk:stripe:sdk_call`,
        source: id,
        target: "sdk:stripe",
        kind: "sdk_call",
        confidence: "deterministic",
        symbols: ["stripe"],
      });
    }
  }

  return {
    schemaVersion: GRAPH_IR_SCHEMA_VERSION,
    repo: { owner: "acme", name: "mega", commitSha: "5555555555555555555555555555555555555555" },
    generatedAt: "2026-12-06T21:00:00.000Z",
    analyzerVersion: "0.1.0",
    redacted: false,
    stats: {
      totalFiles: nodes.length,
      totalNodes: nodes.length,
      totalEdges: edges.length,
      truncated: false,
    },
    domains,
    nodes,
    edges,
  };
}

describe("Semantic zoom projection engine (<= 150 mounted nodes invariant)", () => {
  it("projects a 2,500-node monorepo into <= 150 mounted nodes at L0, L1, L2, and L3", () => {
    const ir = makeLargeMonorepoIR(2500);

    const l0 = projectSemanticZoom(ir, { level: "L0" });
    expect(l0.nodes.length).toBeGreaterThan(0);
    expect(l0.nodes.length).toBeLessThanOrEqual(MAX_MOUNTED_NODES);
    expect(l0.utilityDock.map((u) => u.id)).toContain("file:lib/utils.ts");

    const l1 = projectSemanticZoom(ir, { level: "L1" });
    expect(l1.nodes.length).toBeGreaterThan(l0.nodes.length);
    expect(l1.nodes.length).toBeLessThanOrEqual(MAX_MOUNTED_NODES);
    // Super-edges collapse parallel inter-domain links
    expect(l1.edges.some((e) => e.edgeCount > 1)).toBe(true);

    const l2 = projectSemanticZoom(ir, { level: "L2", focusDomainId: "domain:d0" });
    expect(l2.nodes.length).toBeLessThanOrEqual(MAX_MOUNTED_NODES);
    expect(l2.nodes.some((n) => n.parentId === "domain:d0")).toBe(true);

    const blast = computeBlastRadius(ir, {
      changedNodeIds: ["file:src/d0/mod0.ts"],
      maxUpstreamHops: 4,
      maxDownstreamHops: 1,
    });
    const l3 = projectSemanticZoom(ir, {
      level: "L3",
      focusNodeIds: ["file:src/d0/mod0.ts"],
      blastRadius: blast,
    });
    expect(l3.nodes.length).toBeGreaterThan(0);
    expect(l3.nodes.length).toBeLessThanOrEqual(MAX_MOUNTED_NODES);
  });

  it("assigns deterministic ELK architectural lane partitions 0..4", () => {
    const ir = makeLargeMonorepoIR(40);
    const l1 = projectSemanticZoom(ir, { level: "L1" });

    const tableNode = l1.nodes.find((n) => n.id === "table:orders");
    const sdkNode = l1.nodes.find((n) => n.id === "sdk:stripe");

    expect(tableNode?.partition).toBe(3);
    expect(sdkNode?.partition).toBe(4);
  });
});
