import { describe, expect, it } from "vitest";
import {
  GRAPH_IR_SCHEMA_VERSION,
  type GraphEdge,
  type GraphIR,
  type GraphNode,
  SERVER_CLIENT_RULES,
  computeHealthGrade,
  detectClientToServerLeaks,
  detectUnconfirmedClientToServerLeaks,
  extractServerEnvKeys,
  findServerClientRule,
  generateCompactAgentContext,
  generateFixPrompts,
  isNodeModuleWithoutBrowserBuild,
  isPublicOrBundlerEnvKey,
  isServerClientUse,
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
      crossDomainEdges: 3,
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

  it("sorts public and bundler env keys from private ones, and never treats reading a private setting as a client boundary leak", () => {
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

    // A helper that reads a private setting is not proof of server code: shared config files
    // read such settings in code paths that never run in the browser.
    for (const secretKey of secretKeys) {
      const withSecret = makeCleanGraph();
      const helper = withSecret.nodes.find((n) => n.id === "file:lib/utils.ts");
      if (helper) {
        helper.summary = `Env keys: NODE_ENV, NEXT_PUBLIC_APP_URL, ${secretKey}`;
      }
      expect(extractServerEnvKeys(helper)).toEqual([secretKey]);
      expect(detectClientToServerLeaks(withSecret)).toEqual([]);
      expect(scoreRepoHealth(withSecret).metrics.clientToServerLeaks).toBe(0);
    }
  });

  it("allows CI, Vercel, Playwright, and runtime flags while strictly flagging database, AI, auth, and secret env keys", () => {
    const allowedRuntimeAndCiKeys = [
      "CI",
      "VERCEL",
      "VERCEL_PROJECT_PRODUCTION_URL",
      "VERCEL_BRANCH_URL",
      "VERCEL_GIT_COMMIT_SHA",
      "VERCEL_GIT_COMMIT_REF",
      "VERCEL_REGION",
      "VERCEL_TARGET_ENV",
      "PLAYWRIGHT",
      "TEST",
      "VITEST",
      "JEST_WORKER_ID",
      "GITHUB_ACTIONS",
      "TURBO_HASH",
      "NEXT_PHASE",
      "ANALYZE",
      "PORT",
      "HOST",
      "TZ",
      "DEBUG",
      "LOG_LEVEL",
      "APP_URL",
      "WEBAPP_URL",
      "SITE_URL",
      "BASE_PATH",
      "IS_DEV",
      "IS_PROD",
      "IS_CALCOM",
      "APP_NAME",
    ];
    for (const key of allowedRuntimeAndCiKeys) {
      expect(isPublicOrBundlerEnvKey(key)).toBe(true);
    }

    const strictSecretKeys = [
      "DATABASE_URL",
      "DIRECT_URL",
      "POSTGRES_URL",
      "POSTGRES_PASSWORD",
      "REDIS_URL",
      "STRIPE_SECRET_KEY",
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "SUPABASE_SERVICE_ROLE_KEY",
      "AUTH_SECRET",
      "NEXTAUTH_SECRET",
      "JWT_SECRET",
      "PRIVATE_KEY",
      "WEBHOOK_SIGNING_SECRET",
      "SERVICE_API_TOKEN",
      "DB_ADMIN_PASSWORD",
    ];
    for (const key of strictSecretKeys) {
      expect(isPublicOrBundlerEnvKey(key)).toBe(false);
    }

    const clean = makeCleanGraph();
    const utilsNode = clean.nodes.find((n) => n.id === "file:lib/utils.ts");
    if (utilsNode) {
      utilsNode.summary = `Env keys: ${allowedRuntimeAndCiKeys.join(", ")}`;
    }
    const cleanHealth = scoreRepoHealth(clean);
    expect(cleanHealth.metrics.clientToServerLeaks).toBe(0);
    expect(cleanHealth.score).toBe(100);
  });

  it("deduplicates boundary leak penalties by unique leaked server target module and caps at 35", () => {
    function buildFanInLeakGraph(
      totalFiles: number,
      targetCount: number,
      callersPerTarget: number,
    ): GraphIR {
      const nodes: GraphIR["nodes"] = [
        {
          id: "sdk:postgres",
          label: "PostgreSQL",
          kind: "external_sdk",
          lane: "external",
          exportedSymbols: [],
        },
      ];
      const edges: GraphIR["edges"] = [];
      for (let t = 0; t < targetCount; t += 1) {
        nodes.push({
          id: `file:lib/server-config-${t}.ts`,
          label: `server-config-${t}.ts`,
          kind: "service",
          lane: "domain",
          filePath: `lib/server-config-${t}.ts`,
          domainId: "domain:billing",
          exportedSymbols: ["getSecret"],
          summary: "Env keys: DATABASE_URL, STRIPE_SECRET_KEY",
        });
        edges.push({
          id: `e-pg-${t}`,
          source: `file:lib/server-config-${t}.ts`,
          target: "sdk:postgres",
          kind: "sdk_call",
          confidence: "deterministic",
          symbols: ["Pool"],
        });
        for (let c = 0; c < callersPerTarget; c += 1) {
          const clientId = `file:app/feature-${t}-${c}/page.tsx`;
          nodes.push({
            id: clientId,
            label: `feature-${t}-${c}/page.tsx`,
            kind: "route",
            lane: "ui",
            filePath: `app/feature-${t}-${c}/page.tsx`,
            domainId: `domain:feat-${c}`,
            directive: "use_client",
            exportedSymbols: ["default"],
          });
          edges.push({
            id: `e-leak-${t}-${c}`,
            source: clientId,
            target: `file:lib/server-config-${t}.ts`,
            kind: "import",
            confidence: "deterministic",
            symbols: ["getSecret"],
          });
        }
      }
      return {
        schemaVersion: GRAPH_IR_SCHEMA_VERSION,
        repo: {
          owner: "acme",
          name: "dedup-leaks",
          commitSha: "3333333333333333333333333333333333333333",
        },
        generatedAt: "2026-12-08T00:00:00.000Z",
        analyzerVersion: "0.1.0",
        redacted: false,
        stats: { totalFiles, totalNodes: nodes.length, totalEdges: edges.length, truncated: false },
        domains: [
          { id: "domain:billing", label: "Billing", lane: "domain", nodeCount: targetCount },
        ],
        nodes,
        edges,
      };
    }

    // 14 client files importing 1 leaked server constants/config module in a small repo:
    // metrics reports 14 leak edges truthfully, but deduction charges only 1 unique target (-15), NEVER -40!
    const singleTargetSmall = scoreRepoHealth(buildFanInLeakGraph(200, 1, 14));
    expect(singleTargetSmall.metrics.clientToServerLeaks).toBe(14);
    const singleTargetLeakDed = singleTargetSmall.issues
      .filter((i) => i.category === "boundary_leak")
      .reduce((sum, i) => sum + i.pointsDeducted, 0);
    expect(singleTargetLeakDed).toBe(15);
    expect(singleTargetSmall.score).toBe(
      100 - singleTargetSmall.issues.reduce((s, i) => s + i.pointsDeducted, 0),
    );

    // 14 client files across 2 unique leaked targets in a 9,000-file monorepo:
    // Both unique targets are surfaced and scaled gently (not multiplied by 14 callers)
    const twoTargetsLarge = scoreRepoHealth(buildFanInLeakGraph(9000, 2, 7));
    expect(twoTargetsLarge.metrics.clientToServerLeaks).toBe(14);
    const leakIssuesLarge = twoTargetsLarge.issues.filter((i) => i.category === "boundary_leak");
    const uniqueDeductedTargets = new Set(
      leakIssuesLarge.filter((i) => i.pointsDeducted > 0).map((i) => i.affectedFiles[1]),
    );
    expect(uniqueDeductedTargets.size).toBe(2);
    const twoTargetDed = leakIssuesLarge.reduce((sum, i) => sum + i.pointsDeducted, 0);
    expect(twoTargetDed).toBeGreaterThanOrEqual(12);
    expect(twoTargetDed).toBeLessThanOrEqual(18);

    // Many unique leaked server targets cap at -35
    const manyTargets = scoreRepoHealth(buildFanInLeakGraph(200, 6, 2));
    const manyTargetsDed = manyTargets.issues
      .filter((i) => i.category === "boundary_leak")
      .reduce((sum, i) => sum + i.pointsDeducted, 0);
    expect(manyTargetsDed).toBe(35);
  });

  it("size-normalizes circular dependency deductions while reporting exact cycle counts", () => {
    function buildCycleGraph(totalFiles: number, cycleCount: number): GraphIR {
      const nodes: GraphIR["nodes"] = [];
      const edges: GraphIR["edges"] = [];
      for (let i = 0; i < cycleCount; i += 1) {
        const a = `file:lib/mod-${i}-a.ts`;
        const b = `file:lib/mod-${i}-b.ts`;
        nodes.push(
          {
            id: a,
            label: `mod-${i}-a.ts`,
            kind: "service",
            lane: "domain",
            filePath: `lib/mod-${i}-a.ts`,
            domainId: `domain:mod-${i}`,
            exportedSymbols: ["a"],
          },
          {
            id: b,
            label: `mod-${i}-b.ts`,
            kind: "service",
            lane: "domain",
            filePath: `lib/mod-${i}-b.ts`,
            domainId: `domain:mod-${i}`,
            exportedSymbols: ["b"],
          },
        );
        edges.push(
          {
            id: `e-${i}-1`,
            source: a,
            target: b,
            kind: "import",
            confidence: "deterministic",
            symbols: ["b"],
          },
          {
            id: `e-${i}-2`,
            source: b,
            target: a,
            kind: "import",
            confidence: "deterministic",
            symbols: ["a"],
          },
        );
      }
      return {
        schemaVersion: GRAPH_IR_SCHEMA_VERSION,
        repo: {
          owner: "acme",
          name: "cycle-scale",
          commitSha: "4444444444444444444444444444444444444444",
        },
        generatedAt: "2026-12-08T00:00:00.000Z",
        analyzerVersion: "0.1.0",
        redacted: false,
        stats: { totalFiles, totalNodes: nodes.length, totalEdges: edges.length, truncated: false },
        domains: [],
        nodes,
        edges,
      };
    }

    const cycleDed = (h: ReturnType<typeof scoreRepoHealth>) =>
      h.issues
        .filter((i) => i.category === "circular_dep")
        .reduce((s, i) => s + i.pointsDeducted, 0);

    // Small repo (<= 400 files) keeps sharp sensitivity: 1 cycle = -8, 3 cycles = -20, 5 cycles = -25 cap
    const small1 = scoreRepoHealth(buildCycleGraph(100, 1));
    const small3 = scoreRepoHealth(buildCycleGraph(100, 3));
    const small5 = scoreRepoHealth(buildCycleGraph(100, 5));
    expect(small1.metrics.circularDeps).toBe(1);
    expect(cycleDed(small1)).toBe(8);
    expect(cycleDed(small3)).toBe(20);
    expect(cycleDed(small5)).toBe(25);

    // Large monorepos normalize cleanly by size while keeping exact cycle counts
    const aiScale = scoreRepoHealth(buildCycleGraph(8400, 1));
    expect(aiScale.metrics.circularDeps).toBe(1);
    expect(cycleDed(aiScale)).toBeGreaterThanOrEqual(2);
    expect(cycleDed(aiScale)).toBeLessThanOrEqual(3);
    expect(aiScale.score).toBe(100 - cycleDed(aiScale));

    const twentyScale = scoreRepoHealth(buildCycleGraph(25000, 5));
    expect(twentyScale.metrics.circularDeps).toBe(5);
    expect(cycleDed(twentyScale)).toBeGreaterThanOrEqual(4);
    expect(cycleDed(twentyScale)).toBeLessThanOrEqual(6);

    const payloadScale = scoreRepoHealth(buildCycleGraph(8300, 48));
    expect(payloadScale.metrics.circularDeps).toBe(48);
    expect(cycleDed(payloadScale)).toBeGreaterThanOrEqual(18);
    expect(cycleDed(payloadScale)).toBeLessThanOrEqual(25);
  });

  it("exempts UI primitives, hooks, and shared foundation modules from hotspot and tangle penalties while capping real deductions at -12", () => {
    const nodes: GraphIR["nodes"] = [
      {
        id: "file:packages/ui/src/button.tsx",
        label: "button.tsx",
        kind: "component",
        lane: "ui",
        filePath: "packages/ui/src/button.tsx",
        domainId: "domain:ui",
        exportedSymbols: ["Button"],
      },
      {
        id: "file:packages/lib/hooks/useLocale.ts",
        label: "useLocale.ts",
        kind: "service",
        lane: "domain",
        filePath: "packages/lib/hooks/useLocale.ts",
        domainId: "domain:lib",
        exportedSymbols: ["useLocale"],
      },
      {
        id: "file:packages/dayjs/index.ts",
        label: "dayjs/index.ts",
        kind: "service",
        lane: "domain",
        filePath: "packages/dayjs/index.ts",
        domainId: "domain:dayjs",
        exportedSymbols: ["dayjs"],
      },
      {
        id: "file:packages/front/src/generated-metadata/schema.ts",
        label: "schema.ts",
        kind: "service",
        lane: "domain",
        filePath: "packages/front/src/generated-metadata/schema.ts",
        domainId: "domain:front",
        exportedSymbols: ["SCHEMA"],
      },
    ];
    const edges: GraphIR["edges"] = [];

    // 25 feature modules all importing UI button, useLocale, dayjs, and generated schema,
    // plus bidirectional imports between domain:ui and domain:checkout (shared UI layer must be exempt)
    for (let i = 0; i < 25; i += 1) {
      const callerId = `file:apps/web/features/checkout/step-${i}.ts`;
      nodes.push({
        id: callerId,
        label: `step-${i}.ts`,
        kind: "service",
        lane: "domain",
        filePath: `apps/web/features/checkout/step-${i}.ts`,
        domainId: "domain:checkout",
        exportedSymbols: [`step${i}`],
      });
      edges.push(
        {
          id: `eb-${i}`,
          source: callerId,
          target: "file:packages/ui/src/button.tsx",
          kind: "import",
          confidence: "deterministic",
          symbols: ["Button"],
        },
        {
          id: `eh-${i}`,
          source: callerId,
          target: "file:packages/lib/hooks/useLocale.ts",
          kind: "import",
          confidence: "deterministic",
          symbols: ["useLocale"],
        },
        {
          id: `ed-${i}`,
          source: callerId,
          target: "file:packages/dayjs/index.ts",
          kind: "import",
          confidence: "deterministic",
          symbols: ["dayjs"],
        },
        {
          id: `es-${i}`,
          source: callerId,
          target: "file:packages/front/src/generated-metadata/schema.ts",
          kind: "import",
          confidence: "deterministic",
          symbols: ["SCHEMA"],
        },
      );
    }
    // Separate UI file importing from domain:checkout (creates non-cyclic bidirectional domain:ui <-> domain:checkout;
    // still exempt because domain:ui is a shared foundation domain)
    nodes.push({
      id: "file:packages/ui/src/checkout-card.tsx",
      label: "checkout-card.tsx",
      kind: "component",
      lane: "ui",
      filePath: "packages/ui/src/checkout-card.tsx",
      domainId: "domain:ui",
      exportedSymbols: ["CheckoutCard"],
    });
    edges.push({
      id: "e-ui-back",
      source: "file:packages/ui/src/checkout-card.tsx",
      target: "file:apps/web/features/checkout/step-0.ts",
      kind: "import",
      confidence: "deterministic",
      symbols: ["step0"],
    });

    const graph: GraphIR = {
      schemaVersion: GRAPH_IR_SCHEMA_VERSION,
      repo: {
        owner: "acme",
        name: "clean-monorepo",
        commitSha: "5555555555555555555555555555555555555555",
      },
      generatedAt: "2026-12-08T00:00:00.000Z",
      analyzerVersion: "0.1.0",
      redacted: false,
      stats: {
        totalFiles: 120,
        totalNodes: nodes.length,
        totalEdges: edges.length,
        truncated: false,
      },
      domains: [
        { id: "domain:ui", label: "Ui", lane: "ui", nodeCount: 2 },
        { id: "domain:lib", label: "Lib", lane: "domain", nodeCount: 1 },
        { id: "domain:dayjs", label: "Dayjs", lane: "domain", nodeCount: 1 },
        { id: "domain:front", label: "Front", lane: "domain", nodeCount: 1 },
        { id: "domain:checkout", label: "Checkout", lane: "domain", nodeCount: 25 },
      ],
      nodes,
      edges,
    };

    const health = scoreRepoHealth(graph);
    expect(health.metrics.highBlastRadiusFiles).toBe(0);
    expect(health.issues.filter((i) => i.category === "cross_domain_tangle")).toEqual([]);
    expect(health.score).toBe(100);
    expect(health.grade).toBe("A+");

    // Now add 4 genuine high-fan-in server/billing hotspots (> directThreshold of 16 for 120 files):
    // all 4 are detected, and total high_blast_radius deduction caps cleanly at -12
    for (let h = 0; h < 4; h += 1) {
      const svcId = `file:apps/web/server/billing-core-${h}.ts`;
      nodes.push({
        id: svcId,
        label: `billing-core-${h}.ts`,
        kind: "service",
        lane: "domain",
        filePath: `apps/web/server/billing-core-${h}.ts`,
        domainId: "domain:billing",
        exportedSymbols: [`runBilling${h}`],
      });
      for (let i = 0; i < 20; i += 1) {
        edges.push({
          id: `e-hot-${h}-${i}`,
          source: `file:apps/web/features/checkout/step-${i}.ts`,
          target: svcId,
          kind: "import",
          confidence: "deterministic",
          symbols: [`runBilling${h}`],
        });
      }
    }
    graph.domains.push({ id: "domain:billing", label: "Billing", lane: "domain", nodeCount: 4 });
    graph.stats.totalNodes = nodes.length;
    graph.stats.totalEdges = edges.length;

    const hotspotHealth = scoreRepoHealth(graph);
    expect(hotspotHealth.metrics.highBlastRadiusFiles).toBe(4);
    const hotspotDed = hotspotHealth.issues
      .filter((i) => i.category === "high_blast_radius")
      .reduce((sum, i) => sum + i.pointsDeducted, 0);
    expect(hotspotDed).toBe(12);
    expect(hotspotHealth.score).toBe(88);
  });

  it("gives the same score, deductions and loops when files also import types from each other", () => {
    const base = makeUnhealthyGraph();
    for (let i = 0; i < 10; i += 1) {
      base.nodes.push({
        id: `file:lib/invoices/view-${i}.ts`,
        label: `view-${i}.ts`,
        kind: "service",
        lane: "domain",
        filePath: `lib/invoices/view-${i}.ts`,
        domainId: "domain:invoices",
        exportedSymbols: [`view${i}`],
      });
    }
    base.nodes.push({
      id: "file:lib/invoices/ledger.ts",
      label: "ledger.ts",
      kind: "service",
      lane: "domain",
      filePath: "lib/invoices/ledger.ts",
      domainId: "domain:invoices",
      exportedSymbols: ["post"],
    });
    for (const caller of ["file:lib/invoices/view-0.ts", "file:lib/invoices/view-1.ts"]) {
      base.edges.push({
        id: `${caller}->file:lib/invoices/ledger.ts:import`,
        source: caller,
        target: "file:lib/invoices/ledger.ts",
        kind: "import",
        confidence: "deterministic",
        symbols: ["post"],
      });
    }
    const pairs: Array<[string, string]> = [
      ...Array.from({ length: 8 }, (_, i): [string, string] => [
        `file:lib/invoices/view-${i + 2}.ts`,
        "file:lib/invoices/ledger.ts",
      ]),
      ["file:lib/invoice-pdf.ts", "file:lib/billing-tax.ts"],
      ["file:app/dashboard/page.tsx", "file:app/checkout/page.tsx"],
      ["file:app/checkout/page.tsx", "file:app/dashboard/page.tsx"],
      ...Array.from({ length: 10 }, (_, i): [string, string] => [
        `file:lib/invoices/view-${i}.ts`,
        "file:lib/billing-tax.ts",
      ]),
      ...Array.from({ length: 10 }, (_, i): [string, string] => [
        "file:lib/billing-tax.ts",
        `file:lib/invoices/view-${i}.ts`,
      ]),
    ];
    const typeLinks: GraphEdge[] = pairs.map(([source, target]) => ({
      id: `${source}->${target}:import`,
      source,
      target,
      kind: "import",
      confidence: "deterministic",
      symbols: ["Shape"],
      typeOnly: true,
    }));
    const withTypes = { ...base, edges: [...base.edges, ...typeLinks] };
    expect(scoreRepoHealth(withTypes)).toEqual(scoreRepoHealth(base));
    const asRuntime = {
      ...base,
      edges: [...base.edges, ...typeLinks.map(({ typeOnly, ...edge }) => edge)],
    };
    const runtimeHealth = scoreRepoHealth(asRuntime);
    expect(runtimeHealth.metrics.circularDeps).toBeGreaterThan(1);
    expect(runtimeHealth.metrics.highBlastRadiusFiles).toBeGreaterThan(
      scoreRepoHealth(base).metrics.highBlastRadiusFiles,
    );
    expect(runtimeHealth.metrics.crossDomainEdges).toBeGreaterThan(
      scoreRepoHealth(base).metrics.crossDomainEdges,
    );
  });

  it("ignores low-density cross-domain edges in large repos and skips type/enum-only Prisma SDK edges", () => {
    const nodes: GraphIR["nodes"] = [
      {
        id: "file:app/settings/page.tsx",
        label: "settings/page.tsx",
        kind: "route",
        lane: "ui",
        filePath: "app/settings/page.tsx",
        domainId: "domain:settings",
        directive: "use_client",
        exportedSymbols: ["default"],
      },
      {
        id: "file:lib/types.ts",
        label: "types.ts",
        kind: "utility",
        lane: "domain",
        filePath: "lib/types.ts",
        domainId: "domain:shared",
        isUtility: true,
        exportedSymbols: ["WorkspaceRole"],
      },
      {
        id: "sdk:prisma",
        label: "Prisma",
        kind: "external_sdk",
        lane: "external",
        exportedSymbols: [],
      },
    ];
    const edges: GraphIR["edges"] = [
      {
        id: "e-client-types",
        source: "file:app/settings/page.tsx",
        target: "file:lib/types.ts",
        kind: "import",
        confidence: "deterministic",
        symbols: ["WorkspaceRole"],
      },
      // Type/enum-only Prisma edge (no PrismaClient) must not be flagged as a runtime leak
      {
        id: "e-types-prisma-enum",
        source: "file:lib/types.ts",
        target: "sdk:prisma",
        kind: "sdk_call",
        confidence: "deterministic",
        symbols: ["WorkspaceRole", "Link", "Prisma"],
      },
    ];

    // Add 400 intra-domain edges + 4 bidirectional edges between domain:alpha and domain:beta (4/404 = 0.99% < 1.5%)
    for (let i = 0; i < 400; i += 1) {
      const a = `file:packages/alpha/mod-${i}.ts`;
      const b = `file:packages/alpha/mod-${i + 1}.ts`;
      if (i === 0) {
        nodes.push({
          id: a,
          label: `mod-${i}.ts`,
          kind: "service",
          lane: "domain",
          filePath: `packages/alpha/mod-${i}.ts`,
          domainId: "domain:alpha",
          exportedSymbols: ["fn"],
        });
      }
      nodes.push({
        id: b,
        label: `mod-${i + 1}.ts`,
        kind: "service",
        lane: "domain",
        filePath: `packages/alpha/mod-${i + 1}.ts`,
        domainId: "domain:alpha",
        exportedSymbols: ["fn"],
      });
      edges.push({
        id: `e-intra-${i}`,
        source: a,
        target: b,
        kind: "import",
        confidence: "deterministic",
        symbols: ["fn"],
      });
    }
    for (let i = 0; i < 2; i += 1) {
      const beta = `file:packages/beta/item-${i}.ts`;
      nodes.push({
        id: beta,
        label: `item-${i}.ts`,
        kind: "service",
        lane: "domain",
        filePath: `packages/beta/item-${i}.ts`,
        domainId: "domain:beta",
        exportedSymbols: ["run"],
      });
      edges.push(
        {
          id: `e-ab-${i}`,
          source: `file:packages/alpha/mod-${i}.ts`,
          target: beta,
          kind: "import",
          confidence: "deterministic",
          symbols: ["run"],
        },
        {
          id: `e-ba-${i}`,
          source: beta,
          target: `file:packages/alpha/mod-${i + 10}.ts`,
          kind: "import",
          confidence: "deterministic",
          symbols: ["fn"],
        },
      );
    }

    const graph: GraphIR = {
      schemaVersion: GRAPH_IR_SCHEMA_VERSION,
      repo: {
        owner: "acme",
        name: "large-low-density",
        commitSha: "6666666666666666666666666666666666666666",
      },
      generatedAt: "2026-12-08T00:00:00.000Z",
      analyzerVersion: "0.1.0",
      redacted: false,
      stats: {
        totalFiles: 2000,
        totalNodes: nodes.length,
        totalEdges: edges.length,
        truncated: false,
      },
      domains: [
        { id: "domain:alpha", label: "Alpha", lane: "domain", nodeCount: 401 },
        { id: "domain:beta", label: "Beta", lane: "domain", nodeCount: 2 },
        { id: "domain:settings", label: "Settings", lane: "ui", nodeCount: 1 },
        { id: "domain:shared", label: "Shared", lane: "domain", nodeCount: 1 },
      ],
      nodes,
      edges,
    };

    const health = scoreRepoHealth(graph);
    expect(health.metrics.clientToServerLeaks).toBe(0);
    expect(health.issues.filter((i) => i.category === "cross_domain_tangle")).toEqual([]);
    expect(health.score).toBe(100);
  });
});

