import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { ANALYZER_VERSION, analyzeRepository } from "@gittopo/analyzer";
import {
  type GraphIR,
  type GraphNode,
  assertZeroSourceCodeEgress,
  computeBlastRadius,
  detectCycles,
  generateCompactAgentContext,
  generateFixPrompts,
  parseGraphIR,
  scoreRepoHealth,
} from "@gittopo/graph-ir";
import { detectRepoMetadata } from "./git-meta.js";

export interface CliIO {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

const DEFAULT_IO: CliIO = {
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
};

function printUsage(io: CliIO): void {
  io.stdout(`GitTopo CLI v${ANALYZER_VERSION}

Usage:
  gittopo [--json] [--max-files n] [--fail-below n]
  gittopo score [dir] [--json] [--max-files n] [--fail-below n]
  gittopo context [dir] [--out path] [--max-files n]
  gittopo analyze [dir] [--out path] [--owner o] [--name n] [--sha s] [--branch b] [--redact] [--dry-run] [--max-files n]
  gittopo blast <graph.json> --changed <file1,file2> [--hops 3] [--downstream-hops 1] [--include-utilities] [--json]
  gittopo check [dir] [--fail-on-cycles] [--include-utilities] [--max-files n] [--json]

Options:
  -h, --help      Show help
  -v, --version   Show CLI version`);
}

function summarizeGraphIR(ir: GraphIR, elapsedMs: number): string[] {
  const routes = ir.nodes.filter((n) => n.kind === "route").length;
  const apiRoutes = ir.nodes.filter(
    (n) => n.kind === "api_route" || n.kind === "server_action",
  ).length;
  const tables = ir.nodes.filter((n) => n.kind === "db_table").length;
  const sdks = ir.nodes.filter((n) => n.kind === "external_sdk").length;
  const utilities = ir.nodes.filter((n) => n.isUtility === true || n.kind === "utility").length;

  return [
    `GitTopo Analysis Complete (${elapsedMs}ms)`,
    `  Repo:      ${ir.repo.owner}/${ir.repo.name} @ ${ir.repo.commitSha.slice(0, 12)}`,
    `  Schema:    GraphIR v${ir.schemaVersion} (redacted=${ir.redacted}, zero-egress=verified)`,
    `  Files:     ${ir.stats.totalFiles}${ir.stats.truncated ? " (truncated)" : ""}`,
    `  Nodes:     ${ir.stats.totalNodes} (${routes} routes, ${apiRoutes} api/actions, ${tables} db tables, ${sdks} external SDKs, ${utilities} utilities)`,
    `  Edges:     ${ir.stats.totalEdges}`,
    `  Domains:   ${ir.domains.length} (${ir.domains.map((d) => d.label).join(", ") || "none"})`,
  ];
}

function formatNodeDisplay(node: GraphNode | undefined, fallbackId: string): string {
  if (!node) return fallbackId;
  return node.filePath ? `${node.filePath} (${node.kind})` : `${node.label} (${node.kind})`;
}

export async function runAnalyzeCommand(args: string[], io: CliIO = DEFAULT_IO): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        out: { type: "string", short: "o" },
        owner: { type: "string" },
        name: { type: "string" },
        sha: { type: "string" },
        branch: { type: "string" },
        redact: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        "max-files": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  if (parsed.values.help) {
    printUsage(io);
    return 0;
  }

  const targetDir = path.resolve(parsed.positionals[0] ?? ".");
  const detected = detectRepoMetadata(targetDir);

  const owner = typeof parsed.values.owner === "string" ? parsed.values.owner : detected.owner;
  const name = typeof parsed.values.name === "string" ? parsed.values.name : detected.name;
  const commitSha = typeof parsed.values.sha === "string" ? parsed.values.sha : detected.commitSha;
  const defaultBranch =
    typeof parsed.values.branch === "string" ? parsed.values.branch : detected.defaultBranch;
  const redact = Boolean(parsed.values.redact);
  const dryRun = Boolean(parsed.values["dry-run"]);

  let maxFiles: number | undefined;
  if (typeof parsed.values["max-files"] === "string") {
    const n = Number.parseInt(parsed.values["max-files"], 10);
    if (!Number.isFinite(n) || n <= 0) {
      io.stderr("Error: --max-files must be a positive integer");
      return 1;
    }
    maxFiles = n;
  }

