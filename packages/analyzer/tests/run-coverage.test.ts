import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  analyzeRepositoryWithCoverage,
  extractModuleInfo,
  mapInputKind,
  scanRepositoryFiles,
} from "../src/index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeRepo(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-coverage-"));
  tempDirs.push(dir);
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), content);
  }
  return dir;
}

function analyze(rootDir: string) {
  return analyzeRepositoryWithCoverage({
    rootDir,
    owner: "acme",
    name: "coverage",
    commitSha: "1234567",
  });
}

const PAGE = "export default function Page() { return <div />; }\n";

describe("folders and files a run does not read", () => {
  it("reads folders named like build output below the top level", async () => {
    const dir = await makeRepo({
      "app/build/page.tsx": PAGE,
      "app/vendor/page.tsx": PAGE,
      "app/coverage/page.tsx": PAGE,
      "src/out/report.ts": "export const report = 1;\n",
      "src/dist/x.ts": "export const x = 1;\n",
      "app/home/page.tsx": PAGE,
    });
    const { ir, coverage } = await analyze(dir);
    expect(ir.stats.totalFiles).toBe(6);
    expect(coverage.skippedFolders).toBe(0);
  });

  it("skips tool folders at the top level and node_modules at every depth, and counts them", async () => {
    const dir = await makeRepo({
      "dist/bundle.js": "export const bundle = 1;\n",
      "coverage/lcov.js": "export const lcov = 1;\n",
      "node_modules/left-pad/index.js": "module.exports = 1;\n",
      "packages/web/node_modules/left-pad/index.js": "module.exports = 1;\n",
      "packages/web/dist/page.js": "export const page = 1;\n",
      "src/index.ts": "export const main = 1;\n",
    });
    const scanned = await scanRepositoryFiles(dir);
    expect(scanned.codeFiles).toEqual(["packages/web/dist/page.js", "src/index.ts"]);
    expect(scanned.skippedFolders).toBe(4);
    expect(mapInputKind("dist/bundle.js")).toBeUndefined();
    expect(mapInputKind("packages/web/node_modules/left-pad/index.js")).toBeUndefined();
    expect(mapInputKind("packages/web/dist/page.js")).toBe("code");
  });

  it("follows the repository's .gitignore files, nested ones and negated patterns included", async () => {
    const dir = await makeRepo({
      ".gitignore": [
        "# build output",
        "generated/",
        "/tmp",
        "*.gen.ts",
        "!keep.gen.ts",
        "docs/**/drafts",
        "\\#hash.ts",
        "notes?.ts",
        "[ab]-old.ts",
        "",
      ].join("\n"),
      "generated/client.ts": "export const client = 1;\n",
      "src/generated/client.ts": "export const client = 1;\n",
      "tmp/scratch.ts": "export const scratch = 1;\n",
      "src/tmp/kept.ts": "export const kept = 1;\n",
      "src/api.gen.ts": "export const api = 1;\n",
      "src/keep.gen.ts": "export const keep = 1;\n",
      "docs/a/b/drafts/one.ts": "export const one = 1;\n",
      "docs/drafts/two.ts": "export const two = 1;\n",
      "#hash.ts": "export const hash = 1;\n",
      "notes1.ts": "export const notes = 1;\n",
      "a-old.ts": "export const old = 1;\n",
      "c-old.ts": "export const old = 1;\n",
      "packages/ui/.gitignore": "local.ts\n!/generated/\n",
      "packages/ui/local.ts": "export const local = 1;\n",
      "packages/ui/button.ts": "export const button = 1;\n",
      "src/main.ts": "export const main = 1;\n",
    });
    const scanned = await scanRepositoryFiles(dir);
    expect(scanned.codeFiles).toEqual([
      "c-old.ts",
      "packages/ui/button.ts",
      "src/keep.gen.ts",
      "src/main.ts",
      "src/tmp/kept.ts",
    ]);
    expect(scanned.skippedFolders).toBe(5);
    expect(scanned.ignoredFiles).toBe(5);
  });

  it("reads bracket expressions in .gitignore the way git does, and never stops on a bad one", async () => {
    const dir = await makeRepo({
      ".gitignore": [
        "[[:digit:]]*.ts",
        "[!-.]x.ts",
        "[z-a].ts",
        "[abc",
        "[[:nonsense:]].ts",
        "",
      ].join("\n"),
      "1-old.ts": "export const old = 1;\n",
      "ax.ts": "export const ax = 1;\n",
      "-x.ts": "export const dash = 1;\n",
      "z.ts": "export const z = 1;\n",
      "m.ts": "export const m = 1;\n",
      "n.ts": "export const n = 1;\n",
    });
    const scanned = await scanRepositoryFiles(dir);
    expect(scanned.codeFiles).toEqual(["-x.ts", "m.ts", "n.ts"]);
    expect(scanned.ignoredFiles).toBe(3);
  });

  it("does not take back a file inside a folder that .gitignore skips", async () => {
    const dir = await makeRepo({
      ".gitignore": "generated/\n!generated/keep.ts\n",
      "generated/keep.ts": "export const keep = 1;\n",
      "src/main.ts": "export const main = 1;\n",
    });
    const scanned = await scanRepositoryFiles(dir);
    expect(scanned.codeFiles).toEqual(["src/main.ts"]);
    expect(scanned.skippedFolders).toBe(1);
  });

  it("counts symbolic links and files of other types", async () => {
    const dir = await makeRepo({
      "src/main.ts": "export const main = 1;\n",
      "src/types.d.ts": "export type Id = string;\n",
      "src/logo.svg": "<svg />\n",
      "README.md": "# Demo\n",
      "package.json": "{}\n",
    });
    await symlink(path.join(dir, "src"), path.join(dir, "linked-src"), "dir");
    await symlink(path.join(dir, "src/main.ts"), path.join(dir, "linked.ts"), "file");
    const { coverage } = await analyze(dir);
    expect(coverage.skippedLinks).toBe(2);
    expect(coverage.otherTypeFiles).toBe(3);
  });
});