function codeNode(filePath: string, extra: Partial<GraphNode> = {}): GraphNode {
  return {
    id: `file:${filePath}`,
    label: filePath.split("/").pop() ?? filePath,
    kind: "service",
    lane: "domain",
    filePath,
    domainId: "domain:shared",
    exportedSymbols: [],
    ...extra,
  };
}

function edge(
  source: string,
  target: string,
  kind: GraphEdge["kind"],
  symbols: string[],
): GraphEdge {
  return {
    id: `${source}->${target}:${kind}`,
    source,
    target,
    kind,
    confidence: "deterministic",
    symbols,
    line: 3,
  };
}

function graphWith(nodes: GraphNode[], edges: GraphEdge[]): GraphIR {
  const clean = makeCleanGraph();
  return {
    ...clean,
    nodes: [
      ...clean.nodes,
      {
        id: "sdk:prisma",
        label: "Prisma",
        kind: "external_sdk",
        lane: "external",
        exportedSymbols: [],
      },
      ...nodes,
    ],
    edges: [...clean.edges, ...edges],
  };
}

describe("client-to-server leaks need proof of server code", () => {
  const client = "file:components/role-picker.tsx";
  const clientNode = codeNode("components/role-picker.tsx", {
    kind: "component",
    lane: "ui",
    directive: "use_client",
  });

  it("does not report a client file that imports a type from the database package, directly or through a types file", () => {
    const graph = graphWith(
      [clientNode, codeNode("lib/types.ts", { lane: "data" })],
      [
        edge(client, "sdk:prisma", "sdk_call", ["Integration"]),
        edge("file:lib/types.ts", "sdk:prisma", "sdk_call", ["Integration"]),
        edge(client, "file:lib/types.ts", "import", ["PLAN_NAMES"]),
      ],
    );

    expect(detectClientToServerLeaks(graph)).toEqual([]);
    const health = scoreRepoHealth(graph);
    expect(health.metrics.clientToServerLeaks).toBe(0);
    expect(health.score).toBe(100);
  });

  it("does not report a client file that uses an enum from the database package, directly or through a helper", () => {
    const graph = graphWith(
      [clientNode, codeNode("lib/workspace-roles.ts")],
      [
        edge(client, "sdk:prisma", "sdk_call", ["WorkspaceRole"]),
        edge("file:lib/workspace-roles.ts", "sdk:prisma", "sdk_call", ["WorkspaceRole"]),
        edge(client, "file:lib/workspace-roles.ts", "import", ["WORKSPACE_ROLES"]),
      ],
    );

    expect(detectClientToServerLeaks(graph)).toEqual([]);
    expect(scoreRepoHealth(graph).metrics.clientToServerLeaks).toBe(0);
  });

  it("reports a client file that calls the database itself or imports a module that calls it", () => {
    const graph = graphWith(
      [clientNode, codeNode("lib/user-queries.ts")],
      [
        edge(client, "table:subscriptions", "db_query", ["subscription.findMany"]),
        edge("file:lib/user-queries.ts", "table:subscriptions", "db_query", [
          "subscription.findFirst",
        ]),
        edge(client, "file:lib/user-queries.ts", "import", ["getSubscription"]),
      ],
    );

    const leaks = detectClientToServerLeaks(graph);
    expect(leaks.map((l) => [l.reason, l.targetNodeId, l.targetTables])).toEqual([
      ["server_module", "file:lib/user-queries.ts", ["subscriptions"]],
      ["db_table", "table:subscriptions", ["subscriptions"]],
    ]);
    expect(scoreRepoHealth(graph).metrics.clientToServerLeaks).toBe(2);

    const prompt = generateFixPrompts(graph).find((p) =>
      p.affectedFiles.includes("lib/user-queries.ts"),
    )?.prompt;
    expect(prompt).toContain("`lib/user-queries.ts` holds server code: it queries subscriptions.");
    expect(prompt).not.toContain("expose backend code");
  });

  it("reports a client file that imports a module marked server-only, and names the mark as the reason", () => {
    const graph = graphWith(
      [clientNode, codeNode("lib/api/errors.ts", { serverOnly: true })],
      [edge(client, "file:lib/api/errors.ts", "import", ["handleApiError"])],
    );

    const leaks = detectClientToServerLeaks(graph);
    expect(leaks).toHaveLength(1);
    expect(leaks[0]).toMatchObject({
      reason: "server_module",
      targetRef: "lib/api/errors.ts",
      targetServerOnlyMark: true,
      targetTables: [],
      targetServerClients: [],
    });
    const health = scoreRepoHealth(graph);
    expect(health.issues[0]?.summary).toBe(
      '"use client" file components/role-picker.tsx imports lib/api/errors.ts, which holds server code: it has a server-only mark (it loads "server-only" or one of the Node.js built-in modules GitTopo counts as server only, such as fs or net). Names in its imports of lib/api/errors.ts: handleApiError. GitTopo reads the source and does not run the build, so it cannot tell whether a build keeps that server code out of the browser. To be safe, keep the server code in a file that no "use client" file imports or loads; if the imported code runs server code itself, call it through a server route or Server Action instead.',
    );
    const prompt = generateFixPrompts(graph)[0]?.prompt;
    expect(prompt).toContain(
      '`lib/api/errors.ts` holds server code: it has a server-only mark (it loads "server-only" or one of the Node.js built-in modules GitTopo counts as server only, such as fs or net).',
    );
  });

  it("counts a likely query in full without calling either the direct or imported leak proven", () => {
    const service = codeNode("lib/lookup.ts");
    const graph = graphWith(
      [clientNode, service],
      [
        edge(client, service.id, "import", ["lookup"]),
        ...[client, service.id].map((source) =>
          edge(source, "table:subscriptions", "db_query", ["subscription.findFirst"]),
        ),
      ],
    );
    const baseline = scoreRepoHealth(graph);
    for (const link of graph.edges) {
      if (link.source === client || link.source === service.id) link.confidence = "inferred";
    }
    const health = scoreRepoHealth(graph);
    expect(health.metrics).toMatchObject({ clientToServerLeaks: 2, likelyClientToServerLeaks: 2 });
    expect([health.score, health.grade, health.issues.map((i) => i.pointsDeducted)]).toEqual([
      baseline.score,
      baseline.grade,
      baseline.issues.map((i) => i.pointsDeducted),
    ]);
    expect(health.summary).toMatch(/2 possible client-to-server boundary leaks/);
    for (const issue of health.issues) {
      expect(issue.likelyOnly).toBe(true);
      expect(issue.title).toMatch(/possible/i);
      expect(issue.summary).toMatch(/subscriptions.*likely, not proven/i);
      expect(issue.summary).not.toMatch(
        /which is server code|which holds server code|puts that server code|does not run the build/,
      );
    }
    for (const leak of detectClientToServerLeaks(graph)) {
      expect(leak).toMatchObject({ likelyOnly: true, likelyTargetTables: ["subscriptions"] });
      expect(leak.queryNote).toMatch(/subscriptions.*likely, not proven/i);
    }
  });

  it.each([
    ["query", /queries orders/],
    ["same table", /proven query to subscriptions/],
    ["server mark", /server-only/],
    ["server client", /Prisma/],
  ] as const)(
    "keeps a proven leak when independent proof is a %s, without promoting its likely query",
    (additionalProof, proof) => {
      const service = codeNode("lib/lookup.ts", { serverOnly: additionalProof === "server mark" });
      const certain = {
        ...codeNode("schema.ts"),
        id: "table:orders",
        kind: "db_table" as const,
        label: "orders",
      };
      const query = edge(service.id, "table:subscriptions", "db_query", ["subscription.findMany"]);
      const graph = graphWith(
        [clientNode, service, certain],
        [
          edge(client, service.id, "import", ["lookup"]),
          { ...query, id: "likely-query", confidence: "inferred" },
          ...(additionalProof === "query"
            ? [edge(service.id, certain.id, "db_query", ["order.count"])]
            : []),
          ...(additionalProof === "same table" ? [query] : []),
          ...(additionalProof === "server client"
            ? [edge(service.id, "sdk:prisma", "sdk_call", ["PrismaClient"])]
            : []),
        ],
      );
      const [leak] = detectClientToServerLeaks(graph);
      expect(leak?.likelyOnly).toBeUndefined();
      expect(leak?.queryNote).toMatch(/subscriptions.*likely, not proven/i);
      const health = scoreRepoHealth(graph);
      expect(health.metrics.likelyClientToServerLeaks).toBeUndefined();
      expect(health.issues[0]?.summary).toMatch(/subscriptions.*likely, not proven/i);
      expect(health.issues[0]?.summary).toMatch(proof);
    },
  );

  it("reports a client file that uses a database client, directly or through a module", () => {
    const graph = graphWith(
      [
        clientNode,
        codeNode("lib/prisma.ts"),
        {
          id: "sdk:postgres",
          label: "PostgreSQL",
          kind: "external_sdk",
          lane: "external",
          exportedSymbols: [],
        },
      ],
      [
        edge(client, "sdk:postgres", "sdk_call", ["Pool"]),
        edge("file:lib/prisma.ts", "sdk:prisma", "sdk_call", ["PrismaClient"]),
        edge(client, "file:lib/prisma.ts", "import", ["prisma"]),
      ],
    );

    const leaks = detectClientToServerLeaks(graph);
    expect(leaks.map((l) => [l.reason, l.targetRef, l.targetServerClients])).toEqual([
      ["server_sdk", "PostgreSQL", []],
      ["server_module", "lib/prisma.ts", ["Prisma"]],
    ]);
    const prompts = generateFixPrompts(graph);
    expect(prompts.find((p) => p.affectedFiles.includes("lib/prisma.ts"))?.prompt).toContain(
      "`lib/prisma.ts` holds server code: it loads the server client Prisma.",
    );
    expect(prompts.find((p) => p.affectedFiles.includes("PostgreSQL"))?.prompt).toContain(
      "`PostgreSQL` is a server client. PostgreSQL drivers open network connections with database credentials.",
    );
  });

  it("does not treat a file as server code because of its folder or lane alone", () => {
    const graph = graphWith(
      [clientNode, codeNode("db/enums.ts", { lane: "data" })],
      [edge(client, "file:db/enums.ts", "import", ["PLAN_TIERS"])],
    );

    expect(detectClientToServerLeaks(graph)).toEqual([]);
  });

  it("ignores links marked type-only, but reports the same link when it is used at run time", () => {
    const typeLink = (e: GraphEdge): GraphEdge => ({ ...e, typeOnly: true });
    const build = (markTypeOnly: boolean) =>
      graphWith(
        [
          clientNode,
          codeNode("lib/integrations-list.ts"),
          {
            id: "sdk:postgres",
            label: "PostgreSQL",
            kind: "external_sdk",
            lane: "external",
            exportedSymbols: [],
          },
        ],
        [
          edge("file:lib/integrations-list.ts", "table:subscriptions", "db_query", [
            "subscription.findMany",
          ]),
          ...[
            edge(client, "file:lib/integrations-list.ts", "import", [
              "IntegrationsWithInstallations",
            ]),
            edge(client, "sdk:postgres", "sdk_call", ["Pool"]),
            edge(client, "table:subscriptions", "db_query", ["subscriptions"]),
          ].map((e) => (markTypeOnly ? typeLink(e) : e)),
        ],
      );

    const typeOnlyGraph = build(true);
    expect(detectClientToServerLeaks(typeOnlyGraph)).toEqual([]);
    expect(scoreRepoHealth(typeOnlyGraph).metrics.clientToServerLeaks).toBe(0);
    expect(typeOnlyGraph.edges.filter((e) => e.typeOnly === true)).toHaveLength(3);

    expect(detectClientToServerLeaks(build(false)).map((l) => [l.reason, l.targetRef])).toEqual([
      ["server_sdk", "PostgreSQL"],
      ["server_module", "lib/integrations-list.ts"],
      ["db_table", "subscriptions"],
    ]);
  });

  it("does not count a module as server code when its only database client use is type-only", () => {
    const graph = graphWith(
      [clientNode, codeNode("lib/db-types.ts")],
      [
        {
          ...edge("file:lib/db-types.ts", "sdk:prisma", "sdk_call", ["PrismaClient"]),
          typeOnly: true,
        },
        edge(client, "file:lib/db-types.ts", "import", ["DEFAULT_PAGE_SIZE"]),
      ],
    );

    expect(detectClientToServerLeaks(graph)).toEqual([]);
  });

  it.each([
    ["sdk:nodemailer", "Nodemailer", "createTransport"],
    ["sdk:knex", "Knex", "knex"],
    ["sdk:sqlite", "SQLite", "Database"],
  ])("reports a client file that uses %s directly or through a module", (sdkId, label, symbol) => {
    const graph = graphWith(
      [
        clientNode,
        codeNode("lib/server-client.ts"),
        { id: sdkId, label, kind: "external_sdk", lane: "external", exportedSymbols: [] },
      ],
      [
        edge("file:lib/server-client.ts", sdkId, "sdk_call", [symbol]),
        edge(client, "file:lib/server-client.ts", "import", ["send"]),
        edge(client, sdkId, "sdk_call", [symbol]),
      ],
    );

    expect(
      detectClientToServerLeaks(graph).map((l) => [l.reason, l.targetRef, l.targetServerClients]),
    ).toEqual([
      ["server_sdk", label, []],
      ["server_module", "lib/server-client.ts", [label]],
    ]);
  });

  it("does not report a client file that calls a Server Action file, even one that queries the database", () => {
    const graph = graphWith(
      [
        clientNode,
        codeNode("app/actions/save.ts", {
          kind: "server_action",
          lane: "api",
          directive: "use_server",
        }),
      ],
      [
        edge("file:app/actions/save.ts", "table:subscriptions", "db_query", [
          "subscription.update",
        ]),
        edge("file:app/actions/save.ts", "sdk:prisma", "sdk_call", ["PrismaClient"]),
        edge(client, "file:app/actions/save.ts", "import", ["saveRole"]),
        edge(client, "file:app/actions/save.ts", "server_action_call", ["saveRole"]),
      ],
    );

    expect(detectClientToServerLeaks(graph)).toEqual([]);
    expect(scoreRepoHealth(graph).metrics.clientToServerLeaks).toBe(0);
  });

  it("gives every reported leak a title, severity, and summary that name its proof", () => {
    const graph = graphWith(
      [clientNode, codeNode("lib/user-queries.ts")],
      [
        edge("file:lib/user-queries.ts", "table:subscriptions", "db_query", [
          "subscription.findFirst",
        ]),
        edge("file:lib/user-queries.ts", "sdk:prisma", "sdk_call", ["PrismaClient"]),
        edge(client, "file:lib/user-queries.ts", "import", ["getSubscription"]),
      ],
    );

    const issue = scoreRepoHealth(graph).issues.find((i) => i.category === "boundary_leak");
    expect(issue).toMatchObject({
      severity: "critical",
      title: "Client file imports server code: components/role-picker.tsx -> lib/user-queries.ts",
      summary:
        '"use client" file components/role-picker.tsx imports lib/user-queries.ts, which holds server code: it queries subscriptions and loads the server client Prisma. Names in its imports of lib/user-queries.ts: getSubscription. GitTopo reads the source and does not run the build, so it cannot tell whether a build keeps that server code out of the browser. To be safe, keep the server code in a file that no "use client" file imports or loads; if the imported code runs server code itself, call it through a server route or Server Action instead.',
      impactCount: 3,
    });
  });

  it("never scores, counts, or gives repair steps for leaks it cannot confirm in a format 1.0.0 map", () => {
    const build = (schemaVersion: GraphIR["schemaVersion"]) => ({
      ...graphWith(
        [clientNode, codeNode("lib/user-queries.ts")],
        [
          edge("file:lib/user-queries.ts", "table:subscriptions", "db_query", [
            "subscription.findFirst",
          ]),
          edge(client, "file:lib/user-queries.ts", "import", ["SubscriptionRow"]),
        ],
      ),
      schemaVersion,
    });

    const oldMap = build("1.0.0");
    expect(detectClientToServerLeaks(oldMap)).toEqual([]);
    expect(detectUnconfirmedClientToServerLeaks(oldMap).map((l) => l.targetRef)).toEqual([
      "lib/user-queries.ts",
    ]);
    const oldHealth = scoreRepoHealth(oldMap);
    expect(oldHealth.score).toBe(100);
    expect(oldHealth.metrics.clientToServerLeaks).toBe(0);
    expect(oldHealth.unconfirmedClientToServerLeaks).toBe(1);
    expect(oldHealth.issues.filter((i) => i.category === "boundary_leak")).toEqual([]);
    expect(oldHealth.summary).toContain(
      "1 possible client-to-server leak could not be confirmed, because this map was made by an older GitTopo version that did not mark imports used only as types. Analyse the repository again to know.",
    );
    expect(generateFixPrompts(oldMap)).toEqual([]);

    const newMap = build("1.1.0");
    expect(detectUnconfirmedClientToServerLeaks(newMap)).toEqual([]);
    const newHealth = scoreRepoHealth(newMap);
    expect(newHealth.unconfirmedClientToServerLeaks).toBe(0);
    expect(newHealth.metrics.clientToServerLeaks).toBe(1);
    expect(newHealth.score).toBe(85);
    expect(newHealth.summary).not.toContain("could not be confirmed");
  });

  it("describes a dynamic import, a side-effect import, and a direct database call truthfully", () => {
    const graph = graphWith(
      [
        clientNode,
        codeNode("components/loader.tsx", {
          kind: "component",
          lane: "ui",
          directive: "use_client",
        }),
        codeNode("components/stats.tsx", {
          kind: "component",
          lane: "ui",
          directive: "use_client",
        }),
        codeNode("lib/db.ts"),
        {
          id: "table:User",
          label: "User",
          kind: "db_table",
          lane: "data",
          filePath: "prisma/schema.prisma",
          exportedSymbols: [],
        },
      ],
      [
        edge("file:lib/db.ts", "sdk:prisma", "sdk_call", ["PrismaClient"]),
        edge(client, "file:lib/db.ts", "import", ["import()"]),
        edge("file:components/loader.tsx", "file:lib/db.ts", "import", ["*"]),
        edge("file:components/stats.tsx", "table:User", "db_query", ["user.count"]),
      ],
    );

    const issues = scoreRepoHealth(graph).issues.filter((i) => i.category === "boundary_leak");
    const byClient = new Map(issues.map((i) => [i.affectedFiles[0], i]));
    expect(byClient.get("components/role-picker.tsx")?.summary).toBe(
      '"use client" file components/role-picker.tsx loads lib/db.ts with a dynamic import(), which holds server code: it loads the server client Prisma. GitTopo reads the source and does not run the build, so it cannot tell whether a build keeps that server code out of the browser. To be safe, keep the server code in a file that no "use client" file imports or loads.',
    );
    expect(byClient.get("components/loader.tsx")?.summary).toBe(
      '"use client" file components/loader.tsx loads lib/db.ts, which holds server code: it loads the server client Prisma. GitTopo reads the source and does not run the build, so it cannot tell whether a build keeps that server code out of the browser. To be safe, keep the server code in a file that no "use client" file imports or loads.',
    );
    expect(byClient.get("components/stats.tsx")).toMatchObject({
      title: "Client file uses a database table: components/stats.tsx -> User",
      summary:
        '"use client" file components/stats.tsx calls the database itself on table User (defined in prisma/schema.prisma). GitTopo counts database tables as server code. To be safe, use database tables only in server code and call that code through a server route or Server Action.',
    });
    for (const issue of issues) {
      expect(issue.summary).not.toMatch(/imports (import\(\)|\*) from/);
    }

    const prompts = generateFixPrompts(graph);
    const promptFor = (file: string) =>
      prompts.find((p) => p.affectedFiles[0] === file)?.prompt.split("\n")[0];
    expect(promptFor("components/role-picker.tsx")).toBe(
      'Fix the client-to-server boundary leak where `components/role-picker.tsx` (`"use client"`) loads `lib/db.ts` with a dynamic import() (line 3).',
    );
    expect(promptFor("components/loader.tsx")).toBe(
      'Fix the client-to-server boundary leak where `components/loader.tsx` (`"use client"`) loads `lib/db.ts` (line 3).',
    );
    expect(promptFor("components/stats.tsx")).toBe(
      'Fix the client-to-server boundary leak where `components/stats.tsx` (`"use client"`) calls the database itself on table User (defined in prisma/schema.prisma) (line 3).',
    );
  });

  it("names no imported name and no import form on a map with hidden names, whatever its link names look like", () => {
    const named = graphWith(
      [
        clientNode,
        codeNode("components/loader.tsx", {
          kind: "component",
          lane: "ui",
          directive: "use_client",
        }),
        codeNode("components/users.tsx", {
          kind: "component",
          lane: "ui",
          directive: "use_client",
        }),
        codeNode("components/stats.tsx", {
          kind: "component",
          lane: "ui",
          directive: "use_client",
        }),
        codeNode("lib/db.ts"),
        {
          id: "table:User",
          label: "User",
          kind: "db_table",
          lane: "data",
          filePath: "prisma/schema.prisma",
          exportedSymbols: [],
        },
      ],
      [
        edge("file:lib/db.ts", "sdk:prisma", "sdk_call", ["PrismaClient"]),
        edge(client, "file:lib/db.ts", "import", ["import()"]),
        edge("file:components/loader.tsx", "file:lib/db.ts", "import", ["*"]),
        edge("file:components/users.tsx", "file:lib/db.ts", "import", ["getUsers"]),
        edge("file:components/stats.tsx", "table:User", "db_query", ["user.count"]),
      ],
    );
    let n = 0;
    const hash = () => `sym_${String(++n).padStart(12, "a")}`;
    const hidden: GraphIR = {
      ...named,
      redacted: true,
      edges: named.edges.map((e) =>
        e.kind === "import" && e.source !== "file:components/users.tsx"
          ? { ...e, symbols: e.symbols.map(hash) }
          : e,
      ),
    };
    const limit =
      'GitTopo reads the source and does not run the build, so it cannot tell whether a build keeps that server code out of the browser. To be safe, keep the server code in a file that no "use client" file imports or loads.';
    const summaries = (graph: GraphIR) =>
      new Map(
        scoreRepoHealth(graph)
          .issues.filter((i) => i.category === "boundary_leak")
          .map((i) => [i.affectedFiles[0], i.summary]),
      );
    const prompts = (graph: GraphIR) =>
      new Map(generateFixPrompts(graph).map((p) => [p.affectedFiles[0], p]));

    const namedText = summaries(named);
    expect(namedText.get("components/role-picker.tsx")).toContain(
      "loads lib/db.ts with a dynamic import()",
    );
    expect(namedText.get("components/loader.tsx")).toContain(
      "components/loader.tsx loads lib/db.ts, which holds server code",
    );
    expect(namedText.get("components/users.tsx")).toContain(
      "imports lib/db.ts, which holds server code: it loads the server client Prisma. Names in its imports of lib/db.ts: getUsers.",
    );
    expect(namedText.get("components/users.tsx")).toContain(
      "if the imported code runs server code itself, call it through a server route or Server Action instead.",
    );
    expect(namedText.get("components/stats.tsx")).toContain(
      "calls the database itself on table User",
    );

    const hiddenText = summaries(hidden);
    for (const file of [
      "components/role-picker.tsx",
      "components/loader.tsx",
      "components/users.tsx",
    ]) {
      expect(hiddenText.get(file)).toBe(
        `"use client" file ${file} imports lib/db.ts, which holds server code: it loads the server client Prisma. ${limit}`,
      );
    }
    expect(hiddenText.get("components/stats.tsx")).toBe(
      '"use client" file components/stats.tsx uses the database table User (defined in prisma/schema.prisma). GitTopo counts database tables as server code. To be safe, use database tables only in server code and call that code through a server route or Server Action.',
    );

    const hiddenPrompts = prompts(hidden);
    for (const file of [
      "components/role-picker.tsx",
      "components/loader.tsx",
      "components/users.tsx",
    ]) {
      expect(hiddenPrompts.get(file)?.prompt.split("\n")[0]).toBe(
        `Fix the client-to-server boundary leak where \`${file}\` (\`"use client"\`) imports \`lib/db.ts\` (line 3).`,
      );
    }
    const stats = hiddenPrompts.get("components/stats.tsx");
    expect(stats?.title).toBe("Remove database access from client file components/stats.tsx");
    const lines = stats?.prompt.split("\n") ?? [];
    expect(lines[0]).toBe(
      'Fix the client-to-server boundary leak where `components/stats.tsx` (`"use client"`) uses the database table User (defined in prisma/schema.prisma) (line 3).',
    );
    expect(lines).toContain(
      "- GitTopo reads the source and does not run the build, so it cannot tell whether a build keeps that use of table `User` out of the browser.",
    );
    expect(lines).toContain("1. Remove the use of table `User` from `components/stats.tsx`.");
    expect(lines).toContain('4. Confirm no `"use client"` file uses a database table.');

    const leakLines = (graph: GraphIR) =>
      generateCompactAgentContext(graph)
        .split("\n")
        .filter((l) => l.startsWith("  - `components/"));
    expect(leakLines(named)).toContain("  - `components/users.tsx` -> `lib/db.ts` (`getUsers`)");
    expect(leakLines(hidden)).toContain("  - `components/users.tsx` -> `lib/db.ts`");
    expect(leakLines(hidden)).toHaveLength(leakLines(named).length);

    const hiddenWords = [
      ...hiddenText.values(),
      ...[...hiddenPrompts.values()].map((p) => p.prompt),
      ...leakLines(hidden),
    ];
    for (const text of hiddenWords) {
      expect(text).not.toMatch(
        /sym_|import\(\)|side effects|calls the database|database call|table object/,
      );
    }
  });

  it("keeps the leak summary to 3 tables and 2 server clients, as the plan's limits table says", () => {
    const tables = ["accounts", "invoices", "plans", "users"];
    const clients = [
      ["sdk:postgres", "PostgreSQL"],
      ["sdk:redis", "Redis"],
      ["sdk:kafka", "Kafka"],
    ];
    const graph = graphWith(
      [
        clientNode,
        codeNode("lib/billing.ts"),
        ...clients.map(([id, label]) => ({
          id: id as string,
          label: label as string,
          kind: "external_sdk" as const,
          lane: "external" as const,
          exportedSymbols: [],
        })),
      ],
      [
        ...tables.map((t) => edge("file:lib/billing.ts", `table:${t}`, "db_query", [`${t}.find`])),
        ...clients.map(([id]) =>
          edge("file:lib/billing.ts", id as string, "sdk_call", ["connect"]),
        ),
        edge(client, "file:lib/billing.ts", "import", ["charge"]),
      ],
    );

    const summary = scoreRepoHealth(graph).issues.find(
      (i) => i.category === "boundary_leak",
    )?.summary;
    expect(summary).toContain(
      "it queries accounts, invoices, and plans and loads the server client Kafka, PostgreSQL, and 1 more.",
    );
  });
});

