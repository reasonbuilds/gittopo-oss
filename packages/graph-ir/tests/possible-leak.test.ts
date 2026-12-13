import { describe, expect, it } from "vitest";
import {
  GRAPH_IR_SCHEMA_VERSION,
  type GraphEdge,
  type GraphIR,
  type GraphNode,
  detectClientToServerLeaks,
  generateCompactAgentContext,
  generateFixPrompts,
  parseGraphIR,
  scoreRepoHealth,
} from "../src/index.js";

const CLIENT = "file:app/checker/client.tsx";
const UTILS = "file:lib/checker/utils.ts";

function fileNode(filePath: string, extra: Partial<GraphNode> = {}): GraphNode {
  return {
    id: `file:${filePath}`,
    label: filePath.split("/").pop() ?? filePath,
    kind: "service",
    lane: "domain",
    filePath,
    exportedSymbols: [],
    ...extra,
  };
}

function link(
  source: string,
  target: string,
  kind: GraphEdge["kind"],
  symbols: string[],
  extra: Partial<GraphEdge> = {},
): GraphEdge {
  return {
    id: `${source}->${target}:${kind}`,
    source,
    target,
    kind,
    confidence: "deterministic",
    symbols,
    line: 4,
    ...extra,
  };
}

function map(nodes: GraphNode[], edges: GraphEdge[]): GraphIR {
  return parseGraphIR({
    schemaVersion: GRAPH_IR_SCHEMA_VERSION,
    repo: { owner: "acme", name: "status", commitSha: "2222222222222222222222222222222222222222" },
    generatedAt: "2026-12-13T00:00:00.000Z",
    analyzerVersion: "0.1.0",
    redacted: false,
    stats: { totalFiles: 3, totalNodes: nodes.length, totalEdges: edges.length, truncated: false },
    domains: [],
    nodes,
    edges,
  });
}

const clientNode = fileNode("app/checker/client.tsx", {
  kind: "component",
  lane: "ui",
  directive: "use_client",
});
const redisNode: GraphNode = {
  id: "sdk:upstash-redis",
  label: "Upstash Redis",
  kind: "external_sdk",
  lane: "external",
  exportedSymbols: [],
};

/** A client that imports two formatters from a file whose other function calls Redis. */
function formatterImport(
  options: {
    marked?: boolean;
    utils?: Partial<GraphNode>;
    symbols?: string[];
    extraNodes?: GraphNode[];
    extraEdges?: GraphEdge[];
  } = {},
): GraphIR {
  return map(
    [
      clientNode,
      fileNode("lib/checker/utils.ts", options.utils),
      redisNode,
      ...(options.extraNodes ?? []),
    ],
    [
      link(CLIENT, UTILS, "import", options.symbols ?? ["latencyFormatter", "regionFormatter"], {
        ...(options.marked !== undefined ? { namesReachNoServerCall: options.marked } : {}),
      }),
      link(UTILS, "sdk:upstash-redis", "sdk_call", ["Redis"]),
      ...(options.extraEdges ?? []),
    ],
  );
}

/** Everything that decides the score and the gate: points, issue ids and severities, every count. */
function counted(graph: GraphIR) {
  const health = scoreRepoHealth(graph);
  return {
    score: health.score,
    grade: health.grade,
    leaks: health.metrics.clientToServerLeaks,
    issues: health.issues.map((issue) => [issue.id, issue.severity, issue.pointsDeducted]),
    detected: detectClientToServerLeaks(graph).length,
  };
}

