import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseGraphIR } from "@gittopo/graph-ir";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { type CliIO, runCli } from "../src/index.js";

const ANALYZE_META = ["--owner", "acme", "--name", "lettuce", "--sha", "abcdef1234"];

const SOURCES: Record<string, string> = {
  ".gitignore": "generated/\nnotes.ts\n",
  "generated/client.ts": "export const client = 1;\n",
  "notes.ts": "export const notes = 1;\n",
  "build/out.js": "export const out = 1;\n",
  "logo.svg": "<svg />\n",
  "tsconfig.json": "{ not json",
  "src/main.ts": [
    "import { request } from 'lettuce-http';",
    "import { helper } from './helper';",
    "export const main = () => request(helper());",
    "",
  ].join("\n"),
  "src/helper.ts": "export const helper = () => 1;\n",
  "src/broken.ts": "export const broken = ;\n",
};

const NOTICES = [
  "Folders not read (listed in .gitignore, or tool folders such as node_modules): 2.",
  "  Folders not read because .gitignore lists them: generated",
  "Files not read because .gitignore lists them: 1.",
  "Files not read because they are not TypeScript, JavaScript, SQL or Prisma files: 1.",
  "Code files with a syntax error, read only in part: 1.",
  "tsconfig.json files that could not be read (imports there were found by plain file lookup, without path aliases): 1.",
  "Outside packages that match no known service and get no link: 1.",
];

const NAMES = [
  "  Code files with a syntax error: src/broken.ts",
  "  tsconfig.json files that could not be read: tsconfig.json",
  "  Outside packages with no known service: lettuce-http",
];

const tempDirs: string[] = [];
let repo: string;

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-cli-coverage-"));
  tempDirs.push(dir);
  return dir;
}

function capture(): { io: CliIO; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: { stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line) },
    stdout,
    stderr,
  };
}