describe("the rule that decides what proves server code", () => {
  it("counts a run-time use of each database, queue, and mail client, and of Node-only clients", () => {
    for (const sdkId of [
      "sdk:kafka",
      "sdk:amqp",
      "sdk:sendgrid",
      "sdk:clickhouse",
      "sdk:firebase-admin",
      "sdk:elasticsearch",
      "sdk:twilio",
      "sdk:resend",
      "sdk:postmark",
      "sdk:upstash-redis",
      "sdk:nodemailer",
      "sdk:knex",
      "sdk:sqlite",
    ]) {
      expect(isServerClientUse(sdkId, ["anything"])).toBe(true);
      expect(findServerClientRule(sdkId)?.source.length).toBeGreaterThan(0);
    }
    expect(isServerClientUse("sdk:stripe", ["Stripe"])).toBe(false);
    expect(isServerClientUse("sdk:firebase", ["initializeApp"])).toBe(false);
  });

  it("counts only the client exports of Prisma, Drizzle, and Kysely, including Prisma's driver adapters", () => {
    expect(isServerClientUse("sdk:prisma", ["PrismaClient"])).toBe(true);
    expect(isServerClientUse("sdk:prisma", ["PrismaPg"])).toBe(true);
    expect(isServerClientUse("sdk:prisma", ["PrismaPlanetScale"])).toBe(true);
    expect(isServerClientUse("sdk:prisma", ["WorkspaceRole", "Prisma"])).toBe(false);
    expect(isServerClientUse("sdk:drizzle", ["drizzle"])).toBe(true);
    expect(isServerClientUse("sdk:drizzle", ["eq", "and"])).toBe(false);
    expect(isServerClientUse("sdk:kysely", ["Kysely"])).toBe(true);
    expect(isServerClientUse("sdk:kysely", ["sql"])).toBe(false);
  });

  it("counts Node modules that browser builds cannot provide, and not the ones they replace", () => {
    for (const specifier of [
      "fs",
      "node:fs",
      "fs/promises",
      "net",
      "node:tls",
      "child_process",
      "node:sqlite",
      "worker_threads",
    ]) {
      expect(isNodeModuleWithoutBrowserBuild(specifier)).toBe(true);
    }
    for (const specifier of [
      "path",
      "node:path",
      "crypto",
      "buffer",
      "events",
      "url",
      "sqlite",
      "react",
    ]) {
      expect(isNodeModuleWithoutBrowserBuild(specifier)).toBe(false);
    }
  });

  it("counts Node sub-paths and console that the browser build cannot provide", () => {
    for (const specifier of [
      "stream/promises",
      "timers/promises",
      "util/types",
      "path/posix",
      "path/win32",
      "assert/strict",
      "stream/web",
      "stream/consumers",
      "console",
      "node:stream/promises",
      "node:console",
      "_stream_readable",
      "fs/promises",
    ]) {
      expect(isNodeModuleWithoutBrowserBuild(specifier)).toBe(true);
    }
    for (const specifier of ["stream", "timers", "util", "assert", "path", "console-log"]) {
      expect(isNodeModuleWithoutBrowserBuild(specifier)).toBe(false);
    }
  });

  it("confirms a client file's own database call in a format 1.0.0 map, and keeps leaks through an import unconfirmed", () => {
    const client = "file:components/role-picker.tsx";
    const clientNode = codeNode("components/role-picker.tsx", {
      kind: "component",
      lane: "ui",
      directive: "use_client",
    });
    const userTable: GraphNode = {
      id: "table:User",
      label: "User",
      kind: "db_table",
      lane: "data",
      filePath: "prisma/schema.prisma",
      exportedSymbols: [],
    };
    const usersTable: GraphNode = {
      id: "table:users",
      label: "users",
      kind: "db_table",
      lane: "data",
      filePath: "db/schema.ts",
      exportedSymbols: [],
    };
    const oldMap: GraphIR = {
      ...graphWith(
        [
          clientNode,
          codeNode("components/stats.tsx", {
            kind: "component",
            lane: "ui",
            directive: "use_client",
          }),
          codeNode("lib/user-queries.ts"),
          userTable,
          usersTable,
        ],
        [
          edge("file:components/stats.tsx", "table:User", "db_query", ["user.count"]),
          edge(client, "table:users", "db_query", ["users"]),
          edge("file:lib/user-queries.ts", "table:User", "db_query", ["user.findMany"]),
          edge(client, "file:lib/user-queries.ts", "import", ["getUsers"]),
        ],
      ),
      schemaVersion: "1.0.0",
    };

    expect(detectClientToServerLeaks(oldMap).map((l) => [l.sourceRef, l.targetRef])).toEqual([
      ["components/stats.tsx", "prisma/schema.prisma"],
    ]);
    expect(
      detectUnconfirmedClientToServerLeaks(oldMap).map((l) => [l.sourceRef, l.targetRef]),
    ).toEqual([
      ["components/role-picker.tsx", "db/schema.ts"],
      ["components/role-picker.tsx", "lib/user-queries.ts"],
    ]);
    const health = scoreRepoHealth(oldMap);
    expect(health.metrics.clientToServerLeaks).toBe(1);
    expect(health.unconfirmedClientToServerLeaks).toBe(2);
    expect(health.score).toBeLessThan(100);
    expect(health.issues.filter((i) => i.category === "boundary_leak")).toMatchObject([
      { title: "Client file uses a database table: components/stats.tsx -> User" },
    ]);
    expect(generateFixPrompts(oldMap).map((p) => p.affectedFiles[0])).toContain(
      "components/stats.tsx",
    );
  });

  it("does not tell a client that only imports a table object that it calls the database", () => {
    const graph = graphWith(
      [
        codeNode("components/users.tsx", {
          kind: "component",
          lane: "ui",
          directive: "use_client",
        }),
        {
          id: "table:users",
          label: "users",
          kind: "db_table",
          lane: "data",
          filePath: "lib/db/schema.ts",
          exportedSymbols: [],
        },
      ],
      [edge("file:components/users.tsx", "table:users", "db_query", ["users"])],
    );

    const prompt = generateFixPrompts(graph).find(
      (p) => p.affectedFiles[0] === "components/users.tsx",
    );
    expect(prompt?.title).toBe("Remove database access from client file components/users.tsx");
    const lines = prompt?.prompt.split("\n") ?? [];
    expect(lines[0]).toBe(
      'Fix the client-to-server boundary leak where `components/users.tsx` (`"use client"`) uses the database table users (defined in lib/db/schema.ts) (line 3).',
    );
    expect(lines).toContain(
      "- Table `users` (defined in `lib/db/schema.ts`) is a database table, which GitTopo counts as server code.",
    );
    expect(lines).toContain(
      "- GitTopo reads the source and does not run the build, so it cannot tell whether a build keeps that use of table `users` out of the browser.",
    );
    expect(lines.filter((l) => /^\d\. /.test(l))).toEqual([
      "1. Remove the use of table `users` from `components/users.tsx`.",
      '2. Move the code that uses table `users` into a dedicated API route handler or `"use server"` Server Action, and call that from `components/users.tsx` with plain JSON-serializable arguments.',
      "3. Give `components/users.tsx` the data it needs as props or as the return value of that server call.",
      '4. Confirm no `"use client"` file uses a database table.',
    ]);
    expect(prompt?.prompt).not.toMatch(/calls? the database|database call|database client/);
  });

  it("words a hidden map's import link to a table as a use of the table in the summary and the prompt alike", () => {
    const graph: GraphIR = {
      ...graphWith(
        [
          codeNode("components/users.tsx", {
            kind: "component",
            lane: "ui",
            directive: "use_client",
          }),
          {
            id: "table:accounts",
            label: "accounts",
            kind: "db_table",
            lane: "data",
            filePath: "lib/db/schema.ts",
            exportedSymbols: [],
          },
        ],
        [edge("file:components/users.tsx", "table:accounts", "import", ["accounts"])],
      ),
      redacted: true,
    };

    expect(scoreRepoHealth(graph).issues[0]?.summary).toBe(
      '"use client" file components/users.tsx uses the database table accounts (defined in lib/db/schema.ts). GitTopo counts database tables as server code. To be safe, use database tables only in server code and call that code through a server route or Server Action.',
    );
    const prompt = generateFixPrompts(graph).find(
      (p) => p.affectedFiles[0] === "components/users.tsx",
    );
    expect(prompt?.title).toBe("Remove database access from client file components/users.tsx");
    const lines = prompt?.prompt.split("\n") ?? [];
    expect(lines[0]).toBe(
      'Fix the client-to-server boundary leak where `components/users.tsx` (`"use client"`) uses the database table accounts (defined in lib/db/schema.ts) (line 3).',
    );
    expect(lines.filter((l) => /^[14]\. /.test(l))).toEqual([
      "1. Remove the use of table `accounts` from `components/users.tsx`.",
      '4. Confirm no `"use client"` file uses a database table.',
    ]);
  });

  it("says a client imports a table object only where the map holds an import link to the table", () => {
    const graph = graphWith(
      [
        codeNode("components/users.tsx", {
          kind: "component",
          lane: "ui",
          directive: "use_client",
        }),
        {
          id: "table:users",
          label: "users",
          kind: "db_table",
          lane: "data",
          filePath: "lib/db/schema.ts",
          exportedSymbols: [],
        },
      ],
      [edge("file:components/users.tsx", "table:users", "import", ["users"])],
    );

    expect(scoreRepoHealth(graph).issues[0]?.summary).toBe(
      '"use client" file components/users.tsx imports the database table users (defined in lib/db/schema.ts). GitTopo counts database tables as server code. To be safe, use database tables only in server code and call that code through a server route or Server Action.',
    );
    const prompt = generateFixPrompts(graph).find(
      (p) => p.affectedFiles[0] === "components/users.tsx",
    );
    expect(prompt?.title).toBe(
      "Remove database table import from client file components/users.tsx",
    );
    const lines = prompt?.prompt.split("\n") ?? [];
    expect(lines[0]).toBe(
      'Fix the client-to-server boundary leak where `components/users.tsx` (`"use client"`) imports the database table users (defined in lib/db/schema.ts) (line 3).',
    );
    expect(lines).toContain(
      "- GitTopo reads the source and does not run the build, so it cannot tell whether a build keeps `lib/db/schema.ts` and the modules it imports out of the browser.",
    );
    expect(lines.filter((l) => /^[14]\. /.test(l))).toEqual([
      "1. Remove the import of table object `users` from `components/users.tsx`.",
      '4. Confirm no `"use client"` file imports a database table object.',
    ]);
    expect(prompt?.prompt).not.toMatch(/calls? the database|database call|database client/);
  });

  it("says how many files it leaves out of the list of other users of a table", () => {
    const users = Array.from({ length: 8 }, (_, i) => `lib/q${i}.ts`);
    const graph = graphWith(
      [
        codeNode("components/stats.tsx", {
          kind: "component",
          lane: "ui",
          directive: "use_client",
        }),
        ...users.map((u) => codeNode(u)),
        {
          id: "table:User",
          label: "User",
          kind: "db_table",
          lane: "data",
          filePath: "prisma/schema.prisma",
          exportedSymbols: [],
        },
      ],
      [
        edge("file:components/stats.tsx", "table:User", "db_query", ["user.count"]),
        ...users.map((u) => edge(`file:${u}`, "table:User", "db_query", ["user.findMany"])),
      ],
    );

    const prompt = generateFixPrompts(graph).find(
      (p) => p.affectedFiles[0] === "components/stats.tsx",
    );
    expect(prompt?.prompt.split("\n")).toContain(
      "- Table `User` is also used by `lib/q0.ts`, `lib/q1.ts`, `lib/q2.ts`, `lib/q3.ts`, `lib/q4.ts`, `lib/q5.ts`, 2 more. Keep those server-side uses working.",
    );
  });

  it("names only files that use the server code itself, and never calls an import through a local file direct", () => {
    const graph = graphWith(
      [
        codeNode("app/page.tsx", { kind: "route", lane: "ui" }),
        codeNode("components/c.tsx", { kind: "component", lane: "ui", directive: "use_client" }),
        codeNode("lib/db.ts"),
      ],
      [
        edge("file:app/page.tsx", "file:components/c.tsx", "import", ["C"]),
        { ...edge("file:components/c.tsx", "sdk:prisma", "sdk_call", ["PrismaClient"]), line: 2 },
        edge("file:lib/db.ts", "sdk:prisma", "sdk_call", ["PrismaClient"]),
      ],
    );

    const prompt =
      generateFixPrompts(graph).find((p) => p.affectedFiles[0] === "components/c.tsx")?.prompt ??
      "";
    const lines = prompt.split("\n");
    expect(lines[0]).toBe(
      'Fix the client-to-server boundary leak where `components/c.tsx` (`"use client"`) loads `Prisma` (names the map holds for that link: `PrismaClient`) (line 2).',
    );
    expect(lines).toContain(
      "- `Prisma` is also loaded by `lib/db.ts`. Keep its server exports backward-compatible.",
    );
    expect(lines).toContain(
      "1. Remove from `components/c.tsx` what loads `Prisma` at run time: its import, require() or re-export of `Prisma`, or, if it imports `Prisma` through a file that re-exports it (such as an index file), the names it takes from that file that come from `Prisma`.",
    );
    expect(prompt).not.toContain("app/page.tsx");
    expect(prompt).not.toMatch(/\bdirect(ly)? (runtime )?import/);
  });

  it("checks a client route file in a test, story or fixture folder, because a route is shipped", () => {
    const client = { kind: "component", lane: "ui", directive: "use_client" } as const;
    const graph = graphWith(
      [
        {
          id: "sdk:postgres",
          label: "PostgreSQL",
          kind: "external_sdk",
          lane: "external",
          exportedSymbols: [],
        },
        codeNode("lib/db.ts"),
        codeNode("app/stories/page.tsx", client),
        codeNode("app/stories/page.ts", client),
        codeNode("app/stories/forbidden.tsx", client),
        codeNode("app/fixtures/forbidden.ts", client),
        codeNode("app/test/unauthorized.js", client),
        codeNode("app/test/layout.tsx", client),
        codeNode("src/app/test/page.tsx", client),
        codeNode("pages/fixtures/index.tsx", client),
        codeNode("components/button.stories.tsx", client),
        codeNode("tests/helpers/render.tsx", client),
      ],
      [
        edge("file:lib/db.ts", "sdk:postgres", "sdk_call", ["Pool"]),
        ...[
          "app/stories/page.tsx",
          "app/stories/page.ts",
          "app/stories/forbidden.tsx",
          "app/fixtures/forbidden.ts",
          "app/test/unauthorized.js",
          "app/test/layout.tsx",
          "src/app/test/page.tsx",
          "pages/fixtures/index.tsx",
          "components/button.stories.tsx",
          "tests/helpers/render.tsx",
        ].map((f) => edge(`file:${f}`, "file:lib/db.ts", "import", ["count"])),
      ],
    );

    expect(detectClientToServerLeaks(graph).map((l) => l.sourceRef)).toEqual([
      "app/fixtures/forbidden.ts",
      "app/stories/forbidden.tsx",
      "app/stories/page.ts",
      "app/stories/page.tsx",
      "app/test/layout.tsx",
      "app/test/unauthorized.js",
      "components/button.stories.tsx",
      "pages/fixtures/index.tsx",
      "src/app/test/page.tsx",
      "tests/helpers/render.tsx",
    ]);
  });

  it("skips an app inside a test or fixture folder, and a page in a private folder, because they are not shipped", () => {
    const client = { kind: "component", lane: "ui", directive: "use_client" } as const;
    const files = [
      "fixtures/next-saas-demo/app/checkout/page.tsx",
      "__tests__/app/page.tsx",
      "e2e/demo/pages/index.tsx",
      "app/stories/_parts/page.tsx",
      "apps/web/app/mocks/error.jsx",
    ];
    const graph = graphWith(
      [
        {
          id: "sdk:postgres",
          label: "PostgreSQL",
          kind: "external_sdk",
          lane: "external",
          exportedSymbols: [],
        },
        codeNode("lib/db.ts"),
        ...files.map((f) => codeNode(f, client)),
      ],
      [
        edge("file:lib/db.ts", "sdk:postgres", "sdk_call", ["Pool"]),
        ...files.map((f) => edge(`file:${f}`, "file:lib/db.ts", "import", ["count"])),
      ],
    );

    expect(detectClientToServerLeaks(graph).map((l) => l.sourceRef)).toEqual([
      "__tests__/app/page.tsx",
      "app/stories/_parts/page.tsx",
      "apps/web/app/mocks/error.jsx",
      "e2e/demo/pages/index.tsx",
      "fixtures/next-saas-demo/app/checkout/page.tsx",
    ]);
    const ownDatabase: GraphIR = {
      ...graph,
      edges: [
        ...graph.edges.filter((link) => link.kind !== "import"),
        ...files.map((f) => edge(`file:${f}`, "sdk:postgres", "sdk_call", ["Pool"])),
      ],
    };
    expect(detectClientToServerLeaks(ownDatabase).map((l) => l.sourceRef)).toEqual([
      "apps/web/app/mocks/error.jsx",
    ]);
  });

  it("checks a client file in a test, story or fixture folder unless the map records no importer outside test material", () => {
    const client = { kind: "component", lane: "ui", directive: "use_client" } as const;
    const imported = [
      "stories/price-tag.tsx",
      "fixtures/basket.tsx",
      "tests/helpers/order-row.tsx",
      "tests/helpers/api-only.tsx",
      "tests/helpers/action-only.tsx",
      "tests/helpers/test-page-row.tsx",
      "tests/helpers/action-row.tsx",
    ];
    const unshown = [
      "tests/helpers/imports-app-file.tsx",
      "tests/helpers/through-index.tsx",
      "tests/helpers/through-route.tsx",
      "tests/helpers/through-page.tsx",
      "tests/helpers/through-two.tsx",
      "tests/helpers/through-unmapped.tsx",
    ];
    const onlyTests = [
      "stories/unused.tsx",
      "tests/helpers/typed.tsx",
      "e2e/demo/components/stub.tsx",
      "tests/helpers/route-call-only.tsx",
      "tests/helpers/own-db.tsx",
    ];
    const graph = graphWith(
      [
        {
          id: "sdk:postgres",
          label: "PostgreSQL",
          kind: "external_sdk",
          lane: "external",
          exportedSymbols: [],
        },
        codeNode("lib/db.ts"),
        codeNode("app/shop/page.tsx", { kind: "route", lane: "ui" }),
        codeNode("components/cart.tsx", { kind: "component", lane: "ui" }),
        codeNode("pages/orders.tsx", { kind: "route", lane: "ui" }),
        codeNode("pages/api/orders.ts", { kind: "api_route", lane: "api" }),
        codeNode("app/shop/actions.ts", { kind: "server_action", lane: "api" }),
        codeNode("e2e/demo/app/page.tsx", client),
        codeNode("tests/api/rows.ts", { kind: "api_route", lane: "api" }),
        codeNode("app/tests/page.tsx", { kind: "route", lane: "ui" }),
        codeNode("tests/actions/save.ts", { kind: "server_action", lane: "api" }),
        codeNode("instrumentation-client.ts"),
        codeNode("tests/helpers/index.ts", { kind: "utility" }),
        codeNode("tests/pages/index.tsx", { kind: "route", lane: "ui" }),
        codeNode("tests/pages/api/index.ts", { kind: "api_route", lane: "api" }),
        codeNode("tests/helpers/test-db.ts"),
        codeNode("tests/helpers/mid-row.tsx", { kind: "component", lane: "ui" }),
        ...[...imported, ...unshown, ...onlyTests].map((f) => codeNode(f, client)),
      ],
      [
        edge("file:lib/db.ts", "sdk:postgres", "sdk_call", ["Pool"]),
        edge("file:app/shop/page.tsx", "file:components/cart.tsx", "import", ["Cart"]),
        edge("file:components/cart.tsx", "file:stories/price-tag.tsx", "import", ["PriceTag"]),
        edge("file:app/shop/page.tsx", "file:fixtures/basket.tsx", "import", ["Basket"]),
        edge("file:pages/orders.tsx", "file:tests/helpers/order-row.tsx", "import", ["Row"]),
        {
          ...edge("file:app/shop/page.tsx", "file:tests/helpers/typed.tsx", "import", ["Props"]),
          typeOnly: true,
        },
        edge("file:pages/api/orders.ts", "file:tests/helpers/api-only.tsx", "import", ["Row"]),
        edge("file:app/shop/page.tsx", "file:app/shop/actions.ts", "server_action_call", ["save"]),
        edge("file:app/shop/actions.ts", "file:tests/helpers/action-only.tsx", "import", ["Row"]),
        edge("file:e2e/demo/app/page.tsx", "file:e2e/demo/components/stub.tsx", "import", ["S"]),
        edge("file:app/shop/page.tsx", "file:tests/api/rows.ts", "route_call", ["GET"]),
        edge("file:tests/api/rows.ts", "file:tests/helpers/route-call-only.tsx", "import", ["Row"]),
        edge("file:app/tests/page.tsx", "file:tests/helpers/test-page-row.tsx", "import", ["Row"]),
        edge("file:app/shop/page.tsx", "file:tests/actions/save.ts", "server_action_call", [
          "save",
        ]),
        edge("file:tests/actions/save.ts", "file:tests/helpers/action-row.tsx", "import", ["Row"]),
        edge("file:instrumentation-client.ts", "file:lib/db.ts", "import", ["count"]),
        edge("file:tests/helpers/through-index.tsx", "file:tests/helpers/index.ts", "import", [
          "count",
        ]),
        edge("file:tests/helpers/through-route.tsx", "file:tests/pages/api/index.ts", "import", [
          "count",
        ]),
        edge("file:tests/helpers/through-page.tsx", "file:tests/pages/index.tsx", "import", [
          "count",
        ]),
        edge("file:tests/helpers/own-db.tsx", "file:tests/helpers/test-db.ts", "import", ["count"]),
        edge("file:tests/helpers/test-db.ts", "sdk:postgres", "sdk_call", ["Pool"]),
        edge("file:tests/helpers/imports-app-file.tsx", "file:lib/db.ts", "import", ["count"]),
        edge("file:tests/helpers/through-two.tsx", "file:tests/helpers/mid-row.tsx", "import", [
          "Row",
        ]),
        edge("file:tests/helpers/mid-row.tsx", "file:lib/db.ts", "import", ["count"]),
        edge("file:tests/helpers/through-unmapped.tsx", "file:tests/helpers/gone.ts", "import", [
          "count",
        ]),
        ...[...imported, ...unshown, ...onlyTests]
          .filter((f) => f !== "tests/helpers/imports-app-file.tsx")
          .map((f) => edge(`file:${f}`, "sdk:postgres", "sdk_call", ["Pool"])),
      ],
    );

    expect([...new Set(detectClientToServerLeaks(graph).map((l) => l.sourceRef))]).toEqual(
      [...imported, ...unshown].sort(),
    );
  });

  it("gives true repair steps for a client file's own database call", () => {
    const graph = graphWith(
      [
        codeNode("lib/users.ts"),
        codeNode("app/stats/page.tsx", { kind: "route", lane: "ui" }),
        codeNode("components/stats.tsx", {
          kind: "component",
          lane: "ui",
          directive: "use_client",
        }),
        {
          id: "table:User",
          label: "User",
          kind: "db_table",
          lane: "data",
          filePath: "prisma/schema.prisma",
          exportedSymbols: [],
        },
      ],
      [
        edge("file:components/stats.tsx", "table:User", "db_query", ["user.count"]),
        edge("file:lib/users.ts", "table:User", "db_query", ["user.findMany"]),
        edge("file:app/stats/page.tsx", "file:components/stats.tsx", "import", ["Stats"]),
      ],
    );

    const prompt = generateFixPrompts(graph).find(
      (p) => p.affectedFiles[0] === "components/stats.tsx",
    );
    expect(prompt?.title).toBe("Remove database call from client file components/stats.tsx");
    const lines = prompt?.prompt.split("\n") ?? [];
    expect(lines).toContain(
      "- GitTopo reads the source and does not run the build, so it cannot tell whether a build keeps that database call and the database client it uses out of the browser.",
    );
    expect(lines.filter((l) => /^\d\. /.test(l))).toEqual([
      "1. Remove the direct use of table `User` from `components/stats.tsx`.",
      '2. Move the database call into a dedicated API route handler or `"use server"` Server Action, and call that from `components/stats.tsx` with plain JSON-serializable arguments.',
      "3. Give `components/stats.tsx` the data it needs as props or as the return value of that server call.",
      '4. Confirm no `"use client"` file calls the database itself.',
    ]);
    expect(lines).toContain(
      "- Table `User` is also used by `lib/users.ts`. Keep those server-side uses working.",
    );
    const afterFirstLine = lines.slice(1).join("\n");
    expect(afterFirstLine).not.toContain("Loading it");
    expect(afterFirstLine).not.toContain("import type");
    expect(afterFirstLine).not.toMatch(/(wrapper around|imports|from) `prisma\/schema\.prisma`/);
  });
});

