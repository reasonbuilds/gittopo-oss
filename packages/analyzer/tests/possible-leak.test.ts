import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type GraphIR, detectClientToServerLeaks, scoreRepoHealth } from "@gittopo/graph-ir";
import { afterEach, describe, expect, it } from "vitest";
import {
  ModuleResolver,
  analyzeRepository,
  extractModuleInfo,
  redactGraphIR,
} from "../src/index.js";
import { namesReachNoServerCall } from "../src/possible-leak.js";

type Files = Record<string, string | undefined>;

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

const R = 'import { Redis } from "@upstash/redis";\n';
const STORE = "export async function store(id: string) {\n  await Redis.fromEnv().set(id, 1);\n}\n";

/** A client file that takes fmt from lib/t.ts, which also holds a Redis call that fmt does not reach. */
const BASE: Files = {
  "package.json": JSON.stringify({
    name: "app",
    private: true,
    dependencies: { next: "16.0.0", "@upstash/redis": "1.41.0", zod: "4.0.0" },
  }),
  "next.config.mjs": "export default {};\n",
  "app/c/client.tsx":
    '"use client";\nimport { fmt } from "../../lib/t";\nexport function C() {\n  return <p>{fmt()}</p>;\n}\n',
  "lib/t.ts": `${R}export function fmt() {
  return "x";
}
${STORE}`,
};

/** lib/t.ts with extra code before the server call. */
const withT = (code: string): Files => ({ "lib/t.ts": R + code + STORE });

async function writeApp(files: Files): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-possible-leak-"));
  tempDirs.push(dir);
  for (const [rel, text] of Object.entries({ ...BASE, ...files })) {
    if (text === undefined) continue;
    await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await writeFile(path.join(dir, rel), text);
  }
  return dir;
}

async function analyze(files: Files) {
  const dir = await writeApp(files);
  return analyzeRepository({ rootDir: dir, owner: "acme", name: "app", commitSha: "0000000" });
}

/** "possible", "loader" or "plain" for the leak from the client file, or "none" when there is no leak. */
async function answer(files: Files, client = "app/c/client.tsx"): Promise<string> {
  const ir = await analyze(files);
  const leaks = detectClientToServerLeaks(ir).filter((leak) => leak.sourceRef === client);
  if (leaks.length === 0) return "none";
  return leaks
    .map((leak) =>
      leak.possibleBecause === "names_reach_no_server_call"
        ? "possible"
        : leak.possibleBecause === "build_loader"
          ? "loader"
          : "plain",
    )
    .join(",");
}

