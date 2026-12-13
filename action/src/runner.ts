import { appendFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { analyzeRepositoryWithCoverage, redactGraphIR } from "@gittopo/analyzer";
import {
  type CycleReport,
  type GraphIR,
  type PossibleLeakReason,
  type RiskLevel,
  assertZeroSourceCodeEgress,
  canonicalizeGraphIR,
  describeQueryRisk,
  detectClientToServerLeaks,
  detectCycles,
  fileLimitNotice,
  parseGraphIR,
  runCoverageNotices,
} from "@gittopo/graph-ir";
import { z } from "zod";
import { requestGitHubOidcToken } from "./oidc.js";
import { type PullRequestChanges, changedFileImpact } from "./pr-risk.js";
import { readResponseText, serverReason } from "./response.js";
import { ACTION_USER_AGENT } from "./user-agent.js";

export const DEFAULT_API_URL = "https://gittopo.com";
export const DEFAULT_WEB_URL = "https://gittopo.com";
// Each attempt matches gittopo-cloud's apps/web/src/app/v1/oidc/upload/route.ts maxDuration.
const UPLOAD_TIMEOUT_MS = 60_000;
const SUMMARY_LIST_LIMIT = 10;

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
  failOnLeaks?: boolean;
  failOnUploadError?: boolean;
  outFile?: string;
  workspaceToken?: string;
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
  droppedCodeFiles: number;
  baseDroppedCodeFiles?: number;
  queryRiskNote?: string;
  buildTimeNotes?: string[];
  mapUrl: string;
}

