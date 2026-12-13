var __defProp = Object.defineProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// src/main.ts
import path10 from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";

// ../packages/graph-ir/dist/helper-rule.js
var HELPER_NAME_PATTERNS = [
  /(^|\/)(utils?|helpers?|common|shared|constants?|types?|logger|logging|formatters?|cn)(\/|\.|$)/i,
  /(^|\/)components\/ui\//i,
  /(^|\/)ui\/primitives?\//i
];
var HELPER_MIN_IMPORTERS = 8;
var HELPER_IMPORTER_RATIO = 0.05;
var PROTECTED_KINDS = /* @__PURE__ */ new Set([
  "app",
  "domain",
  "route",
  "api_route",
  "server_action",
  "db_table",
  "external_sdk"
]);
var NON_CODE_KINDS = /* @__PURE__ */ new Set(["db_table", "external_sdk", "domain", "app"]);
function matchesHelperName(filePath) {
  return HELPER_NAME_PATTERNS.some((pattern) => pattern.test(filePath));
}
function codeNodeCount(nodes) {
  return nodes.filter((node) => !NON_CODE_KINDS.has(node.kind)).length;
}
function helperImporterThreshold(codeNodes) {
  return Math.max(HELPER_MIN_IMPORTERS, Math.ceil(codeNodes * HELPER_IMPORTER_RATIO));
}
function importerCounts(ir) {
  const counts = /* @__PURE__ */ new Map();
  for (const node of ir.nodes)
    counts.set(node.id, 0);
  for (const edge of ir.edges) {
    if (edge.typeOnly === true)
      continue;
    counts.set(edge.target, (counts.get(edge.target) ?? 0) + 1);
  }
  return counts;
}
function isSharedHelper(node, importers, codeNodes) {
  if (PROTECTED_KINDS.has(node.kind))
    return false;
  const candidate = node.filePath ?? node.label;
  if (!matchesHelperName(candidate))
    return false;
  return importers >= helperImporterThreshold(codeNodes);
}
function sharedHelperIds(ir) {
  const counts = importerCounts(ir);
  const codeNodes = codeNodeCount(ir.nodes);
  const ids = /* @__PURE__ */ new Set();
  for (const node of ir.nodes) {
    if (isSharedHelper(node, counts.get(node.id) ?? 0, codeNodes))
      ids.add(node.id);
  }
  return ids;
}

// ../packages/graph-ir/dist/cycles.js
var SOURCE_IMPORT_KINDS = [
  "import",
  // A module imports or re-exports another module.
  "server_action_call"
  // The analyzer labels imports of server action modules this way.
];
function compareLex(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
function detectCycles(ir, options = {}) {
  const allowedKinds = new Set(options.edgeKinds ?? SOURCE_IMPORT_KINDS);
  const excludeUtilities = options.excludeUtilities ?? false;
  const excludedNodeIds = excludeUtilities ? sharedHelperIds(ir) : /* @__PURE__ */ new Set();
  const nodeIds = ir.nodes.map((n) => n.id).filter((id) => !excludedNodeIds.has(id)).sort(compareLex);
  const adjacency = /* @__PURE__ */ new Map();
  const selfLoops = /* @__PURE__ */ new Set();
  for (const id of nodeIds) {
    adjacency.set(id, []);
  }
  const activeEdges = ir.edges.filter((edge) => {
    if (edge.typeOnly === true)
      return false;
    if (!allowedKinds.has(edge.kind)) {
      return false;
    }
    if (excludedNodeIds.has(edge.source) || excludedNodeIds.has(edge.target)) {
      return false;
    }
    return adjacency.has(edge.source) && adjacency.has(edge.target);
  });
  for (const edge of activeEdges) {
    if (edge.source === edge.target) {
      selfLoops.add(edge.source);
    }
    const list = adjacency.get(edge.source);
    if (list) {
      list.push(edge.target);
    }
  }
  for (const list of adjacency.values()) {
    list.sort(compareLex);
  }
  const indices = /* @__PURE__ */ new Map();
  const onStack = /* @__PURE__ */ new Set();
  const stack = [];
  const frames = [];
  const rawSccs = [];
  function discover(id) {
    const index = indices.size;
    indices.set(id, index);
    stack.push(id);
    onStack.add(id);
    frames.push({ id, low: index, neighbors: (adjacency.get(id) ?? []).values() });
  }
  for (const id of nodeIds) {
    if (indices.has(id))
      continue;
    discover(id);
    for (let frame = frames.at(-1); frame; frame = frames.at(-1)) {
      const next = frame.neighbors.next();
      if (!next.done) {
        const index = indices.get(next.value);
        if (index === void 0) {
          discover(next.value);
        } else if (onStack.has(next.value)) {
          frame.low = Math.min(frame.low, index);
        }
        continue;
      }
      frames.pop();
      const parent = frames.at(-1);
      if (parent)
        parent.low = Math.min(parent.low, frame.low);
      if (frame.low !== indices.get(frame.id))
        continue;
      const component = [];
      while (stack.length > 0) {
        const w = stack.pop();
        if (w === void 0)
          break;
        onStack.delete(w);
        component.push(w);
        if (w === frame.id)
          break;
      }
      if (component.length > 1 || component.length === 1 && selfLoops.has(component[0] ?? "")) {
        component.sort(compareLex);
        rawSccs.push(component);
      }
    }
  }
  rawSccs.sort((a, b) => compareLex(a[0] ?? "", b[0] ?? ""));
  const nodeToScc = /* @__PURE__ */ new Map();
  for (let i = 0; i < rawSccs.length; i++) {
    const scc = rawSccs[i];
    if (!scc)
      continue;
    for (const id of scc) {
      nodeToScc.set(id, i);
    }
  }
  const cycleEdgeIds = activeEdges.filter((edge) => {
    const srcScc = nodeToScc.get(edge.source);
    const tgtScc = nodeToScc.get(edge.target);
    return srcScc !== void 0 && srcScc === tgtScc;
  }).map((edge) => edge.id).sort(compareLex);
  return {
    hasCycles: rawSccs.length > 0,
    cycles: rawSccs,
    cycleEdgeIds
  };
}

// ../packages/graph-ir/dist/blast-radius.js
var sensitivePrefixes = [
  "auth",
  // Checks identity and access.
  "middleware",
  // Applies request checks before handlers run.
  "proxy",
  // Forwards requests across trust boundaries.
  "billing",
  // Determines customer charges.
  "payment",
  // Handles money transfers, including payments modules.
  "stripe",
  // Integrates with the payment processor.
  "security",
  // Enforces security controls.
  "rbac",
  // Grants access based on roles.
  "session"
  // Maintains signed-in user state.
];
var sensitivePrefix = new RegExp(`^(${sensitivePrefixes.join("|")})`, "i");
var firstWordExceptions = /* @__PURE__ */ new Set([
  "author",
  // A person who wrote something.
  "authors",
  // A list of writers.
  "authoring",
  // The activity of writing.
  "authored",
  // Describes who wrote something.
  "authorship",
  // Attribution of written work.
  "stripes",
  // A visual pattern.
  "striped",
  // Describes a striped appearance.
  "proxyquire"
  // A test helper for replacing dependencies.
]);
function hasSensitiveName(filePath) {
  return filePath.split("/").some((part) => {
    if (!sensitivePrefix.test(part))
      return false;
    const [firstWord] = part.split(new RegExp("[^\\p{L}]|(?<=\\p{Ll})(?=\\p{Lu})|(?<=\\p{Lu})(?=\\p{Lu}\\p{Ll})", "u"), 1);
    return !firstWordExceptions.has(firstWord?.toLowerCase() ?? "");
  });
}
function compareLex2(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
function describeQueryRisk(riskLevel, riskDependsOnLikelyQueries) {
  return riskDependsOnLikelyQueries ? `The ${riskLevel} risk level depends on a likely database query that is not proven.` : `Likely database queries are not proven. Other evidence is enough for the ${riskLevel} risk level.`;
}
function computeBlastRadius(ir, options) {
  const nodeMap = /* @__PURE__ */ new Map();
  for (const node of ir.nodes) {
    nodeMap.set(node.id, node);
  }
  const changedNodeIds = [...new Set(options.changedNodeIds)].filter((id) => nodeMap.has(id)).sort(compareLex2);
  const forwardAdj = /* @__PURE__ */ new Map();
  const reverseAdj = /* @__PURE__ */ new Map();
  const typeReverseAdj = /* @__PURE__ */ new Map();
  const queryEdges = /* @__PURE__ */ new Map();
  let hasLikelyQuery = false;
  for (const edge of ir.edges) {
    const srcNode = nodeMap.get(edge.source);
    const tgtNode = nodeMap.get(edge.target);
    if (!srcNode || !tgtNode)
      continue;
    if (edge.typeOnly === true) {
      const tList = typeReverseAdj.get(edge.target) ?? [];
      tList.push(edge);
      typeReverseAdj.set(edge.target, tList);
      continue;
    }
    const fList = forwardAdj.get(edge.source) ?? [];
    fList.push(edge);
    forwardAdj.set(edge.source, fList);
    const rList = reverseAdj.get(edge.target) ?? [];
    rList.push(edge);
    reverseAdj.set(edge.target, rList);
    if (edge.kind === "db_query" && tgtNode.kind === "db_table") {
      queryEdges.set(edge.id, edge);
      if (edge.confidence === "inferred")
        hasLikelyQuery = true;
    }
  }
  const measure = (excluded) => measureImpact(nodeMap, changedNodeIds, options, forwardAdj, reverseAdj, excluded);
  const result = measure();
  const buildTimeImpact = typeReverseAdj.size > 0 ? measureBuildTimeImpact(changedNodeIds, reverseAdj, typeReverseAdj, result, options.maxUpstreamHops, () => measureImpact(nodeMap, changedNodeIds, { changedNodeIds }, forwardAdj, reverseAdj)) : void 0;
  if (buildTimeImpact)
    result.buildTimeImpact = buildTimeImpact;
  if (!hasLikelyQuery || !result.impactedTables.length)
    return result;
  const links = [];
  const likelyEdges = /* @__PURE__ */ new Set();
  for (const edgeId of result.subgraphEdgeIds) {
    const edge = queryEdges.get(edgeId);
    if (!edge)
      continue;
    const likely = edge.confidence === "inferred";
    if (likely)
      likelyEdges.add(edgeId);
    links.push({
      edgeId,
      sourceId: edge.source,
      tableId: edge.target,
      confidence: likely ? "likely" : "certain"
    });
  }
  if (!likelyEdges.size)
    return result;
  const independent = measure(likelyEdges);
  const independentTables = new Set(independent.impactedTables);
  const riskDependsOnLikelyQueries = result.riskLevel !== independent.riskLevel;
  result.tableQueryEvidence = {
    links,
    likelyOnlyTableIds: result.impactedTables.filter((id) => !independentTables.has(id)),
    riskDependsOnLikelyQueries,
    riskNote: describeQueryRisk(result.riskLevel, riskDependsOnLikelyQueries)
  };
  return result;
}
function describeBuildTimeImpact(count) {
  if (count === 0) {
    return "The step limit stopped the walk before it reached any file that depends on the change only through imports of types.";
  }
  return `${count} ${count === 1 ? "file depends" : "files depend"} on the change only through imports of types. This is a build-time impact. The change can break their build, but it does not change what runs, so it does not raise the risk level.`;
}
function collectBuildTimeCallers(changedNodeIds, reverseAdj, typeReverseAdj, runtimeImpact, maxHops) {
  const impactByNodeId = /* @__PURE__ */ Object.create(null);
  const edgeIds = /* @__PURE__ */ new Set();
  const queue = changedNodeIds.map((id) => ({ id, hops: 0 }));
  const visited = new Set(changedNodeIds);
  for (const { id, hops } of queue) {
    if (maxHops !== void 0 && hops >= maxHops)
      continue;
    for (const edge of [...reverseAdj.get(id) ?? [], ...typeReverseAdj.get(id) ?? []]) {
      const next = edge.source;
      if (!runtimeImpact[next])
        edgeIds.add(edge.id);
      if (visited.has(next))
        continue;
      visited.add(next);
      if (!runtimeImpact[next])
        impactByNodeId[next] = { direction: "upstream", hops: hops + 1 };
      queue.push({ id: next, hops: hops + 1 });
    }
  }
  return { impactByNodeId, edgeIds };
}
function measureBuildTimeImpact(changedNodeIds, reverseAdj, typeReverseAdj, runtime, maxHops, measureWholeRuntime) {
  const { impactByNodeId, edgeIds } = collectBuildTimeCallers(changedNodeIds, reverseAdj, typeReverseAdj, runtime.impactByNodeId, maxHops);
  const truncated = maxHops !== void 0 && Object.keys(collectBuildTimeCallers(changedNodeIds, reverseAdj, typeReverseAdj, measureWholeRuntime().impactByNodeId, void 0).impactByNodeId).some((id) => !impactByNodeId[id]);
  const nodeIds = Object.keys(impactByNodeId).sort(compareLex2);
  if (!nodeIds.length && !truncated)
    return void 0;
  return {
    nodeIds,
    edgeIds: [...edgeIds].sort(compareLex2),
    impactByNodeId,
    ...maxHops !== void 0 && { hopLimit: { maxHops, truncated } },
    note: describeBuildTimeImpact(nodeIds.length)
  };
}
function measureImpact(nodeMap, changedNodeIds, options, forwardAdj, reverseAdj, excluded) {
  const impactByNodeId = /* @__PURE__ */ Object.create(null);
  const subgraphEdgeIdSet = /* @__PURE__ */ new Set();
  for (const id of changedNodeIds) {
    impactByNodeId[id] = { direction: "changed", hops: 0 };
  }
  function walk(direction, maxHops) {
    const adjacency = direction === "upstream" ? reverseAdj : forwardAdj;
    const endpoint = direction === "upstream" ? "source" : "target";
    const queue = changedNodeIds.map((id) => ({ id, hops: 0 }));
    const visited = new Set(changedNodeIds);
    const frontier = [];
    for (const { id, hops } of queue) {
      const edges = adjacency.get(id);
      if (!edges)
        continue;
      if (maxHops !== void 0 && hops >= maxHops) {
        frontier.push(edges);
        continue;
      }
      for (const edge of edges) {
        if (excluded?.has(edge.id))
          continue;
        subgraphEdgeIdSet.add(edge.id);
        const next = edge[endpoint];
        if (visited.has(next))
          continue;
        visited.add(next);
        impactByNodeId[next] ??= { direction, hops: hops + 1 };
        queue.push({ id: next, hops: hops + 1 });
      }
    }
    return () => {
      if (maxHops === void 0)
        return void 0;
      for (const edges of frontier) {
        for (const edge of edges) {
          if (excluded?.has(edge.id))
            continue;
          if (!subgraphEdgeIdSet.has(edge.id))
            return { maxHops, truncated: true };
          const next = edge[endpoint];
          if (visited.has(next))
            continue;
          visited.add(next);
          const covered = adjacency.get(next);
          if (covered)
            frontier.push(covered);
        }
      }
      return { maxHops, truncated: false };
    };
  }
  const upstreamLimit = walk("upstream", options.maxUpstreamHops);
  const downstreamLimit = walk("downstream", options.maxDownstreamHops);
  const upstream = upstreamLimit();
  const downstream = downstreamLimit();
  const subgraphNodeIds = Object.keys(impactByNodeId).sort(compareLex2);
  const impactedRoutes = [];
  const impactedApiRoutes = [];
  const impactedTables = [];
  const impactedExternals = [];
  const domainSet = /* @__PURE__ */ new Set();
  let touchesSensitivePath = false;
  for (const id of subgraphNodeIds) {
    const node = nodeMap.get(id);
    if (!node)
      continue;
    if (node.domainId) {
      domainSet.add(node.domainId);
    }
    if (!touchesSensitivePath && node.filePath && hasSensitiveName(node.filePath)) {
      touchesSensitivePath = true;
    }
    if (node.kind === "route") {
      impactedRoutes.push(id);
    } else if (node.kind === "api_route" || node.kind === "server_action") {
      impactedApiRoutes.push(id);
    } else if (node.kind === "db_table") {
      impactedTables.push(id);
    } else if (node.kind === "external_sdk") {
      impactedExternals.push(id);
    }
  }
  const crossedDomains = [...domainSet].sort(compareLex2);
  const totalRouteSurfaces = impactedRoutes.length + impactedApiRoutes.length;
  let riskLevel = "low";
  if (impactedTables.length > 0 || touchesSensitivePath || crossedDomains.length >= 3 || totalRouteSurfaces >= 3) {
    riskLevel = "high";
  } else if (crossedDomains.length >= 2 || totalRouteSurfaces >= 1 || impactedExternals.length >= 1) {
    riskLevel = "medium";
  }
  return {
    ...upstream || downstream ? { hopLimits: { ...upstream && { upstream }, ...downstream && { downstream } } } : {},
    changedNodeIds,
    impactByNodeId,
    impactedRoutes: impactedRoutes.sort(compareLex2),
    impactedApiRoutes: impactedApiRoutes.sort(compareLex2),
    impactedTables: impactedTables.sort(compareLex2),
    impactedExternals: impactedExternals.sort(compareLex2),
    crossedDomains,
    subgraphNodeIds,
    subgraphEdgeIds: [...subgraphEdgeIdSet].sort(compareLex2),
    riskLevel
  };
}

// ../packages/graph-ir/dist/server-code-rule.js
var PRISMA_ADAPTER_CLASSES = [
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
  "PrismaMssql"
];
var SERVER_CLIENT_RULES = [
  {
    sdkId: "sdk:prisma",
    kind: "database",
    exports: ["PrismaClient", ...PRISMA_ADAPTER_CLASSES],
    reason: "PrismaClient and the Prisma driver adapters open database connections. Enums, types and the Prisma namespace come from Prisma's browser build and hold no database code.",
    source: "@prisma/client 6.19.1 browser build throws 'PrismaClient is unable to run in this browser environment'; adapter class names from the type declarations of @prisma/adapter-* 7.10.1 and @prisma/adapter-libsql 6.16.1; next build of a Prisma 7 client with @prisma/adapter-pg fails: Can't resolve 'fs'"
  },
  {
    sdkId: "sdk:drizzle",
    kind: "database",
    exports: ["drizzle"],
    reason: "drizzle() connects to the database through a driver. Query helpers and table builders hold no driver.",
    source: "https://orm.drizzle.team/docs/get-started-postgresql (drizzle() takes the connection); next build with drizzle('postgres://...') fails: Can't resolve 'dns'"
  },
  {
    sdkId: "sdk:kysely",
    kind: "database",
    exports: ["Kysely"],
    reason: "A Kysely instance runs queries through a database dialect and its driver.",
    source: "https://kysely.dev/docs/getting-started (new Kysely({ dialect }))"
  },
  {
    sdkId: "sdk:postgres",
    kind: "database",
    reason: "PostgreSQL drivers open network connections with database credentials.",
    source: "pg 8.23.1 lib/connection-parameters.js requires 'dns'; next build fails: Can't resolve 'dns'"
  },
  {
    sdkId: "sdk:mysql",
    kind: "database",
    reason: "mysql2 opens network connections with database credentials.",
    source: "mysql2 3.26.3 requires 'tls'; next build fails on node:diagnostics_channel"
  },
  {
    sdkId: "sdk:mongodb",
    kind: "database",
    reason: "MongoDB drivers open network connections with database credentials.",
    source: "mongodb 7.10.0 requires 'fs'; next build fails: Can't resolve 'net'"
  },
  {
    sdkId: "sdk:neon",
    kind: "database",
    reason: "The Neon driver runs SQL with the database connection string.",
    source: "https://neon.com/docs/serverless/serverless-driver (browser warning: running SQL from client-side code can expose your database to misuse)"
  },
  {
    sdkId: "sdk:planetscale",
    kind: "database",
    reason: "The PlanetScale driver connects with a database username and password.",
    source: "@planetscale/database 2.0.0 README (connect({ host, username, password }))"
  },
  {
    sdkId: "sdk:turso",
    kind: "database",
    reason: "The libSQL client connects with a database auth token.",
    source: "@libsql/client 0.18.0 README (createClient({ url, authToken }))"
  },
  {
    sdkId: "sdk:typeorm",
    kind: "database",
    reason: "TypeORM opens database connections through Node drivers.",
    source: "typeorm 1.1.4 requires 'fs'; next build fails: Can't resolve 'expo-sqlite'"
  },
  {
    sdkId: "sdk:knex",
    kind: "database",
    reason: "Knex opens database connections through Node drivers.",
    source: "knex 3.3.0 requires 'fs'; next build fails: Can't resolve 'mariadb/callback'"
  },
  {
    sdkId: "sdk:sqlite",
    kind: "database",
    reason: "SQLite drivers read database files through native Node code.",
    source: "better-sqlite3 13.2.0 and sqlite3 6.0.1 are native modules that require 'fs'; next build fails: Can't resolve 'fs'"
  },
  {
    sdkId: "sdk:sequelize",
    kind: "database",
    reason: "Sequelize opens database connections through Node drivers.",
    source: "sequelize 6.37.8 requires 'fs'; next build fails: Can't resolve 'fs'"
  },
  {
    sdkId: "sdk:mssql",
    kind: "database",
    reason: "SQL Server drivers open network connections with database credentials.",
    source: "tedious 20.4.4 lib/connection.js requires 'tls'; next build fails: Can't resolve 'tls'"
  },
  {
    sdkId: "sdk:oracle",
    kind: "database",
    reason: "The Oracle driver opens network connections with database credentials.",
    source: "oracledb 26.1.0 lib/thin/sqlnet/ezTls.js requires 'net'; next build fails: Can't resolve 'oracledb'"
  },
  {
    sdkId: "sdk:clickhouse",
    kind: "database",
    reason: "The ClickHouse Node client connects with database credentials through Node's network modules.",
    source: "@clickhouse/client 1.25.0 requires 'crypto', 'stream' and 'zlib'; next build fails on node:os"
  },
  {
    sdkId: "sdk:elasticsearch",
    kind: "database",
    reason: "The Elasticsearch client connects with cluster credentials through Node's network modules.",
    source: "@elastic/transport 9.6.2 requires 'node:net'; next build fails on node:assert"
  },
  {
    sdkId: "sdk:firebase-admin",
    kind: "database",
    reason: "Firebase Admin uses service account credentials with full access to the project.",
    source: "firebase-admin 14.6.0 requires 'http2'; next build fails: Can't resolve 'fs'"
  },
  {
    sdkId: "sdk:redis",
    kind: "database",
    reason: "Redis clients open network connections with database credentials.",
    source: "ioredis 6.1.1 requires 'net'; next build of redis and ioredis fails: Can't resolve 'net' / 'dns'"
  },
  {
    sdkId: "sdk:upstash-redis",
    kind: "database",
    reason: "The Upstash Redis client sends the database token with every request.",
    source: "https://upstash.com/docs/redis/features/restapi ('Do not expose your Standard token publicly')"
  },
  {
    sdkId: "sdk:bullmq",
    kind: "queue",
    reason: "BullMQ runs queues over a Redis connection.",
    source: "bullmq 6.7.13 requires 'node:child_process'; next build fails"
  },
  {
    sdkId: "sdk:kafka",
    kind: "queue",
    reason: "The Kafka client opens network connections to the brokers.",
    source: "kafkajs 2.2.4 src/network/socketFactory.js requires 'net'; next build fails: Can't resolve 'net'"
  },
  {
    sdkId: "sdk:amqp",
    kind: "queue",
    reason: "The AMQP client opens network connections to the message broker.",
    source: "amqplib 2.4.3 lib/connect.js requires 'node:net'; next build fails on node:assert"
  },
  {
    sdkId: "sdk:nodemailer",
    kind: "mail",
    reason: "Nodemailer sends mail through SMTP connections or local programs.",
    source: "nodemailer 10.6.5 requires 'node:net'; next build fails on node:child_process"
  },
  {
    sdkId: "sdk:sendgrid",
    kind: "mail",
    reason: "The SendGrid client sends mail with an API key.",
    source: "@sendgrid/helpers 8.0.0 classes/attachment.js requires 'fs'; next build fails: Can't resolve 'fs'"
  },
  {
    sdkId: "sdk:resend",
    kind: "mail",
    reason: "The Resend client sends mail with an API key, and the Resend API refuses browser calls.",
    source: "https://resend.com/docs/knowledge-base/how-do-i-fix-cors-issues"
  },
  {
    sdkId: "sdk:postmark",
    kind: "mail",
    reason: "The Postmark client sends mail with a server token, and the Postmark API refuses browser calls.",
    source: "https://postmarkapp.com/support/article/1179-what-does-a-cors-error-mean"
  },
  {
    sdkId: "sdk:twilio",
    kind: "node-only",
    reason: "The Twilio client needs Node's file and network modules, which the browser build cannot provide.",
    source: "twilio 6.4.0 lib/base/RequestClient.js requires 'fs'; next build fails: Can't resolve 'net'"
  }
];
var RULE_BY_SDK_ID = new Map(SERVER_CLIENT_RULES.map((rule) => [rule.sdkId, rule]));
function isServerClientUse(sdkId, symbols) {
  const rule = RULE_BY_SDK_ID.get(sdkId);
  if (!rule)
    return false;
  if (!rule.exports)
    return true;
  return symbols.some((symbol) => rule.exports?.includes(symbol));
}
function serverClientExports(sdkId) {
  return RULE_BY_SDK_ID.get(sdkId)?.exports;
}
var NODE_MODULES_WITHOUT_BROWSER_BUILD = /* @__PURE__ */ new Set([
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
  "worker_threads"
]);
var PREFIX_ONLY_NODE_MODULES = /* @__PURE__ */ new Set(["sqlite", "test", "sea"]);
var NODE_MODULE_PATHS_WITHOUT_BROWSER_BUILD = /* @__PURE__ */ new Set([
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
  "_tls_wrap"
]);
function isNodeModuleWithoutBrowserBuild(specifier) {
  const hasPrefix = specifier.startsWith("node:");
  const name = hasPrefix ? specifier.slice("node:".length) : specifier;
  const base = name.split("/")[0] ?? name;
  return NODE_MODULES_WITHOUT_BROWSER_BUILD.has(base) || NODE_MODULE_PATHS_WITHOUT_BROWSER_BUILD.has(name) || hasPrefix && PREFIX_ONLY_NODE_MODULES.has(base);
}

// ../packages/graph-ir/dist/health-score.js
var TEST_OR_STORY_PATH_RE = /\.(?:test|spec|stories|story|e2e)\.[cm]?[tj]sx?$|(^|\/)(?:__tests__|__mocks__|tests?|e2e|cypress|playwright|fixtures?|mocks?|testcontainers?|test-server|app-tests|seeds?|stories|storybook)(\/|$)/i;
function compareLex3(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
function isTestOrStoryNode(node) {
  const filePath = node.filePath ?? "";
  return filePath.length > 0 && TEST_OR_STORY_PATH_RE.test(filePath);
}
var APP_ROUTER_ROUTE_FILE_RE = /^app\/(?:(?!_)[^/]*\/)*(?:layout|page|loading|not-found|error|global-error|template|default|forbidden|unauthorized)\.(?:tsx|ts|jsx|js)$/;
var PAGES_ROUTER_ROUTE_FILE_RE = /^pages\/(?!api\/).*\.(?:tsx|ts|jsx|js)$/;
function isRouteFile(node) {
  const segments = (node.filePath ?? "").split("/");
  return segments.some((segment, index) => {
    if (segment !== "app" && segment !== "pages")
      return false;
    const folder = segments.slice(0, index).join("/");
    if (folder.length > 0 && TEST_OR_STORY_PATH_RE.test(`${folder}/`))
      return false;
    const routePath = segments.slice(index).join("/");
    return APP_ROUTER_ROUTE_FILE_RE.test(routePath) || PAGES_ROUTER_ROUTE_FILE_RE.test(routePath);
  });
}
function formatNodeRef(node, fallbackId) {
  if (!node)
    return fallbackId;
  return node.filePath ?? node.label ?? node.id;
}
function joinList(items) {
  if (items.length === 0)
    return "";
  if (items.length === 1)
    return items[0] ?? "";
  if (items.length === 2)
    return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}
function isRuntimeServerClientUse(edge) {
  return edge.kind === "sdk_call" && edge.typeOnly !== true && isServerClientUse(edge.target, edge.symbols);
}
function collectServerCodeEvidence(graph, nodeMap) {
  const tablesBySource = /* @__PURE__ */ new Map();
  const serverClientsBySource = /* @__PURE__ */ new Map();
  for (const edge of graph.edges) {
    if (edge.typeOnly === true)
      continue;
    if (edge.kind === "db_query") {
      const tableLabel = nodeMap.get(edge.target)?.label ?? edge.target.replace(/^table:/, "");
      const tables = tablesBySource.get(edge.source) ?? {
        certain: /* @__PURE__ */ new Set(),
        likely: /* @__PURE__ */ new Set()
      };
      tables[edge.confidence === "inferred" ? "likely" : "certain"].add(tableLabel);
      tablesBySource.set(edge.source, tables);
    } else if (isRuntimeServerClientUse(edge)) {
      const set = serverClientsBySource.get(edge.source) ?? /* @__PURE__ */ new Set();
      set.add(nodeMap.get(edge.target)?.label ?? edge.target);
      serverClientsBySource.set(edge.source, set);
    }
  }
  return { tablesBySource, serverClientsBySource };
}
function serverCodeConfidence(node, evidence) {
  const tables = evidence.tablesBySource.get(node.id);
  if (node.serverOnly || evidence.serverClientsBySource.has(node.id) || tables?.certain.size)
    return "deterministic";
  return tables?.likely.size ? "inferred" : void 0;
}
function marksTypeOnlyLinks(graph) {
  return graph.schemaVersion !== "1.0.0";
}
function detectClientToServerLeaks(graph) {
  const marked = marksTypeOnlyLinks(graph);
  return collectClientToServerLeaks(graph).filter((found) => marked || found.isOwnDatabaseCall).map((found) => found.leak);
}
var DATABASE_CALL_SYMBOL_RE = /^[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*$/;
function isOwnDatabaseCall(edge) {
  return edge.kind === "db_query" && edge.symbols.some((s) => DATABASE_CALL_SYMBOL_RE.test(s));
}
function describeLikelyQueries(likely, certain) {
  const note = likely.length === 1 ? `The query to ${likely[0]} is likely, not proven.` : `The queries to ${joinList(likely)} are likely, not proven.`;
  const both = likely.filter((table) => certain?.has(table));
  return both.length ? `${note} There is also a proven query to ${joinList(both)}.` : note;
}
function marksNoServerCallReached(edge) {
  return edge.kind === "import" && edge.namesReachNoServerCall === true;
}
function collectClientToServerLeaks(graph) {
  const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
  const evidence = collectServerCodeEvidence(graph, nodeMap);
  const leakByPair = /* @__PURE__ */ new Map();
  for (const edge of graph.edges) {
    if (edge.kind !== "import" && edge.kind !== "db_query" && edge.kind !== "sdk_call") {
      continue;
    }
    if (edge.typeOnly === true)
      continue;
    const src = nodeMap.get(edge.source);
    const tgt = nodeMap.get(edge.target);
    if (!src || !tgt)
      continue;
    if (src.directive !== "use_client" || isTestOrStoryNode(src) && !isRouteFile(src))
      continue;
    if (tgt.kind === "server_action" || tgt.directive === "use_client")
      continue;
    let reason = null;
    if (edge.kind === "sdk_call") {
      if (isRuntimeServerClientUse(edge)) {
        reason = "server_sdk";
      }
    } else if (tgt.kind === "db_table") {
      reason = "db_table";
    } else if (tgt.kind === "api_route") {
      reason = "api_route";
    } else if (serverCodeConfidence(tgt, evidence)) {
      reason = "server_module";
    }
    if (!reason)
      continue;
    const pairKey = `${src.id}->${tgt.id}`;
    const found = leakByPair.get(pairKey);
    const symbols = [...new Set(edge.symbols)].sort(compareLex3);
    if (found) {
      const existing = found.leak;
      found.importsTable ||= reason === "db_table" && edge.kind === "import";
      existing.symbols = [.../* @__PURE__ */ new Set([...existing.symbols, ...symbols])].sort(compareLex3);
      if (edge.line !== void 0 && (existing.line === void 0 || edge.line < existing.line)) {
        existing.line = edge.line;
      }
      found.isOwnDatabaseCall ||= isOwnDatabaseCall(edge);
      found.namesReachNoServerCall &&= marksNoServerCallReached(edge);
      continue;
    }
    const direct = tgt.kind === "db_table";
    const queries = evidence.tablesBySource.get(direct ? src.id : tgt.id);
    const targetTables = direct ? [tgt.label] : [.../* @__PURE__ */ new Set([...queries?.certain ?? [], ...queries?.likely ?? []])].sort(compareLex3);
    const targetServerClients = [
      ...evidence.serverClientsBySource.get(tgt.id) ?? /* @__PURE__ */ new Set()
    ].sort(compareLex3);
    leakByPair.set(pairKey, {
      leak: {
        sourceNodeId: src.id,
        sourceRef: formatNodeRef(src, src.id),
        targetNodeId: tgt.id,
        targetRef: formatNodeRef(tgt, tgt.id),
        edgeKind: edge.kind,
        reason,
        symbols,
        ...edge.line !== void 0 ? { line: edge.line } : {},
        targetTables,
        targetServerClients,
        targetServerOnlyMark: tgt.serverOnly === true
      },
      isOwnDatabaseCall: isOwnDatabaseCall(edge),
      importsTable: reason === "db_table" && edge.kind === "import",
      namesReachNoServerCall: marksNoServerCallReached(edge)
    });
  }
  for (const { leak, importsTable } of leakByPair.values()) {
    const direct = leak.reason === "db_table";
    const queries = evidence.tablesBySource.get(direct ? leak.sourceNodeId : leak.targetNodeId);
    if (!queries?.likely.size)
      continue;
    const likelyTargets = leak.targetTables.filter((table) => queries.likely.has(table));
    if (!likelyTargets.length)
      continue;
    leak.likelyTargetTables = likelyTargets;
    const provenImport = direct && importsTable && marksTypeOnlyLinks(graph);
    leak.queryNote = describeLikelyQueries(likelyTargets, queries.certain);
    if (provenImport)
      leak.queryNote += " The file also imports the table at run time.";
    const onlyLikely = direct ? !provenImport && !likelyTargets.some((table) => queries.certain.has(table)) : leak.reason === "server_module" && !leak.targetServerOnlyMark && !leak.targetServerClients.length && !queries.certain.size;
    if (onlyLikely) {
      leak.likelyOnly = true;
      leak.queryNote += " This is the only evidence of a leak.";
    } else if (leak.reason === "server_module") {
      const proof = describeServerCodeProof(leak);
      if (proof.length)
        leak.queryNote += ` ${leak.targetRef} is server code because it ${joinList(proof)}.`;
    }
  }
  for (const found of leakByPair.values()) {
    const { leak } = found;
    if (leak.likelyOnly)
      continue;
    if (leak.edgeKind === "import" && nodeMap.get(leak.targetNodeId)?.buildConfigSetsLoader === true) {
      leak.possibleBecause = "build_loader";
    } else if (found.namesReachNoServerCall && leak.reason === "server_module" && !leak.targetServerOnlyMark && leak.targetTables.length === 0) {
      leak.possibleBecause = "names_reach_no_server_call";
    }
    if (leak.possibleBecause)
      leak.likelyOnly = true;
  }
  return [...leakByPair.values()].sort((a, b) => compareLex3(a.leak.sourceRef, b.leak.sourceRef) || compareLex3(a.leak.targetRef, b.leak.targetRef));
}
function describeServerCodeProof(leak, limits = {}) {
  const capped = (items, max) => max === void 0 ? items : items.slice(0, max);
  const cappedWithCount = (items, max) => max === void 0 || items.length <= max ? items : [...items.slice(0, max), `${items.length - max} more`];
  const proof = [];
  const certainTables = leak.targetTables.filter((table) => !leak.likelyTargetTables?.includes(table));
  if (certainTables.length > 0) {
    proof.push(`queries ${joinList(capped(certainTables, limits.tables))}`);
  }
  if (leak.targetServerClients.length > 0) {
    proof.push(`uses the server client ${joinList(cappedWithCount(leak.targetServerClients, limits.clients))}`);
  }
  if (leak.targetServerOnlyMark) {
    proof.push(`can run only on the server (it imports "server-only" or a Node module that browser builds cannot provide)`);
  }
  return proof;
}

// ../packages/graph-ir/dist/install-command.js
var GITTOPO_SOURCE_URL = "https://github.com/reasonbuilds/gittopo-oss.git";
var GITTOPO_CHECKOUT = "~/gittopo-oss";
var GITTOPO_SETUP_COMMAND = `git clone ${GITTOPO_SOURCE_URL} ${GITTOPO_CHECKOUT} && npx -y pnpm@12.26.0 --dir ${GITTOPO_CHECKOUT} install --frozen-lockfile && npx -y pnpm@12.26.0 --dir ${GITTOPO_CHECKOUT} build`;
var GITTOPO_CLI_COMMAND = `node ${GITTOPO_CHECKOUT}/packages/cli/dist/cli.js`;
var GITTOPO_MCP_COMMAND = `node ${GITTOPO_CHECKOUT}/packages/mcp-local/dist/bin.js`;
var GITTOPO_SETUP_HINT = `GitTopo runs from a local build of its source code in \`${GITTOPO_CHECKOUT}\`, its documented location. If that folder is missing, build it once with \`${GITTOPO_SETUP_COMMAND}\`. If GitTopo is built in another folder, put that folder in place of \`${GITTOPO_CHECKOUT}\` in these commands.`;

// ../node_modules/.pnpm/zod@3.25.76/node_modules/zod/v3/external.js
var external_exports = {};
__export(external_exports, {
  BRAND: () => BRAND,
  DIRTY: () => DIRTY,
  EMPTY_PATH: () => EMPTY_PATH,
  INVALID: () => INVALID,
  NEVER: () => NEVER,
  OK: () => OK,
  ParseStatus: () => ParseStatus,
  Schema: () => ZodType,
  ZodAny: () => ZodAny,
  ZodArray: () => ZodArray,
  ZodBigInt: () => ZodBigInt,
  ZodBoolean: () => ZodBoolean,
  ZodBranded: () => ZodBranded,
  ZodCatch: () => ZodCatch,
  ZodDate: () => ZodDate,
  ZodDefault: () => ZodDefault,
  ZodDiscriminatedUnion: () => ZodDiscriminatedUnion,
  ZodEffects: () => ZodEffects,
  ZodEnum: () => ZodEnum,
  ZodError: () => ZodError,
  ZodFirstPartyTypeKind: () => ZodFirstPartyTypeKind,
  ZodFunction: () => ZodFunction,
  ZodIntersection: () => ZodIntersection,
  ZodIssueCode: () => ZodIssueCode,
  ZodLazy: () => ZodLazy,
  ZodLiteral: () => ZodLiteral,
  ZodMap: () => ZodMap,
  ZodNaN: () => ZodNaN,
  ZodNativeEnum: () => ZodNativeEnum,
  ZodNever: () => ZodNever,
  ZodNull: () => ZodNull,
  ZodNullable: () => ZodNullable,
  ZodNumber: () => ZodNumber,
  ZodObject: () => ZodObject,
  ZodOptional: () => ZodOptional,
  ZodParsedType: () => ZodParsedType,
  ZodPipeline: () => ZodPipeline,
  ZodPromise: () => ZodPromise,
  ZodReadonly: () => ZodReadonly,
  ZodRecord: () => ZodRecord,
  ZodSchema: () => ZodType,
  ZodSet: () => ZodSet,
  ZodString: () => ZodString,
  ZodSymbol: () => ZodSymbol,
  ZodTransformer: () => ZodEffects,
  ZodTuple: () => ZodTuple,
  ZodType: () => ZodType,
  ZodUndefined: () => ZodUndefined,
  ZodUnion: () => ZodUnion,
  ZodUnknown: () => ZodUnknown,
  ZodVoid: () => ZodVoid,
  addIssueToContext: () => addIssueToContext,
  any: () => anyType,
  array: () => arrayType,
  bigint: () => bigIntType,
  boolean: () => booleanType,
  coerce: () => coerce,
  custom: () => custom,
  date: () => dateType,
  datetimeRegex: () => datetimeRegex,
  defaultErrorMap: () => en_default,
  discriminatedUnion: () => discriminatedUnionType,
  effect: () => effectsType,
  enum: () => enumType,
  function: () => functionType,
  getErrorMap: () => getErrorMap,
  getParsedType: () => getParsedType,
  instanceof: () => instanceOfType,
  intersection: () => intersectionType,
  isAborted: () => isAborted,
  isAsync: () => isAsync,
  isDirty: () => isDirty,
  isValid: () => isValid,
  late: () => late,
  lazy: () => lazyType,
  literal: () => literalType,
  makeIssue: () => makeIssue,
  map: () => mapType,
  nan: () => nanType,
  nativeEnum: () => nativeEnumType,
  never: () => neverType,
  null: () => nullType,
  nullable: () => nullableType,
  number: () => numberType,
  object: () => objectType,
  objectUtil: () => objectUtil,
  oboolean: () => oboolean,
  onumber: () => onumber,
  optional: () => optionalType,
  ostring: () => ostring,
  pipeline: () => pipelineType,
  preprocess: () => preprocessType,
  promise: () => promiseType,
  quotelessJson: () => quotelessJson,
  record: () => recordType,
  set: () => setType,
  setErrorMap: () => setErrorMap,
  strictObject: () => strictObjectType,
  string: () => stringType,
  symbol: () => symbolType,
  transformer: () => effectsType,
  tuple: () => tupleType,
  undefined: () => undefinedType,
  union: () => unionType,
  unknown: () => unknownType,
  util: () => util,
  void: () => voidType
});

// ../node_modules/.pnpm/zod@3.25.76/node_modules/zod/v3/helpers/util.js
var util;
(function(util2) {
  util2.assertEqual = (_) => {
  };
  function assertIs(_arg) {
  }
  util2.assertIs = assertIs;
  function assertNever(_x) {
    throw new Error();
  }
  util2.assertNever = assertNever;
  util2.arrayToEnum = (items) => {
    const obj = {};
    for (const item of items) {
      obj[item] = item;
    }
    return obj;
  };
  util2.getValidEnumValues = (obj) => {
    const validKeys = util2.objectKeys(obj).filter((k) => typeof obj[obj[k]] !== "number");
    const filtered = {};
    for (const k of validKeys) {
      filtered[k] = obj[k];
    }
    return util2.objectValues(filtered);
  };
  util2.objectValues = (obj) => {
    return util2.objectKeys(obj).map(function(e) {
      return obj[e];
    });
  };
  util2.objectKeys = typeof Object.keys === "function" ? (obj) => Object.keys(obj) : (object) => {
    const keys = [];
    for (const key in object) {
      if (Object.prototype.hasOwnProperty.call(object, key)) {
        keys.push(key);
      }
    }
    return keys;
  };
  util2.find = (arr, checker) => {
    for (const item of arr) {
      if (checker(item))
        return item;
    }
    return void 0;
  };
  util2.isInteger = typeof Number.isInteger === "function" ? (val) => Number.isInteger(val) : (val) => typeof val === "number" && Number.isFinite(val) && Math.floor(val) === val;
  function joinValues(array, separator = " | ") {
    return array.map((val) => typeof val === "string" ? `'${val}'` : val).join(separator);
  }
  util2.joinValues = joinValues;
  util2.jsonStringifyReplacer = (_, value) => {
    if (typeof value === "bigint") {
      return value.toString();
    }
    return value;
  };
})(util || (util = {}));
var objectUtil;
(function(objectUtil2) {
  objectUtil2.mergeShapes = (first, second) => {
    return {
      ...first,
      ...second
      // second overwrites first
    };
  };
})(objectUtil || (objectUtil = {}));
var ZodParsedType = util.arrayToEnum([
  "string",
  "nan",
  "number",
  "integer",
  "float",
  "boolean",
  "date",
  "bigint",
  "symbol",
  "function",
  "undefined",
  "null",
  "array",
  "object",
  "unknown",
  "promise",
  "void",
  "never",
  "map",
  "set"
]);
var getParsedType = (data) => {
  const t = typeof data;
  switch (t) {
    case "undefined":
      return ZodParsedType.undefined;
    case "string":
      return ZodParsedType.string;
    case "number":
      return Number.isNaN(data) ? ZodParsedType.nan : ZodParsedType.number;
    case "boolean":
      return ZodParsedType.boolean;
    case "function":
      return ZodParsedType.function;
    case "bigint":
      return ZodParsedType.bigint;
    case "symbol":
      return ZodParsedType.symbol;
    case "object":
      if (Array.isArray(data)) {
        return ZodParsedType.array;
      }
      if (data === null) {
        return ZodParsedType.null;
      }
      if (data.then && typeof data.then === "function" && data.catch && typeof data.catch === "function") {
        return ZodParsedType.promise;
      }
      if (typeof Map !== "undefined" && data instanceof Map) {
        return ZodParsedType.map;
      }
      if (typeof Set !== "undefined" && data instanceof Set) {
        return ZodParsedType.set;
      }
      if (typeof Date !== "undefined" && data instanceof Date) {
        return ZodParsedType.date;
      }
      return ZodParsedType.object;
    default:
      return ZodParsedType.unknown;
  }
};

// ../node_modules/.pnpm/zod@3.25.76/node_modules/zod/v3/ZodError.js
var ZodIssueCode = util.arrayToEnum([
  "invalid_type",
  "invalid_literal",
  "custom",
  "invalid_union",
  "invalid_union_discriminator",
  "invalid_enum_value",
  "unrecognized_keys",
  "invalid_arguments",
  "invalid_return_type",
  "invalid_date",
  "invalid_string",
  "too_small",
  "too_big",
  "invalid_intersection_types",
  "not_multiple_of",
  "not_finite"
]);
var quotelessJson = (obj) => {
  const json = JSON.stringify(obj, null, 2);
  return json.replace(/"([^"]+)":/g, "$1:");
};
var ZodError = class _ZodError extends Error {
  get errors() {
    return this.issues;
  }
  constructor(issues) {
    super();
    this.issues = [];
    this.addIssue = (sub) => {
      this.issues = [...this.issues, sub];
    };
    this.addIssues = (subs = []) => {
      this.issues = [...this.issues, ...subs];
    };
    const actualProto = new.target.prototype;
    if (Object.setPrototypeOf) {
      Object.setPrototypeOf(this, actualProto);
    } else {
      this.__proto__ = actualProto;
    }
    this.name = "ZodError";
    this.issues = issues;
  }
  format(_mapper) {
    const mapper = _mapper || function(issue) {
      return issue.message;
    };
    const fieldErrors = { _errors: [] };
    const processError = (error) => {
      for (const issue of error.issues) {
        if (issue.code === "invalid_union") {
          issue.unionErrors.map(processError);
        } else if (issue.code === "invalid_return_type") {
          processError(issue.returnTypeError);
        } else if (issue.code === "invalid_arguments") {
          processError(issue.argumentsError);
        } else if (issue.path.length === 0) {
          fieldErrors._errors.push(mapper(issue));
        } else {
          let curr = fieldErrors;
          let i = 0;
          while (i < issue.path.length) {
            const el = issue.path[i];
            const terminal = i === issue.path.length - 1;
            if (!terminal) {
              curr[el] = curr[el] || { _errors: [] };
            } else {
              curr[el] = curr[el] || { _errors: [] };
              curr[el]._errors.push(mapper(issue));
            }
            curr = curr[el];
            i++;
          }
        }
      }
    };
    processError(this);
    return fieldErrors;
  }
  static assert(value) {
    if (!(value instanceof _ZodError)) {
      throw new Error(`Not a ZodError: ${value}`);
    }
  }
  toString() {
    return this.message;
  }
  get message() {
    return JSON.stringify(this.issues, util.jsonStringifyReplacer, 2);
  }
  get isEmpty() {
    return this.issues.length === 0;
  }
  flatten(mapper = (issue) => issue.message) {
    const fieldErrors = {};
    const formErrors = [];
    for (const sub of this.issues) {
      if (sub.path.length > 0) {
        const firstEl = sub.path[0];
        fieldErrors[firstEl] = fieldErrors[firstEl] || [];
        fieldErrors[firstEl].push(mapper(sub));
      } else {
        formErrors.push(mapper(sub));
      }
    }
    return { formErrors, fieldErrors };
  }
  get formErrors() {
    return this.flatten();
  }
};
ZodError.create = (issues) => {
  const error = new ZodError(issues);
  return error;
};

// ../node_modules/.pnpm/zod@3.25.76/node_modules/zod/v3/locales/en.js
var errorMap = (issue, _ctx) => {
  let message;
  switch (issue.code) {
    case ZodIssueCode.invalid_type:
      if (issue.received === ZodParsedType.undefined) {
        message = "Required";
      } else {
        message = `Expected ${issue.expected}, received ${issue.received}`;
      }
      break;
    case ZodIssueCode.invalid_literal:
      message = `Invalid literal value, expected ${JSON.stringify(issue.expected, util.jsonStringifyReplacer)}`;
      break;
    case ZodIssueCode.unrecognized_keys:
      message = `Unrecognized key(s) in object: ${util.joinValues(issue.keys, ", ")}`;
      break;
    case ZodIssueCode.invalid_union:
      message = `Invalid input`;
      break;
    case ZodIssueCode.invalid_union_discriminator:
      message = `Invalid discriminator value. Expected ${util.joinValues(issue.options)}`;
      break;
    case ZodIssueCode.invalid_enum_value:
      message = `Invalid enum value. Expected ${util.joinValues(issue.options)}, received '${issue.received}'`;
      break;
    case ZodIssueCode.invalid_arguments:
      message = `Invalid function arguments`;
      break;
    case ZodIssueCode.invalid_return_type:
      message = `Invalid function return type`;
      break;
    case ZodIssueCode.invalid_date:
      message = `Invalid date`;
      break;
    case ZodIssueCode.invalid_string:
      if (typeof issue.validation === "object") {
        if ("includes" in issue.validation) {
          message = `Invalid input: must include "${issue.validation.includes}"`;
          if (typeof issue.validation.position === "number") {
            message = `${message} at one or more positions greater than or equal to ${issue.validation.position}`;
          }
        } else if ("startsWith" in issue.validation) {
          message = `Invalid input: must start with "${issue.validation.startsWith}"`;
        } else if ("endsWith" in issue.validation) {
          message = `Invalid input: must end with "${issue.validation.endsWith}"`;
        } else {
          util.assertNever(issue.validation);
        }
      } else if (issue.validation !== "regex") {
        message = `Invalid ${issue.validation}`;
      } else {
        message = "Invalid";
      }
      break;
    case ZodIssueCode.too_small:
      if (issue.type === "array")
        message = `Array must contain ${issue.exact ? "exactly" : issue.inclusive ? `at least` : `more than`} ${issue.minimum} element(s)`;
      else if (issue.type === "string")
        message = `String must contain ${issue.exact ? "exactly" : issue.inclusive ? `at least` : `over`} ${issue.minimum} character(s)`;
      else if (issue.type === "number")
        message = `Number must be ${issue.exact ? `exactly equal to ` : issue.inclusive ? `greater than or equal to ` : `greater than `}${issue.minimum}`;
      else if (issue.type === "bigint")
        message = `Number must be ${issue.exact ? `exactly equal to ` : issue.inclusive ? `greater than or equal to ` : `greater than `}${issue.minimum}`;
      else if (issue.type === "date")
        message = `Date must be ${issue.exact ? `exactly equal to ` : issue.inclusive ? `greater than or equal to ` : `greater than `}${new Date(Number(issue.minimum))}`;
      else
        message = "Invalid input";
      break;
    case ZodIssueCode.too_big:
      if (issue.type === "array")
        message = `Array must contain ${issue.exact ? `exactly` : issue.inclusive ? `at most` : `less than`} ${issue.maximum} element(s)`;
      else if (issue.type === "string")
        message = `String must contain ${issue.exact ? `exactly` : issue.inclusive ? `at most` : `under`} ${issue.maximum} character(s)`;
      else if (issue.type === "number")
        message = `Number must be ${issue.exact ? `exactly` : issue.inclusive ? `less than or equal to` : `less than`} ${issue.maximum}`;
      else if (issue.type === "bigint")
        message = `BigInt must be ${issue.exact ? `exactly` : issue.inclusive ? `less than or equal to` : `less than`} ${issue.maximum}`;
      else if (issue.type === "date")
        message = `Date must be ${issue.exact ? `exactly` : issue.inclusive ? `smaller than or equal to` : `smaller than`} ${new Date(Number(issue.maximum))}`;
      else
        message = "Invalid input";
      break;
    case ZodIssueCode.custom:
      message = `Invalid input`;
      break;
    case ZodIssueCode.invalid_intersection_types:
      message = `Intersection results could not be merged`;
      break;
    case ZodIssueCode.not_multiple_of:
      message = `Number must be a multiple of ${issue.multipleOf}`;
      break;
    case ZodIssueCode.not_finite:
      message = "Number must be finite";
      break;
    default:
      message = _ctx.defaultError;
      util.assertNever(issue);
  }
  return { message };
};
var en_default = errorMap;

// ../node_modules/.pnpm/zod@3.25.76/node_modules/zod/v3/errors.js
var overrideErrorMap = en_default;
function setErrorMap(map) {
  overrideErrorMap = map;
}
function getErrorMap() {
  return overrideErrorMap;
}

// ../node_modules/.pnpm/zod@3.25.76/node_modules/zod/v3/helpers/parseUtil.js
var makeIssue = (params) => {
  const { data, path: path11, errorMaps, issueData } = params;
  const fullPath = [...path11, ...issueData.path || []];
  const fullIssue = {
    ...issueData,
    path: fullPath
  };
  if (issueData.message !== void 0) {
    return {
      ...issueData,
      path: fullPath,
      message: issueData.message
    };
  }
  let errorMessage = "";
  const maps = errorMaps.filter((m) => !!m).slice().reverse();
  for (const map of maps) {
    errorMessage = map(fullIssue, { data, defaultError: errorMessage }).message;
  }
  return {
    ...issueData,
    path: fullPath,
    message: errorMessage
  };
};
var EMPTY_PATH = [];
function addIssueToContext(ctx, issueData) {
  const overrideMap = getErrorMap();
  const issue = makeIssue({
    issueData,
    data: ctx.data,
    path: ctx.path,
    errorMaps: [
      ctx.common.contextualErrorMap,
      // contextual error map is first priority
      ctx.schemaErrorMap,
      // then schema-bound map if available
      overrideMap,
      // then global override map
      overrideMap === en_default ? void 0 : en_default
      // then global default map
    ].filter((x) => !!x)
  });
  ctx.common.issues.push(issue);
}
var ParseStatus = class _ParseStatus {
  constructor() {
    this.value = "valid";
  }
  dirty() {
    if (this.value === "valid")
      this.value = "dirty";
  }
  abort() {
    if (this.value !== "aborted")
      this.value = "aborted";
  }
  static mergeArray(status, results) {
    const arrayValue = [];
    for (const s of results) {
      if (s.status === "aborted")
        return INVALID;
      if (s.status === "dirty")
        status.dirty();
      arrayValue.push(s.value);
    }
    return { status: status.value, value: arrayValue };
  }
  static async mergeObjectAsync(status, pairs) {
    const syncPairs = [];
    for (const pair of pairs) {
      const key = await pair.key;
      const value = await pair.value;
      syncPairs.push({
        key,
        value
      });
    }
    return _ParseStatus.mergeObjectSync(status, syncPairs);
  }
  static mergeObjectSync(status, pairs) {
    const finalObject = {};
    for (const pair of pairs) {
      const { key, value } = pair;
      if (key.status === "aborted")
        return INVALID;
      if (value.status === "aborted")
        return INVALID;
      if (key.status === "dirty")
        status.dirty();
      if (value.status === "dirty")
        status.dirty();
      if (key.value !== "__proto__" && (typeof value.value !== "undefined" || pair.alwaysSet)) {
        finalObject[key.value] = value.value;
      }
    }
    return { status: status.value, value: finalObject };
  }
};
var INVALID = Object.freeze({
  status: "aborted"
});
var DIRTY = (value) => ({ status: "dirty", value });
var OK = (value) => ({ status: "valid", value });
var isAborted = (x) => x.status === "aborted";
var isDirty = (x) => x.status === "dirty";
var isValid = (x) => x.status === "valid";
var isAsync = (x) => typeof Promise !== "undefined" && x instanceof Promise;

// ../node_modules/.pnpm/zod@3.25.76/node_modules/zod/v3/helpers/errorUtil.js
var errorUtil;
(function(errorUtil2) {
  errorUtil2.errToObj = (message) => typeof message === "string" ? { message } : message || {};
  errorUtil2.toString = (message) => typeof message === "string" ? message : message?.message;
})(errorUtil || (errorUtil = {}));

// ../node_modules/.pnpm/zod@3.25.76/node_modules/zod/v3/types.js
var ParseInputLazyPath = class {
  constructor(parent, value, path11, key) {
    this._cachedPath = [];
    this.parent = parent;
    this.data = value;
    this._path = path11;
    this._key = key;
  }
  get path() {
    if (!this._cachedPath.length) {
      if (Array.isArray(this._key)) {
        this._cachedPath.push(...this._path, ...this._key);
      } else {
        this._cachedPath.push(...this._path, this._key);
      }
    }
    return this._cachedPath;
  }
};
var handleResult = (ctx, result) => {
  if (isValid(result)) {
    return { success: true, data: result.value };
  } else {
    if (!ctx.common.issues.length) {
      throw new Error("Validation failed but no issues detected.");
    }
    return {
      success: false,
      get error() {
        if (this._error)
          return this._error;
        const error = new ZodError(ctx.common.issues);
        this._error = error;
        return this._error;
      }
    };
  }
};
function processCreateParams(params) {
  if (!params)
    return {};
  const { errorMap: errorMap2, invalid_type_error, required_error, description } = params;
  if (errorMap2 && (invalid_type_error || required_error)) {
    throw new Error(`Can't use "invalid_type_error" or "required_error" in conjunction with custom error map.`);
  }
  if (errorMap2)
    return { errorMap: errorMap2, description };
  const customMap = (iss, ctx) => {
    const { message } = params;
    if (iss.code === "invalid_enum_value") {
      return { message: message ?? ctx.defaultError };
    }
    if (typeof ctx.data === "undefined") {
      return { message: message ?? required_error ?? ctx.defaultError };
    }
    if (iss.code !== "invalid_type")
      return { message: ctx.defaultError };
    return { message: message ?? invalid_type_error ?? ctx.defaultError };
  };
  return { errorMap: customMap, description };
}
var ZodType = class {
  get description() {
    return this._def.description;
  }
  _getType(input) {
    return getParsedType(input.data);
  }
  _getOrReturnCtx(input, ctx) {
    return ctx || {
      common: input.parent.common,
      data: input.data,
      parsedType: getParsedType(input.data),
      schemaErrorMap: this._def.errorMap,
      path: input.path,
      parent: input.parent
    };
  }
  _processInputParams(input) {
    return {
      status: new ParseStatus(),
      ctx: {
        common: input.parent.common,
        data: input.data,
        parsedType: getParsedType(input.data),
        schemaErrorMap: this._def.errorMap,
        path: input.path,
        parent: input.parent
      }
    };
  }
  _parseSync(input) {
    const result = this._parse(input);
    if (isAsync(result)) {
      throw new Error("Synchronous parse encountered promise.");
    }
    return result;
  }
  _parseAsync(input) {
    const result = this._parse(input);
    return Promise.resolve(result);
  }
  parse(data, params) {
    const result = this.safeParse(data, params);
    if (result.success)
      return result.data;
    throw result.error;
  }
  safeParse(data, params) {
    const ctx = {
      common: {
        issues: [],
        async: params?.async ?? false,
        contextualErrorMap: params?.errorMap
      },
      path: params?.path || [],
      schemaErrorMap: this._def.errorMap,
      parent: null,
      data,
      parsedType: getParsedType(data)
    };
    const result = this._parseSync({ data, path: ctx.path, parent: ctx });
    return handleResult(ctx, result);
  }
  "~validate"(data) {
    const ctx = {
      common: {
        issues: [],
        async: !!this["~standard"].async
      },
      path: [],
      schemaErrorMap: this._def.errorMap,
      parent: null,
      data,
      parsedType: getParsedType(data)
    };
    if (!this["~standard"].async) {
      try {
        const result = this._parseSync({ data, path: [], parent: ctx });
        return isValid(result) ? {
          value: result.value
        } : {
          issues: ctx.common.issues
        };
      } catch (err) {
        if (err?.message?.toLowerCase()?.includes("encountered")) {
          this["~standard"].async = true;
        }
        ctx.common = {
          issues: [],
          async: true
        };
      }
    }
    return this._parseAsync({ data, path: [], parent: ctx }).then((result) => isValid(result) ? {
      value: result.value
    } : {
      issues: ctx.common.issues
    });
  }
  async parseAsync(data, params) {
    const result = await this.safeParseAsync(data, params);
    if (result.success)
      return result.data;
    throw result.error;
  }
  async safeParseAsync(data, params) {
    const ctx = {
      common: {
        issues: [],
        contextualErrorMap: params?.errorMap,
        async: true
      },
      path: params?.path || [],
      schemaErrorMap: this._def.errorMap,
      parent: null,
      data,
      parsedType: getParsedType(data)
    };
    const maybeAsyncResult = this._parse({ data, path: ctx.path, parent: ctx });
    const result = await (isAsync(maybeAsyncResult) ? maybeAsyncResult : Promise.resolve(maybeAsyncResult));
    return handleResult(ctx, result);
  }
  refine(check, message) {
    const getIssueProperties = (val) => {
      if (typeof message === "string" || typeof message === "undefined") {
        return { message };
      } else if (typeof message === "function") {
        return message(val);
      } else {
        return message;
      }
    };
    return this._refinement((val, ctx) => {
      const result = check(val);
      const setError = () => ctx.addIssue({
        code: ZodIssueCode.custom,
        ...getIssueProperties(val)
      });
      if (typeof Promise !== "undefined" && result instanceof Promise) {
        return result.then((data) => {
          if (!data) {
            setError();
            return false;
          } else {
            return true;
          }
        });
      }
      if (!result) {
        setError();
        return false;
      } else {
        return true;
      }
    });
  }
  refinement(check, refinementData) {
    return this._refinement((val, ctx) => {
      if (!check(val)) {
        ctx.addIssue(typeof refinementData === "function" ? refinementData(val, ctx) : refinementData);
        return false;
      } else {
        return true;
      }
    });
  }
  _refinement(refinement) {
    return new ZodEffects({
      schema: this,
      typeName: ZodFirstPartyTypeKind.ZodEffects,
      effect: { type: "refinement", refinement }
    });
  }
  superRefine(refinement) {
    return this._refinement(refinement);
  }
  constructor(def) {
    this.spa = this.safeParseAsync;
    this._def = def;
    this.parse = this.parse.bind(this);
    this.safeParse = this.safeParse.bind(this);
    this.parseAsync = this.parseAsync.bind(this);
    this.safeParseAsync = this.safeParseAsync.bind(this);
    this.spa = this.spa.bind(this);
    this.refine = this.refine.bind(this);
    this.refinement = this.refinement.bind(this);
    this.superRefine = this.superRefine.bind(this);
    this.optional = this.optional.bind(this);
    this.nullable = this.nullable.bind(this);
    this.nullish = this.nullish.bind(this);
    this.array = this.array.bind(this);
    this.promise = this.promise.bind(this);
    this.or = this.or.bind(this);
    this.and = this.and.bind(this);
    this.transform = this.transform.bind(this);
    this.brand = this.brand.bind(this);
    this.default = this.default.bind(this);
    this.catch = this.catch.bind(this);
    this.describe = this.describe.bind(this);
    this.pipe = this.pipe.bind(this);
    this.readonly = this.readonly.bind(this);
    this.isNullable = this.isNullable.bind(this);
    this.isOptional = this.isOptional.bind(this);
    this["~standard"] = {
      version: 1,
      vendor: "zod",
      validate: (data) => this["~validate"](data)
    };
  }
  optional() {
    return ZodOptional.create(this, this._def);
  }
  nullable() {
    return ZodNullable.create(this, this._def);
  }
  nullish() {
    return this.nullable().optional();
  }
  array() {
    return ZodArray.create(this);
  }
  promise() {
    return ZodPromise.create(this, this._def);
  }
  or(option) {
    return ZodUnion.create([this, option], this._def);
  }
  and(incoming) {
    return ZodIntersection.create(this, incoming, this._def);
  }
  transform(transform) {
    return new ZodEffects({
      ...processCreateParams(this._def),
      schema: this,
      typeName: ZodFirstPartyTypeKind.ZodEffects,
      effect: { type: "transform", transform }
    });
  }
  default(def) {
    const defaultValueFunc = typeof def === "function" ? def : () => def;
    return new ZodDefault({
      ...processCreateParams(this._def),
      innerType: this,
      defaultValue: defaultValueFunc,
      typeName: ZodFirstPartyTypeKind.ZodDefault
    });
  }
  brand() {
    return new ZodBranded({
      typeName: ZodFirstPartyTypeKind.ZodBranded,
      type: this,
      ...processCreateParams(this._def)
    });
  }
  catch(def) {
    const catchValueFunc = typeof def === "function" ? def : () => def;
    return new ZodCatch({
      ...processCreateParams(this._def),
      innerType: this,
      catchValue: catchValueFunc,
      typeName: ZodFirstPartyTypeKind.ZodCatch
    });
  }
  describe(description) {
    const This = this.constructor;
    return new This({
      ...this._def,
      description
    });
  }
  pipe(target) {
    return ZodPipeline.create(this, target);
  }
  readonly() {
    return ZodReadonly.create(this);
  }
  isOptional() {
    return this.safeParse(void 0).success;
  }
  isNullable() {
    return this.safeParse(null).success;
  }
};
var cuidRegex = /^c[^\s-]{8,}$/i;
var cuid2Regex = /^[0-9a-z]+$/;
var ulidRegex = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
var uuidRegex = /^[0-9a-fA-F]{8}\b-[0-9a-fA-F]{4}\b-[0-9a-fA-F]{4}\b-[0-9a-fA-F]{4}\b-[0-9a-fA-F]{12}$/i;
var nanoidRegex = /^[a-z0-9_-]{21}$/i;
var jwtRegex = /^[A-Za-z0-9-_]+\.[A-Za-z0-9-_]+\.[A-Za-z0-9-_]*$/;
var durationRegex = /^[-+]?P(?!$)(?:(?:[-+]?\d+Y)|(?:[-+]?\d+[.,]\d+Y$))?(?:(?:[-+]?\d+M)|(?:[-+]?\d+[.,]\d+M$))?(?:(?:[-+]?\d+W)|(?:[-+]?\d+[.,]\d+W$))?(?:(?:[-+]?\d+D)|(?:[-+]?\d+[.,]\d+D$))?(?:T(?=[\d+-])(?:(?:[-+]?\d+H)|(?:[-+]?\d+[.,]\d+H$))?(?:(?:[-+]?\d+M)|(?:[-+]?\d+[.,]\d+M$))?(?:[-+]?\d+(?:[.,]\d+)?S)?)??$/;
var emailRegex = /^(?!\.)(?!.*\.\.)([A-Z0-9_'+\-\.]*)[A-Z0-9_+-]@([A-Z0-9][A-Z0-9\-]*\.)+[A-Z]{2,}$/i;
var _emojiRegex = `^(\\p{Extended_Pictographic}|\\p{Emoji_Component})+$`;
var emojiRegex;
var ipv4Regex = /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])$/;
var ipv4CidrRegex = /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\/(3[0-2]|[12]?[0-9])$/;
var ipv6Regex = /^(([0-9a-fA-F]{1,4}:){7,7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:)|fe80:(:[0-9a-fA-F]{0,4}){0,4}%[0-9a-zA-Z]{1,}|::(ffff(:0{1,4}){0,1}:){0,1}((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])|([0-9a-fA-F]{1,4}:){1,4}:((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9]))$/;
var ipv6CidrRegex = /^(([0-9a-fA-F]{1,4}:){7,7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:)|fe80:(:[0-9a-fA-F]{0,4}){0,4}%[0-9a-zA-Z]{1,}|::(ffff(:0{1,4}){0,1}:){0,1}((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])|([0-9a-fA-F]{1,4}:){1,4}:((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9]))\/(12[0-8]|1[01][0-9]|[1-9]?[0-9])$/;
var base64Regex = /^([0-9a-zA-Z+/]{4})*(([0-9a-zA-Z+/]{2}==)|([0-9a-zA-Z+/]{3}=))?$/;
var base64urlRegex = /^([0-9a-zA-Z-_]{4})*(([0-9a-zA-Z-_]{2}(==)?)|([0-9a-zA-Z-_]{3}(=)?))?$/;
var dateRegexSource = `((\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-((0[13578]|1[02])-(0[1-9]|[12]\\d|3[01])|(0[469]|11)-(0[1-9]|[12]\\d|30)|(02)-(0[1-9]|1\\d|2[0-8])))`;
var dateRegex = new RegExp(`^${dateRegexSource}$`);
function timeRegexSource(args) {
  let secondsRegexSource = `[0-5]\\d`;
  if (args.precision) {
    secondsRegexSource = `${secondsRegexSource}\\.\\d{${args.precision}}`;
  } else if (args.precision == null) {
    secondsRegexSource = `${secondsRegexSource}(\\.\\d+)?`;
  }
  const secondsQuantifier = args.precision ? "+" : "?";
  return `([01]\\d|2[0-3]):[0-5]\\d(:${secondsRegexSource})${secondsQuantifier}`;
}
function timeRegex(args) {
  return new RegExp(`^${timeRegexSource(args)}$`);
}
function datetimeRegex(args) {
  let regex = `${dateRegexSource}T${timeRegexSource(args)}`;
  const opts = [];
  opts.push(args.local ? `Z?` : `Z`);
  if (args.offset)
    opts.push(`([+-]\\d{2}:?\\d{2})`);
  regex = `${regex}(${opts.join("|")})`;
  return new RegExp(`^${regex}$`);
}
function isValidIP(ip, version) {
  if ((version === "v4" || !version) && ipv4Regex.test(ip)) {
    return true;
  }
  if ((version === "v6" || !version) && ipv6Regex.test(ip)) {
    return true;
  }
  return false;
}
function isValidJWT(jwt, alg) {
  if (!jwtRegex.test(jwt))
    return false;
  try {
    const [header] = jwt.split(".");
    if (!header)
      return false;
    const base64 = header.replace(/-/g, "+").replace(/_/g, "/").padEnd(header.length + (4 - header.length % 4) % 4, "=");
    const decoded = JSON.parse(atob(base64));
    if (typeof decoded !== "object" || decoded === null)
      return false;
    if ("typ" in decoded && decoded?.typ !== "JWT")
      return false;
    if (!decoded.alg)
      return false;
    if (alg && decoded.alg !== alg)
      return false;
    return true;
  } catch {
    return false;
  }
}
function isValidCidr(ip, version) {
  if ((version === "v4" || !version) && ipv4CidrRegex.test(ip)) {
    return true;
  }
  if ((version === "v6" || !version) && ipv6CidrRegex.test(ip)) {
    return true;
  }
  return false;
}
var ZodString = class _ZodString extends ZodType {
  _parse(input) {
    if (this._def.coerce) {
      input.data = String(input.data);
    }
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.string) {
      const ctx2 = this._getOrReturnCtx(input);
      addIssueToContext(ctx2, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.string,
        received: ctx2.parsedType
      });
      return INVALID;
    }
    const status = new ParseStatus();
    let ctx = void 0;
    for (const check of this._def.checks) {
      if (check.kind === "min") {
        if (input.data.length < check.value) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_small,
            minimum: check.value,
            type: "string",
            inclusive: true,
            exact: false,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "max") {
        if (input.data.length > check.value) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_big,
            maximum: check.value,
            type: "string",
            inclusive: true,
            exact: false,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "length") {
        const tooBig = input.data.length > check.value;
        const tooSmall = input.data.length < check.value;
        if (tooBig || tooSmall) {
          ctx = this._getOrReturnCtx(input, ctx);
          if (tooBig) {
            addIssueToContext(ctx, {
              code: ZodIssueCode.too_big,
              maximum: check.value,
              type: "string",
              inclusive: true,
              exact: true,
              message: check.message
            });
          } else if (tooSmall) {
            addIssueToContext(ctx, {
              code: ZodIssueCode.too_small,
              minimum: check.value,
              type: "string",
              inclusive: true,
              exact: true,
              message: check.message
            });
          }
          status.dirty();
        }
      } else if (check.kind === "email") {
        if (!emailRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "email",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "emoji") {
        if (!emojiRegex) {
          emojiRegex = new RegExp(_emojiRegex, "u");
        }
        if (!emojiRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "emoji",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "uuid") {
        if (!uuidRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "uuid",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "nanoid") {
        if (!nanoidRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "nanoid",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "cuid") {
        if (!cuidRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "cuid",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "cuid2") {
        if (!cuid2Regex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "cuid2",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "ulid") {
        if (!ulidRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "ulid",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "url") {
        try {
          new URL(input.data);
        } catch {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "url",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "regex") {
        check.regex.lastIndex = 0;
        const testResult = check.regex.test(input.data);
        if (!testResult) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "regex",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "trim") {
        input.data = input.data.trim();
      } else if (check.kind === "includes") {
        if (!input.data.includes(check.value, check.position)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_string,
            validation: { includes: check.value, position: check.position },
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "toLowerCase") {
        input.data = input.data.toLowerCase();
      } else if (check.kind === "toUpperCase") {
        input.data = input.data.toUpperCase();
      } else if (check.kind === "startsWith") {
        if (!input.data.startsWith(check.value)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_string,
            validation: { startsWith: check.value },
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "endsWith") {
        if (!input.data.endsWith(check.value)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_string,
            validation: { endsWith: check.value },
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "datetime") {
        const regex = datetimeRegex(check);
        if (!regex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_string,
            validation: "datetime",
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "date") {
        const regex = dateRegex;
        if (!regex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_string,
            validation: "date",
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "time") {
        const regex = timeRegex(check);
        if (!regex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_string,
            validation: "time",
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "duration") {
        if (!durationRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "duration",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "ip") {
        if (!isValidIP(input.data, check.version)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "ip",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "jwt") {
        if (!isValidJWT(input.data, check.alg)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "jwt",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "cidr") {
        if (!isValidCidr(input.data, check.version)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "cidr",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "base64") {
        if (!base64Regex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "base64",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "base64url") {
        if (!base64urlRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "base64url",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else {
        util.assertNever(check);
      }
    }
    return { status: status.value, value: input.data };
  }
  _regex(regex, validation, message) {
    return this.refinement((data) => regex.test(data), {
      validation,
      code: ZodIssueCode.invalid_string,
      ...errorUtil.errToObj(message)
    });
  }
  _addCheck(check) {
    return new _ZodString({
      ...this._def,
      checks: [...this._def.checks, check]
    });
  }
  email(message) {
    return this._addCheck({ kind: "email", ...errorUtil.errToObj(message) });
  }
  url(message) {
    return this._addCheck({ kind: "url", ...errorUtil.errToObj(message) });
  }
  emoji(message) {
    return this._addCheck({ kind: "emoji", ...errorUtil.errToObj(message) });
  }
  uuid(message) {
    return this._addCheck({ kind: "uuid", ...errorUtil.errToObj(message) });
  }
  nanoid(message) {
    return this._addCheck({ kind: "nanoid", ...errorUtil.errToObj(message) });
  }
  cuid(message) {
    return this._addCheck({ kind: "cuid", ...errorUtil.errToObj(message) });
  }
  cuid2(message) {
    return this._addCheck({ kind: "cuid2", ...errorUtil.errToObj(message) });
  }
  ulid(message) {
    return this._addCheck({ kind: "ulid", ...errorUtil.errToObj(message) });
  }
  base64(message) {
    return this._addCheck({ kind: "base64", ...errorUtil.errToObj(message) });
  }
  base64url(message) {
    return this._addCheck({
      kind: "base64url",
      ...errorUtil.errToObj(message)
    });
  }
  jwt(options) {
    return this._addCheck({ kind: "jwt", ...errorUtil.errToObj(options) });
  }
  ip(options) {
    return this._addCheck({ kind: "ip", ...errorUtil.errToObj(options) });
  }
  cidr(options) {
    return this._addCheck({ kind: "cidr", ...errorUtil.errToObj(options) });
  }
  datetime(options) {
    if (typeof options === "string") {
      return this._addCheck({
        kind: "datetime",
        precision: null,
        offset: false,
        local: false,
        message: options
      });
    }
    return this._addCheck({
      kind: "datetime",
      precision: typeof options?.precision === "undefined" ? null : options?.precision,
      offset: options?.offset ?? false,
      local: options?.local ?? false,
      ...errorUtil.errToObj(options?.message)
    });
  }
  date(message) {
    return this._addCheck({ kind: "date", message });
  }
  time(options) {
    if (typeof options === "string") {
      return this._addCheck({
        kind: "time",
        precision: null,
        message: options
      });
    }
    return this._addCheck({
      kind: "time",
      precision: typeof options?.precision === "undefined" ? null : options?.precision,
      ...errorUtil.errToObj(options?.message)
    });
  }
  duration(message) {
    return this._addCheck({ kind: "duration", ...errorUtil.errToObj(message) });
  }
  regex(regex, message) {
    return this._addCheck({
      kind: "regex",
      regex,
      ...errorUtil.errToObj(message)
    });
  }
  includes(value, options) {
    return this._addCheck({
      kind: "includes",
      value,
      position: options?.position,
      ...errorUtil.errToObj(options?.message)
    });
  }
  startsWith(value, message) {
    return this._addCheck({
      kind: "startsWith",
      value,
      ...errorUtil.errToObj(message)
    });
  }
  endsWith(value, message) {
    return this._addCheck({
      kind: "endsWith",
      value,
      ...errorUtil.errToObj(message)
    });
  }
  min(minLength, message) {
    return this._addCheck({
      kind: "min",
      value: minLength,
      ...errorUtil.errToObj(message)
    });
  }
  max(maxLength, message) {
    return this._addCheck({
      kind: "max",
      value: maxLength,
      ...errorUtil.errToObj(message)
    });
  }
  length(len, message) {
    return this._addCheck({
      kind: "length",
      value: len,
      ...errorUtil.errToObj(message)
    });
  }
  /**
   * Equivalent to `.min(1)`
   */
  nonempty(message) {
    return this.min(1, errorUtil.errToObj(message));
  }
  trim() {
    return new _ZodString({
      ...this._def,
      checks: [...this._def.checks, { kind: "trim" }]
    });
  }
  toLowerCase() {
    return new _ZodString({
      ...this._def,
      checks: [...this._def.checks, { kind: "toLowerCase" }]
    });
  }
  toUpperCase() {
    return new _ZodString({
      ...this._def,
      checks: [...this._def.checks, { kind: "toUpperCase" }]
    });
  }
  get isDatetime() {
    return !!this._def.checks.find((ch) => ch.kind === "datetime");
  }
  get isDate() {
    return !!this._def.checks.find((ch) => ch.kind === "date");
  }
  get isTime() {
    return !!this._def.checks.find((ch) => ch.kind === "time");
  }
  get isDuration() {
    return !!this._def.checks.find((ch) => ch.kind === "duration");
  }
  get isEmail() {
    return !!this._def.checks.find((ch) => ch.kind === "email");
  }
  get isURL() {
    return !!this._def.checks.find((ch) => ch.kind === "url");
  }
  get isEmoji() {
    return !!this._def.checks.find((ch) => ch.kind === "emoji");
  }
  get isUUID() {
    return !!this._def.checks.find((ch) => ch.kind === "uuid");
  }
  get isNANOID() {
    return !!this._def.checks.find((ch) => ch.kind === "nanoid");
  }
  get isCUID() {
    return !!this._def.checks.find((ch) => ch.kind === "cuid");
  }
  get isCUID2() {
    return !!this._def.checks.find((ch) => ch.kind === "cuid2");
  }
  get isULID() {
    return !!this._def.checks.find((ch) => ch.kind === "ulid");
  }
  get isIP() {
    return !!this._def.checks.find((ch) => ch.kind === "ip");
  }
  get isCIDR() {
    return !!this._def.checks.find((ch) => ch.kind === "cidr");
  }
  get isBase64() {
    return !!this._def.checks.find((ch) => ch.kind === "base64");
  }
  get isBase64url() {
    return !!this._def.checks.find((ch) => ch.kind === "base64url");
  }
  get minLength() {
    let min = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "min") {
        if (min === null || ch.value > min)
          min = ch.value;
      }
    }
    return min;
  }
  get maxLength() {
    let max = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "max") {
        if (max === null || ch.value < max)
          max = ch.value;
      }
    }
    return max;
  }
};
ZodString.create = (params) => {
  return new ZodString({
    checks: [],
    typeName: ZodFirstPartyTypeKind.ZodString,
    coerce: params?.coerce ?? false,
    ...processCreateParams(params)
  });
};
function floatSafeRemainder(val, step) {
  const valDecCount = (val.toString().split(".")[1] || "").length;
  const stepDecCount = (step.toString().split(".")[1] || "").length;
  const decCount = valDecCount > stepDecCount ? valDecCount : stepDecCount;
  const valInt = Number.parseInt(val.toFixed(decCount).replace(".", ""));
  const stepInt = Number.parseInt(step.toFixed(decCount).replace(".", ""));
  return valInt % stepInt / 10 ** decCount;
}
var ZodNumber = class _ZodNumber extends ZodType {
  constructor() {
    super(...arguments);
    this.min = this.gte;
    this.max = this.lte;
    this.step = this.multipleOf;
  }
  _parse(input) {
    if (this._def.coerce) {
      input.data = Number(input.data);
    }
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.number) {
      const ctx2 = this._getOrReturnCtx(input);
      addIssueToContext(ctx2, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.number,
        received: ctx2.parsedType
      });
      return INVALID;
    }
    let ctx = void 0;
    const status = new ParseStatus();
    for (const check of this._def.checks) {
      if (check.kind === "int") {
        if (!util.isInteger(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: "integer",
            received: "float",
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "min") {
        const tooSmall = check.inclusive ? input.data < check.value : input.data <= check.value;
        if (tooSmall) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_small,
            minimum: check.value,
            type: "number",
            inclusive: check.inclusive,
            exact: false,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "max") {
        const tooBig = check.inclusive ? input.data > check.value : input.data >= check.value;
        if (tooBig) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_big,
            maximum: check.value,
            type: "number",
            inclusive: check.inclusive,
            exact: false,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "multipleOf") {
        if (floatSafeRemainder(input.data, check.value) !== 0) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.not_multiple_of,
            multipleOf: check.value,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "finite") {
        if (!Number.isFinite(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.not_finite,
            message: check.message
          });
          status.dirty();
        }
      } else {
        util.assertNever(check);
      }
    }
    return { status: status.value, value: input.data };
  }
  gte(value, message) {
    return this.setLimit("min", value, true, errorUtil.toString(message));
  }
  gt(value, message) {
    return this.setLimit("min", value, false, errorUtil.toString(message));
  }
  lte(value, message) {
    return this.setLimit("max", value, true, errorUtil.toString(message));
  }
  lt(value, message) {
    return this.setLimit("max", value, false, errorUtil.toString(message));
  }
  setLimit(kind, value, inclusive, message) {
    return new _ZodNumber({
      ...this._def,
      checks: [
        ...this._def.checks,
        {
          kind,
          value,
          inclusive,
          message: errorUtil.toString(message)
        }
      ]
    });
  }
  _addCheck(check) {
    return new _ZodNumber({
      ...this._def,
      checks: [...this._def.checks, check]
    });
  }
  int(message) {
    return this._addCheck({
      kind: "int",
      message: errorUtil.toString(message)
    });
  }
  positive(message) {
    return this._addCheck({
      kind: "min",
      value: 0,
      inclusive: false,
      message: errorUtil.toString(message)
    });
  }
  negative(message) {
    return this._addCheck({
      kind: "max",
      value: 0,
      inclusive: false,
      message: errorUtil.toString(message)
    });
  }
  nonpositive(message) {
    return this._addCheck({
      kind: "max",
      value: 0,
      inclusive: true,
      message: errorUtil.toString(message)
    });
  }
  nonnegative(message) {
    return this._addCheck({
      kind: "min",
      value: 0,
      inclusive: true,
      message: errorUtil.toString(message)
    });
  }
  multipleOf(value, message) {
    return this._addCheck({
      kind: "multipleOf",
      value,
      message: errorUtil.toString(message)
    });
  }
  finite(message) {
    return this._addCheck({
      kind: "finite",
      message: errorUtil.toString(message)
    });
  }
  safe(message) {
    return this._addCheck({
      kind: "min",
      inclusive: true,
      value: Number.MIN_SAFE_INTEGER,
      message: errorUtil.toString(message)
    })._addCheck({
      kind: "max",
      inclusive: true,
      value: Number.MAX_SAFE_INTEGER,
      message: errorUtil.toString(message)
    });
  }
  get minValue() {
    let min = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "min") {
        if (min === null || ch.value > min)
          min = ch.value;
      }
    }
    return min;
  }
  get maxValue() {
    let max = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "max") {
        if (max === null || ch.value < max)
          max = ch.value;
      }
    }
    return max;
  }
  get isInt() {
    return !!this._def.checks.find((ch) => ch.kind === "int" || ch.kind === "multipleOf" && util.isInteger(ch.value));
  }
  get isFinite() {
    let max = null;
    let min = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "finite" || ch.kind === "int" || ch.kind === "multipleOf") {
        return true;
      } else if (ch.kind === "min") {
        if (min === null || ch.value > min)
          min = ch.value;
      } else if (ch.kind === "max") {
        if (max === null || ch.value < max)
          max = ch.value;
      }
    }
    return Number.isFinite(min) && Number.isFinite(max);
  }
};
ZodNumber.create = (params) => {
  return new ZodNumber({
    checks: [],
    typeName: ZodFirstPartyTypeKind.ZodNumber,
    coerce: params?.coerce || false,
    ...processCreateParams(params)
  });
};
var ZodBigInt = class _ZodBigInt extends ZodType {
  constructor() {
    super(...arguments);
    this.min = this.gte;
    this.max = this.lte;
  }
  _parse(input) {
    if (this._def.coerce) {
      try {
        input.data = BigInt(input.data);
      } catch {
        return this._getInvalidInput(input);
      }
    }
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.bigint) {
      return this._getInvalidInput(input);
    }
    let ctx = void 0;
    const status = new ParseStatus();
    for (const check of this._def.checks) {
      if (check.kind === "min") {
        const tooSmall = check.inclusive ? input.data < check.value : input.data <= check.value;
        if (tooSmall) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_small,
            type: "bigint",
            minimum: check.value,
            inclusive: check.inclusive,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "max") {
        const tooBig = check.inclusive ? input.data > check.value : input.data >= check.value;
        if (tooBig) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_big,
            type: "bigint",
            maximum: check.value,
            inclusive: check.inclusive,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "multipleOf") {
        if (input.data % check.value !== BigInt(0)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.not_multiple_of,
            multipleOf: check.value,
            message: check.message
          });
          status.dirty();
        }
      } else {
        util.assertNever(check);
      }
    }
    return { status: status.value, value: input.data };
  }
  _getInvalidInput(input) {
    const ctx = this._getOrReturnCtx(input);
    addIssueToContext(ctx, {
      code: ZodIssueCode.invalid_type,
      expected: ZodParsedType.bigint,
      received: ctx.parsedType
    });
    return INVALID;
  }
  gte(value, message) {
    return this.setLimit("min", value, true, errorUtil.toString(message));
  }
  gt(value, message) {
    return this.setLimit("min", value, false, errorUtil.toString(message));
  }
  lte(value, message) {
    return this.setLimit("max", value, true, errorUtil.toString(message));
  }
  lt(value, message) {
    return this.setLimit("max", value, false, errorUtil.toString(message));
  }
  setLimit(kind, value, inclusive, message) {
    return new _ZodBigInt({
      ...this._def,
      checks: [
        ...this._def.checks,
        {
          kind,
          value,
          inclusive,
          message: errorUtil.toString(message)
        }
      ]
    });
  }
  _addCheck(check) {
    return new _ZodBigInt({
      ...this._def,
      checks: [...this._def.checks, check]
    });
  }
  positive(message) {
    return this._addCheck({
      kind: "min",
      value: BigInt(0),
      inclusive: false,
      message: errorUtil.toString(message)
    });
  }
  negative(message) {
    return this._addCheck({
      kind: "max",
      value: BigInt(0),
      inclusive: false,
      message: errorUtil.toString(message)
    });
  }
  nonpositive(message) {
    return this._addCheck({
      kind: "max",
      value: BigInt(0),
      inclusive: true,
      message: errorUtil.toString(message)
    });
  }
  nonnegative(message) {
    return this._addCheck({
      kind: "min",
      value: BigInt(0),
      inclusive: true,
      message: errorUtil.toString(message)
    });
  }
  multipleOf(value, message) {
    return this._addCheck({
      kind: "multipleOf",
      value,
      message: errorUtil.toString(message)
    });
  }
  get minValue() {
    let min = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "min") {
        if (min === null || ch.value > min)
          min = ch.value;
      }
    }
    return min;
  }
  get maxValue() {
    let max = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "max") {
        if (max === null || ch.value < max)
          max = ch.value;
      }
    }
    return max;
  }
};
ZodBigInt.create = (params) => {
  return new ZodBigInt({
    checks: [],
    typeName: ZodFirstPartyTypeKind.ZodBigInt,
    coerce: params?.coerce ?? false,
    ...processCreateParams(params)
  });
};
var ZodBoolean = class extends ZodType {
  _parse(input) {
    if (this._def.coerce) {
      input.data = Boolean(input.data);
    }
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.boolean) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.boolean,
        received: ctx.parsedType
      });
      return INVALID;
    }
    return OK(input.data);
  }
};
ZodBoolean.create = (params) => {
  return new ZodBoolean({
    typeName: ZodFirstPartyTypeKind.ZodBoolean,
    coerce: params?.coerce || false,
    ...processCreateParams(params)
  });
};
var ZodDate = class _ZodDate extends ZodType {
  _parse(input) {
    if (this._def.coerce) {
      input.data = new Date(input.data);
    }
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.date) {
      const ctx2 = this._getOrReturnCtx(input);
      addIssueToContext(ctx2, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.date,
        received: ctx2.parsedType
      });
      return INVALID;
    }
    if (Number.isNaN(input.data.getTime())) {
      const ctx2 = this._getOrReturnCtx(input);
      addIssueToContext(ctx2, {
        code: ZodIssueCode.invalid_date
      });
      return INVALID;
    }
    const status = new ParseStatus();
    let ctx = void 0;
    for (const check of this._def.checks) {
      if (check.kind === "min") {
        if (input.data.getTime() < check.value) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_small,
            message: check.message,
            inclusive: true,
            exact: false,
            minimum: check.value,
            type: "date"
          });
          status.dirty();
        }
      } else if (check.kind === "max") {
        if (input.data.getTime() > check.value) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_big,
            message: check.message,
            inclusive: true,
            exact: false,
            maximum: check.value,
            type: "date"
          });
          status.dirty();
        }
      } else {
        util.assertNever(check);
      }
    }
    return {
      status: status.value,
      value: new Date(input.data.getTime())
    };
  }
  _addCheck(check) {
    return new _ZodDate({
      ...this._def,
      checks: [...this._def.checks, check]
    });
  }
  min(minDate, message) {
    return this._addCheck({
      kind: "min",
      value: minDate.getTime(),
      message: errorUtil.toString(message)
    });
  }
  max(maxDate, message) {
    return this._addCheck({
      kind: "max",
      value: maxDate.getTime(),
      message: errorUtil.toString(message)
    });
  }
  get minDate() {
    let min = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "min") {
        if (min === null || ch.value > min)
          min = ch.value;
      }
    }
    return min != null ? new Date(min) : null;
  }
  get maxDate() {
    let max = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "max") {
        if (max === null || ch.value < max)
          max = ch.value;
      }
    }
    return max != null ? new Date(max) : null;
  }
};
ZodDate.create = (params) => {
  return new ZodDate({
    checks: [],
    coerce: params?.coerce || false,
    typeName: ZodFirstPartyTypeKind.ZodDate,
    ...processCreateParams(params)
  });
};
var ZodSymbol = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.symbol) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.symbol,
        received: ctx.parsedType
      });
      return INVALID;
    }
    return OK(input.data);
  }
};
ZodSymbol.create = (params) => {
  return new ZodSymbol({
    typeName: ZodFirstPartyTypeKind.ZodSymbol,
    ...processCreateParams(params)
  });
};
var ZodUndefined = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.undefined) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.undefined,
        received: ctx.parsedType
      });
      return INVALID;
    }
    return OK(input.data);
  }
};
ZodUndefined.create = (params) => {
  return new ZodUndefined({
    typeName: ZodFirstPartyTypeKind.ZodUndefined,
    ...processCreateParams(params)
  });
};
var ZodNull = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.null) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.null,
        received: ctx.parsedType
      });
      return INVALID;
    }
    return OK(input.data);
  }
};
ZodNull.create = (params) => {
  return new ZodNull({
    typeName: ZodFirstPartyTypeKind.ZodNull,
    ...processCreateParams(params)
  });
};
var ZodAny = class extends ZodType {
  constructor() {
    super(...arguments);
    this._any = true;
  }
  _parse(input) {
    return OK(input.data);
  }
};
ZodAny.create = (params) => {
  return new ZodAny({
    typeName: ZodFirstPartyTypeKind.ZodAny,
    ...processCreateParams(params)
  });
};
var ZodUnknown = class extends ZodType {
  constructor() {
    super(...arguments);
    this._unknown = true;
  }
  _parse(input) {
    return OK(input.data);
  }
};
ZodUnknown.create = (params) => {
  return new ZodUnknown({
    typeName: ZodFirstPartyTypeKind.ZodUnknown,
    ...processCreateParams(params)
  });
};
var ZodNever = class extends ZodType {
  _parse(input) {
    const ctx = this._getOrReturnCtx(input);
    addIssueToContext(ctx, {
      code: ZodIssueCode.invalid_type,
      expected: ZodParsedType.never,
      received: ctx.parsedType
    });
    return INVALID;
  }
};
ZodNever.create = (params) => {
  return new ZodNever({
    typeName: ZodFirstPartyTypeKind.ZodNever,
    ...processCreateParams(params)
  });
};
var ZodVoid = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.undefined) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.void,
        received: ctx.parsedType
      });
      return INVALID;
    }
    return OK(input.data);
  }
};
ZodVoid.create = (params) => {
  return new ZodVoid({
    typeName: ZodFirstPartyTypeKind.ZodVoid,
    ...processCreateParams(params)
  });
};
var ZodArray = class _ZodArray extends ZodType {
  _parse(input) {
    const { ctx, status } = this._processInputParams(input);
    const def = this._def;
    if (ctx.parsedType !== ZodParsedType.array) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.array,
        received: ctx.parsedType
      });
      return INVALID;
    }
    if (def.exactLength !== null) {
      const tooBig = ctx.data.length > def.exactLength.value;
      const tooSmall = ctx.data.length < def.exactLength.value;
      if (tooBig || tooSmall) {
        addIssueToContext(ctx, {
          code: tooBig ? ZodIssueCode.too_big : ZodIssueCode.too_small,
          minimum: tooSmall ? def.exactLength.value : void 0,
          maximum: tooBig ? def.exactLength.value : void 0,
          type: "array",
          inclusive: true,
          exact: true,
          message: def.exactLength.message
        });
        status.dirty();
      }
    }
    if (def.minLength !== null) {
      if (ctx.data.length < def.minLength.value) {
        addIssueToContext(ctx, {
          code: ZodIssueCode.too_small,
          minimum: def.minLength.value,
          type: "array",
          inclusive: true,
          exact: false,
          message: def.minLength.message
        });
        status.dirty();
      }
    }
    if (def.maxLength !== null) {
      if (ctx.data.length > def.maxLength.value) {
        addIssueToContext(ctx, {
          code: ZodIssueCode.too_big,
          maximum: def.maxLength.value,
          type: "array",
          inclusive: true,
          exact: false,
          message: def.maxLength.message
        });
        status.dirty();
      }
    }
    if (ctx.common.async) {
      return Promise.all([...ctx.data].map((item, i) => {
        return def.type._parseAsync(new ParseInputLazyPath(ctx, item, ctx.path, i));
      })).then((result2) => {
        return ParseStatus.mergeArray(status, result2);
      });
    }
    const result = [...ctx.data].map((item, i) => {
      return def.type._parseSync(new ParseInputLazyPath(ctx, item, ctx.path, i));
    });
    return ParseStatus.mergeArray(status, result);
  }
  get element() {
    return this._def.type;
  }
  min(minLength, message) {
    return new _ZodArray({
      ...this._def,
      minLength: { value: minLength, message: errorUtil.toString(message) }
    });
  }
  max(maxLength, message) {
    return new _ZodArray({
      ...this._def,
      maxLength: { value: maxLength, message: errorUtil.toString(message) }
    });
  }
  length(len, message) {
    return new _ZodArray({
      ...this._def,
      exactLength: { value: len, message: errorUtil.toString(message) }
    });
  }
  nonempty(message) {
    return this.min(1, message);
  }
};
ZodArray.create = (schema, params) => {
  return new ZodArray({
    type: schema,
    minLength: null,
    maxLength: null,
    exactLength: null,
    typeName: ZodFirstPartyTypeKind.ZodArray,
    ...processCreateParams(params)
  });
};
function deepPartialify(schema) {
  if (schema instanceof ZodObject) {
    const newShape = {};
    for (const key in schema.shape) {
      const fieldSchema = schema.shape[key];
      newShape[key] = ZodOptional.create(deepPartialify(fieldSchema));
    }
    return new ZodObject({
      ...schema._def,
      shape: () => newShape
    });
  } else if (schema instanceof ZodArray) {
    return new ZodArray({
      ...schema._def,
      type: deepPartialify(schema.element)
    });
  } else if (schema instanceof ZodOptional) {
    return ZodOptional.create(deepPartialify(schema.unwrap()));
  } else if (schema instanceof ZodNullable) {
    return ZodNullable.create(deepPartialify(schema.unwrap()));
  } else if (schema instanceof ZodTuple) {
    return ZodTuple.create(schema.items.map((item) => deepPartialify(item)));
  } else {
    return schema;
  }
}
var ZodObject = class _ZodObject extends ZodType {
  constructor() {
    super(...arguments);
    this._cached = null;
    this.nonstrict = this.passthrough;
    this.augment = this.extend;
  }
  _getCached() {
    if (this._cached !== null)
      return this._cached;
    const shape = this._def.shape();
    const keys = util.objectKeys(shape);
    this._cached = { shape, keys };
    return this._cached;
  }
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.object) {
      const ctx2 = this._getOrReturnCtx(input);
      addIssueToContext(ctx2, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.object,
        received: ctx2.parsedType
      });
      return INVALID;
    }
    const { status, ctx } = this._processInputParams(input);
    const { shape, keys: shapeKeys } = this._getCached();
    const extraKeys = [];
    if (!(this._def.catchall instanceof ZodNever && this._def.unknownKeys === "strip")) {
      for (const key in ctx.data) {
        if (!shapeKeys.includes(key)) {
          extraKeys.push(key);
        }
      }
    }
    const pairs = [];
    for (const key of shapeKeys) {
      const keyValidator = shape[key];
      const value = ctx.data[key];
      pairs.push({
        key: { status: "valid", value: key },
        value: keyValidator._parse(new ParseInputLazyPath(ctx, value, ctx.path, key)),
        alwaysSet: key in ctx.data
      });
    }
    if (this._def.catchall instanceof ZodNever) {
      const unknownKeys = this._def.unknownKeys;
      if (unknownKeys === "passthrough") {
        for (const key of extraKeys) {
          pairs.push({
            key: { status: "valid", value: key },
            value: { status: "valid", value: ctx.data[key] }
          });
        }
      } else if (unknownKeys === "strict") {
        if (extraKeys.length > 0) {
          addIssueToContext(ctx, {
            code: ZodIssueCode.unrecognized_keys,
            keys: extraKeys
          });
          status.dirty();
        }
      } else if (unknownKeys === "strip") {
      } else {
        throw new Error(`Internal ZodObject error: invalid unknownKeys value.`);
      }
    } else {
      const catchall = this._def.catchall;
      for (const key of extraKeys) {
        const value = ctx.data[key];
        pairs.push({
          key: { status: "valid", value: key },
          value: catchall._parse(
            new ParseInputLazyPath(ctx, value, ctx.path, key)
            //, ctx.child(key), value, getParsedType(value)
          ),
          alwaysSet: key in ctx.data
        });
      }
    }
    if (ctx.common.async) {
      return Promise.resolve().then(async () => {
        const syncPairs = [];
        for (const pair of pairs) {
          const key = await pair.key;
          const value = await pair.value;
          syncPairs.push({
            key,
            value,
            alwaysSet: pair.alwaysSet
          });
        }
        return syncPairs;
      }).then((syncPairs) => {
        return ParseStatus.mergeObjectSync(status, syncPairs);
      });
    } else {
      return ParseStatus.mergeObjectSync(status, pairs);
    }
  }
  get shape() {
    return this._def.shape();
  }
  strict(message) {
    errorUtil.errToObj;
    return new _ZodObject({
      ...this._def,
      unknownKeys: "strict",
      ...message !== void 0 ? {
        errorMap: (issue, ctx) => {
          const defaultError = this._def.errorMap?.(issue, ctx).message ?? ctx.defaultError;
          if (issue.code === "unrecognized_keys")
            return {
              message: errorUtil.errToObj(message).message ?? defaultError
            };
          return {
            message: defaultError
          };
        }
      } : {}
    });
  }
  strip() {
    return new _ZodObject({
      ...this._def,
      unknownKeys: "strip"
    });
  }
  passthrough() {
    return new _ZodObject({
      ...this._def,
      unknownKeys: "passthrough"
    });
  }
  // const AugmentFactory =
  //   <Def extends ZodObjectDef>(def: Def) =>
  //   <Augmentation extends ZodRawShape>(
  //     augmentation: Augmentation
  //   ): ZodObject<
  //     extendShape<ReturnType<Def["shape"]>, Augmentation>,
  //     Def["unknownKeys"],
  //     Def["catchall"]
  //   > => {
  //     return new ZodObject({
  //       ...def,
  //       shape: () => ({
  //         ...def.shape(),
  //         ...augmentation,
  //       }),
  //     }) as any;
  //   };
  extend(augmentation) {
    return new _ZodObject({
      ...this._def,
      shape: () => ({
        ...this._def.shape(),
        ...augmentation
      })
    });
  }
  /**
   * Prior to zod@1.0.12 there was a bug in the
   * inferred type of merged objects. Please
   * upgrade if you are experiencing issues.
   */
  merge(merging) {
    const merged = new _ZodObject({
      unknownKeys: merging._def.unknownKeys,
      catchall: merging._def.catchall,
      shape: () => ({
        ...this._def.shape(),
        ...merging._def.shape()
      }),
      typeName: ZodFirstPartyTypeKind.ZodObject
    });
    return merged;
  }
  // merge<
  //   Incoming extends AnyZodObject,
  //   Augmentation extends Incoming["shape"],
  //   NewOutput extends {
  //     [k in keyof Augmentation | keyof Output]: k extends keyof Augmentation
  //       ? Augmentation[k]["_output"]
  //       : k extends keyof Output
  //       ? Output[k]
  //       : never;
  //   },
  //   NewInput extends {
  //     [k in keyof Augmentation | keyof Input]: k extends keyof Augmentation
  //       ? Augmentation[k]["_input"]
  //       : k extends keyof Input
  //       ? Input[k]
  //       : never;
  //   }
  // >(
  //   merging: Incoming
  // ): ZodObject<
  //   extendShape<T, ReturnType<Incoming["_def"]["shape"]>>,
  //   Incoming["_def"]["unknownKeys"],
  //   Incoming["_def"]["catchall"],
  //   NewOutput,
  //   NewInput
  // > {
  //   const merged: any = new ZodObject({
  //     unknownKeys: merging._def.unknownKeys,
  //     catchall: merging._def.catchall,
  //     shape: () =>
  //       objectUtil.mergeShapes(this._def.shape(), merging._def.shape()),
  //     typeName: ZodFirstPartyTypeKind.ZodObject,
  //   }) as any;
  //   return merged;
  // }
  setKey(key, schema) {
    return this.augment({ [key]: schema });
  }
  // merge<Incoming extends AnyZodObject>(
  //   merging: Incoming
  // ): //ZodObject<T & Incoming["_shape"], UnknownKeys, Catchall> = (merging) => {
  // ZodObject<
  //   extendShape<T, ReturnType<Incoming["_def"]["shape"]>>,
  //   Incoming["_def"]["unknownKeys"],
  //   Incoming["_def"]["catchall"]
  // > {
  //   // const mergedShape = objectUtil.mergeShapes(
  //   //   this._def.shape(),
  //   //   merging._def.shape()
  //   // );
  //   const merged: any = new ZodObject({
  //     unknownKeys: merging._def.unknownKeys,
  //     catchall: merging._def.catchall,
  //     shape: () =>
  //       objectUtil.mergeShapes(this._def.shape(), merging._def.shape()),
  //     typeName: ZodFirstPartyTypeKind.ZodObject,
  //   }) as any;
  //   return merged;
  // }
  catchall(index) {
    return new _ZodObject({
      ...this._def,
      catchall: index
    });
  }
  pick(mask) {
    const shape = {};
    for (const key of util.objectKeys(mask)) {
      if (mask[key] && this.shape[key]) {
        shape[key] = this.shape[key];
      }
    }
    return new _ZodObject({
      ...this._def,
      shape: () => shape
    });
  }
  omit(mask) {
    const shape = {};
    for (const key of util.objectKeys(this.shape)) {
      if (!mask[key]) {
        shape[key] = this.shape[key];
      }
    }
    return new _ZodObject({
      ...this._def,
      shape: () => shape
    });
  }
  /**
   * @deprecated
   */
  deepPartial() {
    return deepPartialify(this);
  }
  partial(mask) {
    const newShape = {};
    for (const key of util.objectKeys(this.shape)) {
      const fieldSchema = this.shape[key];
      if (mask && !mask[key]) {
        newShape[key] = fieldSchema;
      } else {
        newShape[key] = fieldSchema.optional();
      }
    }
    return new _ZodObject({
      ...this._def,
      shape: () => newShape
    });
  }
  required(mask) {
    const newShape = {};
    for (const key of util.objectKeys(this.shape)) {
      if (mask && !mask[key]) {
        newShape[key] = this.shape[key];
      } else {
        const fieldSchema = this.shape[key];
        let newField = fieldSchema;
        while (newField instanceof ZodOptional) {
          newField = newField._def.innerType;
        }
        newShape[key] = newField;
      }
    }
    return new _ZodObject({
      ...this._def,
      shape: () => newShape
    });
  }
  keyof() {
    return createZodEnum(util.objectKeys(this.shape));
  }
};
ZodObject.create = (shape, params) => {
  return new ZodObject({
    shape: () => shape,
    unknownKeys: "strip",
    catchall: ZodNever.create(),
    typeName: ZodFirstPartyTypeKind.ZodObject,
    ...processCreateParams(params)
  });
};
ZodObject.strictCreate = (shape, params) => {
  return new ZodObject({
    shape: () => shape,
    unknownKeys: "strict",
    catchall: ZodNever.create(),
    typeName: ZodFirstPartyTypeKind.ZodObject,
    ...processCreateParams(params)
  });
};
ZodObject.lazycreate = (shape, params) => {
  return new ZodObject({
    shape,
    unknownKeys: "strip",
    catchall: ZodNever.create(),
    typeName: ZodFirstPartyTypeKind.ZodObject,
    ...processCreateParams(params)
  });
};
var ZodUnion = class extends ZodType {
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    const options = this._def.options;
    function handleResults(results) {
      for (const result of results) {
        if (result.result.status === "valid") {
          return result.result;
        }
      }
      for (const result of results) {
        if (result.result.status === "dirty") {
          ctx.common.issues.push(...result.ctx.common.issues);
          return result.result;
        }
      }
      const unionErrors = results.map((result) => new ZodError(result.ctx.common.issues));
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_union,
        unionErrors
      });
      return INVALID;
    }
    if (ctx.common.async) {
      return Promise.all(options.map(async (option) => {
        const childCtx = {
          ...ctx,
          common: {
            ...ctx.common,
            issues: []
          },
          parent: null
        };
        return {
          result: await option._parseAsync({
            data: ctx.data,
            path: ctx.path,
            parent: childCtx
          }),
          ctx: childCtx
        };
      })).then(handleResults);
    } else {
      let dirty = void 0;
      const issues = [];
      for (const option of options) {
        const childCtx = {
          ...ctx,
          common: {
            ...ctx.common,
            issues: []
          },
          parent: null
        };
        const result = option._parseSync({
          data: ctx.data,
          path: ctx.path,
          parent: childCtx
        });
        if (result.status === "valid") {
          return result;
        } else if (result.status === "dirty" && !dirty) {
          dirty = { result, ctx: childCtx };
        }
        if (childCtx.common.issues.length) {
          issues.push(childCtx.common.issues);
        }
      }
      if (dirty) {
        ctx.common.issues.push(...dirty.ctx.common.issues);
        return dirty.result;
      }
      const unionErrors = issues.map((issues2) => new ZodError(issues2));
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_union,
        unionErrors
      });
      return INVALID;
    }
  }
  get options() {
    return this._def.options;
  }
};
ZodUnion.create = (types, params) => {
  return new ZodUnion({
    options: types,
    typeName: ZodFirstPartyTypeKind.ZodUnion,
    ...processCreateParams(params)
  });
};
var getDiscriminator = (type) => {
  if (type instanceof ZodLazy) {
    return getDiscriminator(type.schema);
  } else if (type instanceof ZodEffects) {
    return getDiscriminator(type.innerType());
  } else if (type instanceof ZodLiteral) {
    return [type.value];
  } else if (type instanceof ZodEnum) {
    return type.options;
  } else if (type instanceof ZodNativeEnum) {
    return util.objectValues(type.enum);
  } else if (type instanceof ZodDefault) {
    return getDiscriminator(type._def.innerType);
  } else if (type instanceof ZodUndefined) {
    return [void 0];
  } else if (type instanceof ZodNull) {
    return [null];
  } else if (type instanceof ZodOptional) {
    return [void 0, ...getDiscriminator(type.unwrap())];
  } else if (type instanceof ZodNullable) {
    return [null, ...getDiscriminator(type.unwrap())];
  } else if (type instanceof ZodBranded) {
    return getDiscriminator(type.unwrap());
  } else if (type instanceof ZodReadonly) {
    return getDiscriminator(type.unwrap());
  } else if (type instanceof ZodCatch) {
    return getDiscriminator(type._def.innerType);
  } else {
    return [];
  }
};
var ZodDiscriminatedUnion = class _ZodDiscriminatedUnion extends ZodType {
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.object) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.object,
        received: ctx.parsedType
      });
      return INVALID;
    }
    const discriminator = this.discriminator;
    const discriminatorValue = ctx.data[discriminator];
    const option = this.optionsMap.get(discriminatorValue);
    if (!option) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_union_discriminator,
        options: Array.from(this.optionsMap.keys()),
        path: [discriminator]
      });
      return INVALID;
    }
    if (ctx.common.async) {
      return option._parseAsync({
        data: ctx.data,
        path: ctx.path,
        parent: ctx
      });
    } else {
      return option._parseSync({
        data: ctx.data,
        path: ctx.path,
        parent: ctx
      });
    }
  }
  get discriminator() {
    return this._def.discriminator;
  }
  get options() {
    return this._def.options;
  }
  get optionsMap() {
    return this._def.optionsMap;
  }
  /**
   * The constructor of the discriminated union schema. Its behaviour is very similar to that of the normal z.union() constructor.
   * However, it only allows a union of objects, all of which need to share a discriminator property. This property must
   * have a different value for each object in the union.
   * @param discriminator the name of the discriminator property
   * @param types an array of object schemas
   * @param params
   */
  static create(discriminator, options, params) {
    const optionsMap = /* @__PURE__ */ new Map();
    for (const type of options) {
      const discriminatorValues = getDiscriminator(type.shape[discriminator]);
      if (!discriminatorValues.length) {
        throw new Error(`A discriminator value for key \`${discriminator}\` could not be extracted from all schema options`);
      }
      for (const value of discriminatorValues) {
        if (optionsMap.has(value)) {
          throw new Error(`Discriminator property ${String(discriminator)} has duplicate value ${String(value)}`);
        }
        optionsMap.set(value, type);
      }
    }
    return new _ZodDiscriminatedUnion({
      typeName: ZodFirstPartyTypeKind.ZodDiscriminatedUnion,
      discriminator,
      options,
      optionsMap,
      ...processCreateParams(params)
    });
  }
};
function mergeValues(a, b) {
  const aType = getParsedType(a);
  const bType = getParsedType(b);
  if (a === b) {
    return { valid: true, data: a };
  } else if (aType === ZodParsedType.object && bType === ZodParsedType.object) {
    const bKeys = util.objectKeys(b);
    const sharedKeys = util.objectKeys(a).filter((key) => bKeys.indexOf(key) !== -1);
    const newObj = { ...a, ...b };
    for (const key of sharedKeys) {
      const sharedValue = mergeValues(a[key], b[key]);
      if (!sharedValue.valid) {
        return { valid: false };
      }
      newObj[key] = sharedValue.data;
    }
    return { valid: true, data: newObj };
  } else if (aType === ZodParsedType.array && bType === ZodParsedType.array) {
    if (a.length !== b.length) {
      return { valid: false };
    }
    const newArray = [];
    for (let index = 0; index < a.length; index++) {
      const itemA = a[index];
      const itemB = b[index];
      const sharedValue = mergeValues(itemA, itemB);
      if (!sharedValue.valid) {
        return { valid: false };
      }
      newArray.push(sharedValue.data);
    }
    return { valid: true, data: newArray };
  } else if (aType === ZodParsedType.date && bType === ZodParsedType.date && +a === +b) {
    return { valid: true, data: a };
  } else {
    return { valid: false };
  }
}
var ZodIntersection = class extends ZodType {
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    const handleParsed = (parsedLeft, parsedRight) => {
      if (isAborted(parsedLeft) || isAborted(parsedRight)) {
        return INVALID;
      }
      const merged = mergeValues(parsedLeft.value, parsedRight.value);
      if (!merged.valid) {
        addIssueToContext(ctx, {
          code: ZodIssueCode.invalid_intersection_types
        });
        return INVALID;
      }
      if (isDirty(parsedLeft) || isDirty(parsedRight)) {
        status.dirty();
      }
      return { status: status.value, value: merged.data };
    };
    if (ctx.common.async) {
      return Promise.all([
        this._def.left._parseAsync({
          data: ctx.data,
          path: ctx.path,
          parent: ctx
        }),
        this._def.right._parseAsync({
          data: ctx.data,
          path: ctx.path,
          parent: ctx
        })
      ]).then(([left, right]) => handleParsed(left, right));
    } else {
      return handleParsed(this._def.left._parseSync({
        data: ctx.data,
        path: ctx.path,
        parent: ctx
      }), this._def.right._parseSync({
        data: ctx.data,
        path: ctx.path,
        parent: ctx
      }));
    }
  }
};
ZodIntersection.create = (left, right, params) => {
  return new ZodIntersection({
    left,
    right,
    typeName: ZodFirstPartyTypeKind.ZodIntersection,
    ...processCreateParams(params)
  });
};
var ZodTuple = class _ZodTuple extends ZodType {
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.array) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.array,
        received: ctx.parsedType
      });
      return INVALID;
    }
    if (ctx.data.length < this._def.items.length) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.too_small,
        minimum: this._def.items.length,
        inclusive: true,
        exact: false,
        type: "array"
      });
      return INVALID;
    }
    const rest = this._def.rest;
    if (!rest && ctx.data.length > this._def.items.length) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.too_big,
        maximum: this._def.items.length,
        inclusive: true,
        exact: false,
        type: "array"
      });
      status.dirty();
    }
    const items = [...ctx.data].map((item, itemIndex) => {
      const schema = this._def.items[itemIndex] || this._def.rest;
      if (!schema)
        return null;
      return schema._parse(new ParseInputLazyPath(ctx, item, ctx.path, itemIndex));
    }).filter((x) => !!x);
    if (ctx.common.async) {
      return Promise.all(items).then((results) => {
        return ParseStatus.mergeArray(status, results);
      });
    } else {
      return ParseStatus.mergeArray(status, items);
    }
  }
  get items() {
    return this._def.items;
  }
  rest(rest) {
    return new _ZodTuple({
      ...this._def,
      rest
    });
  }
};
ZodTuple.create = (schemas, params) => {
  if (!Array.isArray(schemas)) {
    throw new Error("You must pass an array of schemas to z.tuple([ ... ])");
  }
  return new ZodTuple({
    items: schemas,
    typeName: ZodFirstPartyTypeKind.ZodTuple,
    rest: null,
    ...processCreateParams(params)
  });
};
var ZodRecord = class _ZodRecord extends ZodType {
  get keySchema() {
    return this._def.keyType;
  }
  get valueSchema() {
    return this._def.valueType;
  }
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.object) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.object,
        received: ctx.parsedType
      });
      return INVALID;
    }
    const pairs = [];
    const keyType = this._def.keyType;
    const valueType = this._def.valueType;
    for (const key in ctx.data) {
      pairs.push({
        key: keyType._parse(new ParseInputLazyPath(ctx, key, ctx.path, key)),
        value: valueType._parse(new ParseInputLazyPath(ctx, ctx.data[key], ctx.path, key)),
        alwaysSet: key in ctx.data
      });
    }
    if (ctx.common.async) {
      return ParseStatus.mergeObjectAsync(status, pairs);
    } else {
      return ParseStatus.mergeObjectSync(status, pairs);
    }
  }
  get element() {
    return this._def.valueType;
  }
  static create(first, second, third) {
    if (second instanceof ZodType) {
      return new _ZodRecord({
        keyType: first,
        valueType: second,
        typeName: ZodFirstPartyTypeKind.ZodRecord,
        ...processCreateParams(third)
      });
    }
    return new _ZodRecord({
      keyType: ZodString.create(),
      valueType: first,
      typeName: ZodFirstPartyTypeKind.ZodRecord,
      ...processCreateParams(second)
    });
  }
};
var ZodMap = class extends ZodType {
  get keySchema() {
    return this._def.keyType;
  }
  get valueSchema() {
    return this._def.valueType;
  }
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.map) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.map,
        received: ctx.parsedType
      });
      return INVALID;
    }
    const keyType = this._def.keyType;
    const valueType = this._def.valueType;
    const pairs = [...ctx.data.entries()].map(([key, value], index) => {
      return {
        key: keyType._parse(new ParseInputLazyPath(ctx, key, ctx.path, [index, "key"])),
        value: valueType._parse(new ParseInputLazyPath(ctx, value, ctx.path, [index, "value"]))
      };
    });
    if (ctx.common.async) {
      const finalMap = /* @__PURE__ */ new Map();
      return Promise.resolve().then(async () => {
        for (const pair of pairs) {
          const key = await pair.key;
          const value = await pair.value;
          if (key.status === "aborted" || value.status === "aborted") {
            return INVALID;
          }
          if (key.status === "dirty" || value.status === "dirty") {
            status.dirty();
          }
          finalMap.set(key.value, value.value);
        }
        return { status: status.value, value: finalMap };
      });
    } else {
      const finalMap = /* @__PURE__ */ new Map();
      for (const pair of pairs) {
        const key = pair.key;
        const value = pair.value;
        if (key.status === "aborted" || value.status === "aborted") {
          return INVALID;
        }
        if (key.status === "dirty" || value.status === "dirty") {
          status.dirty();
        }
        finalMap.set(key.value, value.value);
      }
      return { status: status.value, value: finalMap };
    }
  }
};
ZodMap.create = (keyType, valueType, params) => {
  return new ZodMap({
    valueType,
    keyType,
    typeName: ZodFirstPartyTypeKind.ZodMap,
    ...processCreateParams(params)
  });
};
var ZodSet = class _ZodSet extends ZodType {
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.set) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.set,
        received: ctx.parsedType
      });
      return INVALID;
    }
    const def = this._def;
    if (def.minSize !== null) {
      if (ctx.data.size < def.minSize.value) {
        addIssueToContext(ctx, {
          code: ZodIssueCode.too_small,
          minimum: def.minSize.value,
          type: "set",
          inclusive: true,
          exact: false,
          message: def.minSize.message
        });
        status.dirty();
      }
    }
    if (def.maxSize !== null) {
      if (ctx.data.size > def.maxSize.value) {
        addIssueToContext(ctx, {
          code: ZodIssueCode.too_big,
          maximum: def.maxSize.value,
          type: "set",
          inclusive: true,
          exact: false,
          message: def.maxSize.message
        });
        status.dirty();
      }
    }
    const valueType = this._def.valueType;
    function finalizeSet(elements2) {
      const parsedSet = /* @__PURE__ */ new Set();
      for (const element of elements2) {
        if (element.status === "aborted")
          return INVALID;
        if (element.status === "dirty")
          status.dirty();
        parsedSet.add(element.value);
      }
      return { status: status.value, value: parsedSet };
    }
    const elements = [...ctx.data.values()].map((item, i) => valueType._parse(new ParseInputLazyPath(ctx, item, ctx.path, i)));
    if (ctx.common.async) {
      return Promise.all(elements).then((elements2) => finalizeSet(elements2));
    } else {
      return finalizeSet(elements);
    }
  }
  min(minSize, message) {
    return new _ZodSet({
      ...this._def,
      minSize: { value: minSize, message: errorUtil.toString(message) }
    });
  }
  max(maxSize, message) {
    return new _ZodSet({
      ...this._def,
      maxSize: { value: maxSize, message: errorUtil.toString(message) }
    });
  }
  size(size, message) {
    return this.min(size, message).max(size, message);
  }
  nonempty(message) {
    return this.min(1, message);
  }
};
ZodSet.create = (valueType, params) => {
  return new ZodSet({
    valueType,
    minSize: null,
    maxSize: null,
    typeName: ZodFirstPartyTypeKind.ZodSet,
    ...processCreateParams(params)
  });
};
var ZodFunction = class _ZodFunction extends ZodType {
  constructor() {
    super(...arguments);
    this.validate = this.implement;
  }
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.function) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.function,
        received: ctx.parsedType
      });
      return INVALID;
    }
    function makeArgsIssue(args, error) {
      return makeIssue({
        data: args,
        path: ctx.path,
        errorMaps: [ctx.common.contextualErrorMap, ctx.schemaErrorMap, getErrorMap(), en_default].filter((x) => !!x),
        issueData: {
          code: ZodIssueCode.invalid_arguments,
          argumentsError: error
        }
      });
    }
    function makeReturnsIssue(returns, error) {
      return makeIssue({
        data: returns,
        path: ctx.path,
        errorMaps: [ctx.common.contextualErrorMap, ctx.schemaErrorMap, getErrorMap(), en_default].filter((x) => !!x),
        issueData: {
          code: ZodIssueCode.invalid_return_type,
          returnTypeError: error
        }
      });
    }
    const params = { errorMap: ctx.common.contextualErrorMap };
    const fn = ctx.data;
    if (this._def.returns instanceof ZodPromise) {
      const me = this;
      return OK(async function(...args) {
        const error = new ZodError([]);
        const parsedArgs = await me._def.args.parseAsync(args, params).catch((e) => {
          error.addIssue(makeArgsIssue(args, e));
          throw error;
        });
        const result = await Reflect.apply(fn, this, parsedArgs);
        const parsedReturns = await me._def.returns._def.type.parseAsync(result, params).catch((e) => {
          error.addIssue(makeReturnsIssue(result, e));
          throw error;
        });
        return parsedReturns;
      });
    } else {
      const me = this;
      return OK(function(...args) {
        const parsedArgs = me._def.args.safeParse(args, params);
        if (!parsedArgs.success) {
          throw new ZodError([makeArgsIssue(args, parsedArgs.error)]);
        }
        const result = Reflect.apply(fn, this, parsedArgs.data);
        const parsedReturns = me._def.returns.safeParse(result, params);
        if (!parsedReturns.success) {
          throw new ZodError([makeReturnsIssue(result, parsedReturns.error)]);
        }
        return parsedReturns.data;
      });
    }
  }
  parameters() {
    return this._def.args;
  }
  returnType() {
    return this._def.returns;
  }
  args(...items) {
    return new _ZodFunction({
      ...this._def,
      args: ZodTuple.create(items).rest(ZodUnknown.create())
    });
  }
  returns(returnType) {
    return new _ZodFunction({
      ...this._def,
      returns: returnType
    });
  }
  implement(func) {
    const validatedFunc = this.parse(func);
    return validatedFunc;
  }
  strictImplement(func) {
    const validatedFunc = this.parse(func);
    return validatedFunc;
  }
  static create(args, returns, params) {
    return new _ZodFunction({
      args: args ? args : ZodTuple.create([]).rest(ZodUnknown.create()),
      returns: returns || ZodUnknown.create(),
      typeName: ZodFirstPartyTypeKind.ZodFunction,
      ...processCreateParams(params)
    });
  }
};
var ZodLazy = class extends ZodType {
  get schema() {
    return this._def.getter();
  }
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    const lazySchema = this._def.getter();
    return lazySchema._parse({ data: ctx.data, path: ctx.path, parent: ctx });
  }
};
ZodLazy.create = (getter, params) => {
  return new ZodLazy({
    getter,
    typeName: ZodFirstPartyTypeKind.ZodLazy,
    ...processCreateParams(params)
  });
};
var ZodLiteral = class extends ZodType {
  _parse(input) {
    if (input.data !== this._def.value) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        received: ctx.data,
        code: ZodIssueCode.invalid_literal,
        expected: this._def.value
      });
      return INVALID;
    }
    return { status: "valid", value: input.data };
  }
  get value() {
    return this._def.value;
  }
};
ZodLiteral.create = (value, params) => {
  return new ZodLiteral({
    value,
    typeName: ZodFirstPartyTypeKind.ZodLiteral,
    ...processCreateParams(params)
  });
};
function createZodEnum(values, params) {
  return new ZodEnum({
    values,
    typeName: ZodFirstPartyTypeKind.ZodEnum,
    ...processCreateParams(params)
  });
}
var ZodEnum = class _ZodEnum extends ZodType {
  _parse(input) {
    if (typeof input.data !== "string") {
      const ctx = this._getOrReturnCtx(input);
      const expectedValues = this._def.values;
      addIssueToContext(ctx, {
        expected: util.joinValues(expectedValues),
        received: ctx.parsedType,
        code: ZodIssueCode.invalid_type
      });
      return INVALID;
    }
    if (!this._cache) {
      this._cache = new Set(this._def.values);
    }
    if (!this._cache.has(input.data)) {
      const ctx = this._getOrReturnCtx(input);
      const expectedValues = this._def.values;
      addIssueToContext(ctx, {
        received: ctx.data,
        code: ZodIssueCode.invalid_enum_value,
        options: expectedValues
      });
      return INVALID;
    }
    return OK(input.data);
  }
  get options() {
    return this._def.values;
  }
  get enum() {
    const enumValues = {};
    for (const val of this._def.values) {
      enumValues[val] = val;
    }
    return enumValues;
  }
  get Values() {
    const enumValues = {};
    for (const val of this._def.values) {
      enumValues[val] = val;
    }
    return enumValues;
  }
  get Enum() {
    const enumValues = {};
    for (const val of this._def.values) {
      enumValues[val] = val;
    }
    return enumValues;
  }
  extract(values, newDef = this._def) {
    return _ZodEnum.create(values, {
      ...this._def,
      ...newDef
    });
  }
  exclude(values, newDef = this._def) {
    return _ZodEnum.create(this.options.filter((opt) => !values.includes(opt)), {
      ...this._def,
      ...newDef
    });
  }
};
ZodEnum.create = createZodEnum;
var ZodNativeEnum = class extends ZodType {
  _parse(input) {
    const nativeEnumValues = util.getValidEnumValues(this._def.values);
    const ctx = this._getOrReturnCtx(input);
    if (ctx.parsedType !== ZodParsedType.string && ctx.parsedType !== ZodParsedType.number) {
      const expectedValues = util.objectValues(nativeEnumValues);
      addIssueToContext(ctx, {
        expected: util.joinValues(expectedValues),
        received: ctx.parsedType,
        code: ZodIssueCode.invalid_type
      });
      return INVALID;
    }
    if (!this._cache) {
      this._cache = new Set(util.getValidEnumValues(this._def.values));
    }
    if (!this._cache.has(input.data)) {
      const expectedValues = util.objectValues(nativeEnumValues);
      addIssueToContext(ctx, {
        received: ctx.data,
        code: ZodIssueCode.invalid_enum_value,
        options: expectedValues
      });
      return INVALID;
    }
    return OK(input.data);
  }
  get enum() {
    return this._def.values;
  }
};
ZodNativeEnum.create = (values, params) => {
  return new ZodNativeEnum({
    values,
    typeName: ZodFirstPartyTypeKind.ZodNativeEnum,
    ...processCreateParams(params)
  });
};
var ZodPromise = class extends ZodType {
  unwrap() {
    return this._def.type;
  }
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.promise && ctx.common.async === false) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.promise,
        received: ctx.parsedType
      });
      return INVALID;
    }
    const promisified = ctx.parsedType === ZodParsedType.promise ? ctx.data : Promise.resolve(ctx.data);
    return OK(promisified.then((data) => {
      return this._def.type.parseAsync(data, {
        path: ctx.path,
        errorMap: ctx.common.contextualErrorMap
      });
    }));
  }
};
ZodPromise.create = (schema, params) => {
  return new ZodPromise({
    type: schema,
    typeName: ZodFirstPartyTypeKind.ZodPromise,
    ...processCreateParams(params)
  });
};
var ZodEffects = class extends ZodType {
  innerType() {
    return this._def.schema;
  }
  sourceType() {
    return this._def.schema._def.typeName === ZodFirstPartyTypeKind.ZodEffects ? this._def.schema.sourceType() : this._def.schema;
  }
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    const effect = this._def.effect || null;
    const checkCtx = {
      addIssue: (arg) => {
        addIssueToContext(ctx, arg);
        if (arg.fatal) {
          status.abort();
        } else {
          status.dirty();
        }
      },
      get path() {
        return ctx.path;
      }
    };
    checkCtx.addIssue = checkCtx.addIssue.bind(checkCtx);
    if (effect.type === "preprocess") {
      const processed = effect.transform(ctx.data, checkCtx);
      if (ctx.common.async) {
        return Promise.resolve(processed).then(async (processed2) => {
          if (status.value === "aborted")
            return INVALID;
          const result = await this._def.schema._parseAsync({
            data: processed2,
            path: ctx.path,
            parent: ctx
          });
          if (result.status === "aborted")
            return INVALID;
          if (result.status === "dirty")
            return DIRTY(result.value);
          if (status.value === "dirty")
            return DIRTY(result.value);
          return result;
        });
      } else {
        if (status.value === "aborted")
          return INVALID;
        const result = this._def.schema._parseSync({
          data: processed,
          path: ctx.path,
          parent: ctx
        });
        if (result.status === "aborted")
          return INVALID;
        if (result.status === "dirty")
          return DIRTY(result.value);
        if (status.value === "dirty")
          return DIRTY(result.value);
        return result;
      }
    }
    if (effect.type === "refinement") {
      const executeRefinement = (acc) => {
        const result = effect.refinement(acc, checkCtx);
        if (ctx.common.async) {
          return Promise.resolve(result);
        }
        if (result instanceof Promise) {
          throw new Error("Async refinement encountered during synchronous parse operation. Use .parseAsync instead.");
        }
        return acc;
      };
      if (ctx.common.async === false) {
        const inner = this._def.schema._parseSync({
          data: ctx.data,
          path: ctx.path,
          parent: ctx
        });
        if (inner.status === "aborted")
          return INVALID;
        if (inner.status === "dirty")
          status.dirty();
        executeRefinement(inner.value);
        return { status: status.value, value: inner.value };
      } else {
        return this._def.schema._parseAsync({ data: ctx.data, path: ctx.path, parent: ctx }).then((inner) => {
          if (inner.status === "aborted")
            return INVALID;
          if (inner.status === "dirty")
            status.dirty();
          return executeRefinement(inner.value).then(() => {
            return { status: status.value, value: inner.value };
          });
        });
      }
    }
    if (effect.type === "transform") {
      if (ctx.common.async === false) {
        const base = this._def.schema._parseSync({
          data: ctx.data,
          path: ctx.path,
          parent: ctx
        });
        if (!isValid(base))
          return INVALID;
        const result = effect.transform(base.value, checkCtx);
        if (result instanceof Promise) {
          throw new Error(`Asynchronous transform encountered during synchronous parse operation. Use .parseAsync instead.`);
        }
        return { status: status.value, value: result };
      } else {
        return this._def.schema._parseAsync({ data: ctx.data, path: ctx.path, parent: ctx }).then((base) => {
          if (!isValid(base))
            return INVALID;
          return Promise.resolve(effect.transform(base.value, checkCtx)).then((result) => ({
            status: status.value,
            value: result
          }));
        });
      }
    }
    util.assertNever(effect);
  }
};
ZodEffects.create = (schema, effect, params) => {
  return new ZodEffects({
    schema,
    typeName: ZodFirstPartyTypeKind.ZodEffects,
    effect,
    ...processCreateParams(params)
  });
};
ZodEffects.createWithPreprocess = (preprocess, schema, params) => {
  return new ZodEffects({
    schema,
    effect: { type: "preprocess", transform: preprocess },
    typeName: ZodFirstPartyTypeKind.ZodEffects,
    ...processCreateParams(params)
  });
};
var ZodOptional = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType === ZodParsedType.undefined) {
      return OK(void 0);
    }
    return this._def.innerType._parse(input);
  }
  unwrap() {
    return this._def.innerType;
  }
};
ZodOptional.create = (type, params) => {
  return new ZodOptional({
    innerType: type,
    typeName: ZodFirstPartyTypeKind.ZodOptional,
    ...processCreateParams(params)
  });
};
var ZodNullable = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType === ZodParsedType.null) {
      return OK(null);
    }
    return this._def.innerType._parse(input);
  }
  unwrap() {
    return this._def.innerType;
  }
};
ZodNullable.create = (type, params) => {
  return new ZodNullable({
    innerType: type,
    typeName: ZodFirstPartyTypeKind.ZodNullable,
    ...processCreateParams(params)
  });
};
var ZodDefault = class extends ZodType {
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    let data = ctx.data;
    if (ctx.parsedType === ZodParsedType.undefined) {
      data = this._def.defaultValue();
    }
    return this._def.innerType._parse({
      data,
      path: ctx.path,
      parent: ctx
    });
  }
  removeDefault() {
    return this._def.innerType;
  }
};
ZodDefault.create = (type, params) => {
  return new ZodDefault({
    innerType: type,
    typeName: ZodFirstPartyTypeKind.ZodDefault,
    defaultValue: typeof params.default === "function" ? params.default : () => params.default,
    ...processCreateParams(params)
  });
};
var ZodCatch = class extends ZodType {
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    const newCtx = {
      ...ctx,
      common: {
        ...ctx.common,
        issues: []
      }
    };
    const result = this._def.innerType._parse({
      data: newCtx.data,
      path: newCtx.path,
      parent: {
        ...newCtx
      }
    });
    if (isAsync(result)) {
      return result.then((result2) => {
        return {
          status: "valid",
          value: result2.status === "valid" ? result2.value : this._def.catchValue({
            get error() {
              return new ZodError(newCtx.common.issues);
            },
            input: newCtx.data
          })
        };
      });
    } else {
      return {
        status: "valid",
        value: result.status === "valid" ? result.value : this._def.catchValue({
          get error() {
            return new ZodError(newCtx.common.issues);
          },
          input: newCtx.data
        })
      };
    }
  }
  removeCatch() {
    return this._def.innerType;
  }
};
ZodCatch.create = (type, params) => {
  return new ZodCatch({
    innerType: type,
    typeName: ZodFirstPartyTypeKind.ZodCatch,
    catchValue: typeof params.catch === "function" ? params.catch : () => params.catch,
    ...processCreateParams(params)
  });
};
var ZodNaN = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.nan) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.nan,
        received: ctx.parsedType
      });
      return INVALID;
    }
    return { status: "valid", value: input.data };
  }
};
ZodNaN.create = (params) => {
  return new ZodNaN({
    typeName: ZodFirstPartyTypeKind.ZodNaN,
    ...processCreateParams(params)
  });
};
var BRAND = /* @__PURE__ */ Symbol("zod_brand");
var ZodBranded = class extends ZodType {
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    const data = ctx.data;
    return this._def.type._parse({
      data,
      path: ctx.path,
      parent: ctx
    });
  }
  unwrap() {
    return this._def.type;
  }
};
var ZodPipeline = class _ZodPipeline extends ZodType {
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    if (ctx.common.async) {
      const handleAsync = async () => {
        const inResult = await this._def.in._parseAsync({
          data: ctx.data,
          path: ctx.path,
          parent: ctx
        });
        if (inResult.status === "aborted")
          return INVALID;
        if (inResult.status === "dirty") {
          status.dirty();
          return DIRTY(inResult.value);
        } else {
          return this._def.out._parseAsync({
            data: inResult.value,
            path: ctx.path,
            parent: ctx
          });
        }
      };
      return handleAsync();
    } else {
      const inResult = this._def.in._parseSync({
        data: ctx.data,
        path: ctx.path,
        parent: ctx
      });
      if (inResult.status === "aborted")
        return INVALID;
      if (inResult.status === "dirty") {
        status.dirty();
        return {
          status: "dirty",
          value: inResult.value
        };
      } else {
        return this._def.out._parseSync({
          data: inResult.value,
          path: ctx.path,
          parent: ctx
        });
      }
    }
  }
  static create(a, b) {
    return new _ZodPipeline({
      in: a,
      out: b,
      typeName: ZodFirstPartyTypeKind.ZodPipeline
    });
  }
};
var ZodReadonly = class extends ZodType {
  _parse(input) {
    const result = this._def.innerType._parse(input);
    const freeze2 = (data) => {
      if (isValid(data)) {
        data.value = Object.freeze(data.value);
      }
      return data;
    };
    return isAsync(result) ? result.then((data) => freeze2(data)) : freeze2(result);
  }
  unwrap() {
    return this._def.innerType;
  }
};
ZodReadonly.create = (type, params) => {
  return new ZodReadonly({
    innerType: type,
    typeName: ZodFirstPartyTypeKind.ZodReadonly,
    ...processCreateParams(params)
  });
};
function cleanParams(params, data) {
  const p = typeof params === "function" ? params(data) : typeof params === "string" ? { message: params } : params;
  const p2 = typeof p === "string" ? { message: p } : p;
  return p2;
}
function custom(check, _params = {}, fatal) {
  if (check)
    return ZodAny.create().superRefine((data, ctx) => {
      const r = check(data);
      if (r instanceof Promise) {
        return r.then((r2) => {
          if (!r2) {
            const params = cleanParams(_params, data);
            const _fatal = params.fatal ?? fatal ?? true;
            ctx.addIssue({ code: "custom", ...params, fatal: _fatal });
          }
        });
      }
      if (!r) {
        const params = cleanParams(_params, data);
        const _fatal = params.fatal ?? fatal ?? true;
        ctx.addIssue({ code: "custom", ...params, fatal: _fatal });
      }
      return;
    });
  return ZodAny.create();
}
var late = {
  object: ZodObject.lazycreate
};
var ZodFirstPartyTypeKind;
(function(ZodFirstPartyTypeKind2) {
  ZodFirstPartyTypeKind2["ZodString"] = "ZodString";
  ZodFirstPartyTypeKind2["ZodNumber"] = "ZodNumber";
  ZodFirstPartyTypeKind2["ZodNaN"] = "ZodNaN";
  ZodFirstPartyTypeKind2["ZodBigInt"] = "ZodBigInt";
  ZodFirstPartyTypeKind2["ZodBoolean"] = "ZodBoolean";
  ZodFirstPartyTypeKind2["ZodDate"] = "ZodDate";
  ZodFirstPartyTypeKind2["ZodSymbol"] = "ZodSymbol";
  ZodFirstPartyTypeKind2["ZodUndefined"] = "ZodUndefined";
  ZodFirstPartyTypeKind2["ZodNull"] = "ZodNull";
  ZodFirstPartyTypeKind2["ZodAny"] = "ZodAny";
  ZodFirstPartyTypeKind2["ZodUnknown"] = "ZodUnknown";
  ZodFirstPartyTypeKind2["ZodNever"] = "ZodNever";
  ZodFirstPartyTypeKind2["ZodVoid"] = "ZodVoid";
  ZodFirstPartyTypeKind2["ZodArray"] = "ZodArray";
  ZodFirstPartyTypeKind2["ZodObject"] = "ZodObject";
  ZodFirstPartyTypeKind2["ZodUnion"] = "ZodUnion";
  ZodFirstPartyTypeKind2["ZodDiscriminatedUnion"] = "ZodDiscriminatedUnion";
  ZodFirstPartyTypeKind2["ZodIntersection"] = "ZodIntersection";
  ZodFirstPartyTypeKind2["ZodTuple"] = "ZodTuple";
  ZodFirstPartyTypeKind2["ZodRecord"] = "ZodRecord";
  ZodFirstPartyTypeKind2["ZodMap"] = "ZodMap";
  ZodFirstPartyTypeKind2["ZodSet"] = "ZodSet";
  ZodFirstPartyTypeKind2["ZodFunction"] = "ZodFunction";
  ZodFirstPartyTypeKind2["ZodLazy"] = "ZodLazy";
  ZodFirstPartyTypeKind2["ZodLiteral"] = "ZodLiteral";
  ZodFirstPartyTypeKind2["ZodEnum"] = "ZodEnum";
  ZodFirstPartyTypeKind2["ZodEffects"] = "ZodEffects";
  ZodFirstPartyTypeKind2["ZodNativeEnum"] = "ZodNativeEnum";
  ZodFirstPartyTypeKind2["ZodOptional"] = "ZodOptional";
  ZodFirstPartyTypeKind2["ZodNullable"] = "ZodNullable";
  ZodFirstPartyTypeKind2["ZodDefault"] = "ZodDefault";
  ZodFirstPartyTypeKind2["ZodCatch"] = "ZodCatch";
  ZodFirstPartyTypeKind2["ZodPromise"] = "ZodPromise";
  ZodFirstPartyTypeKind2["ZodBranded"] = "ZodBranded";
  ZodFirstPartyTypeKind2["ZodPipeline"] = "ZodPipeline";
  ZodFirstPartyTypeKind2["ZodReadonly"] = "ZodReadonly";
})(ZodFirstPartyTypeKind || (ZodFirstPartyTypeKind = {}));
var instanceOfType = (cls, params = {
  message: `Input not instance of ${cls.name}`
}) => custom((data) => data instanceof cls, params);
var stringType = ZodString.create;
var numberType = ZodNumber.create;
var nanType = ZodNaN.create;
var bigIntType = ZodBigInt.create;
var booleanType = ZodBoolean.create;
var dateType = ZodDate.create;
var symbolType = ZodSymbol.create;
var undefinedType = ZodUndefined.create;
var nullType = ZodNull.create;
var anyType = ZodAny.create;
var unknownType = ZodUnknown.create;
var neverType = ZodNever.create;
var voidType = ZodVoid.create;
var arrayType = ZodArray.create;
var objectType = ZodObject.create;
var strictObjectType = ZodObject.strictCreate;
var unionType = ZodUnion.create;
var discriminatedUnionType = ZodDiscriminatedUnion.create;
var intersectionType = ZodIntersection.create;
var tupleType = ZodTuple.create;
var recordType = ZodRecord.create;
var mapType = ZodMap.create;
var setType = ZodSet.create;
var functionType = ZodFunction.create;
var lazyType = ZodLazy.create;
var literalType = ZodLiteral.create;
var enumType = ZodEnum.create;
var nativeEnumType = ZodNativeEnum.create;
var promiseType = ZodPromise.create;
var effectsType = ZodEffects.create;
var optionalType = ZodOptional.create;
var nullableType = ZodNullable.create;
var preprocessType = ZodEffects.createWithPreprocess;
var pipelineType = ZodPipeline.create;
var ostring = () => stringType().optional();
var onumber = () => numberType().optional();
var oboolean = () => booleanType().optional();
var coerce = {
  string: ((arg) => ZodString.create({ ...arg, coerce: true })),
  number: ((arg) => ZodNumber.create({ ...arg, coerce: true })),
  boolean: ((arg) => ZodBoolean.create({
    ...arg,
    coerce: true
  })),
  bigint: ((arg) => ZodBigInt.create({ ...arg, coerce: true })),
  date: ((arg) => ZodDate.create({ ...arg, coerce: true }))
};
var NEVER = INVALID;

// ../packages/graph-ir/dist/schema.js
var GRAPH_IR_SCHEMA_VERSION = "1.1.0";
var READABLE_GRAPH_IR_SCHEMA_VERSIONS = ["1.0.0", "1.1.0"];
var ArchLaneSchema = external_exports.enum(["ui", "api", "domain", "data", "external"]);
var NodeKindSchema = external_exports.enum([
  "app",
  "domain",
  "route",
  "api_route",
  "server_action",
  "component",
  "service",
  "utility",
  "db_table",
  "external_sdk",
  "file"
]);
var EdgeKindSchema = external_exports.enum([
  "import",
  "route_call",
  "server_action_call",
  "db_query",
  "fk_relation",
  "sdk_call"
]);
var EdgeConfidenceSchema = external_exports.enum(["deterministic", "inferred"]);
var HttpMethodSchema = external_exports.enum([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS"
]);
var DirectiveSchema = external_exports.enum(["use_client", "use_server"]);
var GraphNodeSchema = external_exports.object({
  id: external_exports.string().min(1),
  label: external_exports.string().min(1),
  kind: NodeKindSchema,
  lane: ArchLaneSchema,
  filePath: external_exports.string().min(1).optional(),
  domainId: external_exports.string().min(1).optional(),
  appId: external_exports.string().min(1).optional(),
  exportedSymbols: external_exports.array(external_exports.string().min(1)),
  loc: external_exports.number().int().nonnegative().optional(),
  directive: DirectiveSchema.optional(),
  httpMethods: external_exports.array(HttpMethodSchema).optional(),
  isUtility: external_exports.boolean().optional(),
  /**
   * True when the file can run only on the server: it imports "server-only", or at run time it
   * imports a Node module that browser builds cannot provide (see server-code-rule.ts).
   */
  serverOnly: external_exports.boolean().optional(),
  /** True when the app's build config adds a loader rule for this file. */
  buildConfigSetsLoader: external_exports.boolean().optional(),
  summary: external_exports.string().max(400).optional(),
  blobSha: external_exports.string().min(7).max(64).optional()
}).strict();
var GraphEdgeSchema = external_exports.object({
  id: external_exports.string().min(1),
  source: external_exports.string().min(1),
  target: external_exports.string().min(1),
  kind: EdgeKindSchema,
  confidence: EdgeConfidenceSchema,
  symbols: external_exports.array(external_exports.string().min(1)),
  line: external_exports.number().int().positive().optional(),
  /** True when every name behind this link is used only as a type, so TypeScript removes it. */
  typeOnly: external_exports.boolean().optional(),
  /**
   * True on an import from a "use client" file when every name it imports was followed through
   * files the analyzer read and none reaches a server call, and every file loaded for the import
   * runs only code that creates no client when it loads.
   */
  namesReachNoServerCall: external_exports.boolean().optional()
}).strict();
var GraphDomainSchema = external_exports.object({
  id: external_exports.string().min(1),
  label: external_exports.string().min(1),
  appId: external_exports.string().min(1).optional(),
  lane: ArchLaneSchema,
  summary: external_exports.string().max(400).optional(),
  nodeCount: external_exports.number().int().nonnegative()
}).strict();
var RepoMetaSchema = external_exports.object({
  owner: external_exports.string().min(1),
  name: external_exports.string().min(1),
  commitSha: external_exports.string().min(7).max(64),
  defaultBranch: external_exports.string().min(1).optional(),
  ref: external_exports.string().min(1).optional()
}).strict();
var GraphStatsSchema = external_exports.object({
  totalFiles: external_exports.number().int().nonnegative(),
  totalNodes: external_exports.number().int().nonnegative(),
  totalEdges: external_exports.number().int().nonnegative(),
  truncated: external_exports.boolean(),
  droppedCodeFiles: external_exports.number().int().positive().safe().optional(),
  skippedFolders: external_exports.number().int().positive().safe().optional(),
  ignoredFiles: external_exports.number().int().positive().safe().optional(),
  skippedLinks: external_exports.number().int().positive().safe().optional(),
  otherTypeFiles: external_exports.number().int().positive().safe().optional(),
  unparsedFiles: external_exports.number().int().positive().safe().optional(),
  unreadableFiles: external_exports.number().int().positive().safe().optional(),
  unreadableFolders: external_exports.number().int().positive().safe().optional(),
  unreadablePackageJsons: external_exports.number().int().positive().safe().optional(),
  unreadableTsconfigs: external_exports.number().int().positive().safe().optional(),
  unmatchedPackages: external_exports.number().int().positive().safe().optional(),
  stoppedChains: external_exports.number().int().positive().safe().optional()
}).strict();
var GraphIRSchema = external_exports.object({
  schemaVersion: external_exports.enum(READABLE_GRAPH_IR_SCHEMA_VERSIONS),
  repo: RepoMetaSchema,
  generatedAt: external_exports.string().datetime(),
  analyzerVersion: external_exports.string().min(1),
  redacted: external_exports.boolean(),
  stats: GraphStatsSchema,
  domains: external_exports.array(GraphDomainSchema),
  nodes: external_exports.array(GraphNodeSchema),
  edges: external_exports.array(GraphEdgeSchema)
}).strict();
function fileLimitNotice(ir, droppedCodeFiles = ir.stats.droppedCodeFiles) {
  if (!ir.stats.truncated)
    return void 0;
  if (droppedCodeFiles === void 0)
    return "File limit: code files were dropped, but this map does not record how many.";
  return `File limit: ${droppedCodeFiles} code ${droppedCodeFiles === 1 ? "file" : "files"} dropped.`;
}
function runCoverageCounts(coverage) {
  return {
    skippedFolders: coverage.skippedFolders,
    ignoredFiles: coverage.ignoredFiles,
    skippedLinks: coverage.skippedLinks,
    otherTypeFiles: coverage.otherTypeFiles,
    unparsedFiles: coverage.unparsedFiles.length,
    unreadableFiles: coverage.unreadableFiles.length,
    unreadableFolders: coverage.unreadableFolders.length,
    unreadablePackageJsons: coverage.unreadablePackageJsons.length,
    unreadableTsconfigs: coverage.unreadableTsconfigs.length,
    unmatchedPackages: coverage.unmatchedPackages.length,
    stoppedChains: coverage.stoppedChains
  };
}
var COVERAGE_STAT_KEYS = [
  "skippedFolders",
  "ignoredFiles",
  "skippedLinks",
  "otherTypeFiles",
  "unparsedFiles",
  "unreadableFiles",
  "unreadableFolders",
  "unreadablePackageJsons",
  "unreadableTsconfigs",
  "unmatchedPackages",
  "stoppedChains"
];
var COVERAGE_NOTICES = [
  [
    "skippedFolders",
    "Folders not read (listed in .gitignore, or tool folders such as node_modules)"
  ],
  ["ignoredFiles", "Files not read because .gitignore lists them"],
  ["skippedLinks", "Symbolic links not followed"],
  [
    "otherTypeFiles",
    "Files not read because they are not TypeScript, JavaScript, SQL or Prisma files"
  ],
  ["unparsedFiles", "Code files with a syntax error, read only in part"],
  ["unreadableFiles", "Files that could not be read"],
  ["unreadableFolders", "Folders that could not be listed"],
  ["unreadablePackageJsons", "package.json files that could not be read"],
  [
    "unreadableTsconfigs",
    "tsconfig.json files that could not be read (imports there were found by plain file lookup, without path aliases)"
  ],
  ["unmatchedPackages", "Outside packages that match no known service and get no link"],
  ["stoppedChains", "Chains of index files stopped after 25 steps"]
];
var UNRECORDED_COVERAGE_NOTICE = "This map does not record what the run skipped or could not read.";
function mapRecordsCoverage(ir) {
  return COVERAGE_STAT_KEYS.some((key) => ir.stats[key] !== void 0);
}
function runCoverageNotices(ir, coverage, options) {
  if (!coverage && !mapRecordsCoverage(ir))
    return [UNRECORDED_COVERAGE_NOTICE];
  const counts = coverage ? runCoverageCounts(coverage) : ir.stats;
  const hideNames = options?.hideNames === true || ir.redacted;
  const lines = [];
  for (const [key, label] of COVERAGE_NOTICES) {
    const count = counts[key] ?? 0;
    if (count > 0)
      lines.push(`${label}: ${count}.`);
    if (!coverage || hideNames || count === 0)
      continue;
    if (key === "skippedFolders" && coverage.ignoredFolders.length > 0) {
      lines.push(`  Folders not read because .gitignore lists them: ${coverage.ignoredFolders.join(", ")}`);
    }
    if (key === "unreadableFiles" && coverage.unreadableFiles.length > 0) {
      lines.push(`  Files that could not be read: ${coverage.unreadableFiles.join(", ")}`);
    }
    if (key === "unreadableFolders" && coverage.unreadableFolders.length > 0) {
      lines.push(`  Folders that could not be listed: ${coverage.unreadableFolders.join(", ")}`);
    }
    if (key === "unreadablePackageJsons" && coverage.unreadablePackageJsons.length > 0) {
      lines.push(`  package.json files that could not be read: ${coverage.unreadablePackageJsons.join(", ")}`);
    }
  }
  return lines;
}

// ../packages/graph-ir/dist/utility-scorer.js
var PROTECTED_KINDS2 = /* @__PURE__ */ new Set([
  "app",
  "domain",
  "route",
  "api_route",
  "server_action",
  "db_table",
  "external_sdk"
]);
function utilityIdsWrittenToMap(ir, options = {}) {
  const minInDegree = options.minInDegree ?? HELPER_MIN_IMPORTERS;
  const fanInRatio = options.fanInRatio ?? HELPER_IMPORTER_RATIO;
  const counts = importerCounts(ir);
  const threshold = Math.max(minInDegree, Math.ceil(codeNodeCount(ir.nodes) * fanInRatio));
  const ids = /* @__PURE__ */ new Set();
  for (const node of ir.nodes) {
    if (PROTECTED_KINDS2.has(node.kind))
      continue;
    const stored = node.isUtility === true || node.kind === "utility";
    const named = stored || HELPER_NAME_PATTERNS.some((pattern) => pattern.test(node.filePath ?? node.label));
    if (stored || (counts.get(node.id) ?? 0) >= threshold && named)
      ids.add(node.id);
  }
  return ids;
}
function applyUtilityScoring(ir, options = {}) {
  const counts = importerCounts(ir);
  const inDegreeByNodeId = {};
  for (const [id, count] of counts)
    inDegreeByNodeId[id] = count;
  const utilityNodeIds = utilityIdsWrittenToMap(ir, options);
  return {
    ...ir,
    nodes: ir.nodes.map((node) => {
      if (utilityNodeIds.has(node.id)) {
        return { ...node, isUtility: true };
      }
      return { ...node };
    })
  };
}

// ../packages/graph-ir/dist/validate.js
var FORBIDDEN_EGRESS_KEYS = /* @__PURE__ */ new Set([
  "sourcecode",
  "source_code",
  "rawsource",
  "raw_source",
  "rawbody",
  "raw_body",
  "filecontent",
  "file_content",
  "content",
  "envvalue",
  "env_value",
  "secret",
  "secrets",
  "apikey",
  "api_key",
  "privatekey",
  "private_key",
  "token",
  "password"
]);
var SECRET_VALUE_PATTERNS = [
  { name: "Stripe live key", regex: /\bsk_live_[A-Za-z0-9]{16,}\b/ },
  { name: "Stripe restricted key", regex: /\brk_live_[A-Za-z0-9]{16,}\b/ },
  { name: "GitHub PAT", regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: "GitHub fine-grained PAT", regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { name: "Google API key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "AWS access key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "PEM private key", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ }
];
var GraphIRValidationError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "GraphIRValidationError";
  }
};
function assertZeroSourceCodeEgress(payload, path11 = "$") {
  if (payload === null || payload === void 0) {
    return;
  }
  if (typeof payload === "string") {
    for (const pattern of SECRET_VALUE_PATTERNS) {
      if (pattern.regex.test(payload)) {
        throw new GraphIRValidationError(`Zero-trust egress violation at ${path11}: detected secret pattern (${pattern.name})`);
      }
    }
    return;
  }
  if (Array.isArray(payload)) {
    for (let i = 0; i < payload.length; i++) {
      assertZeroSourceCodeEgress(payload[i], `${path11}[${i}]`);
    }
    return;
  }
  if (typeof payload === "object") {
    for (const [key, value] of Object.entries(payload)) {
      if (FORBIDDEN_EGRESS_KEYS.has(key.toLowerCase())) {
        throw new GraphIRValidationError(`Zero-trust egress violation at ${path11}.${key}: forbidden key "${key}" is never permitted in GraphIR`);
      }
      assertZeroSourceCodeEgress(value, `${path11}.${key}`);
    }
  }
}
function parseGraphIR(input) {
  assertZeroSourceCodeEgress(input);
  const parsed = GraphIRSchema.safeParse(input);
  if (!parsed.success) {
    throw new GraphIRValidationError(`Invalid GraphIR v1 payload: ${parsed.error.message}`);
  }
  const ir = parsed.data;
  if (!ir.stats.truncated && ir.stats.droppedCodeFiles !== void 0) {
    throw new GraphIRValidationError("A complete map cannot have dropped code files");
  }
  const nodeIds = /* @__PURE__ */ new Set();
  for (const node of ir.nodes) {
    if (nodeIds.has(node.id)) {
      throw new GraphIRValidationError(`Duplicate node ID "${node.id}"`);
    }
    nodeIds.add(node.id);
  }
  const edgeIds = /* @__PURE__ */ new Set();
  for (const edge of ir.edges) {
    if (edgeIds.has(edge.id)) {
      throw new GraphIRValidationError(`Duplicate edge ID "${edge.id}"`);
    }
    edgeIds.add(edge.id);
    if (!nodeIds.has(edge.source)) {
      throw new GraphIRValidationError(`Dangling edge "${edge.id}": missing source node "${edge.source}"`);
    }
    if (!nodeIds.has(edge.target)) {
      throw new GraphIRValidationError(`Dangling edge "${edge.id}": missing target node "${edge.target}"`);
    }
  }
  return ir;
}
function compareLex4(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
function canonicalizeGraphIR(ir) {
  const domains = [...ir.domains].sort((a, b) => compareLex4(a.id, b.id));
  const nodes = [...ir.nodes].map((node) => ({
    ...node,
    exportedSymbols: [...new Set(node.exportedSymbols)].sort(compareLex4),
    ...node.httpMethods ? { httpMethods: [...new Set(node.httpMethods)].sort(compareLex4) } : {}
  })).sort((a, b) => compareLex4(a.id, b.id));
  const edges = [...ir.edges].map((edge) => ({
    ...edge,
    symbols: [...new Set(edge.symbols)].sort(compareLex4)
  })).sort((a, b) => compareLex4(a.id, b.id));
  return {
    ...ir,
    domains,
    nodes,
    edges
  };
}

// ../packages/analyzer/dist/analyze.js
import { access, readFile as readFile3, realpath as realpath2 } from "node:fs/promises";
import path7 from "node:path";

// ../packages/analyzer/package.json
var package_default = {
  name: "@gittopo/analyzer",
  version: "0.1.0",
  private: true,
  description: "Deterministic Oxc, Prisma, Drizzle, and SQL codebase analyzer producing GraphIR v1 payloads.",
  license: "MIT",
  repository: {
    type: "git",
    url: "git+https://github.com/reasonbuilds/gittopo-oss.git",
    directory: "packages/analyzer"
  },
  homepage: "https://github.com/reasonbuilds/gittopo-oss/tree/main/packages/analyzer#readme",
  bugs: { url: "https://github.com/reasonbuilds/gittopo-oss/issues" },
  engines: { node: ">=22.12.0" },
  type: "module",
  exports: {
    ".": {
      types: "./dist/index.d.ts",
      import: "./dist/index.js"
    }
  },
  files: ["dist", "src"],
  scripts: {
    build: "tsc -p tsconfig.json",
    typecheck: "tsc -p tsconfig.json --noEmit",
    test: "vitest run"
  },
  dependencies: {
    "@gittopo/graph-ir": "workspace:*",
    "oxc-parser": "^0.161.0",
    "oxc-resolver": "^11.25.0"
  },
  devDependencies: {
    "@types/node": "^22.15.0",
    typescript: "^5.8.0",
    vitest: "^3.1.0"
  }
};

// ../packages/analyzer/dist/barrel-resolver.js
var BarrelSymbolResolver = class {
  index = /* @__PURE__ */ new Map();
  /** Files and names where a chain of re-exports was stopped after 25 steps. */
  stoppedChains = /* @__PURE__ */ new Set();
  constructor(modules, resolver) {
    for (const [filePath, mod] of modules) {
      const definedExports = new Set(mod.definedExports);
      const reExports = /* @__PURE__ */ new Map();
      const starExports = [];
      for (const re of mod.reExports) {
        const resolved = resolver.resolve(filePath, re.specifier);
        if (resolved.kind === "internal") {
          reExports.set(re.exportedName, {
            exportedName: re.exportedName,
            importedName: re.importedName,
            targetFile: resolved.filePath,
            isType: re.isType,
            line: re.line
          });
        }
      }
      for (const star of mod.starExports) {
        const resolved = resolver.resolve(filePath, star.specifier);
        if (resolved.kind === "internal") {
          starExports.push({
            targetFile: resolved.filePath,
            ...star.namespaceAlias ? { namespaceAlias: star.namespaceAlias } : {},
            isType: star.isType,
            line: star.line
          });
        }
      }
      const isPureBarrel = !mod.hasLocalDeclarations && definedExports.size === 0 && (reExports.size > 0 || starExports.length > 0);
      this.index.set(filePath, {
        filePath,
        definedExports,
        reExports,
        starExports,
        isPureBarrel
      });
    }
  }
  isPureBarrel(filePath) {
    return this.index.get(filePath)?.isPureBarrel ?? false;
  }
  getEntry(filePath) {
    return this.index.get(filePath);
  }
  /** Number of distinct places where a chain of index files was stopped after 25 steps. */
  stoppedChainCount() {
    return this.stoppedChains.size;
  }
  /**
   * Pass 2: deterministically trace an imported symbol through any chain of
   * named re-exports (`export { a as b } from './x'`) and star re-exports
   * (`export * from './y'`) to its true defining module.
   */
  resolveSymbolOrigin(targetFile, symbolName, visited = /* @__PURE__ */ new Set(), depth = 0) {
    const visitKey = `${targetFile}::${symbolName}`;
    if (!visited.has(visitKey) && depth > 25)
      this.stoppedChains.add(visitKey);
    if (visited.has(visitKey) || depth > 25) {
      return {
        filePath: targetFile,
        symbolName,
        resolvedThroughBarrel: depth > 0
      };
    }
    const entry = this.index.get(targetFile);
    if (!entry) {
      return {
        filePath: targetFile,
        symbolName,
        resolvedThroughBarrel: depth > 0
      };
    }
    if (entry.definedExports.has(symbolName)) {
      return {
        filePath: targetFile,
        symbolName,
        resolvedThroughBarrel: depth > 0
      };
    }
    visited.add(visitKey);
    const namedReExport = entry.reExports.get(symbolName);
    if (namedReExport) {
      return this.resolveSymbolOrigin(namedReExport.targetFile, namedReExport.importedName, visited, depth + 1);
    }
    for (const star of entry.starExports) {
      if (star.namespaceAlias && star.namespaceAlias === symbolName) {
        return {
          filePath: star.targetFile,
          symbolName,
          resolvedThroughBarrel: true
        };
      }
    }
    if (symbolName !== "default") {
      for (const star of entry.starExports) {
        if (star.namespaceAlias)
          continue;
        if (this.definesOrReExportsSymbol(star.targetFile, symbolName, new Set(visited), depth)) {
          return this.resolveSymbolOrigin(star.targetFile, symbolName, visited, depth + 1);
        }
      }
    }
    return {
      filePath: targetFile,
      symbolName,
      resolvedThroughBarrel: depth > 0
    };
  }
  definesOrReExportsSymbol(filePath, symbolName, visited, depth) {
    const key = `${filePath}::${symbolName}`;
    if (!visited.has(key) && depth > 25)
      this.stoppedChains.add(key);
    if (visited.has(key) || depth > 25)
      return false;
    visited.add(key);
    const entry = this.index.get(filePath);
    if (!entry)
      return false;
    if (entry.definedExports.has(symbolName))
      return true;
    const named = entry.reExports.get(symbolName);
    if (named) {
      return this.definesOrReExportsSymbol(named.targetFile, named.importedName, visited, depth + 1);
    }
    for (const star of entry.starExports) {
      if (star.namespaceAlias) {
        if (star.namespaceAlias === symbolName)
          return true;
        continue;
      }
      if (this.definesOrReExportsSymbol(star.targetFile, symbolName, visited, depth + 1)) {
        return true;
      }
    }
    return false;
  }
};

// ../packages/analyzer/dist/classifier.js
import path from "node:path";
var UTILITY_PATH_PATTERNS = [
  /(^|\/)(utils?|helpers?|common|shared|constants?|types?|logger|logging|formatters?|cn)(\/|\.|$)/i,
  /(^|\/)components\/ui\//i,
  /(^|\/)ui\/primitives?\//i
];
var UI_UTILITY_PATTERNS = [
  /(^|\/)components\/ui\//i,
  /(^|\/)ui\/primitives?\//i
];
var NEXT_APP_PAGE_RE = /(^|\/)app\/(?:.*\/)?page\.(?:t|j)sx?$/i;
var NEXT_APP_ROUTE_RE = /(^|\/)app\/(?:.*\/)?route\.(?:t|j)sx?$/i;
var NEXT_APP_LAYOUT_RE = /(^|\/)app\/(?:.*\/)?(?:layout|loading|error|not-found|template)\.(?:t|j)sx?$/i;
var NEXT_PAGES_API_RE = /(^|\/)pages\/api\/.*\.(?:t|j)sx?$/i;
var NEXT_PAGES_ROUTE_RE = /(^|\/)pages\/(?!api\/|_app\.|_document\.|_error\.).*\.(?:t|j)sx?$/i;
var MIDDLEWARE_RE = /(^|\/)(?:middleware|proxy)\.(?:t|j)s$/i;
var DATA_PATH_RE = /(^|\/)(?:db|database|prisma|drizzle)\//i;
var PRISMA_FILE_RE = /(^|\/)prisma\.(?:t|j)s$/i;
var SERVICE_PATH_RE = /(^|\/)(?:services?|lib|server|domain|core|api)\//i;
var COMPONENT_PATH_RE = /(^|\/)components\//i;
function slugify(raw) {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "core";
}
function formatDomainLabel(slug) {
  return slug.split(/[-_]+/).filter(Boolean).map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}
function stripExtension(fileName) {
  return fileName.replace(/\.(?:[cm]?[tj]sx?)$/i, "");
}
function deriveAppAndInnerPath(filePath) {
  const parts = filePath.split("/");
  if ((parts[0] === "apps" || parts[0] === "packages") && parts[1]) {
    const pkgSlug = slugify(parts[1]);
    const rest = parts.slice(2).join("/");
    return {
      appId: `app:${pkgSlug}`,
      monorepoPackage: parts[0] === "packages" ? pkgSlug : null,
      innerPath: rest.replace(/^src\//, "")
    };
  }
  return {
    appId: "app:main",
    monorepoPackage: null,
    innerPath: filePath.replace(/^src\//, "")
  };
}
function extractApiRoutePattern(filePath) {
  const appMatch = filePath.match(/(?:^|\/)app\/(.*\/)?route\.(?:t|j)sx?$/i);
  if (appMatch) {
    const segments = (appMatch[1] ?? "").split("/").filter((seg) => seg.length > 0 && !(seg.startsWith("(") && seg.endsWith(")")));
    const joined = segments.join("/");
    return joined ? `/${joined}` : "/";
  }
  const pagesMatch = filePath.match(/(?:^|\/)pages\/(api\/.+)\.(?:t|j)sx?$/i);
  if (pagesMatch?.[1]) {
    const cleaned = pagesMatch[1].replace(/\/index$/i, "");
    return `/${cleaned}`;
  }
  return void 0;
}
function matchApiRouteUrl(fetchPath, routePattern) {
  const normFetch = fetchPath.replace(/\/+$/, "") || "/";
  const normPattern = routePattern.replace(/\/+$/, "") || "/";
  if (normFetch === normPattern) {
    return true;
  }
  const fetchSegs = normFetch.split("/").filter(Boolean);
  const patternSegs = normPattern.split("/").filter(Boolean);
  let fi = 0;
  let pi = 0;
  while (pi < patternSegs.length) {
    const pSeg = patternSegs[pi] ?? "";
    if (pSeg.startsWith("[[...") && pSeg.endsWith("]]")) {
      return true;
    }
    if (pSeg.startsWith("[...") && pSeg.endsWith("]")) {
      return fi < fetchSegs.length;
    }
    const fSeg = fetchSegs[fi];
    if (fSeg === void 0) {
      return false;
    }
    if (pSeg.startsWith("[") && pSeg.endsWith("]")) {
      fi += 1;
      pi += 1;
      continue;
    }
    if (fSeg === pSeg) {
      fi += 1;
      pi += 1;
      continue;
    }
    return false;
  }
  return fi === fetchSegs.length;
}
function deriveDomainSlug(innerPath, monorepoPackage, isUtility) {
  const parts = innerPath.split("/").filter(Boolean);
  const first = parts[0] ?? "";
  if (monorepoPackage && first !== "app" && first !== "pages" && first !== "features" && first !== "modules") {
    return monorepoPackage;
  }
  if (first === "app") {
    const rest = parts.slice(1).filter((s) => !(s.startsWith("(") && s.endsWith(")")));
    if (rest[0] === "api") {
      const seg2 = rest[1];
      if (seg2 && !/^route\.(t|j)sx?$/i.test(seg2)) {
        return slugify(seg2.replace(/^\[+|\]+$/g, ""));
      }
      return "api";
    }
    if (rest[0] === "actions" && rest[1]) {
      return slugify(stripExtension(rest[1]));
    }
    const seg = rest[0];
    if (seg && !/^(page|layout|route|loading|error|template)\.(t|j)sx?$/i.test(seg)) {
      return slugify(seg.replace(/^\[+|\]+$/g, ""));
    }
    return "core";
  }
  if (first === "pages") {
    if (parts[1] === "api" && parts[2]) {
      return slugify(stripExtension(parts[2]));
    }
    if (parts[1]) {
      return slugify(stripExtension(parts[1]));
    }
    return "core";
  }
  if ((first === "features" || first === "modules" || first === "domains") && parts[1]) {
    return slugify(stripExtension(parts[1]));
  }
  if (first === "components") {
    if (parts[1] === "ui")
      return "shared";
    if (parts.length >= 3 && parts[1]) {
      return slugify(parts[1]);
    }
    return "ui";
  }
  if (first === "db" || first === "database" || first === "prisma" || first === "drizzle") {
    return "data";
  }
  if (first === "lib" || first === "services" || first === "server") {
    if (isUtility)
      return "shared";
    if (parts[1]) {
      const stem = stripExtension(parts[1]);
      if (stem === "index")
        return "shared";
      if (stem === "prisma" || stem === "db" || stem === "database")
        return "data";
      return slugify(stem);
    }
    return "core";
  }
  if (isUtility) {
    return "shared";
  }
  if (parts.length >= 2 && first) {
    return slugify(first);
  }
  return "core";
}
function buildNodeLabel(filePath, kind) {
  const parts = filePath.split("/");
  const base = parts[parts.length - 1] ?? filePath;
  if (kind === "route" || kind === "api_route") {
    const appIdx = parts.lastIndexOf("app");
    if (appIdx !== -1 && appIdx < parts.length - 1) {
      return parts.slice(appIdx + 1).join("/");
    }
    const pagesIdx = parts.lastIndexOf("pages");
    if (pagesIdx !== -1 && pagesIdx < parts.length - 1) {
      return parts.slice(pagesIdx + 1).join("/");
    }
  }
  if (/^index\.(?:[cm]?[tj]sx?)$/i.test(base) && parts.length >= 2) {
    const parent = parts[parts.length - 2];
    if (parent === "src" && parts.length >= 3) {
      return `${parts[parts.length - 3]}/src/${base}`;
    }
    return `${parent}/${base}`;
  }
  return base;
}
function classifyCodeFile(mod, isPureBarrel) {
  const { filePath } = mod;
  const { appId, monorepoPackage, innerPath } = deriveAppAndInnerPath(filePath);
  let kind;
  let lane;
  let isUtility = false;
  let apiRoutePattern;
  if (NEXT_APP_ROUTE_RE.test(filePath) || NEXT_PAGES_API_RE.test(filePath)) {
    kind = "api_route";
    lane = "api";
    apiRoutePattern = extractApiRoutePattern(filePath);
  } else if (NEXT_APP_PAGE_RE.test(filePath) || NEXT_PAGES_ROUTE_RE.test(filePath)) {
    kind = "route";
    lane = "ui";
  } else if (mod.directive === "use_server" || mod.hasFunctionLevelUseServer) {
    kind = "server_action";
    lane = "api";
  } else if (isPureBarrel) {
    kind = "utility";
    lane = "domain";
    isUtility = true;
  } else if (UTILITY_PATH_PATTERNS.some((re) => re.test(filePath))) {
    kind = "utility";
    lane = UI_UTILITY_PATTERNS.some((re) => re.test(filePath)) ? "ui" : "domain";
    isUtility = true;
  } else if (mod.directive === "use_client" || mod.hasJsx || COMPONENT_PATH_RE.test(filePath) || NEXT_APP_LAYOUT_RE.test(filePath) || path.extname(filePath) === ".tsx" || path.extname(filePath) === ".jsx") {
    kind = "component";
    lane = "ui";
  } else if (mod.drizzleTables.length > 0 || DATA_PATH_RE.test(filePath) || PRISMA_FILE_RE.test(filePath)) {
    kind = "service";
    lane = "data";
  } else if (MIDDLEWARE_RE.test(filePath)) {
    kind = "service";
    lane = "api";
  } else if (SERVICE_PATH_RE.test(filePath) || mod.definedExports.length > 0) {
    kind = "service";
    lane = "domain";
  } else {
    kind = "file";
    lane = "domain";
  }
  const domainSlug = deriveDomainSlug(innerPath, monorepoPackage, isUtility);
  return {
    kind,
    lane,
    label: buildNodeLabel(filePath, kind),
    appId,
    domainId: `domain:${domainSlug}`,
    ...isUtility ? { isUtility: true } : {},
    ...apiRoutePattern ? { apiRoutePattern } : {}
  };
}
var LANE_TIEBREAK = {
  api: 4,
  domain: 3,
  ui: 2,
  data: 1,
  external: 0
};
function buildDomains(nodes) {
  const byDomain = /* @__PURE__ */ new Map();
  for (const node of nodes) {
    if (node.kind === "db_table" || node.kind === "external_sdk" || !node.domainId) {
      continue;
    }
    const bucket = byDomain.get(node.domainId) ?? {
      appId: node.appId,
      laneCounts: /* @__PURE__ */ new Map(),
      nodeCount: 0
    };
    bucket.nodeCount += 1;
    bucket.laneCounts.set(node.lane, (bucket.laneCounts.get(node.lane) ?? 0) + 1);
    if (!bucket.appId && node.appId) {
      bucket.appId = node.appId;
    }
    byDomain.set(node.domainId, bucket);
  }
  const domains = [];
  for (const [domainId, info] of byDomain) {
    let bestLane = "domain";
    let bestCount = -1;
    for (const [lane, count] of info.laneCounts) {
      if (count > bestCount || count === bestCount && LANE_TIEBREAK[lane] > LANE_TIEBREAK[bestLane]) {
        bestLane = lane;
        bestCount = count;
      }
    }
    const slug = domainId.replace(/^domain:/, "");
    domains.push({
      id: domainId,
      label: formatDomainLabel(slug),
      ...info.appId ? { appId: info.appId } : {},
      lane: bestLane,
      nodeCount: info.nodeCount
    });
  }
  return domains;
}

// ../packages/analyzer/dist/database-client.js
var tracing = false;
var traceSteps = 0;
var idleShortReuses = 0;
var DatabaseOrigins = class {
  modules;
  resolver;
  generatedEntries;
  cache = /* @__PURE__ */ new Map();
  empty = /* @__PURE__ */ new Map();
  emptySeen = /* @__PURE__ */ new Set();
  importedArguments = /* @__PURE__ */ new Map();
  ids = /* @__PURE__ */ new WeakMap();
  nextId = 0;
  memo = /* @__PURE__ */ new Map();
  working = /* @__PURE__ */ new Set();
  memoEnabled = true;
  cuts;
  sawCut = false;
  paramIds = /* @__PURE__ */ new WeakMap();
  nextParams = 1;
  internedParams = /* @__PURE__ */ new Map();
  seenIds = /* @__PURE__ */ new WeakMap();
  consedSeen = /* @__PURE__ */ new Map();
  nextSeen = 1;
  id(ref) {
    const id = this.ids.get(ref) ?? this.nextId++;
    this.ids.set(ref, id);
    return id;
  }
  paramsIdentity(params) {
    if (params === this.empty || params.size === 0)
      return 0;
    const known = this.paramIds.get(params);
    if (known !== void 0)
      return known;
    const id = this.nextParams++;
    this.paramIds.set(params, id);
    return id;
  }
  argumentKey(arg) {
    return arg ? `${arg.file}\0${this.id(arg.ref)}\0${this.paramsIdentity(arg.params)}` : "-";
  }
  bindParams(base, bindings) {
    const key = `${this.paramsIdentity(base)}\0${bindings.map(([id, arg]) => `${id}:${this.argumentKey(arg)}`).join(",")}`;
    const hit = this.internedParams.get(key);
    if (hit)
      return hit;
    const nested = new Map(base);
    for (const [id, arg] of bindings)
      nested.set(id, arg);
    this.internedParams.set(key, nested);
    this.paramIds.set(nested, this.nextParams++);
    return nested;
  }
  seenIdentity(seen) {
    if (seen.size === 0)
      return 0;
    const known = this.seenIds.get(seen);
    if (known !== void 0)
      return known;
    const id = this.nextSeen++;
    this.seenIds.set(seen, id);
    return id;
  }
  withSeen(seen, key) {
    const token = typeof key === "string" ? key : `ref:${this.id(key)}`;
    const cacheKey = `${this.seenIdentity(seen)}\0${token}`;
    const hit = this.consedSeen.get(cacheKey);
    if (hit)
      return hit;
    const next = new Set(seen);
    next.add(key);
    this.seenIds.set(next, this.nextSeen++);
    this.consedSeen.set(cacheKey, next);
    return next;
  }
  constructor(modules, resolver, generatedEntries) {
    this.modules = modules;
    this.resolver = resolver;
    this.generatedEntries = generatedEntries;
  }
  connectImportedCalls() {
    this.memoEnabled = false;
    for (const [file, mod] of this.modules) {
      for (const call of mod.importedDatabaseCalls) {
        const targets = this.evaluate(file, call.callee, this.empty, this.emptySeen);
        for (const target of targets) {
          if (target.pending || target.kind !== "closure" || target.ref.kind !== "function" || target.file === file)
            continue;
          for (const [index, arg] of call.args.entries()) {
            const id = target.ref.params[index];
            if (id === void 0 || !arg)
              continue;
            const key = `param:${target.file}:${id}`;
            const args = this.importedArguments.get(key) ?? [];
            args.push({ file, ref: arg, params: this.empty });
            this.importedArguments.set(key, args);
          }
        }
      }
    }
    this.cache.clear();
    this.memo.clear();
    this.working.clear();
    this.memoEnabled = true;
  }
  resolve(file, ref, accept) {
    const acceptOrigin = (value) => !value.pending && value.kind !== "closure" && value.kind !== "namespace" && value.kind !== "merge" && (!accept || accept(value));
    this.sawCut = false;
    const found = () => this.evaluate(file, ref, this.empty, this.emptySeen).find(acceptOrigin);
    const first = found();
    if (first || !this.sawCut || !this.dropIncomplete())
      return first;
    this.sawCut = false;
    return found();
  }
  dropIncomplete() {
    let dropped = false;
    for (const [key, saved] of this.memo) {
      if (!saved.complete) {
        this.memo.delete(key);
        dropped = true;
      }
    }
    return dropped;
  }
  valueKey(value) {
    const flags = `${value.conditional ? 1 : 0}${value.pending ? 1 : 0}`;
    if (value.kind === "closure")
      return `c${flags}\0${this.id(value.ref)}\0${value.file}\0${this.paramsIdentity(value.params)}`;
    if (value.kind === "namespace")
      return `n${flags}\0${value.file}\0${value.specifier}`;
    if (value.kind === "merge") {
      return `m${flags}\0${value.file}\0${this.paramsIdentity(value.params)}\0${value.parts.map((part) => this.id(part)).join("\0")}`;
    }
    return `o${flags}\0${value.kind}\0${value.source}\0${value.name}\0${value.steps.join("\0")}`;
  }
  distinct(values) {
    if (values.length < 2)
      return values;
    const seen = /* @__PURE__ */ new Set();
    const out = [];
    for (const value of values) {
      const key = this.valueKey(value);
      if (seen.has(key))
        continue;
      seen.add(key);
      out.push(value);
    }
    return out.length === values.length ? values : out;
  }
  evaluate(file, ref, params, seen) {
    if (!this.memoEnabled)
      return this.distinct(this.evaluateOnce(file, ref, params, seen));
    const key = `${file}\0${this.id(ref)}\0${this.paramsIdentity(params)}`;
    const hit = this.memo.get(key);
    if (hit && (hit.complete || this.working.size > 0)) {
      if (!hit.complete) {
        if (this.working.size === 0)
          idleShortReuses++;
        this.sawCut = true;
        this.cuts?.add(key);
      }
      return hit.values;
    }
    if (this.working.has(key)) {
      this.sawCut = true;
      this.cuts?.add(key);
      return [];
    }
    this.working.add(key);
    const mine = /* @__PURE__ */ new Set();
    const parent = this.cuts;
    this.cuts = mine;
    const result = this.distinct(this.evaluateOnce(file, ref, params, seen));
    this.cuts = parent;
    this.working.delete(key);
    const complete = mine.size === 0;
    this.memo.set(key, { values: result, complete });
    if (!complete)
      for (const cut of mine)
        parent?.add(cut);
    return result;
  }
  evaluateOnce(file, ref, params, seen) {
    if (tracing)
      traceSteps++;
    if ("specifier" in ref) {
      if (ref.localTable)
        return [{ kind: "table", source: ref.localTable, name: ref.name, steps: [] }];
      if (ref.name === "*") {
        if (ref.commonJS) {
          const target = this.resolver.resolve(file, ref.specifier);
          if (target.kind === "internal" && this.modules.get(target.filePath)?.commonJSValue)
            return this.export(target.filePath, "default", seen);
        }
        return [{ kind: "namespace", file, specifier: ref.specifier }];
      }
      return this.import(file, ref.specifier, ref.name, seen);
    }
    switch (ref.kind) {
      case "function":
      case "record":
        return [{ kind: "closure", ref, file, params }];
      case "merge":
        if (seen.has(ref))
          return [];
        return [{ kind: "merge", ref, parts: ref.parts, file, params }];
      case "parameter": {
        const argument = params.get(ref.id);
        if (argument)
          return this.evaluate(argument.file, argument.ref, argument.params, seen);
        const key = `param:${file}:${ref.id}`;
        if (params.has(ref.id) || seen.has(key))
          return [];
        const args = this.modules.get(file)?.databaseArguments.get(ref.id) ?? [];
        const path11 = this.withSeen(seen, key);
        const local = args.flatMap((arg) => this.evaluate(file, arg, this.empty, path11));
        const remote = this.importedArguments.get(key) ?? [];
        return local.concat(remote.flatMap((arg) => this.evaluate(arg.file, arg.ref, arg.params, path11).map((v) => ({
          ...v,
          conditional: true
        }))));
      }
      case "choice":
        return ref.values.flatMap((item) => this.evaluate(file, item, params, seen).map((v) => ({
          ...v,
          conditional: true
        })));
      case "await":
        return this.evaluate(file, ref.value, params, seen).map(({ pending: _pending, ...resolved }) => resolved);
      case "callback":
        return this.callback(file, ref.callee, ref.index, params, seen);
      case "member":
      case "invoke": {
        const bases = this.evaluate(file, ref.kind === "member" ? ref.object : ref.callee, params, seen);
        return bases.flatMap((base) => {
          if (base.pending)
            return [];
          let results;
          if (base.kind === "merge") {
            results = ref.kind === "member" ? this.lookupMerge(base, ref.name, seen) : [];
          } else if (base.kind === "namespace") {
            results = ref.kind === "member" ? this.import(base.file, base.specifier, ref.name, seen) : [];
          } else if (base.kind !== "closure") {
            results = [
              {
                ...base,
                steps: [
                  ...base.steps,
                  ref.kind === "member" ? `.${ref.name}` : ref.construct ? "new" : "call"
                ],
                ...ref.kind === "invoke" && base.kind === "package" && !base.steps.length ? { args: ref.args.map((arg) => arg && { file, ref: arg, params }) } : {}
              }
            ];
          } else if (ref.kind === "member" && base.ref.kind === "record") {
            const field = base.ref.fields.get(ref.name);
            const key = `field:${this.id(base.ref)}:${ref.name}`;
            results = field && !seen.has(key) ? this.evaluate(base.file, field, base.params, this.withSeen(seen, key)) : [];
          } else if (ref.kind === "invoke" && !ref.construct && base.ref.kind === "function" && base.ref.result) {
            const nested = this.bindParams(base.params, base.ref.params.map((parameter, index) => {
              const arg = ref.args[index];
              return [parameter, arg ? { file, ref: arg, params } : void 0];
            }));
            const key = `call:${this.id(ref)}:${this.id(base.ref)}`;
            if (seen.has(key))
              return [];
            results = this.evaluate(base.file, base.ref.result, nested, this.withSeen(seen, key));
            if (base.ref.async)
              results = results.map((v) => ({ ...v, pending: true }));
          } else
            results = [];
          return base.conditional ? results.map((v) => ({ ...v, conditional: true })) : results;
        });
      }
    }
  }
  /**
   * The table behind `db.query.<key>`: the value under `key` in the `schema` option given to
   * `drizzle()` (relational queries v1, https://orm.drizzle.team/docs/relations-v1-v2).
   * `root` is the traced `db.query`.
   */
  relationalTables(root, key) {
    const found = [];
    for (const arg of root.args ?? []) {
      if (!arg)
        continue;
      const schema = { kind: "member", object: arg.ref, name: "schema" };
      for (const value of this.evaluate(arg.file, { kind: "member", object: schema, name: key }, arg.params, /* @__PURE__ */ new Set())) {
        if (value.pending || value.kind !== "table" || value.steps.length)
          continue;
        found.push(root.conditional ? { ...value, conditional: true } : value);
      }
      if (found.length)
        break;
    }
    const bySource = /* @__PURE__ */ new Map();
    for (const table of found) {
      const previous = bySource.get(table.source);
      bySource.set(table.source, previous?.conditional || table.conditional ? { ...table, conditional: true } : previous ?? table);
    }
    return [...bySource.values()];
  }
  /**
   * The value of `key` in a spread schema object. Later parts override earlier ones, which is
   * how `{ ...schema1, ...schema2 }` works. A part we cannot see makes an earlier table likely.
   */
  lookupMerge(merge, name, seen) {
    if (seen.has(merge.ref))
      return [];
    const path11 = new Set(seen).add(merge.ref);
    let laterUnknown = false;
    for (let index = merge.parts.length - 1; index >= 0; index -= 1) {
      const part = merge.parts[index];
      if (!part)
        continue;
      const values = this.evaluate(merge.file, part, merge.params, path11);
      if (values.length === 0) {
        laterUnknown = true;
        continue;
      }
      const hits = [];
      let present = false;
      let unknown = false;
      for (const value of values) {
        if (value.pending) {
          unknown = true;
          continue;
        }
        if (value.kind === "namespace") {
          const target = this.resolver.resolve(value.file, value.specifier);
          if (target.kind !== "internal" || !this.modules.has(target.filePath)) {
            unknown = true;
            continue;
          }
          const found = this.import(value.file, value.specifier, name, path11);
          if (found.length === 0)
            continue;
          const tables = found.filter((item) => !item.pending && item.kind === "table" && !item.steps.length);
          if (tables.length === found.length)
            hits.push(...tables);
          else
            present = true;
        } else if (value.kind === "merge") {
          const found = this.lookupMerge(value, name, path11);
          if (found.length)
            hits.push(...found);
          else
            unknown = true;
        } else if (value.kind === "closure" && value.ref.kind === "record") {
          if (!value.ref.fields.has(name))
            continue;
          const field = value.ref.fields.get(name);
          const found = field ? this.evaluate(value.file, field, value.params, path11) : [];
          const tables = found.filter((item) => !item.pending && item.kind === "table" && !item.steps.length);
          if (tables.length)
            hits.push(...tables);
          else
            present = true;
        } else
          unknown = true;
      }
      if (hits.length) {
        return laterUnknown || unknown ? hits.map((item) => ({ ...item, conditional: true })) : hits;
      }
      if (present)
        return [];
      if (unknown)
        laterUnknown = true;
    }
    return [];
  }
  callback(file, callee, index, params, seen) {
    return this.evaluate(file, callee, params, seen).flatMap((base) => {
      if (base.pending)
        return [];
      if (base.kind === "package" && index === 0) {
        const method = base.steps.at(-1);
        const client = { ...base, steps: base.steps.slice(0, -1) };
        if (method === ".$transaction" && isPrismaClient(client) || method === ".transaction" && isDrizzleClient(client))
          return [client];
      }
      if (base.kind !== "closure" || base.ref.kind !== "function" || seen.has(base.ref))
        return [];
      const { result } = base.ref;
      if (!result || !("kind" in result) || result.kind !== "invoke")
        return [];
      const parameter = base.ref.params[index];
      const next = result.args.findIndex((arg) => arg && "kind" in arg && arg.kind === "parameter" && arg.id === parameter);
      if (next < 0)
        return [];
      const matches = this.callback(base.file, result.callee, next, base.params, this.withSeen(seen, base.ref));
      return matches.map((v) => ({ ...v, conditional: true }));
    });
  }
  import(file, specifier, name, seen) {
    const target = this.resolver.resolve(file, specifier);
    if (name === "PrismaClient" && this.generatedEntries.size && this.resolver.isGeneratedEntry(file, specifier, this.generatedEntries, target)) {
      return [
        {
          kind: "package",
          source: "@prisma/client",
          name,
          steps: []
        }
      ];
    }
    if (target.kind === "external")
      return [
        {
          kind: "package",
          source: specifier,
          name,
          steps: []
        }
      ];
    return target.kind === "internal" ? this.export(target.filePath, name, seen) : [];
  }
  export(file, name, seen) {
    const key = `${file}::${name}`;
    if (seen.has(key))
      return [];
    const cached = this.cache.get(key);
    if (cached)
      return cached;
    const mod = this.modules.get(file);
    if (!mod)
      return [];
    const path11 = this.withSeen(seen, key);
    const local = mod.databaseExports.get(name);
    const named = mod.reExports.find((r) => r.exportedName === name);
    let origin = [];
    if (local)
      origin = this.evaluate(file, local, this.empty, path11);
    else if (named && !named.isType)
      origin = this.import(file, named.specifier, named.importedName, path11);
    else if (mod.definedExports.includes(name))
      origin = [{ kind: "unknown", source: file, name, steps: [] }];
    else if (!named && name !== "default") {
      const matches = mod.starExports.flatMap((star) => {
        if (star.isType || star.namespaceAlias)
          return [];
        const found = this.import(file, star.specifier, name, path11);
        return found.length ? [found] : [];
      });
      if (matches.length === 1)
        origin = matches[0] ?? [];
    }
    if (!seen.size)
      this.cache.set(key, origin);
    return origin;
  }
};
function isPrismaClient(origin) {
  if (!origin || origin.kind !== "package" || origin.source !== "@prisma/client" && origin.source !== "@prisma/client/edge" || origin.name !== "PrismaClient")
    return false;
  const [first, ...rest] = origin.steps;
  if (first !== "new")
    return false;
  if (rest.at(-1) === "transactionClient")
    rest.pop();
  while (rest.length)
    if (rest.shift() !== ".$extends" || rest.shift() !== "call")
      return false;
  return true;
}
var tableWrites = /* @__PURE__ */ new Set(["insert", "update", "delete", "$count"]);
var joins = /* @__PURE__ */ new Set([
  "leftJoin",
  "leftJoinLateral",
  "rightJoin",
  "innerJoin",
  "innerJoinLateral",
  "fullJoin",
  "crossJoin",
  "crossJoinLateral"
]);
function takesDrizzleTable(operation) {
  return operation === "from" || tableWrites.has(operation) || joins.has(operation);
}
function isDrizzleQuery(origin, operation) {
  if (!origin || origin.kind !== "package" || !origin.source.startsWith("drizzle-orm/") || origin.name !== "drizzle")
    return false;
  const [driver, select, call, from, firstTable, ...rest] = origin.steps;
  if (driver !== "call")
    return false;
  if (tableWrites.has(operation))
    return !select;
  if (select !== ".select" && select !== ".selectDistinct" && select !== ".selectDistinctOn")
    return false;
  if (call !== "call")
    return false;
  if (operation === "from")
    return !from;
  if (from !== ".from" || firstTable !== "call" || !joins.has(operation))
    return false;
  while (rest.length) {
    const member = rest.shift();
    if (!member?.startsWith(".") || !joins.has(member.slice(1)) || rest.shift() !== "call")
      return false;
  }
  return true;
}
function isDrizzleClient(origin) {
  return isDrizzleQuery(origin, "insert");
}
function isDrizzleRelationalRoot(origin) {
  return origin.steps.at(-1) === ".query" && isDrizzleClient({ ...origin, steps: origin.steps.slice(0, -1) });
}

// ../packages/analyzer/dist/prisma-extractor.js
import path2 from "node:path";
function toCamelCase(modelName) {
  const first = modelName.charAt(0);
  return first ? first.toLowerCase() + modelName.slice(1) : modelName;
}
function normalizeTableId(tableName2) {
  return `table:${tableName2.trim().toLowerCase()}`;
}
function stripPrismaCommentsPreservingLines(source) {
  let out = "";
  let i = 0;
  let inString = null;
  while (i < source.length) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";
    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === inString) {
        inString = null;
      }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") {
          out += "\n";
        }
        i += 1;
      }
      i = Math.min(source.length, i + 2);
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}
function countLinesUpTo(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text[i] === "\n") {
      line += 1;
    }
  }
  return line;
}
function findMatchingBrace(text, openBraceIndex) {
  let depth = 0;
  let inString = null;
  for (let i = openBraceIndex; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (inString) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === inString) {
        inString = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
      continue;
    }
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}
var BLOCK_HEADER_RE = /\b(?:model|view)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/g;
var BLOCK_MAP_RE = /@@map\(\s*(?:name\s*:\s*)?["']([^"']+)["']\s*\)/;
var FIELD_LINE_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)(?:\[\]|\?)?(?:\s+(.*))?$/;
var RELATION_WITH_FIELDS_RE = /@relation\s*\([^)]*\bfields\s*:/;
function parsePrismaModels(sourceText) {
  const cleaned = stripPrismaCommentsPreservingLines(sourceText);
  const models = [];
  BLOCK_HEADER_RE.lastIndex = 0;
  let match = BLOCK_HEADER_RE.exec(cleaned);
  while (match !== null) {
    const modelName = match[1];
    const openBraceIdx = match.index + match[0].length - 1;
    const closeBraceIdx = findMatchingBrace(cleaned, openBraceIdx);
    if (!modelName || closeBraceIdx === -1) {
      break;
    }
    const bodyStartLine = countLinesUpTo(cleaned, openBraceIdx + 1);
    const body = cleaned.slice(openBraceIdx + 1, closeBraceIdx);
    const mapMatch = BLOCK_MAP_RE.exec(body);
    const mappedTableName = mapMatch?.[1]?.trim() || null;
    const fields = [];
    const lines = body.split("\n");
    for (let offset = 0; offset < lines.length; offset += 1) {
      const trimmed = (lines[offset] ?? "").trim();
      if (!trimmed || trimmed.startsWith("@@")) {
        continue;
      }
      const fieldMatch = FIELD_LINE_RE.exec(trimmed);
      if (!fieldMatch?.[1] || !fieldMatch[2]) {
        continue;
      }
      const rest = fieldMatch[3] ?? "";
      fields.push({
        name: fieldMatch[1],
        baseType: fieldMatch[2],
        hasOwningRelation: RELATION_WITH_FIELDS_RE.test(rest),
        line: bodyStartLine + offset
      });
    }
    models.push({ name: modelName, mappedTableName, fields });
    BLOCK_HEADER_RE.lastIndex = closeBraceIdx + 1;
    match = BLOCK_HEADER_RE.exec(cleaned);
  }
  return models;
}
function schemaRoot(filePath) {
  const parts = filePath.split("/");
  const index = parts.lastIndexOf("prisma");
  if (index < 0)
    return void 0;
  return parts.slice(0, index + 1).join("/");
}
function resolveModel(definitions, filePath) {
  const root = schemaRoot(filePath);
  const visible = root ? definitions.filter((d) => d.filePath === root || d.filePath.startsWith(`${root}/`)) : definitions;
  const own = visible.find((d) => d.filePath === filePath);
  if (own)
    return own.tableId;
  let dir = path2.posix.dirname(filePath);
  while (true) {
    const prefix = dir.endsWith("/") ? dir : `${dir}/`;
    const ids = new Set(visible.filter((d) => dir === "." || d.filePath.startsWith(prefix)).map((d) => d.tableId));
    if (ids.size)
      return ids.size === 1 ? [...ids][0] : void 0;
    if (root && dir === root)
      return void 0;
    const parent = path2.posix.dirname(dir);
    if (parent === dir)
      return void 0;
    dir = parent;
  }
}
function extractPrismaSchemas(files) {
  const tables = [];
  const foreignKeys = [];
  const delegateToTableId = /* @__PURE__ */ new Map();
  const definitions = /* @__PURE__ */ new Map();
  const clientEntries = [];
  const parsed = files.map(({ filePath, sourceText }) => ({
    filePath,
    sourceText,
    models: parsePrismaModels(sourceText)
  }));
  for (const { filePath, models } of parsed) {
    for (const model of models) {
      const tableName2 = model.mappedTableName ?? model.name;
      const tableId = normalizeTableId(tableName2);
      const found = definitions.get(model.name) ?? [];
      found.push({ filePath, tableId });
      definitions.set(model.name, found);
      delegateToTableId.set(toCamelCase(model.name), tableId);
      delegateToTableId.set(model.name.toLowerCase(), tableId);
      tables.push({
        id: tableId,
        name: tableName2,
        source: "prisma",
        filePath,
        modelName: model.name
      });
    }
  }
  for (const { filePath, sourceText, models } of parsed) {
    for (const model of models) {
      const sourceTableId = resolveModel(definitions.get(model.name) ?? [], filePath);
      if (!sourceTableId)
        continue;
      for (const field of model.fields) {
        if (!field.hasOwningRelation)
          continue;
        const targetTableId = resolveModel(definitions.get(field.baseType) ?? [], filePath);
        if (!targetTableId || targetTableId === sourceTableId)
          continue;
        foreignKeys.push({
          sourceTableId,
          targetTableId,
          symbol: field.name,
          line: field.line
        });
      }
    }
    clientEntries.push(...generatedClientEntries(filePath, sourceText));
  }
  return { tables, foreignKeys, delegateToTableId, clientEntries };
}
function generatedClientEntries(filePath, sourceText) {
  const clientEntries = [];
  const clean = stripPrismaCommentsPreservingLines(sourceText);
  for (const [, block] of clean.matchAll(/^\s*generator\s+\w+\s*\{([^}]*)\}/gm)) {
    if (!block)
      continue;
    const provider = /^\s*provider\s*=\s*"([^"]+)"\s*$/m.exec(block)?.[1];
    const output = /^\s*output\s*=\s*"([^"]+)"\s*$/m.exec(block)?.[1];
    if (output && (provider === "prisma-client" || provider === "prisma-client-js")) {
      clientEntries.push(path2.posix.join(path2.posix.dirname(filePath), output, provider === "prisma-client" ? "client" : "index"));
    }
  }
  return clientEntries;
}

// ../packages/analyzer/dist/drizzle-extractor.js
function extractDrizzleSchemas(modules, resolver, barrelResolver) {
  const tables = [];
  const foreignKeys = [];
  const symbolToTableId = /* @__PURE__ */ new Map();
  const localVarMapByFile = /* @__PURE__ */ new Map();
  for (const [filePath, mod] of modules) {
    if (mod.drizzleTables.length === 0)
      continue;
    const localVars = /* @__PURE__ */ new Map();
    for (const def of mod.drizzleTables) {
      const tableId = normalizeTableId(def.tableName);
      localVars.set(def.varName, tableId);
      if (def.exported) {
        symbolToTableId.set(`${filePath}::${def.varName}`, tableId);
      }
      tables.push({
        id: tableId,
        name: def.tableName,
        source: "drizzle",
        filePath,
        varName: def.varName
      });
    }
    localVarMapByFile.set(filePath, localVars);
  }
  for (const [filePath, mod] of modules) {
    if (mod.drizzleTables.length === 0)
      continue;
    const localVars = localVarMapByFile.get(filePath) ?? /* @__PURE__ */ new Map();
    const importedVarToTableId = /* @__PURE__ */ new Map();
    for (const imp of mod.imports) {
      if (imp.isTypeOnly)
        continue;
      const resolved = resolver.resolve(filePath, imp.specifier);
      if (resolved.kind !== "internal")
        continue;
      for (const binding of imp.bindings) {
        if (binding.isType)
          continue;
        const origin = barrelResolver.resolveSymbolOrigin(resolved.filePath, binding.importedName);
        const targetTableId = symbolToTableId.get(`${origin.filePath}::${origin.symbolName}`);
        if (targetTableId) {
          importedVarToTableId.set(binding.localName, targetTableId);
        }
      }
    }
    for (const def of mod.drizzleTables) {
      const sourceTableId = normalizeTableId(def.tableName);
      for (const ref of def.references) {
        const targetTableId = localVars.get(ref.targetVarName) ?? importedVarToTableId.get(ref.targetVarName);
        if (!targetTableId || targetTableId === sourceTableId)
          continue;
        foreignKeys.push({
          sourceTableId,
          targetTableId,
          symbol: ref.columnName,
          line: ref.line
        });
      }
    }
  }
  return { tables, foreignKeys, symbolToTableId };
}

// native-bindings.mjs
import { fileURLToPath } from "node:url";
function loadBinding(name) {
  const abi = { linux: "-gnu", win32: "-msvc", darwin: "" }[process.platform];
  if (abi === void 0 || !["x64", "arm64"].includes(process.arch)) {
    throw new Error(`GitTopo does not include a parser for ${process.platform} ${process.arch}.`);
  }
  const file = `${name}.${process.platform}-${process.arch}${abi}.node`;
  const binding = { exports: {} };
  process.dlopen(binding, fileURLToPath(new URL(file, import.meta.url)));
  return binding.exports;
}
var { parse, parseSync } = loadBinding("parser");
var { ResolverFactory } = loadBinding("resolver");

// ../node_modules/.pnpm/oxc-parser@0.161.0/node_modules/oxc-parser/src-js/wrap.js
function wrap(result) {
  const { module, comments, errors } = result;
  let programJson = result.program, program;
  return {
    get program() {
      if (!program) {
        program = jsonParseAst(programJson);
        programJson = null;
      }
      return program;
    },
    module,
    comments,
    errors
  };
}
function jsonParseAst(programJson) {
  const { node: program, fixes } = JSON.parse(programJson);
  for (const fixPath of fixes) {
    applyFix(program, fixPath);
  }
  return program;
}
function applyFix(program, fixPath) {
  let node = program;
  for (const key of fixPath) {
    node = node[key];
  }
  if (node.bigint) {
    node.value = BigInt(node.bigint);
  } else {
    try {
      node.value = RegExp(node.regex.pattern, node.regex.flags);
    } catch {
    }
  }
}

// ../node_modules/.pnpm/oxc-parser@0.161.0/node_modules/oxc-parser/src-js/generated/visit/keys.js
var { freeze } = Object;
var $EMPTY = freeze([]);
var DECORATORS__KEY__TYPE_ANNOTATION__VALUE = freeze([
  "decorators",
  "key",
  "typeAnnotation",
  "value"
]);
var LEFT__RIGHT = freeze(["left", "right"]);
var ARGUMENT = freeze(["argument"]);
var BODY = freeze(["body"]);
var LABEL = freeze(["label"]);
var CALLEE__TYPE_ARGUMENTS__ARGUMENTS = freeze(["callee", "typeArguments", "arguments"]);
var EXPRESSION = freeze(["expression"]);
var DECORATORS__ID__TYPE_PARAMETERS__SUPER_CLASS__SUPER_TYPE_ARGUMENTS__IMPLEMENTS__BODY = freeze([
  "decorators",
  "id",
  "typeParameters",
  "superClass",
  "superTypeArguments",
  "implements",
  "body"
]);
var TEST__CONSEQUENT__ALTERNATE = freeze(["test", "consequent", "alternate"]);
var LEFT__RIGHT__BODY = freeze(["left", "right", "body"]);
var ID__TYPE_PARAMETERS__PARAMS__RETURN_TYPE__BODY = freeze([
  "id",
  "typeParameters",
  "params",
  "returnType",
  "body"
]);
var KEY__VALUE = freeze(["key", "value"]);
var LOCAL = freeze(["local"]);
var OBJECT__PROPERTY = freeze(["object", "property"]);
var DECORATORS__KEY__TYPE_ANNOTATION = freeze(["decorators", "key", "typeAnnotation"]);
var EXPRESSION__TYPE_ANNOTATION = freeze(["expression", "typeAnnotation"]);
var TYPE_PARAMETERS__PARAMS__RETURN_TYPE = freeze(["typeParameters", "params", "returnType"]);
var EXPRESSION__TYPE_ARGUMENTS = freeze(["expression", "typeArguments"]);
var MEMBERS = freeze(["members"]);
var ID__BODY = freeze(["id", "body"]);
var TYPES = freeze(["types"]);
var TYPE_ANNOTATION = freeze(["typeAnnotation"]);
var PARAMS = freeze(["params"]);
var keys_default = freeze({
  // Leaf nodes
  DebuggerStatement: $EMPTY,
  EmptyStatement: $EMPTY,
  Literal: $EMPTY,
  PrivateIdentifier: $EMPTY,
  Super: $EMPTY,
  TemplateElement: $EMPTY,
  ThisExpression: $EMPTY,
  JSXClosingFragment: $EMPTY,
  JSXEmptyExpression: $EMPTY,
  JSXIdentifier: $EMPTY,
  JSXOpeningFragment: $EMPTY,
  JSXText: $EMPTY,
  TSAnyKeyword: $EMPTY,
  TSBigIntKeyword: $EMPTY,
  TSBooleanKeyword: $EMPTY,
  TSIntrinsicKeyword: $EMPTY,
  TSJSDocUnknownType: $EMPTY,
  TSNeverKeyword: $EMPTY,
  TSNullKeyword: $EMPTY,
  TSNumberKeyword: $EMPTY,
  TSObjectKeyword: $EMPTY,
  TSStringKeyword: $EMPTY,
  TSSymbolKeyword: $EMPTY,
  TSThisType: $EMPTY,
  TSUndefinedKeyword: $EMPTY,
  TSUnknownKeyword: $EMPTY,
  TSVoidKeyword: $EMPTY,
  // Non-leaf nodes
  AccessorProperty: DECORATORS__KEY__TYPE_ANNOTATION__VALUE,
  ArrayExpression: freeze(["elements"]),
  ArrayPattern: freeze(["decorators", "elements", "typeAnnotation"]),
  ArrowFunctionExpression: freeze(["typeParameters", "params", "returnType", "body"]),
  AssignmentExpression: LEFT__RIGHT,
  AssignmentPattern: freeze(["decorators", "left", "right", "typeAnnotation"]),
  AwaitExpression: ARGUMENT,
  BinaryExpression: LEFT__RIGHT,
  BlockStatement: BODY,
  BreakStatement: LABEL,
  CallExpression: CALLEE__TYPE_ARGUMENTS__ARGUMENTS,
  CatchClause: freeze(["param", "body"]),
  ChainExpression: EXPRESSION,
  ClassBody: BODY,
  ClassDeclaration: DECORATORS__ID__TYPE_PARAMETERS__SUPER_CLASS__SUPER_TYPE_ARGUMENTS__IMPLEMENTS__BODY,
  ClassExpression: DECORATORS__ID__TYPE_PARAMETERS__SUPER_CLASS__SUPER_TYPE_ARGUMENTS__IMPLEMENTS__BODY,
  ConditionalExpression: TEST__CONSEQUENT__ALTERNATE,
  ContinueStatement: LABEL,
  Decorator: EXPRESSION,
  DoWhileStatement: freeze(["body", "test"]),
  ExportAllDeclaration: freeze(["exported", "source", "attributes"]),
  ExportDefaultDeclaration: freeze(["declaration"]),
  ExportNamedDeclaration: freeze(["declaration", "specifiers", "source", "attributes"]),
  ExportSpecifier: freeze(["local", "exported"]),
  ExpressionStatement: EXPRESSION,
  ForInStatement: LEFT__RIGHT__BODY,
  ForOfStatement: LEFT__RIGHT__BODY,
  ForStatement: freeze(["init", "test", "update", "body"]),
  FunctionDeclaration: ID__TYPE_PARAMETERS__PARAMS__RETURN_TYPE__BODY,
  FunctionExpression: ID__TYPE_PARAMETERS__PARAMS__RETURN_TYPE__BODY,
  Identifier: freeze(["decorators", "typeAnnotation"]),
  IfStatement: TEST__CONSEQUENT__ALTERNATE,
  ImportAttribute: KEY__VALUE,
  ImportDeclaration: freeze(["specifiers", "source", "attributes"]),
  ImportDefaultSpecifier: LOCAL,
  ImportExpression: freeze(["source", "options"]),
  ImportNamespaceSpecifier: LOCAL,
  ImportSpecifier: freeze(["imported", "local"]),
  LabeledStatement: freeze(["label", "body"]),
  LogicalExpression: LEFT__RIGHT,
  MemberExpression: OBJECT__PROPERTY,
  MetaProperty: freeze(["meta", "property"]),
  MethodDefinition: freeze(["decorators", "key", "value"]),
  NewExpression: CALLEE__TYPE_ARGUMENTS__ARGUMENTS,
  ObjectExpression: freeze(["properties"]),
  ObjectPattern: freeze(["decorators", "properties", "typeAnnotation"]),
  ParenthesizedExpression: EXPRESSION,
  Program: BODY,
  Property: KEY__VALUE,
  PropertyDefinition: DECORATORS__KEY__TYPE_ANNOTATION__VALUE,
  RestElement: freeze(["decorators", "argument", "typeAnnotation"]),
  ReturnStatement: ARGUMENT,
  SequenceExpression: freeze(["expressions"]),
  SpreadElement: ARGUMENT,
  StaticBlock: BODY,
  SwitchCase: freeze(["test", "consequent"]),
  SwitchStatement: freeze(["discriminant", "cases"]),
  TaggedTemplateExpression: freeze(["tag", "typeArguments", "quasi"]),
  TemplateLiteral: freeze(["quasis", "expressions"]),
  ThrowStatement: ARGUMENT,
  TryStatement: freeze(["block", "handler", "finalizer"]),
  UnaryExpression: ARGUMENT,
  UpdateExpression: ARGUMENT,
  V8IntrinsicExpression: freeze(["name", "arguments"]),
  VariableDeclaration: freeze(["declarations"]),
  VariableDeclarator: freeze(["id", "init"]),
  WhileStatement: freeze(["test", "body"]),
  WithStatement: freeze(["object", "body"]),
  YieldExpression: ARGUMENT,
  JSXAttribute: freeze(["name", "value"]),
  JSXClosingElement: freeze(["name"]),
  JSXElement: freeze(["openingElement", "children", "closingElement"]),
  JSXExpressionContainer: EXPRESSION,
  JSXFragment: freeze(["openingFragment", "children", "closingFragment"]),
  JSXMemberExpression: OBJECT__PROPERTY,
  JSXNamespacedName: freeze(["namespace", "name"]),
  JSXOpeningElement: freeze(["name", "typeArguments", "attributes"]),
  JSXSpreadAttribute: ARGUMENT,
  JSXSpreadChild: EXPRESSION,
  TSAbstractAccessorProperty: DECORATORS__KEY__TYPE_ANNOTATION,
  TSAbstractMethodDefinition: KEY__VALUE,
  TSAbstractPropertyDefinition: DECORATORS__KEY__TYPE_ANNOTATION,
  TSArrayType: freeze(["elementType"]),
  TSAsExpression: EXPRESSION__TYPE_ANNOTATION,
  TSCallSignatureDeclaration: TYPE_PARAMETERS__PARAMS__RETURN_TYPE,
  TSClassImplements: EXPRESSION__TYPE_ARGUMENTS,
  TSConditionalType: freeze(["checkType", "extendsType", "trueType", "falseType"]),
  TSConstructSignatureDeclaration: TYPE_PARAMETERS__PARAMS__RETURN_TYPE,
  TSConstructorType: TYPE_PARAMETERS__PARAMS__RETURN_TYPE,
  TSDeclareFunction: ID__TYPE_PARAMETERS__PARAMS__RETURN_TYPE__BODY,
  TSEmptyBodyFunctionExpression: freeze(["id", "typeParameters", "params", "returnType"]),
  TSEnumBody: MEMBERS,
  TSEnumDeclaration: ID__BODY,
  TSEnumMember: freeze(["id", "initializer"]),
  TSExportAssignment: EXPRESSION,
  TSExternalModuleReference: EXPRESSION,
  TSFunctionType: TYPE_PARAMETERS__PARAMS__RETURN_TYPE,
  TSImportEqualsDeclaration: freeze(["id", "moduleReference"]),
  TSImportType: freeze(["source", "options", "qualifier", "typeArguments"]),
  TSIndexSignature: freeze(["parameters", "typeAnnotation"]),
  TSIndexedAccessType: freeze(["objectType", "indexType"]),
  TSInferType: freeze(["typeParameter"]),
  TSInstantiationExpression: EXPRESSION__TYPE_ARGUMENTS,
  TSInterfaceBody: BODY,
  TSInterfaceDeclaration: freeze(["id", "typeParameters", "extends", "body"]),
  TSInterfaceHeritage: EXPRESSION__TYPE_ARGUMENTS,
  TSIntersectionType: TYPES,
  TSJSDocNonNullableType: TYPE_ANNOTATION,
  TSJSDocNullableType: TYPE_ANNOTATION,
  TSLiteralType: freeze(["literal"]),
  TSMappedType: freeze(["key", "constraint", "nameType", "typeAnnotation"]),
  TSMethodSignature: freeze(["key", "typeParameters", "params", "returnType"]),
  TSModuleBlock: BODY,
  TSModuleDeclaration: ID__BODY,
  TSNamedTupleMember: freeze(["label", "elementType"]),
  TSNamespaceExportDeclaration: freeze(["id"]),
  TSNonNullExpression: EXPRESSION,
  TSOptionalType: TYPE_ANNOTATION,
  TSParameterProperty: freeze(["decorators", "parameter"]),
  TSParenthesizedType: TYPE_ANNOTATION,
  TSPropertySignature: freeze(["key", "typeAnnotation"]),
  TSQualifiedName: LEFT__RIGHT,
  TSRestType: TYPE_ANNOTATION,
  TSSatisfiesExpression: EXPRESSION__TYPE_ANNOTATION,
  TSTemplateLiteralType: freeze(["quasis", "types"]),
  TSTupleType: freeze(["elementTypes"]),
  TSTypeAliasDeclaration: freeze(["id", "typeParameters", "typeAnnotation"]),
  TSTypeAnnotation: TYPE_ANNOTATION,
  TSTypeAssertion: freeze(["typeAnnotation", "expression"]),
  TSTypeLiteral: MEMBERS,
  TSTypeOperator: TYPE_ANNOTATION,
  TSTypeParameter: freeze(["name", "constraint", "default"]),
  TSTypeParameterDeclaration: PARAMS,
  TSTypeParameterInstantiation: PARAMS,
  TSTypePredicate: freeze(["parameterName", "typeAnnotation"]),
  TSTypeQuery: freeze(["exprName", "typeArguments"]),
  TSTypeReference: freeze(["typeName", "typeArguments"]),
  TSUnionType: TYPES
});

// ../node_modules/.pnpm/oxc-parser@0.161.0/node_modules/oxc-parser/src-js/wasm.js
function parseSync2(filename, sourceText, options) {
  return wrap(parseSync(filename, sourceText, options));
}

// ../packages/analyzer/dist/database-bindings.js
function identifiers(pattern, visit) {
  switch (pattern.type) {
    case "Identifier":
      visit(pattern);
      break;
    case "ObjectPattern":
      for (const property of pattern.properties) {
        identifiers(property.type === "RestElement" ? property.argument : property.value, visit);
      }
      break;
    case "ArrayPattern":
      for (const element of pattern.elements)
        if (element)
          identifiers(element, visit);
      break;
    case "RestElement":
      identifiers(pattern.argument, visit);
      break;
    case "AssignmentPattern":
      identifiers(pattern.left, visit);
      break;
    case "TSParameterProperty":
      identifiers(pattern.parameter, visit);
      break;
    case "TSAsExpression":
    case "TSNonNullExpression":
    case "ParenthesizedExpression":
      identifiers(pattern.expression, visit);
  }
}
function bind(scope, pattern, value) {
  if (pattern.type === "ObjectPattern" && value) {
    for (const property of pattern.properties) {
      if (property.type === "RestElement")
        bind(scope, property.argument, null);
      else {
        const key = propertyName(property);
        bind(scope, property.value, key === void 0 ? null : { field: key, object: value });
      }
    }
    return;
  }
  identifiers(pattern, (id) => scope.declarations.set(id.name, id === pattern && !scope.declarations.has(id.name) ? value : null));
}
function propertyName(prop) {
  return memberName({ computed: prop.computed || prop.key.type === "Literal", property: prop.key });
}
function memberName(expr) {
  if (!expr.computed && expr.property.type === "Identifier")
    return expr.property.name;
  if (expr.computed && expr.property.type === "Literal" && typeof expr.property.value === "string")
    return expr.property.value;
  return void 0;
}
function isSchemaSpread(ref) {
  if (!ref)
    return false;
  if ("specifier" in ref && ref.name === "*")
    return true;
  if ("kind" in ref && ref.kind === "merge")
    return ref.parts.every((part) => isSchemaSpread(part));
  if ("kind" in ref && ref.kind === "record")
    return true;
  return false;
}
var DatabaseBindings = class {
  tableValues = /* @__PURE__ */ new WeakMap();
  root = { declarations: /* @__PURE__ */ new Map(), functionScope: true };
  scopes = /* @__PURE__ */ new WeakMap();
  returns = /* @__PURE__ */ new Map();
  owner = /* @__PURE__ */ new WeakMap();
  slots = /* @__PURE__ */ new Map();
  mapEntries = /* @__PURE__ */ new Map();
  mutatedFields = /* @__PURE__ */ new Map();
  topLevelExports = /* @__PURE__ */ new Map();
  memo = /* @__PURE__ */ new WeakMap();
  callArguments = /* @__PURE__ */ new Map();
  importedCalls = [];
  constructor(program) {
    const methods = /* @__PURE__ */ new WeakMap();
    const writes = /* @__PURE__ */ new Map();
    const calls = [];
    const assignments = [];
    const branches = [];
    const fresh = /* @__PURE__ */ new Set();
    const stack = [[program, this.root, void 0]];
    for (let entry = stack.pop(); entry; entry = stack.pop()) {
      const [node, outer, enclosing] = entry;
      let scope = outer;
      let fn = enclosing;
      if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression") {
        if (node.type === "FunctionDeclaration" && node.id)
          bind(outer, node.id, node);
        scope = { parent: outer, declarations: /* @__PURE__ */ new Map(), functionScope: true };
        fn = node;
        if (node.type !== "ArrowFunctionExpression")
          scope.declarations.set("this", methods.get(node) ?? null);
        if (node.id)
          bind(scope, node.id, node);
        for (const param of node.params)
          bind(scope, param, { kind: "parameter", id: param.start });
      } else if (node.type === "ReturnStatement" && fn && node.argument) {
        const results = this.returns.get(fn) ?? [];
        results.push(node.argument);
        this.returns.set(fn, results);
      } else if (node.type === "CallExpression") {
        calls.push(node);
      } else if (node.type === "IfStatement") {
        branches.push(node);
      } else if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
        const fields = { classFields: node, static: true };
        if (node.type === "ClassDeclaration" && node.id)
          bind(outer, node.id, fields);
        scope = { parent: outer, declarations: /* @__PURE__ */ new Map(), functionScope: false };
        scope.declarations.set("this", null);
        if (node.id)
          bind(scope, node.id, fields);
        for (const element of node.body.body) {
          if (element.type === "MethodDefinition")
            methods.set(element.value, { classFields: node, static: element.static });
        }
      } else if (node.type === "BlockStatement" || node.type === "CatchClause" || node.type === "ForStatement" || node.type === "ForOfStatement" || node.type === "ForInStatement" || node.type === "SwitchStatement" || node.type === "StaticBlock" || node.type === "TSModuleBlock") {
        scope = {
          parent: outer,
          declarations: /* @__PURE__ */ new Map(),
          functionScope: node.type === "StaticBlock" || node.type === "TSModuleBlock"
        };
        if (node.type === "CatchClause" && node.param)
          bind(scope, node.param, null);
      } else if (node.type === "VariableDeclaration") {
        let target = scope;
        while (node.kind === "var" && !target.functionScope && target.parent)
          target = target.parent;
        for (const decl of node.declarations) {
          bind(target, decl.id, decl.init);
          if (!decl.init && node.kind === "let" && decl.id.type === "Identifier")
            fresh.add(decl.id);
        }
      } else if (node.type === "ImportDeclaration") {
        for (const spec of node.specifiers) {
          const name = spec.type === "ImportSpecifier" ? spec.imported.type === "Identifier" ? spec.imported.name : spec.imported.value : spec.type === "ImportNamespaceSpecifier" ? "*" : "default";
          const isType = node.importKind === "type" || spec.type === "ImportSpecifier" && spec.importKind === "type";
          bind(scope, spec.local, isType ? null : { specifier: node.source.value, name, steps: [] });
        }
      } else if ((node.type === "TSEnumDeclaration" || node.type === "TSModuleDeclaration" || node.type === "TSImportEqualsDeclaration") && node.id.type === "Identifier") {
        bind(scope, node.id, null);
      }
      this.scopes.set(node, scope);
      if (fn)
        this.owner.set(node, fn);
      if (node.type === "AssignmentExpression" || node.type === "UpdateExpression" || node.type === "ForOfStatement" || node.type === "ForInStatement") {
        writes.set(node.type === "UpdateExpression" ? node.argument : node.left, node.type === "AssignmentExpression" && ["=", "??=", "||="].includes(node.operator) ? node.right : null);
        if (node.type === "AssignmentExpression")
          assignments.push(node);
      }
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) {
          for (const child of value)
            if (child?.type)
              stack.push([child, scope, fn]);
        } else if (value && typeof value === "object" && "type" in value)
          stack.push([value, scope, fn]);
      }
    }
    const assigned = /* @__PURE__ */ new Map();
    for (const [target] of writes) {
      identifiers(target, (node) => {
        const scope = this.declared(this.scopes.get(node), node.name) ?? this.root;
        scope.declarations.set(node.name, null);
        const names = assigned.get(scope) ?? /* @__PURE__ */ new Map();
        const list = names.get(node.name) ?? [];
        list.push(node);
        names.set(node.name, list);
        assigned.set(scope, names);
      });
    }
    const freshNames = /* @__PURE__ */ new Map();
    for (const id of fresh) {
      if (id.type !== "Identifier")
        continue;
      const scope = this.declared(this.scopes.get(id), id.name);
      if (!scope)
        continue;
      const names = freshNames.get(scope) ?? /* @__PURE__ */ new Set();
      names.add(id.name);
      freshNames.set(scope, names);
    }
    for (const branch of branches) {
      const lastWrite = (body) => {
        const stmt = body?.type === "BlockStatement" ? body.body.at(-1) : body;
        const expr = stmt?.type === "ExpressionStatement" && stmt.expression;
        return expr && expr.type === "AssignmentExpression" && expr.operator === "=" && expr.left.type === "Identifier" ? expr.left : void 0;
      };
      const a = lastWrite(branch.consequent);
      const b = lastWrite(branch.alternate);
      if (!a || !b || a.name !== b.name)
        continue;
      const scope = this.declared(this.scopes.get(a), a.name);
      if (!scope || !freshNames.get(scope)?.has(a.name))
        continue;
      const all = assigned.get(scope)?.get(a.name);
      if (all?.length === 2 && all.includes(a) && all.includes(b))
        scope.declarations.set(a.name, { choices: [writes.get(a) ?? null, writes.get(b) ?? null] });
    }
    for (const call of calls) {
      const fn = this.localFunction(call.callee);
      if (!fn && call.arguments.length && (call.callee.type === "Identifier" || call.callee.type === "MemberExpression"))
        this.importedCalls.push(call);
      for (const [index, arg] of call.arguments.entries()) {
        if (arg.type === "SpreadElement")
          break;
        const formal = fn?.params[index];
        if (formal) {
          const args = this.callArguments.get(formal.start) ?? [];
          args.push({ choices: [arg] });
          this.callArguments.set(formal.start, args);
        }
        const callback = this.localFunction(arg);
        const param = callback?.params[0];
        const scope = callback && this.scopes.get(callback);
        if (!scope || param?.type !== "Identifier" || assigned.get(scope)?.has(param.name))
          continue;
        const value = { callbackOf: call.callee, index };
        const sources = this.callArguments.get(param.start) ?? [];
        sources.push(arg.type === "Identifier" ? { choices: [value] } : value);
        this.callArguments.set(param.start, sources);
      }
    }
    for (const [left, right] of writes) {
      if (left.type !== "MemberExpression")
        continue;
      const id = this.identity(left.object);
      if (id) {
        const keys = this.mutatedFields.get(id) ?? /* @__PURE__ */ new Set();
        keys.add(memberName(left));
        this.mutatedFields.set(id, keys);
      }
      const slot = this.slot(left);
      if (slot) {
        const values = this.slots.get(slot) ?? [];
        values.push(right);
        this.slots.set(slot, values);
      }
    }
    for (const call of calls) {
      const [key, value] = call.arguments;
      if (call.callee.type !== "MemberExpression" || memberName(call.callee) !== "set" || !key || !value || key.type === "SpreadElement" || value.type === "SpreadElement")
        continue;
      const slot = this.mapSlot(call.callee.object, key);
      if (!slot)
        continue;
      const values = this.mapEntries.get(slot) ?? [];
      values.push(value);
      this.mapEntries.set(slot, values);
    }
    const top = new Set(program.body.flatMap((s) => s.type === "ExpressionStatement" ? [s.expression] : []));
    for (const stmt of assignments) {
      if (stmt.left.type !== "MemberExpression")
        continue;
      const base = stmt.left.object;
      const unbound = (id, name2) => id.type === "Identifier" && id.name === name2 && !this.declared(this.scopes.get(id), name2);
      const moduleExports = (expr) => expr.type === "MemberExpression" && unbound(expr.object, "module") && memberName(expr) === "exports";
      const name = moduleExports(stmt.left) ? "*" : unbound(base, "exports") || moduleExports(base) ? memberName(stmt.left) : void 0;
      if (name !== void 0)
        this.topLevelExports.set(name, !this.topLevelExports.has(name) && top.has(stmt) && stmt.operator === "=" ? stmt.right : null);
    }
  }
  declared(start, name) {
    for (let scope = start; scope; scope = scope.parent) {
      if (scope.declarations.has(name))
        return scope;
    }
  }
  binding(id) {
    return this.declared(this.scopes.get(id), id.name)?.declarations.get(id.name) ?? null;
  }
  localFunction(node) {
    let value = node;
    const seen = /* @__PURE__ */ new Set();
    while (value && "type" in value) {
      if (value.type === "FunctionDeclaration" || value.type === "ArrowFunctionExpression" || value.type === "FunctionExpression")
        return value;
      if (value.type !== "Identifier" || seen.has(value))
        break;
      seen.add(value);
      value = this.binding(value);
    }
  }
  arguments() {
    const args = /* @__PURE__ */ new Map();
    for (const [id, expressions] of this.callArguments) {
      const refs = expressions.flatMap((arg) => this.trace(arg) ?? []);
      if (refs.length)
        args.set(id, refs);
    }
    return args;
  }
  importedInvocations() {
    return this.importedCalls.flatMap((call) => {
      const callee = this.trace(call.callee);
      let root = callee;
      while (root && "kind" in root && root.kind === "member")
        root = root.object;
      if (!root || !("specifier" in root) || !root.specifier)
        return [];
      const ref = this.trace(call);
      return ref && "kind" in ref && ref.kind === "invoke" && ref.args.some(Boolean) ? [ref] : [];
    });
  }
  hasCallArgument(id) {
    return this.callArguments.has(id);
  }
  exported(name) {
    return this.trace(this.root.declarations.get(name) ?? null);
  }
  commonJSExports() {
    const exports = /* @__PURE__ */ new Map();
    for (const [name, value] of this.topLevelExports) {
      const ref = this.trace(value);
      if (!ref)
        continue;
      if (name === "*") {
        exports.set("default", ref);
        if ("kind" in ref && ref.kind === "record")
          for (const [key, field] of ref.fields)
            exports.set(key, field);
      } else if (!this.topLevelExports.has("*"))
        exports.set(name, ref);
    }
    return exports;
  }
  commonJSValue() {
    return this.trace(this.topLevelExports.get("*") ?? null);
  }
  identity(expr, seen = /* @__PURE__ */ new Set()) {
    if (seen.has(expr))
      return void 0;
    seen.add(expr);
    if (expr.type === "Literal")
      return `literal:${JSON.stringify(expr.value, (_, v) => typeof v === "bigint" ? String(v) : v)}`;
    if (expr.type === "Identifier" || expr.type === "ThisExpression") {
      const name = expr.type === "ThisExpression" ? "this" : expr.name;
      const scope = this.declared(this.scopes.get(expr), name);
      if (!scope)
        return `global:${name}`;
      const binding = scope.declarations.get(name);
      if (!binding)
        return void 0;
      if ("classFields" in binding)
        return `class:${binding.classFields.start}:${binding.static}`;
      if ("kind" in binding && binding.kind === "parameter")
        return `param:${binding.id}`;
      if ("type" in binding) {
        if (binding.type === "Identifier" || binding.type === "TSAsExpression" || binding.type === "MemberExpression" || binding.type === "Literal")
          return this.identity(binding, seen);
        return `node:${binding.start}`;
      }
      return void 0;
    }
    if (expr.type === "TSAsExpression" || expr.type === "ParenthesizedExpression")
      return this.identity(expr.expression, seen);
    if (expr.type === "MemberExpression") {
      const base = this.identity(expr.object, seen);
      const name = memberName(expr);
      const key = name === void 0 ? expr.property.type !== "PrivateIdentifier" && this.identity(expr.property, seen) : `literal:${JSON.stringify(name)}`;
      return base && key ? `${base}[${key.length}:${key}]` : void 0;
    }
    return `node:${expr.start}`;
  }
  slot(member) {
    const identity = this.identity(member);
    return identity && JSON.stringify([this.owner.get(member)?.start, identity]);
  }
  mapSlot(receiver, key) {
    const base = this.identity(receiver);
    const index = this.identity(key);
    const isMap = (value) => value && "type" in value && value.type === "NewExpression" && value.callee.type === "Identifier" && value.callee.name === "Map" && !this.declared(this.scopes.get(value.callee), "Map");
    const values = receiver.type === "Identifier" ? [this.binding(receiver)] : receiver.type === "MemberExpression" ? this.slots.get(this.slot(receiver) ?? "") : void 0;
    return base && index && values?.some(isMap) ? JSON.stringify([this.owner.get(key)?.start, base, index]) : void 0;
  }
  choices(values, visited) {
    const matches = values.flatMap((v) => this.trace(v, visited) ?? []);
    return matches.length ? { kind: "choice", values: matches } : void 0;
  }
  trace(value, visited = /* @__PURE__ */ new Set()) {
    if (!value)
      return void 0;
    if ("classFields" in value) {
      const cls = value.classFields;
      const mutated = this.mutatedFields.get(`class:${cls.start}:${value.static}`);
      if (visited.has(cls) || mutated?.has(void 0))
        return void 0;
      const path11 = new Set(visited).add(cls);
      const fields = /* @__PURE__ */ new Map();
      for (const element of cls.body.body) {
        if (element.type !== "PropertyDefinition" || element.static !== value.static)
          continue;
        const name = propertyName(element);
        if (name === void 0) {
          fields.clear();
          continue;
        }
        const field = !mutated?.has(name) && element.value && this.trace(element.value, path11);
        if (field)
          fields.set(name, field);
        else
          fields.delete(name);
      }
      return fields.size ? { kind: "choice", values: [{ kind: "record", fields }] } : void 0;
    }
    if ("specifier" in value || !("type" in value) && "kind" in value)
      return value;
    if ("field" in value) {
      const object = this.trace(value.object, visited);
      return object && { kind: "member", object, name: value.field };
    }
    if ("choices" in value)
      return this.choices(value.choices, visited);
    if ("callbackOf" in value) {
      const callee = this.trace(value.callbackOf, visited);
      return callee && { kind: "callback", callee, index: value.index };
    }
    const table = value.type !== "FunctionDeclaration" && this.tableValues.get(value);
    if (table)
      return table;
    if (visited.has(value))
      return void 0;
    const cached = this.memo.get(value);
    if (cached)
      return cached;
    visited.add(value);
    const ref = this.expression(value, visited);
    visited.delete(value);
    if (ref)
      this.memo.set(value, ref);
    return ref;
  }
  expression(value, visited) {
    switch (value.type) {
      case "Identifier":
        return this.trace(this.binding(value), visited);
      case "ThisExpression":
        return this.trace(this.declared(this.scopes.get(value), "this")?.declarations.get("this") ?? null, visited);
      case "AwaitExpression": {
        const expr = value.argument;
        if (expr.type === "ImportExpression" && expr.source.type === "Literal" && typeof expr.source.value === "string")
          return { specifier: expr.source.value, name: "*", steps: [] };
        const result = this.trace(expr, visited);
        return result && { kind: "await", value: result };
      }
      case "ChainExpression":
      case "ParenthesizedExpression":
      case "TSAsExpression":
      case "TSNonNullExpression":
      case "TSSatisfiesExpression":
      case "TSTypeAssertion":
        return this.trace(value.expression, visited);
      case "MemberExpression": {
        const name = memberName(value);
        const slot = this.slot(value);
        const writes = slot && this.slots.get(slot);
        if (writes)
          return this.choices(writes, visited);
        const object = this.trace(value.object, visited);
        if (!object || name === void 0)
          return void 0;
        return { kind: "member", object, name };
      }
      case "CallExpression":
      case "NewExpression": {
        if (value.type === "CallExpression") {
          const first = value.arguments[0];
          if (value.callee.type === "Identifier" && value.callee.name === "require" && !this.declared(this.scopes.get(value.callee), "require") && value.arguments.length === 1 && first?.type === "Literal" && typeof first.value === "string")
            return { specifier: first.value, name: "*", steps: [], commonJS: true };
          if (value.callee.type === "MemberExpression" && memberName(value.callee) === "get" && first && first.type !== "SpreadElement") {
            const slot = this.mapSlot(value.callee.object, first);
            const entries = slot && this.mapEntries.get(slot);
            if (entries)
              return this.choices(entries, visited);
          }
        }
        const callee = this.trace(value.callee, visited);
        if (!callee)
          return void 0;
        const args = [];
        if (value.type === "CallExpression") {
          for (const arg of value.arguments) {
            if (arg.type === "SpreadElement")
              break;
            args.push(this.trace(arg, visited));
          }
        }
        return { kind: "invoke", callee, args, construct: value.type === "NewExpression" };
      }
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        if (!value.body)
          return void 0;
        const params = value.params.map((p) => p.start);
        if (value.generator)
          return { kind: "function", params };
        const returns = value.body.type === "BlockStatement" ? this.returns.get(value) ?? [] : [value.body];
        const total = value.body.type !== "BlockStatement" || value.body.body.at(-1)?.type === "ReturnStatement";
        const result = returns.length === 1 && total ? this.trace(returns[0] ?? null, visited) : this.choices(returns, visited);
        return {
          kind: "function",
          params,
          ...result ? { result } : {},
          ...value.async ? { async: true } : {}
        };
      }
      case "ObjectExpression": {
        const fields = /* @__PURE__ */ new Map();
        const mutated = this.mutatedFields.get(`node:${value.start}`);
        if (mutated?.has(void 0))
          return void 0;
        const spread = value.properties.some((prop) => prop.type === "SpreadElement" && isSchemaSpread(this.trace(prop.argument, visited)));
        if (!spread) {
          for (const prop of value.properties) {
            const name = prop.type === "Property" ? propertyName(prop) : void 0;
            if (name === void 0 || prop.type !== "Property") {
              fields.clear();
              continue;
            }
            const field = prop.kind === "init" && !mutated?.has(name) && this.trace(prop.value, visited);
            if (field)
              fields.set(name, field);
            else
              fields.delete(name);
          }
          return fields.size ? { kind: "record", fields } : void 0;
        }
        const parts = [];
        const flush = () => {
          if (fields.size)
            parts.push({ kind: "record", fields: new Map(fields) });
          fields.clear();
        };
        for (const prop of value.properties) {
          if (prop.type === "SpreadElement") {
            flush();
            parts.push(this.trace(prop.argument, visited) ?? { kind: "choice", values: [] });
            continue;
          }
          const name = prop.type === "Property" ? propertyName(prop) : void 0;
          if (name === void 0 || prop.type !== "Property") {
            flush();
            parts.push({ kind: "choice", values: [] });
            continue;
          }
          const field = prop.kind === "init" && !mutated?.has(name) && this.trace(prop.value, visited);
          fields.set(name, field || { kind: "choice", values: [] });
        }
        flush();
        return parts.length === 1 ? parts[0] : parts.length ? { kind: "merge", parts } : void 0;
      }
      case "LogicalExpression": {
        if (value.operator !== "??" && value.operator !== "||")
          return void 0;
        return this.choices([value.left, value.right], visited);
      }
      case "ConditionalExpression":
        return this.choices([value.consequent, value.alternate], visited);
    }
  }
};

// ../packages/analyzer/dist/oxc-extractor.js
var HTTP_METHODS = /* @__PURE__ */ new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS"
]);
var prismaRawQueries = /* @__PURE__ */ new Set([
  "$queryRaw",
  "$executeRaw",
  "$queryRawUnsafe",
  "$executeRawUnsafe",
  "$queryRawTyped",
  "$runCommandRaw"
]);
var drizzleRawQueries = /* @__PURE__ */ new Set(["execute", "run", "all", "get", "values"]);
function tableDialect(ref) {
  const direct = (value) => {
    if ("specifier" in value)
      return value;
    if (value.kind !== "invoke" && value.kind !== "member")
      return void 0;
    const base = direct(value.kind === "invoke" ? value.callee : value.object);
    if (!base)
      return void 0;
    if (value.kind === "member" && base.name === "*" && !base.steps.length)
      return { ...base, name: value.name };
    return {
      ...base,
      steps: [
        ...base.steps,
        value.kind === "member" ? `.${value.name}` : value.construct ? "new" : "call"
      ]
    };
  };
  const path11 = ref && direct(ref);
  if (!path11 || path11.conditional)
    return void 0;
  for (const dialect of ["pg", "mysql", "sqlite", "singlestore"]) {
    if (path11.specifier !== `drizzle-orm/${dialect}-core`)
      continue;
    if (path11.name === `${dialect}Table` && !path11.steps.length)
      return dialect;
    if (path11.name === `${dialect}Schema` && path11.steps.join("/") === "call/.table")
      return dialect;
  }
}
function buildLineStarts(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}
function offsetToLine(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = lo + hi >> 1;
    const start = lineStarts[mid] ?? 0;
    if (start <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(1, hi + 1);
}
function unquoteStaticLiteral(raw) {
  const trimmed = raw.trim();
  if (trimmed.length < 2)
    return null;
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if (first === '"' && last === '"' || first === "'" && last === "'") {
    return trimmed.slice(1, -1);
  }
  if (first === "`" && last === "`" && !trimmed.includes("${")) {
    return trimmed.slice(1, -1);
  }
  return null;
}
function unwrapExpression(expr) {
  let current = expr;
  while (current.type === "ParenthesizedExpression" || current.type === "TSAsExpression" || current.type === "TSSatisfiesExpression" || current.type === "TSNonNullExpression") {
    current = current.expression;
  }
  return current;
}
function extractFetchTargetFromArg(arg) {
  const expr = unwrapExpression(arg);
  if (expr.type === "Literal" && typeof expr.value === "string") {
    return normalizeFetchTarget(expr.value);
  }
  if (expr.type === "TemplateLiteral") {
    const parts = [];
    for (let i = 0; i < expr.quasis.length; i++) {
      const cooked = expr.quasis[i]?.value.cooked ?? "";
      parts.push(cooked);
      if (i < expr.expressions.length) {
        parts.push(":param");
      }
    }
    return normalizeFetchTarget(parts.join(""));
  }
  return null;
}
function cleanFetchPath(raw) {
  let candidate = raw;
  const queryIdx = candidate.indexOf("?");
  if (queryIdx !== -1)
    candidate = candidate.slice(0, queryIdx);
  const hashIdx = candidate.indexOf("#");
  if (hashIdx !== -1)
    candidate = candidate.slice(0, hashIdx);
  if (!candidate.startsWith("/"))
    return null;
  return candidate.replace(/\/+$/, "") || "/";
}
var FETCH_PARAM = "__gittopo_param__";
function normalizeFetchTarget(rawUrl) {
  const trimmed = rawUrl.trim();
  if (!trimmed)
    return null;
  if (trimmed.startsWith("//"))
    return normalizeFetchTarget(`https:${trimmed}`);
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    const schemeEnd = trimmed.indexOf("://") + 3;
    const rest = trimmed.slice(schemeEnd);
    let hostEnd = rest.length;
    for (const mark of ["/", "?", "#"]) {
      const at = rest.indexOf(mark);
      if (at !== -1 && at < hostEnd)
        hostEnd = at;
    }
    const hostPart = rest.slice(0, hostEnd);
    if (!hostPart || hostPart.includes(":param"))
      return null;
    try {
      const parsed = new URL(trimmed.replaceAll(":param", FETCH_PARAM));
      const path12 = cleanFetchPath(parsed.pathname.replaceAll(FETCH_PARAM, ":param"));
      if (!path12)
        return null;
      return { path: path12, host: parsed.host.toLowerCase() };
    } catch {
      return null;
    }
  }
  if (!trimmed.startsWith("/"))
    return null;
  const path11 = cleanFetchPath(trimmed);
  return path11 ? { path: path11 } : null;
}
function isLayoutFile(filePath) {
  return /(?:^|\/)app\/(?:.*\/)?layout\.(?:t|j)sx?$/i.test(filePath);
}
function isNextConfigFile(filePath) {
  return /(?:^|\/)next\.config\.(?:js|mjs|cjs|ts|mts|cts)$/i.test(filePath);
}
function isScopeNode(type) {
  return type === "BlockStatement" || type === "StaticBlock" || type === "CatchClause" || type === "FunctionDeclaration" || type === "FunctionExpression" || type === "ArrowFunctionExpression";
}
function collectConfigScopes(program) {
  const scopes = [];
  const root = { start: program.start, end: program.end, bindings: [] };
  scopes.push(root);
  const visit = (node, scope) => {
    if (!node || typeof node !== "object")
      return;
    if (Array.isArray(node)) {
      for (const item of node)
        visit(item, scope);
      return;
    }
    const rec = node;
    if (typeof rec.type !== "string" || rec.start === void 0 || rec.end === void 0)
      return;
    let next = scope;
    if (isScopeNode(rec.type) && rec.type !== "Program") {
      next = { parent: scope, start: rec.start, end: rec.end, bindings: [] };
      scopes.push(next);
    }
    if (rec.type === "VariableDeclarator") {
      const decl = node;
      if (decl.id?.type === "Identifier" && decl.id.name && decl.init) {
        scope.bindings.push({ name: decl.id.name, init: decl.init, start: decl.start });
      }
    }
    for (const value of Object.values(node))
      visit(value, next);
  };
  visit(program, root);
  return scopes;
}
function scopeAt(scopes, pos) {
  let best = scopes[0];
  if (!best)
    return { start: 0, end: 0, bindings: [] };
  for (const scope of scopes) {
    if (scope.start <= pos && pos <= scope.end && scope.start >= best.start)
      best = scope;
  }
  return best;
}
function lookupBinding(scope, name, at) {
  let current = scope;
  while (current) {
    let found = null;
    let foundAt = -1;
    for (const binding of current.bindings) {
      if (binding.name === name && binding.start < at && binding.start >= foundAt) {
        found = binding.init;
        foundAt = binding.start;
      }
    }
    if (found)
      return found;
    current = current.parent;
  }
  return null;
}
function literalConfigString(expr, scopes, seen = /* @__PURE__ */ new Set()) {
  if (seen.has(expr))
    return null;
  seen.add(expr);
  const node = unwrapExpression(expr);
  if (node.type === "Literal" && typeof node.value === "string")
    return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis.map((quasi) => quasi.value.cooked ?? "").join("");
  }
  if (node.type === "Identifier") {
    const init = lookupBinding(scopeAt(scopes, node.start), node.name, node.start);
    return init ? literalConfigString(init, scopes, seen) : null;
  }
  if (node.type === "NewExpression" && node.callee.type === "Identifier" && node.callee.name === "URL") {
    const first = node.arguments[0];
    const second = node.arguments[1];
    const firstLit = first && first.type !== "SpreadElement" ? literalConfigString(first, scopes, seen) : null;
    const secondLit = second && second.type !== "SpreadElement" ? literalConfigString(second, scopes, seen) : null;
    if (firstLit && /^https?:\/\//i.test(firstLit))
      return firstLit;
    if (firstLit && secondLit && /^https?:\/\//i.test(secondLit)) {
      try {
        return new URL(firstLit, secondLit).href;
      } catch {
        return null;
      }
    }
  }
  return null;
}
function propertyName2(prop) {
  if (prop.computed)
    return null;
  if (prop.key.type === "Identifier")
    return prop.key.name;
  if (prop.key.type === "Literal" && typeof prop.key.value === "string")
    return prop.key.value;
  return null;
}
function objectFromValue(expr, scopes, seen = /* @__PURE__ */ new Set()) {
  if (seen.has(expr))
    return [];
  seen.add(expr);
  const node = unwrapExpression(expr);
  if (node.type === "ObjectExpression")
    return [node];
  if (node.type === "Identifier") {
    const init = lookupBinding(scopeAt(scopes, node.start), node.name, node.start);
    return init ? objectFromValue(init, scopes, seen) : [];
  }
  if (node.type === "ArrowFunctionExpression" && node.body.type !== "BlockStatement") {
    return objectFromValue(node.body, scopes, seen);
  }
  const body = node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression" ? node.body : null;
  if (!body || body.type !== "BlockStatement")
    return [];
  return directReturnObjects(body, scopes, seen);
}
function directReturnObjects(body, scopes, seen) {
  const returns = [];
  const stack = [...body.body];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object")
      continue;
    if (Array.isArray(current)) {
      stack.push(...current);
      continue;
    }
    const rec = current;
    if (rec.type === "FunctionDeclaration" || rec.type === "FunctionExpression" || rec.type === "ArrowFunctionExpression") {
      continue;
    }
    if (rec.type === "ReturnStatement" && rec.argument) {
      returns.push(...objectFromValue(rec.argument, scopes, seen));
      continue;
    }
    for (const value of Object.values(current)) {
      if (value && typeof value === "object")
        stack.push(value);
    }
  }
  return returns;
}
function extractAppConfig(program, filePath) {
  const scopes = collectConfigScopes(program);
  const hosts = /* @__PURE__ */ new Set();
  const prefixes = /* @__PURE__ */ new Set();
  const wantHosts = isLayoutFile(filePath);
  const wantBase = isNextConfigFile(filePath);
  const readObject = (expr) => {
    if (expr.type !== "ObjectExpression")
      return;
    for (const prop of expr.properties) {
      if (prop.type !== "Property" || prop.kind === "get" || prop.kind === "set" || !prop.value) {
        continue;
      }
      const key = propertyName2(prop);
      const raw = literalConfigString(prop.value, scopes);
      if (key === "metadataBase" && wantHosts) {
        const host = raw ? httpHost(raw) : null;
        if (host)
          hosts.add(host);
      }
      if (key === "basePath" && wantBase) {
        const prefix = raw ? normalizeConfiguredBasePath(raw) : void 0;
        if (prefix)
          prefixes.add(prefix);
      }
    }
  };
  const readValue = (expr) => {
    for (const object of objectFromValue(expr, scopes))
      readObject(object);
  };
  for (const stmt of program.body) {
    if (wantBase && stmt.type === "ExportDefaultDeclaration") {
      const declaration = stmt.declaration;
      if (declaration.type === "FunctionDeclaration" && declaration.body) {
        for (const object of directReturnObjects(declaration.body, scopes, /* @__PURE__ */ new Set())) {
          readObject(object);
        }
      } else if (declaration.type !== "FunctionDeclaration" && declaration.type !== "ClassDeclaration" && !declaration.type.startsWith("TS")) {
        readValue(declaration);
      }
    }
    if (wantHosts && stmt.type === "ExportNamedDeclaration" && stmt.declaration) {
      const declaration = stmt.declaration;
      if (declaration.type === "VariableDeclaration") {
        for (const decl of declaration.declarations) {
          if (decl.id.type === "Identifier" && decl.id.name === "metadata" && decl.init) {
            readValue(decl.init);
          }
        }
      }
      if (declaration.type === "FunctionDeclaration" && declaration.id?.name === "generateMetadata" && declaration.body) {
        for (const object of directReturnObjects(declaration.body, scopes, /* @__PURE__ */ new Set())) {
          readObject(object);
        }
      }
    }
    if (wantBase && stmt.type === "ExpressionStatement" && stmt.expression.type === "AssignmentExpression") {
      const left = stmt.expression.left;
      if (left.type === "MemberExpression" && !left.computed && left.object.type === "Identifier" && left.object.name === "module" && left.property.type === "Identifier" && left.property.name === "exports") {
        readValue(stmt.expression.right);
      }
    }
  }
  const basePath = prefixes.size === 1 ? [...prefixes][0] : void 0;
  return { hosts: [...hosts].sort(), ...basePath ? { basePath } : {} };
}
function httpHost(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:")
      return null;
    return url.host.toLowerCase();
  } catch {
    return null;
  }
}
function normalizeConfiguredBasePath(raw) {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.includes("://"))
    return void 0;
  const stripped = trimmed.replace(/\/+$/, "");
  return stripped || void 0;
}
function extractStringLiteral(node) {
  if (!node)
    return null;
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  return null;
}
function extractReferencesFromExpression(expr, columnName, lineStarts, refs) {
  const current = unwrapExpression(expr);
  if (current.type !== "CallExpression") {
    return;
  }
  if (current.callee.type === "MemberExpression" && !current.callee.computed && current.callee.property.type === "Identifier") {
    if (current.callee.property.name === "references") {
      const firstArg = current.arguments[0];
      if (firstArg && firstArg.type !== "SpreadElement") {
        const refTarget = extractDrizzleArrowTarget(firstArg);
        if (refTarget) {
          refs.push({
            columnName,
            targetVarName: refTarget.varName,
            ...refTarget.colName ? { targetColumn: refTarget.colName } : {},
            line: offsetToLine(lineStarts, current.start)
          });
        }
      }
    }
    extractReferencesFromExpression(current.callee.object, columnName, lineStarts, refs);
  }
}
function extractDrizzleArrowTarget(expr) {
  const unwrapped = unwrapExpression(expr);
  let bodyExpr = null;
  if (unwrapped.type === "ArrowFunctionExpression") {
    if (unwrapped.body.type === "BlockStatement") {
      for (const stmt of unwrapped.body.body) {
        if (stmt.type === "ReturnStatement" && stmt.argument) {
          bodyExpr = stmt.argument;
          break;
        }
      }
    } else {
      bodyExpr = unwrapped.body;
    }
  } else if (unwrapped.type === "FunctionExpression" && unwrapped.body) {
    for (const stmt of unwrapped.body.body) {
      if (stmt.type === "ReturnStatement" && stmt.argument) {
        bodyExpr = stmt.argument;
        break;
      }
    }
  }
  if (!bodyExpr)
    return null;
  const target = unwrapExpression(bodyExpr);
  if (target.type === "MemberExpression" && !target.computed && target.object.type === "Identifier" && target.property.type === "Identifier") {
    return { varName: target.object.name, colName: target.property.name };
  }
  return null;
}
function walkAst(root, handlers) {
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object")
      continue;
    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i -= 1) {
        stack.push(current[i]);
      }
      continue;
    }
    const record = current;
    const nodeType2 = record.type;
    if (typeof nodeType2 === "string") {
      const fn = handlers[nodeType2];
      if (fn) {
        fn(current);
      }
    }
    const keys = Object.keys(record);
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      const key = keys[i];
      if (!key || key === "type" || key === "start" || key === "end" || key === "loc" || key === "span") {
        continue;
      }
      const val = record[key];
      if (val && typeof val === "object") {
        stack.push(val);
      }
    }
  }
}
var UNKNOWN_IN_BROWSER_BUILD = { known: false };
function browserBuildValue(node, constants) {
  if (!node || typeof node !== "object")
    return UNKNOWN_IN_BROWSER_BUILD;
  const expr = node;
  switch (expr.type) {
    case "ParenthesizedExpression":
      return browserBuildValue(expr.expression, constants);
    case "Literal":
      return typeof expr.value === "string" || typeof expr.value === "boolean" ? { known: true, value: expr.value } : UNKNOWN_IN_BROWSER_BUILD;
    case "UnaryExpression": {
      const argument = expr.argument;
      if (expr.operator === "typeof") {
        return constants.typeofWindow && argument?.type === "Identifier" && argument.name === "window" ? { known: true, value: "object" } : UNKNOWN_IN_BROWSER_BUILD;
      }
      if (expr.operator === "!") {
        const inner = browserBuildValue(argument, constants);
        return inner.known ? { known: true, value: !inner.value } : UNKNOWN_IN_BROWSER_BUILD;
      }
      return UNKNOWN_IN_BROWSER_BUILD;
    }
    case "MemberExpression":
      return constants.nextRuntime && memberPath(expr) === "process.env.NEXT_RUNTIME" ? { known: true, value: "" } : UNKNOWN_IN_BROWSER_BUILD;
    case "BinaryExpression": {
      const left = browserBuildValue(expr.left, constants);
      const right = browserBuildValue(expr.right, constants);
      if (!left.known || !right.known)
        return UNKNOWN_IN_BROWSER_BUILD;
      switch (expr.operator) {
        case "===":
        case "==":
          return { known: true, value: left.value === right.value };
        case "!==":
        case "!=":
          return { known: true, value: left.value !== right.value };
        default:
          return UNKNOWN_IN_BROWSER_BUILD;
      }
    }
    case "ConditionalExpression": {
      const test = browserBuildValue(expr.test, constants);
      if (!test.known)
        return UNKNOWN_IN_BROWSER_BUILD;
      return browserBuildValue(test.value ? expr.consequent : expr.alternate, constants);
    }
    case "LogicalExpression": {
      const left = browserBuildValue(expr.left, constants);
      if (!left.known)
        return UNKNOWN_IN_BROWSER_BUILD;
      if (expr.operator === "&&")
        return left.value ? browserBuildValue(expr.right, constants) : left;
      if (expr.operator === "||")
        return left.value ? left : browserBuildValue(expr.right, constants);
      return UNKNOWN_IN_BROWSER_BUILD;
    }
    default:
      return UNKNOWN_IN_BROWSER_BUILD;
  }
}
function memberPath(node) {
  if (node.type === "Identifier" && typeof node.name === "string")
    return node.name;
  if (node.type !== "MemberExpression")
    return null;
  const object = memberPath(node.object);
  const property = node.property;
  if (!object || !property)
    return null;
  if (!node.computed && property.type === "Identifier" && typeof property.name === "string") {
    return `${object}.${property.name}`;
  }
  if (node.computed && property.type === "Literal" && typeof property.value === "string") {
    return `${object}.${property.value}`;
  }
  return null;
}
var BROWSER_BUILD_GLOBALS = ["window", "process"];
var EXPRESSION_WRAPPERS = /* @__PURE__ */ new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression"
]);
var READ_PARENTS = /* @__PURE__ */ new Set([
  "MemberExpression",
  "UnaryExpression",
  "CallExpression",
  "NewExpression",
  "BinaryExpression",
  "LogicalExpression",
  "ConditionalExpression",
  "SequenceExpression",
  "ArrayExpression",
  "SpreadElement",
  "TemplateLiteral",
  "TaggedTemplateExpression",
  "AwaitExpression",
  "YieldExpression",
  "ReturnStatement",
  "ThrowStatement",
  "ExpressionStatement",
  "IfStatement",
  "SwitchStatement",
  "SwitchCase",
  "WhileStatement",
  "DoWhileStatement",
  "ForStatement",
  "ChainExpression",
  "ImportExpression",
  "JSXExpressionContainer",
  "JSXSpreadAttribute",
  "ExportDefaultDeclaration",
  "ExportSpecifier",
  "Decorator",
  "TSExportAssignment",
  "TSEnumMember",
  "TSQualifiedName",
  "TSTypeQuery",
  "LabeledStatement",
  "BreakStatement",
  "ContinueStatement",
  "MethodDefinition",
  "PropertyDefinition",
  "AccessorProperty",
  "TSAbstractMethodDefinition",
  "TSAbstractPropertyDefinition",
  "TSAbstractAccessorProperty"
]);
var READ_KEYS = {
  AssignmentExpression: "right",
  AssignmentPattern: "right",
  VariableDeclarator: "init",
  ForInStatement: "right",
  ForOfStatement: "right",
  ArrowFunctionExpression: "body",
  ClassDeclaration: "superClass",
  ClassExpression: "superClass",
  ImportSpecifier: "imported",
  ExportAllDeclaration: "exported"
};
function nodeType(entry) {
  return typeof entry?.node.type === "string" ? entry.node.type : "";
}
function isPlainRead(entry) {
  if (entry.inType)
    return true;
  let at = entry;
  while (at.parent && EXPRESSION_WRAPPERS.has(nodeType(at.parent)) && at.key === "expression") {
    at = at.parent;
  }
  const parent = at.parent;
  if (!parent)
    return false;
  const type = nodeType(parent);
  if (type === "Property") {
    return nodeType(parent.parent) === "ObjectExpression" || at.key === "key" && parent.node.shorthand !== true;
  }
  if (READ_PARENTS.has(type))
    return true;
  return READ_KEYS[type] === at.key;
}
function assignsProcessEnv(target) {
  let node = target;
  while (node && EXPRESSION_WRAPPERS.has(String(node.type))) {
    node = node.expression;
  }
  if (!node || node.type !== "MemberExpression")
    return false;
  const pathText = memberPath(node);
  if (pathText === "process.env" || pathText?.startsWith("process.env."))
    return true;
  return assignsProcessEnv(node.object);
}
function rebindsBrowserGlobals(program) {
  const found = /* @__PURE__ */ new Set();
  const stack = [
    { node: program, parent: null, key: "", inType: false }
  ];
  while (stack.length > 0 && found.size < BROWSER_BUILD_GLOBALS.length) {
    const entry = stack.pop();
    if (!entry)
      continue;
    const record = entry.node;
    const type = typeof record.type === "string" ? record.type : "";
    if (type === "Identifier" && typeof record.name === "string") {
      const name = record.name;
      if ((name === "window" || name === "process") && !isPlainRead(entry))
        found.add(name);
    }
    if (type === "AssignmentExpression" && assignsProcessEnv(record.left) || type === "UpdateExpression" && assignsProcessEnv(record.argument)) {
      found.add("process");
    }
    const childInType = entry.inType || type === "TSInterfaceDeclaration" || type === "TSTypeAliasDeclaration";
    for (const key of Object.keys(record)) {
      if (key === "type" || key === "start" || key === "end" || key === "loc")
        continue;
      const value = record[key];
      const inType = childInType || TYPE_POSITION_KEYS.has(key);
      const children = Array.isArray(value) ? value : [value];
      for (const child of children) {
        if (child && typeof child === "object" && !Array.isArray(child)) {
          stack.push({ node: child, parent: entry, key, inType });
        }
      }
    }
  }
  return found;
}
var OWN_SCOPE_NODES = /* @__PURE__ */ new Set(["FunctionExpression", "ArrowFunctionExpression"]);
function functionsDeclaredInBranch(branch) {
  const found = [];
  const stack = [branch];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object")
      continue;
    if (Array.isArray(current)) {
      stack.push(...current);
      continue;
    }
    const record = current;
    const type = String(record.type);
    if (type === "FunctionDeclaration") {
      if (typeof record.start === "number" && typeof record.end === "number") {
        found.push([record.start, record.end]);
      }
      continue;
    }
    if (OWN_SCOPE_NODES.has(type))
      continue;
    if (type === "ClassDeclaration" || type === "ClassExpression") {
      const members = record.body?.body ?? [];
      for (const member of members) {
        if (member?.type === "StaticBlock")
          stack.push(member);
      }
      continue;
    }
    for (const key of Object.keys(record)) {
      if (key === "type" || key === "start" || key === "end" || key === "loc")
        continue;
      stack.push(record[key]);
    }
  }
  return found.sort((a, b) => a[0] - b[0]);
}
function rangesDroppedFromBrowserBuild(program, constants) {
  const rebound = rebindsBrowserGlobals(program);
  const fileConstants = {
    typeofWindow: constants.typeofWindow && !rebound.has("window"),
    nextRuntime: constants.nextRuntime && !rebound.has("process")
  };
  if (!fileConstants.typeofWindow && !fileConstants.nextRuntime)
    return [];
  const ranges = [];
  const addRange = (branch) => {
    const span = branch;
    if (!span || typeof span.start !== "number" || typeof span.end !== "number")
      return;
    let from = span.start;
    for (const [start, end] of functionsDeclaredInBranch(branch)) {
      if (start > from)
        ranges.push([from, start]);
      from = Math.max(from, end);
    }
    if (span.end > from)
      ranges.push([from, span.end]);
  };
  const addDeadBranch = (node) => {
    const test = browserBuildValue(node.test, fileConstants);
    if (!test.known)
      return;
    addRange(test.value ? node.alternate : node.consequent);
  };
  walkAst(program, {
    IfStatement: addDeadBranch,
    ConditionalExpression: addDeadBranch
  });
  return ranges;
}
var TYPE_SCRIPT_FILE_RE = /\.(?:ts|tsx|mts|cts)$/i;
var TYPE_POSITION_KEYS = /* @__PURE__ */ new Set([
  "typeAnnotation",
  "returnType",
  "typeParameters",
  "typeArguments",
  "superTypeArguments",
  "superTypeParameters",
  "implements"
]);
var TYPE_DECLARATION_NODES = /* @__PURE__ */ new Set([
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
  "TSDeclareFunction"
]);
var NON_REFERENCE_KEYS = {
  MemberExpression: /* @__PURE__ */ new Set(["property"]),
  Property: /* @__PURE__ */ new Set(["key"]),
  PropertyDefinition: /* @__PURE__ */ new Set(["key"]),
  MethodDefinition: /* @__PURE__ */ new Set(["key"]),
  AccessorProperty: /* @__PURE__ */ new Set(["key"]),
  TSAbstractPropertyDefinition: /* @__PURE__ */ new Set(["key"]),
  TSAbstractMethodDefinition: /* @__PURE__ */ new Set(["key"]),
  TSAbstractAccessorProperty: /* @__PURE__ */ new Set(["key"]),
  ExportSpecifier: /* @__PURE__ */ new Set(["exported"]),
  LabeledStatement: /* @__PURE__ */ new Set(["label"]),
  BreakStatement: /* @__PURE__ */ new Set(["label"]),
  ContinueStatement: /* @__PURE__ */ new Set(["label"]),
  MetaProperty: /* @__PURE__ */ new Set(["meta", "property"]),
  JSXAttribute: /* @__PURE__ */ new Set(["name"]),
  JSXMemberExpression: /* @__PURE__ */ new Set(["property"])
};
function collectIdentifierUsage(program) {
  const usage = { value: /* @__PURE__ */ new Set(), type: /* @__PURE__ */ new Set(), hasJsx: false };
  const stack = [{ node: program, inType: false }];
  while (stack.length > 0) {
    const entry = stack.pop();
    if (!entry)
      continue;
    const { node, inType } = entry;
    if (!node || typeof node !== "object")
      continue;
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i -= 1) {
        stack.push({ node: node[i], inType });
      }
      continue;
    }
    const record = node;
    const nodeType2 = typeof record.type === "string" ? record.type : "";
    if (nodeType2 === "Decorator")
      return null;
    if (nodeType2 === "JSXElement" || nodeType2 === "JSXFragment")
      usage.hasJsx = true;
    if (nodeType2 === "ImportDeclaration" || nodeType2 === "ExportAllDeclaration")
      continue;
    if (nodeType2 === "ExportNamedDeclaration" && record.source)
      continue;
    let childInType = inType;
    if (TYPE_DECLARATION_NODES.has(nodeType2) || record.declare === true || record.exportKind === "type" || record.importKind === "type") {
      childInType = true;
    }
    if (nodeType2 === "Identifier" || nodeType2 === "JSXIdentifier") {
      const name = record.name;
      if (typeof name === "string") {
        (childInType ? usage.type : usage.value).add(name);
      }
    }
    const skipKeys = NON_REFERENCE_KEYS[nodeType2];
    const isComputed = record.computed === true;
    const keys = Object.keys(record);
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      const key = keys[i];
      if (!key || key === "type" || key === "start" || key === "end" || key === "loc")
        continue;
      if (skipKeys?.has(key) && !(isComputed && (key === "property" || key === "key")))
        continue;
      const val = record[key];
      if (val && typeof val === "object") {
        stack.push({ node: val, inType: childInType || TYPE_POSITION_KEYS.has(key) });
      }
    }
  }
  return usage;
}
function extractForeignKeyCallsFromThirdArg(expr, lineStarts, refs) {
  walkAst(expr, {
    CallExpression(call) {
      const isFkCall = call.callee.type === "Identifier" && call.callee.name === "foreignKey" || call.callee.type === "MemberExpression" && !call.callee.computed && call.callee.property.type === "Identifier" && call.callee.property.name === "foreignKey";
      if (!isFkCall)
        return;
      const arg0 = call.arguments[0];
      if (!arg0 || arg0.type !== "ObjectExpression")
        return;
      let localCol = "fk";
      const targetVars = [];
      for (const prop of arg0.properties) {
        if (prop.type !== "Property" || prop.key.type !== "Identifier")
          continue;
        if (prop.key.name === "columns" && prop.value.type === "ArrayExpression") {
          const el = prop.value.elements[0];
          if (el && el.type === "MemberExpression" && !el.computed && el.property.type === "Identifier") {
            localCol = el.property.name;
          }
        }
        if (prop.key.name === "foreignColumns" && prop.value.type === "ArrayExpression") {
          for (const el of prop.value.elements) {
            if (el && el.type === "MemberExpression" && !el.computed && el.object.type === "Identifier" && el.property.type === "Identifier") {
              targetVars.push({ varName: el.object.name, colName: el.property.name });
            }
          }
        }
      }
      for (const tv of targetVars) {
        refs.push({
          columnName: localCol,
          targetVarName: tv.varName,
          ...tv.colName ? { targetColumn: tv.colName } : {},
          line: offsetToLine(lineStarts, call.start)
        });
      }
    }
  });
}
function detectTopLevelDirective(program) {
  for (const stmt of program.body) {
    if (stmt.type !== "ExpressionStatement") {
      break;
    }
    const dir = typeof stmt.directive === "string" ? stmt.directive : stmt.expression.type === "Literal" && typeof stmt.expression.value === "string" ? stmt.expression.value : null;
    if (dir === "use client")
      return "use_client";
    if (dir === "use server")
      return "use_server";
    if (dir === null)
      break;
  }
  return void 0;
}
var DEFAULT_EMIT_OPTIONS = {
  keepsValueImports: false,
  jsxFactoryNames: ["React"]
};
var JSX_PRAGMA_RE = /@jsx(?:Frag)?\s+([A-Za-z_$][\w$]*)/g;
var JAVASCRIPT_FILE_RE = /\.[cm]?js$/i;
function extractModuleInfo(filePath, sourceText, emitOptions = DEFAULT_EMIT_OPTIONS, browserBuild = { typeofWindow: true, nextRuntime: true }, resolveDialect = tableDialect) {
  const lineStarts = buildLineStarts(sourceText);
  const loc = sourceText.length === 0 ? 0 : sourceText.endsWith("\n") ? lineStarts.length - 1 : lineStarts.length;
  const parsed = parseSync2(filePath, sourceText, {
    sourceType: "unambiguous",
    ...JAVASCRIPT_FILE_RE.test(filePath) ? { lang: "jsx" } : {}
  });
  const program = parsed.program;
  const mod = parsed.module;
  const bindings = new DatabaseBindings(program);
  const databaseExports = bindings.commonJSExports();
  const commonJSValue = bindings.commonJSValue();
  const parameterReceivers = /* @__PURE__ */ new Map();
  const exportedLocals = /* @__PURE__ */ new Map();
  for (const stmt of program.body) {
    if (stmt.type === "ExportDefaultDeclaration" && stmt.declaration.type !== "FunctionDeclaration" && stmt.declaration.type !== "ClassDeclaration" && stmt.declaration.type !== "TSInterfaceDeclaration") {
      const ref = bindings.trace(stmt.declaration);
      if (ref)
        databaseExports.set("default", ref);
    }
  }
  const directive = detectTopLevelDirective(program);
  const typeOnlyImportStarts = /* @__PURE__ */ new Set();
  for (const stmt of program.body) {
    if (stmt.type === "ImportDeclaration" && stmt.importKind === "type") {
      typeOnlyImportStarts.add(stmt.start);
    }
  }
  const identifierUsage = TYPE_SCRIPT_FILE_RE.test(filePath) && !emitOptions.keepsValueImports ? collectIdentifierUsage(program) : null;
  if (identifierUsage?.hasJsx) {
    for (const name of emitOptions.jsxFactoryNames)
      identifierUsage.value.add(name);
    for (const comment of parsed.comments) {
      for (const match of comment.value.matchAll(JSX_PRAGMA_RE)) {
        if (match[1])
          identifierUsage.value.add(match[1]);
      }
    }
  }
  const isUsedOnlyAsType = (localName) => identifierUsage?.type.has(localName) === true && !identifierUsage.value.has(localName);
  const imports = [];
  for (const imp of mod.staticImports) {
    const specifier = imp.moduleRequest.value;
    const line = offsetToLine(lineStarts, imp.start);
    const bindings2 = [];
    let isNamespace = false;
    let namespaceLocalName;
    for (const entry of imp.entries) {
      const kind = String(entry.importName.kind);
      if (kind === "NamespaceObject") {
        isNamespace = true;
        namespaceLocalName = entry.localName.value;
      } else if (kind === "Default") {
        bindings2.push({
          importedName: "default",
          localName: entry.localName.value,
          isType: entry.isType,
          ...!entry.isType && isUsedOnlyAsType(entry.localName.value) ? { usedOnlyAsType: true } : {}
        });
      } else if (kind === "Name" || kind === "Source") {
        bindings2.push({
          importedName: entry.importName.name ?? entry.localName.value,
          localName: entry.localName.value,
          isType: entry.isType,
          ...!entry.isType && isUsedOnlyAsType(entry.localName.value) ? { usedOnlyAsType: true } : {}
        });
      }
    }
    const declaredTypeOnly = typeOnlyImportStarts.has(imp.start);
    const isTypeOnly = declaredTypeOnly || imp.entries.length > 0 && imp.entries.every((e) => e.isType);
    const isSideEffect = !isTypeOnly && imp.entries.length === 0;
    imports.push({
      specifier,
      bindings: bindings2,
      isNamespace,
      ...namespaceLocalName ? { namespaceLocalName } : {},
      ...namespaceLocalName !== void 0 && isUsedOnlyAsType(namespaceLocalName) ? { namespaceUsedOnlyAsType: true } : {},
      isSideEffect,
      isTypeOnly,
      line
    });
  }
  const dynamicImports = [];
  const droppedRanges = mod.dynamicImports.length > 0 || sourceText.includes("require") ? rangesDroppedFromBrowserBuild(program, browserBuild) : [];
  const isDroppedFromBrowserBuild = (node) => droppedRanges.some(([start, end]) => node.start >= start && node.end <= end);
  for (const dyn of mod.dynamicImports) {
    const rawReq = sourceText.slice(dyn.moduleRequest.start, dyn.moduleRequest.end);
    const specifier = unquoteStaticLiteral(rawReq);
    if (specifier) {
      const dropped = isDroppedFromBrowserBuild(dyn);
      dynamicImports.push({
        specifier,
        line: offsetToLine(lineStarts, dyn.start),
        ...dropped ? { droppedFromBrowserBuild: true } : {}
      });
    }
  }
  const definedExportSet = /* @__PURE__ */ new Set();
  const allExportSet = /* @__PURE__ */ new Set();
  const httpMethodSet = /* @__PURE__ */ new Set();
  const reExports = [];
  const starExports = [];
  for (const exp of mod.staticExports) {
    for (const entry of exp.entries) {
      const line = offsetToLine(lineStarts, entry.start);
      const exportKind = String(entry.exportName.kind);
      const importKind = String(entry.importName.kind);
      if (entry.moduleRequest !== null) {
        const specifier = entry.moduleRequest.value;
        if (importKind === "AllButDefault") {
          starExports.push({ specifier, isType: entry.isType, line });
        } else if (importKind === "All") {
          const nsAlias = entry.exportName.name ?? void 0;
          if (nsAlias) {
            allExportSet.add(nsAlias);
          }
          starExports.push({
            specifier,
            ...nsAlias ? { namespaceAlias: nsAlias } : {},
            isType: entry.isType,
            line
          });
        } else {
          const exportedName = exportKind === "Default" ? "default" : entry.exportName.name ?? entry.importName.name ?? "";
          const importedName = importKind === "Name" ? entry.importName.name ?? exportedName : exportedName;
          if (exportedName) {
            allExportSet.add(exportedName);
            reExports.push({
              specifier,
              exportedName,
              importedName,
              isType: entry.isType,
              line
            });
            if (!entry.isType && HTTP_METHODS.has(exportedName)) {
              httpMethodSet.add(exportedName);
            }
          }
        }
      } else {
        const exportedName = exportKind === "Default" ? "default" : entry.exportName.name ?? entry.localName.name ?? "";
        if (exportedName) {
          if (!entry.isType)
            exportedLocals.set(exportedName, entry.localName.name ?? exportedName);
          definedExportSet.add(exportedName);
          allExportSet.add(exportedName);
          if (!entry.isType && HTTP_METHODS.has(exportedName)) {
            httpMethodSet.add(exportedName);
          }
        }
      }
    }
  }
  let hasLocalDeclarations = false;
  for (const stmt of program.body) {
    if (stmt.type === "ImportDeclaration" || stmt.type === "ExportAllDeclaration") {
      continue;
    }
    if (stmt.type === "ExportNamedDeclaration" && stmt.source !== null) {
      continue;
    }
    hasLocalDeclarations = true;
    break;
  }
  let hasJsx = false;
  let hasFunctionLevelUseServer = false;
  const fetchCalls = [];
  const envKeySet = /* @__PURE__ */ new Set();
  const prismaCalls = [];
  const rawDatabaseCalls = [];
  const recordRawQuery = (callee, start) => {
    if (callee.type !== "MemberExpression")
      return;
    const method = memberName(callee);
    const library = method && (prismaRawQueries.has(method) ? "prisma" : drizzleRawQueries.has(method) ? "drizzle" : void 0);
    if (!library)
      return;
    const client = bindings.trace(callee.object);
    if (client)
      rawDatabaseCalls.push({ client, library, start });
  };
  const tableArguments = [];
  const drizzleTables = [];
  const membersByObject = /* @__PURE__ */ new Map();
  const addMember = (objectName, member) => {
    const set = membersByObject.get(objectName) ?? /* @__PURE__ */ new Set();
    set.add(member);
    membersByObject.set(objectName, set);
  };
  const schemaFactoryRefs = [];
  walkAst(program, {
    JSXElement() {
      hasJsx = true;
    },
    JSXFragment() {
      hasJsx = true;
    },
    BlockStatement(block) {
      const first = block.body[0];
      if (first && first.type === "ExpressionStatement") {
        const dir = typeof first.directive === "string" ? first.directive : first.expression.type === "Literal" && typeof first.expression.value === "string" ? first.expression.value : null;
        if (dir === "use server") {
          hasFunctionLevelUseServer = true;
        }
      }
    },
    MemberExpression(node) {
      if (!node.computed && node.object.type === "Identifier" && node.property.type === "Identifier") {
        addMember(node.object.name, node.property.name);
      }
      if (node.object.type === "MemberExpression" && !node.object.computed && node.object.object.type === "Identifier" && node.object.object.name === "process" && node.object.property.type === "Identifier" && node.object.property.name === "env") {
        if (!node.computed && node.property.type === "Identifier") {
          envKeySet.add(node.property.name);
        } else if (node.computed && node.property.type === "Literal" && typeof node.property.value === "string" && node.property.value.length > 0) {
          envKeySet.add(node.property.value);
        }
      }
    },
    TaggedTemplateExpression(node) {
      recordRawQuery(node.tag, node.start);
    },
    CallExpression(call) {
      recordRawQuery(call.callee, call.start);
      const isFetchCall = call.callee.type === "Identifier" && call.callee.name === "fetch" || call.callee.type === "MemberExpression" && !call.callee.computed && call.callee.property.type === "Identifier" && call.callee.property.name === "fetch";
      if (isFetchCall) {
        const firstArg = call.arguments[0];
        if (firstArg && firstArg.type !== "SpreadElement") {
          const target = extractFetchTargetFromArg(firstArg);
          if (target) {
            fetchCalls.push({
              path: target.path,
              line: offsetToLine(lineStarts, call.start),
              ...target.host ? { host: target.host } : {}
            });
          }
        }
      }
      if (call.callee.type === "Identifier" && call.callee.name === "require") {
        const firstArg = call.arguments[0];
        if (firstArg && firstArg.type !== "SpreadElement") {
          const reqSpec = extractStringLiteral(unwrapExpression(firstArg));
          if (reqSpec) {
            imports.push({
              specifier: reqSpec,
              bindings: [],
              isNamespace: false,
              isSideEffect: true,
              isTypeOnly: false,
              line: offsetToLine(lineStarts, call.start),
              ...isDroppedFromBrowserBuild(call) ? { droppedFromBrowserBuild: true } : {}
            });
          }
        }
      }
      if (call.callee.type === "MemberExpression") {
        const operation = memberName(call.callee) ?? "";
        const inner = unwrapExpression(call.callee.object);
        if (inner.type === "MemberExpression") {
          const client = bindings.trace(inner.object);
          const unbound = client && "kind" in client && client.kind === "parameter" && !bindings.hasCallArgument(client.id);
          if (client && unbound)
            parameterReceivers.set(call.start, client);
          prismaCalls.push({
            start: call.start,
            ...client && !unbound ? { client } : {},
            modelDelegate: memberName(inner) ?? "",
            operation,
            line: offsetToLine(lineStarts, call.start)
          });
        } else {
          const delegate = bindings.trace(inner);
          if (delegate)
            prismaCalls.push({
              delegate,
              modelDelegate: "",
              operation,
              start: call.start,
              line: offsetToLine(lineStarts, call.start)
            });
        }
        const arg = call.arguments[0];
        if (arg && arg.type !== "SpreadElement" && takesDrizzleTable(operation)) {
          tableArguments.push({
            receiver: inner,
            argument: arg,
            operation,
            start: call.start,
            line: offsetToLine(lineStarts, call.start)
          });
        }
      }
    },
    VariableDeclarator(decl) {
      if (decl.id.type === "ObjectPattern" && decl.init) {
        const source = unwrapExpression(decl.init);
        if (source.type === "Identifier") {
          for (const prop of decl.id.properties) {
            if (prop.type === "Property" && !prop.computed && prop.key.type === "Identifier") {
              addMember(source.name, prop.key.name);
            }
          }
        }
      }
      if (decl.id.type !== "Identifier" || !decl.init) {
        return;
      }
      const varName = decl.id.name;
      const init = unwrapExpression(decl.init);
      if (init.type !== "CallExpression") {
        return;
      }
      const firstArg = init.arguments[0];
      if (!firstArg || firstArg.type === "SpreadElement") {
        return;
      }
      const tableName2 = extractStringLiteral(firstArg);
      if (!tableName2) {
        return;
      }
      const ref = bindings.trace(init.callee);
      if (!ref)
        return;
      schemaFactoryRefs.push(ref);
      const dialect = resolveDialect(ref);
      if (!dialect)
        return;
      bindings.tableValues.set(decl.init, {
        specifier: "",
        name: varName,
        steps: [],
        localTable: normalizeTableId(tableName2)
      });
      const references = [];
      const colsArg = init.arguments[1];
      if (colsArg && colsArg.type === "ObjectExpression") {
        for (const prop of colsArg.properties) {
          if (prop.type !== "Property")
            continue;
          const colName = prop.key.type === "Identifier" ? prop.key.name : prop.key.type === "Literal" && typeof prop.key.value === "string" ? prop.key.value : null;
          if (!colName)
            continue;
          extractReferencesFromExpression(prop.value, colName, lineStarts, references);
        }
      }
      const thirdArg = init.arguments[2];
      if (thirdArg && thirdArg.type !== "SpreadElement") {
        extractForeignKeyCallsFromThirdArg(thirdArg, lineStarts, references);
      }
      drizzleTables.push({
        varName,
        tableName: tableName2,
        dialect,
        exported: definedExportSet.has(varName),
        references,
        line: offsetToLine(lineStarts, decl.start)
      });
    }
  });
  for (const imp of imports) {
    for (const binding of imp.bindings) {
      const members = membersByObject.get(binding.localName);
      if (members && members.size > 0)
        binding.accessedMembers = [...members].sort();
    }
    const namespaceMembers = imp.namespaceLocalName && membersByObject.get(imp.namespaceLocalName);
    if (namespaceMembers && namespaceMembers.size > 0) {
      imp.namespaceAccessedMembers = [...namespaceMembers].sort();
    }
  }
  for (const [name, local] of exportedLocals) {
    const ref = bindings.exported(local);
    if (ref)
      databaseExports.set(name, ref);
  }
  const drizzleCalls = tableArguments.flatMap(({ receiver, argument, operation, line, start }) => {
    const client = bindings.trace(receiver);
    const table = bindings.trace(argument);
    return client || table ? [
      {
        ...client ? { receiver: client } : {},
        ...table ? { table } : {},
        operation,
        line,
        start
      }
    ] : [];
  });
  const appConfig = isLayoutFile(filePath) || isNextConfigFile(filePath) ? extractAppConfig(program, filePath) : void 0;
  return {
    filePath,
    loc,
    ...directive ? { directive } : {},
    hasFunctionLevelUseServer,
    hasJsx,
    hasLocalDeclarations,
    definedExports: [...definedExportSet].sort(),
    allExportedSymbols: [...allExportSet].sort(),
    httpMethods: [...httpMethodSet].sort(),
    imports,
    dynamicImports,
    reExports,
    starExports,
    fetchCalls,
    envKeys: [...envKeySet].sort(),
    prismaCalls,
    rawDatabaseCalls,
    databaseExports,
    ...commonJSValue ? { commonJSValue } : {},
    databaseArguments: bindings.arguments(),
    importedDatabaseCalls: bindings.importedInvocations(),
    parameterReceivers,
    drizzleCalls,
    drizzleTables,
    schemaFactoryRefs,
    ...appConfig && appConfig.hosts.length > 0 ? { originHosts: appConfig.hosts } : {},
    ...appConfig?.basePath ? { configuredBasePath: appConfig.basePath } : {},
    ...isNextConfigFile(filePath) ? { hasNextConfig: true } : {},
    ...parsed.errors.length > 0 ? { parseErrors: parsed.errors.length } : {}
  };
}

// ../packages/analyzer/dist/possible-leak.js
import path3 from "node:path";

// ../packages/analyzer/dist/sdk-registry.js
var EXTERNAL_SDK_REGISTRY = [
  // Payments & Billing
  {
    id: "sdk:stripe",
    label: "Stripe",
    category: "payments",
    packages: ["stripe", "@stripe/stripe-js", "@stripe/react-stripe-js"]
  },
  {
    id: "sdk:lemonsqueezy",
    label: "Lemon Squeezy",
    category: "payments",
    packages: ["@lemonsqueezy/lemonsqueezy.js"]
  },
  {
    id: "sdk:paddle",
    label: "Paddle",
    category: "payments",
    packages: ["@paddle/paddle-node-sdk", "@paddle/paddle-js"]
  },
  {
    id: "sdk:polar",
    label: "Polar",
    category: "payments",
    packages: ["@polar-sh/sdk", "@polar-sh/nextjs"]
  },
  // Auth & Identity
  {
    id: "sdk:clerk",
    label: "Clerk",
    category: "auth",
    packages: ["@clerk/nextjs", "@clerk/backend", "@clerk/react", "@clerk/clerk-sdk-node"],
    prefixes: ["@clerk/"]
  },
  {
    id: "sdk:auth0",
    label: "Auth0",
    category: "auth",
    packages: ["auth0", "@auth0/nextjs-auth0", "@auth0/auth0-react"],
    prefixes: ["@auth0/"]
  },
  {
    id: "sdk:better-auth",
    label: "Better Auth",
    category: "auth",
    packages: ["better-auth"],
    prefixes: ["@better-auth/"]
  },
  {
    id: "sdk:next-auth",
    label: "Auth.js / NextAuth",
    category: "auth",
    packages: ["next-auth", "@auth/core"],
    prefixes: ["@auth/"]
  },
  {
    id: "sdk:workos",
    label: "WorkOS",
    category: "auth",
    packages: ["@workos-inc/node", "@workos-inc/authkit-nextjs"],
    prefixes: ["@workos-inc/"]
  },
  {
    id: "sdk:stytch",
    label: "Stytch",
    category: "auth",
    packages: ["stytch", "@stytch/nextjs"],
    prefixes: ["@stytch/"]
  },
  // AI & LLM
  {
    id: "sdk:openai",
    label: "OpenAI",
    category: "ai",
    packages: ["openai", "@ai-sdk/openai"]
  },
  {
    id: "sdk:anthropic",
    label: "Anthropic",
    category: "ai",
    packages: ["@anthropic-ai/sdk", "@ai-sdk/anthropic"]
  },
  {
    id: "sdk:google-genai",
    label: "Google GenAI",
    category: "ai",
    packages: ["@google/genai", "@google/generative-ai", "@ai-sdk/google"]
  },
  {
    id: "sdk:vercel-ai",
    label: "Vercel AI SDK",
    category: "ai",
    packages: ["ai"],
    prefixes: ["@ai-sdk/"]
  },
  {
    id: "sdk:langchain",
    label: "LangChain",
    category: "ai",
    packages: ["langchain"],
    prefixes: ["@langchain/"]
  },
  {
    id: "sdk:mastra",
    label: "Mastra",
    category: "ai",
    packages: ["@mastra/core"],
    prefixes: ["@mastra/"]
  },
  {
    id: "sdk:replicate",
    label: "Replicate",
    category: "ai",
    packages: ["replicate"]
  },
  {
    id: "sdk:groq",
    label: "Groq",
    category: "ai",
    packages: ["groq-sdk", "@ai-sdk/groq"]
  },
  {
    id: "sdk:cohere",
    label: "Cohere",
    category: "ai",
    packages: ["cohere-ai", "@ai-sdk/cohere"]
  },
  {
    id: "sdk:mistral",
    label: "Mistral AI",
    category: "ai",
    packages: ["@mistralai/mistralai", "@ai-sdk/mistral"]
  },
  {
    id: "sdk:ollama",
    label: "Ollama",
    category: "ai",
    packages: ["ollama", "ollama-ai-provider"]
  },
  {
    id: "sdk:together-ai",
    label: "Together AI",
    category: "ai",
    packages: ["together-ai", "@ai-sdk/togetherai"]
  },
  {
    id: "sdk:openrouter",
    label: "OpenRouter",
    category: "ai",
    packages: ["@openrouter/sdk", "@openrouter/ai-sdk-provider"]
  },
  {
    id: "sdk:aws-bedrock",
    label: "AWS Bedrock",
    category: "ai",
    packages: [
      "@aws-sdk/client-bedrock-runtime",
      "@aws-sdk/client-bedrock",
      "@ai-sdk/amazon-bedrock"
    ]
  },
  {
    id: "sdk:pinecone",
    label: "Pinecone",
    category: "ai",
    packages: ["@pinecone-database/pinecone"]
  },
  {
    id: "sdk:qdrant",
    label: "Qdrant",
    category: "ai",
    packages: ["@qdrant/js-client-rest"]
  },
  // Databases & ORMs
  {
    id: "sdk:supabase",
    label: "Supabase",
    category: "database",
    packages: ["@supabase/supabase-js", "@supabase/ssr"],
    prefixes: ["@supabase/"]
  },
  {
    id: "sdk:prisma",
    label: "Prisma",
    category: "database",
    packages: ["@prisma/client", "@prisma/extension-accelerate"],
    prefixes: ["@prisma/adapter-"]
  },
  {
    id: "sdk:drizzle",
    label: "Drizzle ORM",
    category: "database",
    packages: ["drizzle-orm"]
  },
  {
    id: "sdk:neon",
    label: "Neon",
    category: "database",
    packages: ["@neondatabase/serverless"]
  },
  {
    id: "sdk:planetscale",
    label: "PlanetScale",
    category: "database",
    packages: ["@planetscale/database"]
  },
  {
    id: "sdk:turso",
    label: "Turso / LibSQL",
    category: "database",
    packages: ["@libsql/client"]
  },
  {
    id: "sdk:postgres",
    label: "PostgreSQL",
    category: "database",
    packages: ["pg", "postgres", "@vercel/postgres"]
  },
  {
    id: "sdk:mysql",
    label: "MySQL",
    category: "database",
    packages: ["mysql2"]
  },
  {
    id: "sdk:mongodb",
    label: "MongoDB",
    category: "database",
    packages: ["mongodb", "mongoose"]
  },
  {
    id: "sdk:kysely",
    label: "Kysely",
    category: "database",
    packages: ["kysely"]
  },
  {
    id: "sdk:typeorm",
    label: "TypeORM",
    category: "database",
    packages: ["typeorm"]
  },
  {
    id: "sdk:knex",
    label: "Knex",
    category: "database",
    packages: ["knex"]
  },
  {
    id: "sdk:sqlite",
    label: "SQLite",
    category: "database",
    packages: ["better-sqlite3", "sqlite3", "sqlite"]
  },
  {
    id: "sdk:sequelize",
    label: "Sequelize",
    category: "database",
    packages: ["sequelize"]
  },
  {
    id: "sdk:mssql",
    label: "SQL Server",
    category: "database",
    packages: ["mssql", "tedious"]
  },
  {
    id: "sdk:oracle",
    label: "Oracle Database",
    category: "database",
    packages: ["oracledb"]
  },
  {
    id: "sdk:clickhouse",
    label: "ClickHouse",
    category: "database",
    packages: ["@clickhouse/client"]
  },
  {
    id: "sdk:convex",
    label: "Convex",
    category: "database",
    packages: ["convex"]
  },
  {
    id: "sdk:firebase",
    label: "Firebase",
    category: "database",
    packages: ["firebase"],
    prefixes: ["@firebase/"]
  },
  {
    id: "sdk:firebase-admin",
    label: "Firebase Admin",
    category: "database",
    packages: ["firebase-admin"]
  },
  // Caching, Queues & Workflows
  {
    id: "sdk:upstash-redis",
    label: "Upstash Redis",
    category: "cache",
    packages: ["@upstash/redis", "@upstash/ratelimit"]
  },
  {
    id: "sdk:upstash-qstash",
    label: "Upstash QStash",
    category: "queue",
    packages: ["@upstash/qstash"]
  },
  {
    id: "sdk:redis",
    label: "Redis",
    category: "cache",
    packages: ["redis", "ioredis", "@vercel/kv"]
  },
  {
    id: "sdk:bullmq",
    label: "BullMQ",
    category: "queue",
    packages: ["bullmq"]
  },
  {
    id: "sdk:kafka",
    label: "Kafka",
    category: "queue",
    packages: ["kafkajs"]
  },
  {
    id: "sdk:amqp",
    label: "RabbitMQ (AMQP)",
    category: "queue",
    packages: ["amqplib"]
  },
  {
    id: "sdk:inngest",
    label: "Inngest",
    category: "workflow",
    packages: ["inngest"]
  },
  {
    id: "sdk:trigger-dev",
    label: "Trigger.dev",
    category: "workflow",
    packages: ["@trigger.dev/sdk"],
    prefixes: ["@trigger.dev/"]
  },
  {
    id: "sdk:temporal",
    label: "Temporal",
    category: "workflow",
    packages: ["@temporalio/client", "@temporalio/worker", "@temporalio/workflow"],
    prefixes: ["@temporalio/"]
  },
  {
    id: "sdk:vercel-workflow",
    label: "Vercel Workflow",
    category: "workflow",
    packages: ["workflow", "@vercel/queue"]
  },
  // Email & Messaging
  {
    id: "sdk:resend",
    label: "Resend",
    category: "messaging",
    packages: ["resend"]
  },
  {
    id: "sdk:sendgrid",
    label: "SendGrid",
    category: "messaging",
    packages: ["@sendgrid/mail"]
  },
  {
    id: "sdk:postmark",
    label: "Postmark",
    category: "messaging",
    packages: ["postmark"]
  },
  {
    id: "sdk:nodemailer",
    label: "Nodemailer",
    category: "messaging",
    packages: ["nodemailer"]
  },
  {
    id: "sdk:twilio",
    label: "Twilio",
    category: "messaging",
    packages: ["twilio"]
  },
  {
    id: "sdk:slack",
    label: "Slack",
    category: "messaging",
    packages: ["@slack/web-api", "@slack/bolt"],
    prefixes: ["@slack/"]
  },
  {
    id: "sdk:discord",
    label: "Discord",
    category: "messaging",
    packages: ["discord.js"]
  },
  {
    id: "sdk:pusher",
    label: "Pusher",
    category: "realtime",
    packages: ["pusher", "pusher-js"]
  },
  {
    id: "sdk:ably",
    label: "Ably",
    category: "realtime",
    packages: ["ably"]
  },
  {
    id: "sdk:liveblocks",
    label: "Liveblocks",
    category: "realtime",
    packages: ["@liveblocks/client", "@liveblocks/node", "@liveblocks/react"],
    prefixes: ["@liveblocks/"]
  },
  // Observability & Analytics
  {
    id: "sdk:sentry",
    label: "Sentry",
    category: "observability",
    packages: ["@sentry/nextjs", "@sentry/node", "@sentry/react", "@sentry/core"],
    prefixes: ["@sentry/"]
  },
  {
    id: "sdk:posthog",
    label: "PostHog",
    category: "analytics",
    packages: ["posthog-js", "posthog-node"]
  },
  {
    id: "sdk:mixpanel",
    label: "Mixpanel",
    category: "analytics",
    packages: ["mixpanel", "mixpanel-browser"]
  },
  {
    id: "sdk:segment",
    label: "Segment",
    category: "analytics",
    packages: ["@segment/analytics-node", "@segment/analytics-next"]
  },
  {
    id: "sdk:datadog",
    label: "Datadog",
    category: "observability",
    packages: ["dd-trace"],
    prefixes: ["@datadog/"]
  },
  {
    id: "sdk:opentelemetry",
    label: "OpenTelemetry",
    category: "observability",
    packages: ["@vercel/otel"],
    prefixes: ["@opentelemetry/"]
  },
  {
    id: "sdk:launchdarkly",
    label: "LaunchDarkly",
    category: "feature_flags",
    packages: ["@launchdarkly/node-server-sdk", "launchdarkly-js-client-sdk"],
    prefixes: ["@launchdarkly/"]
  },
  {
    id: "sdk:statsig",
    label: "Statsig",
    category: "feature_flags",
    packages: ["statsig-node", "statsig-js", "@statsig/js-client"],
    prefixes: ["@statsig/"]
  },
  // Cloud Providers, Storage & Media
  {
    id: "sdk:aws",
    label: "AWS SDK",
    category: "cloud",
    packages: ["aws-sdk"],
    prefixes: ["@aws-sdk/"]
  },
  {
    id: "sdk:google-cloud",
    label: "Google Cloud",
    category: "cloud",
    packages: [],
    prefixes: ["@google-cloud/"]
  },
  {
    id: "sdk:azure",
    label: "Azure SDK",
    category: "cloud",
    packages: [],
    prefixes: ["@azure/"]
  },
  {
    id: "sdk:cloudflare",
    label: "Cloudflare",
    category: "cloud",
    packages: ["cloudflare"],
    prefixes: ["@cloudflare/"]
  },
  {
    id: "sdk:vercel-blob",
    label: "Vercel Blob",
    category: "storage",
    packages: ["@vercel/blob"]
  },
  {
    id: "sdk:cloudinary",
    label: "Cloudinary",
    category: "media",
    packages: ["cloudinary"]
  },
  {
    id: "sdk:uploadthing",
    label: "UploadThing",
    category: "storage",
    packages: ["uploadthing"],
    prefixes: ["@uploadthing/"]
  },
  // Search, CMS & Dev Platforms
  {
    id: "sdk:algolia",
    label: "Algolia",
    category: "search",
    packages: ["algoliasearch"],
    prefixes: ["@algolia/"]
  },
  {
    id: "sdk:meilisearch",
    label: "Meilisearch",
    category: "search",
    packages: ["meilisearch"]
  },
  {
    id: "sdk:elasticsearch",
    label: "Elasticsearch",
    category: "search",
    packages: ["@elastic/elasticsearch"]
  },
  {
    id: "sdk:sanity",
    label: "Sanity",
    category: "cms",
    packages: ["@sanity/client", "next-sanity"]
  },
  {
    id: "sdk:contentful",
    label: "Contentful",
    category: "cms",
    packages: ["contentful"]
  },
  {
    id: "sdk:github",
    label: "GitHub / Octokit",
    category: "devtools",
    packages: ["octokit"],
    prefixes: ["@octokit/"]
  },
  {
    id: "sdk:linear",
    label: "Linear",
    category: "devtools",
    packages: ["@linear/sdk"]
  }
];
var EXACT_PACKAGE_MAP = /* @__PURE__ */ new Map();
var PREFIX_RULES = [];
for (const def of EXTERNAL_SDK_REGISTRY) {
  for (const pkg of def.packages) {
    EXACT_PACKAGE_MAP.set(pkg, def);
  }
  if (def.prefixes) {
    for (const prefix of def.prefixes) {
      PREFIX_RULES.push({ prefix, def });
    }
  }
}
function isPackageNamePart(part) {
  return !!part && !part.startsWith(".") && !part.startsWith("_") && /^[a-zA-Z0-9._~-]+$/.test(part);
}
function isOutsidePackageSpecifier(specifier) {
  if (specifier.startsWith("$") || specifier.startsWith("~") || specifier.startsWith("@/")) {
    return false;
  }
  const name = extractPackageName(specifier);
  if (!name)
    return false;
  if (name.startsWith("@")) {
    const slash = name.indexOf("/");
    return isPackageNamePart(name.slice(1, slash)) && isPackageNamePart(name.slice(slash + 1));
  }
  return isPackageNamePart(name);
}
function extractPackageName(specifier) {
  if (!specifier || specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("#") || specifier.startsWith("node:") || specifier.startsWith("http://") || specifier.startsWith("https://")) {
    return null;
  }
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    if (parts.length < 2 || !parts[0] || !parts[1]) {
      return null;
    }
    return `${parts[0]}/${parts[1]}`;
  }
  const slashIdx = specifier.indexOf("/");
  return slashIdx === -1 ? specifier : specifier.slice(0, slashIdx);
}
function matchExternalSdk(specifier) {
  const pkgName = extractPackageName(specifier);
  if (!pkgName) {
    return null;
  }
  const exact = EXACT_PACKAGE_MAP.get(pkgName);
  if (exact) {
    return exact;
  }
  for (const rule of PREFIX_RULES) {
    if (pkgName.startsWith(rule.prefix)) {
      return rule.def;
    }
  }
  return null;
}

// ../packages/analyzer/dist/possible-leak.js
var NotShown = class extends Error {
};
function notShown() {
  throw new NotShown();
}
var KNOWN_GLOBALS = /* @__PURE__ */ new Set([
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
  "undefined"
]);
var RUNTIME_GLOBALS = /* @__PURE__ */ new Set([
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
  "window"
]);
var OBJECT_METHODS_AT_LOAD = /* @__PURE__ */ new Set([
  "assign",
  "entries",
  "keys",
  "values"
]);
var ARRAY_METHODS_AT_LOAD = /* @__PURE__ */ new Set(["filter", "map", "reduce"]);
var SCHEMA_PACKAGE = "zod";
var TYPE_KEYS = /* @__PURE__ */ new Set([
  "typeAnnotation",
  "returnType",
  "typeParameters",
  "typeArguments",
  "superTypeArguments",
  "superTypeParameters",
  "implements"
]);
var TYPE_ONLY_NODES = /* @__PURE__ */ new Set([
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
  "TSDeclareFunction",
  "TSIndexSignature"
]);
var TS_WRAPPERS = /* @__PURE__ */ new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  "ChainExpression"
]);
function unwrap(node) {
  let current = node;
  while (current && TS_WRAPPERS.has(current.type ?? "")) {
    current = current.expression;
  }
  return current;
}
function nameOf(node) {
  const n = node;
  if (n?.type === "Identifier")
    return n.name;
  if (n?.type === "Literal" && typeof n.value === "string")
    return n.value;
  return void 0;
}
function isTypeOnlyNode(node) {
  return TYPE_ONLY_NODES.has(node.type ?? "") || node.declare === true;
}
function patternNames(pattern, names) {
  const node = pattern;
  if (!node)
    return;
  switch (node.type) {
    case "Identifier":
      names.push(node.name);
      return;
    case "ObjectPattern":
      for (const prop of node.properties ?? []) {
        patternNames(prop.type === "RestElement" ? prop.argument : prop.value, names);
      }
      return;
    case "ArrayPattern":
      for (const element of node.elements ?? [])
        patternNames(element, names);
      return;
    case "RestElement":
      patternNames(node.argument, names);
      return;
    case "AssignmentPattern":
      patternNames(node.left, names);
      return;
    case "TSParameterProperty":
      patternNames(node.parameter, names);
      return;
  }
}
function varNames(node, names) {
  const n = node;
  if (!n || typeof n !== "object")
    return;
  if (Array.isArray(n)) {
    for (const child of n)
      varNames(child, names);
    return;
  }
  const type = n.type ?? "";
  if (type === "FunctionDeclaration" || type === "FunctionExpression" || type === "ArrowFunctionExpression" || type === "ClassDeclaration" || type === "ClassExpression")
    return;
  if (type === "VariableDeclaration" && n.kind === "var") {
    for (const d of n.declarations ?? [])
      patternNames(d.id, names);
  }
  for (const key of Object.keys(n)) {
    if (key === "type" || TYPE_KEYS.has(key))
      continue;
    const value = n[key];
    if (value && typeof value === "object")
      varNames(value, names);
  }
}
function lexicalNames(statements, names) {
  for (const statement of statements ?? []) {
    const s = statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration" ? statement.declaration : statement;
    if (!s || isTypeOnlyNode(s))
      continue;
    if (s.type === "VariableDeclaration" && s.kind !== "var") {
      for (const d of s.declarations ?? [])
        patternNames(d.id, names);
    } else if ((s.type === "ClassDeclaration" || s.type === "FunctionDeclaration" || s.type === "TSEnumDeclaration" || s.type === "TSModuleDeclaration") && nameOf(s.id)) {
      names.push(nameOf(s.id));
    }
  }
}
var Scope = class {
  parent;
  names;
  constructor(names, parent) {
    this.parent = parent;
    this.names = new Set(names);
  }
  /** "local" when an inner scope declares the name, "top" for the file's own scope, "free" otherwise. */
  find(name) {
    let scope = this;
    while (scope) {
      if (scope.names.has(name))
        return scope.parent ? "local" : "top";
      scope = scope.parent;
    }
    return "free";
  }
};
function collectReads(root, scope, reads) {
  const visit = (node, current) => {
    if (!node || typeof node !== "object")
      return;
    if (Array.isArray(node)) {
      for (const child of node)
        visit(child, current);
      return;
    }
    const n = node;
    const type = n.type ?? "";
    if (isTypeOnlyNode(n))
      return;
    switch (type) {
      case "ImportExpression":
      case "MetaProperty":
      case "WithStatement":
        notShown();
        break;
      case "Identifier": {
        const name = n.name;
        const found = current.find(name);
        if (found === "top")
          reads.top.add(name);
        else if (found === "free")
          reads.free.add(name);
        return;
      }
      case "TSAsExpression":
      case "TSSatisfiesExpression":
      case "TSTypeAssertion":
      case "TSNonNullExpression":
      case "TSInstantiationExpression":
        visit(n.expression, current);
        return;
      case "MemberExpression":
        visit(n.object, current);
        if (n.computed === true)
          visit(n.property, current);
        return;
      case "Property":
      case "PropertyDefinition":
      case "MethodDefinition":
      case "AccessorProperty":
      case "TSAbstractPropertyDefinition":
      case "TSAbstractMethodDefinition":
      case "TSAbstractAccessorProperty":
        if (n.computed === true)
          visit(n.key, current);
        visit(n.decorators, current);
        visit(n.value, current);
        return;
      case "LabeledStatement":
        visit(n.body, current);
        return;
      case "BreakStatement":
      case "ContinueStatement":
        return;
      case "VariableDeclarator":
        visitPattern(n.id, current);
        visit(n.init, current);
        return;
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        const names = [];
        if (type === "FunctionExpression" && nameOf(n.id))
          names.push(nameOf(n.id));
        if (type !== "ArrowFunctionExpression")
          names.push("arguments");
        for (const param of n.params ?? [])
          patternNames(param, names);
        const body = n.body;
        if (body?.type === "BlockStatement") {
          varNames(body.body, names);
          lexicalNames(body.body, names);
        }
        const inner = new Scope(names, current);
        for (const param of n.params ?? [])
          visitPattern(param, inner);
        if (body?.type === "BlockStatement")
          visit(body.body, inner);
        else
          visit(body, inner);
        return;
      }
      case "ClassDeclaration":
      case "ClassExpression": {
        visit(n.decorators, current);
        visit(n.superClass, current);
        const inner = type === "ClassExpression" && nameOf(n.id) ? new Scope([nameOf(n.id)], current) : current;
        visit(n.body, inner);
        return;
      }
      case "BlockStatement":
      case "StaticBlock": {
        const names = [];
        lexicalNames(n.body, names);
        visit(n.body, new Scope(names, current));
        return;
      }
      case "SwitchStatement": {
        visit(n.discriminant, current);
        const names = [];
        for (const c of n.cases ?? [])
          lexicalNames(c.consequent, names);
        const inner = new Scope(names, current);
        for (const c of n.cases ?? []) {
          visit(c.test, inner);
          visit(c.consequent, inner);
        }
        return;
      }
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement": {
        const names = [];
        const head = type === "ForStatement" ? n.init : n.left;
        if (head?.type === "VariableDeclaration" && head.kind !== "var") {
          for (const d of head.declarations ?? [])
            patternNames(d.id, names);
        }
        const inner = new Scope(names, current);
        for (const key of ["init", "test", "update", "left", "right", "body"])
          visit(n[key], inner);
        return;
      }
      case "CatchClause": {
        const names = [];
        patternNames(n.param, names);
        const inner = new Scope(names, current);
        visitPattern(n.param, inner);
        visit(n.body, inner);
        return;
      }
      case "JSXIdentifier": {
        const name = n.name;
        if (/^[A-Z]/.test(name)) {
          const found = current.find(name);
          if (found === "top")
            reads.top.add(name);
          else if (found === "free")
            reads.free.add(name);
        }
        return;
      }
      case "JSXMemberExpression":
        visit(n.object, current);
        return;
      case "JSXAttribute":
        visit(n.value, current);
        return;
      case "JSXClosingElement":
      case "JSXNamespacedName":
        return;
    }
    for (const key of Object.keys(n)) {
      if (key === "type" || key === "start" || key === "end" || key === "range" || key === "loc")
        continue;
      if (TYPE_KEYS.has(key))
        continue;
      visit(n[key], current);
    }
  };
  const visitPattern = (pattern, current) => {
    const node = pattern;
    if (!node)
      return;
    switch (node.type) {
      case "ObjectPattern":
        for (const prop of node.properties ?? []) {
          if (prop.type === "RestElement")
            visitPattern(prop.argument, current);
          else {
            if (prop.computed === true)
              visit(prop.key, current);
            visitPattern(prop.value, current);
          }
        }
        return;
      case "ArrayPattern":
        for (const element of node.elements ?? [])
          visitPattern(element, current);
        return;
      case "RestElement":
        visitPattern(node.argument, current);
        return;
      case "AssignmentPattern":
        visitPattern(node.left, current);
        visit(node.right, current);
        return;
      case "TSParameterProperty":
        visit(node.decorators, current);
        visitPattern(node.parameter, current);
        return;
      default:
        visit(node.decorators, current);
    }
  };
  visit(root, scope);
}
var JAVASCRIPT_FILE_RE2 = /\.[cm]?js$/i;
function parse2(filePath, sourceText) {
  const parsed = parseSync2(filePath, sourceText, {
    sourceType: "module",
    ...JAVASCRIPT_FILE_RE2.test(filePath) ? { lang: "jsx" } : {}
  });
  if (parsed.errors.length > 0)
    return void 0;
  return parsed.program.body;
}
function joinKinds(kinds) {
  if (kinds.every((k) => k === "data"))
    return "data";
  if (kinds.every((k) => k === "data" || k === "schema" || k === "values"))
    return "values";
  return "inert";
}
var LeakProof = class {
  inputs;
  files = /* @__PURE__ */ new Map();
  packageJsons = /* @__PURE__ */ new Map();
  configStrings;
  configPatterns = [];
  kinds = /* @__PURE__ */ new Map();
  checking = /* @__PURE__ */ new Set();
  failed = /* @__PURE__ */ new Set();
  constructor(inputs) {
    this.inputs = inputs;
  }
  async load(filePath) {
    if (this.files.has(filePath))
      return this.files.get(filePath) ?? null;
    const mod = this.inputs.modules.get(filePath);
    const sourceText = mod && mod.parseErrors === void 0 ? await this.inputs.readSource(filePath) : void 0;
    const body = sourceText === void 0 ? void 0 : parse2(filePath, sourceText);
    let file = null;
    if (body) {
      try {
        file = this.describe(filePath, body);
      } catch (err) {
        if (!(err instanceof NotShown))
          throw err;
      }
    }
    this.files.set(filePath, file);
    return file;
  }
  describe(filePath, body) {
    const top = /* @__PURE__ */ new Map();
    const exports = /* @__PURE__ */ new Map();
    const stars = [];
    const loads = [];
    const units = [];
    const declare = (name, unit) => {
      const existing = top.get(name);
      if (existing?.kind === "import")
        notShown();
      if (existing?.kind === "declared")
        existing.units.push(unit);
      else
        top.set(name, { kind: "declared", units: [unit] });
    };
    const addLoad = (specifier) => {
      loads.push({ specifier, resolved: this.inputs.moduleResolver.resolve(filePath, specifier) });
    };
    const declareStatement = (s) => {
      if (isTypeOnlyNode(s))
        return [];
      switch (s.type) {
        case "FunctionDeclaration":
        case "ClassDeclaration":
        case "TSEnumDeclaration":
        case "TSModuleDeclaration": {
          const name = nameOf(s.id);
          if (name)
            declare(name, s);
          units.push([s, s]);
          return name ? [name] : [];
        }
        case "VariableDeclaration": {
          const names = [];
          for (const d of s.declarations ?? []) {
            const bound = [];
            patternNames(d.id, bound);
            for (const name of bound)
              declare(name, d);
            units.push([d, s]);
            names.push(...bound);
          }
          return names;
        }
        default:
          units.push([s, s]);
          return [];
      }
    };
    for (const s of body) {
      switch (s.type) {
        case "ImportDeclaration": {
          const specifier = s.source.value;
          const typeOnly = s.importKind === "type";
          if (!typeOnly)
            addLoad(specifier);
          for (const spec of s.specifiers ?? []) {
            const local = nameOf(spec.local);
            if (top.has(local))
              notShown();
            top.set(local, {
              kind: "import",
              specifier,
              imported: spec.type === "ImportNamespaceSpecifier" ? "*" : spec.type === "ImportDefaultSpecifier" ? "default" : nameOf(spec.imported),
              typeOnly: typeOnly || spec.importKind === "type"
            });
          }
          if ((s.specifiers ?? []).length === 0)
            units.push([s, s]);
          continue;
        }
        case "ExportAllDeclaration": {
          if (s.exportKind === "type")
            continue;
          const specifier = s.source.value;
          addLoad(specifier);
          const alias = nameOf(s.exported);
          if (alias)
            exports.set(alias, { specifier, imported: "*" });
          else
            stars.push(specifier);
          continue;
        }
        case "ExportNamedDeclaration": {
          if (s.exportKind === "type")
            continue;
          const source = s.source?.value;
          if (source !== void 0)
            addLoad(source);
          if (s.declaration) {
            for (const name of declareStatement(s.declaration)) {
              exports.set(name, { local: name });
            }
          }
          for (const spec of s.specifiers ?? []) {
            if (spec.exportKind === "type")
              continue;
            const exported = nameOf(spec.exported);
            const local = nameOf(spec.local);
            exports.set(exported, source !== void 0 ? { specifier: source, imported: local } : { local });
          }
          continue;
        }
        case "ExportDefaultDeclaration": {
          const d = s.declaration;
          if (isTypeOnlyNode(d))
            continue;
          if ((d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") && nameOf(d.id)) {
            declareStatement(d);
            exports.set("default", { local: nameOf(d.id) });
          } else {
            declare("*default*", s);
            units.push([s, s]);
            exports.set("default", { local: "*default*" });
          }
          continue;
        }
        default:
          declareStatement(s);
      }
    }
    const scope = new Scope(top.keys());
    const unitReads = /* @__PURE__ */ new Map();
    const free = /* @__PURE__ */ new Set();
    for (const [unit] of units) {
      const reads = { top: /* @__PURE__ */ new Set(), free: /* @__PURE__ */ new Set() };
      collectReads(unit.type === "ExportDefaultDeclaration" ? unit.declaration : unit, scope, reads);
      unitReads.set(unit, reads);
      for (const name of reads.free)
        free.add(name);
    }
    return { filePath, body, top, exports, stars, loads, unitReads, free };
  }
  // ---------------------------------------------------------------- which file a name comes from
  /** A file this proof read; any other path, or none, cannot be followed. */
  file(filePath) {
    const file = filePath === void 0 ? void 0 : this.files.get(filePath);
    if (!file)
      notShown();
    return file;
  }
  /** The local file a module name of the file leads to, or undefined for a package or no file. */
  targetOf(file, specifier) {
    const resolved = file.loads.find((r) => r.specifier === specifier)?.resolved;
    return resolved?.kind === "internal" ? resolved.filePath : void 0;
  }
  /** The file and top-level name that an exported name of the file stands for. */
  follow(filePath, name, seen = /* @__PURE__ */ new Set()) {
    const key = `${filePath ?? ""}\0${name}`;
    if (seen.has(key))
      notShown();
    seen.add(key);
    const file = this.file(filePath);
    const entry = file.exports.get(name);
    if (entry && "local" in entry)
      return { file, local: entry.local };
    if (entry)
      return this.follow(this.targetOf(file, entry.specifier), entry.imported, seen);
    if (name === "default")
      notShown();
    const providers = file.stars.map((specifier) => this.targetOf(file, specifier)).filter((target) => this.provides(target, name, /* @__PURE__ */ new Set()));
    if (providers.length !== 1)
      notShown();
    return this.follow(providers[0], name, seen);
  }
  provides(filePath, name, seen) {
    const file = this.file(filePath);
    if (seen.has(file.filePath))
      return false;
    seen.add(file.filePath);
    if (file.exports.has(name))
      return true;
    return file.stars.some((specifier) => this.provides(this.targetOf(file, specifier), name, seen));
  }
  /**
   * Follows every name reached from the given exports through the files the analyzer read, and
   * throws when any of them reaches a name imported from a package, a whole-module namespace, or
   * a free name that is not a known built-in.
   */
  reach(start) {
    const queue = [...start];
    const seen = /* @__PURE__ */ new Set();
    while (queue.length > 0) {
      const item = queue.pop();
      if (!item)
        continue;
      const { file, local } = item;
      const key = `${file.filePath}\0${local}`;
      if (seen.has(key))
        continue;
      seen.add(key);
      const binding = file.top.get(local);
      if (!binding)
        notShown();
      if (binding.kind === "import") {
        if (binding.typeOnly)
          continue;
        queue.push(this.follow(this.targetOf(file, binding.specifier), binding.imported));
        continue;
      }
      for (const unit of binding.units) {
        const reads = file.unitReads.get(unit);
        for (const name of reads.free)
          if (!KNOWN_GLOBALS.has(name))
            notShown();
        for (const name of reads.top)
          queue.push({ file, local: name });
      }
    }
  }
  // ---------------------------------------------------------------- what loads with the import
  /** Reads every local file that loads with the entry files, checking each module name it uses. */
  async loadAll(entries, clientFile) {
    const loaded = /* @__PURE__ */ new Map();
    const queue = [...entries];
    while (queue.length > 0) {
      const filePath = queue.pop();
      if (loaded.has(filePath))
        continue;
      const file = await this.load(filePath);
      if (!file)
        notShown();
      loaded.set(filePath, file);
      for (const ref of file.loads) {
        await this.checkModuleName(filePath, ref, clientFile);
        if (ref.resolved.kind === "internal")
          queue.push(ref.resolved.filePath);
      }
    }
    return [...loaded.values()];
  }
  async packageJson(relPath) {
    if (this.packageJsons.has(relPath))
      return this.packageJsons.get(relPath) ?? null;
    let parsed = null;
    if (this.inputs.packageJsonFiles.includes(relPath)) {
      const text = await this.inputs.readSource(relPath);
      try {
        const value = text === void 0 ? null : JSON.parse(text);
        parsed = value && typeof value === "object" ? value : null;
      } catch {
        parsed = null;
      }
    }
    this.packageJsons.set(relPath, parsed);
    return parsed;
  }
  async loadConfigNames() {
    if (this.configStrings)
      return;
    this.configStrings = /* @__PURE__ */ new Set();
    for (const [filePath, mod] of this.inputs.modules) {
      if (!mod.hasNextConfig)
        continue;
      const sourceText = await this.inputs.readSource(filePath);
      const body = sourceText === void 0 ? void 0 : parse2(filePath, sourceText);
      if (!body) {
        this.configPatterns.push(/(?:)/);
        continue;
      }
      const stack = [body];
      while (stack.length > 0) {
        const node = stack.pop();
        if (!node || typeof node !== "object")
          continue;
        if (Array.isArray(node)) {
          stack.push(...node);
          continue;
        }
        if (node.type === "Literal") {
          if (typeof node.value === "string")
            this.configStrings.add(node.value);
          const regex = node.regex;
          if (regex) {
            try {
              this.configPatterns.push(new RegExp(regex.pattern, regex.flags.replace(/[gy]/g, "")));
            } catch {
              this.configPatterns.push(/(?:)/);
            }
          }
        } else if (node.type === "TemplateElement") {
          const value = node.value;
          this.configStrings.add(value.cooked ?? value.raw);
        }
        for (const key of Object.keys(node)) {
          const value = node[key];
          if (value && typeof value === "object")
            stack.push(value);
        }
      }
    }
  }
  /**
   * A module name is followed only when the source shows which file every build loads for it:
   * a relative path to a file the analyzer read; a tsconfig path set by the same tsconfig.json as
   * the client file's; a workspace package whose package.json names that same file; or a package
   * that a package.json above the file depends on. No Next.js config of the repository may name it,
   * so no alias or replacement in a build config applies to it.
   */
  async checkModuleName(fromFile, ref, clientFile) {
    const { specifier, resolved } = ref;
    await this.loadConfigNames();
    const packageName = extractPackageName(specifier);
    const named = [
      specifier,
      `${specifier}$`,
      ...packageName ? [packageName, `${packageName}$`] : []
    ];
    if (named.some((name) => this.configStrings?.has(name)))
      notShown();
    if (this.configPatterns.some((pattern) => pattern.test(specifier)))
      notShown();
    if (resolved.kind === "internal") {
      if (specifier.startsWith("./") || specifier.startsWith("../"))
        return;
      const packageDir = packageName ? this.inputs.moduleResolver.workspacePackageDir(packageName) : void 0;
      if (packageName && packageDir !== void 0) {
        const files = await this.packageEntryFiles(packageDir, specifier.slice(packageName.length));
        if (!files.includes(resolved.filePath))
          notShown();
        return;
      }
      const resolver = this.inputs.moduleResolver;
      const tsconfig = resolver.nearestTsconfig(fromFile);
      if (tsconfig === void 0 || tsconfig !== resolver.nearestTsconfig(clientFile))
        notShown();
      return;
    }
    if (resolved.kind !== "external" || resolved.inRepository || !packageName)
      notShown();
    let dir = path3.posix.dirname(fromFile);
    for (; ; ) {
      const pkg = await this.packageJson(dir === "." ? "package.json" : `${dir}/package.json`);
      for (const field of [
        "dependencies",
        "devDependencies",
        "peerDependencies",
        "optionalDependencies"
      ]) {
        const deps = pkg?.[field];
        if (deps && typeof deps === "object" && packageName in deps)
          return;
      }
      if (dir === ".")
        notShown();
      dir = path3.posix.dirname(dir);
    }
  }
  /** The files that a workspace package name and subpath lead to, from the package's package.json. */
  async packageEntryFiles(packageDir, subpathWithSlash) {
    const pkg = await this.packageJson(packageDir ? `${packageDir}/package.json` : "package.json");
    if (!pkg)
      notShown();
    const join = (target) => path3.posix.join(packageDir, target);
    const subpath = subpathWithSlash.replace(/^\//, "");
    if (pkg.exports !== void 0) {
      const exportsField = pkg.exports;
      const key = subpath ? `./${subpath}` : ".";
      let target;
      if (typeof exportsField === "string")
        target = key === "." ? exportsField : void 0;
      else if (exportsField && typeof exportsField === "object") {
        const map = exportsField;
        if (Object.keys(map).some((k) => !k.startsWith(".")))
          notShown();
        target = map[key];
        if (target === void 0) {
          for (const [pattern, value] of Object.entries(map)) {
            const star = pattern.indexOf("*");
            if (star < 0 || pattern.indexOf("*", star + 1) >= 0 || typeof value !== "string")
              continue;
            const before = pattern.slice(0, star);
            const after = pattern.slice(star + 1);
            if (key.length >= before.length + after.length && key.startsWith(before) && key.endsWith(after)) {
              if (target !== void 0)
                notShown();
              target = value.replaceAll("*", key.slice(before.length, key.length - after.length));
            }
          }
        }
      }
      if (typeof target !== "string" || !target.startsWith("./"))
        notShown();
      return [join(target)];
    }
    if (pkg.browser !== void 0)
      notShown();
    const entry = subpath || (typeof pkg.module === "string" ? pkg.module : typeof pkg.main === "string" ? pkg.main : "index");
    const base = join(entry);
    const candidates = [
      base,
      ...[".tsx", ".ts", ".jsx", ".js", ".mjs", ".mts", ".cjs", ".cts"].flatMap((ext) => [
        base + ext,
        `${base}/index${ext}`
      ])
    ];
    const existing = candidates.filter((candidate) => this.inputs.modules.has(candidate));
    if (existing.length !== 1)
      notShown();
    return existing;
  }
  /**
   * Checks that the file runs nothing when it loads outside a closed list of forms that create no
   * client: imports; function declarations; an empty class that extends Error; constants holding
   * literals, functions, arrays and objects of those; zod schemas built from such values; and the
   * Object and array methods listed above on plain data. Returns the kind of each top-level name.
   */
  checkLoad(filePath) {
    const done = this.kinds.get(filePath);
    if (done)
      return done;
    if (this.checking.has(filePath) || this.failed.has(filePath))
      notShown();
    this.checking.add(filePath);
    try {
      const kinds = this.checkLoadOnce(filePath);
      this.kinds.set(filePath, kinds);
      return kinds;
    } catch (err) {
      this.failed.add(filePath);
      throw err;
    } finally {
      this.checking.delete(filePath);
    }
  }
  checkLoadOnce(filePath) {
    const file = this.file(filePath);
    const kinds = /* @__PURE__ */ new Map();
    for (const name of file.free)
      if (!KNOWN_GLOBALS.has(name) && !RUNTIME_GLOBALS.has(name))
        notShown();
    for (const [name, binding] of file.top) {
      if (binding.kind === "declared" && binding.units.every((u) => u.type === "FunctionDeclaration"))
        kinds.set(name, "inert");
    }
    const importedKind = (binding) => {
      const target = this.targetOf(file, binding.specifier);
      if (target === void 0) {
        const zod = binding.specifier === SCHEMA_PACKAGE && (binding.imported === "*" || binding.imported === "z");
        return zod ? "schemaLibrary" : "inert";
      }
      if (binding.imported === "*")
        return "inert";
      const { file: origin, local } = this.follow(target, binding.imported);
      const kind = this.checkLoad(origin.filePath).get(local);
      if (kind === void 0)
        notShown();
      return kind;
    };
    const lookup = (name) => {
      const binding = file.top.get(name);
      if (binding?.kind === "import" && !binding.typeOnly)
        return importedKind(binding);
      if (binding) {
        const kind = kinds.get(name);
        if (kind === void 0)
          notShown();
        return kind;
      }
      if (name === "undefined" || name === "NaN" || name === "Infinity")
        return "data";
      if (name === "Object")
        return "objectMethods";
      notShown();
    };
    const evaluator = new LoadEvaluator(lookup);
    for (const s of file.body) {
      const statement = s.type === "ExportNamedDeclaration" && s.declaration ? s.declaration : s;
      switch (statement.type) {
        case "ImportDeclaration":
          if ((statement.specifiers ?? []).length === 0 && statement.importKind !== "type")
            notShown();
          continue;
        case "ExportNamedDeclaration":
        case "ExportAllDeclaration":
        case "EmptyStatement":
          continue;
        case "FunctionDeclaration":
          continue;
        case "ClassDeclaration":
          if (isTypeOnlyNode(statement))
            continue;
          checkErrorClass(statement);
          kinds.set(nameOf(statement.id), "inert");
          continue;
        case "VariableDeclaration":
          if (isTypeOnlyNode(statement))
            continue;
          for (const d of statement.declarations ?? []) {
            const id = d.id;
            if (id.type !== "Identifier")
              notShown();
            kinds.set(id.name, d.init ? evaluator.kind(d.init, void 0) : "data");
          }
          continue;
        case "ExportDefaultDeclaration": {
          const d = statement.declaration;
          if (isTypeOnlyNode(d) || d.type === "FunctionDeclaration")
            continue;
          if (d.type === "ClassDeclaration") {
            checkErrorClass(d);
            kinds.set(nameOf(d.id) ?? "*default*", "inert");
            continue;
          }
          kinds.set("*default*", evaluator.kind(d, void 0));
          continue;
        }
        default:
          if (isTypeOnlyNode(statement))
            continue;
          notShown();
      }
    }
    return kinds;
  }
};
function checkErrorClass(node) {
  if ((node.decorators ?? []).length > 0)
    notShown();
  if (node.body.body.length > 0)
    notShown();
  const superClass = node.superClass;
  if (superClass && !(superClass.type === "Identifier" && superClass.name === "Error"))
    notShown();
}
var LoadEvaluator = class {
  lookupTop;
  constructor(lookupTop) {
    this.lookupTop = lookupTop;
  }
  lookup(name, scope) {
    for (let s = scope; s; s = s.parent) {
      const kind = s.names.get(name);
      if (kind !== void 0)
        return kind;
    }
    return this.lookupTop(name);
  }
  kind(node, scope) {
    const n = unwrap(node);
    if (!n)
      notShown();
    switch (n.type) {
      case "Literal":
        return "data";
      case "TemplateLiteral":
        if ((n.expressions ?? []).length > 0)
          notShown();
        return "data";
      case "Identifier":
        return this.lookup(n.name, scope);
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        return "inert";
      case "ArrayExpression": {
        const kinds = [];
        for (const element of n.elements ?? []) {
          if (!element)
            continue;
          if (element.type === "SpreadElement") {
            if (this.kind(element.argument, scope) !== "data")
              notShown();
            continue;
          }
          kinds.push(this.kind(element, scope));
        }
        return joinKinds(kinds);
      }
      case "ObjectExpression": {
        const kinds = [];
        for (const prop of n.properties ?? []) {
          if (prop.type !== "Property" || prop.kind !== "init")
            notShown();
          if (prop.computed === true && this.kind(prop.key, scope) !== "data")
            notShown();
          kinds.push(this.kind(prop.value, scope));
        }
        return joinKinds(kinds);
      }
      case "UnaryExpression":
        if (!["!", "-", "+", "~"].includes(n.operator))
          notShown();
        if (this.kind(n.argument, scope) !== "data")
          notShown();
        return "data";
      case "BinaryExpression":
      case "LogicalExpression":
        if (this.kind(n.left, scope) !== "data" || this.kind(n.right, scope) !== "data")
          notShown();
        return "data";
      case "ConditionalExpression":
        this.kind(n.test, scope);
        return joinKinds([this.kind(n.consequent, scope), this.kind(n.alternate, scope)]);
      case "MemberExpression": {
        const object = this.kind(n.object, scope);
        if (n.computed === true && this.kind(n.property, scope) !== "data")
          notShown();
        if (object === "data" || object === "values")
          return object;
        if (object === "schemaLibrary" && n.computed !== true)
          return "schemaLibrary";
        break;
      }
      case "CallExpression":
        return this.call(n, scope);
    }
    notShown();
  }
  call(n, scope) {
    const callee = unwrap(n.callee);
    const args = n.arguments ?? [];
    if (callee?.type !== "MemberExpression" || callee.computed === true)
      notShown();
    const method = nameOf(callee.property);
    const object = this.kind(callee.object, scope);
    if (object === "schemaLibrary" || object === "schema") {
      for (const arg of args) {
        const kind = this.kind(arg, scope);
        if (kind !== "data" && kind !== "schema" && kind !== "values")
          notShown();
      }
      return "schema";
    }
    if (object === "objectMethods" && OBJECT_METHODS_AT_LOAD.has(method)) {
      for (const arg of args)
        if (this.kind(arg, scope) !== "data")
          notShown();
      return "data";
    }
    if (object === "data" && ARRAY_METHODS_AT_LOAD.has(method)) {
      for (const arg of args) {
        const fn = unwrap(arg);
        if (fn?.type === "ArrowFunctionExpression" || fn?.type === "FunctionExpression")
          this.callback(fn, scope);
        else if (this.kind(arg, scope) !== "data")
          notShown();
      }
      return "data";
    }
    notShown();
  }
  /** A function that runs when the file loads: its parameters hold plain data and it returns plain data. */
  callback(fn, parent) {
    if (fn.async === true || fn.generator === true)
      notShown();
    const scope = { names: /* @__PURE__ */ new Map(), parent };
    for (const param of fn.params ?? [])
      this.bind(param, scope);
    const body = fn.body;
    if (body.type === "BlockStatement")
      this.statements(body.body, scope);
    else if (this.kind(body, scope) !== "data")
      notShown();
  }
  bind(pattern, scope) {
    switch (pattern.type) {
      case "Identifier":
        scope.names.set(pattern.name, "data");
        return;
      case "ArrayPattern":
        for (const element of pattern.elements ?? [])
          if (element)
            this.bind(element, scope);
        return;
      case "ObjectPattern":
        for (const prop of pattern.properties ?? []) {
          if (prop.type === "RestElement")
            this.bind(prop.argument, scope);
          else {
            if (prop.computed === true && this.kind(prop.key, scope) !== "data")
              notShown();
            this.bind(prop.value, scope);
          }
        }
        return;
      case "RestElement":
        this.bind(pattern.argument, scope);
        return;
      case "AssignmentPattern":
        if (this.kind(pattern.right, scope) !== "data")
          notShown();
        this.bind(pattern.left, scope);
        return;
    }
  }
  statements(list, parent) {
    const scope = { names: /* @__PURE__ */ new Map(), parent };
    for (const s of list) {
      switch (s.type) {
        case "VariableDeclaration":
          if (s.kind === "var")
            notShown();
          for (const d of s.declarations ?? []) {
            if (!d.init || this.kind(d.init, scope) !== "data")
              notShown();
            this.bind(d.id, scope);
          }
          continue;
        case "ReturnStatement":
          if (s.argument && this.kind(s.argument, scope) !== "data")
            notShown();
          continue;
        case "IfStatement":
          this.kind(s.test, scope);
          for (const branch of [s.consequent, s.alternate]) {
            if (!branch)
              continue;
            this.statements(branch.type === "BlockStatement" ? branch.body : [branch], scope);
          }
          continue;
        case "ExpressionStatement":
          this.kind(s.expression, scope);
          continue;
        case "BlockStatement":
          this.statements(s.body, scope);
          continue;
      }
      notShown();
    }
  }
};
async function clientImportsOf(proof, inputs, clientFile, target) {
  const clientMod = inputs.modules.get(clientFile);
  const text = clientMod ? await inputs.readSource(clientFile) : void 0;
  const body = text === void 0 ? void 0 : parse2(clientFile, text);
  if (!clientMod || !body)
    notShown();
  const loadsTarget = (entry) => {
    const seen = /* @__PURE__ */ new Set();
    const queue = [entry];
    while (queue.length > 0) {
      const file = queue.pop();
      if (file === target)
        return true;
      if (seen.has(file))
        continue;
      seen.add(file);
      const mod = inputs.modules.get(file);
      if (!mod)
        continue;
      const specifiers = [
        ...mod.imports.filter((imp) => !imp.isTypeOnly).map((imp) => imp.specifier),
        ...mod.reExports.filter((re) => !re.isType).map((re) => re.specifier),
        ...mod.starExports.filter((star) => !star.isType).map((star) => star.specifier),
        ...mod.dynamicImports.map((dyn) => dyn.specifier)
      ];
      for (const specifier of specifiers) {
        const resolved = inputs.moduleResolver.resolve(file, specifier);
        if (resolved.kind === "internal")
          queue.push(resolved.filePath);
      }
    }
    return false;
  };
  const takesTarget = (specifier) => {
    if (typeof specifier !== "string")
      return true;
    const resolved = inputs.moduleResolver.resolve(clientFile, specifier);
    return resolved.kind === "internal" && loadsTarget(resolved.filePath);
  };
  const stack = [body];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object")
      continue;
    if (Array.isArray(node)) {
      stack.push(...node);
      continue;
    }
    if (node.type === "ImportExpression" && takesTarget(unwrap(node.source)?.value))
      notShown();
    if (node.type === "CallExpression" && unwrap(node.callee)?.type === "Identifier") {
      const callee = unwrap(node.callee);
      const [arg] = node.arguments ?? [];
      if (callee.name === "require" && takesTarget(unwrap(arg)?.value))
        notShown();
    }
    for (const key of Object.keys(node)) {
      const value = node[key];
      if (value && typeof value === "object")
        stack.push(value);
    }
  }
  const imports = [];
  for (const s of body) {
    const reExport = s.type === "ExportNamedDeclaration" && s.source || s.type === "ExportAllDeclaration";
    if (s.type !== "ImportDeclaration" && !reExport)
      continue;
    if (s.importKind === "type" || s.exportKind === "type")
      continue;
    const specifier = s.source.value;
    if (!takesTarget(specifier))
      continue;
    if (reExport)
      notShown();
    const entry = inputs.moduleResolver.resolve(clientFile, specifier).filePath;
    const parsed = clientMod.imports.filter((imp) => imp.specifier === specifier);
    const names = [];
    for (const spec of s.specifiers ?? []) {
      if (spec.importKind === "type")
        continue;
      const local = nameOf(spec.local);
      if (spec.type === "ImportNamespaceSpecifier") {
        if (parsed.some((imp) => imp.namespaceLocalName === local && imp.namespaceUsedOnlyAsType))
          continue;
      } else {
        const binding = parsed.flatMap((imp) => imp.bindings).find((b) => b.localName === local);
        if (binding?.isType || binding?.usedOnlyAsType)
          continue;
        if (spec.type === "ImportDefaultSpecifier") {
          names.push("default");
          continue;
        }
        if (spec.type === "ImportSpecifier") {
          names.push(nameOf(spec.imported));
          continue;
        }
      }
      notShown();
    }
    imports.push({ specifier, entry, names });
  }
  return imports;
}
async function namesReachNoServerCall(inputs, clientFile, targetFile, proof = new LeakProof(inputs)) {
  try {
    const imports = await clientImportsOf(proof, inputs, clientFile, targetFile);
    for (const imp of imports) {
      await proof.checkModuleName(clientFile, {
        specifier: imp.specifier,
        resolved: inputs.moduleResolver.resolve(clientFile, imp.specifier)
      }, clientFile);
    }
    const loaded = await proof.loadAll(imports.map((imp) => imp.entry), clientFile);
    if (!loaded.some((file) => file.filePath === targetFile))
      return false;
    for (const file of loaded)
      proof.checkLoad(file.filePath);
    proof.reach(imports.flatMap((imp) => imp.names.map((name) => proof.follow(imp.entry, name))));
    return true;
  } catch (err) {
    if (err instanceof NotShown)
      return false;
    throw err;
  }
}
function memberPath2(node) {
  if (!node)
    return void 0;
  if (node.type === "Identifier")
    return node.name;
  if (node.type !== "MemberExpression" || node.computed === true)
    return void 0;
  const object = memberPath2(unwrap(node.object));
  const property = node.property;
  return object && property.type === "Identifier" ? `${object}.${property.name}` : void 0;
}
function isImportMetaProperty(node, property) {
  if (node?.type !== "MemberExpression" || node.computed === true)
    return false;
  const object = node.object;
  return object.type === "MetaProperty" && object.meta.name === "import" && node.property.name === property;
}
function isOwnPathFromUrl(node) {
  if (node?.type !== "CallExpression")
    return false;
  const callee = unwrap(node.callee);
  const name = callee?.type === "Identifier" ? callee.name : callee?.type === "MemberExpression" && callee.computed !== true ? callee.property.name : void 0;
  const [arg] = node.arguments ?? [];
  return name === "fileURLToPath" && isImportMetaProperty(unwrap(arg), "url");
}
function addsLoaderForItself(body) {
  let ownPathName = "global";
  for (const statement of body) {
    const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type !== "VariableDeclaration")
      continue;
    for (const declarator of declaration.declarations ?? []) {
      if (declarator.id.name !== "__filename")
        continue;
      ownPathName = isOwnPathFromUrl(unwrap(declarator.init)) ? "local" : "other";
    }
  }
  const isOwnPath = (value) => {
    if (value?.type === "Identifier" && value.name === "__filename")
      return ownPathName !== "other";
    return isImportMetaProperty(value, "filename");
  };
  const stack = [body];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object")
      continue;
    if (Array.isArray(current)) {
      stack.push(...current);
      continue;
    }
    const node = current;
    if (node.type === "CallExpression") {
      const callee = unwrap(node.callee);
      const path11 = callee?.type === "MemberExpression" ? memberPath2(callee) : void 0;
      if (path11 && /\.module\.rules\.(?:push|unshift)$/.test(path11)) {
        for (const arg of node.arguments ?? []) {
          const rule = unwrap(arg);
          if (rule?.type !== "ObjectExpression")
            continue;
          const props = /* @__PURE__ */ new Map();
          for (const prop of rule.properties ?? []) {
            const key = nameOf(prop.key);
            if (prop.type === "Property" && prop.computed !== true && key)
              props.set(key, prop.value);
          }
          if (isOwnPath(unwrap(props.get("test"))) && (props.has("use") || props.has("loader")))
            return true;
        }
      }
    }
    for (const key of Object.keys(node)) {
      if (key === "type" || key === "start" || key === "end")
        continue;
      const value = node[key];
      if (value && typeof value === "object")
        stack.push(value);
    }
  }
  return false;
}
function calledNames(body) {
  const names = /* @__PURE__ */ new Set();
  const stack = [body];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object")
      continue;
    if (Array.isArray(current)) {
      stack.push(...current);
      continue;
    }
    const node = current;
    if (node.type === "CallExpression") {
      const callee = unwrap(node.callee);
      if (callee?.type === "Identifier")
        names.add(callee.name);
    }
    for (const key of Object.keys(node)) {
      if (key === "type" || key === "start" || key === "end")
        continue;
      const value = node[key];
      if (value && typeof value === "object")
        stack.push(value);
    }
  }
  return names;
}
async function markPossibleLeaks(nodes, edges, inputs) {
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  for (const [configPath, mod] of inputs.modules) {
    if (!mod.hasNextConfig)
      continue;
    const configText = await inputs.readSource(configPath);
    const configBody = configText === void 0 ? void 0 : parse2(configPath, configText);
    if (!configBody)
      continue;
    const called = calledNames(configBody);
    for (const imp of mod.imports) {
      if (!imp.bindings.some((b) => !b.isType && called.has(b.localName)))
        continue;
      const resolved = inputs.moduleResolver.resolve(configPath, imp.specifier);
      if (resolved.kind !== "internal")
        continue;
      const text = await inputs.readSource(resolved.filePath);
      const body = text === void 0 ? void 0 : parse2(resolved.filePath, text);
      const node = nodeById.get(`file:${resolved.filePath}`);
      if (body && node && addsLoaderForItself(body))
        node.buildConfigSetsLoader = true;
    }
  }
  const graph = { schemaVersion: GRAPH_IR_SCHEMA_VERSION, nodes, edges };
  const proof = new LeakProof(inputs);
  const edgeById = new Map(edges.map((edge) => [edge.id, edge]));
  for (const leak of detectClientToServerLeaks(graph)) {
    if (leak.edgeKind !== "import" || leak.reason !== "server_module" || leak.targetTables.length > 0)
      continue;
    const edge = edgeById.get(`${leak.sourceNodeId}->${leak.targetNodeId}:import`);
    const clientFile = nodeById.get(leak.sourceNodeId)?.filePath;
    const targetFile = nodeById.get(leak.targetNodeId)?.filePath;
    if (!edge || edge.typeOnly || !clientFile || !targetFile)
      continue;
    if (await namesReachNoServerCall(inputs, clientFile, targetFile, proof))
      edge.namesReachNoServerCall = true;
  }
}

// ../packages/analyzer/dist/redactor.js
import { createHash, randomBytes } from "node:crypto";
import path4 from "node:path";
function sha256Hex(salt, namespace, value, length) {
  return createHash("sha256").update(`${salt}:${namespace}:${value}`).digest("hex").slice(0, length);
}
function redactGraphIR(ir, saltOverride, nodeIdMap = /* @__PURE__ */ new Map()) {
  const salt = saltOverride ?? randomBytes(16).toString("hex");
  const redactedNodes = ir.nodes.map((node) => {
    const hashSymbol = (sym) => `sym_${sha256Hex(salt, "sym", sym, 12)}`;
    if (node.filePath) {
      const ext = path4.extname(node.filePath);
      const pathHash = sha256Hex(salt, "path", node.filePath, 16);
      const redactedPath = `redacted/${pathHash}${ext}`;
      const isFileNode = node.id.startsWith("file:");
      const redactedId = isFileNode ? `file:${redactedPath}` : node.id;
      nodeIdMap.set(node.id, redactedId);
      const { summary: _omitSummary2, ...rest2 } = node;
      return {
        ...rest2,
        id: redactedId,
        label: isFileNode ? `${pathHash.slice(0, 12)}${ext}` : node.label,
        filePath: redactedPath,
        exportedSymbols: node.exportedSymbols.map(hashSymbol)
      };
    }
    nodeIdMap.set(node.id, node.id);
    const { summary: _omitSummary, ...rest } = node;
    return {
      ...rest,
      exportedSymbols: node.exportedSymbols.map(hashSymbol)
    };
  });
  const edgeBuckets = /* @__PURE__ */ new Map();
  for (const edge of ir.edges) {
    const newSource = nodeIdMap.get(edge.source) ?? edge.source;
    const newTarget = nodeIdMap.get(edge.target) ?? edge.target;
    const newId = `${newSource}->${newTarget}:${edge.kind}`;
    const newSymbols = edge.kind === "sdk_call" ? edge.symbols : edge.symbols.map((sym) => `sym_${sha256Hex(salt, "sym", sym, 12)}`);
    const existing = edgeBuckets.get(newId);
    if (existing) {
      const merged = /* @__PURE__ */ new Set([...existing.symbols, ...newSymbols]);
      existing.symbols = [...merged];
      if (edge.line !== void 0 && (existing.line === void 0 || edge.line < existing.line)) {
        existing.line = edge.line;
      }
      if (existing.namesReachNoServerCall && !edge.namesReachNoServerCall) {
        const { namesReachNoServerCall: _notOnBoth, ...unmarked } = existing;
        edgeBuckets.set(newId, unmarked);
      }
    } else {
      edgeBuckets.set(newId, {
        ...edge,
        id: newId,
        source: newSource,
        target: newTarget,
        symbols: newSymbols
      });
    }
  }
  const redactedDomains = ir.domains.map((domain) => {
    const { summary: _omitSummary, ...rest } = domain;
    return rest;
  });
  const nodes = redactedNodes;
  const edges = [...edgeBuckets.values()];
  return {
    ...ir,
    redacted: true,
    domains: redactedDomains,
    nodes,
    edges,
    stats: {
      ...ir.stats,
      totalNodes: nodes.length,
      totalEdges: edges.length
    }
  };
}

// ../packages/analyzer/dist/resolver.js
import { readFile as readFile2, realpath } from "node:fs/promises";
import path6 from "node:path";

// ../packages/analyzer/dist/scanner.js
import { readFile, readdir } from "node:fs/promises";
import path5 from "node:path";

// ../packages/analyzer/dist/gitignore.js
function trimTrailingSpaces(line) {
  let end = line.length;
  while (end > 0 && line[end - 1] === " ") {
    let backslashes = 0;
    for (let i = end - 2; i >= 0 && line[i] === "\\"; i--)
      backslashes++;
    if (backslashes % 2 === 1)
      break;
    end--;
  }
  return line.slice(0, end);
}
function escapeRegex(char) {
  return /[\\^$.*+?()[\]{}|/-]/.test(char) ? `\\${char}` : char;
}
var NAMED_CLASSES = {
  alnum: "A-Za-z0-9",
  alpha: "A-Za-z",
  blank: " \\t",
  cntrl: "\\x00-\\x1f\\x7f",
  digit: "0-9",
  graph: "!-~",
  lower: "a-z",
  print: " -~",
  punct: "!-\\/:-@\\[-`{-~",
  space: " \\t\\n\\r\\f\\v",
  upper: "A-Z",
  xdigit: "0-9A-Fa-f"
};
function escapeClassChar(char) {
  return /[\\\]\[^-]/.test(char) ? `\\${char}` : char;
}
function bracketToRegex(pattern, start) {
  let i = start + 1;
  const negated = pattern[i] === "!" || pattern[i] === "^";
  if (negated)
    i++;
  let body = "";
  let previous = null;
  let first = true;
  while (first || pattern[i] !== "]") {
    first = false;
    let char = pattern[i];
    if (char === void 0)
      return null;
    if (char === "\\") {
      i++;
      char = pattern[i];
      if (char === void 0)
        return null;
      body += escapeClassChar(char);
      previous = char;
    } else if (char === "-" && previous !== null && pattern[i + 1] !== void 0 && pattern[i + 1] !== "]") {
      i++;
      let high = pattern[i];
      if (high === "\\") {
        i++;
        const escaped = pattern[i];
        if (escaped === void 0)
          return null;
        high = escaped;
      }
      if (previous <= high)
        body += `${escapeClassChar(previous)}-${escapeClassChar(high)}`;
      previous = null;
    } else if (char === "[" && pattern[i + 1] === ":") {
      const close = pattern.indexOf("]", i + 2);
      if (close === -1)
        return null;
      if (pattern[close - 1] !== ":" || close - 1 < i + 2) {
        body += escapeClassChar("[");
        previous = "[";
      } else {
        const named = NAMED_CLASSES[pattern.slice(i + 2, close - 1)];
        if (named === void 0)
          return null;
        body += named;
        i = close;
        previous = null;
      }
    } else {
      body += escapeClassChar(char);
      previous = char;
    }
    i++;
  }
  const source = negated ? `[^/${body}]` : body === "" ? "(?!)" : `(?!/)[${body}]`;
  return { source, end: i };
}
function patternToRegex(pattern) {
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    const char = pattern[i];
    if (char === "\\") {
      const next = pattern[i + 1];
      if (next === void 0)
        return null;
      out += escapeRegex(next);
      i += 2;
      continue;
    }
    if (char === "*") {
      let end = i;
      while (pattern[end] === "*")
        end++;
      const atStart = i === 0 || pattern[i - 1] === "/";
      const atEnd = end === pattern.length || pattern[end] === "/";
      if (end - i >= 2 && atStart && atEnd) {
        if (end === pattern.length) {
          out += ".*";
          i = end;
        } else {
          out += "(?:.*/)?";
          i = end + 1;
        }
        continue;
      }
      out += "[^/]*";
      i = end;
      continue;
    }
    if (char === "?") {
      out += "[^/]";
      i++;
      continue;
    }
    if (char === "[") {
      const bracket = bracketToRegex(pattern, i);
      if (bracket === null)
        return null;
      out += bracket.source;
      i = bracket.end + 1;
      continue;
    }
    out += escapeRegex(char);
    i++;
  }
  return out;
}
function parseGitignore(content, base) {
  const rules = [];
  for (const rawLine of content.split(/\r?\n/)) {
    let line = trimTrailingSpaces(rawLine);
    if (line === "" || line.startsWith("#"))
      continue;
    const negated = line.startsWith("!");
    if (negated)
      line = line.slice(1);
    const directoryOnly = line.endsWith("/") && !line.endsWith("\\/");
    if (directoryOnly)
      line = line.slice(0, -1);
    if (line === "")
      continue;
    const anchored = line.includes("/");
    if (line.startsWith("/"))
      line = line.slice(1);
    const source = patternToRegex(line);
    if (source === null)
      continue;
    let regex;
    try {
      regex = new RegExp(`^${source}$`);
    } catch {
      continue;
    }
    rules.push({ base, negated, directoryOnly, regex, anchored });
  }
  return rules;
}
function isIgnored(rules, relPath, isDirectory) {
  let ignored = false;
  for (const rule of rules) {
    if (rule.directoryOnly && !isDirectory)
      continue;
    let subject;
    if (rule.base === "") {
      subject = relPath;
    } else if (relPath.startsWith(`${rule.base}/`)) {
      subject = relPath.slice(rule.base.length + 1);
    } else {
      continue;
    }
    if (!rule.anchored)
      subject = subject.slice(subject.lastIndexOf("/") + 1);
    if (rule.regex.test(subject))
      ignored = !rule.negated;
  }
  return ignored;
}

// ../packages/analyzer/dist/scanner.js
var TOP_LEVEL_IGNORED_DIRS = /* @__PURE__ */ new Set([
  "node_modules",
  ".git",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".output",
  "dist",
  "build",
  "out",
  ".turbo",
  "coverage",
  ".vercel",
  ".cache",
  ".pnpm-store",
  ".yarn",
  "vendor",
  "__pycache__",
  ".venv"
]);
var ALWAYS_IGNORED_DIRS = /* @__PURE__ */ new Set([".git", "node_modules"]);
var BABEL_CONFIG_FILES = [
  ".babelrc",
  ".babelrc.json",
  ".babelrc.js",
  ".babelrc.mjs",
  ".babelrc.cjs",
  "babel.config.js",
  "babel.config.json",
  "babel.config.mjs",
  "babel.config.cjs"
];
var BABEL_CONFIG_NAMES = new Set(BABEL_CONFIG_FILES);
var SETTINGS_FILE_NAMES = /* @__PURE__ */ new Set([".gitignore", "tsconfig.json"]);
var CODE_EXTENSIONS = /* @__PURE__ */ new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".mts", ".cjs", ".cts"]);
var UnreadableIgnoreFileError = class extends Error {
  filePath;
  constructor(filePath) {
    super(`Cannot read ${filePath}. The ignore rules are unknown, so this run stopped and wrote no map.`);
    this.name = "UnreadableIgnoreFileError";
    this.filePath = filePath;
  }
};
function isOpenError(err) {
  const code = err?.code;
  return code === "EACCES" || code === "EPERM" || code === "EIO" || code === "ELOOP" || code === "EISDIR" || code === "ENOTDIR";
}
function compareLex5(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
function toPosixPath(relPath) {
  return relPath.split(path5.sep).join("/");
}
function isSupportedCodeFile(relPath) {
  const lower = relPath.toLowerCase();
  if (lower.endsWith(".d.ts") || lower.endsWith(".d.mts") || lower.endsWith(".d.cts")) {
    return false;
  }
  const ext = path5.extname(lower);
  return CODE_EXTENSIONS.has(ext);
}
function isIgnoredDirName(name, atTopLevel) {
  return ALWAYS_IGNORED_DIRS.has(name) || atTopLevel && TOP_LEVEL_IGNORED_DIRS.has(name);
}
function mapInputKind(relPath) {
  if (relPath.split("/").slice(0, -1).some((dir, index) => isIgnoredDirName(dir, index === 0)))
    return void 0;
  if (relPath.endsWith(".sql"))
    return "sql";
  if (relPath.endsWith(".prisma"))
    return "prisma";
  return isSupportedCodeFile(relPath) ? "code" : void 0;
}
async function scanRepositoryFiles(rootDir, maxFiles) {
  if (maxFiles !== void 0 && (!Number.isSafeInteger(maxFiles) || maxFiles < 0)) {
    throw new Error("maxFiles must be a non-negative whole number");
  }
  const resolvedRoot = path5.resolve(rootDir);
  const codeFiles = [];
  const prismaFiles = [];
  const sqlFiles = [];
  const packageJsonFiles = [];
  const babelConfigFiles = [];
  let skippedFolders = 0;
  const ignoredFolders = [];
  const unreadableFolders = [];
  const unreadableTsconfigs = [];
  const readableTsconfigDirs = [];
  let tsconfigOpenAttempts = 0;
  let ignoredFiles = 0;
  let skippedLinks = 0;
  let otherTypeFiles = 0;
  async function readRules(currentDir, relDir) {
    const relFile = relDir === "" ? ".gitignore" : `${relDir}/.gitignore`;
    try {
      const content = await readFile(path5.join(currentDir, ".gitignore"), "utf8");
      return parseGitignore(content, relDir);
    } catch (err) {
      if (isOpenError(err))
        throw new UnreadableIgnoreFileError(relFile);
      throw err;
    }
  }
  async function noteTsconfig(fullPath, rel, relDir) {
    tsconfigOpenAttempts++;
    try {
      await readFile(fullPath);
      readableTsconfigDirs.push(relDir === "" ? "." : relDir);
    } catch (err) {
      if (err.code === "ENOENT")
        return;
      if (isOpenError(err))
        unreadableTsconfigs.push(rel);
      else
        throw err;
    }
  }
  async function walk(currentDir, inheritedRules) {
    const entries = await readdir(currentDir, { withFileTypes: true }).catch((err) => {
      if (!isOpenError(err))
        throw err;
      const rel = toPosixPath(path5.relative(resolvedRoot, currentDir));
      unreadableFolders.push(rel === "" ? "." : rel);
      return void 0;
    });
    if (!entries)
      return;
    entries.sort((a, b) => compareLex5(a.name, b.name));
    const relDir = toPosixPath(path5.relative(resolvedRoot, currentDir));
    const hasGitignore = entries.some((e) => e.name === ".gitignore" && e.isFile());
    const rules = hasGitignore ? [...inheritedRules, ...await readRules(currentDir, relDir)] : inheritedRules;
    for (const entry of entries) {
      const fullPath = path5.join(currentDir, entry.name);
      const rel = toPosixPath(path5.relative(resolvedRoot, fullPath));
      if (entry.isDirectory()) {
        if (entry.name === ".git")
          continue;
        const fixedName = isIgnoredDirName(entry.name, relDir === "");
        const ignoredByFile = isIgnored(rules, rel, true);
        if (fixedName || ignoredByFile) {
          skippedFolders++;
          if (ignoredByFile)
            ignoredFolders.push(rel);
          continue;
        }
        await walk(fullPath, rules);
        continue;
      }
      if (isIgnored(rules, rel, false)) {
        ignoredFiles++;
        continue;
      }
      if (entry.name === "tsconfig.json") {
        await noteTsconfig(fullPath, rel, relDir);
      }
      if (entry.isSymbolicLink()) {
        skippedLinks++;
        continue;
      }
      if (!entry.isFile()) {
        otherTypeFiles++;
        continue;
      }
      const kind = mapInputKind(rel);
      if (BABEL_CONFIG_NAMES.has(entry.name))
        babelConfigFiles.push(rel);
      if (entry.name === "package.json") {
        packageJsonFiles.push(rel);
      } else if (kind === "prisma") {
        prismaFiles.push(rel);
      } else if (kind === "sql") {
        sqlFiles.push(rel);
      } else if (kind === "code") {
        codeFiles.push(rel);
      } else if (!SETTINGS_FILE_NAMES.has(entry.name)) {
        otherTypeFiles++;
      }
    }
  }
  await walk(resolvedRoot, []);
  codeFiles.sort(compareLex5);
  prismaFiles.sort(compareLex5);
  sqlFiles.sort(compareLex5);
  packageJsonFiles.sort(compareLex5);
  babelConfigFiles.sort(compareLex5);
  const totalFilesDiscovered = codeFiles.length + prismaFiles.length + sqlFiles.length;
  const droppedCodeFiles = maxFiles === void 0 ? 0 : Math.max(0, codeFiles.length - maxFiles);
  if (maxFiles !== void 0 && droppedCodeFiles > 0)
    codeFiles.length = maxFiles;
  return {
    codeFiles,
    prismaFiles,
    sqlFiles,
    packageJsonFiles,
    babelConfigFiles,
    totalFilesDiscovered,
    truncated: droppedCodeFiles > 0,
    droppedCodeFiles,
    skippedFolders,
    ignoredFolders: ignoredFolders.sort(compareLex5),
    unreadableFolders: unreadableFolders.sort(compareLex5),
    unreadableTsconfigs: unreadableTsconfigs.sort(compareLex5),
    readableTsconfigDirs,
    tsconfigOpenAttempts,
    ignoredFiles,
    skippedLinks,
    otherTypeFiles
  };
}

// ../packages/analyzer/dist/resolver.js
var AUTOMATIC_JSX_MODES = /* @__PURE__ */ new Set(["react-jsx", "react-jsxdev"]);
function toPosixPath2(p) {
  return p.split(path6.sep).join("/");
}
function findEntryInCodeSet(dirRel, candidates, codeFileSet) {
  for (const candidate of candidates) {
    const cleaned = candidate.replace(/^\.\//, "");
    const joined = dirRel ? `${dirRel}/${cleaned}` : cleaned;
    if (codeFileSet.has(joined)) {
      return joined;
    }
    const distMatch = cleaned.match(/^dist\/(.+?)(?:\.d\.ts|\.js|\.mjs|\.cjs)$/);
    if (distMatch?.[1]) {
      for (const ext of [".ts", ".tsx", ".mts", ".js", ".jsx"]) {
        const srcCandidate = dirRel ? `${dirRel}/src/${distMatch[1]}${ext}` : `src/${distMatch[1]}${ext}`;
        if (codeFileSet.has(srcCandidate)) {
          return srcCandidate;
        }
      }
    }
  }
  return null;
}
function extractExportTargets(exportsField) {
  const results = [];
  if (typeof exportsField === "string") {
    results.push(exportsField);
    return results;
  }
  if (!exportsField || typeof exportsField !== "object") {
    return results;
  }
  const obj = exportsField;
  const rootEntry = obj["."] ?? obj;
  if (typeof rootEntry === "string") {
    results.push(rootEntry);
  } else if (rootEntry && typeof rootEntry === "object") {
    const rec = rootEntry;
    for (const key of ["source", "import", "default", "types", "require"]) {
      const val = rec[key];
      if (typeof val === "string") {
        results.push(val);
      }
    }
  }
  return results;
}
var TSCONFIG_LOAD_ERROR = /Failed to load tsconfig "([^"]+)"/;
var ModuleResolver = class _ModuleResolver {
  rootDir;
  codeFileSet;
  resolver;
  /** Finds files by plain lookup, without tsconfig.json, for folders whose tsconfig.json cannot be read. */
  plainResolver;
  workspacePackages;
  unreadableTsconfigs = /* @__PURE__ */ new Set();
  readableTsconfigDirs = /* @__PURE__ */ new Set();
  unreadablePackageJsons = /* @__PURE__ */ new Set();
  constructor(rootDir, codeFileSet, workspacePackages) {
    this.rootDir = path6.resolve(rootDir);
    this.codeFileSet = codeFileSet;
    this.workspacePackages = workspacePackages;
    const options = {
      extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"],
      extensionAlias: {
        ".js": [".ts", ".tsx", ".js", ".jsx"],
        ".jsx": [".tsx", ".jsx"],
        ".mjs": [".mts", ".mjs"],
        ".cjs": [".cts", ".cjs"]
      },
      conditionNames: ["types", "import", "node", "default"],
      mainFields: ["module", "main"],
      builtinModules: true
    };
    this.resolver = new ResolverFactory({ ...options, tsconfig: "auto" });
    this.plainResolver = new ResolverFactory(options);
  }
  /** tsconfig.json files that could not be read, relative to the scanned root, in name order. */
  unreadableTsconfigFiles() {
    return [...this.unreadableTsconfigs].sort();
  }
  /** Takes the settings-file findings from the scan. Later lookups do not stat those folders again. */
  adoptScanFindings(unreadableTsconfigs, readableTsconfigDirs) {
    for (const file of unreadableTsconfigs)
      this.unreadableTsconfigs.add(file);
    for (const dir of readableTsconfigDirs)
      this.readableTsconfigDirs.add(dir);
  }
  unreadablePackageJsonFiles() {
    return [...this.unreadablePackageJsons].sort();
  }
  /** The nearest tsconfig.json cannot be opened, so resolution must not depend on it. */
  nearestTsconfigUnreadable(absFile) {
    let dir = path6.dirname(absFile);
    while (dir.startsWith(this.rootDir)) {
      const relDir = toPosixPath2(path6.relative(this.rootDir, dir));
      const relFile = relDir === "" ? "tsconfig.json" : `${relDir}/tsconfig.json`;
      if (this.unreadableTsconfigs.has(relFile))
        return true;
      if (this.readableTsconfigDirs.has(relDir === "" ? "." : relDir))
        return false;
      if (dir === this.rootDir)
        break;
      const parent = path6.dirname(dir);
      if (parent === dir)
        break;
      dir = parent;
    }
    return false;
  }
  /** Records the tsconfig.json named in a resolver error, and returns true when there is one. */
  noteTsconfigError(message) {
    const file = message ? TSCONFIG_LOAD_ERROR.exec(message)?.[1] : void 0;
    if (!file)
      return false;
    this.unreadableTsconfigs.add(toPosixPath2(path6.relative(this.rootDir, file)));
    return true;
  }
  static async create(rootDir, codeFiles, packageJsonFiles) {
    const absInput = path6.resolve(rootDir);
    const resolvedRoot = await realpath(absInput).catch(() => absInput);
    const codeFileSet = new Set(codeFiles);
    const workspacePackages = /* @__PURE__ */ new Map();
    const unreadablePackageJsons = [];
    for (const pkgRel of packageJsonFiles) {
      let raw;
      try {
        raw = await readFile2(path6.join(resolvedRoot, pkgRel), "utf8");
      } catch (err) {
        const code = err.code;
        if (code === "EACCES" || code === "EPERM" || code === "EIO" || code === "ELOOP" || code === "EISDIR" || code === "ENOTDIR") {
          unreadablePackageJsons.push(pkgRel);
          continue;
        }
        throw err;
      }
      try {
        const parsed = JSON.parse(raw);
        if (typeof parsed.name !== "string" || parsed.name.length === 0) {
          continue;
        }
        const dirRel = toPosixPath2(path6.dirname(pkgRel)).replace(/^\.$/, "");
        const candidates = [
          "src/index.ts",
          "src/index.tsx",
          "src/index.js",
          "index.ts",
          "index.tsx",
          "index.js",
          ...extractExportTargets(parsed.exports)
        ];
        if (typeof parsed.module === "string")
          candidates.push(parsed.module);
        if (typeof parsed.main === "string")
          candidates.push(parsed.main);
        const entryFileRel = findEntryInCodeSet(dirRel, candidates, codeFileSet);
        workspacePackages.set(parsed.name, {
          name: parsed.name,
          dirRel,
          entryFileRel
        });
      } catch {
      }
    }
    const resolver = new _ModuleResolver(resolvedRoot, codeFileSet, workspacePackages);
    for (const file of unreadablePackageJsons)
      resolver.unreadablePackageJsons.add(file);
    return resolver;
  }
  mapResolvedAbsToRepoFile(absPath) {
    const rel = toPosixPath2(path6.relative(this.rootDir, absPath));
    if (rel.startsWith("..") || path6.isAbsolute(rel)) {
      return null;
    }
    if (rel.includes("/node_modules/") || rel.startsWith("node_modules/")) {
      return null;
    }
    if (this.codeFileSet.has(rel)) {
      return rel;
    }
    const distMatch = rel.match(/^(.*?\/)?dist\/(.+?)(?:\.d\.ts|\.js|\.mjs|\.cjs)$/);
    if (distMatch) {
      const prefix = distMatch[1] ?? "";
      const stem = distMatch[2] ?? "";
      for (const ext of [".ts", ".tsx", ".mts", ".js", ".jsx"]) {
        const srcPath = `${prefix}src/${stem}${ext}`;
        if (this.codeFileSet.has(srcPath)) {
          return srcPath;
        }
      }
    }
    return null;
  }
  resolveWorkspaceSpecifier(specifier) {
    const pkgName = extractPackageName(specifier);
    if (!pkgName)
      return null;
    const ws = this.workspacePackages.get(pkgName);
    if (!ws)
      return null;
    if (specifier === pkgName) {
      return ws.entryFileRel;
    }
    const subpath = specifier.slice(pkgName.length + 1);
    const candidates = [
      `src/${subpath}.ts`,
      `src/${subpath}.tsx`,
      `src/${subpath}/index.ts`,
      `src/${subpath}/index.tsx`,
      `${subpath}.ts`,
      `${subpath}.tsx`,
      `${subpath}/index.ts`
    ];
    return findEntryInCodeSet(ws.dirRel, candidates, this.codeFileSet);
  }
  /** The folder of the workspace package with this name, relative to the root, or undefined. */
  workspacePackageDir(packageName) {
    return this.workspacePackages.get(packageName)?.dirRel;
  }
  /** The tsconfig.json that applies to the file, relative to the root, or undefined when none does. */
  nearestTsconfig(relPath) {
    try {
      const found = this.resolver.findTsconfigSync(path6.join(this.rootDir, relPath));
      const file = found?.tsconfigFilePaths[0];
      return file ? toPosixPath2(path6.relative(this.rootDir, file)) : void 0;
    } catch (err) {
      this.noteTsconfigError(err instanceof Error ? err.message : String(err));
      return void 0;
    }
  }
  typeScriptEmitOptions(relPath) {
    let options = {};
    try {
      const found = this.resolver.findTsconfigSync(path6.join(this.rootDir, relPath));
      options = found?.tsconfig.compilerOptions ?? {};
    } catch (err) {
      this.noteTsconfigError(err instanceof Error ? err.message : String(err));
      options = {};
    }
    const importsNotUsedAsValues = String(options.importsNotUsedAsValues ?? "").toLowerCase();
    const keepsValueImports = options.verbatimModuleSyntax === true || options.preserveValueImports === true || importsNotUsedAsValues === "preserve" || importsNotUsedAsValues === "error";
    const jsxMode = String(options.jsx ?? "").toLowerCase();
    const jsxFactoryNames = AUTOMATIC_JSX_MODES.has(jsxMode) ? [] : [
      String(options.jsxFactory ?? "React.createElement"),
      String(options.jsxFragmentFactory ?? "React.Fragment")
    ].map((name) => name.split(".")[0] ?? name);
    return { keepsValueImports, jsxFactoryNames: [...new Set(jsxFactoryNames)] };
  }
  resolve(fromRelPath, specifier) {
    if (specifier.startsWith("node:")) {
      return { kind: "builtin", name: specifier };
    }
    const workspaceFile = this.resolveWorkspaceSpecifier(specifier);
    if (workspaceFile) {
      return { kind: "internal", filePath: workspaceFile };
    }
    const absFromFile = path6.join(this.rootDir, fromRelPath);
    const plain = this.unreadableTsconfigs.size > 0 && this.nearestTsconfigUnreadable(absFromFile);
    let result = plain ? this.plainResolver.resolveFileSync(absFromFile, specifier) : this.resolver.resolveFileSync(absFromFile, specifier);
    if (!plain && this.noteTsconfigError(result.error)) {
      result = this.plainResolver.resolveFileSync(absFromFile, specifier);
    }
    if (result.builtin) {
      return { kind: "builtin", name: result.builtin.resolved };
    }
    let inRepository = false;
    if (result.path) {
      const repoFile = this.mapResolvedAbsToRepoFile(result.path);
      if (repoFile) {
        return { kind: "internal", filePath: repoFile };
      }
      const rel = toPosixPath2(path6.relative(this.rootDir, result.path));
      inRepository = !rel.startsWith("..") && !path6.isAbsolute(rel) && !rel.startsWith("node_modules/") && !rel.includes("/node_modules/");
    }
    const pkgName = extractPackageName(specifier);
    if (pkgName && isOutsidePackageSpecifier(specifier)) {
      return {
        kind: "external",
        packageName: pkgName,
        specifier,
        ...inRepository ? { inRepository: true } : {}
      };
    }
    return { kind: "unresolved", specifier };
  }
  isGeneratedEntry(fromFile, specifier, entries, target) {
    const matches = (candidate) => {
      const rel = toPosixPath2(path6.relative(this.rootDir, candidate));
      return entries.has(rel) || entries.has(path6.posix.join(rel, "index")) || isSupportedCodeFile(rel) && entries.has(rel.slice(0, -path6.posix.extname(rel).length));
    };
    if (target.kind === "internal")
      return matches(path6.join(this.rootDir, target.filePath));
    const importer = path6.join(this.rootDir, fromFile);
    if (specifier.startsWith("."))
      return matches(path6.resolve(path6.dirname(importer), specifier));
    let found;
    try {
      found = this.resolver.findTsconfigSync(importer);
    } catch (err) {
      this.noteTsconfigError(err instanceof Error ? err.message : String(err));
      return false;
    }
    const config = found?.tsconfig.compilerOptions;
    if (!config)
      return false;
    const paths = config.paths ?? {};
    const exact = paths[specifier];
    if (exact)
      return exact.length === 1 && !!exact[0] && matches(exact[0]);
    const patterns = Object.keys(paths).filter((key) => {
      const star2 = key.indexOf("*");
      return star2 >= 0 && specifier.startsWith(key.slice(0, star2)) && specifier.endsWith(key.slice(star2 + 1));
    }).sort((a, b) => b.indexOf("*") - a.indexOf("*"));
    const pattern = patterns[0];
    if (!pattern)
      return !!config.baseUrl && matches(path6.resolve(config.baseUrl, specifier));
    const replacements = paths[pattern];
    if (replacements?.length !== 1 || !replacements[0])
      return false;
    const star = pattern.indexOf("*");
    return matches(replacements[0].replace("*", () => specifier.slice(star, specifier.length - (pattern.length - star - 1))));
  }
};

// ../packages/analyzer/dist/sql-extractor.js
function sqlName(raw) {
  const parts = [...raw.trim().matchAll(SEGMENT)].map((m) => {
    const segment = m[0];
    if (segment.startsWith('"'))
      return segment.slice(1, -1).replaceAll('""', '"');
    if (segment.startsWith("`"))
      return segment.slice(1, -1).replaceAll("``", "`");
    if (segment.startsWith("["))
      return segment.slice(1, -1);
    return segment;
  });
  const name = parts.at(-1) ?? raw.trim();
  const schema = parts.length > 1 ? parts.at(-2) : void 0;
  return {
    name,
    qualified: schema !== void 0,
    ...schema && !DEFAULT_SCHEMAS.has(schema.toLowerCase()) ? { schema } : {}
  };
}
function tableName(name) {
  return name.schema ? `${name.schema}.${name.name}` : name.name;
}
function cleanSqlIdentifier(raw) {
  return tableName(sqlName(raw));
}
function isDownMigrationFile(filePath) {
  const base = filePath.slice(filePath.lastIndexOf("/") + 1);
  return base === "down.sql" || base.endsWith(".down.sql");
}
function dollarOpen(sql, index) {
  if (sql[index] !== "$")
    return void 0;
  if (index > 0 && /[A-Za-z0-9_]/.test(sql[index - 1] ?? ""))
    return void 0;
  if (sql[index + 1] === "$")
    return { tag: "$$", end: index + 2 };
  let end = index + 1;
  if (!/[A-Za-z_]/.test(sql[end] ?? ""))
    return void 0;
  end += 1;
  while (/[A-Za-z0-9_]/.test(sql[end] ?? ""))
    end += 1;
  if (sql[end] !== "$")
    return void 0;
  return { tag: sql.slice(index, end + 1), end: end + 1 };
}
function keywordAt(sql, index, word) {
  if (index > 0 && /[A-Za-z0-9_]/.test(sql[index - 1] ?? ""))
    return false;
  if (sql.slice(index, index + word.length).toLowerCase() !== word.toLowerCase())
    return false;
  return !/[A-Za-z0-9_]/.test(sql[index + word.length] ?? "");
}
function escapeStringAt(sql, quote) {
  const mark = sql[quote - 1];
  if (mark !== "E" && mark !== "e")
    return false;
  return !/[A-Za-z0-9_]/.test(sql[quote - 2] ?? "");
}
function readString(sql, quote, escapes) {
  let body = "";
  let i = quote + 1;
  while (i < sql.length) {
    if (escapes && sql[i] === "\\" && i + 1 < sql.length) {
      body += sql[i + 1] ?? "";
      i += 2;
      continue;
    }
    if (sql[i] === "'" && sql[i + 1] === "'") {
      body += "'";
      i += 2;
      continue;
    }
    if (sql[i] === "'")
      return { body, end: i + 1 };
    body += sql[i] ?? "";
    i += 1;
  }
  return { body, end: i };
}
function sqlForStatements(sql) {
  let out = "";
  let i = 0;
  let forward = true;
  let executedDollar;
  let pendingDo = false;
  let mysqlEscapes = false;
  const write = (text, keep) => {
    for (const ch of text)
      out += keep && forward ? ch : ch === "\n" ? "\n" : " ";
  };
  const blankTo = (end) => {
    write(sql.slice(i, end), false);
    i = end;
  };
  while (i < sql.length) {
    const ch = sql[i] ?? "";
    const next = sql[i + 1] ?? "";
    if (ch === "-" && next === "-" && /[\s]/.test(sql[i + 2] ?? "")) {
      const nl = sql.indexOf("\n", i);
      const end = nl === -1 ? sql.length : nl;
      const marker = /^--\s*(?:migrate:(up|down)|\+goose\s+(up|down))\b/i.exec(sql.slice(i, end));
      if (marker)
        forward = (marker[1] ?? marker[2] ?? "").toLowerCase() !== "down";
      blankTo(end);
      continue;
    }
    if (ch === "#") {
      const nl = sql.indexOf("\n", i);
      blankTo(nl === -1 ? sql.length : nl);
      continue;
    }
    if (ch === "[") {
      let end = i + 1;
      while (end < sql.length) {
        if (sql[end] === "]" && sql[end + 1] === "]") {
          end += 2;
          continue;
        }
        if (sql[end] === "]") {
          end += 1;
          break;
        }
        end += 1;
      }
      write(sql.slice(i, end), true);
      i = end;
      continue;
    }
    if (ch === "/" && next === "*") {
      let depth = 1;
      write(sql.slice(i, i + 2), false);
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth += 1;
          write(sql.slice(i, i + 2), false);
          i += 2;
          continue;
        }
        if (sql[i] === "*" && sql[i + 1] === "/") {
          depth -= 1;
          write(sql.slice(i, i + 2), false);
          i += 2;
          continue;
        }
        write(sql[i] ?? "", false);
        i += 1;
      }
      continue;
    }
    if (executedDollar && sql.startsWith(executedDollar, i) && (i === 0 || !/[A-Za-z0-9_]/.test(sql[i - 1] ?? ""))) {
      blankTo(i + executedDollar.length);
      executedDollar = void 0;
      continue;
    }
    const dollar = dollarOpen(sql, i);
    if (dollar) {
      if (pendingDo) {
        pendingDo = false;
        executedDollar = dollar.tag;
        blankTo(dollar.end);
        continue;
      }
      const close = sql.indexOf(dollar.tag, dollar.end);
      blankTo(close === -1 ? sql.length : close + dollar.tag.length);
      continue;
    }
    if (ch === "'") {
      const escapes = escapeStringAt(sql, i) || mysqlEscapes;
      if (pendingDo) {
        const body = readString(sql, i, escapes);
        out += sqlForStatements(body.body);
        i = body.end;
        pendingDo = false;
        continue;
      }
      const end = readString(sql, i, escapes).end;
      blankTo(end);
      continue;
    }
    if (ch === '"' || ch === "`") {
      const quote = ch;
      let end = i + 1;
      while (end < sql.length) {
        if (sql[end] === quote && sql[end + 1] === quote) {
          end += 2;
          continue;
        }
        if (sql[end] === quote) {
          end += 1;
          break;
        }
        end += 1;
      }
      write(sql.slice(i, end), true);
      if (quote === "`")
        mysqlEscapes = true;
      i = end;
      continue;
    }
    if (!executedDollar && keywordAt(sql, i, "DO")) {
      blankTo(i + 2);
      pendingDo = true;
      continue;
    }
    if (pendingDo && keywordAt(sql, i, "LANGUAGE")) {
      i += "LANGUAGE".length;
      while (/\s/.test(sql[i] ?? ""))
        i += 1;
      while (/[A-Za-z0-9_]/.test(sql[i] ?? ""))
        i += 1;
      continue;
    }
    write(ch, true);
    i += 1;
  }
  return out;
}
function countLinesUpTo2(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10)
      line += 1;
  }
  return line;
}
function findMatchingParen(sql, openParenIdx) {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = openParenIdx; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble)
      continue;
    if (ch === "(")
      depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0)
        return i;
    }
  }
  return -1;
}
function splitTopLevelCommas(body) {
  const segments = [];
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble)
      continue;
    if (ch === "(")
      depth += 1;
    else if (ch === ")")
      depth -= 1;
    else if (ch === "," && depth === 0) {
      segments.push(body.slice(start, i));
      start = i + 1;
    }
  }
  segments.push(body.slice(start));
  return segments;
}
var SEGMENT_PATTERN = '(?:"(?:[^"]|"")+"|`(?:[^`]|``)+`|\\[[^\\]]+\\]|[A-Za-z_][A-Za-z0-9_$]*)';
var SEGMENT = new RegExp(SEGMENT_PATTERN, "g");
var IDENT_PATTERN = `(?:${SEGMENT_PATTERN}(?:\\s*\\.\\s*${SEGMENT_PATTERN})?)`;
var DEFAULT_SCHEMAS = /* @__PURE__ */ new Set(["public", "dbo"]);
function extractSqlSchemas(files) {
  const tables = /* @__PURE__ */ new Map();
  const schemas = /* @__PURE__ */ new Map();
  let foreignKeys = [];
  for (const { filePath, sourceText } of files) {
    if (isDownMigrationFile(filePath))
      continue;
    for (const statement of sqlStatements(sourceText)) {
      switch (statement.kind) {
        case "create": {
          const sourceTableId = normalizeTableId(statement.table);
          if (!tables.has(sourceTableId)) {
            schemas.set(sourceTableId, statement.schema);
            tables.set(sourceTableId, {
              id: sourceTableId,
              name: statement.table,
              source: "sql",
              filePath
            });
          }
          for (const fk of statement.foreignKeys) {
            const targetTableId = normalizeTableId(fk.target);
            if (targetTableId !== sourceTableId) {
              foreignKeys.push({ sourceTableId, targetTableId, symbol: fk.symbol, line: fk.line });
            }
          }
          break;
        }
        case "foreignKey": {
          const sourceTableId = normalizeTableId(statement.table);
          const targetTableId = normalizeTableId(statement.target);
          if (targetTableId !== sourceTableId) {
            foreignKeys.push({
              sourceTableId,
              targetTableId,
              symbol: statement.symbol,
              line: statement.line
            });
          }
          break;
        }
        case "drop": {
          const dropped = new Set(statement.tables.map(normalizeTableId));
          for (const id of dropped)
            tables.delete(id);
          foreignKeys = foreignKeys.filter((fk) => !dropped.has(fk.sourceTableId));
          break;
        }
        case "rename": {
          const fromId = normalizeTableId(statement.from);
          const table = tables.get(fromId);
          if (!table)
            break;
          const target = statement.to;
          const name = tableName(target.qualified ? target : { ...target, schema: schemas.get(fromId) });
          const toId = normalizeTableId(name);
          tables.delete(fromId);
          schemas.set(toId, target.qualified ? target.schema : schemas.get(fromId));
          tables.set(toId, { ...table, id: toId, name });
          foreignKeys = foreignKeys.flatMap((fk) => {
            const moved = {
              ...fk,
              sourceTableId: fk.sourceTableId === fromId ? toId : fk.sourceTableId,
              targetTableId: fk.targetTableId === fromId ? toId : fk.targetTableId
            };
            return moved.sourceTableId === moved.targetTableId ? [] : [moved];
          });
        }
      }
    }
  }
  return { tables: [...tables.values()], foreignKeys };
}
function sqlStatements(sourceText) {
  const cleaned = sqlForStatements(sourceText);
  const found = [];
  const createTableRegex = new RegExp(`\\bCREATE\\s+(?:(?:GLOBAL|LOCAL)\\s+)?(?:TEMP(?:ORARY)?\\s+|UNLOGGED\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${IDENT_PATTERN})\\s*\\(`, "gi");
  for (const match of cleaned.matchAll(createTableRegex)) {
    const rawTableName = match[1];
    const matchIndex = match.index;
    if (!rawTableName || matchIndex === void 0)
      continue;
    const name = sqlName(rawTableName);
    const statement = {
      kind: "create",
      table: tableName(name),
      ...name.schema ? { schema: name.schema } : {},
      foreignKeys: []
    };
    found.push({ index: matchIndex, statement });
    const openParenIdx = matchIndex + match[0].length - 1;
    const closeParenIdx = findMatchingParen(cleaned, openParenIdx);
    if (closeParenIdx === -1)
      continue;
    const body = cleaned.slice(openParenIdx + 1, closeParenIdx);
    const baseLine = countLinesUpTo2(cleaned, openParenIdx);
    const clauses = splitTopLevelCommas(body);
    for (const clause of clauses) {
      const trimmed = clause.trim();
      if (!trimmed)
        continue;
      const fkRegex = new RegExp(`(?:CONSTRAINT\\s+${IDENT_PATTERN}\\s+)?FOREIGN\\s+KEY\\s*\\(([^)]+)\\)\\s*REFERENCES\\s+(${IDENT_PATTERN})`, "i");
      const fkMatch = trimmed.match(fkRegex);
      if (fkMatch?.[1] && fkMatch[2]) {
        statement.foreignKeys.push({
          target: cleanSqlIdentifier(fkMatch[2]),
          symbol: cleanSqlIdentifier(fkMatch[1].split(",")[0] ?? "fk"),
          line: baseLine
        });
        continue;
      }
      const inlineRefRegex = new RegExp(`^(${IDENT_PATTERN})\\s+[\\s\\S]*?\\bREFERENCES\\s+(${IDENT_PATTERN})`, "i");
      const inlineMatch = trimmed.match(inlineRefRegex);
      if (inlineMatch?.[1] && inlineMatch[2]) {
        statement.foreignKeys.push({
          target: cleanSqlIdentifier(inlineMatch[2]),
          symbol: cleanSqlIdentifier(inlineMatch[1]),
          line: baseLine
        });
      }
    }
  }
  const alterFkRegex = new RegExp(`\\bALTER\\s+TABLE\\s+(?:ONLY\\s+)?(${IDENT_PATTERN})\\s+ADD\\s+(?:CONSTRAINT\\s+${IDENT_PATTERN}\\s+)?FOREIGN\\s+KEY\\s*\\(([^)]+)\\)\\s*REFERENCES\\s+(${IDENT_PATTERN})`, "gi");
  for (const match of cleaned.matchAll(alterFkRegex)) {
    const rawSource = match[1];
    const rawCol = match[2];
    const rawTarget = match[3];
    const matchIndex = match.index;
    if (!rawSource || !rawCol || !rawTarget || matchIndex === void 0)
      continue;
    found.push({
      index: matchIndex,
      statement: {
        kind: "foreignKey",
        table: cleanSqlIdentifier(rawSource),
        target: cleanSqlIdentifier(rawTarget),
        symbol: cleanSqlIdentifier(rawCol.split(",")[0] ?? "fk"),
        line: countLinesUpTo2(cleaned, matchIndex)
      }
    });
  }
  const dropRegex = new RegExp(`\\bDROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(${IDENT_PATTERN}(?:\\s*,\\s*${IDENT_PATTERN})*)`, "gi");
  for (const match of cleaned.matchAll(dropRegex)) {
    if (!match[1] || match.index === void 0)
      continue;
    const names = [...match[1].matchAll(new RegExp(IDENT_PATTERN, "g"))].map((m) => cleanSqlIdentifier(m[0]));
    found.push({ index: match.index, statement: { kind: "drop", tables: names } });
  }
  const alterRenameRegex = new RegExp(`\\bALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(${IDENT_PATTERN})\\s+RENAME\\s+(?:TO|AS)\\s+(${IDENT_PATTERN})`, "gi");
  for (const match of cleaned.matchAll(alterRenameRegex)) {
    if (!match[1] || !match[2] || match.index === void 0)
      continue;
    found.push({
      index: match.index,
      statement: {
        kind: "rename",
        from: cleanSqlIdentifier(match[1]),
        to: sqlName(match[2])
      }
    });
  }
  const pair = `(${IDENT_PATTERN})\\s+TO\\s+(${IDENT_PATTERN})`;
  const pairs = `${IDENT_PATTERN}\\s+TO\\s+${IDENT_PATTERN}`;
  const renameTableRegex = new RegExp(`\\bRENAME\\s+TABLE\\s+(${pairs}(?:\\s*,\\s*${pairs})*)`, "gi");
  for (const match of cleaned.matchAll(renameTableRegex)) {
    if (!match[1] || match.index === void 0)
      continue;
    for (const [, from, to] of match[1].matchAll(new RegExp(pair, "gi"))) {
      if (!from || !to)
        continue;
      found.push({
        index: match.index,
        statement: { kind: "rename", from: cleanSqlIdentifier(from), to: sqlName(to) }
      });
    }
  }
  return found.sort((a, b) => a.index - b.index).map((entry) => entry.statement);
}

// ../packages/analyzer/dist/analyze.js
var ANALYZER_VERSION = package_default.version;
function leadingVersion(segment) {
  const match = /^(\d+)/.exec(segment);
  return match?.[1] ? BigInt(match[1]) : void 0;
}
function compareSqlMigrationOrder(a, b) {
  const left = a.split("/");
  const right = b.split("/");
  const count = Math.max(left.length, right.length);
  for (let i = 0; i < count; i += 1) {
    const x = left[i] ?? "";
    const y = right[i] ?? "";
    const xn = leadingVersion(x);
    const yn = leadingVersion(y);
    if (xn !== void 0 && yn !== void 0 && xn !== yn)
      return xn < yn ? -1 : 1;
    if (x !== y)
      return x < y ? -1 : 1;
  }
  return 0;
}
var LIVE_SECRET_GUARD = /\b(?:sk_live_|rk_live_|gh[pousr]_|github_pat_|AIza[0-9A-Za-z_-]{20}|AKIA[0-9A-Z]{16})|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
function maskSecretDisplayName(symbol) {
  const masked = symbol.replace(/(?:\b(?:sk_live_|rk_live_|gh[pousr]_|github_pat_|AIza[0-9A-Za-z_-]{20}|AKIA[0-9A-Z]{16})[A-Za-z0-9_+/=-]*)|-----BEGIN [A-Z ]*PRIVATE KEY-----/g, "[redacted]");
  const cleaned = masked.trim();
  return cleaned.length > 0 ? cleaned : "[redacted]";
}
function directoryOf(filePath) {
  const slash = filePath.lastIndexOf("/");
  return slash === -1 ? "" : filePath.slice(0, slash);
}
function nearestBasePath(routeFile, configs) {
  let dir = directoryOf(routeFile);
  for (; ; ) {
    const found = configs.get(dir);
    if (found !== void 0)
      return found;
    if (dir === "")
      return void 0;
    const slash = dir.lastIndexOf("/");
    dir = slash === -1 ? "" : dir.slice(0, slash);
  }
}
function withBasePath(basePath, pattern) {
  if (!basePath)
    return pattern;
  const rest = pattern === "/" ? "" : pattern;
  return `${basePath}${rest}`;
}
function rootLayoutProject(layoutFile) {
  const src = layoutFile.match(/^(?:(.+)\/)?src\/app\/layout\.(?:t|j)sx?$/i);
  if (src)
    return src[1] ?? "";
  const root = layoutFile.match(/^(?:(.+)\/)?app\/layout\.(?:t|j)sx?$/i);
  if (root)
    return root[1] ?? "";
  return null;
}
function routeCoveredByLayout(routeFile, layoutFile) {
  const project = rootLayoutProject(layoutFile);
  if (project !== null) {
    if (project === "") {
      return !routeFile.startsWith("apps/") && !routeFile.startsWith("packages/");
    }
    return routeFile === project || routeFile.startsWith(`${project}/`);
  }
  const dir = directoryOf(layoutFile);
  const routeDir = directoryOf(routeFile);
  return routeDir === dir || routeDir.startsWith(`${dir}/`);
}
function routeClaimsHost(routeFile, host, layouts) {
  for (const layout of layouts) {
    if (!routeCoveredByLayout(routeFile, layout.filePath))
      continue;
    if (layout.hosts.has(host))
      return true;
  }
  return false;
}
function addEdge(edges, params) {
  if (params.source === params.target)
    return;
  const rawSymbol = params.symbol.trim();
  if (!rawSymbol)
    return;
  const cleanSymbol = maskSecretDisplayName(rawSymbol);
  const id = `${params.source}->${params.target}:${params.kind}`;
  const existing = edges.get(id);
  if (existing) {
    existing.symbols.add(cleanSymbol);
    existing.typeOnly = existing.typeOnly && params.typeOnly === true;
    if (params.kind === "db_query" && params.confidence === "inferred") {
      existing.confidence = "inferred";
    } else if (params.kind !== "db_query" && params.confidence === "deterministic") {
      existing.confidence = "deterministic";
    }
    if (params.line !== void 0 && (existing.line === void 0 || params.line < existing.line)) {
      existing.line = params.line;
    }
  } else {
    edges.set(id, {
      source: params.source,
      target: params.target,
      kind: params.kind,
      confidence: params.confidence,
      symbols: /* @__PURE__ */ new Set([cleanSymbol]),
      ...params.line !== void 0 ? { line: params.line } : {},
      typeOnly: params.typeOnly === true
    });
  }
}
function isRuntimeImport(imp) {
  if (imp.isTypeOnly)
    return false;
  if (imp.isSideEffect)
    return true;
  if (imp.isNamespace && imp.namespaceUsedOnlyAsType !== true)
    return true;
  return imp.bindings.some((b) => !b.isType && b.usedOnlyAsType !== true);
}
function serverClientMembers(sdkId, members) {
  const exports = serverClientExports(sdkId);
  if (!exports || !members)
    return [];
  return members.filter((m) => exports.includes(m));
}
async function babelConfigAboveRoot(rootDir) {
  const exists = (file) => access(file).then(() => true, () => false);
  let dir = rootDir;
  while (true) {
    const parent = path7.dirname(dir);
    if (await exists(path7.join(dir, ".git")))
      return false;
    if (parent === dir)
      return false;
    dir = parent;
    const hits = await Promise.all(BABEL_CONFIG_FILES.map((name) => exists(path7.join(dir, name))));
    if (hits.some(Boolean))
      return true;
  }
}
function buildEnvSummary(envKeys) {
  const safeKeys = envKeys.filter((k) => k.length > 0 && !LIVE_SECRET_GUARD.test(k));
  if (safeKeys.length === 0)
    return void 0;
  const prefix = "Env keys: ";
  const joined = `${prefix}${safeKeys.join(", ")}`;
  return joined.length <= 400 ? joined : `${joined.slice(0, 397)}...`;
}
async function analyzeRepositoryWithCoverage(options) {
  const resolvedInput = path7.resolve(options.rootDir);
  const rootDir = await realpath2(resolvedInput).catch(() => resolvedInput);
  const scanned = await scanRepositoryFiles(rootDir, options.maxFiles);
  const moduleResolver = await ModuleResolver.create(rootDir, scanned.codeFiles, scanned.packageJsonFiles);
  moduleResolver.adoptScanFindings(scanned.unreadableTsconfigs, scanned.readableTsconfigDirs);
  const unreadableFiles = [];
  const modules = /* @__PURE__ */ new Map();
  const usesBabel = scanned.babelConfigFiles.length > 0 || await babelConfigAboveRoot(rootDir);
  const readSource = async (relPath) => {
    try {
      return await readFile3(path7.join(rootDir, relPath), "utf8");
    } catch (err) {
      const code = err.code;
      if (code === "EACCES" || code === "EPERM" || code === "EISDIR" || code === "ELOOP" || code === "ENOTDIR" || code === "ENOENT" || code === "EIO") {
        unreadableFiles.push(relPath);
        return void 0;
      }
      throw err;
    }
  };
  const parseFile = async (relPath, resolveDialect = tableDialect) => {
    const sourceText = await readSource(relPath);
    if (sourceText === void 0)
      return void 0;
    return extractModuleInfo(relPath, sourceText, moduleResolver.typeScriptEmitOptions(relPath), { typeofWindow: !usesBabel, nextRuntime: !usesBabel }, resolveDialect);
  };
  for (const relPath of scanned.codeFiles) {
    const parsed = await parseFile(relPath);
    if (parsed)
      modules.set(relPath, parsed);
  }
  const allTables = /* @__PURE__ */ new Map();
  const allForeignKeys = [];
  const prismaDelegateToTableId = /* @__PURE__ */ new Map();
  const generatedEntries = /* @__PURE__ */ new Set();
  const prismaSources = [];
  for (const prismaRel of scanned.prismaFiles) {
    const content = await readSource(prismaRel);
    if (content === void 0)
      continue;
    prismaSources.push({ filePath: prismaRel, sourceText: content });
  }
  const prismaResult = extractPrismaSchemas(prismaSources);
  for (const entry of prismaResult.clientEntries)
    generatedEntries.add(entry);
  for (const table of prismaResult.tables) {
    if (table.modelName) {
      const delegate = table.modelName.charAt(0).toLowerCase() + table.modelName.slice(1);
      const previous = prismaDelegateToTableId.get(delegate);
      prismaDelegateToTableId.set(delegate, previous === void 0 || previous === table.id ? table.id : null);
    }
    if (!allTables.has(table.id)) {
      allTables.set(table.id, table);
    }
  }
  allForeignKeys.push(...prismaResult.foreignKeys);
  const barrelResolver = new BarrelSymbolResolver(modules, moduleResolver);
  const externalReExports = /* @__PURE__ */ new Map();
  const externalStarExports = /* @__PURE__ */ new Map();
  for (const [filePath, mod] of modules) {
    for (const re of mod.reExports) {
      if (re.isType || moduleResolver.resolve(filePath, re.specifier).kind !== "external")
        continue;
      const exportsOwnImport = mod.imports.some((imp) => imp.specifier === re.specifier && imp.bindings.some((b) => b.importedName === re.importedName));
      if (exportsOwnImport)
        continue;
      const named = externalReExports.get(filePath) ?? /* @__PURE__ */ new Map();
      named.set(re.exportedName, [re.specifier, re.importedName]);
      externalReExports.set(filePath, named);
    }
    for (const star of mod.starExports) {
      if (star.isType || moduleResolver.resolve(filePath, star.specifier).kind !== "external")
        continue;
      const stars = externalStarExports.get(filePath) ?? [];
      stars.push({
        specifier: star.specifier,
        ...star.namespaceAlias ? { alias: star.namespaceAlias } : {}
      });
      externalStarExports.set(filePath, stars);
    }
  }
  const findReExportedPackageExport = (filePath, name, visited = /* @__PURE__ */ new Set()) => {
    const key = `${filePath}::${name}`;
    if (visited.has(key))
      return [];
    visited.add(key);
    const named = externalReExports.get(filePath)?.get(name);
    if (named) {
      const [specifier, importedName] = named;
      const sdk = specifier ? matchExternalSdk(specifier) : void 0;
      return sdk && importedName ? [{ sdk, importedName, viaFile: filePath }] : [];
    }
    const mod = modules.get(filePath);
    const localReExport = mod?.reExports.find((re) => re.exportedName === name && !re.isType);
    if (localReExport) {
      const target = moduleResolver.resolve(filePath, localReExport.specifier);
      return target.kind === "internal" ? findReExportedPackageExport(target.filePath, localReExport.importedName, visited) : [];
    }
    const found = [];
    for (const star of externalStarExports.get(filePath) ?? []) {
      if (star.alias !== void 0 ? star.alias !== name : name === "default")
        continue;
      const sdk = matchExternalSdk(star.specifier);
      if (sdk)
        found.push({ sdk, importedName: star.alias !== void 0 ? "*" : name, viaFile: filePath });
    }
    if (name !== "default") {
      for (const star of barrelResolver.getEntry(filePath)?.starExports ?? []) {
        if (star.isType || star.namespaceAlias)
          continue;
        found.push(...findReExportedPackageExport(star.targetFile, name, visited));
      }
    }
    return found;
  };
  const factories = new DatabaseOrigins(modules, moduleResolver, generatedEntries);
  for (const [file, mod] of modules) {
    const resolveDialect = (ref) => {
      const origin = ref && factories.resolve(file, ref);
      if (origin?.kind === "package")
        return tableDialect({ ...origin, specifier: origin.source });
    };
    if (mod.schemaFactoryRefs.some((ref) => resolveDialect(ref) !== tableDialect(ref))) {
      const parsed = await parseFile(file, resolveDialect);
      if (parsed)
        modules.set(file, parsed);
    }
  }
  const drizzleResult = extractDrizzleSchemas(modules, moduleResolver, barrelResolver);
  for (const table of drizzleResult.tables) {
    if (!allTables.has(table.id)) {
      allTables.set(table.id, table);
    }
  }
  allForeignKeys.push(...drizzleResult.foreignKeys);
  const sqlSources = [];
  for (const sqlRel of scanned.sqlFiles) {
    const content = await readSource(sqlRel);
    if (content === void 0)
      continue;
    sqlSources.push({ filePath: sqlRel, sourceText: content });
  }
  sqlSources.sort((a, b) => compareSqlMigrationOrder(a.filePath, b.filePath));
  const sqlResult = extractSqlSchemas(sqlSources);
  for (const table of sqlResult.tables) {
    if (!allTables.has(table.id)) {
      allTables.set(table.id, table);
    }
  }
  allForeignKeys.push(...sqlResult.foreignKeys);
  const nodeMap = /* @__PURE__ */ new Map();
  const apiRoutes = [];
  const serverActionFileSet = /* @__PURE__ */ new Set();
  for (const [filePath, mod] of modules) {
    const isPureBarrel = barrelResolver.isPureBarrel(filePath);
    const classification = classifyCodeFile(mod, isPureBarrel);
    const nodeId = `file:${filePath}`;
    const envSummary = buildEnvSummary(mod.envKeys);
    const hasServerOnlyMark = mod.imports.some((imp) => imp.specifier === "server-only" && imp.isSideEffect || isNodeModuleWithoutBrowserBuild(imp.specifier) && isRuntimeImport(imp) && !imp.droppedFromBrowserBuild) || mod.dynamicImports.some((dyn) => !dyn.droppedFromBrowserBuild && isNodeModuleWithoutBrowserBuild(dyn.specifier)) || [...mod.reExports, ...mod.starExports].some((re) => !re.isType && isNodeModuleWithoutBrowserBuild(re.specifier));
    if (classification.kind === "server_action") {
      serverActionFileSet.add(filePath);
    }
    if (classification.kind === "api_route" && classification.apiRoutePattern) {
      apiRoutes.push({
        nodeId,
        pattern: classification.apiRoutePattern,
        filePath
      });
    }
    const exportedSymbols = [
      ...new Set(mod.allExportedSymbols.filter((s) => s.length > 0).map((s) => maskSecretDisplayName(s)))
    ].sort();
    const node = {
      id: nodeId,
      label: classification.label,
      kind: classification.kind,
      lane: classification.lane,
      filePath,
      domainId: classification.domainId,
      appId: classification.appId,
      exportedSymbols,
      loc: mod.loc,
      ...mod.directive ? { directive: mod.directive } : {},
      ...classification.kind === "api_route" && mod.httpMethods.length > 0 ? { httpMethods: mod.httpMethods } : {},
      ...classification.isUtility ? { isUtility: true } : {},
      ...hasServerOnlyMark ? { serverOnly: true } : {},
      ...envSummary ? { summary: envSummary } : {}
    };
    nodeMap.set(nodeId, node);
  }
  const edges = /* @__PURE__ */ new Map();
  const unmatchedPackages = /* @__PURE__ */ new Set();
  for (const table of allTables.values()) {
    nodeMap.set(table.id, {
      id: table.id,
      label: table.name,
      kind: "db_table",
      lane: "data",
      filePath: table.filePath,
      exportedSymbols: []
    });
  }
  for (const fk of allForeignKeys) {
    if (!nodeMap.has(fk.sourceTableId) || !nodeMap.has(fk.targetTableId)) {
      continue;
    }
    addEdge(edges, {
      source: fk.sourceTableId,
      target: fk.targetTableId,
      kind: "fk_relation",
      confidence: "deterministic",
      symbol: fk.symbol,
      ...fk.line !== void 0 ? { line: fk.line } : {}
    });
  }
  const ensureExternalSdkNode = (sdk) => {
    if (!nodeMap.has(sdk.id)) {
      nodeMap.set(sdk.id, {
        id: sdk.id,
        label: sdk.label,
        kind: "external_sdk",
        lane: "external",
        exportedSymbols: []
      });
    }
  };
  const basePaths = /* @__PURE__ */ new Map();
  const layoutHosts = [];
  for (const [configPath, configMod] of modules) {
    if (configMod.hasNextConfig) {
      basePaths.set(directoryOf(configPath), configMod.configuredBasePath ?? "");
    }
    if (configMod.originHosts && configMod.originHosts.length > 0) {
      layoutHosts.push({ filePath: configPath, hosts: new Set(configMod.originHosts) });
    }
  }
  const databaseOrigins = new DatabaseOrigins(modules, moduleResolver, generatedEntries);
  databaseOrigins.connectImportedCalls();
  let unlinkedDatabaseCalls = 0;
  for (const [filePath, mod] of modules) {
    const sourceNodeId = `file:${filePath}`;
    const possible = /* @__PURE__ */ new Set();
    const linked = /* @__PURE__ */ new Set();
    for (const call of mod.rawDatabaseCalls) {
      if (databaseOrigins.resolve(filePath, call.client, call.library === "prisma" ? isPrismaClient : isDrizzleClient))
        possible.add(call.start);
    }
    for (const call of mod.prismaCalls) {
      const receiver = call.client ?? mod.parameterReceivers.get(call.start);
      let origin = receiver && databaseOrigins.resolve(filePath, receiver, (candidate) => isPrismaClient(candidate) || isDrizzleRelationalRoot(candidate));
      let model = call.modelDelegate;
      if (call.delegate) {
        const delegate = databaseOrigins.resolve(filePath, call.delegate, (candidate) => {
          const base = { ...candidate, steps: candidate.steps.slice(0, -1) };
          return isPrismaClient(base) || isDrizzleRelationalRoot(base);
        });
        const member = delegate?.steps.at(-1);
        if (!delegate || !member?.startsWith("."))
          continue;
        origin = { ...delegate, steps: delegate.steps.slice(0, -1) };
        model = member.slice(1);
      }
      const client = isPrismaClient(origin);
      const relational = origin !== void 0 && isDrizzleRelationalRoot(origin);
      const relationalTables = origin && relational ? databaseOrigins.relationalTables(origin, model) : [];
      const table = client ? prismaDelegateToTableId.get(model) : void 0;
      if (client || relational || prismaDelegateToTableId.has(model))
        possible.add(call.start);
      if (table) {
        const symbol = call.operation ? `${model}.${call.operation}` : model;
        linked.add(call.start);
        addEdge(edges, {
          source: sourceNodeId,
          target: table,
          kind: "db_query",
          confidence: origin?.conditional ? "inferred" : "deterministic",
          symbol,
          line: call.line
        });
      }
      for (const relationalTable of relationalTables) {
        const symbol = call.operation ? `${model}.${call.operation}` : model;
        linked.add(call.start);
        addEdge(edges, {
          source: sourceNodeId,
          target: relationalTable.source,
          kind: "db_query",
          confidence: origin?.conditional || relationalTable.conditional ? "inferred" : "deterministic",
          symbol,
          line: call.line
        });
      }
    }
    for (const call of mod.drizzleCalls) {
      const receiver = call.receiver && databaseOrigins.resolve(filePath, call.receiver, (candidate) => isDrizzleQuery(candidate, call.operation));
      const table = call.table && databaseOrigins.resolve(filePath, call.table);
      const query = isDrizzleQuery(receiver, call.operation);
      if (query || table?.kind === "table")
        possible.add(call.start);
      if (query && table?.kind === "table" && !table.steps.length) {
        linked.add(call.start);
        addEdge(edges, {
          source: sourceNodeId,
          target: table.source,
          kind: "db_query",
          confidence: receiver?.conditional || table.conditional ? "inferred" : "deterministic",
          symbol: table.name,
          line: call.line
        });
      }
    }
    unlinkedDatabaseCalls += possible.size - linked.size;
    const addServerClientUseThroughReExport = (source, linkedFile, originFile, originName, localName, accessedMembers, line) => {
      for (const { sdk, importedName, viaFile } of findReExportedPackageExport(originFile, originName)) {
        if (viaFile === linkedFile && serverClientExports(sdk.id) === void 0)
          continue;
        const base = importedName === "default" || importedName === "*" ? localName : importedName;
        const symbols = [base, ...serverClientMembers(sdk.id, accessedMembers)];
        if (!isServerClientUse(sdk.id, symbols))
          continue;
        ensureExternalSdkNode(sdk);
        for (const symbol of symbols) {
          addEdge(edges, {
            source,
            target: sdk.id,
            kind: "sdk_call",
            confidence: "deterministic",
            symbol,
            line,
            typeOnly: false
          });
        }
      }
    };
    for (const imp of mod.imports) {
      if (imp.isTypeOnly) {
        continue;
      }
      const runtimeBindings = imp.bindings.filter((b) => !b.isType);
      const hasRuntimeNamespaceOrSideEffect = imp.isNamespace || imp.isSideEffect;
      if (!hasRuntimeNamespaceOrSideEffect && runtimeBindings.length === 0) {
        continue;
      }
      const resolved = moduleResolver.resolve(filePath, imp.specifier);
      if (resolved.kind === "internal") {
        if (hasRuntimeNamespaceOrSideEffect) {
          const targetNodeId = `file:${resolved.filePath}`;
          if (nodeMap.has(targetNodeId)) {
            const edgeKind = serverActionFileSet.has(resolved.filePath) ? "server_action_call" : "import";
            addEdge(edges, {
              source: sourceNodeId,
              target: targetNodeId,
              kind: edgeKind,
              confidence: "deterministic",
              symbol: imp.namespaceLocalName ?? "*",
              line: imp.line,
              typeOnly: imp.namespaceUsedOnlyAsType === true
            });
          }
        }
        if (imp.isNamespace && imp.namespaceUsedOnlyAsType !== true) {
          for (const member of imp.namespaceAccessedMembers ?? []) {
            const origin = barrelResolver.resolveSymbolOrigin(resolved.filePath, member);
            addServerClientUseThroughReExport(sourceNodeId, resolved.filePath, origin.filePath, origin.symbolName, member, void 0, imp.line);
          }
        }
        for (const binding of runtimeBindings) {
          const origin = barrelResolver.resolveSymbolOrigin(resolved.filePath, binding.importedName);
          const targetNodeId = `file:${origin.filePath}`;
          if (nodeMap.has(targetNodeId)) {
            const edgeKind = serverActionFileSet.has(origin.filePath) ? "server_action_call" : "import";
            addEdge(edges, {
              source: sourceNodeId,
              target: targetNodeId,
              kind: edgeKind,
              confidence: "deterministic",
              symbol: binding.importedName === "default" ? binding.localName : binding.importedName,
              line: imp.line,
              typeOnly: binding.usedOnlyAsType === true
            });
          }
          if (binding.usedOnlyAsType !== true) {
            addServerClientUseThroughReExport(sourceNodeId, origin.filePath, origin.filePath, origin.symbolName, binding.localName, binding.accessedMembers, imp.line);
          }
        }
      } else if (resolved.kind === "external") {
        const sdk = matchExternalSdk(imp.specifier);
        if (sdk) {
          const symbols = runtimeBindings.length > 0 ? runtimeBindings.flatMap((b) => [
            {
              name: b.importedName === "default" ? b.localName : b.importedName,
              typeOnly: b.usedOnlyAsType === true
            },
            ...serverClientMembers(sdk.id, b.accessedMembers).map((name) => ({
              name,
              typeOnly: b.usedOnlyAsType === true
            }))
          ]) : [
            {
              name: imp.namespaceLocalName ?? resolved.packageName,
              typeOnly: imp.namespaceUsedOnlyAsType === true
            },
            ...serverClientMembers(sdk.id, imp.namespaceAccessedMembers).map((name) => ({
              name,
              typeOnly: imp.namespaceUsedOnlyAsType === true
            }))
          ];
          ensureExternalSdkNode(sdk);
          for (const sym of symbols) {
            addEdge(edges, {
              source: sourceNodeId,
              target: sdk.id,
              kind: "sdk_call",
              confidence: "deterministic",
              symbol: sym.name,
              line: imp.line,
              typeOnly: sym.typeOnly
            });
          }
        } else if (!resolved.inRepository && isRuntimeImport(imp)) {
          unmatchedPackages.add(resolved.packageName);
        }
      }
    }
    for (const re of [
      ...mod.reExports.map((r) => ({ ...r, symbol: r.importedName })),
      ...mod.starExports.map((r) => ({ ...r, symbol: "*" }))
    ]) {
      if (re.isType)
        continue;
      const resolved = moduleResolver.resolve(filePath, re.specifier);
      if (resolved.kind !== "external")
        continue;
      const sdk = matchExternalSdk(re.specifier);
      if (!sdk && !resolved.inRepository)
        unmatchedPackages.add(resolved.packageName);
      if (!sdk || serverClientExports(sdk.id) !== void 0 || !isServerClientUse(sdk.id, []))
        continue;
      ensureExternalSdkNode(sdk);
      addEdge(edges, {
        source: sourceNodeId,
        target: sdk.id,
        kind: "sdk_call",
        confidence: "deterministic",
        symbol: re.symbol,
        line: re.line,
        typeOnly: false
      });
    }
    for (const dyn of mod.dynamicImports) {
      const resolved = moduleResolver.resolve(filePath, dyn.specifier);
      if (resolved.kind === "internal") {
        const targetNodeId = `file:${resolved.filePath}`;
        if (nodeMap.has(targetNodeId)) {
          addEdge(edges, {
            source: sourceNodeId,
            target: targetNodeId,
            kind: serverActionFileSet.has(resolved.filePath) ? "server_action_call" : "import",
            confidence: "deterministic",
            symbol: "import()",
            line: dyn.line
          });
        }
      } else if (resolved.kind === "external") {
        const sdk = matchExternalSdk(dyn.specifier);
        if (sdk) {
          ensureExternalSdkNode(sdk);
          addEdge(edges, {
            source: sourceNodeId,
            target: sdk.id,
            kind: "sdk_call",
            confidence: "deterministic",
            symbol: resolved.packageName,
            line: dyn.line
          });
        } else if (!resolved.inRepository) {
          unmatchedPackages.add(resolved.packageName);
        }
      }
    }
    if (!barrelResolver.isPureBarrel(filePath)) {
      const barrelEntry = barrelResolver.getEntry(filePath);
      if (barrelEntry) {
        for (const re of barrelEntry.reExports.values()) {
          if (re.isType)
            continue;
          const origin = barrelResolver.resolveSymbolOrigin(re.targetFile, re.importedName);
          const targetNodeId = `file:${origin.filePath}`;
          if (nodeMap.has(targetNodeId)) {
            addEdge(edges, {
              source: sourceNodeId,
              target: targetNodeId,
              kind: "import",
              confidence: "deterministic",
              symbol: re.exportedName,
              line: re.line
            });
          }
        }
        for (const star of barrelEntry.starExports) {
          if (star.isType)
            continue;
          const targetNodeId = `file:${star.targetFile}`;
          if (nodeMap.has(targetNodeId)) {
            addEdge(edges, {
              source: sourceNodeId,
              target: targetNodeId,
              kind: "import",
              confidence: "deterministic",
              symbol: star.namespaceAlias ?? "*",
              line: star.line
            });
          }
        }
      }
    }
    for (const fetchCall of mod.fetchCalls) {
      for (const apiRoute of apiRoutes) {
        if (fetchCall.host && !routeClaimsHost(apiRoute.filePath, fetchCall.host, layoutHosts)) {
          continue;
        }
        const pattern = withBasePath(nearestBasePath(apiRoute.filePath, basePaths), apiRoute.pattern);
        if (matchApiRouteUrl(fetchCall.path, pattern)) {
          addEdge(edges, {
            source: sourceNodeId,
            target: apiRoute.nodeId,
            kind: "route_call",
            confidence: "inferred",
            symbol: fetchCall.path,
            line: fetchCall.line
          });
        }
      }
    }
  }
  const nodes = [...nodeMap.values()];
  const edgeList = [...edges.entries()].map(([id, acc]) => ({
    id,
    source: acc.source,
    target: acc.target,
    kind: acc.kind,
    confidence: acc.confidence,
    symbols: [...acc.symbols],
    ...acc.line !== void 0 ? { line: acc.line } : {},
    ...acc.typeOnly ? { typeOnly: true } : {}
  }));
  await markPossibleLeaks(nodes, edgeList, {
    modules,
    moduleResolver,
    readSource,
    packageJsonFiles: scanned.packageJsonFiles
  });
  const domains = buildDomains(nodes);
  let ir = {
    schemaVersion: GRAPH_IR_SCHEMA_VERSION,
    repo: {
      owner: options.owner,
      name: options.name,
      commitSha: options.commitSha,
      ...options.defaultBranch ? { defaultBranch: options.defaultBranch } : {},
      ...options.ref ? { ref: options.ref } : {}
    },
    generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
    analyzerVersion: ANALYZER_VERSION,
    redacted: false,
    stats: {
      totalFiles: scanned.codeFiles.length + scanned.prismaFiles.length + scanned.sqlFiles.length,
      totalNodes: nodes.length,
      totalEdges: edgeList.length,
      truncated: scanned.truncated
    },
    domains,
    nodes,
    edges: edgeList
  };
  ir = applyUtilityScoring(ir);
  if (options.redact) {
    ir = redactGraphIR(ir);
  }
  ir = canonicalizeGraphIR(ir);
  const coverage = {
    skippedFolders: scanned.skippedFolders,
    ignoredFiles: scanned.ignoredFiles,
    skippedLinks: scanned.skippedLinks,
    otherTypeFiles: scanned.otherTypeFiles,
    unparsedFiles: [...modules.values()].filter((mod) => mod.parseErrors !== void 0).map((mod) => mod.filePath),
    unreadableFiles: [...new Set(unreadableFiles)].sort(),
    unreadableFolders: scanned.unreadableFolders,
    unreadableTsconfigs: moduleResolver.unreadableTsconfigFiles(),
    unreadablePackageJsons: moduleResolver.unreadablePackageJsonFiles(),
    unmatchedPackages: [...unmatchedPackages].sort(),
    stoppedChains: barrelResolver.stoppedChainCount(),
    ignoredFolders: scanned.ignoredFolders
  };
  const validated = parseGraphIR(ir);
  options.onReport?.({ unlinkedDatabaseCalls });
  return { ir: validated, droppedCodeFiles: scanned.droppedCodeFiles, coverage };
}

// ../packages/analyzer/dist/options.js
function parseWholeNumber(value, option) {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number)) {
    throw new Error(`${option} must be a non-negative whole number`);
  }
  return number;
}

// ../packages/analyzer/dist/git-meta.js
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
function git(cwd, ...args) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).replace(/\r?\n$/, "");
  } catch {
    return void 0;
  }
}
function branchName(value) {
  if (typeof value !== "string" || !value || value.startsWith("refs/"))
    return void 0;
  return git(process.cwd(), "check-ref-format", "--branch", value) === value ? value : void 0;
}
function eventFacts(env, slug) {
  if (!env.GITHUB_EVENT_PATH || env.GITHUB_REPOSITORY?.toLowerCase() !== slug.toLowerCase())
    return;
  try {
    const { repository } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
    if (repository?.full_name?.toLowerCase() !== slug.toLowerCase())
      return;
    return {
      defaultBranch: branchName(repository.default_branch),
      publicGitHub: typeof repository.visibility === "string" ? repository.visibility === "public" : void 0
    };
  } catch {
    return;
  }
}
function detectActionDefaultBranch(env) {
  const slug = env.GITHUB_REPOSITORY;
  if (!slug)
    return void 0;
  if (env.GITHUB_EVENT_NAME === "schedule") {
    const prefix = "refs/heads/";
    return env.GITHUB_REF?.startsWith(prefix) ? branchName(env.GITHUB_REF.slice(prefix.length)) : void 0;
  }
  return eventFacts(env, slug)?.defaultBranch;
}

// src/pr-risk.ts
import { execFileSync as execFileSync2 } from "node:child_process";
import { mkdir, mkdtemp, readFile as readFile4, rm } from "node:fs/promises";
import os from "node:os";
import path8 from "node:path";
function changedFileImpact(ir, changedFiles) {
  const paths = new Set(changedFiles.map((p) => p.replace(/^\.\//, "").replace(/^\/+/, "")));
  const changedNodeIds = ir.nodes.filter(
    (n) => paths.has(n.id) || n.filePath !== void 0 && paths.has(n.filePath.replace(/^\/+/, ""))
  ).map((n) => n.id);
  return changedNodeIds.length ? computeBlastRadius(ir, { changedNodeIds }) : void 0;
}
function git2(cwd, args, env) {
  return execFileSync2("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: Number.POSITIVE_INFINITY,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_NO_LAZY_FETCH: "1",
      GIT_ALLOW_PROTOCOL: "",
      GIT_LFS_SKIP_SMUDGE: "1",
      ...env
    }
  });
}
function changes(cwd, base, head) {
  const fields = git2(cwd, [
    "diff",
    "--raw",
    "-z",
    "--no-renames",
    "--relative",
    base,
    head,
    "--",
    "."
  ]).split("\0");
  const files = [];
  const removed = [];
  const deletedPaths = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const meta = fields[i];
    const file = fields[i + 1];
    if (!meta || !file) continue;
    if (meta.endsWith(" D")) {
      deletedPaths.push(file);
      if (meta.startsWith(":100") && mapInputKind(file)) removed.push(file);
    } else {
      files.push(file);
    }
  }
  return { files, removed, deletedPaths };
}
async function scoreAncestor(options, base, removed, files) {
  const cwd = options.workingDirectory;
  const root = git2(cwd, ["rev-parse", "--show-toplevel"]).trimEnd();
  const prefix = git2(cwd, ["rev-parse", "--show-prefix"]).replace(/\r?\n$/, "").replace(/\/$/, "");
  const tmp = await mkdtemp(path8.join(os.tmpdir(), "gittopo-base-"));
  const snapshot = path8.join(tmp, "snapshot");
  const env = { GIT_INDEX_FILE: path8.join(tmp, "index") };
  try {
    await mkdir(snapshot);
    git2(root, ["read-tree", "--no-sparse-checkout", `${base}:${prefix}`], env);
    git2(root, ["checkout-index", "--all", `--prefix=${snapshot.replaceAll(path8.sep, "/")}/`], env);
    const {
      ir: graph,
      droppedCodeFiles,
      coverage
    } = await analyzeRepositoryWithCoverage({
      rootDir: snapshot,
      owner: options.owner,
      name: options.name,
      commitSha: base,
      ...options.maxFiles !== void 0 ? { maxFiles: options.maxFiles } : {}
    });
    const mapped = new Set(graph.nodes.map((node) => node.filePath));
    const impact = changedFileImpact(graph, [...removed, ...files]);
    const ancestorFileLimit = fileLimitNotice(graph, droppedCodeFiles);
    const ancestorCoverageNotices = runCoverageNotices(graph, coverage, {
      hideNames: options.redact === true
    });
    return {
      ...impact && { ancestorRisk: impact.riskLevel },
      ...impact?.tableQueryEvidence && {
        ancestorRiskDependsOnLikelyQueries: impact.tableQueryEvidence.riskDependsOnLikelyQueries
      },
      ...impact?.buildTimeImpact && { ancestorBuildTimeNote: impact.buildTimeImpact.note },
      ...ancestorFileLimit ? { ancestorFileLimit: { notice: ancestorFileLimit, droppedCodeFiles } } : {},
      ...ancestorCoverageNotices.length > 0 ? { ancestorCoverageNotices } : {},
      unmappedRemoved: removed.filter((p) => !mapped.has(p))
    };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
async function readPullRequestChanges(eventPath, options) {
  const event = eventPath ? await readFile4(eventPath, "utf8").then((text) => JSON.parse(text)).catch(() => void 0) : void 0;
  const pr = event?.pull_request;
  const base = pr?.base?.sha;
  const head = pr?.head?.sha;
  if (![base, head].every((value) => typeof value === "string" && /^[a-f\d]{7,64}$/i.test(value))) {
    return {
      warning: "Pull request risk is unknown because the event does not identify both commits. Run GitTopo in a pull_request workflow with the GitHub event file.",
      skipUpload: true
    };
  }
  const cwd = options.workingDirectory;
  let checkout;
  try {
    git2(cwd, ["rev-parse", "--show-toplevel"]);
    checkout = git2(cwd, ["rev-parse", "--verify", "HEAD"]).trim();
  } catch {
    return {
      warning: "Pull request risk is unknown because the working directory is not a Git checkout. Use actions/checkout and set working-directory to a folder inside that checkout.",
      skipUpload: true
    };
  }
  if (!checkout.startsWith(head.toLowerCase())) {
    const header = git2(cwd, ["cat-file", "-p", checkout]).split("\n\n", 1)[0] ?? "";
    const parents = [...header.matchAll(/^parent ([a-f\d]+)$/gm)].map((match) => match[1]);
    if (checkout !== options.commitSha.toLowerCase() || parents.length !== 2 || !parents[0]?.startsWith(base.toLowerCase()) || !parents[1]?.startsWith(head.toLowerCase())) {
      return {
        warning: "Pull request risk is unknown because this checkout is neither the pull request head nor its test merge. Remove the ref override from actions/checkout in the pull_request workflow.",
        skipUpload: true
      };
    }
  }
  const uploadGuard = checkout === options.commitSha.toLowerCase() ? {} : { skipUpload: true };
  let ancestor;
  try {
    ancestor = git2(cwd, ["merge-base", base, head]).trim();
  } catch {
    let detail;
    try {
      const { deletedPaths } = changes(cwd, base, head);
      detail = deletedPaths.length ? `Possible deleted files, not scored: ${deletedPaths.map((f) => JSON.stringify(f)).join(", ")}.` : "The two available commits show no candidate deletions to score.";
    } catch {
      detail = "The checkout lacks the commit trees, so GitTopo cannot list the deleted files.";
    }
    return {
      ...uploadGuard,
      warning: `Pull request risk is unknown because the common ancestor is unavailable. ${detail} Set fetch-depth: 0 on the checkout step.`
    };
  }
  const { files, removed } = changes(cwd, ancestor, head);
  return {
    ...uploadGuard,
    files,
    ...removed.length ? await scoreAncestor(options, ancestor, removed, files) : { unmappedRemoved: [] }
  };
}

// src/runner.ts
import { appendFile, mkdir as mkdir2, writeFile } from "node:fs/promises";
import path9 from "node:path";
import { gzipSync } from "node:zlib";

// src/response.ts
async function readResponseText(response, signal, progress) {
  if (!response.body) return "";
  const body = response.body.pipeThrough(
    new TransformStream({
      transform(chunk, stream) {
        progress?.();
        stream.enqueue(chunk);
      }
    }),
    { signal }
  );
  return new Response(body).text();
}
function serverReason(text, credentials) {
  let reason = text.trim();
  if (reason.startsWith("{") || reason.startsWith("[")) {
    try {
      const body = JSON.parse(reason);
      reason = [body.error_description, body.error, body.message].find((v) => typeof v === "string") ?? "";
    } catch {
      return ".";
    }
  }
  for (const value of credentials) {
    if (value) reason = reason.replaceAll(value, "[redacted]");
  }
  reason = reason.replace(/Bearer\s+(?!tokens?[.,:;!?]?(?:\s|$))\S+/gi, "Bearer [redacted]").replace(new RegExp("\\p{Cc}", "gu"), " ").replace(/\s+/g, " ").trim();
  try {
    assertZeroSourceCodeEgress(reason);
  } catch {
    return ": [redacted]";
  }
  const chars = Array.from(reason);
  return reason ? `: ${chars.slice(0, 200).join("")}${chars.length > 200 ? "\u2026" : ""}` : ".";
}

// package.json
var package_default2 = {
  name: "@gittopo/action",
  version: "0.1.0",
  private: true,
  description: "Zero-trust MIT GitHub Action that parses private repos inside customer CI and uploads sanitized GraphIR metadata via GitHub OIDC.",
  license: "MIT",
  repository: {
    type: "git",
    url: "git+https://github.com/reasonbuilds/gittopo-oss.git",
    directory: "action"
  },
  homepage: "https://github.com/reasonbuilds/gittopo-oss#readme",
  bugs: { url: "https://github.com/reasonbuilds/gittopo-oss/issues" },
  engines: { node: ">=22.12.0" },
  publishConfig: { access: "public" },
  type: "module",
  exports: {
    ".": {
      types: "./dist/index.d.ts",
      import: "./dist/index.js"
    }
  },
  scripts: {
    build: "tsc -p tsconfig.json",
    bundle: "node build-runtime.mjs",
    typecheck: "tsc -p tsconfig.json --noEmit",
    test: "vitest run"
  },
  dependencies: {
    "@gittopo/analyzer": "workspace:*",
    "@gittopo/graph-ir": "workspace:*",
    zod: "^3.24.2"
  },
  devDependencies: {
    "@types/node": "^22.15.0",
    esbuild: "0.28.2",
    typescript: "^5.8.0",
    vitest: "^3.1.0"
  }
};

// src/user-agent.ts
var ACTION_USER_AGENT = `gittopo-action/${package_default2.version}`;

// src/oidc.ts
var GitHubOidcResponseSchema = external_exports.object({
  value: external_exports.string().min(1)
});
var OidcTokenError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "OidcTokenError";
  }
};
var IDENTITY_IDLE_MS = 3 * 6e4;
async function requestGitHubOidcToken(options) {
  const requestUrl = options.requestUrl.trim();
  const requestToken = options.requestToken.trim();
  const audience = options.audience.trim();
  if (!requestUrl || !requestToken) {
    throw new OidcTokenError(
      "Missing ACTIONS_ID_TOKEN_REQUEST_URL or ACTIONS_ID_TOKEN_REQUEST_TOKEN. Ensure your GitHub Actions workflow grants `permissions: { id-token: write }`."
    );
  }
  if (!audience) {
    throw new OidcTokenError("OIDC audience must be a non-empty string.");
  }
  let targetUrl;
  try {
    targetUrl = new URL(requestUrl);
  } catch {
    throw new OidcTokenError("Invalid ACTIONS_ID_TOKEN_REQUEST_URL.");
  }
  targetUrl.searchParams.set("audience", audience);
  const fetchFn = options.fetchImpl ?? fetch;
  const idle = new AbortController();
  const timer = setTimeout(() => idle.abort(), IDENTITY_IDLE_MS);
  const signal = options.signal ? AbortSignal.any([idle.signal, options.signal]) : idle.signal;
  try {
    const response = await fetchFn(targetUrl.toString(), {
      method: "GET",
      signal,
      redirect: "manual",
      headers: {
        Authorization: `Bearer ${requestToken}`,
        Accept: "application/json; api-version=2.0",
        "User-Agent": ACTION_USER_AGENT
      }
    });
    timer.refresh();
    const text = await readResponseText(response, signal, () => timer.refresh());
    if (!response.ok)
      throw new OidcTokenError(
        `GitHub identity request failed with HTTP ${response.status}${serverReason(text, [requestToken])}`
      );
    const parsed = GitHubOidcResponseSchema.safeParse(JSON.parse(text));
    if (!parsed.success) throw new OidcTokenError("GitHub returned an invalid identity response.");
    return parsed.data.value;
  } catch (err) {
    if (idle.signal.aborted)
      throw new OidcTokenError(
        "GitHub sent no identity response data for three minutes. The identity request timed out."
      );
    if (err instanceof OidcTokenError) throw err;
    if (err instanceof SyntaxError)
      throw new OidcTokenError("GitHub returned an invalid identity response.");
    throw new OidcTokenError("Could not complete the GitHub identity request.");
  } finally {
    clearTimeout(timer);
  }
}

// src/runner.ts
var DEFAULT_API_URL = "https://gittopo.com";
var DEFAULT_WEB_URL = "https://gittopo.com";
var UPLOAD_TIMEOUT_MS = 6e4;
var SUMMARY_LIST_LIMIT = 10;
var UploadResponseSchema = external_exports.object({ ok: external_exports.literal(true) });
var MAP_TOO_LARGE_MESSAGE = "GitTopo upload failed with HTTP 413: the map is too large to upload. To upload a smaller map, set the max-files input to the number of code files you want to keep.";
function isSizeRefusal(text) {
  try {
    const body = JSON.parse(text);
    return typeof body?.error === "string" && Object.keys(body).length === 1 && /^(?:Payload|Decompressed payload) exceeds maximum size of \d+ bytes$/.test(body.error);
  } catch {
    return false;
  }
}
var ActionUploadError = class extends Error {
  constructor(message, retryable = false, tooLarge = false) {
    super(message);
    this.retryable = retryable;
    this.tooLarge = tooLarge;
    this.name = "ActionUploadError";
  }
  retryable;
  tooLarge;
};
function safeMapUrl(value, webUrl) {
  if (/[\r\n\u0085\u2028\u2029]/u.test(value) || !URL.canParse(value)) return void 0;
  const url = new URL(value);
  if (url.protocol !== "https:" || url.origin !== new URL(webUrl).origin || url.username || url.password) {
    return void 0;
  }
  return url.href;
}
function isSendableWorkspaceToken(value) {
  return /^[\x20-\x7E]+$/.test(value);
}
function normalizeUrl(url) {
  return url.replace(/\/+$/, "");
}
function defaultAudience(apiUrl) {
  return normalizeUrl(apiUrl) === DEFAULT_API_URL ? "https://api.gittopo.com" : apiUrl;
}
function buildDefaultMapUrl(webUrl, owner, name, commitSha) {
  const base = normalizeUrl(webUrl);
  return `${base}/${encodeURIComponent(owner)}/${encodeURIComponent(name)}?sha=${encodeURIComponent(commitSha)}`;
}
function prepareUploadPayload(payload) {
  assertZeroSourceCodeEgress(payload);
  const validated = parseGraphIR(payload);
  const json = JSON.stringify(validated);
  const rawBuffer = Buffer.from(json, "utf8");
  const gzipped = gzipSync(rawBuffer);
  return {
    ir: validated,
    json,
    rawBytes: rawBuffer.byteLength,
    gzipped
  };
}
function computeActionRisk(ir, options) {
  const pr = options.pullRequest;
  if (pr && "warning" in pr) return { riskLevel: "unknown" };
  const changed = pr?.files ?? options.changedFiles;
  const current = changed && changedFileImpact(ir, changed);
  const buildTimeNotes = [
    current?.buildTimeImpact?.note,
    pr?.ancestorBuildTimeNote && `${BASE_PREFIX}${pr.ancestorBuildTimeNote}`
  ].filter((note) => Boolean(note));
  const notes = buildTimeNotes.length > 0 ? { buildTimeNotes } : {};
  const levels = [pr?.ancestorRisk, current?.riskLevel];
  const riskLevel = levels.includes("high") ? "high" : levels.includes("medium") ? "medium" : levels.includes("low") ? "low" : "unknown";
  if (riskLevel === "unknown" || !current?.tableQueryEvidence && pr?.ancestorRiskDependsOnLikelyQueries === void 0)
    return { riskLevel, ...notes };
  const depends = (pr?.ancestorRisk !== riskLevel || pr.ancestorRiskDependsOnLikelyQueries === true) && (current?.riskLevel !== riskLevel || current.tableQueryEvidence?.riskDependsOnLikelyQueries === true);
  return { riskLevel, queryRiskNote: describeQueryRisk(riskLevel, depends), ...notes };
}
var POSSIBLE_LEAK_LABEL = {
  names_reach_no_server_call: "possible leak: the imported names reach no server call",
  build_loader: "possible leak: the app's build config sets a loader for this file"
};
var POSSIBLE_LEAK_NOTE = {
  names_reach_no_server_call: "For a possible leak where the imported names reach no server call, GitTopo followed every name the client file imports and none reaches the server code in the imported file. GitTopo reads the source and does not run the build, so it cannot confirm that the server code stays out of the browser. To be sure, move those names into a file without server code.",
  build_loader: "For a possible leak in a file the app's build config sets a loader for, the app's build config adds a loader rule for the imported file. GitTopo does not run the build or the loader, so it cannot confirm whether server code reaches the browser. Check what the loader returns."
};
function describePair(pair, html = false) {
  const name = (ref) => {
    const text = JSON.stringify(ref).slice(1, -1);
    return html ? `<code>${text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</code>` : text;
  };
  const detail = pair.possibleBecause === "names_reach_no_server_call" && pair.importedNames?.length && pair.serverClients?.length ? `possible leak: it imports only ${pair.importedNames.map(name).join(", ")}, which ${pair.importedNames.length === 1 ? "reaches" : "reach"} only built-in values and code in this repository, none of which uses ${pair.serverClients.map(name).join(", ")}` : pair.possibleBecause && POSSIBLE_LEAK_LABEL[pair.possibleBecause];
  const possible = detail ? ` (${detail})` : "";
  return `${name(pair.source)} ${pair.imports ? "imports" : "uses"} ${name(pair.target)}${possible}`;
}
function renderActionStepSummary(params) {
  const { ir, outputs, cycles, uploaded, dryRun, rawBytes, gzipBytes, failedCycleGate } = params;
  const nodeMap = new Map(ir.nodes.map((n) => [n.id, n]));
  const failures = [
    ...failedCycleGate ? ["circular dependencies detected"] : [],
    ...params.failedLeakGate ? ["client code uses server code"] : []
  ];
  const statusLabel = failures.length ? `FAILED (${failures.join("; ")})` : dryRun ? "DRY RUN (offline, verified zero-source-code egress)" : uploaded ? "UPLOADED (OIDC verified, zero-source-code egress)" : params.localOnly ? "Local results only (upload skipped)" : "Upload failed";
  const lines = [
    "## GitTopo Zero-Trust Architecture Sync",
    "",
    `- **Repository:** \`${ir.repo.owner}/${ir.repo.name}\`${params.localOnly ? " (local checkout)" : ` @ \`${ir.repo.commitSha.slice(0, 12)}\``}`,
    `- **Status:** ${statusLabel}`,
    `- **Risk Level:** \`${outputs.riskLevel.toUpperCase()}\``,
    ...(params.fileLimitNotices ?? []).map((notice) => `- ${notice}`),
    ...(params.coverageNotices ?? []).map((notice) => `- ${notice}`),
    ...outputs.queryRiskNote ? [outputs.queryRiskNote] : [],
    ...(outputs.buildTimeNotes ?? []).map((note) => `- ${note}`),
    ...params.riskNote ? [
      `<pre>${params.riskNote.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</pre>`
    ] : [],
    `- **Redacted:** \`${ir.redacted ? "true" : "false"}\``,
    `- **Payload:** ${rawBytes} B JSON -> ${gzipBytes} B gzip`,
    ...outputs.mapUrl ? [`- **Interactive Map:** [Explore on GitTopo](<${outputs.mapUrl}>)`] : [],
    ...!dryRun && !uploaded && !params.localOnly && failures.length ? ["- Upload failed"] : [],
    "",
    "| Metric | Value |",
    "| --- | ---: |",
    `| Nodes | ${outputs.nodeCount} |`,
    `| Edges | ${outputs.edgeCount} |`,
    `| Domains | ${ir.domains.length} |`,
    `| Circular Dependencies | ${outputs.cycleCount} |`
  ];
  if (cycles.cycles.length > 0) {
    lines.push("", "### Detected Circular Dependencies", "");
    for (const scc of cycles.cycles.slice(0, SUMMARY_LIST_LIMIT)) {
      const formatted = scc.map((id) => `\`${nodeMap.get(id)?.filePath ?? id}\``).join(" <-> ");
      lines.push(`- ${formatted}`);
    }
  }
  if (params.leaks?.length) {
    lines.push(
      "",
      params.leaks.every((leak) => leak.imports) ? "### Client code imports server code" : "### Client code uses server code",
      ""
    );
    if (params.leaks.length > SUMMARY_LIST_LIMIT) {
      const hidden = params.leaks.length - SUMMARY_LIST_LIMIT;
      const where = params.failedLeakGate ? "See the step log for every pair." : "To see every pair in the log, run the Action locally with `dry-run` and `fail-on-leaks` set to `true`.";
      lines.push(
        `Showing ${SUMMARY_LIST_LIMIT} of ${params.leaks.length} connections. ${hidden} ${hidden === 1 ? "pair is" : "pairs are"} not shown. ${where}`,
        ""
      );
    }
    lines.push("<ul>");
    for (const leak of params.leaks.slice(0, SUMMARY_LIST_LIMIT)) {
      lines.push(`<li>${describePair(leak, true)}</li>`);
    }
    lines.push("</ul>");
    const reasons = new Set(params.leaks.flatMap((leak) => leak.possibleBecause ?? []));
    for (const reason of [...reasons].sort()) {
      lines.push("", `${POSSIBLE_LEAK_NOTE[reason]} A possible leak still counts.`);
    }
    lines.push(
      "",
      "With `fail-on-leaks` on, this fails the step even if no page uses that client file yet.",
      "",
      "Move the server code into a server route or Server Action and call it from the client. See the [GitTopo Action guide](https://github.com/reasonbuilds/gittopo-oss#zero-trust-github-action-0-bytes-of-source-code-uploaded)."
    );
    if (ir.redacted) {
      lines.push(
        "",
        "To see the real file names, run the Action locally with `dry-run` set to `true` and `redact` set to `false`."
      );
    }
  } else if (params.leaks) {
    lines.push("", "No confirmed uses of server code in client code.");
  }
  if (params.leakCheckPartial) {
    lines.push("", LEAK_CHECK_PARTIAL);
  }
  lines.push("");
  return lines.join("\n");
}
var BASE_PREFIX = "Pull request base: ";
var LEAK_CHECK_PARTIAL = "The file limit left code files out, so they were not checked for client code that uses server code. This result covers only the files that were read.";
function collectFileLimitNotices(head, base) {
  if (head && base && head === base) {
    return [`${head} The pull request base was cut the same way.`];
  }
  return [head, base ? `${BASE_PREFIX}${base}` : void 0].filter(
    (notice) => notice !== void 0
  );
}
function formatGitHubOutputs(outputs) {
  return [
    `node-count=${outputs.nodeCount}`,
    `edge-count=${outputs.edgeCount}`,
    `cycle-count=${outputs.cycleCount}`,
    `risk-level=${outputs.riskLevel}`,
    ...outputs.droppedCodeFiles > 0 ? [`dropped-files=${outputs.droppedCodeFiles}`] : [],
    ...outputs.baseDroppedCodeFiles ? [`base-dropped-files=${outputs.baseDroppedCodeFiles}`] : [],
    ""
  ].join("\n");
}
async function uploadMap(options, prepared, apiUrl) {
  if (options.workspaceToken && !isSendableWorkspaceToken(options.workspaceToken)) {
    throw new ActionUploadError(
      "The workspace-token input cannot be sent because it holds a line break, a control character or a character outside printable ASCII. Nothing was uploaded."
    );
  }
  const oidcToken = await requestGitHubOidcToken({
    requestUrl: options.oidcRequestUrl ?? "",
    requestToken: options.oidcRequestToken ?? "",
    audience: options.audience ?? defaultAudience(apiUrl),
    ...options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}
  });
  const fetchFn = options.fetchImpl ?? fetch;
  for (let attempt = 0; ; attempt++) {
    const signal = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
    try {
      const response = await fetchFn(`${apiUrl}/v1/oidc/upload`, {
        method: "POST",
        redirect: "manual",
        signal,
        headers: {
          Authorization: `Bearer ${oidcToken}`,
          "Content-Type": "application/json",
          "Content-Encoding": "gzip",
          "X-GitTopo-Schema-Version": prepared.ir.schemaVersion,
          "X-GitTopo-Repo": `${options.owner}/${options.name}`,
          "X-GitTopo-Commit": options.commitSha,
          ...options.workspaceToken ? { "X-GitTopo-Workspace-Token": options.workspaceToken } : {},
          "User-Agent": ACTION_USER_AGENT
        },
        body: new Uint8Array(prepared.gzipped)
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new ActionUploadError(
          `GitTopo returned an upload redirect (HTTP ${response.status}). The Action did not follow it.`
        );
      }
      if ((response.status === 431 || response.status === 494) && options.workspaceToken) {
        await response.body?.cancel();
        throw new ActionUploadError(
          `GitTopo refused the upload with HTTP ${response.status}, which means the request headers were too large. The workspace-token input has ${options.workspaceToken.length} characters and may be the cause. Nothing from it is shown.`
        );
      }
      if (!response.ok) {
        const text = await readResponseText(response, signal);
        if (response.status === 413 && isSizeRefusal(text)) {
          throw new ActionUploadError(MAP_TOO_LARGE_MESSAGE, false, true);
        }
        const reason = serverReason(text, [
          oidcToken,
          options.oidcRequestToken ?? "",
          options.workspaceToken ?? ""
        ]);
        throw new ActionUploadError(
          `GitTopo upload failed with HTTP ${response.status}${reason}`,
          response.status === 408 || response.status === 429 || response.status >= 500
        );
      }
      if (!response.headers.get("content-type")?.includes("application/json")) {
        await response.body?.cancel();
        throw new ActionUploadError("GitTopo did not confirm the upload.");
      }
      const parsed = UploadResponseSchema.safeParse(
        JSON.parse(await readResponseText(response, signal))
      );
      if (!parsed.success) throw new ActionUploadError("GitTopo did not confirm the upload.");
      return;
    } catch (err) {
      if (err instanceof SyntaxError) throw new ActionUploadError("GitTopo returned invalid JSON.");
      if (attempt === 0 && (!(err instanceof ActionUploadError) || err.retryable)) continue;
      if (signal.aborted)
        throw new ActionUploadError(
          "GitTopo upload failed after two attempts. The final attempt timed out at its 60-second limit."
        );
      if (err instanceof ActionUploadError) throw err;
      throw new ActionUploadError("Could not reach the GitTopo upload service.");
    }
  }
}
async function runZeroTrustAction(options) {
  const apiUrl = normalizeUrl(options.apiUrl ?? DEFAULT_API_URL);
  const webUrl = normalizeUrl(options.webUrl ?? DEFAULT_WEB_URL);
  const redact = options.redact ?? false;
  const dryRun = options.dryRun ?? false;
  const failOnCycles = options.failOnCycles ?? false;
  const {
    ir: analyzed,
    droppedCodeFiles,
    coverage
  } = await analyzeRepositoryWithCoverage({
    rootDir: path9.resolve(options.workingDirectory),
    owner: options.owner,
    name: options.name,
    commitSha: options.commitSha,
    ...options.defaultBranch !== void 0 ? { defaultBranch: options.defaultBranch } : {},
    ...options.ref !== void 0 ? { ref: options.ref } : {},
    ...options.maxFiles !== void 0 ? { maxFiles: options.maxFiles } : {}
  });
  const baseLimit = options.pullRequest && "files" in options.pullRequest ? options.pullRequest.ancestorFileLimit : void 0;
  const headLimitNotice = fileLimitNotice(analyzed, droppedCodeFiles);
  const leakCheckPartial = options.failOnLeaks === true && headLimitNotice !== void 0;
  const fileLimitNotices = collectFileLimitNotices(headLimitNotice, baseLimit?.notice);
  const redactedIds = /* @__PURE__ */ new Map();
  const coverageNotices = [
    ...runCoverageNotices(analyzed, coverage, { hideNames: redact }),
    ...options.pullRequest && "files" in options.pullRequest ? (options.pullRequest.ancestorCoverageNotices ?? []).map(
      (notice) => `${BASE_PREFIX}${notice}`
    ) : []
  ];
  const prepared = prepareUploadPayload(
    redact ? canonicalizeGraphIR(redactGraphIR(analyzed, void 0, redactedIds)) : analyzed
  );
  const redactedNames = redact ? new Map(prepared.ir.nodes.map((n) => [n.id, n.filePath ?? n.label])) : void 0;
  const displayName = (id, ref) => redactedNames ? redactedNames.get(redactedIds.get(id) ?? "") ?? "Unknown" : ref;
  const leaks = detectClientToServerLeaks(analyzed).map(
    ({
      sourceNodeId,
      sourceRef,
      targetNodeId,
      targetRef,
      edgeKind,
      possibleBecause,
      symbols,
      targetServerClients
    }) => ({
      source: displayName(sourceNodeId, sourceRef),
      target: displayName(targetNodeId, targetRef),
      imports: edgeKind === "import",
      ...possibleBecause ? { possibleBecause } : {},
      ...possibleBecause && !redact ? {
        importedNames: symbols.filter((s) => s !== "*" && s !== "import()"),
        serverClients: targetServerClients
      } : {}
    })
  );
  const cycles = detectCycles(prepared.ir, { excludeUtilities: true });
  const risk = computeActionRisk(analyzed, options);
  const { riskLevel } = risk;
  const riskWarning = options.pullRequest && "warning" in options.pullRequest ? options.pullRequest.warning : riskLevel !== "unknown" ? void 0 : !options.pullRequest && !options.changedFiles ? "Risk is unknown because there is no pull request change list. Run on the pull_request event to score changes." : "Risk is unknown because none of the changed files matched the map.";
  let writtenOutFile;
  if (options.outFile && options.outFile.trim().length > 0) {
    const resolvedOut = path9.resolve(options.outFile.trim());
    await mkdir2(path9.dirname(resolvedOut), { recursive: true });
    if (resolvedOut.endsWith(".gz")) {
      await writeFile(resolvedOut, prepared.gzipped);
    } else {
      await writeFile(resolvedOut, `${prepared.json}
`, "utf8");
    }
    writtenOutFile = resolvedOut;
  }
  const outputs = {
    nodeCount: prepared.ir.stats.totalNodes,
    edgeCount: prepared.ir.stats.totalEdges,
    cycleCount: cycles.cycles.length,
    ...risk,
    droppedCodeFiles,
    ...baseLimit ? { baseDroppedCodeFiles: baseLimit.droppedCodeFiles } : {},
    mapUrl: ""
  };
  if (options.githubOutputPath) {
    await appendFile(options.githubOutputPath, formatGitHubOutputs(outputs), "utf8");
  }
  const localOnly = options.pullRequest?.skipUpload === true;
  const uploadWarning = localOnly && !dryRun ? "Upload skipped. Use the default actions/checkout step on pull_request so the analyzed code matches the event commit." : void 0;
  let uploaded = false;
  let uploadFailure;
  let mapTooLarge = false;
  if (!dryRun && !localOnly) {
    const defaultMap = safeMapUrl(
      buildDefaultMapUrl(webUrl, options.owner, options.name, options.commitSha),
      webUrl
    );
    if (!defaultMap) throw new Error("The web-url input must be an HTTPS address.");
    try {
      await uploadMap(options, prepared, apiUrl);
      outputs.mapUrl = defaultMap;
      uploaded = true;
    } catch (err) {
      uploadFailure = err instanceof Error ? err.message : "GitTopo upload failed.";
      mapTooLarge = err instanceof ActionUploadError && err.tooLarge;
    }
  }
  if (outputs.mapUrl && options.githubOutputPath) {
    await appendFile(options.githubOutputPath, `map-url=${outputs.mapUrl}
`, "utf8");
  }
  const failedCycleGate = failOnCycles && cycles.hasCycles;
  const failedLeakGate = options.failOnLeaks === true && leaks.length > 0;
  const unmapped = options.pullRequest && "unmappedRemoved" in options.pullRequest ? options.pullRequest.unmappedRemoved : [];
  const riskNote = [
    riskWarning,
    uploadWarning,
    mapTooLarge ? uploadFailure : void 0,
    ...unmapped.map((f) => `${JSON.stringify(f)}: not in the map, not scored`)
  ].filter(Boolean).join("\n");
  const stepSummary = renderActionStepSummary({
    ir: prepared.ir,
    outputs,
    cycles,
    uploaded,
    dryRun,
    rawBytes: prepared.rawBytes,
    gzipBytes: prepared.gzipped.byteLength,
    failedCycleGate,
    failedLeakGate,
    leaks,
    localOnly,
    fileLimitNotices,
    leakCheckPartial,
    coverageNotices,
    ...riskNote ? { riskNote } : {}
  });
  if (options.stepSummaryPath) {
    await appendFile(options.stepSummaryPath, stepSummary, "utf8");
  }
  const failureReason = [
    failedCycleGate ? `Circular dependencies detected (${cycles.cycles.length} cycle(s)) with fail-on-cycles enabled.` : void 0,
    failedLeakGate ? "Client code uses server code and fail-on-leaks is enabled." : void 0,
    options.failOnUploadError !== false ? uploadFailure : void 0
  ].filter(Boolean).join(" ");
  return {
    ok: !failureReason,
    exitCode: failureReason ? 1 : 0,
    ...failureReason ? { failureReason } : {},
    ...failedLeakGate ? { failedLeakPairs: leaks.map((pair) => describePair(pair)) } : {},
    warnings: [
      ...fileLimitNotices,
      ...leakCheckPartial ? [LEAK_CHECK_PARTIAL] : [],
      ...riskWarning ? [riskWarning] : [],
      ...uploadWarning ? [uploadWarning] : [],
      ...uploadFailure && options.failOnUploadError === false ? [uploadFailure] : []
    ],
    coverageNotices,
    uploaded,
    dryRun,
    redacted: prepared.ir.redacted,
    rawBytes: prepared.rawBytes,
    gzipBytes: prepared.gzipped.byteLength,
    ...writtenOutFile !== void 0 ? { outFile: writtenOutFile } : {},
    outputs,
    cycles,
    stepSummary,
    ir: prepared.ir
  };
}

// src/main.ts
function readRawInput(env, name) {
  const hyphenKey = `INPUT_${name.toUpperCase()}`;
  const underscoreKey = `INPUT_${name.toUpperCase().replace(/-/g, "_")}`;
  return env[hyphenKey] ?? env[underscoreKey];
}
function readInput(env, name, edges) {
  const raw = readRawInput(env, name);
  if (raw === void 0) return void 0;
  const trimmed = edges ? raw.replace(edges, "") : raw.trim();
  return trimmed.length > 0 ? trimmed : void 0;
}
function readFailOnLeaks(env) {
  const raw = readRawInput(env, "fail-on-leaks");
  if (raw === void 0 || raw === "") return false;
  const value = raw.trim();
  if (["true", "True", "TRUE"].includes(value)) return true;
  if (["false", "False", "FALSE"].includes(value)) return false;
  throw new Error("Set fail-on-leaks to true or false.");
}
function readWorkspaceToken(env) {
  return readInput(env, "workspace-token", /^ +| +$/g);
}
function parseBoolInput(value, defaultValue) {
  if (value === void 0) return defaultValue;
  const lower = value.toLowerCase();
  if (lower === "true" || lower === "1" || lower === "yes") return true;
  if (lower === "false" || lower === "0" || lower === "no") return false;
  return defaultValue;
}
function readActionOptionsFromEnv(env) {
  const workingDirectory = readInput(env, "working-directory") ?? ".";
  const apiUrl = readInput(env, "api-url") ?? DEFAULT_API_URL;
  const webUrl = readInput(env, "web-url") ?? DEFAULT_WEB_URL;
  const audience = readInput(env, "audience") ?? defaultAudience(apiUrl);
  const redact = parseBoolInput(readInput(env, "redact"), false);
  const dryRun = parseBoolInput(readInput(env, "dry-run"), false);
  const failOnCycles = parseBoolInput(readInput(env, "fail-on-cycles"), false);
  const outFile = readInput(env, "out-file");
  const workspaceToken = readWorkspaceToken(env);
  const rawMaxFiles = readRawInput(env, "max-files");
  const maxFiles = rawMaxFiles === void 0 || rawMaxFiles === "" ? void 0 : parseWholeNumber(rawMaxFiles, "max-files");
  const repositorySlug = env.GITHUB_REPOSITORY ?? "";
  const [slugOwner, slugName] = repositorySlug.split("/");
  const owner = slugOwner?.trim() || "local";
  const name = slugName?.trim() || path10.basename(path10.resolve(workingDirectory)) || "repo";
  const rawSha = env.GITHUB_SHA?.trim() ?? "";
  const commitSha = rawSha.length >= 7 ? rawSha : "0000000";
  const oidcRequestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL?.trim();
  const oidcRequestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN?.trim();
  const ref = env.GITHUB_REF?.trim();
  const defaultBranch = detectActionDefaultBranch(env);
  const stepSummaryPath = env.GITHUB_STEP_SUMMARY?.trim();
  const githubOutputPath = env.GITHUB_OUTPUT?.trim();
  return {
    workingDirectory,
    owner,
    name,
    commitSha,
    apiUrl,
    webUrl,
    audience,
    redact,
    dryRun,
    failOnCycles,
    failOnLeaks: readFailOnLeaks(env),
    failOnUploadError: parseBoolInput(readInput(env, "fail-on-upload-error"), true),
    ...outFile !== void 0 ? { outFile } : {},
    ...workspaceToken ? { workspaceToken } : {},
    ...maxFiles !== void 0 ? { maxFiles } : {},
    ...defaultBranch ? { defaultBranch } : {},
    ...ref ? { ref } : {},
    ...oidcRequestUrl ? { oidcRequestUrl } : {},
    ...oidcRequestToken ? { oidcRequestToken } : {},
    ...stepSummaryPath ? { stepSummaryPath } : {},
    ...githubOutputPath ? { githubOutputPath } : {}
  };
}
async function runMain(env = process.env, fetchImpl) {
  const inputs = { ...env };
  const workspaceToken = readWorkspaceToken(inputs);
  if (workspaceToken && isSendableWorkspaceToken(workspaceToken)) {
    process.stdout.write(`::add-mask::${escapeCommandData(workspaceToken)}
`);
  }
  for (const key of ["INPUT_WORKSPACE-TOKEN", "INPUT_WORKSPACE_TOKEN"]) {
    Reflect.deleteProperty(process.env, key);
  }
  const options = readActionOptionsFromEnv(inputs);
  if (env.GITHUB_EVENT_NAME === "pull_request_target") {
    options.pullRequest = {
      warning: "Pull request risk is unknown because pull_request_target describes the base branch. Use the pull_request event to analyze the proposed changes.",
      skipUpload: true
    };
  } else if (env.GITHUB_EVENT_NAME === "pull_request") {
    options.pullRequest = await readPullRequestChanges(env.GITHUB_EVENT_PATH, options);
  }
  return runZeroTrustAction({
    ...options,
    ...fetchImpl ? { fetchImpl } : {}
  });
}
var isEntrypoint = process.argv[1] !== void 0 && path10.resolve(process.argv[1]) === fileURLToPath2(import.meta.url);
function escapeCommandData(message) {
  return message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}
function formatSyncLine(result) {
  const { nodeCount, edgeCount, cycleCount, riskLevel, droppedCodeFiles } = result.outputs;
  const dropped = droppedCodeFiles > 0 ? ` dropped-files=${droppedCodeFiles}` : "";
  return `GitTopo sync: nodes=${nodeCount} edges=${edgeCount} cycles=${cycleCount} risk=${riskLevel} uploaded=${result.uploaded}${dropped}`;
}
function annotate(level, message) {
  process.stderr.write(`::${level}::${escapeCommandData(message)}
`);
}
if (isEntrypoint) {
  runMain().then((result) => {
    process.stdout.write(`${formatSyncLine(result)}
`);
    if (result.outputs.queryRiskNote) process.stdout.write(`${result.outputs.queryRiskNote}
`);
    for (const notice of result.coverageNotices) process.stdout.write(`${notice}
`);
    for (const warning of result.warnings) {
      annotate("warning", warning);
    }
    if (!result.ok) {
      for (const pair of result.failedLeakPairs ?? []) {
        annotate("error", pair);
      }
      annotate("error", result.failureReason ?? "GitTopo action failed");
      process.exitCode = result.exitCode;
    }
  }).catch((err) => {
    annotate(
      "error",
      `GitTopo action failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exitCode = 1;
  });
}
export {
  formatSyncLine,
  readActionOptionsFromEnv,
  runMain
};
