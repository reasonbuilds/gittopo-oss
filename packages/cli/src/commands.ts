import { constants } from "node:fs";
import {
  type FileHandle,
  access,
  mkdir,
  open,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  ANALYZER_VERSION,
  UnreadableIgnoreFileError,
  analyzeRepositoryWithCoverage,
  parseWholeNumber,
} from "@gittopo/analyzer";
import {
  GITTOPO_CLI_COMMAND,
  type GraphIR,
  type GraphNode,
  type RunCoverage,
  areaDisplayName,
  areaDisplayNames,
  assertZeroSourceCodeEgress,
  computeBlastRadius,
  describeTableQueryEvidence,
  detectCycles,
  fileLimitNotice,
  generateCompactAgentContext,
  generateFixPrompts,
  parseGraphIR,
  runCoverageNotices,
  scoreRepoHealth,
  sharedHelperIds,
} from "@gittopo/graph-ir";
import { detectRepoMetadata } from "./git-meta.js";

export interface CliIO {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  /** Where GITTOPO_REDACT_KEY is read. Defaults to the process environment. */
  env?: NodeJS.ProcessEnv;
  /** The command that runs this CLI for the user, used in printed texts. */
  command?: string;
}

const CONTEXT_START = "<!-- gittopo-context:start -->";
const CONTEXT_END = "<!-- gittopo-context:end -->";

const DEFAULT_IO: CliIO = {
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
};

function commandOf(io: CliIO): string {
  return io.command ?? GITTOPO_CLI_COMMAND;
}

const WHOLE_NUMBER_OPTIONS = ["--max-files", "--fail-below", "--hops", "--downstream-hops"];

function describeArgError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const ambiguous = /^Option '(--[a-z-]+)' argument is ambiguous/.exec(message);
  const option = ambiguous?.[1];
  if (option && WHOLE_NUMBER_OPTIONS.includes(option)) {
    return `${option} must be a non-negative whole number`;
  }
  return message;
}

function failUsage(io: CliIO, err: unknown): number {
  io.stderr(`Error: ${describeArgError(err)}`);
  return 1;
}

function wholeNumberOption(raw: unknown, option: string): number | undefined {
  return typeof raw === "string" ? parseWholeNumber(raw, option) : undefined;
}

function printUsage(io: CliIO): void {
  const command = commandOf(io);
  io.stdout(`GitTopo CLI v${ANALYZER_VERSION}

Usage:
  ${command} [--json] [--max-files n] [--fail-below n]
  ${command} score [dir] [--json] [--max-files n] [--fail-below n]
  ${command} context [dir] [--out path] [--max-files n]
  ${command} analyze [dir] [--out path] [--owner o] [--name n] [--sha s] [--branch b] [--redact] [--dry-run] [--max-files n]
  ${command} blast <graph.json> --changed <file1,file2> [--hops n] [--downstream-hops n] [--json]
  ${command} check [dir] [--fail-on-cycles] [--include-utilities] [--max-files n] [--json]

Options:
  --redact             On analyze, hide every name with a keyed hash. The key is read from GITTOPO_REDACT_KEY.
  --include-utilities  On check, include a true shared helper in the loop check. Does not change which files change impact lists.
  --max-files n        Read at most n code files (default: all); dropped files are reported
  -h, --help           Show help
  -v, --version        Show CLI version`);
}

const REDACT_WITHOUT_KEY =
  "GITTOPO_REDACT_KEY is not set, so this run hid names with a key of its own. Its ids match no other run, so maps cannot be compared. Set GITTOPO_REDACT_KEY to the same secret value on every run to keep ids the same.";

function likelyQuerySummary(ir: GraphIR): string | undefined {
  const count = ir.edges.filter(
    (edge) => edge.kind === "db_query" && edge.confidence === "inferred",
  ).length;
  return count ? `Likely database query links (not proven): ${count}` : undefined;
}

