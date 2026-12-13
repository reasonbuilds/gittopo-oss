import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
    expect(result.summary).toContain("Move the server code into a server route or Server Action");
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
  expect(result.summary).toContain("### Client code uses server code");
  expect(result.summary).toContain("<code>reed.ts</code> uses <code>PostgreSQL</code>");
  expect(result.log).toContain("reed.ts uses PostgreSQL");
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
  expect(result.log + result.summary).not.toMatch(/loom\.ts|spool\.ts/);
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

it("marks a possible leak in the list, says once why it cannot be confirmed, and names no file in that note", async () => {
  const irResult = await runMain({
    INPUT_WORKING_DIRECTORY: await project(),
    INPUT_DRY_RUN: "true",
  });
  const summary = renderActionStepSummary({
    ...irResult,
    failedCycleGate: false,
    failedLeakGate: true,
    leaks: [
      {
        source: "a1.tsx",
        target: "b2.ts",
        imports: true,
        possibleBecause: "names_reach_no_server_call",
      },
      {
        source: "c3.tsx",
        target: "b2.ts",
        imports: true,
        possibleBecause: "names_reach_no_server_call",
        importedNames: ["fmt", "<x>"],
        serverClients: ["Upstash Redis"],
      },
      { source: "d4.tsx", target: "e5.js", imports: true, possibleBecause: "build_loader" },
      { source: "f6.tsx", target: "g7.ts", imports: true },
    ],
  });
  expect(summary).toContain(
    "<li><code>a1.tsx</code> imports <code>b2.ts</code> (possible leak: the imported names reach no server call)</li>",
  );
  expect(summary).toContain(
    "<li><code>c3.tsx</code> imports <code>b2.ts</code> (possible leak: it imports only <code>fmt</code>, <code>&lt;x&gt;</code>, which reach only built-in values and code in this repository, none of which uses <code>Upstash Redis</code>)</li>",
  );
  expect(summary).toContain(
    "<li><code>d4.tsx</code> imports <code>e5.js</code> (possible leak: the app's build config sets a loader for this file)</li>",
  );
  expect(summary).toContain("<li><code>f6.tsx</code> imports <code>g7.ts</code></li>");
  const notes = summary.split("\n").filter((line) => line.startsWith("For a possible leak"));
  expect(notes).toHaveLength(2);
  for (const note of notes) {
    expect(note).toContain("A possible leak still counts.");
    expect(note).not.toMatch(/a1|b2|c3|d4|e5|f6|g7/);
  }
  expect(summary).toContain("With `fail-on-leaks` on, this fails the step");
  const plain = renderActionStepSummary({
    ...irResult,
    failedCycleGate: false,
    failedLeakGate: true,
    leaks: [{ source: "f6.tsx", target: "g7.ts", imports: true }],
  });
  expect(plain).not.toContain("possible");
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

it.each([false, true])(
  "fails the leak gate on a possible leak as on any leak, naming the imported names only when names are shown (redact %s)",
  async (redact) => {
    const dir = await project();
    const files: Record<string, string> = {
      "package.json": JSON.stringify({
        name: "app",
        private: true,
        dependencies: { next: "16.0.0", "@upstash/redis": "1.41.0" },
      }),
      "next.config.mjs": "export default {};\n",
      "app/c/client.tsx":
        '"use client";\nimport { fmt } from "../../lib/t";\nexport function C() {\n  return <p>{fmt()}</p>;\n}\n',
      "lib/t.ts":
        'import { Redis } from "@upstash/redis";\nexport function fmt() {\n  return "x";\n}\nexport async function store(id: string) {\n  await Redis.fromEnv().set(id, 1);\n}\n',
    };
    for (const [rel, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await writeFile(path.join(dir, rel), text);
    }
    const result = await run(dir, { "INPUT_FAIL-ON-LEAKS": "true", INPUT_REDACT: String(redact) });
    expect(result.exit).toBe(1);
    expect(result.log).toContain("Client code uses server code and fail-on-leaks is enabled.");
    if (redact) {
      expect(result.summary).toContain("(possible leak: the imported names reach no server call)");
      expect(result.summary).not.toContain("fmt");
    } else {
      expect(result.summary).toContain(
        "<li><code>app/c/client.tsx</code> imports <code>lib/t.ts</code> (possible leak: it imports only <code>fmt</code>, which reaches only built-in values and code in this repository, none of which uses <code>Upstash Redis</code>)</li>",
      );
    }
  },
);
