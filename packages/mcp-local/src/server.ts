import type { GraphIR } from "@gittopo/graph-ir";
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
  name?: string;
  version?: string;
}

export function createLocalMcpServer(options: LocalMcpServerOptions): McpServer {
  const ctx = {
    ir: options.ir,
    baseUrl: options.baseUrl ?? DEFAULT_GITTOPO_BASE_URL,
    publicGitHub: options.publicGitHub === true,
  };

  const server = new McpServer({
    name: options.name ?? "@gittopo/mcp-local",
    version: options.version ?? manifest.version,
  });

  server.registerTool(
    "get_architecture_overview",
    {
      title: "Architecture Overview",
      description:
        "Returns a semantic-zoom architecture map (domains, DB tables, external SDKs, top super-edges, utility count, and clickable GitTopo canvas deep-link).",
      inputSchema: GetArchitectureOverviewInputSchema.shape,
    },
    async (args) => {
      const result = getArchitectureOverview(ctx, args);
      return {
        content: [{ type: "text", text: serializeCompactToolOutput(result) }],
      };
    },
  );

  server.registerTool(
    "get_blast_radius",
    {
      title: "Blast Radius Analysis",
      description:
        "Computes deterministic upstream and downstream blast radius for target files or node IDs, returning risk level, impacted routes/APIs/tables/SDKs, crossed domains, hop breakdown, and a GitTopo deep-link.",
      inputSchema: GetBlastRadiusInputSchema.shape,
    },
    async (args) => {
      const result = getBlastRadius(ctx, args);
      return {
        content: [{ type: "text", text: serializeCompactToolOutput(result) }],
      };
    },
  );

  server.registerTool(
    "trace_path",
    {
      title: "Trace Dependency Path",
      description:
        "Finds the deterministic shortest directed dependency path (BFS) between two nodes, files, DB tables, or external SDKs with edge kinds, confidence, and imported symbols.",
      inputSchema: TracePathInputSchema.shape,
    },
    async (args) => {
      const result = tracePath(ctx, args);
      return {
        content: [{ type: "text", text: serializeCompactToolOutput(result) }],
      };
    },
  );

  server.registerTool(
    "get_pr_architecture_diff",
    {
      title: "PR Architecture Diff",
      description:
        "Analyzes pull request architectural impact for changed files (full GraphIR diff when base_ir is provided, otherwise blast-radius analysis) including introduced cycles, new cross-domain edges, impacted surfaces, and PR deep-link.",
      inputSchema: GetPrArchitectureDiffInputSchema.shape,
    },
    async (args) => {
      const result = getPrArchitectureDiff(ctx, args);
      return {
        content: [{ type: "text", text: serializeCompactToolOutput(result) }],
      };
    },
  );

  server.registerTool(
    "check_boundary_health",
    {
      title: "Boundary Health Check",
      description:
        "Runs Tarjan SCC circular dependency detection, checks client-to-server boundary leaks ('use client' importing DB tables or non-action server modules), and lists the top 10 highest-coupling nodes.",
      inputSchema: CheckBoundaryHealthInputSchema.shape,
    },
    async (args) => {
      const result = checkBoundaryHealth(ctx, args);
      return {
        content: [{ type: "text", text: serializeCompactToolOutput(result) }],
      };
    },
  );

  return server;
}
