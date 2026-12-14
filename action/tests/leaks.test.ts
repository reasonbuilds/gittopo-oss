import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { readActionOptionsFromEnv, renderActionStepSummary, runMain } from "../src/index.js";

const entry = path.resolve(import.meta.dirname, "../runtime/dist/index.mjs");
const dirs: string[] = [];
async function project() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "loom-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function run(dir: string, inputs: NodeJS.ProcessEnv) {
  const summary = path.join(dir, "summary.md");
  const output = spawnSync(process.execPath, [entry], {
    env: {
      PATH: process.env.PATH,
      INPUT_WORKING_DIRECTORY: dir,
      INPUT_DRY_RUN: "true",
      GITHUB_STEP_SUMMARY: summary,
      ...inputs,
    },
    encoding: "utf8",
  });
  return {
    exit: output.status,
    log: output.stdout + output.stderr,
    summary: await readFile(summary, "utf8").catch(() => ""),
  };
}

it.each(["ture", "on", "1", "   ", "yes", "TrUe"])(
  "rejects the invalid leak setting %j before analysis",
  async (value) => {
    const result = await run(await project(), { "INPUT_FAIL-ON-LEAKS": value });
    expect(result.exit).toBe(1);
    expect(result.log).toMatch(/fail-on-leaks.*true.*false/);
    expect(result.log).not.toContain("GitTopo sync:");
  },
);

it.each([
  ["true", true],
  ["True", true],
  ["TRUE", true],
  [" true ", true],
  ["false", false],
  ["False", false],
  ["FALSE", false],
  ["", false],
  [undefined, false],
] as const)("reads the leak setting %j as %s", (value, expected) => {
  expect(readActionOptionsFromEnv({ INPUT_FAIL_ON_LEAKS: value }).failOnLeaks).toBe(expected);
});

it.each([true, false])(
  "lists unused client imports in the summary and reports every pair only on failure (enabled=%s)",
  async (enabled) => {
    const dir = await project();
    await writeFile(
      path.join(dir, "spool.ts"),
      'import "server-only"; export const thread = () => "linen";',
    );
    const clients = Array.from({ length: 11 }, (_, i) => `loom-${i}.ts`);
    await Promise.all(
      clients.map((name) =>
        writeFile(
          path.join(dir, name),
          '"use client"; import { thread } from "./spool"; export const cloth = thread();',
        ),
      ),
    );
    const result = await run(dir, { INPUT_FAIL_ON_LEAKS: String(enabled) });
    expect(result.exit).toBe(enabled ? 1 : 0);
    expect(result.summary).toContain("### Client code imports server code");
    expect(result.summary.match(/<li>/g)).toHaveLength(10);
    expect(result.summary).toContain("Showing 10 of 11 connections. 1 pair is not shown.");
    expect(result.summary).toContain(
      enabled
        ? "See the step log for every pair."
        : "run the Action locally with `dry-run` and `fail-on-leaks` set to `true`",
    );
    expect(result.summary).toContain("even if no page uses that client file yet");
    expect(result.summary).toContain(
      "GitTopo reads the source and does not run the build, so it cannot tell whether a build keeps that server code out of the browser. To be safe, move the server code into a server route or Server Action and call it from the client.",
    );
    expect(result.summary).not.toMatch(/bundl|\bship|browser build/i);
    expect(result.summary).toContain(
      "https://github.com/reasonbuilds/gittopo-oss#zero-trust-github-action-0-bytes-of-source-code-uploaded",
    );
    for (const name of clients) {
      expect(result.log.includes(`${name} imports spool.ts`)).toBe(enabled);
    }
  },
);

it("shows a direct server service as a use, not a file import", async () => {
  const dir = await project();
  await writeFile(
    path.join(dir, "reed.ts"),
    '"use client"; import { Pool } from "pg"; export const ledger = new Pool();',
  );
  const result = await run(dir, { INPUT_FAIL_ON_LEAKS: "true" });
  expect(result.exit).toBe(1);
  expect(result.summary).toContain("FAILED (client code loads server code)");
  expect(result.summary).toContain("### Client code loads server code");
  expect(result.summary).toContain("<code>reed.ts</code> loads <code>PostgreSQL</code>");
  expect(result.log).toContain("reed.ts loads PostgreSQL");
  expect(result.log).toContain("Client code loads server code and fail-on-leaks is enabled.");
  expect(`${result.summary}\n${result.log}`).not.toMatch(
    /\buses\b[^\n]*PostgreSQL|uses server code/,
  );
});

