import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { detectRepoMetadata } from "../src/git-meta.js";

let dir: string;
function git(...args: string[]) {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "gittopo-git-"));
  git("init", "-q", "-b", "feature/x");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("records the remote default on a feature checkout", () => {
  git("remote", "add", "origin", "git@github.com:owner/repo.git");
  git("update-ref", "refs/remotes/origin/stable", git("write-tree"));
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/stable");
  expect(detectRepoMetadata(dir)).toMatchObject({
    owner: "owner",
    name: "repo",
    defaultBranch: "stable",
  });
});

it("omits a default whose remote tracking ref has been pruned", () => {
  git("remote", "add", "origin", "git@github.com:owner/repo.git");
  git("update-ref", "refs/remotes/origin/old", git("write-tree"));
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/old");
  git("update-ref", "-d", "refs/remotes/origin/old");
  expect(detectRepoMetadata(dir)).not.toHaveProperty("defaultBranch");
});

it("documents when the clone's recorded default can be stale", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  expect(readme).toContain("defaultBranch");
  expect(readme).toMatch(/last recorded/i);
  expect(readme).toMatch(/rename/i);
  expect(readme).toMatch(/refresh/i);
  expect(readme).toMatch(/no network request/i);
});

it.each([
  ["HTTPS://GitHub.COM/Acme/Widget.GIT", "Acme", "Widget"],
  ["git@ssh.dev.azure.com:v3/org/project/repo", "org/project", "repo"],
])("keeps the canonical owner and name for %s", (address, owner, name) => {
  git("remote", "add", "origin", address);
  expect(detectRepoMetadata(dir)).toMatchObject({ owner, name });
});

it.each([
  ["https://gitlab.com/group/subgroup/repo.git", "group/subgroup"],
  ["https://dev.azure.com/org/project/_git/repo", "org/project"],
  ["ssh://git@host:2222/team/repo.git", "team"],
])("records the namespace of %s without guessing a branch", (remote, owner) => {
  git("remote", "add", "origin", remote);
  const meta = detectRepoMetadata(dir);
  expect(meta).toMatchObject({ owner, name: "repo" });
  expect(meta).not.toHaveProperty("defaultBranch");
});

it("does not invent a branch or a remote identity for a local repository", () => {
  const meta = detectRepoMetadata(dir);
  expect(meta).toMatchObject({ owner: "local", name: path.basename(dir) });
  expect(meta).not.toHaveProperty("defaultBranch");
});

it("keeps subfolder-only paths separate from the parent repository identity", () => {
  git("remote", "add", "origin", "git@github.com:owner/repo.git");
  const subdir = path.join(dir, "subfolder");
  mkdirSync(subdir);
  const meta = detectRepoMetadata(subdir);
  expect(meta).toMatchObject({ owner: "local", name: "subfolder", commitSha: "0000000" });
  expect(meta).not.toHaveProperty("defaultBranch");
});
