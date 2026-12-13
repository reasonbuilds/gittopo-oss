import { computeBlastRadius, describeTableQueryEvidence } from "./blast-radius.js";
import { detectCycles, isSourceImport } from "./cycles.js";
import {
  type ClientToServerLeakDetail,
  type HighBlastRadiusDetail,
  type RepoHealthIssue,
  type RepoHealthIssueCategory,
  type RepoHealthIssueSeverity,
  type RepoHealthScore,
  type TangleWithLinkKinds,
  describeDatabaseTableUse,
  describePossibleLeak,
  describeServerCodeProof,
  describeUnconfirmedClientToServerLeaks,
  detectClientToServerLeaks,
  detectUnconfirmedClientToServerLeaks,
  findHighBlastRadiusHotspots,
  findServerCodeConfidence,
  findTanglesWithLinkKinds,
  formatNodeRef,
  leakCallsDatabase,
  scoreRepoHealth,
} from "./health-score.js";
import { GITTOPO_CLI_COMMAND, GITTOPO_SETUP_HINT } from "./install-command.js";
import type { GraphIR, GraphNode } from "./schema.js";
import { findServerClientRule } from "./server-code-rule.js";

export interface FixPromptItem {
  id: string;
  issueId: string;
  severity: RepoHealthIssueSeverity;
  category: RepoHealthIssueCategory;
  title: string;
  estimatedImpact: string;
  affectedFiles: string[];
  prompt: string;
}

export interface FixPromptOptions {
  /** The command that runs GitTopo for the reader. Defaults to the command of a build in GITTOPO_CHECKOUT. */
  command?: string;
}

function rerunLines(command: string, line: string): string[] {
  return command === GITTOPO_CLI_COMMAND ? [line, `- ${GITTOPO_SETUP_HINT}`] : [line];
}
const MAX_CONTEXT_LINES = 115;

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function pluralize(count: number, singular: string, plural?: string): string {
  return `${count} ${count === 1 ? singular : (plural ?? `${singular}s`)}`;
}

function formatSymbols(symbols: string[]): string {
  const clean = symbols.filter((s) => s.length > 0 && s !== "*");
  if (clean.length === 0) return "exports";
  if (clean.length <= 4) return clean.map((s) => `\`${s}\``).join(", ");
  return `${clean
    .slice(0, 4)
    .map((s) => `\`${s}\``)
    .join(", ")} (+${clean.length - 4} more)`;
}

function formatLineSuffix(line: number | undefined): string {
  return line !== undefined ? ` (line ${line})` : "";
}

function findDirectServerCallers(
  graph: GraphIR,
  nodeMap: Map<string, GraphNode>,
  targetNodeId: string,
) {
  const apiRoutes: string[] = [];
  const serverActions: string[] = [];
  const otherCallers: string[] = [];
  const likelyTableUsers = new Set<string>();

  for (const edge of graph.edges) {
    if (edge.target !== targetNodeId) continue;
    const src = nodeMap.get(edge.source);
    if (!src) continue;
    const ref = formatNodeRef(src, src.id);
    if (edge.kind === "db_query" && edge.confidence === "inferred") {
      if (src.directive !== "use_client" && edge.typeOnly !== true) likelyTableUsers.add(ref);
      continue;
    }
    if (src.kind === "api_route") {
      apiRoutes.push(ref);
    } else if (src.kind === "server_action") {
      serverActions.push(ref);
    } else if (src.directive !== "use_client") {
      otherCallers.push(ref);
    }
  }

  return {
    apiRoutes: [...new Set(apiRoutes)].sort(compareLex),
    serverActions: [...new Set(serverActions)].sort(compareLex),
    otherCallers: [...new Set(otherCallers)].sort(compareLex),
    likelyTableUsers: [...likelyTableUsers].sort(compareLex),
  };
}

function describeImportForPrompt(
  leak: ClientToServerLeakDetail | undefined,
  targetRef: string,
): string {
  if (!leak) return `imports server exports from \`${targetRef}\``;
  if (leak.reason === "db_table") return describeDatabaseTableUse(leak);
  const names = leak.symbols.filter((s) => s !== "*" && s !== "import()");
  const ways: string[] = [];
  if (names.length > 0) {
    ways.push(
      leak.reason === "server_sdk"
        ? `uses ${formatSymbols(names)} from \`${targetRef}\` at run time`
        : `imports ${formatSymbols(names)} from \`${targetRef}\``,
    );
  }
  if (leak.symbols.includes("import()")) {
    ways.push(`loads \`${targetRef}\` with a dynamic import()`);
  }
  if (leak.symbols.includes("*")) ways.push(`loads \`${targetRef}\` for its side effects`);
  if (ways.length === 0) ways.push(`imports \`${targetRef}\``);
  return ways.join(" and ");
}