  const startedAt = Date.now();
  const ir = await analyzeRepository({
    rootDir: targetDir,
    owner,
    name,
    commitSha,
    defaultBranch,
    redact,
    ...(maxFiles !== undefined ? { maxFiles } : {}),
  });

  // Explicit egress boundary validation prior to printing or writing
  assertZeroSourceCodeEgress(ir);
  const validated = parseGraphIR(ir);
  const elapsedMs = Date.now() - startedAt;

  if (dryRun) {
    for (const line of summarizeGraphIR(validated, elapsedMs)) {
      io.stdout(line);
    }
    const samplePayload = {
      schemaVersion: validated.schemaVersion,
      repo: validated.repo,
      redacted: validated.redacted,
      stats: validated.stats,
      sampleDomains: validated.domains.slice(0, 3),
      sampleNodes: validated.nodes.slice(0, 3),
      sampleEdges: validated.edges.slice(0, 3),
    };
    io.stdout("\nDry-run sample payload (no file written):");
    io.stdout(JSON.stringify(samplePayload, null, 2));
    return 0;
  }

  const outArg = typeof parsed.values.out === "string" ? parsed.values.out : "gittopo.graph.json";
  const serialized = `${JSON.stringify(validated, null, 2)}\n`;

  if (outArg === "-") {
    io.stdout(serialized.trimEnd());
    return 0;
  }

  const outPath = path.resolve(outArg);
  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, serialized, "utf8");

  for (const line of summarizeGraphIR(validated, elapsedMs)) {
    io.stdout(line);
  }
  io.stdout(`  Output:    ${outPath}`);
  return 0;
}

