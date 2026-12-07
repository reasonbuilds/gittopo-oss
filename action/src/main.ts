import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_API_URL,
  DEFAULT_WEB_URL,
  type ZeroTrustActionOptions,
  type ZeroTrustActionResult,
  runZeroTrustAction,
} from "./runner.js";

function readInput(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const hyphenKey = `INPUT_${name.toUpperCase()}`;
  const underscoreKey = `INPUT_${name.toUpperCase().replace(/-/g, "_")}`;
  const raw = env[hyphenKey] ?? env[underscoreKey];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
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
  const audience = readInput(env, "audience") ?? apiUrl;
  const redact = parseBoolInput(readInput(env, "redact"), false);
  const dryRun = parseBoolInput(readInput(env, "dry-run"), false);
  const failOnCycles = parseBoolInput(readInput(env, "fail-on-cycles"), false);
  const outFile = readInput(env, "out-file");

  const repositorySlug = env.GITHUB_REPOSITORY ?? "";
  const [slugOwner, slugName] = repositorySlug.split("/");
  const owner = slugOwner?.trim() || "local";
  const name = slugName?.trim() || path.basename(path.resolve(workingDirectory)) || "repo";
  const rawSha = env.GITHUB_SHA?.trim() ?? "";
  const commitSha = rawSha.length >= 7 ? rawSha : "0000000";

  const oidcRequestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL?.trim();
  const oidcRequestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN?.trim();
  const ref = env.GITHUB_REF?.trim();
  const defaultBranch = env.GITHUB_REF_NAME?.trim();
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
    ...(outFile !== undefined ? { outFile } : {}),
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
  const options = readActionOptionsFromEnv(env);
  return runZeroTrustAction({
    ...options,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

const isEntrypoint =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  runMain()
    .then((result) => {
      process.stdout.write(
        `GitTopo sync: nodes=${result.outputs.nodeCount} edges=${result.outputs.edgeCount} cycles=${result.outputs.cycleCount} risk=${result.outputs.riskLevel} uploaded=${result.uploaded}\n`,
      );
      if (!result.ok) {
        process.stderr.write(`::error::${result.failureReason ?? "GitTopo action failed"}\n`);
        process.exitCode = result.exitCode;
      }
    })
    .catch((err: unknown) => {
      process.stderr.write(
        `::error::GitTopo action failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exitCode = 1;
    });
}