function buildBoundaryLeakPrompt(
  graph: GraphIR,
  nodeMap: Map<string, GraphNode>,
  issue: RepoHealthIssue,
  leak: ClientToServerLeakDetail | undefined,
  command: string,
): FixPromptItem {
  const sourceRef = leak?.sourceRef ?? issue.affectedFiles[0] ?? "client file";
  const targetRef = leak?.targetRef ?? issue.affectedFiles[1] ?? "server module";
  const lineText = formatLineSuffix(leak?.line);
  const tableName = leak?.reason === "db_table" ? (leak.targetTables[0] ?? targetRef) : undefined;
  const callsDatabase = leak ? leakCallsDatabase(leak) : false;
  const howText = describeImportForPrompt(leak, targetRef);
  const possible = leak ? describePossibleLeak(leak) : undefined;
  if (leak && possible) {
    const names = leak.symbols.filter((s) => s !== "*" && s !== "import()");
    const proof =
      leak.possibleBecause === "build_loader" && leak.reason === "server_module"
        ? describeServerCodeProof(leak)
        : [];
    const steps =
      leak.possibleBecause === "build_loader"
        ? [
            `Open the loader rule that the app's build config adds for \`${targetRef}\` and check what the loader returns. If it holds no server code, no repair is needed for this finding.`,
            `If it does, keep that code in a server file and give \`${sourceRef}\` the data through props, an API route, or a Server Action instead.`,
          ]
        : [
            names.length > 0
              ? `Move ${formatSymbols(names)} into a file without server code and import it from there, or keep the server code of \`${targetRef}\` in a file that \`${sourceRef}\` does not import.`
              : `Keep the server code of \`${targetRef}\` in a file that \`${sourceRef}\` does not import.`,
          ];
    return {
      id: `fix:${issue.id}`,
      issueId: issue.id,
      severity: issue.severity,
      category: issue.category,
      title: `Check a possible client-to-server leak in ${sourceRef}`,
      estimatedImpact: "Checks a possible leak before changing client code",
      affectedFiles: issue.affectedFiles,
      prompt: [
        `Check the possible client-to-server leak where \`${sourceRef}\` (\`"use client"\`) ${howText}${lineText}.`,
        ...(proof.length > 0 ? [`\`${targetRef}\` is server code: it ${proof.join("; ")}.`] : []),
        possible,
        "",
        ...steps,
        ...rerunLines(command, `- After a repair, run the tests and re-run \`${command}\`.`),
      ].join("\n"),
    };
  }
  if (leak?.likelyOnly) {
    return {
      id: `fix:${issue.id}`,
      issueId: issue.id,
      severity: issue.severity,
      category: issue.category,
      title: `Check a possible client-to-server leak in ${sourceRef}`,
      estimatedImpact: "Checks a possible leak before changing client code",
      affectedFiles: issue.affectedFiles,
      prompt: [
        `Check the possible client-to-server leak where \`${sourceRef}\` (\`"use client"\`) ${howText}${lineText}.`,
        leak.queryNote,
        "",
        `Trace the object used for the query in \`${tableName ? sourceRef : targetRef}\` back to where it was created. If it is not a database client, no repair is needed for this finding.`,
        `If you confirm it is a database client, keep the query in a server file. Give \`${sourceRef}\` the data through props, an API route, or a Server Action instead.`,
        ...rerunLines(command, `- After a repair, run the tests and re-run \`${command}\`.`),
      ].join("\n"),
    };
  }
  const mixedTable = tableName && leak?.queryNote;

  const riskReasons: string[] = [];
  if (leak?.reason === "db_table") {
    riskReasons.push(
      `Table \`${tableName}\` (defined in \`${targetRef}\`) can be used only from server code, not from browser code.`,
    );
  } else if (leak?.reason === "api_route") {
    riskReasons.push(
      `\`${targetRef}\` is a server API route handler and should be invoked over HTTP instead of imported directly.`,
    );
  } else if (leak?.reason === "server_sdk") {
    const reason = findServerClientRule(leak.targetNodeId)?.reason ?? "";
    riskReasons.push(`\`${targetRef}\` can run only on the server. ${reason}`.trim());
  } else if (!leak?.queryNote) {
    const proof = leak ? describeServerCodeProof(leak) : [];
    const detailSuffix = proof.length > 0 ? `: it ${proof.join("; ")}` : "";
    riskReasons.push(`\`${targetRef}\` is server code${detailSuffix}.`);
  }
  if (leak?.queryNote) riskReasons.push(leak.queryNote);
  riskReasons.push(
    mixedTable
      ? "The proven use of the database table belongs on the server. Verify the likely query separately before changing it."
      : tableName && callsDatabase
        ? `Calling the database inside \`"use client"\` file \`${sourceRef}\` puts that database call and the database client it uses into the browser bundle.`
        : tableName
          ? `Importing table object \`${tableName}\` into \`"use client"\` file \`${sourceRef}\` puts \`${targetRef}\` and the modules it imports into the browser bundle.`
          : `Loading \`${targetRef}\` at runtime inside \`"use client"\` file \`${sourceRef}\` pulls that server code into the browser bundle.`,
  );

  const serverCallers = leak
    ? findDirectServerCallers(graph, nodeMap, leak.targetNodeId)
    : { apiRoutes: [], serverActions: [], otherCallers: [], likelyTableUsers: [] };

  const bridgeSuggestions: string[] = [];
  if (serverCallers.apiRoutes.length > 0) {
    bridgeSuggestions.push(
      `existing API endpoint ${serverCallers.apiRoutes
        .slice(0, 2)
        .map((r) => `\`${r}\``)
        .join(" or ")}`,
    );
  }
  if (serverCallers.serverActions.length > 0) {
    bridgeSuggestions.push(
      `existing Server Action ${serverCallers.serverActions
        .slice(0, 2)
        .map((r) => `\`${r}\``)
        .join(" or ")}`,
    );
  }
  const bridgeInstruction =
    bridgeSuggestions.length > 0
      ? `Route the client call through ${bridgeSuggestions.join(" or ")} (or add a dedicated Server Action / API handler) passing only JSON-serializable arguments.`
      : tableName
        ? `Move the ${callsDatabase && !mixedTable ? "database call" : `code that uses table \`${tableName}\``} into a dedicated API route handler or \`"use server"\` Server Action, and call that from \`${sourceRef}\` with plain JSON-serializable arguments.`
        : `Create a dedicated API route handler or \`"use server"\` Server Action wrapper around \`${targetRef}\`, and call it from \`${sourceRef}\` with plain JSON-serializable arguments.`;

  const directUsers = [
    ...new Set([
      ...serverCallers.apiRoutes,
      ...serverCallers.serverActions,
      ...serverCallers.otherCallers,
    ]),
  ]
    .filter((ref) => ref !== sourceRef && ref !== targetRef)
    .sort(compareLex);
  const shownDirectUsers = directUsers.slice(0, 6).map((c) => `\`${c}\``);
  if (directUsers.length > 6) shownDirectUsers.push(`${directUsers.length - 6} more`);

  const watchOutLines = tableName
    ? directUsers.length > 0
      ? [
          `- Table \`${tableName}\` is also used by ${shownDirectUsers.join(", ")}. Keep those server-side uses working.`,
        ]
      : [`- Keep the server-side uses of table \`${tableName}\` working.`]
    : directUsers.length > 0
      ? [
          `- \`${targetRef}\` is also used by ${shownDirectUsers.join(", ")}. Keep its server exports backward-compatible.`,
        ]
      : [`- Keep \`${targetRef}\` working cleanly for all server-side callers.`];
  if (tableName && serverCallers.likelyTableUsers.length > 0) {
    watchOutLines.push(
      `- The query to \`${tableName}\` in ${serverCallers.likelyTableUsers.map((ref) => `\`${ref}\``).join(", ")} is likely, not proven. Check before changing those files.`,
    );
  }

  const refactorSteps = tableName
    ? [
        mixedTable
          ? `1. Remove the proven use of table \`${tableName}\` from \`${sourceRef}\`.`
          : callsDatabase
            ? `1. Remove the direct use of table \`${tableName}\` from \`${sourceRef}\`.`
            : `1. Remove the import of table object \`${tableName}\` from \`${sourceRef}\`.`,
        `2. ${bridgeInstruction}`,
        `3. Give \`${sourceRef}\` the data it needs as props or as the return value of that server call.`,
        callsDatabase
          ? `4. Confirm no \`"use client"\` file calls the database itself.`
          : `4. Confirm no \`"use client"\` file imports a database table object.`,
      ]
    : [
        `1. Remove the run-time import of \`${targetRef}\` from \`${sourceRef}\`.`,
        `2. ${bridgeInstruction}`,
        `3. If \`${sourceRef}\` only needs TypeScript types from \`${targetRef}\`, convert those imports to \`import type { ... }\` or move shared types into a client-safe types file.`,
        `4. Confirm no \`"use client"\` component imports \`${targetRef}\` or its database/server dependencies.`,
      ];

  const prompt = [
    `Fix the client-to-server boundary leak where \`${sourceRef}\` (\`"use client"\`) ${howText}${lineText}.`,
    "",
    "Why this matters:",
    ...riskReasons.map((r) => `- ${r}`),
    "",
    "What could break if edited carelessly:",
    ...watchOutLines,
    "",
    "Refactor steps:",
    ...refactorSteps,
    "",
    "Verification:",
    "- Run your typecheck, test suite, and production build to confirm client bundling succeeds without regressions.",
    ...rerunLines(command, `- Re-run \`${command}\` to confirm the boundary leak is resolved.`),
  ].join("\n");

  return {
    id: `fix:${issue.id}`,
    issueId: issue.id,
    severity: issue.severity,
    category: issue.category,
    title: tableName
      ? `Remove ${mixedTable ? "database access" : callsDatabase ? "database call" : "database table import"} from client file ${sourceRef}`
      : `Remove server import from client file ${sourceRef}`,
    estimatedImpact: "Removes 1 client-to-server leak · keeps server code out of client bundles",
    affectedFiles: issue.affectedFiles,
    prompt,
  };
}

