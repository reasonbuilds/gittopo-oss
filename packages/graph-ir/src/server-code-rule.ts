/**
 * The one place that decides what proves a file is server code for the client-to-server leak
 * check. Each entry gives the reason and a source. "next build" results are production builds
 * with Next.js 15.5.8 (webpack) of a "use client" file that uses the package at run time.
 *
 * Proof is a run-time link only: a link marked type-only never counts. Reading a private
 * setting, a "use server" mark, a folder name, and types or enums from a database package are
 * not proof.
 */

export type ServerClientKind = "database" | "queue" | "mail" | "node-only";

export interface ServerClientRule {
  /** Id of the external package node in the map (see the analyzer's package registry). */
  readonly sdkId: string;
  readonly kind: ServerClientKind;
  /** When set, only these exports are proof; other exports of the package are browser-safe. */
  readonly exports?: readonly string[];
  readonly reason: string;
  readonly source: string;
}

const PRISMA_ADAPTER_CLASSES = [
  "PrismaPg",
  "PrismaNeon",
  "PrismaNeonHttp",
  "PrismaPlanetScale",
  "PrismaLibSql",
  "PrismaLibSQL",
  "PrismaD1",
  "PrismaD1Http",
  "PrismaBetterSqlite3",
  "PrismaMariaDb",
  "PrismaMssql",
] as const;

