import { describe, expect, it } from "vitest";
import {
  GRAPH_IR_SCHEMA_VERSION,
  type GraphIR,
  computeHealthGrade,
  extractServerEnvKeys,
  isPublicOrBundlerEnvKey,
  scoreRepoHealth,
} from "../src/index.js";

const FORBIDDEN_JARGON_RE =
  /\b(Oxc|AST|Semantic zoom|L0|L1|L2|L3|Tarjan|SCC|GraphIR|super-edge|gravity sink|Demoted Utilities)\b/i;

function makeCleanGraph(): GraphIR {
  return {
    schemaVersion: GRAPH_IR_SCHEMA_VERSION,
    repo: {
      owner: "acme",
      name: "clean-app",
      commitSha: "1111111111111111111111111111111111111111",
    },
    generatedAt: "2026-12-07T00:00:00.000Z",
    analyzerVersion: "0.1.0",
    redacted: false,
    stats: { totalFiles: 6, totalNodes: 8, totalEdges: 5, truncated: false },
    domains: [
      { id: "domain:checkout", label: "Checkout", lane: "ui", nodeCount: 1 },
      { id: "domain:billing", label: "Billing", lane: "api", nodeCount: 2 },
      { id: "domain:shared", label: "Shared", lane: "domain", nodeCount: 1 },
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
        exportedSymbols: ["createCheckout"],
        summary: "Env keys: STRIPE_API_KEY",
      },
      {
        id: "file:lib/utils.ts",
        label: "utils.ts",
        kind: "utility",
        lane: "domain",
        filePath: "lib/utils.ts",
        domainId: "domain:shared",
        isUtility: true,
        exportedSymbols: ["cn"],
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
      {
        id: "sdk:anthropic",
        label: "Anthropic",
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
        source: "file:app/checkout/page.tsx",
        target: "file:app/actions/billing.ts",
        kind: "server_action_call",
        confidence: "deterministic",
        symbols: ["startCheckout"],
      },
      {
        id: "e3",
        source: "file:app/checkout/page.tsx",
        target: "file:lib/utils.ts",
        kind: "import",
        confidence: "deterministic",
        symbols: ["cn"],
      },
      {
        id: "e4",
        source: "file:app/api/checkout/route.ts",
        target: "file:lib/billing.ts",
        kind: "import",
        confidence: "deterministic",
        symbols: ["createCheckout"],
      },
      {
        id: "e5",
        source: "file:lib/billing.ts",
        target: "table:subscriptions",
        kind: "db_query",
        confidence: "deterministic",
        symbols: ["subscriptions"],
      },
    ],
  };
}