function traceCycleEdges(
  graph: GraphIR,
  nodeMap: Map<string, GraphNode>,
  cycleNodeIds: string[],
): string[] {
  const memberSet = new Set(cycleNodeIds);
  const edgesInCycle = graph.edges
    .filter(
      (edge) =>
        isSourceImport(edge.kind) && memberSet.has(edge.source) && memberSet.has(edge.target),
    )
    .sort((a, b) => compareLex(a.source, b.source) || compareLex(a.target, b.target));

  return edgesInCycle.slice(0, 8).map((edge) => {
    const srcRef = formatNodeRef(nodeMap.get(edge.source), edge.source);
    const tgtRef = formatNodeRef(nodeMap.get(edge.target), edge.target);
    return `- \`${srcRef}\` imports ${formatSymbols(edge.symbols)} from \`${tgtRef}\`${formatLineSuffix(edge.line)}`;
  });
}

function buildCircularDepPrompt(
  graph: GraphIR,
  nodeMap: Map<string, GraphNode>,
  issue: RepoHealthIssue,
  cycleNodeIds: string[] | undefined,
  command: string,
): FixPromptItem {
  const files = issue.affectedFiles;
  const chainLines =
    cycleNodeIds && cycleNodeIds.length > 0
      ? traceCycleEdges(graph, nodeMap, cycleNodeIds)
      : [`- Circular chain across: ${files.map((f) => `\`${f}\``).join(" <-> ")}`];

  const blast =
    cycleNodeIds && cycleNodeIds.length > 0
      ? computeBlastRadius(graph, {
          changedNodeIds: cycleNodeIds,
          maxUpstreamHops: 2,
          maxDownstreamHops: 1,
        })
      : null;

  const cycleSet = new Set(cycleNodeIds ?? []);
  const externalCallers = blast
    ? Object.entries(blast.impactByNodeId)
        .filter(([id, imp]) => imp.direction === "upstream" && !cycleSet.has(id))
        .map(([id]) => formatNodeRef(nodeMap.get(id), id))
        .sort(compareLex)
        .slice(0, 6)
    : [];

  const watchOutLine =
    externalCallers.length > 0
      ? `- Upstream callers depend on these files: ${externalCallers.map((c) => `\`${c}\``).join(", ")}. Preserve their public export names and behavior.`
      : "- Keep exported function signatures and behavior unchanged for any callers or tests.";

  const shortPair =
    files.length === 2
      ? `${files[0]} and ${files[1]}`
      : `${files.slice(0, 3).join(", ")}${files.length > 3 ? ` (+${files.length - 3} more)` : ""}`;

  const prompt = [
    `Break the circular import loop involving ${files.map((f) => `\`${f}\``).join(" <-> ")}.`,
    "",
    "Detected import loop:",
    ...chainLines,
    "",
    "What could break if edited carelessly:",
    watchOutLine,
    "- Circular runtime imports can evaluate to `undefined` at module load time depending on import order.",
    "",
    "Refactor steps:",
    "1. Inspect the symbols exchanged in the loop above and separate shared helpers or data contracts from higher-level orchestration.",
    "2. Move shared runtime helpers or types into a new leaf module that imports none of the files in the loop (or break one edge via dependency injection / callback parameters).",
    "3. Change any type-only imports between these files to `import type { ... }` so they disappear at runtime.",
    "4. Re-export any public functions from the original module only if external callers rely on the old import path, without re-introducing a back-edge.",
    "",
    "Verification:",
    "- Run your typecheck, test suite, and build to confirm runtime behavior is unchanged.",
    ...rerunLines(
      command,
      `- Re-run \`${command} check --fail-on-cycles\` to verify zero circular imports remain.`,
    ),
  ].join("\n");

  return {
    id: `fix:${issue.id}`,
    issueId: issue.id,
    severity: issue.severity,
    category: issue.category,
    title: `Break circular import loop between ${shortPair}`,
    estimatedImpact: `Breaks a ${files.length}-file circular import`,
    affectedFiles: files,
    prompt,
  };
}

