import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { detectCycles } from "@gittopo/graph-ir";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeRepository, extractModuleInfo } from "../src/index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function writeRepo(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-links-"));
  tempDirs.push(dir);
  for (const [rel, source] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, source, "utf8");
  }
  return dir;
}

function analyze(rootDir: string) {
  return analyzeRepository({
    rootDir,
    owner: "acme",
    name: "links",
    commitSha: "abc1234",
  });
}

function routeCalls(ir: Awaited<ReturnType<typeof analyze>>) {
  return ir.edges
    .filter((edge) => edge.kind === "route_call")
    .map((edge) => `${edge.source} -> ${edge.target}`)
    .sort();
}

describe("names that look like key prefixes", () => {
  it("keeps the import and masks the name", async () => {
    const liveName = ["sk", "live", "51N9xYzAbCdEfGhIjKl"].join("_");
    const dir = await writeRepo({
      "lib/gh.ts": [
        'import { run } from "./report";',
        "export function ghs_helper(){ return run }",
        `export function ${liveName}(){ return 1 }`,
        "",
      ].join("\n"),
      "lib/report.ts": 'import { ghs_helper as h } from "./gh";\nexport const run = () => h();\n',
      "lib/keys.ts": `import { ${liveName} as key } from "./gh";\nexport const use = () => key();\n`,
    });

    const ir = await analyze(dir);
    const serialized = JSON.stringify(ir);
    expect(serialized).not.toContain("ghs_helper");
    expect(serialized).not.toContain("sk_live_");
    expect(serialized).not.toContain(liveName);

    const gh = ir.nodes.find((node) => node.id === "file:lib/gh.ts");
    expect(gh?.exportedSymbols).toContain("[redacted]");
    expect(gh?.exportedSymbols).not.toContain("ghs_helper");

    expect(
      ir.edges.some(
        (edge) =>
          edge.source === "file:lib/report.ts" &&
          edge.target === "file:lib/gh.ts" &&
          edge.kind === "import" &&
          edge.symbols.includes("[redacted]"),
      ),
    ).toBe(true);
    expect(
      ir.edges.some(
        (edge) =>
          edge.source === "file:lib/gh.ts" &&
          edge.target === "file:lib/report.ts" &&
          edge.kind === "import" &&
          edge.symbols.includes("run"),
      ),
    ).toBe(true);
    expect(
      ir.edges.some(
        (edge) =>
          edge.source === "file:lib/keys.ts" &&
          edge.target === "file:lib/gh.ts" &&
          edge.kind === "import",
      ),
    ).toBe(true);

    const cycles = detectCycles(ir, { excludeUtilities: true });
    expect(cycles.hasCycles).toBe(true);
    expect(cycles.cycles).toEqual([["file:lib/gh.ts", "file:lib/report.ts"]]);
  });
});

