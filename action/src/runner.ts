import { appendFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { analyzeRepository, redactGraphIR } from "@gittopo/analyzer";
import {
  type CycleReport,
  type GraphIR,
  type RiskLevel,
  assertZeroSourceCodeEgress,
  canonicalizeGraphIR,
  detectCycles,
  parseGraphIR,
} from "@gittopo/graph-ir";
import { z } from "zod";
import { requestGitHubOidcToken } from "./oidc.js";
import { type PullRequestChanges, changedFileRisk } from "./pr-risk.js";
import { readResponseJson } from "./response.js";
import { ACTION_USER_AGENT } from "./user-agent.js";

export const DEFAULT_API_URL = "https://gittopo.com";
export const DEFAULT_WEB_URL = "https://gittopo.com";
const UPLOAD_TIMEOUT_MS = 60_000;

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
  failOnUploadError?: boolean;
  outFile?: string;
  oidcRequestUrl?: string;
  oidcRequestToken?: string;
  maxFiles?: number;
  changedFiles?: string[];
  pullRequest?: PullRequestChanges;
  stepSummaryPath?: string;
  githubOutputPath?: string;
  fetchImpl?: typeof fetch;
}

export interface ZeroTrustActionOutputs {
  nodeCount: number;
  edgeCount: number;
  cycleCount: number;
  riskLevel: RiskLevel | "unknown";
  mapUrl: string;
}

export interface ZeroTrustActionResult {
  ok: boolean;
  exitCode: 0 | 1;
  failureReason?: string;
  warnings: string[];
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

const UploadResponseSchema = z.object({ ok: z.literal(true), mapUrl: z.unknown() });

export class ActionUploadError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "ActionUploadError";
  }
}

function safeMapUrl(value: string, webUrl: string): string | undefined {
  if (/[\r\n\u0085\u2028\u2029]/u.test(value) || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.origin !== new URL(webUrl).origin ||
    url.username ||
    url.password
  ) {
    return undefined;
  }
  return url.href;
}

function normalizeUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

export function defaultAudience(apiUrl: string): string {
  return normalizeUrl(apiUrl) === DEFAULT_API_URL ? "https://api.gittopo.com" : apiUrl;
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
  options: ZeroTrustActionOptions,
): ZeroTrustActionOutputs["riskLevel"] {
  if (options.pullRequest) {
    if ("warning" in options.pullRequest) return "unknown";
    const levels = [
      options.pullRequest.removedRisk,
      changedFileRisk(ir, options.pullRequest.files),
    ];
    return levels.includes("high") ? "high" : levels.includes("medium") ? "medium" : "low";
  }
  if (options.changedFiles) return changedFileRisk(ir, options.changedFiles);
  return cycleReport.hasCycles ? "high" : "low";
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
  riskNote?: string;
}): string {
  const { ir, outputs, cycles, uploaded, dryRun, rawBytes, gzipBytes, failedCycleGate } = params;
  const nodeMap = new Map(ir.nodes.map((n) => [n.id, n]));
  const statusLabel = failedCycleGate
    ? "FAILED (circular dependencies detected)"
    : dryRun
      ? "DRY RUN (offline, verified zero-source-code egress)"
      : uploaded
        ? "UPLOADED (OIDC verified, zero-source-code egress)"
        : "Upload failed";

  const lines: string[] = [
    "## GitTopo Zero-Trust Architecture Sync",
    "",
    `- **Repository:** \`${ir.repo.owner}/${ir.repo.name}\` @ \`${ir.repo.commitSha.slice(0, 12)}\``,
    `- **Status:** ${statusLabel}`,
    `- **Risk Level:** \`${outputs.riskLevel.toUpperCase()}\``,
    ...(params.riskNote
      ? [
          `<pre>${params.riskNote.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</pre>`,
        ]
      : []),
    `- **Redacted:** \`${ir.redacted ? "true" : "false"}\``,
    `- **Payload:** ${rawBytes} B JSON -> ${gzipBytes} B gzip`,
    ...(outputs.mapUrl ? [`- **Interactive Map:** [Explore on GitTopo](<${outputs.mapUrl}>)`] : []),
    ...(!dryRun && !uploaded && failedCycleGate ? ["- Upload failed"] : []),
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
    "",
  ].join("\n");
}

