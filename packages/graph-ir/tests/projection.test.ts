import { describe, expect, it } from "vitest";
import {
  GRAPH_IR_SCHEMA_VERSION,
  type GraphDomain,
  type GraphEdge,
  type GraphIR,
  type GraphNode,
  MAX_MOUNTED_NODES,
  type ProjectedNode,
  computeBlastRadius,
  projectSemanticZoom,
} from "../src/index.js";

function makeLargeMonorepoIR(fileCount: number): GraphIR {
  const domainCount = 20;
  const domains: GraphDomain[] = [];
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];

  for (let d = 0; d < domainCount; d++) {
    domains.push({
      id: `domain:d${d}`,
      label: `Domain ${d}`,
      appId: d < 10 ? "app:web" : "app:admin",
      lane: d % 2 === 0 ? "api" : "domain",
      nodeCount: Math.ceil(fileCount / domainCount),
    });
  }

  // Shared gravity-sink utility
  nodes.push({
    id: "file:lib/utils.ts",
    label: "utils.ts",
    kind: "file",
    lane: "domain",
    filePath: "lib/utils.ts",
    domainId: "domain:d0",
    exportedSymbols: ["cn"],
    isUtility: true,
  });

  // External SDK + DB table
  nodes.push(
    {
      id: "table:orders",
      label: "orders",
      kind: "db_table",
      lane: "data",
      exportedSymbols: [],
    },
    {
      id: "sdk:stripe",
      label: "Stripe",
      kind: "external_sdk",
      lane: "external",
      exportedSymbols: [],
    },
  );

  for (let i = 0; i < fileCount; i++) {
    const domainIdx = i % domainCount;
    const isRoute = i % 25 === 0;
    const id = `file:src/d${domainIdx}/mod${i}.ts`;
    nodes.push({
      id,
      label: `mod${i}.ts`,
      kind: isRoute ? "api_route" : "service",
      lane: isRoute ? "api" : "domain",
      filePath: `src/d${domainIdx}/mod${i}.ts`,
      domainId: `domain:d${domainIdx}`,
      appId: domainIdx < 10 ? "app:web" : "app:admin",
      exportedSymbols: [`fn${i}`],
    });

    edges.push({
      id: `${id}->file:lib/utils.ts:import`,
      source: id,
      target: "file:lib/utils.ts",
      kind: "import",
      confidence: "deterministic",
      symbols: ["cn"],
    });

    if (i > 0) {
      const prevId = `file:src/d${(i - 1) % domainCount}/mod${i - 1}.ts`;
      edges.push({
        id: `${id}->${prevId}:import`,
        source: id,
        target: prevId,
        kind: "import",
        confidence: "deterministic",
        symbols: [`fn${i - 1}`],
      });
    }

    if (i % 50 === 0) {
      edges.push({
        id: `${id}->table:orders:db_query`,
        source: id,
        target: "table:orders",
        kind: "db_query",
        confidence: "deterministic",
        symbols: ["orders"],
      });
      edges.push({
        id: `${id}->sdk:stripe:sdk_call`,
        source: id,
        target: "sdk:stripe",
        kind: "sdk_call",
        confidence: "deterministic",
        symbols: ["stripe"],
      });
    }
  }

  return {
    schemaVersion: GRAPH_IR_SCHEMA_VERSION,
    repo: { owner: "acme", name: "mega", commitSha: "5555555555555555555555555555555555555555" },
    generatedAt: "2026-12-06T21:00:00.000Z",
    analyzerVersion: "0.1.0",
    redacted: false,
    stats: {
      totalFiles: nodes.length,
      totalNodes: nodes.length,
      totalEdges: edges.length,
      truncated: false,
    },
    domains,
    nodes,
    edges,
  };
}

