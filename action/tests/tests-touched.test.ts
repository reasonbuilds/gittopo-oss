import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runMain } from "../src/main.js";

// The map marks files named *.test.ts as tests, as an analyzer that writes the mark does.
vi.mock("@gittopo/analyzer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@gittopo/analyzer")>();
  return {
    ...actual,
    analyzeRepositoryWithCoverage: async (
      ...args: Parameters<typeof actual.analyzeRepositoryWithCoverage>
    ) => {
      const result = await actual.analyzeRepositoryWithCoverage(...args);
      return {
        ...result,
        ir: {
          ...result.ir,
          nodes: result.ir.nodes.map((node) =>
            node.filePath?.endsWith(".test.ts") ? { ...node, testFile: true } : node,
          ),
        },
      };
    },
  };
});

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function file(name: string, text: string): string[] {
  return [`M 100644 inline project/${name}`, `data ${Buffer.byteLength(text)}`, text];
}

/**
 * The pull request edits lib/pay.ts, removes lib/old.ts and adds lib/total.ts, which a test in the
 * base already imports. So checks/old.test.ts is reached only in the base, and
 * checks/total.test.ts only in the pull request.
 */
async function pullRequest() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gittopo-tests-touched-"));
  dirs.push(tmp);
  const source = path.join(tmp, "source");
  execFileSync("git", ["init", "-q", source]);
  const imports = (from: string) =>
    `import { value } from "${from}";\nexport const checked = value() > 0;\n`;
  execFileSync("git", ["fast-import", "--quiet"], {
    cwd: source,
    input: [
      "commit refs/heads/base",
      "committer GitTopo <> 0 +0000",
      "data 4",
      "base",
      ...file("lib/pay.ts", "export const value = () => 1;\n"),
      ...file("lib/old.ts", "export const value = () => 2;\n"),
      ...file("checks/pay.test.ts", imports("../lib/pay")),
      ...file("checks/old.test.ts", imports("../lib/old")),
      ...file("checks/total.test.ts", imports("../lib/total")),
      "commit refs/heads/head",
      "committer GitTopo <> 1 +0000",
      "data 4",
      "head",
      "from refs/heads/base",
      ...file("lib/pay.ts", "export const value = () => 3;\n"),
      ...file("lib/total.ts", "export const value = () => 4;\n"),
      "D project/lib/old.ts",
      "done\n",
    ].join("\n"),
  });
  execFileSync("git", ["checkout", "-q", "head"], { cwd: source });
  const sha = (ref: string) =>
    execFileSync("git", ["rev-parse", ref], { cwd: source, encoding: "utf8" }).trim();
  const event = path.join(tmp, "event.json");
  await writeFile(
    event,
    JSON.stringify({ pull_request: { base: { sha: sha("base") }, head: { sha: sha("head") } } }),
  );
  return {
    INPUT_WORKING_DIRECTORY: path.join(source, "project"),
    INPUT_DRY_RUN: "true",
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: event,
    GITHUB_SHA: sha("head"),
  };
}

it("lists the tests the changed files reach and the tests that reached a removed file", async () => {
  const network = vi.fn();
  const result = await runMain(await pullRequest(), network);
  expect(network).not.toHaveBeenCalled();
  expect(result.outputs.testsTouched).toEqual({
    note: "3 test files are touched by this change.",
    files: ["checks/old.test.ts", "checks/pay.test.ts", "checks/total.test.ts"],
  });
  expect(result.stepSummary).toContain(
    [
      "- **Tests touched:** 3 test files are touched by this change.",
      "  - `checks/old.test.ts`",
      "  - `checks/pay.test.ts`",
      "  - `checks/total.test.ts`",
    ].join("\n"),
  );
});

it("gives only the count of tests touched when file names are hidden", async () => {
  const network = vi.fn();
  const result = await runMain({ ...(await pullRequest()), INPUT_REDACT: "true" }, network);
  expect(network).not.toHaveBeenCalled();
  expect(result.outputs.testsTouched).toEqual({
    note: "3 test files are touched by this change.",
  });
  expect(result.stepSummary).toContain(
    "- **Tests touched:** 3 test files are touched by this change.\n",
  );
  expect(result.stepSummary).not.toContain(".test.ts");
});

it("names a test that only the base map holds by its path", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gittopo-tests-touched-"));
  dirs.push(tmp);
  const source = path.join(tmp, "source");
  execFileSync("git", ["init", "-q", source]);
  execFileSync("git", ["fast-import", "--quiet"], {
    cwd: source,
    input: [
      "commit refs/heads/base",
      "committer GitTopo <> 0 +0000",
      "data 4",
      "base",
      ...file("b/gone.ts", "export const g = 1;\n"),
      ...file("b/user.ts", "import { g } from './gone';\nexport const u = g;\n"),
      ...file("b/zz.test.ts", "import { g } from './gone';\nexport const checked = g > 0;\n"),
      "commit refs/heads/head",
      "committer GitTopo <> 1 +0000",
      "data 4",
      "head",
      "from refs/heads/base",
      "D project/b/gone.ts",
      ...file("a/1.ts", "export const x = 1;\n"),
      ...file("a/2.ts", "export const y = 2;\n"),
      "done\n",
    ].join("\n"),
  });
  execFileSync("git", ["checkout", "-q", "head"], { cwd: source });
  const sha = (ref: string) =>
    execFileSync("git", ["rev-parse", ref], { cwd: source, encoding: "utf8" }).trim();
  const event = path.join(tmp, "event.json");
  await writeFile(
    event,
    JSON.stringify({ pull_request: { base: { sha: sha("base") }, head: { sha: sha("head") } } }),
  );
  const result = await runMain({
    INPUT_WORKING_DIRECTORY: path.join(source, "project"),
    INPUT_DRY_RUN: "true",
    INPUT_MAX_FILES: "3",
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: event,
    GITHUB_SHA: sha("head"),
  });
  expect(result.ir.nodes.some((node) => node.filePath === "b/zz.test.ts")).toBe(false);
  expect(result.outputs.testsTouched).toEqual({
    note: "1 test file is touched by this change.",
    files: ["b/zz.test.ts"],
  });
});
