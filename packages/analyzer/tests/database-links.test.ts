import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { analyzeRepository } from "../src/index.js";

async function queryLinks(sources: Record<string, string>) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "gittopo-query-links-"));
  try {
    await Promise.all(
      Object.entries(sources).map(([file, source]) => writeFile(path.join(rootDir, file), source)),
    );
    const ir = await analyzeRepository({
      rootDir,
      owner: "local",
      name: "shipping",
      commitSha: "abcdef1",
    });
    return ir.edges
      .filter((e) => e.kind === "db_query")
      .map((e) => [e.source, e.target, e.confidence]);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}

describe("database query origins", () => {
  it("counts raw database calls without guessing tables from SQL or counting client setup", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "gittopo-raw-queries-"));
    try {
      await writeFile(
        path.join(rootDir, "run.ts"),
        [
          'import { PrismaClient } from "@prisma/client";',
          'import { drizzle } from "drizzle-orm/node-postgres";',
          "const db=new PrismaClient(); const sqlDb=drizzle();",
          'db.$queryRaw`select 1`; db.$executeRawUnsafe("select 1");',
          'sqlDb.execute("select 1"); db.$connect();',
          'const report={execute: (s) => s}; report.execute("not a query");',
        ].join("\n"),
      );
      const counts: number[] = [];
      const map = await analyzeRepository({
        rootDir,
        owner: "local",
        name: "shipping",
        commitSha: "abcdef1",
        onReport: (r) => counts.push(r.unlinkedDatabaseCalls),
      });
      expect(map.edges.filter((e) => e.kind === "db_query")).toEqual([]);
      expect(counts).toEqual([3]);
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });
  it("follows a default export of the edge client through an arrow factory", async () => {
    expect(
      await queryLinks({
        "schema.prisma": "model Parcel {\n id Int @id\n}",
        "connection.ts": `import { PrismaClient } from "@prisma/client/edge"; const makeStore = () => new PrismaClient(); export default makeStore();`,
        "lookup.ts": `import store from "./connection"; export const load = () => store.parcel.findMany();`,
      }),
    ).toEqual([["file:lookup.ts", "table:parcel", "deterministic"]]);
  });

  it("follows namespace imports across export star chains", async () => {
    expect(
      await queryLinks({
        "schema.prisma": "model Parcel {\n id Int @id\n}",
        "store.ts": `import * as client from "@prisma/client"; export const store = new client.PrismaClient();`,
        "inner.ts": `export * from "./store";`,
        "outer.ts": `export * from "./inner";`,
        "lookup.ts": `import * as storage from "./outer"; export const load = () => storage.store.parcel.findMany();`,
      }),
    ).toEqual([["file:lookup.ts", "table:parcel", "deterministic"]]);
  });

  it("does not treat a reassigned client as proof of a query on its replacement", async () => {
    expect(
      await queryLinks({
        "schema.prisma": "model Parcel {\n id Int @id\n}",
        "cache.ts": `import { PrismaClient } from "@prisma/client"; let store = new PrismaClient(); store = { parcel: new Map() }; export const drop = () => store.parcel.delete("sample");`,
      }),
    ).toEqual([]);
  });

  it("links Drizzle table arguments to their join or write call", async () => {
    const sources: Record<string, string> = {
      "store.ts": `import { drizzle } from "drizzle-orm/node-postgres"; export const store = drizzle();`,
      "schema.ts": `import { pgTable } from "drizzle-orm/pg-core"; export const parcels = pgTable("parcels",{}); export const bags = pgTable("bags",{});`,
      "join.ts": `import {store} from "./store"; import * as s from "./schema"; export const list = () => store.select().from(s.parcels).leftJoin(s.bags, true);`,
    };
    for (const [name, call] of Object.entries({
      insert: "store.insert(parcels).values({})",
      update: "store.update(parcels).set({})",
      remove: "store.delete(parcels)",
      count: "store.$count(parcels)",
    })) {
      sources[`${name}.ts`] =
        `import {store} from "./store"; import {parcels} from "./schema"; export const run = () => ${call};`;
    }
    expect(await queryLinks(sources)).toEqual([
      ["file:count.ts", "table:parcels", "deterministic"],
      ["file:insert.ts", "table:parcels", "deterministic"],
      ["file:join.ts", "table:bags", "deterministic"],
      ["file:join.ts", "table:parcels", "deterministic"],
      ["file:remove.ts", "table:parcels", "deterministic"],
      ["file:update.ts", "table:parcels", "deterministic"],
    ]);
  });
});