describe("fetch calls and route handlers", () => {
  it("stops a parent path prefix at an app that has its own config", async () => {
    const empty = await writeRepo({
      "next.config.ts": "export default { basePath: '/docs' };\n",
      "apps/web/next.config.ts": "export default { basePath: '' };\n",
      "apps/web/app/api/users/route.ts": "export function GET(){ return Response.json([]) }\n",
      "apps/web/lib/load.ts": "export const load = () => fetch('/api/users');\n",
      "apps/web/lib/prefixed.ts": "export const load = () => fetch('/docs/api/users');\n",
      "app/api/users/route.ts": "export function GET(){ return Response.json([]) }\n",
      "lib/root.ts": "export const load = () => fetch('/docs/api/users');\n",
    });
    const absent = await writeRepo({
      "next.config.ts": "export default { basePath: '/docs' };\n",
      "apps/web/next.config.ts": "export default {};\n",
      "apps/web/app/api/users/route.ts": "export function GET(){ return Response.json([]) }\n",
      "apps/web/lib/load.ts": "export const load = () => fetch('/api/users');\n",
    });

    expect(routeCalls(await analyze(empty))).toEqual([
      "file:apps/web/lib/load.ts -> file:apps/web/app/api/users/route.ts",
      "file:apps/web/lib/prefixed.ts -> file:app/api/users/route.ts",
      "file:lib/root.ts -> file:app/api/users/route.ts",
    ]);
    expect(routeCalls(await analyze(absent))).toEqual([
      "file:apps/web/lib/load.ts -> file:apps/web/app/api/users/route.ts",
    ]);
  });

  it("reads an origin from the declaration in scope, not a later nested one", async () => {
    const dir = await writeRepo({
      "app/layout.tsx": [
        'const origin = "https://app.example";',
        "export const metadata = { metadataBase: new URL(origin) };",
        "function Widget(){ const origin = 'https://cdn.example'; return origin; }",
        "",
      ].join("\n"),
      "app/api/users/route.ts": "export function GET(){ return Response.json([]) }\n",
      "lib/own.ts": "export const load = () => fetch('https://app.example/api/users');\n",
      "lib/cdn.ts": "export const load = () => fetch('https://cdn.example/api/users');\n",
    });

    expect(routeCalls(await analyze(dir))).toEqual([
      "file:lib/own.ts -> file:app/api/users/route.ts",
    ]);
  });

  it("reads path prefixes and origins only from the exported config", async () => {
    const dir = await writeRepo({
      "next.config.ts": "const clientOptions = { basePath: '/v1' };\nexport default {};\n",
      "app/layout.tsx": [
        'const extra = { metadataBase: new URL("https://cdn.example") };',
        'export const metadata = { metadataBase: new URL("https://app.example") };',
        "",
      ].join("\n"),
      "app/api/users/route.ts": "export function GET(){ return Response.json([]) }\n",
      "lib/plain.ts": "export const load = () => fetch('/api/users');\n",
      "lib/v1.ts": "export const load = () => fetch('/v1/api/users');\n",
      "lib/cdn.ts": "export const load = () => fetch('https://cdn.example/api/users');\n",
      "lib/own.ts": "export const load = () => fetch('https://app.example/api/users');\n",
    });

    expect(routeCalls(await analyze(dir))).toEqual([
      "file:lib/own.ts -> file:app/api/users/route.ts",
      "file:lib/plain.ts -> file:app/api/users/route.ts",
    ]);
  });

  it("uses the pathname of an absolute address, not a slash inside the query", async () => {
    const dir = await writeRepo({
      "app/layout.tsx":
        'export const metadata = { metadataBase: new URL("https://app.example") };\n',
      "app/api/users/route.ts": "export function GET(){ return Response.json([]) }\n",
      "app/health/route.ts": "export function GET(){ return Response.json({ ok: true }) }\n",
      "lib/query.ts": "export const load = () => fetch('https://app.example?next=/api/users');\n",
      "lib/dots.ts": "export const load = () => fetch('https://app.example/api/../health');\n",
    });

    expect(routeCalls(await analyze(dir))).toEqual([
      "file:lib/dots.ts -> file:app/health/route.ts",
    ]);
  });

  it("does not link an absolute address unless the repository names that host", async () => {
    const dir = await writeRepo({
      "app/layout.tsx":
        'export const metadata = { metadataBase: new URL("https://acme.example") };\n',
      "app/api/users/route.ts": "export async function GET(){ return Response.json([]) }\n",
      "pages/api/health.ts": "export default function handler(){ return { ok: true } }\n",
      "lib/pages.ts": "export const load = () => fetch('https://acme.example/api/health');\n",
      "lib/partner.ts":
        "export const load = () => fetch('https://partner.example.com/api/users');\n",
      "lib/own.ts": "export const load = () => fetch('https://acme.example/api/users');\n",
      "lib/subdomain.ts":
        "export const load = () => fetch('https://other.acme.example/api/users');\n",
      "lib/template.ts": "export const load = (base: string) => fetch(`${base}/api/users`);\n",
      "lib/axios.ts":
        "export const load = (axios: { get: (p: string) => unknown }) => axios.get('/api/users');\n",
    });

    const ir = await analyze(dir);
    expect(routeCalls(ir)).toEqual([
      "file:lib/own.ts -> file:app/api/users/route.ts",
      "file:lib/pages.ts -> file:pages/api/health.ts",
    ]);
    expect(JSON.stringify(ir)).not.toContain("partner.example.com");
    expect(JSON.stringify(ir)).not.toContain("other.acme.example");

    const srcApp = await writeRepo({
      "apps/docs/src/app/layout.tsx":
        'export const metadata = { metadataBase: new URL("https://docs.example") };\n',
      "apps/docs/pages/api/health.ts": "export default function handler(){ return { ok: true } }\n",
      "apps/web/app/api/health/route.ts":
        "export function GET(){ return Response.json({ ok: true }) }\n",
      "apps/docs/lib/load.ts":
        "export const load = () => fetch('https://docs.example/api/health');\n",
    });
    const srcIr = await analyze(srcApp);
    expect(routeCalls(srcIr)).toEqual([
      "file:apps/docs/lib/load.ts -> file:apps/docs/pages/api/health.ts",
    ]);
  });

  it("matches a fetch path to a handler that was found, including a configured path prefix", async () => {
    const extracted = extractModuleInfo(
      "lib/ping.ts",
      "export const ping = () => fetch('/health');\nexport const root = () => fetch('/');\n",
    );
    expect(extracted.fetchCalls.map((call) => call.path)).toEqual(["/health", "/"]);

    const dir = await writeRepo({
      "next.config.ts": "const nextConfig = { basePath: '/docs' };\nexport default nextConfig;\n",
      "app/health/route.ts": "export function GET(){ return Response.json({ ok: true }) }\n",
      "app/route.ts": "export function GET(){ return Response.json({ root: true }) }\n",
      "app/users/[id]/route.ts": "export function GET(){ return Response.json({ id: true }) }\n",
      "app/api/users/route.ts": "export function GET(){ return Response.json([]) }\n",
      "lib/prefixed.ts": [
        "export const ping = () => fetch('/docs/health');",
        "export const user = (id: string) => fetch(`/docs/users/${id}`);",
        "export const listed = () => fetch('/docs/users/42');",
        "export const api = () => fetch('/docs/api/users?active=1');",
        "export const root = () => fetch('/docs');",
      ].join("\n"),
      "lib/unprefixed.ts":
        "export const bare = () => fetch('/health');\nexport const root = () => fetch('/');\n",
      "lib/pay.ts": "import stripe from 'stripe';\nexport const pay = () => stripe;\n",
    });

    const ir = await analyze(dir);
    expect(routeCalls(ir)).toEqual([
      "file:lib/prefixed.ts -> file:app/api/users/route.ts",
      "file:lib/prefixed.ts -> file:app/health/route.ts",
      "file:lib/prefixed.ts -> file:app/route.ts",
      "file:lib/prefixed.ts -> file:app/users/[id]/route.ts",
    ]);
    expect(ir.edges.some((edge) => edge.kind === "sdk_call" && edge.target === "sdk:stripe")).toBe(
      true,
    );
    expect(routeCalls(ir).some((call) => call.startsWith("file:lib/unprefixed.ts"))).toBe(false);
  });
});