function summarizeGraphIR(ir: GraphIR, elapsedMs: number, unlinkedDatabaseCalls: number): string[] {
  const routes = ir.nodes.filter((n) => n.kind === "route").length;
  const apiRoutes = ir.nodes.filter(
    (n) => n.kind === "api_route" || n.kind === "server_action",
  ).length;
  const tables = ir.nodes.filter((n) => n.kind === "db_table").length;
  const sdks = ir.nodes.filter((n) => n.kind === "external_sdk").length;
  const utilities = sharedHelperIds(ir).size;
  const likely = likelyQuerySummary(ir);

  return [
    `GitTopo Analysis Complete (${elapsedMs}ms)`,
    `  Repo:      ${ir.repo.owner}/${ir.repo.name} @ ${ir.repo.commitSha.slice(0, 12)}`,
    `  Schema:    GraphIR v${ir.schemaVersion} (redacted=${ir.redacted}, zero-egress=verified)`,
    `  Files:     ${ir.stats.totalFiles}${ir.stats.truncated ? " (truncated)" : ""}`,
    `  Nodes:     ${ir.stats.totalNodes} (${routes} routes, ${apiRoutes} api/actions, ${tables} db tables, ${sdks} external SDKs, ${utilities} utilities)`,
    `  Edges:     ${ir.stats.totalEdges}`,
    ...(likely ? [`  ${likely}`] : []),
    `  Possible database calls without a table link: ${unlinkedDatabaseCalls}`,
    `  Domains:   ${ir.domains.length} (${[...areaDisplayNames(ir.domains).values()].join(", ") || "none"})`,
  ];
}

/** The names behind the counts of a run that has names: files, settings files and packages. */
function runCoverageNames(coverage: RunCoverage): string[] {
  return [
    ...(coverage.unparsedFiles.length > 0
      ? [`  Code files with a syntax error: ${coverage.unparsedFiles.join(", ")}`]
      : []),
    ...(coverage.unreadableTsconfigs.length > 0
      ? [`  tsconfig.json files that could not be read: ${coverage.unreadableTsconfigs.join(", ")}`]
      : []),
    ...(coverage.unmatchedPackages.length > 0
      ? [`  Outside packages with no known service: ${coverage.unmatchedPackages.join(", ")}`]
      : []),
  ];
}

