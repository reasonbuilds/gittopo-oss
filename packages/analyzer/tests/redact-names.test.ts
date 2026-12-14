import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  GRAPH_IR_SCHEMA_VERSION,
  type GraphIR,
  canonicalizeGraphIR,
  computeBlastRadius,
  detectClientToServerLeaks,
  detectCrossDomainTangles,
  findHighBlastRadiusHotspots,
  parseGraphIR,
  scoreRepoHealth,
  sharedHelperIds,
} from "@gittopo/graph-ir";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeRepository, redactGraphIR } from "../src/index.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "../../../fixtures/next-saas-demo");
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function repo(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-redact-"));
  tempDirs.push(dir);
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), text);
  }
  return dir;
}

const analyze = (rootDir: string, redactKey?: string) =>
  analyzeRepository({
    rootDir,
    owner: "acme",
    name: "shop",
    commitSha: "1234567",
    ...(redactKey ? { redact: true, redactKey } : {}),
  });

/** Words the map writes itself: id prefixes, the hidden folder and file endings. */
const FIXED_WORDS = new Set(["file", "table", "sdk", "domain", "app", "sym", "redacted"]);
const ENDING_RE = /\.(?:[cm]?[jt]sx?|sql|prisma)$/;
/** The link kind that ends a link id, and the file endings that hidden paths keep. */
const EDGE_KIND_RE = /:(?:import|route_call|server_action_call|db_query|fk_relation|sdk_call)$/;
const HIDDEN_ENDING_RE = /\.(?:[cm]?[jt]sx?|sql|prisma)(?=$|->)/g;
/** Fields that hold a value from a fixed list, never a name. */
const FIXED_FIELDS = new Set(["lane", "kind", "confidence", "directive", "httpMethods"]);

const words = (value: string) =>
  value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0);

/** Every word of every name in a map with real names. */
function realNameWords(ir: GraphIR): Set<string> {
  const names: string[] = [];
  for (const node of ir.nodes) {
    names.push(node.id.slice(node.id.indexOf(":") + 1).replace(ENDING_RE, ""), node.label);
    if (node.filePath) names.push(...node.filePath.split("/").map((p) => p.replace(ENDING_RE, "")));
    if (node.domainId) names.push(node.domainId.slice("domain:".length));
    if (node.appId) names.push(node.appId.slice("app:".length));
    names.push(...node.exportedSymbols);
  }
  // "*" and "import()" say how a file loads another; they are not names.
  for (const edge of ir.edges) names.push(...edge.symbols.filter((s) => s !== "import()"));
  for (const domain of ir.domains) names.push(domain.id.slice("domain:".length), domain.label);
  return new Set(
    names
      .flatMap((name) => words(name.replace(ENDING_RE, "")))
      .filter((word) => !FIXED_WORDS.has(word)),
  );
}

/** Words of a map with hidden names that are words of a real name. The repository stays readable. */
function realNamesIn(hidden: GraphIR, real: Set<string>): string[] {
  const found = new Set<string>();
  const visit = (value: unknown, field: string) => {
    if (FIXED_FIELDS.has(field)) return;
    if (typeof value === "string") {
      const names = value.replace(EDGE_KIND_RE, "").replaceAll(HIDDEN_ENDING_RE, "");
      for (const word of words(names)) if (real.has(word)) found.add(word);
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item, field);
    } else if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) visit(item, key);
    }
  };
  visit({ ...hidden, repo: undefined }, "");
  return [...found].sort();
}

