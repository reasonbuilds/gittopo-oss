import { describe, expect, it } from "vitest";
import {
  GRAPH_IR_SCHEMA_VERSION,
  type GraphEdge,
  type GraphIR,
  computeBlastRadius,
  computePrArchitectureDiff,
  describeQueryRisk,
  describeTableQueryEvidence,
  parseGraphIR,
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
  it("keeps a page that reaches the changed file through a helper and rates it medium", () => {
    const ir = makeCheckoutIR();
    ir.nodes = [
      {
        id: "file:core.ts",
        label: "core.ts",
        kind: "service",
        lane: "domain",
        filePath: "core.ts",
        exportedSymbols: ["run"],
      },
      {
        id: "file:shared/wrap.ts",
        label: "wrap.ts",
        kind: "utility",
        lane: "domain",
        filePath: "shared/wrap.ts",
        isUtility: true,
        exportedSymbols: ["wrap"],
      },
      {
        id: "file:app/pay/page.tsx",
        label: "pay/page.tsx",
        kind: "route",
        lane: "ui",
        filePath: "app/pay/page.tsx",
        exportedSymbols: ["default"],
      },
    ];
    ir.edges = [
      {
        id: "wrap->core",
        source: "file:shared/wrap.ts",
        target: "file:core.ts",
        kind: "import",
        confidence: "deterministic",
        symbols: ["run"],
      },
      {
        id: "page->wrap",
        source: "file:app/pay/page.tsx",
        target: "file:shared/wrap.ts",
        kind: "import",
        confidence: "deterministic",
        symbols: ["wrap"],
      },
    ];
    ir.stats = { totalFiles: 3, totalNodes: 3, totalEdges: 2, truncated: false };

    const blast = computeBlastRadius(ir, { changedNodeIds: ["file:core.ts"] });

    expect(blast.subgraphNodeIds).toContain("file:app/pay/page.tsx");
    expect(blast.impactedRoutes).toEqual(["file:app/pay/page.tsx"]);
    expect(blast.riskLevel).toBe("medium");
  });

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

describe("database query evidence in change impact", () => {
  function graph(tables: string[], files: string[], edges: GraphEdge[]): GraphIR {
    return {
      ...makeCheckoutIR(),
      domains: [],
      nodes: [
        ...tables.map((id) => ({
          id,
          kind: "db_table" as const,
          lane: "data" as const,
          label: id,
          exportedSymbols: [],
        })),
        ...files.map((id) => ({
          id,
          kind: "service" as const,
          lane: "domain" as const,
          label: id,
          filePath: id,
          exportedSymbols: [],
        })),
      ],
      edges,
      stats: {
        totalFiles: files.length,
        totalNodes: tables.length + files.length,
        totalEdges: edges.length,
        truncated: false,
      },
    };
  }

  function edge(
    source: string,
    target: string,
    kind: GraphEdge["kind"],
    confidence: GraphEdge["confidence"] = "deterministic",
  ): GraphEdge {
    return { id: `${source}->${target}`, source, target, kind, confidence, symbols: [] };
  }

  it("attributes a table, its related table, and high risk to the likely query that reaches them", () => {
    const ir = graph(
      ["orders", "items"],
      ["read.ts"],
      [edge("read.ts", "orders", "db_query", "inferred"), edge("orders", "items", "fk_relation")],
    );
    const blast = computeBlastRadius(ir, { changedNodeIds: ["read.ts"] });
    expect(blast.impactedTables).toEqual(["items", "orders"]);
    expect(blast.riskLevel).toBe("high");
    expect(blast.tableQueryEvidence).toMatchObject({
      links: [
        { edgeId: "read.ts->orders", sourceId: "read.ts", tableId: "orders", confidence: "likely" },
      ],
      likelyOnlyTableIds: ["items", "orders"],
      riskDependsOnLikelyQueries: true,
      riskNote: expect.stringMatching(/depends on .*likely.*not proven/i),
    });
    expect(describeTableQueryEvidence(blast.tableQueryEvidence, "orders")).toBe(
      "Likely database query, not proven",
    );
    expect(describeTableQueryEvidence(blast.tableQueryEvidence, "items")).toMatch(
      /reached.*likely.*not proven/i,
    );
    expect(computePrArchitectureDiff(ir, ir, ["read.ts"]).blastRadius).toEqual(blast);
  });

  it("keeps both query sources when a longer certain path reaches the same table", () => {
    const edges = [
      edge("read.ts", "orders", "db_query", "inferred"),
      edge("read.ts", "load.ts", "import"),
      edge("load.ts", "orders", "db_query"),
    ];
    const ir = graph(["orders"], ["read.ts", "load.ts"], edges);
    for (const order of [edges, [...edges].reverse()]) {
      ir.edges = order;
      const blast = computeBlastRadius(ir, { changedNodeIds: ["read.ts"] });
      expect(blast.riskLevel).toBe("high");
      expect(blast.tableQueryEvidence).toMatchObject({
        links: [
          {
            edgeId: "load.ts->orders",
            sourceId: "load.ts",
            tableId: "orders",
            confidence: "certain",
          },
          {
            edgeId: "read.ts->orders",
            sourceId: "read.ts",
            tableId: "orders",
            confidence: "likely",
          },
        ],
        likelyOnlyTableIds: [],
        riskDependsOnLikelyQueries: false,
        riskNote: expect.stringMatching(/not proven.*other evidence/i),
      });
      expect(describeTableQueryEvidence(blast.tableQueryEvidence, "orders")).toBe(
        "Includes a likely database query, not proven",
      );
    }
    const shorter = computeBlastRadius(ir, { changedNodeIds: ["read.ts"], maxDownstreamHops: 1 });
    expect(shorter.tableQueryEvidence?.links.map((link) => link.sourceId)).toEqual(["read.ts"]);
    expect(shorter.tableQueryEvidence?.riskDependsOnLikelyQueries).toBe(true);
  });

  it("does not attribute the risk to a likely query when a table itself changed or another table is reached", () => {
    const ir = graph(
      ["orders", "items"],
      ["read.ts", "load.ts"],
      [edge("read.ts", "orders", "db_query", "inferred"), edge("load.ts", "items", "db_query")],
    );
    const upstream = computeBlastRadius(ir, { changedNodeIds: ["orders"] });
    expect(upstream.tableQueryEvidence).toMatchObject({
      links: [{ sourceId: "read.ts", confidence: "likely" }],
      likelyOnlyTableIds: [],
      riskDependsOnLikelyQueries: false,
    });
    expect(describeTableQueryEvidence(upstream.tableQueryEvidence, "orders")).toMatch(/includes/i);
    const separate = computeBlastRadius(ir, { changedNodeIds: ["read.ts", "load.ts"] });
    expect(separate.tableQueryEvidence?.likelyOnlyTableIds).toEqual(["orders"]);
    expect(separate.tableQueryEvidence?.riskDependsOnLikelyQueries).toBe(false);
    expect(describeTableQueryEvidence(separate.tableQueryEvidence, "items")).toBeUndefined();
  });

  it("keeps likely links visible without attributing risk from sensitive code or a new import loop to them", () => {
    const ir = graph(
      ["orders"],
      ["auth.ts", "read.ts", "load.ts"],
      [
        edge("auth.ts", "orders", "db_query", "inferred"),
        edge("read.ts", "orders", "db_query", "inferred"),
        edge("load.ts", "read.ts", "import"),
      ],
    );
    const base = computeBlastRadius(ir, { changedNodeIds: ["auth.ts"] });
    expect(base.riskLevel).toBe("high");
    expect(base.tableQueryEvidence?.likelyOnlyTableIds).toEqual(["orders"]);
    expect(base.tableQueryEvidence?.riskDependsOnLikelyQueries).toBe(false);

    const head = { ...ir, edges: [...ir.edges, edge("read.ts", "load.ts", "import")] };
    expect(
      computeBlastRadius(head, { changedNodeIds: ["read.ts"] }).tableQueryEvidence,
    ).toMatchObject({ riskDependsOnLikelyQueries: true });
    const diff = computePrArchitectureDiff(ir, head, ["read.ts"]);
    expect(diff.introducedCycles).toEqual([["load.ts", "read.ts"]]);
    expect(diff.blastRadius.riskLevel).toBe("high");
    expect(diff.blastRadius.tableQueryEvidence).toMatchObject({
      likelyOnlyTableIds: ["orders"],
      riskDependsOnLikelyQueries: false,
      riskNote: describeQueryRisk("high", false),
    });
  });

  it("keeps earlier blast results unchanged for certain queries, unvisited likely queries, and inferred non-query links", () => {
    const ir = graph(
      ["orders", "items"],
      ["read.ts", "load.ts"],
      [edge("read.ts", "orders", "db_query"), edge("load.ts", "items", "db_query", "inferred")],
    );
    ir.edges.push(edge("read.ts", "load.ts", "route_call", "inferred"));
    const previous = {
      hopLimits: { downstream: { maxHops: 1, truncated: true } },
      changedNodeIds: ["read.ts"],
      impactByNodeId: {
        "read.ts": { direction: "changed", hops: 0 },
        "load.ts": { direction: "downstream", hops: 1 },
        orders: { direction: "downstream", hops: 1 },
      },
      impactedRoutes: [],
      impactedApiRoutes: [],
      impactedTables: ["orders"],
      impactedExternals: [],
      crossedDomains: [],
      subgraphNodeIds: ["load.ts", "orders", "read.ts"],
      subgraphEdgeIds: ["read.ts->load.ts", "read.ts->orders"],
      riskLevel: "high",
    };
    for (const schemaVersion of ["1.0.0", "1.1.0"] as const) {
      const parsed = parseGraphIR({ ...ir, schemaVersion });
      expect(
        computeBlastRadius(parsed, { changedNodeIds: ["read.ts"], maxDownstreamHops: 1 }),
      ).toEqual(previous);
    }
    expect(describeTableQueryEvidence(undefined, "orders")).toBeUndefined();
  });
});

describe("build-time impact through imports of types", () => {
  const file = (filePath: string, kind: "route" | "service" = "service") => ({
    id: `file:${filePath}`,
    label: filePath,
    kind,
    lane: kind === "route" ? ("ui" as const) : ("domain" as const),
    filePath,
    exportedSymbols: [],
  });
  const link = (source: string, target: string, typeOnly = false): GraphEdge => ({
    id: `file:${source}->file:${target}:import`,
    source: `file:${source}`,
    target: `file:${target}`,
    kind: "import",
    confidence: "deterministic",
    symbols: ["x"],
    ...(typeOnly && { typeOnly: true }),
  });
  const typesGraph = (): GraphIR => {
    const ir = makeCheckoutIR();
    ir.domains = [];
    ir.nodes = [
      file("lib/types.ts"),
      file("lib/format.ts"),
      file("lib/order.ts"),
      file("app/a/page.tsx", "route"),
      file("app/b/page.tsx", "route"),
      file("app/c/page.tsx", "route"),
      file("app/d/page.tsx", "route"),
    ];
    ir.edges = [
      link("app/a/page.tsx", "lib/format.ts"),
      link("app/b/page.tsx", "lib/format.ts", true),
      link("app/c/page.tsx", "lib/format.ts", true),
      link("lib/order.ts", "lib/format.ts", true),
      link("app/d/page.tsx", "lib/order.ts"),
      link("lib/order.ts", "lib/types.ts", true),
      link("app/a/page.tsx", "lib/types.ts", true),
    ];
    return ir;
  };

  it("lists the files that import a file that only holds types, without raising the risk level", () => {
    const result = computeBlastRadius(typesGraph(), { changedNodeIds: ["file:lib/types.ts"] });
    expect(result.subgraphNodeIds).toEqual(["file:lib/types.ts"]);
    expect(result.subgraphEdgeIds).toEqual([]);
    expect(result.impactedRoutes).toEqual([]);
    expect(result.riskLevel).toBe("low");
    expect(result.buildTimeImpact).toEqual({
      nodeIds: ["file:app/a/page.tsx", "file:app/d/page.tsx", "file:lib/order.ts"],
      edgeIds: [
        "file:app/a/page.tsx->file:lib/types.ts:import",
        "file:app/d/page.tsx->file:lib/order.ts:import",
        "file:lib/order.ts->file:lib/types.ts:import",
      ],
      impactByNodeId: {
        "file:app/a/page.tsx": { direction: "upstream", hops: 1 },
        "file:lib/order.ts": { direction: "upstream", hops: 1 },
        "file:app/d/page.tsx": { direction: "upstream", hops: 2 },
      },
      note: "3 files depend on the change only through imports of types. This is a build-time impact. The change can break their build, but it does not change what runs, so it does not raise the risk level.",
    });
  });

  it("keeps the risk level and every runtime result of a file whose callers also import its types", () => {
    const ir = typesGraph();
    const runtimeOnly = { ...ir, edges: ir.edges.filter((edge) => edge.typeOnly !== true) };
    const changed = { changedNodeIds: ["file:lib/format.ts"] };
    const { buildTimeImpact, ...runtime } = computeBlastRadius(ir, changed);
    expect(runtime).toEqual(computeBlastRadius(runtimeOnly, changed));
    expect(runtime.impactedRoutes).toEqual(["file:app/a/page.tsx"]);
    expect(runtime.riskLevel).toBe("medium");
    expect(buildTimeImpact?.nodeIds).toEqual([
      "file:app/b/page.tsx",
      "file:app/c/page.tsx",
      "file:app/d/page.tsx",
      "file:lib/order.ts",
    ]);
    expect(computeBlastRadius(runtimeOnly, changed).buildTimeImpact).toBeUndefined();
  });

  it("does not follow an import of types toward the file that defines them", () => {
    const result = computeBlastRadius(typesGraph(), { changedNodeIds: ["file:lib/order.ts"] });
    expect(result.subgraphNodeIds).toEqual(["file:app/d/page.tsx", "file:lib/order.ts"]);
    expect(result.buildTimeImpact).toBeUndefined();
  });

  it("applies the caller step limit to the build-time walk and says when it stopped early", () => {
    const ir = typesGraph();
    const cut = computeBlastRadius(ir, {
      changedNodeIds: ["file:lib/types.ts"],
      maxUpstreamHops: 1,
    });
    expect(cut.buildTimeImpact?.nodeIds).toEqual(["file:app/a/page.tsx", "file:lib/order.ts"]);
    expect(cut.buildTimeImpact?.hopLimit).toEqual({ maxHops: 1, truncated: true });
    const whole = computeBlastRadius(ir, {
      changedNodeIds: ["file:lib/types.ts"],
      maxUpstreamHops: 2,
    });
    expect(whole.buildTimeImpact?.hopLimit).toEqual({ maxHops: 2, truncated: false });
  });

  it("says when the step limit hides every file that depends on the change only through types", () => {
    const ir = typesGraph();
    const note =
      "The step limit stopped the walk before it reached any file that depends on the change only through imports of types.";
    ir.edges.push(link("app/b/page.tsx", "app/d/page.tsx", true));
    const hidden = computeBlastRadius(ir, {
      changedNodeIds: ["file:lib/order.ts"],
      maxUpstreamHops: 1,
    });
    expect(hidden.subgraphNodeIds).toEqual(["file:app/d/page.tsx", "file:lib/order.ts"]);
    expect(hidden.buildTimeImpact).toEqual({
      nodeIds: [],
      edgeIds: [],
      impactByNodeId: {},
      hopLimit: { maxHops: 1, truncated: true },
      note,
    });
    const direct = computeBlastRadius(ir, {
      changedNodeIds: ["file:lib/types.ts"],
      maxUpstreamHops: 0,
    });
    expect(direct.buildTimeImpact).toMatchObject({
      nodeIds: [],
      hopLimit: { maxHops: 0, truncated: true },
      note,
    });
  });

  it("does not report a build-time cut when only run-time callers lie beyond the step limit", () => {
    const result = computeBlastRadius(typesGraph(), {
      changedNodeIds: ["file:lib/order.ts"],
      maxUpstreamHops: 0,
    });
    expect(result.hopLimits).toEqual({ upstream: { maxHops: 0, truncated: true } });
    expect(result.buildTimeImpact).toBeUndefined();
  });
});
