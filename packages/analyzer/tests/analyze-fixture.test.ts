import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  assertZeroSourceCodeEgress,
  computeBlastRadius,
  detectCycles,
  parseGraphIR,
  projectSemanticZoom,
} from "@gittopo/graph-ir";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeRepository } from "../src/index.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const FIXTURE_DIR = path.join(REPO_ROOT, "fixtures/next-saas-demo");

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("analyzeRepository on next-saas-demo golden fixture", () => {
  it("extracts routes, API routes, server actions, components, barrel bypasses, DB schemas, SDKs, utilities, and cycles", async () => {
    const ir = await analyzeRepository({
      rootDir: FIXTURE_DIR,
      owner: "acme",
      name: "next-saas-demo",
      commitSha: "1234567890abcdef",
      defaultBranch: "main",
    });

    // Strict schema + zero-source-code egress guarantee
    expect(() => assertZeroSourceCodeEgress(ir)).not.toThrow();
    expect(() => parseGraphIR(ir)).not.toThrow();
    expect(ir.redacted).toBe(false);
    expect(ir.stats.truncated).toBe(false);

    const nodeById = new Map(ir.nodes.map((n) => [n.id, n]));

    // Next.js App Router pages (route / ui)
    expect(nodeById.get("file:app/checkout/page.tsx")).toMatchObject({
      kind: "route",
      lane: "ui",
      directive: "use_client",
    });
    expect(nodeById.get("file:app/invoices/page.tsx")).toMatchObject({
      kind: "route",
      lane: "ui",
    });
    expect(nodeById.get("file:app/dashboard/page.tsx")).toMatchObject({
      kind: "route",
      lane: "ui",
    });

    // Next.js API route (api_route / api) with HTTP methods + env key names only
    expect(nodeById.get("file:app/api/checkout/route.ts")).toMatchObject({
      kind: "api_route",
      lane: "api",
      httpMethods: ["GET", "POST"],
    });
    expect(nodeById.get("file:app/api/checkout/route.ts")?.summary).toContain(
      "STRIPE_WEBHOOK_SECRET",
    );

    // Server Action ('use server')
    expect(nodeById.get("file:app/actions/billing.ts")).toMatchObject({
      kind: "server_action",
      lane: "api",
      directive: "use_server",
    });

    // React client component
    expect(nodeById.get("file:components/PricingCard.tsx")).toMatchObject({
      kind: "component",
      lane: "ui",
      directive: "use_client",
    });

    // Shared utility & pure barrel marked as utilities
    expect(nodeById.get("file:lib/utils.ts")?.isUtility).toBe(true);
    expect(nodeById.get("file:lib/index.ts")?.isUtility).toBe(true);

    // Database tables from Prisma + Drizzle + Raw SQL
    const tableIds = ir.nodes.filter((n) => n.kind === "db_table").map((n) => n.id);
    expect(tableIds).toEqual([
      "table:audit_logs",
      "table:invoices",
      "table:organizations",
      "table:subscriptions",
      "table:users",
      "table:webhook_events",
    ]);

    // Foreign key edges across Prisma, Drizzle, and SQL
    const fkEdges = ir.edges.filter((e) => e.kind === "fk_relation");
    expect(fkEdges.map((e) => `${e.source}->${e.target}`)).toEqual([
      "table:audit_logs->table:organizations",
      "table:invoices->table:organizations",
      "table:subscriptions->table:users",
      "table:webhook_events->table:subscriptions",
    ]);

    // DB query edges from Prisma calls & Drizzle table imports
    const dbQueries = ir.edges.filter((e) => e.kind === "db_query");
    expect(dbQueries.map((e) => `${e.source}->${e.target}`)).toEqual([
      "file:lib/billing.ts->table:invoices",
      "file:lib/billing.ts->table:subscriptions",
      "file:lib/billing.ts->table:users",
      "file:lib/invoicing.ts->table:invoices",
    ]);

    // External SDK nodes & sdk_call edges
    const sdkIds = ir.nodes.filter((n) => n.kind === "external_sdk").map((n) => n.id);
    expect(sdkIds).toEqual([
      "sdk:drizzle",
      "sdk:openai",
      "sdk:posthog",
      "sdk:prisma",
      "sdk:resend",
      "sdk:stripe",
    ]);
    expect(
      ir.edges.some(
        (e) =>
          e.source === "file:lib/billing.ts" && e.target === "sdk:stripe" && e.kind === "sdk_call",
      ),
    ).toBe(true);
    expect(
      ir.edges.some(
        (e) =>
          e.source === "file:lib/invoicing.ts" &&
          e.target === "sdk:openai" &&
          e.kind === "sdk_call",
      ),
    ).toBe(true);

    // Route call from fetch('/api/checkout') & server_action_call & dynamic import
    expect(
      ir.edges.some(
        (e) =>
          e.source === "file:app/checkout/page.tsx" &&
          e.target === "file:app/api/checkout/route.ts" &&
          e.kind === "route_call" &&
          e.confidence === "inferred",
      ),
    ).toBe(true);
    expect(
      ir.edges.some(
        (e) =>
          e.source === "file:app/dashboard/page.tsx" &&
          e.target === "file:app/actions/billing.ts" &&
          e.kind === "server_action_call",
      ),
    ).toBe(true);
    expect(
      ir.edges.some(
        (e) =>
          e.source === "file:app/dashboard/page.tsx" &&
          e.target === "file:lib/analytics.ts" &&
          e.symbols.includes("import()"),
      ),
    ).toBe(true);

    // Barrel bypass verification on fixture:
    // Changing lib/billing.ts impacts checkout/dashboard/api/actions, NOT app/invoices/page.tsx!
    const billingBlast = computeBlastRadius(ir, {
      changedNodeIds: ["file:lib/billing.ts"],
      maxUpstreamHops: 3,
      maxDownstreamHops: 1,
    });
    expect(billingBlast.riskLevel).toBe("high");
    expect(billingBlast.impactedRoutes).toEqual([
      "file:app/checkout/page.tsx",
      "file:app/dashboard/page.tsx",
    ]);
    expect(billingBlast.impactedApiRoutes).toEqual([
      "file:app/actions/billing.ts",
      "file:app/api/checkout/route.ts",
    ]);
    expect(billingBlast.impactedTables).toEqual([
      "table:invoices",
      "table:subscriptions",
      "table:users",
    ]);
    expect(billingBlast.impactedExternals).toEqual(["sdk:stripe"]);
    expect(billingBlast.subgraphNodeIds).not.toContain("file:app/invoices/page.tsx");

    // Deliberate 2-file cycle detected by Tarjan SCC
    const cycles = detectCycles(ir, { excludeUtilities: true });
    expect(cycles.hasCycles).toBe(true);
    expect(cycles.cycles).toEqual([["file:lib/cycle-a.ts", "file:lib/cycle-b.ts"]]);

    // Semantic zoom L0, L1, L2 projections work seamlessly on analyzer output
    const l0 = projectSemanticZoom(ir, { level: "L0" });
    const l1 = projectSemanticZoom(ir, { level: "L1" });
    const l2 = projectSemanticZoom(ir, { level: "L2", focusDomainId: "domain:billing" });
    expect(l0.nodes.length).toBeGreaterThan(0);
    expect(l1.nodes.length).toBeGreaterThan(0);
    expect(l2.nodes.length).toBeGreaterThan(0);
  });

  it("produces 100% deterministic output across repeated runs (ignoring generatedAt)", async () => {
    const runA = await analyzeRepository({
      rootDir: FIXTURE_DIR,
      owner: "acme",
      name: "next-saas-demo",
      commitSha: "1234567",
    });
    const runB = await analyzeRepository({
      rootDir: FIXTURE_DIR,
      owner: "acme",
      name: "next-saas-demo",
      commitSha: "1234567",
    });

    expect({ ...runA, generatedAt: "fixed" }).toEqual({ ...runB, generatedAt: "fixed" });
  });

  it("redacts file paths and exported symbols with a per-run cryptographic salt when redact=true", async () => {
    const redactedA = await analyzeRepository({
      rootDir: FIXTURE_DIR,
      owner: "acme",
      name: "next-saas-demo",
      commitSha: "1234567",
      redact: true,
    });
    const redactedB = await analyzeRepository({
      rootDir: FIXTURE_DIR,
      owner: "acme",
      name: "next-saas-demo",
      commitSha: "1234567",
      redact: true,
    });

    expect(redactedA.redacted).toBe(true);
    expect(() => parseGraphIR(redactedA)).not.toThrow();

    const serializedA = JSON.stringify(redactedA);
    // Original file paths and exported symbol names must not appear anywhere
    expect(serializedA).not.toContain("app/checkout/page.tsx");
    expect(serializedA).not.toContain("lib/billing.ts");
    expect(serializedA).not.toContain("createCheckout");
    expect(serializedA).not.toContain("STRIPE_WEBHOOK_SECRET");

    // Per-run random salt ensures two redacted runs produce different path hashes
    const fileIdsA = redactedA.nodes.filter((n) => n.id.startsWith("file:")).map((n) => n.id);
    const fileIdsB = redactedB.nodes.filter((n) => n.id.startsWith("file:")).map((n) => n.id);
    expect(fileIdsA.length).toBeGreaterThan(5);
    expect(fileIdsA).not.toEqual(fileIdsB);
  });

  it("supports Next.js Pages Router pages and API routes plus maxFiles truncation", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-pages-"));
    tempDirs.push(dir);
    const { mkdir } = await import("node:fs/promises");

    await mkdir(path.join(dir, "pages/api"), { recursive: true });
    await writeFile(
      path.join(dir, "pages/api/health.ts"),
      "export default function handler() { return { ok: true }; }\n",
      "utf8",
    );
    await writeFile(
      path.join(dir, "pages/about.tsx"),
      `export default function About() { fetch("/api/health"); return <main>About</main>; }\n`,
      "utf8",
    );

    const ir = await analyzeRepository({
      rootDir: dir,
      owner: "acme",
      name: "pages-demo",
      commitSha: "ccccccc",
    });

    const aboutNode = ir.nodes.find((n) => n.id === "file:pages/about.tsx");
    const apiNode = ir.nodes.find((n) => n.id === "file:pages/api/health.ts");
    expect(aboutNode).toMatchObject({ kind: "route", lane: "ui" });
    expect(apiNode).toMatchObject({ kind: "api_route", lane: "api" });
    expect(
      ir.edges.some(
        (e) =>
          e.source === "file:pages/about.tsx" &&
          e.target === "file:pages/api/health.ts" &&
          e.kind === "route_call",
      ),
    ).toBe(true);

    // Truncation test
    const truncated = await analyzeRepository({
      rootDir: dir,
      owner: "acme",
      name: "pages-demo",
      commitSha: "ccccccc",
      maxFiles: 1,
    });
    expect(truncated.stats.truncated).toBe(true);
    expect(truncated.stats.totalFiles).toBe(1);
  });

  it("dogfoods analyzeRepository on gittopo-oss itself cleanly and fast", async () => {
    const t0 = performance.now();
    const ir = await analyzeRepository({
      rootDir: REPO_ROOT,
      owner: "gittopo",
      name: "gittopo-oss",
      commitSha: "0123456789abcdef",
      defaultBranch: "main",
    });
    const elapsedMs = performance.now() - t0;

    expect(() => parseGraphIR(ir)).not.toThrow();
    expect(ir.stats.totalFiles).toBeGreaterThanOrEqual(25);
    expect(ir.domains.map((d) => d.id)).toEqual(
      expect.arrayContaining(["domain:analyzer", "domain:cli", "domain:graph-ir"]),
    );

    // Proves workspace package barrel resolution: analyzer imports from @gittopo/graph-ir resolve straight to graph-ir/src/*
    expect(
      ir.edges.some(
        (e) =>
          e.source === "file:packages/analyzer/src/analyze.ts" &&
          e.target === "file:packages/graph-ir/src/validate.ts" &&
          e.symbols.includes("parseGraphIR"),
      ),
    ).toBe(true);

    // CLI imports analyzeRepository directly from packages/analyzer/src/analyze.ts through barrel
    expect(
      ir.edges.some(
        (e) =>
          e.source === "file:packages/cli/src/commands.ts" &&
          e.target === "file:packages/analyzer/src/analyze.ts" &&
          e.symbols.includes("analyzeRepository"),
      ),
    ).toBe(true);

    // Sanity performance budget (< 5 seconds even on cold CI runners)
    expect(elapsedMs).toBeLessThan(5000);
  });

  it("resolves imports and cycles identically when rootDir is accessed through a symlink", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "gittopo-symlink-"));
    tempDirs.push(tmp);
    const linkDir = path.join(tmp, "linked-repo");
    await symlink(FIXTURE_DIR, linkDir, "dir");

    const directIr = await analyzeRepository({
      rootDir: FIXTURE_DIR,
      owner: "acme",
      name: "next-saas-demo",
      commitSha: "1234567",
    });
    const symlinkIr = await analyzeRepository({
      rootDir: linkDir,
      owner: "acme",
      name: "next-saas-demo",
      commitSha: "1234567",
    });

    expect({ ...symlinkIr, generatedAt: "fixed" }).toEqual({
      ...directIr,
      generatedAt: "fixed",
    });
    const cycles = detectCycles(symlinkIr, { excludeUtilities: true });
    expect(cycles.cycles).toEqual([["file:lib/cycle-a.ts", "file:lib/cycle-b.ts"]]);
  });
});
