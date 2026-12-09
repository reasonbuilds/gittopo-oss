import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeRepository } from "@gittopo/analyzer";
import type { GraphIR } from "@gittopo/graph-ir";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type ToolContext,
  checkBoundaryHealth,
  createLocalMcpServer,
  getArchitectureOverview,
  getBlastRadius,
  getPrArchitectureDiff,
  parseBinArgs,
  serializeCompactToolOutput,
  tracePath,
} from "../src/index.js";

const FIXTURE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../fixtures/next-saas-demo",
);

const LIVE_NOTICE = "File limit: 7 code files dropped.";
const UNKNOWN_NOTICE =
  "File limit: code files were dropped, but this map does not record how many.";

function truncatedCopy(ir: GraphIR, recorded?: number): GraphIR {
  return {
    ...ir,
    stats: {
      ...ir.stats,
      truncated: true,
      ...(recorded !== undefined ? { droppedCodeFiles: recorded } : {}),
    },
  } as GraphIR;
}

function answersFor(ctx: ToolContext, baseIr: GraphIR) {
  return {
    overview: getArchitectureOverview(ctx),
    blast: getBlastRadius(ctx, { targets: ["lib/billing.ts"] }),
    blastUnresolved: getBlastRadius(ctx, { targets: ["nonexistent/file.ts"] }),
    trace: tracePath(ctx, { from: "app/checkout/page.tsx", to: "sdk:stripe" }),
    traceMissing: tracePath(ctx, { from: "nonexistent/a.ts", to: "nonexistent/b.ts" }),
    traceSame: tracePath(ctx, { from: "lib/billing.ts", to: "lib/billing.ts" }),
    traceNoPath: tracePath(ctx, { from: "sdk:stripe", to: "app/checkout/page.tsx", max_depth: 1 }),
    prBlast: getPrArchitectureDiff(ctx, { changed_files: ["lib/billing.ts"] }),
    prDiff: getPrArchitectureDiff(ctx, {
      changed_files: ["lib/billing.ts"],
      base_ir: baseIr,
    }),
    health: checkBoundaryHealth(ctx),
  };
}

describe("file limit notice in every tool answer", () => {
  let fixtureIr: GraphIR;

  beforeAll(async () => {
    fixtureIr = await analyzeRepository({
      rootDir: FIXTURE_DIR,
      owner: "acme",
      name: "next-saas-demo",
      commitSha: "abcdef1234567890",
      defaultBranch: "main",
    });
  });

  it("states the exact count from the scan that this server just ran", () => {
    const ir = truncatedCopy(fixtureIr);
    for (const [name, answer] of Object.entries(
      answersFor({ ir, droppedCodeFiles: 7, publicGitHub: true }, fixtureIr),
    )) {
      expect(answer, name).toHaveProperty("fileLimitNotice", LIVE_NOTICE);
      expect(Object.keys(answer)[0], name).toBe("fileLimitNotice");
    }
  });

  it("says the count is unknown for an older saved map that was cut", () => {
    const ir = truncatedCopy(fixtureIr);
    for (const [name, answer] of Object.entries(answersFor({ ir }, fixtureIr))) {
      expect(answer, name).toHaveProperty("fileLimitNotice", UNKNOWN_NOTICE);
    }
  });

  it("states the count that a newer saved map records", () => {
    const ir = truncatedCopy(fixtureIr, 3);
    for (const [name, answer] of Object.entries(answersFor({ ir }, fixtureIr))) {
      expect(answer, name).toHaveProperty("fileLimitNotice", "File limit: 3 code files dropped.");
    }
    expect(getArchitectureOverview({ ir: truncatedCopy(fixtureIr, 1) }).fileLimitNotice).toBe(
      "File limit: 1 code file dropped.",
    );
  });

  it("adds no notice when no files were dropped", () => {
    for (const [name, answer] of Object.entries(
      answersFor({ ir: fixtureIr, droppedCodeFiles: 0 }, fixtureIr),
    )) {
      expect(answer, name).not.toHaveProperty("fileLimitNotice");
      expect(answer, name).not.toHaveProperty("baseFileLimitNotice");
    }
  });

  it("states a cut in the base map of a pull request comparison", () => {
    const base = truncatedCopy(fixtureIr);
    const answer = getPrArchitectureDiff(
      { ir: fixtureIr },
      { changed_files: ["lib/billing.ts"], base_ir: base },
    );
    expect(answer.mode).toBe("full_diff");
    expect(answer).not.toHaveProperty("fileLimitNotice");
    expect(answer.baseFileLimitNotice).toBe(UNKNOWN_NOTICE);

    const both = getPrArchitectureDiff(
      { ir: truncatedCopy(fixtureIr), droppedCodeFiles: 2 },
      { changed_files: ["lib/billing.ts"], base_ir: base },
    );
    expect(both.fileLimitNotice).toBe("File limit: 2 code files dropped.");
    expect(both.baseFileLimitNotice).toBe(UNKNOWN_NOTICE);
  });
});

