import { describe, expect, it } from "vitest";
import {
  EXTERNAL_SDK_REGISTRY,
  extractApiRoutePattern,
  extractModuleInfo,
  extractPrismaSchema,
  extractSqlSchema,
  matchApiRouteUrl,
  matchExternalSdk,
} from "../src/index.js";

describe("Oxc AST extractor", () => {
  it("extracts imports, dynamic imports, exports, directives, HTTP methods, fetch calls, and env key names only", () => {
    const source = `
      "use client";
      import Stripe from "stripe";
      import { createCheckout as startCheckout, type CheckoutInput } from "@/lib";
      import * as utils from "./utils";
      import "./side-effect.css";

      const secretVal = "${["sk", "live", "51N9xYzAbCdEfGhIjKlMnOpQrStUvWx"].join("_")}";
      const apiKey = process.env.STRIPE_API_KEY;
      const appUrl = process.env["NEXT_PUBLIC_APP_URL"];

      export async function GET() {
        await fetch("/api/checkout?mode=sub");
        await fetch(\`/api/users/\${apiKey}/profile\`);
        const lazy = await import("./lazy-mod");
        return { Stripe, startCheckout, utils, secretVal, appUrl, lazy };
      }

      export const POST = async () => null;
    `;

    const mod = extractModuleInfo("app/api/checkout/route.ts", source);

    expect(mod.directive).toBe("use_client");
    expect(mod.httpMethods).toEqual(["GET", "POST"]);
    expect(mod.definedExports).toEqual(["GET", "POST"]);
    expect(mod.imports).toHaveLength(4);
    expect(mod.imports[0]?.specifier).toBe("stripe");
    expect(mod.imports[1]?.bindings).toEqual([
      { importedName: "createCheckout", localName: "startCheckout", isType: false },
      { importedName: "CheckoutInput", localName: "CheckoutInput", isType: true },
    ]);
    expect(mod.imports[2]?.isNamespace).toBe(true);
    expect(mod.imports[2]?.namespaceLocalName).toBe("utils");
    expect(mod.imports[3]?.isSideEffect).toBe(true);
    expect(mod.dynamicImports).toEqual([{ specifier: "./lazy-mod", line: 15 }]);
    expect(mod.fetchCalls).toEqual([
      { path: "/api/checkout", line: 13 },
      { path: "/api/users/:param/profile", line: 14 },
    ]);
    // Env key names only — never values!
    expect(mod.envKeys).toEqual(["NEXT_PUBLIC_APP_URL", "STRIPE_API_KEY"]);
    expect(JSON.stringify(mod)).not.toContain("sk_live_");
  });

  it("extracts Drizzle tables and references() foreign keys from TS AST", () => {
    const source = `
      import { pgTable, text, integer, foreignKey } from "drizzle-orm/pg-core";

      export const orgs = pgTable("organizations", {
        id: text("id").primaryKey(),
      });

      export const projects = pgTable(
        "projects",
        {
          id: text("id").primaryKey(),
          orgId: text("org_id").notNull().references(() => orgs.id),
          budget: integer("budget"),
        },
        (table) => [
          foreignKey({
            columns: [table.orgId],
            foreignColumns: [orgs.id],
          }),
        ],
      );
    `;

    const mod = extractModuleInfo("db/schema.ts", source);
    expect(mod.drizzleTables).toHaveLength(2);
    expect(mod.drizzleTables[0]).toMatchObject({
      varName: "orgs",
      tableName: "organizations",
      dialect: "pg",
      exported: true,
    });
    expect(mod.drizzleTables[1]).toMatchObject({
      varName: "projects",
      tableName: "projects",
      exported: true,
    });
    expect(mod.drizzleTables[1]?.references.length).toBeGreaterThanOrEqual(1);
    expect(mod.drizzleTables[1]?.references[0]?.targetVarName).toBe("orgs");
    expect(mod.drizzleTables[1]?.references[0]?.columnName).toBe("orgId");
  });

  it("extracts Prisma client delegate operations from TS AST", () => {
    const source = `
      export async function load(prisma: any, id: string) {
        await prisma.user.findUnique({ where: { id } });
        return prisma.subscription.create({ data: { userId: id } });
      }
    `;

    const mod = extractModuleInfo("lib/repo.ts", source);
    expect(mod.prismaCalls).toEqual([
      { modelDelegate: "user", operation: "findUnique", line: 3 },
      { modelDelegate: "subscription", operation: "create", line: 4 },
    ]);
  });

  it("extracts CommonJS require() imports", () => {
    const source = `
      const helper = require("./helper.cjs");
      module.exports = { helper };
    `;

    const mod = extractModuleInfo("scripts/run.cjs", source);
    expect(mod.imports.map((i) => i.specifier)).toContain("./helper.cjs");
  });

  it("marks all TypeScript type-only import forms as isTypeOnly and not side-effect", () => {
    const source = `
      import type { Foo } from "./server-a";
      import type DefaultType from "./server-b";
      import type * as ServerTypes from "./server-c";
      import { type InlineOnly } from "./server-d";
      import type {} from "./server-e";
      import "./real-side-effect.css";
    `;

    const mod = extractModuleInfo("components/Widget.tsx", source);
    expect(mod.imports).toHaveLength(6);
    for (let i = 0; i < 5; i++) {
      expect(mod.imports[i]?.isTypeOnly).toBe(true);
      expect(mod.imports[i]?.isSideEffect).toBe(false);
    }
    expect(mod.imports[5]?.isTypeOnly).toBe(false);
    expect(mod.imports[5]?.isSideEffect).toBe(true);
  });

  it("marks imports written without `type` but used only in type positions, and keeps them as imports", () => {
    const source = `
      "use client";
      import { Integration, WorkspaceRole, Plan } from "@prisma/client";
      import * as Server from "../lib/server";
      import Settings from "../lib/settings";
      import { Badge, BadgeProps } from "./badge";
      import { schema } from "../lib/schema";
      import { unusedHelper } from "../lib/unused";

      type Row = Pick<Integration, "id"> & { plan: Plan };
      interface Props extends BadgeProps { row: Row; svc?: Server.Service; settings: typeof Settings }
      const allRoles = Object.values(WorkspaceRole);
      export const parsed: Integration | null = schema.parse({} as Plan);
      export function View(props: Props) {
        return <Badge label={allRoles.join()} />;
      }
    `;

    const mod = extractModuleInfo("components/view.tsx", source);
    const bySpecifier = new Map(mod.imports.map((imp) => [imp.specifier, imp]));
    const prisma = bySpecifier.get("@prisma/client");
    const marks = (specifier: string) =>
      bySpecifier
        .get(specifier)
        ?.bindings.map((b) => [b.localName, b.isType, b.usedOnlyAsType === true]);
    for (const imp of mod.imports) {
      expect(imp.isTypeOnly).toBe(false);
    }
    expect(marks("@prisma/client")).toEqual([
      ["Integration", false, true],
      ["WorkspaceRole", false, false],
      ["Plan", false, true],
    ]);
    expect(bySpecifier.get("../lib/server")?.namespaceUsedOnlyAsType).toBe(true);
    expect(marks("../lib/settings")).toEqual([["Settings", false, true]]);
    expect(marks("./badge")).toEqual([
      ["Badge", false, false],
      ["BadgeProps", false, true],
    ]);
    expect(marks("../lib/schema")).toEqual([["schema", false, false]]);
    expect(marks("../lib/unused")).toEqual([["unusedHelper", false, false]]);
  });

  it("keeps type-position imports when the compiler keeps value imports, and keeps JSX factory imports", () => {
    const typePositionClass = `
      import { BillingClient } from "../lib/billing-client";
      export function describe(client: BillingClient) { return String(client); }
    `;
    expect(
      extractModuleInfo("lib/describe.ts", typePositionClass).imports[0]?.bindings[0]
        ?.usedOnlyAsType === true,
    ).toBe(true);
    expect(
      extractModuleInfo("lib/describe.ts", typePositionClass, {
        keepsValueImports: true,
        jsxFactoryNames: [],
      }).imports[0]?.bindings[0]?.usedOnlyAsType === true,
    ).toBe(false);

    const pragmaFactory = `
      /** @jsx h */
      import { h } from "./renderer";
      export type Node = ReturnType<typeof h>;
      export const view = <div />;
    `;
    expect(
      extractModuleInfo("components/view.tsx", pragmaFactory, {
        keepsValueImports: false,
        jsxFactoryNames: [],
      }).imports[0]?.bindings[0]?.usedOnlyAsType === true,
    ).toBe(false);

    const classicReact = `
      import React from "react";
      export const View: React.FC = () => <div />;
    `;
    expect(
      extractModuleInfo("components/view.tsx", classicReact).imports[0]?.bindings[0]
        ?.usedOnlyAsType === true,
    ).toBe(false);
    expect(
      extractModuleInfo("components/view.tsx", classicReact, {
        keepsValueImports: false,
        jsxFactoryNames: [],
      }).imports[0]?.bindings[0]?.usedOnlyAsType === true,
    ).toBe(true);
  });

  it("keeps type-position imports as runtime imports in plain JavaScript and in decorated files", () => {
    const jsMod = extractModuleInfo(
      "lib/plain.js",
      `import { Thing } from "./thing"; export const x = 1;`,
    );
    expect(jsMod.imports[0]?.bindings[0]?.usedOnlyAsType === true).toBe(false);

    const decorated = extractModuleInfo(
      "lib/service.ts",
      `
        import { Repo } from "./repo";
        import { Injectable } from "./di";
        @Injectable()
        export class Service { constructor(private repo: Repo) {} }
      `,
    );
    expect(
      decorated.imports.find((i) => i.specifier === "./repo")?.bindings[0]?.usedOnlyAsType,
    ).toBeUndefined();
  });
});

