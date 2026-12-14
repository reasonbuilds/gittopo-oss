import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  GRAPH_IR_SCHEMA_VERSION,
  type GraphDomain,
  type GraphEdge,
  type GraphIR,
  type GraphNode,
  computeBlastRadius,
  detectAiSdks,
  detectClientToServerLeaks,
  detectCrossDomainTangles,
  findHighBlastRadiusHotspots,
  parseGraphIR,
  scoreRepoHealth,
  scoreUtilities,
  sharedHelperIds,
} from "../src/index.js";

function file(filePath: string, extra: Partial<GraphNode> = {}): GraphNode {
  return {
    id: `file:${filePath}`,
    label: filePath.split("/").at(-1) ?? filePath,
    kind: "service",
    lane: "domain",
    filePath,
    exportedSymbols: [],
    ...extra,
  };
}

function sdk(id: string, label: string, extra: Partial<GraphNode> = {}): GraphNode {
  return { id, label, kind: "external_sdk", lane: "external", exportedSymbols: [], ...extra };
}

function link(
  source: string,
  target: string,
  kind: GraphEdge["kind"] = "import",
  symbols: string[] = ["run"],
  extra: Partial<GraphEdge> = {},
): GraphEdge {
  return {
    id: `${source}->${target}:${kind}`,
    source,
    target,
    kind,
    confidence: "deterministic",
    symbols,
    ...extra,
  };
}

