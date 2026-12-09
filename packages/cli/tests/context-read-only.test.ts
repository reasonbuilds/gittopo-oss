import type * as fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const READ_ONLY = `${path.sep}read-only-disk`;

function readOnlyError(): NodeJS.ErrnoException {
  return Object.assign(new Error("EROFS: read-only file system"), { code: "EROFS" });
}

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fsPromises>();
  const onReadOnlyDisk = (target: unknown) => String(target).includes(READ_ONLY);
  return {
    ...actual,
    mkdir: async (target: string, options?: { recursive?: boolean }) => {
      if (path.basename(String(target)) === "no-room") {
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
      const exists = await actual.stat(target).then(
        () => true,
        () => false,
      );
      if (onReadOnlyDisk(target) && !exists) {
        if (options?.recursive) {
          throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
        }
        throw readOnlyError();
      }
      return actual.mkdir(target, options);
    },
    rmdir: async (target: string) => {
      if (path.basename(String(target)) === "kept") {
        throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
      }
      return actual.rmdir(target);
    },
    access: async (target: string, mode?: number) => {
      if (onReadOnlyDisk(target) && mode) throw readOnlyError();
      return actual.access(target, mode);
    },
    open: async (target: string, flags?: string, mode?: number) => {
      if (onReadOnlyDisk(target) && flags !== undefined && flags !== "r") throw readOnlyError();
      return actual.open(target, flags, mode);
    },
    writeFile: async (
      target: string,
      ...rest: Parameters<typeof actual.writeFile> extends [unknown, ...infer R] ? R : never
    ) => {
      if (onReadOnlyDisk(target)) throw readOnlyError();
      return actual.writeFile(target, ...rest);
    },
  };
});

const { mkdir, mkdtemp, readFile, readdir, rm, writeFile } =
  await vi.importActual<typeof fsPromises>("node:fs/promises");
const { runCli } = await import("../src/index.js");

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const FIXTURE_DIR = path.join(REPO_ROOT, "fixtures/next-saas-demo");
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function readOnlyDisk(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "gittopo-ro-"));
  tempDirs.push(root);
  const disk = path.join(root, "read-only-disk");
  await mkdir(disk);
  return disk;
}

async function runContext(outFile: string) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(["context", FIXTURE_DIR, "--out", outFile], {
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  });
  return { code, stdout, stderr };
}

describe("context --out on a read-only file system", () => {
  it.each([
    ["a file without a GitTopo section", "# Team rules\n", "The file was not changed."],
    [
      "a file with a GitTopo section",
      "# Team rules\n\n<!-- gittopo-context:start -->\nold\n<!-- gittopo-context:end -->\n",
      "The file was not changed.",
    ],
    ["a new file", null, "Nothing was written."],
  ])("names the read-only file system for %s", async (_name, before, outcome) => {
    const outFile = path.join(await readOnlyDisk(), "CLAUDE.md");
    if (before !== null) await writeFile(outFile, before);
    const result = await runContext(outFile);
    expect(result.code).toBe(1);
    expect(result.stdout).toEqual([]);
    expect(result.stderr).toEqual([
      `Error: ${outFile} is on a read-only file system, so GitTopo cannot write there. Pass a path on a writable disk after --out. ${outcome}`,
    ]);
    expect(await readFile(outFile, "utf8").catch(() => null)).toBe(before);
  });

  it("names the read-only file system for a new file in new folders, which Node reports as a missing folder", async () => {
    const disk = await readOnlyDisk();
    const outFile = path.join(disk, "docs", "agents", "CLAUDE.md");
    const result = await runContext(outFile);
    expect(result.code).toBe(1);
    expect(result.stdout).toEqual([]);
    expect(result.stderr).toEqual([
      `Error: ${outFile} is on a read-only file system, so GitTopo cannot write there. Pass a path on a writable disk after --out. Nothing was written.`,
    ]);
    expect(await readdir(disk)).toEqual([]);
  });
});

describe("context --out when GitTopo cannot make every new folder", () => {
  const noSpace = (outFile: string) =>
    `Error: There is no space left to write ${outFile}. Free some disk space and run the command again, or pass another file after --out.`;

  it("removes the folders it made and says nothing was written", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-folders-"));
    tempDirs.push(dir);
    const outFile = path.join(dir, "notes", "agents", "no-room", "CLAUDE.md");
    const result = await runContext(outFile);
    expect(result.code).toBe(1);
    expect(result.stderr).toEqual([`${noSpace(outFile)} Nothing was written.`]);
    expect(await readdir(dir)).toEqual([]);
  });

  it("names the folders it made and could not remove", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-folders-"));
    tempDirs.push(dir);
    const kept = path.join(dir, "kept");
    const outFile = path.join(kept, "no-room", "CLAUDE.md");
    const result = await runContext(outFile);
    expect(result.code).toBe(1);
    expect(result.stderr).toEqual([
      `${noSpace(outFile)} GitTopo wrote no file, but it made the folder ${kept} and could not remove it. Delete it if you do not need it.`,
    ]);
    expect(await readdir(kept)).toEqual([]);

    const inner = path.join(kept, "notes", "kept");
    const deeper = path.join(inner, "no-room", "CLAUDE.md");
    const again = await runContext(deeper);
    expect(again.stderr).toEqual([
      `${noSpace(deeper)} GitTopo wrote no file, but it made the folders ${path.join(kept, "notes")}, ${inner} and could not remove them. Delete them if you do not need them.`,
    ]);
  });
});
