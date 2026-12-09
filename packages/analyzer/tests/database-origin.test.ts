import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import {
  databaseIdleShortReuses,
  databaseTraceSteps,
  startDatabaseTraceCount,
} from "../src/database-client.js";
import { analyzeRepository } from "../src/index.js";

async function analyze(files: Record<string, string>) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "database-origin-"));
  try {
    const sources = {
      "schema.prisma": "model Parcel {\n id String @id\n}",
      ...files,
    };
    await Promise.all(
      Object.entries(sources).map(([file, text]) => writeFile(path.join(rootDir, file), text)),
    );
    let unlinked = 0;
    const map = await analyzeRepository({
      rootDir,
      owner: "local",
      name: "parcels",
      commitSha: "0000000",
      onReport: (report) => {
        unlinked = report.unlinkedDatabaseCalls;
      },
    });
    return {
      links: map.edges
        .filter((edge) => edge.kind === "db_query")
        .map(({ source, target, confidence, symbols }) => ({
          source,
          target,
          confidence,
          symbols,
        })),
      unlinked,
    };
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}

const clientImport = 'import { PrismaClient } from "@prisma/client";';

it("follows declared instance and static fields without trusting types or replaced fields", async () => {
  const result = await analyze({
    "use.ts": `${clientImport}
      class Repository {
        connection = new PrismaClient(); static shared = new PrismaClient();
        changed = new PrismaClient(); static replaced = new PrismaClient();
        typed: PrismaClient;
        replace() { this.changed = new Map(); Repository.replaced = new Map(); }
        read() {
          this.connection.parcel.list(); this.changed.parcel.fake(); this.typed.parcel.fake();
          function other() { this.connection.parcel.fake(); }
        }
        static write() { Repository.shared.parcel.save(); Repository.replaced.parcel.fake(); }
      }`,
  });
  expect(result.links).toMatchObject([{ symbols: ["parcel.list", "parcel.save"] }]);
});

it("unwraps the result of an imported async factory only after await", async () => {
  const result = await analyze({
    "open.ts": `${clientImport} export const open = async () => new PrismaClient();
      export async function fake() { new PrismaClient(); return {parcel: new Map()}; }`,
    "use.ts": `import {open, fake} from "./open";
      export async function run() { const client = await open(); client.parcel.read();
        const pending = open(); pending.parcel.fake(); (await fake()).parcel.fake(); }`,
  });
  expect(result.links).toMatchObject([{ confidence: "deterministic", symbols: ["parcel.read"] }]);
});

it.each([
  ["@prisma/client/edge", 'generator client {\n provider = "prisma-client-js"\n}'],
  ["./generated", 'generator client {\n provider = "prisma-client-js"\n output = "./generated"\n}'],
])(
  "follows a default factory through star exports and a namespace for %s",
  async (specifier, generator) => {
    const result = await analyze({
      "schema.prisma": `${generator}\nmodel Parcel {\n id String @id\n}`,
      "factory.ts": `import * as library from "${specifier}"; export default () => new library.PrismaClient();`,
      "store.ts": 'export { default as open } from "./factory";',
      "public.ts": 'export * from "./store";',
      "use.ts": `import * as providers from "./public"; const db = providers.open(); db.parcel.count();`,
    });
    expect(result.links).toMatchObject([
      { confidence: "deterministic", symbols: ["parcel.count"] },
    ]);
  },
);

it.each(["insert", "update", "delete", "$count"])(
  "links %s to its table inside a transaction",
  async (operation) => {
    const result = await analyze({
      "use.ts": `import { pgTable } from "drizzle-orm/pg-core";
      import { drizzle } from "drizzle-orm/node-postgres";
      const rows = pgTable("parcels", {});
      drizzle().transaction(tx => tx.${operation}(rows));`,
    });
    expect(result.links).toMatchObject([{ target: "table:parcels", confidence: "deterministic" }]);
  },
);

it("follows both table arguments of a joined transaction query", async () => {
  const result = await analyze({
    "use.ts": `import { pgTable } from "drizzle-orm/pg-core";
      import { drizzle } from "drizzle-orm/node-postgres";
      const base = pgTable("parcels", {}); const tags = pgTable("tags", {});
      drizzle().transaction(tx => tx.select().from(base).leftJoin(tags, predicate));`,
  });
  expect(result.links).toMatchObject([{ target: "table:parcels" }, { target: "table:tags" }]);
});

