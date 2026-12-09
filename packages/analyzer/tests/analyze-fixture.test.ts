import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  GITTOPO_CLI_COMMAND,
  assertZeroSourceCodeEgress,
  computeBlastRadius,
  detectCycles,
  generateCompactAgentContext,
  generateFixPrompts,
  parseGraphIR,
  projectSemanticZoom,
  scoreRepoHealth,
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

    // CLI imports analyzeRepository directly from packages/analyzer/src/analyze.ts through barrel
    expect(
      ir.edges.some(
        (e) =>
          e.source === "file:packages/cli/src/commands.ts" &&
          e.target === "file:packages/analyzer/src/analyze.ts" &&
          e.symbols.includes("analyzeRepository"),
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

  it("emits 0 boundary leaks for NODE_ENV and public env keys in client trees, while flagging real server secrets", async () => {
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

    // Adding a real server secret to the imported helper must trigger a critical boundary leak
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
    expect(leakyHealth.metrics.clientToServerLeaks).toBe(1);
    expect(leakyHealth.issues[0]).toMatchObject({
      severity: "critical",
      category: "boundary_leak",
      affectedFiles: ["app/settings/page.tsx", "lib/env-helpers.ts"],
    });
    expect(leakyHealth.issues[0]?.summary).not.toContain("NODE_ENV");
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
    expect(cleanIr.nodes.find((n) => n.id === "sdk:prisma")).toBeUndefined();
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