function makeUnhealthyGraph(): GraphIR {
  return {
    schemaVersion: GRAPH_IR_SCHEMA_VERSION,
    repo: {
      owner: "acme",
      name: "messy-app",
      commitSha: "2222222222222222222222222222222222222222",
    },
    generatedAt: "2026-12-07T00:00:00.000Z",
    analyzerVersion: "0.1.0",
    redacted: false,
    stats: { totalFiles: 12, totalNodes: 15, totalEdges: 16, truncated: false },
    domains: [
      { id: "domain:checkout", label: "Checkout", lane: "ui", nodeCount: 2 },
      { id: "domain:billing", label: "Billing", lane: "api", nodeCount: 4 },
      { id: "domain:invoices", label: "Invoices", lane: "domain", nodeCount: 3 },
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
        exportedSymbols: ["upgradePlan"],
      },
      {
        id: "file:lib/billing.ts",
        label: "billing.ts",
        kind: "service",
        lane: "domain",
        filePath: "lib/billing.ts",
        domainId: "domain:billing",
        exportedSymbols: ["createCheckout", "syncSubscription"],
        summary: "Env keys: STRIPE_API_KEY",
      },
      {
        id: "file:lib/invoicing.ts",
        label: "invoicing.ts",
        kind: "service",
        lane: "domain",
        filePath: "lib/invoicing.ts",
        domainId: "domain:invoices",
        exportedSymbols: ["generateInvoice"],
      },
      {
        id: "file:lib/billing-tax.ts",
        label: "billing-tax.ts",
        kind: "service",
        lane: "domain",
        filePath: "lib/billing-tax.ts",
        domainId: "domain:billing",
        exportedSymbols: ["computeTax"],
      },
      {
        id: "file:lib/invoice-pdf.ts",
        label: "invoice-pdf.ts",
        kind: "service",
        lane: "domain",
        filePath: "lib/invoice-pdf.ts",
        domainId: "domain:invoices",
        exportedSymbols: ["renderInvoicePdf"],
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
        id: "sdk:aws-bedrock",
        label: "AWS Bedrock",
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
      // Client-to-server boundary leak!
      {
        id: "e-leak",
        source: "file:app/checkout/page.tsx",
        target: "file:lib/billing.ts",
        kind: "import",
        confidence: "deterministic",
        symbols: ["createCheckout"],
        line: 4,
      },
      // Legitimate callers of lib/billing.ts (creating high blast radius)
      {
        id: "e-api",
        source: "file:app/api/checkout/route.ts",
        target: "file:lib/billing.ts",
        kind: "import",
        confidence: "deterministic",
        symbols: ["createCheckout"],
        line: 2,
      },
      {
        id: "e-action",
        source: "file:app/actions/billing.ts",
        target: "file:lib/billing.ts",
        kind: "import",
        confidence: "deterministic",
        symbols: ["syncSubscription"],
        line: 3,
      },
      {
        id: "e-dash",
        source: "file:app/dashboard/page.tsx",
        target: "file:app/actions/billing.ts",
        kind: "server_action_call",
        confidence: "deterministic",
        symbols: ["upgradePlan"],
        line: 5,
      },
      // DB queries from lib/billing.ts
      {
        id: "e-db1",
        source: "file:lib/billing.ts",
        target: "table:subscriptions",
        kind: "db_query",
        confidence: "deterministic",
        symbols: ["subscription.create"],
      },
      {
        id: "e-db2",
        source: "file:lib/billing.ts",
        target: "table:invoices",
        kind: "db_query",
        confidence: "deterministic",
        symbols: ["invoices"],
      },
      {
        id: "e-stripe",
        source: "file:lib/billing.ts",
        target: "sdk:stripe",
        kind: "sdk_call",
        confidence: "deterministic",
        symbols: ["Stripe"],
      },
      // Circular dependency within billing
      {
        id: "e-cyc-ab",
        source: "file:lib/cycle-a.ts",
        target: "file:lib/cycle-b.ts",
        kind: "import",
        confidence: "deterministic",
        symbols: ["stepB"],
        line: 1,
      },
      {
        id: "e-cyc-ba",
        source: "file:lib/cycle-b.ts",
        target: "file:lib/cycle-a.ts",
        kind: "import",
        confidence: "deterministic",
        symbols: ["stepA"],
        line: 1,
      },
      // Non-cycle two-way cross-domain tangle between billing and invoices
      {
        id: "e-tangle-1",
        source: "file:lib/billing-tax.ts",
        target: "file:lib/invoice-pdf.ts",
        kind: "import",
        confidence: "deterministic",
        symbols: ["renderInvoicePdf"],
        line: 2,
      },
      {
        id: "e-tangle-2",
        source: "file:lib/invoicing.ts",
        target: "file:lib/billing.ts",
        kind: "import",
        confidence: "deterministic",
        symbols: ["createCheckout"],
        line: 3,
      },
      // AI SDK calls
      {
        id: "e-ai1",
        source: "file:lib/invoicing.ts",
        target: "sdk:openai",
        kind: "sdk_call",
        confidence: "deterministic",
        symbols: ["OpenAI"],
      },
      {
        id: "e-ai2",
        source: "file:lib/invoicing.ts",
        target: "sdk:aws-bedrock",
        kind: "sdk_call",
        confidence: "deterministic",
        symbols: ["BedrockRuntimeClient"],
      },
    ],
  };
}