describe("an import whose imported names reach no server call", () => {
  it("is a possible leak that still counts exactly as the plain leak", () => {
    const plain = formatterImport();
    const possible = formatterImport({ marked: true });
    expect(counted(possible)).toEqual(counted(plain));
    expect(counted(possible).leaks).toBe(1);

    const [leak] = detectClientToServerLeaks(possible);
    expect(leak?.possibleBecause).toBe("names_reach_no_server_call");
    expect(detectClientToServerLeaks(plain)[0]?.possibleBecause).toBeUndefined();

    const health = scoreRepoHealth(possible);
    expect(health.metrics.likelyClientToServerLeaks).toBe(1);
    expect(leak?.likelyOnly).toBe(true);
    expect(health.summary).toContain(
      "1 possible client-to-server boundary leak whose imported names reach no server call (not proven)",
    );
    const [issue] = health.issues;
    expect(issue?.possibleBecause).toBe("names_reach_no_server_call");
    expect(issue?.title).toBe(
      "Possible client-to-server leak: app/checker/client.tsx -> lib/checker/utils.ts",
    );
    expect(issue?.summary).toBe(
      '"use client" file app/checker/client.tsx imports lib/checker/utils.ts. lib/checker/utils.ts also holds code that uses the server client Upstash Redis. app/checker/client.tsx imports only latencyFormatter and regionFormatter, and GitTopo followed each of them through the files it read: they reach only built-in values and code in this repository, none of which uses Upstash Redis, and the files loaded with the import create no client when they load. GitTopo reads the source and does not run the build, so it cannot confirm that the server code stays out of the browser. To be sure, move latencyFormatter and regionFormatter into a file without server code, or keep the server code in a file that app/checker/client.tsx does not import.',
    );
  });

  it("names the side-effect import when the client takes no names", () => {
    const [issue] = scoreRepoHealth(formatterImport({ marked: true, symbols: ["*"] })).issues;
    expect(issue?.summary).toContain(
      "imports the file only for what it does when it loads, and the files loaded with the import create no client when they load",
    );
    expect(issue?.summary).toContain(
      "To be sure, keep the server code in a file that app/checker/client.tsx does not import.",
    );
  });

  it("stays the plain leak unless every link behind it is a marked import", () => {
    const second = fileNode("app/checker/panel.tsx", { directive: "use_client", lane: "ui" });
    const unmarkedSecond = formatterImport({
      marked: true,
      extraEdges: [
        { ...link(CLIENT, UTILS, "import", ["store"]), id: `${CLIENT}->${UTILS}:import:2` },
      ],
    });
    expect(detectClientToServerLeaks(unmarkedSecond)[0]?.possibleBecause).toBeUndefined();
    const otherClient = formatterImport({
      marked: true,
      extraNodes: [second],
      extraEdges: [link(second.id, UTILS, "import", ["store"])],
    });
    expect(
      detectClientToServerLeaks(otherClient).map((leak) => [leak.sourceRef, leak.possibleBecause]),
    ).toEqual([
      ["app/checker/client.tsx", "names_reach_no_server_call"],
      ["app/checker/panel.tsx", undefined],
    ]);
    expect(detectClientToServerLeaks(formatterImport({ marked: false }))[0]?.possibleBecause).toBe(
      undefined,
    );
  });

  it("stays the plain leak when the file has other proof of server code", () => {
    const serverOnly = formatterImport({ marked: true, utils: { serverOnly: true } });
    expect(detectClientToServerLeaks(serverOnly)[0]?.possibleBecause).toBeUndefined();

    const table: GraphNode = {
      id: "table:users",
      label: "users",
      kind: "db_table",
      lane: "data",
      exportedSymbols: [],
    };
    const queries = formatterImport({
      marked: true,
      extraNodes: [table],
      extraEdges: [link(UTILS, table.id, "db_query", ["prisma.users.findMany"])],
    });
    expect(detectClientToServerLeaks(queries)[0]?.possibleBecause).toBeUndefined();

    const route = map(
      [clientNode, fileNode("app/api/route.ts", { kind: "api_route", lane: "api" })],
      [link(CLIENT, "file:app/api/route.ts", "import", ["GET"], { namesReachNoServerCall: true })],
    );
    expect(detectClientToServerLeaks(route)[0]?.possibleBecause).toBeUndefined();
  });

  it("is read only on an import of a server file, and a loader rule only on an import", () => {
    const route = map(
      [clientNode, fileNode("app/api/route.ts", { kind: "api_route", lane: "api" }), redisNode],
      [
        link(CLIENT, "file:app/api/route.ts", "import", ["GET"], { namesReachNoServerCall: true }),
        link("file:app/api/route.ts", "sdk:upstash-redis", "sdk_call", ["Redis"]),
      ],
    );
    expect(
      detectClientToServerLeaks(route).map((leak) => [leak.reason, leak.possibleBecause]),
    ).toEqual([["api_route", undefined]]);

    const query = map(
      [clientNode, fileNode("lib/checker/utils.ts"), redisNode],
      [
        link(CLIENT, UTILS, "db_query", ["format"], { namesReachNoServerCall: true }),
        link(UTILS, "sdk:upstash-redis", "sdk_call", ["Redis"]),
      ],
    );
    expect(
      detectClientToServerLeaks(query).map((leak) => [leak.edgeKind, leak.possibleBecause]),
    ).toEqual([["db_query", undefined]]);

    const table: GraphNode = {
      id: "table:users",
      label: "users",
      kind: "db_table",
      lane: "data",
      filePath: "lib/schema.ts",
      exportedSymbols: [],
      buildConfigSetsLoader: true,
    };
    const ownQuery = map([clientNode, table], [link(CLIENT, table.id, "db_query", ["users"])]);
    expect(
      detectClientToServerLeaks(ownQuery).map((leak) => [leak.edgeKind, leak.possibleBecause]),
    ).toEqual([["db_query", undefined]]);
  });

  it("keeps a map without marks byte-for-byte as before", () => {
    const health = scoreRepoHealth(formatterImport());
    expect(JSON.stringify(health)).not.toMatch(/possible/);
    expect(JSON.stringify(detectClientToServerLeaks(formatterImport()))).not.toContain("possible");
  });
});

