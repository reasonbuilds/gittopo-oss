#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  analyzeRepositoryWithCoverage,
  detectRepoMetadata,
  parseWholeNumber,
} from "@gittopo/analyzer";
import { GITTOPO_MCP_COMMAND, type GraphIR, nodeCommandFor, parseGraphIR } from "@gittopo/graph-ir";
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
  maxFiles?: number;
  publicGitHub?: boolean;
  help: boolean;
}

const MAX_FILES_FLAG = "--max-files";

function attachMaxFilesValue(argv: string[]): string[] {
  const args: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === MAX_FILES_FLAG) {
      args.push(`${MAX_FILES_FLAG}=${argv[i + 1] ?? ""}`);
      i += 1;
    } else {
      args.push(arg);
    }
  }
  return args;
}

export function parseBinArgs(argv: string[]): ParsedBinOptions {
  const parsed = parseArgs({
    args: attachMaxFilesValue(argv),
    allowPositionals: false,
    options: {
      dir: { type: "string" },
      ir: { type: "string" },
      "base-url": { type: "string" },
      "public-github": { type: "boolean" },
      owner: { type: "string" },
      name: { type: "string" },
      sha: { type: "string" },
      "max-files": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  const maxFiles =
    typeof parsed.values["max-files"] === "string"
      ? parseWholeNumber(parsed.values["max-files"], MAX_FILES_FLAG)
      : undefined;
  if (maxFiles !== undefined && typeof parsed.values.ir === "string") {
    throw new Error(
      `${MAX_FILES_FLAG} cannot be used with --ir because a saved map is not scanned again`,
    );
  }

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
    ...(maxFiles !== undefined ? { maxFiles } : {}),
    publicGitHub: Boolean(parsed.values["public-github"]),
    help: Boolean(parsed.values.help),
  };
}

async function loadToolContext(options: ParsedBinOptions) {
  if (options.irPath) {
    const raw = await readFile(path.resolve(options.irPath), "utf8");
    const ir = parseGraphIR(JSON.parse(raw));
    return { ir, publicGitHub: options.publicGitHub === true && ir.repo.owner !== "local" };
  }

  const targetDir = path.resolve(options.dir ?? ".");
  const meta = detectRepoMetadata(targetDir);
  const { ir, droppedCodeFiles, coverage } = await analyzeRepositoryWithCoverage({
    rootDir: targetDir,
    owner: options.owner ?? meta.owner,
    name: options.name ?? meta.name,
    commitSha: options.commitSha ?? meta.commitSha,
    ...(meta.defaultBranch ? { defaultBranch: meta.defaultBranch } : {}),
    ...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
  });
  const publicGitHub =
    meta.remoteHost === "github.com" &&
    ir.repo.owner === meta.owner &&
    ir.repo.name === meta.name &&
    (meta.publicGitHub ?? options.publicGitHub ?? false);
  return { ir, publicGitHub, droppedCodeFiles, coverage };
}

export async function loadGraphIrFromOptions(options: ParsedBinOptions): Promise<GraphIR> {
  return (await loadToolContext(options)).ir;
}

function ownCommand(): string {
  const entry = process.argv[1];
  if (entry === undefined) return GITTOPO_MCP_COMMAND;
  try {
    return nodeCommandFor(realpathSync(entry), os.homedir(), process.platform);
  } catch {
    return GITTOPO_MCP_COMMAND;
  }
}

export async function startStdioMcpServer(argv: string[] = process.argv.slice(2)): Promise<void> {
  const options = parseBinArgs(argv);

  if (options.help) {
    process.stderr.write(
      `Usage: ${ownCommand()} [--dir <path> | --ir <graph.json>] [--public-github] [--base-url <url>] [--owner <o>] [--name <n>] [--sha <sha>] [--max-files <n>]\n--max-files keeps only the first n code files of a folder and cannot be used with --ir. Every answer then says how many code files were dropped. Without it, every code file is read.\nUse --public-github only when you know the repository is public on github.com. This enables links without a network request.\n`,
    );
    return;
  }

  const server = createLocalMcpServer({
    ...(await loadToolContext(options)),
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
