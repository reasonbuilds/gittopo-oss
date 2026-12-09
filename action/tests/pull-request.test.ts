import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { runMain } from "../src/main.js";

const entry = path.resolve(import.meta.dirname, "../runtime/dist/index.mjs");
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function history(
  caller: boolean,
  shallow?: "head" | "both",
  change:
    | "deletion"
    | "mixed"
    | "docs"
    | "sql"
    | "newPayment"
    | "removeLikelyQuery"
    | "removeTypes" = "deletion",
  sha256 = false,
) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gittopo-pr-risk-"));
  dirs.push(tmp);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const source = path.join(tmp, "source");
  git(tmp, "init", "-q", ...(sha256 ? ["--object-format=sha256"] : []), source);
  const module = "export const value = true;\n";
  const feature =
    change === "removeLikelyQuery"
      ? 'import {PrismaClient} from "@prisma/client"; const db = globalThis.cached ?? new PrismaClient(); export const value = () => db.parcel.findMany();\n'
      : change === "removeTypes"
        ? "export interface Feature { on: boolean }\n"
        : module;
  const schema = "model Parcel {\n id Int @id\n}\n";
  const otherPage = 'import { value } from "../../lib/solo";\nexport default () => value;\n';
  const page = !caller
    ? "export default () => null;\n"
    : change === "removeTypes"
      ? 'import type { Feature } from "../lib/feature";\nexport default (f?: Feature) => f;\n'
      : 'import { value } from "../lib/feature";\nexport default () => value;\n';
  execFileSync("git", ["fast-import", "--quiet"], {
    cwd: source,
    input: [
      "commit refs/heads/base",
      "committer GitTopo <> 0 +0000",
      "data 4",
      "base",
      "M 100644 inline project/lib/feature.ts",
      `data ${feature.length}`,
      feature,
      ...(change === "removeLikelyQuery"
        ? ["M 100644 inline project/schema.prisma", `data ${schema.length}`, schema]
        : []),
      "M 100644 inline project/empty.sql",
      "data 0",
      "",
      "M 100644 inline project/app/page.tsx",
      `data ${page.length}`,
      page,
      "M 100644 inline project/lib/solo.ts",
      `data ${module.length}`,
      module,
      "M 100644 inline project/app/other/page.tsx",
      `data ${otherPage.length}`,
      otherPage,
      "commit refs/heads/head",
      "committer GitTopo <> 1 +0000",
      "data 4",
      "head",
      "from refs/heads/base",
      ...(change === "docs"
        ? ["M 100644 inline project/guide.md", "data 4", "docs"]
        : ["D project/empty.sql"]),
      ...(["deletion", "mixed", "newPayment", "removeLikelyQuery", "removeTypes"].includes(change)
        ? ["D project/lib/feature.ts"]
        : []),
      ...(change === "newPayment"
        ? ["M 100644 inline project/lib/billing.ts", `data ${module.length}`, module]
        : []),
      ...(change === "mixed"
        ? ["M 100644 inline project/lib/solo.ts", "data 27", "export const value = false;"]
        : []),
      "done\n",
    ].join("\n"),
  });
  git(source, "checkout", "-q", "head");
  const base = git(source, "rev-parse", "base");
  const head = git(source, "rev-parse", "head");
  const event = path.join(tmp, "event.json");
  await writeFile(
    event,
    JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: head } } }),
  );
  const checkout = shallow ? path.join(tmp, "shallow") : source;
  if (shallow) {
    git(tmp, "clone", "-q", "--depth=1", "--branch=head", pathToFileURL(source).href, checkout);
    if (shallow === "both") git(checkout, "fetch", "-q", "--depth=1", "origin", "base");
  }
  return {
    INPUT_WORKING_DIRECTORY: path.join(checkout, "project"),
    INPUT_DRY_RUN: "true",
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: event,
    GITHUB_SHA: head,
  };
}

it("keeps the likely query note when a removed file supplies the pull request risk", async () => {
  const result = await runMain(await history(false, undefined, "removeLikelyQuery"));
  expect(result.outputs.riskLevel).toBe("high");
  expect(result.ir.edges.some((e) => e.kind === "db_query")).toBe(false);
  expect(result.stepSummary).toMatch(
    /high risk level depends on a likely database query that is not proven/i,
  );
});

it("names the former users of a removed file of types as a build-time impact, at low risk", async () => {
  const result = await runMain(await history(true, undefined, "removeTypes"));
  expect(result.outputs.riskLevel).toBe("low");
  expect(result.stepSummary).toContain(
    "- Pull request base: 1 file depends on the change only through imports of types. This is a build-time impact. The change can break their build, but it does not change what runs, so it does not raise the risk level.",
  );
});

