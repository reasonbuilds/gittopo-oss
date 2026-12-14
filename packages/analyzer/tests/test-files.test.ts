import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  computeBlastRadius,
  countTestClientFilesLeftOut,
  detectClientToServerLeaks,
  isTestMaterialPath,
  scoreRepoHealth,
} from "@gittopo/graph-ir";
import { describe, expect, it } from "vitest";
import { analyzeRepository, isTestFilePath, redactGraphIR } from "../src/index.js";

const marked = [
  "lib/pay.test.ts",
  "lib/pay.spec.tsx",
  "lib/pay.test.mjs",
  "lib/__tests__/setup.ts",
  "app/__tests__/page.tsx",
  "app/checkout/page.test.tsx",
  "src/__tests__/pages/home.tsx",
  "pages/about.test.mjs",
  "pages/about.js.test.mjs",
  "test/pages/pay.test.ts",
  "app/api/pay/route.test.ts",
];
const notMarked = [
  "pages/about.test.tsx",
  "pages/about.test.ts",
  "pages/about.test.jsx",
  "pages/about.test.js",
  "pages/api/pay.spec.ts",
  "apps/web/pages/api/book/recurring-event.test.ts",
  "pages/__tests__/home.tsx",
  "app/test/page.tsx",
  "app/latest/page.tsx",
  "pages/contest.tsx",
  "test/pay.ts",
  "tests/pay.ts",
  "lib/testing.ts",
  "lib/pay.testing.ts",
  "lib/spec-helper.ts",
  "lib/pay.ts",
  "lib/contest.ts",
  "lib/respec.ts",
  "lib/pay.tests.ts",
];

