import { describe, expect, it } from "vitest";
import {
  GRAPH_IR_SCHEMA_VERSION,
  type GraphIR,
  GraphIRSchema,
  GraphIRValidationError,
  assertZeroSourceCodeEgress,
  canonicalizeGraphIR,
  fileLimitNotice,
  parseGraphIR,
  runCoverageNotices,
} from "../src/index.js";
import { GraphIRSchema as GraphIRSchemaAt2837ba6 } from "./fixtures/schema-at-2837ba6.js";

function makeValidIR(): GraphIR {
  return {
    schemaVersion: GRAPH_IR_SCHEMA_VERSION,
    repo: {
      owner: "acme",
      name: "shop",
      commitSha: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
      defaultBranch: "main",
    },
    generatedAt: "2026-12-06T21:00:00.000Z",
    analyzerVersion: "0.1.0",
    redacted: false,
    stats: {
      totalFiles: 2,
      totalNodes: 2,
      totalEdges: 1,
      truncated: false,
    },
    domains: [
      {
        id: "domain:billing",
        label: "Billing",
        lane: "api" as const,
        nodeCount: 2,
      },
    ],
    nodes: [
      {
        id: "sdk:stripe",
        label: "Stripe",
        kind: "external_sdk" as const,
        lane: "external" as const,
        exportedSymbols: [],
      },
      {
        id: "file:app/api/checkout/route.ts",
        label: "checkout/route.ts",
        kind: "api_route" as const,
        lane: "api" as const,
        filePath: "app/api/checkout/route.ts",
        domainId: "domain:billing",
        exportedSymbols: ["POST", "GET"],
        httpMethods: ["POST", "GET"] as const,
        loc: 42,
      },
    ],
    edges: [
      {
        id: "file:app/api/checkout/route.ts->sdk:stripe:sdk_call",
        source: "file:app/api/checkout/route.ts",
        target: "sdk:stripe",
        kind: "sdk_call" as const,
        confidence: "deterministic" as const,
        symbols: ["Stripe", "checkout"],
        line: 18,
      },
    ],
  };
}

describe("GraphIR boundary validation and zero-trust guard", () => {
  it("distinguishes a complete map, an old partial map and a counted partial map", () => {
    const full = makeValidIR();
    expect(fileLimitNotice(full)).toBeUndefined();
    const old = parseGraphIR({ ...full, stats: { ...full.stats, truncated: true } });
    expect(fileLimitNotice(old)).toContain("does not record how many");
    const counted = parseGraphIR({ ...old, stats: { ...old.stats, droppedCodeFiles: 3 } });
    expect(fileLimitNotice(counted)).toBe("File limit: 3 code files dropped.");
    expect(fileLimitNotice(old, 1)).toBe("File limit: 1 code file dropped.");
    for (const invalid of [-1, 0, 1.9]) {
      expect(() =>
        parseGraphIR({ ...old, stats: { ...old.stats, droppedCodeFiles: invalid } }),
      ).toThrow();
    }
    expect(() =>
      parseGraphIR({ ...full, stats: { ...full.stats, droppedCodeFiles: 1 } }),
    ).toThrow();
  });
  it("reads the counts of what a run did not read, and refuses counts that are not whole and above zero", () => {
    const full = makeValidIR();
    const counts = {
      skippedFolders: 2,
      ignoredFiles: 3,
      skippedLinks: 1,
      otherTypeFiles: 40,
      unparsedFiles: 1,
      unreadableFiles: 1,
      unreadableFolders: 1,
      unreadablePackageJsons: 1,
      unreadableTsconfigs: 1,
      unmatchedPackages: 12,
      stoppedChains: 1,
    };
    const counted = parseGraphIR({ ...full, stats: { ...full.stats, ...counts } });
    expect(counted.stats).toMatchObject(counts);
    expect(runCoverageNotices(counted)).toEqual([
      "Folders not read (listed in .gitignore, or tool folders such as node_modules): 2.",
      "Files not read because .gitignore lists them: 3.",
      "Symbolic links not followed: 1.",
      "Files not read because they are not TypeScript, JavaScript, SQL or Prisma files: 40.",
      "Code files with a syntax error, read only in part: 1.",
      "Files that could not be read: 1.",
      "Folders that could not be listed: 1.",
      "package.json files that could not be read: 1.",
      "tsconfig.json files that could not be read (imports there were found by plain file lookup, without path aliases): 1.",
      "Outside packages that match no known service and get no link: 12.",
      "Chains of index files stopped after 25 steps: 1.",
    ]);
    expect(runCoverageNotices(full)).toEqual([
      "This map does not record what the run skipped or could not read.",
    ]);
    for (const key of Object.keys(counts)) {
      for (const invalid of [-1, 0, 1.5, "2"]) {
        expect(() => parseGraphIR({ ...full, stats: { ...full.stats, [key]: invalid } })).toThrow();
      }
    }
  });

  it("parses a valid GraphIR v1 payload", () => {
    const parsed = parseGraphIR(makeValidIR());

    expect(parsed.schemaVersion).toBe("1.1.0");
    expect(parsed.nodes).toHaveLength(2);
    expect(parsed.edges).toHaveLength(1);
  });

  it("rejects dangling edges that reference nonexistent nodes", () => {
    const invalid = makeValidIR();
    invalid.edges.push({
      id: "file:app/api/checkout/route.ts->file:missing.ts:import",
      source: "file:app/api/checkout/route.ts",
      target: "file:missing.ts",
      kind: "import",
      confidence: "deterministic",
      symbols: ["missing"],
      line: 3,
    });

    expect(() => parseGraphIR(invalid)).toThrow(/dangling edge/i);
  });

  it("rejects duplicate node IDs", () => {
    const invalid = makeValidIR();
    const first = invalid.nodes[0];
    if (!first) throw new Error("expected fixture node");
    invalid.nodes.push({ ...first });

    expect(() => parseGraphIR(invalid)).toThrow(/duplicate node/i);
  });

  it("rejects payloads containing forbidden source code body fields", () => {
    const leaked = makeValidIR() as Record<string, unknown>;
    const nodes = leaked.nodes as Array<Record<string, unknown>>;
    nodes[0] = { ...nodes[0], sourceCode: "export function secret() { return 42; }" };

    expect(() => assertZeroSourceCodeEgress(leaked)).toThrow(/forbidden key/i);
    expect(() => parseGraphIR(leaked)).toThrow();
  });

  it("rejects payloads containing live API secret patterns", () => {
    const leaked = makeValidIR();
    const first = leaked.nodes[0];
    if (!first) throw new Error("expected fixture node");
    first.label = ["sk", "live", "51N9xYzAbCdEfGhIjKlMnOpQrStUvWx"].join("_");

    expect(() => assertZeroSourceCodeEgress(leaked)).toThrow(/secret pattern/i);
    expect(() => parseGraphIR(leaked)).toThrow(/secret pattern/i);
  });

  it("canonicalizes nodes, edges, domains, and symbols deterministically", () => {
    const input = parseGraphIR(makeValidIR());
    const canonical = canonicalizeGraphIR(input);

    expect(canonical.nodes.map((n) => n.id)).toEqual([
      "file:app/api/checkout/route.ts",
      "sdk:stripe",
    ]);
    expect(canonical.nodes[0]?.exportedSymbols).toEqual(["GET", "POST"]);
    expect(canonical.edges[0]?.symbols).toEqual(["Stripe", "checkout"]);
  });
});

