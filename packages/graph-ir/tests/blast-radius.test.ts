import { describe, expect, it } from "vitest";
import {
  GRAPH_IR_SCHEMA_VERSION,
  type GraphIR,
  computeBlastRadius,
  computePrArchitectureDiff,
} from "../src/index.js";

function makeCheckoutIR(): GraphIR {
  return {
    schemaVersion: GRAPH_IR_SCHEMA_VERSION,
    repo: { owner: "acme", name: "saas", commitSha: "3333333333333333333333333333333333333333" },
    generatedAt: "2026-12-06T21:00:00.000Z",
    analyzerVersion: "0.1.0",
    redacted: false,
    stats: { totalFiles: 6, totalNodes: 6, totalEdges: 5, truncated: false },
    domains: [
      { id: "domain:auth", label: "Auth", lane: "domain", nodeCount: 2 },
      { id: "domain:billing", label: "Billing", lane: "api", nodeCount: 2 },
      { id: "domain:storefront", label: "Storefront", lane: "ui", nodeCount: 1 },
    ],
    nodes: [
      {
        id: "file:app/checkout/page.tsx",
        label: "checkout/page.tsx",
        kind: "route",
        lane: "ui",
        filePath: "app/checkout/page.tsx",
        domainId: "domain:storefront",
        exportedSymbols: ["default"],
      },
      {
        id: "file:app/api/checkout/route.ts",
        label: "api/checkout/route.ts",
        kind: "api_route",
        lane: "api",
        filePath: "app/api/checkout/route.ts",
        domainId: "domain:billing",
        exportedSymbols: ["POST"],
        httpMethods: ["POST"],
      },
      {
        id: "file:lib/billing.ts",
        label: "billing.ts",
        kind: "service",
        lane: "domain",
        filePath: "lib/billing.ts",
        domainId: "domain:billing",
        exportedSymbols: ["createCheckoutSession"],
      },
      {
        id: "file:lib/auth.ts",
        label: "auth.ts",
        kind: "service",
        lane: "domain",
        filePath: "lib/auth.ts",
        domainId: "domain:auth",
        exportedSymbols: ["requireSession"],
      },
      {
        id: "table:subscriptions",
        label: "subscriptions",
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
    ],
    edges: [
      {
        id: "e1",
        source: "file:app/checkout/page.tsx",
        target: "file:app/api/checkout/route.ts",
        kind: "route_call",
        confidence: "inferred",
        symbols: ["/api/checkout"],
      },
      {
        id: "e2",
        source: "file:app/api/checkout/route.ts",
        target: "file:lib/billing.ts",
        kind: "import",
        confidence: "deterministic",
        symbols: ["createCheckoutSession"],
      },
      {
        id: "e3",
        source: "file:app/api/checkout/route.ts",
        target: "file:lib/auth.ts",
        kind: "import",
        confidence: "deterministic",
        symbols: ["requireSession"],
      },
      {
        id: "e4",
        source: "file:lib/billing.ts",
        target: "table:subscriptions",
        kind: "db_query",
        confidence: "deterministic",
        symbols: ["subscriptions"],
      },
      {
        id: "e5",
        source: "file:lib/billing.ts",
        target: "sdk:stripe",
        kind: "sdk_call",
        confidence: "deterministic",
        symbols: ["stripe"],
      },
    ],
  };
}

describe("Blast-radius BFS and PR architecture diff", () => {
  it("computes upstream callers and downstream data/SDK touchpoints with exact hop distances", () => {
    const ir = makeCheckoutIR();
    const result = computeBlastRadius(ir, {
      changedNodeIds: ["file:lib/billing.ts"],
      maxUpstreamHops: 3,
      maxDownstreamHops: 1,
    });

    expect(result.changedNodeIds).toEqual(["file:lib/billing.ts"]);
    expect(result.impactedApiRoutes).toEqual(["file:app/api/checkout/route.ts"]);
    expect(result.impactedRoutes).toEqual(["file:app/checkout/page.tsx"]);
    expect(result.impactedTables).toEqual(["table:subscriptions"]);
    expect(result.impactedExternals).toEqual(["sdk:stripe"]);
    expect(result.impactByNodeId["file:app/api/checkout/route.ts"]).toEqual({
      direction: "upstream",
      hops: 1,
    });
    expect(result.impactByNodeId["file:app/checkout/page.tsx"]).toEqual({
      direction: "upstream",
      hops: 2,
    });
    expect(result.riskLevel).toBe("high");
  });

  it("detects newly introduced cycles and cross-domain edges in a PR diff", () => {
    const baseIr = makeCheckoutIR();
    const headIr = makeCheckoutIR();
    headIr.repo.commitSha = "4444444444444444444444444444444444444444";
    headIr.edges.push(
      {
        id: "e6",
        source: "file:lib/auth.ts",
        target: "file:lib/billing.ts",
        kind: "import",
        confidence: "deterministic",
        symbols: ["createCheckoutSession"],
      },
      {
        id: "e7",
        source: "file:lib/billing.ts",
        target: "file:lib/auth.ts",
        kind: "import",
        confidence: "deterministic",
        symbols: ["requireSession"],
      },
    );

    const diff = computePrArchitectureDiff(baseIr, headIr, ["lib/auth.ts", "lib/billing.ts"]);

    expect(diff.introducedCycles).toEqual([["file:lib/auth.ts", "file:lib/billing.ts"]]);
    expect(diff.newCrossDomainEdges.length).toBeGreaterThanOrEqual(2);
    expect(diff.blastRadius.riskLevel).toBe("high");
    expect(diff.shouldComment).toBe(true);
  });
});
