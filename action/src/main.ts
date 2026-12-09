import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_API_URL,
  DEFAULT_WEB_URL,
  type ZeroTrustActionOptions,
  type ZeroTrustActionResult,
  defaultAudience,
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
  const audience = readInput(env, "audience") ?? defaultAudience(apiUrl);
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
    failOnUploadError: parseBoolInput(readInput(env, "fail-on-upload-error"), true),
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
  if (env.GITHUB_EVENT_NAME === "pull_request" || env.GITHUB_EVENT_NAME === "pull_request_target") {
    if (!env.GITHUB_EVENT_PATH) throw new Error("Missing pull request event file.");
    const event = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, "utf8"));
    const base = event?.pull_request?.base?.sha;
    const head = event?.pull_request?.head?.sha;
    if (![base, head].every((sha) => typeof sha === "string" && /^[a-f\d]{40}$/i.test(sha))) {
      throw new Error("The pull request event is missing its base or head commit.");
    }
    try {
      options.changedFiles = execFileSync(
        "git",
        ["diff", "--name-only", "-z", "--no-renames", "--relative", `${base}...${head}`, "--", "."],
        {
          cwd: options.workingDirectory,
          encoding: "utf8",
          maxBuffer: Number.POSITIVE_INFINITY,
          stdio: ["ignore", "pipe", "pipe"],
        },
      )
        .split("\0")
        .filter(Boolean);
    } catch {
      throw new Error(
        "Cannot read the pull request changes. Set fetch-depth: 0 on the checkout step.",
      );
    }
  }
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
      if (result.warning) process.stderr.write(`::warning::${result.warning}\n`);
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