export async function runBlastCommand(args: string[], io: CliIO = DEFAULT_IO): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        changed: { type: "string", multiple: true },
        hops: { type: "string", default: "3" },
        "downstream-hops": { type: "string", default: "1" },
        "include-utilities": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  if (parsed.values.help) {
    printUsage(io);
    return 0;
  }

  const graphPath = parsed.positionals[0];
  if (!graphPath) {
    io.stderr("Error: missing <graph.json> positional argument");
    return 1;
  }

  const rawChangedValues = Array.isArray(parsed.values.changed) ? parsed.values.changed : [];
  const changedInputs = rawChangedValues
    .flatMap((val) => (typeof val === "string" ? val.split(",") : []))
    .map((s) => s.trim())
    .filter(Boolean);

  if (changedInputs.length === 0) {
    io.stderr("Error: --changed <file1,file2> is required");
    return 1;
  }

  const hops = Number.parseInt(String(parsed.values.hops ?? "3"), 10);
  const downstreamHops = Number.parseInt(String(parsed.values["downstream-hops"] ?? "1"), 10);
  if (
    !Number.isFinite(hops) ||
    hops < 0 ||
    !Number.isFinite(downstreamHops) ||
    downstreamHops < 0
  ) {
    io.stderr("Error: --hops and --downstream-hops must be non-negative integers");
    return 1;
  }

  let ir: GraphIR;
  try {
    const raw = await readFile(path.resolve(graphPath), "utf8");
    ir = parseGraphIR(JSON.parse(raw));
  } catch (err) {
    io.stderr(`Error loading graph IR: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const nodeMap = new Map<string, GraphNode>(ir.nodes.map((n) => [n.id, n]));
  const filePathToNodeId = new Map<string, string>();
  for (const node of ir.nodes) {
    if (node.filePath) {
      filePathToNodeId.set(node.filePath.replace(/^\/+/, ""), node.id);
    }
  }

  const matchedIds = new Set<string>();
  const unmatched: string[] = [];

  for (const item of changedInputs) {
    const normalized = item.replace(/^\.\//, "").replace(/^\/+/, "");
    if (nodeMap.has(item)) {
      matchedIds.add(item);
    } else if (nodeMap.has(`file:${normalized}`)) {
      matchedIds.add(`file:${normalized}`);
    } else {
      const byPath = filePathToNodeId.get(normalized);
      if (byPath) {
        matchedIds.add(byPath);
      } else {
        unmatched.push(item);
      }
    }
  }

  if (matchedIds.size === 0) {
    io.stderr(`Error: none of the changed paths matched nodes in graph (${unmatched.join(", ")})`);
    return 1;
  }

  const result = computeBlastRadius(ir, {
    changedNodeIds: [...matchedIds],
    maxUpstreamHops: hops,
    maxDownstreamHops: downstreamHops,
    includeUtilities: Boolean(parsed.values["include-utilities"]),
  });

  if (parsed.values.json) {
    io.stdout(JSON.stringify(result, null, 2));
    return 0;
  }

  const domainMap = new Map(ir.domains.map((d) => [d.id, d.label]));
  io.stdout("GitTopo Blast Radius Report");
  io.stdout(`  Risk Level:         ${result.riskLevel.toUpperCase()}`);
  io.stdout(
    `  Changed Nodes:      ${result.changedNodeIds.map((id) => formatNodeDisplay(nodeMap.get(id), id)).join(", ")}`,
  );
  io.stdout(
    `  Impacted Subgraph:  ${result.subgraphNodeIds.length} nodes, ${result.subgraphEdgeIds.length} edges (upstream<=${hops}, downstream<=${downstreamHops})`,
  );
  io.stdout(
    `  Impacted Routes:    ${result.impactedRoutes.length > 0 ? result.impactedRoutes.map((id) => formatNodeDisplay(nodeMap.get(id), id)).join(", ") : "none"}`,
  );
  io.stdout(
    `  Impacted APIs:      ${result.impactedApiRoutes.length > 0 ? result.impactedApiRoutes.map((id) => formatNodeDisplay(nodeMap.get(id), id)).join(", ") : "none"}`,
  );
  io.stdout(
    `  Impacted DB Tables: ${result.impactedTables.length > 0 ? result.impactedTables.map((id) => nodeMap.get(id)?.label ?? id).join(", ") : "none"}`,
  );
  io.stdout(
    `  Impacted SDKs:      ${result.impactedExternals.length > 0 ? result.impactedExternals.map((id) => nodeMap.get(id)?.label ?? id).join(", ") : "none"}`,
  );
  io.stdout(
    `  Crossed Domains:    ${result.crossedDomains.length > 0 ? result.crossedDomains.map((d) => domainMap.get(d) ?? d).join(", ") : "none"}`,
  );

  if (unmatched.length > 0) {
    io.stderr(`Warning: unmatched changed paths ignored: ${unmatched.join(", ")}`);
  }

  return 0;
}

export async function runCheckCommand(args: string[], io: CliIO = DEFAULT_IO): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        "fail-on-cycles": { type: "boolean", default: false },
        "include-utilities": { type: "boolean", default: false },
        "max-files": { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  if (parsed.values.help) {
    printUsage(io);
    return 0;
  }

  const targetDir = path.resolve(parsed.positionals[0] ?? ".");
  const detected = detectRepoMetadata(targetDir);
  const failOnCycles = Boolean(parsed.values["fail-on-cycles"]);
  const includeUtilities = Boolean(parsed.values["include-utilities"]);

  let maxFiles: number | undefined;
  if (typeof parsed.values["max-files"] === "string") {
    const n = Number.parseInt(parsed.values["max-files"], 10);
    if (!Number.isFinite(n) || n <= 0) {
      io.stderr("Error: --max-files must be a positive integer");
      return 1;
    }
    maxFiles = n;
  }

  const startedAt = Date.now();
  const ir = await analyzeRepository({
    rootDir: targetDir,
    owner: detected.owner,
    name: detected.name,
    commitSha: detected.commitSha,
    defaultBranch: detected.defaultBranch,
    ...(maxFiles !== undefined ? { maxFiles } : {}),
  });
  const elapsedMs = Date.now() - startedAt;

  const cycleReport = detectCycles(ir, { excludeUtilities: !includeUtilities });
  const nodeMap = new Map(ir.nodes.map((n) => [n.id, n]));

  let crossDomainEdges = 0;
  for (const edge of ir.edges) {
    const src = nodeMap.get(edge.source);
    const tgt = nodeMap.get(edge.target);
    if (src?.domainId && tgt?.domainId && src.domainId !== tgt.domainId) {
      crossDomainEdges += 1;
    }
  }

  const summary = {
    repo: `${ir.repo.owner}/${ir.repo.name}`,
    elapsedMs,
    files: ir.stats.totalFiles,
    nodes: ir.stats.totalNodes,
    edges: ir.stats.totalEdges,
    domains: ir.domains.length,
    crossDomainEdges,
    hasCycles: cycleReport.hasCycles,
    cycleCount: cycleReport.cycles.length,
    cycles: cycleReport.cycles.map((scc) => scc.map((id) => nodeMap.get(id)?.filePath ?? id)),
  };

  if (parsed.values.json) {
    io.stdout(JSON.stringify(summary, null, 2));
  } else {
    io.stdout(`GitTopo Boundary Health Check (${elapsedMs}ms)`);
    io.stdout(`  Repo:               ${summary.repo}`);
    io.stdout(
      `  Graph:              ${summary.files} files, ${summary.nodes} nodes, ${summary.edges} edges, ${summary.domains} domains`,
    );
    io.stdout(`  Cross-Domain Edges: ${summary.crossDomainEdges}`);
    io.stdout(
      `  Circular Deps:      ${summary.cycleCount === 0 ? "0 (clean)" : `${summary.cycleCount} cycle(s) detected`}`,
    );
    for (let i = 0; i < summary.cycles.length; i++) {
      const cycle = summary.cycles[i];
      if (cycle) {
        io.stdout(`    ${i + 1}. ${cycle.join(" <-> ")}`);
      }
    }
    io.stdout(`  Status:             ${summary.hasCycles ? "WARN (cycles found)" : "HEALTHY"}`);
  }

  if (failOnCycles && cycleReport.hasCycles) {
    return 1;
  }
  return 0;
}

export async function runScoreCommand(args: string[], io: CliIO = DEFAULT_IO): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        "max-files": { type: "string" },
        "fail-below": { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  if (parsed.values.help) {
    printUsage(io);
    return 0;
  }

  let maxFiles: number | undefined;
  if (typeof parsed.values["max-files"] === "string") {
    const n = Number.parseInt(parsed.values["max-files"], 10);
    if (!Number.isFinite(n) || n <= 0) {
      io.stderr("Error: --max-files must be a positive integer");
      return 1;
    }
    maxFiles = n;
  }

  let failBelow: number | undefined;
  if (typeof parsed.values["fail-below"] === "string") {
    const n = Number.parseInt(parsed.values["fail-below"], 10);
    if (!Number.isFinite(n) || n < 0 || n > 100) {
      io.stderr("Error: --fail-below must be an integer between 0 and 100");
      return 1;
    }
    failBelow = n;
  }

  const targetDir = path.resolve(parsed.positionals[0] ?? ".");
  const detected = detectRepoMetadata(targetDir);

  const startedAt = Date.now();
  const ir = await analyzeRepository({
    rootDir: targetDir,
    owner: detected.owner,
    name: detected.name,
    commitSha: detected.commitSha,
    defaultBranch: detected.defaultBranch,
    ...(maxFiles !== undefined ? { maxFiles } : {}),
  });
  const elapsedMs = Date.now() - startedAt;

  const health = scoreRepoHealth(ir);
  const fixPrompts = generateFixPrompts(ir, health);

  if (parsed.values.json) {
    io.stdout(
      JSON.stringify(
        {
          repo: {
            owner: ir.repo.owner,
            name: ir.repo.name,
            commitSha: ir.repo.commitSha,
          },
          elapsedMs,
          health,
          fixPrompts,
        },
        null,
        2,
      ),
    );
  } else {
    const m = health.metrics;
    const aiLabel = m.aiSdksDetected.length > 0 ? m.aiSdksDetected.join(", ") : "none";

    io.stdout(`GitTopo Architecture Health Scorecard (${elapsedMs}ms)`);
    io.stdout(`  Repo:     ${ir.repo.owner}/${ir.repo.name} @ ${ir.repo.commitSha.slice(0, 12)}`);
    io.stdout(`  Score:    ${health.score}/100 (Grade ${health.grade})`);
    io.stdout(`  Summary:  ${health.summary}`);
    io.stdout("");
    io.stdout("Metrics");
    io.stdout(
      `  Files: ${m.totalFiles} | Routes & APIs: ${m.totalRoutes} | DB Tables: ${m.totalTables} | AI SDKs: ${aiLabel}`,
    );
    io.stdout(
      `  Boundary Leaks: ${m.clientToServerLeaks} | Circular Deps: ${m.circularDeps} | High-Impact Files: ${m.highBlastRadiusFiles} | Cross-Domain Edges: ${m.crossDomainEdges}`,
    );
    io.stdout("");
    io.stdout("Top Issues");
    if (health.issues.length === 0) {
      io.stdout("  None detected. Architecture boundaries look clean.");
    } else {
      const topIssues = health.issues.slice(0, 5);
      for (let i = 0; i < topIssues.length; i++) {
        const issue = topIssues[i];
        if (!issue) continue;
        const ptsText = issue.pointsDeducted > 0 ? ` (-${issue.pointsDeducted} pts)` : "";
        io.stdout(`  ${i + 1}. [${issue.severity.toUpperCase()}]${ptsText} ${issue.title}`);
        io.stdout(`     ${issue.summary}`);
      }
      if (health.issues.length > topIssues.length) {
        io.stdout(`  ... and ${health.issues.length - topIssues.length} more issue(s)`);
      }
    }

    const previewPrompt = fixPrompts[0];
    if (previewPrompt) {
      io.stdout("");
      io.stdout(
        `Free Fix Prompt Preview (1 of ${fixPrompts.length}) - paste into Claude Code or Cursor:`,
      );
      io.stdout(`  Title:  ${previewPrompt.title}`);
      io.stdout(`  Impact: ${previewPrompt.estimatedImpact}`);
      io.stdout("  ---");
      for (const line of previewPrompt.prompt.split("\n")) {
        io.stdout(line.length > 0 ? `  ${line}` : "");
      }
      io.stdout("  ---");
    }

    io.stdout("");
    io.stdout("Next Steps");
    io.stdout("  Generate CLAUDE.md guardrails:  npx gittopo context --out CLAUDE.md");
    io.stdout("  Explore map & full fix pack:    https://gittopo.com");
  }

  if (failBelow !== undefined && health.score < failBelow) {
    return 1;
  }
  return 0;
}

export async function runContextCommand(args: string[], io: CliIO = DEFAULT_IO): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        out: { type: "string", short: "o" },
        "max-files": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  if (parsed.values.help) {
    printUsage(io);
    return 0;
  }

  let maxFiles: number | undefined;
  if (typeof parsed.values["max-files"] === "string") {
    const n = Number.parseInt(parsed.values["max-files"], 10);
    if (!Number.isFinite(n) || n <= 0) {
      io.stderr("Error: --max-files must be a positive integer");
      return 1;
    }
    maxFiles = n;
  }

  const targetDir = path.resolve(parsed.positionals[0] ?? ".");
  const detected = detectRepoMetadata(targetDir);

  const ir = await analyzeRepository({
    rootDir: targetDir,
    owner: detected.owner,
    name: detected.name,
    commitSha: detected.commitSha,
    defaultBranch: detected.defaultBranch,
    ...(maxFiles !== undefined ? { maxFiles } : {}),
  });

  const health = scoreRepoHealth(ir);
  const contextMarkdown = generateCompactAgentContext(ir, health);
  const outArg = typeof parsed.values.out === "string" ? parsed.values.out : undefined;

  if (!outArg || outArg === "-") {
    io.stdout(contextMarkdown);
    return 0;
  }

  const outPath = path.resolve(outArg);
  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, `${contextMarkdown}\n`, "utf8");
  const lineCount = contextMarkdown.split("\n").length;
  io.stdout(`Wrote compact architecture context (${lineCount} lines) to ${outPath}`);
  return 0;
}

export async function runCli(argv: string[], io: CliIO = DEFAULT_IO): Promise<number> {
  const [command, ...rest] = argv;

  if (!command) {
    return runScoreCommand([], io);
  }

  if (command === "--help" || command === "-h" || command === "help") {
    printUsage(io);
    return 0;
  }

  if (command === "--version" || command === "-v") {
    io.stdout(ANALYZER_VERSION);
    return 0;
  }

  if (command === "score") {
    return runScoreCommand(rest, io);
  }

  if (command === "context") {
    return runContextCommand(rest, io);
  }

  if (command === "analyze") {
    return runAnalyzeCommand(rest, io);
  }

  if (command === "blast") {
    return runBlastCommand(rest, io);
  }

  if (command === "check") {
    return runCheckCommand(rest, io);
  }

  if (command.startsWith("-")) {
    return runScoreCommand(argv, io);
  }

  io.stderr(`Error: unknown command "${command}". Run "gittopo --help" for usage.`);
  return 1;
}
