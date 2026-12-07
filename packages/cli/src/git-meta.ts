import { execFileSync } from "node:child_process";
import path from "node:path";

export interface DetectedRepoMeta {
  owner: string;
  name: string;
  commitSha: string;
  defaultBranch: string;
}

function tryGit(cwd: string, args: string[]): string | null {
  try {
    const out = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

function parseRemoteOwnerAndName(remoteUrl: string): { owner: string; name: string } | null {
  // Supports git@github.com:owner/repo.git and https://github.com/owner/repo.git
  const sshMatch = remoteUrl.match(/[:/]([^/:]+)\/([^/]+?)(?:\.git)?$/);
  if (sshMatch?.[1] && sshMatch[2]) {
    return { owner: sshMatch[1], name: sshMatch[2] };
  }
  return null;
}

export function detectRepoMetadata(targetDir: string): DetectedRepoMeta {
  const absDir = path.resolve(targetDir);
  const fallbackName = path.basename(absDir) || "repo";

  const sha = tryGit(absDir, ["rev-parse", "HEAD"]) ?? "0000000";
  const branch = tryGit(absDir, ["rev-parse", "--abbrev-ref", "HEAD"]) ?? "main";
  const remoteUrl = tryGit(absDir, ["remote", "get-url", "origin"]);
  const parsedRemote = remoteUrl ? parseRemoteOwnerAndName(remoteUrl) : null;

  return {
    owner: parsedRemote?.owner ?? "local",
    name: parsedRemote?.name ?? fallbackName,
    commitSha: sha.length >= 7 ? sha.slice(0, 40) : "0000000",
    defaultBranch: branch === "HEAD" ? "main" : branch,
  };
}
