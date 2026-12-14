import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeRepository } from "@gittopo/analyzer";
import {
  type GraphIR,
  areaNameFromId,
  detectClientToServerLeaks,
  projectSemanticZoom,
  scoreRepoHealth,
  sharedHelperIds,
} from "@gittopo/graph-ir";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { beforeAll, describe, expect, it } from "vitest";
import {
  MAX_TOOL_OUTPUT_BYTES,
  checkBoundaryHealth,
  createLocalMcpServer,
  getArchitectureOverview,
  getBlastRadius,
  getPrArchitectureDiff,
  parseBinArgs,
  serializeCompactToolOutput,
  tracePath,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.resolve(__dirname, "../../../fixtures/next-saas-demo");

/** Whether the text an answer is sent as parses and keeps to the output budget. */
function sendsWithinBudget(answer: object): boolean {
  const sent = serializeCompactToolOutput(answer);
  JSON.parse(sent);
  return Buffer.byteLength(sent, "utf8") <= MAX_TOOL_OUTPUT_BYTES;
}

describe("@gittopo/mcp-local", () => {
  let fixtureIr: GraphIR;

  beforeAll(async () => {
    fixtureIr = await analyzeRepository({
      rootDir: FIXTURE_DIR,
      owner: "acme",
      name: "next-saas-demo",
      commitSha: "abcdef1234567890",
      defaultBranch: "main",
    });
  });

  it("qualifies likely database links in trace, blast, pull request impact and leak answers", () => {
    const reader = "file:lib/billing.ts";
    const table = "table:users";
    const ir: GraphIR = {
      ...fixtureIr,
      nodes: fixtureIr.nodes
        .filter((n) => n.id === reader || n.id === table)
        .map((n) =>
          n.id === reader
            ? { ...n, directive: "use_client" }
            : { ...n, domainId: n.domainId ?? "domain:data" },
        ),
      edges: fixtureIr.edges
        .filter((e) => e.source === reader && e.target === table)
        .map((e) => ({ ...e, confidence: "inferred" })),
    };
    const ctx = { ir };
    const blast = getBlastRadius(ctx, { targets: [reader] });
    expect(blast.impactedTables).toEqual([
      expect.objectContaining({
        id: table,
        queryNote: expect.stringMatching(/likely.*not proven/i),
      }),
    ]);
    expect(blast).toMatchObject({ riskNote: expect.stringMatching(/likely/i) });
    expect(tracePath(ctx, { from: reader, to: table }).hops).toEqual([
      expect.objectContaining({ queryNote: expect.stringMatching(/likely.*not proven/i) }),
    ]);
    const health = checkBoundaryHealth(ctx);
    expect(health.clientToServerLeaks).toEqual([
      expect.objectContaining({ queryNote: expect.stringMatching(/likely/i) }),
    ]);
    expect(health.likelyLeakNote).toBe(
      "1 of 1 findings rely only on likely database queries, not proven queries.",
    );
    expect(getArchitectureOverview(ctx, { zoom_level: "L1" }).topSuperEdges).toContainEqual(
      expect.objectContaining({ queryNote: "Includes a likely database query, not proven." }),
    );
    for (const base of [{}, { base_ir: { ...ir, edges: [] } }]) {
      const diff = getPrArchitectureDiff(ctx, { changed_files: ["lib/billing.ts"], ...base });
      expect(diff.impactedSurfaces.tables.join(" ")).toMatch(/likely/i);
      expect(diff).toMatchObject({ riskNote: expect.stringMatching(/likely/i) });
    }
    const fullDiff = getPrArchitectureDiff(ctx, {
      changed_files: ["lib/billing.ts"],
      base_ir: { ...ir, edges: [] },
    });
    expect(fullDiff).toMatchObject({
      newCrossDomainEdges: [{ kind: "db_query", queryNote: "Likely database query, not proven." }],
    });
  });

  it("lists the test files a change reaches in blast and in both pull request answers", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-mcp-tests-"));
    try {
      await writeFile(path.join(dir, "pay.ts"), "export const pay = () => 1;\n");
      await writeFile(
        path.join(dir, "pay.test.ts"),
        'import { pay } from "./pay";\nexport const checked = pay() === 1;\n',
      );
      const analyzed = await analyzeRepository({
        rootDir: dir,
        owner: "acme",
        name: "tests",
        commitSha: "1234567",
      });
      const unmarked: GraphIR = {
        ...analyzed,
        nodes: analyzed.nodes.map(({ testFile: _mark, ...node }) => node),
      };
      expect(getBlastRadius({ ir: unmarked }, { targets: ["pay.ts"] }).testImpact).toBeUndefined();
      const ir: GraphIR = {
        ...unmarked,
        nodes: unmarked.nodes.map((node) =>
          node.filePath === "pay.test.ts" ? { ...node, testFile: true } : node,
        ),
      };
      const ctx = { ir };
      const testImpact = {
        count: 1,
        files: ["pay.test.ts"],
        note: "1 test file is touched by this change.",
      };
      const blast = getBlastRadius(ctx, { targets: ["pay.ts"] });
      expect(blast.testImpact).toEqual(testImpact);
      expect(blast.summary.totalImpactedNodes).toBe(2);
      for (const base of [{}, { base_ir: { ...ir, edges: [] } }]) {
        expect(
          getPrArchitectureDiff(ctx, { changed_files: ["pay.ts"], ...base }).testImpact,
        ).toEqual(testImpact);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("lists every test file a change reaches, and the files past the first part can be read with next", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-mcp-many-tests-"));
    try {
      await writeFile(path.join(dir, "pay.ts"), "export const pay = () => 1;\n");
      const tests = Array.from(
        { length: 300 },
        (_, index) => `pay-${String(index).padStart(3, "0")}-checks-one-payment-total.test.ts`,
      );
      for (const file of tests) {
        await writeFile(
          path.join(dir, file),
          'import { pay } from "./pay";\nexport const checked = pay() === 1;\n',
        );
      }
      const analyzed = await analyzeRepository({
        rootDir: dir,
        owner: "acme",
        name: "many-tests",
        commitSha: "1234567",
      });
      const ir: GraphIR = {
        ...analyzed,
        nodes: analyzed.nodes.map((node) =>
          node.filePath?.endsWith(".test.ts") ? { ...node, testFile: true } : node,
        ),
      };
      const ctx = { ir };
      const blast = { targets: ["pay.ts"] };
      const diff = { changed_files: ["pay.ts"] };
      const fullDiff = { changed_files: ["pay.ts"], base_ir: { ...ir, edges: [] } };
      const calls = [
        { name: "get_blast_radius", arguments: blast },
        { name: "get_pr_architecture_diff", arguments: diff },
        { name: "get_pr_architecture_diff", arguments: fullDiff },
      ];
      const answers = [
        getBlastRadius(ctx, blast).testImpact,
        getPrArchitectureDiff(ctx, diff).testImpact,
        getPrArchitectureDiff(ctx, fullDiff).testImpact,
      ];
      for (const testImpact of answers) {
        expect(testImpact?.count).toBe(300);
        expect(testImpact?.note).toBe("300 test files are touched by this change.");
        expect([...(testImpact?.files ?? [])].sort()).toEqual(tests);
      }

      const server = createLocalMcpServer(ctx);
      const client = new Client({ name: "test-client", version: "0.1.0" });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      try {
        for (const call of calls) {
          const send = async (extra: object = {}) => {
            const result = await client.callTool({
              name: call.name,
              arguments: { ...call.arguments, ...extra },
            });
            const text = (result.content as Array<{ text: string }>)[0]?.text ?? "";
            expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
            return JSON.parse(text);
          };
          const first = await send();
          expect(first.testImpact.count).toBe(300);
          const open = first.shortened.lists.find(
            (list: { list: string }) => list.list === "/testImpact/files",
          );
          expect(open).toMatchObject({ total: 300 });
          const received: string[] = [...first.testImpact.files];
          expect(received.length).toBeLessThan(300);
          let next = open.next;
          while (next) {
            const page = await send(next);
            expect(page).toMatchObject({
              list: "/testImpact/files",
              offset: received.length,
              total: 300,
            });
            expect(page.entries.length).toBeGreaterThan(0);
            received.push(...page.entries);
            expect(received.length).toBeLessThanOrEqual(300);
            next = page.shortened?.lists.find(
              (list: { list: string }) => list.list === "/testImpact/files",
            )?.next;
          }
          expect(received).toEqual(answers[0]?.files);
          expect(received.slice(20).length).toBeGreaterThan(0);
        }
      } finally {
        await client.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("says how many client files in tests the client-to-server check left out", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-mcp-test-clients-"));
    try {
      await mkdir(path.join(dir, "tests"), { recursive: true });
      await writeFile(path.join(dir, "pay.ts"), "export const pay = () => 1;\n");
      await writeFile(
        path.join(dir, "tests/row.tsx"),
        '"use client";\nexport const Row = () => null;\n',
      );
      const ir = await analyzeRepository({
        rootDir: dir,
        owner: "acme",
        name: "test-clients",
        commitSha: "1234567",
      });
      expect(checkBoundaryHealth({ ir }).testClientFilesLeftOutNote).toBe(
        "The client-to-server check left out 1 client file in tests, stories or fixtures, because this map records no import of it from outside such files.",
      );
      const unread: GraphIR = { ...ir, stats: { ...ir.stats, truncated: true } };
      expect(checkBoundaryHealth({ ir: unread }).testClientFilesLeftOutNote).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("says one test file was left out of the coupling list in the singular", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-mcp-one-test-"));
    try {
      await writeFile(path.join(dir, "pay.ts"), "export const pay = () => 1;\n");
      await writeFile(
        path.join(dir, "checkout.ts"),
        'import { pay } from "./pay";\nexport const total = pay();\n',
      );
      await writeFile(
        path.join(dir, "pay.test.ts"),
        'import { pay } from "./pay";\nexport const checked = pay() === 1;\n',
      );
      const analyzed = await analyzeRepository({
        rootDir: dir,
        owner: "acme",
        name: "one-test",
        commitSha: "1234567",
      });
      const ir: GraphIR = {
        ...analyzed,
        nodes: analyzed.nodes.map((node) =>
          node.filePath === "pay.test.ts" ? { ...node, testFile: true } : node,
        ),
      };
      expect(checkBoundaryHealth({ ir }).testFilesLeftOutNote).toBe(
        "Links to and from test files do not count toward coupling. 1 test file was left out.",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("leaves links to and from marked test files out of the coupling list and says how many", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-mcp-coupling-"));
    try {
      await writeFile(path.join(dir, "pay.ts"), "export const pay = () => 1;\n");
      await writeFile(
        path.join(dir, "checkout.ts"),
        'import { pay } from "./pay";\nexport const total = pay();\n',
      );
      await writeFile(
        path.join(dir, "run-checks.ts"),
        'import { checked } from "./pay-0.test";\nexport const ran = checked;\n',
      );
      for (const index of [0, 1, 2]) {
        await writeFile(
          path.join(dir, `pay-${index}.test.ts`),
          'import { pay } from "./pay";\nexport const checked = pay() === 1;\n',
        );
      }
      const analyzed = await analyzeRepository({
        rootDir: dir,
        owner: "acme",
        name: "coupling",
        commitSha: "1234567",
      });
      const unmarked: GraphIR = {
        ...analyzed,
        nodes: analyzed.nodes.map(({ testFile: _mark, ...node }) => node),
      };
      const marked: GraphIR = {
        ...unmarked,
        nodes: unmarked.nodes.map((node) =>
          node.filePath?.endsWith(".test.ts") ? { ...node, testFile: true } : node,
        ),
      };
      const pay = (ir: GraphIR) =>
        checkBoundaryHealth({ ir }).topCoupledNodes.find((node) => node.filePath === "pay.ts");

      const plain = checkBoundaryHealth({ ir: unmarked });
      expect(pay(unmarked)?.inDegree).toBe(4);
      expect(plain.testFilesLeftOutNote).toBeUndefined();

      const health = checkBoundaryHealth({ ir: marked });
      expect(pay(marked)?.inDegree).toBe(1);
      expect(health.topCoupledNodes.some((node) => node.filePath?.endsWith(".test.ts"))).toBe(
        false,
      );
      expect(health.testFilesLeftOutNote).toBe(
        "Links to and from test files do not count toward coupling. 3 test files were left out.",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("says in blast, pull request impact and path answers when a file depends on the change only through an import of types", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-mcp-types-"));
    try {
      await mkdir(path.join(dir, "app/orders"), { recursive: true });
      await writeFile(path.join(dir, "model.ts"), "export interface Order { id: string }\n");
      await writeFile(
        path.join(dir, "format.ts"),
        'import { Order } from "./model";\nexport const label = (o: Order) => o.id;\n',
      );
      await writeFile(
        path.join(dir, "app/orders/page.tsx"),
        'import { label } from "../../format";\nexport default function P() { return <p>{label({ id: "1" })}</p>; }\n',
      );
      const ir = await analyzeRepository({
        rootDir: dir,
        owner: "acme",
        name: "types",
        commitSha: "1234567",
      });
      const ctx = { ir };
      const buildTimeImpact = {
        count: 2,
        files: ["app/orders/page.tsx", "format.ts"],
        note: "2 files depend on the change only through imports of types. This is a build-time impact. The change can break their build, but it does not change what runs, so it does not raise the risk level.",
      };
      const blast = getBlastRadius(ctx, { targets: ["model.ts"] });
      expect(blast.riskLevel).toBe("low");
      expect(blast.summary.totalImpactedNodes).toBe(1);
      expect(blast.buildTimeImpact).toEqual(buildTimeImpact);
      expect(getBlastRadius(ctx, { targets: ["model.ts"], max_hops: 1 }).buildTimeImpact).toEqual({
        count: 1,
        files: ["format.ts"],
        note: buildTimeImpact.note.replace("2 files depend", "1 file depends"),
        hopLimit: { maxHops: 1, truncated: true },
      });
      for (const base of [{}, { base_ir: { ...ir, edges: [] } }]) {
        const diff = getPrArchitectureDiff(ctx, { changed_files: ["model.ts"], ...base });
        expect(diff.riskLevel).toBe("low");
        expect(diff.buildTimeImpact).toEqual(buildTimeImpact);
      }
      expect(tracePath(ctx, { from: "app/orders/page.tsx", to: "model.ts" }).hops).toEqual([
        expect.not.objectContaining({ typeOnly: true }),
        expect.objectContaining({
          typeOnly: true,
          note: "Imports types only. It matters when the code is built, not when it runs.",
        }),
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("get_architecture_overview projects L0, L1, and domain-focused L2 views with deep-links", () => {
    const l1 = getArchitectureOverview({ ir: fixtureIr, publicGitHub: true }, { zoom_level: "L1" });

    expect(l1.zoomLevel).toBe("L1");
    expect(l1.domains.length).toBeGreaterThan(0);
    expect(l1.externalSdks.some((s) => s.id === "sdk:stripe")).toBe(true);
    expect(l1.dbTables.length).toBeGreaterThan(0);
    expect(l1.topSuperEdges.length).toBeGreaterThan(0);
    expect(l1.utilityCount).toBeGreaterThan(0);
    expect(l1.canvasUrl).toBe("https://gittopo.com/acme/next-saas-demo?zoom=L1");
    expect(sendsWithinBudget(l1)).toBe(true);

    const l0 = getArchitectureOverview({ ir: fixtureIr, publicGitHub: true }, { zoom_level: "L0" });
    expect(l0.zoomLevel).toBe("L0");
    expect(l0.canvasUrl).toBe("https://gittopo.com/acme/next-saas-demo?zoom=L0");
    expect(sendsWithinBudget(l0)).toBe(true);

    const billingDomain = getArchitectureOverview(
      { ir: fixtureIr, publicGitHub: true },
      { domain: "billing" },
    );
    expect(billingDomain.zoomLevel).toBe("L2");
    expect(billingDomain.focusDomain).toBe("domain:billing");
    expect(billingDomain.domainNodes?.length).toBeGreaterThan(0);
    expect(billingDomain.canvasUrl).toBe(
      "https://gittopo.com/acme/next-saas-demo?zoom=L2&domain=domain%3Abilling",
    );
    expect(sendsWithinBudget(billingDomain)).toBe(true);
  });

  it("get_blast_radius resolves file paths deterministically with risk level, surfaces, hop breakdown, and deep-link", () => {
    const first = getBlastRadius(
      { ir: fixtureIr, publicGitHub: true },
      { targets: ["lib/billing.ts"], max_hops: 3 },
    );
    const second = getBlastRadius(
      { ir: fixtureIr, publicGitHub: true },
      { targets: ["file:lib/billing.ts"], max_hops: 3 },
    );

    expect(first).toEqual(second);
    expect(first.riskLevel).toBe("high");
    expect(first.targets).toEqual(["file:lib/billing.ts"]);
    expect(first.unresolvedTargets).toEqual([]);
    expect(first.impactedRoutes.some((r) => r.id === "file:app/checkout/page.tsx")).toBe(true);
    expect(first.impactedApiRoutes.some((r) => r.id === "file:app/api/checkout/route.ts")).toBe(
      true,
    );
    expect(first.impactedTables.length).toBeGreaterThan(0);
    expect(first.impactedExternals.some((s) => s.id === "sdk:stripe")).toBe(true);
    expect(first.crossedDomains.length).toBeGreaterThanOrEqual(2);
    expect(first.hopBreakdown["0"]?.[0]?.id).toBe("file:lib/billing.ts");
    expect(first.hopBreakdown["1"]?.length).toBeGreaterThan(0);

    const parsedUrl = new URL(first.canvasUrl ?? "");
    expect(parsedUrl.origin).toBe("https://gittopo.com");
    expect(parsedUrl.pathname).toBe("/acme/next-saas-demo");
    expect(parsedUrl.searchParams.get("focus")).toBe("lib/billing.ts");
    expect(parsedUrl.searchParams.get("hops")).toBe("3");
    expect(sendsWithinBudget(first)).toBe(true);
  });

  it("leaves omitted directions unlimited and reports the caller's actual step limits", () => {
    const ctx = { ir: fixtureIr, publicGitHub: true };
    const targets = ["app/checkout/page.tsx"];
    const full = getBlastRadius(ctx, { targets });
    expect(full.impactedTables.map((t) => t.id)).toContain("table:subscriptions");
    expect(full.hopLimits).toBeUndefined();
    expect(new URL(full.canvasUrl ?? "").searchParams.has("hops")).toBe(false);
    const limited = getBlastRadius(ctx, { targets, max_hops: 7, downstream_hops: 0 });
    expect(limited.impactedTables).toEqual([]);
    expect(limited.hopLimits).toEqual({
      upstream: { maxHops: 7, truncated: false },
      downstream: { maxHops: 0, truncated: true },
    });
    expect(getBlastRadius(ctx, { targets, downstream_hops: 5 }).impactedTables).toEqual(
      full.impactedTables,
    );
  });

  it("trace_path finds deterministic shortest directed path from checkout to stripe", () => {
    const trace = tracePath(
      { ir: fixtureIr, publicGitHub: true },
      { from: "checkout", to: "stripe" },
    );

    expect(trace.found).toBe(true);
    expect(trace.from?.nodeId).toBe("file:app/checkout/page.tsx");
    expect(trace.to?.nodeId).toBe("sdk:stripe");
    expect(trace.hopCount).toBe(2);
    expect(trace.hops).toHaveLength(2);
    expect(trace.hops[0]).toMatchObject({
      step: 1,
      from: "file:app/checkout/page.tsx",
      to: "file:lib/billing.ts",
      edgeKind: "import",
      confidence: "deterministic",
    });
    expect(trace.hops[0]?.symbols).toContain("createCheckout");
    expect(trace.hops[1]).toMatchObject({
      step: 2,
      from: "file:lib/billing.ts",
      to: "sdk:stripe",
      edgeKind: "sdk_call",
      confidence: "deterministic",
    });
    expect(trace.hops[1]?.symbols).toContain("Stripe");
    expect(trace.canvasUrl).toContain("https://gittopo.com/acme/next-saas-demo?");
    expect(sendsWithinBudget(trace)).toBe(true);
  });

  it("get_pr_architecture_diff supports both full base_ir diff and blast-radius-only mode", () => {
    // Construct a base IR without the cycle-b -> cycle-a edge to simulate PR introducing a cycle
    const baseIr: GraphIR = {
      ...fixtureIr,
      repo: { ...fixtureIr.repo, commitSha: "1111111222222222" },
      edges: fixtureIr.edges.filter(
        (e) => !(e.source === "file:lib/cycle-b.ts" && e.target === "file:lib/cycle-a.ts"),
      ),
    };
    baseIr.stats = { ...baseIr.stats, totalEdges: baseIr.edges.length };

    const fullDiff = getPrArchitectureDiff(
      { ir: fixtureIr, publicGitHub: true },
      {
        changed_files: ["lib/cycle-b.ts", "lib/billing.ts"],
        base_ir: baseIr,
        pr_number: 42,
      },
    );

    expect(fullDiff.mode).toBe("full_diff");
    expect(fullDiff.riskLevel).toBe("high");
    expect(fullDiff.shouldComment).toBe(true);
    expect(fullDiff.introducedCycles).toHaveLength(1);
    expect(fullDiff.introducedCycles[0]).toEqual(["lib/cycle-a.ts", "lib/cycle-b.ts"]);
    expect(fullDiff.newCrossDomainEdges.length).toBeGreaterThanOrEqual(1);
    expect(fullDiff.impactedSurfaces.routes).toContain("app/checkout/page.tsx");
    expect(fullDiff.prUrl).toBe("https://gittopo.com/acme/next-saas-demo/pull/42");
    expect(sendsWithinBudget(fullDiff)).toBe(true);

    const blastOnly = getPrArchitectureDiff(
      { ir: fixtureIr, publicGitHub: true },
      { changed_files: ["lib/billing.ts"] },
    );
    expect(blastOnly.mode).toBe("blast_radius_only");
    expect(blastOnly.riskLevel).toBe("high");
    expect(blastOnly.impactedSurfaces.externals).toContain("Stripe");
    expect(sendsWithinBudget(blastOnly)).toBe(true);
  });

  it("check_boundary_health detects cycle-a <-> cycle-b, client-to-server leaks, and every coupled node, most links first", () => {
    const health = checkBoundaryHealth(
      { ir: fixtureIr, publicGitHub: true },
      { exclude_utilities: true },
    );

    expect(health.status).toBe("unhealthy");
    expect(health.cycleCount).toBe(1);
    expect(health.cycles[0]?.nodes).toEqual(["lib/cycle-a.ts", "lib/cycle-b.ts"]);

    // app/checkout/page.tsx has "use client" and imports lib/billing.ts (non-action server module)
    expect(health.clientToServerLeakCount).toBeGreaterThanOrEqual(1);
    expect(
      health.clientToServerLeaks.some(
        (leak) => leak.source === "app/checkout/page.tsx" && leak.target === "lib/billing.ts",
      ),
    ).toBe(true);

    const helpers = new Set(sharedHelperIds(fixtureIr));
    const linked = new Set(
      fixtureIr.edges
        .filter((e) => !helpers.has(e.source) && !helpers.has(e.target))
        .flatMap((e) => [e.source, e.target]),
    );
    expect(linked.size).toBeGreaterThan(10);
    expect(health.topCoupledNodes.map((n) => n.id).sort()).toEqual([...linked].sort());
    for (let i = 1; i < health.topCoupledNodes.length; i++) {
      const prev = health.topCoupledNodes[i - 1];
      const curr = health.topCoupledNodes[i];
      if (prev && curr) {
        expect(prev.totalDegree).toBeGreaterThanOrEqual(curr.totalDegree);
      }
    }
    expect(health.canvasUrl).toBe("https://gittopo.com/acme/next-saas-demo?view=health");
    expect(sendsWithinBudget(health)).toBe(true);

    // Ensure NODE_ENV and public env keys never trigger false client-to-server leaks
    const nodeEnvIr: GraphIR = {
      ...fixtureIr,
      nodes: fixtureIr.nodes.map((n) =>
        n.id === "file:lib/utils.ts"
          ? { ...n, summary: "Env keys: NODE_ENV, NEXT_PUBLIC_APP_URL, VITE_API_URL" }
          : n,
      ),
    };
    const nodeEnvHealth = checkBoundaryHealth({ ir: nodeEnvIr }, { exclude_utilities: true });
    expect(nodeEnvHealth.clientToServerLeaks.some((leak) => leak.target === "lib/utils.ts")).toBe(
      false,
    );
  });

  it("check_boundary_health and the score use one leak rule and report the same leaks", () => {
    const withPrismaHelper: GraphIR = {
      ...fixtureIr,
      nodes: [
        ...fixtureIr.nodes,
        {
          id: "sdk:prisma",
          label: "Prisma",
          kind: "external_sdk",
          lane: "external",
          exportedSymbols: [],
        },
        {
          id: "file:components/role-badge.tsx",
          label: "role-badge.tsx",
          kind: "component",
          lane: "ui",
          filePath: "components/role-badge.tsx",
          directive: "use_client",
          exportedSymbols: ["RoleBadge"],
        },
        {
          id: "file:lib/workspace-roles.ts",
          label: "workspace-roles.ts",
          kind: "service",
          lane: "domain",
          filePath: "lib/workspace-roles.ts",
          exportedSymbols: ["WORKSPACE_ROLES"],
        },
      ],
      edges: [
        ...fixtureIr.edges,
        {
          id: "e-roles-prisma",
          source: "file:lib/workspace-roles.ts",
          target: "sdk:prisma",
          kind: "sdk_call",
          confidence: "deterministic",
          symbols: ["WorkspaceRole"],
        },
        {
          id: "e-badge-roles",
          source: "file:components/role-badge.tsx",
          target: "file:lib/workspace-roles.ts",
          kind: "import",
          confidence: "deterministic",
          symbols: ["WORKSPACE_ROLES"],
        },
      ],
    };

    for (const ir of [fixtureIr, withPrismaHelper]) {
      const health = checkBoundaryHealth({ ir }, { exclude_utilities: true });
      const score = scoreRepoHealth(ir);
      const shared = detectClientToServerLeaks(ir);
      expect(health.clientToServerLeakCount).toBe(score.metrics.clientToServerLeaks);
      expect(health.clientToServerLeakCount).toBe(shared.length);
      expect(health.clientToServerLeaks.map((l) => [l.source, l.target, l.reason])).toEqual(
        shared.map((l) => [l.sourceRef, l.targetRef, l.reason]),
      );
    }
    expect(checkBoundaryHealth({ ir: withPrismaHelper }).clientToServerLeakCount).toBe(
      checkBoundaryHealth({ ir: fixtureIr }).clientToServerLeakCount,
    );
  });

  it("check_boundary_health keeps leaks it cannot confirm in a 1.0.0 map out of the count and the status", () => {
    const withLeak = (schemaVersion: GraphIR["schemaVersion"]): GraphIR => ({
      ...fixtureIr,
      schemaVersion,
      nodes: [
        ...fixtureIr.nodes,
        {
          id: "file:components/usage-chart.tsx",
          label: "usage-chart.tsx",
          kind: "component",
          lane: "ui",
          filePath: "components/usage-chart.tsx",
          directive: "use_client",
          exportedSymbols: ["UsageChart"],
        },
        {
          id: "file:lib/usage-queries.ts",
          label: "usage-queries.ts",
          kind: "service",
          lane: "domain",
          filePath: "lib/usage-queries.ts",
          exportedSymbols: ["UsageRow"],
          serverOnly: true,
        },
      ],
      edges: [
        ...fixtureIr.edges,
        {
          id: "e-chart-usage",
          source: "file:components/usage-chart.tsx",
          target: "file:lib/usage-queries.ts",
          kind: "import",
          confidence: "deterministic",
          symbols: ["UsageRow"],
        },
      ],
    });

    const base = checkBoundaryHealth({ ir: fixtureIr });
    const confirmed = checkBoundaryHealth({ ir: withLeak("1.1.0") });
    expect(confirmed.clientToServerLeakCount).toBe(base.clientToServerLeakCount + 1);
    expect(confirmed.status).toBe("unhealthy");
    expect(confirmed.unconfirmedClientToServerLeakCount).toBe(0);

    const old = checkBoundaryHealth({ ir: withLeak("1.0.0") });
    expect(old.clientToServerLeakCount).toBe(0);
    expect(old.clientToServerLeaks).toEqual([]);
    expect(old.status).toBe(base.cycleCount > 0 ? "unhealthy" : "healthy");
    expect(old.unconfirmedClientToServerLeakCount).toBe(base.clientToServerLeakCount + 1);
    expect(old.unconfirmedClientToServerLeakNote).toContain("could not be confirmed");
    expect(scoreRepoHealth(withLeak("1.0.0")).unconfirmedClientToServerLeaks).toBe(
      old.unconfirmedClientToServerLeakCount,
    );
  });

  it("check_boundary_health counts a client file's own database call in a 1.0.0 map as a confirmed leak", () => {
    const oldMap: GraphIR = {
      ...fixtureIr,
      schemaVersion: "1.0.0",
      nodes: [
        ...fixtureIr.nodes,
        {
          id: "file:components/user-count.tsx",
          label: "user-count.tsx",
          kind: "component",
          lane: "ui",
          filePath: "components/user-count.tsx",
          directive: "use_client",
          exportedSymbols: ["UserCount"],
        },
        {
          id: "table:AuditEvent",
          label: "AuditEvent",
          kind: "db_table",
          lane: "data",
          filePath: "prisma/schema.prisma",
          exportedSymbols: [],
        },
      ],
      edges: [
        ...fixtureIr.edges,
        {
          id: "e-count-audit",
          source: "file:components/user-count.tsx",
          target: "table:AuditEvent",
          kind: "db_query",
          confidence: "deterministic",
          symbols: ["auditEvent.count"],
        },
      ],
    };

    const result = checkBoundaryHealth({ ir: oldMap });
    expect(result.clientToServerLeaks).toEqual([
      expect.objectContaining({
        source: "components/user-count.tsx",
        target: "prisma/schema.prisma",
        reason: "db_table",
      }),
    ]);
    expect(result.clientToServerLeakCount).toBe(1);
    expect(result.status).toBe("unhealthy");
    expect(scoreRepoHealth(oldMap).metrics.clientToServerLeaks).toBe(1);
  });

  it("wires all 5 tools onto McpServer and responds cleanly over MCP transport", async () => {
    const server = createLocalMcpServer({ ir: fixtureIr, publicGitHub: true });
    const client = new Client({ name: "test-client", version: "0.1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name).sort();
      expect(names).toEqual([
        "check_boundary_health",
        "get_architecture_overview",
        "get_blast_radius",
        "get_pr_architecture_diff",
        "trace_path",
      ]);

      const callResults = await Promise.all([
        client.callTool({ name: "get_architecture_overview", arguments: { zoom_level: "L1" } }),
        client.callTool({
          name: "get_blast_radius",
          arguments: { targets: ["lib/billing.ts"], max_hops: 2 },
        }),
        client.callTool({
          name: "trace_path",
          arguments: { from: "app/checkout/page.tsx", to: "sdk:stripe" },
        }),
        client.callTool({
          name: "get_pr_architecture_diff",
          arguments: { changed_files: ["lib/billing.ts"], pr_number: 7 },
        }),
        client.callTool({
          name: "check_boundary_health",
          arguments: { exclude_utilities: true },
        }),
      ]);

      for (const res of callResults) {
        const content = res.content as Array<{ type: string; text?: string }>;
        expect(content[0]?.type).toBe("text");
        const text = content[0]?.text ?? "";
        expect(text.length).toBeGreaterThan(20);
        expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
        const parsed = JSON.parse(text) as { canvasUrl?: string };
        expect(parsed.canvasUrl).toContain("https://gittopo.com/acme/next-saas-demo");
      }
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it("handles unresolved targets, missing trace paths, and strict output compaction", () => {
    const missingTrace = tracePath(
      { ir: fixtureIr, publicGitHub: true },
      { from: "sdk:stripe", to: "checkout" },
    );
    expect(missingTrace.found).toBe(false);
    expect(missingTrace.hopCount).toBeNull();
    expect(missingTrace.hops).toEqual([]);
    expect(missingTrace.reason).toContain("No directed path");

    const unknownBlast = getBlastRadius(
      { ir: fixtureIr, publicGitHub: true },
      { targets: ["nonexistent/file.ts"], max_hops: 2 },
    );
    expect(unknownBlast.targets).toEqual([]);
    expect(unknownBlast.unresolvedTargets).toEqual(["nonexistent/file.ts"]);

    const oversized = {
      data: Array.from({ length: 2000 }, (_, i) => `"quoted\\${i}" \u00e9\n`),
    };
    const compacted = serializeCompactToolOutput(oversized, {}, 1000);
    expect(Buffer.byteLength(compacted, "utf8")).toBeLessThanOrEqual(1000);
    const parsed = JSON.parse(compacted);
    expect(parsed.data).toEqual(oversized.data.slice(0, parsed.data.length));
    expect(parsed.shortened.lists).toEqual([
      {
        list: "/data",
        total: 2000,
        shown: parsed.data.length,
        next: { list: "/data", offset: parsed.data.length },
      },
    ]);
  });

  it("omits public map and pull request links when visibility is unknown", () => {
    const ctx = { ir: fixtureIr };
    for (const answer of [
      getArchitectureOverview(ctx),
      getBlastRadius(ctx, { targets: ["lib/billing.ts"] }),
      tracePath(ctx, { from: "app/checkout/page.tsx", to: "sdk:stripe" }),
      getPrArchitectureDiff(ctx, { changed_files: ["lib/billing.ts"], pr_number: 7 }),
      getPrArchitectureDiff(ctx, { changed_files: ["lib/billing.ts"], base_ir: fixtureIr }),
      checkBoundaryHealth(ctx),
    ]) {
      expect(answer).not.toHaveProperty("canvasUrl");
      expect(answer).not.toHaveProperty("prUrl");
    }
  });

  it("keeps a stored helper mark in the coupling list and does not offer a change-impact switch", async () => {
    const marked: GraphIR = {
      schemaVersion: "1.1.0",
      repo: { owner: "acme", name: "shop", commitSha: "abcdef1234567890" },
      generatedAt: "2026-12-09T00:00:00.000Z",
      analyzerVersion: "0.1.0",
      redacted: false,
      stats: { totalFiles: 2, totalNodes: 2, totalEdges: 1, truncated: false },
      domains: [],
      nodes: [
        {
          id: "file:lib/orders.ts",
          label: "orders.ts",
          kind: "service",
          lane: "domain",
          filePath: "lib/orders.ts",
          isUtility: true,
          exportedSymbols: ["total"],
        },
        {
          id: "file:app/pay/page.tsx",
          label: "pay/page.tsx",
          kind: "route",
          lane: "ui",
          filePath: "app/pay/page.tsx",
          exportedSymbols: ["default"],
        },
      ],
      edges: [
        {
          id: "page->orders",
          source: "file:app/pay/page.tsx",
          target: "file:lib/orders.ts",
          kind: "import",
          confidence: "deterministic",
          symbols: ["total"],
        },
      ],
    };
    const throughHelper: GraphIR = {
      ...marked,
      stats: { totalFiles: 3, totalNodes: 3, totalEdges: 2, truncated: false },
      nodes: [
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
      ],
      edges: [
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
      ],
    };

    const server = createLocalMcpServer({ ir: marked });
    const client = new Client({ name: "test-client", version: "0.1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const listed = await client.listTools();
      const blastTool = listed.tools.find((tool) => tool.name === "get_blast_radius");
      const healthTool = listed.tools.find((tool) => tool.name === "check_boundary_health");
      const blastSchema = JSON.stringify(blastTool?.inputSchema ?? {});
      expect(blastSchema).not.toContain("include_utilities");
      expect(blastTool?.description).toContain("A path through a shared helper is always kept");
      expect(healthTool?.description).toContain("loop check");
      expect(healthTool?.description).toContain("coupling list");
      expect(healthTool?.description).toContain("does not change which files change impact lists");
      const healthSchema = JSON.stringify(healthTool?.inputSchema ?? {});
      expect(healthSchema).toContain("exclude_utilities");
      expect(healthSchema).toContain("loop check");
      expect(healthSchema).toContain("coupling list");

      const healthCall = await client.callTool({
        name: "check_boundary_health",
        arguments: { exclude_utilities: true },
      });
      const health = JSON.parse(
        (healthCall.content as Array<{ text?: string }>)[0]?.text ?? "{}",
      ) as { topCoupledNodes: Array<{ filePath?: string }> };
      expect(health.topCoupledNodes.map((node) => node.filePath)).toContain("lib/orders.ts");
    } finally {
      await Promise.all([client.close(), server.close()]);
    }

    const blastServer = createLocalMcpServer({ ir: throughHelper });
    const blastClient = new Client({ name: "test-client", version: "0.1.0" });
    const [blastClientTransport, blastServerTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      blastServer.connect(blastServerTransport),
      blastClient.connect(blastClientTransport),
    ]);
    try {
      const blastCall = await blastClient.callTool({
        name: "get_blast_radius",
        arguments: { targets: ["core.ts"], include_utilities: false },
      });
      const blast = JSON.parse(
        (blastCall.content as Array<{ text?: string }>)[0]?.text ?? "{}",
      ) as { impactedRoutes: Array<{ filePath?: string }> };
      expect(blast.impactedRoutes.map((route) => route.filePath)).toContain("app/pay/page.tsx");
    } finally {
      await Promise.all([blastClient.close(), blastServer.close()]);
    }
  });

  it("parses bin CLI arguments cleanly", () => {
    const parsedDir = parseBinArgs(["--dir", "./repo", "--base-url", "https://custom.example"]);
    expect(parsedDir.dir).toBe("./repo");
    expect(parsedDir.baseUrl).toBe("https://custom.example");
    expect(parsedDir.help).toBe(false);

    const parsedIr = parseBinArgs(["--ir", "./graph.json"]);
    expect(parsedIr.irPath).toBe("./graph.json");
  });

  it("names the app of same-named areas and never answers a shared area name for one of them", () => {
    const areaId = (label: string) => fixtureIr.domains.find((d) => d.label === label)?.id ?? "";
    const moved: Record<string, string> = {
      [areaId("Billing")]: "domain:apps:web:billing",
      [areaId("Checkout")]: "domain:apps:shop:billing",
    };
    const ir: GraphIR = {
      ...fixtureIr,
      domains: fixtureIr.domains.map((d) =>
        moved[d.id] ? { ...d, id: moved[d.id] as string, label: "Billing" } : d,
      ),
      nodes: fixtureIr.nodes.map((n) =>
        n.domainId && moved[n.domainId] ? { ...n, domainId: moved[n.domainId] } : n,
      ),
    };
    const ctx = { ir, publicGitHub: true };

    const overview = getArchitectureOverview(ctx, { zoom_level: "L1" });
    const labels = overview.domains.map((d) => d.label);
    expect(labels).toEqual(expect.arrayContaining(["Billing (apps/web)", "Billing (apps/shop)"]));
    expect(labels).not.toContain("Billing");
    expect(overview.matchingAreas).toBeUndefined();

    for (const query of ["billing", "Billing", "domain:billing"]) {
      const shared = getArchitectureOverview(ctx, { domain: query });
      expect(shared.focusDomain).toBeUndefined();
      expect(shared.domainNodes).toBeUndefined();
      expect(shared.note).toMatch(/2 areas match/);
      expect(shared.matchingAreas).toEqual([
        expect.objectContaining({ id: "domain:apps:shop:billing", label: "Billing (apps/shop)" }),
        expect.objectContaining({ id: "domain:apps:web:billing", label: "Billing (apps/web)" }),
      ]);
      expect(serializeCompactToolOutput(shared).indexOf("matchingAreas")).toBeLessThan(400);
    }

    const none = getArchitectureOverview(ctx, { domain: "no-such-area" });
    expect(none.areaNames).toHaveLength(ir.domains.length);
    expect(none.areaNames).toEqual(
      expect.arrayContaining(["Billing (apps/shop)", "Billing (apps/web)"]),
    );
    expect(none.areaNames).not.toContain("Billing");

    for (const [query, id] of [
      ["domain:apps:web:billing", "domain:apps:web:billing"],
      ["Billing (apps/shop)", "domain:apps:shop:billing"],
    ]) {
      const one = getArchitectureOverview(ctx, { domain: query });
      expect(one.focusDomain).toBe(id);
      expect(one.matchingAreas).toBeUndefined();
    }

    const blast = getBlastRadius(ctx, { targets: ["lib/billing.ts"] });
    expect(blast.crossedDomains).toEqual(
      expect.arrayContaining([
        { id: "domain:apps:web:billing", label: "Billing (apps/web)" },
        { id: "domain:apps:shop:billing", label: "Billing (apps/shop)" },
      ]),
    );
  });

  it("lists every area a part of a name matches and says when no area matches", () => {
    const ctx = { ir: fixtureIr, publicGitHub: true };
    const idOf = (label: string) => fixtureIr.domains.find((d) => d.label === label)?.id ?? "";

    const several = getArchitectureOverview(ctx, { domain: "cycle" });
    expect(several.focusDomain).toBeUndefined();
    expect(several.domainNodes).toBeUndefined();
    expect(several.note).toMatch(/2 areas match "cycle"/);
    expect(several.matchingAreas?.map((d) => d.label).sort()).toEqual(["Cycle A", "Cycle B"]);

    const one = getArchitectureOverview(ctx, { domain: "dashb" });
    expect(one.focusDomain).toBe(idOf("Dashboard"));
    expect(one.note).toBeUndefined();

    for (const query of ["no-such-area", "domain:apps:none:billing"]) {
      const none = getArchitectureOverview(ctx, { domain: query });
      expect(none.focusDomain).toBeUndefined();
      expect(none.domainNodes).toBeUndefined();
      expect(none.note).toMatch(/^No area matches/);
      expect(none.areaNames).toHaveLength(fixtureIr.domains.length);
      expect(none.areaNames).toContain("Billing");
      expect(serializeCompactToolOutput(none).indexOf("areaNames")).toBeLessThan(400);
    }
  });

  it("says no area matches in the same words as the area view of the map", () => {
    for (const query of ["no-such-area", "domain:apps:none:billing"]) {
      const answer = getArchitectureOverview({ ir: fixtureIr }, { domain: query });
      const view = projectSemanticZoom(fixtureIr, { level: "L2", focusDomainId: query });
      expect(view.notFound).toBeDefined();
      expect(answer.note?.startsWith(view.notFound ?? "-")).toBe(true);
    }
  });

  /** Area ui holds ownCount components; each of outsideCount pages of area web imports one of them. */
  function areaMap(ownCount: number, outsideCount: number, tableLabelLength = 0): GraphIR {
    const own = Array.from({ length: ownCount }, (_, i) => `file:packages/ui/c${i}.tsx`);
    const outside = Array.from({ length: outsideCount }, (_, i) => `file:web/r${i}.tsx`);
    const node = (id: string, kind: "component" | "route", domainId: string) => ({
      id,
      label: id,
      kind,
      lane: "ui" as const,
      filePath: id.slice("file:".length),
      domainId,
      exportedSymbols: [],
    });
    const tables = Array.from({ length: tableLabelLength > 0 ? 30 : 0 }, (_, i) => ({
      id: `table:t${i}`,
      label: `t${i}${"x".repeat(tableLabelLength)}`,
      kind: "db_table" as const,
      lane: "data" as const,
      exportedSymbols: [],
    }));
    return {
      ...fixtureIr,
      domains: [
        { id: "domain:ui", label: "UI", lane: "ui", nodeCount: ownCount },
        { id: "domain:web", label: "Web", lane: "ui", nodeCount: outsideCount },
      ],
      nodes: [
        ...own.map((id) => node(id, "component", "domain:ui")),
        ...outside.map((id) => node(id, "route", "domain:web")),
        ...tables,
      ],
      edges: outside.map((id, i) => ({
        id: `${id}->${own[i % ownCount]}:import`,
        source: id,
        target: own[i % ownCount] ?? "",
        kind: "import" as const,
        confidence: "deterministic" as const,
        symbols: [],
      })),
    };
  }

  /** The answer as an agent receives it, parsed. */
  const sentOf = (answer: object, page = {}) =>
    JSON.parse(serializeCompactToolOutput(answer, page));
  const isShortened = (answer: object) =>
    serializeCompactToolOutput(answer) !== JSON.stringify(answer);
  const bytesOf = (text: string) => Buffer.byteLength(text, "utf8");

  type Coverage = NonNullable<Parameters<typeof getArchitectureOverview>[0]["coverage"]>;
  const ignoredBuildFolders = (count: number): Coverage => {
    const ignoredFolders = Array.from(
      { length: count },
      (_, i) => `packages/package-number-${i}/dist`,
    );
    return {
      skippedFolders: count,
      ignoredFiles: 0,
      skippedLinks: 0,
      otherTypeFiles: 0,
      unparsedFiles: [],
      unreadableFiles: [],
      unreadableFolders: [],
      unreadablePackageJsons: [],
      unreadableTsconfigs: [],
      unmatchedPackages: [],
      stoppedChains: 0,
      ignoredFolders,
    };
  };

  it("lists an area's own files first and gives the area's totals before any list", () => {
    const answer = getArchitectureOverview({ ir: areaMap(200, 160) }, { domain: "ui" });
    expect(answer.focusDomain).toBe("domain:ui");
    expect(answer.domainNodes).toHaveLength(149);
    expect(
      answer.domainNodes?.every((n) => n.id.startsWith("file:packages/ui/") && !n.isGhost),
    ).toBe(true);
    expect(answer.areaTotals).toEqual({ ownFiles: 200, outsideItems: 160 });
    expect(answer.hiddenNodeCount).toBe(200 - 149 + 160);
    const sent = serializeCompactToolOutput(answer);
    expect(sent.startsWith('{"areaTotals":{"ownFiles":200,"outsideItems":160},')).toBe(true);
    expect(sent.indexOf("[")).toBeGreaterThan(sent.indexOf("areaTotals"));
    expect(
      getArchitectureOverview({ ir: areaMap(200, 160) }, { zoom_level: "L1" }).areaTotals,
    ).toBeUndefined();
  });

  it("gives the totals of an area whose list holds more than 30 entries", () => {
    const files = getArchitectureOverview({ ir: areaMap(40, 0) }, { domain: "ui" });
    expect(files.hiddenNodeCount).toBe(0);
    expect(isShortened(files)).toBe(false);
    expect(files.domainNodes).toHaveLength(40);
    expect(files.areaTotals).toEqual({ ownFiles: 40, outsideItems: 0 });

    const outside = getArchitectureOverview({ ir: areaMap(1, 30) }, { domain: "ui" });
    expect(outside.hiddenNodeCount).toBe(0);
    expect(isShortened(outside)).toBe(false);
    expect(outside.domainNodes).toHaveLength(31);
    expect(outside.domainNodes?.filter((n) => n.isGhost)).toHaveLength(30);
    expect(outside.areaTotals).toEqual({ ownFiles: 1, outsideItems: 30 });
  });

  it("gives the totals also when an area of exactly 30 entries is listed whole", () => {
    for (const [own, outside] of [
      [30, 0],
      [10, 20],
      [1, 29],
    ] as const) {
      const answer = getArchitectureOverview({ ir: areaMap(own, outside) }, { domain: "ui" });
      expect(answer.domainNodes).toHaveLength(30);
      expect(isShortened(answer)).toBe(false);
      expect(answer.areaTotals).toEqual({ ownFiles: own, outsideItems: outside });
    }
  });

  it("gives a small area's totals when the answer is too long and comes back cut", () => {
    for (const coverage of [undefined, ignoredBuildFolders(0)]) {
      const answer = getArchitectureOverview(
        { ir: areaMap(3, 1, 400), ...(coverage ? { coverage } : {}) },
        { domain: "ui" },
      );
      if (coverage) expect(answer.coverageNotices).toBeUndefined();
      expect(answer.domainNodes).toHaveLength(4);
      expect(answer.areaTotals).toEqual({ ownFiles: 3, outsideItems: 1 });
      expect(bytesOf(JSON.stringify(answer))).toBeGreaterThan(MAX_TOOL_OUTPUT_BYTES);
      const text = serializeCompactToolOutput(answer);
      expect(bytesOf(text)).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
      const sent = JSON.parse(text);
      expect(Object.keys(sent).slice(0, 2)).toEqual(["areaTotals", "shortened"]);
      expect(sent.areaTotals).toEqual({ ownFiles: 3, outsideItems: 1 });
      expect(sent.domainNodes).toEqual(answer.domainNodes);
      expect(sent.shortened.lists).toEqual([
        {
          list: "/dbTables",
          total: 30,
          shown: sent.dbTables.length,
          next: { list: "/dbTables", offset: sent.dbTables.length },
        },
      ]);
    }
  });

  it("gives the totals before the area list, so a long area list cannot cut them away", () => {
    const map = areaMap(3, 1);
    const long: GraphIR = {
      ...map,
      domains: [
        ...map.domains,
        ...Array.from({ length: 40 }, (_, i) => ({
          id: `domain:long${i}`,
          label: `${"Long".repeat(70)} ${i}`,
          lane: "domain" as const,
          nodeCount: 1000 - i,
        })),
      ],
    };
    const answer = getArchitectureOverview({ ir: long }, { domain: "ui" });
    expect(isShortened(answer)).toBe(true);
    const sent = sentOf(answer);
    expect(Object.keys(sent)[0]).toBe("areaTotals");
    expect(sent.areaTotals).toEqual({ ownFiles: 3, outsideItems: 1 });
    expect(sent.shortened.lists.map((l: { list: string }) => l.list)).toContain("/domains");
  });

  it("gives the totals in a cut answer whose list of files is cut", () => {
    const map = areaMap(30, 0);
    const deep = `packages/ui/${"nested/".repeat(40)}`;
    const ir: GraphIR = {
      ...map,
      nodes: map.nodes.map((n) => ({
        ...n,
        id: n.id.replace("packages/ui/", deep),
        label: n.id.replace("packages/ui/", deep),
        filePath: n.filePath?.replace("packages/ui/", deep),
      })),
    };
    const answer = getArchitectureOverview({ ir }, { domain: "ui" });
    expect(answer.domainNodes).toHaveLength(30);
    expect(isShortened(answer)).toBe(true);
    const sent = sentOf(answer);
    expect(sent.areaTotals).toEqual({ ownFiles: 30, outsideItems: 0 });
    expect(sent.domainNodes.length).toBeGreaterThan(0);
    expect(sent.domainNodes.length).toBeLessThan(30);
    const files = [...sent.domainNodes];
    let next = sent.shortened.lists.find((l: { list: string }) => l.list === "/domainNodes")?.next;
    while (next) {
      expect(next.offset).toBe(files.length);
      const page = sentOf(answer, next);
      expect(page).toMatchObject({ areaTotals: { ownFiles: 30, outsideItems: 0 }, total: 30 });
      files.push(...page.entries);
      expect(files.length).toBeLessThanOrEqual(30);
      next = page.shortened?.lists.find((l: { list: string }) => l.list === "/domainNodes")?.next;
    }
    expect(files).toEqual(answer.domainNodes);
  });

  it("gives the totals on both sides of the output budget", () => {
    const withTable = (labelLength: number): GraphIR => {
      const map = areaMap(3, 1);
      return {
        ...map,
        nodes: [
          ...map.nodes,
          {
            id: "table:pad",
            label: "x".repeat(labelLength),
            kind: "db_table",
            lane: "data",
            exportedSymbols: [],
          },
        ],
      };
    };
    const length = (n: number) =>
      bytesOf(JSON.stringify(getArchitectureOverview({ ir: withTable(n) }, { domain: "ui" })));
    const exact = MAX_TOOL_OUTPUT_BYTES - length(0);
    const atLimit = getArchitectureOverview({ ir: withTable(exact) }, { domain: "ui" });
    expect(bytesOf(JSON.stringify(atLimit))).toBe(MAX_TOOL_OUTPUT_BYTES);
    expect(atLimit.areaTotals).toEqual({ ownFiles: 3, outsideItems: 1 });
    expect(isShortened(atLimit)).toBe(false);

    const over = getArchitectureOverview({ ir: withTable(exact + 1) }, { domain: "ui" });
    expect(over.areaTotals).toEqual({ ownFiles: 3, outsideItems: 1 });
    expect(isShortened(over)).toBe(true);
    expect(sentOf(over).areaTotals).toEqual({ ownFiles: 3, outsideItems: 1 });
  });

  /** Adds packages/ui/utils.ts, a shared helper in area ui that eight files of area lib import. */
  function withHelperInArea(map: GraphIR): GraphIR {
    const helper = "file:packages/ui/utils.ts";
    const users = Array.from({ length: 8 }, (_, i) => `file:lib/u${i}.ts`);
    return {
      ...map,
      domains: map.domains.map((d) =>
        d.id === "domain:ui" ? { ...d, nodeCount: d.nodeCount + 1 } : d,
      ),
      nodes: [
        ...map.nodes,
        {
          id: helper,
          label: helper,
          kind: "service",
          lane: "domain",
          filePath: "packages/ui/utils.ts",
          domainId: "domain:ui",
          exportedSymbols: [],
        },
        ...users.map((id) => ({
          id,
          label: id,
          kind: "service" as const,
          lane: "domain" as const,
          filePath: id.slice("file:".length),
          domainId: "domain:lib",
          exportedSymbols: [],
        })),
      ],
      edges: [
        ...map.edges,
        ...users.map((id) => ({
          id: `${id}->${helper}:import`,
          source: id,
          target: helper,
          kind: "import" as const,
          confidence: "deterministic" as const,
          symbols: [],
        })),
      ],
    };
  }

  it("leaves the area's shared helper files out of its own files", () => {
    const counted = getArchitectureOverview(
      { ir: withHelperInArea(areaMap(40, 0)) },
      {
        domain: "ui",
      },
    );
    expect(counted.domains.find((d) => d.id === "domain:ui")?.nodeCount).toBe(41);
    expect(counted.utilityCount).toBe(1);
    expect(counted.areaTotals).toEqual({ ownFiles: 40, outsideItems: 0 });

    const whole = getArchitectureOverview(
      { ir: withHelperInArea(areaMap(3, 1)) },
      {
        domain: "ui",
      },
    );
    expect(whole.domainNodes?.map((n) => n.id)).not.toContain("file:packages/ui/utils.ts");
    expect(whole.domainNodes).toHaveLength(4);
    expect(isShortened(whole)).toBe(false);
    expect(whole.areaTotals).toEqual({ ownFiles: 3, outsideItems: 1 });
  });

  it("gives the totals before the coverage notices, also when a long notice list cuts the answer", () => {
    const listed = getArchitectureOverview(
      { ir: areaMap(40, 0), coverage: ignoredBuildFolders(2) },
      { domain: "ui" },
    );
    const whole = serializeCompactToolOutput(listed);
    expect(isShortened(listed)).toBe(false);
    expect(
      whole.startsWith('{"areaTotals":{"ownFiles":40,"outsideItems":0},"coverageNotices":['),
    ).toBe(true);

    for (const lines of [400, 800]) {
      const answer = {
        ...getArchitectureOverview({ ir: areaMap(3, 1) }, { domain: "ui" }),
        coverageNotices: Array.from(
          { length: lines },
          (_, i) => `Files not read in packages/package-number-${i}: ${i}.`,
        ),
      };
      const notices = answer.coverageNotices;
      expect(bytesOf(JSON.stringify(notices))).toBeGreaterThan(MAX_TOOL_OUTPUT_BYTES);
      const text = serializeCompactToolOutput(answer);
      expect(bytesOf(text)).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
      expect(
        text.startsWith(
          '{"areaTotals":{"ownFiles":3,"outsideItems":1},"shortened":{"note":"These lists',
        ),
      ).toBe(true);
      const sent = JSON.parse(text);
      expect(Object.keys(sent).slice(0, 2)).toEqual(["areaTotals", "shortened"]);
      const received = [...sent.coverageNotices];
      let next = sent.shortened.lists.find(
        (l: { list: string }) => l.list === "/coverageNotices",
      )?.next;
      expect(next).toEqual({ list: "/coverageNotices", offset: received.length });
      while (next) {
        expect(next.offset).toBe(received.length);
        const page = sentOf(answer, next);
        expect(page.total).toBe(notices.length);
        received.push(...page.entries);
        expect(received.length).toBeLessThanOrEqual(notices.length);
        next = page.shortened?.lists.find(
          (l: { list: string }) => l.list === "/coverageNotices",
        )?.next;
      }
      expect(received).toEqual(notices);
    }
  });

  it("counts the folders not read in every notice and names them apart, so the area files still fit", () => {
    for (const folders of [400, 800]) {
      const answer = getArchitectureOverview(
        { ir: areaMap(3, 1), coverage: ignoredBuildFolders(folders) },
        { domain: "ui" },
      );
      expect(answer.coverageNotices).toEqual([
        `Folders not read (listed in .gitignore, or tool folders such as node_modules): ${folders}.`,
      ]);
      const names = answer.namesNotRead?.ignoredFolders ?? [];
      expect(names).toEqual(ignoredBuildFolders(folders).ignoredFolders);
      expect(bytesOf(JSON.stringify(names))).toBeGreaterThan(MAX_TOOL_OUTPUT_BYTES);
      const text = serializeCompactToolOutput(answer);
      expect(bytesOf(text)).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
      expect(
        text.startsWith(
          '{"areaTotals":{"ownFiles":3,"outsideItems":1},"shortened":{"note":"These lists',
        ),
      ).toBe(true);
      const sent = JSON.parse(text);
      expect(sent.coverageNotices).toEqual(answer.coverageNotices);
      expect(sent.domainNodes).toEqual(answer.domainNodes);
      const received = [...sent.namesNotRead.ignoredFolders];
      expect(received.length).toBeGreaterThan(0);
      let next = sent.shortened.lists.find(
        (l: { list: string }) => l.list === "/namesNotRead/ignoredFolders",
      )?.next;
      expect(next).toEqual({ list: "/namesNotRead/ignoredFolders", offset: received.length });
      while (next) {
        expect(next.offset).toBe(received.length);
        const page = sentOf(answer, next);
        expect(page.total).toBe(names.length);
        expect(page.coverageNotices).toEqual(answer.coverageNotices);
        expect(page).not.toHaveProperty("namesNotRead");
        received.push(...page.entries);
        expect(received.length).toBeLessThanOrEqual(names.length);
        next = page.shortened?.lists.find(
          (l: { list: string }) => l.list === "/namesNotRead/ignoredFolders",
        )?.next;
      }
      expect(received).toEqual(names);
    }
  });

  const KEPT_ORDER = [
    "areaTotals",
    "fileLimitNotice",
    "baseFileLimitNotice",
    "coverageNotices",
    "baseCoverageNotices",
  ] as const;
  const keptFields: Record<(typeof KEPT_ORDER)[number], unknown> = {
    areaTotals: { ownFiles: 1, outsideItems: 2 },
    fileLimitNotice: "File limit: 7 code files dropped.",
    baseFileLimitNotice: "File limit on the base map: 3 code files dropped.",
    coverageNotices: ["Folders not read: 2."],
    baseCoverageNotices: ["Base folders not read: 1."],
  };
  const withFields = (keys: readonly string[], filler: unknown) =>
    Object.fromEntries([
      ...KEPT_ORDER.filter((key) => keys.includes(key)).map((key) => [key, keptFields[key]]),
      ["filler", filler],
    ]);

  it("keeps each kept field of a cut answer whole and in one order, whichever of them are present", () => {
    const filler = Array.from({ length: 600 }, (_, i) => `entry ${i} ${"x".repeat(20)}`);
    const subsets: string[][] = [[...KEPT_ORDER]];
    for (const key of KEPT_ORDER) {
      subsets.push([key]);
      subsets.push(KEPT_ORDER.filter((other) => other !== key));
    }
    for (const keys of subsets) {
      const text = serializeCompactToolOutput(withFields(keys, filler));
      const sent = JSON.parse(text);
      const kept = KEPT_ORDER.filter((key) => keys.includes(key));
      const withTotals = kept[0] === "areaTotals";
      expect(Object.keys(sent)).toEqual([
        ...(withTotals ? ["areaTotals"] : []),
        "shortened",
        ...kept.filter((key) => key !== "areaTotals"),
        "filler",
      ]);
      for (const key of keys) expect(sent[key]).toEqual(keptFields[key as keyof typeof keptFields]);
      expect(bytesOf(text)).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
      expect(sent.filler.length).toBeGreaterThan(0);
      expect(sent.filler).toEqual(filler.slice(0, sent.filler.length));
    }
  });

  it("cuts a long answer the same way with or without the totals, apart from keeping them", () => {
    const quotes = Array.from({ length: 900 }, () => '"'.repeat(10));
    const bare = serializeCompactToolOutput({ filler: quotes });
    expect(Object.keys(JSON.parse(bare))).toEqual(["shortened", "filler"]);
    expect(bytesOf(bare)).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
    const bareShown = JSON.parse(bare).filler.length;
    expect(bareShown).toBeGreaterThan(0);
    expect(bareShown).toBeLessThan(quotes.length);
    for (const keys of [["coverageNotices"], ["areaTotals"], ["areaTotals", "coverageNotices"]]) {
      const text = serializeCompactToolOutput(withFields(keys, quotes));
      expect(bytesOf(text)).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
      const shown = JSON.parse(text).filler.length;
      expect(shown).toBeGreaterThan(0);
      expect(shown).toBeLessThanOrEqual(bareShown);
    }
    // A notice list that alone passes the budget: shortened after every other list, and only
    // because that makes the answer fit. The other notice list and the filler get the room left.
    const longList = { ...keptFields, coverageNotices: ["n".repeat(12_000)], filler: quotes };
    const fitted = serializeCompactToolOutput(longList);
    expect(bytesOf(fitted)).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
    const fittedSent = JSON.parse(fitted);
    expect(fittedSent.baseCoverageNotices).toEqual(keptFields.baseCoverageNotices);
    const fillerShown = fittedSent.filler.length;
    expect(fillerShown).toBeGreaterThan(0);
    expect(fittedSent.shortened.lists).toEqual([
      {
        list: "/coverageNotices",
        total: 1,
        shown: 0,
        next: { list: "/coverageNotices", offset: 0 },
      },
      {
        list: "/filler",
        total: 900,
        shown: fillerShown,
        next: { list: "/filler", offset: fillerShown },
      },
    ]);
    const oneMore = JSON.parse(fitted);
    oneMore.filler.push(quotes[fillerShown]);
    oneMore.shortened.lists[1] = {
      list: "/filler",
      total: 900,
      shown: fillerShown + 1,
      next: { list: "/filler", offset: fillerShown + 1 },
    };
    expect(bytesOf(JSON.stringify(oneMore))).toBeGreaterThan(MAX_TOOL_OUTPUT_BYTES);
    // A notice that cannot be shortened and passes the budget: the other lists are shortened to
    // their least, and the notice lists stay whole.
    const long = { ...keptFields, fileLimitNotice: "n".repeat(12_000), filler: quotes };
    const overText = serializeCompactToolOutput(long);
    expect(bytesOf(overText)).toBeGreaterThan(MAX_TOOL_OUTPUT_BYTES);
    const over = JSON.parse(overText);
    expect(over.areaTotals).toEqual(keptFields.areaTotals);
    expect(over.fileLimitNotice).toEqual(long.fileLimitNotice);
    expect(over.coverageNotices).toEqual(keptFields.coverageNotices);
    expect(over.baseCoverageNotices).toEqual(keptFields.baseCoverageNotices);
    expect(over.filler).toEqual([]);
    expect(over.shortened.lists).toEqual([
      { list: "/filler", total: 900, shown: 0, next: { list: "/filler", offset: 0 } },
    ]);
    // An answer within the budget is sent as it is, whatever it keeps.
    const short = withFields([...KEPT_ORDER], ["x"]);
    expect(serializeCompactToolOutput(short)).toBe(JSON.stringify(short));
  });

  it("gives the totals of an area that is not listed whole even when they take the answer past the limit", () => {
    const withTable = (labelLength: number): GraphIR => {
      const map = areaMap(300, 1);
      return {
        ...map,
        nodes: [
          ...map.nodes,
          {
            id: "table:pad",
            label: "x".repeat(labelLength),
            kind: "db_table",
            lane: "data",
            exportedSymbols: [],
          },
        ],
      };
    };
    const withoutTotals = (n: number) => {
      const { areaTotals: _totals, ...rest } = getArchitectureOverview(
        { ir: withTable(n) },
        { domain: "ui" },
      );
      return { ...rest, domainNodes: rest.domainNodes?.slice(0, 1) };
    };
    const pad = MAX_TOOL_OUTPUT_BYTES - 10 - bytesOf(JSON.stringify(withoutTotals(0)));
    expect(bytesOf(JSON.stringify(withoutTotals(pad)))).toBe(MAX_TOOL_OUTPUT_BYTES - 10);
    const answer = getArchitectureOverview({ ir: withTable(pad) }, { domain: "ui" });
    expect(answer.areaTotals).toEqual({ ownFiles: 300, outsideItems: 1 });
    expect(isShortened(answer)).toBe(true);
    expect(sentOf(answer).areaTotals).toEqual({ ownFiles: 300, outsideItems: 1 });
  });

  it("gives the totals of a folder's area and the rest of its list on request", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-mcp-near-limit-"));
    try {
      await mkdir(path.join(dir, "ui"), { recursive: true });
      await mkdir(path.join(dir, "lib"), { recursive: true });
      for (let i = 0; i < 5; i += 1) {
        await writeFile(path.join(dir, `lib/l${i}.ts`), `export const l${i} = ${i};\n`);
      }
      for (let i = 0; i < 300; i += 1) {
        const next = (i + 1) % 300;
        await writeFile(
          path.join(dir, `ui/file-number-${i}.ts`),
          `import { v${next} } from "./file-number-${next}";\nimport { l0 } from "../lib/l0";\nexport const v${i} = v${next} + l0;\n`,
        );
      }
      const ir = await analyzeRepository({
        rootDir: dir,
        owner: "local",
        name: "onlyts",
        commitSha: "0000000",
      });
      const answer = getArchitectureOverview(
        { ir, coverage: ignoredBuildFolders(0) },
        { domain: "domain:ui" },
      );
      expect(answer.coverageNotices).toBeUndefined();
      expect(answer.domainNodes).toHaveLength(149);
      expect(answer.areaTotals).toEqual({ ownFiles: 300, outsideItems: 1 });
      const text = serializeCompactToolOutput(answer);
      expect(bytesOf(text)).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
      expect(text.startsWith('{"areaTotals":{"ownFiles":300,"outsideItems":1},"shortened":')).toBe(
        true,
      );
      const sent = JSON.parse(text);
      const files = [...sent.domainNodes];
      let next = sent.shortened.lists.find(
        (l: { list: string }) => l.list === "/domainNodes",
      )?.next;
      while (next) {
        expect(next.offset).toBe(files.length);
        const page = sentOf(answer, next);
        expect(page.total).toBe(answer.domainNodes?.length);
        expect(bytesOf(JSON.stringify(page))).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
        files.push(...page.entries);
        expect(files.length).toBeLessThanOrEqual(answer.domainNodes?.length ?? 0);
        next = page.shortened?.lists.find((l: { list: string }) => l.list === "/domainNodes")?.next;
      }
      expect(files).toEqual(answer.domainNodes);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("gives the totals also when the answer is whole and lists every file and outside item", () => {
    const answer = getArchitectureOverview({ ir: areaMap(3, 1) }, { domain: "ui" });
    expect(answer.areaTotals).toEqual({ ownFiles: 3, outsideItems: 1 });
    expect(answer.domainNodes?.map((n) => [n.id, n.isGhost])).toEqual([
      ["file:packages/ui/c0.tsx", undefined],
      ["file:packages/ui/c1.tsx", undefined],
      ["file:packages/ui/c2.tsx", undefined],
      ["file:web/r0.tsx", true],
    ]);
    expect(isShortened(answer)).toBe(false);

    const whole = getArchitectureOverview({ ir: fixtureIr }, { domain: "billing" });
    expect(whole.focusDomain).toBe("domain:billing");
    expect(whole.hiddenNodeCount).toBe(0);
    expect(whole.areaTotals).toEqual({
      ownFiles: whole.domainNodes?.filter((n) => !n.isGhost).length,
      outsideItems: whole.domainNodes?.filter((n) => n.isGhost).length,
    });
  });

  it("says in the tool descriptions that the area totals are totals and how to get the rest of a list", async () => {
    const server = createLocalMcpServer({ ir: fixtureIr });
    const client = new Client({ name: "test-client", version: "0.1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const listed = await client.listTools();
      const description =
        listed.tools.find((tool) => tool.name === "get_architecture_overview")?.description ?? "";
      for (const words of [
        "domainNodes lists the area's own files first, then the items outside the area that link to them or that they link to, marked isGhost",
        "An area answer starts with areaTotals, before every list",
        "It gives totals for the whole area, not counts of this answer",
        "ownFiles is how many files the area has, and outsideItems how many items outside the area link to them or are linked from them",
        "Shared helpers are in neither total; utilityCount is the number of shared helpers in the whole map",
        "an own file or outside item that is not in it is not in this answer",
        "hiddenNodeCount is how many boxes the map view leaves out",
      ]) {
        expect(description).toContain(words);
      }
      for (const tool of listed.tools) {
        expect(tool.description, tool.name).toContain(
          `Every answer is valid JSON of at most ${MAX_TOOL_OUTPUT_BYTES} bytes`,
        );
        expect(tool.description, tool.name).toContain(
          "names it in shortened.lists with its total; call the tool again with the same arguments plus list and offset from that list's next",
        );
        expect(tool.description, tool.name).toContain(
          "An object keyed by whole numbers, such as hopBreakdown, counts as a list of its entries.",
        );
        expect(Object.keys(tool.inputSchema.properties ?? {}), tool.name).toEqual(
          expect.arrayContaining(["list", "offset"]),
        );
      }
      const about = (name: string) => listed.tools.find((tool) => tool.name === name)?.description;
      expect(about("trace_path")).toContain("Without max_depth it searches the whole map.");
      expect(about("check_boundary_health")).toContain(
        "lists the linked nodes in topCoupledNodes, most links first",
      );
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it("finds an area by an id of the other form", () => {
    const cycle = fixtureIr.domains.find((d) => d.label === "Cycle A")?.id ?? "";
    const newer: GraphIR = {
      ...fixtureIr,
      domains: fixtureIr.domains.map((d) =>
        d.id === cycle ? { ...d, id: "domain:apps:web:cycle-a" } : d,
      ),
      nodes: fixtureIr.nodes.map((n) =>
        n.domainId === cycle ? { ...n, domainId: "domain:apps:web:cycle-a" } : n,
      ),
    };
    const byOlderId = getArchitectureOverview(
      { ir: newer, publicGitHub: true },
      { domain: "domain:cycle-a" },
    );
    expect(byOlderId.focusDomain).toBe("domain:apps:web:cycle-a");
    expect(byOlderId.note).toBeUndefined();

    const olderId = (id: string) => `domain:${areaNameFromId(id)}`;
    const older: GraphIR = {
      ...fixtureIr,
      domains: fixtureIr.domains.map((d) => ({ ...d, id: olderId(d.id) })),
      nodes: fixtureIr.nodes.map((n) =>
        n.domainId ? { ...n, domainId: olderId(n.domainId), appId: "app:main" } : n,
      ),
    };
    const byNewerId = getArchitectureOverview(
      { ir: older, publicGitHub: true },
      { domain: "domain:main:billing" },
    );
    expect(byNewerId.focusDomain).toBe("domain:billing");
    expect(byNewerId.domainNodes?.length).toBeGreaterThan(0);
    expect(byNewerId.note).toMatch(/no area domain:main:billing/);
    expect(byNewerId.note).toContain('domain:billing ("Billing")');

    const otherApp = getArchitectureOverview(
      { ir: older, publicGitHub: true },
      { domain: "domain:apps:web:billing" },
    );
    expect(otherApp.focusDomain).toBeUndefined();
    expect(otherApp.note).toMatch(/^No area matches/);
    expect(byNewerId.note).not.toMatch(/other folder/);

    const billingFile = older.nodes.find((n) => n.domainId === "domain:billing" && n.filePath);
    const mixed: GraphIR = {
      ...older,
      nodes: older.nodes.map((n) =>
        n === billingFile ? { ...n, filePath: `apps/web/${n.filePath}` } : n,
      ),
    };
    const rootPart = getArchitectureOverview(
      { ir: mixed, publicGitHub: true },
      { domain: "domain:main:billing" },
    );
    expect(rootPart.focusDomain).toBe("domain:billing");
    expect(rootPart.note).toContain("holds files of the root folder.");
    expect(rootPart.note).toContain("It also holds files of 1 other folder: apps/web.");
    const webPart = getArchitectureOverview(
      { ir: mixed, publicGitHub: true },
      { domain: "domain:apps:web:billing" },
    );
    expect(webPart.focusDomain).toBe("domain:billing");
    expect(webPart.note).toContain("It also holds files of 1 other folder: the root folder.");
    for (const query of ["domain:packages:web:billing", "domain:apps:main:billing"]) {
      const sameAppId = getArchitectureOverview(
        { ir: mixed, publicGitHub: true },
        { domain: query },
      );
      expect(sameAppId.focusDomain).toBeUndefined();
      expect(sameAppId.note).toMatch(/^No area matches/);
    }

    const folders = ["apps/Web App", "apps/web.app", "apps/root folder", "apps/web-app"];
    const writtenFolders: GraphIR = {
      ...older,
      nodes: [
        ...older.nodes,
        ...folders.flatMap((folder, index) =>
          billingFile
            ? [
                {
                  ...billingFile,
                  id: `file:${folder}/lib/billing-${index}.ts`,
                  filePath: `${folder}/lib/billing-${index}.ts`,
                },
              ]
            : [],
        ),
      ],
    };
    const slugged = getArchitectureOverview(
      { ir: writtenFolders, publicGitHub: true },
      { domain: "domain:apps:web-app:billing" },
    );
    expect(slugged.focusDomain).toBe("domain:billing");
    expect(slugged.note).toContain(
      "holds files of apps/Web App, apps/web-app and apps/web.app. It also holds files of 2 other folders: apps/root folder, the root folder.",
    );
    const fromRoot = getArchitectureOverview(
      { ir: writtenFolders, publicGitHub: true },
      { domain: "domain:main:billing" },
    );
    expect(fromRoot.note).toContain(
      "It also holds files of 4 other folders: apps/root folder, apps/Web App, apps/web-app, apps/web.app.",
    );

    const hidden = getArchitectureOverview(
      { ir: { ...older, redacted: true }, publicGitHub: true },
      { domain: "domain:main:billing" },
    );
    expect(hidden.focusDomain).toBeUndefined();
    expect(hidden.note).toMatch(/^No area matches/);
  });

  it("gives the no-match answer to a blank area name", () => {
    const blank = getArchitectureOverview({ ir: fixtureIr, publicGitHub: true }, { domain: " " });
    expect(blank.focusDomain).toBeUndefined();
    expect(blank.domainNodes).toBeUndefined();
    expect(blank.note).toMatch(/^No area matches " "/);
    expect(blank.areaNames).toHaveLength(fixtureIr.domains.length);
  });

  it("says how many of the matching areas an answer cut to the output limit still shows", () => {
    const many: GraphIR = {
      ...fixtureIr,
      domains: [
        ...fixtureIr.domains,
        ...Array.from({ length: 300 }, (_, index) => ({
          id: `domain:apps:web:report-${index}`,
          label: `Monthly Sales Report Number ${index}`,
          lane: "domain" as const,
          nodeCount: 1,
        })),
      ],
    };
    const ctx = { ir: many, publicGitHub: true };
    for (const [query, key] of [
      ["report", "matchingAreas"],
      ["no-such-area", "areaNames"],
    ] as const) {
      const answer = getArchitectureOverview(ctx, { domain: query });
      const total = answer[key]?.length ?? 0;
      const text = serializeCompactToolOutput(answer);
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
      const sent = JSON.parse(text);
      expect(sent.note).toBe(answer.note);
      const shown = sent[key].length;
      expect(shown).toBeGreaterThan(0);
      expect(shown).toBeLessThan(total);
      expect(sent.shortened.lists).toContainEqual({
        list: `/${key}`,
        total,
        shown,
        next: { list: `/${key}`, offset: shown },
      });
      const received = [...sent[key]];
      let next = { list: `/${key}`, offset: shown };
      for (;;) {
        expect(next.offset).toBe(received.length);
        const page = JSON.parse(serializeCompactToolOutput(answer, next));
        expect(page).toMatchObject({ list: `/${key}`, offset: next.offset, total });
        received.push(...page.entries);
        expect(received.length).toBeLessThanOrEqual(total);
        const more = page.shortened?.lists.find((l: { list: string }) => l.list === `/${key}`);
        if (!more) break;
        next = more.next;
      }
      expect(received).toEqual(answer[key]);
    }

    const fits = getArchitectureOverview(
      { ir: fixtureIr, publicGitHub: true },
      { domain: "cycle" },
    );
    expect(fits.note).not.toMatch(/output limit/);
    expect(serializeCompactToolOutput(fits)).toBe(JSON.stringify(fits));
  });

  it("counts every whole area of a cut list where the count changes its number of digits", () => {
    const recorded: GraphIR = { ...fixtureIr, stats: { ...fixtureIr.stats, skippedFolders: 0 } };
    const cases = [
      { key: "areaNames", map: fixtureIr, count: 14, width: 300, boundary: 10 },
      { key: "areaNames", map: recorded, count: 14, width: 300, boundary: 10 },
      { key: "areaNames", map: fixtureIr, count: 130, width: 80, boundary: 10 },
      { key: "areaNames", map: recorded, count: 1150, width: 0, boundary: 10 },
      { key: "matchingAreas", map: fixtureIr, count: 14, width: 300, boundary: 10 },
      { key: "matchingAreas", map: recorded, count: 14, width: 300, boundary: 10 },
      { key: "matchingAreas", map: fixtureIr, count: 130, width: 20, boundary: 10 },
      // The answer also lists every area in domains, which takes room as long as areaNames does,
      // so only the list alone can show more than 100 names. These cases send it with the map's
      // repository and notices.
      { key: "areaNames", map: fixtureIr, count: 130, width: 40, boundary: 100, alone: true },
      { key: "areaNames", map: recorded, count: 130, width: 40, boundary: 100, alone: true },
      { key: "areaNames", map: recorded, count: 1150, width: 0, boundary: 1000, alone: true },
      { key: "matchingAreas", map: fixtureIr, count: 130, width: 40, boundary: 100, alone: true },
    ] as const;
    for (const { key, map, count, width, boundary, ...rest } of cases) {
      const lookup = (lead: number) => {
        const domains = [
          ...map.domains,
          {
            id: "domain:z-!",
            label: `!${"a".repeat(lead)}`,
            lane: "domain" as const,
            nodeCount: 1,
          },
          ...Array.from({ length: count }, (_, index) => ({
            id: `domain:z-${index}`,
            label: `${String(index).padStart(4, "0")}${"x".repeat(width)}`,
            lane: "domain" as const,
            nodeCount: 1,
          })),
        ];
        const answer = getArchitectureOverview(
          { ir: { ...map, domains }, publicGitHub: true },
          { domain: key === "matchingAreas" ? "z-" : "no-such-area" },
        );
        const { repo, coverageNotices } = answer;
        const alone = { repo, coverageNotices, [key]: answer[key] };
        const text = serializeCompactToolOutput("alone" in rest ? alone : answer);
        expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
        const sent = JSON.parse(text);
        const stated = sent.shortened?.lists.find((l: { list: string }) => l.list === `/${key}`);
        return { stated, total: answer[key]?.length ?? 0, shown: sent[key].length as number };
      };
      expect(lookup(0).shown).toBeGreaterThan(boundary);
      let before = 0;
      let past = 25;
      while (lookup(past).shown >= boundary) {
        before = past;
        past *= 2;
        expect(past).toBeLessThan(4 * MAX_TOOL_OUTPUT_BYTES);
      }
      while (past - before > 25) {
        const middle = before + Math.floor((past - before) / 50) * 25;
        if (lookup(middle).shown >= boundary) before = middle;
        else past = middle;
      }
      const shownCounts = new Set<number>();
      for (let lead = Math.max(0, past - 25); lead <= past; lead += 1) {
        const { stated, total, shown } = lookup(lead);
        expect(stated).toEqual({
          list: `/${key}`,
          total,
          shown,
          next: { list: `/${key}`, offset: shown },
        });
        shownCounts.add(shown);
      }
      expect(shownCounts).toContain(boundary - 1);
      expect(shownCounts).toContain(boundary);
    }
  });
});
