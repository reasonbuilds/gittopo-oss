import { appendFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { analyzeRepository } from "@gittopo/analyzer";
import {
  type CycleReport,
  type GraphIR,
  type RiskLevel,
  assertZeroSourceCodeEgress,
  computeBlastRadius,
  detectCycles,
  parseGraphIR,
} from "@gittopo/graph-ir";
import { z } from "zod";
import { requestGitHubOidcToken } from "./oidc.js";
import { ACTION_USER_AGENT } from "./user-agent.js";

export const DEFAULT_API_URL = "https://api.gittopo.com";
export const DEFAULT_WEB_URL = "https://gittopo.com";

export interface ZeroTrustActionOptions {
  workingDirectory: string;
  owner: string;
  name: string;
  commitSha: string;
  defaultBranch?: string;
  ref?: string;
  apiUrl?: string;
  webUrl?: string;
  audience?: string;
  redact?: boolean;
  dryRun?: boolean;
  failOnCycles?: boolean;
  outFile?: string;
  oidcRequestUrl?: string;
  oidcRequestToken?: string;
  maxFiles?: number;
  changedFiles?: string[];
  stepSummaryPath?: string;
  githubOutputPath?: string;
  fetchImpl?: typeof fetch;
}

export interface ZeroTrustActionOutputs {
  nodeCount: number;
  edgeCount: number;
  cycleCount: number;
  riskLevel: RiskLevel;
  mapUrl: string;
}

export interface ZeroTrustActionResult {
  ok: boolean;
  exitCode: 0 | 1;
  failureReason?: string;
  uploaded: boolean;
  dryRun: boolean;
  redacted: boolean;
  rawBytes: number;
  gzipBytes: number;
  outFile?: string;
  outputs: ZeroTrustActionOutputs;
  cycles: CycleReport;
  stepSummary: string;
  ir: GraphIR;
}

export interface PreparedUploadPayload {
  ir: GraphIR;
  json: string;
  rawBytes: number;
  gzipped: Buffer;
}

const UploadResponseSchema = z
  .object({
    mapUrl: z.string().url().optional(),
  })
  .passthrough();

export class ActionUploadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActionUploadError";
  }
}

function normalizeUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

function buildDefaultMapUrl(
  webUrl: string,
  owner: string,
  name: string,
  commitSha: string,
): string {
  const base = normalizeUrl(webUrl);
  return `${base}/${encodeURIComponent(owner)}/${encodeURIComponent(name)}?sha=${encodeURIComponent(commitSha)}`;
}

export function prepareUploadPayload(payload: unknown): PreparedUploadPayload {
  // Hard zero-trust gate: reject any source code bodies or secrets before serialization
  assertZeroSourceCodeEgress(payload);
  const validated = parseGraphIR(payload);
  const json = JSON.stringify(validated);
  const rawBuffer = Buffer.from(json, "utf8");
  const gzipped = gzipSync(rawBuffer);

  return {
    ir: validated,
    json,
    rawBytes: rawBuffer.byteLength,
    gzipped,
  };
}