it("does not follow a replaced client field through a closure or destructuring", async () => {
  const result = await analyze({
    "use.ts": `${clientImport}
      const holder = {slot: new PrismaClient()}; const alias = holder;
      alias.slot = {parcel: new Map()};
      export function remove() {
        holder.slot.parcel.drop(); const {slot} = holder; slot.parcel.delete("k");
      }`,
  });
  expect(result.links).toEqual([]);
});

it("uses the value assigned to module.exports when a caller requires the module", async () => {
  const result = await analyze({
    "store.cjs": `const Factory = require("@prisma/client").PrismaClient; module.exports = new Factory();`,
    "use.cjs": `const client = require("./store.cjs"); client.parcel.save();`,
  });
  expect(result.links).toMatchObject([{ confidence: "deterministic", symbols: ["parcel.save"] }]);
});

it("does not certify a parameter used with both a real client and a cache", async () => {
  const result = await analyze({
    "use.ts": `${clientImport}
      remove(new PrismaClient()); remove({parcel: new Map()});
      function remove(store) { store.parcel.delete("k"); }`,
  });
  expect(result.links).toMatchObject([{ confidence: "inferred", symbols: ["parcel.delete"] }]);
});

it("follows a static awaited import and transaction arguments passed into imported functions", async () => {
  const result = await analyze({
    "store.ts": `${clientImport} export const db = new PrismaClient();`,
    "save.ts": `export async function save({context}) { context.parcel.save(); }
      export async function read(context) { context.parcel.read(); }`,
    "use.ts": `import { save, read } from "./save";
      export async function run() {
        const { db } = await import("./store");
        db.parcel.check(); db.$transaction(async tx => { await save({context: tx}); await read(tx); });
      }`,
  });
  expect(result.links).toMatchObject([
    { source: "file:save.ts", symbols: ["parcel.read", "parcel.save"] },
    { source: "file:use.ts", symbols: ["parcel.check"] },
  ]);
});

it("stops at a recursive argument without losing the original client", async () => {
  const result = await analyze({
    "use.ts": `${clientImport} function follow({client}) {
      if (again) follow({client}); client.parcel.save();
    }
    follow({client: new PrismaClient()});`,
  });
  expect(result.links).toMatchObject([{ symbols: ["parcel.save"] }]);
});

it("follows repeated calls to the same cache with different factories", async () => {
  const result = await analyze({
    "cache.ts": `export function keep(name, init) { const holder = globalThis;
      if (!(name in holder)) holder[name] = init();
      return holder[name]; }`,
    "use.ts": `${clientImport} import { keep } from "./cache";
      const base = keep("first", () => new PrismaClient());
      const db = keep("second", () => base.$extends({}));
      db.parcel.save();`,
  });
  expect(result.links).toMatchObject([{ confidence: "inferred", symbols: ["parcel.save"] }]);
});

it("follows callbacks forwarded to a transaction and local function arguments", async () => {
  const result = await analyze({
    "db.ts": `${clientImport} const store = new PrismaClient(); export default {
      run: (work) => store.$transaction(work), ignored: (work) => work(fake)
    };`,
    "use.ts": `import holder from "./db"; const { run, ignored } = holder;
      function save(rows) { rows.parcel.save(); }
      function send(client) { save(client); }
      run(async tx => send(tx));
      ignored(tx => tx.parcel.fake());`,
  });
  expect(result.links).toMatchObject([{ symbols: ["parcel.save"] }]);
});

it("follows the factory result through a helper's keyed cache, not an unused construction", async () => {
  const result = await analyze({
    "cache.ts": `export function keep(key, make) {
      const holder = globalThis;
      if (!holder.values) holder.values = new Map();
      if (!holder.values.has(key)) holder.values.set(key, make());
      return holder.values.get(key);
    }
    export function stored(key, make) {
      const holder = globalThis;
      if (!(key in holder)) holder[key] = make();
      return holder[key];
    }
    export function fake(make) { make(); return { parcel: new Map() }; }
    export function other(key, make) {
      globalThis.values.set(key, make()); return globalThis.values.get("other");
    }`,
    "db.ts": `${clientImport} import { keep, stored, fake, other } from "./cache";
      const make = () => new PrismaClient();
      const base = keep("a", make);
      export const store = stored("b", () => {
        if (useBase) return base;
        return base.$extends({});
      });
      export const wrong = fake(make);
      export const unrelated = other("a", make);`,
    "use.ts": `import { store, wrong, unrelated } from "./db";
      store.parcel.save(); wrong.parcel.delete(); unrelated.parcel.findMany();`,
  });
  expect(result.links).toEqual([
    {
      source: "file:use.ts",
      target: "table:parcel",
      confidence: "inferred",
      symbols: ["parcel.save"],
    },
  ]);
});

