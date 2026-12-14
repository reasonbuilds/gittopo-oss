import type { GraphIR, GraphNode } from "@gittopo/graph-ir";
import { describe, expect, it } from "vitest";
import { resolveNodeCandidates } from "../src/index.js";
import { fileLimitFields } from "../src/tools.js";

const node = (
  id: string,
  label: string,
  kind: GraphNode["kind"],
  filePath?: string,
): GraphNode => ({
  id,
  label,
  kind,
  lane: "domain",
  exportedSymbols: [],
  ...(filePath !== undefined ? { filePath } : {}),
});

const ir = {
  nodes: [
    node("route:pay", "Pay", "route", "app/checkout/page.tsx"),
    node("file:app/checkout/page.ts", "Checkout page", "component", "app/checkout/page.ts"),
    node("file:lib/Billing.ts", "Billing.ts", "service", "lib/Billing.ts"),
    node("file:lib/billing-utils.ts", "Billing helpers", "utility", "lib/billing-utils.ts"),
    node("file:lib/old-billing-utils.ts", "Old helpers", "utility", "lib/old-billing-utils.ts"),
    node("file:lib/invoices-export.ts", "Export", "file", "lib/invoices-export.ts"),
    node("table:invoices", "Invoice records", "db_table"),
    node("sdk:stripe", "Stripe Payments", "external_sdk"),
    node("sdk:stripe-webhooks", "Webhooks", "external_sdk"),
    node("domain:billing", "Billing", "domain"),
    node("file:docs/readme.ts", "Payments Guide", "file", "docs/readme.ts"),
    node("file:a/same.ts", "same.ts", "file", "a/same.ts"),
    node("file:b/same.ts", "same.ts", "file", "b/same.ts"),
  ],
} as unknown as GraphIR;

const ids = (query: string) => resolveNodeCandidates(ir, query).map((n) => n.id);

describe("looking up a node by name", () => {
  it("finds a node by its id or its file path first", () => {
    expect(ids("table:invoices")).toEqual(["table:invoices"]);
    expect(ids("/sdk:stripe")).toEqual(["sdk:stripe"]);
    expect(ids("  ./lib/Billing.ts ")).toEqual(["file:lib/Billing.ts"]);
    expect(ids("/app/checkout/page.tsx")).toEqual(["route:pay"]);
  });

  it("then by a table, service or area name in any case", () => {
    expect(ids("INVOICES")).toEqual(["table:invoices"]);
    expect(ids("stripe")).toEqual(["sdk:stripe"]);
    expect(ids("Billing")).toEqual(["domain:billing"]);
  });

  it("then by label, path without ending, file name or file name without ending", () => {
    expect(ids("payments guide")).toEqual(["file:docs/readme.ts"]);
    expect(ids("lib/billing")).toEqual(["file:lib/Billing.ts"]);
    expect(ids("app/checkout/page")).toEqual(["route:pay", "file:app/checkout/page.ts"]);
    expect(ids("BILLING-UTILS.TS")).toEqual(["file:lib/billing-utils.ts"]);
    expect(ids("billing-utils")).toEqual(["file:lib/billing-utils.ts"]);
    expect(ids("same")).toEqual(["file:a/same.ts", "file:b/same.ts"]);
  });

  it("then by a part of an id or label, or a whole folder name, best kind first", () => {
    expect(ids("illin")).toEqual([
      "file:lib/Billing.ts",
      "domain:billing",
      "file:lib/billing-utils.ts",
      "file:lib/old-billing-utils.ts",
    ]);
    expect(ids("checkout")).toEqual(["route:pay", "file:app/checkout/page.ts"]);
    expect(ids("ments gu")).toEqual(["file:docs/readme.ts"]);
    expect(ids("voices")).toEqual(["table:invoices", "file:lib/invoices-export.ts"]);
    expect(ids("e:inv")).toEqual(["table:invoices"]);
  });

  it("finds nothing for a name that no node holds, also on a second map", () => {
    expect(ids("nope/1.ts")).toEqual([]);
    expect(ids("ts\u0000billing")).toEqual([]);
    expect(ids("   ")).toEqual([]);
    const other = {
      nodes: [node("file:nope/1.ts", "1.ts", "file", "nope/1.ts")],
    } as unknown as GraphIR;
    expect(resolveNodeCandidates(other, "nope/1.ts").map((n) => n.id)).toEqual(["file:nope/1.ts"]);
    expect(ids("nope/1.ts")).toEqual([]);
  });

  it("finds a node added to the map after an earlier lookup", () => {
    const nodes = [node("file:a.ts", "a.ts", "file", "a.ts")];
    const growing = { nodes } as unknown as GraphIR;
    expect(resolveNodeCandidates(growing, "zebra")).toEqual([]);
    nodes.push(node("file:zebra.ts", "zebra.ts", "file", "zebra.ts"));
    expect(resolveNodeCandidates(growing, "zebra").map((n) => n.id)).toEqual(["file:zebra.ts"]);
  });

  it("keeps the map's order for nodes that tie, however they were found", () => {
    const twins = {
      nodes: [node("twin", "other", "file", "x/dup.ts"), node("twin", "dup", "file", "y/z.ts")],
    } as unknown as GraphIR;
    expect(resolveNodeCandidates(twins, "dup").map((n) => n.filePath)).toEqual([
      "x/dup.ts",
      "y/z.ts",
    ]);
    expect(resolveNodeCandidates(twins, "twin").map((n) => n.filePath)).toEqual(["x/dup.ts"]);
  });

  it("matches every node for a name that is only slashes", () => {
    expect(ids("./")).toHaveLength(ir.nodes.length);
  });
});

