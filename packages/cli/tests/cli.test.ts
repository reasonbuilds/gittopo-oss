import { constants as bufferConstants } from "node:buffer";
import { execFile } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { GITTOPO_CLI_COMMAND, parseGraphIR } from "@gittopo/graph-ir";
import { afterEach, describe, expect, it } from "vitest";
import { type CliIO, runCli } from "../src/index.js";

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const FIXTURE_DIR = path.join(REPO_ROOT, "fixtures/next-saas-demo");
const CLI_DIST_BIN = path.join(REPO_ROOT, "packages/cli/dist/cli.js");
const CONTEXT_START = "<!-- gittopo-context:start -->";
const CONTEXT_END = "<!-- gittopo-context:end -->";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-cli-test-"));
  tempDirs.push(dir);
  return dir;
}

function createCaptureIO(): { io: CliIO; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    },
    stdout,
    stderr,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("@gittopo/cli", () => {
  it("tells readers when the score, repair, context and change impact use a likely table link", async () => {
    const dir = await makeTempDir();
    await writeFile(path.join(dir, "schema.prisma"), "model Parcel {\n id Int @id\n}");
    await writeFile(
      path.join(dir, "storage.ts"),
      `import { PrismaClient } from "@prisma/client"; export const db = globalThis.cached ?? new PrismaClient();`,
    );
    await writeFile(
      path.join(dir, "query.ts"),
      `import { db } from "./storage"; export const all = () => db.parcel.findMany();`,
    );
    await writeFile(
      path.join(dir, "panel.ts"),
      `"use client"; import { all } from "./query"; export const open = () => all();`,
    );
    const run = async (args: string[]) => {
      const cap = createCaptureIO();
      expect(await runCli(args, cap.io)).toBe(0);
      return cap.stdout.join("\n");
    };
    const map = path.join(dir, "graph.json");
    expect(await run(["analyze", dir, "--out", map])).toMatch(/likely/i);
    const score = await run(["score", dir]);
    expect(score.slice(score.indexOf("Issues"), score.indexOf("Refactoring Prompt"))).toMatch(
      /likely/i,
    );
    expect(score.slice(score.indexOf("Refactoring Prompt"))).toMatch(/not proven/i);
    expect(await run(["context", dir])).toMatch(/likely/i);
    const blast = await run(["blast", map, "--changed", "query.ts"]);
    expect(blast).toMatch(/risk[^\n]*likely|likely[^\n]*risk/i);
    expect(blast).toMatch(/Impacted DB Tables:.*parcel.*likely/i);
  });
  it("names the app of each crossed area whose name another area also has in blast", async () => {
    const dir = await makeTempDir();
    const map = path.join(dir, "graph.json");
    expect(await runCli(["analyze", FIXTURE_DIR, "--out", map], createCaptureIO().io)).toBe(0);
    const ir = parseGraphIR(JSON.parse(await readFile(map, "utf8")));
    const areaId = (label: string) => ir.domains.find((d) => d.label === label)?.id ?? "";
    const moved: Record<string, string> = {
      [areaId("Billing")]: "domain:apps:web:billing",
      [areaId("Checkout")]: "domain:apps:shop:billing",
    };
    const relabeled = {
      ...ir,
      domains: ir.domains.map((d) =>
        moved[d.id] ? { ...d, id: moved[d.id] as string, label: "Billing" } : d,
      ),
      nodes: ir.nodes.map((n) =>
        n.domainId && moved[n.domainId] ? { ...n, domainId: moved[n.domainId] } : n,
      ),
    };
    await writeFile(map, JSON.stringify(relabeled));
    const cap = createCaptureIO();
    expect(await runCli(["blast", map, "--changed", "lib/billing.ts"], cap.io)).toBe(0);
    const crossed = cap.stdout.find((line) => line.includes("Crossed Domains:")) ?? "";
    expect(crossed).toContain("Billing (apps/shop)");
    expect(crossed).toContain("Billing (apps/web)");
    expect(crossed).not.toMatch(/Billing, Billing/);
  });

  it("lists the files that import a file of types as a build-time impact in blast", async () => {
    const dir = await makeTempDir();
    await mkdir(path.join(dir, "app/orders"), { recursive: true });
    await mkdir(path.join(dir, "app/receipt"), { recursive: true });
    await writeFile(
      path.join(dir, "model.ts"),
      'export interface Order { id: string }\nexport const PREFIX = "order-";\n',
    );
    await writeFile(
      path.join(dir, "app/receipt/page.tsx"),
      'import { PREFIX } from "../../model";\nexport default function R() { return <p>{PREFIX}</p>; }\n',
    );
    await writeFile(
      path.join(dir, "format.ts"),
      'import { Order } from "./model";\nexport const label = (o: Order) => o.id;\n',
    );
    await writeFile(
      path.join(dir, "app/orders/page.tsx"),
      'import { label } from "../../format";\nexport default function P() { return <p>{label({ id: "1" })}</p>; }\n',
    );
    const map = path.join(dir, "graph.json");
    const analyzeCap = createCaptureIO();
    expect(await runCli(["analyze", dir, "--out", map], analyzeCap.io)).toBe(0);

    const cap = createCaptureIO();
    expect(await runCli(["blast", map, "--changed", "model.ts"], cap.io)).toBe(0);
    const out = cap.stdout.join("\n");
    expect(out).toContain("Risk Level:         MEDIUM");
    expect(out).toContain("Impacted Routes:    app/receipt/page.tsx (route)");
    expect(out).toContain("Build-time Impact:  app/orders/page.tsx (route), format.ts (service)");
    expect(out).toContain(
      "2 files depend on the change only through imports of types. This is a build-time impact.",
    );

    const cutCap = createCaptureIO();
    expect(await runCli(["blast", map, "--changed", "model.ts", "--hops", "1"], cutCap.io)).toBe(0);
    const cut = cutCap.stdout.join("\n");
    expect(cut).toContain("Build-time Impact:  format.ts (service)");
    expect(cut).toContain("build-time step limit: 1 (stopped before following all connections)");

    const hiddenCap = createCaptureIO();
    expect(await runCli(["blast", map, "--changed", "model.ts", "--hops", "0"], hiddenCap.io)).toBe(
      0,
    );
    const hidden = hiddenCap.stdout.join("\n");
    expect(hidden).toContain("Build-time Impact:  none");
    expect(hidden).toContain(
      "The step limit stopped the walk before it reached any file that depends on the change only through imports of types.",
    );
    expect(hidden).toContain("build-time step limit: 0 (stopped before following all connections)");

    const jsonCap = createCaptureIO();
    expect(await runCli(["blast", map, "--changed", "model.ts", "--json"], jsonCap.io)).toBe(0);
    const json = JSON.parse(jsonCap.stdout.join("\n"));
    expect(json.riskLevel).toBe("medium");
    expect(json.subgraphNodeIds).toEqual(["file:app/receipt/page.tsx", "file:model.ts"]);
    expect(json.buildTimeImpact.nodeIds).toEqual(["file:app/orders/page.tsx", "file:format.ts"]);
    expect(json.buildTimeImpact.note).toMatch(/build-time impact/);
  });
  it("says in score how many client files in tests the client-to-server check left out", async () => {
    const dir = await makeTempDir();
    await mkdir(path.join(dir, "tests"), { recursive: true });
    await writeFile(path.join(dir, "pay.ts"), "export const pay = () => 1;\n");
    await writeFile(
      path.join(dir, "tests/row.tsx"),
      '"use client";\nexport const Row = () => null;\n',
    );
    await writeFile(
      path.join(dir, "tests/cell.tsx"),
      '"use client";\nexport const Cell = () => null;\n',
    );
    const sentence =
      "The client-to-server check left out 2 client files in tests, stories or fixtures, because this map records no import of them from outside such files.";

    const text = createCaptureIO();
    expect(await runCli(["score", dir], text.io)).toBe(0);
    expect(text.stdout.join("\n")).toContain(sentence);

    const json = createCaptureIO();
    expect(await runCli(["score", dir, "--json"], json.io)).toBe(0);
    const health = JSON.parse(json.stdout.join("\n")).health;
    expect(health.metrics.testClientFilesLeftOut).toBe(2);
    expect(health.summary).toContain(sentence);
  });

  it("lists the test files a change reaches under their own heading in blast", async () => {
    const dir = await makeTempDir();
    await mkdir(path.join(dir, "app/pay"), { recursive: true });
    await writeFile(path.join(dir, "pay.ts"), "export const pay = () => 1;\n");
    await writeFile(
      path.join(dir, "app/pay/page.tsx"),
      'import { pay } from "../../pay";\nexport default function P() { return <p>{pay()}</p>; }\n',
    );
    await writeFile(
      path.join(dir, "pay.test.ts"),
      'import { pay } from "./pay";\nexport const checked = pay() === 1;\n',
    );
    const map = path.join(dir, "graph.json");
    expect(await runCli(["analyze", dir, "--out", map], createCaptureIO().io)).toBe(0);

    const blast = async (args: string[]) => {
      const cap = createCaptureIO();
      expect(await runCli(["blast", map, "--changed", "pay.ts", ...args], cap.io)).toBe(0);
      return cap.stdout.join("\n");
    };
    const ir = JSON.parse(await readFile(map, "utf8"));
    ir.nodes = ir.nodes.map(({ testFile: _mark, ...node }: Record<string, unknown>) => node);
    await writeFile(map, JSON.stringify(ir));
    const unmarked = await blast([]);
    expect(unmarked).not.toContain("Tests Touched");

    for (const node of ir.nodes) if (node.filePath === "pay.test.ts") node.testFile = true;
    await writeFile(map, JSON.stringify(ir));
    const marked = await blast([]);
    expect(marked).toContain("Tests Touched:      pay.test.ts (service)");
    expect(marked).toContain("1 test file is touched by this change.");
    expect(marked).toContain("Impacted Subgraph:  3 nodes");
    expect(marked.replace(/\n {2}Tests Touched:.*\n.*/, "")).toBe(unmarked);

    const json = JSON.parse(await blast(["--json"]));
    expect(json.testImpact).toEqual({
      nodeIds: ["file:pay.test.ts"],
      note: "1 test file is touched by this change.",
    });
    expect(json.subgraphNodeIds).toContain("file:pay.test.ts");
  });
  it("reports unlinked database calls without mixing the report into the map", async () => {
    const dir = await makeTempDir();
    await writeFile(path.join(dir, "schema.prisma"), "model Parcel {\n id Int @id\n}");
    await writeFile(
      path.join(dir, "cache.ts"),
      "export const reset = (cache: any) => cache.parcel.reset();",
    );
    const { io, stdout, stderr } = createCaptureIO();
    expect(await runCli(["analyze", dir, "--out", "-"], io)).toBe(0);
    expect(
      parseGraphIR(JSON.parse(stdout.join("\n"))).edges.filter((e) => e.kind === "db_query"),
    ).toEqual([]);
    expect(stderr).toEqual(["Possible database calls without a table link: 1"]);
  });
  it("runs `gittopo analyze --dry-run` without writing output and prints validated summary + sample payload", async () => {
    const { io, stdout, stderr } = createCaptureIO();
    const code = await runCli(
      [
        "analyze",
        FIXTURE_DIR,
        "--owner",
        "acme",
        "--name",
        "next-saas-demo",
        "--sha",
        "abcdef1234",
        "--dry-run",
      ],
      io,
    );

    expect(code).toBe(0);
    expect(stderr).toEqual([]);
    const out = stdout.join("\n");
    expect(out).toContain("GitTopo Analysis Complete");
    expect(out).toContain("zero-egress=verified");
    expect(out).toContain("Dry-run sample payload");
    expect(out).toContain('"schemaVersion": "1.1.0"');
  });

  it("writes valid GraphIR JSON via `gittopo analyze --out` and simulates blast radius via `gittopo blast`", async () => {
    const tmpDir = await makeTempDir();
    const outFile = path.join(tmpDir, "graph.json");

    // 1. analyze
    const analyzeCap = createCaptureIO();
    const analyzeCode = await runCli(
      [
        "analyze",
        FIXTURE_DIR,
        "--out",
        outFile,
        "--owner",
        "acme",
        "--name",
        "next-saas-demo",
        "--sha",
        "abcdef1234",
      ],
      analyzeCap.io,
    );
    expect(analyzeCode).toBe(0);

    const writtenJson = JSON.parse(await readFile(outFile, "utf8"));
    const ir = parseGraphIR(writtenJson);
    expect(ir.nodes.length).toBeGreaterThanOrEqual(20);

    // 2. blast (human-readable)
    const blastCap = createCaptureIO();
    const blastCode = await runCli(
      ["blast", outFile, "--changed", "lib/billing.ts", "--hops", "3"],
      blastCap.io,
    );
    expect(blastCode).toBe(0);
    const blastOut = blastCap.stdout.join("\n");
    expect(blastOut).toContain("Risk Level:         HIGH");
    expect(blastOut).toContain("app/checkout/page.tsx");
    expect(blastOut).toContain("app/api/checkout/route.ts");
    expect(blastOut).toContain("subscriptions");
    expect(blastOut).toContain("Stripe");
    expect(blastOut).not.toContain("app/invoices/page.tsx");

    // 3. blast (--json)
    const blastJsonCap = createCaptureIO();
    const blastJsonCode = await runCli(
      ["blast", outFile, "--changed", "lib/billing.ts", "--hops", "3", "--json"],
      blastJsonCap.io,
    );
    expect(blastJsonCode).toBe(0);
    const blastObj = JSON.parse(blastJsonCap.stdout.join("\n")) as {
      riskLevel: string;
      impactedRoutes: string[];
      impactedTables: string[];
      impactedExternals: string[];
    };
    expect(blastObj.riskLevel).toBe("high");
    expect(blastObj.impactedRoutes).toContain("file:app/checkout/page.tsx");
    expect(blastObj.impactedTables).toContain("table:subscriptions");
    expect(blastObj.impactedExternals).toContain("sdk:stripe");

    const page = ["blast", outFile, "--changed", "app/checkout/page.tsx"];
    const full = createCaptureIO();
    expect(await runCli([...page, "--json"], full.io)).toBe(0);
    const fullJson = JSON.parse(full.stdout.join("\n"));
    expect(fullJson.impactedTables).toContain("table:subscriptions");
    expect(fullJson.hopLimits).toBeUndefined();

    const cut = createCaptureIO();
    expect(await runCli([...page, "--downstream-hops", "0"], cut.io)).toBe(0);
    expect(cut.stdout.join("\n")).toContain(
      "downstream step limit: 0 (stopped before following all connections)",
    );
  });

  it("supports `gittopo analyze --redact` hiding paths and exported symbols", async () => {
    const tmpDir = await makeTempDir();
    const outFile = path.join(tmpDir, "redacted.json");
    const cap = createCaptureIO();

    const code = await runCli(
      [
        "analyze",
        FIXTURE_DIR,
        "--out",
        outFile,
        "--owner",
        "acme",
        "--name",
        "next-saas-demo",
        "--sha",
        "abcdef1234",
        "--redact",
      ],
      cap.io,
    );

    expect(code).toBe(0);
    const raw = await readFile(outFile, "utf8");
    const ir = parseGraphIR(JSON.parse(raw));
    expect(ir.redacted).toBe(true);
    expect(raw).not.toContain("lib/billing.ts");
    expect(raw).not.toContain("createCheckout");
  });

  it("hides every table, area and outside package name in a redacted dry run", async () => {
    const run = async (env: NodeJS.ProcessEnv) => {
      const cap = createCaptureIO();
      const code = await runCli(
        ["analyze", FIXTURE_DIR, "--owner", "acme", "--name", "demo", "--sha", "abcdef1234"].concat(
          ["--redact", "--dry-run"],
        ),
        { ...cap.io, env },
      );
      return { code, stdout: cap.stdout.join("\n"), stderr: cap.stderr.join("\n") };
    };
    const keyed = await run({ GITTOPO_REDACT_KEY: "a secret value" });
    expect(keyed.code).toBe(0);
    expect(keyed.stdout).toMatch(/Domains: {3}12 \([0-9a-f]{32}, /);
    for (const name of [
      "invoices",
      "subscriptions",
      "webhook_events",
      "Billing",
      "Checkout",
      "Invoicing",
      "Stripe",
      "OpenAI",
      "Resend",
      "PostHog",
      "a secret value",
    ]) {
      expect(`${keyed.stdout}\n${keyed.stderr}`).not.toContain(name);
    }
    expect(keyed.stderr).toBe("");
    expect((await run({})).stderr).toContain("GITTOPO_REDACT_KEY is not set");
  });

  it("gives the same ids to two redacted maps made with the same key", async () => {
    const tmpDir = await makeTempDir();
    const write = async (file: string, key: string) => {
      const out = path.join(tmpDir, file);
      const cap = createCaptureIO();
      const args = ["analyze", FIXTURE_DIR, "--out", out, "--sha", "abcdef1234", "--redact"];
      expect(await runCli(args, { ...cap.io, env: { GITTOPO_REDACT_KEY: key } })).toBe(0);
      return parseGraphIR(JSON.parse(await readFile(out, "utf8"))).nodes.map((n) => n.id);
    };
    const first = await write("a.json", "key one");
    expect(await write("b.json", "key one")).toEqual(first);
    expect(await write("c.json", "key two")).not.toEqual(first);
  });

  it("detects cycles in `gittopo check` and exits non-zero only when `--fail-on-cycles` is set", async () => {
    const warnCap = createCaptureIO();
    const warnCode = await runCli(["check", FIXTURE_DIR], warnCap.io);
    expect(warnCode).toBe(0);
    expect(warnCap.stdout.join("\n")).toContain("lib/cycle-a.ts <-> lib/cycle-b.ts");

    const failCap = createCaptureIO();
    const failCode = await runCli(["check", FIXTURE_DIR, "--fail-on-cycles"], failCap.io);
    expect(failCode).toBe(1);
    expect(failCap.stdout.join("\n")).toContain("1 cycle(s) detected");

    // Clean repo with zero cycles exits 0 even with --fail-on-cycles
    const cleanDir = await makeTempDir();
    await writeFile(path.join(cleanDir, "a.ts"), "export const a = 1;\n", "utf8");
    await writeFile(
      path.join(cleanDir, "b.ts"),
      `import { a } from "./a"; export const b = a + 1;\n`,
      "utf8",
    );

    const cleanCap = createCaptureIO();
    const cleanCode = await runCli(["check", cleanDir, "--fail-on-cycles", "--json"], cleanCap.io);
    expect(cleanCode).toBe(0);
    const parsed = JSON.parse(cleanCap.stdout.join("\n")) as {
      hasCycles: boolean;
      cycleCount: number;
    };
    expect(parsed.hasCycles).toBe(false);
    expect(parsed.cycleCount).toBe(0);
  });

  it("returns non-zero exit codes for invalid CLI usage and unknown commands", async () => {
    const unknown = createCaptureIO();
    expect(await runCli(["nonexistent"], unknown.io)).toBe(1);
    expect(unknown.stderr.join("\n")).toContain("unknown command");

    const missingChanged = createCaptureIO();
    expect(await runCli(["blast", "missing.json"], missingChanged.io)).toBe(1);
    expect(missingChanged.stderr.join("\n")).toContain("--changed");
  });

  it("prints Architecture Audit with grade, metrics, issues, refactoring prompt preview, and next steps via `gittopo score`", async () => {
    const cap = createCaptureIO();
    const code = await runCli(["score", FIXTURE_DIR], cap.io);
    expect(code).toBe(0);
    expect(cap.stderr).toEqual([]);

    const out = cap.stdout.join("\n");
    expect(out).toContain("GitTopo Architecture Audit");
    expect(out).toMatch(/Score:\s+\d+\/100 \(Grade [A-F]\+?\)/);
    expect(out).toContain("Boundary Leaks: 1");
    expect(out).toContain("Circular Deps: 1");
    expect(out).toContain("AI SDKs: OpenAI");
    expect(out).toContain("Issues");
    expect(out).toContain("Refactoring Prompt (1 of");
    expect(out).toContain("app/checkout/page.tsx");
    expect(out).toContain("https://gittopo.com");
    expect(out).toContain(`${GITTOPO_CLI_COMMAND} context --out CLAUDE.md`);
    expect(out).not.toMatch(/health pts|pts\)|spaghetti|Rescue Pack|PR Guardrail|cursor/i);
  });

  it("supports `gittopo score --json` and `--fail-below` threshold checks", async () => {
    const jsonCap = createCaptureIO();
    const jsonCode = await runCli(["score", FIXTURE_DIR, "--json"], jsonCap.io);
    expect(jsonCode).toBe(0);

    const payload = JSON.parse(jsonCap.stdout.join("\n")) as {
      health: {
        score: number;
        grade: string;
        metrics: { clientToServerLeaks: number; circularDeps: number; aiSdksDetected: string[] };
        issues: Array<{ category: string }>;
      };
      fixPrompts: Array<{ category: string; prompt: string }>;
    };
    expect(payload.health.score).toBeLessThan(90);
    expect(payload.health.metrics.clientToServerLeaks).toBe(1);
    expect(payload.health.metrics.circularDeps).toBe(1);
    expect(payload.health.metrics.aiSdksDetected).toEqual(["OpenAI"]);
    expect(payload.fixPrompts.length).toBe(payload.health.issues.length);

    const failCap = createCaptureIO();
    const failCode = await runCli(["score", FIXTURE_DIR, "--fail-below", "95"], failCap.io);
    expect(failCode).toBe(1);
  });

  it("outputs compact deterministic CLAUDE.md context via `gittopo context` to stdout and `--out`", async () => {
    const stdoutCap = createCaptureIO();
    const stdoutCode = await runCli(["context", FIXTURE_DIR], stdoutCap.io);
    expect(stdoutCode).toBe(0);
    expect(stdoutCap.stderr).toEqual([]);

    const md = stdoutCap.stdout.join("\n");
    const lines = md.split("\n");
    expect(lines.length).toBeLessThan(120);
    expect(lines[lines.length - 1]).toBe(
      `<!-- Generated by gittopo.com | ${GITTOPO_CLI_COMMAND} context -->`,
    );
    expect(md).toContain("app/checkout/page.tsx");
    expect(md).toContain("lib/billing.ts");
    expect(md).toContain("OpenAI");

    const tmpDir = await makeTempDir();
    const outFile = path.join(tmpDir, "CLAUDE.md");
    const fileCap = createCaptureIO();
    const fileCode = await runCli(["context", FIXTURE_DIR, "--out", outFile], fileCap.io);
    expect(fileCode).toBe(0);
    expect(fileCap.stdout.join("\n")).toContain("Wrote compact architecture context");

    const written = await readFile(outFile, "utf8");
    expect(written).toBe(`${CONTEXT_START}\n${md}\n${CONTEXT_END}\n`);
  });

  it("keeps a hand-written CLAUDE.md and adds the GitTopo section after it", async () => {
    const tmpDir = await makeTempDir();
    const outFile = path.join(tmpDir, "CLAUDE.md");
    const handWritten = "# Team rules\n\nNever push to main.\n";
    await writeFile(outFile, handWritten, "utf8");

    const cap = createCaptureIO();
    expect(await runCli(["context", FIXTURE_DIR, "--out", outFile], cap.io)).toBe(0);
    const written = await readFile(outFile, "utf8");
    expect(written.startsWith(`${handWritten}\n${CONTEXT_START}\n`)).toBe(true);
    expect(written.endsWith(`${CONTEXT_END}\n`)).toBe(true);
    expect(cap.stdout.join("\n")).toContain("The text that was already there is unchanged.");

    const again = createCaptureIO();
    expect(await runCli(["context", FIXTURE_DIR, "--out", outFile], again.io)).toBe(0);
    expect(await readFile(outFile, "utf8")).toBe(written);
    expect(again.stdout.join("\n")).toContain(
      "Everything outside the section is as GitTopo read it.",
    );
  });

  it("replaces only the GitTopo section of a CLAUDE.md", async () => {
    const tmpDir = await makeTempDir();
    const outFile = path.join(tmpDir, "CLAUDE.md");
    await writeFile(
      outFile,
      `# Team rules\n\n${CONTEXT_START}\nold map\n${CONTEXT_END}\n\n## Notes added later\n`,
      "utf8",
    );

    expect(await runCli(["context", FIXTURE_DIR, "--out", outFile], createCaptureIO().io)).toBe(0);
    const written = await readFile(outFile, "utf8");
    expect(written.startsWith(`# Team rules\n\n${CONTEXT_START}\n`)).toBe(true);
    expect(written.endsWith(`${CONTEXT_END}\n\n## Notes added later\n`)).toBe(true);
    expect(written).not.toContain("old map");
    expect(written).toContain("app/checkout/page.tsx");
  });

  it("leaves the file untouched and exits 1 when the GitTopo section markers do not pair up", async () => {
    const tmpDir = await makeTempDir();
    const outFile = path.join(tmpDir, "CLAUDE.md");
    const broken = `# Team rules\n\n${CONTEXT_START}\nmy own notes\n`;
    await writeFile(outFile, broken, "utf8");

    const cap = createCaptureIO();
    expect(await runCli(["context", FIXTURE_DIR, "--out", outFile], cap.io)).toBe(1);
    expect(await readFile(outFile, "utf8")).toBe(broken);
    expect(cap.stderr.join("\n")).toContain("The file was not changed.");
  });

  it("keeps a UTF-8 file that starts with a byte order mark byte for byte", async () => {
    const tmpDir = await makeTempDir();
    const outFile = path.join(tmpDir, "CLAUDE.md");
    const before = Buffer.from("\uFEFF# Team rules\r\nNever push to main.\r\n", "utf8");
    await writeFile(outFile, before);

    expect(await runCli(["context", FIXTURE_DIR, "--out", outFile], createCaptureIO().io)).toBe(0);
    const after = await readFile(outFile);
    expect(after.subarray(0, before.length).equals(before)).toBe(true);
    expect(after.subarray(before.length).toString("utf8").startsWith(`\n${CONTEXT_START}\n`)).toBe(
      true,
    );

    const added = Buffer.from("\nKeep this line.\r\n", "utf8");
    await writeFile(outFile, Buffer.concat([after, added]));
    expect(await runCli(["context", FIXTURE_DIR, "--out", outFile], createCaptureIO().io)).toBe(0);
    const replaced = await readFile(outFile);
    expect(replaced.equals(Buffer.concat([after, added]))).toBe(true);
  });

  describe("refuses an --out file it cannot use, changes nothing and says what to do", () => {
    const posixPermissions = process.platform !== "win32" && process.getuid?.() !== 0;

    async function expectRefusal(
      outFile: string,
      watched: string,
      expected: RegExp,
    ): Promise<void> {
      const before = await readFile(watched).catch(() => null);
      const cap = createCaptureIO();
      expect(await runCli(["context", FIXTURE_DIR, "--out", outFile], cap.io)).toBe(1);
      expect(await readFile(watched).catch(() => null)).toEqual(before);
      expect(cap.stdout).toEqual([]);
      expect(cap.stderr).toHaveLength(1);
      const [message = ""] = cap.stderr;
      expect(message).toMatch(/^Error: /);
      expect(message).toMatch(expected);
      expect(message).toContain("--out");
      expect(message).toMatch(/was not changed|Nothing was written/);
      expect(message).not.toMatch(/\n|\s+at |EACCES|EISDIR|ENOTDIR|ERR_/);
    }

    it("a Latin-1 file", async () => {
      const outFile = path.join(await makeTempDir(), "CLAUDE.md");
      await writeFile(outFile, Buffer.from("# R\u00e8gles\nCaf\u00e9\n", "latin1"));
      await expectRefusal(outFile, outFile, /is not UTF-8 text/);
    });

    it("a UTF-16 file, as Windows PowerShell 5 writes with >", async () => {
      const outFile = path.join(await makeTempDir(), "CLAUDE.md");
      const utf16 = Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from("# Rules\r\n", "utf16le"),
      ]);
      await writeFile(outFile, utf16);
      await expectRefusal(outFile, outFile, /is not UTF-8 text/);
    });

    it("a file with binary bytes", async () => {
      const outFile = path.join(await makeTempDir(), "CLAUDE.md");
      await writeFile(outFile, Buffer.from([0x23, 0xff, 0x00, 0x01, 0x0a]));
      await expectRefusal(outFile, outFile, /is not UTF-8 text/);
    });

    it("a UTF-8 file that holds a NUL character", async () => {
      const outFile = path.join(await makeTempDir(), "CLAUDE.md");
      await writeFile(outFile, Buffer.from([0x23, 0x00, 0x01, 0x0a]));
      await expectRefusal(outFile, outFile, /holds a NUL character/);
    });

    it.skipIf(process.platform === "win32")(
      "a UTF-8 file longer than the longest text Node can hold",
      async () => {
        const outFile = path.join(await makeTempDir(), "CLAUDE.md");
        await writeFile(outFile, "");
        await truncate(outFile, bufferConstants.MAX_STRING_LENGTH + 1);
        const before = await stat(outFile);
        const cap = createCaptureIO();
        expect(await runCli(["context", FIXTURE_DIR, "--out", outFile], cap.io)).toBe(1);
        const after = await stat(outFile);
        expect([after.size, after.mtimeMs]).toEqual([before.size, before.mtimeMs]);
        expect(cap.stderr).toHaveLength(1);
        expect(cap.stderr[0]).toMatch(
          /^Error: .* is too large for GitTopo to read\. .*--out.*was not changed/,
        );
      },
    );

    it.skipIf(process.platform === "win32")(
      "a symbolic link to a file that does not exist",
      async () => {
        const dir = await makeTempDir();
        const outFile = path.join(dir, "CLAUDE.md");
        const target = path.join(dir, "missing", "rules.md");
        await symlink(target, outFile);
        await expectRefusal(
          outFile,
          target,
          /is a symbolic link to .*rules\.md, which does not exist/,
        );
        expect((await lstat(outFile)).isSymbolicLink()).toBe(true);
        expect(await readlink(outFile)).toBe(target);
        await expect(stat(path.join(dir, "missing"))).rejects.toThrow();
      },
    );

    it("a folder at the path", async () => {
      const outFile = path.join(await makeTempDir(), "CLAUDE.md");
      await mkdir(outFile);
      await expectRefusal(outFile, path.join(outFile, "missing"), /is a folder/);
    });

    it("a file where a parent folder should be", async () => {
      const parent = path.join(await makeTempDir(), "notes");
      await writeFile(parent, "my notes\n");
      await expectRefusal(path.join(parent, "CLAUDE.md"), parent, /is a file, not a folder/);
    });

    it.skipIf(process.platform === "win32")(
      "a folder name too long, after GitTopo made the folder above it",
      async () => {
        const dir = await makeTempDir();
        const outFile = path.join(dir, "notes", "n".repeat(300), "CLAUDE.md");
        const cap = createCaptureIO();
        expect(await runCli(["context", FIXTURE_DIR, "--out", outFile], cap.io)).toBe(1);
        expect(cap.stderr).toEqual([
          `Error: GitTopo could not use ${outFile} (ENAMETOOLONG). Pass another file after --out. Nothing was written.`,
        ]);
        expect(await readdir(dir)).toEqual([]);
      },
    );

    it.skipIf(process.platform === "win32")(
      "a symbolic link to a folder that does not exist, in the folders to make",
      async () => {
        const dir = await makeTempDir();
        const link = path.join(dir, "docs");
        const target = path.join(dir, "missing");
        await symlink(target, link);
        await expectRefusal(
          path.join(link, "agents", "CLAUDE.md"),
          target,
          /^Error: .*docs is a symbolic link to .*missing, which does not exist\. .*Nothing was written\.$/,
        );
        expect(await readlink(link)).toBe(target);
        expect((await readdir(dir)).sort()).toEqual(["docs"]);
      },
    );

    it.skipIf(!posixPermissions)("a read-only file", async () => {
      const outFile = path.join(await makeTempDir(), "CLAUDE.md");
      await writeFile(outFile, "# Team rules\n");
      await chmod(outFile, 0o444);
      await expectRefusal(outFile, outFile, /may not write/);
    });

    it.skipIf(!posixPermissions)("a read-only folder", async () => {
      const dir = await makeTempDir();
      await chmod(dir, 0o555);
      try {
        await expectRefusal(
          path.join(dir, "CLAUDE.md"),
          path.join(dir, "CLAUDE.md"),
          /may not write/,
        );
      } finally {
        await chmod(dir, 0o755);
      }
    });

    it.skipIf(!posixPermissions)("a file it may not read", async () => {
      const outFile = path.join(await makeTempDir(), "CLAUDE.md");
      await writeFile(outFile, "# Team rules\n");
      await chmod(outFile, 0o000);
      try {
        const cap = createCaptureIO();
        expect(await runCli(["context", FIXTURE_DIR, "--out", outFile], cap.io)).toBe(1);
        expect(cap.stderr).toHaveLength(1);
        expect(cap.stderr[0]).toMatch(/^Error: GitTopo may not read .*--out.*was not changed/);
      } finally {
        await chmod(outFile, 0o644);
      }
      expect(await readFile(outFile, "utf8")).toBe("# Team rules\n");
    });

    it.skipIf(process.platform === "win32")("a file too large to read", async () => {
      const outFile = path.join(await makeTempDir(), "CLAUDE.md");
      await writeFile(outFile, "");
      await truncate(outFile, 2 ** 31);
      const cap = createCaptureIO();
      expect(await runCli(["context", FIXTURE_DIR, "--out", outFile], cap.io)).toBe(1);
      expect(cap.stderr).toHaveLength(1);
      expect(cap.stderr[0]).toMatch(
        /^Error: .* is too large for GitTopo to read\. .*--out.*was not changed/,
      );
    });
  });

  describe.skipIf(process.platform === "win32")(
    "a write that stops half-way, here at the file size limit of the shell",
    () => {
      async function runLimited(blocks: number, outFile: string) {
        const command = `ulimit -f ${blocks}; exec "$0" "$1" context "$2" --out "$3"`;
        try {
          await execFileAsync("sh", [
            "-c",
            command,
            process.execPath,
            CLI_DIST_BIN,
            FIXTURE_DIR,
            outFile,
          ]);
          return { code: 0, stderr: "" };
        } catch (error) {
          const failed = error as { code: number; stderr: string };
          return { code: failed.code, stderr: failed.stderr };
        }
      }

      it("leaves an existing file exactly as it was", async () => {
        const outFile = path.join(await makeTempDir(), "CLAUDE.md");
        const before = Buffer.from(`${"# Team rules\n".repeat(300)}`, "utf8");
        await writeFile(outFile, before);
        const result = await runLimited(8, outFile);
        expect(result.code).toBe(1);
        expect(result.stderr).toMatch(/^Error: .*The file was not changed\.\n$/);
        expect((await readFile(outFile)).equals(before)).toBe(true);
      });

      it("leaves no new file and no new folder behind", async () => {
        const dir = await makeTempDir();
        const result = await runLimited(1, path.join(dir, "notes", "agents", "CLAUDE.md"));
        expect(result.code).toBe(1);
        expect(result.stderr).toMatch(/^Error: .*Nothing was written\.\n$/);
        await expect(stat(path.join(dir, "notes"))).rejects.toThrow();
      });
    },
  );

  it("does not offer a switch that drops a helper path from change impact", async () => {
    const help = createCaptureIO();
    expect(await runCli(["--help"], help.io)).toBe(0);
    const text = help.stdout.join("\n");
    const blastLine = text.split("\n").find((line) => line.includes(" blast "));
    expect(blastLine).toBeDefined();
    expect(blastLine).not.toContain("--include-utilities");
    const checkLine = text.split("\n").find((line) => line.includes(" check "));
    expect(checkLine).toContain("--include-utilities");
    expect(text).toContain(
      "On check, include a true shared helper in the loop check. Does not change which files change impact lists.",
    );

    const rejected = createCaptureIO();
    expect(
      await runCli(
        ["blast", "missing.json", "--changed", "a.ts", "--include-utilities"],
        rejected.io,
      ),
    ).toBe(1);
    expect(rejected.stderr.join("\n")).toContain("Unknown option '--include-utilities'");
  });

  it("lists a page reached through a helper when change impact is run from the command", async () => {
    const dir = await makeTempDir();
    const graphPath = path.join(dir, "graph.json");
    await writeFile(
      graphPath,
      JSON.stringify({
        schemaVersion: "1.1.0",
        repo: { owner: "acme", name: "shop", commitSha: "abcdef1234567890" },
        generatedAt: "2026-12-09T00:00:00.000Z",
        analyzerVersion: "0.1.0",
        redacted: false,
        stats: { totalFiles: 3, totalNodes: 3, totalEdges: 2, truncated: false },
        domains: [],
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
      }),
    );
    const cap = createCaptureIO();
    expect(await runCli(["blast", graphPath, "--changed", "core.ts"], cap.io)).toBe(0);
    expect(cap.stdout.join("\n")).toContain("app/pay/page.tsx");
  });

  it("does not count a stored helper mark alone in the analysis summary", async () => {
    const dir = await makeTempDir();
    await mkdir(path.join(dir, "lib"));
    await writeFile(path.join(dir, "lib", "utils.ts"), "export const id = 1;\n");
    const outFile = path.join(dir, "graph.json");
    const cap = createCaptureIO();
    expect(await runCli(["analyze", dir, "--out", outFile], cap.io)).toBe(0);
    const nodesLine = cap.stdout.find((line) => line.includes("utilities)"));
    expect(nodesLine).toMatch(/\b0 utilities\)/);
    const ir = parseGraphIR(JSON.parse(await readFile(outFile, "utf8")));
    expect(ir.nodes.some((node) => node.filePath?.endsWith("utils.ts") && node.isUtility)).toBe(
      true,
    );
  });

  it("executes the built CLI binary directly via Node subprocess (including bare `gittopo` default scorecard)", async () => {
    const { stdout } = await execFileAsync(process.execPath, [
      CLI_DIST_BIN,
      "check",
      FIXTURE_DIR,
      "--json",
    ]);
    const report = JSON.parse(stdout) as { hasCycles: boolean; cycles: string[][] };
    expect(report.hasCycles).toBe(true);
    expect(report.cycles).toEqual([["lib/cycle-a.ts", "lib/cycle-b.ts"]]);

    // Bare `gittopo` (no subcommand) audits the current directory
    const bare = await execFileAsync(process.execPath, [CLI_DIST_BIN], { cwd: FIXTURE_DIR });
    expect(bare.stdout).toContain("GitTopo Architecture Audit");
    expect(bare.stdout).toContain("https://gittopo.com");

    // `gittopo --json` (flag without subcommand) outputs JSON scorecard for current directory
    const bareJson = await execFileAsync(process.execPath, [CLI_DIST_BIN, "--json"], {
      cwd: FIXTURE_DIR,
    });
    const parsedBare = JSON.parse(bareJson.stdout) as {
      health: { score: number; metrics: { clientToServerLeaks: number } };
    };
    expect(parsedBare.health.metrics.clientToServerLeaks).toBe(1);
  });
});
