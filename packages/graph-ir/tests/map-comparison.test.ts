import { describe, expect, it } from "vitest";
import {
  GRAPH_IR_SCHEMA_VERSION,
  type GraphEdge,
  type GraphIR,
  type GraphNode,
  computeChangeImpact,
  computePrArchitectureDiff,
  describeQueryRisk,
} from "../src/index.js";

type Link = [source: string, target: string, kind?: GraphEdge["kind"], likely?: "likely"];

function node(id: string): GraphNode {
  if (!id.includes(".")) {
    return { id, kind: "db_table", lane: "data", label: id, exportedSymbols: [] };
  }
  const route = id.endsWith("page.tsx");
  return {
    id,
    kind: route ? "route" : "service",
    lane: route ? "ui" : "domain",
    label: id,
    filePath: id,
    exportedSymbols: [],
  };
}

function map(ids: string[], links: Link[], commitSha = "1111111"): GraphIR {
  const edges = links.map(
    ([source, target, kind = "import", likely]): GraphEdge => ({
      id: `${source}->${target}`,
      source,
      target,
      kind,
      confidence: likely ? "inferred" : "deterministic",
      symbols: [],
    }),
  );
  return {
    schemaVersion: GRAPH_IR_SCHEMA_VERSION,
    repo: { owner: "acme", name: "shop", commitSha },
    generatedAt: "2026-12-14T00:00:00.000Z",
    analyzerVersion: "0.1.0",
    redacted: false,
    stats: {
      totalFiles: ids.length,
      totalNodes: ids.length,
      totalEdges: edges.length,
      truncated: false,
    },
    domains: [],
    nodes: ids.map(node),
    edges,
  };
}