describe("Prisma extractor", () => {
  it("extracts models, @@map names, delegate mappings, and owning-side @relation FKs", () => {
    const prisma = `
      model User {
        id            String         @id
        subscriptions Subscription[]
        @@map("users")
      }

      model Subscription {
        id     String @id
        userId String
        user   User   @relation(fields: [userId], references: [id])
        @@map("subscriptions")
      }
    `;

    const res = extractPrismaSchema("prisma/schema.prisma", prisma);
    expect(res.tables.map((t) => ({ id: t.id, name: t.name }))).toEqual([
      { id: "table:users", name: "users" },
      { id: "table:subscriptions", name: "subscriptions" },
    ]);
    expect(res.delegateToTableId.get("user")).toBe("table:users");
    expect(res.delegateToTableId.get("subscription")).toBe("table:subscriptions");
    expect(res.foreignKeys).toEqual([
      expect.objectContaining({
        sourceTableId: "table:subscriptions",
        targetTableId: "table:users",
        symbol: "user",
      }),
    ]);
  });
});

describe("SQL extractor", () => {
  it("parses CREATE TABLE, inline REFERENCES, table-level FOREIGN KEY, ALTER TABLE, and ignores comments", () => {
    const sql = `
      -- CREATE TABLE fake_commented (id INT);
      /* CREATE TABLE also_commented (id INT REFERENCES users(id)); */
      CREATE TABLE IF NOT EXISTS "public"."audit_logs" (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL REFERENCES "public"."organizations"(id),
        action TEXT NOT NULL
      );

      CREATE TABLE webhook_events (
        id TEXT PRIMARY KEY,
        subscription_id TEXT,
        CONSTRAINT fk_sub FOREIGN KEY (subscription_id) REFERENCES subscriptions(id)
      );

      ALTER TABLE webhook_events
        ADD CONSTRAINT fk_org FOREIGN KEY (org_id) REFERENCES organizations(id);
    `;

    const res = extractSqlSchema("db/migrations/0001.sql", sql);
    expect(res.tables.map((t) => t.id)).toEqual(["table:audit_logs", "table:webhook_events"]);
    expect(res.foreignKeys).toEqual([
      expect.objectContaining({
        sourceTableId: "table:audit_logs",
        targetTableId: "table:organizations",
        symbol: "org_id",
      }),
      expect.objectContaining({
        sourceTableId: "table:webhook_events",
        targetTableId: "table:subscriptions",
        symbol: "subscription_id",
      }),
      expect.objectContaining({
        sourceTableId: "table:webhook_events",
        targetTableId: "table:organizations",
        symbol: "org_id",
      }),
    ]);
  });
});