async function uploadMap(
  options: ZeroTrustActionOptions,
  prepared: PreparedUploadPayload,
  apiUrl: string,
  webUrl: string,
): Promise<string | undefined> {
  const oidcToken = await requestGitHubOidcToken({
    requestUrl: options.oidcRequestUrl ?? "",
    requestToken: options.oidcRequestToken ?? "",
    audience: options.audience ?? defaultAudience(apiUrl),
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
  const fetchFn = options.fetchImpl ?? fetch;
  for (let attempt = 0; ; attempt++) {
    const signal = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
    try {
      const response = await fetchFn(`${apiUrl}/v1/oidc/upload`, {
        method: "POST",
        redirect: "error",
        signal,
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
      if (!response.ok) {
        await response.body?.cancel();
        throw new ActionUploadError(
          `GitTopo upload failed with HTTP ${response.status}.`,
          response.status === 408 || response.status === 429 || response.status >= 500,
        );
      }
      if (!response.headers.get("content-type")?.includes("application/json")) {
        await response.body?.cancel();
        throw new ActionUploadError("GitTopo did not confirm the upload.");
      }
      const parsed = UploadResponseSchema.safeParse(await readResponseJson(response, signal));
      if (!parsed.success) throw new ActionUploadError("GitTopo did not confirm the upload.");
      return typeof parsed.data.mapUrl === "string"
        ? safeMapUrl(parsed.data.mapUrl, webUrl)
        : undefined;
    } catch (err) {
      if (err instanceof SyntaxError) throw new ActionUploadError("GitTopo returned invalid JSON.");
      if (attempt === 0 && (!(err instanceof ActionUploadError) || err.retryable)) continue;
      if (signal.aborted) throw new ActionUploadError("GitTopo upload timed out after 60 seconds.");
      if (err instanceof ActionUploadError) throw err;
      throw new ActionUploadError("Could not reach the GitTopo upload service.");
    }
  }
}

export async function runZeroTrustAction(
  options: ZeroTrustActionOptions,
): Promise<ZeroTrustActionResult> {
  const apiUrl = normalizeUrl(options.apiUrl ?? DEFAULT_API_URL);
  const webUrl = normalizeUrl(options.webUrl ?? DEFAULT_WEB_URL);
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
    ...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
  });

  const prepared = prepareUploadPayload(
    redact ? canonicalizeGraphIR(redactGraphIR(analyzed)) : analyzed,
  );
  const cycles = detectCycles(prepared.ir, { excludeUtilities: true });
  const riskLevel = computeActionRiskLevel(analyzed, cycles, options);
  const riskWarning =
    options.pullRequest && "warning" in options.pullRequest
      ? options.pullRequest.warning
      : undefined;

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

  const outputs: ZeroTrustActionOutputs = {
    nodeCount: prepared.ir.stats.totalNodes,
    edgeCount: prepared.ir.stats.totalEdges,
    cycleCount: cycles.cycles.length,
    riskLevel,
    mapUrl: "",
  };
  if (options.githubOutputPath) {
    await appendFile(options.githubOutputPath, formatGitHubOutputs(outputs), "utf8");
  }
  const defaultMap = safeMapUrl(
    buildDefaultMapUrl(webUrl, options.owner, options.name, options.commitSha),
    webUrl,
  );
  if (!defaultMap) throw new Error("The web-url input must be an HTTPS address.");
  let uploaded = false;
  let uploadFailure: string | undefined;
  if (dryRun) {
    outputs.mapUrl = defaultMap;
  } else {
    try {
      outputs.mapUrl = (await uploadMap(options, prepared, apiUrl, webUrl)) ?? defaultMap;
      uploaded = true;
    } catch (err) {
      uploadFailure = err instanceof Error ? err.message : "GitTopo upload failed.";
    }
  }
  if (outputs.mapUrl && options.githubOutputPath) {
    await appendFile(options.githubOutputPath, `map-url=${outputs.mapUrl}\n`, "utf8");
  }

  const failedCycleGate = failOnCycles && cycles.hasCycles;
  const unmapped =
    options.pullRequest && "unmappedRemoved" in options.pullRequest
      ? options.pullRequest.unmappedRemoved
      : [];
  const riskNote =
    riskWarning ??
    unmapped.map((f) => `${JSON.stringify(f)}: not in the map, not scored`).join("\n");
  const stepSummary = renderActionStepSummary({
    ir: prepared.ir,
    outputs,
    cycles,
    uploaded,
    dryRun,
    rawBytes: prepared.rawBytes,
    gzipBytes: prepared.gzipped.byteLength,
    failedCycleGate,
    ...(riskNote ? { riskNote } : {}),
  });

  if (options.stepSummaryPath) {
    await appendFile(options.stepSummaryPath, stepSummary, "utf8");
  }

  const failureReason = failedCycleGate
    ? `Circular dependencies detected (${cycles.cycles.length} cycle(s)) with fail-on-cycles enabled.`
    : options.failOnUploadError !== false
      ? uploadFailure
      : undefined;

  return {
    ok: !failureReason,
    exitCode: failureReason ? 1 : 0,
    ...(failureReason ? { failureReason } : {}),
    warnings: [
      ...(riskWarning ? [riskWarning] : []),
      ...(uploadFailure && options.failOnUploadError === false ? [uploadFailure] : []),
    ],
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
