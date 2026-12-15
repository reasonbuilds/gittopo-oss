import type { GraphIR, RunCoverage } from "@gittopo/graph-ir";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import manifest from "../package.json" with { type: "json" };
import {
  CheckBoundaryHealthInputSchema,
  DEFAULT_GITTOPO_BASE_URL,
  GetArchitectureOverviewInputSchema,
  GetBlastRadiusInputSchema,
  GetPrArchitectureDiffInputSchema,
  type ListPage,
  MAX_TOOL_OUTPUT_BYTES,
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

  /**
   * The last whole answer, kept so that asking for the pages of one answer computes it once.
   * The map does not change while the server runs, so the same question gets the same answer.
   */
  let last: { question: string; whole: object } | undefined;

  const answer = (
    tool: string,
    run: () => object,
    args: ListPage & Record<string, unknown>,
    baseIr?: GraphIR,
  ) => {
    const { list, offset, ...rest } = args;
    const question = JSON.stringify([tool, rest]);
    try {
      const whole = last?.question === question ? last.whole : run();
      last = { question, whole };
      return {
        content: [
          {
            type: "text" as const,
            text: serializeCompactToolOutput(whole, { list, offset }),
          },
        ],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: serializeCompactToolOutput({ ...fileLimitFields(ctx, baseIr), error: message }),
          },
        ],
      };
    }
  };

  const SHORTENED_LISTS = `Every answer is valid JSON of at most ${MAX_TOOL_OUTPUT_BYTES} bytes, unless a part that is not a list, such as one long entry, is longer by itself. When a list does not fit, the answer holds its first entries and names it in shortened.lists with its total; call the tool again with the same arguments plus list and offset from that list's next to receive the entries after them. An object keyed by whole numbers, such as hopBreakdown, counts as a list of its entries. An error is sent as JSON too, in error. When the run that made the map did not read some files or folders, coverageNotices counts them in every answer and page, and namesNotRead names them in the first answer.`;

  const server = new McpServer({
    name: options.name ?? "gittopo",
    version: options.version ?? manifest.version,
  });

  server.registerTool(
    "get_architecture_overview",
    {
      title: "Architecture Overview",
      description: `Returns a semantic-zoom architecture map (domains, DB tables, external SDKs, top super-edges, utility count, and clickable GitTopo canvas deep-link). Areas that share a name are shown with their app. If several areas match the domain you ask for, the answer lists them in matchingAreas instead; if none does, it says so and lists every area name. For one area, domainNodes lists the area's own files first, then the items outside the area that link to them or that they link to, marked isGhost. An area answer starts with areaTotals, before every list. It gives totals for the whole area, not counts of this answer: ownFiles is how many files the area has, and outsideItems how many items outside the area link to them or are linked from them. Shared helpers are in neither total; utilityCount is the number of shared helpers in the whole map. Compare the totals with the entries you can read: domainNodes lists at most the boxes the map view draws, so an own file or outside item that is not in it is not in this answer. hiddenNodeCount is how many boxes the map view leaves out, because it draws at most 150. ${SHORTENED_LISTS}`,
      inputSchema: GetArchitectureOverviewInputSchema.shape,
    },
    async (args) =>
      answer("get_architecture_overview", () => getArchitectureOverview(ctx, args), args),
  );

  server.registerTool(
    "get_blast_radius",
    {
      title: "Blast Radius Analysis",
      description: `Computes deterministic upstream and downstream blast radius for target files or node IDs, returning risk level, impacted routes/APIs/tables/SDKs, crossed domains, hop breakdown, and a GitTopo deep-link. A path through a shared helper is always kept. ${SHORTENED_LISTS}`,
      inputSchema: GetBlastRadiusInputSchema.shape,
    },
    async (args) => answer("get_blast_radius", () => getBlastRadius(ctx, args), args),
  );

  server.registerTool(
    "trace_path",
    {
      title: "Trace Dependency Path",
      description: `Finds the deterministic shortest directed dependency path (BFS) between two nodes, files, DB tables, or external SDKs with edge kinds, confidence, and imported symbols. Without max_depth it searches the whole map. ${SHORTENED_LISTS}`,
      inputSchema: TracePathInputSchema.shape,
    },
    async (args) => answer("trace_path", () => tracePath(ctx, args), args),
  );

  server.registerTool(
    "get_pr_architecture_diff",
    {
      title: "PR Architecture Diff",
      description: `Analyzes pull request architectural impact for changed files (full GraphIR diff when base_ir is provided, otherwise blast-radius analysis) including introduced cycles, new cross-domain edges, impacted surfaces, and PR deep-link. ${SHORTENED_LISTS}`,
      inputSchema: GetPrArchitectureDiffInputSchema.shape,
    },
    async (args) =>
      answer(
        "get_pr_architecture_diff",
        () => getPrArchitectureDiff(ctx, args),
        args,
        args.base_ir,
      ),
  );

  server.registerTool(
    "check_boundary_health",
    {
      title: "Boundary Health Check",
      description: `Runs Tarjan SCC circular dependency detection, checks client-to-server boundary leaks ('use client' importing DB tables or non-action server modules), and lists the linked nodes in topCoupledNodes, most links first. exclude_utilities leaves a true shared helper out of the loop check and the coupling list. It does not change which files change impact lists. ${SHORTENED_LISTS}`,
      inputSchema: CheckBoundaryHealthInputSchema.shape,
    },
    async (args) => answer("check_boundary_health", () => checkBoundaryHealth(ctx, args), args),
  );

  return server;
}