function describeHotspotTable(
  hotspot: HighBlastRadiusDetail,
  table: string,
  index: number,
): string {
  const evidence = hotspot.tableQueryEvidence;
  const id = evidence?.impactedTableIds[index];
  const note = id && describeTableQueryEvidence(evidence, id);
  return note ? `${table} (${note})` : table;
}

function buildHighBlastRadiusPrompt(
  issue: RepoHealthIssue,
  hotspot: HighBlastRadiusDetail | undefined,
  command: string,
): FixPromptItem {
  const targetFile = hotspot?.filePath ?? issue.affectedFiles[0] ?? "shared module";

  const surfaceLines: string[] = [];
  if (hotspot && hotspot.impactedRoutes.length > 0) {
    surfaceLines.push(
      `- Pages affected (${hotspot.impactedRoutes.length}): ${hotspot.impactedRoutes
        .slice(0, 5)
        .map((r) => `\`${r}\``)
        .join(", ")}`,
    );
  }
  if (hotspot && hotspot.impactedApiRoutes.length > 0) {
    surfaceLines.push(
      `- API routes & Server Actions affected (${hotspot.impactedApiRoutes.length}): ${hotspot.impactedApiRoutes
        .slice(0, 5)
        .map((r) => `\`${r}\``)
        .join(", ")}`,
    );
  }
  if (hotspot && hotspot.impactedTables.length > 0) {
    surfaceLines.push(
      `- Database tables touched (${hotspot.impactedTables.length}): ${hotspot.impactedTables
        .slice(0, 6)
        .map((t, index) => describeHotspotTable(hotspot, `\`${t}\``, index))
        .join(", ")}`,
    );
  }
  if (hotspot && hotspot.impactedExternals.length > 0) {
    surfaceLines.push(
      `- External services touched: ${hotspot.impactedExternals.slice(0, 5).join(", ")}`,
    );
  }
  if (hotspot && hotspot.directCallers.length > 0) {
    surfaceLines.push(
      `- Direct callers (${hotspot.directCallers.length}): ${hotspot.directCallers
        .slice(0, 6)
        .map((c) => `\`${c}\``)
        .join(", ")}`,
    );
  }
  if (surfaceLines.length === 0) {
    surfaceLines.push(
      `- Connected files (${issue.impactCount}): ${issue.affectedFiles.map((f) => `\`${f}\``).join(", ")}`,
    );
  }

  const exportsHint =
    hotspot && hotspot.exportedSymbols.length > 0
      ? `Current exports in \`${targetFile}\`: ${formatSymbols(hotspot.exportedSymbols)}.`
      : `Inspect the responsibilities currently combined inside \`${targetFile}\`.`;

  const prompt = [
    `Reduce change risk in high-impact file \`${targetFile}\` by splitting its responsibilities into smaller, focused modules.`,
    "",
    "What breaks if this file is edited carelessly:",
    ...surfaceLines,
    "",
    "Refactor steps:",
    `1. ${exportsHint}`,
    `2. Split distinct concerns out of \`${targetFile}\` into focused modules (for example: separating database reads/writes, external service adapters, and feature-specific workflows).`,
    "3. Update direct callers incrementally so each page or API endpoint imports only the focused module it actually needs.",
    "4. Keep existing exported function signatures stable (or leave a thin compatibility wrapper temporarily) until every caller has migrated.",
    "",
    "Verification:",
    "- Add or run targeted tests covering every affected page, API endpoint, and database interaction listed above.",
    ...rerunLines(
      command,
      `- Run your full typecheck, test suite, and build, then re-run \`${command}\` to confirm reduced blast radius.`,
    ),
  ].join("\n");

  return {
    id: `fix:${issue.id}`,
    issueId: issue.id,
    severity: issue.severity,
    category: issue.category,
    title: `Split high-impact module ${targetFile}`,
    estimatedImpact: `Isolates ${pluralize(issue.impactCount, "connected file")}`,
    affectedFiles: issue.affectedFiles,
    prompt,
  };
}