describe("scoreRepoHealth", () => {
  it("maps exact score thresholds to grades A+, A, B, C, D, F", () => {
    expect(computeHealthGrade(100)).toBe("A+");
    expect(computeHealthGrade(95)).toBe("A+");
    expect(computeHealthGrade(94)).toBe("A");
    expect(computeHealthGrade(88)).toBe("A");
    expect(computeHealthGrade(87)).toBe("B");
    expect(computeHealthGrade(75)).toBe("B");
    expect(computeHealthGrade(74)).toBe("C");
    expect(computeHealthGrade(60)).toBe("C");
    expect(computeHealthGrade(59)).toBe("D");
    expect(computeHealthGrade(45)).toBe("D");
    expect(computeHealthGrade(44)).toBe("F");
    expect(computeHealthGrade(0)).toBe("F");
  });

  it("scores a clean architecture as 100 (A+) with zero false positives for Server Actions and route calls", () => {
    const clean = makeCleanGraph();
    const health = scoreRepoHealth(clean);

    expect(health.score).toBe(100);
    expect(health.grade).toBe("A+");
    expect(health.issues).toEqual([]);
    expect(health.metrics).toEqual({
      clientToServerLeaks: 0,
      circularDeps: 0,
      highBlastRadiusFiles: 0,
      crossDomainEdges: 2,
      totalFiles: 6,
      totalRoutes: 3,
      totalTables: 1,
      aiSdksDetected: ["Anthropic"],
    });
    expect(health.summary).not.toMatch(FORBIDDEN_JARGON_RE);
  });

  it("detects boundary leaks, circular deps, high blast radius files, cross-domain tangles, and AI SDKs deterministically", () => {
    const graph = makeUnhealthyGraph();
    const runA = scoreRepoHealth(graph);
    const runB = scoreRepoHealth(graph);

    expect(runA).toEqual(runB);
    expect(runA.metrics).toEqual({
      clientToServerLeaks: 1,
      circularDeps: 1,
      highBlastRadiusFiles: 1,
      crossDomainEdges: 6,
      totalFiles: 12,
      totalRoutes: 4,
      totalTables: 2,
      aiSdksDetected: ["AWS Bedrock", "OpenAI"],
    });

    // Critical boundary leak is prioritized first
    expect(runA.issues[0]).toMatchObject({
      severity: "critical",
      category: "boundary_leak",
      affectedFiles: ["app/checkout/page.tsx", "lib/billing.ts"],
      pointsDeducted: 15,
    });

    const categories = runA.issues.map((i) => i.category);
    expect(categories).toEqual([
      "boundary_leak",
      "circular_dep",
      "high_blast_radius",
      "cross_domain_tangle",
    ]);

    // Total deductions match 100 - score exactly
    const deducted = runA.issues.reduce((sum, i) => sum + i.pointsDeducted, 0);
    expect(runA.score).toBe(100 - deducted);
    expect(runA.grade).toBe("C");

    // Plain English everywhere: zero compiler/graph jargon
    const serialized = JSON.stringify(runA);
    expect(serialized).not.toMatch(FORBIDDEN_JARGON_RE);
  });

  it("excludes NODE_ENV and standard bundler/public env keys from client boundary leaks while flagging real server secrets", () => {
    const publicKeys = [
      "NODE_ENV",
      "NEXT_RUNTIME",
      "VERCEL_ENV",
      "VERCEL_URL",
      "NEXT_PUBLIC_APP_URL",
      "PUBLIC_SITE_URL",
      "VITE_API_BASE",
      "REACT_APP_STAGE",
      "EXPO_PUBLIC_URL",
      "NUXT_PUBLIC_API",
      "BROWSER",
      "MODE",
      "DEV",
      "PROD",
      "SSR",
      "BASE_URL",
    ];
    for (const key of publicKeys) {
      expect(isPublicOrBundlerEnvKey(key)).toBe(true);
    }

    const secretKeys = ["DATABASE_URL", "STRIPE_SECRET_KEY", "OPENAI_API_KEY", "AUTH_SECRET"];
    for (const key of secretKeys) {
      expect(isPublicOrBundlerEnvKey(key)).toBe(false);
    }

    const clean = makeCleanGraph();
    // Simulate real-world Next.js helper & client files reading NODE_ENV and public env keys
    const clientPage = clean.nodes.find((n) => n.id === "file:app/checkout/page.tsx");
    const utilsNode = clean.nodes.find((n) => n.id === "file:lib/utils.ts");
    if (clientPage) {
      clientPage.summary = `Env keys: ${publicKeys.join(", ")}`;
    }
    if (utilsNode) {
      utilsNode.summary = `Env keys: ${publicKeys.join(", ")}`;
    }

    expect(extractServerEnvKeys(utilsNode)).toEqual([]);
    const cleanHealth = scoreRepoHealth(clean);
    expect(cleanHealth.metrics.clientToServerLeaks).toBe(0);
    expect(cleanHealth.score).toBe(100);
    expect(cleanHealth.grade).toBe("A+");

    // Now simulate a helper reading actual server secrets alongside NODE_ENV
    for (const secretKey of secretKeys) {
      const leaky = makeCleanGraph();
      const leakyHelper = leaky.nodes.find((n) => n.id === "file:lib/utils.ts");
      if (leakyHelper) {
        leakyHelper.summary = `Env keys: NODE_ENV, NEXT_PUBLIC_APP_URL, ${secretKey}`;
      }
      expect(extractServerEnvKeys(leakyHelper)).toEqual([secretKey]);

      const leakyHealth = scoreRepoHealth(leaky);
      expect(leakyHealth.metrics.clientToServerLeaks).toBe(1);
      expect(leakyHealth.issues[0]).toMatchObject({
        severity: "critical",
        category: "boundary_leak",
        affectedFiles: ["app/checkout/page.tsx", "lib/utils.ts"],
      });
      expect(leakyHealth.issues[0]?.summary).toContain(secretKey);
      expect(leakyHealth.issues[0]?.summary).not.toContain("NODE_ENV");
    }
  });
});