describe("External SDK registry and route matcher", () => {
  it("contains 50+ curated production SDKs and matches exact and scoped packages", () => {
    expect(EXTERNAL_SDK_REGISTRY.length).toBeGreaterThanOrEqual(50);

    expect(matchExternalSdk("stripe")?.id).toBe("sdk:stripe");
    expect(matchExternalSdk("@supabase/supabase-js")?.id).toBe("sdk:supabase");
    expect(matchExternalSdk("@clerk/nextjs/server")?.id).toBe("sdk:clerk");
    expect(matchExternalSdk("@aws-sdk/client-s3")?.id).toBe("sdk:aws");
    expect(matchExternalSdk("@anthropic-ai/sdk")?.id).toBe("sdk:anthropic");
    expect(matchExternalSdk("openai/resources/responses")?.id).toBe("sdk:openai");
    expect(matchExternalSdk("@upstash/redis")?.id).toBe("sdk:upstash-redis");
    expect(matchExternalSdk("resend")?.id).toBe("sdk:resend");
    expect(matchExternalSdk("bullmq")?.id).toBe("sdk:bullmq");
    expect(matchExternalSdk("twilio")?.id).toBe("sdk:twilio");
    // Expanded AI SDK coverage
    expect(matchExternalSdk("@mistralai/mistralai")?.id).toBe("sdk:mistral");
    expect(matchExternalSdk("ollama")?.id).toBe("sdk:ollama");
    expect(matchExternalSdk("together-ai")?.id).toBe("sdk:together-ai");
    expect(matchExternalSdk("@openrouter/sdk")?.id).toBe("sdk:openrouter");
    expect(matchExternalSdk("@ai-sdk/openai")?.id).toBe("sdk:openai");
    expect(matchExternalSdk("@ai-sdk/anthropic")?.id).toBe("sdk:anthropic");
    expect(matchExternalSdk("@ai-sdk/google")?.id).toBe("sdk:google-genai");
    expect(matchExternalSdk("@aws-sdk/client-bedrock-runtime")?.id).toBe("sdk:aws-bedrock");
    expect(matchExternalSdk("./local-file")).toBeNull();
    expect(matchExternalSdk("node:fs")).toBeNull();
  });

  it("matches static, dynamic, and catch-all Next.js API route patterns", () => {
    expect(extractApiRoutePattern("app/api/checkout/route.ts")).toBe("/api/checkout");
    expect(extractApiRoutePattern("src/app/(authed)/api/users/[id]/route.ts")).toBe(
      "/api/users/[id]",
    );
    expect(extractApiRoutePattern("pages/api/webhooks/stripe.ts")).toBe("/api/webhooks/stripe");

    expect(matchApiRouteUrl("/api/checkout", "/api/checkout")).toBe(true);
    expect(matchApiRouteUrl("/api/users/:param", "/api/users/[id]")).toBe(true);
    expect(matchApiRouteUrl("/api/users/42", "/api/users/[id]")).toBe(true);
    expect(matchApiRouteUrl("/api/files/a/b/c", "/api/files/[...slug]")).toBe(true);
    expect(matchApiRouteUrl("/api/other", "/api/checkout")).toBe(false);
  });
});