describe("loops in a comparison of two maps", () => {
  it("reports a loop that gains a file once, as changed, at high risk", () => {
    const base = map(
      ["a.ts", "b.ts"],
      [
        ["a.ts", "b.ts"],
        ["b.ts", "a.ts"],
      ],
    );
    const head = map(
      ["a.ts", "b.ts", "d.ts"],
      [
        ["a.ts", "b.ts"],
        ["b.ts", "a.ts"],
        ["b.ts", "d.ts"],
        ["d.ts", "a.ts"],
      ],
      "2222222",
    );
    const diff = computePrArchitectureDiff(base, head, ["b.ts", "d.ts"]);
    expect(diff.introducedCycles).toEqual([]);
    expect(diff.resolvedCycles).toEqual([]);
    expect(diff.changedCycles).toEqual([
      { before: [["a.ts", "b.ts"]], after: [["a.ts", "b.ts", "d.ts"]], grew: true },
    ]);
    expect(diff.blastRadius.riskLevel).toBe("high");
    expect(diff.shouldComment).toBe(true);
  });

  it("reports a loop that loses a file once, as changed, without raising the risk", () => {
    const loop: Link[] = [
      ["a.ts", "b.ts"],
      ["b.ts", "a.ts"],
      ["b.ts", "c.ts"],
    ];
    const base = map(["a.ts", "b.ts", "c.ts"], [...loop, ["c.ts", "a.ts"]]);
    const head = map(["a.ts", "b.ts", "c.ts"], loop, "2222222");
    const diff = computePrArchitectureDiff(base, head, ["c.ts"]);
    expect(diff.introducedCycles).toEqual([]);
    expect(diff.resolvedCycles).toEqual([]);
    expect(diff.changedCycles).toEqual([
      { before: [["a.ts", "b.ts", "c.ts"]], after: [["a.ts", "b.ts"]], grew: false },
    ]);
    expect(diff.blastRadius.riskLevel).toBe("low");
  });

  it("reports two loops that join as one changed loop that grew", () => {
    const pairs: Link[] = [
      ["a.ts", "b.ts"],
      ["b.ts", "a.ts"],
      ["c.ts", "d.ts"],
      ["d.ts", "c.ts"],
    ];
    const files = ["a.ts", "b.ts", "c.ts", "d.ts"];
    const base = map(files, pairs);
    const head = map(files, [...pairs, ["b.ts", "c.ts"], ["d.ts", "a.ts"]], "2222222");
    const diff = computePrArchitectureDiff(base, head, ["b.ts", "d.ts"]);
    expect(diff.introducedCycles).toEqual([]);
    expect(diff.resolvedCycles).toEqual([]);
    expect(diff.changedCycles).toEqual([
      {
        before: [
          ["a.ts", "b.ts"],
          ["c.ts", "d.ts"],
        ],
        after: [files],
        grew: true,
      },
    ]);
    expect(diff.blastRadius.riskLevel).toBe("high");
  });

  it("reports loops that one change joins through a chain as one changed loop, however the files are named", () => {
    const names = ["a.ts", "b.ts", "p.ts", "q.ts", "x.ts", "y.ts"];
    const orders = (items: string[]): string[][] =>
      items.length <= 1
        ? [items]
        : items.flatMap((item, i) =>
            orders([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
          );
    const pair = (from: string, to: string): Link[] => [
      [from, to],
      [to, from],
    ];
    const ring = (one: string, two: string, three: string): Link[] => [
      [one, two],
      [two, three],
      [three, one],
    ];
    const namings = orders(names);
    expect(namings).toHaveLength(720);
    for (const [a, b, p, q, x, y] of namings as [
      string,
      string,
      string,
      string,
      string,
      string,
    ][]) {
      const base = map(names, [...pair(p, q), ...pair(a, b), ...pair(x, y)]);
      const head = map(names, [...ring(p, q, a), ...ring(b, x, y)], "2222222");
      const diff = computePrArchitectureDiff(base, head, []);
      expect(diff.introducedCycles).toEqual([]);
      expect(diff.resolvedCycles).toEqual([]);
      expect(diff.changedCycles).toHaveLength(1);
      expect(diff.changedCycles[0]?.before).toHaveLength(3);
      expect(diff.changedCycles[0]?.after).toHaveLength(2);
      expect(diff.changedCycles[0]?.grew).toBe(true);
    }
  });

  it("reports a loop that splits in two as one changed loop", () => {
    const pairs: Link[] = [
      ["a.ts", "b.ts"],
      ["b.ts", "a.ts"],
      ["c.ts", "d.ts"],
      ["d.ts", "c.ts"],
    ];
    const files = ["a.ts", "b.ts", "c.ts", "d.ts"];
    const base = map(files, [...pairs, ["b.ts", "c.ts"], ["d.ts", "a.ts"]]);
    const head = map(files, pairs, "2222222");
    const diff = computePrArchitectureDiff(base, head, ["b.ts", "d.ts"]);
    expect(diff.introducedCycles).toEqual([]);
    expect(diff.resolvedCycles).toEqual([]);
    expect(diff.changedCycles).toEqual([
      {
        before: [files],
        after: [
          ["a.ts", "b.ts"],
          ["c.ts", "d.ts"],
        ],
        grew: false,
      },
    ]);
    expect(diff.blastRadius.riskLevel).toBe("low");
  });

  it("leaves an unchanged loop out and still reports a new loop and a fixed loop", () => {
    const kept: Link[] = [
      ["a.ts", "b.ts"],
      ["b.ts", "a.ts"],
    ];
    const files = ["a.ts", "b.ts", "p.ts", "q.ts", "x.ts", "y.ts"];
    const base = map(files, [...kept, ["x.ts", "y.ts"], ["y.ts", "x.ts"]]);
    const head = map(files, [...kept, ["p.ts", "q.ts"], ["q.ts", "p.ts"]], "2222222");
    const diff = computePrArchitectureDiff(base, head, ["p.ts", "q.ts", "x.ts", "y.ts"]);
    expect(diff.introducedCycles).toEqual([["p.ts", "q.ts"]]);
    expect(diff.resolvedCycles).toEqual([["x.ts", "y.ts"]]);
    expect(diff.changedCycles).toEqual([]);
    expect(diff.blastRadius.riskLevel).toBe("high");
  });
});

describe("removed files in a comparison of two maps", () => {
  it("scores a deleted file on the base map and lists the files that used it", () => {
    const base = map(["app/x/page.tsx", "lib/c.ts"], [["app/x/page.tsx", "lib/c.ts"]]);
    const head = map(["app/x/page.tsx"], [], "2222222");
    const diff = computePrArchitectureDiff(base, head, ["lib/c.ts"]);
    expect(diff.removedNodeIds).toEqual(["lib/c.ts"]);
    expect(diff.changedNodeIds).toEqual([]);
    expect(diff.baseImpact).toMatchObject({
      changedNodeIds: ["lib/c.ts"],
      impactByNodeId: {
        "lib/c.ts": { direction: "changed", hops: 0 },
        "app/x/page.tsx": { direction: "upstream", hops: 1 },
      },
      impactedRoutes: ["app/x/page.tsx"],
      riskLevel: "medium",
    });
    expect(diff.blastRadius.changedNodeIds).toEqual([]);
    expect(diff.blastRadius.riskLevel).toBe("medium");
    expect(diff.shouldComment).toBe(true);
  });

  it("scores a removed item on the base map when the change list does not name it", () => {
    const base = map(["app/x/page.tsx", "lib/c.ts"], [["app/x/page.tsx", "lib/c.ts"]]);
    const head = map(["app/x/page.tsx"], [], "2222222");
    const diff = computePrArchitectureDiff(base, head, []);
    expect(diff.baseImpact?.changedNodeIds).toEqual(["lib/c.ts"]);
    expect(diff.baseImpact?.impactedRoutes).toEqual(["app/x/page.tsx"]);
    expect(diff.blastRadius.riskLevel).toBe("medium");
  });

  it("scores a deletion and a modification together on the base map", () => {
    const pages = ["app/1/page.tsx", "app/2/page.tsx", "app/3/page.tsx"];
    const links: Link[] = [
      ["app/2/page.tsx", "lib/solo.ts"],
      ["app/3/page.tsx", "lib/solo.ts"],
    ];
    const base = map(
      [...pages, "lib/gone.ts", "lib/solo.ts"],
      [["app/1/page.tsx", "lib/gone.ts"], ...links],
    );
    const head = map([...pages, "lib/solo.ts"], links, "2222222");
    const diff = computePrArchitectureDiff(base, head, ["lib/gone.ts", "lib/solo.ts"]);
    expect(diff.baseImpact?.changedNodeIds).toEqual(["lib/gone.ts", "lib/solo.ts"]);
    expect(diff.baseImpact?.impactedRoutes).toEqual(pages);
    expect(diff.blastRadius.impactedRoutes).toEqual(["app/2/page.tsx", "app/3/page.tsx"]);
    expect(diff.blastRadius.riskLevel).toBe("high");
  });

  it("leaves the base map out when the change removes nothing", () => {
    const base = map(
      ["app/x/page.tsx", "lib/v.ts", "orders"],
      [
        ["app/x/page.tsx", "lib/v.ts"],
        ["lib/v.ts", "orders", "db_query"],
      ],
    );
    const head = map(
      ["app/x/page.tsx", "lib/v.ts", "orders"],
      [["app/x/page.tsx", "lib/v.ts"]],
      "2222222",
    );
    const diff = computePrArchitectureDiff(base, head, ["lib/v.ts"]);
    expect(diff.removedNodeIds).toEqual([]);
    expect(diff.baseImpact).toBeUndefined();
    expect(diff.blastRadius.riskLevel).toBe("medium");
  });

  it("finds no file for a deleted path when no base map is given", () => {
    const head = map(["app/x/page.tsx"], []);
    const impact = computeChangeImpact(head, ["lib/c.ts"]);
    expect(impact.blastRadius.changedNodeIds).toEqual([]);
    expect(impact.baseImpact).toBeUndefined();
  });

  it("counts an item that only the head map holds as changed in the full comparison", () => {
    const base = map(["app/x/page.tsx", "lib/c.ts"], [["app/x/page.tsx", "lib/c.ts"]]);
    const head = map(["app/x/page.tsx", "lib/n.ts"], [["app/x/page.tsx", "lib/n.ts"]], "2222222");
    const diff = computePrArchitectureDiff(base, head, ["lib/c.ts", "app/x/page.tsx"]);
    expect(diff.changedNodeIds).toEqual(["app/x/page.tsx", "lib/n.ts"]);
  });

  it("lists changed, added and removed items once each, in order, and drops a leading slash", () => {
    const base = map(["lib/y.ts", "lib/b.ts", "lib/x.ts"], []);
    const head = map(["lib/z.ts", "lib/b.ts", "lib/a.ts"], [], "2222222");
    const diff = computePrArchitectureDiff(base, head, ["lib/a.ts", "/lib/b.ts"]);
    expect(diff.addedNodeIds).toEqual(["lib/a.ts", "lib/z.ts"]);
    expect(diff.removedNodeIds).toEqual(["lib/x.ts", "lib/y.ts"]);
    expect(diff.changedNodeIds).toEqual(["lib/a.ts", "lib/b.ts", "lib/z.ts"]);
  });

  it("scores only the files it is given, on both maps", () => {
    const base = map(
      ["app/x/page.tsx", "lib/c.ts", "lib/auth/old.ts"],
      [["app/x/page.tsx", "lib/c.ts"]],
    );
    const head = map(
      ["app/x/page.tsx", "lib/auth/session.ts"],
      [["app/x/page.tsx", "lib/auth/session.ts"]],
      "2222222",
    );
    const impact = computeChangeImpact(head, ["app/x/page.tsx"], {
      ir: base,
      removedFilePaths: ["lib/c.ts"],
    });
    expect(impact.blastRadius.changedNodeIds).toEqual(["app/x/page.tsx"]);
    expect(impact.baseImpact?.changedNodeIds).toEqual(["app/x/page.tsx", "lib/c.ts"]);
    expect(impact.baseImpact?.impactByNodeId["lib/c.ts"]).toEqual({
      direction: "changed",
      hops: 0,
    });
    expect(impact.blastRadius.riskLevel).toBe("high");
    expect(impact.baseImpact?.riskLevel).toBe("medium");

    const unlisted = computeChangeImpact(head, ["lib/c.ts"], { ir: base, removedFilePaths: [] });
    expect(unlisted.blastRadius.changedNodeIds).toEqual([]);
    expect(unlisted.baseImpact?.changedNodeIds).toEqual(["lib/c.ts"]);
    expect(unlisted.blastRadius.riskLevel).toBe("medium");
  });

  it("leaves the base map out when no file it is given is on the base map", () => {
    const base = map(["app/x/page.tsx", "lib/c.ts"], [["app/x/page.tsx", "lib/c.ts"]]);
    const head = map(["app/x/page.tsx"], [], "2222222");
    const impact = computeChangeImpact(head, ["README.md"], {
      ir: base,
      removedFilePaths: ["db/empty.sql"],
    });
    expect(impact.blastRadius.changedNodeIds).toEqual([]);
    expect(impact.baseImpact).toBeUndefined();
  });
});

describe("likely database queries in the impact of a removed file", () => {
  const likelyBase = () =>
    map(["lib/gone.ts", "orders"], [["lib/gone.ts", "orders", "db_query", "likely"]]);

  it("says the risk depends on a likely query when only the removed file's likely query supplies it", () => {
    const diff = computePrArchitectureDiff(likelyBase(), map(["orders"], [], "2222222"), [
      "lib/gone.ts",
    ]);
    expect(diff.baseImpact?.tableQueryEvidence?.riskDependsOnLikelyQueries).toBe(true);
    expect(diff.blastRadius.tableQueryEvidence).toMatchObject({
      links: [],
      likelyOnlyTableIds: [],
      riskDependsOnLikelyQueries: true,
      riskNote: describeQueryRisk("high", true),
    });
    expect(diff.blastRadius.riskLevel).toBe("high");
  });

  it("says the risk does not depend on a likely query when the head map reaches it without one", () => {
    const diff = computePrArchitectureDiff(
      likelyBase(),
      map(["orders", "auth/session.ts"], [], "2222222"),
      ["lib/gone.ts", "auth/session.ts"],
    );
    expect(diff.blastRadius.riskLevel).toBe("high");
    expect(diff.blastRadius.tableQueryEvidence).toMatchObject({
      riskDependsOnLikelyQueries: false,
      riskNote: describeQueryRisk("high", false),
    });
  });

  it("says the risk does not depend on a likely query when a loop grew", () => {
    const loop: Link[] = [
      ["a.ts", "b.ts"],
      ["b.ts", "a.ts"],
    ];
    const base = map(["a.ts", "b.ts", "orders"], loop);
    const head = map(
      ["a.ts", "b.ts", "d.ts", "orders"],
      [...loop, ["b.ts", "d.ts"], ["d.ts", "a.ts"], ["d.ts", "orders", "db_query", "likely"]],
      "2222222",
    );
    const diff = computePrArchitectureDiff(base, head, ["b.ts", "d.ts"]);
    expect(diff.introducedCycles).toEqual([]);
    expect(diff.blastRadius.riskLevel).toBe("high");
    expect(diff.blastRadius.tableQueryEvidence).toMatchObject({
      riskDependsOnLikelyQueries: false,
      riskNote: describeQueryRisk("high", false),
    });
  });

  it("says the risk does not depend on a likely query when the base map reaches it without one", () => {
    const base = map(
      ["lib/gone.ts", "lib/read.ts", "orders"],
      [
        ["lib/gone.ts", "orders", "db_query"],
        ["lib/read.ts", "orders", "db_query", "likely"],
      ],
    );
    const head = map(
      ["lib/read.ts", "orders"],
      [["lib/read.ts", "orders", "db_query", "likely"]],
      "2222222",
    );
    const diff = computePrArchitectureDiff(base, head, ["lib/gone.ts", "lib/read.ts"]);
    expect(diff.blastRadius.riskLevel).toBe("high");
    expect(diff.blastRadius.tableQueryEvidence).toMatchObject({
      likelyOnlyTableIds: ["orders"],
      riskDependsOnLikelyQueries: false,
      riskNote: describeQueryRisk("high", false),
    });
  });
});
