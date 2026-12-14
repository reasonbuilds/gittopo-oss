import type { GraphIR, RunCoverage } from "@gittopo/graph-ir";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import manifest from "../package.json" with { type: "json" };
import {
  CheckBoundaryHealthInputSchema,
  DEFAULT_GITTOPO_BASE_URL,
  GetArchitectureOverviewInputSchema,
  GetBlastRadiusInputSchema,
  GetPrArchitectureDiffInputSchema,
  TracePathInputSchema,
  checkBoundaryHealth,
  fileLimitFields,
  getArchitectureOverview,
  getBlastRadius,
  getPrArchitectureDiff,
  serializeCompactToolOutput,
  tracePath,
} from "./tools.js";

export interface LocalMcpServerOptions {
  ir: GraphIR;
  baseUrl?: string;
  publicGitHub?: boolean;
  droppedCodeFiles?: number;
  coverage?: RunCoverage;
  name?: string;
  version?: string;
}

export function createLocalMcpServer(options: LocalMcpServerOptions): McpServer {
  const ctx = {
    ir: options.ir,
    baseUrl: options.baseUrl ?? DEFAULT_GITTOPO_BASE_URL,
    publicGitHub: options.publicGitHub === true,
    ...(options.droppedCodeFiles !== undefined
      ? { droppedCodeFiles: options.droppedCodeFiles }
      : {}),
    ...(options.coverage !== undefined ? { coverage: options.coverage } : {}),
  };

  const answer = (run: () => unknown, baseIr?: GraphIR) => {
    try {
      return { content: [{ type: "text" as const, text: serializeCompactToolOutput(run()) }] };
    } catch (error) {
      const notices = fileLimitFields(ctx, baseIr);
      if (Object.keys(notices).length === 0) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: serializeCompactToolOutput({ ...notices, error: message }),
          },
        ],
      };
    }
  };

  const server = new McpServer({
    name: options.name ?? "gittopo",
    version: options.version ?? manifest.version,
  });

  server.registerTool(
    "get_architecture_overview",
    {
      title: "Architecture Overview",
      description:
        "Returns a semantic-zoom architecture map (domains, DB tables, external SDKs, top super-edges, utility count, and clickable GitTopo canvas deep-link). Areas that share a name are shown with their app. If several areas match the domain you ask for, the answer lists them in matchingAreas instead; if none does, it says so and lists every area name. For one area, domainNodes lists the area's own files first, then the items outside the area that link to them or that they link to, marked isGhost. When the answer may not show all of these, because the map view leaves some out, the list stops at 30 entries or the answer is too long and comes back cut, areaTotals comes before every list. It gives totals for the whole area, not counts of this answer: ownFiles is how many files the area has, and outsideItems how many items outside the area link to them or are linked from them. Shared helpers are in neither total; utilityCount is the number of shared helpers in the whole map. Compare the totals with the entries you can read: an own file or outside item that is not in the list you received is not in this answer. When areaTotals is missing, the answer is whole and domainNodes lists every own file and every outside item. hiddenNodeCount is how many boxes the map view leaves out, because it draws at most 150.",
      inputSchema: GetArchitectureOverviewInputSchema.shape,
    },
    async (args) => answer(() => getArchitectureOverview(ctx, args)),
  );

  server.registerTool(
    "get_blast_radius",
    {
      title: "Blast Radius Analysis",
      description:
        "Computes deterministic upstream and downstream blast radius for target files or node IDs, returning risk level, impacted routes/APIs/tables/SDKs, crossed domains, hop breakdown, and a GitTopo deep-link. A path through a shared helper is always kept.",
      inputSchema: GetBlastRadiusInputSchema.shape,
    },
    async (args) => answer(() => getBlastRadius(ctx, args)),
  );

  server.registerTool(
    "trace_path",
    {
      title: "Trace Dependency Path",
      description:
        "Finds the deterministic shortest directed dependency path (BFS) between two nodes, files, DB tables, or external SDKs with edge kinds, confidence, and imported symbols.",
      inputSchema: TracePathInputSchema.shape,
    },
    async (args) => answer(() => tracePath(ctx, args)),
  );

  server.registerTool(
    "get_pr_architecture_diff",
    {
      title: "PR Architecture Diff",
      description:
        "Analyzes pull request architectural impact for changed files (full GraphIR diff when base_ir is provided, otherwise blast-radius analysis) including introduced cycles, new cross-domain edges, impacted surfaces, and PR deep-link. With base_ir, a loop that gained or lost files is listed once in changedCycles, not as a new loop and a fixed one; grew is true when a loop now holds a file that was not in the same loop before, and such a loop raises the risk like a new one. When the change deletes files, formerImpact lists, from base_ir, the deleted and changed files as they were, the files that used them (users) and what they used (uses), and riskLevel is the higher of the two maps.",
      inputSchema: GetPrArchitectureDiffInputSchema.shape,
    },
    async (args) => answer(() => getPrArchitectureDiff(ctx, args), args.base_ir),
  );

  server.registerTool(
    "check_boundary_health",
    {
      title: "Boundary Health Check",
      description:
        "Runs Tarjan SCC circular dependency detection, checks client-to-server boundary leaks ('use client' importing DB tables or non-action server modules), and lists the top 10 highest-coupling nodes. exclude_utilities leaves a true shared helper out of the loop check and the coupling list. It does not change which files change impact lists.",
      inputSchema: CheckBoundaryHealthInputSchema.shape,
    },
    async (args) => answer(() => checkBoundaryHealth(ctx, args)),
  );

  return server;
}