describe("Semantic zoom projection engine (<= 150 mounted nodes invariant)", () => {
  it("projects a 2,500-node monorepo into <= 150 mounted nodes at L0, L1, L2, and L3", () => {
    const ir = makeLargeMonorepoIR(2500);

    const l0 = projectSemanticZoom(ir, { level: "L0" });
    expect(l0.nodes.length).toBeGreaterThan(0);
    expect(l0.nodes.length).toBeLessThanOrEqual(MAX_MOUNTED_NODES);
    expect(l0.utilityDock.map((u) => u.id)).toContain("file:lib/utils.ts");
    expect(l0.nodes.map((n) => n.id)).toEqual([
      "app:admin",
      "app:web",
      "layer:database",
      "sdk:stripe",
    ]);
    expect(l0.hiddenNodeCount).toBe(0);
    expect(l0.nodes.some((n) => n.isGhost !== undefined || n.parentId !== undefined)).toBe(false);

    const l1 = projectSemanticZoom(ir, { level: "L1" });
    expect(l1.nodes.length).toBeGreaterThan(l0.nodes.length);
    expect(l1.nodes.length).toBeLessThanOrEqual(MAX_MOUNTED_NODES);
    // Super-edges collapse parallel inter-domain links
    expect(l1.edges.some((e) => e.edgeCount > 1)).toBe(true);
    expect(l1.nodes).toHaveLength(22);
    expect(l1.hiddenNodeCount).toBe(0);
    expect(l1.nodes.filter((n) => n.kind === "domain").map((n) => n.memberCount)).toEqual(
      Array(20).fill(125),
    );
    expect(l1.nodes.some((n) => n.isGhost !== undefined || n.parentId !== undefined)).toBe(false);

    const l2 = projectSemanticZoom(ir, { level: "L2", focusDomainId: "domain:d0" });
    expect(l2.nodes.length).toBeLessThanOrEqual(MAX_MOUNTED_NODES);
    expect(l2.nodes.some((n) => n.parentId === "domain:d0")).toBe(true);
    // Domain d0 has 125 own files. 251 outside items link to them: 249 files of the
    // neighbouring domains, the table and the SDK. 149 boxes are left after the container.
    expect(l2.nodes).toHaveLength(MAX_MOUNTED_NODES);
    expect(l2.nodes[0]).toMatchObject({ id: "domain:d0", kind: "domain", memberCount: 125 });
    expect(l2.nodes[0]?.parentId).toBeUndefined();
    expect(l2.nodes[0]?.isGhost).toBeUndefined();
    const own = l2.nodes.slice(1, 126);
    expect(own.every((n) => n.parentId === "domain:d0" && n.isGhost === undefined)).toBe(true);
    expect(own.every((n) => n.filePath?.startsWith("src/d0/"))).toBe(true);
    const outside = l2.nodes.slice(126);
    expect(outside).toHaveLength(24);
    expect(outside.every((n) => n.isGhost === true && n.parentId === undefined)).toBe(true);
    expect(outside.map((n) => n.id)).toEqual(
      expect.arrayContaining(["sdk:stripe", "table:orders"]),
    );
    expect(l2.hiddenNodeCount).toBe(251 - 24);
    expect(l2.hiddenGhostCount).toBe(251 - 24);

    const blast = computeBlastRadius(ir, {
      changedNodeIds: ["file:src/d0/mod0.ts"],
      maxUpstreamHops: 4,
      maxDownstreamHops: 1,
    });
    const l3 = projectSemanticZoom(ir, {
      level: "L3",
      focusNodeIds: ["file:src/d0/mod0.ts"],
      blastRadius: blast,
    });
    expect(l3.nodes.length).toBeGreaterThan(0);
    expect(l3.nodes.length).toBeLessThanOrEqual(MAX_MOUNTED_NODES);
    expect(l3.nodes.map((n) => [n.id, n.impact?.hops])).toEqual([
      ["file:lib/utils.ts", 1],
      ["file:src/d0/mod0.ts", 0],
      ["file:src/d1/mod1.ts", 1],
      ["file:src/d2/mod2.ts", 2],
      ["file:src/d3/mod3.ts", 3],
      ["file:src/d4/mod4.ts", 4],
      ["sdk:stripe", 1],
      ["table:orders", 1],
    ]);
    expect(l3.edges).toHaveLength(7);
    expect(l3.hiddenNodeCount).toBe(0);
    expect(l3.notFound).toBeUndefined();
    expect(l3.nodes.some((n) => n.isGhost !== undefined || n.parentId !== undefined)).toBe(false);
  });

  it("assigns deterministic ELK architectural lane partitions 0..4", () => {
    const ir = makeLargeMonorepoIR(40);
    const l1 = projectSemanticZoom(ir, { level: "L1" });

    const tableNode = l1.nodes.find((n) => n.id === "table:orders");
    const sdkNode = l1.nodes.find((n) => n.id === "sdk:stripe");

    expect(tableNode?.partition).toBe(3);
    expect(sdkNode?.partition).toBe(4);
  });
});

