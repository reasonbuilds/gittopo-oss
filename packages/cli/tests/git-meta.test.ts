import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/stable");
  expect(detectRepoMetadata(dir)).toMatchObject({
    owner: "owner",
    name: "repo",
    defaultBranch: "stable",
  });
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
