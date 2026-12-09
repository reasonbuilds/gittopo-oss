import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { runMain } from "../src/main.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function history(
  caller: boolean,
  shallow?: "head" | "both",
  change: "deletion" | "mixed" | "docs" | "sql" = "deletion",
  sha256 = false,
) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gittopo-pr-risk-"));
  dirs.push(tmp);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const source = path.join(tmp, "source");
  git(tmp, "init", "-q", ...(sha256 ? ["--object-format=sha256"] : []), source);
  const module = "export const value = true;\n";
  const otherPage = 'import { value } from "../../lib/solo";\nexport default () => value;\n';
  const page = caller
    ? 'import { value } from "../lib/feature";\nexport default () => value;\n'
    : "export default () => null;\n";
  execFileSync("git", ["fast-import", "--quiet"], {
    cwd: source,
    input: [
      "commit refs/heads/base",
      "committer GitTopo <> 0 +0000",
      "data 4",
      "base",
      "M 100644 inline project/lib/feature.ts",
      `data ${module.length}`,
      module,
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
      ...(["deletion", "mixed"].includes(change) ? ["D project/lib/feature.ts"] : []),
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
  };
}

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
  await expect(
    runMain({ ...(await history(true)), GITHUB_EVENT_NAME: "pull_request_target" }),
  ).rejects.toThrow("pull_request_target");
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
  const result = await runMain({
    ...env,
    INPUT_WORKING_DIRECTORY: path.dirname(env.GITHUB_EVENT_PATH),
  });
  expect(result.outputs.riskLevel).toBe("unknown");
  expect(result.stepSummary).toContain("not a Git checkout");
  expect(result.stepSummary).not.toContain("fetch-depth");
});