export interface ZeroTrustActionResult {
  ok: boolean;
  exitCode: 0 | 1;
  failureReason?: string;
  failedLeakPairs?: string[];
  warnings: string[];
  /** What the run did not read, or could not read in full, as plain lines. */
  coverageNotices: string[];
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

const UploadResponseSchema = z.object({ ok: z.literal(true) });

const MAP_TOO_LARGE_MESSAGE =
  "GitTopo upload failed with HTTP 413: the map is too large to upload. To upload a smaller map, set the max-files input to the number of code files you want to keep.";

function isSizeRefusal(text: string): boolean {
  try {
    const body = JSON.parse(text);
    return (
      typeof body?.error === "string" &&
      Object.keys(body).length === 1 &&
      /^(?:Payload|Decompressed payload) exceeds maximum size of \d+ bytes$/.test(body.error)
    );
  } catch {
    return false;
  }
}

export class ActionUploadError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
    readonly tooLarge = false,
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

export function isSendableWorkspaceToken(value: string): boolean {
  return /^[\x20-\x7E]+$/.test(value);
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

function computeActionRisk(
  ir: GraphIR,
  options: ZeroTrustActionOptions,
): Pick<ZeroTrustActionOutputs, "riskLevel" | "queryRiskNote" | "buildTimeNotes"> {
  const pr = options.pullRequest;
  if (pr && "warning" in pr) return { riskLevel: "unknown" };
  const changed = pr?.files ?? options.changedFiles;
  const current = changed && changedFileImpact(ir, changed);
  const buildTimeNotes = [
    current?.buildTimeImpact?.note,
    pr?.ancestorBuildTimeNote && `${BASE_PREFIX}${pr.ancestorBuildTimeNote}`,
  ].filter((note): note is string => Boolean(note));
  const notes = buildTimeNotes.length > 0 ? { buildTimeNotes } : {};
  const levels = [pr?.ancestorRisk, current?.riskLevel];
  const riskLevel = levels.includes("high")
    ? "high"
    : levels.includes("medium")
      ? "medium"
      : levels.includes("low")
        ? "low"
        : "unknown";
  if (
    riskLevel === "unknown" ||
    (!current?.tableQueryEvidence && pr?.ancestorRiskDependsOnLikelyQueries === undefined)
  )
    return { riskLevel, ...notes };
  const depends =
    (pr?.ancestorRisk !== riskLevel || pr.ancestorRiskDependsOnLikelyQueries === true) &&
    (current?.riskLevel !== riskLevel ||
      current.tableQueryEvidence?.riskDependsOnLikelyQueries === true);
  return { riskLevel, queryRiskNote: describeQueryRisk(riskLevel, depends), ...notes };
}

interface LeakPair {
  source: string;
  target: string;
  imports: boolean;
  possibleBecause?: PossibleLeakReason;
  /** The names the client imports and the server clients of the file, left out when names are hidden. */
  importedNames?: string[];
  serverClients?: string[];
}

const POSSIBLE_LEAK_LABEL: Record<PossibleLeakReason, string> = {
  names_reach_no_server_call: "possible leak: the imported names reach no server call",
  build_loader: "possible leak: the app's build config sets a loader for this file",
};

const POSSIBLE_LEAK_NOTE: Record<PossibleLeakReason, string> = {
  names_reach_no_server_call:
    "For a possible leak where the imported names reach no server call, GitTopo followed every name the client file imports and none reaches the server code in the imported file. GitTopo reads the source and does not run the build, so it cannot confirm that the server code stays out of the browser. To be sure, move those names into a file without server code.",
  build_loader:
    "For a possible leak in a file the app's build config sets a loader for, the app's build config adds a loader rule for the imported file. GitTopo does not run the build or the loader, so it cannot confirm whether server code reaches the browser. Check what the loader returns.",
};

function describePair(pair: LeakPair, html = false): string {
  const name = (ref: string) => {
    const text = JSON.stringify(ref).slice(1, -1);
    return html
      ? `<code>${text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</code>`
      : text;
  };
  const detail =
    pair.possibleBecause === "names_reach_no_server_call" &&
    pair.importedNames?.length &&
    pair.serverClients?.length
      ? `possible leak: it imports only ${pair.importedNames.map(name).join(", ")}, which ${pair.importedNames.length === 1 ? "reaches" : "reach"} only built-in values and code in this repository, none of which uses ${pair.serverClients.map(name).join(", ")}`
      : pair.possibleBecause && POSSIBLE_LEAK_LABEL[pair.possibleBecause];
  const possible = detail ? ` (${detail})` : "";
  return `${name(pair.source)} ${pair.imports ? "imports" : "uses"} ${name(pair.target)}${possible}`;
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
  failedLeakGate?: boolean;
  leaks?: LeakPair[];
  localOnly?: boolean;
  riskNote?: string;
  fileLimitNotices?: string[];
  leakCheckPartial?: boolean;
  coverageNotices?: string[];
}): string {
  const { ir, outputs, cycles, uploaded, dryRun, rawBytes, gzipBytes, failedCycleGate } = params;
  const nodeMap = new Map(ir.nodes.map((n) => [n.id, n]));
  const failures = [
    ...(failedCycleGate ? ["circular dependencies detected"] : []),
    ...(params.failedLeakGate ? ["client code uses server code"] : []),
  ];
  const statusLabel = failures.length
    ? `FAILED (${failures.join("; ")})`
    : dryRun
      ? "DRY RUN (offline, verified zero-source-code egress)"
      : uploaded
        ? "UPLOADED (OIDC verified, zero-source-code egress)"
        : params.localOnly
          ? "Local results only (upload skipped)"
          : "Upload failed";

  const lines: string[] = [
    "## GitTopo Zero-Trust Architecture Sync",
    "",
    `- **Repository:** \`${ir.repo.owner}/${ir.repo.name}\`${params.localOnly ? " (local checkout)" : ` @ \`${ir.repo.commitSha.slice(0, 12)}\``}`,
    `- **Status:** ${statusLabel}`,
    `- **Risk Level:** \`${outputs.riskLevel.toUpperCase()}\``,
    ...(params.fileLimitNotices ?? []).map((notice) => `- ${notice}`),
    ...(params.coverageNotices ?? []).map((notice) => `- ${notice}`),
    ...(outputs.queryRiskNote ? [outputs.queryRiskNote] : []),
    ...(outputs.buildTimeNotes ?? []).map((note) => `- ${note}`),
    ...(params.riskNote
      ? [
          `<pre>${params.riskNote.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</pre>`,
        ]
      : []),
    `- **Redacted:** \`${ir.redacted ? "true" : "false"}\``,
    `- **Payload:** ${rawBytes} B JSON -> ${gzipBytes} B gzip`,
    ...(outputs.mapUrl ? [`- **Interactive Map:** [Explore on GitTopo](<${outputs.mapUrl}>)`] : []),
    ...(!dryRun && !uploaded && !params.localOnly && failures.length ? ["- Upload failed"] : []),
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
    for (const scc of cycles.cycles.slice(0, SUMMARY_LIST_LIMIT)) {
      const formatted = scc.map((id) => `\`${nodeMap.get(id)?.filePath ?? id}\``).join(" <-> ");
      lines.push(`- ${formatted}`);
    }
  }

