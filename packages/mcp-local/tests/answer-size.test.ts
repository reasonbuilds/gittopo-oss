import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { analyzeRepository } from "@gittopo/analyzer";
import type { GraphIR } from "@gittopo/graph-ir";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MAX_TOOL_OUTPUT_BYTES,
  type ShortenedList,
  checkBoundaryHealth,
  createLocalMcpServer,
  getArchitectureOverview,
  getBlastRadius,
  getPrArchitectureDiff,
  serializeCompactToolOutput,
  tracePath,
} from "../src/index.js";

const bytesOf = (text: string) => Buffer.byteLength(text, "utf8");

type Page = { list: string; offset: number };
type Sent = Record<string, unknown> & { shortened?: { lists: ShortenedList[] } };

function listAt(answer: unknown, pointer: string): unknown[] {
  let value = answer;
  for (const part of pointer.slice(1).split("/")) {
    const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
    value = (value as Record<string, unknown>)[key];
  }
  return value as unknown[];
}

/**
 * Asks for the first answer, then for the rest of every shortened list, page by page, as the
 * answers say, and puts the entries back in place. Checks each text it receives on the way.
 */
async function receiveWhole(send: (page?: Page) => Promise<string>) {
  const texts: string[] = [];
  const receive = async (page?: Page) => {
    const text = await send(page);
    texts.push(text);
    return JSON.parse(text) as Sent;
  };
  const { shortened, ...whole } = await receive();
  const queue = [...(shortened?.lists ?? [])];
  while (queue.length > 0) {
    const open = queue.shift() as ShortenedList;
    const list = listAt(whole, open.list);
    expect(list).toHaveLength(open.next.offset);
    let next: Page | undefined = open.next;
    while (next) {
      const page = await receive(next);
      expect(page).toMatchObject({ list: open.list, offset: next.offset, total: open.total });
      const entries = page.entries as unknown[];
      expect(entries.length).toBeGreaterThan(0);
      list.push(...entries);
      const lists = page.shortened?.lists ?? [];
      next = lists.find((l) => l.list === open.list)?.next;
      queue.push(...lists.filter((l) => l.list !== open.list));
    }
    expect(list).toHaveLength(open.total);
  }
  return { whole, texts };
}

const NAMES = ['"quoted" folder', "back\\slash", "accents-é-日本", "plain"];