describe("an import whose names reach no server call", () => {
  it("is marked, counted and scored exactly like the plain leak", async () => {
    const ir = await analyze({});
    const edge = ir.edges.find((e) => e.id === "file:app/c/client.tsx->file:lib/t.ts:import");
    expect(edge?.namesReachNoServerCall).toBe(true);
    const plain = { ...ir, edges: ir.edges.map(({ namesReachNoServerCall: _, ...e }) => e) };
    const marked = scoreRepoHealth(ir);
    const unmarked = scoreRepoHealth(plain);
    expect(marked.score).toBe(unmarked.score);
    expect(marked.grade).toBe(unmarked.grade);
    expect(marked.metrics.clientToServerLeaks).toBe(1);
    expect(marked.issues.map((i) => [i.id, i.severity, i.pointsDeducted])).toEqual(
      unmarked.issues.map((i) => [i.id, i.severity, i.pointsDeducted]),
    );
    expect(await answer({})).toBe("possible");
  });

  it("gives the same answer, counts and score on a map with hidden names", async () => {
    const ir = await analyze({});
    const hidden = redactGraphIR(ir, "salt");
    const named = detectClientToServerLeaks(ir);
    const redacted = detectClientToServerLeaks(hidden);
    expect(redacted.map((l) => [l.possibleBecause, l.likelyOnly])).toEqual(
      named.map((l) => [l.possibleBecause, l.likelyOnly]),
    );
    expect(named.map((l) => l.possibleBecause)).toEqual(["names_reach_no_server_call"]);
    const a = scoreRepoHealth(ir);
    const b = scoreRepoHealth(hidden);
    expect([b.score, b.grade, b.metrics.clientToServerLeaks, b.issues.length]).toEqual([
      a.score,
      a.grade,
      a.metrics.clientToServerLeaks,
      a.issues.length,
    ]);
  });

  it.each([
    [true, false],
    [false, true],
  ])(
    "keeps the mark on hidden names only when both links merged into one hold it (%s, %s)",
    (first, second) => {
      const node = (id: string) => ({
        id,
        kind: "file",
        label: id,
        filePath: id.slice(5),
        exportedSymbols: [],
      });
      const edge = (marked: boolean): GraphIR["edges"][number] => ({
        id: "file:a.ts->file:b.ts:import",
        source: "file:a.ts",
        target: "file:b.ts",
        kind: "import",
        confidence: "deterministic",
        symbols: ["fmt"],
        ...(marked ? { namesReachNoServerCall: true } : {}),
      });
      const ir = {
        nodes: [node("file:a.ts"), node("file:b.ts")],
        edges: [edge(first), edge(second)],
        domains: [],
        stats: {},
      } as unknown as GraphIR;
      const hidden = redactGraphIR(ir, "salt");
      expect(hidden.edges).toHaveLength(1);
      expect(hidden.edges[0]?.namesReachNoServerCall).toBeUndefined();
      const both = redactGraphIR({ ...ir, edges: [edge(true), edge(true)] }, "salt");
      expect(both.edges[0]?.namesReachNoServerCall).toBe(true);
    },
  );

  it("writes no mark on any other link", async () => {
    const ir = await analyze({});
    expect(ir.edges.filter((e) => e.namesReachNoServerCall).map((e) => e.id)).toEqual([
      "file:app/c/client.tsx->file:lib/t.ts:import",
    ]);
    expect(ir.nodes.some((n) => n.buildConfigSetsLoader)).toBe(false);
  });

  it.each<[string, Files, string]>([
    [
      "an API route",
      {
        "app/c/client.tsx":
          '"use client";\nimport { fmt } from "../api/x/route";\nexport const C = () => fmt();\n',
        "app/api/x/route.ts": `${R}export function fmt() {
  return 1;
}
export async function GET() {
  await Redis.fromEnv().get("a");
  return Response.json({});
}
`,
        "lib/t.ts": undefined,
      },
      "app/api/x/route.ts",
    ],
    [
      "a file that can run only on the server because it loads a Node module",
      withT(
        'export async function read() {\n  return import("node:fs");\n}\nexport function fmt() {\n  return 1;\n}\n',
      ),
      "lib/t.ts",
    ],
    [
      "a file that queries a table",
      {
        "package.json": JSON.stringify({
          name: "app",
          private: true,
          dependencies: { next: "16.0.0", "@upstash/redis": "1.41.0", "@prisma/client": "6.0.0" },
        }),
        "schema.prisma": "model User {\n  id Int @id\n}\n",
        ...withT(
          'import { PrismaClient } from "@prisma/client";\nexport async function list() {\n  return new PrismaClient().user.findMany();\n}\nexport function fmt() {\n  return 1;\n}\n',
        ),
      },
      "lib/t.ts",
    ],
    [
      "a file the build config adds a loader rule for",
      {
        "app/c/client.tsx":
          '"use client";\nimport { search } from "../../mdx/search";\nexport const C = () => search();\n',
        "mdx/search.ts": `${R}export default function withSearch(config = {}) {
  return Object.assign({}, config, {
    webpack(c) {
      c.module.rules.push({ test: import.meta.filename, use: [{ loader: "x" }] });
      return c;
    },
  });
}
export function search() {
  return [];
}
${STORE}`,
        "next.config.mjs":
          'import withSearch from "./mdx/search";\nexport default withSearch({});\n',
        "lib/t.ts": undefined,
      },
      "mdx/search.ts",
    ],
  ])(
    "writes no mark on an import of %s, whose leak has other words",
    async (_title, files, target) => {
      const ir = await analyze(files);
      const edge = ir.edges.find((e) => e.id === `file:app/c/client.tsx->file:${target}:import`);
      expect(edge).toBeDefined();
      expect(edge?.namesReachNoServerCall).toBeUndefined();
      expect(await answer(files)).not.toBe("possible");
    },
  );

  it("shows nothing for a file that the client does not import", async () => {
    const files = ["app/c/client.tsx", "lib/t.ts", "lib/other.ts"];
    const dir = await writeApp({ "lib/other.ts": `${R}export const o = 1;\n${STORE}` });
    const moduleResolver = await ModuleResolver.create(dir, files, ["package.json"]);
    const readSource = (rel: string) =>
      readFile(path.join(dir, rel), "utf8").catch(() => undefined);
    const modules = new Map(
      await Promise.all(
        files.map(async (rel) => {
          const text = (await readSource(rel)) as string;
          return [
            rel,
            extractModuleInfo(rel, text, moduleResolver.typeScriptEmitOptions(rel)),
          ] as const;
        }),
      ),
    );
    const inputs = { modules, moduleResolver, readSource, packageJsonFiles: ["package.json"] };
    expect(await namesReachNoServerCall(inputs, "app/c/client.tsx", "lib/t.ts")).toBe(true);
    expect(await namesReachNoServerCall(inputs, "app/c/client.tsx", "lib/other.ts")).toBe(false);
  });

  it.each<[string, Files]>([
    [
      "zod schemas, data, Object and array methods and an empty Error class when the file loads",
      {
        "lib/regions.ts": [
          'export const FLY = ["ams", "iad"] as const;',
          'export const ALL = [...FLY, "sin"] as const satisfies readonly string[];',
          'export const dict: Record<string, { code: string; old: boolean }> = { ams: { code: "AMS", old: false }, "iad": { code: "IAD", old: true } };',
          "export const AVAILABLE = ALL.filter((r) => !dict[r]?.old);",
          "export const LABELS = ALL.map((r) => r.toUpperCase === undefined ? r : r);",
          "export const grouped = Object.entries(dict).reduce<Record<string, string[]>>(",
          "  (acc, [key, value]) => {",
          "    if (value.old) {",
          "      return acc;",
          "    }",
          "    const list = acc[value.code] ?? [];",
          "    Object.assign(acc, { [value.code]: [...list, key] });",
          "    return acc;",
          "  },",
          "  {},",
          ");",
          "export const KEYS = Object.keys(dict);",
          "export const VALUES = Object.values(dict);",
          "export function regionInfo(region: string) {",
          "  return region in dict ? dict[region] : { code: region, old: false };",
          "}",
          "",
        ].join("\n"),
        ...withT(
          [
            'import { z } from "zod";',
            'import { ALL, regionInfo } from "./regions";',
            'const URL_A = "https://a.example";',
            "const PLAIN = `plain`;",
            "const NEG = -1;",
            "export const timing = z.object({ a: z.number(), b: z.number().optional().nullable() });",
            'export const checker = z.object({ type: z.literal("http").prefault("http"), timing, h: z.record(z.string(), z.string()) });',
            "export const regional = checker.extend({ region: z.enum(ALL) }).array();",
            'export const either = checker.or(z.object({ message: z.string() }).extend({ state: z.literal("error") }));',
            "export class Unreachable extends Error {}",
            "export function fmt() {",
            '  return `${regionInfo("ams").code} ${new Intl.NumberFormat("en-US").format(NEG)}`;',
            "}",
            "export function urls() {",
            "  return [URL_A, PLAIN];",
            "}",
            "",
          ].join("\n"),
        ),
      },
    ],
    [
      "a function declared in the file and used when it loads",
      withT(
        "function pad() {\n  return 1;\n}\nexport const handlers = [pad];\nexport function fmt() {\n  return 1;\n}\n",
      ),
    ],
    [
      "a condition on a function or a package value when the file loads",
      withT(
        "const f = () => 1;\nexport const v = f ? 1 : Redis ? 2 : 3;\nexport const w = [1, 2].map((x) => {\n  if (f) {\n    return x;\n  }\n  return 0;\n});\nexport function fmt() {\n  return 1;\n}\n",
      ),
    ],
    [
      "a name passed on through re-export files",
      {
        "app/c/client.tsx":
          '"use client";\nimport { fmt } from "../../lib/a";\nexport const C = () => fmt();\n',
        "lib/a.ts": 'export { fmt } from "./b";\n',
        "lib/b.ts": 'export * from "./t";\nexport * from "./other";\n',
        "lib/other.ts": "export function other() {\n  return 1;\n}\n",
      },
    ],
    [
      "an import of the file only for what it does when it loads",
      {
        "app/c/client.tsx": '"use client";\nimport "../../lib/t";\nexport const C = () => null;\n',
      },
    ],
    [
      "a default export",
      {
        "app/c/client.tsx":
          '"use client";\nimport fmt from "../../lib/t";\nexport const C = () => fmt();\n',
        "lib/t.ts": `${R}export default function fmt() {
  return 1;
}
${STORE}`,
      },
    ],
    [
      "a default export of a constant",
      {
        "app/c/client.tsx":
          '"use client";\nimport fmt from "../../lib/t";\nexport const C = () => fmt;\n',
        "lib/t.ts": `${R}export default { size: 1, name: "x" };
${STORE}`,
      },
    ],
    [
      "names used only as types",
      {
        "app/c/client.tsx":
          '"use client";\nimport { fmt, type Shape, Other } from "../../lib/t";\nexport const C = (s: Shape, o: Other) => fmt();\n',
        ...withT(
          "export type Shape = { a: number };\nexport interface Other { b: string }\nexport function fmt() {\n  return 1;\n}\n",
        ),
      },
    ],
    [
      "a name reached through a helper in another file",
      {
        "lib/helper.ts":
          'export function pad(n: number) {\n  return String(n).padStart(2, "0");\n}\n',
        ...withT('import { pad } from "./helper";\nexport function fmt() {\n  return pad(1);\n}\n'),
      },
    ],
    [
      "another import of the client that loads the file too",
      {
        "app/c/client.tsx":
          '"use client";\nimport { fmt } from "../../lib/t";\nimport { Card } from "./card";\nexport const C = () => [fmt(), Card()];\n',
        "app/c/card.tsx": 'import { fmt } from "../../lib/t";\nexport const Card = () => fmt();\n',
      },
    ],
    [
      "a workspace package whose package.json exports the file by a pattern",
      {
        "app/c/client.tsx":
          '"use client";\nimport { fmt } from "@acme/kv/src/t";\nexport const C = () => fmt();\n',
        "package.json": JSON.stringify({
          name: "app",
          private: true,
          workspaces: ["packages/*"],
          dependencies: { "@acme/kv": "*" },
        }),
        "packages/kv/package.json": JSON.stringify({
          name: "@acme/kv",
          exports: { ".": "./src/index.ts", "./src/*": "./src/*.ts" },
          dependencies: { "@upstash/redis": "1.41.0" },
        }),
        "packages/kv/src/index.ts": "export const x = 1;\n",
        "packages/kv/src/t.ts": `${R}export function fmt() {
  return 1;
}
${STORE}`,
        "lib/t.ts": undefined,
      },
    ],
    [
      "a workspace package whose package.json names the file as main",
      {
        "app/c/client.tsx":
          '"use client";\nimport { fmt } from "@acme/kv";\nexport const C = () => fmt();\n',
        "package.json": JSON.stringify({ name: "app", private: true, workspaces: ["packages/*"] }),
        "packages/kv/package.json": JSON.stringify({
          name: "@acme/kv",
          main: "src/index.ts",
          dependencies: { "@upstash/redis": "1.41.0" },
        }),
        "packages/kv/src/index.ts": `${R}export function fmt() {
  return 1;
}
${STORE}`,
      },
    ],
    [
      "a tsconfig path set by the client file's own tsconfig.json",
      {
        "tsconfig.json": JSON.stringify({
          compilerOptions: { baseUrl: ".", paths: { "@/*": ["./*"] } },
        }),
        "app/c/client.tsx":
          '"use client";\nimport { fmt } from "@/lib/t";\nexport const C = () => fmt();\n',
      },
    ],
    [
      "a package that a package.json above the file depends on",
      {
        "package.json": JSON.stringify({
          name: "root",
          private: true,
          dependencies: { "@upstash/redis": "1.41.0" },
        }),
        "apps/web/package.json": JSON.stringify({ name: "web", dependencies: { next: "16.0.0" } }),
        "apps/web/next.config.mjs": "export default {};\n",
        "apps/web/app/c/client.tsx":
          '"use client";\nimport { fmt } from "../../lib/t";\nexport const C = () => fmt();\n',
        "apps/web/lib/t.ts": `${R}export function fmt() {
  return 1;
}
${STORE}`,
        "app/c/client.tsx": undefined,
        "lib/t.ts": undefined,
      },
    ],
    [
      "a subpath of a package the app depends on",
      {
        "lib/t.ts": `import { Redis } from "@upstash/redis/cloudflare";
export function fmt() {
  return 1;
}
${STORE}`,
      },
    ],
  ])("is a possible leak for %s", async (_title, files) => {
    const client = Object.keys(files).find(
      (f) => f.endsWith("client.tsx") && files[f] !== undefined,
    );
    expect(await answer(files, client ?? "app/c/client.tsx")).toBe("possible");
  });

  it.each([
    "Array",
    "Boolean",
    "Date",
    "Error",
    "Infinity",
    "Intl",
    "JSON",
    "Map",
    "Math",
    "NaN",
    "Number",
    "Object",
    "RegExp",
    "Set",
    "String",
    "undefined",
  ])("lets a reached name read the built-in %s", async (name) => {
    expect(await answer(withT(`export function fmt() {\n  return typeof ${name};\n}\n`))).toBe(
      "possible",
    );
  });

  it.each([
    "AbortController",
    "AbortSignal",
    "Blob",
    "Headers",
    "Promise",
    "Request",
    "Response",
    "Symbol",
    "TextDecoder",
    "TextEncoder",
    "URL",
    "URLSearchParams",
    "clearTimeout",
    "console",
    "document",
    "fetch",
    "navigator",
    "process",
    "setTimeout",
    "window",
  ])("lets code the client's names do not reach read %s, but not a reached name", async (name) => {
    const unreached = `export function fmt() {\n  return 1;\n}\nexport function other() {\n  return typeof ${name};\n}\n`;
    expect(await answer(withT(unreached))).toBe("possible");
    const reached = `export function fmt() {\n  return typeof ${name};\n}\n`;
    expect(await answer(withT(reached))).toBe("plain");
  });

  it.each(["assign", "entries", "keys", "values"])(
    "lets the file call Object.%s on data when it loads",
    async (method) => {
      const code = `const d = { a: 1 };\nexport const v = Object.${method}(d);\nexport function fmt() {\n  return 1;\n}\n`;
      expect(await answer(withT(code))).toBe("possible");
      const onCall = `import { make } from "./make";\nexport const v = Object.${method}(make);\nexport function fmt() {\n  return 1;\n}\n`;
      expect(
        await answer({
          ...withT(onCall),
          "lib/make.ts": "export function make() {\n  return 1;\n}\n",
        }),
      ).toBe("plain");
    },
  );

  it.each(["filter", "map", "reduce"])(
    "lets the file call %s on data when it loads, checking the function it passes",
    async (method) => {
      const ok = `const d = [1, 2];\nexport const v = d.${method}((a: number, b: number) => a + b, 0);\nexport function fmt() {\n  return 1;\n}\n`;
      expect(await answer(withT(ok))).toBe("possible");
      const runs = `const d = [1, 2];\nexport const v = d.${method}(() => Redis.fromEnv(), 0);\nexport function fmt() {\n  return 1;\n}\n`;
      expect(await answer(withT(runs))).toBe("plain");
    },
  );
});