it("names the likely-only tables in the summary of a high-impact file", () => {
  const store = codeNode("lib/store.ts", { domainId: "domain:billing" });
  const orders: GraphNode = {
    id: "table:orders",
    label: "orders",
    kind: "db_table",
    lane: "data",
    exportedSymbols: [],
  };
  const pages = ["app/a/page.tsx", "app/b/page.tsx", "app/c/page.tsx"].map((file) =>
    codeNode(file, { kind: "route", lane: "ui" }),
  );
  const graph = graphWith(
    [store, orders, ...pages],
    [
      edge(store.id, "table:subscriptions", "db_query", ["subscription.findMany"]),
      edge(store.id, orders.id, "db_query", ["order.findMany"]),
      ...pages.map((page) => edge(page.id, store.id, "import", ["load"])),
    ],
  );
  const summary = (health: ReturnType<typeof scoreRepoHealth>) =>
    health.issues.find((issue) => issue.id.includes("lib/store.ts"))?.summary;
  const certain = scoreRepoHealth(graph);
  expect(summary(certain)).toMatch(/2 database tables\)/);
  expect(summary(certain)).not.toMatch(/likely/);
  for (const link of graph.edges) {
    if (link.target === "table:subscriptions") link.confidence = "inferred";
  }
  const likely = scoreRepoHealth(graph);
  expect(summary(likely)).toMatch(
    /2 database tables \(1 based only on likely queries, not proven\)/,
  );
  expect(likely.issues.map((i) => [i.id, i.pointsDeducted])).toEqual(
    certain.issues.map((i) => [i.id, i.pointsDeducted]),
  );
});

