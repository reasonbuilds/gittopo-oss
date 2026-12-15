import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { analyzeRepository, analyzeRepositoryWithCoverage } from "@gittopo/analyzer";
import {
  type GraphEdge,
  type GraphIR,
  type GraphNode,
  computeBlastRadius,
  projectSemanticZoom,
} from "@gittopo/graph-ir";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type ListPage,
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

type Page = { [K in keyof ListPage]-?: NonNullable<ListPage[K]> };
type Sent = Record<string, unknown> & { shortened?: { lists: ShortenedList[] } };

function listAt(answer: unknown, pointer: string): unknown[] | Record<string, unknown> {
  let value = answer;
  for (const part of pointer.slice(1).split("/")) {
    const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
    value = (value as Record<string, unknown>)[key];
  }
  return value as unknown[] | Record<string, unknown>;
}

/** Adds the entries of a page to a list, or to an object keyed by step number. */
function append(list: unknown[] | Record<string, unknown>, entries: unknown) {
  if (Array.isArray(list)) list.push(...(entries as unknown[]));
  else Object.assign(list, entries);
}

/**
 * Asks for the first answer, then for the rest of every shortened list, page by page, as the
 * answers say, and puts the entries back in place. Checks each text it receives on the way.
 * A page repeats the notices, so a notice list may be named again; it is received once.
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
  const received = new Set<string>();
  while (queue.length > 0) {
    const open = queue.shift() as ShortenedList;
    if (received.has(open.list)) continue;
    received.add(open.list);
    const list = listAt(whole, open.list);
    expect(Object.keys(list)).toHaveLength(open.next.offset);
    let next: Page | undefined = open.next;
    while (next) {
      const page = await receive(next);
      expect(page).toMatchObject({ list: open.list, offset: next.offset, total: open.total });
      const count = Object.keys(page.entries as object).length;
      expect(count).toBeGreaterThan(0);
      append(list, page.entries);
      const lists = page.shortened?.lists ?? [];
      const rest = lists.find((l) => l.list === open.list);
      if (rest) {
        expect(rest).toEqual({
          list: open.list,
          total: open.total,
          shown: count,
          next: { list: open.list, offset: next.offset + count },
        });
      }
      next = rest?.next;
      queue.push(...lists.filter((l) => l.list !== open.list));
    }
    expect(Object.keys(list)).toHaveLength(open.total);
  }
  return { whole, texts };
}

/**
 * Checks that no shortened list of a sent text could take its next entry, or all the rest of
 * its entries, within `max` bytes: the same text with them, and the list's record moved on or
 * gone, is longer. Entries that hold a list of their own are not tried.
 */