export const SERVER_CLIENT_RULES: readonly ServerClientRule[] = [
  {
    sdkId: "sdk:prisma",
    kind: "database",
    exports: ["PrismaClient", ...PRISMA_ADAPTER_CLASSES],
    reason:
      "PrismaClient and the Prisma driver adapters open database connections. Enums, types and the Prisma namespace come from Prisma's browser build and hold no database code.",
    source:
      "@prisma/client 6.19.1 browser build throws 'PrismaClient is unable to run in this browser environment'; adapter class names from the type declarations of @prisma/adapter-* 7.10.1 and @prisma/adapter-libsql 6.16.1; next build of a Prisma 7 client with @prisma/adapter-pg fails: Can't resolve 'fs'",
  },
  {
    sdkId: "sdk:drizzle",
    kind: "database",
    exports: ["drizzle"],
    reason:
      "drizzle() connects to the database through a driver. Query helpers and table builders hold no driver.",
    source:
      "https://orm.drizzle.team/docs/get-started-postgresql (drizzle() takes the connection); next build with drizzle('postgres://...') fails: Can't resolve 'dns'",
  },
  {
    sdkId: "sdk:kysely",
    kind: "database",
    exports: ["Kysely"],
    reason: "A Kysely instance runs queries through a database dialect and its driver.",
    source: "https://kysely.dev/docs/getting-started (new Kysely({ dialect }))",
  },
  {
    sdkId: "sdk:postgres",
    kind: "database",
    reason: "PostgreSQL drivers open network connections with database credentials.",
    source:
      "pg 8.23.1 lib/connection-parameters.js requires 'dns'; next build fails: Can't resolve 'dns'",
  },
  {
    sdkId: "sdk:mysql",
    kind: "database",
    reason: "mysql2 opens network connections with database credentials.",
    source: "mysql2 3.26.3 requires 'tls'; next build fails on node:diagnostics_channel",
  },
  {
    sdkId: "sdk:mongodb",
    kind: "database",
    reason: "MongoDB drivers open network connections with database credentials.",
    source: "mongodb 7.10.0 requires 'fs'; next build fails: Can't resolve 'net'",
  },
  {
    sdkId: "sdk:neon",
    kind: "database",
    reason: "The Neon driver runs SQL with the database connection string.",
    source:
      "https://neon.com/docs/serverless/serverless-driver (browser warning: running SQL from client-side code can expose your database to misuse)",
  },
  {
    sdkId: "sdk:planetscale",
    kind: "database",
    reason: "The PlanetScale driver connects with a database username and password.",
    source: "@planetscale/database 2.0.0 README (connect({ host, username, password }))",
  },
  {
    sdkId: "sdk:turso",
    kind: "database",
    reason: "The libSQL client connects with a database auth token.",
    source: "@libsql/client 0.18.0 README (createClient({ url, authToken }))",
  },
  {
    sdkId: "sdk:typeorm",
    kind: "database",
    reason: "TypeORM opens database connections through Node drivers.",
    source: "typeorm 1.1.4 requires 'fs'; next build fails: Can't resolve 'expo-sqlite'",
  },
  {
    sdkId: "sdk:knex",
    kind: "database",
    reason: "Knex opens database connections through Node drivers.",
    source: "knex 3.3.0 requires 'fs'; next build fails: Can't resolve 'mariadb/callback'",
  },
  {
    sdkId: "sdk:sqlite",
    kind: "database",
    reason: "SQLite drivers read database files through native Node code.",
    source:
      "better-sqlite3 13.2.0 and sqlite3 6.0.1 are native modules that require 'fs'; next build fails: Can't resolve 'fs'",
  },
  {
    sdkId: "sdk:sequelize",
    kind: "database",
    reason: "Sequelize opens database connections through Node drivers.",
    source: "sequelize 6.37.8 requires 'fs'; next build fails: Can't resolve 'fs'",
  },
  {
    sdkId: "sdk:mssql",
    kind: "database",
    reason: "SQL Server drivers open network connections with database credentials.",
    source:
      "tedious 20.4.4 lib/connection.js requires 'tls'; next build fails: Can't resolve 'tls'",
  },
  {
    sdkId: "sdk:oracle",
    kind: "database",
    reason: "The Oracle driver opens network connections with database credentials.",
    source:
      "oracledb 26.1.0 lib/thin/sqlnet/ezTls.js requires 'net'; next build fails: Can't resolve 'oracledb'",
  },
  {
    sdkId: "sdk:clickhouse",
    kind: "database",
    reason:
      "The ClickHouse Node client connects with database credentials through Node's network modules.",
    source:
      "@clickhouse/client 1.25.0 requires 'crypto', 'stream' and 'zlib'; next build fails on node:os",
  },
  {
    sdkId: "sdk:elasticsearch",
    kind: "database",
    reason:
      "The Elasticsearch client connects with cluster credentials through Node's network modules.",
    source: "@elastic/transport 9.6.2 requires 'node:net'; next build fails on node:assert",
  },
  {
    sdkId: "sdk:firebase-admin",
    kind: "database",
    reason: "Firebase Admin uses service account credentials with full access to the project.",
    source: "firebase-admin 14.6.0 requires 'http2'; next build fails: Can't resolve 'fs'",
  },
  {
    sdkId: "sdk:redis",
    kind: "database",
    reason: "Redis clients open network connections with database credentials.",
    source:
      "ioredis 6.1.1 requires 'net'; next build of redis and ioredis fails: Can't resolve 'net' / 'dns'",
  },
  {
    sdkId: "sdk:upstash-redis",
    kind: "database",
    reason: "The Upstash Redis client sends the database token with every request.",
    source:
      "https://upstash.com/docs/redis/features/restapi ('Do not expose your Standard token publicly')",
  },
  {
    sdkId: "sdk:bullmq",
    kind: "queue",
    reason: "BullMQ runs queues over a Redis connection.",
    source: "bullmq 6.7.13 requires 'node:child_process'; next build fails",
  },
  {
    sdkId: "sdk:kafka",
    kind: "queue",
    reason: "The Kafka client opens network connections to the brokers.",
    source:
      "kafkajs 2.2.4 src/network/socketFactory.js requires 'net'; next build fails: Can't resolve 'net'",
  },
  {
    sdkId: "sdk:amqp",
    kind: "queue",
    reason: "The AMQP client opens network connections to the message broker.",
    source: "amqplib 2.4.3 lib/connect.js requires 'node:net'; next build fails on node:assert",
  },
  {
    sdkId: "sdk:nodemailer",
    kind: "mail",
    reason: "Nodemailer sends mail through SMTP connections or local programs.",
    source: "nodemailer 10.6.5 requires 'node:net'; next build fails on node:child_process",
  },
  {
    sdkId: "sdk:sendgrid",
    kind: "mail",
    reason: "The SendGrid client sends mail with an API key.",
    source:
      "@sendgrid/helpers 8.0.0 classes/attachment.js requires 'fs'; next build fails: Can't resolve 'fs'",
  },
  {
    sdkId: "sdk:resend",
    kind: "mail",
    reason:
      "The Resend client sends mail with an API key, and the Resend API refuses browser calls.",
    source: "https://resend.com/docs/knowledge-base/how-do-i-fix-cors-issues",
  },
  {
    sdkId: "sdk:postmark",
    kind: "mail",
    reason:
      "The Postmark client sends mail with a server token, and the Postmark API refuses browser calls.",
    source: "https://postmarkapp.com/support/article/1179-what-does-a-cors-error-mean",
  },
  {
    sdkId: "sdk:twilio",
    kind: "node-only",
    reason:
      "The Twilio client needs Node's file and network modules, which the browser build cannot provide.",
    source:
      "twilio 6.4.0 lib/base/RequestClient.js requires 'fs'; next build fails: Can't resolve 'net'",
  },
];

