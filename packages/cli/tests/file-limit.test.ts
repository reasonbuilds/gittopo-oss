import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { parseGraphIR } from "@gittopo/graph-ir";
import { afterEach, describe, expect, it } from "vitest";
import { type CliIO, runCli } from "../src/index.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const execFileAsync = promisify(execFile);
const CLI_DIST_BIN = path.join(REPO_ROOT, "packages/cli/dist/cli.js");
const FIXTURE_DIR = path.join(REPO_ROOT, "fixtures/next-saas-demo");
const FIXTURE_CODE_FILES = 16;
const LIMIT = 3;
const DROPPED = FIXTURE_CODE_FILES - LIMIT;
const NOTICE = `File limit: ${DROPPED} code files dropped.`;
const UNKNOWN_COUNT_NOTICE =
  "File limit: code files were dropped, but this map does not record how many.";
const ANALYZE_META = ["--owner", "acme", "--name", "next-saas-demo", "--sha", "abcdef1234"];

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-cli-limit-"));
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
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("file limit notice in every command", () => {
  it("`analyze --dry-run` prints the notice", async () => {
    const cap = createCaptureIO();
    const code = await runCli(
      ["analyze", FIXTURE_DIR, ...ANALYZE_META, "--dry-run", "--max-files", String(LIMIT)],
      cap.io,
    );
    expect(code).toBe(0);
    expect(cap.stdout).toContain(NOTICE);
  });

  it("`analyze --out <file>` writes the partial map and confirms with the notice", async () => {
    const tmpDir = await makeTempDir();
    const outFile = path.join(tmpDir, "graph.json");
    const cap = createCaptureIO();
    const code = await runCli(
      ["analyze", FIXTURE_DIR, ...ANALYZE_META, "--out", outFile, "--max-files", String(LIMIT)],
      cap.io,
    );
    expect(code).toBe(0);
    expect(cap.stdout).toContain(NOTICE);
    const raw = await readFile(outFile, "utf8");
    const written = JSON.parse(raw) as { stats: Record<string, unknown> };
    expect(Object.keys(written.stats).sort()).toEqual([
      "droppedCodeFiles",
      "totalEdges",
      "totalFiles",
      "totalNodes",
      "truncated",
    ]);
    expect(raw).not.toContain("File limit");
    expect(parseGraphIR(written).stats).toMatchObject({
      truncated: true,
      droppedCodeFiles: DROPPED,
    });
  });

  it("`analyze --out -` keeps a valid map on stdout and puts the notice on stderr", async () => {
    const cap = createCaptureIO();
    const code = await runCli(
      ["analyze", FIXTURE_DIR, ...ANALYZE_META, "--out", "-", "--max-files", String(LIMIT)],
      cap.io,
    );
    expect(code).toBe(0);
    const ir = parseGraphIR(JSON.parse(cap.stdout.join("\n")));
    expect(ir.stats.truncated).toBe(true);
    expect(cap.stderr).toEqual([NOTICE]);
  });

  it("`score` prints the notice in text and JSON modes", async () => {
    const text = createCaptureIO();
    expect(await runCli(["score", FIXTURE_DIR, "--max-files", String(LIMIT)], text.io)).toBe(0);
    expect(text.stdout).toContain(NOTICE);

    const json = createCaptureIO();
    expect(
      await runCli(["score", FIXTURE_DIR, "--json", "--max-files", String(LIMIT)], json.io),
    ).toBe(0);
    const parsed = JSON.parse(json.stdout.join("\n")) as {
      droppedCodeFiles: number;
      notice: string;
    };
    expect(parsed.droppedCodeFiles).toBe(DROPPED);
    expect(parsed.notice).toBe(NOTICE);
    expect(json.stderr).toEqual([NOTICE]);
  });

  it("bare `gittopo --max-files` in a directory prints the notice", async () => {
    const { stdout } = await execFileAsync(process.execPath, [CLI_DIST_BIN, "--max-files", "3"], {
      cwd: FIXTURE_DIR,
    });
    expect(stdout.split("\n")).toContain(NOTICE);
  });

  it("`check` prints the notice in text and JSON modes", async () => {
    const text = createCaptureIO();
    expect(await runCli(["check", FIXTURE_DIR, "--max-files", String(LIMIT)], text.io)).toBe(0);
    expect(text.stdout).toContain(NOTICE);

    const json = createCaptureIO();
    expect(
      await runCli(["check", FIXTURE_DIR, "--json", "--max-files", String(LIMIT)], json.io),
    ).toBe(0);
    const parsed = JSON.parse(json.stdout.join("\n")) as {
      droppedCodeFiles: number;
      notice: string;
    };
    expect(parsed.droppedCodeFiles).toBe(DROPPED);
    expect(parsed.notice).toBe(NOTICE);
    expect(json.stderr).toEqual([NOTICE]);
  });

  it("`context` prepends the notice to the markdown and confirms it when writing a file", async () => {
    const stdoutCap = createCaptureIO();
    expect(await runCli(["context", FIXTURE_DIR, "--max-files", String(LIMIT)], stdoutCap.io)).toBe(
      0,
    );
    const md = stdoutCap.stdout.join("\n");
    expect(md.startsWith(`${NOTICE}\n\n`)).toBe(true);

    const dashCap = createCaptureIO();
    expect(
      await runCli(
        ["context", FIXTURE_DIR, "--out", "-", "--max-files", String(LIMIT)],
        dashCap.io,
      ),
    ).toBe(0);
    expect(dashCap.stdout.join("\n")).toBe(md);

    const tmpDir = await makeTempDir();
    const outFile = path.join(tmpDir, "CLAUDE.md");
    const fileCap = createCaptureIO();
    expect(
      await runCli(
        ["context", FIXTURE_DIR, "--out", outFile, "--max-files", String(LIMIT)],
        fileCap.io,
      ),
    ).toBe(0);
    expect(fileCap.stdout.join("\n")).toContain(NOTICE);
    expect(await readFile(outFile, "utf8")).toBe(
      `<!-- gittopo-context:start -->\n${md}\n<!-- gittopo-context:end -->\n`,
    );
  });

  it("`blast` prints the notice for a map that was cut but does not record how many", async () => {
    const tmpDir = await makeTempDir();
    const outFile = path.join(tmpDir, "graph.json");
    expect(
      await runCli(
        ["analyze", FIXTURE_DIR, ...ANALYZE_META, "--out", outFile, "--max-files", String(LIMIT)],
        createCaptureIO().io,
      ),
    ).toBe(0);
    const ir = parseGraphIR(JSON.parse(await readFile(outFile, "utf8")));
    const changed = ir.nodes.find((n) => n.filePath)?.filePath;
    expect(changed).toBeTruthy();

    const counted = createCaptureIO();
    expect(await runCli(["blast", outFile, "--changed", String(changed)], counted.io)).toBe(0);
    expect(counted.stdout).toContain(NOTICE);
    const { droppedCodeFiles, ...legacyStats } = ir.stats;
    expect(droppedCodeFiles).toBe(DROPPED);
    await writeFile(outFile, JSON.stringify({ ...ir, stats: legacyStats }));
    const text = createCaptureIO();
    expect(await runCli(["blast", outFile, "--changed", String(changed)], text.io)).toBe(0);
    expect(text.stdout).toContain(UNKNOWN_COUNT_NOTICE);
    expect(text.stdout).toContain(
      "This map does not record what the run skipped or could not read.",
    );

    const json = createCaptureIO();
    expect(await runCli(["blast", outFile, "--changed", String(changed), "--json"], json.io)).toBe(
      0,
    );
    const parsed = JSON.parse(json.stdout.join("\n")) as {
      notice: string;
      coverageNotices: string[];
    };
    expect(parsed.notice).toBe(UNKNOWN_COUNT_NOTICE);
    expect(parsed.coverageNotices).toEqual([
      "This map does not record what the run skipped or could not read.",
    ]);
    expect(json.stderr).toEqual([
      UNKNOWN_COUNT_NOTICE,
      "This map does not record what the run skipped or could not read.",
    ]);
  });

  it("stays silent when no file was dropped", async () => {
    const runs: string[][] = [
      ["score", FIXTURE_DIR],
      ["score", FIXTURE_DIR, "--json"],
      ["check", FIXTURE_DIR],
      ["check", FIXTURE_DIR, "--json"],
      ["context", FIXTURE_DIR],
      ["analyze", FIXTURE_DIR, ...ANALYZE_META, "--dry-run"],
      ["analyze", FIXTURE_DIR, ...ANALYZE_META, "--out", "-"],
      ["score", FIXTURE_DIR, "--max-files", String(FIXTURE_CODE_FILES)],
    ];
    for (const args of runs) {
      const cap = createCaptureIO();
      expect(await runCli(args, cap.io)).toBe(0);
      expect(cap.stdout.join("\n")).not.toContain("File limit");
      expect(cap.stderr).toEqual([]);
    }
  });

  it("warns about unmatched changed paths in JSON mode only when the saved map was cut", async () => {
    const graph = path.join(await makeTempDir(), "map.json");
    for (const cut of [false, true]) {
      await runCli(
        ["analyze", FIXTURE_DIR, "--out", graph, ...(cut ? ["--max-files", "1"] : [])],
        createCaptureIO().io,
      );
      const ir = parseGraphIR(JSON.parse(await readFile(graph, "utf8")));
      const changed = ir.nodes.find((node) => node.id.startsWith("file:"))?.filePath;
      expect(changed).toBeTruthy();
      const cap = createCaptureIO();
      expect(
        await runCli(["blast", graph, "--changed", `${changed},missing.ts`, "--json"], cap.io),
      ).toBe(0);
      expect(cap.stderr.some((line) => line.includes("unmatched changed paths"))).toBe(cut);
    }
  });

  it("uses the singular form when exactly one file is dropped", async () => {
    const dir = await makeTempDir();
    await writeFile(path.join(dir, "a.ts"), "export const a = 1;\n", "utf8");
    await writeFile(path.join(dir, "b.ts"), "export const b = 2;\n", "utf8");
    const cap = createCaptureIO();
    expect(await runCli(["check", dir, "--max-files", "1"], cap.io)).toBe(0);
    expect(cap.stdout).toContain("File limit: 1 code file dropped.");
  });

  it("`--max-files 0` keeps zero code files and says how many were dropped", async () => {
    const cap = createCaptureIO();
    const code = await runCli(["check", FIXTURE_DIR, "--max-files", "0", "--json"], cap.io);
    expect(code).toBe(0);
    const parsed = JSON.parse(cap.stdout.join("\n")) as {
      droppedCodeFiles: number;
      notice: string;
    };
    expect(parsed.droppedCodeFiles).toBe(FIXTURE_CODE_FILES);
    expect(parsed.notice).toBe(`File limit: ${FIXTURE_CODE_FILES} code files dropped.`);
  });
});

