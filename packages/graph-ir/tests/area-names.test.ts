import { describe, expect, it } from "vitest";
import {
  GRAPH_IR_SCHEMA_VERSION,
  type GraphDomain,
  type GraphIR,
  type GraphNode,
  appDisplayName,
  appKeyOfFilePath,
  areaDisplayNames,
  areaNameFromId,
  generateFixPrompts,
  isSharedArea,
  projectSemanticZoom,
  scoreRepoHealth,
} from "../src/index.js";

function graph(nodes: GraphNode[], edges: GraphIR["edges"], domains: GraphDomain[]): GraphIR {
  return {
    schemaVersion: GRAPH_IR_SCHEMA_VERSION,
    repo: { owner: "acme", name: "areas", commitSha: "6666666666666666666666666666666666666666" },
    generatedAt: "2026-12-12T00:00:00.000Z",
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

function file(path: string, domainId: string, appId?: string): GraphNode {
  return {
    id: `file:${path}`,
    label: path.split("/").pop() ?? path,
    kind: "service",
    lane: "domain",
    filePath: path,
    domainId,
    ...(appId ? { appId } : {}),
    exportedSymbols: ["value"],
  };
}

function link(source: string, target: string, index: number): GraphIR["edges"][number] {
  return {
    id: `e-${index}`,
    source: `file:${source}`,
    target: `file:${target}`,
    kind: "import",
    confidence: "deterministic",
    symbols: ["value"],
  };
}

/** Two areas whose files import each other in both directions, four links in all. */
function twoWayGraph(
  left: { id: string; label: string; folder: string },
  right: { id: string; label: string; folder: string },
): GraphIR {
  const nodes = [left, right].flatMap((area) =>
    [0, 1].map((index) => file(`${area.folder}/m${index}.ts`, area.id)),
  );
  const edges = [0, 1].flatMap((index) => [
    link(`${left.folder}/m${index}.ts`, `${right.folder}/m${index}.ts`, index * 2),
    link(`${right.folder}/m${index}.ts`, `${left.folder}/m${index}.ts`, index * 2 + 1),
  ]);
  return graph(nodes, edges, [
    { id: left.id, label: left.label, lane: "domain", nodeCount: 2 },
    { id: right.id, label: right.label, lane: "domain", nodeCount: 2 },
  ]);
}

describe("area ids with and without the app", () => {
  it("reads the area part of both forms of id", () => {
    expect(areaNameFromId("domain:billing")).toBe("billing");
    expect(areaNameFromId("domain:apps:web:billing")).toBe("billing");
    expect(areaNameFromId("domain:main:core")).toBe("core");
    expect(appDisplayName("app:web", false)).toBe("web");
    expect(appDisplayName("app:apps:web", true)).toBe("apps/web");
    expect(appDisplayName("app:main", true)).toBe("root folder");
    expect(appDisplayName("app:main", false)).toBe("main");
    expect(appDisplayName("app:apps:main", true)).toBe("apps/main");
    expect(appKeyOfFilePath("lib/billing.ts")).toBe("main");
    expect(appKeyOfFilePath("apps/billing.ts")).toBe("main");
    expect(appKeyOfFilePath("apps/web/lib/billing.ts")).toBe("apps:web");
    expect(appKeyOfFilePath("apps/next.js/app/page.tsx")).toBe("apps:next-js");
    expect(appKeyOfFilePath("packages/main/src/index.ts")).toBe("packages:main");
    expect(appKeyOfFilePath("services/billing/src/index.ts")).toBe("services:billing");
  });

  it("calls the root app root folder in the app view only when the map shows that all its files are there", () => {
    const appView = (map: GraphIR) =>
      projectSemanticZoom(map, { level: "L0" })
        .nodes.filter((node) => node.kind === "app")
        .map((node) => node.label);
    const rootOnly = graph(
      [
        file("lib/billing.ts", "domain:billing", "app:main"),
        file("apps/web/lib/a.ts", "domain:web", "app:web"),
      ],
      [],
      [],
    );
    expect(appView(rootOnly)).toEqual(["root folder", "web"]);
    const withTablesAndServices = graph(
      [
        ...rootOnly.nodes,
        {
          id: "table:account",
          label: "Account",
          kind: "db_table",
          lane: "data",
          filePath: "apps/web/prisma/schema.prisma",
          exportedSymbols: [],
        },
        {
          id: "sdk:stripe",
          label: "Stripe",
          kind: "external_sdk",
          lane: "external",
          exportedSymbols: [],
        },
      ],
      [],
      [],
    );
    expect(appView(withTablesAndServices)).toEqual(["root folder", "web"]);
    for (const otherFolder of [
      "apps/main/lib/a.ts",
      "packages/main/src/a.ts",
      "services/billing/src/a.ts",
    ]) {
      const shared = graph(
        [
          file("lib/billing.ts", "domain:billing", "app:main"),
          file(otherFolder, "domain:billing", "app:main"),
        ],
        [],
        [],
      );
      expect(appView(shared)).toEqual(["main"]);
    }
    expect(appView({ ...rootOnly, redacted: true })).toEqual(["main", "web"]);
    const withApps = graph(
      [
        file("lib/billing.ts", "domain:main:billing", "app:main"),
        file("apps/main/lib/a.ts", "domain:apps:main:lib", "app:apps:main"),
      ],
      [],
      [],
    );
    expect(appView({ ...withApps, redacted: true })).toEqual(["apps/main", "root folder"]);
  });

  it("tells shared, foundation, test and example areas apart from others under both forms of id", () => {
    for (const shared of ["ui", "core", "lib", "config", "shared", "tests", "e2e", "examples"]) {
      expect(isSharedArea(`domain:${shared}`)).toBe(true);
      expect(isSharedArea(`domain:main:${shared}`)).toBe(true);
      expect(isSharedArea(`domain:apps:web:${shared}`)).toBe(true);
    }
    for (const peer of ["billing", "checkout", "dashboard"]) {
      expect(isSharedArea(`domain:${peer}`)).toBe(false);
      expect(isSharedArea(`domain:apps:web:${peer}`)).toBe(false);
    }
    expect(isSharedArea("domain:apps:shared:billing")).toBe(false);
    expect(isSharedArea("domain:packages:lib:billing")).toBe(false);
  });

  it("recognizes shared, foundation, test and example areas under both forms of id", () => {
    for (const shared of ["ui", "core", "lib", "config", "tests", "examples"]) {
      const before = scoreRepoHealth(
        twoWayGraph(
          { id: `domain:${shared}`, label: "Shared", folder: "src/shared" },
          { id: "domain:checkout", label: "Checkout", folder: "src/checkout" },
        ),
      );
      const after = scoreRepoHealth(
        twoWayGraph(
          { id: `domain:apps:web:${shared}`, label: "Shared", folder: "src/shared" },
          { id: "domain:apps:web:checkout", label: "Checkout", folder: "src/checkout" },
        ),
      );
      expect(before.issues.filter((issue) => issue.category === "cross_domain_tangle")).toEqual([]);
      expect(after.issues.filter((issue) => issue.category === "cross_domain_tangle")).toEqual([]);
      expect(after.score).toBe(before.score);
    }

    const peers = scoreRepoHealth(
      twoWayGraph(
        { id: "domain:apps:web:billing", label: "Billing", folder: "src/billing" },
        { id: "domain:apps:web:invoices", label: "Invoices", folder: "src/invoices" },
      ),
    );
    expect(peers.issues.map((issue) => issue.category)).toContain("cross_domain_tangle");
  });

  it("exempts a much-used file in a shared area under both forms of id", () => {
    function hotspotGraph(areaId: string): GraphIR {
      const target = file("apps/web/settings/flags.ts", areaId);
      const callers = Array.from({ length: 20 }, (_, index) =>
        file(`apps/web/checkout/step-${index}.ts`, "domain:apps:web:checkout"),
      );
      const filler = Array.from({ length: 99 }, (_, index) =>
        file(`apps/web/other/f-${index}.ts`, "domain:apps:web:other"),
      );
      const edges = callers.map((caller, index) =>
        link(caller.filePath ?? "", "apps/web/settings/flags.ts", index),
      );
      return graph([target, ...callers, ...filler], edges, []);
    }
    expect(scoreRepoHealth(hotspotGraph("domain:config")).metrics.highBlastRadiusFiles).toBe(0);
    expect(
      scoreRepoHealth(hotspotGraph("domain:apps:web:config")).metrics.highBlastRadiusFiles,
    ).toBe(0);
    expect(
      scoreRepoHealth(hotspotGraph("domain:apps:web:billing")).metrics.highBlastRadiusFiles,
    ).toBe(1);
  });
});

describe("area names shown to people", () => {
  it("shows a name that only one area has as it is", () => {
    const names = areaDisplayNames([
      { id: "domain:billing", label: "Billing", appId: "app:web", lane: "domain", nodeCount: 1 },
      {
        id: "domain:invoices",
        label: "Invoices",
        appId: "app:admin",
        lane: "domain",
        nodeCount: 1,
      },
    ]);
    expect([...names.values()]).toEqual(["Billing", "Invoices"]);
  });

  it("shows the app with a name that several areas have", () => {
    const names = areaDisplayNames([
      { id: "domain:apps:web:billing", label: "Billing", lane: "domain", nodeCount: 1 },
      { id: "domain:apps:admin:billing", label: "Billing", lane: "domain", nodeCount: 1 },
      { id: "domain:main:core", label: "Core", lane: "domain", nodeCount: 1 },
      { id: "domain:apps:main:core", label: "Core", lane: "domain", nodeCount: 1 },
      { id: "domain:packages:ui:core", label: "Core", lane: "domain", nodeCount: 1 },
      { id: "domain:x", label: "Trpc", appId: "app:remix", lane: "domain", nodeCount: 1 },
      { id: "domain:y", label: "trpc", appId: "app:trpc", lane: "domain", nodeCount: 1 },
      { id: "domain:z", label: "Ui", lane: "domain", nodeCount: 1 },
      { id: "domain:w", label: "Ui", lane: "domain", nodeCount: 1 },
    ]);
    expect(Object.fromEntries(names)).toEqual({
      "domain:apps:web:billing": "Billing (apps/web)",
      "domain:apps:admin:billing": "Billing (apps/admin)",
      "domain:main:core": "Core (root folder)",
      "domain:apps:main:core": "Core (apps/main)",
      "domain:packages:ui:core": "Core (packages/ui)",
      "domain:x": "Trpc (remix)",
      "domain:y": "trpc (trpc)",
      "domain:z": "Ui (domain:z)",
      "domain:w": "Ui (domain:w)",
    });
  });

  it("names both apps in the coupling issue and its fix prompt", () => {
    const map = twoWayGraph(
      { id: "domain:apps:admin:billing", label: "Billing", folder: "apps/admin/features/billing" },
      { id: "domain:apps:web:billing", label: "Billing", folder: "apps/web/features/billing" },
    );
    const health = scoreRepoHealth(map);
    const issue = health.issues.find((item) => item.category === "cross_domain_tangle");
    expect(issue?.title).toBe(
      "Two-way coupling between Billing (apps/admin) and Billing (apps/web)",
    );
    const prompt = generateFixPrompts(map, health).find(
      (item) => item.category === "cross_domain_tangle",
    );
    expect(prompt?.title).toBe("Decouple Billing (apps/admin) and Billing (apps/web)");
  });

  it("names the app of each same-named area in the map's area and app views", () => {
    const nodes = [
      file("apps/web/billing/a.ts", "domain:apps:web:billing", "app:apps:web"),
      file("apps/admin/billing/a.ts", "domain:apps:admin:billing", "app:apps:admin"),
      file("apps/admin/reports/a.ts", "domain:apps:admin:reports", "app:apps:admin"),
      file("billing/a.ts", "domain:main:billing", "app:main"),
    ];
    const map = graph(
      nodes,
      [],
      [
        { id: "domain:apps:web:billing", label: "Billing", lane: "domain", nodeCount: 1 },
        { id: "domain:apps:admin:billing", label: "Billing", lane: "domain", nodeCount: 1 },
        { id: "domain:apps:admin:reports", label: "Reports", lane: "domain", nodeCount: 1 },
        { id: "domain:main:billing", label: "Billing", lane: "domain", nodeCount: 1 },
      ],
    );
    const areas = projectSemanticZoom(map, { level: "L1" }).nodes.filter(
      (node) => node.kind === "domain",
    );
    expect(areas.map((node) => node.label).sort()).toEqual([
      "Billing (apps/admin)",
      "Billing (apps/web)",
      "Billing (root folder)",
      "Reports",
    ]);
    const focus = projectSemanticZoom(map, {
      level: "L2",
      focusDomainId: "domain:apps:web:billing",
    }).nodes.find((node) => node.id === "domain:apps:web:billing");
    expect(focus?.label).toBe("Billing (apps/web)");
    const apps = projectSemanticZoom(map, { level: "L0" }).nodes.filter(
      (node) => node.kind === "app",
    );
    expect(apps.map((node) => node.label)).toEqual(["apps/admin", "apps/web", "root folder"]);
  });
});
