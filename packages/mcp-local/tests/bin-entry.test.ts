import { execFileSync, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { analyzeRepository } from "@gittopo/analyzer";
import { nodeCommandFor } from "@gittopo/graph-ir";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const FIXTURE_DIR = path.join(REPO_ROOT, "fixtures/next-saas-demo");
const DIST_BIN = path.join(REPO_ROOT, "packages/mcp-local/dist/bin.js");

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function makeLink(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-mcp-link-"));
  tempDirs.push(dir);
  const link = path.join(dir, "gittopo-mcp");
  await symlink(DIST_BIN, link);
  return link;
}

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

function run(
  command: string,
  args: string[],
  stdin: string | null,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdin !== null && stdout.includes("\n")) {
        child.stdin.end();
      }
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ stdout, stderr, code }));
    if (stdin !== null) {
      child.stdin.write(stdin);
    } else {
      child.stdin.end();
    }
  });
}

const INITIALIZE_REQUEST = `${JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "bin-entry-test", version: "0.0.0" },
  },
})}\n`;

function expectInitializeReply(stdout: string): void {
  const reply = JSON.parse(stdout.split("\n")[0] ?? "");
  expect(reply.id).toBe(1);
  expect(reply.result.serverInfo.name).toBe("gittopo");
}

describe("gittopo-mcp built file", () => {
  it("keeps saved maps with the local owner marker unlinked, even with the public flag", async () => {
    const folder = await mkdtemp(path.join(os.tmpdir(), "gittopo-local-"));
    tempDirs.push(folder);
    const ir = await analyzeRepository({
      rootDir: folder,
      owner: "local",
      name: "folder",
      commitSha: "0000000",
    });
    const file = path.join(folder, "map.json");
    await writeFile(file, JSON.stringify(ir));
    const request = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_architecture_overview", arguments: {} },
    };
    const { stdout, code } = await run(
      process.execPath,
      [DIST_BIN, "--ir", file, "--public-github"],
      `${JSON.stringify(request)}\n`,
    );
    expect(code).toBe(0);
    expect(JSON.parse(JSON.parse(stdout).result.content[0].text)).not.toHaveProperty("canvasUrl");
  });

  it("does not link a local folder or label it with the parent repository", async () => {
    const parent = await mkdtemp(path.join(os.tmpdir(), "gittopo-repo-"));
    tempDirs.push(parent);
    const folder = path.join(parent, "app");
    await mkdir(folder);
    await writeFile(path.join(folder, "index.ts"), "export const greeting = 'hi';");
    execFileSync("git", ["init", "-q"], { cwd: parent });
    execFileSync("git", ["remote", "add", "origin", "git@github.com:owner/repo.git"], {
      cwd: parent,
    });
    const request = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_architecture_overview", arguments: {} },
    };
    const { stdout, code } = await run(
      process.execPath,
      [DIST_BIN, "--dir", folder],
      `${JSON.stringify(request)}\n`,
    );
    expect(code).toBe(0);
    const answer = JSON.parse(JSON.parse(stdout).result.content[0].text);
    expect(answer.repo).toEqual({ owner: "local", name: "app", commitSha: "0000000" });
    expect(answer.stats.totalFiles).toBe(1);
    expect(answer).not.toHaveProperty("canvasUrl");
  });

  it("answers an initialize request when started through a symbolic link", async () => {
    const link = await makeLink();
    const result = await run(process.execPath, [link, "--dir", FIXTURE_DIR], INITIALIZE_REQUEST);
    expectInitializeReply(result.stdout);
    expect(result.code).toBe(0);
  });

  it("answers an initialize request when dist/bin.js is started directly", async () => {
    const result = await run(
      process.execPath,
      [DIST_BIN, "--dir", FIXTURE_DIR],
      INITIALIZE_REQUEST,
    );
    expectInitializeReply(result.stdout);
    expect(result.code).toBe(0);
  });

  it("prints the help text when started through a symbolic link with --help", async () => {
    const link = await makeLink();
    const result = await run(process.execPath, [link, "--help"], null);
    const own = nodeCommandFor(realpathSync(DIST_BIN), os.homedir(), process.platform);
    expect(result.stderr).toContain(`Usage: ${own} [--dir <path>`);
    expect(result.code).toBe(0);
  });

  it.skipIf(process.platform === "win32")(
    "prints a usage command that starts the server again when copied into a shell",
    async () => {
      for (const home of [os.homedir(), path.dirname(path.dirname(realpathSync(DIST_BIN)))]) {
        const env = { ...process.env, HOME: home };
        const first = await run(process.execPath, [DIST_BIN, "--help"], null, env);
        const printed = first.stderr.match(/^Usage: (.*?) \[--dir/)?.[1] ?? "";
        expect(printed.startsWith("node ")).toBe(true);
        const copied = await run(
          "sh",
          ["-c", `${printed.replace(/^node /, `"${process.execPath}" `)} --help`],
          null,
          env,
        );
        expect(copied.stderr).toBe(first.stderr);
        expect(copied.code).toBe(0);
      }
    },
  );

  it("prints one line and exits with code 1 when the start fails", async () => {
    const link = await makeLink();
    const result = await run(process.execPath, [link, "--ir", "/nonexistent/graph.json"], null);
    const lines = result.stderr.split("\n").filter((line) => line.length > 0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^gittopo-mcp fatal error: /);
    expect(result.code).toBe(1);
  });
});
