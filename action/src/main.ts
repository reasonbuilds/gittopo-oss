import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectActionDefaultBranch, parseWholeNumber } from "@gittopo/analyzer";
import { readPullRequestChanges } from "./pr-risk.js";
import {
  DEFAULT_API_URL,
  DEFAULT_WEB_URL,
  type ZeroTrustActionOptions,
  type ZeroTrustActionResult,
  defaultAudience,
  isSendableWorkspaceToken,
  runZeroTrustAction,
} from "./runner.js";

function readRawInput(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const hyphenKey = `INPUT_${name.toUpperCase()}`;
  const underscoreKey = `INPUT_${name.toUpperCase().replace(/-/g, "_")}`;
  return env[hyphenKey] ?? env[underscoreKey];
}

function readInput(env: NodeJS.ProcessEnv, name: string, edges?: RegExp): string | undefined {
  const raw = readRawInput(env, name);
  if (raw === undefined) return undefined;
  const trimmed = edges ? raw.replace(edges, "") : raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readFailOnLeaks(env: NodeJS.ProcessEnv): boolean {
  const raw = readRawInput(env, "fail-on-leaks");
  if (raw === undefined || raw === "") return false;
  // GitHub's getBooleanInput: https://github.com/actions/toolkit/tree/main/packages/core#inputsoutputs
  const value = raw.trim();
  if (["true", "True", "TRUE"].includes(value)) return true;
  if (["false", "False", "FALSE"].includes(value)) return false;
  throw new Error("Set fail-on-leaks to true or false.");
}

function readWorkspaceToken(env: NodeJS.ProcessEnv): string | undefined {
  return readInput(env, "workspace-token", /^ +| +$/g);
}

function parseBoolInput(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined) return defaultValue;
  const lower = value.toLowerCase();
  if (lower === "true" || lower === "1" || lower === "yes") return true;
  if (lower === "false" || lower === "0" || lower === "no") return false;
  return defaultValue;
}

export function readActionOptionsFromEnv(env: NodeJS.ProcessEnv): ZeroTrustActionOptions {
  const workingDirectory = readInput(env, "working-directory") ?? ".";
  const apiUrl = readInput(env, "api-url") ?? DEFAULT_API_URL;
  const webUrl = readInput(env, "web-url") ?? DEFAULT_WEB_URL;
  const audience = readInput(env, "audience") ?? defaultAudience(apiUrl);
  const redact = parseBoolInput(readInput(env, "redact"), false);
  const dryRun = parseBoolInput(readInput(env, "dry-run"), false);
  const failOnCycles = parseBoolInput(readInput(env, "fail-on-cycles"), false);
  const outFile = readInput(env, "out-file");
  const workspaceToken = readWorkspaceToken(env);
  const redactKey = readRawInput(env, "redact-key");
  const rawMaxFiles = readRawInput(env, "max-files");
  const maxFiles =
    rawMaxFiles === undefined || rawMaxFiles === ""
      ? undefined
      : parseWholeNumber(rawMaxFiles, "max-files");

  const repositorySlug = env.GITHUB_REPOSITORY ?? "";
  const [slugOwner, slugName] = repositorySlug.split("/");
  const owner = slugOwner?.trim() || "local";
  const name = slugName?.trim() || path.basename(path.resolve(workingDirectory)) || "repo";
  const rawSha = env.GITHUB_SHA?.trim() ?? "";
  const commitSha = rawSha.length >= 7 ? rawSha : "0000000";

  const oidcRequestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL?.trim();
  const oidcRequestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN?.trim();
  const ref = env.GITHUB_REF?.trim();
  const defaultBranch = detectActionDefaultBranch(env);
  const stepSummaryPath = env.GITHUB_STEP_SUMMARY?.trim();
  const githubOutputPath = env.GITHUB_OUTPUT?.trim();

  return {
    workingDirectory,
    owner,
    name,
    commitSha,
    apiUrl,
    webUrl,
    audience,
    redact,
    dryRun,
    failOnCycles,
    failOnLeaks: readFailOnLeaks(env),
    failOnUploadError: parseBoolInput(readInput(env, "fail-on-upload-error"), true),
    ...(outFile !== undefined ? { outFile } : {}),
    ...(workspaceToken ? { workspaceToken } : {}),
    ...(redactKey ? { redactKey } : {}),
    ...(maxFiles !== undefined ? { maxFiles } : {}),
    ...(defaultBranch ? { defaultBranch } : {}),
    ...(ref ? { ref } : {}),
    ...(oidcRequestUrl ? { oidcRequestUrl } : {}),
    ...(oidcRequestToken ? { oidcRequestToken } : {}),
    ...(stepSummaryPath ? { stepSummaryPath } : {}),
    ...(githubOutputPath ? { githubOutputPath } : {}),
  };
}

export async function runMain(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl?: typeof fetch,
): Promise<ZeroTrustActionResult> {
  const inputs = { ...env };
  const workspaceToken = readWorkspaceToken(inputs);
  if (workspaceToken && isSendableWorkspaceToken(workspaceToken)) {
    process.stdout.write(`::add-mask::${escapeCommandData(workspaceToken)}\n`);
  }
  const redactKey = readRawInput(inputs, "redact-key");
  if (redactKey) process.stdout.write(`::add-mask::${escapeCommandData(redactKey)}\n`);
  for (const key of [
    "INPUT_WORKSPACE-TOKEN",
    "INPUT_WORKSPACE_TOKEN",
    "INPUT_REDACT-KEY",
    "INPUT_REDACT_KEY",
  ]) {
    Reflect.deleteProperty(process.env, key);
  }
  const options = readActionOptionsFromEnv(inputs);
  if (env.GITHUB_EVENT_NAME === "pull_request_target") {
    options.pullRequest = {
      warning:
        "Pull request risk is unknown because pull_request_target describes the base branch. Use the pull_request event to analyze the proposed changes.",
      skipUpload: true,
    };
  } else if (env.GITHUB_EVENT_NAME === "pull_request") {
    options.pullRequest = await readPullRequestChanges(env.GITHUB_EVENT_PATH, options);
  }
  return runZeroTrustAction({
    ...options,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

const isEntrypoint =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

function escapeCommandData(message: string): string {
  return message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

export function formatSyncLine(result: ZeroTrustActionResult): string {
  const { nodeCount, edgeCount, cycleCount, riskLevel, droppedCodeFiles } = result.outputs;
  const dropped = droppedCodeFiles > 0 ? ` dropped-files=${droppedCodeFiles}` : "";
  return `GitTopo sync: nodes=${nodeCount} edges=${edgeCount} cycles=${cycleCount} risk=${riskLevel} uploaded=${result.uploaded}${dropped}`;
}

function annotate(level: "warning" | "error", message: string) {
  process.stderr.write(`::${level}::${escapeCommandData(message)}\n`);
}

if (isEntrypoint) {
  runMain()
    .then((result) => {
      process.stdout.write(`${formatSyncLine(result)}\n`);
      if (result.outputs.queryRiskNote) process.stdout.write(`${result.outputs.queryRiskNote}\n`);
      for (const notice of result.coverageNotices) process.stdout.write(`${notice}\n`);
      for (const warning of result.warnings) {
        annotate("warning", warning);
      }
      if (!result.ok) {
        for (const pair of result.failedLeakPairs ?? []) {
          annotate("error", pair);
        }
        annotate("error", result.failureReason ?? "GitTopo action failed");
        process.exitCode = result.exitCode;
      }
    })
    .catch((err: unknown) => {
      annotate(
        "error",
        `GitTopo action failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exitCode = 1;
    });
}