  if (params.leaks?.length) {
    lines.push(
      "",
      params.leaks.every((leak) => leak.imports)
        ? "### Client code imports server code"
        : "### Client code uses server code",
      "",
    );
    if (params.leaks.length > SUMMARY_LIST_LIMIT) {
      const hidden = params.leaks.length - SUMMARY_LIST_LIMIT;
      const where = params.failedLeakGate
        ? "See the step log for every pair."
        : "To see every pair in the log, run the Action locally with `dry-run` and `fail-on-leaks` set to `true`.";
      lines.push(
        `Showing ${SUMMARY_LIST_LIMIT} of ${params.leaks.length} connections. ${hidden} ${hidden === 1 ? "pair is" : "pairs are"} not shown. ${where}`,
        "",
      );
    }
    lines.push("<ul>");
    for (const leak of params.leaks.slice(0, SUMMARY_LIST_LIMIT)) {
      lines.push(`<li>${describePair(leak, true)}</li>`);
    }
    lines.push("</ul>");
    const reasons = new Set(params.leaks.flatMap((leak) => leak.possibleBecause ?? []));
    for (const reason of [...reasons].sort()) {
      lines.push("", `${POSSIBLE_LEAK_NOTE[reason]} A possible leak still counts.`);
    }
    lines.push(
      "",
      "With `fail-on-leaks` on, this fails the step even if no page uses that client file yet.",
      "",
      "Move the server code into a server route or Server Action and call it from the client. See the [GitTopo Action guide](https://github.com/reasonbuilds/gittopo-oss#zero-trust-github-action-0-bytes-of-source-code-uploaded).",
    );
    if (ir.redacted) {
      lines.push(
        "",
        "To see the real file names, run the Action locally with `dry-run` set to `true` and `redact` set to `false`.",
      );
    }
  } else if (params.leaks) {
    lines.push("", "No confirmed uses of server code in client code.");
  }
  if (params.leakCheckPartial) {
    lines.push("", LEAK_CHECK_PARTIAL);
  }

  lines.push("");
  return lines.join("\n");
}

const BASE_PREFIX = "Pull request base: ";
const LEAK_CHECK_PARTIAL =
  "The file limit left code files out, so they were not checked for client code that uses server code. This result covers only the files that were read.";

function collectFileLimitNotices(head?: string, base?: string): string[] {
  if (head && base && head === base) {
    return [`${head} The pull request base was cut the same way.`];
  }
  return [head, base ? `${BASE_PREFIX}${base}` : undefined].filter(
    (notice): notice is string => notice !== undefined,
  );
}

function formatGitHubOutputs(outputs: ZeroTrustActionOutputs): string {
  return [
    `node-count=${outputs.nodeCount}`,
    `edge-count=${outputs.edgeCount}`,
    `cycle-count=${outputs.cycleCount}`,
    `risk-level=${outputs.riskLevel}`,
    ...(outputs.droppedCodeFiles > 0 ? [`dropped-files=${outputs.droppedCodeFiles}`] : []),
    ...(outputs.baseDroppedCodeFiles ? [`base-dropped-files=${outputs.baseDroppedCodeFiles}`] : []),
    "",
  ].join("\n");
}

