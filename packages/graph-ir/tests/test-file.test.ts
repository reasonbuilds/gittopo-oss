import { describe, expect, it } from "vitest";
import {
  GRAPH_IR_SCHEMA_VERSION,
  type GraphEdge,
  type GraphIR,
  GraphIRSchema,
  type GraphNode,
  applyUtilityScoring,
  computeBlastRadius,
  computePrArchitectureDiff,
  countTestClientFilesLeftOut,
  describeTestClientFilesLeftOut,
  describeTestFilesLeftOut,
  detectClientToServerLeaks,
  detectCrossDomainTangles,
  generateCompactAgentContext,
  generateFixPrompts,
  isServedByNextjs,
  isTestMaterialPath,
  parseGraphIR,
  scoreRepoHealth,
  sharedHelperIds,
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

function hide(ir: GraphIR): GraphIR {
  const ids = new Map(ir.nodes.map((item, index) => [item.id, `file:redacted/${index}.ts`]));
  const hidden = (id: string) => (id.startsWith("file:") ? (ids.get(id) ?? id) : id);
  return {
    ...ir,
    redacted: true,
    nodes: ir.nodes.map((item, index) =>
      item.filePath
        ? {
            ...item,
            id: hidden(item.id),
            label: `${index}.ts`,
            filePath: `redacted/${index}.ts`,
          }
        : item,
    ),
    edges: ir.edges.map((link) => ({
      ...link,
      id: `${hidden(link.source)}->${hidden(link.target)}:${link.kind}`,
      source: hidden(link.source),
      target: hidden(link.target),
    })),
  };
}

/** Hides names as the analyzer does: it also marks `testMaterial` by the path rule. */
function hideAsAnalyzer(ir: GraphIR): GraphIR {
  const hidden = hide(ir);
  return {
    ...hidden,
    nodes: hidden.nodes.map((item, index) =>
      isTestMaterialPath(ir.nodes[index]?.filePath ?? "") ? { ...item, testMaterial: true } : item,
    ),
  };
}

/** What the score says, without the file names that hiding changes. */
function answers(ir: GraphIR) {
  const health = scoreRepoHealth(ir);
  return {
    score: health.score,
    grade: health.grade,
    metrics: health.metrics,
    issues: health.issues.map((issue) => [issue.category, issue.severity, issue.pointsDeducted]),
    leaks: detectClientToServerLeaks(ir).length,
  };
}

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
    const marked = scoreRepoHealth(hide(payGraph(true)));
    expect(marked.metrics.highBlastRadiusFiles).toBe(0);
    expect(marked.metrics.testFilesLeftOut).toBe(8);
    expect(scoreRepoHealth(hide(payGraph(false))).metrics.highBlastRadiusFiles).toBe(1);
  });

  it("counts a test file as left out only when it imports a file that would have been counted", () => {
    const views = Array.from({ length: 8 }, (_, index) => `src/views/view-${index}.ts`);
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
        node("src/lib/utils.ts"),
        ...views.map((filePath) => node(filePath)),
        node("src/checks/helper.ts", "service", { testFile: true }),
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
        ...views.map((filePath) => edge(filePath, "src/lib/utils.ts")),
        edge("src/checks/helper.ts", "src/lib/utils.ts"),
      ],
    );
    expect(sharedHelperIds(ir).has("file:src/lib/utils.ts")).toBe(true);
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
  it("never makes a marked test file high-impact, even when real code imports it", () => {
    const pages = Array.from({ length: 8 }, (_, index) => `app/p${index}/page.tsx`);
    const make = (marked: boolean) =>
      graph(
        [
          node("src/fake-store.ts", "service", marked ? { testFile: true } : {}),
          ...pages.map((page) => node(page, "route")),
        ],
        pages.map((page) => edge(page, "src/fake-store.ts")),
      );
    const flagged = (ir: GraphIR) =>
      scoreRepoHealth(ir).issues.some(
        (issue) => issue.id === "high_blast_radius:src/fake-store.ts",
      );
    expect(flagged(make(false))).toBe(true);
    expect(flagged(make(true))).toBe(false);
  });

  it("does not list a changed test file among the tests its own change touches", () => {
    const ir = graph(
      [
        node("src/pay.ts"),
        node("src/checks/shared.ts", "service", { testFile: true }),
        node("src/checks/pay.ts", "service", { testFile: true }),
      ],
      [
        edge("src/checks/pay.ts", "src/checks/shared.ts"),
        edge("src/checks/shared.ts", "src/pay.ts"),
      ],
    );
    expect(
      computeBlastRadius(ir, { changedNodeIds: ["file:src/checks/shared.ts"] }).testImpact,
    ).toEqual({
      nodeIds: ["file:src/checks/pay.ts"],
      note: "1 test file is touched by this change.",
    });
    expect(
      computeBlastRadius(ir, {
        changedNodeIds: ["file:src/checks/shared.ts", "file:src/checks/pay.ts"],
      }).testImpact,
    ).toBeUndefined();
  });

  const moneyTests = Array.from(
    { length: 6 },
    (_, index) => `lib/shared/__tests__/money-${index}.test.ts`,
  );

  function moneyGraph(marked: boolean): GraphIR {
    return graph(
      [
        node("lib/orders.ts"),
        node("lib/shared/money.ts"),
        node("app/orders/page.tsx", "route"),
        ...moneyTests.map((filePath) =>
          node(filePath, "service", marked ? { testFile: true } : {}),
        ),
      ],
      [
        edge("lib/orders.ts", "lib/shared/money.ts"),
        edge("lib/shared/money.ts", "lib/orders.ts"),
        edge("app/orders/page.tsx", "lib/shared/money.ts"),
        ...moneyTests.map((filePath) => edge(filePath, "lib/shared/money.ts")),
      ],
    );
  }

  it("does not let links from marked test files make a file a shared helper, so a real import loop stays found", () => {
    const marked = moneyGraph(true);
    const plain = moneyGraph(false);
    expect(sharedHelperIds(plain).has("file:lib/shared/money.ts")).toBe(true);
    expect(sharedHelperIds(marked).has("file:lib/shared/money.ts")).toBe(false);

    const loop = (ir: GraphIR) =>
      scoreRepoHealth(ir).issues.some((issue) => issue.category === "circular_dep");
    expect(loop(plain)).toBe(false);
    expect(loop(marked)).toBe(true);

    const written = applyUtilityScoring(marked).nodes.find(
      (item) => item.id === "file:lib/shared/money.ts",
    );
    expect(written?.isUtility).toBe(true);
  });

  it("leaves marked test files out of every count of the files that use a high-impact file", () => {
    const callers = Array.from({ length: 8 }, (_, index) => `src/orders/step-${index}.ts`);
    const tests = Array.from({ length: 3 }, (_, index) => `src/checks/pay-${index}.ts`);
    const make = (marked: boolean) =>
      graph(
        [
          node("src/pay.ts"),
          ...callers.map((filePath) => node(filePath)),
          ...tests.map((filePath) => node(filePath, "service", marked ? { testFile: true } : {})),
        ],
        [...callers, ...tests].map((filePath) => edge(filePath, "src/pay.ts")),
      );

    const ir = make(true);
    const health = scoreRepoHealth(ir);
    const issue = health.issues.find((item) => item.id === "high_blast_radius:src/pay.ts");
    expect(issue?.title).toBe("High-impact file: src/pay.ts used by 8 files");
    expect(issue?.summary).toBe(
      "Editing src/pay.ts affects 8 dependent files (8 connected items total).",
    );
    expect(issue?.impactCount).toBe(8);

    const context = generateCompactAgentContext(ir, health);
    expect(context).toContain("- `src/pay.ts`: used by 8 dependent files.");
    expect(context).toContain(
      "- Imports from test files do not count toward high-impact files. 3 test files were left out.",
    );
    const prompt = generateFixPrompts(ir, health).find(
      (item) => item.issueId === "high_blast_radius:src/pay.ts",
    );
    expect(prompt?.estimatedImpact).toBe("Isolates 8 connected files");
    expect(prompt?.prompt).toContain("- Direct callers (8):");

    const plain = scoreRepoHealth(make(false));
    expect(plain.issues.find((item) => item.id === "high_blast_radius:src/pay.ts")?.title).toBe(
      "High-impact file: src/pay.ts used by 11 files",
    );
    expect(generateCompactAgentContext(make(false), plain)).not.toContain("left out");
  });

  it("gives a marked test file the same answers with hidden names as with real names", () => {
    const pageTests = Array.from(
      { length: 7 },
      (_, index) => `src/__tests__/case-${index}.test.ts`,
    );
    const payTests = (marked: boolean) =>
      graph(
        [
          node("src/pay.ts"),
          node("app/pay/page.tsx", "route"),
          ...pageTests.map((filePath) =>
            node(filePath, "service", marked ? { testFile: true } : {}),
          ),
        ],
        [
          edge("app/pay/page.tsx", "src/pay.ts"),
          ...pageTests.map((filePath) => edge(filePath, "src/pay.ts")),
        ],
      );
    const table: GraphNode = {
      id: "table:user",
      label: "User",
      kind: "db_table",
      lane: "data",
      exportedSymbols: [],
    };
    const clientTest = (marked: boolean) =>
      graph(
        [
          table,
          node("components/__tests__/widget.test.tsx", "component", {
            lane: "ui",
            directive: "use_client",
            ...(marked ? { testFile: true } : {}),
          }),
        ],
        [
          {
            id: "widget->user",
            source: "file:components/__tests__/widget.test.tsx",
            target: "table:user",
            kind: "db_query",
            confidence: "deterministic",
            symbols: ["prisma.user.count"],
          },
        ],
      );

    for (const make of [payTests, moneyGraph, clientTest]) {
      const named = make(true);
      expect(answers(hideAsAnalyzer(named))).toEqual(answers(named));
    }
    expect(answers(hide(payTests(false))).metrics.highBlastRadiusFiles).toBe(1);
    expect(answers(payTests(true)).metrics.highBlastRadiusFiles).toBe(0);
    expect(answers(hide(moneyGraph(true))).issues).toContainEqual(["circular_dep", "high", 8]);
    expect(answers(hide(clientTest(false))).leaks).toBe(1);
    expect(answers(clientTest(true)).leaks).toBe(0);
    expect(answers(hideAsAnalyzer(clientTest(true))).leaks).toBe(0);
    expect(answers(hide(clientTest(true))).leaks).toBe(1);
  });

  const userTable: GraphNode = {
    id: "table:user",
    label: "User",
    kind: "db_table",
    lane: "data",
    exportedSymbols: [],
  };

  function query(source: string): GraphEdge {
    return {
      id: `${source}->user`,
      source: `file:${source}`,
      target: "table:user",
      kind: "db_query",
      confidence: "deterministic",
      symbols: ["prisma.user.count"],
    };
  }

  /**
   * Marked client files that query the database. A page, a layout, instrumentation-client.ts, an
   * API route and a plain module each import one, the last through a marked test file. Only marked
   * tests import another, nothing imports a third, and an unmarked file in a fixtures folder
   * imports the last.
   */
  function clientTests(): GraphIR {
    const client = { lane: "ui", directive: "use_client", testFile: true } as const;
    const files = [
      "components/__tests__/widget.tsx",
      "components/frame.test.tsx",
      "components/__tests__/probe.ts",
      "components/__tests__/api-row.tsx",
      "components/__tests__/chained.tsx",
      "components/__tests__/only-tests.tsx",
      "components/__tests__/idle.tsx",
      "components/__tests__/fixture-only.tsx",
    ];
    return graph(
      [
        userTable,
        node("app/page.tsx", "route"),
        node("app/layout.tsx", "component", { lane: "ui" }),
        node("instrumentation-client.ts"),
        node("app/api/rows/route.ts", "api_route", { lane: "api" }),
        node("lib/report.ts"),
        node("lib/__tests__/report.test.ts", "service", { testFile: true }),
        node("components/__tests__/widget.test.tsx", "component", { testFile: true }),
        node("fixtures/setup.tsx", "component", { lane: "ui" }),
        ...files.map((filePath) => node(filePath, "component", client)),
      ],
      [
        edge("app/page.tsx", "components/__tests__/widget.tsx"),
        edge("app/layout.tsx", "components/frame.test.tsx"),
        edge("instrumentation-client.ts", "components/__tests__/probe.ts"),
        edge("app/api/rows/route.ts", "components/__tests__/api-row.tsx"),
        edge("lib/report.ts", "lib/__tests__/report.test.ts"),
        edge("lib/__tests__/report.test.ts", "components/__tests__/chained.tsx"),
        edge("components/__tests__/widget.test.tsx", "components/__tests__/only-tests.tsx"),
        edge("fixtures/setup.tsx", "components/__tests__/fixture-only.tsx"),
        ...files.map((filePath) => query(filePath)),
      ],
    );
  }

  it("checks a marked client file that any file outside tests imports, with real names and with hidden names", () => {
    const named = clientTests();
    const leaks = (ir: GraphIR) =>
      detectClientToServerLeaks(ir)
        .map((leak) => named.nodes[ir.nodes.findIndex((item) => item.id === leak.sourceNodeId)])
        .map((item) => item?.filePath)
        .sort();
    const imported = [
      "components/__tests__/api-row.tsx",
      "components/__tests__/chained.tsx",
      "components/__tests__/probe.ts",
      "components/__tests__/widget.tsx",
      "components/frame.test.tsx",
    ];

    expect(leaks(named)).toEqual(imported);
    expect(leaks(hideAsAnalyzer(named))).toEqual(imported);
  });

  it("never treats a file Next.js serves as a route as test material, even when the map marks it", () => {
    const client = { lane: "ui", directive: "use_client" } as const;
    const routes = ["app/try/page.tsx", "app/tests/page.tsx", "pages/about.test.js"];
    const map = graph(
      [
        userTable,
        node("app/try/page.tsx", "route", { ...client, testFile: true }),
        node("app/tests/page.tsx", "route", client),
        node("pages/about.test.js", "route", client),
      ],
      routes.map((filePath) => query(filePath)),
    );
    expect(
      detectClientToServerLeaks(map)
        .map((leak) => leak.sourceRef)
        .sort(),
    ).toEqual([...routes].sort());
  });

  it("lets the path, not a mark, decide what is test material on a map with real names", () => {
    const only = node("components/__tests__/only.ts", "component", {
      lane: "ui",
      directive: "use_client",
      testFile: true,
    });
    const alone = node("components/widget.tsx", "component", {
      lane: "ui",
      directive: "use_client",
    });
    for (const mark of [
      { testMaterial: true },
      { testFile: true },
      { testMaterial: true, testFile: true },
    ]) {
      const map = graph(
        [userTable, only, node("lib/x.ts", "service", mark), { ...alone, ...mark }],
        [
          edge("lib/x.ts", "components/__tests__/only.ts"),
          query("components/__tests__/only.ts"),
          query("components/widget.tsx"),
        ],
      );
      expect([mark, leakSources(map, map)]).toEqual([
        mark,
        ["components/__tests__/only.ts", "components/widget.tsx"],
      ]);
      expect(countTestClientFilesLeftOut(map)).toBe(0);
    }
  });

  it("serves every routing, route handler, pages/api and metadata file, unless a test folder holds the app", () => {
    const served = [
      "app/api/test/route.ts",
      "pages/api/tests/ping.ts",
      "pages/api/health.test.ts",
      "app/stories/opengraph-image.tsx",
      "app/fixtures/sitemap.ts",
      "apps/web/app/(ee)/api/stripe/integration/webhook/test/route.ts",
      "apps/web/app/api/v3/workflows/[workflowId]/test/route.ts",
      "apps/web/src/app/api/checker/test/http/route.ts",
      "templates/website/src/app/(frontend)/next/seed/route.ts",
      "apps/web/pages/api/book/recurring-event.test.ts",
      "app/tests/twitter-image.jsx",
      "app/mocks/icon2.tsx",
      "app/stories/apple-icon.js",
      "app/fixtures/robots.ts",
      "app/fixtures/manifest.ts",
      "app/e2e/global-not-found.tsx",
      "app/tests/(group)/@slot/default.tsx",
      "src/app/tests/forbidden.tsx",
      "app/tests/unauthorized.tsx",
      "app/tests/layout.tsx",
      "app/tests/page.jsx",
      "app/tests/loading.js",
      "app/mocks/not-found.tsx",
      "app/mocks/error.tsx",
      "app/mocks/global-error.tsx",
      "app/stories/template.tsx",
      "pages/tests/about.tsx",
      "pages/stories/card.jsx",
      "pages/fixtures/demo.js",
      "app/stories/tsx/opengraph-image1.tsx",
      "app/tests/ts/twitter-image3.ts",
      "app/tests/opengraph-image12.tsx",
      "app/tests/icon12.tsx",
      "app/tests/apple-icon10.tsx",
      "lib/a.test.ts/pages/b.test.tsx",
    ];
    const notServed = [
      "test/admin-bar/app/(payload)/api/graphql/route.ts",
      "tools/bundler-tests/fixture/app/api/check/route.ts",
      "packages/registry/test/fixtures/frameworks/next-pages/pages/api/hello.ts",
      "test/drizzle-kit-runtime/instrumentation.js",
      "app/__tests__/route.ts",
      "app/tests/route.test.ts",
      "app/tests/opengraph-image.test.tsx",
      "app/stories/robots.txt.ts",
      "app/stories/icon-dark.tsx",
      "components/__tests__/sitemap.ts",
      "tests/middleware.ts",
      "pages/fixtures/about.js.test.mjs",
      "app/__tests__/myapp/page.tsx",
      "app/tests/_parts/page.tsx",
      "app/tests/route.ts.test.ts",
      "app/tests/pages/foo.tsx",
      "app/tests/page-ts",
    ];
    for (const filePath of served) {
      expect([filePath, isServedByNextjs(filePath), isTestMaterialPath(filePath)]).toEqual([
        filePath,
        true,
        false,
      ]);
    }
    for (const filePath of notServed) {
      expect([filePath, isServedByNextjs(filePath), isTestMaterialPath(filePath)]).toEqual([
        filePath,
        false,
        true,
      ]);
    }

    const client = { lane: "ui", directive: "use_client" } as const;
    const map = graph(
      [
        userTable,
        node("app/api/test/route.ts", "api_route", { lane: "api" }),
        node("test/app/api/check/route.ts", "api_route", { lane: "api" }),
        node("components/__tests__/served-user.tsx", "component", client),
        node("components/__tests__/test-app-user.tsx", "component", client),
      ],
      [
        edge("app/api/test/route.ts", "components/__tests__/served-user.tsx"),
        edge("test/app/api/check/route.ts", "components/__tests__/test-app-user.tsx"),
        query("components/__tests__/served-user.tsx"),
        query("components/__tests__/test-app-user.tsx"),
      ],
    );
    expect(leakSources(map, map)).toEqual(["components/__tests__/served-user.tsx"]);
    expect(leakSources(map, hideAsAnalyzer(map))).toEqual(leakSources(map, map));
    expect(countTestClientFilesLeftOut(hideAsAnalyzer(map))).toBe(1);
  });

  it("leaves links from marked test files out of the count of links between features, with hidden names too", () => {
    const make = (marked: boolean) =>
      graph(
        [
          node("src/orders/place.ts", "service", { domainId: "domain:orders" }),
          node("src/billing/charge.ts", "service", { domainId: "domain:billing" }),
          node("src/orders/__tests__/charge.test.ts", "service", {
            domainId: "domain:orders",
            ...(marked ? { testFile: true } : {}),
          }),
        ],
        [
          edge("src/orders/place.ts", "src/billing/charge.ts"),
          edge("src/orders/__tests__/charge.test.ts", "src/billing/charge.ts"),
        ],
      );
    const count = (ir: GraphIR) => detectCrossDomainTangles(ir).crossDomainEdgeCount;
    expect(count(make(true))).toBe(1);
    expect(count(hide(make(true)))).toBe(1);
    expect(count(hide(make(false)))).toBe(2);
  });

  it("leaves marked test files out of the files a leak repair names as other users", () => {
    const tests = [1, 2, 3].map((index) => `lib/__tests__/db-${index}.test.ts`);
    const make = (marked: boolean) =>
      graph(
        [
          userTable,
          node("lib/db.ts", "service", { serverOnly: true }),
          node("components/stats.tsx", "component", { lane: "ui", directive: "use_client" }),
          node("app/api/orders/route.ts", "api_route", { lane: "api" }),
          ...tests.map((filePath) => node(filePath, "service", marked ? { testFile: true } : {})),
        ],
        [
          edge("components/stats.tsx", "lib/db.ts"),
          edge("app/api/orders/route.ts", "lib/db.ts"),
          ...tests.map((filePath) => edge(filePath, "lib/db.ts")),
        ],
      );
    const line = (ir: GraphIR) =>
      generateFixPrompts(ir)
        .find((item) => item.category === "boundary_leak")
        ?.prompt.split("\n")
        .find((text) => text.includes("is also used by"));
    expect(line(make(true))).toBe(
      "- `lib/db.ts` is also used by `app/api/orders/route.ts`. Keep its server exports backward-compatible.",
    );
    expect(line(make(false))).toBe(
      "- `lib/db.ts` is also used by `app/api/orders/route.ts`, `lib/__tests__/db-1.test.ts`, `lib/__tests__/db-2.test.ts`, `lib/__tests__/db-3.test.ts`. Keep its server exports backward-compatible.",
    );
  });
  /** The marked client files of clientTests that no recorded import from outside tests reaches. */
  const leftOut = [
    "components/__tests__/fixture-only.tsx",
    "components/__tests__/idle.tsx",
    "components/__tests__/only-tests.tsx",
  ];

  /** Hides names as the analyzer does, and marks files that are test material by folder or name. */
  function hideWithMaterial(ir: GraphIR, material: string[]): GraphIR {
    const hidden = hide(ir);
    return {
      ...hidden,
      nodes: hidden.nodes.map((item, index) =>
        material.includes(ir.nodes[index]?.filePath ?? "") ? { ...item, testMaterial: true } : item,
      ),
    };
  }

  function leakSources(named: GraphIR, ir: GraphIR): string[] {
    return detectClientToServerLeaks(ir)
      .map((leak) => named.nodes[ir.nodes.findIndex((item) => item.id === leak.sourceNodeId)])
      .map((item) => item?.filePath ?? "")
      .sort();
  }

  it("says how many client files in tests the client-to-server check left out, with real and with hidden names", () => {
    const named = clientTests();
    const sentence = describeTestClientFilesLeftOut(3);
    expect(sentence).toBe(
      "The client-to-server check left out 3 client files in tests, stories or fixtures, because this map records no import of them from outside such files.",
    );
    expect(describeTestClientFilesLeftOut(1)).toBe(
      "The client-to-server check left out 1 client file in tests, stories or fixtures, because this map records no import of it from outside such files.",
    );
    const health = scoreRepoHealth(named);
    expect(countTestClientFilesLeftOut(named)).toBe(3);
    expect(health.metrics.testClientFilesLeftOut).toBe(3);
    expect(health.summary.endsWith(` ${sentence}`)).toBe(true);
    expect(generateCompactAgentContext(named, health)).toContain(`\n- ${sentence}\n`);

    const hidden = hideAsAnalyzer(named);
    expect(leakSources(named, hidden)).toEqual(leakSources(named, named));
    expect(scoreRepoHealth(hidden).metrics.testClientFilesLeftOut).toBe(3);
    expect(scoreRepoHealth(hidden).summary).toContain(sentence);
    expect(countTestClientFilesLeftOut(hide(named))).toBe(0);

    const none = scoreRepoHealth(payGraph(true));
    expect(none.metrics.testClientFilesLeftOut).toBeUndefined();
    expect(none.summary).not.toContain("client-to-server check left out");
    expect(generateCompactAgentContext(payGraph(true))).not.toContain(
      "client-to-server check left out",
    );
  });

  it("reads the test-material mark of a map with hidden names and checks every unmarked file", () => {
    const named = clientTests();
    expect(GraphIRSchema.safeParse(hideWithMaterial(named, ["fixtures/setup.tsx"])).success).toBe(
      true,
    );
    expect(
      GraphIRSchema.safeParse({
        ...named,
        nodes: named.nodes.map((item) => ({ ...item, testMaterial: "yes" })),
      }).success,
    ).toBe(false);
    expect(leakSources(named, hide(named))).toEqual(
      [...leakSources(named, named), ...leftOut].sort(),
    );
    expect(leakSources(named, hideWithMaterial(named, []))).toEqual(
      leakSources(named, hide(named)),
    );
    expect(leakSources(named, { ...named, redacted: true })).toEqual(
      leakSources(named, hide(named)),
    );
    expect(leakSources(named, hideWithMaterial(named, ["fixtures/setup.tsx"]))).toEqual(
      leakSources(named, hide(named)),
    );
    expect(
      leakSources(named, hideWithMaterial(named, ["fixtures/setup.tsx", leftOut[0] ?? ""])),
    ).toEqual(leakSources(named, hide(named)).filter((filePath) => filePath !== leftOut[0]));
  });

  it("leaves out no client file in tests when the map says its run did not read every code file", () => {
    const named = clientTests();
    const all = [...leakSources(named, named), ...leftOut].sort();
    const unread = {
      truncated: true,
      unparsedFiles: 1,
      unreadableFiles: 1,
      unreadableFolders: 1,
      unreadablePackageJsons: 1,
      unreadableTsconfigs: 1,
      stoppedChains: 1,
    } as const;
    for (const [key, value] of Object.entries(unread)) {
      const ir = { ...named, stats: { ...named.stats, [key]: value } };
      expect([key, leakSources(named, ir)]).toEqual([key, all]);
      expect([key, countTestClientFilesLeftOut(ir)]).toEqual([key, 0]);
      expect([key, scoreRepoHealth(hideAsAnalyzer(ir)).metrics.testClientFilesLeftOut]).toEqual([
        key,
        undefined,
      ]);
    }
    const notRead = {
      skippedFolders: 1,
      ignoredFiles: 1,
      skippedLinks: 1,
      otherTypeFiles: 1,
      unmatchedPackages: 1,
    } as const;
    for (const [key, value] of Object.entries(notRead)) {
      const ir = { ...named, stats: { ...named.stats, [key]: value } };
      expect([key, countTestClientFilesLeftOut(ir)]).toEqual([key, 3]);
    }
  });

  it("walks import loops inside and outside tests without repeating a file", () => {
    const client = { lane: "ui", directive: "use_client", testFile: true } as const;
    const map = graph(
      [
        userTable,
        node("app/page.tsx", "route"),
        node("lib/a.ts"),
        node("lib/b.ts"),
        node("components/__tests__/pair-a.tsx", "component", client),
        node("components/__tests__/pair-b.tsx", "component", client),
        node("components/__tests__/start.tsx", "component", client),
        node("components/__tests__/mid.ts", "service", { testFile: true }),
        node("components/__tests__/end.ts", "service", { testFile: true }),
        node("components/__tests__/loop-helper.ts", "utility", client),
        node("components/__tests__/loop-partner.ts", "service", { testFile: true }),
      ],
      [
        edge("app/page.tsx", "lib/a.ts"),
        edge("lib/a.ts", "lib/b.ts"),
        edge("lib/b.ts", "lib/a.ts"),
        edge("components/__tests__/pair-a.tsx", "components/__tests__/pair-b.tsx"),
        edge("components/__tests__/pair-b.tsx", "components/__tests__/pair-a.tsx"),
        edge("components/__tests__/start.tsx", "components/__tests__/mid.ts"),
        edge("components/__tests__/mid.ts", "components/__tests__/end.ts"),
        edge("components/__tests__/end.ts", "components/__tests__/mid.ts"),
        edge("components/__tests__/loop-helper.ts", "components/__tests__/loop-partner.ts"),
        edge("components/__tests__/loop-partner.ts", "components/__tests__/loop-helper.ts"),
        ...[
          "components/__tests__/pair-a.tsx",
          "components/__tests__/pair-b.tsx",
          "components/__tests__/start.tsx",
          "components/__tests__/loop-helper.ts",
        ].map((filePath) => query(filePath)),
      ],
    );
    expect(detectClientToServerLeaks(map)).toEqual([]);
    expect(countTestClientFilesLeftOut(map)).toBe(4);
  });
});