describe("an import stays a plain leak", () => {
  const plain: Array<[string, Files]> = [
    // what the client takes
    [
      "the client imports the whole file as a namespace",
      {
        "app/c/client.tsx":
          '"use client";\nimport * as t from "../../lib/t";\nexport const C = () => t.fmt();\n',
      },
    ],
    [
      "the client passes the file on with a re-export",
      {
        "app/c/client.tsx":
          '"use client";\nimport { fmt } from "../../lib/t";\nexport { store } from "../../lib/t";\nexport const C = () => fmt();\n',
      },
    ],
    [
      "the client passes every name of the file on with export *",
      {
        "app/c/client.tsx":
          '"use client";\nimport { fmt } from "../../lib/t";\nexport * from "../../lib/t";\nexport const C = () => fmt();\n',
      },
    ],
    [
      "another import of the client reaches the server call through a second file",
      {
        "app/c/client.tsx":
          '"use client";\nimport { fmt } from "../../lib/t";\nimport { other } from "../../lib/o";\nexport const C = () => [fmt(), other()];\n',
        "lib/o.ts": 'import { store } from "./t";\nexport const other = () => store("x");\n',
      },
    ],
    [
      "the client also loads the file with import()",
      {
        "app/c/client.tsx":
          '"use client";\nimport { fmt } from "../../lib/t";\nexport const C = () => [fmt(), import("../../lib/t")];\n',
      },
    ],
    [
      "the client also loads the file with require()",
      {
        "app/c/client.tsx":
          '"use client";\nimport { fmt } from "../../lib/t";\nexport const C = () => [fmt(), require("../../lib/t")];\n',
      },
    ],
    // names
    [
      "a name passed on from the server package",
      {
        "app/c/client.tsx":
          '"use client";\nimport { Redis, fmt } from "../../lib/t";\nexport const C = () => [fmt(), Redis];\n',
        ...withT("export { Redis };\nexport function fmt() {\n  return 1;\n}\n"),
      },
    ],
    [
      "a name that holds the server class",
      {
        "app/c/client.tsx":
          '"use client";\nimport { Kv } from "../../lib/t";\nexport const C = () => Kv;\n',
        ...withT("export const Kv = Redis;\n"),
      },
    ],
    [
      "a name that reaches the server call",
      withT('export function fmt() {\n  return store("a");\n}\n'),
    ],
    [
      "a name that reaches any package",
      {
        ...withT('import { clsx } from "clsx";\nexport function fmt() {\n  return clsx("a");\n}\n'),
        "package.json": JSON.stringify({
          name: "app",
          dependencies: { "@upstash/redis": "1", clsx: "2" },
        }),
      },
    ],
    [
      "a name that reaches a whole local namespace",
      {
        ...withT('import * as h from "./helper";\nexport function fmt() {\n  return h.pad;\n}\n'),
        "lib/helper.ts": "export const pad = 1;\n",
      },
    ],
    [
      "a name that reaches a server call in another file",
      {
        ...withT('import { save } from "./save";\nexport function fmt() {\n  return save;\n}\n'),
        "lib/save.ts": `${R}export function save() {
  return Redis.fromEnv();
}
`,
      },
    ],
    ["a name that reads globalThis", withT("export function fmt() {\n  return globalThis;\n}\n")],
    [
      "a name found through two star re-exports",
      {
        "app/c/client.tsx":
          '"use client";\nimport { fmt } from "../../lib";\nexport const C = () => fmt();\n',
        "lib/index.ts": 'export * from "./t";\nexport * from "./u";\n',
        "lib/u.ts": "export function fmt() {\n  return 2;\n}\n",
      },
    ],
    [
      "a name that may come from a package star re-export",
      {
        "app/c/client.tsx":
          '"use client";\nimport { fmt } from "../../lib";\nexport const C = () => fmt();\n',
        "lib/index.ts": 'export * from "./t";\nexport * from "@upstash/redis";\n',
      },
    ],
    [
      "a name taken from a namespace re-export",
      {
        "app/c/client.tsx":
          '"use client";\nimport { ns } from "../../lib";\nexport const C = () => ns;\n',
        "lib/index.ts": 'export * as ns from "./t";\n',
      },
    ],
    [
      "a name that the file imports and declares again",
      {
        "app/c/client.tsx":
          '"use client";\nimport { g } from "../../lib/t";\nexport const C = () => g();\n',
        ...withT(
          'import { fmt } from "./helper";\nfunction fmt() {\n  return 1;\n}\nexport function g() {\n  return fmt();\n}\n',
        ),
        "lib/helper.ts": "export const fmt = 1;\n",
      },
    ],
    [
      "a name that the file imports twice",
      {
        "app/c/client.tsx":
          '"use client";\nimport { g } from "../../lib/t";\nexport const C = () => g();\n',
        ...withT(
          'import { pad as fmt } from "./helper";\nimport { pad as fmt } from "./other";\nexport function g() {\n  return fmt;\n}\n',
        ),
        "lib/helper.ts": "export const pad = 1;\n",
        "lib/other.ts": "export const pad = 2;\n",
      },
    ],
    [
      "a name passed on in a loop of re-exports",
      {
        "app/c/client.tsx":
          '"use client";\nimport { fmt, g } from "../../lib/t";\nexport const C = () => [fmt, g()];\n',
        ...withT('export { fmt } from "./a";\nexport function g() {\n  return 1;\n}\n'),
        "lib/a.ts": 'export { fmt } from "./b";\n',
        "lib/b.ts": 'export { fmt } from "./a";\n',
      },
    ],
    [
      "a default import through a star re-export",
      {
        "app/c/client.tsx":
          '"use client";\nimport fmt from "../../lib/t";\nexport const C = () => fmt();\n',
        ...withT('export * from "./u";\n'),
        "lib/u.ts": "export default function fmt() {\n  return 1;\n}\n",
      },
    ],
    [
      "a name that passes on a built-in",
      {
        "app/c/client.tsx":
          '"use client";\nimport { fmt } from "../../lib/t";\nexport const C = () => fmt;\n',
        "lib/t.ts": `${R}export { Date as fmt };\n${STORE}`,
      },
    ],
    // what loads with the import
    [
      "a side-effect import in a loaded file",
      {
        ...withT('import "./setup";\nexport function fmt() {\n  return 1;\n}\n'),
        "lib/setup.ts": "export {};\n",
      },
    ],
    [
      "a loaded file the scan does not read",
      {
        ...withT(
          'import { x } from "../vendor/kv";\nexport function fmt() {\n  return 1;\n}\nexport const y = x;\n',
        ),
        "vendor/kv.ts": "export const x = 1;\n",
      },
    ],
    [
      "a loaded file listed in .gitignore",
      {
        ...withT(
          'import { x } from "./kv";\nexport function fmt() {\n  return 1;\n}\nexport const y = x;\n',
        ),
        "lib/kv.ts": "export const x = 1;\n",
        ".gitignore": "lib/kv.ts\n",
      },
    ],
    [
      "a loaded file missing from the checkout",
      withT(
        'import { x } from "./generated/kv";\nexport function fmt() {\n  return 1;\n}\nexport const y = x;\n',
      ),
    ],
    [
      "a loaded file that does not parse",
      {
        ...withT(
          'import { x } from "./bad";\nexport function fmt() {\n  return 1;\n}\nexport const y = x;\n',
        ),
        "lib/bad.ts": "export const x = ;\n",
      },
    ],
    [
      "an import() in code the names do not reach",
      withT(
        'export function fmt() {\n  return 1;\n}\nexport const later = () => import("./db");\n',
      ),
    ],
    [
      "import.meta in code the names do not reach",
      withT(
        "export function fmt() {\n  return 1;\n}\nexport function u() {\n  return import.meta.url;\n}\n",
      ),
    ],
    [
      "require in code the names do not reach",
      withT(
        'export function fmt() {\n  return 1;\n}\nexport function u() {\n  return require("./db");\n}\n',
      ),
    ],
    [
      "a statement run when the file loads",
      withT(
        "function init() {\n  return 1;\n}\ninit();\nexport function fmt() {\n  return 1;\n}\n",
      ),
    ],
    ["an enum", withT("export enum Kind { A, B }\nexport function fmt() {\n  return 1;\n}\n")],
    [
      "a namespace",
      withT(
        "export namespace N { export const a = 1; }\nexport function fmt() {\n  return 1;\n}\n",
      ),
    ],
    [
      "a destructured constant",
      withT("const { a } = { a: 1 };\nexport function fmt() {\n  return a;\n}\n"),
    ],
    [
      "a class with a plain static field",
      withT(
        'export class Store {\n  static prefix = "k";\n  async save(id: string) {\n    await Redis.fromEnv().set(Store.prefix + id, 1);\n  }\n}\nexport function fmt() {\n  return 1;\n}\n',
      ),
    ],
    [
      "a class with a method",
      withT(
        "export class Box {\n  get() {\n    return 1;\n  }\n}\nexport function fmt() {\n  return 1;\n}\n",
      ),
    ],
    [
      "a class with a decorator",
      withT(
        "function d(x: unknown) {\n  return x;\n}\n@d\nexport class Box extends Error {}\nexport function fmt() {\n  return 1;\n}\n",
      ),
    ],
    [
      "a class that extends a call",
      withT(
        "function base() {\n  return Error;\n}\nexport class Box extends base() {}\nexport function fmt() {\n  return 1;\n}\n",
      ),
    ],
    [
      "a class that extends a local class",
      withT(
        "class A extends Error {}\nexport class Box extends A {}\nexport function fmt() {\n  return 1;\n}\n",
      ),
    ],
    [
      "a computed key that runs a call",
      withT(
        'function k() {\n  return "a";\n}\nexport const o = { [k()]: 1 };\nexport function fmt() {\n  return 1;\n}\n',
      ),
    ],
    [
      "a template with parts",
      withT('const a = "x";\nexport const t = `${a}`;\nexport function fmt() {\n  return 1;\n}\n'),
    ],
    [
      "new when the file loads",
      withT(
        'export const r = new Redis({ url: "u", token: "t" });\nexport function fmt() {\n  return 1;\n}\n',
      ),
    ],
    [
      "a call into a package when the file loads",
      withT("export const r = Redis.fromEnv();\nexport function fmt() {\n  return 1;\n}\n"),
    ],
    [
      "a call to a local function when the file loads",
      withT(
        "function make() {\n  return 1;\n}\nexport const r = make();\nexport function fmt() {\n  return 1;\n}\n",
      ),
    ],
    [
      "a zod call that takes a function",
      withT(
        'import { z } from "zod";\nexport const s = z.string().refine(() => true);\nexport function fmt() {\n  return 1;\n}\n',
      ),
    ],
    [
      "a call into another zod entry",
      withT(
        'import { z } from "zod/v4";\nexport const s = z.string();\nexport function fmt() {\n  return 1;\n}\n',
      ),
    ],
    [
      "a getter",
      withT(
        "export const o = {\n  get a() {\n    return 1;\n  },\n};\nexport function fmt() {\n  return 1;\n}\n",
      ),
    ],
    [
      "an object spread",
      withT(
        "const a = { x: 1 };\nexport const o = { ...a };\nexport function fmt() {\n  return 1;\n}\n",
      ),
    ],
    [
      "a spread of something other than data",
      withT("export const o = [...Redis.name];\nexport function fmt() {\n  return 1;\n}\n"),
    ],
    [
      "a member read on a package value",
      withT("export const n = Redis.name;\nexport function fmt() {\n  return 1;\n}\n"),
    ],
    [
      "instanceof",
      withT(
        "const a = {};\nexport const n = a instanceof Object;\nexport function fmt() {\n  return 1;\n}\n",
      ),
    ],
    ["typeof", withT("export const n = typeof Redis;\nexport function fmt() {\n  return 1;\n}\n")],
    ["await", withT("export const n = await 1;\nexport function fmt() {\n  return 1;\n}\n")],
    [
      "an async function run when the file loads",
      withT(
        "const d = [1];\nexport const v = d.map(async (a) => a);\nexport function fmt() {\n  return 1;\n}\n",
      ),
    ],
    [
      "var in a function run when the file loads",
      withT(
        "const d = [1];\nexport const v = d.map((a) => {\n  var b = a;\n  return b;\n});\nexport function fmt() {\n  return 1;\n}\n",
      ),
    ],
    [
      "a constant read before it is set",
      withT("export const a = b;\nconst b = 1;\nexport function fmt() {\n  return 1;\n}\n"),
    ],
    [
      "two loaded files that import each other",
      {
        ...withT(
          'import { x } from "./x";\nexport const y = x;\nexport function fmt() {\n  return 1;\n}\n',
        ),
        "lib/x.ts": 'import { z } from "./z";\nexport const x = z;\n',
        "lib/z.ts": 'import { x } from "./x";\nexport const z = 1;\nexport const w = x;\n',
      },
    ],
    // which file a module name loads
    [
      "a package no package.json depends on",
      {
        ...withT(
          'import { v } from "other-pkg";\nexport const y = v;\nexport function fmt() {\n  return 1;\n}\n',
        ),
      },
    ],
    [
      "a workspace package whose exports mix subpaths and conditions",
      {
        "app/c/client.tsx":
          '"use client";\nimport { fmt } from "@acme/kv/src/t";\nexport const C = () => fmt();\n',
        "package.json": JSON.stringify({
          name: "app",
          private: true,
          workspaces: ["packages/*"],
          dependencies: { "@acme/kv": "*" },
        }),
        "packages/kv/package.json": JSON.stringify({
          name: "@acme/kv",
          exports: { ".": "./src/index.ts", "./src/*": "./src/*.ts", default: "./src/other.ts" },
          dependencies: { "@upstash/redis": "1.41.0" },
        }),
        "packages/kv/src/index.ts": "export const x = 1;\n",
        "packages/kv/src/t.ts": `${R}export function fmt() {\n  return 1;\n}\n${STORE}`,
        "lib/t.ts": undefined,
      },
    ],
    [
      "an array that spreads a package value when the file loads",
      {
        ...withT(
          'import { items } from "some-dep";\nexport const all = [...items];\nexport function fmt() {\n  return 1;\n}\n',
        ),
        "package.json": JSON.stringify({
          name: "app",
          dependencies: { "@upstash/redis": "1", "some-dep": "1" },
        }),
      },
    ],
    [
      "an object key computed from a package value when the file loads",
      {
        ...withT(
          'import { KEY } from "some-dep";\nexport const o = { [KEY]: 1 };\nexport function fmt() {\n  return 1;\n}\n',
        ),
        "package.json": JSON.stringify({
          name: "app",
          dependencies: { "@upstash/redis": "1", "some-dep": "1" },
        }),
      },
    ],
    [
      "a destructuring key computed from a package value in a function run when the file loads",
      {
        ...withT(
          'import { KEY } from "some-dep";\nconst LIST = [{ a: 1 }];\nexport const out = LIST.map(({ [KEY]: v }) => v);\nexport function fmt() {\n  return 1;\n}\n',
        ),
        "package.json": JSON.stringify({
          name: "app",
          dependencies: { "@upstash/redis": "1", "some-dep": "1" },
        }),
      },
    ],
    [
      "a property of a package value read when the file loads",
      {
        ...withT(
          'import { cfg } from "some-dep";\nexport const v = cfg.url;\nexport function fmt() {\n  return 1;\n}\n',
        ),
        "package.json": JSON.stringify({
          name: "app",
          dependencies: { "@upstash/redis": "1", "some-dep": "1" },
        }),
      },
    ],
    [
      "a package function passed to an array method when the file loads",
      {
        ...withT(
          'import { conv } from "some-dep";\nconst LIST = [1];\nexport const out = LIST.map(conv);\nexport function fmt() {\n  return 1;\n}\n',
        ),
        "package.json": JSON.stringify({
          name: "app",
          dependencies: { "@upstash/redis": "1", "some-dep": "1" },
        }),
      },
    ],
    [
      "a callback that returns a package value when the file loads",
      {
        ...withT(
          'import { conv } from "some-dep";\nconst LIST = [1];\nconst f = LIST.reduce(() => conv, null);\nexport const out = LIST.filter(f);\nexport function fmt() {\n  return 1;\n}\n',
        ),
        "package.json": JSON.stringify({
          name: "app",
          dependencies: { "@upstash/redis": "1", "some-dep": "1" },
        }),
      },
    ],
    [
      "a callback default that holds a package value when the file loads",
      {
        ...withT(
          'import { conv } from "some-dep";\nconst LIST = [undefined];\nconst fns = LIST.map((x = conv) => x);\nexport const out = LIST.filter(fns[0]);\nexport function fmt() {\n  return 1;\n}\n',
        ),
        "package.json": JSON.stringify({
          name: "app",
          dependencies: { "@upstash/redis": "1", "some-dep": "1" },
        }),
      },
    ],
    [
      "a spread argument in a call when the file loads",
      {
        ...withT(
          'import { parts } from "some-dep";\nexport const merged = Object.assign({}, ...parts);\nexport function fmt() {\n  return 1;\n}\n',
        ),
        "package.json": JSON.stringify({
          name: "app",
          dependencies: { "@upstash/redis": "1", "some-dep": "1" },
        }),
      },
    ],
    [
      "a callback constant that holds a package value when the file loads",
      {
        ...withT(
          'import { conv } from "some-dep";\nconst LIST = [1];\nexport const out = LIST.map(() => {\n  const f = conv;\n  return LIST.filter(f);\n});\nexport function fmt() {\n  return 1;\n}\n',
        ),
        "package.json": JSON.stringify({
          name: "app",
          dependencies: { "@upstash/redis": "1", "some-dep": "1" },
        }),
      },
    ],
    [
      "a callback that returns a package value from a block when the file loads",
      {
        ...withT(
          'import { conv } from "some-dep";\nconst LIST = [1];\nconst fns = LIST.map(() => {\n  return conv;\n});\nexport const out = LIST.filter(fns[0]);\nexport function fmt() {\n  return 1;\n}\n',
        ),
        "package.json": JSON.stringify({
          name: "app",
          dependencies: { "@upstash/redis": "1", "some-dep": "1" },
        }),
      },
    ],
    [
      "a callback condition that calls a package when the file loads",
      {
        ...withT(
          'import { conv } from "some-dep";\nconst LIST = [1];\nexport const out = LIST.map(() => {\n  if (conv()) {\n    return 1;\n  }\n  return 2;\n});\nexport function fmt() {\n  return 1;\n}\n',
        ),
        "package.json": JSON.stringify({
          name: "app",
          dependencies: { "@upstash/redis": "1", "some-dep": "1" },
        }),
      },
    ],
    [
      "a callback loop when the file loads",
      {
        ...withT(
          'import { conv } from "some-dep";\nconst LIST = [1];\nexport const out = LIST.map(() => {\n  for (const k of LIST) conv(k);\n  return 1;\n});\nexport function fmt() {\n  return 1;\n}\n',
        ),
        "package.json": JSON.stringify({
          name: "app",
          dependencies: { "@upstash/redis": "1", "some-dep": "1" },
        }),
      },
    ],
    [
      "a client file that passes the names on with a re-export",
      {
        "app/c/client.tsx":
          '"use client";\nimport { fmt as f } from "../../lib/t";\nexport { fmt } from "../../lib/t";\nexport const C = () => f();\n',
      },
    ],
    [
      "a client file that imports the whole file as a namespace",
      {
        "app/c/client.tsx":
          '"use client";\nimport * as T from "../../lib/t";\nexport const C = () => T.fmt();\n',
      },
    ],
    [
      "a unary operator outside the closed list when the file loads",
      {
        ...withT(
          "const D = { a: 1 };\nexport const gone = delete D.a;\nexport function fmt() {\n  return 1;\n}\n",
        ),
      },
    ],
    [
      "a unary operator on a package value when the file loads",
      {
        ...withT(
          'import { conv } from "some-dep";\nexport const n = -conv;\nexport function fmt() {\n  return 1;\n}\n',
        ),
        "package.json": JSON.stringify({
          name: "app",
          dependencies: { "@upstash/redis": "1", "some-dep": "1" },
        }),
      },
    ],
    [
      "a binary operator on a package value when the file loads",
      {
        ...withT(
          'import { conv } from "some-dep";\nexport const s = conv + 1;\nexport function fmt() {\n  return 1;\n}\n',
        ),
        "package.json": JSON.stringify({
          name: "app",
          dependencies: { "@upstash/redis": "1", "some-dep": "1" },
        }),
      },
    ],
    [
      "a workspace package whose exports give the name two patterns",
      {
        "app/c/client.tsx":
          '"use client";\nimport { fmt } from "@acme/kv/src/t";\nexport const C = () => fmt();\n',
        "package.json": JSON.stringify({
          name: "app",
          private: true,
          workspaces: ["packages/*"],
          dependencies: { "@acme/kv": "*" },
        }),
        "packages/kv/package.json": JSON.stringify({
          name: "@acme/kv",
          exports: { "./src/*": "./lib/*.ts", "./src/t*": "./src/t*.ts" },
          dependencies: { "@upstash/redis": "1.41.0" },
        }),
        "packages/kv/lib/t.ts": "export const x = 1;\n",
        "packages/kv/src/t.ts": `${R}export function fmt() {\n  return 1;\n}\n${STORE}`,
        "lib/t.ts": undefined,
      },
    ],
    [
      "a Node built-in module that a package.json also names",
      {
        ...withT(
          'import { EventEmitter } from "events";\nexport const y = EventEmitter;\nexport function fmt() {\n  return 1;\n}\n',
        ),
        "package.json": JSON.stringify({
          name: "app",
          dependencies: { "@upstash/redis": "1", events: "3" },
        }),
      },
    ],
    [
      "a tsconfig path to a file the scan does not read, named like a package the app depends on",
      {
        "tsconfig.json": JSON.stringify({
          compilerOptions: { baseUrl: ".", paths: { kv: ["./vendor/kv.ts"] } },
        }),
        "vendor/kv.ts": "export const v = 1;\n",
        "package.json": JSON.stringify({
          name: "app",
          dependencies: { "@upstash/redis": "1", kv: "1" },
        }),
        ...withT(
          'import { v } from "kv";\nexport const y = v;\nexport function fmt() {\n  return 1;\n}\n',
        ),
      },
    ],
    [
      "a key read when the file loads that is an object with its own toString",
      withT(
        'const KEY = {\n  toString() {\n    Redis.fromEnv();\n    return "a";\n  },\n};\nconst TABLE = { a: 1 };\nexport const v = TABLE[KEY];\nexport function fmt() {\n  return 1;\n}\n',
      ),
    ],
    [
      "a condition that calls the server client when the file loads",
      withT("export const v = Redis.fromEnv() ? 1 : 2;\nexport function fmt() {\n  return 1;\n}\n"),
    ],
    [
      "an if statement that calls the server client when the file loads",
      withT(
        "export const v = [1].map((x) => {\n  if (Redis.fromEnv()) {\n    return x;\n  }\n  return 0;\n});\nexport function fmt() {\n  return 1;\n}\n",
      ),
    ],
    [
      "a Node built-in module",
      withT(
        'import { join } from "node:path";\nexport const y = join;\nexport function fmt() {\n  return 1;\n}\n',
      ),
    ],
    [
      "a module name that a Next.js config names",
      {
        "next.config.mjs":
          'export default { turbopack: { resolveAlias: { "@upstash/redis": "./lib/fake.ts" } } };\n',
      },
    ],
    [
      "a module name that a Next.js config pattern matches",
      {
        "next.config.mjs":
          "export default { webpack(c) { c.plugins.push([/upstash/]); return c; } };\n",
      },
    ],
    ["a Next.js config that does not parse", { "next.config.mjs": "export default { ;\n" }],
    [
      "a tsconfig path set by another tsconfig.json",
      {
        "lib/tsconfig.json": JSON.stringify({
          compilerOptions: { baseUrl: ".", paths: { "#h": ["./helper.ts"] } },
        }),
        "lib/helper.ts": "export const h = 1;\n",
        ...withT(
          'import { h } from "#h";\nexport const y = h;\nexport function fmt() {\n  return 1;\n}\n',
        ),
      },
    ],
  ];
  it.each(plain)("when %s", async (_title, files) => {
    expect(await answer(files)).toBe("plain");
  });

  const workspace = (pkg: Record<string, unknown>, extra: Files = {}): Files => ({
    "app/c/client.tsx":
      '"use client";\nimport { fmt } from "@acme/kv";\nexport const C = () => fmt();\n',
    "package.json": JSON.stringify({ name: "app", private: true, workspaces: ["packages/*"] }),
    "packages/kv/package.json": JSON.stringify({
      name: "@acme/kv",
      dependencies: { "@upstash/redis": "1" },
      ...pkg,
    }),
    "packages/kv/src/index.ts": `${R}export function fmt() {
  return 1;
}
${STORE}`,
    ...extra,
  });
  it.each<[string, Files]>([
    [
      "its exports name another file",
      workspace(
        { exports: { ".": "./src/entry.ts" } },
        { "packages/kv/src/entry.ts": 'export * from "./index";\n' },
      ),
    ],
    ["its exports use conditions", workspace({ exports: { ".": { import: "./src/index.ts" } } })],
    ["it has a browser field", workspace({ main: "src/index.ts", browser: "./src/browser.ts" })],
    [
      "more than one file fits its main",
      workspace({ main: "src/index" }, { "packages/kv/src/index.js": "export {};\n" }),
    ],
  ])("when the workspace package of the import says %s", async (_title, files) => {
    expect(await answer(files)).toBe("plain");
  });

  it("when the imported file is marked server-only", async () => {
    expect(
      await answer(withT('import "server-only";\nexport function fmt() {\n  return 1;\n}\n')),
    ).toBe("plain");
  });
});