function graph(nodes: GraphNode[], edges: GraphEdge[], domains: GraphDomain[] = []): GraphIR {
  return parseGraphIR({
    schemaVersion: GRAPH_IR_SCHEMA_VERSION,
    repo: { owner: "acme", name: "shop", commitSha: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2" },
    generatedAt: "2026-12-14T00:00:00.000Z",
    analyzerVersion: "0.1.0",
    redacted: false,
    stats: {
      totalFiles: nodes.filter((n) => n.filePath).length,
      totalNodes: nodes.length,
      totalEdges: edges.length,
      truncated: false,
    },
    domains,
    nodes,
    edges,
  });
}

type Marks = {
  node?: (named: GraphNode) => Partial<GraphNode>;
  edge?: (named: GraphEdge) => Partial<GraphEdge>;
  domain?: (named: GraphDomain) => Partial<GraphDomain>;
};

/** Replaces every name with a stand-in, as a writer that hides names does, and adds the given marks. */
function hide(ir: GraphIR, marks: Marks = {}): GraphIR {
  const names = new Map<string, string>();
  const stand = (name: string) => {
    if (!names.has(name)) names.set(name, `h${names.size}`);
    return names.get(name) ?? name;
  };
  const id = (value: string) => {
    if (value.startsWith("file:")) return `file:redacted/${stand(value)}.ts`;
    const colon = value.indexOf(":");
    return `${value.slice(0, colon)}:${stand(value)}`;
  };
  return parseGraphIR({
    ...ir,
    redacted: true,
    domains: ir.domains.map((d) => ({
      ...d,
      id: id(d.id),
      label: stand(d.id),
      ...marks.domain?.(d),
    })),
    nodes: ir.nodes.map((n) => ({
      ...n,
      id: id(n.id),
      label: stand(n.id),
      ...(n.filePath ? { filePath: `redacted/${stand(n.id)}.ts` } : {}),
      ...(n.domainId ? { domainId: id(n.domainId) } : {}),
      ...marks.node?.(n),
    })),
    edges: ir.edges.map((e) => ({
      ...e,
      id: `${id(e.source)}->${id(e.target)}:${e.kind}`,
      source: id(e.source),
      target: id(e.target),
      symbols: e.symbols.map(stand),
      ...marks.edge?.(e),
    })),
  });
}

const client = (path: string) =>
  file(path, { kind: "component", lane: "ui", directive: "use_client" });

describe("marks on maps with hidden names", () => {
  describe("serverClientUse", () => {
    const named = graph(
      [
        client("app/page.tsx"),
        client("components/widget.tsx"),
        file("lib/db.ts"),
        sdk("sdk:prisma", "Prisma"),
        sdk("sdk:stripe", "Stripe"),
      ],
      [
        link("file:app/page.tsx", "sdk:prisma", "sdk_call", ["PrismaClient"]),
        link("file:lib/db.ts", "sdk:prisma", "sdk_call", ["PrismaClient"]),
        link("file:components/widget.tsx", "file:lib/db.ts"),
        link("file:components/widget.tsx", "sdk:stripe", "sdk_call", ["Stripe"]),
      ],
    );
    const proves = (e: GraphEdge) =>
      e.target === "sdk:prisma" ? { serverClientUse: true as const } : {};
    const reasons = (ir: GraphIR) => detectClientToServerLeaks(ir).map((l) => l.reason);

    it("gives a map with hidden names the leaks of the named map", () => {
      expect(reasons(named)).toEqual(["server_sdk", "server_module"]);
      expect(reasons(hide(named))).toEqual([]);
      expect(reasons(hide(named, { edge: proves }))).toEqual(reasons(named));
      expect(scoreRepoHealth(hide(named, { edge: proves })).score).toBe(
        scoreRepoHealth(named).score,
      );
    });

    it("is ignored on a map with real names", () => {
      const marked = { ...named, edges: named.edges.map((e) => ({ ...e, serverClientUse: true })) };
      expect(reasons(marked)).toEqual(reasons(named));
    });

    it("does not count a link that imports types only", () => {
      const typeOnly = hide(named, { edge: (e) => ({ ...proves(e), typeOnly: true }) });
      expect(reasons(typeOnly)).toEqual([]);
    });
  });

  describe("aiSdk", () => {
    const named = graph(
      [file("lib/ai.ts"), sdk("sdk:openai", "OpenAI"), sdk("sdk:stripe", "Stripe")],
      [],
    );
    const ai = (n: GraphNode) => (n.id === "sdk:openai" ? { aiSdk: true as const } : {});

    it("lists the AI packages of a map with hidden names", () => {
      expect(detectAiSdks(named)).toEqual(["OpenAI"]);
      expect(detectAiSdks(hide(named))).toEqual([]);
      expect(detectAiSdks(hide(named, { node: ai }))).toHaveLength(1);
    });

    it("is ignored on a map with real names", () => {
      const marked = { ...named, nodes: named.nodes.map((n) => ({ ...n, aiSdk: true })) };
      expect(detectAiSdks(marked)).toEqual(["OpenAI"]);
    });
  });

  describe("helperName", () => {
    const callers = Array.from({ length: 8 }, (_, i) => file(`app/page-${i}.ts`));
    const named = graph(
      [file("lib/utils.ts"), file("lib/orders.ts"), ...callers],
      callers.flatMap((c) => [link(c.id, "file:lib/utils.ts"), link(c.id, "file:lib/orders.ts")]),
    );
    const helper = (n: GraphNode) =>
      n.id === "file:lib/utils.ts" ? { helperName: true as const } : {};

    it("finds the shared helpers of a map with hidden names", () => {
      expect([...sharedHelperIds(named)]).toEqual(["file:lib/utils.ts"]);
      expect(sharedHelperIds(hide(named)).size).toBe(0);
      expect(sharedHelperIds(hide(named, { node: helper })).size).toBe(1);
      expect(
        scoreUtilities(hide(named, { node: helper }), { minInDegree: 2 }).utilityNodeIds.size,
      ).toBe(1);
    });

    it("is ignored on a map with real names", () => {
      const marked = { ...named, nodes: named.nodes.map((n) => ({ ...n, helperName: true })) };
      expect([...sharedHelperIds(marked)]).toEqual(["file:lib/utils.ts"]);
      expect([...scoreUtilities(marked, { minInDegree: 2 }).utilityNodeIds]).toEqual([
        "file:lib/utils.ts",
      ]);
    });
  });

  describe("testOrExample and hotspotExemptName", () => {
    const callers = (folder: string) =>
      Array.from({ length: 8 }, (_, i) => file(`${folder}/caller-${i}.ts`));
    const outer = [file("app/a.ts"), file("app/b.ts")];
    const hub = (target: string, folder: string) => {
      const from = callers(folder);
      return graph(
        [file(target), ...from, ...outer],
        [
          ...from.map((c) => link(c.id, `file:${target}`)),
          ...outer.map((o) => link(o.id, from[0]?.id ?? "")),
        ],
      );
    };
    const hotspots = (ir: GraphIR) => findHighBlastRadiusHotspots(ir).length;

    it("leaves out imports from examples on a map with hidden names", () => {
      const named = hub("lib/ledger.ts", "examples");
      const mark = (n: GraphNode) =>
        n.filePath?.startsWith("examples/") ? { testOrExample: true as const } : {};
      expect(hotspots(named)).toBe(0);
      expect(hotspots(hide(named))).toBe(1);
      expect(hotspots(hide(named, { node: mark }))).toBe(0);
      const plain = hub("lib/ledger.ts", "app");
      expect(hotspots(plain)).toBe(1);
      expect(
        hotspots({ ...plain, nodes: plain.nodes.map((n) => ({ ...n, testOrExample: true })) }),
      ).toBe(1);
    });

    it("never calls a file named as exempt high-impact on a map with hidden names", () => {
      const named = hub("lib/hooks/ledger.ts", "app");
      const mark = (n: GraphNode) =>
        n.id === "file:lib/hooks/ledger.ts" ? { hotspotExemptName: true as const } : {};
      expect(hotspots(named)).toBe(0);
      expect(hotspots(hide(named))).toBe(1);
      expect(hotspots(hide(named, { node: mark }))).toBe(0);
      const plain = hub("lib/ledger.ts", "app");
      expect(
        hotspots({ ...plain, nodes: plain.nodes.map((n) => ({ ...n, hotspotExemptName: true })) }),
      ).toBe(1);
    });
  });

  describe("sensitiveName", () => {
    const named = graph([file("lib/billing/charge.ts"), file("lib/orders.ts")], []);
    const risk = (ir: GraphIR, id: string) =>
      computeBlastRadius(ir, { changedNodeIds: [id] }).riskLevel;
    const mark = (n: GraphNode) =>
      n.id === "file:lib/billing/charge.ts" ? { sensitiveName: true as const } : {};

    it("keeps the risk of a change to a file with a sensitive name", () => {
      expect(risk(named, "file:lib/billing/charge.ts")).toBe("high");
      const bare = hide(named);
      expect(risk(bare, bare.nodes[0]?.id ?? "")).toBe("low");
      const marked = hide(named, { node: mark });
      expect(risk(marked, marked.nodes[0]?.id ?? "")).toBe("high");
    });

    it("is ignored on a map with real names", () => {
      const marked = { ...named, nodes: named.nodes.map((n) => ({ ...n, sensitiveName: true })) };
      expect(risk(marked, "file:lib/orders.ts")).toBe("low");
    });
  });

  describe("sharedArea", () => {
    const area = (id: string): GraphDomain => ({
      id,
      label: id.slice(7),
      lane: "domain",
      nodeCount: 4,
    });
    const inArea = (domainId: string, name: string) =>
      Array.from({ length: 4 }, (_, i) => file(`${name}/f${i}.ts`, { domainId }));
    const ui = inArea("domain:ui", "ui");
    const orders = inArea("domain:orders", "orders");
    const billing = inArea("domain:billing", "billing");
    const both = (a: GraphNode[], b: GraphNode[]) =>
      a.flatMap((x, i) => [
        link(x.id, b[i]?.id ?? ""),
        link(b[(i + 1) % b.length]?.id ?? "", x.id),
      ]);
    const named = graph(
      [...ui, ...orders, ...billing],
      [...both(ui, orders), ...both(orders, billing)],
      [area("domain:ui"), area("domain:orders"), area("domain:billing")],
    );
    const tangles = (ir: GraphIR) => detectCrossDomainTangles(ir).tangles.length;
    const mark = (d: GraphDomain) => (d.id === "domain:ui" ? { sharedArea: true as const } : {});

    it("leaves out links to a shared area on a map with hidden names", () => {
      expect(tangles(named)).toBe(1);
      expect(tangles(hide(named))).toBe(2);
      expect(tangles(hide(named, { domain: mark }))).toBe(1);
    });

    it("still reads an area name that a map with hidden names keeps", () => {
      expect(tangles({ ...named, redacted: true })).toBe(1);
    });

    it("is ignored on a map with real names", () => {
      const marked = { ...named, domains: named.domains.map((d) => ({ ...d, sharedArea: true })) };
      expect(tangles(marked)).toBe(1);
    });
  });
});

describe("maps with hidden names made by the analyzer of 8090681", () => {
  const read = (name: string) =>
    parseGraphIR(
      JSON.parse(
        readFileSync(
          new URL(`./fixtures/redacted-at-8090681-${name}.json`, import.meta.url),
          "utf8",
        ),
      ),
    );

  it("keep the answers they had when outside package names were readable", () => {
    const ir = read("leaks");
    const health = scoreRepoHealth(ir);
    expect([health.score, health.grade, health.metrics.aiSdksDetected]).toEqual([
      70,
      "C",
      ["OpenAI"],
    ]);
    expect(detectClientToServerLeaks(ir).map((l) => [l.reason, l.targetRef])).toEqual([
      ["server_sdk", "Prisma"],
      ["server_module", "redacted/ae80defd6d8c4e9c.ts"],
    ]);
  });

  it("keep the answers they had when area names were readable", () => {
    const ir = read("next-saas-demo");
    const health = scoreRepoHealth(ir);
    expect([health.score, health.grade]).toEqual([73, "C"]);
    expect(health.metrics).toMatchObject({
      clientToServerLeaks: 1,
      circularDeps: 1,
      highBlastRadiusFiles: 1,
      crossDomainEdges: 24,
      aiSdksDetected: ["OpenAI"],
    });
    expect(health.issues.map((i) => i.category)).toEqual([
      "boundary_leak",
      "circular_dep",
      "high_blast_radius",
    ]);
    expect(detectCrossDomainTangles(ir).tangles).toEqual([]);
  });
});