function describeTangleLink(edge: TangleWithLinkKinds["edges"][number]): string {
  const source = `- \`${edge.sourceRef}\``;
  const target = `\`${edge.targetRef}\`${formatLineSuffix(edge.line)}`;
  if (isSourceImport(edge.kind)) {
    return `${source} imports ${formatSymbols(edge.symbols)} from ${target}`;
  }
  switch (edge.kind) {
    case "route_call":
      return edge.symbols.length
        ? `${source} requests ${formatSymbols(edge.symbols)} from ${target}`
        : `${source} requests ${target}`;
    case "db_query":
      return edge.likelyQuery
        ? `${source} likely queries ${target} (not proven)`
        : `${source} queries ${target}`;
    case "fk_relation":
      return `${source} references the table ${target}`;
    case "sdk_call":
      return `${source} calls the external service ${target}`;
  }
}

function buildCrossDomainTanglePrompt(
  issue: RepoHealthIssue,
  tangle: TangleWithLinkKinds | undefined,
  command: string,
): FixPromptItem {
  const domainA = tangle?.domainALabel ?? "Feature A";
  const domainB = tangle?.domainBLabel ?? "Feature B";
  const isBidi = tangle?.bidirectional ?? false;
  const importsOnly = tangle?.edges.every((edge) => isSourceImport(edge.kind));
  const link = importsOnly ? "import" : "connection";

  const edgeLines =
    tangle && tangle.edges.length > 0
      ? tangle.edges.slice(0, 6).map(describeTangleLink)
      : [`- Connected files: ${issue.affectedFiles.map((f) => `\`${f}\``).join(", ")}`];

  const directionNote = isBidi
    ? `\`${domainA}\` and \`${domainB}\` depend on each other in both directions across ${pluralize(tangle?.edgeCount ?? issue.impactCount, link)}.`
    : `\`${domainA}\` and \`${domainB}\` have ${pluralize(tangle?.edgeCount ?? issue.impactCount, `direct cross-feature ${link}`)}.`;

  const prompt = [
    `Reduce cross-feature coupling between ${domainA} and ${domainB}.`,
    "",
    `Detected cross-feature ${link}s:`,
    ...edgeLines,
    "",
    "Why this slows down changes:",
    `- ${directionNote}`,
    "- Tightly coupled areas force edits in one feature to unexpectedly break or re-test the other.",
    "",
    "Refactor steps:",
    `1. Decide a single allowed dependency direction between ${domainA} and ${domainB} (no two-way ${link}s).`,
    "2. Move genuinely shared types, validation schemas, or pure helpers into a shared module that neither feature owns.",
    "3. Expose one narrow service interface for legitimate cross-feature calls instead of importing internal files directly.",
    importsOnly
      ? "4. Switch type-only cross-imports to `import type { ... }`."
      : "4. If a file only imports types, use `import type { ... }`.",
    "",
    "Verification:",
    "- Run your typecheck, test suite, and build to confirm both features behave identically.",
    ...rerunLines(
      command,
      `- Re-run \`${command}\` to confirm the cross-feature coupling is resolved.`,
    ),
  ].join("\n");

  return {
    id: `fix:${issue.id}`,
    issueId: issue.id,
    severity: issue.severity,
    category: issue.category,
    title: `Decouple ${domainA} and ${domainB}`,
    estimatedImpact: `Removes ${pluralize(tangle?.edgeCount ?? issue.impactCount, `cross-feature ${link}`)}`,
    affectedFiles: issue.affectedFiles,
    prompt,
  };
}