describe("a file that the app's Next.js config sets a webpack loader for", () => {
  const search = (
    rule: string,
    head = 'import * as url from "node:url";\nconst __filename = url.fileURLToPath(import.meta.url);\n',
  ) =>
    `${head}export default function withSearch(config = {}) {\n  return Object.assign({}, config, {\n    webpack(c) {\n      ${rule}\n      return c;\n    },\n  });\n}\nexport function search() {\n  return [];\n}\n`;
  const app = (
    searchFile: string,
    config = 'import withSearch from "./mdx/search.js";\nexport default withSearch({});\n',
  ): Files => ({
    "app/c/client.tsx":
      '"use client";\nimport { search } from "../../mdx/search.js";\nexport const C = () => search();\n',
    "mdx/search.js": `import { Redis } from "@upstash/redis";
${searchFile}export async function save() {
  return Redis.fromEnv();
}
`,
    "next.config.mjs": config,
    "lib/t.ts": undefined,
  });
  const RULE = 'c.module.rules.push({ test: __filename, use: [{ loader: "x" }] });';

  it.each<[string, Files]>([
    ["a rule whose test is the file's own path", app(search(RULE))],
    [
      "a rule written across lines",
      app(search("c.module.rules\n        .push({ test: __filename, use: [] });")),
    ],
    [
      "a rule that tests import.meta.filename",
      app(search('c.module.rules.push({ test: import.meta.filename, loader: "x" });', "")),
    ],
    ["Node's own __filename", app(search(RULE, ""))],
  ])("is a possible leak for %s", async (_title, files) => {
    const ir = await analyze(files);
    expect(ir.nodes.find((n) => n.filePath === "mdx/search.js")?.buildConfigSetsLoader).toBe(true);
    expect(await answer(files)).toBe("loader");
  });

  it.each<[string, Files]>([
    [
      "the config imports it but does not call it",
      app(search(RULE), 'import withSearch from "./mdx/search.js";\nexport default {};\n'),
    ],
    [
      "the rule tests another path",
      app(search("c.module.rules.push({ test: /\\.mdx$/, use: [] });")),
    ],
    ["__filename holds another path", app(search(RULE, 'const __filename = "/x.js";\n'))],
    ["the rule names no loader", app(search("c.module.rules.push({ test: __filename });"))],
  ])("gets no loader reason when %s", async (_title, files) => {
    const ir = await analyze(files);
    expect(ir.nodes.some((n) => n.buildConfigSetsLoader)).toBe(false);
    expect(await answer(files)).not.toBe("loader");
  });
});
