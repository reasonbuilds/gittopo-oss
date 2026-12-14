import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { analyzeRepository } from "@gittopo/analyzer";
import { afterAll, expect, it } from "vitest";
import { getPrArchitectureDiff } from "../src/index.js";

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function analyze(files: Record<string, string>, commitSha: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), "gittopo-mcp-compare-"));
  dirs.push(root);
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  return analyzeRepository({ rootDir: root, owner: "acme", name: "shop", commitSha });
}

it("lists a loop that grew once and the former users of a deleted file", async () => {
  const page =
    "import { c } from '../../c';\nexport default function P() { return <div>{c}</div>; }\n";
  const base = await analyze(
    {
      "a.ts": "import { b } from './b';\nexport const a = () => b;\n",
      "b.ts": "import { a } from './a';\nexport const b = () => a;\n",
      "c.ts": "import { u } from './u';\nexport const c = u;\n",
      "u.ts": "export const u = 1;\n",
      "app/x/page.tsx": page,
    },
    "1111111",
  );
  const head = await analyze(
    {
      "a.ts": "import { b } from './b';\nexport const a = () => b;\n",
      "b.ts": "import { a } from './a';\nimport { d } from './d';\nexport const b = () => a + d;\n",
      "d.ts": "import { a } from './a';\nexport const d = () => a;\n",
      "u.ts": "export const u = 1;\n",
      "app/x/page.tsx": page,
    },
    "2222222",
  );
  const answer = getPrArchitectureDiff(
    { ir: head },
    { changed_files: ["b.ts", "c.ts", "d.ts"], base_ir: base },
  );
  expect(answer.mode).toBe("full_diff");
  expect(answer.introducedCycles).toEqual([]);
  expect(answer.resolvedCyclesCount).toBe(0);
  expect(answer.changedCycles).toEqual([
    { before: [["a.ts", "b.ts"]], after: [["a.ts", "b.ts", "d.ts"]], grew: true },
  ]);
  expect(answer.formerImpact).toEqual({
    changedNodes: ["b.ts", "c.ts"],
    users: ["a.ts", "app/x/page.tsx"],
    uses: ["u.ts"],
  });
  expect(answer.riskLevel).toBe("high");
});

it("names the files of a loop before the change from the base map", async () => {
  const base = await analyze(
    {
      "a.ts": "import { b } from './b';\nexport const a = () => b;\n",
      "b.ts": "import { e } from './e';\nexport const b = () => e;\n",
      "e.ts": "import { a } from './a';\nexport const e = () => a;\n",
    },
    "1111111",
  );
  const head = await analyze(
    {
      "a.ts": "import { b } from './b';\nexport const a = () => b;\n",
      "b.ts": "import { a } from './a';\nexport const b = () => a;\n",
    },
    "2222222",
  );
  const answer = getPrArchitectureDiff(
    { ir: head },
    { changed_files: ["b.ts", "e.ts"], base_ir: base },
  );
  expect(answer.changedCycles).toEqual([
    { before: [["a.ts", "b.ts", "e.ts"]], after: [["a.ts", "b.ts"]], grew: false },
  ]);
});

it("gives an empty list of changed loops and no former impact without a base map", async () => {
  const head = await analyze(
    {
      "a.ts": "import { b } from './b';\nexport const a = () => b;\n",
      "b.ts": "import { a } from './a';\nexport const b = () => a;\n",
    },
    "2222222",
  );
  const answer = getPrArchitectureDiff({ ir: head }, { changed_files: ["b.ts"] });
  expect(answer.mode).toBe("blast_radius_only");
  expect(answer.changedCycles).toEqual([]);
  expect(answer).not.toHaveProperty("formerImpact");
});
