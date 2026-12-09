#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { analyzeRepository } from "@gittopo/analyzer";
import { type GraphIR, parseGraphIR } from "@gittopo/graph-ir";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createLocalMcpServer } from "./server.js";
import { DEFAULT_GITTOPO_BASE_URL } from "./tools.js";

export interface ParsedBinOptions {
  dir?: string;
  irPath?: string;
  baseUrl: string;
  owner?: string;
  name?: string;
  commitSha?: string;
  help: boolean;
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

function detectLocalRepoMeta(targetDir: string): {
  owner: string;
  name: string;
  commitSha: string;
  defaultBranch: string;
} {
  const absDir = path.resolve(targetDir);
  const sha = tryGit(absDir, ["rev-parse", "HEAD"]) ?? "0000000";
  const branch = tryGit(absDir, ["rev-parse", "--abbrev-ref", "HEAD"]) ?? "main";
  const remoteUrl = tryGit(absDir, ["remote", "get-url", "origin"]);
  const remoteMatch = remoteUrl?.match(/[:/]([^/:]+)\/([^/]+?)(?:\.git)?$/);

  return {
    owner: remoteMatch?.[1] ?? "local",
    name: remoteMatch?.[2] ?? (path.basename(absDir) || "repo"),
    commitSha: sha.length >= 7 ? sha.slice(0, 40) : "0000000",
    defaultBranch: branch === "HEAD" ? "main" : branch,
  };
}

export function parseBinArgs(argv: string[]): ParsedBinOptions {
  const parsed = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      dir: { type: "string" },
      ir: { type: "string" },
      "base-url": { type: "string" },
      owner: { type: "string" },
      name: { type: "string" },
      sha: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  return {
    ...(typeof parsed.values.dir === "string" ? { dir: parsed.values.dir } : {}),
    ...(typeof parsed.values.ir === "string" ? { irPath: parsed.values.ir } : {}),
    baseUrl:
      typeof parsed.values["base-url"] === "string"
        ? parsed.values["base-url"]
        : DEFAULT_GITTOPO_BASE_URL,
    ...(typeof parsed.values.owner === "string" ? { owner: parsed.values.owner } : {}),
    ...(typeof parsed.values.name === "string" ? { name: parsed.values.name } : {}),
    ...(typeof parsed.values.sha === "string" ? { commitSha: parsed.values.sha } : {}),
    help: Boolean(parsed.values.help),
  };
}

export async function loadGraphIrFromOptions(options: ParsedBinOptions): Promise<GraphIR> {
  if (options.irPath) {
    const raw = await readFile(path.resolve(options.irPath), "utf8");
    return parseGraphIR(JSON.parse(raw));
  }

  const targetDir = path.resolve(options.dir ?? ".");
  const meta = detectLocalRepoMeta(targetDir);
  return analyzeRepository({
    rootDir: targetDir,
    owner: options.owner ?? meta.owner,
    name: options.name ?? meta.name,
    commitSha: options.commitSha ?? meta.commitSha,
    defaultBranch: meta.defaultBranch,
  });
}

export async function startStdioMcpServer(argv: string[] = process.argv.slice(2)): Promise<void> {
  const options = parseBinArgs(argv);

  if (options.help) {
    process.stderr.write(
      "Usage: gittopo-mcp [--dir <path> | --ir <graph.json>] [--base-url <url>] [--owner <o>] [--name <n>] [--sha <sha>]\n",
    );
    return;
  }

  const ir = await loadGraphIrFromOptions(options);
  const server = createLocalMcpServer({
    ir,
    baseUrl: options.baseUrl,
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

function isEntrypointFile(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypointFile()) {
  startStdioMcpServer().catch((err: unknown) => {
    process.stderr.write(
      `gittopo-mcp fatal error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  });
}