describe("an import of a file the app's build config sets a loader for", () => {
  it("is a possible leak with its own reason that still counts, whatever kind the file is", () => {
    const loader = formatterImport({ utils: { buildConfigSetsLoader: true } });
    expect(counted(loader)).toEqual(counted(formatterImport()));
    const health = scoreRepoHealth(loader);
    expect(health.metrics.likelyClientToServerLeaks).toBe(1);
    expect(health.issues[0]?.possibleBecause).toBe("build_loader");
    expect(health.summary).toContain(
      "1 possible client-to-server boundary leak in files the app's build config sets a loader for (not proven)",
    );
    expect(health.issues[0]?.summary).toBe(
      '"use client" file app/checker/client.tsx imports lib/checker/utils.ts, which is server code: it uses the server client Upstash Redis. The app\'s build config adds a loader rule for lib/checker/utils.ts. GitTopo reads the source and does not run the build or the loader, so it cannot confirm whether server code reaches the browser. Check what the loader returns for lib/checker/utils.ts.',
    );
    const both = formatterImport({ marked: true, utils: { buildConfigSetsLoader: true } });
    expect(detectClientToServerLeaks(both)[0]?.possibleBecause).toBe("build_loader");

    const route = map(
      [
        clientNode,
        fileNode("app/api/route.ts", {
          kind: "api_route",
          lane: "api",
          buildConfigSetsLoader: true,
        }),
      ],
      [link(CLIENT, "file:app/api/route.ts", "import", ["GET"])],
    );
    expect(detectClientToServerLeaks(route)[0]?.possibleBecause).toBe("build_loader");
    expect(scoreRepoHealth(route).issues[0]?.summary).toContain(
      "imports API route app/api/route.ts. The app's build config adds a loader rule",
    );
  });
});

describe("the words for an import of a file the build config sets a loader for", () => {
  it("keep what the source shows about the file: a server-only file, a table file and a likely query", () => {
    const serverOnly = map(
      [clientNode, fileNode("lib/search.js", { serverOnly: true, buildConfigSetsLoader: true })],
      [link(CLIENT, "file:lib/search.js", "import", ["import()"])],
    );
    expect(scoreRepoHealth(serverOnly).issues[0]?.summary).toBe(
      '"use client" file app/checker/client.tsx loads lib/search.js with a dynamic import(), which is server code: it can run only on the server (it imports "server-only" or a Node module that browser builds cannot provide). The app\'s build config adds a loader rule for lib/search.js. GitTopo reads the source and does not run the build or the loader, so it cannot confirm whether server code reaches the browser. Check what the loader returns for lib/search.js.',
    );
    const table: GraphNode = {
      id: "table:users",
      label: "users",
      kind: "db_table",
      lane: "data",
      filePath: "lib/schema.ts",
      exportedSymbols: [],
      buildConfigSetsLoader: true,
    };
    const queried = map(
      [
        clientNode,
        fileNode("lib/checker/utils.ts", { buildConfigSetsLoader: true }),
        table,
        redisNode,
      ],
      [
        link(CLIENT, UTILS, "import", ["format"]),
        link(UTILS, table.id, "db_query", ["users"], { confidence: "inferred" }),
        link(UTILS, "sdk:upstash-redis", "sdk_call", ["Redis"]),
      ],
    );
    const [queriedLeak] = detectClientToServerLeaks(queried);
    expect(queriedLeak?.queryNote).toBeTruthy();
    expect(queriedLeak?.possibleBecause).toBe("build_loader");
    expect(scoreRepoHealth(queried).issues[0]?.summary).toContain(
      `${queriedLeak?.queryNote} The app's build config adds a loader rule for lib/checker/utils.ts.`,
    );
    const tableImport = map([clientNode, table], [link(CLIENT, table.id, "import", ["users"])]);
    const [tableLeak] = detectClientToServerLeaks(tableImport);
    expect([tableLeak?.reason, tableLeak?.possibleBecause]).toEqual(["db_table", "build_loader"]);
    expect(scoreRepoHealth(tableImport).issues[0]?.summary).toContain(
      "Database tables can be used only from server code. The app's build config adds a loader rule for lib/schema.ts.",
    );
  });
});