describe("area ids that include the app", () => {
  function peerGraph(leftId: string, rightId: string): GraphIR {
    const nodes: GraphIR["nodes"] = [leftId, rightId].flatMap((domainId, domainIndex) =>
      [0, 1].map((index) => ({
        id: `file:apps/web/features/peer-${domainIndex}/m${index}.ts`,
        label: `m${index}.ts`,
        kind: "service" as const,
        lane: "domain" as const,
        filePath: `apps/web/features/peer-${domainIndex}/m${index}.ts`,
        domainId,
        exportedSymbols: [`m${domainIndex}${index}`],
      })),
    );
    const edges: GraphIR["edges"] = [
      ["file:apps/web/features/peer-0/m0.ts", "file:apps/web/features/peer-1/m0.ts"],
      ["file:apps/web/features/peer-0/m1.ts", "file:apps/web/features/peer-1/m1.ts"],
      ["file:apps/web/features/peer-1/m0.ts", "file:apps/web/features/peer-0/m0.ts"],
      ["file:apps/web/features/peer-1/m1.ts", "file:apps/web/features/peer-0/m1.ts"],
    ].map(([source, target], index) => ({
      id: `e-${index}`,
      source: source ?? "",
      target: target ?? "",
      kind: "import" as const,
      confidence: "deterministic" as const,
      symbols: ["value"],
    }));
    return {
      schemaVersion: GRAPH_IR_SCHEMA_VERSION,
      repo: {
        owner: "acme",
        name: "areas",
        commitSha: "6666666666666666666666666666666666666666",
      },
      generatedAt: "2026-12-09T00:00:00.000Z",
      analyzerVersion: "0.1.0",
      redacted: false,
      stats: { totalFiles: 4, totalNodes: 4, totalEdges: 4, truncated: false },
      domains: [
        { id: leftId, label: "Left", lane: "domain", nodeCount: 2 },
        { id: rightId, label: "Right", lane: "domain", nodeCount: 2 },
      ],
      nodes,
      edges,
    };
  }

  it("keeps shared-foundation and peer-area scores when the area id includes the app", () => {
    const sharedOld = scoreRepoHealth(peerGraph("domain:ui", "domain:checkout"));
    const sharedNew = scoreRepoHealth(peerGraph("domain:apps:web:ui", "domain:apps:web:checkout"));
    expect(sharedOld.issues.filter((issue) => issue.category === "cross_domain_tangle")).toEqual(
      [],
    );
    expect(sharedNew.score).toBe(sharedOld.score);
    expect(sharedNew.issues.map((issue) => issue.category)).toEqual(
      sharedOld.issues.map((issue) => issue.category),
    );

    const peerOld = scoreRepoHealth(peerGraph("domain:billing", "domain:invoices"));
    const peerNew = scoreRepoHealth(
      peerGraph("domain:apps:web:billing", "domain:apps:web:invoices"),
    );
    expect(peerOld.issues.some((issue) => issue.category === "cross_domain_tangle")).toBe(true);
    expect(peerNew.score).toBe(peerOld.score);
    expect(peerNew.issues.map((issue) => issue.category)).toEqual(
      peerOld.issues.map((issue) => issue.category),
    );
  });
});