it("names each way the client files reach server code in the heading and the failure", async () => {
  const dir = await project();
  await writeFile(
    path.join(dir, "spool.ts"),
    'import "server-only"; export const thread = () => "linen";',
  );
  await writeFile(
    path.join(dir, "loom.ts"),
    '"use client"; import { thread } from "./spool"; export const cloth = thread();',
  );
  await writeFile(
    path.join(dir, "reed.ts"),
    '"use client"; import { Pool } from "pg"; export const ledger = new Pool();',
  );
  const result = await run(dir, { INPUT_FAIL_ON_LEAKS: "true" });
  expect(result.exit).toBe(1);
  expect(result.summary).toContain("FAILED (client code imports or loads server code)");
  expect(result.summary).toContain("### Client code imports or loads server code");
  expect(result.summary).toContain("<code>loom.ts</code> imports <code>spool.ts</code>");
  expect(result.summary).toContain("<code>reed.ts</code> loads <code>PostgreSQL</code>");
  expect(result.log).toContain(
    "Client code imports or loads server code and fail-on-leaks is enabled.",
  );
});

it("lists a client file that uses a database table as a use", async () => {
  const dir = await project();
  const { mkdir } = await import("node:fs/promises");
  await mkdir(path.join(dir, "prisma"));
  await writeFile(path.join(dir, "prisma/schema.prisma"), "model User {\n  id Int @id\n}\n");
  await writeFile(
    path.join(dir, "reed.ts"),
    '"use client"; export const list = (db: any) => db.user.findMany();',
  );
  await writeFile(
    path.join(dir, "store.ts"),
    'import { PrismaClient } from "@prisma/client"; export const prisma = new PrismaClient();',
  );
  await writeFile(
    path.join(dir, "users.ts"),
    'import { prisma } from "./store"; import { list } from "./reed"; export const users = () => list(prisma);',
  );
  const result = await run(dir, { INPUT_FAIL_ON_LEAKS: "true" });
  expect(result.exit).toBe(1);
  expect(result.summary).toContain("FAILED (client code uses server code)");
  expect(result.summary).toContain("### Client code uses server code");
  expect(result.summary).toContain("<code>reed.ts</code> uses <code>prisma/schema.prisma</code>");
  expect(result.log).toContain("Client code uses server code and fail-on-leaks is enabled.");
});

it("logs redacted pairs and explains how to see the paths locally", async () => {
  const dir = await project();
  await writeFile(
    path.join(dir, "spool.ts"),
    'import "server-only"; export const thread = () => "linen";',
  );
  await writeFile(
    path.join(dir, "loom.ts"),
    '"use client"; import { thread } from "./spool"; export const cloth = thread();',
  );
  const result = await run(dir, { INPUT_FAIL_ON_LEAKS: "true", INPUT_REDACT: "true" });
  expect(result.exit).toBe(1);
  expect(result.log + result.summary).not.toMatch(/loom\.ts|spool\.ts|thread/);
  expect(result.summary).toContain(
    "GitTopo reads the source and does not run the build, so it cannot tell whether a build keeps that server code out of the browser.",
  );
  const pair = result.summary.match(
    /<code>(redacted\/[^<]*)<\/code> imports <code>(redacted\/[^<]*)<\/code>/,
  );
  expect(pair).not.toBeNull();
  expect(result.log).toContain(`${pair?.[1]} imports ${pair?.[2]}`);
  expect(result.summary).toContain(
    "To see the real file names, run the Action locally with `dry-run` set to `true` and `redact` set to `false`.",
  );
});

it("keeps a story file out of the leak list even when its name is hidden", async () => {
  const dir = await project();
  await writeFile(
    path.join(dir, "spool.ts"),
    'import "server-only"; export const thread = () => "linen";',
  );
  await writeFile(
    path.join(dir, "loom.stories.ts"),
    '"use client"; import { thread } from "./spool"; export const cloth = thread();',
  );
  const result = await run(dir, { INPUT_FAIL_ON_LEAKS: "true", INPUT_REDACT: "true" });
  expect(result.exit).toBe(0);
  expect(result.summary).toContain("No confirmed uses of server code in client code.");
});