it("reads a client from the returned object field, including renamed destructured delegates", async () => {
  const result = await analyze({
    "db.ts": `${clientImport} function build() { const base = new PrismaClient();
      if (useBase) return base;
      return base.$extends({});
    }
    const client = globalThis.cached ?? build();
    export default { service: client, neighbor: new Map() };`,
    "use.ts": `import holder from "./db";
      const { service: db } = holder;
      const { parcel: rows, missing } = db;
      rows.save(); missing.read(); holder.neighbor.parcel.delete();`,
  });
  expect(result).toEqual({
    links: [
      {
        source: "file:use.ts",
        target: "table:parcel",
        confidence: "inferred",
        symbols: ["parcel.save"],
      },
    ],
    unlinked: 2,
  });
});

it("follows exclusive assignments to a fresh binding and a shared fallback, not later reassignments", async () => {
  const result = await analyze({
    "use.ts": `${clientImport} let connection;
      if (mode) { connection = new PrismaClient(); }
      else { if (!global.saved) global.saved = new PrismaClient(); connection = global.saved; }
      const alias = connection;
      let changed = new PrismaClient(); changed = notAClient;
      alias.parcel.save(); changed.parcel.delete();`,
  });
  expect(result.links).toEqual([
    {
      source: "file:use.ts",
      target: "table:parcel",
      confidence: "inferred",
      symbols: ["parcel.save"],
    },
  ]);
});

it("follows CommonJS bindings only through an unshadowed literal module load", async () => {
  const result = await analyze({
    "db.cjs": `const { PrismaClient: Factory } = require("@prisma/client/edge");
      exports.client = new Factory();`,
    "use.cjs": `const { client: db } = require("./db.cjs"); db.parcel.create();
      function wrong(require) { const { PrismaClient } = require("@prisma/client");
        new PrismaClient().parcel.fake(); }
      const other = require("other-package"); new other.PrismaClient().parcel.fake();
      let { client } = require("./db.cjs"); client = other; client.parcel.fake();`,
  });
  expect(result.links).toEqual([
    {
      source: "file:use.cjs",
      target: "table:parcel",
      confidence: "deterministic",
      symbols: ["parcel.create"],
    },
  ]);
});

it("takes a named transaction parameter from its caller and not from a same-named method", async () => {
  const result = await analyze({
    "db.ts": `${clientImport} export const create = () => new PrismaClient();`,
    "use.ts": `import { create } from "./db"; const db = create();
      async function work(session) { return session.parcel.save(); }
      db.$transaction(work);
      function other(session) { return session.parcel.fake(); }
      fake.$transaction(other);`,
  });
  expect(result.links).toMatchObject([{ source: "file:use.ts", symbols: ["parcel.save"] }]);
});

it("counts unlinked relational queries on traced clients and links writes in Drizzle transactions", async () => {
  const result = await analyze({
    "db.ts": `import { drizzle } from "drizzle-orm/node-postgres";
      import { pgTable } from "drizzle-orm/pg-core";
      const parcels = pgTable("parcels", {});
      const db = drizzle();
      db.transaction(tx => tx.insert(parcels));
      db.query.parcels.findFirst();
      fake.query.parcels.findFirst();`,
  });
  expect(result).toEqual({
    links: [
      {
        source: "file:db.ts",
        target: "table:parcels",
        confidence: "deterministic",
        symbols: ["parcels"],
      },
    ],
    unlinked: 1,
  });
});