function makeMarkedIR(schemaVersion: "1.0.0" | "1.1.0"): GraphIR {
  const ir = makeValidIR();
  return {
    ...ir,
    schemaVersion,
    nodes: ir.nodes.map((node) =>
      node.id === "file:app/api/checkout/route.ts" ? { ...node, serverOnly: true } : node,
    ),
    edges: ir.edges.map((edge) => ({ ...edge, typeOnly: true })),
  };
}

describe("type-only and server-only markers in the map format", () => {
  it("accepts maps that carry the markers at format 1.0.0 and 1.1.0, and keeps them", () => {
    for (const version of ["1.0.0", "1.1.0"] as const) {
      const parsed = parseGraphIR(makeMarkedIR(version));
      expect(parsed.schemaVersion).toBe(version);
      expect(parsed.edges[0]?.typeOnly).toBe(true);
      expect(parsed.nodes.find((n) => n.id === "file:app/api/checkout/route.ts")?.serverOnly).toBe(
        true,
      );
      expect(canonicalizeGraphIR(parsed).edges[0]?.typeOnly).toBe(true);
    }
  });

  it("still loads maps without the markers, and rejects markers that are not true or false", () => {
    const parsed = parseGraphIR(makeValidIR());
    expect(parsed.edges[0]?.typeOnly).toBeUndefined();
    expect(parsed.nodes.some((n) => n.serverOnly !== undefined)).toBe(false);

    const issuesOf = (input: unknown) => {
      const result = GraphIRSchema.safeParse(input);
      expect(result.success).toBe(false);
      return result.error?.issues.map((issue) => ({
        code: issue.code,
        path: issue.path.join("."),
        ...("expected" in issue ? { expected: issue.expected } : {}),
        ...("options" in issue ? { options: issue.options } : {}),
      }));
    };

    const badEdge = makeMarkedIR("1.0.0");
    (badEdge.edges[0] as unknown as Record<string, unknown>).typeOnly = "yes";
    expect(issuesOf(badEdge)).toEqual([
      { code: "invalid_type", path: "edges.0.typeOnly", expected: "boolean" },
    ]);
    expect(() => parseGraphIR(badEdge)).toThrow(GraphIRValidationError);

    const badNode = makeMarkedIR("1.0.0");
    const serverIndex = badNode.nodes.findIndex((n) => n.serverOnly === true);
    (badNode.nodes[serverIndex] as unknown as Record<string, unknown>).serverOnly = "yes";
    expect(issuesOf(badNode)).toEqual([
      { code: "invalid_type", path: `nodes.${serverIndex}.serverOnly`, expected: "boolean" },
    ]);
    expect(() => parseGraphIR(badNode)).toThrow(GraphIRValidationError);

    const badVersion = { ...makeValidIR(), schemaVersion: "2.0.0" };
    expect(issuesOf(badVersion)).toEqual([
      { code: "invalid_enum_value", path: "schemaVersion", options: ["1.0.0", "1.1.0"] },
    ]);
    expect(() => parseGraphIR(badVersion)).toThrow(GraphIRValidationError);
  });

  it("documents that the reader at commit 2837ba6 rejects the markers and format 1.1.0", () => {
    expect(
      GraphIRSchemaAt2837ba6.safeParse({ ...makeValidIR(), schemaVersion: "1.0.0" }).success,
    ).toBe(true);

    const marked = GraphIRSchemaAt2837ba6.safeParse(makeMarkedIR("1.0.0"));
    expect(marked.success).toBe(false);
    const unknownKeys = marked.error?.issues.flatMap((issue) =>
      issue.code === "unrecognized_keys" ? issue.keys : [],
    );
    expect(unknownKeys?.sort()).toEqual(["serverOnly", "typeOnly"]);

    const newVersion = GraphIRSchemaAt2837ba6.safeParse({
      ...makeValidIR(),
      schemaVersion: "1.1.0",
    });
    expect(newVersion.success).toBe(false);
    expect(newVersion.error?.issues.map((issue) => issue.path.join("."))).toEqual([
      "schemaVersion",
    ]);
  });
});