function runCoverageFields(ir: GraphIR, coverage: RunCoverage) {
  const coverageNotices = runCoverageNotices(ir, coverage);
  return coverageNotices.length > 0 ? { coverage, coverageNotices } : {};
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
    return failUsage(io, err);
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
  const redactKey = redact ? (io.env ?? process.env).GITTOPO_REDACT_KEY : undefined;
  const dryRun = Boolean(parsed.values["dry-run"]);

  let maxFiles: number | undefined;
  try {
    maxFiles = wholeNumberOption(parsed.values["max-files"], "--max-files");
  } catch (err) {
    return failUsage(io, err);
  }

  const startedAt = Date.now();
  let unlinkedDatabaseCalls = 0;
  const { ir, droppedCodeFiles, coverage } = await analyzeRepositoryWithCoverage({
    rootDir: targetDir,
    owner,
    name,
    commitSha,
    ...(defaultBranch ? { defaultBranch } : {}),
    redact,
    ...(redactKey ? { redactKey } : {}),
    onReport: (report) => {
      unlinkedDatabaseCalls = report.unlinkedDatabaseCalls;
    },
    ...(maxFiles !== undefined ? { maxFiles } : {}),
  });

  // Explicit egress boundary validation prior to printing or writing
  assertZeroSourceCodeEgress(ir);
  const validated = parseGraphIR(ir);
  const notice = fileLimitNotice(validated, droppedCodeFiles);
  const coverageLines = [
    ...runCoverageNotices(validated, coverage),
    ...(validated.redacted ? [] : runCoverageNames(coverage)),
  ];
  if (redact && !redactKey) io.stderr(REDACT_WITHOUT_KEY);
  const elapsedMs = Date.now() - startedAt;

  if (dryRun) {
    for (const line of summarizeGraphIR(validated, elapsedMs, unlinkedDatabaseCalls)) {
      io.stdout(line);
    }
    if (notice) io.stdout(notice);
    for (const line of coverageLines) io.stdout(line);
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
    const likely = likelyQuerySummary(validated);
    if (likely) io.stderr(likely);
    if (unlinkedDatabaseCalls)
      io.stderr(`Possible database calls without a table link: ${unlinkedDatabaseCalls}`);
    io.stdout(serialized.trimEnd());
    if (notice) io.stderr(notice);
    for (const line of coverageLines) io.stderr(line);
    return 0;
  }

  const outPath = path.resolve(outArg);
  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, serialized, "utf8");

  for (const line of summarizeGraphIR(validated, elapsedMs, unlinkedDatabaseCalls)) {
    io.stdout(line);
  }
  io.stdout(`  Output:    ${outPath}`);
  if (notice) io.stdout(notice);
  for (const line of coverageLines) io.stdout(line);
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
        hops: { type: "string" },
        "downstream-hops": { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    return failUsage(io, err);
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

  let hops: number;
  let downstreamHops: number;
  try {
    hops = parseWholeNumber(String(parsed.values.hops ?? "3"), "--hops");
    downstreamHops = parseWholeNumber(
      String(parsed.values["downstream-hops"] ?? "1"),
      "--downstream-hops",
    );
  } catch (err) {
    return failUsage(io, err);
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

  const notice = fileLimitNotice(ir);
  const coverageNotices = runCoverageNotices(ir);
  if (matchedIds.size === 0) {
    io.stderr(`Error: none of the changed paths matched nodes in graph (${unmatched.join(", ")})`);
    if (notice) io.stderr(notice);
    for (const line of coverageNotices) io.stderr(line);
    return 1;
  }

  const result = computeBlastRadius(ir, {
    changedNodeIds: [...matchedIds],
    ...(parsed.values.hops !== undefined && { maxUpstreamHops: hops }),
    ...(parsed.values["downstream-hops"] !== undefined && { maxDownstreamHops: downstreamHops }),
  });

  if (parsed.values.json) {
    io.stdout(
      JSON.stringify(
        {
          ...result,
          ...(notice ? { notice } : {}),
          ...(coverageNotices.length > 0 ? { coverageNotices } : {}),
        },
        null,
        2,
      ),
    );
    if (notice) io.stderr(notice);
    for (const line of coverageNotices) io.stderr(line);
    if (notice && unmatched.length > 0) {
      io.stderr(`Warning: unmatched changed paths ignored: ${unmatched.join(", ")}`);
    }
    return 0;
  }

  const domainNames = areaDisplayNames(ir.domains);
  io.stdout("GitTopo Blast Radius Report");
  io.stdout(`  Risk Level:         ${result.riskLevel.toUpperCase()}`);
  if (result.tableQueryEvidence) io.stdout(`  ${result.tableQueryEvidence.riskNote}`);
  io.stdout(
    `  Changed Nodes:      ${result.changedNodeIds.map((id) => formatNodeDisplay(nodeMap.get(id), id)).join(", ")}`,
  );
  io.stdout(
    `  Impacted Subgraph:  ${result.subgraphNodeIds.length} nodes, ${result.subgraphEdgeIds.length} edges`,
  );
  for (const [direction, limit] of Object.entries(result.hopLimits ?? {})) {
    io.stdout(
      `  ${direction} step limit: ${limit.maxHops} (${limit.truncated ? "stopped before following all connections" : "no connections cut"})`,
    );
  }
  io.stdout(
    `  Impacted Routes:    ${result.impactedRoutes.length > 0 ? result.impactedRoutes.map((id) => formatNodeDisplay(nodeMap.get(id), id)).join(", ") : "none"}`,
  );
  io.stdout(
    `  Impacted APIs:      ${result.impactedApiRoutes.length > 0 ? result.impactedApiRoutes.map((id) => formatNodeDisplay(nodeMap.get(id), id)).join(", ") : "none"}`,
  );
  io.stdout(
    `  Impacted DB Tables: ${
      result.impactedTables.length > 0
        ? result.impactedTables
            .map((id) => {
              const label = nodeMap.get(id)?.label ?? id;
              const note = describeTableQueryEvidence(result.tableQueryEvidence, id);
              return note ? `${label} (${note})` : label;
            })
            .join(", ")
        : "none"
    }`,
  );
  io.stdout(
    `  Impacted SDKs:      ${result.impactedExternals.length > 0 ? result.impactedExternals.map((id) => nodeMap.get(id)?.label ?? id).join(", ") : "none"}`,
  );
  io.stdout(
    `  Crossed Domains:    ${result.crossedDomains.length > 0 ? result.crossedDomains.map((d) => areaDisplayName(domainNames, d)).join(", ") : "none"}`,
  );
  if (result.testImpact) {
    io.stdout(
      `  Tests Touched:      ${result.testImpact.nodeIds.map((id) => formatNodeDisplay(nodeMap.get(id), id)).join(", ")}`,
    );
    io.stdout(`  ${result.testImpact.note}`);
  }
  const buildTime = result.buildTimeImpact;
  if (buildTime) {
    io.stdout(
      `  Build-time Impact:  ${buildTime.nodeIds.length > 0 ? buildTime.nodeIds.map((id) => formatNodeDisplay(nodeMap.get(id), id)).join(", ") : "none"}`,
    );
    io.stdout(`  ${buildTime.note}`);
    if (buildTime.hopLimit) {
      io.stdout(
        `  build-time step limit: ${buildTime.hopLimit.maxHops} (${buildTime.hopLimit.truncated ? "stopped before following all connections" : "no connections cut"})`,
      );
    }
  }
  if (notice) io.stdout(notice);
  for (const line of coverageNotices) io.stdout(line);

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
    return failUsage(io, err);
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
  try {
    maxFiles = wholeNumberOption(parsed.values["max-files"], "--max-files");
  } catch (err) {
    return failUsage(io, err);
  }

  const startedAt = Date.now();
  const { ir, droppedCodeFiles, coverage } = await analyzeRepositoryWithCoverage({
    rootDir: targetDir,
    owner: detected.owner,
    name: detected.name,
    commitSha: detected.commitSha,
    ...(detected.defaultBranch ? { defaultBranch: detected.defaultBranch } : {}),
    ...(maxFiles !== undefined ? { maxFiles } : {}),
  });
  const elapsedMs = Date.now() - startedAt;

  const notice = fileLimitNotice(ir, droppedCodeFiles);
  const coverageNotices = runCoverageNotices(ir, coverage);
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
    io.stdout(
      JSON.stringify(
        {
          ...summary,
          ...(notice ? { droppedCodeFiles, notice } : {}),
          ...runCoverageFields(ir, coverage),
        },
        null,
        2,
      ),
    );
    if (notice) io.stderr(notice);
    for (const line of coverageNotices) io.stderr(line);
  } else {
    io.stdout(`GitTopo Boundary Check (${elapsedMs}ms)`);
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
    io.stdout(`  Status:             ${summary.hasCycles ? "WARN (cycles found)" : "PASS"}`);
    if (notice) io.stdout(notice);
    for (const line of coverageNotices) io.stdout(line);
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
    return failUsage(io, err);
  }

  if (parsed.values.help) {
    printUsage(io);
    return 0;
  }

  let maxFiles: number | undefined;
  try {
    maxFiles = wholeNumberOption(parsed.values["max-files"], "--max-files");
  } catch (err) {
    return failUsage(io, err);
  }

  let failBelow: number | undefined;
  try {
    failBelow = wholeNumberOption(parsed.values["fail-below"], "--fail-below");
  } catch (err) {
    return failUsage(io, err);
  }
  if (failBelow !== undefined && failBelow > 100) {
    io.stderr("Error: --fail-below must be a whole number from 0 to 100");
    return 1;
  }

  const targetDir = path.resolve(parsed.positionals[0] ?? ".");
  const detected = detectRepoMetadata(targetDir);

  const startedAt = Date.now();
  const { ir, droppedCodeFiles, coverage } = await analyzeRepositoryWithCoverage({
    rootDir: targetDir,
    owner: detected.owner,
    name: detected.name,
    commitSha: detected.commitSha,
    ...(detected.defaultBranch ? { defaultBranch: detected.defaultBranch } : {}),
    ...(maxFiles !== undefined ? { maxFiles } : {}),
  });
  const elapsedMs = Date.now() - startedAt;

  const notice = fileLimitNotice(ir, droppedCodeFiles);
  const coverageNotices = runCoverageNotices(ir, coverage);
  const health = scoreRepoHealth(ir);
  const fixPrompts = generateFixPrompts(ir, health, { command: commandOf(io) });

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
          ...(notice ? { droppedCodeFiles, notice } : {}),
          ...runCoverageFields(ir, coverage),
        },
        null,
        2,
      ),
    );
    if (notice) io.stderr(notice);
    for (const line of coverageNotices) io.stderr(line);
  } else {
    const m = health.metrics;
    const aiLabel = m.aiSdksDetected.length > 0 ? m.aiSdksDetected.join(", ") : "none";

    io.stdout(`GitTopo Architecture Audit (${elapsedMs}ms)`);
    io.stdout(`  Repo:     ${ir.repo.owner}/${ir.repo.name} @ ${ir.repo.commitSha.slice(0, 12)}`);
    io.stdout(`  Score:    ${health.score}/100 (Grade ${health.grade})`);
    io.stdout(`  Summary:  ${health.summary}`);
    if (notice) io.stdout(notice);
    for (const line of coverageNotices) io.stdout(line);
    io.stdout("");
    io.stdout("Metrics");
    io.stdout(
      `  Files: ${m.totalFiles} | Routes & APIs: ${m.totalRoutes} | DB Tables: ${m.totalTables} | AI SDKs: ${aiLabel}`,
    );
    io.stdout(
      `  Boundary Leaks: ${m.clientToServerLeaks}${m.likelyClientToServerLeaks ? ` (${m.likelyClientToServerLeaks} based only on likely database queries, not proven)` : ""} | Circular Deps: ${m.circularDeps} | High-Impact Files: ${m.highBlastRadiusFiles} | Cross-Domain Edges: ${m.crossDomainEdges}`,
    );
    io.stdout("");
    io.stdout("Issues");
    if (health.issues.length === 0) {
      io.stdout("  None detected.");
    } else {
      const topIssues = health.issues.slice(0, 5);
      for (let i = 0; i < topIssues.length; i++) {
        const issue = topIssues[i];
        if (!issue) continue;
        io.stdout(`  ${i + 1}. [${issue.severity.toUpperCase()}] ${issue.title}`);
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
        `Refactoring Prompt (1 of ${fixPrompts.length}) — Claude Code, Codex, and MCP agents:`,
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
    io.stdout(`  Export CLAUDE.md rules:  ${commandOf(io)} context --out CLAUDE.md`);
    io.stdout("  Interactive map:         https://gittopo.com");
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
    return failUsage(io, err);
  }

  if (parsed.values.help) {
    printUsage(io);
    return 0;
  }

  let maxFiles: number | undefined;
  try {
    maxFiles = wholeNumberOption(parsed.values["max-files"], "--max-files");
  } catch (err) {
    return failUsage(io, err);
  }

  const targetDir = path.resolve(parsed.positionals[0] ?? ".");
  const detected = detectRepoMetadata(targetDir);

  const { ir, droppedCodeFiles, coverage } = await analyzeRepositoryWithCoverage({
    rootDir: targetDir,
    owner: detected.owner,
    name: detected.name,
    commitSha: detected.commitSha,
    ...(detected.defaultBranch ? { defaultBranch: detected.defaultBranch } : {}),
    ...(maxFiles !== undefined ? { maxFiles } : {}),
  });

  const notice = fileLimitNotice(ir, droppedCodeFiles);
  const coverageNotices = runCoverageNotices(ir, coverage);
  const health = scoreRepoHealth(ir);
  const outArg = typeof parsed.values.out === "string" ? parsed.values.out : undefined;

  const toStdout = !outArg || outArg === "-";
  const generated = generateCompactAgentContext(
    ir,
    health,
    toStdout ? { command: commandOf(io) } : {},
  );
  const markdown = notice ? `${notice}\n\n${generated}` : generated;
  if (toStdout) {
    io.stdout(markdown);
    for (const line of coverageNotices) io.stderr(line);
    return 0;
  }

  if (notice) io.stdout(notice);
  for (const line of coverageNotices) io.stdout(line);
  return writeContextFile(path.resolve(outArg), markdown, io);
}

function describeFileError(err: unknown, filePath: string, outcome: string): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EISDIR") {
    return `Error: ${filePath} is a folder. Pass a file after --out, for example --out ${path.join(filePath, "CLAUDE.md")}. ${outcome}`;
  }
  if (code === "ENOTDIR") {
    return `Error: A part of ${path.dirname(filePath)} is a file, not a folder. Pass a path inside a folder after --out. ${outcome}`;
  }
  if (code === "EROFS") {
    return `Error: ${filePath} is on a read-only file system, so GitTopo cannot write there. Pass a path on a writable disk after --out. ${outcome}`;
  }
  if (code === "ENOSPC" || code === "EDQUOT") {
    return `Error: There is no space left to write ${filePath}. Free some disk space and run the command again, or pass another file after --out. ${outcome}`;
  }
  if (code === "EFBIG") {
    return `Error: ${filePath} would grow past the largest file size allowed here. Pass another file after --out. ${outcome}`;
  }
  if (code === "ERR_FS_FILE_TOO_LARGE" || code === "ERR_STRING_TOO_LONG") {
    return `Error: ${filePath} is too large for GitTopo to read. Pass another file after --out. ${outcome}`;
  }
  const detail = code ?? (err instanceof Error ? err.message : String(err));
  return `Error: GitTopo could not use ${filePath} (${detail}). Pass another file after --out. ${outcome}`;
}

