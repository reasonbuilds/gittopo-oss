import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { computeBlastRadius } from "@gittopo/graph-ir";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeRepository } from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempRepo(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-barrel-"));
  tempDirs.push(dir);
  const { mkdir } = await import("node:fs/promises");

  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("2-pass symbol-level barrel re-export resolver", () => {
  it("bypasses nested named, aliased, default-as-named, and star barrel re-exports without star-hub blast radius", async () => {
    const rootDir = await makeTempRepo({
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: { "@/*": ["./*"] },
        },
      }),
      "lib/services/billing.ts": `
        export function createCheckout() {
          return "checkout";
        }
      `,
      "lib/services/invoicing.ts": `
        export function generateInvoice() {
          return "invoice";
        }
      `,
      "lib/services/Widget.tsx": `
        export default function Widget() {
          return <div />;
        }
      `,
      // Nested barrel 1
      "lib/services/index.ts": `
        export { createCheckout as startCheckout } from "./billing";
        export * from "./invoicing";
        export { default as WidgetCard } from "./Widget";
      `,
      // Top-level barrel 2 re-exporting from nested barrel 1
      "lib/index.ts": `
        export * from "./services";
      `,
      "app/checkout/page.tsx": `
        import { startCheckout, WidgetCard } from "@/lib";
        export default function CheckoutPage() {
          startCheckout();
          return <WidgetCard />;
        }
      `,
      "app/invoices/page.tsx": `
        import { generateInvoice } from "@/lib";
        export default function InvoicesPage() {
          return <div>{generateInvoice()}</div>;
        }
      `,
    });

    const ir = await analyzeRepository({
      rootDir,
      owner: "acme",
      name: "barrel-test",
      commitSha: "aaaaaaa",
    });

    // Checkout page connects directly to billing.ts and Widget.tsx (bypassing BOTH barrels!)
    const checkoutEdges = ir.edges.filter((e) => e.source === "file:app/checkout/page.tsx");
    expect(checkoutEdges.map((e) => e.target).sort()).toEqual([
      "file:lib/services/Widget.tsx",
      "file:lib/services/billing.ts",
    ]);
    expect(checkoutEdges.find((e) => e.target === "file:lib/services/billing.ts")?.symbols).toEqual(
      ["startCheckout"],
    );

    // Invoices page connects directly to invoicing.ts
    const invoiceEdges = ir.edges.filter((e) => e.source === "file:app/invoices/page.tsx");
    expect(invoiceEdges.map((e) => e.target)).toEqual(["file:lib/services/invoicing.ts"]);

    // Barrel re-exports are followed through, so no consumer edge points at the barrel file.
    const barrelEdges = ir.edges.filter(
      (e) => e.target === "file:lib/index.ts" || e.target === "file:lib/services/index.ts",
    );
    expect(barrelEdges).toEqual([]);

    // Blast radius of billing.ts hits ONLY checkout/page.tsx, NEVER invoices/page.tsx!
    const blast = computeBlastRadius(ir, {
      changedNodeIds: ["file:lib/services/billing.ts"],
      maxUpstreamHops: 3,
      includeUtilities: true,
    });
    expect(blast.impactedRoutes).toEqual(["file:app/checkout/page.tsx"]);
    expect(blast.subgraphNodeIds).not.toContain("file:app/invoices/page.tsx");
    expect(blast.subgraphNodeIds).not.toContain("file:lib/services/invoicing.ts");
  });

  it("terminates deterministically on cyclic re-export barrels without infinite recursion", async () => {
    const rootDir = await makeTempRepo({
      "a.ts": `export * from "./b";`,
      "b.ts": `export * from "./a";`,
      "consumer.ts": `
        import { missingSymbol } from "./a";
        export const x = missingSymbol;
      `,
    });

    const ir = await analyzeRepository({
      rootDir,
      owner: "acme",
      name: "cyclic-barrel",
      commitSha: "bbbbbbb",
    });

    expect(ir.nodes.length).toBe(3);
    expect(ir.edges.some((e) => e.source === "file:consumer.ts")).toBe(true);
  });
});