describe("test files in the map", () => {
  it("marks names like *.test.* and *.spec.* and files in __tests__, but never a page Next.js serves", () => {
    for (const filePath of marked)
      expect([filePath, isTestFilePath(filePath)]).toEqual([filePath, true]);
    for (const filePath of notMarked)
      expect([filePath, isTestFilePath(filePath)]).toEqual([filePath, false]);
    expect(isTestFilePath("lib/foo.test.")).toBe(false);
  });

  it("does not mark a file whose whole name is a test ending", () => {
    for (const filePath of [".test.ts", "lib/.test.ts", ".spec.tsx", "lib/.spec.js"])
      expect([filePath, isTestFilePath(filePath)]).toEqual([filePath, false]);
  });

  it("counts a line break in a file name like any other character", () => {
    for (const filePath of [
      "lib/a\nb.test.ts",
      "lib/\na.test.ts",
      "lib/\n.test.ts",
      "lib/a\rb.test.ts",
      "lib/a\u2028b.test.ts",
      "lib/a\u2029b.spec.tsx",
      "app/tests/a\nb.test.tsx",
      "lib/a.test.\nx.ts",
      "lib/a.test.\rx.ts",
      "lib/a.test.\u2028x.ts",
      "lib/a.spec.\u2029x.tsx",
      "test/pages/a\nb.test.ts",
    ])
      expect([filePath, isTestFilePath(filePath)]).toEqual([filePath, true]);
    for (const filePath of [
      "pages/a\nb.test.ts",
      "pages/__tests__/a\nb.ts",
      "pages/tests/a\nb.tsx",
    ]) {
      expect([filePath, isTestFilePath(filePath)]).toEqual([filePath, false]);
      expect([filePath, isTestMaterialPath(filePath)]).toEqual([filePath, false]);
    }
  });

  it("writes the mark into the map, keeps it when names are hidden, and leaves test imports out of high-impact files", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-test-files-"));
    try {
      for (const filePath of [...marked, ...notMarked]) {
        await mkdir(path.join(dir, path.dirname(filePath)), { recursive: true });
      }
      await writeFile(path.join(dir, "lib/pay.ts"), "export const pay = () => 1;\n");
      for (const filePath of [...marked, ...notMarked]) {
        if (filePath === "lib/pay.ts") continue;
        const target = path.relative(path.dirname(filePath), "lib/pay").replaceAll(path.sep, "/");
        const specifier = target.startsWith(".") ? target : `./${target}`;
        await writeFile(
          path.join(dir, filePath),
          `import { pay } from "${specifier}";\nexport default function Check() { return pay(); }\n`,
        );
      }
      const ir = await analyzeRepository({
        rootDir: dir,
        owner: "acme",
        name: "pay",
        commitSha: "1234567",
      });
      const markedPaths = ir.nodes
        .filter((node) => node.testFile === true)
        .map((node) => node.filePath);
      expect(markedPaths.sort()).toEqual([...marked].sort());
      expect(ir.nodes.filter((node) => "testFile" in node && node.testFile !== true)).toEqual([]);
      expect(ir.nodes.find((node) => node.filePath === "pages/about.test.tsx")?.kind).toBe("route");

      const health = scoreRepoHealth(ir);
      expect(health.metrics.testFilesLeftOut).toBe(marked.length);
      expect(health.summary).toContain(
        `Imports from test files do not count toward high-impact files. ${marked.length} test files were left out.`,
      );

      const blast = computeBlastRadius(ir, { changedNodeIds: ["file:lib/pay.ts"] });
      expect(blast.testImpact?.nodeIds).toEqual(
        marked.map((filePath) => `file:${filePath}`).sort(),
      );
      for (const filePath of [...marked, ...notMarked]) {
        expect(blast.subgraphNodeIds).toContain(`file:${filePath}`);
      }

      const hidden = redactGraphIR(ir, "salt");
      expect(hidden.nodes.filter((node) => node.testFile === true)).toHaveLength(marked.length);
      expect(scoreRepoHealth(hidden).metrics.testFilesLeftOut).toBe(marked.length);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("checks a marked client file unless the map records no importer outside tests, with real names and with hidden names", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-test-files-imported-"));
    const client = (from: string) =>
      `"use client";\nimport { count } from "${from}";\nexport const run = () => count();\n`;
    const files: Record<string, string> = {
      "lib/db.ts": 'import "server-only";\nexport const count = () => 1;\n',
      "components/__tests__/widget.tsx": client("../../lib/db"),
      "components/frame.test.tsx": client("../lib/db"),
      "components/__tests__/probe.ts": client("../../lib/db"),
      "components/__tests__/api-row.tsx": client("../../lib/db"),
      "components/__tests__/test-db.ts": 'import "server-only";\nexport const count = () => 2;\n',
      "components/__tests__/only-tests.tsx": client("./test-db"),
      "components/__tests__/idle.tsx": client("./test-db"),
      "components/__tests__/shares-app-file.tsx": client("../../lib/db"),
      "components/__tests__/passes-on.ts": '"use client";\nexport { count } from "../../lib/db";\n',
      "app/page.tsx":
        'import { run } from "../components/__tests__/widget";\nexport default function Page() { return run(); }\n',
      "app/layout.tsx":
        'import { run } from "../components/frame.test";\nexport default function Layout() { return run(); }\n',
      "instrumentation-client.ts":
        'import { run } from "./components/__tests__/probe";\nimport { count } from "./components/__tests__/passes-on";\nrun();\ncount();\n',
      "app/api/rows/route.ts":
        'import { run } from "../../../components/__tests__/api-row";\nexport function GET() { return Response.json(run()); }\n',
      "components/__tests__/widget.test.tsx":
        'import { run } from "./only-tests";\nimport { run as shared } from "./shares-app-file";\nexport const checked = run() === shared();\n',
    };
    try {
      for (const [filePath, text] of Object.entries(files)) {
        await mkdir(path.join(dir, path.dirname(filePath)), { recursive: true });
        await writeFile(path.join(dir, filePath), text);
      }
      const named = await analyzeRepository({
        rootDir: dir,
        owner: "acme",
        name: "shop",
        commitSha: "1234567",
      });
      const ids = new Map<string, string>();
      const hidden = redactGraphIR(named, "salt", ids);
      const shown = new Map([...ids].map(([id, hiddenId]) => [hiddenId, id]));
      const leaks = (ir: typeof named) =>
        detectClientToServerLeaks(ir)
          .map((leak) => shown.get(leak.sourceNodeId) ?? leak.sourceNodeId)
          .sort();

      const imported = [
        "file:components/__tests__/api-row.tsx",
        "file:components/__tests__/passes-on.ts",
        "file:components/__tests__/probe.ts",
        "file:components/__tests__/shares-app-file.tsx",
        "file:components/__tests__/widget.tsx",
        "file:components/frame.test.tsx",
      ];
      expect(leaks(named)).toEqual(imported);
      expect(leaks(hidden)).toEqual(imported);

      const text = JSON.stringify(hidden);
      for (const word of [
        "components",
        "__tests__",
        "widget",
        "frame",
        "probe",
        "instrumentation",
        "lib/db",
        "app/",
      ]) {
        expect(text).not.toContain(word);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("never marks a file that Next.js serves, with either mark, unless a test folder holds its app", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-served-"));
    const handler = "export function GET() { return Response.json({ ok: true }); }\n";
    const served = [
      "app/api/test/route.ts",
      "pages/api/tests/ping.ts",
      "pages/api/health.test.ts",
      "app/stories/opengraph-image.tsx",
      "app/fixtures/sitemap.ts",
      "apps/web/app/(ee)/api/stripe/integration/webhook/test/route.ts",
      "apps/web/app/api/v3/workflows/[workflowId]/test/route.ts",
      "apps/web/src/app/api/checker/test/http/route.ts",
      "templates/website/src/app/(frontend)/next/seed/route.ts",
      "apps/web/pages/api/book/recurring-event.test.ts",
      "app/stories/tsx/opengraph-image1.tsx",
      "app/tests/ts/twitter-image3.ts",
    ];
    const testApp = [
      "test/admin/app/api/graphql/route.ts",
      "test/fixtures/next/pages/api/hello.ts",
    ];
    try {
      for (const filePath of [...served, ...testApp]) {
        await mkdir(path.join(dir, path.dirname(filePath)), { recursive: true });
        await writeFile(path.join(dir, filePath), handler);
      }
      const named = await analyzeRepository({
        rootDir: dir,
        owner: "acme",
        name: "shop",
        commitSha: "1234567",
      });
      const ids = new Map<string, string>();
      const hidden = redactGraphIR(named, "salt", ids);
      const shown = new Map([...ids].map(([id, hiddenId]) => [hiddenId, id]));
      const marks = (ir: typeof named, key: "testFile" | "testMaterial") =>
        ir.nodes
          .filter((node) => node[key] === true)
          .map((node) => (shown.get(node.id) ?? node.id).replace(/^file:/, ""))
          .sort();

      expect(named.nodes.map((node) => node.filePath).filter(Boolean).length).toBe(14);
      expect(marks(named, "testFile")).toEqual([]);
      expect(marks(hidden, "testFile")).toEqual([]);
      expect(marks(hidden, "testMaterial")).toEqual([...testApp].sort());
      for (const filePath of served) {
        expect([filePath, isTestFilePath(filePath), isTestMaterialPath(filePath)]).toEqual([
          filePath,
          false,
          false,
        ]);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("marks files that are test material by folder or name when it hides names, so the leak check leaves out the same files", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-test-material-"));
    const client = (from: string) =>
      `"use client";\nimport { count } from "${from}";\nexport const run = () => count();\n`;
    const files: Record<string, string> = {
      "lib/db.ts": 'import "server-only";\nexport const count = () => 1;\n',
      "stories/unused.tsx": client("../lib/db"),
      "components/widget.test.tsx": client("../lib/db"),
      "components/widget.stories.tsx":
        'import { run } from "./widget.test";\nexport const S = run;\n',
      "components/__tests__/fx.ts": client("../../lib/db"),
      "fixtures/setup.tsx":
        'import { run } from "../components/__tests__/fx";\nexport const F = run;\n',
      "e2e/demo/components/stub.tsx": client("../../../lib/db"),
      "e2e/demo/app/page.tsx":
        'import { run } from "../components/stub";\nexport default function Page() { return run(); }\n',
      "lib/orders-db.ts": 'import "server-only";\nexport const count = () => 2;\n',
      "tests/helpers/row.tsx": client("../../lib/orders-db"),
      "app/tests/page.tsx":
        'import { run } from "../../tests/helpers/row";\nexport default function Page() { return run(); }\n',
      "app/page.tsx": "export default function Page() { return null; }\n",
    };
    try {
      for (const [filePath, text] of Object.entries(files)) {
        await mkdir(path.join(dir, path.dirname(filePath)), { recursive: true });
        await writeFile(path.join(dir, filePath), text);
      }
      const named = await analyzeRepository({
        rootDir: dir,
        owner: "acme",
        name: "shop",
        commitSha: "1234567",
      });
      const ids = new Map<string, string>();
      const hidden = redactGraphIR(named, "salt", ids);
      const shown = new Map([...ids].map(([id, hiddenId]) => [hiddenId, id]));
      const leaks = (ir: typeof named) =>
        detectClientToServerLeaks(ir)
          .map((leak) => shown.get(leak.sourceNodeId) ?? leak.sourceNodeId)
          .sort();

      expect(leaks(named)).toEqual(["file:tests/helpers/row.tsx"]);
      expect(leaks(hidden)).toEqual(leaks(named));
      expect(countTestClientFilesLeftOut(named)).toBe(4);
      expect(countTestClientFilesLeftOut(hidden)).toBe(4);
      expect(named.nodes.filter((node) => "testMaterial" in node)).toEqual([]);
      expect(
        hidden.nodes
          .filter((node) => node.testMaterial === true)
          .map((node) => shown.get(node.id))
          .sort(),
      ).toEqual(
        [
          "file:components/__tests__/fx.ts",
          "file:components/widget.stories.tsx",
          "file:components/widget.test.tsx",
          "file:e2e/demo/app/page.tsx",
          "file:e2e/demo/components/stub.tsx",
          "file:fixtures/setup.tsx",
          "file:stories/unused.tsx",
          "file:tests/helpers/row.tsx",
        ].sort(),
      );
      const text = JSON.stringify(
        hidden.nodes.map((node) => [node.id, node.label, node.filePath, node.exportedSymbols]),
      );
      for (const word of ["stories", "widget", "fixtures", "e2e", "tests/", "helpers", "lib/db"]) {
        expect(text).not.toContain(word);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
