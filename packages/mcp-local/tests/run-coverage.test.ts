import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { analyzeRepositoryWithCoverage } from "@gittopo/analyzer";
import type { GraphIR, RunCoverage } from "@gittopo/graph-ir";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type ToolContext,
  createLocalMcpServer,
  getPrArchitectureDiff,
  serializeCompactToolOutput,
} from "../src/index.js";

const NOTICES = [
  "Folders not read (listed in .gitignore, or tool folders such as node_modules): 1.",
  "  Folders not read because .gitignore lists them: generated",
  "Code files with a syntax error, read only in part: 1.",
  "Outside packages that match no known service and get no link: 1.",
];

let repo: string;
let ir: GraphIR;
let coverage: RunCoverage;

beforeAll(async () => {
  repo = await mkdtemp(path.join(os.tmpdir(), "gittopo-mcp-coverage-"));
  const files: Record<string, string> = {
    ".gitignore": "generated/\n",
    "generated/client.ts": "export const client = 1;\n",
    "lib/billing.ts":
      "import { request } from 'lettuce-http';\nexport const bill = () => request();\n",
    "lib/broken.ts": "export const broken = ;\n",
    "app/page.tsx": "import { bill } from '../lib/billing';\nexport default () => bill();\n",
  };
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    await writeFile(path.join(repo, file), content);
  }
  ({ ir, coverage } = await analyzeRepositoryWithCoverage({
    rootDir: repo,
    owner: "acme",
    name: "lettuce",
    commitSha: "abcdef1234567890",
  }));
});

afterAll(() => rm(repo, { recursive: true, force: true }));

async function connect(ctx: ToolContext) {
  const server = createLocalMcpServer(ctx);
  const client = new Client({ name: "test-client", version: "0.1.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const CALLS = [
  { name: "get_architecture_overview", arguments: {} },
  { name: "get_blast_radius", arguments: { targets: ["lib/billing.ts"] } },
  { name: "get_blast_radius", arguments: { targets: ["nonexistent/file.ts"] } },
  { name: "trace_path", arguments: { from: "app/page.tsx", to: "lib/billing.ts" } },
  { name: "get_pr_architecture_diff", arguments: { changed_files: ["lib/billing.ts"] } },
  { name: "check_boundary_health", arguments: {} },
];

describe("what a run did not read, in every tool answer", () => {
  it("states the counts of the run this server just made", async () => {
    const client = await connect({ ir, coverage });
    for (const call of CALLS) {
      const result = await client.callTool(call);
      const text = (result.content as Array<{ text: string }>)[0]?.text ?? "";
      expect(JSON.parse(text).coverageNotices, call.name).toEqual(NOTICES);
    }
  });

  it("states the counts a saved map records, and the counts of a base map", () => {
    const { totalFiles, totalNodes, totalEdges, truncated } = ir.stats;
    const bare = { totalFiles, totalNodes, totalEdges, truncated };
    const saved = {
      ...ir,
      stats: { ...bare, skippedFolders: 1, unparsedFiles: 1, unmatchedPackages: 1 },
    };
    const base = { ...ir, stats: { ...bare, otherTypeFiles: 4 } };
    const answer = getPrArchitectureDiff(
      { ir: saved },
      { changed_files: ["lib/billing.ts"], base_ir: base },
    );
    expect(answer).toMatchObject({
      coverageNotices: [NOTICES[0], NOTICES[2], NOTICES[3]],
      baseCoverageNotices: [
        "Files not read because they are not TypeScript, JavaScript, SQL or Prisma files: 4.",
      ],
    });
  });

  it("states the counts of a saved map that a run wrote, without the run", async () => {
    const saved = JSON.parse(JSON.stringify(ir)) as GraphIR;
    const client = await connect({ ir: saved });
    const savedNotices = NOTICES.filter((line) => !line.startsWith("  "));
    for (const call of CALLS) {
      const result = await client.callTool(call);
      const text = (result.content as Array<{ text: string }>)[0]?.text ?? "";
      expect(JSON.parse(text).coverageNotices, call.name).toEqual(savedNotices);
    }
  });

  it("says a saved map did not record the counts, on blast and on the health check", async () => {
    const { totalFiles, totalNodes, totalEdges, truncated } = ir.stats;
    const client = await connect({
      ir: { ...ir, stats: { totalFiles, totalNodes, totalEdges, truncated } },
    });
    for (const name of ["get_blast_radius", "check_boundary_health"]) {
      const result = await client.callTool({
        name,
        arguments: name === "get_blast_radius" ? { targets: ["lib/billing.ts"] } : {},
      });
      const text = (result.content as Array<{ text: string }>)[0]?.text ?? "";
      expect(JSON.parse(text).coverageNotices, name).toEqual([
        "This map does not record what the run skipped or could not read.",
      ]);
    }
  });

  it("keeps the counts when an answer is cut to fit", () => {
    const output = JSON.parse(
      serializeCompactToolOutput({ coverageNotices: NOTICES, filler: "x".repeat(9000) }, 1200),
    );
    expect(output.truncated).toBe(true);
    expect(output.coverageNotices).toEqual(NOTICES);
  });

  it("adds nothing when the run read everything", async () => {
    const { totalFiles, totalNodes, totalEdges, truncated } = ir.stats;
    const client = await connect({
      ir: { ...ir, stats: { totalFiles, totalNodes, totalEdges, truncated } },
      coverage: { ...coverage, skippedFolders: 0, unparsedFiles: [], unmatchedPackages: [] },
    });
    const result = await client.callTool({ name: "check_boundary_health", arguments: {} });
    const text = (result.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(JSON.parse(text)).not.toHaveProperty("coverageNotices");
  });
});
