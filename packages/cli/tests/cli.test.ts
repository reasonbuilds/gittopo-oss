import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { parseGraphIR } from "@gittopo/graph-ir";
import { afterEach, describe, expect, it } from "vitest";
import { type CliIO, runCli } from "../src/index.js";

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const FIXTURE_DIR = path.join(REPO_ROOT, "fixtures/next-saas-demo");
const CLI_DIST_BIN = path.join(REPO_ROOT, "packages/cli/dist/cli.js");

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
    expect(out).toContain('"schemaVersion": "1.0.0"');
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

  it("executes the built CLI binary directly via Node subprocess", async () => {
    const { stdout } = await execFileAsync(process.execPath, [
      CLI_DIST_BIN,
      "check",
      FIXTURE_DIR,
      "--json",
    ]);
    const report = JSON.parse(stdout) as { hasCycles: boolean; cycles: string[][] };
    expect(report.hasCycles).toBe(true);
    expect(report.cycles).toEqual([["lib/cycle-a.ts", "lib/cycle-b.ts"]]);
  });
});