export function generateFixPrompts(
  graph: GraphIR,
  health?: RepoHealthScore,
  options: FixPromptOptions = {},
): FixPromptItem[] {
  const score = health ?? scoreRepoHealth(graph);
  const command = options.command ?? GITTOPO_CLI_COMMAND;
  if (score.issues.length === 0) {
    return [];
  }

  const nodeMap = new Map<string, GraphNode>(graph.nodes.map((n) => [n.id, n]));
  const leaks = detectClientToServerLeaks(graph);
  const leakByIssueId = new Map<string, ClientToServerLeakDetail>();
  for (const leak of leaks) {
    leakByIssueId.set(`boundary_leak:${leak.sourceRef}->${leak.targetRef}`, leak);
  }

  const cycleReport = detectCycles(graph, { excludeUtilities: true });
  const cycleByIssueId = new Map<string, string[]>();
  for (const cycle of cycleReport.cycles) {
    const files = cycle.map((id) => formatNodeRef(nodeMap.get(id), id));
    cycleByIssueId.set(`circular_dep:${files.join("+")}`, cycle);
  }

  const hotspots = findHighBlastRadiusHotspots(graph);
  const hotspotByIssueId = new Map<string, HighBlastRadiusDetail>();
  for (const hotspot of hotspots) {
    hotspotByIssueId.set(`high_blast_radius:${hotspot.filePath}`, hotspot);
  }

  const { tangles } = findTanglesWithLinkKinds(graph, new Set(cycleReport.cycleEdgeIds));
  const tangleByIssueId = new Map<string, TangleWithLinkKinds>();
  for (const tangle of tangles) {
    tangleByIssueId.set(`cross_domain_tangle:${tangle.domainAId}<->${tangle.domainBId}`, tangle);
  }

  const prompts: FixPromptItem[] = [];
  for (const issue of score.issues) {
    if (issue.category === "boundary_leak") {
      prompts.push(
        buildBoundaryLeakPrompt(graph, nodeMap, issue, leakByIssueId.get(issue.id), command),
      );
    } else if (issue.category === "circular_dep") {
      prompts.push(
        buildCircularDepPrompt(graph, nodeMap, issue, cycleByIssueId.get(issue.id), command),
      );
    } else if (issue.category === "high_blast_radius") {
      prompts.push(buildHighBlastRadiusPrompt(issue, hotspotByIssueId.get(issue.id), command));
    } else {
      prompts.push(buildCrossDomainTanglePrompt(issue, tangleByIssueId.get(issue.id), command));
    }
  }

  return prompts;
}

