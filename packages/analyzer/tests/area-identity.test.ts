import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeRepository } from "../src/index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function writeRepo(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-areas-"));
  tempDirs.push(dir);
  for (const [rel, source] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, source, "utf8");
  }
  return dir;
}

function analyze(rootDir: string) {
  return analyzeRepository({
    rootDir,
    owner: "acme",
    name: "areas",
    commitSha: "abc1234",
  });
}

const PAGE = "export default function Page() { return <div/> }\n";
const FILE = "export const value = 1;\n";

describe("area names and app identity", () => {
  it("does not turn a file that sits directly in app/ into its own area", async () => {
    const rootDir = await writeRepo({
      "app/robots.ts": "export default function robots() { return {} }\n",
      "app/sitemap.ts": "export default function sitemap() { return [] }\n",
      "app/providers.tsx": "'use client'; export function Providers() { return null }\n",
      "app/not-found.tsx": "export default function NotFound() { return <div/> }\n",
      "app/manifest.ts": "export default function manifest() { return {} }\n",
      "app/(site)/icon.tsx": "export default function Icon() { return null }\n",
      "src/app/sitemap.ts": "export default function sitemap() { return [] }\n",
      "app/dashboard/page.tsx": PAGE,
      "app/dashboard/robots.ts": FILE,
      "app/api/users/route.ts": "export function GET() { return Response.json([]) }\n",
    });

    const ir = await analyze(rootDir);
    const byPath = new Map(
      ir.nodes.filter((node) => node.filePath).map((node) => [node.filePath, node]),
    );
    const labels = ir.domains.map((domain) => domain.label);

    for (const filePath of [
      "app/robots.ts",
      "app/sitemap.ts",
      "app/providers.tsx",
      "app/not-found.tsx",
      "app/manifest.ts",
      "app/(site)/icon.tsx",
      "src/app/sitemap.ts",
    ]) {
      expect(byPath.get(filePath)).toMatchObject({
        appId: "app:main",
        domainId: "domain:main:core",
      });
    }

    expect(byPath.get("app/dashboard/page.tsx")).toMatchObject({
      appId: "app:main",
      domainId: "domain:main:dashboard",
    });
    expect(byPath.get("app/dashboard/robots.ts")).toMatchObject({
      domainId: "domain:main:dashboard",
    });
    expect(byPath.get("app/api/users/route.ts")).toMatchObject({
      domainId: "domain:main:users",
    });

    expect(labels).not.toEqual(expect.arrayContaining(["Robots Ts", "Sitemap Ts"]));
    expect(labels).not.toEqual(
      expect.arrayContaining(["Providers Tsx", "Not Found Tsx", "Manifest Ts", "Icon Tsx"]),
    );
    expect(ir.domains.find((domain) => domain.id === "domain:main:core")?.label).toBe("Core");
    expect(ir.domains.find((domain) => domain.id === "domain:main:dashboard")?.label).toBe(
      "Dashboard",
    );
    expect(ir.domains.filter((domain) => domain.id === "domain:main:core")).toHaveLength(1);
  });

  it("keeps each app's areas apart when inner paths match, with stable collision-resistant ids", async () => {
    const files = {
      "apps/web/app/dashboard/page.tsx": PAGE,
      "apps/admin/app/dashboard/page.tsx": PAGE,
      "apps/web/app/robots.ts": FILE,
      "apps/admin/app/robots.ts": FILE,
      "apps/web/app/admin-billing/page.tsx": PAGE,
      "apps/web-admin/app/billing/page.tsx": PAGE,
      "apps/web/app.dub.co/page.tsx": PAGE,
      "apps/web/app.dub.co/pricing/page.tsx": PAGE,
      "apps/web/app/app.dub.co/login/page.tsx": PAGE,
      "apps/billing/src/index.ts": FILE,
      "packages/billing/src/index.ts": FILE,
      "services/billing/src/index.ts": FILE,
    };
    const rootDir = await writeRepo(files);
    const first = await analyze(rootDir);
    const second = await analyze(rootDir);
    const byPath = new Map(
      first.nodes.filter((node) => node.filePath).map((node) => [node.filePath, node]),
    );

    expect(byPath.get("apps/web/app/dashboard/page.tsx")).toMatchObject({
      appId: "app:apps:web",
      domainId: "domain:apps:web:dashboard",
    });
    expect(byPath.get("apps/admin/app/dashboard/page.tsx")).toMatchObject({
      appId: "app:apps:admin",
      domainId: "domain:apps:admin:dashboard",
    });
    expect(byPath.get("apps/web/app/robots.ts")?.domainId).toBe("domain:apps:web:core");
    expect(byPath.get("apps/admin/app/robots.ts")?.domainId).toBe("domain:apps:admin:core");
    expect(byPath.get("apps/web/app/admin-billing/page.tsx")?.domainId).toBe(
      "domain:apps:web:admin-billing",
    );
    expect(byPath.get("apps/web-admin/app/billing/page.tsx")?.domainId).toBe(
      "domain:apps:web-admin:billing",
    );
    expect(byPath.get("apps/web/app.dub.co/page.tsx")?.domainId).toBe("domain:apps:web:core");
    expect(byPath.get("apps/web/app.dub.co/pricing/page.tsx")?.domainId).toBe(
      "domain:apps:web:pricing",
    );
    expect(byPath.get("apps/web/app/app.dub.co/login/page.tsx")?.domainId).toBe(
      "domain:apps:web:login",
    );

    const areaIds = [
      "domain:apps:web:dashboard",
      "domain:apps:admin:dashboard",
      "domain:apps:web:core",
      "domain:apps:admin:core",
      "domain:apps:web:admin-billing",
      "domain:apps:web-admin:billing",
      "domain:apps:billing:core",
      "domain:packages:billing:billing",
      "domain:services:billing:billing",
    ];
    expect(new Set(areaIds).size).toBe(areaIds.length);
    for (const areaId of areaIds) {
      const domain = first.domains.find((item) => item.id === areaId);
      expect(domain).toBeDefined();
      expect(domain?.label).not.toMatch(/:/);
      expect(domain?.label).not.toMatch(/\bTsx?\b/);
    }
    expect(first.domains.find((domain) => domain.id === "domain:apps:web:dashboard")?.label).toBe(
      "Dashboard",
    );
    expect(first.domains.find((domain) => domain.id === "domain:apps:admin:dashboard")?.label).toBe(
      "Dashboard",
    );
    expect(first.domains.find((domain) => domain.id === "domain:apps:web:dashboard")?.appId).toBe(
      "app:apps:web",
    );
    expect(first.domains.find((domain) => domain.id === "domain:apps:admin:dashboard")?.appId).toBe(
      "app:apps:admin",
    );
    expect(first.domains.filter((domain) => domain.label === "Dashboard")).toHaveLength(2);
    expect(first.domains.map((domain) => domain.label)).not.toContain("App Dub Co");

    const secondByPath = new Map(
      second.nodes.filter((node) => node.filePath).map((node) => [node.filePath, node]),
    );
    for (const filePath of Object.keys(files)) {
      expect(secondByPath.get(filePath)?.domainId).toBe(byPath.get(filePath)?.domainId);
      expect(secondByPath.get(filePath)?.appId).toBe(byPath.get(filePath)?.appId);
    }
  });

  it("treats a top folder such as services/billing as its own app and leaves the root app alone", async () => {
    const rootDir = await writeRepo({
      "lib/root.ts": FILE,
      "services/billing.ts": FILE,
      "services/billing/src/index.ts": FILE,
      "services/billing/src/invoices/create.ts": FILE,
      "services/mailer/src/index.ts": FILE,
      "apps/web/app/dashboard/page.tsx": PAGE,
    });
    const ir = await analyze(rootDir);
    const byPath = new Map(
      ir.nodes.filter((node) => node.filePath).map((node) => [node.filePath, node]),
    );

    expect(byPath.get("lib/root.ts")).toMatchObject({
      appId: "app:main",
      domainId: "domain:main:root",
    });
    expect(byPath.get("services/billing.ts")).toMatchObject({ appId: "app:main" });
    expect(byPath.get("services/billing.ts")?.domainId).not.toContain("services:billing");
    expect(byPath.get("services/billing/src/index.ts")).toMatchObject({
      appId: "app:services:billing",
      domainId: "domain:services:billing:billing",
    });
    expect(byPath.get("services/billing/src/invoices/create.ts")).toMatchObject({
      appId: "app:services:billing",
      domainId: "domain:services:billing:billing",
    });
    expect(byPath.get("services/mailer/src/index.ts")).toMatchObject({
      appId: "app:services:mailer",
      domainId: "domain:services:mailer:mailer",
    });
    expect(byPath.get("apps/web/app/dashboard/page.tsx")).toMatchObject({
      appId: "app:apps:web",
      domainId: "domain:apps:web:dashboard",
    });

    const billing = ir.domains.find((domain) => domain.id === "domain:services:billing:billing");
    const mailer = ir.domains.find((domain) => domain.id === "domain:services:mailer:mailer");
    expect(billing).toMatchObject({ label: "Billing", appId: "app:services:billing" });
    expect(mailer).toMatchObject({ label: "Mailer", appId: "app:services:mailer" });
    expect(billing?.id).not.toBe(mailer?.id);
  });

  it("keeps a folder with a dot in its name as an app folder", async () => {
    const rootDir = await writeRepo({ "apps/next.js/app/dashboard/page.tsx": PAGE });
    const ir = await analyze(rootDir);
    const node = ir.nodes.find((item) => item.filePath === "apps/next.js/app/dashboard/page.tsx");
    expect(node).toMatchObject({
      appId: "app:apps:next-js",
      domainId: "domain:apps:next-js:dashboard",
    });
    expect(
      ir.domains.find((domain) => domain.id === "domain:apps:next-js:dashboard"),
    ).toMatchObject({ label: "Dashboard", appId: "app:apps:next-js" });
  });

  it("names an area after a route folder with a dot in its name", async () => {
    const rootDir = await writeRepo({
      "app/sw.js/route.ts": "export function GET() { return new Response('') }\n",
      "app/api/sw.js/route.ts": "export function GET() { return new Response('') }\n",
      "app/app.example.com/sw.js/page.tsx": PAGE,
    });
    const ir = await analyze(rootDir);
    const byPath = new Map(
      ir.nodes.filter((node) => node.filePath).map((node) => [node.filePath, node]),
    );
    for (const filePath of [
      "app/sw.js/route.ts",
      "app/api/sw.js/route.ts",
      "app/app.example.com/sw.js/page.tsx",
    ]) {
      expect(byPath.get(filePath)).toMatchObject({
        appId: "app:main",
        domainId: "domain:main:sw-js",
      });
    }
  });

  it("keeps a file named like an app folder in its package area", async () => {
    const rootDir = await writeRepo({
      "packages/backend/src/app.ts": FILE,
      "packages/backend/src/app.config.ts": FILE,
      "packages/backend/src/server.ts": FILE,
    });
    const ir = await analyze(rootDir);
    const byPath = new Map(
      ir.nodes.filter((node) => node.filePath).map((node) => [node.filePath, node]),
    );
    for (const filePath of [
      "packages/backend/src/app.ts",
      "packages/backend/src/app.config.ts",
      "packages/backend/src/server.ts",
    ]) {
      expect(byPath.get(filePath)).toMatchObject({
        appId: "app:packages:backend",
        domainId: "domain:packages:backend:backend",
      });
    }
  });
});