beforeAll(async () => {
  repo = await mkdtemp(path.join(os.tmpdir(), "gittopo-cli-coverage-repo-"));
  for (const [file, content] of Object.entries(SOURCES)) {
    await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    await writeFile(path.join(repo, file), content);
  }
  return () => rm(repo, { recursive: true, force: true });
});

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("what a run did not read, in every command", () => {
  it("`analyze` prints the counts and the names in a dry run and when writing a map", async () => {
    const dry = capture();
    expect(await runCli(["analyze", repo, ...ANALYZE_META, "--dry-run"], dry.io)).toBe(0);
    expect(dry.stdout).toEqual(expect.arrayContaining([...NOTICES, ...NAMES]));

    const outFile = path.join(await makeTempDir(), "graph.json");
    const written = capture();
    expect(await runCli(["analyze", repo, ...ANALYZE_META, "--out", outFile], written.io)).toBe(0);
    expect(written.stdout.slice(-NOTICES.length - NAMES.length)).toEqual([...NOTICES, ...NAMES]);
    const map = parseGraphIR(JSON.parse(await readFile(outFile, "utf8")));
    expect(Object.keys(map.stats).sort()).toEqual([
      "ignoredFiles",
      "otherTypeFiles",
      "skippedFolders",
      "totalEdges",
      "totalFiles",
      "totalNodes",
      "truncated",
      "unmatchedPackages",
      "unparsedFiles",
      "unreadableTsconfigs",
    ]);
    expect(map.nodes.map((node) => node.filePath).filter(Boolean)).toEqual([
      "src/broken.ts",
      "src/helper.ts",
      "src/main.ts",
    ]);
  });

  it("`analyze --out -` keeps the map alone on stdout and puts the counts on stderr", async () => {
    const cap = capture();
    expect(await runCli(["analyze", repo, ...ANALYZE_META, "--out", "-"], cap.io)).toBe(0);
    expect(() => parseGraphIR(JSON.parse(cap.stdout.join("\n")))).not.toThrow();
    expect(cap.stderr).toEqual([...NOTICES, ...NAMES]);
  });

  it("`check` and `score` print the counts in text mode and add them to JSON", async () => {
    for (const command of ["check", "score"]) {
      const text = capture();
      expect(await runCli([command, repo], text.io)).toBe(0);
      expect(text.stdout).toEqual(expect.arrayContaining(NOTICES));

      const json = capture();
      expect(await runCli([command, repo, "--json"], json.io)).toBe(0);
      const parsed = JSON.parse(json.stdout.join("\n")) as {
        coverageNotices: string[];
        coverage: { unmatchedPackages: string[]; unparsedFiles: string[] };
      };
      expect(parsed.coverageNotices).toEqual(NOTICES);
      expect(parsed.coverage.unmatchedPackages).toEqual(["lettuce-http"]);
      expect(parsed.coverage.unparsedFiles).toEqual(["src/broken.ts"]);
      expect(json.stderr).toEqual(NOTICES);
    }
  });

  it("`context` keeps the markdown clean and prints the counts beside it", async () => {
    const toStdout = capture();
    expect(await runCli(["context", repo], toStdout.io)).toBe(0);
    expect(toStdout.stdout.join("\n")).not.toContain("Folders not read");
    expect(toStdout.stderr).toEqual(NOTICES);

    const outFile = path.join(await makeTempDir(), "CLAUDE.md");
    const toFile = capture();
    expect(await runCli(["context", repo, "--out", outFile], toFile.io)).toBe(0);
    expect(toFile.stdout).toEqual(expect.arrayContaining(NOTICES));
    expect(await readFile(outFile, "utf8")).not.toContain("Folders not read");
  });

  it("`analyze` records the counts in the map, and `blast` prints them from the saved map", async () => {
    const dir = await makeTempDir();
    const outFile = path.join(dir, "graph.json");
    expect(await runCli(["analyze", repo, ...ANALYZE_META, "--out", outFile], capture().io)).toBe(
      0,
    );
    const map = JSON.parse(await readFile(outFile, "utf8"));
    expect(map.stats).toMatchObject({
      skippedFolders: 2,
      ignoredFiles: 1,
      otherTypeFiles: 1,
      unparsedFiles: 1,
      unreadableTsconfigs: 1,
      unmatchedPackages: 1,
    });
    expect(map.stats).not.toHaveProperty("skippedLinks");
    expect(map.stats).not.toHaveProperty("stoppedChains");
    expect(JSON.stringify(map)).not.toContain("lettuce-http");

    const savedNotices = NOTICES.filter((line) => !line.startsWith("  "));
    const text = capture();
    expect(await runCli(["blast", outFile, "--changed", "src/helper.ts"], text.io)).toBe(0);
    expect(text.stdout.slice(-savedNotices.length)).toEqual(savedNotices);
    expect(text.stdout.join("\n")).not.toContain("generated");
    const json = capture();
    expect(await runCli(["blast", outFile, "--changed", "src/helper.ts", "--json"], json.io)).toBe(
      0,
    );
    expect(JSON.parse(json.stdout.join("\n")).coverageNotices).toEqual(savedNotices);

    const older = path.join(dir, "older.json");
    const { totalFiles, totalNodes, totalEdges, truncated } = map.stats;
    await writeFile(
      older,
      JSON.stringify({ ...map, stats: { totalFiles, totalNodes, totalEdges, truncated } }),
    );
    const without = capture();
    expect(await runCli(["blast", older, "--changed", "src/helper.ts"], without.io)).toBe(0);
    expect(without.stdout.join("\n")).toContain(
      "This map does not record what the run skipped or could not read.",
    );
  });

  it("names a folder the repository's ignore file skips, and hides that name when redacting", async () => {
    const dir = await makeTempDir();
    await writeFile(path.join(dir, ".gitignore"), "private-src/\n");
    await mkdir(path.join(dir, "private-src"), { recursive: true });
    await writeFile(path.join(dir, "private-src", "money.ts"), "export const money = 1;\n");
    await writeFile(path.join(dir, "main.ts"), "export const main = 1;\n");
    const shown = capture();
    expect(await runCli(["check", dir], shown.io)).toBe(0);
    const shownText = shown.stdout.join("\n");
    expect(shownText).toContain("Folders not read");
    expect(shownText).toContain("private-src");
    const hidden = capture();
    expect(
      await runCli(["analyze", dir, ...ANALYZE_META, "--redact", "--dry-run"], hidden.io),
    ).toBe(0);
    expect(hidden.stdout.join("\n")).toContain("Folders not read");
    expect(hidden.stdout.join("\n")).not.toContain("private-src");
  });

  it("names a folder the command cannot list, and finishes the check", async () => {
    const dir = await makeTempDir();
    await mkdir(path.join(dir, "locked"), { recursive: true });
    await writeFile(path.join(dir, "locked", "hidden.ts"), "export const hidden = 1;\n");
    await writeFile(path.join(dir, "main.ts"), "export const main = 1;\n");
    await chmod(path.join(dir, "locked"), 0o000);
    try {
      await expect(readFile(path.join(dir, "locked", "hidden.ts"))).rejects.toMatchObject({
        code: "EACCES",
      });
      const cap = capture();
      expect(await runCli(["check", dir], cap.io)).toBe(0);
      const text = [...cap.stdout, ...cap.stderr].join("\n");
      expect(text).toContain("Folders that could not be listed: 1.");
      expect(text).toContain("locked");
      expect(text).not.toMatch(/EACCES|scandir|at async|node:internal/);
      expect(text).not.toContain("hidden.ts");
    } finally {
      await chmod(path.join(dir, "locked"), 0o755);
    }
  });

  it("stops when .gitignore cannot be opened, and does not read the folder it names", async () => {
    const dir = await makeTempDir();
    await mkdir(path.join(dir, "lib"), { recursive: true });
    await writeFile(path.join(dir, ".gitignore"), "lib/\n");
    await writeFile(path.join(dir, "lib", "hidden.ts"), "export const hidden = 1;\n");
    await writeFile(path.join(dir, "main.ts"), "export const main = 1;\n");
    await chmod(path.join(dir, ".gitignore"), 0o000);
    try {
      await expect(readFile(path.join(dir, ".gitignore"))).rejects.toMatchObject({
        code: "EACCES",
      });
      const cap = capture();
      expect(await runCli(["check", dir], cap.io)).toBe(1);
      const text = [...cap.stdout, ...cap.stderr].join("\n");
      expect(text).toContain("Cannot read .gitignore");
      expect(text).toContain("wrote no map");
      expect(text).not.toContain("hidden.ts");
      expect(text).not.toMatch(/EACCES|at async|node:internal/);
    } finally {
      await chmod(path.join(dir, ".gitignore"), 0o644);
    }
  });

  it("names a package.json the command cannot open", async () => {
    const dir = await makeTempDir();
    await writeFile(path.join(dir, "package.json"), '{ "name": "secret-kit" }\n');
    await writeFile(path.join(dir, "main.ts"), "export const main = 1;\n");
    await chmod(path.join(dir, "package.json"), 0o000);
    try {
      await expect(readFile(path.join(dir, "package.json"))).rejects.toMatchObject({
        code: "EACCES",
      });
      const cap = capture();
      expect(await runCli(["check", dir], cap.io)).toBe(0);
      const text = [...cap.stdout, ...cap.stderr].join("\n");
      expect(text).toContain("package.json files that could not be read: 1.");
      expect(text).toContain("package.json");
      expect(text).not.toMatch(/EACCES|at async|node:internal/);
    } finally {
      await chmod(path.join(dir, "package.json"), 0o644);
    }
  });

  it("names a source file the command cannot read, and finishes the check", async () => {
    const dir = await makeTempDir();
    await mkdir(path.join(dir, "src"), { recursive: true });
    await writeFile(path.join(dir, "src", "main.ts"), "export const main = 1;\n");
    const secret = path.join(dir, "src", "secret.ts");
    await writeFile(secret, "export const secret = 1;\n");
    await chmod(secret, 0o000);
    let blocked = false;
    try {
      await readFile(secret);
    } catch (err) {
      blocked = (err as NodeJS.ErrnoException).code === "EACCES";
    }
    try {
      expect(blocked).toBe(true);
      const cap = capture();
      expect(await runCli(["check", dir], cap.io)).toBe(0);
      const text = [...cap.stdout, ...cap.stderr].join("\n");
      expect(text).toContain("Files that could not be read: 1.");
      expect(text).toContain("src/secret.ts");
      expect(text).not.toMatch(/EACCES|at async|node:internal/);
    } finally {
      await chmod(secret, 0o644);
    }
  });

  it("prints no count line when a run read everything", async () => {
    const dir = await makeTempDir();
    await writeFile(path.join(dir, "a.ts"), "export const a = 1;\n");
    const cap = capture();
    expect(await runCli(["check", dir], cap.io)).toBe(0);
    expect(cap.stdout.join("\n")).not.toMatch(/not read|syntax error|no known service/);
    expect(cap.stderr).toEqual([]);
  });
});
