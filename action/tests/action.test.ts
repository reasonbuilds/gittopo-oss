import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import {
  GraphIRValidationError,
  assertZeroSourceCodeEgress,
  detectCycles,
  parseGraphIR,
} from "@gittopo/graph-ir";
import { afterEach, describe, expect, it, vi } from "vitest";
import manifest from "../package.json" with { type: "json" };
import {
  OidcTokenError,
  prepareUploadPayload,
  readActionOptionsFromEnv,
  renderActionStepSummary,
  requestGitHubOidcToken,
  runMain,
  runZeroTrustAction,
} from "../src/index.js";
import { REDACT_WITHOUT_KEY } from "../src/runner.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.resolve(__dirname, "../../fixtures/next-saas-demo");

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gittopo-action-test-"));
  tempDirs.push(dir);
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

describe("@gittopo/action", () => {
  it("qualifies the pull request risk when a table query is likely but not proven", async () => {
    const dir = await makeTempDir();
    await writeFile(path.join(dir, "schema.prisma"), "model Parcel {\n id Int @id\n}");
    await writeFile(
      path.join(dir, "store.ts"),
      `import { PrismaClient } from "@prisma/client"; export const db = globalThis.cached ?? new PrismaClient();`,
    );
    await writeFile(
      path.join(dir, "lookup.ts"),
      `import { db } from "./store"; export const all = () => db.parcel.findMany();`,
    );
    const result = await runZeroTrustAction({
      workingDirectory: dir,
      owner: "local",
      name: "shipping",
      commitSha: "abcdef1",
      dryRun: true,
      pullRequest: { files: ["lookup.ts"], unmappedRemoved: [] },
    });
    expect(result.outputs.riskLevel).not.toBe("unknown");
    expect(result.stepSummary).toMatch(/likely/i);
    expect(result.stepSummary).toMatch(/not proven/i);
  });

  it.each([
    { setting: "true", exitCode: 1 },
    { setting: "false", exitCode: 0 },
    { setting: undefined, exitCode: 0 },
  ])(
    "lists a server import and fails only when requested ($setting)",
    async ({ setting, exitCode }) => {
      const dir = await makeTempDir();
      await writeFile(
        path.join(dir, "loom.ts"),
        `"use client";\nimport { thread } from "./spool&pin";\nexport const cloth = thread();`,
      );
      await writeFile(
        path.join(dir, "spool&pin.ts"),
        `import "server-only";\nexport const thread = () => "linen";`,
      );
      const summaryFile = path.join(dir, "summary.md");
      const result = await runMain({
        INPUT_WORKING_DIRECTORY: dir,
        INPUT_DRY_RUN: "true",
        "INPUT_FAIL-ON-LEAKS": setting,
        GITHUB_STEP_SUMMARY: summaryFile,
      });
      expect(result.exitCode).toBe(exitCode);
      const summary = await readFile(summaryFile, "utf8");
      expect(summary).toContain("<code>loom.ts</code> imports <code>spool&amp;pin.ts</code>");
      expect(summary.includes("FAILED")).toBe(exitCode === 1);
    },
  );

  it("passes a client that imports only a type from server code", async () => {
    const dir = await makeTempDir();
    await writeFile(
      path.join(dir, "loom.ts"),
      `"use client";\nimport type { Thread } from "./spool";\nexport const cloth: Thread = "linen";`,
    );
    await writeFile(
      path.join(dir, "spool.ts"),
      `import "server-only";\nexport type Thread = string;`,
    );
    const result = await runMain({
      INPUT_WORKING_DIRECTORY: dir,
      INPUT_DRY_RUN: "true",
      INPUT_FAIL_ON_LEAKS: "true",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stepSummary).toContain("No confirmed uses of server code in client code.");
  });

  it("keeps the leak result and hides both file names when redaction is on", async () => {
    const dir = await makeTempDir();
    await writeFile(
      path.join(dir, "loom.ts"),
      `"use client";\nimport { thread } from "./spool";\nexport const cloth = thread();`,
    );
    await writeFile(
      path.join(dir, "spool.ts"),
      `import "server-only";\nexport const thread = () => "linen";`,
    );
    const result = await runMain({
      INPUT_WORKING_DIRECTORY: dir,
      INPUT_DRY_RUN: "true",
      INPUT_FAIL_ON_LEAKS: "true",
      INPUT_REDACT: "true",
    });
    expect(result.exitCode).toBe(1);
    expect(result.stepSummary).not.toMatch(/loom\.ts|spool\.ts/);
    for (const node of result.ir.nodes.filter((node) => node.filePath)) {
      expect(result.stepSummary).toContain(`<code>${node.filePath}</code>`);
    }
  });

  it("never takes the Action default from the checkout, even when its slug matches", async () => {
    const dir = await makeTempDir();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
    git("init", "-q", "-b", "feature/x");
    git("remote", "add", "origin", "git@github.com:owner/repo.git");
    git("update-ref", "refs/remotes/origin/releases/stable", git("write-tree").toString().trim());
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/releases/stable");
    const env = {
      INPUT_WORKING_DIRECTORY: dir,
      GITHUB_REPOSITORY: "owner/repo",
      GITHUB_REF_NAME: "feature/x",
    };
    expect(readActionOptionsFromEnv(env)).not.toHaveProperty("defaultBranch");
    expect(
      readActionOptionsFromEnv({
        ...env,
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_REF: "refs/heads/current",
      }).defaultBranch,
    ).toBe("current");
    expect(readActionOptionsFromEnv({ ...env, GITHUB_REPOSITORY: "fork/repo" })).not.toHaveProperty(
      "defaultBranch",
    );
  });

  it("uses the validated GitHub branch ref only for scheduled runs", () => {
    const env = {
      GITHUB_REPOSITORY: "owner/repo",
      GITHUB_EVENT_NAME: "schedule",
      GITHUB_REF: "refs/heads/releases/stable",
    };
    expect(readActionOptionsFromEnv(env).defaultBranch).toBe("releases/stable");
    for (const ref of [
      "refs/tags/v1",
      "refs/heads/a b",
      "refs/heads/refs/heads/trunk",
      "refs/heads/",
    ]) {
      expect(readActionOptionsFromEnv({ ...env, GITHUB_REF: ref })).not.toHaveProperty(
        "defaultBranch",
      );
    }
    expect(
      readActionOptionsFromEnv({ ...env, GITHUB_EVENT_NAME: "workflow_dispatch" }),
    ).not.toHaveProperty("defaultBranch");
  });

  it.each([
    "a\x1bb",
    "a\nb",
    "a\0b",
    "a b",
    "a..b",
    "a~b",
    "a^b",
    "a:b",
    "refs/heads/trunk",
    "trunk\n",
    " trunk",
    "-option",
    "a.lock",
    "@{-1}",
  ])("omits invalid event branch %j without repairing it", async (branch) => {
    const dir = await makeTempDir();
    const event = path.join(dir, "event.json");
    await writeFile(
      event,
      JSON.stringify({ repository: { full_name: "owner/repo", default_branch: branch } }),
    );
    expect(
      readActionOptionsFromEnv({
        GITHUB_REPOSITORY: "owner/repo",
        GITHUB_EVENT_PATH: event,
        INPUT_WORKING_DIRECTORY: dir,
      }),
    ).not.toHaveProperty("defaultBranch");
  });

  it("records the event repository's default, not the pull request or its target", async () => {
    const dir = await makeTempDir();
    const eventPath = path.join(dir, "event.json");
    const env = {
      GITHUB_REPOSITORY: "owner/repo",
      GITHUB_REF_NAME: "7/merge",
      GITHUB_BASE_REF: "maintenance",
      GITHUB_EVENT_PATH: eventPath,
      INPUT_WORKING_DIRECTORY: dir,
    };
    await writeFile(
      eventPath,
      JSON.stringify({ repository: { full_name: "owner/repo", default_branch: "stable" } }),
    );
    expect(readActionOptionsFromEnv(env).defaultBranch).toBe("stable");
    await writeFile(
      eventPath,
      JSON.stringify({ repository: { full_name: "fork/repo", default_branch: "other" } }),
    );
    expect(readActionOptionsFromEnv(env)).not.toHaveProperty("defaultBranch");
    await rm(eventPath);
    expect(readActionOptionsFromEnv(env)).not.toHaveProperty("defaultBranch");
  });

  it("enforces zero-source-code egress and hard-fails on forbidden keys or leaked secrets", () => {
    expect(() =>
      prepareUploadPayload({
        sourceCode: "export const secret = 1;",
      }),
    ).toThrow(GraphIRValidationError);

    expect(() =>
      prepareUploadPayload({
        notes: ["sk", "live", "51AbCdEfGhIjKlMnOpQrStUvWxYz"].join("_"),
      }),
    ).toThrow(GraphIRValidationError);
  });

  it("exchanges GitHub OIDC token and uploads gzipped sanitized GraphIR with zero source code", async () => {
    const tmpDir = await makeTempDir();
    const outputFile = path.join(tmpDir, "github_output.txt");
    const summaryFile = path.join(tmpDir, "github_summary.md");

    const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fakeFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      requests.push({ url, init });

      if (url.startsWith("https://token.actions.githubusercontent.com/oidc")) {
        return new Response(JSON.stringify({ value: "signed.oidc.jwt.token" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      if (url === "https://gittopo.com/v1/oidc/upload") {
        return new Response(
          JSON.stringify({
            ok: true,
            mapUrl: "https://gittopo.com/acme/next-saas-demo?run=run_123",
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }

      return new Response("Not Found", { status: 404 });
    });

    const result = await runZeroTrustAction({
      workingDirectory: FIXTURE_DIR,
      owner: "acme",
      name: "next-saas-demo",
      commitSha: "abcdef1234567890",
      defaultBranch: "main",
      oidcRequestUrl: "https://token.actions.githubusercontent.com/oidc?existing=1",
      oidcRequestToken: "gh-actions-request-token",
      githubOutputPath: outputFile,
      stepSummaryPath: summaryFile,
      fetchImpl: fakeFetch,
    });

    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.uploaded).toBe(true);
    expect(result.outputs.nodeCount).toBeGreaterThan(10);
    expect(result.outputs.edgeCount).toBeGreaterThan(10);
    expect(result.outputs.cycleCount).toBe(1);
    expect(result.outputs.riskLevel).toBe("unknown");
    expect(result.outputs.mapUrl).toBe(
      "https://gittopo.com/acme/next-saas-demo?sha=abcdef1234567890",
    );

    // Verify OIDC request
    expect(requests).toHaveLength(2);
    const oidcReq = requests[0];
    expect(oidcReq?.url).toContain("audience=https%3A%2F%2Fapi.gittopo.com");
    const oidcHeaders = new Headers(oidcReq?.init?.headers);
    expect(oidcHeaders.get("user-agent")).toBe(`gittopo-action/${manifest.version}`);
    expect(oidcHeaders.get("authorization")).toBe("Bearer gh-actions-request-token");

    // Verify gzipped GraphIR upload
    const uploadReq = requests[1];
    expect(uploadReq?.url).toBe("https://gittopo.com/v1/oidc/upload");
    expect(uploadReq?.init?.method).toBe("POST");
    const uploadHeaders = new Headers(uploadReq?.init?.headers);
    expect(uploadHeaders.get("user-agent")).toBe(`gittopo-action/${manifest.version}`);
    expect(uploadHeaders.get("authorization")).toBe("Bearer signed.oidc.jwt.token");
    expect(uploadHeaders.get("content-encoding")).toBe("gzip");
    expect(uploadHeaders.get("content-type")).toBe("application/json");

    const bodyBytes = uploadReq?.init?.body as Uint8Array;
    const gunzippedText = gunzipSync(Buffer.from(bodyBytes)).toString("utf8");
    const uploadedIr = parseGraphIR(JSON.parse(gunzippedText));
    assertZeroSourceCodeEgress(uploadedIr);

    // Zero source code bodies in uploaded payload
    expect(gunzippedText).not.toContain("handleCheckout");
    expect(gunzippedText).not.toContain("stripe.checkout.sessions.create");
    expect(gunzippedText).not.toContain("return Response.json");

    // Verify GitHub outputs and Step Summary written
    const outputsRaw = await readFile(outputFile, "utf8");
    expect(outputsRaw).toContain(`node-count=${result.outputs.nodeCount}`);
    expect(outputsRaw).toContain("cycle-count=1");
    expect(outputsRaw).toContain(`map-url=${result.outputs.mapUrl}`);

    const summaryRaw = await readFile(summaryFile, "utf8");
    expect(summaryRaw).toContain("## GitTopo Zero-Trust Architecture Sync");
    expect(summaryRaw).toContain("lib/cycle-a.ts");
  });

  it("supports dryRun offline mode and writes --out-file without calling fetch", async () => {
    const tmpDir = await makeTempDir();
    const outPath = path.join(tmpDir, "artifacts/graph.json");
    const fakeFetch = vi.fn();

    const result = await runZeroTrustAction({
      workingDirectory: FIXTURE_DIR,
      owner: "acme",
      name: "next-saas-demo",
      commitSha: "1234567890abcdef",
      dryRun: true,
      outFile: outPath,
      fetchImpl: fakeFetch,
    });

    expect(result.ok).toBe(true);
    expect(result.uploaded).toBe(false);
    expect(result.dryRun).toBe(true);
    expect(fakeFetch).not.toHaveBeenCalled();

    const written = JSON.parse(await readFile(outPath, "utf8"));
    const parsed = parseGraphIR(written);
    expect(parsed.repo.owner).toBe("acme");
    expect(result.stepSummary).toContain("DRY RUN");
    expect(result.stepSummary).not.toContain("Explore on GitTopo");
    expect(result.outputs.mapUrl).toBe("");
  });

  it("redacts file paths and internal symbol names when redact is enabled", async () => {
    const result = await runZeroTrustAction({
      workingDirectory: FIXTURE_DIR,
      owner: "acme",
      name: "next-saas-demo",
      commitSha: "1234567890abcdef",
      redact: true,
      dryRun: true,
    });

    expect(result.redacted).toBe(true);
    expect(result.ir.redacted).toBe(true);
    const serialized = JSON.stringify(result.ir);
    expect(serialized).not.toContain("lib/billing.ts");
    expect(serialized).not.toContain("app/checkout/page.tsx");
    expect(serialized).not.toContain("createCheckout");
    const fileNodes = result.ir.nodes.filter((n) => n.id.startsWith("file:"));
    expect(fileNodes.length).toBeGreaterThan(0);
    for (const node of fileNodes) {
      expect(node.filePath?.startsWith("redacted/")).toBe(true);
    }
  });

  it("hides every name with redact-key, keeps ids for the same key, and warns without one", async () => {
    const tmpDir = await makeTempDir();
    const run = (file: string, redactKey?: string) =>
      runZeroTrustAction({
        workingDirectory: FIXTURE_DIR,
        owner: "acme",
        name: "next-saas-demo",
        commitSha: "1234567890abcdef",
        redact: true,
        dryRun: true,
        outFile: path.join(tmpDir, file),
        ...(redactKey ? { redactKey } : {}),
      });
    const first = await run("a.json", "a secret value");
    const body = await readFile(path.join(tmpDir, "a.json"), "utf8");
    for (const name of ["invoices", "subscriptions", "Billing", "Checkout", "Stripe", "OpenAI"]) {
      expect(body).not.toContain(name);
    }
    expect(`${body}${JSON.stringify(first)}`).not.toContain("a secret value");
    expect(first.warnings).not.toContain(REDACT_WITHOUT_KEY);
    expect((await run("b.json", "a secret value")).ir.nodes.map((n) => n.id)).toEqual(
      first.ir.nodes.map((n) => n.id),
    );
    const keyless = await run("c.json");
    expect(keyless.warnings).toContain(REDACT_WITHOUT_KEY);
    expect(keyless.ir.nodes.map((n) => n.id)).not.toEqual(first.ir.nodes.map((n) => n.id));
  });

  it("masks redact-key first and keeps it out of its environment and every output", async () => {
    const key = "redact-key-value-0123456789";
    const tmpDir = await makeTempDir();
    const outFile = path.join(tmpDir, "graph.json");
    const summary = path.join(tmpDir, "summary.md");
    const outputs = path.join(tmpDir, "outputs");
    const lines: string[] = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      lines.push(String(chunk).trimEnd());
      return true;
    });
    process.env["INPUT_REDACT-KEY"] = key;
    process.env.INPUT_REDACT_KEY = key;
    let result: Awaited<ReturnType<typeof runMain>>;
    try {
      result = await runMain({
        "INPUT_WORKING-DIRECTORY": FIXTURE_DIR,
        "INPUT_DRY-RUN": "true",
        INPUT_REDACT: "true",
        "INPUT_REDACT-KEY": key,
        "INPUT_OUT-FILE": outFile,
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_OUTPUT: outputs,
      });
    } finally {
      write.mockRestore();
    }
    expect(lines[0]).toBe(`::add-mask::${key}`);
    expect(lines.slice(1).join("\n")).not.toContain(key);
    expect(process.env["INPUT_REDACT-KEY"]).toBeUndefined();
    expect(process.env.INPUT_REDACT_KEY).toBeUndefined();
    expect(result.redacted).toBe(true);
    expect(result.warnings).not.toContain(REDACT_WITHOUT_KEY);
    const written = [JSON.stringify(result), await readFile(outFile, "utf8")];
    written.push(await readFile(summary, "utf8"), await readFile(outputs, "utf8"));
    expect(written.join("\n")).not.toContain(key);
  });

  it("fails with exitCode 1 when failOnCycles is enabled and cycles exist", async () => {
    const result = await runZeroTrustAction({
      workingDirectory: FIXTURE_DIR,
      owner: "acme",
      name: "next-saas-demo",
      commitSha: "1234567890abcdef",
      dryRun: true,
      failOnCycles: true,
    });

    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.outputs.cycleCount).toBe(1);
    expect(result.outputs.riskLevel).toBe("unknown");
    expect(result.failureReason).toContain("Circular dependencies detected");
    expect(result.stepSummary).toContain("FAILED");
  });

  it("says when the changed files reach other files only through imports of types", async () => {
    const dir = await makeTempDir();
    await writeFile(path.join(dir, "model.ts"), "export interface Order { id: string }\n");
    await writeFile(
      path.join(dir, "format.ts"),
      'import { Order } from "./model";\nexport const label = (o: Order) => o.id;\n',
    );
    const result = await runZeroTrustAction({
      workingDirectory: dir,
      owner: "local",
      name: "orders",
      commitSha: "abcdef1",
      dryRun: true,
      changedFiles: ["model.ts"],
    });
    expect(result.outputs.riskLevel).toBe("low");
    expect(result.outputs.buildTimeNotes).toEqual([
      "1 file depends on the change only through imports of types. This is a build-time impact. The change can break their build, but it does not change what runs, so it does not raise the risk level.",
    ]);
    expect(result.stepSummary).toContain(
      "- 1 file depends on the change only through imports of types. This is a build-time impact.",
    );
  });

  it("lists test files the change reaches under their own label, and leaves names out when hidden", async () => {
    const dir = await makeTempDir();
    await writeFile(path.join(dir, "pay.ts"), "export const pay = () => 1;\n");
    await writeFile(
      path.join(dir, "receipt.ts"),
      'import { pay } from "./pay";\nexport const paid = pay() === 1;\n',
    );
    const result = await runZeroTrustAction({
      workingDirectory: dir,
      owner: "local",
      name: "pay",
      commitSha: "abcdef1",
      dryRun: true,
      changedFiles: ["pay.ts"],
    });
    expect(result.outputs.testsTouched).toBeUndefined();
    expect(result.stepSummary).not.toContain("Tests touched");

    const files = Array.from({ length: 12 }, (_, index) => `checks/case-${index}.test.ts`);
    const render = (testsTouched: { note: string; files?: string[] }) =>
      renderActionStepSummary({
        ir: result.ir,
        outputs: { ...result.outputs, testsTouched },
        cycles: result.cycles,
        uploaded: false,
        dryRun: true,
        rawBytes: result.rawBytes,
        gzipBytes: result.gzipBytes,
        failedCycleGate: false,
      });
    const listed = render({ note: "12 test files are touched by this change.", files });
    expect(listed).toContain(
      [
        "- **Tests touched:** 12 test files are touched by this change.",
        ...files.slice(0, 10).map((file) => `  - \`${file}\``),
        "  - 2 more not shown.",
      ].join("\n"),
    );
    expect(listed).not.toContain("case-10");
    const hidden = render({ note: "12 test files are touched by this change." });
    expect(hidden).toContain("- **Tests touched:** 12 test files are touched by this change.\n");
    expect(hidden).not.toContain("checks/");
    expect(hidden).not.toContain("more not shown");
    const one = render({ note: "1 test file is touched by this change.", files: [files[0] ?? ""] });
    expect(one).toContain(
      "- **Tests touched:** 1 test file is touched by this change.\n  - `checks/case-0.test.ts`\n",
    );
    expect(one).not.toContain("more not shown");
    const ten = render({
      note: "10 test files are touched by this change.",
      files: files.slice(0, 10),
    });
    expect(ten).toContain(
      [
        "- **Tests touched:** 10 test files are touched by this change.",
        ...files.slice(0, 10).map((file) => `  - \`${file}\``),
      ].join("\n"),
    );
    expect(ten).not.toContain("more not shown");
    const eleven = render({
      note: "11 test files are touched by this change.",
      files: files.slice(0, 11),
    });
    expect(eleven).toContain(
      [
        "- **Tests touched:** 11 test files are touched by this change.",
        ...files.slice(0, 10).map((file) => `  - \`${file}\``),
        "  - 1 more not shown.",
      ].join("\n"),
    );
  });

  it("says in the summary how many client files in tests the client-to-server check left out", async () => {
    const dir = await makeTempDir();
    await mkdir(path.join(dir, "tests"), { recursive: true });
    await writeFile(path.join(dir, "pay.ts"), "export const pay = () => 1;\n");
    await writeFile(
      path.join(dir, "tests/row.tsx"),
      '"use client";\nexport const Row = () => null;\n',
    );
    const sentence =
      "The client-to-server check left out 1 client file in tests, stories or fixtures, because this map records no import of it from outside such files.";
    for (const redact of [false, true]) {
      const result = await runZeroTrustAction({
        workingDirectory: dir,
        owner: "local",
        name: "pay",
        commitSha: "abcdef1",
        dryRun: true,
        redact,
      });
      expect([redact, result.stepSummary.includes(`\n${sentence}\n`)]).toEqual([redact, true]);
    }
    const cut = await runZeroTrustAction({
      workingDirectory: dir,
      owner: "local",
      name: "pay",
      commitSha: "abcdef1",
      dryRun: true,
      maxFiles: 1,
    });
    expect(cut.stepSummary).not.toContain("client-to-server check left out");
  });

  it("keeps the cycle gate separate from the risk of the changed files", async () => {
    const result = await runZeroTrustAction({
      workingDirectory: FIXTURE_DIR,
      owner: "acme",
      name: "demo",
      commitSha: "1234567",
      dryRun: true,
      failOnCycles: true,
      changedFiles: ["lib/cycle-a.ts"],
    });
    expect(result.outputs.riskLevel).toBe("medium");
    expect(result.exitCode).toBe(1);
  });

  it("throws actionable OidcTokenError when OIDC env credentials are missing", async () => {
    await expect(
      requestGitHubOidcToken({
        requestUrl: "",
        requestToken: "",
        audience: "https://api.gittopo.com",
      }),
    ).rejects.toThrow(OidcTokenError);
  });

  it("gives the final per-attempt deadline after two stalled uploads", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort());
    let posts = 0;
    try {
      const result = await runZeroTrustAction({
        workingDirectory: FIXTURE_DIR,
        owner: "acme",
        name: "demo",
        commitSha: "1234567",
        oidcRequestUrl: "https://identity.example/identity",
        oidcRequestToken: "local-request",
        fetchImpl: async (_, init) => {
          if (init?.method === "GET") return Response.json({ value: "local-identity" });
          posts++;
          init?.signal?.throwIfAborted();
          throw new Error("Expected the deadline to expire.");
        },
      });
      expect(posts).toBe(2);
      expect(timeout.mock.calls).toEqual([[60_000], [60_000]]);
      expect(result.failureReason).toMatch(/two attempts.*final attempt.*60-second/i);
    } finally {
      timeout.mockRestore();
    }
  });

  it("resets GitHub's three-minute identity deadline as response data arrives", async () => {
    vi.useFakeTimers();
    try {
      let writer!: ReadableStreamDefaultController<Uint8Array>;
      const requested = requestGitHubOidcToken({
        requestUrl: "https://identity.example/identity",
        requestToken: "local-request",
        audience: "https://gittopo.com",
        fetchImpl: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                writer = controller;
              },
            }),
          ),
      });
      const outcome = requested.catch((err: Error) => err.message);
      await vi.advanceTimersByTimeAsync(120_000);
      writer.enqueue(new TextEncoder().encode("{"));
      await vi.advanceTimersByTimeAsync(120_000);
      writer.enqueue(new TextEncoder().encode(" "));
      await vi.advanceTimersByTimeAsync(180_000);
      expect(await outcome).toContain("GitHub sent no identity response data for three minutes");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads INPUT_* and GITHUB_* environment variables in runMain", async () => {
    const env: NodeJS.ProcessEnv = {
      "INPUT_WORKING-DIRECTORY": FIXTURE_DIR,
      "INPUT_DRY-RUN": "true",
      "INPUT_FAIL-ON-CYCLES": "false",
      INPUT_REDACT: "true",
      GITHUB_REPOSITORY: "octocat/demo-app",
      GITHUB_SHA: "deadbeef12345678",
      GITHUB_REF: "refs/heads/main",
      GITHUB_REF_NAME: "main",
    };

    const options = readActionOptionsFromEnv(env);
    expect(options.owner).toBe("octocat");
    expect(options.name).toBe("demo-app");
    expect(options.dryRun).toBe(true);
    expect(options.redact).toBe(true);

    const result = await runMain(env);
    expect(result.ok).toBe(true);
    expect(result.redacted).toBe(true);
    expect(result.uploaded).toBe(false);
  });

  it.each(["push", "workflow_dispatch", "schedule"])(
    "does not guess a risk for %s",
    async (event) => {
      const result = await runMain({
        INPUT_WORKING_DIRECTORY: FIXTURE_DIR,
        INPUT_DRY_RUN: "true",
        GITHUB_EVENT_NAME: event,
      });
      expect(result.outputs.riskLevel).toBe("unknown");
      expect(result.warnings.join(" ")).toContain("pull request");
    },
  );

  it("rates the pull request's billing change before hiding file names", async () => {
    const cwd = await makeTempDir();
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    git("init", "--quiet");
    const billing =
      'import Stripe from "stripe";\nexport function charge(){ return new Stripe("x") }\n';
    const page =
      'import { charge } from "../../lib/billing";\nexport default function P(){ charge(); return null }\n';
    execFileSync("git", ["fast-import", "--quiet"], {
      cwd,
      input: [
        "commit refs/heads/base",
        "committer GitTopo <> 0 +0000",
        "data 4",
        "base",
        "commit refs/heads/head",
        "committer GitTopo <> 1 +0000",
        "data 4",
        "head",
        "from refs/heads/base",
        "M 100644 inline app/lib/billing.ts",
        `data ${Buffer.byteLength(billing)}`,
        billing,
        "M 100644 inline app/app/pay/page.tsx",
        `data ${Buffer.byteLength(page)}`,
        page,
        "done\n",
      ].join("\n"),
    });
    git("checkout", "--quiet", "head");
    const event = path.join(cwd, "event.json");
    await writeFile(
      event,
      JSON.stringify({
        pull_request: {
          base: { sha: git("rev-parse", "base") },
          head: { sha: git("rev-parse", "HEAD") },
        },
      }),
    );
    const result = await runMain({
      INPUT_WORKING_DIRECTORY: path.join(cwd, "app"),
      INPUT_DRY_RUN: "true",
      INPUT_REDACT: "true",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: event,
    });
    expect(result.outputs.riskLevel).toBe("high");
    expect(result.outputs.cycleCount).toBe(0);
    expect(JSON.stringify(result.ir)).not.toContain("lib/billing.ts");
  });

  it("keeps a line break or tab at the edge of the workspace token so it is refused", () => {
    const base = { GITHUB_REPOSITORY: "acme/demo" };
    for (const value of [
      "gt_mcp_abc\n",
      "\ngt_mcp_abc",
      "\n",
      "\u00a0gt_mcp_abc",
      "gt_mcp_abc\t",
      " \r\n ",
    ]) {
      expect(
        readActionOptionsFromEnv({ ...base, "INPUT_WORKSPACE-TOKEN": value }).workspaceToken,
      ).toBe(value.replace(/^ +| +$/g, ""));
    }
  });

  it("reads the workspace token input and removes only the spaces around it", () => {
    const base = { GITHUB_REPOSITORY: "acme/demo" };
    expect(
      readActionOptionsFromEnv({ ...base, "INPUT_WORKSPACE-TOKEN": "  gt_mcp_abc def  " })
        .workspaceToken,
    ).toBe("gt_mcp_abc def");
    expect(
      readActionOptionsFromEnv({ ...base, INPUT_WORKSPACE_TOKEN: "gt_mcp_abc" }).workspaceToken,
    ).toBe("gt_mcp_abc");
    for (const env of [
      base,
      { ...base, "INPUT_WORKSPACE-TOKEN": "" },
      { ...base, "INPUT_WORKSPACE-TOKEN": "   " },
    ]) {
      expect("workspaceToken" in readActionOptionsFromEnv(env)).toBe(false);
    }
  });

  it("sends the workspace token with the upload only, never with the identity request", async () => {
    const token = "gt_mcp_0123456789ab_0123456789abcdef0123456789abcdef0123";
    const calls: Array<{ url: string; headers: Headers }> = [];
    const fakeFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      calls.push({ url, headers: new Headers(init?.headers) });
      return url.includes("/oidc?")
        ? new Response(JSON.stringify({ value: "jwt" }), { status: 200 })
        : new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
    });
    const run = (workspaceToken?: string) =>
      runZeroTrustAction({
        workingDirectory: FIXTURE_DIR,
        owner: "acme",
        name: "demo",
        commitSha: "abcdef1234567890",
        oidcRequestUrl: "https://token.actions.githubusercontent.com/oidc",
        oidcRequestToken: "request-token",
        fetchImpl: fakeFetch,
        ...(workspaceToken !== undefined ? { workspaceToken } : {}),
      });

    expect((await run(token)).uploaded).toBe(true);
    expect(calls.map((c) => c.headers.get("x-gittopo-workspace-token"))).toEqual([null, token]);
    expect(calls[0]?.url).not.toContain(token);

    calls.length = 0;
    expect((await run()).uploaded).toBe(true);
    expect(calls.map((c) => c.headers.get("x-gittopo-workspace-token"))).toEqual([null, null]);
  });

  it("refuses a workspace token with a line break before any request and does not repeat it", async () => {
    const fakeFetch = vi.fn() as unknown as typeof fetch;
    const result = await runZeroTrustAction({
      workingDirectory: FIXTURE_DIR,
      owner: "acme",
      name: "demo",
      commitSha: "abcdef1234567890",
      oidcRequestUrl: "https://token.actions.githubusercontent.com/oidc",
      oidcRequestToken: "request-token",
      workspaceToken: "secretAAA\nsecretBBB",
      fetchImpl: fakeFetch,
    });
    expect(fakeFetch).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(result.uploaded).toBe(false);
    expect(result.failureReason).toContain("workspace-token");
    expect(JSON.stringify(result)).not.toContain("secretAAA");
    expect(JSON.stringify(result)).not.toContain("secretBBB");
  });

  it("registers the mask before any other line, request or file write", async () => {
    const token = "gt_mcp_0123456789ab_0123456789abcdef0123456789abcdef0123";
    const tmpDir = await makeTempDir();
    const outputFile = path.join(tmpDir, "output");
    const events: string[] = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      events.push(`stdout ${String(chunk).trimEnd()}`);
      return true;
    });
    const fakeFetch: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      events.push(
        `${url.startsWith("https://token.actions") ? "identity" : "upload"} request, output file ${await readFile(
          outputFile,
          "utf8",
        ).then(
          () => "written",
          () => "missing",
        )}`,
      );
      return url.startsWith("https://token.actions")
        ? new Response(JSON.stringify({ value: "jwt" }), { status: 200 })
        : new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
    });
    try {
      await runMain(
        {
          "INPUT_WORKING-DIRECTORY": FIXTURE_DIR,
          "INPUT_WORKSPACE-TOKEN": token,
          GITHUB_REPOSITORY: "acme/demo",
          GITHUB_SHA: "abcdef1234567890",
          GITHUB_OUTPUT: outputFile,
          ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com/oidc",
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
        },
        fakeFetch,
      );
    } finally {
      write.mockRestore();
    }
    expect(events).toEqual([
      `stdout ::add-mask::${token}`,
      "identity request, output file written",
      "upload request, output file written",
    ]);
  });

  it("starts the shipped Action without a workspace install", async () => {
    const tmp = await makeTempDir();
    const runtime = path.join(tmp, "runtime");
    await cp(path.resolve(__dirname, "../runtime/dist"), runtime, { recursive: true });
    const graphPath = path.join(tmp, "graph.json");
    const stdout = execFileSync(process.execPath, [path.join(runtime, "index.mjs")], {
      cwd: FIXTURE_DIR,
      env: {
        "INPUT_DRY-RUN": "true",
        "INPUT_OUT-FILE": graphPath,
      },
      encoding: "utf8",
    });
    expect(stdout).toContain("uploaded=false");
    const graph = parseGraphIR(JSON.parse(await readFile(graphPath, "utf8")));
    expect(detectCycles(graph, { excludeUtilities: true }).hasCycles).toBe(true);
  });
});