describe("answers within the output budget", () => {
  let dir: string;
  let ir: GraphIR;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-mcp-budget-"));
    await mkdir(path.join(dir, "lib"), { recursive: true });
    await writeFile(path.join(dir, "lib/db.ts"), "export const db = { query: () => 1 };\n");
    const tables = Array.from({ length: 60 }, (_, i) => `CREATE TABLE "table_${i}" (id int);`);
    await writeFile(path.join(dir, "schema.sql"), `${tables.join("\n")}\n`);
    for (const name of NAMES) {
      await mkdir(path.join(dir, name), { recursive: true });
      for (let i = 0; i < 150; i += 1) {
        const next = (i + 1) % 150;
        const other = NAMES[(NAMES.indexOf(name) + 1) % NAMES.length];
        await writeFile(
          path.join(dir, name, `file "${i}" é.ts`),
          [
            `import { v${next} } from "./file \\"${next}\\" é";`,
            `import { db } from "../lib/db";`,
            i % 10 === 0 ? `import { v0 as o } from "../${other}/file \\"0\\" é";` : "",
            `export const v${i} = () => [v${next}, db.query(), ${i % 10 === 0 ? "o" : "0"}];`,
          ].join("\n"),
        );
      }
    }
    ir = await analyzeRepository({
      rootDir: dir,
      owner: "acme",
      name: "budget",
      commitSha: "0000000",
    });
  });

  afterAll(() => rm(dir, { recursive: true, force: true }));

  it("sends every answer of a large map with escaped names as valid JSON within the budget, and the rest on request", async () => {
    const server = createLocalMcpServer({ ir });
    const client = new Client({ name: "test-client", version: "0.1.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const file = (name: string, i: number) => `${name}/file "${i}" é.ts`;
    const ctx = { ir };
    const calls: Array<[string, Record<string, unknown>, () => object]> = [
      ["get_architecture_overview", {}, () => getArchitectureOverview(ctx)],
      [
        "get_architecture_overview",
        { domain: "no-such-area" },
        () => getArchitectureOverview(ctx, { domain: "no-such-area" }),
      ],
      ...ir.domains.map((d): [string, Record<string, unknown>, () => object] => [
        "get_architecture_overview",
        { domain: d.id },
        () => getArchitectureOverview(ctx, { domain: d.id }),
      ]),
      [
        "get_blast_radius",
        { targets: ["lib/db.ts"] },
        () => getBlastRadius(ctx, { targets: ["lib/db.ts"] }),
      ],
      [
        "trace_path",
        { from: file(NAMES[0] as string, 1), to: file(NAMES[0] as string, 0) },
        () =>
          tracePath(ctx, { from: file(NAMES[0] as string, 1), to: file(NAMES[0] as string, 0) }),
      ],
      [
        "get_pr_architecture_diff",
        { changed_files: [file(NAMES[1] as string, 3), "lib/db.ts"] },
        () =>
          getPrArchitectureDiff(ctx, { changed_files: [file(NAMES[1] as string, 3), "lib/db.ts"] }),
      ],
      ["check_boundary_health", {}, () => checkBoundaryHealth(ctx)],
    ];
    try {
      let shortenedAnswers = 0;
      for (const [name, args, library] of calls) {
        const full = library();
        const { whole, texts } = await receiveWhole(async (page) => {
          const result = await client.callTool({ name, arguments: { ...args, ...page } });
          expect(result.isError, name).not.toBe(true);
          return (result.content as Array<{ text: string }>)[0]?.text ?? "";
        });
        for (const text of texts) {
          expect(() => JSON.parse(text), name).not.toThrow();
          expect(bytesOf(text), name).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
        }
        if (texts.length > 1) shortenedAnswers += 1;
        expect(whole, `${name} ${JSON.stringify(args)}`).toEqual(JSON.parse(JSON.stringify(full)));
      }
      expect(shortenedAnswers).toBeGreaterThanOrEqual(5);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it("counts the budget in bytes, so text with letters outside ASCII is shortened sooner", () => {
    const letters = { names: Array.from({ length: 400 }, (_, i) => `日本語のファイル名-${i}`) };
    const text = JSON.stringify(letters);
    expect(text.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
    expect(bytesOf(text)).toBeGreaterThan(MAX_TOOL_OUTPUT_BYTES);
    const sent = serializeCompactToolOutput(letters);
    expect(bytesOf(sent)).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
    expect(JSON.parse(sent).shortened.lists[0]).toMatchObject({ list: "/names", total: 400 });
  });

  it("sends an answer of up to 10,000 bytes as it is", () => {
    const payload = { names: ["x".repeat(MAX_TOOL_OUTPUT_BYTES - 14)] };
    expect(bytesOf(JSON.stringify(payload))).toBe(10_000);
    expect(serializeCompactToolOutput(payload)).toBe(JSON.stringify(payload));
    const over = { names: ["x".repeat(MAX_TOOL_OUTPUT_BYTES - 13), "y"] };
    expect(JSON.parse(serializeCompactToolOutput(over)).shortened.lists[0]).toMatchObject({
      list: "/names",
      total: 2,
    });
  });

  it("sends at least one entry of the list asked for, so asking for the next part always moves on", () => {
    const answer = { notes: ["short", "x".repeat(2 * MAX_TOOL_OUTPUT_BYTES), "y", "z"] };
    const first = JSON.parse(serializeCompactToolOutput(answer));
    expect(first.notes).toEqual(["short"]);
    expect(first.shortened.lists[0].next).toEqual({ list: "/notes", offset: 1 });
    const longText = serializeCompactToolOutput(answer, { list: "/notes", offset: 1 });
    expect(bytesOf(longText)).toBeGreaterThan(MAX_TOOL_OUTPUT_BYTES);
    const long = JSON.parse(longText);
    expect(long.entries).toEqual([answer.notes[1]]);
    expect(long.shortened.lists[0].next).toEqual({ list: "/notes", offset: 2 });
    expect(JSON.parse(serializeCompactToolOutput(answer, { list: "/notes", offset: 2 }))).toEqual({
      list: "/notes",
      offset: 2,
      total: 4,
      entries: ["y", "z"],
    });
    expect(JSON.parse(serializeCompactToolOutput(answer, { list: "/notes", offset: 9 }))).toEqual({
      list: "/notes",
      offset: 9,
      total: 4,
      entries: [],
    });
  });

  it("sends a list inside a list, and names a list by its place in the whole answer", () => {
    const answer = {
      repo: { owner: "acme", name: "x", commitSha: "0" },
      "a/b~c": [{ symbols: Array.from({ length: 2000 }, (_, i) => `name${i}`) }],
    };
    const first = JSON.parse(serializeCompactToolOutput(answer));
    expect(first.shortened.lists.map((l: ShortenedList) => l.list)).toEqual(["/a~1b~0c/0/symbols"]);
    const page = JSON.parse(
      serializeCompactToolOutput(answer, first.shortened.lists[0].next as Page),
    );
    expect(page).toMatchObject({
      repo: answer.repo,
      list: "/a~1b~0c/0/symbols",
      total: 2000,
    });
  });

  it("refuses a list that the answer does not have, and an offset without a list", () => {
    const answer = { items: [1, 2, 3], one: { value: 1 } };
    for (const list of ["/missing", "items", "/one", "/one/value", "/items/7", "/items/01"]) {
      expect(() => serializeCompactToolOutput(answer, { list }), list).toThrow(
        `This answer has no list at "${list}"`,
      );
    }
    expect(() => serializeCompactToolOutput(answer, { offset: 1 })).toThrow(
      "offset asks for a part of a list, so it needs list as well.",
    );
  });

  it("finds a path of any length when no max_depth is given, and states a given one", () => {
    const from = `${NAMES[3]}/file "1" é.ts`;
    const to = `${NAMES[3]}/file "0" é.ts`;
    const found = tracePath({ ir }, { from, to });
    expect(found.found).toBe(true);
    expect(found.hopCount).toBe(149);
    const deep = tracePath({ ir }, { from, to, max_depth: 200 });
    expect(deep.hopCount).toBe(149);
    const short = tracePath({ ir }, { from, to, max_depth: 13 });
    expect(short.found).toBe(false);
    expect(short.reason).toBe("No directed path found within 13 hops");
    const none = tracePath({ ir }, { from: "lib/db.ts", to });
    expect(none.reason).toBe("No directed path found");
  });

  it("takes every file of the map as targets or changed files", () => {
    const files = ir.nodes.flatMap((n) =>
      n.filePath !== undefined && n.id === `file:${n.filePath}` ? [n.filePath] : [],
    );
    expect(files.length).toBeGreaterThan(200);
    const blast = getBlastRadius({ ir }, { targets: files });
    expect(blast.targets).toHaveLength(files.length);
    expect(blast.unresolvedTargets).toEqual([]);
    const diff = getPrArchitectureDiff({ ir }, { changed_files: files });
    expect(diff.changedNodes).toHaveLength(files.length);
  });
});