describe("the words of the client-to-server check", () => {
  // GitTopo reads source files and never runs the app's build, so no text of the check may say what
  // a build, a bundler or a browser bundle does or contains, or that code is or is not shipped.
  const BUILD_CLAIM_RE =
    /bundl|\bship|browser builds?\b|in(to)? the browser bundle|pulls that server code|can run only on the server/i;
  const LIMIT =
    "GitTopo reads the source and does not run the build, so it cannot tell whether a build keeps that server code out of the browser.";
  const client = "file:components/panel.tsx";
  const clientNode = codeNode("components/panel.tsx", {
    kind: "component",
    lane: "ui",
    directive: "use_client",
  });
  const sdkNode = (id: string, label: string): GraphNode => ({
    id,
    label,
    kind: "external_sdk",
    lane: "external",
    exportedSymbols: [],
  });
  const table = (label: string): GraphNode => ({
    id: `table:${label}`,
    label,
    kind: "db_table",
    lane: "data",
    filePath: "prisma/schema.prisma",
    exportedSymbols: [],
  });
  const likely = (e: GraphEdge): GraphEdge => ({
    ...e,
    id: `${e.id}:likely`,
    confidence: "inferred",
  });

  const cases: Record<string, GraphIR> = {
    "names from a file that uses a server client": graphWith(
      [clientNode, codeNode("lib/checker/utils.ts"), sdkNode("sdk:upstash-redis", "Upstash Redis")],
      [
        edge("file:lib/checker/utils.ts", "sdk:upstash-redis", "sdk_call", ["Redis"]),
        edge(client, "file:lib/checker/utils.ts", "import", ["regionFormatter", "getTimingPhases"]),
      ],
    ),
    "a dynamic import of a file with a server-only mark": graphWith(
      [clientNode, codeNode("docs/search.js", { serverOnly: true })],
      [edge(client, "file:docs/search.js", "import", ["import()"])],
    ),
    "a side-effect import of a file that queries a table": graphWith(
      [clientNode, codeNode("lib/seed.ts"), table("User")],
      [
        edge("file:lib/seed.ts", "table:User", "db_query", ["user.create"]),
        edge(client, "file:lib/seed.ts", "import", ["*"]),
      ],
    ),
    "a proven server client next to a likely query": graphWith(
      [clientNode, codeNode("lib/lookup.ts"), table("Order")],
      [
        likely(edge("file:lib/lookup.ts", "table:Order", "db_query", ["order.findMany"])),
        edge("file:lib/lookup.ts", "sdk:prisma", "sdk_call", ["PrismaClient"]),
        edge(client, "file:lib/lookup.ts", "import", ["lookup"]),
      ],
    ),
    "only a likely query": graphWith(
      [clientNode, codeNode("lib/lookup.ts"), table("Order")],
      [
        likely(edge("file:lib/lookup.ts", "table:Order", "db_query", ["order.findMany"])),
        edge(client, "file:lib/lookup.ts", "import", ["lookup"]),
      ],
    ),
    "a database call in the client file": graphWith(
      [clientNode, table("User")],
      [edge(client, "table:User", "db_query", ["user.count"])],
    ),
    "a table object import": graphWith(
      [clientNode, table("User")],
      [edge(client, "table:User", "db_query", ["User"])],
    ),
    "an API route import": graphWith(
      [clientNode, codeNode("app/api/x/route.ts", { kind: "api_route", lane: "api" })],
      [edge(client, "file:app/api/x/route.ts", "import", ["GET"])],
    ),
    "a Prisma client": graphWith(
      [clientNode],
      [edge(client, "sdk:prisma", "sdk_call", ["PrismaClient"])],
    ),
    "a Twilio client": graphWith(
      [clientNode, sdkNode("sdk:twilio", "Twilio")],
      [edge(client, "sdk:twilio", "sdk_call", ["twilio"])],
    ),
  };

  function textsOf(graph: GraphIR): string[] {
    const health = scoreRepoHealth(graph);
    return [
      health.summary,
      ...health.issues.flatMap((i) => [i.title, i.summary]),
      ...generateFixPrompts(graph, health).flatMap((p) => [p.title, p.estimatedImpact, p.prompt]),
      generateCompactAgentContext(graph),
      ...detectClientToServerLeaks(graph).map((l) => l.queryNote ?? ""),
    ];
  }

  it.each(Object.entries(cases))("states only what the source shows for %s", (_name, graph) => {
    expect(detectClientToServerLeaks(graph)).toHaveLength(1);
    for (const text of textsOf(graph)) expect(text).not.toMatch(BUILD_CLAIM_RE);
  });

  it("names the imported names, what makes the file server code, what GitTopo cannot tell, and what to do", () => {
    const summaryOf = (name: string) => scoreRepoHealth(cases[name] as GraphIR).issues[0]?.summary;
    expect(summaryOf("names from a file that uses a server client")).toBe(
      `"use client" file components/panel.tsx imports lib/checker/utils.ts, which holds server code: it loads the server client Upstash Redis. Names in its imports of lib/checker/utils.ts: getTimingPhases and regionFormatter. ${LIMIT} To be safe, keep the server code in a file that no "use client" file imports or loads; if the imported code runs server code itself, call it through a server route or Server Action instead.`,
    );
    expect(summaryOf("a side-effect import of a file that queries a table")).toBe(
      `"use client" file components/panel.tsx loads lib/seed.ts, which holds server code: it queries User. ${LIMIT} To be safe, keep the server code in a file that no "use client" file imports or loads.`,
    );
    expect(summaryOf("a proven server client next to a likely query")).toBe(
      `"use client" file components/panel.tsx imports lib/lookup.ts. Names in its imports of lib/lookup.ts: lookup. The query to Order is likely, not proven. lib/lookup.ts holds server code because it loads the server client Prisma. ${LIMIT} To be safe, keep the server code in a file that no "use client" file imports or loads; if the imported code runs server code itself, call it through a server route or Server Action instead.`,
    );
    expect(
      generateCompactAgentContext(
        cases["a proven server client next to a likely query"] as GraphIR,
      ),
    ).toContain(
      "  - `components/panel.tsx` -> `lib/lookup.ts` (`lookup`) The query to Order is likely, not proven. lib/lookup.ts holds server code because it loads the server client Prisma.",
    );
    expect(summaryOf("only a likely query")).toBe(
      '"use client" file components/panel.tsx imports lib/lookup.ts. The query to Order is likely, not proven. This is the only evidence of a leak.',
    );
    expect(summaryOf("a Prisma client")).toBe(
      '"use client" file components/panel.tsx loads Prisma, which GitTopo counts as a server client. The map holds these names for that link: PrismaClient. PrismaClient and the Prisma driver adapters open database connections. GitTopo does not count Prisma\'s enums, types or the Prisma namespace as server code.',
    );
    expect(summaryOf("a Twilio client")).toBe(
      '"use client" file components/panel.tsx loads Twilio, which GitTopo counts as a server client. The map holds these names for that link: twilio. The Twilio client needs Node\'s file and network modules.',
    );
  });

  it("words a possible leak by the import form only where the map can show it", () => {
    const named = graphWith(
      [clientNode, codeNode("lib/lookup.ts"), table("Order")],
      [
        likely(edge("file:lib/lookup.ts", "table:Order", "db_query", ["order.findMany"])),
        edge(client, "file:lib/lookup.ts", "import", ["import()"]),
      ],
    );
    const hidden: GraphIR = { ...named, redacted: true };
    const first = (graph: GraphIR) => ({
      summary: scoreRepoHealth(graph).issues[0]?.summary,
      prompt: generateFixPrompts(graph)[0]?.prompt.split("\n")[0],
    });
    expect(first(named)).toEqual({
      summary:
        '"use client" file components/panel.tsx loads lib/lookup.ts with a dynamic import(). The query to Order is likely, not proven. This is the only evidence of a leak.',
      prompt:
        'Check the possible client-to-server leak where `components/panel.tsx` (`"use client"`) loads `lib/lookup.ts` with a dynamic import() (line 3).',
    });
    expect(first(hidden)).toEqual({
      summary:
        '"use client" file components/panel.tsx imports lib/lookup.ts. The query to Order is likely, not proven. This is the only evidence of a leak.',
      prompt:
        'Check the possible client-to-server leak where `components/panel.tsx` (`"use client"`) imports `lib/lookup.ts` (line 3).',
    });
  });

  it("words a proven leak by the import form only where the map can show it", () => {
    const named = graphWith(
      [clientNode, codeNode("lib/lookup.ts"), table("Order")],
      [
        edge("file:lib/lookup.ts", "table:Order", "db_query", ["order.findMany"]),
        edge(client, "file:lib/lookup.ts", "import", ["import()"]),
      ],
    );
    const hidden: GraphIR = { ...named, redacted: true };
    const first = (graph: GraphIR) => scoreRepoHealth(graph).issues[0]?.summary;
    expect(first(named)).toBe(
      '"use client" file components/panel.tsx loads lib/lookup.ts with a dynamic import(), which holds server code: it queries Order. GitTopo reads the source and does not run the build, so it cannot tell whether a build keeps that server code out of the browser. To be safe, keep the server code in a file that no "use client" file imports or loads.',
    );
    expect(first(hidden)).toBe(
      '"use client" file components/panel.tsx imports lib/lookup.ts, which holds server code: it queries Order. GitTopo reads the source and does not run the build, so it cannot tell whether a build keeps that server code out of the browser. To be safe, keep the server code in a file that no "use client" file imports or loads.',
    );
  });

  it("keeps a server client's names in the repair prompt of a hidden map, which keeps them readable", () => {
    const named = graphWith(
      [
        clientNode,
        {
          id: "sdk:postgres",
          label: "PostgreSQL",
          kind: "external_sdk",
          lane: "external",
          exportedSymbols: [],
        },
      ],
      [edge(client, "sdk:postgres", "sdk_call", ["Pool"])],
    );
    const hidden: GraphIR = { ...named, redacted: true };
    for (const graph of [named, hidden]) {
      expect(generateFixPrompts(graph)[0]?.prompt.split("\n")[0]).toBe(
        'Fix the client-to-server boundary leak where `components/panel.tsx` (`"use client"`) loads `PostgreSQL` (names the map holds for that link: `Pool`) (line 3).',
      );
    }
  });

  it("names no import form for a link to an API route on a map with hidden names", () => {
    const route = codeNode("app/api/x/route.ts", { kind: "api_route", lane: "api" });
    const rest = "directly instead of calling it over HTTP or a Server Action.";
    for (const [symbols, how] of [
      [["*"], "loads API route app/api/x/route.ts"],
      [["import()"], "loads API route app/api/x/route.ts with a dynamic import()"],
      [["GET"], "imports API route app/api/x/route.ts"],
    ] as const) {
      const named = graphWith(
        [clientNode, route],
        [edge(client, route.id, "import", [...symbols])],
      );
      const hidden: GraphIR = { ...named, redacted: true };
      expect(scoreRepoHealth(named).issues[0]?.summary).toBe(
        `"use client" file components/panel.tsx ${how} ${rest}`,
      );
      expect(scoreRepoHealth(hidden).issues[0]?.summary).toBe(
        `"use client" file components/panel.tsx imports API route app/api/x/route.ts ${rest}`,
      );
    }
  });

  it("lists a server client's names in the summary of a map with readable names only", () => {
    const named = graphWith(
      [
        clientNode,
        {
          id: "sdk:postgres",
          label: "PostgreSQL",
          kind: "external_sdk",
          lane: "external",
          exportedSymbols: [],
        },
      ],
      [edge(client, "sdk:postgres", "sdk_call", ["Pool"])],
    );
    const hidden: GraphIR = { ...named, redacted: true };
    const reason = "PostgreSQL drivers open network connections with database credentials.";
    expect(scoreRepoHealth(named).issues[0]?.summary).toBe(
      `"use client" file components/panel.tsx loads PostgreSQL, which GitTopo counts as a server client. The map holds these names for that link: Pool. ${reason}`,
    );
    expect(scoreRepoHealth(hidden).issues[0]?.summary).toBe(
      `"use client" file components/panel.tsx loads PostgreSQL, which GitTopo counts as a server client. ${reason}`,
    );
  });

  it("gives repair prompts the same limit and an impact line that names no bundle", () => {
    const promptOf = (name: string) => generateFixPrompts(cases[name] as GraphIR)[0];
    const lines = (name: string) => promptOf(name)?.prompt.split("\n") ?? [];
    expect(lines("names from a file that uses a server client")).toEqual(
      expect.arrayContaining([
        "- `lib/checker/utils.ts` holds server code: it loads the server client Upstash Redis.",
        "- GitTopo reads the source and does not run the build, so it cannot tell whether a build keeps the server code of `lib/checker/utils.ts` out of the browser.",
        "- Run your typecheck, test suite, and production build to confirm nothing regressed.",
      ]),
    );
    expect(lines("a dynamic import of a file with a server-only mark")).toContain(
      '- `docs/search.js` holds server code: it has a server-only mark (it loads "server-only" or one of the Node.js built-in modules GitTopo counts as server only, such as fs or net).',
    );
    expect(lines("a Twilio client")).toEqual(
      expect.arrayContaining([
        "- `Twilio` is a server client. The Twilio client needs Node's file and network modules.",
        "- GitTopo reads the source and does not run the build, so it cannot tell whether a build keeps the server code of `Twilio` out of the browser.",
      ]),
    );
    expect(promptOf("names from a file that uses a server client")?.estimatedImpact).toBe(
      'Removes 1 client-to-server leak · keeps server code out of "use client" files',
    );
  });

  it("keeps every server client reason to what the client does, not what a build does", () => {
    for (const rule of SERVER_CLIENT_RULES) expect(rule.reason).not.toMatch(BUILD_CLAIM_RE);
  });
});