describe("a leak that rests only on likely queries", () => {
  it("keeps its own reason and is not given a second one", () => {
    const table: GraphNode = {
      id: "table:users",
      label: "users",
      kind: "db_table",
      lane: "data",
      exportedSymbols: [],
    };
    const graph = map(
      [clientNode, fileNode("lib/checker/utils.ts", { buildConfigSetsLoader: true }), table],
      [
        link(CLIENT, UTILS, "import", ["format"], { namesReachNoServerCall: true }),
        link(UTILS, table.id, "db_query", ["users"], { confidence: "inferred" }),
      ],
    );
    const [leak] = detectClientToServerLeaks(graph);
    expect(leak?.likelyOnly).toBe(true);
    expect(leak?.possibleBecause).toBeUndefined();
    const health = scoreRepoHealth(graph);
    expect(health.metrics).toMatchObject({ clientToServerLeaks: 1, likelyClientToServerLeaks: 1 });
    expect(health.summary).not.toContain("client-to-server boundary leak whose");
    expect(health.summary).not.toContain("sets a loader for");
  });
});

describe("repair steps and the compact context", () => {
  it("ask to check a possible leak and say why it cannot be confirmed", () => {
    const [names] = generateFixPrompts(formatterImport({ marked: true }));
    expect(names?.title).toBe("Check a possible client-to-server leak in app/checker/client.tsx");
    expect(names?.prompt).toContain("GitTopo reads the source and does not run the build");
    expect(names?.prompt).not.toContain("is server code");
    expect(names?.prompt).toContain(
      "Move `latencyFormatter`, `regionFormatter` into a file without server code and import it from there, or keep the server code of `lib/checker/utils.ts` in a file that `app/checker/client.tsx` does not import.",
    );
    const [loader] = generateFixPrompts(
      formatterImport({ utils: { buildConfigSetsLoader: true } }),
    );
    expect(loader?.prompt).toContain(
      "Open the loader rule that the app's build config adds for `lib/checker/utils.ts`",
    );
    expect(loader?.prompt).toContain(
      "`lib/checker/utils.ts` is server code: it uses the server client Upstash Redis.\nThe app's build config adds a loader rule for lib/checker/utils.ts.",
    );
    const [routeLoader] = generateFixPrompts(
      map(
        [
          clientNode,
          fileNode("app/api/route.ts", {
            kind: "api_route",
            lane: "api",
            buildConfigSetsLoader: true,
          }),
          redisNode,
        ],
        [
          link(CLIENT, "file:app/api/route.ts", "import", ["GET"]),
          link("file:app/api/route.ts", "sdk:upstash-redis", "sdk_call", ["Redis"]),
        ],
      ),
    );
    expect(routeLoader?.prompt).toContain(
      "The app's build config adds a loader rule for app/api/route.ts.",
    );
    expect(routeLoader?.prompt).not.toContain("is server code");
    const [plain] = generateFixPrompts(formatterImport());
    expect(plain?.title).not.toContain("possible");

    const context = generateCompactAgentContext(formatterImport({ marked: true }));
    expect(context).toContain("- Client-to-server boundary findings:");
    expect(context).toContain(
      "(`latencyFormatter`, `regionFormatter`). Possible leak. lib/checker/utils.ts also holds code that uses the server client Upstash Redis",
    );
    expect(generateCompactAgentContext(formatterImport())).toContain(
      "- Active boundary leaks to fix:",
    );
  });
});

describe("the map format", () => {
  it("reads both marks as true or false and refuses any other value", () => {
    expect(formatterImport({ marked: true }).edges[0]?.namesReachNoServerCall).toBe(true);
    const good = formatterImport({ marked: true, utils: { buildConfigSetsLoader: true } });
    const badEdge = structuredClone(good) as unknown as { edges: Array<Record<string, unknown>> };
    for (const edge of badEdge.edges) edge.namesReachNoServerCall = "yes";
    expect(() => parseGraphIR(badEdge)).toThrow();
    const badNode = structuredClone(good) as unknown as { nodes: Array<Record<string, unknown>> };
    for (const node of badNode.nodes) node.buildConfigSetsLoader = 1;
    expect(() => parseGraphIR(badNode)).toThrow();
  });
});
