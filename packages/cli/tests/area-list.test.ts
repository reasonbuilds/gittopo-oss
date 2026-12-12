import path from "node:path";
import type * as analyzer from "@gittopo/analyzer";
import { describe, expect, it, vi } from "vitest";
import { type CliIO, runCli } from "../src/index.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "../../../fixtures/next-saas-demo");

vi.mock("@gittopo/analyzer", async (importOriginal) => {
  const actual = await importOriginal<typeof analyzer>();
  return {
    ...actual,
    analyzeRepositoryWithCoverage: async (
      ...args: Parameters<typeof actual.analyzeRepositoryWithCoverage>
    ) => {
      const result = await actual.analyzeRepositoryWithCoverage(...args);
      const { ir } = result;
      const idOf = (label: string) => ir.domains.find((d) => d.label === label)?.id ?? "";
      const moved: Record<string, string> = {
        [idOf("Billing")]: "domain:apps:web:billing",
        [idOf("Checkout")]: "domain:apps:shop:billing",
      };
      return {
        ...result,
        ir: {
          ...ir,
          domains: ir.domains.map((d) =>
            moved[d.id] ? { ...d, id: moved[d.id] as string, label: "Billing" } : d,
          ),
          nodes: ir.nodes.map((n) =>
            n.domainId && moved[n.domainId] ? { ...n, domainId: moved[n.domainId] } : n,
          ),
        },
      };
    },
  };
});

describe("analyze area list", () => {
  it("lists areas of two apps that share a name with their app", async () => {
    const stdout: string[] = [];
    const io: CliIO = { stdout: (line) => stdout.push(line), stderr: () => {} };
    expect(await runCli(["analyze", FIXTURE_DIR, "--dry-run"], io)).toBe(0);
    const domains = stdout.find((line) => line.includes("Domains:")) ?? "";
    expect(domains).toContain("Billing (apps/shop)");
    expect(domains).toContain("Billing (apps/web)");
    expect(domains).toContain("Invoices");
    expect(domains).not.toContain("Invoices (");
  });
});