async function uploadMap(
  options: ZeroTrustActionOptions,
  prepared: PreparedUploadPayload,
  apiUrl: string,
): Promise<void> {
  if (options.workspaceToken && !isSendableWorkspaceToken(options.workspaceToken)) {
    throw new ActionUploadError(
      "The workspace-token input cannot be sent because it holds a line break, a control character or a character outside printable ASCII. Nothing was uploaded.",
    );
  }
  const oidcToken = await requestGitHubOidcToken({
    requestUrl: options.oidcRequestUrl ?? "",
    requestToken: options.oidcRequestToken ?? "",
    audience: options.audience ?? defaultAudience(apiUrl),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
  const fetchFn = options.fetchImpl ?? fetch;
  for (let attempt = 0; ; attempt++) {
    const signal = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
    try {
      const response = await fetchFn(`${apiUrl}/v1/oidc/upload`, {
        method: "POST",
        redirect: "manual",
        signal,
        headers: {
          Authorization: `Bearer ${oidcToken}`,
          "Content-Type": "application/json",
          "Content-Encoding": "gzip",
          "X-GitTopo-Schema-Version": prepared.ir.schemaVersion,
          "X-GitTopo-Repo": `${options.owner}/${options.name}`,
          "X-GitTopo-Commit": options.commitSha,
          ...(options.workspaceToken
            ? { "X-GitTopo-Workspace-Token": options.workspaceToken }
            : {}),
          "User-Agent": ACTION_USER_AGENT,
        },
        body: new Uint8Array(prepared.gzipped),
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new ActionUploadError(
          `GitTopo returned an upload redirect (HTTP ${response.status}). The Action did not follow it.`,
        );
      }
      // 431 is RFC 6585's "Request Header Fields Too Large". Vercel, which hosts gittopo.com, lists
      // REQUEST_HEADER_TOO_LARGE as HTTP 494: https://vercel.com/docs/errors
      if ((response.status === 431 || response.status === 494) && options.workspaceToken) {
        await response.body?.cancel();
        throw new ActionUploadError(
          `GitTopo refused the upload with HTTP ${response.status}, which means the request headers were too large. The workspace-token input has ${options.workspaceToken.length} characters and may be the cause. Nothing from it is shown.`,
        );
      }
      if (!response.ok) {
        const text = await readResponseText(response, signal);
        if (response.status === 413 && isSizeRefusal(text)) {
          throw new ActionUploadError(MAP_TOO_LARGE_MESSAGE, false, true);
        }
        const reason = serverReason(text, [
          oidcToken,
          options.oidcRequestToken ?? "",
          options.workspaceToken ?? "",
        ]);
        throw new ActionUploadError(
          `GitTopo upload failed with HTTP ${response.status}${reason}`,
          response.status === 408 || response.status === 429 || response.status >= 500,
        );
      }
      if (!response.headers.get("content-type")?.includes("application/json")) {
        await response.body?.cancel();
        throw new ActionUploadError("GitTopo did not confirm the upload.");
      }
      const parsed = UploadResponseSchema.safeParse(
        JSON.parse(await readResponseText(response, signal)),
      );
      if (!parsed.success) throw new ActionUploadError("GitTopo did not confirm the upload.");
      return;
    } catch (err) {
      if (err instanceof SyntaxError) throw new ActionUploadError("GitTopo returned invalid JSON.");
      if (attempt === 0 && (!(err instanceof ActionUploadError) || err.retryable)) continue;
      if (signal.aborted)
        throw new ActionUploadError(
          "GitTopo upload failed after two attempts. The final attempt timed out at its 60-second limit.",
        );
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

  const {
    ir: analyzed,
    droppedCodeFiles,
    coverage,
  } = await analyzeRepositoryWithCoverage({
    rootDir: path.resolve(options.workingDirectory),
    owner: options.owner,
    name: options.name,
    commitSha: options.commitSha,
    ...(options.defaultBranch !== undefined ? { defaultBranch: options.defaultBranch } : {}),
    ...(options.ref !== undefined ? { ref: options.ref } : {}),
    ...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
  });

  const baseLimit =
    options.pullRequest && "files" in options.pullRequest
      ? options.pullRequest.ancestorFileLimit
      : undefined;
  const headLimitNotice = fileLimitNotice(analyzed, droppedCodeFiles);
  const leakCheckPartial = options.failOnLeaks === true && headLimitNotice !== undefined;
  const fileLimitNotices = collectFileLimitNotices(headLimitNotice, baseLimit?.notice);
  const redactedIds = new Map<string, string>();
  const coverageNotices = [
    ...runCoverageNotices(analyzed, coverage, { hideNames: redact }),
    ...(options.pullRequest && "files" in options.pullRequest
      ? (options.pullRequest.ancestorCoverageNotices ?? []).map(
          (notice) => `${BASE_PREFIX}${notice}`,
        )
      : []),
  ];
  const prepared = prepareUploadPayload(
    redact ? canonicalizeGraphIR(redactGraphIR(analyzed, undefined, redactedIds)) : analyzed,
  );
  const redactedNames = redact
    ? new Map(prepared.ir.nodes.map((n) => [n.id, n.filePath ?? n.label]))
    : undefined;
  const displayName = (id: string, ref: string) =>
    redactedNames ? (redactedNames.get(redactedIds.get(id) ?? "") ?? "Unknown") : ref;
  const leaks = detectClientToServerLeaks(analyzed).map(
    ({
      sourceNodeId,
      sourceRef,
      targetNodeId,
      targetRef,
      edgeKind,
      possibleBecause,
      symbols,
      targetServerClients,
    }) => ({
      source: displayName(sourceNodeId, sourceRef),
      target: displayName(targetNodeId, targetRef),
      imports: edgeKind === "import",
      ...(possibleBecause ? { possibleBecause } : {}),
      ...(possibleBecause && !redact
        ? {
            importedNames: symbols.filter((s) => s !== "*" && s !== "import()"),
            serverClients: targetServerClients,
          }
        : {}),
    }),
  );
  const cycles = detectCycles(prepared.ir, { excludeUtilities: true });
  const risk = computeActionRisk(analyzed, options);
  const { riskLevel } = risk;
  const riskWarning =
    options.pullRequest && "warning" in options.pullRequest
      ? options.pullRequest.warning
      : riskLevel !== "unknown"
        ? undefined
        : !options.pullRequest && !options.changedFiles
          ? "Risk is unknown because there is no pull request change list. Run on the pull_request event to score changes."
          : "Risk is unknown because none of the changed files matched the map.";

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
    ...risk,
    droppedCodeFiles,
    ...(baseLimit ? { baseDroppedCodeFiles: baseLimit.droppedCodeFiles } : {}),
    mapUrl: "",
  };
  if (options.githubOutputPath) {
    await appendFile(options.githubOutputPath, formatGitHubOutputs(outputs), "utf8");
  }
  const localOnly = options.pullRequest?.skipUpload === true;
  const uploadWarning =
    localOnly && !dryRun
      ? "Upload skipped. Use the default actions/checkout step on pull_request so the analyzed code matches the event commit."
      : undefined;
  let uploaded = false;
  let uploadFailure: string | undefined;
  let mapTooLarge = false;
  if (!dryRun && !localOnly) {
    const defaultMap = safeMapUrl(
      buildDefaultMapUrl(webUrl, options.owner, options.name, options.commitSha),
      webUrl,
    );
    if (!defaultMap) throw new Error("The web-url input must be an HTTPS address.");
    try {
      await uploadMap(options, prepared, apiUrl);
      // The cloud receipt confirms storage, not a URL. Only link the uploaded repository and commit.
      outputs.mapUrl = defaultMap;
      uploaded = true;
    } catch (err) {
      uploadFailure = err instanceof Error ? err.message : "GitTopo upload failed.";
      mapTooLarge = err instanceof ActionUploadError && err.tooLarge;
    }
  }
  if (outputs.mapUrl && options.githubOutputPath) {
    await appendFile(options.githubOutputPath, `map-url=${outputs.mapUrl}\n`, "utf8");
  }

  const failedCycleGate = failOnCycles && cycles.hasCycles;
  const failedLeakGate = options.failOnLeaks === true && leaks.length > 0;
  const unmapped =
    options.pullRequest && "unmappedRemoved" in options.pullRequest
      ? options.pullRequest.unmappedRemoved
      : [];
  const riskNote = [
    riskWarning,
    uploadWarning,
    mapTooLarge ? uploadFailure : undefined,
    ...unmapped.map((f) => `${JSON.stringify(f)}: not in the map, not scored`),
  ]
    .filter(Boolean)
    .join("\n");
  const stepSummary = renderActionStepSummary({
    ir: prepared.ir,
    outputs,
    cycles,
    uploaded,
    dryRun,
    rawBytes: prepared.rawBytes,
    gzipBytes: prepared.gzipped.byteLength,
    failedCycleGate,
    failedLeakGate,
    leaks,
    localOnly,
    fileLimitNotices,
    leakCheckPartial,
    coverageNotices,
    ...(riskNote ? { riskNote } : {}),
  });

  if (options.stepSummaryPath) {
    await appendFile(options.stepSummaryPath, stepSummary, "utf8");
  }

  const failureReason = [
    failedCycleGate
      ? `Circular dependencies detected (${cycles.cycles.length} cycle(s)) with fail-on-cycles enabled.`
      : undefined,
    failedLeakGate ? "Client code uses server code and fail-on-leaks is enabled." : undefined,
    options.failOnUploadError !== false ? uploadFailure : undefined,
  ]
    .filter(Boolean)
    .join(" ");

  return {
    ok: !failureReason,
    exitCode: failureReason ? 1 : 0,
    ...(failureReason ? { failureReason } : {}),
    ...(failedLeakGate ? { failedLeakPairs: leaks.map((pair) => describePair(pair)) } : {}),
    warnings: [
      ...fileLimitNotices,
      ...(leakCheckPartial ? [LEAK_CHECK_PARTIAL] : []),
      ...(riskWarning ? [riskWarning] : []),
      ...(uploadWarning ? [uploadWarning] : []),
      ...(uploadFailure && options.failOnUploadError === false ? [uploadFailure] : []),
    ],
    coverageNotices,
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