function computeActionRiskLevel(
  ir: GraphIR,
  cycleReport: CycleReport,
  changedFiles?: string[],
): RiskLevel {
  if (cycleReport.hasCycles) {
    return "high";
  }

  if (changedFiles && changedFiles.length > 0) {
    const normalized = new Set(
      changedFiles.map((f) => f.trim().replace(/^\.\//, "").replace(/^\/+/, "")),
    );
    const matchedIds = ir.nodes
      .filter(
        (n) =>
          normalized.has(n.id) ||
          (n.filePath !== undefined && normalized.has(n.filePath.replace(/^\/+/, ""))),
      )
      .map((n) => n.id);
    if (matchedIds.length > 0) {
      return computeBlastRadius(ir, { changedNodeIds: matchedIds }).riskLevel;
    }
  }

  return "low";
}

export function renderActionStepSummary(params: {
  ir: GraphIR;
  outputs: ZeroTrustActionOutputs;
  cycles: CycleReport;
  uploaded: boolean;
  dryRun: boolean;
  rawBytes: number;
  gzipBytes: number;
  failedCycleGate: boolean;
}): string {
  const { ir, outputs, cycles, uploaded, dryRun, rawBytes, gzipBytes, failedCycleGate } = params;
  const nodeMap = new Map(ir.nodes.map((n) => [n.id, n]));
  const statusLabel = failedCycleGate
    ? "FAILED (circular dependencies detected)"
    : dryRun
      ? "DRY RUN (offline, verified zero-source-code egress)"
      : uploaded
        ? "UPLOADED (OIDC verified, zero-source-code egress)"
        : "COMPLETE";

  const lines: string[] = [
    "## GitTopo Zero-Trust Architecture Sync",
    "",
    `- **Repository:** \`${ir.repo.owner}/${ir.repo.name}\` @ \`${ir.repo.commitSha.slice(0, 12)}\``,
    `- **Status:** ${statusLabel}`,
    `- **Risk Level:** \`${outputs.riskLevel.toUpperCase()}\``,
    `- **Redacted:** \`${ir.redacted ? "true" : "false"}\``,
    `- **Payload:** ${rawBytes} B JSON -> ${gzipBytes} B gzip`,
    `- **Interactive Map:** [Explore on GitTopo](${outputs.mapUrl})`,
    "",
    "| Metric | Value |",
    "| --- | ---: |",
    `| Nodes | ${outputs.nodeCount} |`,
    `| Edges | ${outputs.edgeCount} |`,
    `| Domains | ${ir.domains.length} |`,
    `| Circular Dependencies | ${outputs.cycleCount} |`,
  ];

  if (cycles.cycles.length > 0) {
    lines.push("", "### Detected Circular Dependencies", "");
    for (const scc of cycles.cycles.slice(0, 10)) {
      const formatted = scc.map((id) => `\`${nodeMap.get(id)?.filePath ?? id}\``).join(" <-> ");
      lines.push(`- ${formatted}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

function formatGitHubOutputs(outputs: ZeroTrustActionOutputs): string {
  return [
    `node-count=${outputs.nodeCount}`,
    `edge-count=${outputs.edgeCount}`,
    `cycle-count=${outputs.cycleCount}`,
    `risk-level=${outputs.riskLevel}`,
    `map-url=${outputs.mapUrl}`,
    "",
  ].join("\n");
}

export async function runZeroTrustAction(
  options: ZeroTrustActionOptions,
): Promise<ZeroTrustActionResult> {
  const apiUrl = normalizeUrl(options.apiUrl ?? DEFAULT_API_URL);
  const webUrl = normalizeUrl(options.webUrl ?? DEFAULT_WEB_URL);
  const audience = options.audience ?? apiUrl;
  const redact = options.redact ?? false;
  const dryRun = options.dryRun ?? false;
  const failOnCycles = options.failOnCycles ?? false;

  const analyzed = await analyzeRepository({
    rootDir: path.resolve(options.workingDirectory),
    owner: options.owner,
    name: options.name,
    commitSha: options.commitSha,
    ...(options.defaultBranch !== undefined ? { defaultBranch: options.defaultBranch } : {}),
    ...(options.ref !== undefined ? { ref: options.ref } : {}),
    redact,
    ...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
  });

  const prepared = prepareUploadPayload(analyzed);
  const cycles = detectCycles(prepared.ir, { excludeUtilities: true });
  const riskLevel = computeActionRiskLevel(prepared.ir, cycles, options.changedFiles);

  let writtenOutFile: string | undefined;
  if (options.outFile && options.outFile.trim().length > 0) {
    const resolvedOut = path.resolve(options.outFile.trim());
    await mkdir(path.dirname(resolvedOut), { recursive: true });
    if (resolvedOut.endsWith(".gz")) {
      await writeFile(resolvedOut, prepared.gzipped);
    } else {
      await writeFile(resolvedOut, `${prepared.json}\n`, "utf8");
    }
    writtenOutFile = resolvedOut;
  }

  let mapUrl = buildDefaultMapUrl(webUrl, options.owner, options.name, options.commitSha);
  let uploaded = false;

  if (!dryRun) {
    const oidcToken = await requestGitHubOidcToken({
      requestUrl: options.oidcRequestUrl ?? "",
      requestToken: options.oidcRequestToken ?? "",
      audience,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });

    const fetchFn = options.fetchImpl ?? fetch;
    const uploadResponse = await fetchFn(`${apiUrl}/v1/oidc/upload`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${oidcToken}`,
        "Content-Type": "application/json",
        "Content-Encoding": "gzip",
        "X-GitTopo-Schema-Version": prepared.ir.schemaVersion,
        "X-GitTopo-Repo": `${options.owner}/${options.name}`,
        "X-GitTopo-Commit": options.commitSha,
        "User-Agent": ACTION_USER_AGENT,
      },
      body: new Uint8Array(prepared.gzipped),
    });

    if (!uploadResponse.ok) {
      const errBody = await uploadResponse.text().catch(() => "");
      throw new ActionUploadError(
        `GitTopo OIDC upload failed with HTTP ${uploadResponse.status}${errBody ? `: ${errBody.slice(0, 200)}` : ""}`,
      );
    }

    uploaded = true;

    const contentType = uploadResponse.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const responseJson: unknown = await uploadResponse.json().catch(() => null);
      const parsedResp = UploadResponseSchema.safeParse(responseJson);
      if (parsedResp.success && parsedResp.data.mapUrl) {
        mapUrl = parsedResp.data.mapUrl;
      }
    }
  }

  const outputs: ZeroTrustActionOutputs = {
    nodeCount: prepared.ir.stats.totalNodes,
    edgeCount: prepared.ir.stats.totalEdges,
    cycleCount: cycles.cycles.length,
    riskLevel,
    mapUrl,
  };

  const failedCycleGate = failOnCycles && cycles.hasCycles;
  const stepSummary = renderActionStepSummary({
    ir: prepared.ir,
    outputs,
    cycles,
    uploaded,
    dryRun,
    rawBytes: prepared.rawBytes,
    gzipBytes: prepared.gzipped.byteLength,
    failedCycleGate,
  });

  if (options.githubOutputPath) {
    await appendFile(options.githubOutputPath, formatGitHubOutputs(outputs), "utf8");
  }
  if (options.stepSummaryPath) {
    await appendFile(options.stepSummaryPath, stepSummary, "utf8");
  }

  if (failedCycleGate) {
    return {
      ok: false,
      exitCode: 1,
      failureReason: `Circular dependencies detected (${cycles.cycles.length} cycle(s)) with fail-on-cycles enabled.`,
      uploaded,
      dryRun,
      redacted: prepared.ir.redacted,
      rawBytes: prepared.rawBytes,
      gzipBytes: prepared.gzipped.byteLength,
      ...(writtenOutFile !== undefined ? { outFile: writtenOutFile } : {}),
      outputs,
      cycles,
      stepSummary,
      ir: prepared.ir,
    };
  }

  return {
    ok: true,
    exitCode: 0,
    uploaded,
    dryRun,
    redacted: prepared.ir.redacted,
    rawBytes: prepared.rawBytes,
    gzipBytes: prepared.gzipped.byteLength,
    ...(writtenOutFile !== undefined ? { outFile: writtenOutFile } : {}),
    outputs,
    cycles,
    stepSummary,
    ir: prepared.ir,
  };
}