describe("compact output keeps the file limit notice", () => {
  it("keeps the notice outside the cut preview", () => {
    const payload = {
      fileLimitNotice: LIVE_NOTICE,
      baseFileLimitNotice: UNKNOWN_NOTICE,
      data: 'x"y\\'.repeat(5_000),
    };
    for (const maxChars of [400, 1000, 7600]) {
      const compacted = serializeCompactToolOutput(payload, maxChars);
      expect(compacted.length).toBeLessThanOrEqual(maxChars);
      const parsed = JSON.parse(compacted);
      expect(parsed.truncated).toBe(true);
      expect(parsed.fileLimitNotice).toBe(LIVE_NOTICE);
      expect(parsed.baseFileLimitNotice).toBe(UNKNOWN_NOTICE);
    }
  });

  it("keeps the notice on a real answer that is too long", async () => {
    const ir = await analyzeRepository({
      rootDir: FIXTURE_DIR,
      owner: "acme",
      name: "next-saas-demo",
      commitSha: "abcdef1234567890",
    });
    const answer = getArchitectureOverview({ ir: truncatedCopy(ir), droppedCodeFiles: 7 });
    const compacted = serializeCompactToolOutput(answer, 600);
    expect(compacted.length).toBeLessThanOrEqual(600);
    expect(JSON.parse(compacted)).toMatchObject({ truncated: true, fileLimitNotice: LIVE_NOTICE });
  });

  it("leaves output without a notice unchanged", () => {
    const compacted = serializeCompactToolOutput({ data: "x".repeat(20_000) }, 1000);
    expect(compacted.length).toBeLessThanOrEqual(1000);
    expect(JSON.parse(compacted)).not.toHaveProperty("fileLimitNotice");
    expect(JSON.parse(compacted).preview).toHaveLength(918);
  });
});

describe("file limit notice over the protocol", () => {
  async function connect(ctx: ToolContext) {
    const server = createLocalMcpServer(ctx);
    const client = new Client({ name: "test-client", version: "0.1.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    return client;
  }

  function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
    return (result.content as Array<{ text: string }>)[0]?.text ?? "";
  }

  it("answers every tool with the notice, including not-found answers", async () => {
    const ir = await analyzeRepository({
      rootDir: FIXTURE_DIR,
      owner: "acme",
      name: "next-saas-demo",
      commitSha: "abcdef1234567890",
    });
    const client = await connect({ ir: truncatedCopy(ir), droppedCodeFiles: 7 });
    const calls = [
      { name: "get_architecture_overview", arguments: {} },
      { name: "get_blast_radius", arguments: { targets: ["lib/billing.ts"] } },
      { name: "get_blast_radius", arguments: { targets: ["nonexistent/file.ts"] } },
      { name: "trace_path", arguments: { from: "nonexistent/a.ts", to: "lib/billing.ts" } },
      { name: "get_pr_architecture_diff", arguments: { changed_files: ["lib/billing.ts"] } },
      { name: "check_boundary_health", arguments: {} },
    ];
    for (const call of calls) {
      const result = await client.callTool(call);
      expect(result.isError, call.name).not.toBe(true);
      expect(JSON.parse(textOf(result)).fileLimitNotice, call.name).toBe(LIVE_NOTICE);
    }
  });

  it("keeps the notice when an answer is cut short", async () => {
    const ir = await analyzeRepository({
      rootDir: FIXTURE_DIR,
      owner: "acme",
      name: "next-saas-demo",
      commitSha: "abcdef1234567890",
    });
    const hugeIr = {
      ...truncatedCopy(ir),
      domains: Array.from({ length: 400 }, (_, i) => ({
        ...ir.domains[0],
        id: `domain:d${i}`,
        label: `Domain number ${i} with a long label`,
      })),
    } as GraphIR;
    const client = await connect({ ir: hugeIr, droppedCodeFiles: 7 });
    const text = textOf(
      await client.callTool({ name: "get_architecture_overview", arguments: {} }),
    );
    const parsed = JSON.parse(text);
    expect(parsed.fileLimitNotice).toBe(LIVE_NOTICE);
  });

  it("keeps the notice when a tool fails", async () => {
    const ir = truncatedCopy(
      await analyzeRepository({
        rootDir: FIXTURE_DIR,
        owner: "acme",
        name: "next-saas-demo",
        commitSha: "abcdef1234567890",
      }),
    );
    const broken = Object.defineProperty({ ...ir }, "nodes", {
      get() {
        throw new Error("map is unreadable");
      },
    }) as GraphIR;
    const client = await connect({ ir: broken, droppedCodeFiles: 7 });
    const result = await client.callTool({
      name: "check_boundary_health",
      arguments: {},
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse(textOf(result))).toEqual({
      fileLimitNotice: LIVE_NOTICE,
      coverageNotices: ["This map does not record what the run skipped or could not read."],
      error: "map is unreadable",
    });
  });
});

describe("--max-files option", () => {
  it("reads whole numbers, including zero", () => {
    expect(parseBinArgs(["--dir", "./repo", "--max-files", "100"]).maxFiles).toBe(100);
    expect(parseBinArgs(["--dir", "./repo", "--max-files=0"]).maxFiles).toBe(0);
    expect(parseBinArgs(["--dir", "./repo", "--max-files", "0"]).maxFiles).toBe(0);
    expect(parseBinArgs(["--dir", "./repo"])).not.toHaveProperty("maxFiles");
  });

  it.each(["3abc", "1.9", "-1", "", " 5", "1e3", "0x10", "+5", "99999999999999999999", "abc"])(
    "refuses %j with one clear line",
    (value) => {
      for (const argv of [
        ["--dir", "./repo", "--max-files", value],
        ["--dir", "./repo", `--max-files=${value}`],
      ]) {
        let message = "";
        try {
          parseBinArgs(argv);
        } catch (error) {
          message = error instanceof Error ? error.message : String(error);
        }
        expect(message, argv.join(" ")).toBe("--max-files must be a non-negative whole number");
      }
    },
  );

  it("refuses a missing value with one line", () => {
    let message = "";
    try {
      parseBinArgs(["--dir", "./repo", "--max-files"]);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toBe("--max-files must be a non-negative whole number");
  });

  it("refuses the option together with a saved map", () => {
    let message = "";
    try {
      parseBinArgs(["--ir", "./graph.json", "--max-files", "10"]);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toBe(
      "--max-files cannot be used with --ir because a saved map is not scanned again",
    );
  });
});