describe("files and settings a run cannot read in full", () => {
  it("reads JSX in .js files and counts and names files with a syntax error", async () => {
    const dir = await makeRepo({
      "src/App.js":
        "import { helper } from './helper';\nexport default function App() { return <div>{helper()}</div>; }\n",
      "src/helper.js": "export const helper = () => 1;\n",
      "src/broken.ts": "import { helper } from './helper';\nexport const value = ;\n",
    });
    const { ir, coverage } = await analyze(dir);
    expect(coverage.unparsedFiles).toEqual(["src/broken.ts"]);
    expect(extractModuleInfo("src/App.js", "export const A = () => <div />;\n").hasJsx).toBe(true);
    expect(ir.edges.map((e) => `${e.source} -> ${e.target}`).sort()).toEqual([
      "file:src/App.js -> file:src/helper.js",
      "file:src/broken.ts -> file:src/helper.js",
    ]);
  });

  it("reports a tsconfig.json that cannot be read and still links relative imports", async () => {
    const dir = await makeRepo({
      "tsconfig.json": "{ this is not json",
      "src/a.ts": "import { b } from './b';\nexport const a = b;\n",
      "src/b.ts": "export const b = 1;\n",
    });
    const { ir, coverage } = await analyze(dir);
    expect(coverage.unreadableTsconfigs).toEqual(["tsconfig.json"]);
    expect(ir.edges.map((e) => `${e.source} -> ${e.target}`)).toEqual([
      "file:src/a.ts -> file:src/b.ts",
    ]);
  });

  it("reports a tsconfig.json that cannot be read when a generated database client is imported by name", async () => {
    const dir = await makeRepo({
      "prisma/schema.prisma": [
        "generator client {",
        '  provider = "prisma-client"',
        '  output = "../src/generated/prisma"',
        "}",
        "model Account {",
        "  id String @id",
        "}",
        "",
      ].join("\n"),
      "tsconfig.json": "{ this is not json",
      "src/db.ts": [
        "import { PrismaClient } from '@/generated/prisma';",
        "export const db = new PrismaClient();",
        "export const list = () => db.account.findMany();",
        "",
      ].join("\n"),
    });
    const { coverage } = await analyze(dir);
    expect(coverage.unreadableTsconfigs).toEqual(["tsconfig.json"]);
  });

  it("counts and names outside packages that match no known service", async () => {
    const dir = await makeRepo({
      "src/a.ts": [
        "import Stripe from 'stripe';",
        "import { request } from 'lettuce-http';",
        "import type { Shape } from 'type-only-kit';",
        "import { format } from '@acme/dates/format';",
        "import fs from 'node:fs';",
        "export const a = () => [Stripe, request, format, fs, import('lazy-kit')];",
        "export type S = Shape;",
        "",
      ].join("\n"),
    });
    const { coverage } = await analyze(dir);
    expect(coverage.unmatchedPackages).toEqual(["@acme/dates", "lazy-kit", "lettuce-http"]);
  });

  it("counts packages a file passes on at run time, and not imports TypeScript removes", async () => {
    const dir = await makeRepo({
      "src/index.ts": [
        "export { request } from 'lettuce-http';",
        "export * from 'star-kit';",
        "export type { Shape } from 'shape-types';",
        "import { Shape as S } from 'type-usage-kit';",
        "import * as Kinds from 'kind-kit';",
        "export type Local = S | Kinds.Kind;",
        "",
      ].join("\n"),
    });
    const { coverage } = await analyze(dir);
    expect(coverage.unmatchedPackages).toEqual(["lettuce-http", "star-kit"]);
  });

  it("does not open a settings file in a folder that has none", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 40; i++) files[`pkg/d${i}/index.ts`] = "export const n = 1;\n";
    const dir = await makeRepo(files);
    const scanned = await scanRepositoryFiles(dir);
    expect(scanned.tsconfigOpenAttempts).toBe(0);
    expect(scanned.unreadableTsconfigs).toEqual([]);
  });

  it("names a folder whose listing cannot be opened", async () => {
    const dir = await makeRepo({
      "src/main.ts": "export const main = 1;\n",
      "locked/hidden.ts": "export const hidden = 1;\n",
    });
    await chmod(path.join(dir, "locked"), 0o000);
    let listed = true;
    try {
      await readFile(path.join(dir, "locked", "hidden.ts"));
      listed = true;
    } catch {
      listed = false;
    }
    try {
      expect(listed).toBe(false);
      const { coverage } = await analyze(dir);
      expect(coverage.unreadableFolders).toEqual(["locked"]);
      expect(coverage.unreadableFiles).not.toContain("locked/hidden.ts");
    } finally {
      await chmod(path.join(dir, "locked"), 0o755);
    }
  });

  it("stops when a .gitignore cannot be opened, and does not read the folder it names", async () => {
    const dir = await makeRepo({
      ".gitignore": "lib/\n",
      "lib/hidden.ts": "export const hidden = 1;\n",
      "src/main.ts": "export const main = 1;\n",
    });
    await chmod(path.join(dir, ".gitignore"), 0o000);
    try {
      await expect(readFile(path.join(dir, ".gitignore"))).rejects.toMatchObject({
        code: "EACCES",
      });
      await expect(analyze(dir)).rejects.toThrow(/Cannot read \.gitignore/);
    } finally {
      await chmod(path.join(dir, ".gitignore"), 0o644);
    }
  });

  it("names a package.json that cannot be opened and does not treat it as absent", async () => {
    const dir = await makeRepo({
      "package.json": '{ "name": "secret-kit" }\n',
      "src/main.ts": "export const main = 1;\n",
    });
    await chmod(path.join(dir, "package.json"), 0o000);
    try {
      await expect(readFile(path.join(dir, "package.json"))).rejects.toMatchObject({
        code: "EACCES",
      });
      const { coverage } = await analyze(dir);
      expect(coverage.unreadablePackageJsons).toEqual(["package.json"]);
    } finally {
      await chmod(path.join(dir, "package.json"), 0o644);
    }
  });

  it("names a folder the repository's own ignore file skips", async () => {
    const dir = await makeRepo({
      ".gitignore": "lib/\n",
      "lib/money.ts": "export const money = 1;\n",
      "src/main.ts": "export const main = 1;\n",
    });
    const { coverage } = await analyze(dir);
    expect(coverage.skippedFolders).toBe(1);
    expect(coverage.ignoredFolders).toEqual(["lib"]);
  });

  it("does not list a path alias as an outside package when it does not resolve", async () => {
    const dir = await makeRepo({
      "src/a.ts": [
        "import { page } from '$app';",
        "import { home } from '~/home';",
        "import { index } from '@/.search-index';",
        "import { source } from '@/.source';",
        "import { request } from 'lettuce-http';",
        "export const a = [page, home, index, source, request];",
        "",
      ].join("\n"),
    });
    const { ir, coverage } = await analyze(dir);
    expect(coverage.unmatchedPackages).toEqual(["lettuce-http"]);
    expect(ir.edges.some((edge) => edge.kind === "sdk_call")).toBe(false);
  });

  it("reports a tsconfig.json that cannot be opened, and still links a relative import", async () => {
    const dir = await makeRepo({
      "src/a.ts": "import { b } from './b';\nexport const a = b;\n",
      "src/b.ts": "export const b = 1;\n",
    });
    const file = path.join(dir, "tsconfig.json");
    await writeFile(file, JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }));
    await chmod(file, 0o000);
    let opened = false;
    try {
      await readFile(file);
      opened = true;
    } catch {
      opened = false;
    }
    if (opened) {
      await chmod(file, 0o644);
      await rm(file);
      await symlink("tsconfig.json", file);
    }
    try {
      const { ir, coverage } = await analyze(dir);
      expect(coverage.unreadableTsconfigs).toEqual(["tsconfig.json"]);
      expect(ir.edges.map((edge) => `${edge.source} -> ${edge.target}`)).toEqual([
        "file:src/a.ts -> file:src/b.ts",
      ]);
    } finally {
      if (!opened) await chmod(file, 0o644);
    }
  });

  it("counts and names a source file that cannot be opened, and does not throw", async () => {
    const dir = await makeRepo({
      "src/main.ts": "export const main = 1;\n",
      "src/secret.ts": "export const secret = 1;\n",
    });
    const secret = path.join(dir, "src", "secret.ts");
    await chmod(secret, 0o000);
    let opened = false;
    try {
      await readFile(secret);
      opened = true;
    } catch {
      opened = false;
    }
    try {
      expect(opened).toBe(false);
      const { coverage } = await analyze(dir);
      expect(coverage.unreadableFiles).toEqual(["src/secret.ts"]);
    } finally {
      await chmod(secret, 0o644);
    }
  });

  it("does not count a path alias that leads to a file of the repository as an outside package", async () => {
    const dir = await makeRepo({
      ".gitignore": "generated/\n",
      "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@/*": ["./*"] } } }),
      "generated/client.ts": "export const client = 1;\n",
      "src/a.ts": "import { client } from '@/generated/client';\nexport const a = client;\n",
    });
    const { coverage } = await analyze(dir);
    expect(coverage.unmatchedPackages).toEqual([]);
    expect(coverage.skippedFolders).toBe(1);
  });

  it("counts chains of index files that the 25-step guard stops", async () => {
    const files: Record<string, string> = {
      "src/use.ts": "import { value } from './link0';\nexport const used = value;\n",
      "src/origin.ts": "export const value = 1;\n",
    };
    for (let i = 0; i < 30; i++) {
      files[`src/link${i}.ts`] =
        `export { value } from './${i === 29 ? "origin" : `link${i + 1}`}';\n`;
    }
    const long = await analyze(await makeRepo(files));
    expect(long.coverage.stoppedChains).toBeGreaterThan(0);

    const shortFiles: Record<string, string> = {
      "src/use.ts": "import { value } from './link0';\nexport const used = value;\n",
      "src/origin.ts": "export const value = 1;\n",
      "src/link0.ts": "export { value } from './origin';\n",
    };
    const short = await analyze(await makeRepo(shortFiles));
    expect(short.coverage.stoppedChains).toBe(0);
  });
});

describe("line counts", () => {
  it("records a file with 2 lines as 2 lines, with or without a final line break", () => {
    expect(extractModuleInfo("a.ts", "const a = 1;\nconst b = 2;\n").loc).toBe(2);
    expect(extractModuleInfo("a.ts", "const a = 1;\r\nconst b = 2;\r\n").loc).toBe(2);
    expect(extractModuleInfo("a.ts", "const a = 1;\nconst b = 2;").loc).toBe(2);
    expect(extractModuleInfo("a.ts", "").loc).toBe(0);
  });
});
