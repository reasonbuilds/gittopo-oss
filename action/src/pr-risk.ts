import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { analyzeRepository, mapInputKind } from "@gittopo/analyzer";
import { type GraphIR, type RiskLevel, computeBlastRadius } from "@gittopo/graph-ir";
import type { ZeroTrustActionOptions } from "./runner.js";

export type PullRequestChanges =
  | { files: string[]; ancestorRisk?: RiskLevel; unmappedRemoved: string[] }
  | { warning: string };

export function changedFileRisk(ir: GraphIR, changedFiles: string[]): RiskLevel | undefined {
  const paths = new Set(changedFiles.map((p) => p.replace(/^\.\//, "").replace(/^\/+/, "")));
  const changedNodeIds = ir.nodes
    .filter(
      (n) =>
        paths.has(n.id) || (n.filePath !== undefined && paths.has(n.filePath.replace(/^\/+/, ""))),
    )
    .map((n) => n.id);
  return changedNodeIds.length ? computeBlastRadius(ir, { changedNodeIds }).riskLevel : undefined;
}

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: Number.POSITIVE_INFINITY,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_NO_LAZY_FETCH: "1",
      GIT_ALLOW_PROTOCOL: "",
      GIT_LFS_SKIP_SMUDGE: "1",
      ...env,
    },
  });
}

function changes(cwd: string, base: string, head: string) {
  const fields = git(cwd, [
    "diff",
    "--raw",
    "-z",
    "--no-renames",
    "--relative",
    base,
    head,
    "--",
    ".",
  ]).split("\0");
  const files: string[] = [];
  const removed: string[] = [];
  const deletedPaths: string[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const meta = fields[i];
    const file = fields[i + 1];
    if (!meta || !file) continue;
    if (meta.endsWith(" D")) {
      deletedPaths.push(file);
      if (meta.startsWith(":100") && mapInputKind(file)) removed.push(file);
    } else {
      files.push(file);
    }
  }
  return { files, removed, deletedPaths };
}

async function scoreAncestor(
  options: ZeroTrustActionOptions,
  base: string,
  removed: string[],
  files: string[],
) {
  const cwd = options.workingDirectory;
  const root = git(cwd, ["rev-parse", "--show-toplevel"]).trimEnd();
  const prefix = git(cwd, ["rev-parse", "--show-prefix"])
    .replace(/\r?\n$/, "")
    .replace(/\/$/, "");
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gittopo-base-"));
  const snapshot = path.join(tmp, "snapshot");
  const env = { GIT_INDEX_FILE: path.join(tmp, "index") };
  try {
    await mkdir(snapshot);
    git(root, ["read-tree", "--no-sparse-checkout", `${base}:${prefix}`], env);
    git(root, ["checkout-index", "--all", `--prefix=${snapshot.replaceAll(path.sep, "/")}/`], env);
    const graph = await analyzeRepository({
      rootDir: snapshot,
      owner: options.owner,
      name: options.name,
      commitSha: base,
      ...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
    });
    const mapped = new Set(graph.nodes.map((node) => node.filePath));
    const ancestorRisk = changedFileRisk(graph, [...removed, ...files]);
    return {
      ...(ancestorRisk ? { ancestorRisk } : {}),
      unmappedRemoved: removed.filter((p) => !mapped.has(p)),
    };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

export async function readPullRequestChanges(
  eventPath: string,
  options: ZeroTrustActionOptions,
): Promise<PullRequestChanges> {
  const { pull_request: pr } = JSON.parse(await readFile(eventPath, "utf8"));
  const base = pr?.base?.sha;
  const head = pr?.head?.sha;
  if (![base, head].every((value) => typeof value === "string" && /^[a-f\d]{7,64}$/i.test(value))) {
    throw new Error("The pull request event is missing its base or head commit.");
  }
  const cwd = options.workingDirectory;
  try {
    git(cwd, ["rev-parse", "--show-toplevel"]);
  } catch {
    return {
      warning:
        "Pull request risk is unknown because the working directory is not a Git checkout. Use actions/checkout and set working-directory to a folder inside that checkout.",
    };
  }
  let ancestor: string;
  try {
    ancestor = git(cwd, ["merge-base", base, head]).trim();
  } catch {
    let detail: string;
    try {
      const { deletedPaths } = changes(cwd, base, head);
      detail = deletedPaths.length
        ? `Possible deleted files, not scored: ${deletedPaths.map((f) => JSON.stringify(f)).join(", ")}.`
        : "The two available commits show no candidate deletions to score.";
    } catch {
      detail = "The checkout lacks the commit trees, so GitTopo cannot list the deleted files.";
    }
    return {
      warning: `Pull request risk is unknown because the common ancestor is unavailable. ${detail} Set fetch-depth: 0 on the checkout step.`,
    };
  }
  const [checkout, , mergedHead] = git(cwd, ["rev-list", "--parents", "-1", "HEAD"])
    .trim()
    .split(" ");
  const fullHead = git(cwd, ["rev-parse", "--verify", `${head}^{commit}`]).trim();
  if (checkout !== fullHead && mergedHead !== fullHead) {
    throw new Error(
      "The checkout does not contain the pull request head or its test merge. Use the default pull_request checkout.",
    );
  }
  const { files, removed } = changes(cwd, ancestor, head);
  return {
    files,
    ...(removed.length
      ? await scoreAncestor(options, ancestor, removed, files)
      : { unmappedRemoved: [] }),
  };
}
