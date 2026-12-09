import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { computeBlastRadius, detectCycles, scoreRepoHealth } from "@gittopo/graph-ir";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeRepository } from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempRepo(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-helper-"));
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
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

const tsconfig = JSON.stringify({
  compilerOptions: { baseUrl: ".", paths: { "@/*": ["./*"] } },
});

describe("shared helper rule", () => {
  it("does not hide a folder-named file that few files import", async () => {
    const rootDir = await makeTempRepo({
      "tsconfig.json": tsconfig,
      "src/shared/charge.ts": "export const charge = () => 1;",
      "src/common/guard.ts": "export const guard = () => 1;",
      "src/types/order.ts": "export const ORDER = 1;",
      "app/pay/page.tsx":
        "import { charge } from '../../src/shared/charge'; import { guard } from '../../src/common/guard'; export default function P(){ guard(); return charge(); }\n",
    });

    const ir = await analyzeRepository({
      rootDir,
      owner: "acme",
      name: "app",
      commitSha: "abc1234",
    });
    const marks = ir.nodes
      .filter((node) => node.filePath?.endsWith(".ts") || node.filePath?.endsWith(".tsx"))
      .map((node) => `${node.filePath} kind=${node.kind} helper=${node.isUtility === true}`);

    expect(marks).toContain("src/shared/charge.ts kind=service helper=false");
    expect(marks).toContain("src/common/guard.ts kind=service helper=false");
    expect(marks).toContain("src/types/order.ts kind=service helper=false");

    const blast = computeBlastRadius(ir, { changedNodeIds: ["file:src/shared/charge.ts"] });
    expect(blast.impactedRoutes).toContain("file:app/pay/page.tsx");
    expect(blast.riskLevel).toBe("medium");
  });

  it("reports an import loop through lib/shared/money.ts", async () => {
    const rootDir = await makeTempRepo({
      "tsconfig.json": tsconfig,
      "lib/orders.ts":
        "import { format } from './shared/money'; export const place = () => format(1);",
      "lib/shared/money.ts":
        "import { place } from '../orders'; export const format = (n: number) => place() + n;",
    });

    const ir = await analyzeRepository({
      rootDir,
      owner: "acme",
      name: "app",
      commitSha: "abc1234",
    });
    const money = ir.nodes.find((node) => node.id === "file:lib/shared/money.ts");
    expect(money?.isUtility).toBeUndefined();
    expect(money?.kind).not.toBe("utility");

    const cycles = detectCycles(ir, { excludeUtilities: true });
    expect(cycles.cycles).toEqual([["file:lib/orders.ts", "file:lib/shared/money.ts"]]);
    expect(scoreRepoHealth(ir).metrics.circularDeps).toBe(1);
    expect(scoreRepoHealth(ir).score).toBeLessThan(100);
  });
});