it.each([
  [
    "a callback forwarded to a transaction",
    {
      "db.ts": `${clientImport} const store = new PrismaClient();
        export const run = (work) => store.$transaction(work);`,
      "use.ts": `import { run } from "./db"; run(async (tx) => tx.parcel.findMany());`,
    },
  ],
  [
    "a named function given to a transaction",
    {
      "db.ts": `${clientImport} export const store = new PrismaClient();`,
      "use.ts": `import { store } from "./db";
        async function work(tx) { return tx.parcel.findMany(); }
        store.$transaction(work);`,
    },
  ],
  [
    "a client passed in from another file",
    {
      "db.ts": `${clientImport} export const store = new PrismaClient();`,
      "use.ts": "export function list(client) { return client.parcel.findMany(); }",
      "run.ts": `import { store } from "./db"; import { list } from "./use"; list(store);`,
    },
  ],
])("gives a likely link through %s", async (_, files) => {
  const result = await analyze(files);
  expect(result.links).toEqual([
    {
      source: "file:use.ts",
      target: "table:parcel",
      confidence: "inferred",
      symbols: ["parcel.findMany"],
    },
  ]);
});

it("keeps both tables when two helpers that call each other query different tables", async () => {
  startDatabaseTraceCount();
  const result = await analyze({
    "schema.prisma": "model Parcel {\n id String @id\n}\nmodel Account {\n id String @id\n}\n",
    "use.ts": `${clientImport}
      function f(db, n) {
        db.parcel.findMany();
        if (n) g(db, n - 1);
      }
      function g(db, n) {
        db.account.findFirst();
        if (n) f(db, n - 1);
      }
      f(new PrismaClient(), 2);`,
  });
  expect(result.links).toEqual([
    {
      source: "file:use.ts",
      target: "table:account",
      confidence: "inferred",
      symbols: ["account.findFirst"],
    },
    {
      source: "file:use.ts",
      target: "table:parcel",
      confidence: "inferred",
      symbols: ["parcel.findMany"],
    },
  ]);
  expect(result.unlinked).toBe(0);
  // The retry can restore both links after a short result is returned, so the
  // links alone do not catch that reuse. This count does.
  expect(databaseIdleShortReuses()).toBe(0);
});

it("keeps a query in each of two helpers that call each other", async () => {
  const result = await analyze({
    "use.ts": `${clientImport}
      function f(db, n) {
        db.parcel.findMany();
        if (n) g(db, n - 1);
      }
      function g(db, n) {
        db.parcel.findFirst();
        if (n) f(db, n - 1);
      }
      f(new PrismaClient(), 2);`,
  });
  expect(result.links).toEqual([
    {
      source: "file:use.ts",
      target: "table:parcel",
      confidence: "inferred",
      symbols: ["parcel.findFirst", "parcel.findMany"],
    },
  ]);
  expect(result.unlinked).toBe(0);
});

it("keeps both clients when one helper is called with each, and does not retrace the helper per call", async () => {
  const calls = Array.from({ length: 8 }, (_, level) => {
    if (level === 0) return "function f0(db) { db.parcel.findMany(); db.parcel.findFirst(); }";
    return `function f${level}(db) { f${level - 1}(db); f${level - 1}(db); }`;
  }).join("\n");
  const sites = "const a = new PrismaClient();\nconst b = new PrismaClient();\nf7(a);\nf7(b);";
  startDatabaseTraceCount();
  const result = await analyze({
    "use.ts": `${clientImport}\n${calls}\n${sites}`,
  });
  const steps = databaseTraceSteps();
  expect(result.links).toEqual([
    {
      source: "file:use.ts",
      target: "table:parcel",
      confidence: "inferred",
      symbols: ["parcel.findFirst", "parcel.findMany"],
    },
  ]);
  expect(result.unlinked).toBe(0);
  // Eight shared helpers, two calls at each level, two clients. Retracing every
  // duplicated call walks 2^8 argument paths (2554 steps before sharing). One
  // trace of each shared helper stays under that path count.
  expect(steps).toBeLessThan(2 ** 8);
});

it.each([
  ["a branch", "export const open = () => (process.env.TEST ? stub : drizzle());"],
  ["a stored fallback", "export const open = () => globalThis.saved ?? drizzle();"],
])("gives a likely Drizzle link when the client comes from %s", async (_, factory) => {
  const result = await analyze({
    "schema.ts": `import { pgTable } from "drizzle-orm/pg-core";
      export const parcels = pgTable("parcels", {});`,
    "db.ts": `import { drizzle } from "drizzle-orm/node-postgres"; const stub = {}; ${factory}`,
    "use.ts": `import { open } from "./db"; import { parcels } from "./schema";
      export const list = () => open().select().from(parcels);`,
  });
  expect(result.links).toEqual([
    {
      source: "file:use.ts",
      target: "table:parcels",
      confidence: "inferred",
      symbols: ["parcels"],
    },
  ]);
});