const RULE_BY_SDK_ID: ReadonlyMap<string, ServerClientRule> = new Map(
  SERVER_CLIENT_RULES.map((rule) => [rule.sdkId, rule]),
);

export function findServerClientRule(sdkId: string): ServerClientRule | undefined {
  return RULE_BY_SDK_ID.get(sdkId);
}

/** True when a run-time use of these names from the package proves server code. */
export function isServerClientUse(sdkId: string, symbols: readonly string[]): boolean {
  const rule = RULE_BY_SDK_ID.get(sdkId);
  if (!rule) return false;
  if (!rule.exports) return true;
  return symbols.some((symbol) => rule.exports?.includes(symbol));
}

/** Exports of the package that prove server code, or undefined when any run-time use does. */
export function serverClientExports(sdkId: string): readonly string[] | undefined {
  return RULE_BY_SDK_ID.get(sdkId)?.exports;
}

/**
 * Node's own modules that the browser build cannot provide. Next.js gives client bundles a
 * browser replacement only for: assert, buffer, constants, crypto, domain, http, https, os,
 * path, punycode, process, querystring, stream, string_decoder, sys, timers, tty, util, vm,
 * zlib, events, setImmediate, and url through an alias. Every other Node module fails the build.
 * Source: next 15.5.8 dist/build/webpack-config.js, client resolve.fallback (lines 1470 to 1518).
 * Modules that exist only with the "node:" prefix (node:sqlite, node:test, node:sea) count too.
 * A "node:" prefix on a module that has a replacement is not counted, because only some build
 * tools reject the prefix.
 */
export const NODE_MODULES_WITHOUT_BROWSER_BUILD: ReadonlySet<string> = new Set([
  "async_hooks",
  "child_process",
  "cluster",
  "dgram",
  "diagnostics_channel",
  "dns",
  "fs",
  "http2",
  "inspector",
  "module",
  "net",
  "perf_hooks",
  "readline",
  "repl",
  "tls",
  "trace_events",
  "v8",
  "wasi",
  "worker_threads",
]);

const PREFIX_ONLY_NODE_MODULES: ReadonlySet<string> = new Set(["sqlite", "test", "sea"]);

/**
 * Further Node module paths that the browser build cannot provide, matched by their full path.
 * Each one is in Node's own module list (node 24 `module.builtinModules`) and has no entry in the
 * client resolve.fallback above: the replacement for "stream" does not provide "stream/promises".
 * A next 15.5.8 webpack build of a client file that imports each one fails with "Module not
 * found: Can't resolve".
 */
export const NODE_MODULE_PATHS_WITHOUT_BROWSER_BUILD: ReadonlySet<string> = new Set([
  "assert/strict",
  "console",
  "path/posix",
  "path/win32",
  "stream/consumers",
  "stream/promises",
  "stream/web",
  "timers/promises",
  "util/types",
  "_http_agent",
  "_http_client",
  "_http_common",
  "_http_incoming",
  "_http_outgoing",
  "_http_server",
  "_stream_duplex",
  "_stream_passthrough",
  "_stream_readable",
  "_stream_transform",
  "_stream_wrap",
  "_stream_writable",
  "_tls_common",
  "_tls_wrap",
]);

export function isNodeModuleWithoutBrowserBuild(specifier: string): boolean {
  const hasPrefix = specifier.startsWith("node:");
  const name = hasPrefix ? specifier.slice("node:".length) : specifier;
  const base = name.split("/")[0] ?? name;
  return (
    NODE_MODULES_WITHOUT_BROWSER_BUILD.has(base) ||
    NODE_MODULE_PATHS_WITHOUT_BROWSER_BUILD.has(name) ||
    (hasPrefix && PREFIX_ONLY_NODE_MODULES.has(base))
  );
}