function mapOf(nodes: GraphNode[], edges: GraphEdge[], domains: GraphDomain[] = []): GraphIR {
  return {
    schemaVersion: GRAPH_IR_SCHEMA_VERSION,
    repo: { owner: "acme", name: "views", commitSha: "7777777777777777777777777777777777777777" },
    generatedAt: "2026-12-13T00:00:00.000Z",
    analyzerVersion: "0.1.0",
    redacted: false,
    stats: {
      totalFiles: nodes.length,
      totalNodes: nodes.length,
      totalEdges: edges.length,
      truncated: false,
    },
    domains,
    nodes,
    edges,
  };
}

function node(id: string, extra: Partial<GraphNode> = {}): GraphNode {
  return { id, label: id, kind: "file", lane: "domain", exportedSymbols: [], ...extra };
}

function link(source: string, target: string, kind: GraphEdge["kind"] = "import"): GraphEdge {
  return {
    id: `${source}->${target}:${kind}`,
    source,
    target,
    kind,
    confidence: "deterministic",
    symbols: [],
  };
}

/** Area `a` holds `ownCount` plain files. Each of `outsideCount` route files of area `b` imports one of them. */
function areaWithOutsideRoutes(ownCount: number, outsideCount: number): GraphIR {
  const own = Array.from({ length: ownCount }, (_, i) =>
    node(`file:src/a/f${i}.ts`, { filePath: `src/a/f${i}.ts`, domainId: "domain:a" }),
  );
  const outside = Array.from({ length: outsideCount }, (_, i) =>
    node(`file:app/b/r${i}/route.ts`, {
      filePath: `app/b/r${i}/route.ts`,
      kind: "api_route",
      lane: "api",
      domainId: "domain:b",
    }),
  );
  const edges = outside.map((o, i) => link(o.id, own[i % ownCount]?.id ?? ""));
  return mapOf([...own, ...outside], edges, [
    { id: "domain:a", label: "A", lane: "domain", nodeCount: ownCount },
    { id: "domain:b", label: "B", lane: "api", nodeCount: outsideCount },
  ]);
}

/** Eight files of area `b` import lib/utils.ts, the only file of area `util`, so it is a shared helper. */
function withSharedHelper(): GraphIR {
  const helper = node("file:lib/utils.ts", { filePath: "lib/utils.ts", domainId: "domain:util" });
  const users = Array.from({ length: 8 }, (_, i) =>
    node(`file:src/b/f${i}.ts`, { filePath: `src/b/f${i}.ts`, domainId: "domain:b" }),
  );
  return mapOf(
    [helper, ...users],
    users.map((u) => link(u.id, helper.id)),
    [{ id: "domain:b", label: "B", lane: "domain", nodeCount: 8 }],
  );
}

