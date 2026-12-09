import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { analyzeRepository, extractPrismaSchema, extractSqlSchema } from "../src/index.js";

async function analyze(files: Record<string, string>) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "database-schema-"));
  try {
    for (const [file, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(rootDir, file)), { recursive: true });
      await writeFile(path.join(rootDir, file), text);
    }
    let unlinked = 0;
    const map = await analyzeRepository({
      rootDir,
      owner: "local",
      name: "schema",
      commitSha: "0000000",
      onReport: (report) => {
        unlinked = report.unlinkedDatabaseCalls;
      },
    });
    return {
      tables: map.nodes
        .filter((node) => node.kind === "db_table")
        .map((node) => [node.id, node.label])
        .sort(),
      relations: map.edges
        .filter((edge) => edge.kind === "fk_relation")
        .map((edge) => `${edge.source} -> ${edge.target}`)
        .sort(),
      queries: map.edges
        .filter((edge) => edge.kind === "db_query")
        .map(
          (edge) => `${edge.source} -> ${edge.target} ${edge.confidence} ${edge.symbols.join(",")}`,
        )
        .sort(),
      unlinked,
    };
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}

describe("Prisma schema split into several files", () => {
  it("links a relation to a model defined in another schema file", async () => {
    const result = await analyze({
      "prisma/schema/user.prisma": "model User {\n id String @id\n posts Post[]\n}\n",
      "prisma/schema/post.prisma":
        "model Post {\n id String @id\n authorId String\n author User @relation(fields: [authorId], references: [id])\n}\n",
    });
    expect(result.relations).toEqual(["table:post -> table:user"]);
  });

  it("resolves a model name to the schema folder of the file that uses it", async () => {
    const schema = (app: string) => ({
      [`apps/${app}/prisma/schema/user.prisma`]: `model User {\n id String @id\n @@map("${app}_users")\n}\n`,
      [`apps/${app}/prisma/schema/models/post.prisma`]: `model Post {\n id String @id\n userId String\n user User @relation(fields: [userId], references: [id])\n @@map("${app}_posts")\n}\n`,
    });
    const result = await analyze({ ...schema("shop"), ...schema("blog") });
    expect(result.relations).toEqual([
      "table:blog_posts -> table:blog_users",
      "table:shop_posts -> table:shop_users",
    ]);
  });

  it("gives no relation when two schema folders at the same distance define the model", async () => {
    const result = await analyze({
      "a/user.prisma": 'model User {\n id String @id\n @@map("a_users")\n}\n',
      "b/user.prisma": 'model User {\n id String @id\n @@map("b_users")\n}\n',
      "c/post.prisma":
        "model Post {\n id String @id\n userId String\n user User @relation(fields: [userId], references: [id])\n}\n",
    });
    expect(result.relations).toEqual([]);
  });
});

it("stops looking for a missing Prisma model at the top of an absolute path", () => {
  const result = extractPrismaSchema(
    "/repo/prisma/post.prisma",
    "model Post {\n id String @id\n userId String\n user User @relation(fields: [userId], references: [id])\n}\n",
  );
  expect(result.foreignKeys).toEqual([]);
});

it("does not link a model that exists only in another application's schema", async () => {
  const result = await analyze({
    "apps/a/prisma/schema.prisma":
      "model Post {\n id String @id\n orgId String\n org Org @relation(fields: [orgId], references: [id])\n}\n",
    "apps/b/prisma/schema.prisma": "model Org {\n id String @id\n}\n",
  });
  expect(result.relations).toEqual([]);
});

