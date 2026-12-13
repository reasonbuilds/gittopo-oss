import { describe, expect, it } from "vitest";
import {
  GITTOPO_CLI_COMMAND,
  GRAPH_IR_SCHEMA_VERSION,
  type GraphIR,
  type GraphNode,
  generateCompactAgentContext,
  generateFixPrompts,
  scoreRepoHealth,
} from "../src/index.js";

const FORBIDDEN_JARGON_RE =
  /\b(Oxc|AST|Semantic zoom|L0|L1|L2|L3|Tarjan|SCC|GraphIR|super-edge|gravity sink|Demoted Utilities)\b/i;

function makeSampleGraph(): GraphIR {
  return {
    schemaVersion: GRAPH_IR_SCHEMA_VERSION,
    repo: { owner: "acme", name: "saas-demo", commitSha: "abcdef1234567890" },
    generatedAt: "2026-12-07T00:00:00.000Z",
    analyzerVersion: "0.1.0",
    redacted: false,
    stats: { totalFiles: 10, totalNodes: 13, totalEdges: 11, truncated: false },
    domains: [
      { id: "domain:checkout", label: "Checkout", lane: "ui", nodeCount: 1 },
      { id: "domain:billing", label: "Billing", lane: "api", nodeCount: 4 },
      { id: "domain:invoices", label: "Invoices", lane: "domain", nodeCount: 2 },
      { id: "domain:dashboard", label: "Dashboard", lane: "ui", nodeCount: 1 },
    ],
    nodes: [
      {
        id: "file:app/checkout/page.tsx",
        label: "checkout/page.tsx",
        kind: "route",
        lane: "ui",
        filePath: "app/checkout/page.tsx",
        domainId: "domain:checkout",
        directive: "use_client",
        exportedSymbols: ["default"],
      },
      {
        id: "file:app/dashboard/page.tsx",
        label: "dashboard/page.tsx",
        kind: "route",
        lane: "ui",
        filePath: "app/dashboard/page.tsx",
        domainId: "domain:dashboard",
        exportedSymbols: ["default"],
      },
      {
        id: "file:app/api/checkout/route.ts",
        label: "api/checkout/route.ts",
        kind: "api_route",
        lane: "api",
        filePath: "app/api/checkout/route.ts",
        domainId: "domain:billing",
        exportedSymbols: ["GET", "POST"],
        httpMethods: ["GET", "POST"],
      },
      {
        id: "file:app/actions/billing.ts",
        label: "billing.ts",
        kind: "server_action",
        lane: "api",
        filePath: "app/actions/billing.ts",
        domainId: "domain:billing",
        directive: "use_server",
        exportedSymbols: ["startCheckout"],
      },
      {
        id: "file:lib/billing.ts",
        label: "billing.ts",
        kind: "service",
        lane: "domain",
        filePath: "lib/billing.ts",
        domainId: "domain:billing",
        exportedSymbols: ["createCheckout", "syncPlan"],
        summary: "Env keys: STRIPE_API_KEY",
      },
      {
        id: "file:lib/cycle-a.ts",
        label: "cycle-a.ts",
        kind: "service",
        lane: "domain",
        filePath: "lib/cycle-a.ts",
        domainId: "domain:billing",
        exportedSymbols: ["stepA"],
      },
      {
        id: "file:lib/cycle-b.ts",
        label: "cycle-b.ts",
        kind: "service",
        lane: "domain",
        filePath: "lib/cycle-b.ts",
        domainId: "domain:invoices",
        exportedSymbols: ["stepB"],
      },
      {
        id: "table:subscriptions",
        label: "subscriptions",
        kind: "db_table",
        lane: "data",
        exportedSymbols: [],
      },
      {
        id: "table:invoices",
        label: "invoices",
        kind: "db_table",
        lane: "data",
        exportedSymbols: [],
      },
      {
        id: "sdk:openai",
        label: "OpenAI",
        kind: "external_sdk",
        lane: "external",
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
        target: "file:lib/billing.ts",
        kind: "import",
        confidence: "deterministic",
        symbols: ["createCheckout"],
        line: 4,
      },
      {
        id: "e2",
        source: "file:app/api/checkout/route.ts",
        target: "file:lib/billing.ts",
        kind: "import",
        confidence: "deterministic",
        symbols: ["createCheckout"],
        line: 2,
      },
      {
        id: "e3",
        source: "file:app/actions/billing.ts",
        target: "file:lib/billing.ts",
        kind: "import",
        confidence: "deterministic",
        symbols: ["syncPlan"],
        line: 3,
      },
      {
        id: "e4",
        source: "file:app/dashboard/page.tsx",
        target: "file:app/actions/billing.ts",
        kind: "server_action_call",
        confidence: "deterministic",
        symbols: ["startCheckout"],
        line: 6,
      },
      {
        id: "e5",
        source: "file:lib/billing.ts",
        target: "table:subscriptions",
        kind: "db_query",
        confidence: "deterministic",
        symbols: ["subscriptions"],
      },
      {
        id: "e6",
        source: "file:lib/billing.ts",
        target: "table:invoices",
        kind: "db_query",
        confidence: "deterministic",
        symbols: ["invoices"],
      },
      {
        id: "e7",
        source: "file:lib/billing.ts",
        target: "sdk:stripe",
        kind: "sdk_call",
        confidence: "deterministic",
        symbols: ["Stripe"],
      },
      {
        id: "e8",
        source: "file:lib/cycle-a.ts",
        target: "file:lib/cycle-b.ts",
        kind: "import",
        confidence: "deterministic",
        symbols: ["stepB"],
        line: 1,
      },
      {
        id: "e9",
        source: "file:lib/cycle-b.ts",
        target: "file:lib/cycle-a.ts",
        kind: "import",
        confidence: "deterministic",
        symbols: ["stepA"],
        line: 1,
      },
      {
        id: "e10",
        source: "file:lib/cycle-b.ts",
        target: "sdk:openai",
        kind: "sdk_call",
        confidence: "deterministic",
        symbols: ["OpenAI"],
      },
    ],
  };
}