type DecodedText =
  | { text: string }
  | { problem: "not-utf8" | "nul" | "too-large"; error?: unknown };

function decodeUtf8Text(bytes: Buffer): DecodedText {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "ERR_ENCODING_INVALID_ENCODED_DATA"
      ? { problem: "not-utf8" }
      : { problem: "too-large", error: err };
  }
  return text.includes("\u0000") ? { problem: "nul" } : { text };
}

function isPermissionError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "EACCES" || code === "EPERM";
}

async function missingFolders(folder: string): Promise<string[]> {
  const missing: string[] = [];
  let current = folder;
  while (path.dirname(current) !== current) {
    const code = await stat(current).then(
      () => null,
      (err: NodeJS.ErrnoException) => err.code,
    );
    if (code !== "ENOENT") break;
    missing.unshift(current);
    current = path.dirname(current);
  }
  return missing;
}

async function removeMadeFolders(made: string[]): Promise<string> {
  const left: string[] = [];
  for (const folder of [...made].reverse()) {
    await rmdir(folder).catch(() => left.unshift(folder));
  }
  if (left.length === 0) return "Nothing was written.";
  return left.length === 1
    ? `GitTopo wrote no file, but it made the folder ${left[0]} and could not remove it. Delete it if you do not need it.`
    : `GitTopo wrote no file, but it made the folders ${left.join(", ")} and could not remove them. Delete them if you do not need them.`;
}