it("shows quotes, tabs and newlines in file names without splitting the pair", async () => {
  const irResult = await runMain({
    INPUT_WORKING_DIRECTORY: await project(),
    INPUT_DRY_RUN: "true",
  });
  const summary = renderActionStepSummary({
    ...irResult,
    failedCycleGate: false,
    failedLeakGate: true,
    leaks: [{ source: 'loom"\t&.tsx', target: "spool\npin.ts", imports: true }],
  });
  expect(summary).toContain(
    '<li><code>loom\\"\\t&amp;.tsx</code> imports <code>spool\\npin.ts</code></li>',
  );
});

it.each([true, false])(
  "says files left out by the file limit were not checked for server code (enabled=%s)",
  async (enabled) => {
    const dir = await project();
    await writeFile(
      path.join(dir, "loom.ts"),
      '"use client"; import { thread } from "./spool"; export const cloth = thread();',
    );
    await writeFile(
      path.join(dir, "spool.ts"),
      'import "server-only"; export const thread = () => "linen";',
    );
    const result = await run(dir, { INPUT_FAIL_ON_LEAKS: String(enabled), INPUT_MAX_FILES: "1" });
    const note =
      "The file limit left code files out, so they were not checked for client code that uses server code. This result covers only the files that were read.";
    expect(result.exit).toBe(0);
    expect(result.summary).toContain("No confirmed uses of server code in client code.");
    expect(result.summary.includes(note)).toBe(enabled);
    expect(result.log.includes(`::warning::${note}`)).toBe(enabled);
  },
);

it("names in the Action guide each kind of pair the step summary lists, and no other", async () => {
  const dir = await project();
  const { mkdir } = await import("node:fs/promises");
  await mkdir(path.join(dir, "prisma"));
  await writeFile(path.join(dir, "prisma/schema.prisma"), "model User {\n  id Int @id\n}\n");
  await writeFile(
    path.join(dir, "spool.ts"),
    'import "server-only"; export const thread = () => "linen";',
  );
  await writeFile(
    path.join(dir, "loom.ts"),
    '"use client"; import { thread } from "./spool"; export const cloth = thread();',
  );
  await writeFile(
    path.join(dir, "wire.ts"),
    '"use client"; import { Pool } from "pg"; export const ledger = new Pool();',
  );
  await writeFile(
    path.join(dir, "reed.ts"),
    '"use client"; export const list = (db: any) => db.user.findMany();',
  );
  await writeFile(
    path.join(dir, "store.ts"),
    'import { PrismaClient } from "@prisma/client"; export const prisma = new PrismaClient();',
  );
  await writeFile(
    path.join(dir, "users.ts"),
    'import { prisma } from "./store"; import { list } from "./reed"; export const users = () => list(prisma);',
  );
  const result = await run(dir, { INPUT_FAIL_ON_LEAKS: "true" });
  expect(result.exit).toBe(1);
  const pairs = new Map(
    [...result.summary.matchAll(/<li><code>([^<]+)<\/code> (\S+) <code>/g)].map((m) => [
      m[1],
      m[2],
    ]),
  );
  expect([...pairs.keys()].sort()).toEqual(["loom.ts", "reed.ts", "wire.ts"]);
  const printed = [...new Set(pairs.values())].sort();

  const guide = await readFile(path.resolve(import.meta.dirname, "../README.md"), "utf8");
  const sentence = guide.match(/The step summary lists where client code ([^.]+)\./)?.[1] ?? "";
  const named = sentence
    .split(/, or |, | or /)
    .map((clause) => clause.split(" ")[0])
    .sort();
  expect(named).toEqual(printed);
});

it("documents the leak check by what the source shows, never by what a build does", async () => {
  const root = path.resolve(import.meta.dirname, "../..");
  const read = (file: string) => readFile(path.join(root, file), "utf8");
  for (const file of ["action/README.md", "README.md", "action/action.yml"]) {
    expect(await read(file)).not.toMatch(
      /browser bundle|built code|does not run in the browser|confirmed use|GitTopo confirms|server service/,
    );
  }
});
