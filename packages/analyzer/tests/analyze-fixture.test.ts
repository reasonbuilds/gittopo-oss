import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  GITTOPO_CLI_COMMAND,
  assertZeroSourceCodeEgress,
  computeBlastRadius,
  detectClientToServerLeaks,
  detectCycles,
  generateCompactAgentContext,
  generateFixPrompts,
  parseGraphIR,
  projectSemanticZoom,
  scoreRepoHealth,
} from "@gittopo/graph-ir";
import { afterEach, describe, expect, it } from "vitest";
import {
  analyzeRepository,
  analyzeRepositoryWithCoverage,
  redactGraphIR,
  scanRepositoryFiles,
} from "../src/index.js";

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

it("finds source import loops through server actions without relabeling their links", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-action-imports-"));
  tempDirs.push(dir);
  const sources = {
    "a.ts": `import { b } from "./b"; export async function a() { return b(); }`,
    "b.ts": `import { a } from "./a"; export async function b() { return a(); }`,
    "named.ts": `import { ns } from "./ns"; export async function named() { return ns(); }`,
    "ns.ts": `import * as lazy from "./lazy"; export async function ns() { return lazy.run(); }`,
    "lazy.ts": `export async function run() { return import("./named"); }`,
  };
  for (const [file, source] of Object.entries(sources)) {
    await writeFile(path.join(dir, file), `"use server";\n${source}\n`);
  }
  const ir = await analyzeRepository({
    rootDir: dir,
    owner: "acme",
    name: "action-imports",
    commitSha: "1234567",
  });
  expect(ir.edges.map((edge) => edge.kind)).toEqual(Array(5).fill("server_action_call"));
  expect(detectCycles(ir).cycles).toEqual([
    ["file:a.ts", "file:b.ts"],
    ["file:lazy.ts", "file:named.ts", "file:ns.ts"],
  ]);
  expect(detectCycles(ir, { edgeKinds: ["import"] }).cycles).toEqual([]);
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

    const dbQueries = ir.edges.filter((e) => e.kind === "db_query");
    expect(dbQueries.map((e) => `${e.source}->${e.target}`)).toEqual([
      "file:lib/billing.ts->table:subscriptions",
      "file:lib/billing.ts->table:users",
    ]);
    expect(
      ir.edges
        .filter((e) => e.kind === "import" && e.target === "file:db/schema.ts")
        .map((e) => e.source),
    ).toEqual(["file:lib/billing.ts", "file:lib/invoicing.ts"]);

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
    expect(billingBlast.impactedTables).toEqual(["table:subscriptions", "table:users"]);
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
    const { ir: truncated, droppedCodeFiles } = await analyzeRepositoryWithCoverage({
      rootDir: dir,
      owner: "acme",
      name: "pages-demo",
      commitSha: "ccccccc",
      maxFiles: 1,
    });
    expect(truncated.stats.truncated).toBe(true);
    expect(truncated.stats.totalFiles).toBe(1);
    expect(droppedCodeFiles).toBe(1);
    expect(truncated.stats).not.toHaveProperty("droppedCodeFiles");
  });

  it("retains every code file by default and counts only code files removed by a limit", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-file-limit-"));
    tempDirs.push(dir);
    for (let i = 0; i <= 5000; i++) await writeFile(path.join(dir, `${i}.ts`), "");
    await writeFile(path.join(dir, "schema.sql"), "");
    const full = await scanRepositoryFiles(dir);
    expect(full.codeFiles).toHaveLength(5001);
    expect(full.truncated).toBe(false);
    expect(full.droppedCodeFiles).toBe(0);
    const limited = await scanRepositoryFiles(dir, 0);
    expect(limited.codeFiles).toEqual([]);
    expect(limited.droppedCodeFiles).toBe(5001);
    expect(limited.sqlFiles).toEqual(["schema.sql"]);
  });

  it("dogfoods analyzeRepository on gittopo-oss itself cleanly and fast", async () => {
    const ir = await analyzeRepository({
      rootDir: REPO_ROOT,
      owner: "gittopo",
      name: "gittopo-oss",
      commitSha: "0123456789abcdef",
      defaultBranch: "main",
    });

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

    // The CLI's analysis import resolves through the package barrel to its implementation.
    expect(
      ir.edges.some(
        (e) =>
          e.source === "file:packages/cli/src/commands.ts" &&
          e.target === "file:packages/analyzer/src/analyze.ts" &&
          e.symbols.includes("analyzeRepositoryWithCoverage"),
      ),
    ).toBe(true);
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

  it("ignores TypeScript import type and export type so they never emit false boundary leaks, cycles, db_query, or sdk_call edges", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-import-type-"));
    tempDirs.push(dir);
    const { mkdir } = await import("node:fs/promises");

    await mkdir(path.join(dir, "app/profile"), { recursive: true });
    await mkdir(path.join(dir, "db"), { recursive: true });
    await mkdir(path.join(dir, "lib"), { recursive: true });

    await writeFile(
      path.join(dir, "db/schema.ts"),
      `
        import { pgTable, text } from "drizzle-orm/pg-core";
        export const accounts = pgTable("accounts", { id: text("id").primaryKey() });
        export type AccountRow = typeof accounts.$inferSelect;
      `,
      "utf8",
    );

    await writeFile(
      path.join(dir, "lib/client-safe.ts"),
      "export function formatLabel(name: string) { return name.trim(); }\n",
      "utf8",
    );

    await writeFile(
      path.join(dir, "lib/server-service.ts"),
      `
        import { accounts } from "../db/schema";
        import type { ClientProfileProps } from "../app/profile/page";
        export interface ServerDTO { id: string; label: string; }
        export function loadAccount(props?: ClientProfileProps) {
          const secret = process.env.DATABASE_SECRET_KEY;
          return { accounts, secret, props };
        }
      `,
      "utf8",
    );

    await writeFile(
      path.join(dir, "lib/index.ts"),
      `
        export { formatLabel } from "./client-safe";
        export { loadAccount } from "./server-service";
        export type { ServerDTO } from "./server-service";
      `,
      "utf8",
    );

    await writeFile(
      path.join(dir, "app/profile/page.tsx"),
      `
        "use client";
        import type OpenAI from "openai";
        import type { Mistral } from "@mistralai/mistralai";
        import type { accounts, AccountRow } from "../../db/schema";
        import type * as ServerNS from "../../lib/server-service";
        import type {} from "../../lib/server-service";
        import { formatLabel, type ServerDTO } from "../../lib";
        export type { ServerDTO as ReExportedDTO } from "../../lib/server-service";
        export type * from "../../lib/server-service";

        export interface ClientProfileProps {
          dto: ServerDTO;
          row?: AccountRow;
          tableType?: typeof accounts;
          client?: OpenAI | Mistral;
          ns?: typeof ServerNS;
        }

        export default function ProfilePage(props: ClientProfileProps) {
          return <main>{formatLabel(props.dto.label)}</main>;
        }
      `,
      "utf8",
    );

    const ir = await analyzeRepository({
      rootDir: dir,
      owner: "acme",
      name: "type-only-clean",
      commitSha: "ddddddd",
    });

    const profileEdges = ir.edges.filter((e) => e.source === "file:app/profile/page.tsx");
    // Only the runtime value import `formatLabel` -> `lib/client-safe.ts` should exist!
    expect(profileEdges.map((e) => `${e.target}:${e.kind}`)).toEqual([
      "file:lib/client-safe.ts:import",
    ]);

    // Zero false SDK hits for type-only OpenAI / Mistral imports
    expect(ir.nodes.find((n) => n.id === "sdk:openai")).toBeUndefined();
    expect(ir.nodes.find((n) => n.id === "sdk:mistral")).toBeUndefined();

    // Zero false circular dependency between server-service.ts and app/profile/page.tsx
    const cycles = detectCycles(ir, { excludeUtilities: true });
    expect(cycles.hasCycles).toBe(false);

    // Zero false boundary leaks in health scorer
    const health = scoreRepoHealth(ir);
    expect(health.metrics.clientToServerLeaks).toBe(0);
    expect(health.metrics.circularDeps).toBe(0);
    expect(health.score).toBe(100);
    expect(health.grade).toBe("A+");
  });

  it("reports only client imports of proven server code, never type or enum imports from the database package", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-leak-proof-"));
    tempDirs.push(dir);
    const { mkdir } = await import("node:fs/promises");
    await mkdir(path.join(dir, "prisma"), { recursive: true });
    await mkdir(path.join(dir, "lib/api"), { recursive: true });
    await mkdir(path.join(dir, "components"), { recursive: true });

    const files: Record<string, string> = {
      "prisma/schema.prisma": `
        model Integration {
          id   String @id
          name String
        }
        enum WorkspaceRole {
          owner
          member
        }
      `,
      "lib/types.ts": `
        import { Integration, WorkspaceRole } from "@prisma/client";
        export type IntegrationProps = Integration & { role: WorkspaceRole };
        export const PLAN_NAMES = ["free", "pro"];
      `,
      "lib/workspace-roles.ts": `
        import { WorkspaceRole } from "@prisma/client";
        export const WORKSPACE_ROLES = Object.values(WorkspaceRole);
      `,
      "lib/prisma.ts": `
        import { PrismaClient } from "@prisma/client";
        export const prisma = new PrismaClient();
      `,
      "lib/integrations.ts": `
        import { prisma } from "./prisma";
        export async function listIntegrations() {
          return prisma.integration.findMany();
        }
      `,
      "lib/api/errors.ts": `
        import "server-only";
        export function handleApiError(error: unknown) {
          return { error: String(error) };
        }
      `,
      "components/authorize-form.tsx": `
        "use client";
        import { Integration } from "@prisma/client";
        import { IntegrationProps, PLAN_NAMES } from "../lib/types";
        import { WORKSPACE_ROLES } from "../lib/workspace-roles";
        export function AuthorizeForm(props: { integration: Integration; details: IntegrationProps }) {
          return <p>{props.integration.name} {PLAN_NAMES.join()} {WORKSPACE_ROLES.join()}</p>;
        }
      `,
      "components/members.tsx": `
        "use client";
        import { WorkspaceRole } from "@prisma/client";
        export function Members() {
          return <p>{WorkspaceRole.owner}</p>;
        }
      `,
      "components/integration-list.tsx": `
        "use client";
        import { listIntegrations } from "../lib/integrations";
        import { handleApiError } from "../lib/api/errors";
        export function IntegrationList() {
          listIntegrations().catch(handleApiError);
          return null;
        }
      `,
    };
    for (const [file, content] of Object.entries(files)) {
      await writeFile(path.join(dir, file), content, "utf8");
    }

    const ir = await analyzeRepository({
      rootDir: dir,
      owner: "acme",
      name: "leak-proof",
      commitSha: "eeeeeee",
    });

    expect(ir.schemaVersion).toBe("1.1.0");
    expect(parseGraphIR(ir)).toEqual(ir);
    expect(ir.nodes.find((n) => n.id === "file:lib/api/errors.ts")?.serverOnly).toBe(true);
    expect(ir.nodes.filter((n) => n.serverOnly === true).map((n) => n.id)).toEqual([
      "file:lib/api/errors.ts",
    ]);
    const formToPrisma = ir.edges.filter(
      (e) => e.source === "file:components/authorize-form.tsx" && e.target === "sdk:prisma",
    );
    expect(formToPrisma.map((e) => [e.kind, e.symbols, e.typeOnly])).toEqual([
      ["sdk_call", ["Integration"], true],
    ]);
    const membersToPrisma = ir.edges.filter(
      (e) => e.source === "file:components/members.tsx" && e.target === "sdk:prisma",
    );
    expect(membersToPrisma.map((e) => [e.symbols, e.typeOnly])).toEqual([
      [["WorkspaceRole"], undefined],
    ]);

    const health = scoreRepoHealth(ir);
    const leaks = health.issues
      .filter((issue) => issue.category === "boundary_leak")
      .map((issue) => issue.affectedFiles)
      .sort((a, b) => a.join().localeCompare(b.join()));
    expect(leaks).toEqual([
      ["components/integration-list.tsx", "lib/api/errors.ts"],
      ["components/integration-list.tsx", "lib/integrations.ts"],
    ]);
    expect(health.metrics.clientToServerLeaks).toBe(2);
  });

  it("words a client import of server code by what the source shows, and names no import form with hidden names", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-leak-words-"));
    tempDirs.push(dir);
    const { mkdir } = await import("node:fs/promises");
    await mkdir(path.join(dir, "lib/checker"), { recursive: true });
    await mkdir(path.join(dir, "components"), { recursive: true });
    const files: Record<string, string> = {
      "lib/checker/utils.ts": `
        import { Redis } from "@upstash/redis";
        export function regionFormatter(region: string) {
          return region.toUpperCase();
        }
        export async function storeCheck(id: string) {
          const redis = Redis.fromEnv();
          await redis.set(id, "1");
        }
      `,
      "components/region.tsx": `
        "use client";
        import { regionFormatter } from "../lib/checker/utils";
        export function Region(props: { region: string }) {
          return <p>{regionFormatter(props.region)}</p>;
        }
      `,
      "components/lazy.tsx": `
        "use client";
        export async function load() {
          const mod = await import("../lib/checker/utils");
          return mod.regionFormatter("eu");
        }
      `,
      "components/setup.tsx": `
        "use client";
        import "../lib/checker/utils";
        export function Setup() {
          return null;
        }
      `,
    };
    for (const [file, content] of Object.entries(files)) {
      await writeFile(path.join(dir, file), content, "utf8");
    }
    const ir = await analyzeRepository({
      rootDir: dir,
      owner: "acme",
      name: "leak-words",
      commitSha: "eeeeeee",
    });
    const proof =
      'which holds server code: it loads the server client Upstash Redis. GitTopo reads the source and does not run the build, so it cannot tell whether a build keeps that server code out of the browser. To be safe, keep the server code in a file that no "use client" file imports or loads';
    const named = scoreRepoHealth(ir).issues.filter((i) => i.category === "boundary_leak");
    expect(new Map(named.map((i) => [i.affectedFiles[0], i.summary]))).toEqual(
      new Map([
        [
          "components/lazy.tsx",
          `"use client" file components/lazy.tsx loads lib/checker/utils.ts with a dynamic import(), ${proof}.`,
        ],
        [
          "components/region.tsx",
          `"use client" file components/region.tsx imports lib/checker/utils.ts, which holds server code: it loads the server client Upstash Redis. Names in its imports of lib/checker/utils.ts: regionFormatter. GitTopo reads the source and does not run the build, so it cannot tell whether a build keeps that server code out of the browser. To be safe, keep the server code in a file that no \"use client\" file imports or loads; if the imported code runs server code itself, call it through a server route or Server Action instead.`,
        ],
        [
          "components/setup.tsx",
          `"use client" file components/setup.tsx loads lib/checker/utils.ts, ${proof}.`,
        ],
      ]),
    );

    const ids = new Map<string, string>();
    const hidden = redactGraphIR(ir, "fixed-salt", ids);
    const hiddenPath = (file: string) =>
      hidden.nodes.find((n) => n.id === ids.get(`file:${file}`))?.filePath ?? "";
    for (const file of ["components/region.tsx", "components/lazy.tsx", "components/setup.tsx"]) {
      const symbols = hidden.edges.find(
        (e) => e.source === ids.get(`file:${file}`) && e.kind === "import",
      )?.symbols;
      expect(symbols).toEqual([expect.stringMatching(/^sym_[0-9a-f]{12}$/)]);
    }
    const twin = scoreRepoHealth(hidden);
    expect(twin.metrics).toEqual(scoreRepoHealth(ir).metrics);
    const target = hiddenPath("lib/checker/utils.ts");
    expect(
      new Set(twin.issues.filter((i) => i.category === "boundary_leak").map((i) => i.summary)),
    ).toEqual(
      new Set(
        ["components/region.tsx", "components/lazy.tsx", "components/setup.tsx"].map(
          (file) => `"use client" file ${hiddenPath(file)} imports ${target}, ${proof}.`,
        ),
      ),
    );
  });

  it("words every import form the map can hold without claiming a name is exported", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-leak-forms-"));
    tempDirs.push(dir);
    const { mkdir } = await import("node:fs/promises");
    await mkdir(path.join(dir, "lib"), { recursive: true });
    await mkdir(path.join(dir, "components"), { recursive: true });
    const clients: Record<string, string> = {
      named: `import { fmt } from "../lib/t";\nexport const a = () => fmt("eu");`,
      aliased: `import { fmt as f } from "../lib/t";\nexport const a = () => f("eu");`,
      default: `import persist from "../lib/t";\nexport const a = () => persist("x");`,
      namespace: `import * as u from "../lib/t";\nexport const a = () => u.fmt("eu");`,
      typebeside: `import { Cfg, fmt } from "../lib/t";\nexport const a = (c: Cfg) => fmt(c.region);`,
      dynamic: `export const a = async () => (await import("../lib/t")).fmt("eu");`,
      sideeffect: `import "../lib/t";\nexport const a = 1;`,
      several: `import persist, { fmt } from "../lib/t";\nimport * as u from "../lib/t";\nexport const a = async () => [persist("x"), fmt("eu"), u.store, (await import("../lib/t")).store];`,
    };
    const files: Record<string, string> = {
      "lib/t.ts": `
        import { Redis } from "@upstash/redis";
        export interface Cfg { region: string }
        export function fmt(region: string) {
          return region.toUpperCase();
        }
        export async function store(id: string) {
          const redis = Redis.fromEnv();
          await redis.set(id, "1");
        }
        export default function persist(id: string) {
          return store(id);
        }
      `,
      ...Object.fromEntries(
        Object.entries(clients).map(([name, body]) => [
          `components/${name}.tsx`,
          `"use client";\n${body}\n`,
        ]),
      ),
    };
    for (const [file, content] of Object.entries(files)) {
      await writeFile(path.join(dir, file), content, "utf8");
    }
    const ir = await analyzeRepository({
      rootDir: dir,
      owner: "acme",
      name: "leak-forms",
      commitSha: "eeeeeee",
    });

    const symbolsOf = (name: string) =>
      ir.edges.find((e) => e.source === `file:components/${name}.tsx` && e.kind === "import")
        ?.symbols;
    expect(ir.nodes.find((n) => n.id === "file:lib/t.ts")?.exportedSymbols).toEqual([
      "Cfg",
      "default",
      "fmt",
      "store",
    ]);
    expect(Object.fromEntries(Object.keys(clients).map((name) => [name, symbolsOf(name)]))).toEqual(
      {
        named: ["fmt"],
        aliased: ["fmt"],
        default: ["persist"],
        namespace: ["u"],
        typebeside: ["Cfg", "fmt"],
        dynamic: ["import()"],
        sideeffect: ["*"],
        several: ["fmt", "import()", "persist", "u"],
      },
    );

    const proof = "which holds server code: it loads the server client Upstash Redis.";
    const limit =
      'GitTopo reads the source and does not run the build, so it cannot tell whether a build keeps that server code out of the browser. To be safe, keep the server code in a file that no "use client" file imports or loads';
    const advice =
      "; if the imported code runs server code itself, call it through a server route or Server Action instead.";
    const named = (names: string) =>
      `imports lib/t.ts, ${proof} Names in its imports of lib/t.ts: ${names}. ${limit}${advice}`;
    const summaries = new Map(
      scoreRepoHealth(ir)
        .issues.filter((i) => i.category === "boundary_leak")
        .map((i) => [i.affectedFiles[0]?.replace(/^components\/|\.tsx$/g, ""), i.summary]),
    );
    const expected: Record<string, string> = {
      named: named("fmt"),
      aliased: named("fmt"),
      default: named("persist"),
      namespace: named("u"),
      typebeside: named("Cfg and fmt"),
      dynamic: `loads lib/t.ts with a dynamic import(), ${proof} ${limit}.`,
      sideeffect: `loads lib/t.ts, ${proof} ${limit}.`,
      several: `imports lib/t.ts and loads lib/t.ts with a dynamic import(), ${proof} Names in its imports of lib/t.ts: fmt, persist, and u. ${limit}${advice}`,
    };
    expect(Object.fromEntries(summaries)).toEqual(
      Object.fromEntries(
        Object.entries(expected).map(([name, text]) => [
          name,
          `"use client" file components/${name}.tsx ${text}`,
        ]),
      ),
    );
    for (const text of summaries.values()) {
      expect(text).not.toMatch(/imports (?!lib\/t\.ts)\S+ from|if (fmt|persist|u|Cfg) runs/);
    }

    const promptLine = (name: string) =>
      generateFixPrompts(ir)
        .find((p) => p.affectedFiles[0] === `components/${name}.tsx`)
        ?.prompt.split("\n")[0];
    expect(promptLine("namespace")).toBe(
      'Fix the client-to-server boundary leak where `components/namespace.tsx` (`"use client"`) imports `lib/t.ts` (names in its imports: `u`) (line 2).',
    );
    expect(promptLine("several")).toBe(
      'Fix the client-to-server boundary leak where `components/several.tsx` (`"use client"`) imports `lib/t.ts` and loads `lib/t.ts` with a dynamic import() (names in its imports: `fmt`, `persist`, `u`) (line 2).',
    );
  });

  it("words each source form behind the map's import marks by what is true of all of them", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-leak-marks-"));
    tempDirs.push(dir);
    const { mkdir } = await import("node:fs/promises");
    await mkdir(path.join(dir, "lib"), { recursive: true });
    await mkdir(path.join(dir, "components"), { recursive: true });
    const clients: Record<string, string> = {
      sideeffect: `import "../lib/t";\nexport const a = 1;`,
      require: `const t = require("../lib/t");\nexport const a = () => t.fmt("eu");`,
      exportstar: `export * from "../lib/t";`,
      dynamic: `export const a = async () => (await import("../lib/t")).fmt("eu");`,
      throughindex: `import { fmt } from "../lib";\nexport const a = () => fmt("eu");`,
    };
    const files: Record<string, string> = {
      "lib/t.ts": `
        import { Redis } from "@upstash/redis";
        export function fmt(region: string) {
          return region.toUpperCase();
        }
        export async function store(id: string) {
          await Redis.fromEnv().set(id, "1");
        }
      `,
      "lib/index.ts": `export { fmt } from "./t";\n`,
      ...Object.fromEntries(
        Object.entries(clients).map(([name, body]) => [
          `components/${name}.tsx`,
          `"use client";\n${body}\n`,
        ]),
      ),
    };
    for (const [file, content] of Object.entries(files)) {
      await writeFile(path.join(dir, file), content, "utf8");
    }
    const ir = await analyzeRepository({
      rootDir: dir,
      owner: "acme",
      name: "leak-marks",
      commitSha: "eeeeeee",
    });

    const symbolsOf = (name: string) =>
      ir.edges.find((e) => e.source === `file:components/${name}.tsx` && e.kind === "import")
        ?.symbols;
    expect(Object.fromEntries(Object.keys(clients).map((name) => [name, symbolsOf(name)]))).toEqual(
      {
        sideeffect: ["*"],
        require: ["*"],
        exportstar: ["*"],
        dynamic: ["import()"],
        throughindex: ["fmt"],
      },
    );

    const proof = "which holds server code: it loads the server client Upstash Redis.";
    const limit =
      'GitTopo reads the source and does not run the build, so it cannot tell whether a build keeps that server code out of the browser. To be safe, keep the server code in a file that no "use client" file imports or loads';
    const summaries = new Map(
      scoreRepoHealth(ir)
        .issues.filter((i) => i.category === "boundary_leak")
        .map((i) => [i.affectedFiles[0]?.replace(/^components\/|\.tsx$/g, ""), i.summary]),
    );
    const expected: Record<string, string> = {
      sideeffect: `loads lib/t.ts, ${proof} ${limit}.`,
      require: `loads lib/t.ts, ${proof} ${limit}.`,
      exportstar: `loads lib/t.ts, ${proof} ${limit}.`,
      dynamic: `loads lib/t.ts with a dynamic import(), ${proof} ${limit}.`,
      throughindex: `imports lib/t.ts, ${proof} Names in its imports of lib/t.ts: fmt. ${limit}; if the imported code runs server code itself, call it through a server route or Server Action instead.`,
    };
    expect(Object.fromEntries(summaries)).toEqual(
      Object.fromEntries(
        Object.entries(expected).map(([name, text]) => [
          name,
          `"use client" file components/${name}.tsx ${text}`,
        ]),
      ),
    );

    const prompts = generateFixPrompts(ir);
    const promptOf = (name: string) =>
      prompts.find((p) => p.affectedFiles[0] === `components/${name}.tsx`)?.prompt.split("\n") ??
      [];
    const how = (name: string) => promptOf(name)[0]?.replace(/^.*\(`"use client"`\) /, "");
    expect(Object.fromEntries(Object.keys(clients).map((name) => [name, how(name)]))).toEqual({
      sideeffect: "loads `lib/t.ts` (line 2).",
      require: "loads `lib/t.ts` (line 2).",
      exportstar: "loads `lib/t.ts` (line 2).",
      dynamic: "loads `lib/t.ts` with a dynamic import() (line 2).",
      throughindex: "imports `lib/t.ts` (names in its imports: `fmt`) (line 2).",
    });
    for (const name of Object.keys(clients)) {
      expect(promptOf(name).filter((line) => /^[14]\. /.test(line))).toEqual([
        `1. Remove from \`components/${name}.tsx\` what loads \`lib/t.ts\` at run time: its import, require() or re-export of \`lib/t.ts\`, or, if it imports \`lib/t.ts\` through a file that re-exports it (such as an index file), the names it takes from that file that come from \`lib/t.ts\`.`,
        '4. Confirm no `"use client"` component loads `lib/t.ts` or its database/server dependencies, directly or through a file that re-exports them.',
      ]);
    }
    for (const text of [...summaries.values(), ...prompts.map((p) => p.prompt)]) {
      expect(text).not.toMatch(/side effect/);
    }
  });

  it("words every source form of a link to a server client as loading the package, never as using it", async () => {
    const { mkdir } = await import("node:fs/promises");
    const direct: Record<string, string> = {
      exportstar: `export * from "pg";`,
      exportnamed: `export { Pool } from "pg";`,
      sideeffect: `import "pg";\nexport const a = 1;`,
      namespace: `import * as db from "pg";\nexport const a = () => new db.Pool();`,
      default: `import db from "pg";\nexport const a = () => new db.Pool();`,
      named: `import { Pool } from "pg";\nexport const a = () => new Pool();`,
      renamed: `import { Pool as P } from "pg";\nexport const a = () => new P();`,
      require: `const db = require("pg");\nexport const a = () => new db.Pool();`,
      dynamic: `export const a = async () => new (await import("pg")).Pool();`,
    };
    const throughFile: Record<string, string> = {
      viaprisma: `import { PrismaClient } from "../lib/prisma";\nexport const a = () => new PrismaClient();`,
      viastar: `import { fmt } from "../lib/star";\nexport const a = () => fmt("eu");`,
      vianamed: `import { fmt } from "../lib/named";\nexport const a = () => fmt("eu");`,
    };
    const fmt = "export function fmt(region: string) {\n  return region.toUpperCase();\n}\n";
    const libs: Record<string, string> = {
      "lib/star.ts": `export * from "@upstash/redis";\n${fmt}`,
      "lib/named.ts": `export { Redis } from "@upstash/redis";\n${fmt}`,
      "lib/prisma.ts": `export * from "@prisma/client";\n`,
    };
    const irs = [];
    for (const clients of [direct, throughFile]) {
      const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-leak-clients-"));
      tempDirs.push(dir);
      await mkdir(path.join(dir, "lib"), { recursive: true });
      await mkdir(path.join(dir, "components"), { recursive: true });
      const files: Record<string, string> = {
        ...libs,
        ...Object.fromEntries(
          Object.entries(clients).map(([name, body]) => [
            `components/${name}.tsx`,
            `"use client";\n${body}\n`,
          ]),
        ),
      };
      for (const [file, content] of Object.entries(files)) {
        await writeFile(path.join(dir, file), content, "utf8");
      }
      irs.push(
        await analyzeRepository({
          rootDir: dir,
          owner: "acme",
          name: "leak-clients",
          commitSha: "eeeeeee",
        }),
      );
    }
    const edges = irs.flatMap((ir) => ir.edges);

    const sdkSymbols = (source: string) =>
      edges.find((e) => e.source === `file:${source}` && e.kind === "sdk_call")?.symbols;
    expect({
      exportstar: sdkSymbols("components/exportstar.tsx"),
      exportnamed: sdkSymbols("components/exportnamed.tsx"),
      sideeffect: sdkSymbols("components/sideeffect.tsx"),
      namespace: sdkSymbols("components/namespace.tsx"),
      default: sdkSymbols("components/default.tsx"),
      named: sdkSymbols("components/named.tsx"),
      renamed: sdkSymbols("components/renamed.tsx"),
      require: sdkSymbols("components/require.tsx"),
      dynamic: sdkSymbols("components/dynamic.tsx"),
      viaprisma: sdkSymbols("components/viaprisma.tsx"),
      star: sdkSymbols("lib/star.ts"),
      reexport: sdkSymbols("lib/named.ts"),
    }).toEqual({
      exportstar: ["*"],
      exportnamed: ["Pool"],
      sideeffect: ["pg"],
      namespace: ["db"],
      default: ["db"],
      named: ["Pool"],
      renamed: ["Pool"],
      require: ["pg"],
      dynamic: ["pg"],
      viaprisma: ["PrismaClient"],
      star: ["*"],
      reexport: ["Redis"],
    });

    const pgReason = "PostgreSQL drivers open network connections with database credentials.";
    const loadsPg = (held: string) =>
      `loads PostgreSQL, which GitTopo counts as a server client.${held ? ` The map holds these names for that link: ${held}.` : ""} ${pgReason}`;
    const prismaReason =
      "PrismaClient and the Prisma driver adapters open database connections. GitTopo does not count Prisma's enums, types or the Prisma namespace as server code.";
    const proof = "which holds server code: it loads the server client Upstash Redis.";
    const limit =
      'GitTopo reads the source and does not run the build, so it cannot tell whether a build keeps that server code out of the browser. To be safe, keep the server code in a file that no "use client" file imports or loads; if the imported code runs server code itself, call it through a server route or Server Action instead.';
    const expected: Record<string, { summary: string; first: string; why: string }> = {
      exportstar: {
        summary: loadsPg(""),
        first: "loads `PostgreSQL` (line 2).",
        why: "PostgreSQL",
      },
      exportnamed: {
        summary: loadsPg("Pool"),
        first: "loads `PostgreSQL` (names the map holds for that link: `Pool`) (line 2).",
        why: "PostgreSQL",
      },
      sideeffect: {
        summary: loadsPg("pg"),
        first: "loads `PostgreSQL` (names the map holds for that link: `pg`) (line 2).",
        why: "PostgreSQL",
      },
      namespace: {
        summary: loadsPg("db"),
        first: "loads `PostgreSQL` (names the map holds for that link: `db`) (line 2).",
        why: "PostgreSQL",
      },
      default: {
        summary: loadsPg("db"),
        first: "loads `PostgreSQL` (names the map holds for that link: `db`) (line 2).",
        why: "PostgreSQL",
      },
      named: {
        summary: loadsPg("Pool"),
        first: "loads `PostgreSQL` (names the map holds for that link: `Pool`) (line 2).",
        why: "PostgreSQL",
      },
      renamed: {
        summary: loadsPg("Pool"),
        first: "loads `PostgreSQL` (names the map holds for that link: `Pool`) (line 2).",
        why: "PostgreSQL",
      },
      require: {
        summary: loadsPg("pg"),
        first: "loads `PostgreSQL` (names the map holds for that link: `pg`) (line 2).",
        why: "PostgreSQL",
      },
      dynamic: {
        summary: loadsPg("pg"),
        first: "loads `PostgreSQL` (names the map holds for that link: `pg`) (line 2).",
        why: "PostgreSQL",
      },
      viaprisma: {
        summary: `loads Prisma, which GitTopo counts as a server client. The map holds these names for that link: PrismaClient. ${prismaReason}`,
        first: "loads `Prisma` (names the map holds for that link: `PrismaClient`) (line 2).",
        why: "Prisma",
      },
      viastar: {
        summary: `imports lib/star.ts, ${proof} Names in its imports of lib/star.ts: fmt. ${limit}`,
        first: "imports `lib/star.ts` (names in its imports: `fmt`) (line 2).",
        why: "lib/star.ts",
      },
      vianamed: {
        summary: `imports lib/named.ts, ${proof} Names in its imports of lib/named.ts: fmt. ${limit}`,
        first: "imports `lib/named.ts` (names in its imports: `fmt`) (line 2).",
        why: "lib/named.ts",
      },
    };
    const issues = irs
      .flatMap((ir) => scoreRepoHealth(ir).issues)
      .filter((i) => i.category === "boundary_leak");
    const prompts = irs.flatMap((ir) => generateFixPrompts(ir));
    const context = irs.map((ir) => generateCompactAgentContext(ir)).join("\n");
    expect(issues).toHaveLength(Object.keys(expected).length);
    for (const [name, want] of Object.entries(expected)) {
      const file = `components/${name}.tsx`;
      const summary = issues.find((i) => i.affectedFiles[0] === file)?.summary;
      const lines = prompts.find((p) => p.affectedFiles[0] === file)?.prompt.split("\n") ?? [];
      expect(summary).toBe(`"use client" file ${file} ${want.summary}`);
      expect(lines[0]).toBe(
        `Fix the client-to-server boundary leak where \`${file}\` (\`"use client"\`) ${want.first}`,
      );
      expect(lines).toContain(
        want.why === "PostgreSQL"
          ? `- \`PostgreSQL\` is a server client. ${pgReason}`
          : want.why === "Prisma"
            ? `- \`Prisma\` is a server client. ${prismaReason}`
            : `- \`${want.why}\` holds server code: it loads the server client Upstash Redis.`,
      );
      for (const text of [summary ?? "", ...lines]) {
        expect(text).not.toMatch(
          /\buses\b[^.]*(PostgreSQL|Prisma\b|Upstash)|at run time through|uses the server client/,
        );
      }
    }
    expect(context).toContain("  - `components/exportstar.tsx` -> `PostgreSQL`\n");
    expect(context).toContain("  - `components/exportnamed.tsx` -> `PostgreSQL` (`Pool`)\n");
    expect(context).not.toMatch(/\(exports\)/);
  });

  it("words every source form of a link to an API route by what is true of all of them", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-leak-routes-"));
    tempDirs.push(dir);
    const { mkdir } = await import("node:fs/promises");
    await mkdir(path.join(dir, "app/api/x"), { recursive: true });
    await mkdir(path.join(dir, "components"), { recursive: true });
    const route = "../app/api/x/route";
    const clients: Record<string, string> = {
      named: `import { helper } from "${route}";\nexport const a = () => helper();`,
      sideeffect: `import "${route}";\nexport const a = 1;`,
      require: `const r = require("${route}");\nexport const a = () => r.helper();`,
      exportstar: `export * from "${route}";`,
      dynamic: `export const a = async () => (await import("${route}")).helper();`,
    };
    const files: Record<string, string> = {
      "app/api/x/route.ts":
        'export async function GET() {\n  return new Response("ok");\n}\nexport const helper = () => 1;\n',
      ...Object.fromEntries(
        Object.entries(clients).map(([name, body]) => [
          `components/${name}.tsx`,
          `"use client";\n${body}\n`,
        ]),
      ),
    };
    for (const [file, content] of Object.entries(files)) {
      await writeFile(path.join(dir, file), content, "utf8");
    }
    const ir = await analyzeRepository({
      rootDir: dir,
      owner: "acme",
      name: "leak-routes",
      commitSha: "eeeeeee",
    });

    const symbolsOf = (name: string) =>
      ir.edges.find((e) => e.source === `file:components/${name}.tsx` && e.kind === "import")
        ?.symbols;
    expect(Object.fromEntries(Object.keys(clients).map((name) => [name, symbolsOf(name)]))).toEqual(
      {
        named: ["helper"],
        sideeffect: ["*"],
        require: ["*"],
        exportstar: ["*"],
        dynamic: ["import()"],
      },
    );
    const target = "API route app/api/x/route.ts";
    const rest = "directly instead of calling it over HTTP or a Server Action.";
    const summaries = Object.fromEntries(
      scoreRepoHealth(ir)
        .issues.filter((i) => i.category === "boundary_leak")
        .map((i) => [i.affectedFiles[0]?.replace(/^components\/|\.tsx$/g, ""), i.summary]),
    );
    expect(summaries).toEqual(
      Object.fromEntries(
        Object.entries({
          named: `imports ${target}`,
          sideeffect: `loads ${target}`,
          require: `loads ${target}`,
          exportstar: `loads ${target}`,
          dynamic: `loads ${target} with a dynamic import()`,
        }).map(([name, how]) => [name, `"use client" file components/${name}.tsx ${how} ${rest}`]),
      ),
    );
    const prompts = generateFixPrompts(ir);
    const how = (name: string) =>
      prompts
        .find((p) => p.affectedFiles[0] === `components/${name}.tsx`)
        ?.prompt.split("\n")[0]
        ?.replace(/^.*\(`"use client"`\) /, "");
    expect(Object.fromEntries(Object.keys(clients).map((name) => [name, how(name)]))).toEqual({
      named: "imports `app/api/x/route.ts` (names in its imports: `helper`) (line 2).",
      sideeffect: "loads `app/api/x/route.ts` (line 2).",
      require: "loads `app/api/x/route.ts` (line 2).",
      exportstar: "loads `app/api/x/route.ts` (line 2).",
      dynamic: "loads `app/api/x/route.ts` with a dynamic import() (line 2).",
    });

    const hidden = scoreRepoHealth(redactGraphIR(ir))
      .issues.filter((i) => i.category === "boundary_leak")
      .map((i) => i.summary.replace(/redacted\/[0-9a-f]{16}\.tsx?/g, "X"));
    expect(hidden).toEqual(
      Object.keys(clients).map(() => `"use client" file X imports API route X ${rest}`),
    );
  });

  it("words every source form of a link to a database table by what is true of all of them", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-leak-tables-"));
    tempDirs.push(dir);
    const { mkdir } = await import("node:fs/promises");
    for (const folder of ["components", "prisma", "lib", "db"]) {
      await mkdir(path.join(dir, folder), { recursive: true });
    }
    const files: Record<string, string> = {
      "prisma/schema.prisma": "model User {\n  id Int @id\n}\n",
      "lib/prisma.ts":
        'import { PrismaClient } from "@prisma/client";\nexport const prisma = new PrismaClient();\n',
      "db/index.ts":
        'import { drizzle } from "drizzle-orm/node-postgres";\nimport * as schema from "./schema";\nexport const db = drizzle(process.env.DATABASE_URL!, { schema });\n',
      "db/schema.ts":
        'import { pgTable, text } from "drizzle-orm/pg-core";\nexport const accounts = pgTable("accounts", { id: text("id") });\n',
      "components/prismacall.tsx":
        '"use client";\nimport { prisma } from "../lib/prisma";\nexport const a = () => prisma.user.findMany();\n',
      "components/prismacomputed.tsx":
        '"use client";\nimport { prisma } from "../lib/prisma";\nconst op = "findMany";\nexport const a = () => prisma.user[op]();\n',
      "components/drizzleselect.tsx":
        '"use client";\nimport { db } from "../db";\nimport { accounts } from "../db/schema";\nexport const a = () => db.select().from(accounts);\n',
      "components/drizzlerelational.tsx":
        '"use client";\nimport { db } from "../db";\nexport const a = () => db.query.accounts.findMany();\n',
      "components/localtable.tsx":
        '"use client";\nimport { pgTable, text } from "drizzle-orm/pg-core";\nimport { db } from "../db";\nexport const notes = pgTable("notes", { id: text("id") });\nexport const a = () => db.select().from(notes);\n',
    };
    for (const [file, content] of Object.entries(files)) {
      await writeFile(path.join(dir, file), content, "utf8");
    }
    const ir = await analyzeRepository({
      rootDir: dir,
      owner: "acme",
      name: "leak-tables",
      commitSha: "eeeeeee",
    });

    const tableLink = (name: string) =>
      ir.edges.find(
        (e) => e.source === `file:components/${name}.tsx` && e.target.startsWith("table:"),
      );
    expect(
      Object.fromEntries(
        ["prismacall", "prismacomputed", "drizzleselect", "drizzlerelational", "localtable"].map(
          (name) => [name, [tableLink(name)?.kind, tableLink(name)?.symbols]],
        ),
      ),
    ).toEqual({
      prismacall: ["db_query", ["user.findMany"]],
      prismacomputed: ["db_query", ["user"]],
      drizzleselect: ["db_query", ["accounts"]],
      drizzlerelational: ["db_query", ["accounts.findMany"]],
      localtable: ["db_query", ["notes"]],
    });

    const calls = (table: string, file: string) => ({
      how: `calls the database itself on table ${table} (defined in ${file})`,
      title: "Remove database call",
      step1: `1. Remove the direct use of table \`${table}\` from`,
      step4: '4. Confirm no `"use client"` file calls the database itself.',
    });
    const uses = (table: string, file: string) => ({
      how: `uses the database table ${table} (defined in ${file})`,
      title: "Remove database access",
      step1: `1. Remove the use of table \`${table}\` from`,
      step4: '4. Confirm no `"use client"` file uses a database table.',
    });
    const expected = {
      prismacall: calls("User", "prisma/schema.prisma"),
      prismacomputed: calls("User", "prisma/schema.prisma"),
      drizzleselect: uses("accounts", "db/schema.ts"),
      drizzlerelational: calls("accounts", "db/schema.ts"),
      localtable: uses("notes", "components/localtable.tsx"),
    };
    const issues = scoreRepoHealth(ir).issues.filter((i) =>
      i.title.startsWith("Client file uses a database table"),
    );
    const prompts = generateFixPrompts(ir).filter((p) => p.title.startsWith("Remove database"));
    expect(issues).toHaveLength(5);
    for (const [name, want] of Object.entries(expected)) {
      const file = `components/${name}.tsx`;
      expect(issues.find((i) => i.affectedFiles[0] === file)?.summary).toBe(
        `"use client" file ${file} ${want.how}. GitTopo counts database tables as server code. To be safe, use database tables only in server code and call that code through a server route or Server Action.`,
      );
      const prompt = prompts.find((p) => p.affectedFiles[0] === file);
      expect(prompt?.title).toBe(`${want.title} from client file ${file}`);
      const lines = prompt?.prompt.split("\n") ?? [];
      expect(lines[0]?.replace(/ \(line \d+\)\.$/, "")).toBe(
        `Fix the client-to-server boundary leak where \`${file}\` (\`"use client"\`) ${want.how}`,
      );
      expect(lines.filter((l) => /^[14]\. /.test(l))).toEqual([
        `${want.step1} \`${file}\`.`,
        want.step4,
      ]);
      expect(prompt?.prompt).not.toMatch(/imports? (the database table|a database table object)/);
    }
  });

  it("words every source form of a server-only mark as loading the module", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-leak-marks-only-"));
    tempDirs.push(dir);
    const { mkdir } = await import("node:fs/promises");
    await mkdir(path.join(dir, "lib"), { recursive: true });
    await mkdir(path.join(dir, "components"), { recursive: true });
    const fmt = "export function fmt(region: string) {\n  return region.toUpperCase();\n}\n";
    const servers: Record<string, string> = {
      serveronly: `import "server-only";\n${fmt}`,
      named: `import { readFileSync } from "fs";\nexport const read = () => readFileSync("x");\n${fmt}`,
      require: `const fs = require("node:fs");\nexport const read = () => fs.readFileSync("x");\n${fmt}`,
      dynamic: `export const read = async () => (await import("fs")).readFileSync("x");\n${fmt}`,
      reexport: `export * from "fs";\n${fmt}`,
    };
    const files: Record<string, string> = {};
    for (const [name, body] of Object.entries(servers)) {
      files[`lib/${name}.ts`] = body;
      files[`components/${name}.tsx`] =
        `"use client";\nimport { fmt } from "../lib/${name}";\nexport const a = () => fmt("eu");\n`;
    }
    for (const [file, content] of Object.entries(files)) {
      await writeFile(path.join(dir, file), content, "utf8");
    }
    const ir = await analyzeRepository({
      rootDir: dir,
      owner: "acme",
      name: "leak-marks-only",
      commitSha: "eeeeeee",
    });

    const mark =
      'has a server-only mark (it loads "server-only" or one of the Node.js built-in modules GitTopo counts as server only, such as fs or net).';
    const issues = scoreRepoHealth(ir).issues.filter((i) => i.category === "boundary_leak");
    const prompts = generateFixPrompts(ir);
    for (const name of Object.keys(servers)) {
      const file = `components/${name}.tsx`;
      expect(ir.nodes.find((n) => n.id === `file:lib/${name}.ts`)?.serverOnly).toBe(true);
      expect(issues.find((i) => i.affectedFiles[0] === file)?.summary).toBe(
        `"use client" file ${file} imports lib/${name}.ts, which holds server code: it ${mark} Names in its imports of lib/${name}.ts: fmt. GitTopo reads the source and does not run the build, so it cannot tell whether a build keeps that server code out of the browser. To be safe, keep the server code in a file that no "use client" file imports or loads; if the imported code runs server code itself, call it through a server route or Server Action instead.`,
      );
      expect(prompts.find((p) => p.affectedFiles[0] === file)?.prompt.split("\n")).toContain(
        `- \`lib/${name}.ts\` holds server code: it ${mark}`,
      );
    }
  });

  it("follows the compiler settings for kept value imports and reports a client that uses a database driver", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-leak-compiler-"));
    tempDirs.push(dir);
    const { mkdir } = await import("node:fs/promises");
    await mkdir(path.join(dir, "lib"), { recursive: true });
    await mkdir(path.join(dir, "components"), { recursive: true });

    const files: Record<string, string> = {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { verbatimModuleSyntax: true, jsx: "react-jsx" },
      }),
      "lib/billing-client.ts": `
        import nodemailer from "nodemailer";
        export class BillingClient {
          transport = nodemailer.createTransport({});
        }
      `,
      "components/billing-badge.tsx": `
        "use client";
        import { BillingClient } from "../lib/billing-client";
        export function BillingBadge(props: { client?: BillingClient }) {
          return <span>{String(props.client)}</span>;
        }
      `,
      "components/raw-query.tsx": `
        "use client";
        import { Pool } from "pg";
        export async function RawQuery() {
          await new Pool().query("select 1");
          return null;
        }
      `,
    };
    for (const [file, content] of Object.entries(files)) {
      await writeFile(path.join(dir, file), content, "utf8");
    }

    const ir = await analyzeRepository({
      rootDir: dir,
      owner: "acme",
      name: "leak-compiler",
      commitSha: "fffffff",
    });

    const leaks = scoreRepoHealth(ir)
      .issues.filter((issue) => issue.category === "boundary_leak")
      .map((issue) => issue.affectedFiles)
      .sort((x, y) => x.join().localeCompare(y.join()));
    expect(leaks).toEqual([
      ["components/billing-badge.tsx", "lib/billing-client.ts"],
      ["components/raw-query.tsx", "PostgreSQL"],
    ]);
  });

  it("reports clients that reach Node-only modules, Prisma 7 adapters, a default-imported Prisma client, and queue, mail, and search clients", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-leak-node-only-"));
    tempDirs.push(dir);
    const { mkdir } = await import("node:fs/promises");
    await mkdir(path.join(dir, "lib"), { recursive: true });
    await mkdir(path.join(dir, "components"), { recursive: true });

    const servers: Record<string, string> = {
      "lib/files.ts": `
        import { readFileSync } from "node:fs";
        export function readNotes() { return readFileSync("notes.txt", "utf8"); }
      `,
      "lib/lazy-files.ts": `
        export async function readLater() { const fs = await import("fs"); return fs.readFileSync("x"); }
      `,
      "lib/prisma7.ts": `
        import { PrismaPg } from "@prisma/adapter-pg";
        import { PrismaClient } from "@/generated/prisma/client";
        export const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: "" }) });
      `,
      "lib/prisma-default.ts": `
        import pkg from "@prisma/client";
        const { PrismaClient } = pkg;
        export const prisma = new PrismaClient();
      `,
      "lib/kafka.ts": `
        import { Kafka } from "kafkajs";
        export const kafka = new Kafka({ brokers: [] });
      `,
      "lib/queue.ts": `
        import amqp from "amqplib";
        export const connect = () => amqp.connect("amqp://localhost");
      `,
      "lib/analytics.ts": `
        import { createClient } from "@clickhouse/client";
        export const clickhouse = createClient();
      `,
      "lib/admin.ts": `
        import admin from "firebase-admin";
        export const app = admin.initializeApp();
      `,
      "lib/search.ts": `
        import { Client } from "@elastic/elasticsearch";
        export const search = new Client({ node: "http://localhost:9200" });
      `,
      "lib/sms.ts": `
        import twilio from "twilio";
        export const sms = twilio("sid", "token");
      `,
      "lib/sendgrid.ts": `
        import sgMail from "@sendgrid/mail";
        export const send = (to: string) => sgMail.send({ to, from: "a@b.c", subject: "x" });
      `,
      "lib/resend.ts": `
        import { Resend } from "resend";
        export const resend = new Resend("key");
      `,
      "lib/cache.ts": `
        import { Redis } from "@upstash/redis";
        export const redis = new Redis({ url: "", token: "" });
      `,
      "lib/tls-types.ts": `
        import type * as tls from "node:tls";
        import { createHash } from "node:crypto";
        import path from "node:path";
        export type Options = tls.ConnectionOptions;
        export const hash = (s: string) => createHash("sha1").update(path.basename(s)).digest("hex");
      `,
      "lib/payments.ts": `
        import Stripe from "stripe";
        export const stripe = new Stripe("key");
      `,
      "lib/browser-firebase.ts": `
        import { initializeApp } from "firebase/app";
        export const app = initializeApp({});
      `,
    };
    const files: Record<string, string> = { ...servers };
    const names = Object.keys(servers).map((file) =>
      file.replace(/^lib\//, "").replace(/\.ts$/, ""),
    );
    for (const name of names) {
      files[`components/use-${name}.tsx`] = `
        "use client";
        import * as server from "../lib/${name}";
        export function Use() { return <p>{String(Object.keys(server))}</p>; }
      `;
    }
    for (const [file, content] of Object.entries(files)) {
      await writeFile(path.join(dir, file), content, "utf8");
    }

    const ir = await analyzeRepository({
      rootDir: dir,
      owner: "acme",
      name: "leak-node-only",
      commitSha: "cdcdcdc",
    });

    expect(
      ir.nodes
        .filter((n) => n.serverOnly === true)
        .map((n) => n.filePath)
        .sort(),
    ).toEqual(["lib/files.ts", "lib/lazy-files.ts"]);
    expect(
      ir.edges
        .filter((e) => e.source === "file:lib/prisma-default.ts" && e.target === "sdk:prisma")
        .map((e) => e.symbols),
    ).toEqual([["PrismaClient", "pkg"]]);
    expect(ir.nodes.find((n) => n.id === "sdk:firebase-admin")?.label).toBe("Firebase Admin");

    const leaks = scoreRepoHealth(ir)
      .issues.filter((issue) => issue.category === "boundary_leak")
      .map((issue) => issue.affectedFiles[1]);
    expect(detectClientToServerLeaks(ir).map((l) => l.targetRef)).toEqual([
      "lib/admin.ts",
      "lib/analytics.ts",
      "lib/cache.ts",
      "lib/files.ts",
      "lib/kafka.ts",
      "lib/lazy-files.ts",
      "lib/prisma-default.ts",
      "lib/prisma7.ts",
      "lib/queue.ts",
      "lib/resend.ts",
      "lib/search.ts",
      "lib/sendgrid.ts",
      "lib/sms.ts",
    ]);
    expect(leaks).not.toContain("lib/payments.ts");
    expect(leaks).not.toContain("lib/browser-firebase.ts");
    expect(leaks).not.toContain("lib/tls-types.ts");

    expect(generateCompactAgentContext(ir)).toContain(
      'Server-only modules (do not import from `"use client"`): `lib/admin.ts`, `lib/analytics.ts`, `lib/cache.ts`, `lib/files.ts`, `lib/kafka.ts`, `lib/lazy-files.ts` (+7 more)',
    );
  });

  it("treats a guarded import() as dropped only when Next.js 15 webpack, Next.js 16 webpack and Next.js 16 Turbopack all drop it", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-guard-forms-"));
    tempDirs.push(dir);
    const { mkdir } = await import("node:fs/promises");
    // Each form, and whether any of three production builds of a "use client" file that calls it keeps its
    // import: Next.js 15.5.8 webpack, Next.js 16.5.1 webpack and Next.js 16.5.1 Turbopack. The babel forms
    // were built with a .babelrc, and both webpack builds then keep the import.
    const forms: Record<string, { keptByABuild: boolean; babel?: boolean; source: string }> = {
      babel_rt_nodejs: {
        keptByABuild: true,
        babel: true,
        source:
          'export async function load(): Promise<unknown> {\n  if (process.env.NEXT_RUNTIME === "nodejs") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gg_if_undef: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gg_if_undef_rev: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if ("undefined" === typeof window) { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gg_if_undef_loose: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window == "undefined") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gg_not_ne: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (!(typeof window !== "undefined")) { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gg_double_not: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (!!(typeof window === "undefined")) { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gg_ne_object: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window !== "object") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gg_eq_function: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "function") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gg_eq_object_else: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "object") { return 1; } else { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gg_ne_undef_else: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window !== "undefined") { return 1; } else { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gg_nested_outer: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { if (Math.random() > 0.5) { const fs = await import("fs"); return fs.existsSync("/x"); } }\n  return null;\n}\n',
      },
      gg_nested_inner: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (Math.random() > 0.5) { if (typeof window === "undefined") { const fs = await import("fs"); return fs.existsSync("/x"); } }\n  return null;\n}\n',
      },
      gg_elseif: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (Math.random() > 0.5) { return 1; } else if (typeof window === "undefined") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gg_and_expr: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  const r = typeof window === "undefined" && (await import("fs")); return r;\n  return null;\n}\n',
      },
      gg_or_expr: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  const r = typeof window !== "undefined" || (await import("fs")); return r;\n  return null;\n}\n',
      },
      gg_and_both: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "undefined" && Math.random() > 0.5) { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gg_ternary: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  const m = typeof window === "undefined" ? await import("fs") : null; return m;\n  return null;\n}\n',
      },
      gg_ternary_else: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  const m = typeof window !== "undefined" ? null : await import("fs"); return m;\n  return null;\n}\n',
      },
      gg_node_prefix: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { const fs = await import("node:fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gg_rt_nodejs: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (process.env.NEXT_RUNTIME === "nodejs") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gg_rt_edge: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (process.env.NEXT_RUNTIME === "edge") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gg_rt_truthy: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (process.env.NEXT_RUNTIME) { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gg_rt_not_else: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (!process.env.NEXT_RUNTIME) { return 1; } else { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gg_rt_ne_empty: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (process.env.NEXT_RUNTIME !== "") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gg_arrow_return: {
        keptByABuild: false,
        source:
          'export const load = async (): Promise<unknown> => (typeof window === "undefined" ? (await import("fs")).existsSync("/x") : null);\n',
      },
      gg_iife: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  typeof window === "undefined" && (async () => { const fs = await import("fs"); console.log(fs); })();\n  return null;\n}\n',
      },
      gk_ne_function: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window !== "function") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gk_eq_object: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "object") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gk_else_kept: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { return 1; } else { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gk_eq_undefined_ident: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window == undefined) { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gk_helper_fn: {
        keptByABuild: true,
        source:
          'const isServer = () => typeof window === "undefined";\nexport async function load(): Promise<unknown> {\n  if (isServer()) { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gk_helper_const: {
        keptByABuild: true,
        source:
          'const isServer = typeof window === "undefined";\nexport async function load(): Promise<unknown> {\n  if (isServer) { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gk_similar_name: {
        keptByABuild: true,
        source:
          'declare const windows: unknown;\nexport async function load(): Promise<unknown> {\n  if (typeof windows === "undefined") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gk_typeof_self: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof self === "undefined") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gk_typeof_document: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof document === "undefined") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gk_globalthis_window: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof globalThis.window === "undefined") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gk_optional_window: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window?.document === "undefined") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gk_rt_optional: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  if (process.env?.NEXT_RUNTIME === "nodejs") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gk_rt_computed: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (process.env["NEXT_RUNTIME"] === "nodejs") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gk_after_if_return: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window !== "undefined") return null;\n  const fs = await import("fs"); return fs.existsSync("/x");\n  return null;\n}\n',
      },
      gk_after_if_throw: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window !== "undefined") { throw new Error("server only"); }\n  const fs = await import("fs"); return fs.existsSync("/x");\n  return null;\n}\n',
      },
      gk_rt_after_if: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  if (process.env.NEXT_RUNTIME !== "nodejs") return null;\n  const fs = await import("fs"); return fs.existsSync("/x");\n  return null;\n}\n',
      },
      gk_switch: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  switch (typeof window) { case "undefined": { const fs = await import("fs"); return fs.existsSync("/x"); } }\n  return null;\n}\n',
      },
      gk_or_left_unknown: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  if (Math.random() > 0.5 || typeof window === "undefined") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gk_shadow_param: {
        keptByABuild: true,
        source:
          'export async function load(window?: unknown): Promise<unknown> {\n  if (typeof window === "undefined") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gk_shadow_const: {
        keptByABuild: true,
        source:
          'const window = undefined;\nexport async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gk_shadow_process: {
        keptByABuild: true,
        source:
          'const process = { env: { NEXT_RUNTIME: "nodejs" } };\nexport async function load(): Promise<unknown> {\n  if (process.env.NEXT_RUNTIME === "nodejs") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gk_unguarded: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  const fs = await import("fs"); return fs.existsSync("/x");\n  return null;\n}\n',
      },
      gr_require_guarded: {
        keptByABuild: false,
        source:
          'declare const require: (s: string) => any;\nexport async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { const fs = require("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      nd_import_equals_process: {
        keptByABuild: true,
        source:
          'namespace NP { export const env = { NEXT_RUNTIME: "nodejs" }; }\nimport process = NP;\nexport async function load(): Promise<unknown> {\n  if (process.env.NEXT_RUNTIME === "nodejs") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      nd_import_equals_require_process: {
        keptByABuild: true,
        source:
          'import process = require("./p");\nexport async function load(): Promise<unknown> {\n  if (process.env.NEXT_RUNTIME === "nodejs") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      nd_import_equals_window: {
        keptByABuild: true,
        source:
          'namespace NS { export const w = undefined; }\nimport window = NS.w;\nexport async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      nv_window_assigned_bare: {
        keptByABuild: true,
        source:
          'export function reset() { (window as any) = undefined; }\nexport async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      nm_ternary_in_if: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "undefined" ? true : false) { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      nq_require_space: {
        keptByABuild: false,
        source:
          'declare const require: (s: string) => any;\nexport async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { const fs = require ("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      nd_class_member: {
        keptByABuild: false,
        source:
          'export class A { window = 1; process = 2; }\nexport async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      nd_type_alias: {
        keptByABuild: false,
        source:
          'type window = string;\nexport type X = window;\nexport async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      nd_object_key: {
        keptByABuild: false,
        source:
          'export const o = { window: 1, process: 2 };\nexport async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      nd_label: {
        keptByABuild: false,
        source:
          'export function f() { window: for (;;) { break window; } }\nexport async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      nd_fn_type_param: {
        keptByABuild: false,
        source:
          'export type F = (window: string) => void;\nexport async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      nd_interface_process: {
        keptByABuild: false,
        source:
          'interface process { a: string }\nexport type X = process;\nexport async function load(): Promise<unknown> {\n  if (process.env.NEXT_RUNTIME === "nodejs") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      nv_global_window_assigned: {
        keptByABuild: false,
        source:
          '(globalThis as any).window = undefined;\nexport async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      c5g_nested_fn_decl: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { function inner() { return import("fs"); } const fs = await inner(); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      c5h_block_fn_rt: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  if (process.env.NEXT_RUNTIME === "nodejs") { function inner() { return import("fs"); } const fs = await inner(); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      c5h_else_fn_decl: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window !== "undefined") { return 1; } else { function inner() { return import("fs"); } const fs = await inner(); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      c5h_toplevel_block_fn: {
        keptByABuild: true,
        source:
          'if (typeof window === "undefined") { function inner() { return import("fs"); } (globalThis as any).__x = inner; }\nexport async function load(): Promise<unknown> { return null; }\n',
      },
      c5h_block_class_method: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { class K { m() { return import("fs"); } } const fs = await new K().m(); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      c5h_block_var_arrow: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { var f = () => import("fs"); const fs = await f(); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      c5h_ternary_fn_expr: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  const p = typeof window === "undefined" ? (function () { return import("fs"); })() : null; return p;\n  return null;\n}\n',
      },
      c6g_fn_in_arrow: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { const f = () => { function inner() { return import("fs"); } return inner(); }; const fs = await f(); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      c6g_fn_in_method: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { class K { m() { function inner() { return import("fs"); } return inner(); } } const fs = await new K().m(); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      c6g_fn_plus_direct: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { function noop() { return 1; } noop(); const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      c6_class_static_block_fn: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { class K { static p = null; static { function inner() { return import("fs"); } K.p = inner(); } } const fs: any = await K.p; return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      c6b_top_static_block_fn: {
        keptByABuild: true,
        source:
          'if (typeof window === "undefined") { class K { static { function inner() { return import("fs"); } (globalThis as any).__x = inner; } } }\nexport async function load(): Promise<unknown> { return (globalThis as any).__x ?? null; }\n',
      },
      c6b_static_block_fn_else: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window !== "undefined") { return 1; } else { class K { static p: any = null; static { function inner() { return import("fs"); } K.p = inner(); } } const fs: any = await K.p; return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      c6b_static_block_fn_rt: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  if (process.env.NEXT_RUNTIME === "nodejs") { class K { static p: any = null; static { function inner() { return import("fs"); } K.p = inner(); } } const fs: any = await K.p; return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      c6b_class_expr_static_block_fn: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { const K: any = class { static p: any = null; static { function inner() { return import("fs"); } (globalThis as any).__p = inner(); } }; void K; const fs: any = await (globalThis as any).__p; return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      c6b_static_block_nested_block_fn: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { class K { static p: any = null; static { { function inner() { return import("fs"); } K.p = inner(); } } } const fs: any = await K.p; return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      c6b_static_block_unreferenced_fn: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { class K { static { function inner() { return import("fs"); } } } void K; return 1; }\n  return null;\n}\n',
      },
      c6b_nested_class_static_block_fn: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { class O { static { class K { static { function inner() { return import("fs"); } (globalThis as any).__p = inner(); } } void K; } } void O; const fs: any = await (globalThis as any).__p; return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      c6b_ternary_class_static_block_fn: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  const K: any = typeof window === "undefined" ? class { static p: any = null; static { function inner() { return import("fs"); } (globalThis as any).__p = inner(); } } : null; void K; const fs: any = await (globalThis as any).__p; return fs?.existsSync("/x");\n  return null;\n}\n',
      },
      c6b_static_block_fn_in_fn_decl_kept: {
        keptByABuild: true,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { function outer() { class K { static p: any = null; static { function inner() { return import("fs"); } K.p = inner(); } } return K.p; } const fs: any = await outer(); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      c6_class_static_block: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { class K { static p = null; static { K.p = import("fs"); } } const fs: any = await K.p; return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      c6_top_class_static_block: {
        keptByABuild: false,
        source:
          'if (typeof window === "undefined") { class K { static { (globalThis as any).__x = () => import("fs"); } } }\nexport async function load(): Promise<unknown> { return (globalThis as any).__x ?? null; }\n',
      },
      c6b_class_decl_method_static_block: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { class K { m() { class J { static p: any = null; static { function inner() { return import("fs"); } J.p = inner(); } } return J.p; } } const fs: any = await new K().m(); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      c6b_static_block_in_arrow_fn: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { const f = () => { class K { static p: any = null; static { function inner() { return import("fs"); } K.p = inner(); } } return K.p; }; const fs: any = await f(); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      c6b_static_block_in_method_fn: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { const o = { m() { class K { static p: any = null; static { function inner() { return import("fs"); } K.p = inner(); } } return K.p; } }; const fs: any = await o.m(); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      c6b_static_field_fn_expr_inner_fn: {
        keptByABuild: false,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { class K { static p: any = (function () { function inner() { return import("fs"); } return inner(); })(); } const fs: any = await K.p; return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
      gb_babelrc_guard: {
        keptByABuild: true,
        babel: true,
        source:
          'export async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n',
      },
    };
    for (const [name, form] of Object.entries(forms)) {
      const base = form.babel ? "babel-app/" : "plain-app/";
      await mkdir(path.join(dir, base, "lib"), { recursive: true });
      await mkdir(path.join(dir, base, "components"), { recursive: true });
      await writeFile(path.join(dir, base, "lib", `${name}.ts`), form.source, "utf8");
      await writeFile(
        path.join(dir, base, "components", `use-${name}.tsx`),
        `"use client";\nimport { load } from "../lib/${name}";\nexport function Use() { return <button onClick={() => load()}>go</button>; }\n`,
        "utf8",
      );
      if (form.babel) {
        await writeFile(
          path.join(dir, base, ".babelrc"),
          JSON.stringify({ presets: ["next/babel"] }),
          "utf8",
        );
      }
    }

    // A Babel config switches guard reading off for the whole run, so the Babel forms get their own run.
    const leakTargets = new Set<string>();
    const marked = new Set<string>();
    for (const base of ["plain-app", "babel-app"]) {
      const ir = await analyzeRepository({
        rootDir: path.join(dir, base),
        owner: "acme",
        name: "guard-forms",
        commitSha: "abababa",
      });
      for (const leak of detectClientToServerLeaks(ir))
        leakTargets.add(`${base}/${leak.targetRef}`);
      for (const node of ir.nodes)
        if (node.serverOnly === true) marked.add(`${base}/${node.filePath}`);
    }
    const wrong: string[] = [];
    for (const [name, form] of Object.entries(forms)) {
      const file = `${form.babel ? "babel-app" : "plain-app"}/lib/${name}.ts`;
      if (leakTargets.has(file) !== form.keptByABuild || marked.has(file) !== form.keptByABuild) {
        wrong.push(name);
      }
    }
    expect(wrong).toEqual([]);
    expect(Object.values(forms).filter((f) => !f.keptByABuild)).toHaveLength(45);
  });

  it("reads no guard in a run whose scanned folders, or the folders above it up to the repository root, hold a Babel config", async () => {
    const { mkdir } = await import("node:fs/promises");
    const helper =
      'export async function load(): Promise<unknown> {\n  if (typeof window === "undefined") { const fs = await import("fs"); return fs.existsSync("/x"); }\n  return null;\n}\n';
    const client =
      '"use client";\nimport { load } from "../../../packages/utils/n";\nexport function Use() { return <button onClick={() => load()}>go</button>; }\n';
    const reported = async (layout: { files: Record<string, string>; root: string }) => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-babel-run-"));
      tempDirs.push(dir);
      for (const [rel, content] of Object.entries(layout.files)) {
        await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
        await writeFile(path.join(dir, rel), content, "utf8");
      }
      const ir = await analyzeRepository({
        rootDir: path.join(dir, layout.root),
        owner: "acme",
        name: "babel-run",
        commitSha: "cdcdcdc",
      });
      return detectClientToServerLeaks(ir).map((l) => l.targetRef);
    };
    const monorepo = (extra: Record<string, string>) => ({
      "repo/.git/HEAD": "ref: refs/heads/main\n",
      "repo/packages/utils/n.ts": helper,
      "repo/apps/web/components/c.tsx": client,
      ...extra,
    });
    const babel = JSON.stringify({ presets: ["next/babel"] });

    // The app folder holds the Babel config, the helper lives in another package (both webpack builds keep it).
    expect(
      await reported({ files: monorepo({ "repo/apps/web/.babelrc": babel }), root: "repo" }),
    ).toEqual(["packages/utils/n.ts"]);
    // The run starts below the folder that holds the Babel config, which is still inside the repository.
    const app = (extra: Record<string, string>) => ({
      "repo/.git/HEAD": "ref: refs/heads/main\n",
      "repo/apps/web/lib/n.ts": helper,
      "repo/apps/web/components/c.tsx": client.replace("../../../packages/utils/n", "../lib/n"),
      ...extra,
    });
    expect(
      await reported({ files: app({ "repo/.babelrc": babel }), root: "repo/apps/web" }),
    ).toEqual(["lib/n.ts"]);
    expect(await reported({ files: app({}), root: "repo/apps/web" })).toEqual([]);
    // A Babel config above the repository root is not part of the repository.
    expect(await reported({ files: monorepo({ ".babelrc": babel }), root: "repo" })).toEqual([]);
    expect(await reported({ files: monorepo({}), root: "repo" })).toEqual([]);
  });

  it("reports a client that uses a database client through every kind of local re-export, and not one that takes only an enum or a type", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-reexport-forms-"));
    tempDirs.push(dir);
    const { mkdir } = await import("node:fs/promises");
    const use = (imports: string, call: string) =>
      `"use client";\n${imports}\nexport function Use() { return <button onClick={async () => { ${call} }}>go</button>; }\n`;
    // Re-export forms: the local file, the client, and whether the client uses a database client at run time.
    const forms: Record<
      string,
      { files: Record<string, string>; client: string; reported: boolean }
    > = {
      re_named: {
        files: { "prisma.ts": 'export { PrismaClient } from "@prisma/client";\n' },
        client: use(
          'import { PrismaClient } from "../lib/re_named/prisma";',
          "await new PrismaClient().$connect();",
        ),
        reported: true,
      },
      re_renamed: {
        files: { "prisma.ts": 'export { PrismaClient as Db } from "@prisma/client";\n' },
        client: use('import { Db } from "../lib/re_renamed/prisma";', "await new Db().$connect();"),
        reported: true,
      },
      re_chain: {
        files: {
          "a.ts": 'export { PrismaClient } from "./b";\n',
          "b.ts": 'export { PrismaClient } from "@prisma/client";\n',
        },
        client: use(
          'import { PrismaClient } from "../lib/re_chain/a";',
          "await new PrismaClient().$connect();",
        ),
        reported: true,
      },
      re_star: {
        files: { "prisma.ts": 'export * from "@prisma/client";\n' },
        client: use(
          'import { PrismaClient } from "../lib/re_star/prisma";',
          "await new PrismaClient().$connect();",
        ),
        reported: true,
      },
      re_star_ns: {
        files: { "prisma.ts": 'export * as P from "@prisma/client";\n' },
        client: use(
          'import { P } from "../lib/re_star_ns/prisma";',
          "await new P.PrismaClient().$connect();",
        ),
        reported: true,
      },
      re_default_prisma: {
        files: { "prisma.ts": 'export { default } from "@prisma/client";\n' },
        client: use(
          'import P from "../lib/re_default_prisma/prisma";',
          "await new P.PrismaClient().$connect();",
        ),
        reported: true,
      },
      re_default_as_prisma: {
        files: { "prisma.ts": 'export { default as P } from "@prisma/client";\n' },
        client: use(
          'import { P } from "../lib/re_default_as_prisma/prisma";',
          "await new P.PrismaClient().$connect();",
        ),
        reported: true,
      },
      re_named_pg: {
        files: { "db.ts": 'export { Pool } from "pg";\n' },
        client: use(
          'import { Pool } from "../lib/re_named_pg/db";',
          'await new Pool().query("select 1");',
        ),
        reported: true,
      },
      re_default_pg: {
        files: { "db.ts": 'export { default } from "pg";\n' },
        client: use(
          'import pg from "../lib/re_default_pg/db";',
          'await new pg.Pool().query("select 1");',
        ),
        reported: true,
      },
      re_star_pg: {
        files: { "db.ts": 'export * from "pg";\n' },
        client: use(
          'import { Pool } from "../lib/re_star_pg/db";',
          'await new Pool().query("select 1");',
        ),
        reported: true,
      },
      re_enum_only: {
        files: { "prisma.ts": 'export { PrismaClient, Role } from "@prisma/client";\n' },
        client: use(
          'import { Role } from "../lib/re_enum_only/prisma";',
          "console.log(Role.ADMIN);",
        ),
        reported: false,
      },
      re_type: {
        files: { "prisma.ts": 'export type { PrismaClient } from "@prisma/client";\n' },
        client: use(
          'import type { PrismaClient } from "../lib/re_type/prisma";',
          "const c: PrismaClient | null = null; console.log(c);",
        ),
        reported: false,
      },
      re_type_pg: {
        files: { "db.ts": 'export type { Pool } from "pg";\n' },
        client: use(
          'import type { Pool } from "../lib/re_type_pg/db";',
          "const p: Pool | null = null; console.log(p);",
        ),
        reported: false,
      },
      re_type_noword: {
        files: { "prisma.ts": 'export { PrismaClient } from "@prisma/client";\n' },
        client: use(
          'import { PrismaClient } from "../lib/re_type_noword/prisma";',
          "const c: PrismaClient | null = null; console.log(c);",
        ),
        reported: false,
      },
    };
    await mkdir(path.join(dir, "components"), { recursive: true });
    for (const [name, form] of Object.entries(forms)) {
      await mkdir(path.join(dir, "lib", name), { recursive: true });
      for (const [file, content] of Object.entries(form.files)) {
        await writeFile(path.join(dir, "lib", name, file), content, "utf8");
      }
      await writeFile(path.join(dir, "components", `${name}.tsx`), form.client, "utf8");
    }

    const ir = await analyzeRepository({
      rootDir: dir,
      owner: "acme",
      name: "reexport-forms",
      commitSha: "bcbcbcb",
    });

    const reportedClients = new Set(detectClientToServerLeaks(ir).map((l) => l.sourceRef));
    const wrong = Object.entries(forms)
      .filter(([name, form]) => reportedClients.has(`components/${name}.tsx`) !== form.reported)
      .map(([name]) => name);
    expect(wrong).toEqual([]);
    // Only a re-export of a package whose every run-time use is server code links the re-export file to it.
    expect(
      ir.edges
        .filter((e) => e.source.startsWith("file:lib/") && e.kind === "sdk_call")
        .map((e) => [e.source, e.target, e.symbols]),
    ).toEqual([
      ["file:lib/re_default_pg/db.ts", "sdk:postgres", ["default"]],
      ["file:lib/re_named_pg/db.ts", "sdk:postgres", ["Pool"]],
      ["file:lib/re_star_pg/db.ts", "sdk:postgres", ["*"]],
    ]);
  });

  it("reports a client of a local file that re-exports a package the browser build cannot bundle, however the client loads that file", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-reexport-load-"));
    tempDirs.push(dir);
    const { mkdir } = await import("node:fs/promises");
    const use = (imports: string, call: string) =>
      `"use client";\n${imports}\nexport function Use() { return <button onClick={async () => { ${call} }}>go</button>; }\n`;
    const longChain: Record<string, string> = {};
    for (let i = 0; i < 30; i += 1) longChain[`c${i}.ts`] = `export { Pool } from "./c${i + 1}";\n`;
    longChain["c30.ts"] = 'export { Pool } from "pg";\n';
    // Every pg form fails the Next.js 15.5.8 webpack, 16.5.1 webpack and 16.5.1 Turbopack builds; Prisma has a browser entry.
    const forms: Record<
      string,
      { files: Record<string, string>; client: string; pair: string | null }
    > = {
      pg_side_effect: {
        files: { "db.ts": 'export { Pool } from "pg";\n' },
        client: use('import "../lib/pg_side_effect/db";', "return;"),
        pair: "lib/pg_side_effect/db.ts",
      },
      pg_other_export: {
        files: {
          "db.ts":
            'export { Pool } from "pg";\nexport function fmt(s: string) { return s.trim(); }\n',
        },
        client: use('import { fmt } from "../lib/pg_other_export/db";', 'fmt(" a ");'),
        pair: "lib/pg_other_export/db.ts",
      },
      pg_default_other_export: {
        files: {
          "db.ts":
            'export { default } from "pg";\nexport function fmt(s: string) { return s.trim(); }\n',
        },
        client: use('import { fmt } from "../lib/pg_default_other_export/db";', 'fmt(" a ");'),
        pair: "lib/pg_default_other_export/db.ts",
      },
      pg_namespace_keys: {
        files: { "db.ts": 'export { Pool } from "pg";\n' },
        client: use(
          'import * as server from "../lib/pg_namespace_keys/db";',
          "console.log(Object.keys(server));",
        ),
        pair: "lib/pg_namespace_keys/db.ts",
      },
      pg_star_local_fmt: {
        files: {
          "db.ts": 'export * from "pg";\nexport function fmt(s: string) { return s.trim(); }\n',
        },
        client: use('import { fmt } from "../lib/pg_star_local_fmt/db";', 'fmt(" a ");'),
        pair: "lib/pg_star_local_fmt/db.ts",
      },
      pg_long_named_chain: {
        files: longChain,
        client: use(
          'import { Pool } from "../lib/pg_long_named_chain/c0";',
          'await new Pool().query("select 1");',
        ),
        pair: "PostgreSQL",
      },
      pg_namespace_chain: {
        files: {
          "a.ts": 'export * from "./b";\n',
          "b.ts": 'export { Pool } from "pg";\n',
        },
        client: use(
          'import * as db from "../lib/pg_namespace_chain/a";',
          'await new db.Pool().query("select 1");',
        ),
        pair: "PostgreSQL",
      },
      prisma_namespace_chain: {
        files: {
          "a.ts": 'export * from "./b";\n',
          "b.ts": 'export * from "@prisma/client";\n',
        },
        client: use(
          'import * as db from "../lib/prisma_namespace_chain/a";',
          "await new db.PrismaClient().$connect();",
        ),
        pair: "Prisma",
      },
      fs_side_effect: {
        files: { "files.ts": 'export { readFileSync } from "fs";\n' },
        client: use('import "../lib/fs_side_effect/files";', "return;"),
        pair: "lib/fs_side_effect/files.ts",
      },
      prisma_side_effect: {
        files: { "db.ts": 'export { PrismaClient } from "@prisma/client";\n' },
        client: use('import "../lib/prisma_side_effect/db";', "return;"),
        pair: null,
      },
      prisma_namespace_keys: {
        files: { "db.ts": 'export { PrismaClient } from "@prisma/client";\n' },
        client: use(
          'import * as server from "../lib/prisma_namespace_keys/db";',
          "console.log(Object.keys(server));",
        ),
        pair: null,
      },
      pg_type_only: {
        files: { "db.ts": 'export type { Pool } from "pg";\nexport const name = "db";\n' },
        client: use('import { name } from "../lib/pg_type_only/db";', "console.log(name);"),
        pair: null,
      },
    };
    await mkdir(path.join(dir, "components"), { recursive: true });
    for (const [name, form] of Object.entries(forms)) {
      await mkdir(path.join(dir, "lib", name), { recursive: true });
      for (const [file, content] of Object.entries(form.files)) {
        await writeFile(path.join(dir, "lib", name, file), content, "utf8");
      }
      await writeFile(path.join(dir, "components", `${name}.tsx`), form.client, "utf8");
    }

    const ir = await analyzeRepository({
      rootDir: dir,
      owner: "acme",
      name: "reexport-load",
      commitSha: "efefefe",
    });

    const pairs = new Map<string, string[]>();
    for (const leak of detectClientToServerLeaks(ir)) {
      pairs.set(leak.sourceRef, [...(pairs.get(leak.sourceRef) ?? []), leak.targetRef]);
    }
    const got = Object.fromEntries(
      Object.keys(forms).map((name) => [name, pairs.get(`components/${name}.tsx`) ?? []]),
    );
    expect(got).toEqual(
      Object.fromEntries(
        Object.entries(forms).map(([name, form]) => [name, form.pair ? [form.pair] : []]),
      ),
    );
  });

  it("does not count a dynamic import() that the browser build drops as proof, and counts Node sub-paths, console, and a re-exported Prisma client", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-leak-guards-"));
    tempDirs.push(dir);
    const { mkdir } = await import("node:fs/promises");
    await mkdir(path.join(dir, "lib"), { recursive: true });
    await mkdir(path.join(dir, "components"), { recursive: true });

    const read = 'const fs = await import("fs"); return fs.existsSync("/x");';
    const helpers: Record<string, string> = {
      "guard-window": `if (typeof window === "undefined") { ${read} } return false;`,
      "guard-window-node-prefix":
        'if (typeof window === "undefined") { const fs = await import("node:fs"); return fs.existsSync("/x"); } return false;',
      "guard-window-else": `if (typeof window !== "undefined") { return false; } else { ${read} }`,
      "guard-window-ternary":
        'return typeof window === "undefined" ? (await import("fs")).existsSync("/x") : false;',
      "and-expression":
        'return typeof window === "undefined" && (await import("fs")).existsSync("/x");',
      "guard-runtime": `if (process.env.NEXT_RUNTIME === "nodejs") { ${read} } return false;`,
      "guard-runtime-and": `if (process.env.NEXT_RUNTIME === "nodejs" && Date.now() > 0) { ${read} } return false;`,
      unguarded: read,
      "early-return": `if (typeof window !== "undefined") return false; ${read}`,
      "variable-guard": `const onServer = typeof window === "undefined"; if (onServer) { ${read} } return false;`,
      "wrong-guard": `if (typeof window === "object") { ${read} } return false;`,
    };
    const files: Record<string, string> = {};
    for (const [name, body] of Object.entries(helpers)) {
      files[`lib/${name}.ts`] = `export async function check() { ${body} }\n`;
    }
    const subPaths = [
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
    ];
    for (const [i, specifier] of subPaths.entries()) {
      files[`lib/sub-${i}.ts`] =
        `import * as m from "${specifier}";\nexport const count = () => Object.keys(m).length;\n`;
    }
    files["lib/prisma-reexport.ts"] = 'export { PrismaClient } from "@prisma/client";\n';
    files["lib/prisma-types.ts"] =
      'export { Prisma } from "@prisma/client";\nexport type { User } from "@prisma/client";\n';
    const targets = Object.keys(files).map((file) =>
      file.replace(/^lib\//, "").replace(/\.ts$/, ""),
    );
    for (const name of targets) {
      files[`components/use-${name}.tsx`] = `
        "use client";
        import * as server from "../lib/${name}";
        export function Use() { return <p>{String(Object.keys(server))}</p>; }
      `;
    }
    files["components/new-client.tsx"] = `
      "use client";
      import { PrismaClient } from "../lib/prisma-reexport";
      export function Use() { return <button onClick={() => new PrismaClient().$connect()}>go</button>; }
    `;
    for (const [file, content] of Object.entries(files)) {
      await writeFile(path.join(dir, file), content, "utf8");
    }

    const ir = await analyzeRepository({
      rootDir: dir,
      owner: "acme",
      name: "leak-guards",
      commitSha: "efefefe",
    });

    const marked = ir.nodes
      .filter((n) => n.serverOnly === true)
      .map((n) => n.filePath)
      .sort();
    expect(marked).toEqual(
      [
        "lib/and-expression.ts",
        "lib/early-return.ts",
        "lib/variable-guard.ts",
        "lib/unguarded.ts",
        "lib/wrong-guard.ts",
        ...subPaths.map((_, i) => `lib/sub-${i}.ts`),
      ].sort(),
    );

    const leaks = detectClientToServerLeaks(ir);
    const leakPairs = leaks.map((l) => `${l.sourceRef} -> ${l.targetRef}`);
    for (const name of Object.keys(helpers).filter((n) => n.startsWith("guard-"))) {
      expect(leakPairs).not.toContain(`components/use-${name}.tsx -> lib/${name}.ts`);
    }
    expect(leakPairs).toContain("components/new-client.tsx -> Prisma");
    expect(leaks.find((l) => l.sourceRef === "components/new-client.tsx")?.reason).toBe(
      "server_sdk",
    );
    expect(leakPairs.filter((p) => p.startsWith("components/use-prisma-"))).toEqual([]);
    expect(
      ir.edges
        .filter((e) => e.source === "file:components/new-client.tsx" && e.target === "sdk:prisma")
        .map((e) => e.symbols),
    ).toEqual([["PrismaClient"]]);
  });

  it("detects runtime imports of newly added AI SDKs and scores next-saas-demo end-to-end", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-ai-sdks-"));
    tempDirs.push(dir);
    await writeFile(
      path.join(dir, "ai-router.ts"),
      `
        import { Mistral } from "@mistralai/mistralai";
        import ollama from "ollama";
        import Together from "together-ai";
        import { OpenRouter } from "@openrouter/sdk";
        import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
        export const clients = { Mistral, ollama, Together, OpenRouter, BedrockRuntimeClient };
      `,
      "utf8",
    );

    const aiIr = await analyzeRepository({
      rootDir: dir,
      owner: "acme",
      name: "ai-router",
      commitSha: "eeeeeee",
    });
    const aiHealth = scoreRepoHealth(aiIr);
    expect(aiHealth.metrics.aiSdksDetected).toEqual([
      "AWS Bedrock",
      "Mistral AI",
      "Ollama",
      "OpenRouter",
      "Together AI",
    ]);

    // End-to-end golden fixture health + fix prompts + compact CLAUDE.md context
    const fixtureIr = await analyzeRepository({
      rootDir: FIXTURE_DIR,
      owner: "acme",
      name: "next-saas-demo",
      commitSha: "1234567890abcdef",
    });
    const fixtureHealth = scoreRepoHealth(fixtureIr);
    expect(fixtureHealth.metrics.clientToServerLeaks).toBe(1);
    expect(fixtureHealth.metrics.circularDeps).toBe(1);
    expect(fixtureHealth.metrics.highBlastRadiusFiles).toBeGreaterThanOrEqual(1);
    expect(fixtureHealth.metrics.aiSdksDetected).toEqual(["OpenAI"]);

    const prompts = generateFixPrompts(fixtureIr, fixtureHealth);
    expect(prompts.length).toBe(fixtureHealth.issues.length);
    expect(prompts[0]?.category).toBe("boundary_leak");

    const compactCtx = generateCompactAgentContext(fixtureIr, fixtureHealth);
    expect(compactCtx.split("\n").length).toBeLessThan(120);
    expect(
      compactCtx.endsWith(`<!-- Generated by gittopo.com | ${GITTOPO_CLI_COMMAND} context -->`),
    ).toBe(true);
  });

  it("emits 0 boundary leaks for NODE_ENV, public env keys, or private settings read by a helper a client imports", async () => {
    const cleanDir = await mkdtemp(path.join(os.tmpdir(), "gittopo-public-env-"));
    tempDirs.push(cleanDir);
    const { mkdir } = await import("node:fs/promises");

    await mkdir(path.join(cleanDir, "app/settings"), { recursive: true });
    await mkdir(path.join(cleanDir, "lib"), { recursive: true });

    await writeFile(
      path.join(cleanDir, "lib/env-helpers.ts"),
      `
        export function getPublicRuntimeInfo() {
          return {
            env: process.env.NODE_ENV,
            runtime: process.env.NEXT_RUNTIME,
            vercelEnv: process.env.VERCEL_ENV,
            vercelUrl: process.env.VERCEL_URL,
            appUrl: process.env.NEXT_PUBLIC_APP_URL,
            viteUrl: process.env.VITE_API_URL,
            publicUrl: process.env.PUBLIC_URL,
            reactApp: process.env.REACT_APP_VERSION,
            expoUrl: process.env.EXPO_PUBLIC_API,
            nuxtUrl: process.env.NUXT_PUBLIC_BASE,
            browser: process.env.BROWSER,
            mode: process.env.MODE,
            dev: process.env.DEV,
            prod: process.env.PROD,
            ssr: process.env.SSR,
            base: process.env.BASE_URL,
          };
        }
      `,
      "utf8",
    );

    await writeFile(
      path.join(cleanDir, "app/settings/page.tsx"),
      `
        "use client";
        import { getPublicRuntimeInfo } from "../../lib/env-helpers";
        export default function SettingsPage() {
          const isDev = process.env.NODE_ENV === "development";
          const url = process.env.NEXT_PUBLIC_APP_URL;
          const info = getPublicRuntimeInfo();
          return <main>{String(isDev)} {url} {info.env}</main>;
        }
      `,
      "utf8",
    );

    const cleanIr = await analyzeRepository({
      rootDir: cleanDir,
      owner: "acme",
      name: "public-env-clean",
      commitSha: "fffffff",
    });
    const cleanHealth = scoreRepoHealth(cleanIr);
    expect(cleanHealth.metrics.clientToServerLeaks).toBe(0);
    expect(cleanHealth.score).toBe(100);
    expect(cleanHealth.grade).toBe("A+");

    // A helper that reads private settings is not proof of server code (shared config files read
    // them in code paths that never run in the browser), so it must not produce a leak either.
    await writeFile(
      path.join(cleanDir, "lib/env-helpers.ts"),
      `
        export function getServerConfig() {
          return {
            env: process.env.NODE_ENV,
            dbUrl: process.env.DATABASE_URL,
            stripe: process.env.STRIPE_SECRET_KEY,
            openai: process.env.OPENAI_API_KEY,
            authSecret: process.env.AUTH_SECRET,
          };
        }
      `,
      "utf8",
    );

    await writeFile(
      path.join(cleanDir, "app/settings/page.tsx"),
      `
        "use client";
        import { getServerConfig } from "../../lib/env-helpers";
        export default function SettingsPage() {
          return <main>{getServerConfig().env}</main>;
        }
      `,
      "utf8",
    );

    const leakyIr = await analyzeRepository({
      rootDir: cleanDir,
      owner: "acme",
      name: "secret-env-leak",
      commitSha: "fffffff",
    });
    const leakyHealth = scoreRepoHealth(leakyIr);
    expect(leakyHealth.metrics.clientToServerLeaks).toBe(0);
    expect(leakyHealth.issues.filter((i) => i.category === "boundary_leak")).toEqual([]);
  });

  it("reports clients that use knex, better-sqlite3, or nodemailer at run time, directly or through a module, and not type-only uses", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-leak-drivers-"));
    tempDirs.push(dir);
    const { mkdir } = await import("node:fs/promises");
    await mkdir(path.join(dir, "lib/db"), { recursive: true });
    await mkdir(path.join(dir, "components"), { recursive: true });

    const files: Record<string, string> = {
      "lib/db/orders.ts": `
        import knex from "knex";
        const db = knex({ client: "pg" });
        export function listOrders() {
          return db("orders").select();
        }
      `,
      "lib/db/notes.ts": `
        import Database from "better-sqlite3";
        const db = new Database("notes.db");
        export function listNotes() {
          return db.prepare("select * from notes").all();
        }
      `,
      "lib/mailer.ts": `
        import nodemailer from "nodemailer";
        export function sendMail(to: string) {
          return nodemailer.createTransport({}).sendMail({ to });
        }
      `,
      "lib/db/query-types.ts": `
        import { Knex } from "knex";
        import type BetterSqlite from "better-sqlite3";
        export type OrderQuery = Knex.QueryBuilder;
        export type NotesDb = BetterSqlite.Database;
        export const PAGE_SIZE = 20;
      `,
      "components/orders.tsx": `
        "use client";
        import { listOrders } from "../lib/db/orders";
        import { listNotes } from "../lib/db/notes";
        import { sendMail } from "../lib/mailer";
        export function Orders() {
          listOrders();
          listNotes();
          sendMail("a@example.com");
          return null;
        }
      `,
      "components/order-table.tsx": `
        "use client";
        import { OrderQuery, PAGE_SIZE } from "../lib/db/query-types";
        import { Knex } from "knex";
        export function OrderTable(props: { query?: OrderQuery; db?: Knex }) {
          return <p>{PAGE_SIZE}{String(props.query)}{String(props.db)}</p>;
        }
      `,
      "components/raw-sqlite.tsx": `
        "use client";
        import Database from "better-sqlite3";
        export function RawSqlite() {
          new Database("x.db");
          return null;
        }
      `,
    };
    for (const [file, content] of Object.entries(files)) {
      await writeFile(path.join(dir, file), content, "utf8");
    }

    const ir = await analyzeRepository({
      rootDir: dir,
      owner: "acme",
      name: "leak-drivers",
      commitSha: "abababa",
    });

    expect(
      ir.edges
        .filter((e) => e.kind === "sdk_call")
        .map((e) => `${e.source} -> ${e.target}${e.typeOnly ? " (type only)" : ""}`)
        .sort(),
    ).toEqual([
      "file:components/order-table.tsx -> sdk:knex (type only)",
      "file:components/raw-sqlite.tsx -> sdk:sqlite",
      "file:lib/db/notes.ts -> sdk:sqlite",
      "file:lib/db/orders.ts -> sdk:knex",
      "file:lib/db/query-types.ts -> sdk:knex (type only)",
      "file:lib/mailer.ts -> sdk:nodemailer",
    ]);

    const leaks = scoreRepoHealth(ir)
      .issues.filter((issue) => issue.category === "boundary_leak")
      .map((issue) => issue.affectedFiles)
      .sort((x, y) => x.join().localeCompare(y.join()));
    expect(leaks).toEqual([
      ["components/orders.tsx", "lib/db/notes.ts"],
      ["components/orders.tsx", "lib/db/orders.ts"],
      ["components/orders.tsx", "lib/mailer.ts"],
      ["components/raw-sqlite.tsx", "SQLite"],
    ]);
  });

  it("does not tag type/enum-only @prisma/client imports in lib/types.ts as a runtime DB leak while still flagging PrismaClient", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-prisma-types-"));
    tempDirs.push(dir);
    const { mkdir } = await import("node:fs/promises");

    await mkdir(path.join(dir, "app/members"), { recursive: true });
    await mkdir(path.join(dir, "lib"), { recursive: true });

    await writeFile(
      path.join(dir, "lib/types.ts"),
      `
        import { Prisma, User, WorkspaceRole } from "@prisma/client";
        export type MemberSummary = Pick<User, "id" | "email"> & { role: WorkspaceRole; meta: Prisma.JsonValue };
        export const DEFAULT_ROLE = WorkspaceRole.MEMBER;
      `,
      "utf8",
    );

    await writeFile(
      path.join(dir, "app/members/page.tsx"),
      `
        "use client";
        import { DEFAULT_ROLE, type MemberSummary } from "../../lib/types";
        export default function MembersPage({ member }: { member: MemberSummary }) {
          return <main>{member.email} {String(DEFAULT_ROLE)}</main>;
        }
      `,
      "utf8",
    );

    const cleanIr = await analyzeRepository({
      rootDir: dir,
      owner: "acme",
      name: "prisma-type-only",
      commitSha: "aaaaaaa",
    });
    const typesToPrisma = cleanIr.edges
      .filter((e) => e.source === "file:lib/types.ts" && e.target === "sdk:prisma")
      .map((e) => [e.kind, [...e.symbols].sort(), e.typeOnly === true]);
    expect(typesToPrisma).toEqual([["sdk_call", ["Prisma", "User", "WorkspaceRole"], false]]);
    const cleanHealth = scoreRepoHealth(cleanIr);
    expect(cleanHealth.metrics.clientToServerLeaks).toBe(0);
    expect(cleanHealth.score).toBe(100);

    // Adding an actual runtime PrismaClient import must still be detected and flagged as a critical leak
    await writeFile(
      path.join(dir, "lib/prisma-client.ts"),
      `
        import { PrismaClient } from "@prisma/client";
        export const db = new PrismaClient();
      `,
      "utf8",
    );
    await writeFile(
      path.join(dir, "app/members/page.tsx"),
      `
        "use client";
        import { db } from "../../lib/prisma-client";
        export default function MembersPage() {
          return <main>{String(Boolean(db))}</main>;
        }
      `,
      "utf8",
    );

    const leakyIr = await analyzeRepository({
      rootDir: dir,
      owner: "acme",
      name: "prisma-runtime-leak",
      commitSha: "bbbbbbb",
    });
    expect(leakyIr.nodes.find((n) => n.id === "sdk:prisma")).toBeDefined();
    const leakyHealth = scoreRepoHealth(leakyIr);
    expect(leakyHealth.metrics.clientToServerLeaks).toBe(1);
    expect(leakyHealth.issues[0]).toMatchObject({
      severity: "critical",
      category: "boundary_leak",
      affectedFiles: ["app/members/page.tsx", "lib/prisma-client.ts"],
    });
  });
});
