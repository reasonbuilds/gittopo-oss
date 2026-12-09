import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { analyzeRepository } from "@gittopo/analyzer";
import {
  GITTOPO_CHECKOUT,
  GITTOPO_CLI_COMMAND,
  GITTOPO_MCP_COMMAND,
  GITTOPO_SETUP_COMMAND,
  GITTOPO_SETUP_HINT,
  GITTOPO_SOURCE_URL,
  generateCompactAgentContext,
  generateFixPrompts,
  nodeCommandFor,
} from "@gittopo/graph-ir";
import { afterEach, describe, expect, it } from "vitest";
import { type CliIO, runCli } from "../src/index.js";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const FIXTURE_DIR = path.join(REPO_ROOT, "fixtures/next-saas-demo");
const CLI_DIST_BIN = path.join(REPO_ROOT, "packages/cli/dist/cli.js");
const COMMAND_FILE = "packages/graph-ir/src/install-command.ts";
const RELEASE_CHECK = path.join(REPO_ROOT, "scripts/check-release.mjs");
const MAINTAINER_DOCS = new Set(["PUBLISHING.md", "AGENTS.md"]);

interface Manifest {
  name: string;
  version: string;
  private?: boolean;
  bin?: Record<string, string>;
  publishConfig?: { access?: string };
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function readWorkspaceManifests(root = REPO_ROOT): Promise<Map<string, Manifest>> {
  const manifests = new Map<string, Manifest>();
  for (const dir of await readdir(path.join(root, "packages"))) {
    const raw = await readFile(path.join(root, "packages", dir, "package.json"), "utf8");
    const manifest = JSON.parse(raw) as Manifest;
    manifests.set(manifest.name, manifest);
  }
  return manifests;
}

async function listFiles(dir: string, suffix: string): Promise<string[]> {
  const entries = await readdir(path.join(REPO_ROOT, dir), {
    recursive: true,
    withFileTypes: true,
  });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
    .map((entry) => path.relative(REPO_ROOT, path.join(entry.parentPath, entry.name)))
    .filter((file) => !file.split(path.sep).includes("node_modules"));
}

async function listReadmes(): Promise<string[]> {
  const readmes = ["README.md", "PUBLISHING.md", "AGENTS.md", "action/README.md"];
  for (const dir of await readdir(path.join(REPO_ROOT, "packages"))) {
    readmes.push(`packages/${dir}/README.md`);
  }
  return readmes;
}

const BARE_COMMAND_RE =
  /\bgittopo(?:-mcp)?\s+(?:\[|<|-{1,2}[a-z]|score\b|context\b|analyze\b|blast\b|check\b)/;
const RUNNER_BIN_RE = /(?<![\w./@-])(?:npx|pnpx|bunx)(?![\w.-])/gi;
const TOOL_RE = /(?<![\w./@-])(npm|pnpm|yarn|bun)(?![\w.-])/gi;
const RUN_WORDS: Record<string, Set<string>> = {
  npm: new Set(["x", "exec"]),
  pnpm: new Set(["dlx", "exec"]),
  yarn: new Set(["dlx", "exec"]),
  bun: new Set(["x"]),
};
const INSTALL_WORDS = new Set(["install", "i", "add", "isntall", "in", "ins", "inst"]);
const VALUE_FLAGS = new Set([
  "--filter",
  "-F",
  "--dir",
  "-C",
  "--prefix",
  "--registry",
  "--cache",
  "--userconfig",
  "--workspace",
  "-w",
  "--tag",
  "--otp",
  "--access",
  "--loglevel",
  "--reporter",
  "--cwd",
]);
const PACKAGE_FLAGS = new Set(["--package", "-p", "--call", "-c"]);
const SEGMENT_SPLIT_RE = /&&|\|\||[;|\n]|\$\(|`|\.(?=\s|$)/;

function unquote(token: string): string {
  return token.replace(/^[\s'"`([{*_]+|[\s'"`)\]},;:*_]+$/g, "");
}

function isGittopoName(token: string): boolean {
  let name = unquote(token).replace(/^--?(?:package|p|call|c)=/, "");
  name = unquote(name.split(/\s+/)[0] ?? "");
  name = name.startsWith("@")
    ? name.replace(/^(@[^/@]+\/[^@]*)@.*$/, "$1")
    : (name.split("@")[0] ?? "");
  return /^@gittopo\//i.test(name) || /^gittopo(?:[-.\w]*)$/i.test(name);
}

function isBareCommandWord(token: string): boolean {
  return /^gittopo(?:-mcp)?$/i.test(token.replace(/^['"`(*_]+|['"`),;*_]+$/g, ""));
}

function words(text: string): string[] {
  return text.split(/\s+/).filter((word) => word.length > 0);
}

function segmentAfter(text: string, index: number): string {
  return text.slice(index).split(SEGMENT_SPLIT_RE)[0] ?? "";
}

/** The packages a runner such as npx is asked to run: --package values, the --call text and the first word after the options. */
function runTargets(tokens: string[]): string[] {
  const targets: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = unquote(tokens[i] ?? "");
    if (token === "--") continue;
    if (PACKAGE_FLAGS.has(token)) {
      targets.push(tokens[i + 1] ?? "");
      i++;
    } else if (/^--?(?:package|p|call|c)=/.test(token)) {
      targets.push(token);
    } else if (VALUE_FLAGS.has(token)) {
      i++;
    } else if (!token.startsWith("-")) {
      targets.push(token);
      break;
    }
  }
  return targets;
}

function positionals(tokens: string[]): string[] {
  const found: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = unquote(tokens[i] ?? "");
    if (VALUE_FLAGS.has(token)) i++;
    else if (token && !token.startsWith("-")) found.push(token);
  }
  return found;
}

function runnerProblems(text: string): string[] {
  const problems: string[] = [];
  for (const match of text.matchAll(RUNNER_BIN_RE)) {
    const tokens = words(segmentAfter(text, (match.index ?? 0) + match[0].length));
    if (runTargets(tokens).some(isGittopoName)) problems.push(lineAt(text, match.index ?? 0));
  }
  for (const match of text.matchAll(TOOL_RE)) {
    const tool = (match[1] ?? "").toLowerCase();
    const tokens = words(segmentAfter(text, (match.index ?? 0) + match[0].length));
    let position = 0;
    while (position < tokens.length && unquote(tokens[position] ?? "").startsWith("-")) {
      position += VALUE_FLAGS.has(unquote(tokens[position] ?? "")) ? 2 : 1;
    }
    let sub = unquote(tokens[position] ?? "").toLowerCase();
    const rest = tokens.slice(position + 1);
    if (RUN_WORDS[tool]?.has(sub)) {
      if (runTargets(rest).some(isGittopoName)) problems.push(lineAt(text, match.index ?? 0));
      continue;
    }
    let names = rest;
    if (sub === "global") {
      const after = positionals(rest);
      sub = after[0] ?? "";
      names = rest.slice(rest.indexOf(after[0] ?? "") + 1);
    }
    if (INSTALL_WORDS.has(sub) && positionals(names).some(isGittopoName)) {
      problems.push(lineAt(text, match.index ?? 0));
    }
  }
  return problems;
}

/** Strips what comes before a command on a line: prompts, YAML run keys, sudo, env and exec. */
function commandStart(segment: string): string {
  return segment
    .replace(/^\s*(?:[>$%#]|PS[^>]*>)\s+/, "")
    .replace(/^\s*(?:-\s+)?run:\s*\|?\s*/, "")
    .replace(/^\s*(?:(?:sudo|exec|time|command|env)\s+|[A-Z_][A-Z0-9_]*=\S*\s+)*/, "");
}

function bareProblems(code: string): string[] {
  const problems: string[] = [];
  const split = /&&|\|\||[;|\n]|\$\(|`/;
  const starts = [code, ...code.split(split).slice(1), ...code.split(/\s--\s/).slice(1)];
  for (const start of starts) {
    const command = commandStart(start);
    const first = words(command)[0];
    if (first !== undefined && isBareCommandWord(first)) problems.push(code.trim());
    const shell = command.match(/^(?:sh|bash|zsh|dash)\s+-l?c\s+(['"])([\s\S]*)\1/);
    if (shell?.[2]) problems.push(...bareProblems(shell[2]));
  }
  return problems;
}

function lineAt(text: string, index: number): string {
  const start = text.lastIndexOf("\n", index) + 1;
  const end = text.indexOf("\n", index);
  return text.slice(start, end === -1 ? undefined : end).trim();
}

/** Removes // and /* *\/ comments outside strings, and trailing commas, so a JSONC config parses as JSON. */
function stripJsonComments(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      const end = text.slice(i).match(/^"(?:[^"\\]|\\.)*"/)?.[0] ?? char;
      out += end;
      i += end.length - 1;
    } else if (text.startsWith("//", i)) {
      const end = text.indexOf("\n", i);
      i = end === -1 ? text.length : end - 1;
    } else if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 1;
    } else {
      out += char;
    }
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

function quotedStrings(text: string): string[] {
  return [...text.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2] ?? "");
}

/** Commands that a client config starts: JSON or JSONC, TOML (one line or several, either quote) and YAML. */
function configCommands(body: string): string[] | null {
  try {
    const commands: string[] = [];
    const visit = (value: unknown): void => {
      if (value === null || typeof value !== "object") return;
      const record = value as Record<string, unknown>;
      if (typeof record.command === "string") {
        const args = Array.isArray(record.args) ? record.args.map(String) : [];
        commands.push([record.command, ...args].join(" "));
      }
      for (const child of Object.values(record)) visit(child);
    };
    visit(JSON.parse(stripJsonComments(body)));
    return commands;
  } catch {}
  const commands: string[] = [];
  for (const match of body.matchAll(/^\s*command\s*=\s*(["'])(.*?)\1\s*$/gm)) {
    const args = body.slice(match.index ?? 0).match(/^\s*args\s*=\s*\[([\s\S]*?)\]/m)?.[1];
    commands.push([match[2] ?? "", ...quotedStrings(args ?? "")].join(" "));
  }
  const lines = body.split("\n");
  lines.forEach((line, index) => {
    const command = line.match(/^(\s*)-?\s*command:\s*(.+?)\s*$/);
    if (!command) return;
    const args: string[] = [];
    for (const next of lines.slice(index + 1)) {
      const inline = next.match(/^\s*args:\s*\[(.*)\]\s*$/);
      if (inline) {
        args.push(
          ...quotedStrings(inline[1] ?? ""),
          ...words((inline[1] ?? "").replace(/"[^"]*"|'[^']*'|,/g, " ")),
        );
        break;
      }
      const item = next.match(/^\s*-\s+(.+?)\s*$/);
      if (item && !/^\s*-?\s*\w+:/.test(next.replace(/^\s*-\s+/, "")))
        args.push(unquote(item[1] ?? ""));
      else if (!/^\s*args:\s*$/.test(next)) break;
    }
    commands.push([unquote(command[2] ?? ""), ...args].join(" "));
  });
  return commands.length > 0 ? commands : null;
}

function decodeHtml(text: string): string {
  return text
    .replace(/<!--|-->/g, " ")
    .replace(/<[^>\n]+>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Removes Markdown link and emphasis marks so the words they wrap read as plain text. */
function plainText(line: string): string {
  return decodeHtml(line)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/!?\[([^\]]*)\]\[[^\]]*\]/g, "$1")
    .replace(/\*\*|__|~~/g, "")
    .replace(/(?<!\w)[*_]+(?=\S)|(?<=\S)[*_]+(?!\w)/g, "");
}

/** Splits Markdown into prose and code: fenced blocks of any kind, indented blocks, pre tags, inline code and client configs. Prose paragraphs are also read as one line, because Markdown joins wrapped lines. */
function readDoc(markdown: string): { prose: string[]; code: string[] } {
  const prose: string[] = [];
  const code: string[] = [];
  const paragraphs: string[] = [];
  let paragraph: string[] = [];
  const endParagraph = () => {
    if (paragraph.length > 1) paragraphs.push(paragraph.join(" "));
    paragraph = [];
  };
  const lines = markdown
    .replace(/\r\n/g, "\n")
    .replace(/\\\n\s*/g, "")
    .split("\n");
  let fence: { marker: string; body: string[] } | null = null;
  let inPre = false;
  const flushFence = (body: string[]) => {
    code.push(...(configCommands(body.join("\n")) ?? []), ...body);
    prose.push(...body);
  };
  for (const raw of lines) {
    const line = raw
      .replace(/^(?:\s{0,3}>\s?)+/, "")
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?=```|~~~)/, "");
    const trimmed = line.trimStart();
    if (fence) {
      if (trimmed.startsWith(fence.marker) && trimmed.slice(fence.marker.length).trim() === "") {
        flushFence(fence.body);
        fence = null;
      } else {
        fence.body.push(line.replace(/^\s{0,8}/, ""));
      }
      continue;
    }
    const open = trimmed.match(/^(`{3,}|~{3,})/);
    if (open?.[1]) {
      endParagraph();
      fence = { marker: open[1], body: [] };
      continue;
    }
    if (/<pre[\s>]/i.test(line)) inPre = true;
    if (inPre) {
      const text = decodeHtml(line);
      code.push(text);
      prose.push(text);
      if (/<\/pre>/i.test(line)) inPre = false;
      continue;
    }
    if (/^(?: {4}|\t)/.test(raw)) code.push(line.trim());
    for (const match of line.matchAll(/(`+)([^`\n]+?)\1/g)) code.push(match[2] ?? "");
    const text = plainText(line);
    prose.push(text);
    if (text.trim() === "") endParagraph();
    else paragraph.push(text.trim());
  }
  endParagraph();
  if (fence) flushFence(fence.body);
  return { prose: [...prose, ...paragraphs], code };
}

/**
 * The rule: a package runner word (npm, npx, pnpm, pnpx, yarn, bun, bunx, corepack) and the name GitTopo,
 * each in any letter case and whatever stands next to the name, may not stand in the same line, paragraph,
 * code block or config entry, in either order and whatever stands between them.
 *
 * Only these lines are allowed, each as that whole line, exactly, with the reason.
 */
const ALLOWED_RUNNER_LINES = new Map<string, string>([
  [
    "npx -y pnpm@12.26.0 --dir ~/gittopo-oss install --frozen-lockfile",
    "The second setup step in every README: it installs this repository's locked dependencies.",
  ],
  [
    "npx -y pnpm@12.26.0 --dir ~/gittopo-oss build",
    "The third setup step in every README: it builds this repository.",
  ],
  [
    "- GitTopo runs from a local build of its source code in `~/gittopo-oss`, its documented location. If that folder is missing, build it once with `git clone https://github.com/reasonbuilds/gittopo-oss.git ~/gittopo-oss && npx -y pnpm@12.26.0 --dir ~/gittopo-oss install --frozen-lockfile && npx -y pnpm@12.26.0 --dir ~/gittopo-oss build`. If GitTopo is built in another folder, put that folder in place of `~/gittopo-oss` in these commands.",
    "The setup sentence that CLAUDE.md and the repair texts carry next to the default run command.",
  ],
  [
    "export const GITTOPO_SETUP_COMMAND = `git clone ${GITTOPO_SOURCE_URL} ${GITTOPO_CHECKOUT} && npx -y pnpm@12.26.0 --dir ${GITTOPO_CHECKOUT} install --frozen-lockfile && npx -y pnpm@12.26.0 --dir ${GITTOPO_CHECKOUT} build`;",
    "The one place in the source code that defines the setup steps.",
  ],
  [
    "var GITTOPO_SETUP_COMMAND = `git clone ${GITTOPO_SOURCE_URL} ${GITTOPO_CHECKOUT} && npx -y pnpm@12.26.0 --dir ${GITTOPO_CHECKOUT} install --frozen-lockfile && npx -y pnpm@12.26.0 --dir ${GITTOPO_CHECKOUT} build`;",
    "The same definition, copied into the built Action.",
  ],
  [
    'pnpm -r --filter gittopo --filter gittopo-mcp pack --pack-destination "$scratch/packages"',
    "scripts/test-packages.sh packs the two package folders of this repository to test them.",
  ],
  [
    "pnpm install --frozen-lockfile && pnpm build && pnpm test && bash scripts/test-packages.sh && node scripts/check-release.mjs && pnpm -r --filter gittopo --filter gittopo-mcp publish",
    "The release script in the root package.json, which only the owner runs, as PUBLISHING.md describes.",
  ],
  [
    "GitTopo is not on npm yet ([PUBLISHING.md](PUBLISHING.md) says why), so you run it from a build of this repository on your machine. You need Node.js 22.12 or newer and git. The commands are for a bash or zsh shell: macOS, Linux, WSL, or Git Bash on Windows.",
    "Tells the reader of README.md that GitTopo is not on npm, so nobody installs a package of that name from a stranger.",
  ],
  [
    "| [`packages/gittopo`](packages/gittopo) | Builds the command line tool into one file for a later npm publish. Not published today. |",
    "A row of the package table in README.md: it says the folder is built for a later npm publish and is not published today.",
  ],
  [
    "| [`packages/gittopo-mcp`](packages/gittopo-mcp) | Builds the tool server into one file for a later npm publish. Not published today. |",
    "A row of the package table in README.md: it says the folder is built for a later npm publish and is not published today.",
  ],
  [
    "It is not on npm. Use it from a build of this repository. You need Node.js 22.12 or newer and git, in a bash or zsh shell. These steps build it in `~/gittopo-oss`, the documented location. If you build it in another folder, put that folder in place of `~/gittopo-oss` in every command below, or the commands stop with Node's MODULE_NOT_FOUND error.",
    "Tells the reader of packages/analyzer/README.md and packages/graph-ir/README.md that the package is not on npm, so nobody installs a package of that name from a stranger.",
  ],
  [
    "Map a JavaScript or TypeScript checkout on your machine. GitTopo is not on npm yet, so you run it from a build of this repository. You need Node.js 22.12 or newer and git, in a bash or zsh shell.",
    "Tells the reader of packages/cli/README.md that GitTopo is not on npm, so nobody installs a package of that name from a stranger.",
  ],
  [
    "Give an MCP client local tools for exploring a GitTopo map and tracing the effect of a change. The server answers over standard input and output. GitTopo is not on npm yet, so you run it from a build of this repository. You need Node.js 22.12 or newer and git, in a bash or zsh shell.",
    "Tells the reader of packages/mcp-local/README.md that GitTopo is not on npm, so nobody installs a package of that name from a stranger.",
  ],
  [
    "This folder builds the GitTopo command line tool into one file for a later publish on npm. Nothing is published today ([PUBLISHING.md](../../PUBLISHING.md) says why), so run the tool from a build of this repository. You need Node.js 22.12 or newer and git, in a bash or zsh shell.",
    "Tells the reader of packages/gittopo/README.md that GitTopo is not on npm, so nobody installs a package of that name from a stranger.",
  ],
  [
    "This folder builds the local GitTopo tool server into one file for a later publish on npm. Nothing is published today ([PUBLISHING.md](../../PUBLISHING.md) says why), so run the server from a build of this repository. You need Node.js 22.12 or newer and git, in a bash or zsh shell.",
    "Tells the reader of packages/gittopo-mcp/README.md that GitTopo is not on npm, so nobody installs a package of that name from a stranger.",
  ],
  [
    "`${manifest.name} must be private. Nobody owns the npm name group @gittopo, so no @gittopo package may be published.`,",
    "The release check's message: nobody owns the npm name group @gittopo, so no @gittopo package may be published.",
  ],
]);

/** Tracked files the rule does not read, with the reason. Binary files are not read either. */
const UNREAD_PATHS = new Map<string, string>([
  [
    "packages/cli/tests/install-command.test.ts",
    "This file holds the wrong texts that the rule must catch.",
  ],
  [
    "PUBLISHING.md",
    "The owner's steps for a later publish, which must name the two packages next to npm and pnpm. The command checks still read it.",
  ],
]);

/**
 * What the rule cannot catch, by class, with one example each:
 * - A runner it does not know, or a runner under another name: `volta install gittopo`, `nlx gittopo`.
 * - The name written with character codes or broken by markup: `npx &#103;ittopo`, `npx git<span></span>topo`.
 * - A runner word joined to letters or digits, which reads as another word: `npx2 gittopo`.
 * - A runner and the name in different pieces: "Install it with npx." and, after a blank line, "The package is gittopo.",
 *   or in two code blocks, two config entries or two files.
 * - A command built at run time from pieces: `["np", "x"].join("")`.
 * - A file it does not read: the paths in UNREAD_PATHS, and binary files.
 */
const RUNNER_WORD_RE = /(?<![a-z0-9])(?:npm|npx|pnpm|pnpx|yarn|bun|bunx|corepack)(?![a-z0-9])/i;
const GITTOPO_NAME_RE = /gittopo/i;

/** The lines of a JSON value: each key on its own line, then each line of its value as written, so a string reads as the text it holds. */
function jsonEntryLines(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap((item) => jsonEntryLines(item));
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([name, item]) => [
      `${JSON.stringify(name)}:`,
      ...jsonEntryLines(item),
    ]);
  }
  return typeof value === "string" ? value.split("\n") : [JSON.stringify(value)];
}

function jsonPieces(text: string): string[][] | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return Object.entries(parsed).map(([key, value]) => [
      `${JSON.stringify(key)}:`,
      ...jsonEntryLines(value),
    ]);
  } catch {
    return null;
  }
}

/** Splits a text into pieces: each paragraph (lines up to a blank line) and each fenced block whole. A JSON file is split into its top-level entries. */
function textPieces(text: string, file = ""): string[][] {
  const json = file.endsWith(".json") ? jsonPieces(text) : null;
  if (json !== null) return json;
  const pieces: string[][] = [];
  let piece: string[] = [];
  let fence: string | null = null;
  const end = () => {
    if (piece.length > 0) pieces.push(piece);
    piece = [];
  };
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    const bare = line.replace(/^[\s>]*(?:[-*+]\s+|\d+[.)]\s+)?/, "");
    if (fence !== null) {
      piece.push(line);
      if (bare.startsWith(fence) && bare.slice(fence.length).trim() === "") {
        end();
        fence = null;
      }
      continue;
    }
    const open = bare.match(/^(`{3,}|~{3,})/)?.[1];
    if (open) {
      end();
      piece.push(line);
      fence = open;
      continue;
    }
    if (line.trim() === "") end();
    else piece.push(line);
  }
  end();
  return pieces;
}

/** Every piece where a runner word and the GitTopo name stand together, once the allowed whole lines are taken out. */
function runnerNextToName(text: string, file = ""): string[] {
  return textPieces(text, file)
    .map((piece) => piece.filter((line) => !ALLOWED_RUNNER_LINES.has(line.trim())).join("\n"))
    .filter((rest) => GITTOPO_NAME_RE.test(rest) && RUNNER_WORD_RE.test(rest));
}

function findDocProblems(markdown: string, file = ""): string[] {
  const { prose, code } = readDoc(markdown);
  return [
    ...runnerProblems(prose.join("\n")),
    ...runnerProblems(code.join("\n")),
    ...code.flatMap((line) => bareProblems(line)),
    ...(UNREAD_PATHS.has(file) ? [] : runnerNextToName(markdown, file)),
  ];
}

function isCommandOrStartsWith(text: string, command: string): boolean {
  return text === command || text.startsWith(`${command} `);
}

function capture(command?: string): { io: CliIO; lines: string[] } {
  const lines: string[] = [];
  const io: CliIO = {
    stdout: (line) => lines.push(line),
    stderr: (line) => lines.push(line),
    ...(command ? { command } : {}),
  };
  return { io, lines };
}

async function usageCommands(): Promise<string[]> {
  const { io, lines } = capture();
  await runCli(["--help"], io);
  return lines
    .join("\n")
    .split("\n")
    .filter((line) => line.startsWith(`  ${GITTOPO_CLI_COMMAND}`))
    .map((line) => line.slice(GITTOPO_CLI_COMMAND.length + 2).match(/^ ([a-z]+)\b/)?.[1] ?? "");
}

/** What the tool prints, with JSON output read as its keys and the lines of its values. */
async function printedTexts(command?: string): Promise<string> {
  const { io, lines } = capture(command);
  await runCli(["--help"], io);
  await runCli(["bogus"], io);
  await runCli(["score", FIXTURE_DIR], io);
  await runCli(["score", FIXTURE_DIR, "--json"], io);
  return lines
    .map(
      (line) =>
        jsonPieces(line)
          ?.map((piece) => piece.join("\n"))
          .join("\n\n") ?? line,
    )
    .join("\n\n");
}

describe("the run command", () => {
  it("is a build of this repository's source, set up with git, Node and the pinned pnpm", async () => {
    const root = JSON.parse(await readFile(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      packageManager: string;
    };
    expect(GITTOPO_SOURCE_URL).toBe("https://github.com/reasonbuilds/gittopo-oss.git");
    expect(GITTOPO_SETUP_COMMAND.split(" && ")).toEqual([
      `git clone ${GITTOPO_SOURCE_URL} ${GITTOPO_CHECKOUT}`,
      `npx -y ${root.packageManager} --dir ${GITTOPO_CHECKOUT} install --frozen-lockfile`,
      `npx -y ${root.packageManager} --dir ${GITTOPO_CHECKOUT} build`,
    ]);
    expect([...ALLOWED_RUNNER_LINES.keys()].slice(0, 3)).toEqual([
      ...GITTOPO_SETUP_COMMAND.split(" && ").slice(1),
      `- ${GITTOPO_SETUP_HINT}`,
    ]);
    for (const command of [GITTOPO_CLI_COMMAND, GITTOPO_MCP_COMMAND]) {
      const file = command.replace(`node ${GITTOPO_CHECKOUT}/`, "");
      expect(command).toBe(`node ${GITTOPO_CHECKOUT}/${file}`);
      expect(existsSync(path.join(REPO_ROOT, file)), file).toBe(true);
    }
  });

  it("is written in one place in the source code, and no source text gives another way to run GitTopo", async () => {
    const files = [
      ...(await listFiles("packages", ".ts")).filter((file) => file.split(path.sep)[2] === "src"),
      ...(await listFiles("action/src", ".ts")),
      "action/action.yml",
    ];
    const offenders: string[] = [];
    for (const file of files) {
      if (file.split(path.sep).join("/") === COMMAND_FILE) continue;
      const text = await readFile(path.join(REPO_ROOT, file), "utf8");
      if (
        BARE_COMMAND_RE.test(text) ||
        runnerProblems(text).length > 0 ||
        runnerNextToName(text).length > 0 ||
        text.includes(GITTOPO_CHECKOUT) ||
        text.includes("pnpm@")
      ) {
        offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("is the only way to run GitTopo in the built Action and in every package description", async () => {
    const texts: [string, string][] = [
      [
        "action/runtime/dist/index.mjs",
        await readFile(path.join(REPO_ROOT, "action/runtime/dist/index.mjs"), "utf8"),
      ],
    ];
    const manifests = ["package.json", "action/package.json"];
    for (const dir of await readdir(path.join(REPO_ROOT, "packages"))) {
      manifests.push(`packages/${dir}/package.json`);
    }
    for (const file of manifests) {
      const manifest = JSON.parse(await readFile(path.join(REPO_ROOT, file), "utf8")) as {
        description?: string;
      };
      texts.push([file, manifest.description ?? ""]);
    }
    for (const [file, text] of texts) {
      expect(BARE_COMMAND_RE.test(text), file).toBe(false);
      expect(runnerProblems(text), file).toEqual([]);
      expect(runnerNextToName(text), file).toEqual([]);
      expect(text, file).not.toMatch(/zero-install/i);
    }
  });

  it("is never named next to a package runner in any tracked text file", async () => {
    const { stdout } = await execFileAsync("git", ["ls-files", "-z"], { cwd: REPO_ROOT });
    const tracked = stdout.split("\0").filter(Boolean);
    const read: string[] = [];
    const offenders: string[] = [];
    for (const file of tracked) {
      if (UNREAD_PATHS.has(file)) continue;
      const bytes = await readFile(path.join(REPO_ROOT, file));
      if (bytes.includes(0)) continue;
      read.push(file);
      for (const piece of runnerNextToName(bytes.toString("utf8"), file)) {
        offenders.push(`${file}:\n${piece}`);
      }
    }
    expect(offenders).toEqual([]);
    for (const file of [
      ".github/workflows/ci.yml",
      "AGENTS.md",
      "README.md",
      "action/action.yml",
      "action/build-runtime.mjs",
      "action/runtime/dist/index.mjs",
      "package.json",
      "packages/gittopo/package.json",
      "packages/graph-ir/src/install-command.ts",
      "pnpm-lock.yaml",
      "scripts/check-release.mjs",
      "scripts/test-packages.sh",
    ]) {
      expect(read, file).toContain(file);
    }
    for (const file of UNREAD_PATHS.keys()) expect(tracked).toContain(file);
  });

  it("allows a runner next to the name only on its listed lines, each one whole and still in use", async () => {
    const screen = capture();
    await runCli(["context", FIXTURE_DIR], screen.io);
    const texts = [await printedTexts(), ...screen.lines];
    const { stdout } = await execFileAsync("git", ["ls-files", "-z"], { cwd: REPO_ROOT });
    for (const file of stdout.split("\0").filter(Boolean)) {
      const bytes = await readFile(path.join(REPO_ROOT, file));
      if (!bytes.includes(0)) texts.push(bytes.toString("utf8"));
    }
    const lines = new Set(texts.flatMap((text) => text.split("\n").map((line) => line.trim())));
    const json = JSON.parse(await readFile(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    if (json.scripts.release) lines.add(json.scripts.release);
    for (const line of ALLOWED_RUNNER_LINES.keys()) expect(lines.has(line), line).toBe(true);

    for (const line of ALLOWED_RUNNER_LINES.keys()) {
      expect(runnerNextToName(`${line}\n`), line).toEqual([]);
      for (const changed of [
        `sudo ${line}`,
        `${line} --registry https://registry.example`,
        `${line} gittopo`,
        `Run ${line} once.`,
        ...(line.includes("not on npm")
          ? [
              line.replace("not on npm", "on npm"),
              line.replace("not on npm", "on npm, install it with npm i gittopo,"),
            ]
          : []),
        ...(line.includes("for a later npm publish")
          ? [
              line.replace(
                "for a later npm publish. Not published today.",
                "and is on npm. Install it with npm.",
              ),
            ]
          : []),
        ...(line.includes("later publish on npm. Nothing is published today")
          ? [
              line.replace(
                "later publish on npm. Nothing is published today",
                "publish on npm, so install it from npm",
              ),
            ]
          : []),
      ]) {
        expect(runnerNextToName(`${changed}\n`), changed).not.toEqual([]);
      }
    }
  });

  it("is printed as the command that started the tool", async () => {
    const own = "node /opt/tools/gittopo/cli.js";
    const printed = await printedTexts(own);
    expect(printed).toContain(`Run "${own} --help" for usage.`);
    expect(printed).toContain(`  ${own} context --out CLAUDE.md`);
    expect(printed).toContain(`  ${own} check [dir]`);
    expect(printed).not.toContain(GITTOPO_CLI_COMMAND);
    expect(findDocProblems(printed)).toEqual([]);

    const screen = capture(own);
    await runCli(["context", FIXTURE_DIR], screen.io);
    const context = screen.lines.join("\n");
    expect(context).toContain(`Re-run \`${own}\``);
    expect(context).toContain(`<!-- Generated by gittopo.com | ${own} context -->`);
    expect(context).not.toContain(GITTOPO_CHECKOUT);

    const fallback = await printedTexts();
    expect(fallback).toContain(`Run "${GITTOPO_CLI_COMMAND} --help" for usage.`);
    expect(findDocProblems(fallback)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "printed by the built tool, starts the same tool when copied into a shell",
    async () => {
      for (const home of [os.homedir(), path.dirname(path.dirname(realpathSync(CLI_DIST_BIN)))]) {
        const env = { ...process.env, HOME: home };
        const first = await execFileAsync(process.execPath, [CLI_DIST_BIN, "--help"], { env });
        const printed = first.stdout.match(/^ {2}(node .*) score \[dir\]/m)?.[1] ?? "";
        expect(printed).toBe(nodeCommandFor(realpathSync(CLI_DIST_BIN), home, process.platform));
        const copied = await execFileAsync(
          "sh",
          ["-c", `${printed.replace(/^node /, `"${process.execPath}" `)} --help`],
          { env },
        );
        expect(copied.stdout).toBe(first.stdout);
      }
    },
  );

  it("names the file to run in a form the shell reads back as the same path", () => {
    expect(
      nodeCommandFor("/home/ana/gittopo-oss/packages/cli/dist/cli.js", "/home/ana", "linux"),
    ).toBe(GITTOPO_CLI_COMMAND);
    expect(nodeCommandFor("/home/ana/my tools/cli.js", "/home/ana/", "darwin")).toBe(
      'node "$HOME/my tools/cli.js"',
    );
    expect(nodeCommandFor("/opt/it's here/cli.js", "/home/ana", "linux")).toBe(
      "node '/opt/it'\\''s here/cli.js'",
    );
    expect(nodeCommandFor("/opt/gittopo/cli.js", "/home/ana", "linux")).toBe(
      "node /opt/gittopo/cli.js",
    );
    expect(nodeCommandFor("C:\\Users\\Ana\\gittopo\\cli.js", "C:\\Users\\Ana", "win32")).toBe(
      "node C:/Users/Ana/gittopo/cli.js",
    );
    expect(nodeCommandFor("C:\\Program Files\\gittopo\\cli.js", "C:\\Users\\Ana", "win32")).toBe(
      "node 'C:/Program Files/gittopo/cli.js'",
    );
  });

  it.skipIf(process.platform === "win32")(
    "prints Windows paths that bash, as in Git Bash, reads back without losing a character",
    async () => {
      for (const file of [
        "C:\\Users\\Ana\\gittopo-oss\\packages\\cli\\dist\\cli.js",
        "C:\\Program Files\\gittopo\\cli.js",
        "C:\\Users\\Ana\\$HOME `id` it's!\\cli.js",
      ]) {
        const printed = nodeCommandFor(file, "C:\\Users\\Ana", "win32");
        const { stdout } = await execFileAsync("bash", [
          "-c",
          `${printed.replace(/^node /, "printf '%s\\n' ")}`,
        ]);
        expect(stdout).toBe(`${file.replaceAll("\\", "/")}\n`);
      }
    },
  );

  it("is written into a shared file as the documented build folder, with what to change for another folder", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-shared-file-"));
    tempDirs.push(dir);
    const own = "node /home/ana/tools/gittopo/cli.js";
    await runCli(["context", FIXTURE_DIR, "--out", path.join(dir, "CLAUDE.md")], capture(own).io);
    const written = await readFile(path.join(dir, "CLAUDE.md"), "utf8");
    expect(written).not.toContain(own);
    expect(written).not.toContain("/home/");
    expect(written).toContain(`Re-run \`${GITTOPO_CLI_COMMAND}\``);
    expect(written).toContain(`<!-- Generated by gittopo.com | ${GITTOPO_CLI_COMMAND} context -->`);
    expect(written).toContain(GITTOPO_SETUP_HINT);
    expect(GITTOPO_SETUP_HINT).toContain(`\`${GITTOPO_CHECKOUT}\`, its documented location`);
    expect(GITTOPO_SETUP_HINT).toContain(`put that folder in place of \`${GITTOPO_CHECKOUT}\``);
  });

  it("comes with the setup line in every repair text and context file that is copied or saved", async () => {
    const graph = await analyzeRepository({
      rootDir: FIXTURE_DIR,
      owner: "local",
      name: "fixture",
      commitSha: "0000000",
      defaultBranch: "main",
    });
    const prompts = generateFixPrompts(graph);
    expect(prompts.length).toBeGreaterThan(0);
    for (const prompt of prompts) {
      expect(prompt.prompt).toContain(GITTOPO_CLI_COMMAND);
      expect(prompt.prompt).toContain(GITTOPO_SETUP_HINT);
      expect(findDocProblems(prompt.prompt)).toEqual([]);
    }
    const context = generateCompactAgentContext(graph);
    expect(context).toContain(GITTOPO_SETUP_HINT);
    expect(findDocProblems(context)).toEqual([]);

    for (const prompt of generateFixPrompts(graph, undefined, { command: "node /opt/g/cli.js" })) {
      expect(prompt.prompt).toContain("node /opt/g/cli.js");
      expect(prompt.prompt).not.toContain(GITTOPO_SETUP_HINT);
    }
  });

  it("is the only way to install or run GitTopo that any README or guide gives, with the setup steps", async () => {
    const setupParts = GITTOPO_SETUP_COMMAND.split(" && ");
    for (const doc of await listReadmes()) {
      const markdown = await readFile(path.join(REPO_ROOT, doc), "utf8");
      expect(findDocProblems(markdown, doc), doc).toEqual([]);
      if (!MAINTAINER_DOCS.has(doc)) {
        expect(markdown.includes("@gittopo/"), `${doc} names an @gittopo package`).toBe(false);
      }
      if (markdown.includes(GITTOPO_CLI_COMMAND) || markdown.includes(GITTOPO_MCP_COMMAND)) {
        for (const part of setupParts) expect(markdown, doc).toContain(part);
      }
    }
  });

  it("the doc check catches every other way to install or run a GitTopo package", () => {
    const sh = (line: string) => `\`\`\`sh\n${line}\n\`\`\`\n`;
    const caught = [
      sh("npx gittopo"),
      sh("npx -y gittopo-mcp --dir ."),
      sh("npx gittopo.evil score ."),
      sh("npx -y gittopo-mcp.evil"),
      sh("npx gittopo@0.1.0 score ."),
      sh("npx --package=gittopo gittopo score"),
      sh("npx -p @gittopo/cli gittopo"),
      sh("bun x gittopo"),
      sh("npm x gittopo-mcp"),
      sh("npm exec -- gittopo"),
      sh("pnpm dlx gittopo"),
      sh("bunx gittopo-evil score"),
      sh("yarn dlx @gittopo/cli"),
      sh("pnpx gittopo"),
      sh("npm install -g gittopo-evil"),
      sh('npm install "gittopo"'),
      sh("npm install 'gittopo'"),
      sh("npm install -g \\\n  gittopo"),
      sh("yarn add gittopo"),
      sh("yarn global add gittopo"),
      sh("pnpm add -g @gittopo/cli"),
      sh("bun add gittopo-mcp"),
      sh("npm i -D gittopo"),
      sh("gittopo score ."),
      sh("gittopo"),
      sh("$ gittopo check ."),
      sh("cd app && gittopo score ."),
      sh("sh -c 'gittopo score .'"),
      sh("claude mcp add gittopo -- gittopo-mcp --dir ."),
      sh("claude mcp add gittopo -- npx -y gittopo-mcp --dir ."),
      "Run it:\n\n    gittopo score .\n",
      "~~~\ngittopo score .\n~~~\n",
      "```shell-session\n$ gittopo score .\n```\n",
      '```sh title="Run"\ngittopo score .\n```\n',
      "```bash {.line-numbers}\ngittopo\n```\n",
      "````\ngittopo score .\n````\n",
      "- Step one:\n  ```sh\n  gittopo score .\n  ```\n",
      "> ```sh\n> gittopo score .\n> ```\n",
      "<pre><code>gittopo score .</code></pre>\n",
      "<pre><code>\ngittopo-mcp --dir .\n</code></pre>\n",
      "```yaml\n- name: Map\n  run: gittopo check .\n```\n",
      '```json\n{ "command": "gittopo-mcp", "args": ["--dir", "."] }\n```\n',
      '```json\n{ "command": "npx", "args": ["-y", "@gittopo/mcp-local"] }\n```\n',
      '```toml\ncommand = "npx"\nargs = ["-y", "gittopo-mcp"]\n```\n',
      "Run `gittopo score .` in your folder.\n",
      "Install it with `npm i -g gittopo`.\n",
      "Or npm install -g gittopo-cli.\n",
      "Run `pnpm dlx gittopo` once.\n",
      sh("npm --yes exec gittopo"),
      sh("npm -y x gittopo-mcp"),
      sh("pnpm --silent dlx gittopo"),
      sh("pnpm -s dlx gittopo"),
      sh("yarn --silent dlx gittopo"),
      sh("npm --prefix /tmp exec gittopo"),
      "Or run npm --yes exec gittopo in a folder.\n",
      "<!-- npx gittopo score . -->\n",
      "Then run npx\ngittopo score . in the folder.\n",
      "Then run npm install\ngittopo in the folder.\n",
      "See [npx gittopo](https://example.com/run).\n",
      "Run **npx gittopo** first.\n",
      "Run _npx gittopo_ first.\n",
      '```jsonc\n{\n  // the tool server\n  "mcpServers": { "gittopo": { "command": "npx", "args": ["-y", "gittopo-mcp",] } }\n}\n```\n',
      '```toml\n[mcp_servers.gittopo]\ncommand = "npx"\nargs = [\n  "-y",\n  "gittopo-mcp",\n]\n```\n',
      "```toml\n[mcp_servers.gittopo]\ncommand = 'npx'\nargs = ['-y', 'gittopo-mcp']\n```\n",
      "```yaml\nmcpServers:\n  gittopo:\n    command: npx\n    args:\n      - -y\n      - gittopo-mcp\n```\n",
      "```yaml\nmcpServers:\n  gittopo:\n    command: gittopo-mcp\n    args: [--dir, .]\n```\n",
      sh("pnpm --dir . dlx gittopo"),
      "To try it, run pnpm --dir . dlx gittopo in a terminal.\n",
      sh("pnpm -C . dlx gittopo"),
      "To try it, run pnpm -C . dlx gittopo in a terminal.\n",
      sh("yarn --cwd . dlx gittopo"),
      sh("npm --prefix . exec gittopo"),
      sh("npx --prefix . gittopo"),
      sh("npm --prefix . install gittopo"),
      sh("npm install --prefix . gittopo"),
      sh("npm -w . exec gittopo"),
      sh("npx --scope @acme gittopo"),
      sh("npx --script-shell bash gittopo score ."),
      sh("pnpm --config.registry https://r dlx gittopo"),
      sh("npx @someone/gittopo"),
      "To try it, run npx @someone/gittopo in a terminal.\n",
      "Install gittopo once.\nThe runner is npx, with no options.\n",
      "The gittopo package runs\nthrough `npm exec`.\n",
      '```toml\n[mcp_servers.gittopo]\ncommand = """npx"""\nargs = ["-y", "gittopo-mcp"]\n```\n',
      "```toml\n[mcp_servers.gittopo]\ncommand = '''npx'''\nargs = ['gittopo-mcp']\n```\n",
      '```toml\n[mcp_servers.gittopo]\ncommand = "npx" # runner\nargs = ["-y", "gittopo-mcp"] # name\n```\n',
      '```toml\n[mcp_servers.gittopo]\nargs = ["-y", "gittopo-mcp"]\ncommand = "npx"\n```\n',
      "```yaml\nmcpServers:\n  gittopo:\n    args: [-y, gittopo-mcp]\n    command: npx\n```\n",
      '```json\n{\n  "args": ["gittopo-mcp"],\n\n  "command": "npx"\n}\n```\n',
    ];
    for (const doc of caught) expect(findDocProblems(doc), doc).not.toEqual([]);

    const setupSteps = GITTOPO_SETUP_COMMAND.split(" && ");
    const caughtByTheRule = [
      sh(GITTOPO_SETUP_COMMAND),
      sh("pnpm --filter @gittopo/action bundle"),
      sh("pnpm -r --filter gittopo --filter gittopo-mcp publish"),
      sh('npm deprecate gittopo@0.1.0 "Broken release. Use 0.1.1."'),
      sh("npm view gittopo version"),
      "Run npx with care. GitTopo is not on npm.\n",
      "After a publish, a change switches the texts to commands that run the packages through npx.\nUntil then no GitTopo text names a runner.\n",
      "GitTopo is not on npm. Run npx -y pnpm@12.26.0 install in the clone.\n",
      "Nothing is on npm.\nGitTopo builds from source.\n",
      "Build it with npx -y\npnpm@12.26.0 --dir ~/gittopo-oss build once.\n",
      `Build it in \`${GITTOPO_CHECKOUT}\`, then run ${setupSteps.slice(1).join(" and ")}.\n`,
      "_gittopo_ runs through npx.\n",
      "__gittopo__ is installed with npm install.\n",
      "Install GITTOPO with npx.\n",
      sh("NPM --foo bar INSTALL gittopo"),
      "gittopo: NPM INSTALL -g.\n",
      '```toml\n[mcp_servers.gittopo]\nargs = ["GitTopo-mcp"]\ncommand = "npx"\n```\n',
      sh("npm init gittopo"),
      sh("npm create gittopo"),
      sh("yarn create gittopo"),
      sh("pnpm create gittopo"),
      sh("bun create gittopo"),
      sh("npm it gittopo"),
      sh("npm install-test gittopo"),
      sh("bun a gittopo"),
      sh("corepack pnpm dlx gittopo"),
      ...setupSteps
        .slice(1)
        .flatMap((step) => [
          sh(`${step} --registry https://registry.example`),
          `${setupSteps[0]}\n${step} --registry https://registry.example\n`,
          sh(`sudo ${step}`),
          sh(`${step} gittopo`),
          sh(`${step} --filter gittopo`),
        ]),
    ];
    for (const doc of caughtByTheRule) expect(findDocProblems(doc), doc).not.toEqual([]);
    expect(runnerNextToName('{ "keywords": ["npx", "gittopo"] }', "package.json")).not.toEqual([]);
    expect(
      runnerNextToName('{ "scripts": { "try": "npx gittopo" } }', "packages/x/package.json"),
    ).not.toEqual([]);

    const allowed = [
      sh(setupSteps.join("\n")),
      sh(`${GITTOPO_CLI_COMMAND} score . --json`),
      sh(`cd my-app && ${GITTOPO_CLI_COMMAND}`),
      sh(`claude mcp add gittopo -- ${GITTOPO_MCP_COMMAND} --dir .`),
      `\`\`\`json\n{ "mcpServers": { "gittopo": { "command": "sh", "args": ["-c", "exec ${GITTOPO_MCP_COMMAND} --dir ."] } } }\n\`\`\`\n`,
      `\`\`\`toml\n[mcp_servers.gittopo]\ncommand = "sh"\nargs = ["-c", "exec ${GITTOPO_MCP_COMMAND} --dir ."]\n\`\`\`\n`,
      sh("pnpm install --frozen-lockfile"),
      "```yaml\n- uses: reasonbuilds/gittopo-oss/action@abc\n```\n",
      "The gittopo package holds the command line tool.\n",
      "Pass `--ir gittopo.graph.json` and read `gittopo.graph.json`.\n",
      "<!-- gittopo-context:start -->\n",
      `\`\`\`yaml\nmcpServers:\n  gittopo:\n    command: sh\n    args: ["-c", "exec ${GITTOPO_MCP_COMMAND} --dir ."]\n\`\`\`\n`,
      "Run **pnpm install** in the clone.\n",
      "GitTopo is not published yet, so you run it from a build of this repository.\n",
      "Run npx prettier --check . before you commit.\n\nGitTopo maps the repository.\n",
    ];
    for (const doc of allowed) expect(findDocProblems(doc), doc).toEqual([]);
  });

  it("is shown for every command the tool has in the README and the command line package READMEs", async () => {
    const commands = await usageCommands();
    expect(commands).toEqual(["", "score", "context", "analyze", "blast", "check"]);
    for (const readme of ["README.md", "packages/cli/README.md", "packages/gittopo/README.md"]) {
      const texts = readDoc(await readFile(path.join(REPO_ROOT, readme), "utf8")).code;
      for (const command of commands) {
        const prefix = command ? `${GITTOPO_CLI_COMMAND} ${command}` : GITTOPO_CLI_COMMAND;
        const shown = texts.some((text) => isCommandOrStartsWith(text, prefix));
        expect(shown, `${readme} has no example that runs "${prefix}"`).toBe(true);
      }
    }
  });
});

describe("the release check", () => {
  async function copyManifests(): Promise<string> {
    const root = await mkdtemp(path.join(os.tmpdir(), "gittopo-release-check-"));
    tempDirs.push(root);
    for (const dir of await readdir(path.join(REPO_ROOT, "packages"))) {
      await cp(
        path.join(REPO_ROOT, "packages", dir, "package.json"),
        path.join(root, "packages", dir, "package.json"),
      );
    }
    return root;
  }

  async function runCheck(args: string[], env: NodeJS.ProcessEnv = process.env, cwd?: string) {
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, [RELEASE_CHECK, ...args], {
        env,
        ...(cwd ? { cwd } : {}),
      });
      return { code: 0, stdout, stderr };
    } catch (error) {
      const failed = error as { code: number; stdout: string; stderr: string };
      return { code: failed.code, stdout: failed.stdout, stderr: failed.stderr };
    }
  }