describe("area view (L2)", () => {
  it("shows the area's own files before outside items, and outside items only fill what is left", () => {
    const crowded = projectSemanticZoom(areaWithOutsideRoutes(200, 160), {
      level: "L2",
      focusDomainId: "domain:a",
    });
    expect(crowded.nodes).toHaveLength(MAX_MOUNTED_NODES);
    expect(crowded.nodes[0]).toMatchObject({ id: "domain:a", memberCount: 200 });
    expect(crowded.nodes.slice(1).every((n) => n.parentId === "domain:a")).toBe(true);
    expect(crowded.nodes.some((n) => n.isGhost)).toBe(false);
    expect(crowded.hiddenNodeCount).toBe(200 - 149 + 160);
    expect(crowded.hiddenGhostCount).toBe(160);

    const room = projectSemanticZoom(areaWithOutsideRoutes(100, 160), {
      level: "L2",
      focusDomainId: "domain:a",
    });
    expect(room.nodes).toHaveLength(MAX_MOUNTED_NODES);
    const kinds = room.nodes.slice(1).map((n) => (n.isGhost ? "outside" : n.parentId));
    expect(kinds).toEqual([...Array(100).fill("domain:a"), ...Array(49).fill("outside")]);
    expect(room.hiddenNodeCount).toBe(160 - 49);
    expect(room.hiddenGhostCount).toBe(160 - 49);
  });

  it("does not count tables and outside services as files of the area that has no folder", () => {
    const ir = mapOf(
      [
        node("file:lib/a.ts", { filePath: "lib/a.ts" }),
        node("file:lib/b.ts", { filePath: "lib/b.ts" }),
        node("table:users", { kind: "db_table", lane: "data" }),
        node("table:unused", { kind: "db_table", lane: "data" }),
        node("sdk:stripe", { kind: "external_sdk", lane: "external" }),
      ],
      [
        link("file:lib/a.ts", "table:users", "db_query"),
        link("file:lib/a.ts", "sdk:stripe", "sdk_call"),
      ],
    );
    const core = projectSemanticZoom(ir, { level: "L2", focusDomainId: "domain:core" });
    expect(core.nodes.filter((n) => n.parentId === "domain:core").map((n) => n.id)).toEqual([
      "file:lib/a.ts",
      "file:lib/b.ts",
    ]);
    expect(core.nodes.filter((n) => n.isGhost).map((n) => n.id)).toEqual([
      "sdk:stripe",
      "table:users",
    ]);
    const l1Core = projectSemanticZoom(ir, { level: "L1" }).nodes.find(
      (n) => n.id === "domain:core",
    );
    expect(core.nodes[0]?.memberCount).toBe(2);
    expect(l1Core?.memberCount).toBe(2);
  });

  it("says no area matches an unknown area id, in the words of the area lookup", () => {
    const ir = areaWithOutsideRoutes(3, 2);
    const view = projectSemanticZoom(ir, { level: "L2", focusDomainId: "domain:nope" });
    expect(view.notFound).toBe('No area matches "domain:nope", so no area is shown.');
    expect(view.nodes).toEqual([]);
    expect(view.edges).toEqual([]);
    expect(view.hiddenNodeCount).toBe(0);
    expect(view.hiddenGhostCount).toBeUndefined();

    expect(
      projectSemanticZoom(ir, { level: "L2", focusDomainId: "domain:a" }).notFound,
    ).toBeUndefined();
  });

  it("finds an area that only its files name, and an area the map lists with no file shown", () => {
    const ir = mapOf(
      [node("file:lib/a.ts", { filePath: "lib/a.ts" })],
      [],
      [{ id: "domain:kit", label: "Kit", lane: "domain", nodeCount: 0 }],
    );
    const core = projectSemanticZoom(ir, { level: "L2", focusDomainId: "domain:core" });
    expect(core.notFound).toBeUndefined();
    expect(core.nodes.map((n) => n.id)).toEqual(["domain:core", "file:lib/a.ts"]);

    const kit = projectSemanticZoom(ir, { level: "L2", focusDomainId: "domain:kit" });
    expect(kit.notFound).toBeUndefined();
    expect(kit.nodes.map((n) => [n.id, n.memberCount])).toEqual([["domain:kit", 0]]);

    const noFiles = mapOf([node("table:users", { kind: "db_table", lane: "data" })], []);
    expect(
      projectSemanticZoom(noFiles, { level: "L2", focusDomainId: "domain:core" }).notFound,
    ).toBe('No area matches "domain:core", so no area is shown.');
  });

  it("shows the first area when no area id is given, and says no area matches on a map with no area", () => {
    const ir = areaWithOutsideRoutes(3, 2);
    const first = projectSemanticZoom(ir, { level: "L2" });
    expect(first.notFound).toBeUndefined();
    expect(first.nodes[0]).toMatchObject({ id: "domain:a", memberCount: 3 });

    const tablesOnly = mapOf(
      [
        node("table:users", { kind: "db_table", lane: "data" }),
        node("sdk:stripe", { kind: "external_sdk", lane: "external" }),
      ],
      [],
    );
    for (const map of [tablesOnly, mapOf([], [])]) {
      const view = projectSemanticZoom(map, { level: "L2" });
      expect(view.notFound).toBe('No area matches "domain:core", so no area is shown.');
      expect(view.nodes).toEqual([]);
      expect(view.edges).toEqual([]);
      expect(view.hiddenNodeCount).toBe(0);
    }
  });

  it("finds an area whose only file is a shared helper, and keeps the helper list when nothing is found", () => {
    const ir = withSharedHelper();
    const util = projectSemanticZoom(ir, { level: "L2", focusDomainId: "domain:util" });
    expect(util.notFound).toBeUndefined();
    expect(util.nodes.map((n) => [n.id, n.memberCount])).toEqual([["domain:util", 0]]);
    expect(util.utilityDock.map((n) => n.id)).toEqual(["file:lib/utils.ts"]);

    const missingArea = projectSemanticZoom(ir, { level: "L2", focusDomainId: "domain:nope" });
    expect(missingArea.notFound).toBeDefined();
    expect(missingArea.utilityDock.map((n) => n.id)).toEqual(["file:lib/utils.ts"]);
    for (const focusNodeIds of [[], ["file:x.ts"]]) {
      const missingFile = projectSemanticZoom(ir, { level: "L3", focusNodeIds });
      expect(missingFile.notFound).toBeDefined();
      expect(missingFile.utilityDock.map((n) => n.id)).toEqual(["file:lib/utils.ts"]);
    }
  });

  it("draws no box and no link when the budget is below one box", () => {
    const ir = areaWithOutsideRoutes(3, 2);
    expect(projectSemanticZoom(ir, { level: "L2", focusDomainId: "domain:a" }).edges).not.toEqual(
      [],
    );
    for (const maxNodes of [0, 0.5, 1e-9]) {
      const view = projectSemanticZoom(ir, { level: "L2", focusDomainId: "domain:a", maxNodes });
      expect(view.nodes).toEqual([]);
      expect(view.edges).toEqual([]);
      expect(view.hiddenNodeCount).toBe(1 + 3 + 2);
    }
  });

  it("checks id, kind, partition, parentId and isGhost of every box, for all five lanes", () => {
    const ir = mapOf(
      [
        node("file:app/shop/page.tsx", { kind: "route", lane: "ui", domainId: "domain:shop" }),
        node("file:app/api/shop/route.ts", {
          kind: "api_route",
          lane: "api",
          domainId: "domain:shop",
        }),
        node("file:lib/shop/cart.ts", { kind: "service", lane: "domain", domainId: "domain:shop" }),
        node("file:components/badge.tsx", { kind: "component", lane: "ui", domainId: "domain:ui" }),
        node("file:app/api/auth/route.ts", {
          kind: "api_route",
          lane: "api",
          domainId: "domain:auth",
        }),
        node("file:lib/tax.ts", { kind: "service", lane: "domain", domainId: "domain:tax" }),
        node("table:orders", { kind: "db_table", lane: "data" }),
        node("sdk:stripe", { kind: "external_sdk", lane: "external" }),
      ],
      [
        link("file:app/shop/page.tsx", "file:components/badge.tsx"),
        link("file:app/shop/page.tsx", "file:app/api/shop/route.ts"),
        link("file:app/api/shop/route.ts", "file:app/api/auth/route.ts"),
        link("file:app/api/shop/route.ts", "file:lib/shop/cart.ts"),
        link("file:lib/shop/cart.ts", "file:lib/tax.ts"),
        link("file:lib/shop/cart.ts", "table:orders", "db_query"),
        link("file:lib/shop/cart.ts", "sdk:stripe", "sdk_call"),
      ],
      [
        { id: "domain:shop", label: "Shop", lane: "ui", nodeCount: 3 },
        { id: "domain:ui", label: "UI", lane: "ui", nodeCount: 1 },
        { id: "domain:auth", label: "Auth", lane: "api", nodeCount: 1 },
        { id: "domain:tax", label: "Tax", lane: "domain", nodeCount: 1 },
      ],
    );
    const contract = (n: ProjectedNode) => {
      const fields: Record<string, unknown> = { id: n.id, kind: n.kind, partition: n.partition };
      if ("parentId" in n) fields.parentId = n.parentId;
      if ("isGhost" in n) fields.isGhost = n.isGhost;
      return fields;
    };

    const l2 = projectSemanticZoom(ir, { level: "L2", focusDomainId: "domain:shop" });
    expect(l2.nodes.map(contract)).toStrictEqual([
      { id: "domain:shop", kind: "domain", partition: 0 },
      { id: "file:app/shop/page.tsx", kind: "route", partition: 0, parentId: "domain:shop" },
      {
        id: "file:app/api/shop/route.ts",
        kind: "api_route",
        partition: 1,
        parentId: "domain:shop",
      },
      { id: "file:lib/shop/cart.ts", kind: "service", partition: 2, parentId: "domain:shop" },
      { id: "file:app/api/auth/route.ts", kind: "api_route", partition: 1, isGhost: true },
      { id: "file:components/badge.tsx", kind: "component", partition: 0, isGhost: true },
      { id: "file:lib/tax.ts", kind: "service", partition: 2, isGhost: true },
      { id: "sdk:stripe", kind: "external_sdk", partition: 4, isGhost: true },
      { id: "table:orders", kind: "db_table", partition: 3, isGhost: true },
    ]);

    const l1 = projectSemanticZoom(ir, { level: "L1" });
    expect(l1.nodes.map(contract)).toStrictEqual([
      { id: "domain:auth", kind: "domain", partition: 1 },
      { id: "domain:shop", kind: "domain", partition: 0 },
      { id: "domain:tax", kind: "domain", partition: 2 },
      { id: "domain:ui", kind: "domain", partition: 0 },
      { id: "table:orders", kind: "db_table", partition: 3 },
      { id: "sdk:stripe", kind: "external_sdk", partition: 4 },
    ]);

    const l0 = projectSemanticZoom(ir, { level: "L0" });
    expect(l0.nodes.map(contract)).toStrictEqual([
      { id: "app:main", kind: "app", partition: 2 },
      { id: "layer:database", kind: "db_table", partition: 3 },
      { id: "sdk:stripe", kind: "external_sdk", partition: 4 },
    ]);

    const l3 = projectSemanticZoom(ir, {
      level: "L3",
      focusNodeIds: [
        "file:app/shop/page.tsx",
        "file:app/api/shop/route.ts",
        "file:lib/shop/cart.ts",
        "table:orders",
        "sdk:stripe",
      ],
    });
    expect(l3.nodes.map(contract)).toStrictEqual([
      { id: "file:app/api/shop/route.ts", kind: "api_route", partition: 1 },
      { id: "file:app/shop/page.tsx", kind: "route", partition: 0 },
      { id: "file:lib/shop/cart.ts", kind: "service", partition: 2 },
      { id: "sdk:stripe", kind: "external_sdk", partition: 4 },
      { id: "table:orders", kind: "db_table", partition: 3 },
    ]);
  });
});