it.each([true, false])(
  "scores a deleted file against its former users (page caller=%s)",
  async (caller) => {
    const result = await runMain(await history(caller));
    expect(result.outputs.riskLevel).toBe(caller ? "medium" : "low");
    expect(result.ir.nodes.some((node) => node.filePath === "lib/feature.ts")).toBe(false);
    expect(result.stepSummary).toContain('"empty.sql": not in the map, not scored');
  },
);

it.each(["head", "both"] as const)(
  "reports unknown risk without a common ancestor (%s)",
  async (depth) => {
    const fetch = vi.fn();
    const result = await runMain(await history(true, depth), fetch);
    expect(fetch).not.toHaveBeenCalled();
    expect(result.outputs.riskLevel).toBe("unknown");
    expect(result.warnings?.join(" ")).toContain("fetch-depth: 0");
    expect(result.stepSummary).toContain("fetch-depth: 0");
    if (depth === "both") expect(result.stepSummary).toContain("lib/feature.ts");
    else expect(result.stepSummary).toContain("cannot list");
  },
);

it("refuses the base-branch pull_request_target event", async () => {
  const env = await history(true);
  await expectLocalOnly(
    { ...env, GITHUB_EVENT_NAME: "pull_request_target" },
    "pull_request_target",
  );
});

async function expectLocalOnly(
  env: NodeJS.ProcessEnv & { GITHUB_EVENT_PATH: string },
  reason: string,
) {
  const output = path.join(path.dirname(env.GITHUB_EVENT_PATH), "step-output");
  const network = vi.fn();
  const result = await runMain(
    {
      ...env,
      INPUT_DRY_RUN: "false",
      GITHUB_OUTPUT: output,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "local-request",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://identity.example/test",
    },
    network,
  );
  expect(result.ok).toBe(true);
  expect(network).not.toHaveBeenCalled();
  expect(result.uploaded).toBe(false);
  expect(result.outputs.nodeCount).toBeGreaterThan(0);
  expect(await readFile(output, "utf8")).toBe(
    `node-count=${result.ir.stats.totalNodes}\nedge-count=${result.ir.stats.totalEdges}\ncycle-count=${result.cycles.cycles.length}\nrisk-level=unknown\n`,
  );
  expect(result.stepSummary).toContain(reason);
  expect(result.stepSummary).not.toContain("Upload failed");
  expect(result.warnings.join(" ")).toContain(reason);
  return result;
}

it("keeps the local counts without contacting either server for an unrelated checkout", async () => {
  const env = await history(true);
  execFileSync("git", ["checkout", "--quiet", "base"], { cwd: env.INPUT_WORKING_DIRECTORY });
  await expectLocalOnly(env, "test merge");
});

it("does not upload a shallow base checkout even when its commit matches the event ID", async () => {
  const env = await history(true, "both");
  const { pull_request: pr } = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, "utf8"));
  execFileSync("git", ["checkout", "--quiet", "--detach", pr.base.sha], {
    cwd: env.INPUT_WORKING_DIRECTORY,
  });
  await expectLocalOnly({ ...env, GITHUB_SHA: pr.base.sha }, "test merge");
});

it("uses the head-side payment risk even when an uncalled file is deleted", async () => {
  const result = await runMain(await history(false, undefined, "newPayment"));
  expect(result.outputs.riskLevel).toBe("high");
});

it("scores the PR head locally without uploading it under a different event commit", async () => {
  const env = await history(true);
  const { pull_request: pr } = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, "utf8"));
  const network = vi.fn();
  const result = await runMain(
    { ...env, GITHUB_SHA: pr.base.sha, INPUT_DRY_RUN: "false" },
    network,
  );
  expect(result.outputs.riskLevel).toBe("medium");
  expect(result.uploaded).toBe(false);
  expect(result.ok).toBe(true);
  expect(network).not.toHaveBeenCalled();
  expect(result.warnings.join(" ")).toContain("event commit");
});

it.each(["docs", "sql"] as const)(
  "reports unknown for a %s-only change that matches no map nodes",
  async (change) => {
    const result = await runMain(await history(false, undefined, change));
    expect(result.outputs.riskLevel).toBe("unknown");
    expect(result.warnings.join(" ")).toContain("matched");
  },
);

it("scores the combined former impact of a deletion and a modification", async () => {
  const result = await runMain(await history(true, undefined, "mixed"));
  expect(result.outputs.riskLevel).toBe("high");
});

