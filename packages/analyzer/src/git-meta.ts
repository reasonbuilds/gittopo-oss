import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

export interface DetectedRepoMeta {
  owner: string;
  name: string;
  commitSha: string;
  defaultBranch?: string;
  remoteHost?: string;
  publicGitHub?: boolean;
}

function git(cwd: string, ...args: string[]): string | undefined {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trimEnd();
  } catch {
    return undefined;
  }
}

function parseRemote(address: string) {
  let url: URL;
  try {
    const scp = !address.includes("://") && address.match(/^(?:[^@/:\s]+@)?([^/:\s]+):(.+)$/);
    if (/^[a-z]:[/\\]/i.test(address)) return;
    url = new URL(scp ? `ssh://${scp[1]}/${scp[2]}` : address);
  } catch {
    return;
  }
  if (!["ssh:", "git:", "https:", "http:"].includes(url.protocol)) return;
  const segments = url.pathname.split("/").filter(Boolean);
  const name = segments.pop()?.replace(/\.git$/, "");
  if (url.hostname === "dev.azure.com" && segments.at(-1) === "_git") segments.pop();
  if (name && segments.length)
    return { owner: segments.join("/"), name, remoteHost: url.hostname.toLowerCase() };
}

function eventFacts(env: NodeJS.ProcessEnv, slug: string) {
  if (!env.GITHUB_EVENT_PATH || env.GITHUB_REPOSITORY?.toLowerCase() !== slug.toLowerCase()) return;
  try {
    const { repository } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
    if (repository?.full_name?.toLowerCase() !== slug.toLowerCase()) return;
    return {
      defaultBranch:
        typeof repository.default_branch === "string"
          ? repository.default_branch.trim()
          : undefined,
      publicGitHub:
        typeof repository.visibility === "string" ? repository.visibility === "public" : undefined,
    };
  } catch {
    return;
  }
}

function gitHubHost(env: NodeJS.ProcessEnv) {
  try {
    return new URL(env.GITHUB_SERVER_URL ?? "https://github.com").hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

export function detectRepoMetadata(targetDir: string, env = process.env): DetectedRepoMeta {
  const cwd = path.resolve(targetDir);
  const local = { owner: "local", name: path.basename(cwd) || "repo", commitSha: "0000000" };
  if (git(cwd, "rev-parse", "--show-prefix") !== "") return local;
  const commitSha = git(cwd, "rev-parse", "--verify", "HEAD") || local.commitSha;
  const origin = git(cwd, "config", "--get", "remote.origin.url");
  const remote = parseRemote(origin ?? "");
  const head = origin && git(cwd, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD");
  const prefix = "refs/remotes/origin/";
  const event =
    remote && remote.remoteHost === gitHubHost(env)
      ? eventFacts(env, `${remote.owner}/${remote.name}`)
      : undefined;
  const defaultBranch =
    event?.defaultBranch || (head?.startsWith(prefix) ? head.slice(prefix.length) : undefined);
  return {
    ...local,
    ...remote,
    commitSha,
    ...(defaultBranch ? { defaultBranch } : {}),
    ...(remote?.remoteHost === "github.com" && event?.publicGitHub !== undefined
      ? { publicGitHub: event.publicGitHub }
      : {}),
  };
}

export function detectActionDefaultBranch(cwd: string, env: NodeJS.ProcessEnv): string | undefined {
  const slug = env.GITHUB_REPOSITORY;
  if (!slug) return undefined;
  const fromEvent = eventFacts(env, slug)?.defaultBranch;
  if (fromEvent) return fromEvent;
  const root = git(cwd, "rev-parse", "--show-toplevel");
  if (!root) return undefined;
  const meta = detectRepoMetadata(root, env);
  return meta.remoteHost &&
    meta.remoteHost === gitHubHost(env) &&
    `${meta.owner}/${meta.name}`.toLowerCase() === slug.toLowerCase()
    ? meta.defaultBranch
    : undefined;
}