describe("file view (L3)", () => {
  const ir = mapOf(
    [node("file:a.ts", { filePath: "a.ts" }), node("file:b.ts", { filePath: "b.ts" })],
    [link("file:a.ts", "file:b.ts")],
  );

  it("says no file is given when it has no focus", () => {
    for (const query of [{}, { focusNodeIds: [] }]) {
      const view = projectSemanticZoom(ir, { level: "L3", ...query });
      expect(view.notFound).toBe("No file is given, so no file is shown.");
      expect(view.nodes).toEqual([]);
      expect(view.edges).toEqual([]);
      expect(view.hiddenNodeCount).toBe(0);
    }
  });

  it("says no file matches when none of the given files is in the map", () => {
    const view = projectSemanticZoom(ir, { level: "L3", focusNodeIds: ["file:x.ts", "file:y.ts"] });
    expect(view.notFound).toBe('No file matches "file:x.ts" or "file:y.ts", so no file is shown.');
    expect(view.nodes).toEqual([]);

    const some = projectSemanticZoom(ir, {
      level: "L3",
      focusNodeIds: ["file:x.ts", "file:a.ts", "file:b.ts"],
    });
    expect(some.notFound).toBeUndefined();
    expect(some.nodes.map((n) => n.id)).toEqual(["file:a.ts", "file:b.ts"]);
    expect(some.edges.map((e) => e.id)).toEqual(["file:a.ts->file:b.ts:import"]);
  });

  it("draws a change impact whose files the map does not have, or an empty one, with no box and no not-found message", () => {
    const unknown = computeBlastRadius(ir, { changedNodeIds: ["file:x.ts"] });
    const empty = { ...unknown, subgraphNodeIds: [], subgraphEdgeIds: [], impactByNodeId: {} };
    const elsewhere = { ...empty, subgraphNodeIds: ["file:x.ts", "file:y.ts"] };
    for (const blastRadius of [empty, elsewhere]) {
      const view = projectSemanticZoom(ir, { level: "L3", blastRadius });
      expect(view.notFound).toBeUndefined();
      expect(view.nodes).toEqual([]);
      expect(view.edges).toEqual([]);
      expect(view.hiddenNodeCount).toBe(0);
    }
  });

  it("shows every file it is asked for or a change impact names, shared helpers too, whatever includeUtilities says", () => {
    const helperMap = withSharedHelper();
    const blast = computeBlastRadius(helperMap, { changedNodeIds: ["file:lib/utils.ts"] });
    for (const includeUtilities of [false, true]) {
      const asked = projectSemanticZoom(helperMap, {
        level: "L3",
        focusNodeIds: ["file:lib/utils.ts"],
        includeUtilities,
      });
      expect(asked.notFound).toBeUndefined();
      expect(asked.nodes.map((n) => n.id)).toEqual(["file:lib/utils.ts"]);

      const impact = projectSemanticZoom(helperMap, {
        level: "L3",
        blastRadius: blast,
        includeUtilities,
      });
      expect(impact.nodes.map((n) => n.id)).toContain("file:lib/utils.ts");
    }
  });

  it("keeps only the links of the change impact when it draws one", () => {
    const blast = computeBlastRadius(ir, { changedNodeIds: ["file:b.ts"] });
    const view = projectSemanticZoom(ir, {
      level: "L3",
      blastRadius: { ...blast, subgraphEdgeIds: [] },
    });
    expect(view.nodes.map((n) => n.id)).toEqual(["file:a.ts", "file:b.ts"]);
    expect(view.edges).toEqual([]);
    expect(projectSemanticZoom(ir, { level: "L3", blastRadius: blast }).edges).toHaveLength(1);
  });
});