function expectNothingMoreFits(whole: object, page: Partial<Page>, sent: string, max: number) {
  const offset = page.offset ?? 0;
  const pageList = page.list === undefined ? undefined : listAt(whole, page.list);
  const source =
    pageList === undefined
      ? whole
      : {
          entries: Array.isArray(pageList)
            ? pageList.slice(offset)
            : Object.fromEntries(Object.entries(pageList).slice(offset)),
        };
  const parsed = JSON.parse(sent) as Sent;
  const holdsList = ([, value]: [string, unknown]) =>
    typeof value === "object" && value !== null && /[[{]/.test(JSON.stringify(value).slice(1));
  let checked = 0;
  for (const [index, record] of (parsed.shortened?.lists ?? []).entries()) {
    if (/^\/(coverageNotices|baseCoverageNotices)$/.test(record.list)) continue;
    let pointer = record.list;
    if (page.list !== undefined && record.list === page.list) pointer = "/entries";
    else if (page.list !== undefined && record.list.startsWith(`${page.list}/`)) {
      pointer = `/entries${record.list.slice(page.list.length)}`.replace(
        /^\/entries\/(\d+)/,
        (_, n) => `/entries/${Number(n) - offset}`,
      );
    }
    const full = listAt(source, pointer);
    const rest = Array.isArray(full)
      ? full.slice(record.shown).map((value, i): [string, unknown] => [String(i), value])
      : Object.entries(full).slice(record.shown);
    for (const more of [1, rest.length]) {
      if (rest.slice(0, more).some(holdsList)) continue;
      checked += 1;
      const grown = JSON.parse(sent) as Sent & { shortened: { lists: ShortenedList[] } };
      const target = listAt(grown, pointer);
      for (const [key, value] of rest.slice(0, more)) {
        if (Array.isArray(target)) target.push(value);
        else target[key] = value;
      }
      const from = record.next.offset - record.shown;
      const shown = record.shown + more;
      if (from + shown === record.total) grown.shortened.lists.splice(index, 1);
      else {
        grown.shortened.lists[index] = {
          ...record,
          shown,
          next: { list: record.list, offset: from + shown },
        };
      }
      const text =
        grown.shortened.lists.length === 0
          ? JSON.stringify(
              Object.fromEntries(Object.entries(grown).filter(([name]) => name !== "shortened")),
            )
          : JSON.stringify(grown);
      expect(bytesOf(text), `${record.list} and ${more} more at ${max} bytes`).toBeGreaterThan(max);
    }
  }
  return checked;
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
        "get_blast_radius",
        { targets: [file(NAMES[0] as string, 0)] },
        () => getBlastRadius(ctx, { targets: [file(NAMES[0] as string, 0)] }),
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
    expect(JSON.parse(serializeCompactToolOutput(answer, { list: "/notes" }))).toMatchObject({
      list: "/notes",
      offset: 0,
      total: 4,
      entries: ["short"],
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

  it("keeps as many entries as fit, also when the answer then holds exactly the budget", () => {
    const name = "abcdefghij";
    const answer = { repo: { owner: "acme" }, names: Array.from({ length: 200 }, () => name) };
    const sent = serializeCompactToolOutput(answer, {}, 800);
    const shown = JSON.parse(sent).names.length;
    expect(shown).toBeGreaterThan(0);
    expect(bytesOf(sent) + bytesOf(JSON.stringify(name)) + 1).toBeGreaterThan(800);
    expect(serializeCompactToolOutput(answer, {}, bytesOf(sent))).toBe(sent);
    const steps = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [String(i + 1), name]));
    const stepsSent = serializeCompactToolOutput({ steps }, {}, 800);
    const stepsShown = Object.keys(JSON.parse(stepsSent).steps).length;
    expect(stepsShown).toBeGreaterThan(0);
    expect(bytesOf(stepsSent) + bytesOf(`"200":${JSON.stringify(name)}`) + 1).toBeGreaterThan(800);
  });

  it("shortens an object keyed by numbers alone as a list, and keeps every key of any other object", () => {
    const record = {
      "1": "first",
      ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`field${i}`, i])),
    };
    const answer = { record, names: Array.from({ length: 300 }, (_, i) => `name${i}`) };
    const sent = JSON.parse(serializeCompactToolOutput(answer, {}, 1000));
    expect(sent.names.length).toBeGreaterThan(0);
    expect(sent.names.length).toBeLessThan(Object.keys(record).length);
    expect(sent.record).toEqual(record);
  });

  it("gives back every list of a shortened answer, lists inside the entries of a page too", async () => {
    const answer = {
      repo: { owner: "acme", name: "x", commitSha: "0" },
      groups: Array.from({ length: 30 }, (_, g) => ({
        id: `group ${g}`,
        files: Array.from({ length: 40 + g }, (_, i) => `g${g}/file ${i}.ts`),
      })),
      names: Array.from({ length: 500 }, (_, i) => `name${i}`),
    };
    const { whole, texts } = await receiveWhole(async (page) =>
      serializeCompactToolOutput(answer, page, 1500),
    );
    expect(texts.length).toBeGreaterThan(30);
    for (const text of texts) expect(bytesOf(text)).toBeLessThanOrEqual(1500);
    expect(whole).toEqual(answer);
  });

  it("shortens the other lists before the notices, and keeps the notices whole when nothing fits", () => {
    const coverageNotices = Array.from(
      { length: 50 },
      (_, i) => `Notice ${i} about files not read.`,
    );
    const answer = {
      coverageNotices,
      files: Array.from({ length: 300 }, (_, i) => `src/f${i}.ts`),
    };
    const sent = JSON.parse(serializeCompactToolOutput(answer, {}, 2500));
    expect(sent.coverageNotices).toEqual(coverageNotices);
    expect(sent.files.length).toBeGreaterThan(0);
    expect(sent.files.length).toBeLessThan(50);
    const long = { ...answer, text: "x".repeat(2 * MAX_TOOL_OUTPUT_BYTES) };
    const whole = JSON.parse(serializeCompactToolOutput(long));
    expect(whole.coverageNotices).toEqual(coverageNotices);
    expect(whole.text).toBe(long.text);
  });

  it("shortens a long chain's steps as one list, so the answer fits however many steps it has", () => {
    const target = `${NAMES[2]}/file "0" é.ts`;
    const blast = getBlastRadius({ ir }, { targets: [target] });
    expect(Object.keys(blast.hopBreakdown).length).toBeGreaterThan(140);
    const sent = JSON.parse(serializeCompactToolOutput(blast));
    expect(sent.shortened.lists).toContainEqual(
      expect.objectContaining({
        list: "/hopBreakdown",
        total: Object.keys(blast.hopBreakdown).length,
      }),
    );
    expect(Object.keys(sent.hopBreakdown)).toEqual(
      Object.keys(blast.hopBreakdown).slice(0, Object.keys(sent.hopBreakdown).length),
    );
  });

  it("sends a notice list asked for once, as the entries, and moves on by its own entries", async () => {
    const coverageNotices = [
      "Folders not read: 2.",
      "x".repeat(6000),
      "Files not read: 3.",
      "y".repeat(6000),
    ];
    const answer = {
      coverageNotices,
      files: Array.from({ length: 400 }, (_, i) => `src/f${i}.ts`),
    };
    const { whole, texts } = await receiveWhole(async (page) =>
      serializeCompactToolOutput(answer, page),
    );
    expect(whole).toEqual(answer);
    for (const text of texts.slice(1)) {
      const page = JSON.parse(text);
      if (page.list === "/coverageNotices") expect(page).not.toHaveProperty("coverageNotices");
    }
  });

  it("sends an answer with no list to shorten as it is, also past the budget", () => {
    const answer = { repo: { owner: "acme" }, text: "x".repeat(2 * MAX_TOOL_OUTPUT_BYTES) };
    expect(serializeCompactToolOutput(answer)).toBe(JSON.stringify(answer));
  });

  it("refuses a list that the answer does not have, and an offset without a list", async () => {
    const answer = { items: [1, 2, 3], one: { value: 1 }, rows: [[1], [2]] };
    const lists = [
      "",
      "/missing",
      "items",
      "?items",
      "/one",
      "/one/value",
      "/items/7",
      "/items/01",
      "/missing/items",
      "/rows/01",
      "/rows/2",
      "/rows/length",
    ];
    for (const list of lists) {
      expect(() => serializeCompactToolOutput(answer, { list }), list).toThrow(
        `This answer has no list at "${list}"`,
      );
    }
    expect(() => serializeCompactToolOutput(answer, { offset: 1 })).toThrow(
      "offset asks for a part of a list, so it needs list as well.",
    );
    const server = createLocalMcpServer({ ir });
    const client = new Client({ name: "test-client", version: "0.1.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const text = async (args: Record<string, unknown>) => {
        const result = await client.callTool({ name: "check_boundary_health", arguments: args });
        return {
          isError: result.isError,
          text: (result.content as Array<{ text: string }>)[0]?.text,
        };
      };
      const negative = await text({ list: "/topCoupledNodes", offset: -1 });
      expect(negative.isError).toBe(true);
      expect(negative.text).toMatch(/offset/);
      const missing = await text({ list: "/nothing" });
      expect(missing.isError).toBe(true);
      expect(JSON.parse(missing.text ?? "").error).toContain(
        'This answer has no list at "/nothing"',
      );
      const second = JSON.parse((await text({ list: "/topCoupledNodes", offset: 1 })).text ?? "");
      expect(second.entries[0]).toEqual(checkBoundaryHealth({ ir }).topCoupledNodes[1]);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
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

  it("lists every entry of every list in the answer it builds, however long the list", async () => {
    const base = await analyzeRepository({
      rootDir: dir,
      owner: "acme",
      name: "lists",
      commitSha: "0000000",
    });
    const nodes: GraphNode[] = [];
    const edges: GraphEdge[] = [];
    const file = (filePath: string, domainId: string, extra: Partial<GraphNode> = {}) => {
      nodes.push({
        id: `file:${filePath}`,
        label: filePath,
        kind: "service",
        lane: "domain",
        filePath,
        domainId,
        exportedSymbols: [],
        ...extra,
      });
      return `file:${filePath}`;
    };
    const link = (source: string, target: string, extra: Partial<GraphEdge> = {}) =>
      edges.push({
        id: `${source}->${target}:${extra.kind ?? "import"}`,
        source,
        target,
        kind: "import",
        confidence: "deterministic",
        symbols: [],
        ...extra,
      });
    const twelve = Array.from({ length: 12 }, (_, i) => `name${i}`);
    const core = file("lib/core.ts", "domain:lib");
    const areas = Array.from({ length: 40 }, (_, i) => file(`d${i}/f.ts`, `domain:d${i}`));
    for (const area of areas) link(area, core, { symbols: twelve });
    for (let i = 0; i < 25; i += 1) {
      link(file(`app/r${i}/page.tsx`, "domain:app", { kind: "route", lane: "ui" }), core);
      link(file(`app/api/a${i}/route.ts`, "domain:app", { kind: "api_route", lane: "api" }), core);
      nodes.push({
        id: `table:t${i}`,
        label: `t${i}`,
        kind: "db_table",
        lane: "data",
        exportedSymbols: [],
      });
      link(core, `table:t${i}`, { kind: "db_query", symbols: [`t${i}.findMany`] });
      const client = file(`ui/c${i}.tsx`, "domain:ui", {
        kind: "component",
        lane: "ui",
        directive: "use_client",
      });
      link(client, `table:t${i}`, {
        kind: "db_query",
        symbols: [`t${i}.findMany`, ...twelve.slice(0, 7)],
      });
      link(file(`types/t${i}.ts`, "domain:types"), core, { typeOnly: true });
    }
    for (let i = 25; i < 35; i += 1) {
      nodes.push({
        id: `table:t${i}`,
        label: `t${i}`,
        kind: "db_table",
        lane: "data",
        exportedSymbols: [],
      });
    }
    for (let i = 0; i < 35; i += 1) {
      nodes.push({
        id: `sdk:x${i}`,
        label: `X${i}`,
        kind: "external_sdk",
        lane: "external",
        exportedSymbols: [],
      });
      link(core, `sdk:x${i}`, { kind: "sdk_call" });
    }
    const closing: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const a = file(`cy/a${i}.ts`, "domain:cy");
      const b = file(`cy/b${i}.ts`, "domain:cy");
      link(a, b);
      link(b, a);
      closing.push(`${b}->${a}:import`);
    }
    const domainIds = [...new Set(nodes.flatMap((n) => (n.domainId ? [n.domainId] : [])))];
    const ir: GraphIR = {
      ...base,
      domains: domainIds.map((id) => ({
        id,
        label: id.slice("domain:".length),
        lane: "domain" as const,
        nodeCount: nodes.filter((n) => n.domainId === id).length,
      })),
      nodes,
      edges,
      stats: {
        ...base.stats,
        totalFiles: nodes.length,
        totalNodes: nodes.length,
        totalEdges: edges.length,
      },
    };
    const ctx = { ir };

    const overview = getArchitectureOverview(ctx);
    expect(overview.domains).toHaveLength(ir.domains.length);
    expect(overview.domains.length).toBeGreaterThan(30);
    expect(overview.dbTables).toHaveLength(35);
    expect(overview.externalSdks).toHaveLength(35);
    const superEdges = projectSemanticZoom(ir, { level: "L1" }).edges.length;
    expect(superEdges).toBeGreaterThan(25);
    expect(overview.topSuperEdges).toHaveLength(superEdges);
    const area = getArchitectureOverview(ctx, { domain: "domain:app" });
    expect(area.domainNodes).toHaveLength(
      projectSemanticZoom(ir, { level: "L2", focusDomainId: "domain:app" }).nodes.length - 1,
    );
    expect(area.domainNodes?.length).toBeGreaterThan(30);

    const blast = getBlastRadius(ctx, { targets: ["lib/core.ts"] });
    const truth = computeBlastRadius(ir, { changedNodeIds: [core] });
    const atStep = (step: number) =>
      Object.values(truth.impactByNodeId).filter((impact) => impact.hops === step).length;
    expect(atStep(1)).toBeGreaterThan(20);
    for (const [step, entries] of Object.entries(blast.hopBreakdown)) {
      expect(entries, step).toHaveLength(atStep(Number(step)));
    }
    expect(blast.impactedRoutes).toHaveLength(25);
    expect(blast.impactedApiRoutes).toHaveLength(25);
    expect(blast.impactedTables).toHaveLength(25);
    expect(blast.impactedExternals).toHaveLength(35);
    expect(blast.crossedDomains).toHaveLength(blast.summary.crossedDomainsCount);
    expect(blast.crossedDomains.length).toBeGreaterThan(20);
    expect(blast.buildTimeImpact?.files).toHaveLength(25);

    expect(tracePath(ctx, { from: "d0/f.ts", to: "lib/core.ts" }).hops[0]?.symbols).toEqual(twelve);

    const changed = ["lib/core.ts", ...areas.slice(0, 34).map((id) => id.slice("file:".length))];
    const blastOnly = getPrArchitectureDiff(ctx, { changed_files: changed });
    expect(blastOnly.changedNodes).toHaveLength(35);
    expect(blastOnly.impactedSurfaces.routes).toHaveLength(25);
    expect(blastOnly.impactedSurfaces.apiRoutes).toHaveLength(25);
    expect(blastOnly.impactedSurfaces.tables).toHaveLength(25);
    expect(blastOnly.impactedSurfaces.externals).toHaveLength(35);
    expect(blastOnly.impactedSurfaces.crossedDomains.length).toBeGreaterThan(20);
    expect(blastOnly.buildTimeImpact?.files).toHaveLength(25);

    const baseIr: GraphIR = {
      ...ir,
      edges: ir.edges.filter((e) => !closing.includes(e.id) && !areas.includes(e.source)),
    };
    const full = getPrArchitectureDiff(ctx, {
      changed_files: [
        ...changed,
        ...closing.map((id) => id.slice("file:".length, id.indexOf("->"))),
      ],
      base_ir: baseIr,
    });
    expect(full.changedNodes).toHaveLength(55);
    expect(full.introducedCycles).toHaveLength(20);
    expect(full.newCrossDomainEdges.length).toBeGreaterThan(20);
    expect(full.newCrossDomainEdges.every((edge) => edge.symbols.length === 12)).toBe(true);
    expect(full.impactedSurfaces.routes).toHaveLength(25);
    expect(full.impactedSurfaces.apiRoutes).toHaveLength(25);
    expect(full.impactedSurfaces.externals).toHaveLength(35);
    expect(full.impactedSurfaces.crossedDomains.length).toBeGreaterThan(20);

    const health = checkBoundaryHealth(ctx);
    expect(health.cycleCount).toBe(20);
    expect(health.cycles).toHaveLength(20);
    expect(health.clientToServerLeakCount).toBe(25);
    expect(health.clientToServerLeaks).toHaveLength(25);
    expect(health.clientToServerLeaks.every((leak) => leak.symbols.length === 8)).toBe(true);
  });

  it("answers every wrong list or offset as JSON, also on a map without notices", async () => {
    const tiny = await mkdtemp(path.join(os.tmpdir(), "gittopo-mcp-tiny-"));
    try {
      await writeFile(path.join(tiny, "a.ts"), 'import { b } from "./b";\nexport const a = b;\n');
      await writeFile(path.join(tiny, "b.ts"), "export const b = 1;\n");
      const made = await analyzeRepositoryWithCoverage({
        rootDir: tiny,
        owner: "acme",
        name: "tiny",
        commitSha: "0000000",
      });
      const server = createLocalMcpServer(made);
      const client = new Client({ name: "test-client", version: "0.1.0" });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(a), client.connect(b)]);
      try {
        const call = async (args: Record<string, unknown>) => {
          const result = await client.callTool({
            name: "get_architecture_overview",
            arguments: args,
          });
          return {
            isError: result.isError,
            text: (result.content as Array<{ text: string }>)[0]?.text ?? "",
          };
        };
        const first = JSON.parse((await call({})).text);
        expect(first).not.toHaveProperty("coverageNotices");
        expect(first.domains.length).toBeGreaterThan(0);
        const refused = [
          [{ list: "/nope", offset: 0 }, 'This answer has no list at "/nope"'],
          [{ list: "" }, 'This answer has no list at ""'],
          [{ list: "/__proto__" }, 'This answer has no list at "/__proto__"'],
          [{ list: "/domains/0/__proto__" }, 'This answer has no list at "/domains/0/__proto__"'],
          [
            { list: "/domains/0/constructor" },
            'This answer has no list at "/domains/0/constructor"',
          ],
          [{ list: "/repo" }, 'This answer has no list at "/repo"'],
          [{ offset: 2 }, "offset asks for a part of a list, so it needs list as well."],
        ] as const;
        for (const [args, error] of refused) {
          const answer = await call(args);
          expect(answer.isError, JSON.stringify(args)).toBe(true);
          expect(JSON.parse(answer.text).error, JSON.stringify(args)).toContain(error);
        }
        const fraction = await call({ list: "/domains", offset: 1.5 });
        expect(fraction.isError).toBe(true);
        expect(fraction.text).not.toContain('"entries"');
        const page = JSON.parse((await call({ list: "/domains", offset: 1 })).text);
        expect(page.entries).toEqual(first.domains.slice(1));
      } finally {
        await Promise.all([client.close(), server.close()]);
      }
    } finally {
      await rm(tiny, { recursive: true, force: true });
    }
  });

  it("keeps the notices of the base map in an error of the pull request tool", async () => {
    const { totalFiles, totalNodes, totalEdges, truncated } = ir.stats;
    const base = {
      ...ir,
      stats: { totalFiles, totalNodes, totalEdges, truncated, otherTypeFiles: 4 },
    };
    const server = createLocalMcpServer({ ir });
    const client = new Client({ name: "test-client", version: "0.1.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const result = await client.callTool({
        name: "get_pr_architecture_diff",
        arguments: { changed_files: ["lib/db.ts"], base_ir: base, list: "/nothing" },
      });
      expect(result.isError).toBe(true);
      const sent = JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? "");
      expect(sent.baseCoverageNotices).toEqual([
        "Files not read because they are not TypeScript, JavaScript, SQL or Prisma files: 4.",
      ]);
      expect(sent.error).toContain('This answer has no list at "/nothing"');
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it("tells an agent in each tool's arguments how to ask for the rest of a list", async () => {
    const server = createLocalMcpServer({ ir });
    const client = new Client({ name: "test-client", version: "0.1.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(5);
      for (const tool of tools) {
        const properties = tool.inputSchema.properties as Record<string, { description?: string }>;
        expect(properties.list?.description, tool.name).toContain("shortened.lists");
        expect(properties.list?.description, tool.name).toContain("next");
        expect(properties.offset?.description, tool.name).toContain("With list");
        expect(properties.offset?.description, tool.name).toContain("first entry");
        expect(tool.description, tool.name).toContain("An error is sent as JSON too");
        expect(tool.description, tool.name).toContain("namesNotRead names them");
      }
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it("sends a page with the totals, notices and repository first, then the list and its entries", () => {
    const answer = {
      repo: { owner: "acme", name: "x", commitSha: "0" },
      items: Array.from({ length: 3000 }, (_, i) => `item ${i}`),
      coverageNotices: ["Folders not read: 2."],
      namesNotRead: { ignoredFolders: ["dist"] },
      fileLimitNotice: "File limit: 7 code files dropped.",
      areaTotals: { ownFiles: 1, outsideItems: 2 },
    };
    const page = serializeCompactToolOutput(answer, { list: "/items", offset: 5 });
    const sent = JSON.parse(page);
    expect(Object.keys(sent)).toEqual([
      "areaTotals",
      "shortened",
      "fileLimitNotice",
      "coverageNotices",
      "repo",
      "list",
      "offset",
      "total",
      "entries",
    ]);
    expect(sent).toMatchObject({
      areaTotals: answer.areaTotals,
      fileLimitNotice: answer.fileLimitNotice,
      coverageNotices: answer.coverageNotices,
      repo: answer.repo,
      list: "/items",
      offset: 5,
      total: 3000,
    });
    const small = JSON.parse(serializeCompactToolOutput(answer, { list: "/items", offset: 2999 }));
    expect(Object.keys(small)).toEqual([
      "areaTotals",
      "fileLimitNotice",
      "coverageNotices",
      "repo",
      "list",
      "offset",
      "total",
      "entries",
    ]);
    expect(small.entries).toEqual(["item 2999"]);
  });

  it("sends a page of an empty list, and numbers a list inside a page by its own entries", () => {
    expect(serializeCompactToolOutput({ hopBreakdown: {} }, { list: "/hopBreakdown" })).toBe(
      '{"list":"/hopBreakdown","offset":0,"total":0,"entries":{}}',
    );
    const inner = Array.from({ length: 60 }, (_, i) => `inner ${i}`);
    const answer = { outer: [{ inner }, { inner }, { inner }] };
    const sent = JSON.parse(serializeCompactToolOutput(answer, { list: "/outer", offset: 1 }, 800));
    const shown = sent.entries[0].inner.length;
    expect(shown).toBeGreaterThan(0);
    expect(sent.shortened.lists).toContainEqual({
      list: "/outer/1/inner",
      total: 60,
      shown,
      next: { list: "/outer/1/inner", offset: shown },
    });
  });

  it("finds a list under a key with a slash or a tilde by its escaped name", () => {
    const answer = {
      "x/y": Array.from({ length: 2000 }, (_, i) => `slash ${i}`),
      "x~1y": Array.from({ length: 2000 }, (_, i) => `tilde ${i}`),
    };
    const first = JSON.parse(serializeCompactToolOutput(answer));
    expect(first.shortened.lists.map((l: ShortenedList) => l.list)).toEqual(["/x~1y", "/x~01y"]);
    for (const [list, word] of [
      ["/x~1y", "slash"],
      ["/x~01y", "tilde"],
    ] as const) {
      const page = JSON.parse(serializeCompactToolOutput(answer, { list, offset: 1 }));
      expect(page.entries[0]).toBe(`${word} 1`);
    }
  });

  it("finds a path of a thousand steps when no max_depth is given", async () => {
    const chain = await mkdtemp(path.join(os.tmpdir(), "gittopo-mcp-chain-"));
    try {
      for (let i = 0; i <= 1000; i += 1) {
        await writeFile(
          path.join(chain, `step${i}.ts`),
          i < 1000
            ? `import { s${i + 1} } from "./step${i + 1}";\nexport const s${i} = s${i + 1};\n`
            : `export const s${i} = 1;\n`,
        );
      }
      const chainIr = await analyzeRepository({
        rootDir: chain,
        owner: "acme",
        name: "chain",
        commitSha: "0000000",
      });
      const found = tracePath({ ir: chainIr }, { from: "step0.ts", to: "step1000.ts" });
      expect(found.found).toBe(true);
      expect(found.hopCount).toBe(1000);
    } finally {
      await rm(chain, { recursive: true, force: true });
    }
  });

  it("finds how many entries fit in a number of tries that grows with the doubling of the count, stops at a list sent whole, and builds a whole list only when it can fit", () => {
    const names = Array.from({ length: 100_000 }, (_, i) => `n${i}`);
    const tries = (answer: object, max: number) => {
      const stringify = vi.spyOn(JSON, "stringify");
      try {
        serializeCompactToolOutput(answer, {}, max);
        return stringify.mock.calls.length;
      } finally {
        stringify.mockRestore();
      }
    };
    const small = tries({ names }, 1_000);
    expect(tries({ names }, 100_000)).toBeLessThan(2 * small);
    const namesAlone = tries({ namesNotRead: { ignoredFolders: names } }, MAX_TOOL_OUTPUT_BYTES);
    const withShortList = tries(
      { a: names.slice(0, 60), namesNotRead: { ignoredFolders: names } },
      MAX_TOOL_OUTPUT_BYTES,
    );
    expect(withShortList).toBeLessThan(2 * namesAlone);

    const built: number[] = [];
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      serializeCompactToolOutput({ a: names.slice(0, 60), names }, {}, MAX_TOOL_OUTPUT_BYTES);
      for (const result of stringify.mock.results) built.push(bytesOf(String(result.value)));
    } finally {
      stringify.mockRestore();
    }
    const longestEntry = Math.max(...names.map((name) => bytesOf(JSON.stringify(name)) + 1));
    expect(built[0]).toBeGreaterThan(50 * MAX_TOOL_OUTPUT_BYTES);
    expect(Math.max(...built.slice(1))).toBeLessThanOrEqual(
      MAX_TOOL_OUTPUT_BYTES * (1 + longestEntry / 2),
    );
  });

  it("fills the room so that no shortened list can take its next entry", () => {
    const words = (word: string, count: number) =>
      Array.from({ length: count }, (_, i) => `${word}${"x".repeat(i % 7)}${i}`);
    const answers: object[] = [
      { a: words("a", 400), b: words("b", 400) },
      { a: [1, 2], names: words("n", 400), b: words("b", 300) },
      {
        areaTotals: { ownFiles: 3, outsideItems: 1 },
        rows: words("r", 50).map((r) => ({ r, symbols: words("s", 30) })),
      },
      {
        coverageNotices: ["n".repeat(700)],
        namesNotRead: { ignoredFolders: words("dist", 200) },
        a: [1, 2, 3, 4, 5, 6, 7, 8, 9],
      },
      { a: ["x".repeat(40), "y"], namesNotRead: { ignoredFolders: words("dist", 200) } },
      { a: [1, 2, 3, 4, 5, 6, 7, 8, 9], namesNotRead: { ignoredFolders: words("dist", 200) } },
      {
        a: Array.from({ length: 40 }, (_, i) => i % 10),
        namesNotRead: { ignoredFolders: words("dist", 200) },
      },
      {
        steps: Object.fromEntries(words("step", 200).map((w, i) => [String(i + 1), w])),
        short: ["x", "y"],
      },
      { groups: words("g", 20).map((id, i) => ({ id, files: words("f", 5 + 3 * i) })) },
      {
        a: words("a", 16),
        b: words("b", 62),
        c: words("c", 32),
        hops: { "0": ["x"], "1": words("h", 17), "2": words("k", 53) },
      },
      { a: Array.from({ length: 300 }, () => 7), namesNotRead: { ignoredFolders: ["dist"] } },
    ];
    let checked = 0;
    for (const answer of answers) {
      for (let max = 300; max <= 1500; max += 1) {
        const sent = serializeCompactToolOutput(answer, {}, max);
        if (bytesOf(sent) <= max) checked += expectNothingMoreFits(answer, {}, sent, max);
      }
    }
    const paged = { a: words("a", 400), b: words("b", 400) };
    for (let max = 300; max <= 1500; max += 7) {
      const sent = serializeCompactToolOutput(paged, { list: "/b", offset: 30 }, max);
      if (bytesOf(sent) <= max) {
        checked += expectNothingMoreFits(paged, { list: "/b", offset: 30 }, sent, max);
      }
    }
    expect(checked).toBeGreaterThan(1000);
  }, 60_000);

  it("gives every list of the answer the same count first, and the names of what was not read the room left", () => {
    const entries = (word: string) =>
      Array.from({ length: 1000 }, (_, i) => `${word}${String(i).padStart(4, "0")}`);
    const sent = JSON.parse(
      serializeCompactToolOutput({
        a: entries("a"),
        b: entries("b"),
        namesNotRead: { ignoredFolders: entries("n") },
      }),
    );
    expect(sent.a.length).toBeGreaterThan(100);
    expect(Math.abs(sent.a.length - sent.b.length)).toBeLessThanOrEqual(1);
    expect(sent.namesNotRead.ignoredFolders).toEqual([]);
    const after = JSON.parse(
      serializeCompactToolOutput({
        a: entries("a").slice(0, 5),
        namesNotRead: { ignoredFolders: entries("n") },
      }),
    );
    expect(after.a).toHaveLength(5);
    expect(after.namesNotRead.ignoredFolders.length).toBeGreaterThan(100);
  });

  it("sends a short list whole when that is shorter than saying it was shortened", () => {
    const answer = { a: [1, 2, 3], b: Array.from({ length: 500 }, (_, i) => `name ${i}`) };
    const least = JSON.parse(serializeCompactToolOutput(answer, {}, 400));
    expect(least.a).toEqual([1, 2, 3]);
    expect(least.shortened.lists.map((l: ShortenedList) => l.list)).toEqual(["/b"]);
    const exact = bytesOf(
      JSON.stringify({ shortened: least.shortened, a: [1, 2, 3], b: least.b.slice(0, 0) }),
    );
    const sent = serializeCompactToolOutput(answer, {}, exact);
    expect(bytesOf(sent)).toBe(exact);
    expect(JSON.parse(sent).a).toEqual([1, 2, 3]);
  });

  it("sends an answer of exactly the budget as it is, also with names of what was not read", () => {
    const base = { a: ["x", "y"], namesNotRead: { ignoredFolders: ["dist"] }, pad: "" };
    const pad = MAX_TOOL_OUTPUT_BYTES - bytesOf(JSON.stringify(base));
    const exact = { ...base, pad: "p".repeat(pad) };
    expect(bytesOf(JSON.stringify(exact))).toBe(MAX_TOOL_OUTPUT_BYTES);
    expect(serializeCompactToolOutput(exact)).toBe(JSON.stringify(exact));
    const long = { a: Array.from({ length: 60 }, () => "x"), pad: "" };
    const longPad = MAX_TOOL_OUTPUT_BYTES - bytesOf(JSON.stringify(long));
    const longExact = { ...long, pad: "p".repeat(longPad) };
    expect(bytesOf(JSON.stringify(longExact))).toBe(MAX_TOOL_OUTPUT_BYTES);
    expect(serializeCompactToolOutput(longExact)).toBe(JSON.stringify(longExact));
  });

  it("computes an answer once for all its pages, and again for another question", async () => {
    let reads = 0;
    const counted = { ...ir };
    Object.defineProperty(counted, "edges", {
      get: () => {
        reads += 1;
        return ir.edges;
      },
    });
    const server = createLocalMcpServer({ ir: counted });
    const client = new Client({ name: "test-client", version: "0.1.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const text = async (args: Record<string, unknown>) => {
        const result = await client.callTool({ name: "check_boundary_health", arguments: args });
        return JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? "");
      };
      const first = await text({});
      const computed = reads;
      expect(computed).toBeGreaterThan(0);
      const open = first.shortened.lists.find((l: ShortenedList) => l.list === "/topCoupledNodes");
      const page = await text(open.next);
      expect(page.entries.length).toBeGreaterThan(0);
      expect(reads).toBe(computed);
      await text({ exclude_utilities: false });
      expect(reads).toBeGreaterThan(computed);
      const overview = await client.callTool({ name: "get_architecture_overview", arguments: {} });
      expect(
        JSON.parse((overview.content as Array<{ text: string }>)[0]?.text ?? ""),
      ).toHaveProperty("domains");
      expect(await text({})).toHaveProperty("topCoupledNodes");
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});