async function writeNewContextFile(
  outPath: string,
  section: string,
  noAccess: string,
): Promise<string | null> {
  const folder = path.dirname(outPath);
  const made: string[] = [];
  for (const missing of await missingFolders(folder)) {
    try {
      await mkdir(missing);
      made.push(missing);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (
        code === "EEXIST" &&
        (await stat(missing).then(
          (s) => s.isDirectory(),
          () => false,
        ))
      ) {
        continue;
      }
      const outcome = await removeMadeFolders(made);
      const link = code === "EEXIST" ? await readlink(missing).catch(() => null) : null;
      if (link !== null) {
        return `Error: ${missing} is a symbolic link to ${link}, which does not exist. Create ${link} first, or pass another file after --out. ${outcome}`;
      }
      if (code === "EEXIST" || code === "ENOTDIR") {
        return `Error: A part of ${folder} is a file, not a folder. Pass a path inside a folder after --out. ${outcome}`;
      }
      return isPermissionError(err)
        ? `${noAccess} ${outcome}`
        : describeFileError(err, outPath, outcome);
    }
  }

  let handle: FileHandle;
  try {
    handle = await open(outPath, "wx");
  } catch (err) {
    const outcome = await removeMadeFolders(made);
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      return `Error: ${outPath} was created by another program while GitTopo was running. Run the command again. ${outcome}`;
    }
    return isPermissionError(err)
      ? `${noAccess} ${outcome}`
      : describeFileError(err, outPath, outcome);
  }

  try {
    await handle.writeFile(`${section}\n`, "utf8");
    await handle.close();
    return null;
  } catch (err) {
    await handle.close().catch(() => {});
    const removed = await rm(outPath).then(
      () => true,
      () => false,
    );
    if (!removed) {
      const detail = (err as NodeJS.ErrnoException).code ?? String(err);
      return `Error: GitTopo could not finish writing ${outPath} (${detail}) and could not remove the unfinished file. Delete ${outPath}, then run the command again.`;
    }
    const outcome = await removeMadeFolders(made);
    return isPermissionError(err)
      ? `${noAccess} ${outcome}`
      : describeFileError(err, outPath, outcome);
  }
}

