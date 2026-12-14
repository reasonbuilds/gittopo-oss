import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { analyzeRepositoryWithCoverage, mapInputKind } from "@gittopo/analyzer";
import {
  type GraphIR,
  type RiskLevel,
  computeBlastRadius,
  fileLimitNotice,
  runCoverageNotices,
} from "@gittopo/graph-ir";
import type { ZeroTrustActionOptions } from "./runner.js";

export type PullRequestChanges = (
  | {
      files: string[];
      ancestorRisk?: RiskLevel;
      ancestorFileLimit?: { notice: string; droppedCodeFiles: number };
      ancestorRiskDependsOnLikelyQueries?: boolean;
      ancestorBuildTimeNote?: string;
      ancestorTestFiles?: string[];
      ancestorCoverageNotices?: string[];
      unmappedRemoved: string[];
    }
  | { warning: string }
) & { skipUpload?: true };

export function changedFileImpact(ir: GraphIR, changedFiles: string[]) {
  const paths = new Set(changedFiles.map((p) => p.replace(/^\.\//, "").replace(/^\/+/, "")));
  const changedNodeIds = ir.nodes
    .filter(
      (n) =>
        paths.has(n.id) || (n.filePath !== undefined && paths.has(n.filePath.replace(/^\/+/, ""))),
    )
    .map((n) => n.id);
  return changedNodeIds.length ? computeBlastRadius(ir, { changedNodeIds }) : undefined;
}

export function testFilePaths(ir: GraphIR, nodeIds: string[]): string[] {
  const paths = new Map(ir.nodes.map((n) => [n.id, n.filePath ?? n.id]));
  return nodeIds.map((id) => paths.get(id) ?? id);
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
    const {
      ir: graph,
      droppedCodeFiles,
      coverage,
    } = await analyzeRepositoryWithCoverage({
      rootDir: snapshot,
      owner: options.owner,
      name: options.name,
      commitSha: base,
      ...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
    });
    const mapped = new Set(graph.nodes.map((node) => node.filePath));
    const impact = changedFileImpact(graph, [...removed, ...files]);
    const ancestorFileLimit = fileLimitNotice(graph, droppedCodeFiles);
    const ancestorCoverageNotices = runCoverageNotices(graph, coverage, {
      hideNames: options.redact === true,
    });
    return {
      ...(impact && { ancestorRisk: impact.riskLevel }),
      ...(impact?.tableQueryEvidence && {
        ancestorRiskDependsOnLikelyQueries: impact.tableQueryEvidence.riskDependsOnLikelyQueries,
      }),
      ...(impact?.buildTimeImpact && { ancestorBuildTimeNote: impact.buildTimeImpact.note }),
      ...(impact?.testImpact && {
        ancestorTestFiles: testFilePaths(graph, impact.testImpact.nodeIds),
      }),
      ...(ancestorFileLimit
        ? { ancestorFileLimit: { notice: ancestorFileLimit, droppedCodeFiles } }
        : {}),
      ...(ancestorCoverageNotices.length > 0 ? { ancestorCoverageNotices } : {}),
      unmappedRemoved: removed.filter((p) => !mapped.has(p)),
    };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

export async function readPullRequestChanges(
  eventPath: string | undefined,
  options: ZeroTrustActionOptions,
): Promise<PullRequestChanges> {
  const event = eventPath
    ? await readFile(eventPath, "utf8")
        .then((text) => JSON.parse(text))
        .catch(() => undefined)
    : undefined;
  const pr = event?.pull_request;
  const base = pr?.base?.sha;
  const head = pr?.head?.sha;
  if (![base, head].every((value) => typeof value === "string" && /^[a-f\d]{7,64}$/i.test(value))) {
    return {
      warning:
        "Pull request risk is unknown because the event does not identify both commits. Run GitTopo in a pull_request workflow with the GitHub event file.",
      skipUpload: true,
    };
  }
  const cwd = options.workingDirectory;
  let checkout: string;
  try {
    git(cwd, ["rev-parse", "--show-toplevel"]);
    checkout = git(cwd, ["rev-parse", "--verify", "HEAD"]).trim();
  } catch {
    return {
      warning:
        "Pull request risk is unknown because the working directory is not a Git checkout. Use actions/checkout and set working-directory to a folder inside that checkout.",
      skipUpload: true,
    };
  }
  if (!checkout.startsWith(head.toLowerCase())) {
    // Read the commit header: history traversal hides parents at a shallow checkout boundary.
    const header = git(cwd, ["cat-file", "-p", checkout]).split("\n\n", 1)[0] ?? "";
    const parents = [...header.matchAll(/^parent ([a-f\d]+)$/gm)].map((match) => match[1]);
    if (
      checkout !== options.commitSha.toLowerCase() ||
      parents.length !== 2 ||
      !parents[0]?.startsWith(base.toLowerCase()) ||
      !parents[1]?.startsWith(head.toLowerCase())
    ) {
      return {
        warning:
          "Pull request risk is unknown because this checkout is neither the pull request head nor its test merge. Remove the ref override from actions/checkout in the pull_request workflow.",
        skipUpload: true,
      };
    }
  }
  const uploadGuard =
    checkout === options.commitSha.toLowerCase() ? {} : { skipUpload: true as const };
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
      ...uploadGuard,
      warning: `Pull request risk is unknown because the common ancestor is unavailable. ${detail} Set fetch-depth: 0 on the checkout step.`,
    };
  }
  const { files, removed } = changes(cwd, ancestor, head);
  return {
    ...uploadGuard,
    files,
    ...(removed.length
      ? await scoreAncestor(options, ancestor, removed, files)
      : { unmappedRemoved: [] }),
  };
}
