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
const RUNNER_RE =
  /(?<![\w./@-])(?:npx|pnpx|bunx|bun\s+x|npm\s+(?:x|exec)|pnpm\s+(?:dlx|exec)|yarn\s+(?:dlx|exec))(?![\w.-])/gi;
const INSTALLER_RE = /(?<![\w./@-])(?:npm|pnpm|yarn|bun)(?![\w.-])/gi;
const INSTALL_WORDS = new Set(["install", "i", "add", "global", "isntall", "in", "ins", "inst"]);
const VALUE_FLAGS = new Set([
  "--filter",
  "-F",
  "--dir",
  "-C",
  "--prefix",
  "--registry",
  "--cache",
  "--workspace",
  "-w",
  "--tag",
  "--otp",
  "--access",
  "--cwd",
]);
const SEGMENT_SPLIT_RE = /&&|\|\||[;|\n]|\$\(|`/;

function unquote(token: string): string {
  return token.replace(/^[\s'"`([{]+|[\s'"`)\]},;:]+$/g, "");
}

function isGittopoName(token: string): boolean {
  let name = unquote(token).replace(/^--?(?:package|p)=/, "");
  name = name.startsWith("@")
    ? name.replace(/^(@[^/@]+\/[^@]*)@.*$/, "$1")
    : (name.split("@")[0] ?? "");
  return /^@gittopo\//i.test(name) || /^gittopo(?:[-.\w]*)$/i.test(name);
}

function isBareCommandWord(token: string): boolean {
  return /^gittopo(?:-mcp)?$/i.test(unquote(token));
}

function words(text: string): string[] {
  return text.split(/\s+/).filter((word) => word.length > 0);
}

function segmentAfter(text: string, index: number): string {
  return text.slice(index).split(SEGMENT_SPLIT_RE)[0] ?? "";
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
  const starts = [code, ...code.split(SEGMENT_SPLIT_RE).slice(1), ...code.split(/\s--\s/).slice(1)];
  for (const start of starts) {
    const command = commandStart(start);
    const first = words(command)[0];
    if (first !== undefined && isBareCommandWord(first)) problems.push(code.trim());
    const shell = command.match(/^(?:sh|bash|zsh|dash)\s+-l?c\s+(['"])([\s\S]*)\1/);
    if (shell?.[2]) problems.push(...bareProblems(shell[2]));
  }
  return problems;
}

function runnerProblems(text: string): string[] {
  const problems: string[] = [];
  for (const match of text.matchAll(RUNNER_RE)) {
    const index = (match.index ?? 0) + match[0].length;
    if (words(segmentAfter(text, index)).some(isGittopoName)) {
      problems.push(lineAt(text, match.index ?? 0));
    }
  }
  for (const match of text.matchAll(INSTALLER_RE)) {
    const tokens = words(segmentAfter(text, (match.index ?? 0) + match[0].length));
    let position = 0;
    while (position < tokens.length && (tokens[position] ?? "").startsWith("-")) {
      position += VALUE_FLAGS.has(tokens[position] ?? "") ? 2 : 1;
    }
    if (!INSTALL_WORDS.has(unquote(tokens[position] ?? ""))) continue;
    if (tokens.slice(position + 1).some(isGittopoName)) {
      problems.push(lineAt(text, match.index ?? 0));
    }
  }
  return problems;
}

function lineAt(text: string, index: number): string {
  const start = text.lastIndexOf("\n", index) + 1;
  const end = text.indexOf("\n", index);
  return text.slice(start, end === -1 ? undefined : end).trim();
}

function configCommands(body: string): string[] | null {
  const commands: string[] = [];
  try {
    const visit = (value: unknown): void => {
      if (value === null || typeof value !== "object") return;
      const record = value as Record<string, unknown>;
      if (typeof record.command === "string") {
        const args = Array.isArray(record.args) ? record.args.map(String) : [];
        commands.push([record.command, ...args].join(" "));
      }
      for (const child of Object.values(record)) visit(child);
    };
    visit(JSON.parse(body));
    return commands;
  } catch {}
  const command = body.match(/^\s*command\s*=\s*"(.*)"\s*$/m)?.[1];
  if (command === undefined) return null;
  const args = body.match(/^\s*args\s*=\s*(\[.*\])\s*$/m)?.[1];
  return [[command, ...(args ? (JSON.parse(args) as string[]) : [])].join(" ")];
}

function decodeHtml(text: string): string {
  return text
    .replace(/<[^>\n]+>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Splits Markdown into prose lines and code: fenced blocks of any kind, indented blocks, pre tags, inline code and client configs. */
function readDoc(markdown: string): { prose: string[]; code: string[] } {
  const prose: string[] = [];
  const code: string[] = [];
  const lines = markdown
    .replace(/\r\n/g, "\n")
    .replace(/\\\n\s*/g, "")
    .split("\n");
  let fence: { marker: string; body: string[] } | null = null;
  let inPre = false;
  const flushFence = (body: string[]) => {
    const text = body.join("\n");
    const configs = /^\s*[{[]|^\s*\[?\w|^\s*command\s*=/m.test(text) ? configCommands(text) : null;
    if (configs && configs.length > 0) code.push(...configs);
    else code.push(...body);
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
    prose.push(decodeHtml(line));
  }
  if (fence) flushFence(fence.body);
  return { prose, code };
}

function findDocProblems(markdown: string): string[] {
  const { prose, code } = readDoc(markdown);
  return [
    ...runnerProblems(prose.join("\n")),
    ...runnerProblems(code.join("\n")),
    ...code.flatMap((line) => bareProblems(line)),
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

async function printedTexts(command?: string): Promise<string> {
  const { io, lines } = capture(command);
  await runCli(["--help"], io);
  await runCli(["bogus"], io);
  await runCli(["score", FIXTURE_DIR], io);
  await runCli(["score", FIXTURE_DIR, "--json"], io);
  return lines.join("\n");
}

describe("the run command", () => {
  it("is a build of this repository's source, set up with git, Node and the pinned pnpm", async () => {
    const root = JSON.parse(await readFile(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      packageManager: string;
    };
    expect(GITTOPO_SOURCE_URL).toBe("https://github.com/reasonbuilds/gittopo-oss.git");
    expect(GITTOPO_SETUP_COMMAND.split(" && ")).toEqual([
      `git clone --depth 1 ${GITTOPO_SOURCE_URL} ${GITTOPO_CHECKOUT}`,
      `npx -y ${root.packageManager} --dir ${GITTOPO_CHECKOUT} install --frozen-lockfile`,
      `npx -y ${root.packageManager} --dir ${GITTOPO_CHECKOUT} build`,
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
    ];
    const offenders: string[] = [];
    for (const file of files) {
      if (file.split(path.sep).join("/") === COMMAND_FILE) continue;
      const text = await readFile(path.join(REPO_ROOT, file), "utf8");
      if (
        BARE_COMMAND_RE.test(text) ||
        runnerProblems(text).length > 0 ||
        text.includes(GITTOPO_CHECKOUT) ||
        text.includes("pnpm@")
      ) {
        offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("is printed as the command that started the tool", async () => {
    const own = "node /opt/tools/gittopo/cli.js";
    const printed = await printedTexts(own);
    expect(printed).toContain(`Run "${own} --help" for usage.`);
    expect(printed).toContain(`  ${own} context --out CLAUDE.md`);
    expect(printed).toContain(`  ${own} check [dir]`);
    expect(printed).not.toContain(GITTOPO_CLI_COMMAND);
    expect(findDocProblems(printed)).toEqual([]);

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
      "node C:\\Users\\Ana\\gittopo\\cli.js",
    );
    expect(nodeCommandFor("C:\\Program Files\\gittopo\\cli.js", "C:\\Users\\Ana", "win32")).toBe(
      'node "C:\\Program Files\\gittopo\\cli.js"',
    );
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
      expect(findDocProblems(markdown), doc).toEqual([]);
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
    ];
    for (const doc of caught) expect(findDocProblems(doc), doc).not.toEqual([]);

    const allowed = [
      sh(GITTOPO_SETUP_COMMAND),
      sh(GITTOPO_SETUP_COMMAND.split(" && ").join("\n")),
      sh(`${GITTOPO_CLI_COMMAND} score . --json`),
      sh(`cd my-app && ${GITTOPO_CLI_COMMAND}`),
      sh(`claude mcp add gittopo -- ${GITTOPO_MCP_COMMAND} --dir .`),
      `\`\`\`json\n{ "mcpServers": { "gittopo": { "command": "sh", "args": ["-c", "exec ${GITTOPO_MCP_COMMAND} --dir ."] } } }\n\`\`\`\n`,
      `\`\`\`toml\n[mcp_servers.gittopo]\ncommand = "sh"\nargs = ["-c", "exec ${GITTOPO_MCP_COMMAND} --dir ."]\n\`\`\`\n`,
      sh("pnpm install --frozen-lockfile"),
      sh("pnpm --filter @gittopo/action bundle"),
      sh("pnpm -r --filter gittopo --filter gittopo-mcp publish"),
      sh('npm deprecate gittopo@0.1.0 "Broken release. Use 0.1.1."'),
      sh("npm view gittopo version"),
      "```yaml\n- uses: reasonbuilds/gittopo-oss/action@abc\n```\n",
      "The gittopo package holds the command line tool.\n",
      "Pass `--ir gittopo.graph.json` and read `gittopo.graph.json`.\n",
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