async function appendContextSection(
  outPath: string,
  addition: string,
  originalSize: number,
  noAccess: string,
  notChanged: string,
): Promise<string | null> {
  let handle: FileHandle;
  try {
    handle = await open(outPath, "a");
  } catch (err) {
    return isPermissionError(err)
      ? `${noAccess} ${notChanged}`
      : describeFileError(err, outPath, notChanged);
  }
  try {
    await handle.appendFile(addition, "utf8");
    await handle.close();
    return null;
  } catch (err) {
    const restored = await handle.truncate(originalSize).then(
      () => true,
      () => false,
    );
    await handle.close().catch(() => {});
    if (!restored) {
      const detail = (err as NodeJS.ErrnoException).code ?? String(err);
      return `Error: GitTopo could not finish writing ${outPath} (${detail}), and the end of the file may now hold part of the GitTopo section. Delete everything from the ${CONTEXT_START} line to the end of the file, then run the command again.`;
    }
    return isPermissionError(err)
      ? `${noAccess} ${notChanged}`
      : describeFileError(err, outPath, notChanged);
  }
}

async function writeContextFile(
  outPath: string,
  contextMarkdown: string,
  io: CliIO,
): Promise<number> {
  const section = `${CONTEXT_START}\n${contextMarkdown}\n${CONTEXT_END}`;
  const lineCount = contextMarkdown.split("\n").length;
  const notChanged = "The file was not changed.";
  const noAccess = `Error: GitTopo may not write ${outPath}. Give your user write access to it and its folder, or pass another file after --out.`;

  let bytes: Buffer | null;
  try {
    bytes = await readFile(outPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      io.stderr(
        isPermissionError(err)
          ? `Error: GitTopo may not read ${outPath}. Give your user read and write access to it, or pass another file after --out. ${notChanged}`
          : describeFileError(err, outPath, notChanged),
      );
      return 1;
    }
    bytes = null;
  }

  if (bytes === null) {
    const link = await readlink(outPath).catch(() => null);
    if (link !== null) {
      io.stderr(
        `Error: ${outPath} is a symbolic link to ${link}, which does not exist. Create ${link} first, or pass another file after --out. Nothing was written.`,
      );
      return 1;
    }
    const problem = await writeNewContextFile(outPath, section, noAccess);
    if (problem !== null) {
      io.stderr(problem);
      return 1;
    }
    io.stdout(`Wrote compact architecture context (${lineCount} lines) to ${outPath}`);
    return 0;
  }

  const decoded = decodeUtf8Text(bytes);
  if ("problem" in decoded) {
    if (decoded.problem === "too-large") {
      io.stderr(describeFileError(decoded.error, outPath, notChanged));
    } else if (decoded.problem === "nul") {
      io.stderr(
        `Error: ${outPath} holds a NUL character, which only binary files have, so GitTopo will not touch it. Remove the NUL characters, or pass another file after --out. ${notChanged}`,
      );
    } else {
      io.stderr(
        `Error: ${outPath} is not UTF-8 text, so GitTopo will not touch it. Save it as UTF-8, or pass another file after --out. ${notChanged}`,
      );
    }
    return 1;
  }
  const existing = decoded.text;

  const starts = existing.split(CONTEXT_START).length - 1;
  const ends = existing.split(CONTEXT_END).length - 1;
  const start = existing.indexOf(CONTEXT_START);
  const end = existing.indexOf(CONTEXT_END);
  const hasNoSection = starts === 0 && ends === 0;

  if (!hasNoSection && (starts !== 1 || ends !== 1 || end < start)) {
    io.stderr(
      `Error: ${outPath} must hold one ${CONTEXT_START} line followed by one ${CONTEXT_END} line. Fix or remove them, then run the command again, or pass another file after --out. ${notChanged}`,
    );
    return 1;
  }

  try {
    await access(outPath, constants.W_OK);
  } catch (err) {
    io.stderr(
      (err as NodeJS.ErrnoException).code === "EROFS"
        ? describeFileError(err, outPath, notChanged)
        : `${noAccess} ${notChanged}`,
    );
    return 1;
  }

  if (hasNoSection) {
    const separator = existing.length === 0 || existing.endsWith("\n") ? "\n" : "\n\n";
    const problem = await appendContextSection(
      outPath,
      `${separator}${section}\n`,
      bytes.length,
      noAccess,
      notChanged,
    );
    if (problem !== null) {
      io.stderr(problem);
      return 1;
    }
    io.stdout(
      `Added the GitTopo section (${lineCount} lines) to the end of ${outPath}. The text that was already there is unchanged.`,
    );
    return 0;
  }

  const updated = existing.slice(0, start) + section + existing.slice(end + CONTEXT_END.length);
  const target = await realpath(outPath);
  const temporary = `${target}.gittopo-${process.pid}.tmp`;
  try {
    const { mode } = await stat(target);
    await writeFile(temporary, updated, { encoding: "utf8", mode, flag: "wx" });
    await rename(temporary, target);
  } catch (err) {
    await rm(temporary, { force: true }).catch(() => {});
    io.stderr(
      isPermissionError(err)
        ? `${noAccess} ${notChanged}`
        : describeFileError(err, outPath, notChanged),
    );
    return 1;
  }
  io.stdout(
    `Updated the GitTopo section (${lineCount} lines) in ${outPath}. Everything outside the section is as GitTopo read it.`,
  );
  return 0;
}

export async function runCli(argv: string[], io: CliIO = DEFAULT_IO): Promise<number> {
  try {
    return await dispatchCli(argv, io);
  } catch (err) {
    if (err instanceof UnreadableIgnoreFileError) {
      io.stderr(err.message);
      return 1;
    }
    throw err;
  }
}

async function dispatchCli(argv: string[], io: CliIO): Promise<number> {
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

  io.stderr(`Error: unknown command "${command}". Run "${commandOf(io)} --help" for usage.`);
  return 1;
}
