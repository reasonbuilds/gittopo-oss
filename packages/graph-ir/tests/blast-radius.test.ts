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
  it("rates complete sensitive names high, not words that start the same way", () => {
    const ir = makeCheckoutIR();
    const risk = (filePath: string) => {
      ir.nodes = [
        {
          id: "file",
          filePath,
          kind: "service",
          lane: "domain",
          label: filePath,
          exportedSymbols: [],
        },
      ];
      return computeBlastRadius(ir, { changedNodeIds: ["file"] }).riskLevel;
    };
    for (const path of [
      "auth/login.ts",
      "src/billing/page.tsx",
      "src/payment.ts",
      "src/PAYMENTS.ts",
      "middleware.ts",
      "proxy.ts",
      "stripe.ts",
      "security.ts",
      "rbac.ts",
      "session.ts",
      "auth.config.ts",
      "auth.test/helpers.ts",
      "auth-helper.ts",
      "auth_utils.ts",
      "stripe-app/route.ts",
      "session-checkout.ts",
      "AuthContext.tsx",
      "authguard.ts",
      "AUTHPROVIDER.ts",
      "rbac-policy.ts",
      "src/authentication/login.ts",
      "src/authorization/policy.ts",
      "src/authn/verify.ts",
      "src/authz/policy.ts",
      "middlewares/cors.ts",
      "sessions/index.ts",
      "lib/sessions.ts",
      "app/sessions-list/page.tsx",
      "lib/sessions.server.ts",
      "src/securityquestions.ts",
      "middlewaresque/cors.ts",
      "authorizationsample/index.ts",
      "lib/sessions-list.ts",
      "authors/stripe-webhook.ts",
    ]) {
      expect(risk(path), path).toBe("high");
    }
    for (const path of [
      "src/components/author-card.tsx",
      "lib/authors.ts",
      "test/proxyquire-helper.ts",
      "lib/stripes.ts",
      "docs/authoring/guide.ts",
      "author.config.ts",
      "lib/authors_utils.ts",
      "AuthorContext.tsx",
      "checkStripeletPolicy.ts",
      "app/agent-session.ts",
      "src\\session-list\\icon.ts",
    ]) {
      expect(risk(path), path).toBe("low");
    }
    for (const [exception, sensitive] of [
      ["author2.ts", "authorize2.ts"],
      ["authors[list].tsx", "authorized[guard].ts"],
      ["authoring(guide).tsx", "authority(access).ts"],
      ["authored-by.ts", "authenticated-user.ts"],
      ["AUTHORSHIP.ts", "AUTHORIZER.ts"],
      ["stripes\\pattern.ts", "stripewebhook\\handler.ts"],
      ["striped-table.tsx", "stripebilling.ts"],
      ["proxyquireHelper.ts", "proxyagent.ts"],
    ] as const) {
      expect(risk(exception), exception).toBe("low");
      expect(risk(sensitive), sensitive).toBe("high");
    }
  });

  it("walks both directions to the end and reports only limits that stop a walk", () => {
    const ir = makeCheckoutIR();
    const paths = ["core.ts", "a.ts", "b.ts", "c.ts", "app/pay/page.tsx"];
    ir.nodes = paths.map((filePath, i) => ({
      id: filePath,
      filePath,
      label: filePath,
      kind: i === 4 ? "route" : "service",
      lane: "domain",
      exportedSymbols: [],
    }));
    ir.edges = paths.flatMap((source, i) => {
      const target = paths[i - 1];
      return target
        ? [{ id: source, source, target, kind: "import", confidence: "deterministic", symbols: [] }]
        : [];
    });
    const page = "app/pay/page.tsx";
    const fromCore = computeBlastRadius(ir, { changedNodeIds: ["core.ts"] });
    expect(fromCore.impactedRoutes).toEqual([page]);
    expect(fromCore.impactByNodeId[page]).toEqual({ direction: "upstream", hops: 4 });
    expect(fromCore.riskLevel).toBe("medium");
    const fromPage = computeBlastRadius(ir, { changedNodeIds: [page] });
    expect(fromPage.impactByNodeId["core.ts"]).toEqual({ direction: "downstream", hops: 4 });

    const cut = computeBlastRadius(ir, { changedNodeIds: ["core.ts"], maxUpstreamHops: 3 });
    expect(cut.impactedRoutes).toEqual([]);
    expect(cut.riskLevel).toBe("low");
    expect(cut.hopLimits).toEqual({ upstream: { maxHops: 3, truncated: true } });
    const exact = computeBlastRadius(ir, { changedNodeIds: [page], maxDownstreamHops: 4 });
    expect(exact.hopLimits).toEqual({ downstream: { maxHops: 4, truncated: false } });
    const zero = computeBlastRadius(ir, { changedNodeIds: ["b.ts"], maxDownstreamHops: 0 });
    expect(zero.hopLimits).toEqual({ downstream: { maxHops: 0, truncated: true } });
    expect(zero.impactedRoutes).toEqual([page]);
    expect(zero.impactByNodeId["a.ts"]).toBeUndefined();
  });

  it("reaches the far end of a 50,000-file chain without using the call stack", () => {
    const ir = makeCheckoutIR();
    ir.nodes = Array.from({ length: 50_000 }, (_, i) => ({
      id: `file:${i}`,
      label: String(i),
      kind: "service",
      lane: "domain",
      exportedSymbols: [],
    }));
    ir.edges = ir.nodes.slice(1).map(({ id }, i) => ({
      id,
      source: id,
      target: `file:${i}`,
      kind: "import",
      confidence: "deterministic",
      symbols: [],
    }));
    const result = computeBlastRadius(ir, { changedNodeIds: ["file:0"] });
    expect(result.impactByNodeId["file:49999"]).toEqual({ direction: "upstream", hops: 49_999 });
    expect(result.subgraphNodeIds).toHaveLength(50_000);
    expect(result.subgraphEdgeIds).toHaveLength(49_999);
  });

  it("does not report a cut when both walks already cover a loop", () => {
    const ir = makeCheckoutIR();
    ir.edges = ["e1", "e2"].map((id, i) => ({
      id,
      source: i ? "file:lib/auth.ts" : "file:lib/billing.ts",
      target: i ? "file:lib/billing.ts" : "file:lib/auth.ts",
      kind: "import",
      confidence: "deterministic",
      symbols: [],
    }));
    const result = computeBlastRadius(ir, {
      changedNodeIds: ["file:lib/auth.ts"],
      maxUpstreamHops: 1,
      maxDownstreamHops: 1,
    });
    expect(result.subgraphEdgeIds).toEqual(["e1", "e2"]);
    expect(result.hopLimits).toEqual({
      upstream: { maxHops: 1, truncated: false },
      downstream: { maxHops: 1, truncated: false },
    });
    const zeroDependencies = () =>
      computeBlastRadius(ir, { changedNodeIds: ["file:lib/auth.ts"], maxDownstreamHops: 0 });
    expect(zeroDependencies().hopLimits?.downstream?.truncated).toBe(false);
    ir.edges.push({
      id: "e3",
      source: "file:lib/billing.ts",
      target: "table:subscriptions",
      kind: "db_query",
      confidence: "deterministic",
      symbols: [],
    });
    expect(zeroDependencies().hopLimits?.downstream?.truncated).toBe(true);
  });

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