const MALFORMED_NUMBERS = [
  "3abc",
  "1.9",
  "1e3",
  "0x10",
  "+5",
  "-1",
  " 5",
  "5 ",
  " -1",
  "-1 ",
  "",
  "NaN",
  "Infinity",
  "1_000",
  "99999999999999999999",
  "\u0663",
];

function expectOneLineError(cap: ReturnType<typeof createCaptureIO>, option: string): void {
  expect(cap.stdout).toEqual([]);
  expect(cap.stderr).toEqual([`Error: ${option} must be a non-negative whole number`]);
}

describe("malformed numbers are refused with one clear line", () => {
  const fileCommands: Array<[string, string[]]> = [
    ["score", ["score", FIXTURE_DIR]],
    ["context", ["context", FIXTURE_DIR]],
    ["analyze", ["analyze", FIXTURE_DIR, "--dry-run"]],
    ["check", ["check", FIXTURE_DIR]],
    ["bare", []],
  ];

  for (const [label, base] of fileCommands) {
    it(`${label} refuses malformed --max-files`, async () => {
      for (const value of MALFORMED_NUMBERS) {
        const cap = createCaptureIO();
        expect(await runCli([...base, `--max-files=${value}`], cap.io)).toBe(1);
        expectOneLineError(cap, "--max-files");
      }
    });
  }

  it("refuses a spaced negative value given as a separate argument", async () => {
    for (const value of [" -1", "-1 ", " -5 "]) {
      const cap = createCaptureIO();
      expect(await runCli(["check", FIXTURE_DIR, "--max-files", value], cap.io)).toBe(1);
      expectOneLineError(cap, "--max-files");
    }
  });

  it("refuses an unspaced negative value given as a separate argument in one line", async () => {
    for (const option of ["--max-files", "--fail-below", "--hops", "--downstream-hops"]) {
      const command = option.endsWith("hops")
        ? ["blast", "missing.json", "--changed", "a.ts", option, "-1"]
        : ["score", FIXTURE_DIR, option, "-1"];
      const cap = createCaptureIO();
      expect(await runCli(command, cap.io)).toBe(1);
      expectOneLineError(cap, option);
    }
  });

  it("refuses malformed --fail-below", async () => {
    for (const value of MALFORMED_NUMBERS) {
      const cap = createCaptureIO();
      expect(await runCli(["score", FIXTURE_DIR, `--fail-below=${value}`], cap.io)).toBe(1);
      expectOneLineError(cap, "--fail-below");
    }
    for (const value of ["101", "1000"]) {
      const cap = createCaptureIO();
      expect(await runCli(["score", FIXTURE_DIR, `--fail-below=${value}`], cap.io)).toBe(1);
      expect(cap.stdout).toEqual([]);
      expect(cap.stderr).toEqual(["Error: --fail-below must be a whole number from 0 to 100"]);
    }
  });

  it("refuses malformed --hops and --downstream-hops before reading the map", async () => {
    for (const option of ["--hops", "--downstream-hops"]) {
      for (const value of MALFORMED_NUMBERS) {
        const cap = createCaptureIO();
        const code = await runCli(
          ["blast", "missing.json", "--changed", "a.ts", `${option}=${value}`],
          cap.io,
        );
        expect(code).toBe(1);
        expectOneLineError(cap, option);
      }
    }
  });

  it("still accepts 0 for the hop and fail-below options", async () => {
    const tmpDir = await makeTempDir();
    const outFile = path.join(tmpDir, "graph.json");
    expect(
      await runCli(
        ["analyze", FIXTURE_DIR, ...ANALYZE_META, "--out", outFile],
        createCaptureIO().io,
      ),
    ).toBe(0);
    const cap = createCaptureIO();
    expect(
      await runCli(
        ["blast", outFile, "--changed", "lib/billing.ts", "--hops", "0", "--downstream-hops", "0"],
        cap.io,
      ),
    ).toBe(0);
    const score = createCaptureIO();
    expect(await runCli(["score", FIXTURE_DIR, "--fail-below", "0"], score.io)).toBe(0);
  });

  it("collapses other option errors from the argument parser to one line", async () => {
    const cap = createCaptureIO();
    expect(await runCli(["score", FIXTURE_DIR, "--max-files"], cap.io)).toBe(1);
    expect(cap.stderr).toHaveLength(1);
    expect(cap.stderr[0]).not.toContain("\n");
  });

  it("preserves every line of the parser error for a nonnumeric option", async () => {
    const cap = createCaptureIO();
    expect(await runCli(["blast", "--changed", "-x"], cap.io)).toBe(1);
    expect(cap.stderr.join("\n")).toBe(
      [
        "Error: Option '--changed' argument is ambiguous.",
        "Did you forget to specify the option argument for '--changed'?",
        "To specify an option argument starting with a dash use '--changed=-XYZ'.",
      ].join("\n"),
    );
  });
});