describe("Drizzle relational queries", () => {
  const table = `import { pgTable, text } from "drizzle-orm/pg-core";
    export const users = pgTable("users", { id: text("id").primaryKey() });
    export const posts = pgTable("posts", { id: text("id").primaryKey() });`;

  it("links db.query.<key> to the table exported under that key of the schema given to drizzle()", async () => {
    const result = await analyze({
      "db/schema.ts": table,
      "db/index.ts": `import { drizzle } from "drizzle-orm/node-postgres";
        import * as schema from "./schema";
        export const db = drizzle(process.env.DATABASE_URL!, { schema });`,
      "lib/users.ts": `import { db } from "../db";
        import * as schema from "../db/schema";
        export const all = () => db.query.users.findMany();
        export const one = () => db.select().from(schema.posts);`,
      "lib/typed.ts": `import { users } from "../db/schema";
        export type U = typeof users.$inferSelect;`,
    });
    expect(result.queries).toEqual([
      "file:lib/users.ts -> table:posts deterministic posts",
      "file:lib/users.ts -> table:users deterministic users.findMany",
    ]);
    expect(result.unlinked).toBe(0);
  });

  it("follows a schema object given with the client in one options object", async () => {
    const result = await analyze({
      "db/schema.ts": table,
      "db/index.ts": `import { drizzle } from "drizzle-orm/postgres-js";
        import postgres from "postgres";
        import { users as members } from "./schema";
        const client = postgres(process.env.DATABASE_URL!);
        export const db = drizzle({ client, schema: { members } });`,
      "lib/members.ts": `import { db } from "../db";
        export const list = () => db.query.members.findFirst();
        export const none = () => db.query.users.findFirst();`,
    });
    expect(result.queries).toEqual([
      "file:lib/members.ts -> table:users deterministic members.findFirst",
    ]);
    expect(result.unlinked).toBe(1);
  });

  it("marks the link likely when the schema could be another value", async () => {
    const result = await analyze({
      "db/schema.ts": table,
      "db/index.ts": `import { drizzle } from "drizzle-orm/node-postgres";
        import * as schema from "./schema";
        export const db = drizzle(process.env.DATABASE_URL!, { schema: globalThis.override ?? schema });`,
      "lib/users.ts": `import { db } from "../db";
        export const all = () => db.query.users.findMany();`,
    });
    expect(result.queries).toEqual(["file:lib/users.ts -> table:users inferred users.findMany"]);
  });

  it("links a key in a schema built by spreading two schema modules", async () => {
    const result = await analyze({
      "db/auth.ts": table,
      "db/app.ts": `import { pgTable, text } from "drizzle-orm/pg-core";
        export const posts = pgTable("posts", { id: text("id").primaryKey() });`,
      "db/index.ts": `import { drizzle } from "drizzle-orm/node-postgres";
        import * as authSchema from "./auth";
        import * as appSchema from "./app";
        export const db = drizzle(process.env.DATABASE_URL!, { schema: { ...authSchema, ...appSchema } });`,
      "lib/users.ts": `import { db } from "../db";
        export const all = () => db.query.users.findMany();`,
      "lib/posts.ts": `import { db } from "../db";
        export const all = () => db.query.posts.findMany();`,
    });
    expect(result.queries).toEqual([
      "file:lib/posts.ts -> table:posts deterministic posts.findMany",
      "file:lib/users.ts -> table:users deterministic users.findMany",
    ]);
  });

  it("links the same spread when the schema object is kept in a variable", async () => {
    const result = await analyze({
      "db/auth.ts": table,
      "db/app.ts": `import { pgTable, text } from "drizzle-orm/pg-core";
        export const posts = pgTable("posts", { id: text("id").primaryKey() });`,
      "db/index.ts": `import { drizzle } from "drizzle-orm/node-postgres";
        import * as authSchema from "./auth";
        import * as appSchema from "./app";
        const schema = { ...authSchema, ...appSchema };
        export const db = drizzle(process.env.DATABASE_URL!, { schema });`,
      "lib/users.ts": `import { db } from "../db";
        export const all = () => db.query.users.findMany();`,
    });
    expect(result.queries).toEqual([
      "file:lib/users.ts -> table:users deterministic users.findMany",
    ]);
  });

  it("finishes when a schema spread refers to itself", async () => {
    const result = await analyze({
      "db/schema.ts": table,
      "db/index.ts": `import { drizzle } from "drizzle-orm/node-postgres";
        import * as schema from "./schema";
        const all = { ...schema, ...all };
        export const db = drizzle(process.env.DATABASE_URL!, { schema: all });`,
      "lib/users.ts": `import { db } from "../db";
        export const all = () => db.query.users.findMany();`,
    });
    expect(result.tables.map((row) => row[0])).toContain("table:users");
  });

  it("links every table a schema branch can name, and marks each link likely", async () => {
    const files = {
      "db/a.ts": table,
      "db/b.ts": `import { pgTable, text } from "drizzle-orm/pg-core";
        export const users = pgTable("accounts", { id: text("id").primaryKey() });`,
      "lib/users.ts": `import { db } from "../db";
        export const all = () => db.query.users.findMany();`,
    };
    const direct = await analyze({
      ...files,
      "db/index.ts": `import { drizzle } from "drizzle-orm/node-postgres";
        import * as a from "./a";
        import * as b from "./b";
        export const db = drizzle(process.env.DATABASE_URL!, { schema: process.env.X ? a : b });`,
    });
    const spread = await analyze({
      ...files,
      "db/index.ts": `import { drizzle } from "drizzle-orm/node-postgres";
        import * as a from "./a";
        import * as b from "./b";
        export const db = drizzle(process.env.DATABASE_URL!, { schema: process.env.X ? { ...a } : { ...b } });`,
    });
    const both = [
      "file:lib/users.ts -> table:accounts inferred users.findMany",
      "file:lib/users.ts -> table:users inferred users.findMany",
    ];
    expect(direct.queries).toEqual(both);
    expect(spread.queries).toEqual(both);
  });

  it("does not treat an earlier key as certain when a later spread cannot be proven", async () => {
    const result = await analyze({
      "db/schema.ts": table,
      "db/index.ts": `import { drizzle } from "drizzle-orm/node-postgres";
        import * as schema from "./schema";
        import * as missing from "./missing";
        const all = { ...schema, ...missing };
        export const db = drizzle(process.env.DATABASE_URL!, { schema: all });`,
      "lib/users.ts": `import { db } from "../db";
        export const all = () => db.query.users.findMany();`,
    });
    expect(result.queries).toEqual(["file:lib/users.ts -> table:users inferred users.findMany"]);
  });

  it("gives no link when drizzle() receives no schema", async () => {
    const result = await analyze({
      "db/schema.ts": table,
      "db/index.ts": `import { drizzle } from "drizzle-orm/node-postgres";
        export const db = drizzle(process.env.DATABASE_URL!);`,
      "lib/users.ts": `import { db } from "../db";
        export const all = () => db.query.users.findMany();`,
    });
    expect(result.queries).toEqual([]);
    expect(result.unlinked).toBe(1);
  });
});