describe("box budget", () => {
  const files = Array.from({ length: 400 }, (_, i) =>
    node(`file:f${String(i).padStart(3, "0")}.ts`),
  );
  const ir = mapOf(
    files,
    [],
    [{ id: "domain:core", label: "Core", lane: "domain", nodeCount: 400 }],
  );
  const focusNodeIds = files.map((f) => f.id);

  it.each([
    [undefined, 150],
    [150, 150],
    [151, 150],
    [1e9, 150],
    [Number.POSITIVE_INFINITY, 150],
    [10, 10],
    [2.5, 2],
    [1, 1],
    [0.99, 0],
    [0.5, 0],
    [0.000000001, 0],
    [0, 0],
    [-1, 0],
    [-50, 0],
    [Number.NEGATIVE_INFINITY, 0],
    [Number.NaN, 0],
  ])("keeps the boxes between 0 and 150 when maxNodes is %s", (maxNodes, boxes) => {
    const budget = maxNodes === undefined ? {} : { maxNodes };
    const l3 = projectSemanticZoom(ir, { level: "L3", focusNodeIds, ...budget });
    expect(l3.nodes).toHaveLength(boxes);
    expect(l3.hiddenNodeCount).toBe(400 - boxes);

    const l2 = projectSemanticZoom(ir, { level: "L2", focusDomainId: "domain:core", ...budget });
    expect(l2.nodes).toHaveLength(boxes);
    expect(l2.hiddenNodeCount).toBe(401 - boxes);

    const sdks = Array.from({ length: 300 }, (_, i) =>
      node(`sdk:s${String(i).padStart(3, "0")}`, { kind: "external_sdk", lane: "external" }),
    );
    for (const level of ["L0", "L1"] as const) {
      const view = projectSemanticZoom(mapOf(sdks, []), { level, ...budget });
      expect(view.nodes).toHaveLength(boxes);
      expect(view.hiddenNodeCount).toBe(300 - boxes);
    }
  });
});