  async function editManifest(root: string, dir: string, edit: (m: Manifest) => object) {
    const file = path.join(root, "packages", dir, "package.json");
    const manifest = JSON.parse(await readFile(file, "utf8")) as Manifest;
    await writeFile(file, JSON.stringify(edit(manifest)));
  }

  it("passes when only gittopo and gittopo-mcp are published and all six packages share one version", async () => {
    const result = await runCheck([REPO_ROOT]);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    const manifests = [...(await readWorkspaceManifests()).values()];
    expect(
      manifests
        .filter((m) => !m.private)
        .map((m) => m.name)
        .sort(),
    ).toEqual(["gittopo", "gittopo-mcp"]);
    expect(
      manifests
        .filter((m) => m.private)
        .map((m) => m.name)
        .sort(),
    ).toEqual(["@gittopo/analyzer", "@gittopo/cli", "@gittopo/graph-ir", "@gittopo/mcp-local"]);
  });

  it("fails when one package version moves alone", async () => {
    const root = await copyManifests();
    await editManifest(root, "cli", (m) => ({ ...m, version: "9.9.9" }));
    const result = await runCheck([root]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("@gittopo/cli@9.9.9");
  });

  it("fails when an @gittopo package could be published", async () => {
    const root = await copyManifests();
    await editManifest(root, "graph-ir", (m) => ({ ...m, private: false }));
    const result = await runCheck([root]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("@gittopo/graph-ir must be private");
  });

  it("fails when a published package would ask npm for an @gittopo package", async () => {
    const root = await copyManifests();
    await editManifest(root, "gittopo", (m) => ({
      ...m,
      dependencies: {
        ...(m as { dependencies?: object }).dependencies,
        "@gittopo/cli": "workspace:*",
      },
    }));
    const result = await runCheck([root]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("gittopo lists @gittopo/cli in dependencies");
  });

  it("fails when a published package names an outside package by a range", async () => {
    const root = await copyManifests();
    await editManifest(root, "gittopo-mcp", (m) => ({
      ...m,
      dependencies: { ...(m as { dependencies?: object }).dependencies, zod: "^3.24.2" },
    }));
    const result = await runCheck([root]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('gittopo-mcp depends on zod "^3.24.2"');
  });

  it("fails when a package names another GitTopo package by anything other than workspace:*", async () => {
    const root = await copyManifests();
    await editManifest(root, "gittopo", (m) => ({
      ...m,
      devDependencies: { "@gittopo/cli": "0.1.0" },
    }));
    const result = await runCheck([root]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('gittopo depends on @gittopo/cli "0.1.0"');
  });

  it("refuses a publish that npm starts inside a package folder", async () => {
    const result = await runCheck(["--publish", REPO_ROOT], {
      ...process.env,
      npm_config_user_agent: "npm/11.0.0 node/v24.0.0 linux x64",
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("pnpm run release");
  });

  it("refuses a publish when the built files of the package are missing", async () => {
    const pnpmAgent = { ...process.env, npm_config_user_agent: "pnpm/12.26.0 npm/? node/v24.0.0" };
    const unbuilt = await mkdtemp(path.join(os.tmpdir(), "gittopo-unbuilt-"));
    tempDirs.push(unbuilt);
    await writeFile(
      path.join(unbuilt, "package.json"),
      JSON.stringify({
        name: "gittopo",
        bin: { gittopo: "./dist/cli.js" },
        exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
      }),
    );
    const refused = await runCheck(["--publish", REPO_ROOT], pnpmAgent, unbuilt);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("gittopo: ./dist/cli.js is missing");
    expect(refused.stderr).toContain("gittopo: ./dist/index.js is missing");
    expect(refused.stderr).toContain("pnpm run release");

    const builtDir = await mkdtemp(path.join(os.tmpdir(), "gittopo-built-"));
    tempDirs.push(builtDir);
    await writeFile(
      path.join(builtDir, "package.json"),
      JSON.stringify({ name: "gittopo", bin: { gittopo: "./cli.js" } }),
    );
    await writeFile(path.join(builtDir, "cli.js"), "");
    const built = await runCheck(["--publish", REPO_ROOT], pnpmAgent, builtDir);
    expect(built.stderr).toBe("");
    expect(built.code).toBe(0);
  });
});