describe("redact", () => {
  it("hides every table, area, app, folder, file and outside package name", async () => {
    const monorepo = await repo({
      "apps/storefront/package.json": JSON.stringify({ dependencies: { stripe: "1.0.0" } }),
      "apps/storefront/app/orders/page.tsx":
        "import Stripe from 'stripe';\nexport default function Page(){ return <div>{String(new Stripe('k'))}</div>; }\n",
      "packages/ledger/src/entries.ts": "export const entries = 1;\n",
      "prisma/schema.prisma": "model Refund {\n  id String @id\n}\n",
    });
    for (const dir of [FIXTURE_DIR, monorepo]) {
      const named = await analyze(dir);
      const real = realNameWords(named);
      expect(real.size).toBeGreaterThan(10);
      expect(realNamesIn(named, real).length).toBeGreaterThan(10);
      expect(realNamesIn(await analyze(dir, "a key"), real)).toEqual([]);
    }
  });

  it("writes a mark for each decision the readers take from a name", () => {
    const named: GraphIR = parseGraphIR({
      schemaVersion: GRAPH_IR_SCHEMA_VERSION,
      repo: { owner: "acme", name: "shop", commitSha: "1234567" },
      generatedAt: "2026-12-14T00:00:00.000Z",
      analyzerVersion: "0.1.0",
      redacted: false,
      stats: { totalFiles: 6, totalNodes: 8, totalEdges: 2, truncated: false },
      domains: [
        { id: "domain:ui", label: "Ui", lane: "ui", nodeCount: 1 },
        { id: "domain:orders", label: "Orders", lane: "domain", nodeCount: 1 },
      ],
      nodes: [
        ["lib/utils.ts", "domain:orders"],
        ["examples/demo.ts", "domain:orders"],
        ["lib/hooks/cart.ts", "domain:orders"],
        ["lib/billing/charge.ts", "domain:orders"],
        ["lib/orders.ts", "domain:orders"],
        ["components/panel.tsx", "domain:ui"],
      ]
        .map(([filePath, domainId]) => ({
          id: `file:${filePath}`,
          label: filePath ?? "",
          kind: "service" as const,
          lane: "domain" as const,
          filePath,
          domainId,
          exportedSymbols: [],
        }))
        .concat(
          ["sdk:openai", "sdk:prisma"].map((id) => ({
            id,
            label: id.slice(4),
            kind: "external_sdk" as const,
            lane: "external" as const,
            exportedSymbols: [],
          })) as never[],
        ),
      edges: [
        ["PrismaClient", "file:lib/orders.ts"],
        ["Prisma", "file:components/panel.tsx"],
      ].map(([symbol, source]) => ({
        id: `${source}->sdk:prisma:sdk_call`,
        source: source ?? "",
        target: "sdk:prisma",
        kind: "sdk_call" as const,
        confidence: "deterministic" as const,
        symbols: [symbol ?? ""],
      })),
    });
    const ids = new Map<string, string>();
    const hidden = redactGraphIR(named, "a key", ids);
    const marksOf = (id: string) => {
      const node = hidden.nodes.find((n) => n.id === ids.get(id));
      return Object.keys(node ?? {}).filter((key) =>
        ["helperName", "testOrExample", "hotspotExemptName", "sensitiveName", "aiSdk"].includes(
          key,
        ),
      );
    };
    expect(Object.fromEntries(named.nodes.map((n) => [n.id, marksOf(n.id)]))).toEqual({
      "file:lib/utils.ts": ["helperName", "hotspotExemptName"],
      "file:examples/demo.ts": ["testOrExample"],
      "file:lib/hooks/cart.ts": ["hotspotExemptName"],
      "file:lib/billing/charge.ts": ["sensitiveName"],
      "file:lib/orders.ts": [],
      "file:components/panel.tsx": ["hotspotExemptName"],
      "sdk:openai": ["aiSdk"],
      "sdk:prisma": [],
    });
    expect(hidden.edges.map((e) => [e.source, e.serverClientUse])).toEqual([
      [ids.get("file:lib/orders.ts"), true],
      [ids.get("file:components/panel.tsx"), undefined],
    ]);
    expect(hidden.domains.map((d) => d.sharedArea)).toEqual([true, undefined]);
  });

  it("keeps the symbols that say how a file loads another, and the parts of a call", () => {
    const named = parseGraphIR({
      schemaVersion: GRAPH_IR_SCHEMA_VERSION,
      repo: { owner: "acme", name: "shop", commitSha: "1234567" },
      generatedAt: "2026-12-14T00:00:00.000Z",
      analyzerVersion: "0.1.0",
      redacted: false,
      stats: { totalFiles: 2, totalNodes: 2, totalEdges: 1, truncated: false },
      domains: [],
      nodes: ["a.ts", "b.ts"].map((filePath) => ({
        id: `file:${filePath}`,
        label: filePath,
        kind: "service",
        lane: "domain",
        filePath,
        exportedSymbols: [],
      })),
      edges: [
        {
          id: "file:a.ts->file:b.ts:import",
          source: "file:a.ts",
          target: "file:b.ts",
          kind: "import",
          confidence: "deterministic",
          symbols: ["*", "import()", "order.findMany"],
        },
      ],
    });
    const [symbolA, symbolB, call] = redactGraphIR(named, "a key").edges[0]?.symbols ?? [];
    expect([symbolA, symbolB]).toEqual(["*", "import()"]);
    expect(call).toMatch(/^sym_[0-9a-f]{32}\.sym_[0-9a-f]{32}$/);
  });

  it("gives the readers the answers of the map with real names", async () => {
    const leaks = await repo({
      "package.json": JSON.stringify({
        dependencies: { "@prisma/client": "6.0.0", openai: "4.0.0" },
      }),
      "app/page.tsx":
        "\"use client\";\nimport { PrismaClient } from '@prisma/client';\nexport default function P(){ return <div>{String(new PrismaClient())}</div>; }\n",
      "lib/db.ts":
        "import { PrismaClient } from '@prisma/client';\nexport const db = new PrismaClient();\n",
      "lib/ai.ts": "import OpenAI from 'openai';\nexport const ai = new OpenAI();\n",
      "components/Widget.tsx":
        "\"use client\";\nimport { db } from '../lib/db';\nexport function Widget(){ return <div>{String(db)}</div>; }\n",
    });
    for (const dir of [FIXTURE_DIR, leaks]) {
      const named = await analyze(dir);
      const ids = new Map<string, string>();
      const hidden = parseGraphIR(canonicalizeGraphIR(redactGraphIR(named, "a key", ids)));
      const answers = (ir: GraphIR, id: (value: string) => string) => {
        const health = scoreRepoHealth(ir);
        return {
          score: health.score,
          grade: health.grade,
          metrics: { ...health.metrics, aiSdksDetected: health.metrics.aiSdksDetected.length },
          issues: health.issues.map((issue) => `${issue.category} ${issue.severity}`).sort(),
          leaks: detectClientToServerLeaks(ir)
            .map((leak) => leak.reason)
            .sort(),
          helpers: sharedHelperIds(ir).size,
          hotspots: findHighBlastRadiusHotspots(ir).length,
          tangles: detectCrossDomainTangles(ir).tangles.length,
          risk: Object.fromEntries(
            ir.nodes
              .filter((n) => n.id.startsWith("file:"))
              .map((n) => [id(n.id), computeBlastRadius(ir, { changedNodeIds: [n.id] }).riskLevel]),
          ),
        };
      };
      const shown = answers(named, (value) => ids.get(value) ?? value);
      expect(answers(hidden, (value) => value)).toEqual(shown);
      expect(shown.leaks.length + shown.helpers).toBeGreaterThan(0);
    }
  });
});