function formatCappedInlineList(items: string[], maxItems: number, backtick = true): string {
  const shown = items.slice(0, maxItems).map((item) => (backtick ? `\`${item}\`` : item));
  const remaining = items.length - shown.length;
  if (remaining > 0) {
    return `${shown.join(", ")} (+${remaining} more)`;
  }
  return shown.join(", ");
}

function findServerOnlyModules(graph: GraphIR) {
  const serverCode = findServerCodeConfidence(graph);
  const certain = new Set<string>();
  const likely = new Set<string>();
  for (const node of graph.nodes) {
    if (!node.filePath) continue;
    if (
      node.kind === "db_table" ||
      node.kind === "external_sdk" ||
      node.kind === "domain" ||
      node.kind === "app"
    ) {
      continue;
    }
    if (node.directive === "use_client" || node.kind === "server_action") continue;
    const confidence = node.kind === "api_route" ? "deterministic" : serverCode.get(node.id);
    if (confidence === "deterministic") certain.add(node.filePath);
    if (confidence === "inferred") likely.add(node.filePath);
  }

  return {
    certain: [...certain].sort(compareLex),
    likely: [...likely].filter((file) => !certain.has(file)).sort(compareLex),
  };
}

export function generateCompactAgentContext(
  graph: GraphIR,
  health?: RepoHealthScore,
  options: FixPromptOptions = {},
): string {
  const command = options.command ?? GITTOPO_CLI_COMMAND;
  const score = health ?? scoreRepoHealth(graph);
  const nodeMap = new Map<string, GraphNode>(graph.nodes.map((n) => [n.id, n]));
  const leaks = detectClientToServerLeaks(graph);
  const cycleReport = detectCycles(graph, { excludeUtilities: true });
  const hotspots = findHighBlastRadiusHotspots(graph);
  const serverOnlyFiles = findServerOnlyModules(graph);

  const pages = graph.nodes
    .filter((n) => n.kind === "route")
    .map((n) => formatNodeRef(n, n.id))
    .sort(compareLex);

  const apiRoutes = graph.nodes
    .filter((n) => n.kind === "api_route")
    .map((n) => {
      const ref = formatNodeRef(n, n.id);
      return n.httpMethods && n.httpMethods.length > 0
        ? `${ref} (${n.httpMethods.join(", ")})`
        : ref;
    })
    .sort(compareLex);

  const serverActions = graph.nodes
    .filter((n) => n.kind === "server_action")
    .map((n) => formatNodeRef(n, n.id))
    .sort(compareLex);

  const dbTables = graph.nodes
    .filter((n) => n.kind === "db_table")
    .map((n) => n.label)
    .sort(compareLex);

  const externalSdks = graph.nodes
    .filter((n) => n.kind === "external_sdk")
    .map((n) => n.label)
    .sort(compareLex);

  const lines: string[] = [];
  const repoTitle = `${graph.repo.owner}/${graph.repo.name}`;
  const aiSummary =
    score.metrics.aiSdksDetected.length > 0
      ? ` · AI SDKs: ${score.metrics.aiSdksDetected.join(", ")}`
      : "";

  lines.push(`# Architecture Rules — ${repoTitle}`);
  lines.push("");
  lines.push(
    `Score: **${score.score}/100 (${score.grade})** · ${pluralize(score.metrics.totalFiles, "file")} · ${pluralize(score.metrics.totalRoutes, "route/API", "routes/APIs")} · ${pluralize(score.metrics.totalTables, "database table")}${aiSummary}`,
  );
  lines.push("");

  // Section 1: Entry Points
  lines.push("## Entry Routes & APIs");
  if (pages.length === 0 && apiRoutes.length === 0 && serverActions.length === 0) {
    lines.push("- No web routes or API endpoints detected (library or service package).");
  } else {
    if (pages.length > 0) {
      lines.push(`- Pages: ${formatCappedInlineList(pages, 8)}`);
    }
    if (apiRoutes.length > 0) {
      lines.push(`- API routes: ${formatCappedInlineList(apiRoutes, 8)}`);
    }
    if (serverActions.length > 0) {
      lines.push(`- Server Actions: ${formatCappedInlineList(serverActions, 6)}`);
    }
  }
  lines.push("");

  // Section 2: Critical High-Blast-Radius Files
  lines.push("## High-Impact Files");
  if (hotspots.length > 0) {
    for (const hotspot of hotspots.slice(0, 6)) {
      const impactBits: string[] = [];
      if (hotspot.impactedRoutes.length > 0) {
        impactBits.push(pluralize(hotspot.impactedRoutes.length, "page"));
      }
      if (hotspot.impactedApiRoutes.length > 0) {
        impactBits.push(pluralize(hotspot.impactedApiRoutes.length, "API endpoint"));
      }
      if (hotspot.impactedTables.length > 0) {
        impactBits.push(
          `${pluralize(hotspot.impactedTables.length, "table")} (${hotspot.impactedTables
            .slice(0, 3)
            .map((table, index) => describeHotspotTable(hotspot, table, index))
            .join(", ")})`,
        );
      }
      if (hotspot.impactedExternals.length > 0) {
        impactBits.push(hotspot.impactedExternals.slice(0, 2).join(", "));
      }
      const impactText =
        impactBits.length > 0
          ? `impacts ${impactBits.join(", ")}`
          : `used by ${pluralize(hotspot.upstreamCount, "dependent file")}`;
      lines.push(`- \`${hotspot.filePath}\`: ${impactText}. Test affected callers after edits.`);
    }
    if (hotspots.length > 6) {
      lines.push(`- Plus ${hotspots.length - 6} additional high-impact files.`);
    }
  } else {
    lines.push("- None detected.");
  }
  lines.push("");

  // Section 3: Forbidden Client -> Server Boundaries
  lines.push("## Client & Server Boundaries");
  lines.push(
    '- Never import database modules, API route handlers, or server-only env files into `"use client"` files. Use `"use server"` actions, API routes, or `import type`.',
  );
  if (serverOnlyFiles.certain.length > 0) {
    lines.push(
      `- Server-only modules (do not import from \`"use client"\`): ${formatCappedInlineList(serverOnlyFiles.certain, 6)}`,
    );
  }
  if (serverOnlyFiles.likely.length > 0) {
    lines.push(
      `- Possible server-only modules (their database queries are likely, not proven): ${formatCappedInlineList(serverOnlyFiles.likely, 6)}`,
    );
  }
  if (leaks.length > 0) {
    const hasLikelyOnly = leaks.some((leak) => leak.likelyOnly);
    lines.push(
      hasLikelyOnly ? "- Client-to-server boundary findings:" : "- Active boundary leaks to fix:",
    );
    for (const leak of leaks.slice(0, 5)) {
      lines.push(
        `  - \`${leak.sourceRef}\` -> \`${leak.targetRef}\` (${formatSymbols(leak.symbols)})${leak.likelyOnly ? ". Possible leak." : ""}${leak.queryNote ? ` ${leak.queryNote}` : ""}${leak.possibleBecause ? ` ${describePossibleLeak(leak)}` : ""}`,
      );
    }
    if (leaks.length > 5) {
      lines.push(
        `  - Plus ${leaks.length - 5} more boundary ${hasLikelyOnly ? "findings" : "leaks"}.`,
      );
    }
  }
  const unconfirmedLeakCount = detectUnconfirmedClientToServerLeaks(graph).length;
  if (unconfirmedLeakCount > 0) {
    lines.push(`- ${describeUnconfirmedClientToServerLeaks(unconfirmedLeakCount)}`);
  }
  lines.push("");

  // Section 4: Circular imports (only if present to stay compact & zero-bloat)
  if (cycleReport.cycles.length > 0) {
    lines.push("## Circular Import Loops");
    for (const cycle of cycleReport.cycles.slice(0, 5)) {
      const refs = cycle.map((id) => formatNodeRef(nodeMap.get(id), id));
      lines.push(`- Avoid extending and break loop: ${refs.map((r) => `\`${r}\``).join(" <-> ")}`);
    }
    if (cycleReport.cycles.length > 5) {
      lines.push(`- Plus ${cycleReport.cycles.length - 5} more circular loops.`);
    }
    lines.push("");
  }

  // Section 5: Database Tables & External Services / AI SDKs
  lines.push("## Database Tables & External Services");
  if (dbTables.length > 0) {
    lines.push(`- Database tables (${dbTables.length}): ${formatCappedInlineList(dbTables, 16)}`);
  } else {
    lines.push("- Database tables: none detected.");
  }
  if (externalSdks.length > 0) {
    lines.push(
      `- External SDKs (${externalSdks.length}): ${formatCappedInlineList(externalSdks, 12, false)}`,
    );
  } else {
    lines.push("- External SDKs: none detected.");
  }
  if (score.metrics.aiSdksDetected.length > 0) {
    lines.push(`- AI SDKs: ${score.metrics.aiSdksDetected.join(", ")}`);
  }
  lines.push("");

  lines.push("## Before Merging Changes");
  lines.push(
    ...rerunLines(
      command,
      `- Re-run \`${command}\` after editing imports, routes, or database code to verify no new leaks or loops.`,
    ),
  );
  lines.push("");

  // Hard compact cap (< 120 lines) while always preserving the required footer
  const maxBodyLines = MAX_CONTEXT_LINES - 1;
  const trimmedBody = lines.length > maxBodyLines ? lines.slice(0, maxBodyLines) : lines;
  trimmedBody.push(`<!-- Generated by gittopo.com | ${command} context -->`);

  return trimmedBody.join("\n");
}
