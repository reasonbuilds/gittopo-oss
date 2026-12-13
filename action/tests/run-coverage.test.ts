import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { runMain, runZeroTrustAction } from "../src/index.js";

const entry = path.resolve(import.meta.dirname, "../runtime/dist/index.mjs");
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const NOTICES = [
  "Folders not read (listed in .gitignore, or tool folders such as node_modules): 1.",
  "  Folders not read because .gitignore lists them: generated",
  "Code files with a syntax error, read only in part: 1.",
  "Outside packages that match no known service and get no link: 1.",
];

const FILES: Record<string, string> = {
  ".gitignore": "generated/\n",
  "generated/client.ts": "export const client = 1;\n",
  "lib/billing.ts":
    "import { request } from 'lettuce-http';\nexport const bill = () => request();\n",
  "lib/broken.ts": "export const broken = ;\n",
  "app/page.tsx": "import { bill } from '../lib/billing';\nexport default () => bill();\n",
};

async function repo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-action-coverage-"));
  dirs.push(dir);
  for (const [file, content] of Object.entries(FILES)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), content);
  }
  return dir;
}

it("puts the counts of the run in the result and the step summary", async () => {
  const outFile = path.join(await repo(), "out", "map.json");
  const result = await runZeroTrustAction({
    workingDirectory: await repo(),
    owner: "acme",
    name: "lettuce",
    commitSha: "abcdef1234567890",
    dryRun: true,
    outFile,
  });
  const written = JSON.parse(await readFile(outFile, "utf8"));
  expect(written.stats).toMatchObject({
    skippedFolders: 1,
    unparsedFiles: 1,
    unmatchedPackages: 1,
  });
  expect(Object.keys(written.stats)).toHaveLength(7);
  expect(JSON.stringify(written)).not.toContain("lettuce-http");
  expect(result.coverageNotices).toEqual(NOTICES);
  for (const notice of NOTICES) expect(result.stepSummary).toContain(`- ${notice}`);
  expect(result.warnings.join("\n")).not.toContain("not read");
});

it("adds the counts of the pull request base when the base is analyzed for deleted files", async () => {
  const dir = await repo();
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd: dir,
      encoding: "utf8",
    }).trim();
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  git("rm", "-q", "lib/broken.ts");
  git("commit", "-qm", "head");
  const head = git("rev-parse", "HEAD");
  const event = path.join(dir, "..", `${path.basename(dir)}-event.json`);
  dirs.push(event);
  await writeFile(
    event,
    JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: head } } }),
  );
  const result = await runMain({
    INPUT_WORKING_DIRECTORY: dir,
    INPUT_DRY_RUN: "true",
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: event,
    GITHUB_REPOSITORY: "acme/lettuce",
    GITHUB_SHA: head,
  });
  expect(result.coverageNotices).toEqual([
    NOTICES[0],
    NOTICES[1],
    NOTICES[3],
    `Pull request base: ${NOTICES[2]}`,
    `Pull request base: ${NOTICES[3]}`,
  ]);
});

it("prints the counts in the log of the built Action", async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [entry], {
    env: {
      PATH: process.env.PATH ?? "",
      INPUT_WORKING_DIRECTORY: await repo(),
      INPUT_DRY_RUN: "true",
      GITHUB_REPOSITORY: "acme/lettuce",
      GITHUB_SHA: "abcdef1234567890",
    },
  });
  const lines = stdout.trim().split("\n");
  expect(lines[0]).toMatch(/^GitTopo sync: /);
  expect(lines.slice(1)).toEqual(NOTICES);
});