describe("SQL migrations applied in file order", () => {
  it("removes a dropped table, applies a rename, keeps named schemas apart and reads quoted names", async () => {
    const result = await analyze({
      "migrations/001.sql": `CREATE TABLE old_orders (id int primary key);
        CREATE TABLE auth.users (id int primary key);
        CREATE TABLE public.users (id int primary key, parent_id int references public.users(id));
        CREATE TABLE "my-table" (id int);
        CREATE TABLE notes (id int, user_id int references public.users(id), owner_id int references auth.users(id));
        CREATE TABLE [dbo].[Ledger] (id int);`,
      "migrations/002.sql": `DROP TABLE old_orders;
        ALTER TABLE public.users RENAME TO members;`,
    });
    expect(result.tables).toEqual([
      ["table:auth.users", "auth.users"],
      ["table:ledger", "Ledger"],
      ["table:members", "members"],
      ["table:my-table", "my-table"],
      ["table:notes", "notes"],
    ]);
    expect(result.relations).toEqual([
      "table:notes -> table:auth.users",
      "table:notes -> table:members",
    ]);
  });

  it("follows the order of the migration files, not the order of the statements' names", async () => {
    const result = await analyze({
      "db/migrations/20240101_init/migration.sql": `CREATE TABLE "Invoice" (id int primary key);
        CREATE TABLE "Payment" (id int, "invoiceId" int REFERENCES "Invoice"(id));`,
      "db/migrations/20240201_drop/migration.sql":
        'DROP TABLE IF EXISTS "Payment", "Invoice" CASCADE;',
      "db/migrations/20240301_again/migration.sql": `CREATE TABLE "Invoice" (id int primary key);
        CREATE TABLE "Payment" (id int);
        CREATE TABLE ledger (id int);
        RENAME TABLE ledger TO accounts;`,
    });
    expect(result.tables).toEqual([
      ["table:accounts", "accounts"],
      ["table:invoice", "Invoice"],
      ["table:payment", "Payment"],
    ]);
    expect(result.relations).toEqual([]);
  });

  it("leaves later tables intact when a string holds a backslash quote, an escaped string, or a dollar quote", () => {
    const mysql = extractSqlSchema(
      "migrations/001.sql",
      "CREATE TABLE `authors` (id int);\nINSERT INTO `authors` VALUES (1, 'O\\'Brien');\nCREATE TABLE `books` (id int);\nCREATE TABLE `shelves` (id int);\n",
    );
    const escaped = extractSqlSchema(
      "migrations/001.sql",
      "CREATE TABLE a (id int);\nCOMMENT ON TABLE a IS E'it\\'s a table';\nCREATE TABLE b (id int);\nCREATE TABLE c (id int);\n",
    );
    const dollar = extractSqlSchema(
      "migrations/001.sql",
      "CREATE TABLE a (id int);\nCOMMENT ON TABLE a IS $$the user's table$$;\nCREATE TABLE b (id int);\n",
    );
    expect(mysql.tables.map((t) => t.id)).toEqual([
      "table:authors",
      "table:books",
      "table:shelves",
    ]);
    expect(escaped.tables.map((t) => t.id)).toEqual(["table:a", "table:b", "table:c"]);
    expect(dollar.tables.map((t) => t.id)).toEqual(["table:a", "table:b"]);
  });

  it("does not let a standard string that ends on a backslash hide the next statement", () => {
    const inserted = extractSqlSchema(
      "migrations/001.sql",
      "CREATE TABLE keep (id int);\nINSERT INTO keep VALUES ('C:\\');\nCREATE TABLE later (id int);\n",
    );
    const selected = extractSqlSchema(
      "migrations/001.sql",
      "CREATE TABLE keep (id int);\nSELECT 'foo\\';\nDROP TABLE keep;\nCREATE TABLE later (id int);\n",
    );
    expect(inserted.tables.map((t) => t.id)).toEqual(["table:keep", "table:later"]);
    expect(selected.tables.map((t) => t.id)).toEqual(["table:later"]);
  });

  it("does not let a backtick in a comment, a dollar quote, or a quoted identifier change a later standard string", () => {
    const after = "\nINSERT INTO keep VALUES ('C:\\');\nCREATE TABLE later (id int);\n";
    const files = [
      `CREATE TABLE keep (id int);\n-- a \`backtick\` in a comment${after}`,
      `CREATE TABLE keep (id int);\n/* a \`backtick\` in a block */${after}`,
      `CREATE TABLE keep (id int);\nSELECT $$ a \`backtick\` $$;${after}`,
      `CREATE TABLE keep (id int);\nSELECT "col\`name";${after}`,
    ];
    for (const sql of files) {
      expect(extractSqlSchema("migrations/001.sql", sql).tables.map((t) => t.id)).toEqual([
        "table:keep",
        "table:later",
      ]);
    }
  });

  it("does not let a backtick in a hash comment or a bracket identifier change a later standard string", () => {
    const after = "\nINSERT INTO keep VALUES ('C:\\');\nCREATE TABLE later (id int);\n";
    const hash = `CREATE TABLE keep (id int);\n# a \`backtick\` in a hash comment${after}`;
    const bracket = `CREATE TABLE keep (id int);\nSELECT [col\`name\`];${after}`;
    expect(extractSqlSchema("migrations/001.sql", hash).tables.map((t) => t.id)).toEqual([
      "table:keep",
      "table:later",
    ]);
    expect(extractSqlSchema("migrations/001.sql", bracket).tables.map((t) => t.id)).toEqual([
      "table:keep",
      "table:later",
    ]);
  });

  it("treats a backtick after dashes with no space as an identifier, so a later standard string uses MySQL escapes", () => {
    const sql =
      "CREATE TABLE keep (id int);\n--`authors`\nINSERT INTO keep VALUES ('C:\\');\nCREATE TABLE later (id int);\n";
    expect(extractSqlSchema("migrations/001.sql", sql).tables.map((t) => t.id)).toEqual([
      "table:keep",
    ]);
  });

  it("does not apply a statement that is still inside a nested block comment", () => {
    const dropped = extractSqlSchema(
      "migrations/001.sql",
      "CREATE TABLE keep (id int);\n/* outer /* inner */ DROP TABLE keep; */\n",
    );
    const created = extractSqlSchema(
      "migrations/001.sql",
      "/* outer /* inner */ CREATE TABLE ghost (id int); */\nCREATE TABLE keep (id int);\n",
    );
    expect(dropped.tables.map((t) => t.id)).toEqual(["table:keep"]);
    expect(created.tables.map((t) => t.id)).toEqual(["table:keep"]);
  });

  it("applies a DO body after space or a comment, and a DO body written as a string", () => {
    const spaced = extractSqlSchema(
      "migrations/001.sql",
      "CREATE TABLE keep (id int);\nDO                     $$ BEGIN DROP TABLE keep; END $$;\n",
    );
    const commented = extractSqlSchema(
      "migrations/001.sql",
      "CREATE TABLE keep (id int);\nDO /* note */ $$ BEGIN DROP TABLE keep; END $$;\n",
    );
    const quoted = extractSqlSchema(
      "migrations/001.sql",
      "CREATE TABLE keep (id int);\nDO 'BEGIN DROP TABLE keep; END';\n",
    );
    expect(spaced.tables.map((t) => t.id)).toEqual([]);
    expect(commented.tables.map((t) => t.id)).toEqual([]);
    expect(quoted.tables.map((t) => t.id)).toEqual([]);
  });

  it("keeps a foreign key written in a DO block", () => {
    const result = extractSqlSchema(
      "migrations/0000_init.sql",
      `CREATE TABLE teams (id int primary key);
      CREATE TABLE activity_logs (id int, team_id int);
      DO $$ BEGIN
        ALTER TABLE activity_logs ADD CONSTRAINT activity_logs_team_fk FOREIGN KEY (team_id) REFERENCES teams(id);
      EXCEPTION
        WHEN duplicate_object THEN null;
      END $$;`,
    );
    expect(result.foreignKeys.map((fk) => `${fk.sourceTableId} -> ${fk.targetTableId}`)).toEqual([
      "table:activity_logs -> table:teams",
    ]);
  });

  it("does not apply a down migration beside an up migration", async () => {
    const result = await analyze({
      "migrations/001_a.up.sql": "CREATE TABLE a (id int);\n",
      "migrations/001_a.down.sql": "DROP TABLE a;\n",
      "migrations/002_x.down.sql": "DROP TABLE a;\n",
      "migrations/002_x.up.sql": "CREATE TABLE z (id int);\n",
    });
    expect(result.tables).toEqual([
      ["table:a", "a"],
      ["table:z", "z"],
    ]);
  });

  it("does not apply the down section of a one-file migration", () => {
    const dbmate = extractSqlSchema(
      "db/migrations/20240101000000_init.sql",
      "-- migrate:up\nCREATE TABLE users (id int);\n\n-- migrate:down\nDROP TABLE users;\n",
    );
    const goose = extractSqlSchema(
      "migrations/00001_init.sql",
      "-- +goose Up\nCREATE TABLE users (id int);\n-- +goose Down\nDROP TABLE users;\n",
    );
    expect(dbmate.tables.map((t) => t.id)).toEqual(["table:users"]);
    expect(goose.tables.map((t) => t.id)).toEqual(["table:users"]);
  });

  it("applies plain numbered migrations in version order, not dictionary order", async () => {
    const result = await analyze({
      "migrations/1_init.sql": "CREATE TABLE a (id int);\n",
      "migrations/2_drop.sql": "DROP TABLE a;\n",
      "migrations/10_create.sql": "CREATE TABLE a (id int);\n",
    });
    expect(result.tables).toEqual([["table:a", "a"]]);
  });

  it("does not take a column rename for a table rename", async () => {
    const result = await analyze({
      "schema.sql": `CREATE TABLE teams (id int);
        ALTER TABLE teams RENAME COLUMN id TO team_id;`,
    });
    expect(result.tables).toEqual([["table:teams", "teams"]]);
  });

  it("ignores table statements inside string literals", () => {
    const result = extractSqlSchema(
      "schema.sql",
      `CREATE TABLE users (id int);
      COMMENT ON TABLE users IS 'Never run DROP TABLE users; or ALTER TABLE users RENAME TO x;';
      INSERT INTO notes VALUES ('it''s fine: RENAME TABLE users TO y');`,
    );
    expect(result.tables.map((t) => t.id)).toEqual(["table:users"]);
  });

  it("keeps a quoted dot in a name and an explicit schema on the new name of a rename", () => {
    const result = extractSqlSchema(
      "schema.sql",
      `CREATE TABLE "old.users" (id int);
      ALTER TABLE "old.users" RENAME TO members;
      CREATE TABLE auth.accounts (id int);
      RENAME TABLE auth.accounts TO public.people;
      CREATE TABLE auth.sessions (id int);
      ALTER TABLE auth.sessions RENAME TO logins;`,
    );
    expect(result.tables.map((t) => [t.id, t.name])).toEqual([
      ["table:members", "members"],
      ["table:people", "people"],
      ["table:auth.logins", "auth.logins"],
    ]);
  });
});
