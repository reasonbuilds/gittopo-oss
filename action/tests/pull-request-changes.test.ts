import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { runMain } from "../src/main.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function repository() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gittopo-pr-changes-"));
  dirs.push(tmp);
  const dir = path.join(tmp, "repo");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.invalid");
  const write = async (files: Record<string, string>) => {
    for (const [file, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await writeFile(path.join(dir, file), text);
    }
  };
  const commit = (message: string) => {
    git("add", "-A");
    git("commit", "-q", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const run = async (base: string, head: string, extra: NodeJS.ProcessEnv = {}) => {
    const event = path.join(tmp, "event.json");
    await writeFile(
      event,
      JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: head } } }),
    );
    return runMain({
      INPUT_WORKING_DIRECTORY: dir,
      INPUT_DRY_RUN: "true",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: event,
      GITHUB_SHA: git("rev-parse", "HEAD"),
      ...extra,
    });
  };
  return { git, write, commit, run };
}

const page = (from: string, name: string) =>
  `import { ${name} } from "${from}";\nexport default function P() { return <div>{${name}}</div>; }\n`;

it("scores only the pull request's own files on the test merge checkout", async () => {
  const repo = await repository();
  await repo.write({
    "lib/old.ts": "export const o = 1;\n",
    "lib/note.ts": "import { o } from './old';\nexport const n = o;\n",
    "app/a/page.tsx": "export default function P() { return <div />; }\n",
    "app/b/page.tsx": "export default function P() { return <div />; }\n",
    "app/c/page.tsx": "export default function P() { return <div />; }\n",
  });
  repo.commit("fork");
  repo.git("checkout", "-q", "-b", "pr");
  repo.git("rm", "-q", "lib/old.ts");
  await repo.write({ "lib/note.ts": "export const n = 1;\n" });
  const pr = repo.commit("pull request");
  repo.git("checkout", "-q", "main");
  await repo.write({
    "lib/auth/session.ts": "export const s = 1;\n",
    "app/a/page.tsx": page("../../lib/auth/session", "s"),
    "app/b/page.tsx": page("../../lib/auth/session", "s"),
    "app/c/page.tsx": page("../../lib/auth/session", "s"),
  });
  const tip = repo.commit("base branch moves");
  repo.git("checkout", "-q", "--detach", tip);
  repo.git("merge", "-q", "--no-ff", "-m", "test merge", pr);
  const onMerge = await repo.run(tip, pr);
  repo.git("checkout", "-q", "--detach", pr);
  const onHead = await repo.run(tip, pr);
  expect(onMerge.ir.nodes.some((n) => n.filePath === "lib/auth/session.ts")).toBe(true);
  expect(onMerge.outputs.riskLevel).toBe("medium");
  expect(onHead.outputs.riskLevel).toBe("medium");
  expect(onMerge.outputs.buildTimeNotes).toEqual(onHead.outputs.buildTimeNotes);
  expect(onMerge.outputs.testsTouched).toEqual(onHead.outputs.testsTouched);
});

it("scores no file that enters the map only because the file limit moved", async () => {
  const repo = await repository();
  const files: Record<string, string> = {
    "a00/user.ts": "import { s } from '../b/auth/session';\nexport const u = s;\n",
    "b/auth/session.ts": "export const s = 1;\n",
  };
  for (const i of ["01", "02", "03", "04", "05", "06", "07", "08", "09"]) {
    files[`a${i}.ts`] = "export const m = 1;\n";
  }
  await repo.write(files);
  const base = repo.commit("base");
  repo.git("checkout", "-q", "-b", "pr");
  repo.git("rm", "-q", "a05.ts");
  const head = repo.commit("pull request");
  const result = await repo.run(base, head, { INPUT_MAX_FILES: "10" });
  expect(result.outputs.baseDroppedCodeFiles).toBe(1);
  expect(result.ir.nodes.some((n) => n.filePath === "b/auth/session.ts")).toBe(true);
  expect(result.outputs.riskLevel).toBe("low");
});