describe("generateFixPrompts and generateCompactAgentContext", () => {
  it("asks for verification before a repair when only a likely query points to a leak", () => {
    const graph = makeSampleGraph();
    graph.edges = graph.edges.filter(
      (edge) => edge.kind !== "db_query" && edge.kind !== "sdk_call",
    );
    graph.edges.push({
      id: "likely-query",
      source: "file:lib/billing.ts",
      target: "table:invoices",
      kind: "db_query",
      confidence: "inferred",
      symbols: ["invoice.count"],
    });
    const prompt = generateFixPrompts(graph).find((p) => p.category === "boundary_leak");
    expect(prompt?.title).toMatch(/check|verify/i);
    expect(prompt?.estimatedImpact).not.toMatch(/removes 1 client-to-server leak/i);
    expect(prompt?.prompt).toMatch(/invoices.*likely, not proven/i);
    expect(prompt?.prompt).toMatch(/if .*confirm/i);
    expect(prompt?.prompt).not.toMatch(
      /Fix the client-to-server boundary leak|is server code|holds server code|pulls that server code|does not run the build/,
    );

    const context = generateCompactAgentContext(graph);
    expect(
      context.split("\n").find((line) => /server-only modules.*lib\/billing\.ts/i.test(line)),
    ).toMatch(/likely, not proven/i);
    expect(context.split("\n").find((line) => line.includes(" -> `lib/billing.ts`"))).toMatch(
      /invoices.*likely, not proven/i,
    );
    expect(context).not.toContain("Active boundary leaks to fix:");
  });

  it("states what is proven when the same import also has a likely query", () => {
    const graph = makeSampleGraph();
    const likely = graph.edges.find((edge) => edge.target === "table:invoices");
    if (!likely) throw new Error("Missing invoices query");
    likely.confidence = "inferred";
    const prompt = generateFixPrompts(graph).find((p) => p.category === "boundary_leak");
    expect(prompt?.estimatedImpact).toMatch(/Removes 1 client-to-server leak/);
    expect(prompt?.prompt).toMatch(/queries subscriptions/);
    expect(prompt?.prompt).toMatch(/invoices.*likely, not proven/i);
    const context = generateCompactAgentContext(graph);
    expect(context.split("\n").find((line) => line.includes(" -> `lib/billing.ts`"))).toMatch(
      /invoices.*likely, not proven/i,
    );
  });

  it("qualifies a likely table next to its name wherever a high-impact module lists its tables", () => {
    const graph = makeSampleGraph();
    const query = graph.edges.find((edge) => edge.target === "table:invoices");
    if (!query) throw new Error("Missing invoices query");
    query.confidence = "inferred";
    const hotspot = generateFixPrompts(graph).find((p) => p.category === "high_blast_radius");
    const tablesLine = hotspot?.prompt.split("\n").find((line) => line.includes("Database tables"));
    expect(tablesLine).toContain("`invoices` (Likely database query, not proven)");
    expect(tablesLine).not.toMatch(/`subscriptions` \(.*likely/i);
    const context = generateCompactAgentContext(graph);
    expect(context.split("\n").find((line) => line.includes("Test affected callers"))).toMatch(
      /invoices \(Likely database query, not proven\)/,
    );
  });

  it("does not present another file's likely use as a proven caller when repairing a proven leak", () => {
    const graph = makeSampleGraph();
    const query = graph.edges.find((edge) => edge.target === "table:invoices");
    if (!query) throw new Error("Missing invoices query");
    query.confidence = "inferred";
    graph.edges.push({
      ...query,
      id: "direct",
      source: "file:app/checkout/page.tsx",
      confidence: "deterministic",
      symbols: ["invoice.count"],
    });
    const prompt = generateFixPrompts(graph).find((p) => p.issueId.endsWith("->invoices"));
    const warning = prompt?.prompt.split("\n").find((line) => line.includes("lib/billing.ts"));
    expect(warning).toMatch(/likely, not proven/i);
    expect(warning).not.toContain("is also used by");
  });

  it("keeps the proven table import distinct from an unproven query to the same table", () => {
    const graph = makeSampleGraph();
    const source = "file:app/checkout/page.tsx";
    const target = "table:invoices";
    graph.edges.push(
      {
        id: "likely",
        source,
        target,
        kind: "db_query",
        confidence: "inferred",
        symbols: ["invoice.count"],
      },
      {
        id: "table-import",
        source,
        target,
        kind: "import",
        confidence: "deterministic",
        symbols: ["invoices"],
      },
    );
    const prompt = generateFixPrompts(graph).find((p) => p.issueId.endsWith("->invoices"));
    expect(prompt?.title).not.toContain("Remove database call");
    expect(prompt?.prompt).toMatch(/invoices.*likely, not proven/i);
    expect(prompt?.prompt).not.toContain("puts that database call");
    expect(prompt?.estimatedImpact).toMatch(/Removes 1 client-to-server leak/);
  });

  it("qualifies the query itself in a repair that lists several kinds of cross-feature links", () => {
    const graph = makeSampleGraph();
    const source = "file:app/checkout/page.tsx";
    const target = "file:lib/cycle-a.ts";
    const other = "file:lib/billing.ts";
    graph.edges = [
      { id: "likely", source, target, kind: "db_query", confidence: "inferred", symbols: [] },
      {
        id: "one",
        source: target,
        target: source,
        kind: "route_call",
        confidence: "inferred",
        symbols: [],
      },
      {
        id: "two",
        source,
        target: other,
        kind: "import",
        confidence: "deterministic",
        symbols: [],
      },
      {
        id: "three",
        source: other,
        target: source,
        kind: "route_call",
        confidence: "inferred",
        symbols: [],
      },
    ];
    const prompt = generateFixPrompts(graph).find((p) => p.category === "cross_domain_tangle");
    expect(prompt?.prompt.split("\n").find((line) => line.includes("queries"))).toMatch(
      /likely queries .*not proven/i,
    );
  });

  it("generates concrete, prioritized Claude Code, Codex, and MCP agent prompts citing exact files, symbols, and impact", () => {
    const graph = makeSampleGraph();
    const health = scoreRepoHealth(graph);
    const prompts = generateFixPrompts(graph, health);

    expect(prompts.length).toBe(health.issues.length);
    expect(prompts[0]).toMatchObject({
      category: "boundary_leak",
      severity: "critical",
      affectedFiles: ["app/checkout/page.tsx", "lib/billing.ts"],
    });
    expect(prompts[0]?.prompt).toContain("app/checkout/page.tsx");
    expect(prompts[0]?.prompt).toContain("lib/billing.ts");
    expect(prompts[0]?.prompt).toContain("createCheckout");
    expect(prompts[0]?.prompt).toContain("app/api/checkout/route.ts");
    expect(prompts[0]?.prompt).toContain("import type");

    expect(prompts[0]?.estimatedImpact).toBe(
      'Removes 1 client-to-server leak · keeps server code out of "use client" files',
    );

    const cyclePrompt = prompts.find((p) => p.category === "circular_dep");
    expect(cyclePrompt?.estimatedImpact).toBe("Breaks a 2-file circular import");
    expect(cyclePrompt?.prompt).toContain("lib/cycle-a.ts");
    expect(cyclePrompt?.prompt).toContain("lib/cycle-b.ts");
    expect(cyclePrompt?.prompt).toContain("stepB");
    expect(cyclePrompt?.prompt).toContain("stepA");

    const blastPrompt = prompts.find((p) => p.category === "high_blast_radius");
    expect(blastPrompt?.estimatedImpact).toMatch(/^Isolates \d+ connected files?$/);
    expect(blastPrompt?.prompt).toContain("lib/billing.ts");
    expect(blastPrompt?.prompt).toContain("subscriptions");
    expect(blastPrompt?.prompt).toContain("Stripe");

    // Deterministic output, zero compiler jargon, and zero gamified health-points copy
    expect(generateFixPrompts(graph)).toEqual(prompts);
    const serializedPrompts = JSON.stringify(prompts);
    expect(serializedPrompts).not.toMatch(FORBIDDEN_JARGON_RE);
    expect(serializedPrompts).not.toMatch(/health pts|spaghetti|Rescue Pack|PR Guardrail|cursor/i);
  });

  it("generates a compact (<120 lines), deterministic CLAUDE.md guard block with required footer", () => {
    const graph = makeSampleGraph();
    const ctxA = generateCompactAgentContext(graph);
    const ctxB = generateCompactAgentContext(graph);

    expect(ctxA).toBe(ctxB);
    const lines = ctxA.split("\n");
    expect(lines.length).toBeLessThan(120);
    expect(lines[lines.length - 1]).toBe(
      `<!-- Generated by gittopo.com | ${GITTOPO_CLI_COMMAND} context -->`,
    );

    expect(ctxA).toContain("acme/saas-demo");
    expect(ctxA).toContain("app/checkout/page.tsx");
    expect(ctxA).toContain("app/api/checkout/route.ts (GET, POST)");
    expect(ctxA).toContain("lib/billing.ts");
    expect(ctxA).toContain('"use client"');
    expect(ctxA).toContain("subscriptions");
    expect(ctxA).toContain("OpenAI");
    expect(ctxA).not.toMatch(FORBIDDEN_JARGON_RE);
    expect(ctxA).not.toMatch(/cursor/i);
  });

  it("stays strictly under 120 lines even for a large 120-file graph with many routes, tables, and leaks", () => {
    const nodes: GraphNode[] = [];
    const edges: GraphIR["edges"] = [];

    for (let i = 0; i < 40; i++) {
      nodes.push({
        id: `file:app/route-${i}/page.tsx`,
        label: `route-${i}/page.tsx`,
        kind: "route",
        lane: "ui",
        filePath: `app/route-${i}/page.tsx`,
        domainId: `domain:feat-${i % 10}`,
        directive: "use_client",
        exportedSymbols: ["default"],
      });
      nodes.push({
        id: `file:app/api/route-${i}/route.ts`,
        label: `api/route-${i}/route.ts`,
        kind: "api_route",
        lane: "api",
        filePath: `app/api/route-${i}/route.ts`,
        domainId: `domain:feat-${i % 10}`,
        exportedSymbols: ["GET"],
        httpMethods: ["GET"],
      });
      nodes.push({
        id: `table:table_${i}`,
        label: `table_${i}`,
        kind: "db_table",
        lane: "data",
        exportedSymbols: [],
      });
      edges.push({
        id: `leak-${i}`,
        source: `file:app/route-${i}/page.tsx`,
        target: `file:app/api/route-${i}/route.ts`,
        kind: "import",
        confidence: "deterministic",
        symbols: ["GET"],
      });
    }

    const hugeGraph: GraphIR = {
      schemaVersion: GRAPH_IR_SCHEMA_VERSION,
      repo: { owner: "acme", name: "huge-monorepo", commitSha: "9999999999999999" },
      generatedAt: "2026-12-07T00:00:00.000Z",
      analyzerVersion: "0.1.0",
      redacted: false,
      stats: {
        totalFiles: 120,
        totalNodes: nodes.length,
        totalEdges: edges.length,
        truncated: false,
      },
      domains: Array.from({ length: 10 }, (_, idx) => ({
        id: `domain:feat-${idx}`,
        label: `Feat ${idx}`,
        lane: "domain" as const,
        nodeCount: 8,
      })),
      nodes,
      edges,
    };

    const ctx = generateCompactAgentContext(hugeGraph);
    const lines = ctx.split("\n");
    expect(lines.length).toBeLessThan(120);
    expect(lines[lines.length - 1]).toBe(
      `<!-- Generated by gittopo.com | ${GITTOPO_CLI_COMMAND} context -->`,
    );
  });
});