it.each([7, 64])("resolves a %d-character event commit ID", async (length) => {
  const env = await history(true, undefined, "deletion", length === 64);
  const file = env.GITHUB_EVENT_PATH;
  const event = JSON.parse(await readFile(file, "utf8"));
  for (const ref of ["base", "head"])
    event.pull_request[ref].sha = event.pull_request[ref].sha.slice(0, length);
  await writeFile(file, JSON.stringify(event));
  expect((await runMain(env)).outputs.riskLevel).toBe("medium");
});

it("distinguishes a plain directory from a shallow checkout", async () => {
  const env = await history(true);
  const result = await expectLocalOnly(
    {
      ...env,
      INPUT_WORKING_DIRECTORY: path.dirname(env.GITHUB_EVENT_PATH),
    },
    "not a Git checkout",
  );
  expect(result.outputs.riskLevel).toBe("unknown");
  expect(result.stepSummary).toContain("not a Git checkout");
  expect(result.stepSummary).not.toContain("fetch-depth");
});

it("starts git without the workspace token in its environment", async () => {
  const token = "gt_mcp_0123456789ab_0123456789abcdef0123456789abcdef0123";
  const env = await history(true);
  const bin = await mkdtemp(path.join(os.tmpdir(), "gittopo-git-env-"));
  dirs.push(bin);
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const wrapper = path.join(bin, "git");
  await writeFile(
    wrapper,
    `#!${process.execPath}
const { execFileSync } = require("node:child_process");
const { writeFileSync } = require("node:fs");
writeFileSync(process.env.GIT_ENV_DUMP + "." + process.pid, JSON.stringify(process.env));
try {
  process.stdout.write(execFileSync(process.env.REAL_GIT, process.argv.slice(2), { encoding: "utf8", maxBuffer: Infinity, stdio: ["ignore", "pipe", "pipe"] }));
} catch (err) {
  process.stderr.write(String(err.stderr ?? ""));
  process.exit(err.status ?? 1);
}
`,
    { mode: 0o755 },
  );
  const run = promisify(execFile);
  await run(process.execPath, [entry], {
    env: {
      ...env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      REAL_GIT: realGit,
      GIT_ENV_DUMP: path.join(bin, "dump"),
      "INPUT_WORKSPACE-TOKEN": token,
    },
  });
  const dumps = (await readdir(bin)).filter((name) => name.startsWith("dump."));
  expect(dumps.length).toBeGreaterThan(0);
  for (const name of dumps) {
    const childEnv = JSON.parse(await readFile(path.join(bin, name), "utf8"));
    expect(JSON.stringify(childEnv)).not.toContain(token);
    expect(Object.keys(childEnv)).not.toContain("INPUT_WORKSPACE-TOKEN");
    expect(childEnv.GIT_NO_LAZY_FETCH).toBe("1");
    expect(childEnv.INPUT_DRY_RUN).toBe("true");
  }
});

it.each(
  ["push", "schedule", "pull_request"].flatMap((event) =>
    ["INPUT_WORKSPACE-TOKEN", "INPUT_WORKSPACE_TOKEN"].map((key) => [event, key] as const),
  ),
)(
  "no program the Action starts gets the workspace token on a %s event with GitHub's event shape (input name %s)",
  async (eventName, inputName) => {
    const token = "gt_mcp_0123456789ab_0123456789abcdef0123456789abcdef0123";
    const env = await history(true);
    const repository = {
      full_name: "acme/demo",
      default_branch: "main",
      visibility: "private",
    };
    await writeFile(
      env.GITHUB_EVENT_PATH,
      JSON.stringify({
        ...JSON.parse(await readFile(env.GITHUB_EVENT_PATH, "utf8")),
        repository,
      }),
    );
    const dump = path.join(path.dirname(env.GITHUB_EVENT_PATH), "children.jsonl");
    await promisify(execFile)(process.execPath, [entry], {
      env: {
        ...env,
        GITHUB_REPOSITORY: "acme/demo",
        GITHUB_EVENT_NAME: eventName,
        GITHUB_REF: "refs/heads/main",
        NODE_OPTIONS: `--require=${path.resolve(import.meta.dirname, "record-children.cjs")}`,
        CHILD_DUMP: dump,
        PATH: process.env.PATH ?? "",
        [inputName]: token,
      },
    });
    const children = (await readFile(dump, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { file: string; args: string[]; env: string[] });
    expect(children.some((child) => child.args.includes("check-ref-format"))).toBe(true);
    for (const child of children) {
      expect(child.env.join("\n")).not.toContain(token);
      expect(child.env.some((pair) => pair.startsWith("INPUT_WORKSPACE"))).toBe(false);
    }
  },
);