describe("the names of what the run did not read", () => {
  const coverage = {
    skippedFolders: 2,
    ignoredFiles: 0,
    skippedLinks: 0,
    otherTypeFiles: 0,
    unparsedFiles: [],
    unreadableFiles: ["lib/locked.ts"],
    unreadableFolders: ["secret"],
    unreadablePackageJsons: ["pkg/package.json"],
    unreadableTsconfigs: [],
    unmatchedPackages: [],
    stoppedChains: 0,
    ignoredFolders: ["dist", "build"],
  };
  const map = { ...ir, stats: { totalFiles: 1, totalNodes: 1, totalEdges: 0, truncated: false } };

  it("lists each kind apart and counts them in the notices", () => {
    const fields = fileLimitFields({ ir: map, coverage });
    expect(fields.namesNotRead).toEqual({
      ignoredFolders: ["dist", "build"],
      unreadableFiles: ["lib/locked.ts"],
      unreadableFolders: ["secret"],
      unreadablePackageJsons: ["pkg/package.json"],
    });
    expect(fields.coverageNotices).toEqual([
      "Folders not read (listed in .gitignore, or tool folders such as node_modules): 2.",
      "Files that could not be read: 1.",
      "Folders that could not be listed: 1.",
      "package.json files that could not be read: 1.",
    ]);
    const some = fileLimitFields({
      ir: map,
      coverage: { ...coverage, unreadableFiles: [], unreadablePackageJsons: [] },
    });
    expect(some.namesNotRead).toEqual({
      ignoredFolders: ["dist", "build"],
      unreadableFolders: ["secret"],
    });
  });

  it("leaves the names out of a map with hidden names, and out of a run that named nothing", () => {
    expect(fileLimitFields({ ir: { ...map, redacted: true }, coverage })).not.toHaveProperty(
      "namesNotRead",
    );
    const none = {
      ...coverage,
      ignoredFolders: [],
      unreadableFiles: [],
      unreadableFolders: [],
      unreadablePackageJsons: [],
    };
    expect(fileLimitFields({ ir: map, coverage: none })).not.toHaveProperty("namesNotRead");
  });
});
