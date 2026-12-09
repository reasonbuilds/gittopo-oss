import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { mapInputKind } from "@gittopo/analyzer";
import { parseGraphIR } from "@gittopo/graph-ir";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readActionOptionsFromEnv, runMain, runZeroTrustAction } from "../src/index.js";
import { formatSyncLine } from "../src/main.js";

const fixture = path.resolve(import.meta.dirname, "../../fixtures/next-saas-demo");
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function temp(prefix = "gittopo-file-limit-") {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function codeFileCount() {
  const files = execFileSync("git", ["ls-files", "-z", "."], { cwd: fixture, encoding: "utf8" });
  return files.split("\0").filter((file) => mapInputKind(file) === "code").length;
}

function mappedCodeFiles(ir: { nodes: Array<{ filePath?: string | undefined }> }) {
  return ir.nodes.filter(
    (node) => node.filePath !== undefined && mapInputKind(node.filePath) === "code",
  ).length;
}

describe("max-files input", () => {
  it("is absent by default, so no number cuts the file list", () => {
    expect(readActionOptionsFromEnv({})).not.toHaveProperty("maxFiles");
    expect(readActionOptionsFromEnv({ "INPUT_MAX-FILES": "" })).not.toHaveProperty("maxFiles");
    expect(readActionOptionsFromEnv({ INPUT_MAX_FILES: "" })).not.toHaveProperty("maxFiles");
  });

  it.each([
    ["7", 7],
    ["0", 0],
    ["007", 7],
  ])("reads %j as %d", (value, expected) => {
    expect(readActionOptionsFromEnv({ "INPUT_MAX-FILES": value }).maxFiles).toBe(expected);
    expect(readActionOptionsFromEnv({ INPUT_MAX_FILES: value }).maxFiles).toBe(expected);
  });

  it.each([
    "3abc",
    "1.9",
    "-1",
    "+1",
    "1e3",
    "0x10",
    "NaN",
    "Infinity",
    "9".repeat(20),
    "١٢",
    " 12",
    "12 ",
    " 12 ",
    "  ",
    "\t",
    "12\n",
  ])("refuses %j with one clear line", async (value) => {
    const expected = "max-files must be a non-negative whole number";
    expect(() => readActionOptionsFromEnv({ "INPUT_MAX-FILES": value })).toThrow(
      new Error(expected),
    );
    const fetch = vi.fn();
    await expect(
      runMain({ INPUT_WORKING_DIRECTORY: fixture, "INPUT_MAX-FILES": value }, fetch),
    ).rejects.toThrow(new Error(expected));
    expect(fetch).not.toHaveBeenCalled();
  });

  it("is not softened by fail-on-upload-error being false", async () => {
    const fetch = vi.fn();
    await expect(
      runMain(
        {
          INPUT_WORKING_DIRECTORY: fixture,
          "INPUT_MAX-FILES": "1.9",
          "INPUT_FAIL-ON-UPLOAD-ERROR": "false",
          ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.example/oidc",
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
        },
        fetch,
      ),
    ).rejects.toThrow("max-files must be a non-negative whole number");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("file limit reporting", () => {
  it("says nothing and writes no count when nothing was dropped", async () => {
    const tmp = await temp();
    const output = path.join(tmp, "output");
    const summary = path.join(tmp, "summary");
    const total = await codeFileCount();
    for (const limit of [undefined, String(total), String(total + 50)]) {
      await writeFile(output, "");
      await writeFile(summary, "");
      const result = await runMain({
        INPUT_WORKING_DIRECTORY: fixture,
        INPUT_DRY_RUN: "true",
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        ...(limit ? { "INPUT_MAX-FILES": limit } : {}),
      });
      expect(result.warnings.join("\n")).not.toContain("File limit");
      expect(result.stepSummary).not.toContain("File limit");
      expect(await readFile(output, "utf8")).not.toContain("dropped-files");
      expect(result.outputs.droppedCodeFiles).toBe(0);
    }
  });

  it.each([1, 3])("reports a limit of %d in outputs, summary and warnings", async (limit) => {
    const tmp = await temp();
    const output = path.join(tmp, "output");
    const summary = path.join(tmp, "summary");
    const total = await codeFileCount();
    const dropped = total - limit;
    const noun = dropped === 1 ? "file" : "files";
    const notice = `File limit: ${dropped} code ${noun} dropped.`;
    const result = await runMain({
      INPUT_WORKING_DIRECTORY: fixture,
      INPUT_DRY_RUN: "true",
      "INPUT_MAX-FILES": String(limit),
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary,
    });
    expect(mappedCodeFiles(result.ir)).toBe(limit);
    expect(result.outputs.droppedCodeFiles).toBe(dropped);
    expect(result.warnings.filter((warning) => warning.includes("File limit"))).toEqual([notice]);
    expect(result.stepSummary.match(/File limit/g)).toHaveLength(1);
    expect(result.stepSummary).toContain(notice);
    expect(await readFile(summary, "utf8")).toContain(notice);
    expect(await readFile(output, "utf8")).toContain(`dropped-files=${dropped}\n`);
  });

  it("uses the singular for a single dropped file", async () => {
    const total = await codeFileCount();
    const result = await runMain({
      INPUT_WORKING_DIRECTORY: fixture,
      INPUT_DRY_RUN: "true",
      "INPUT_MAX-FILES": String(total - 1),
    });
    expect(result.warnings).toContain("File limit: 1 code file dropped.");
  });

  it("keeps zero code files with a limit of 0 and says how many were dropped", async () => {
    const total = await codeFileCount();
    const result = await runMain({
      INPUT_WORKING_DIRECTORY: fixture,
      INPUT_DRY_RUN: "true",
      "INPUT_MAX-FILES": "0",
    });
    expect(mappedCodeFiles(result.ir)).toBe(0);
    expect(result.warnings).toContain(`File limit: ${total} code files dropped.`);
  });

  it("adds the dropped count to the log line only when files were dropped", async () => {
    const full = await runMain({ INPUT_WORKING_DIRECTORY: fixture, INPUT_DRY_RUN: "true" });
    expect(formatSyncLine(full)).not.toContain("dropped-files");
    expect(formatSyncLine(full)).toMatch(/^GitTopo sync: nodes=\d+ .* uploaded=false$/);
    const cut = await runMain({
      INPUT_WORKING_DIRECTORY: fixture,
      INPUT_DRY_RUN: "true",
      "INPUT_MAX-FILES": "1",
    });
    const { nodeCount, edgeCount, cycleCount, riskLevel, droppedCodeFiles } = cut.outputs;
    expect(formatSyncLine(cut)).toBe(
      `GitTopo sync: nodes=${nodeCount} edges=${edgeCount} cycles=${cycleCount} risk=${riskLevel} uploaded=false dropped-files=${droppedCodeFiles}`,
    );
  });
});

describe("uploads with a file limit", () => {
  function uploadFetch(requests: Array<{ url: string; body?: Uint8Array }>, status = 200) {
    return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, ...(init?.body ? { body: init.body as Uint8Array } : {}) });
      const headers = { "content-type": "application/json" };
      if (url.startsWith("https://token.example/oidc"))
        return new Response(JSON.stringify({ value: "jwt" }), { headers });
      return new Response(JSON.stringify({ ok: status === 200 }), { status, headers });
    });
  }

  const base = {
    workingDirectory: fixture,
    owner: "acme",
    name: "demo",
    commitSha: "abcdef1234567890",
    oidcRequestUrl: "https://token.example/oidc",
    oidcRequestToken: "request-token",
  };

  it("uploads a readable partial map and still links it", async () => {
    const requests: Array<{ url: string; body?: Uint8Array }> = [];
    const result = await runZeroTrustAction({
      ...base,
      maxFiles: 2,
      fetchImpl: uploadFetch(requests) as unknown as typeof fetch,
    });
    expect(result.uploaded).toBe(true);
    expect(result.ok).toBe(true);
    expect(result.outputs.mapUrl).toContain("/acme/demo");
    expect(result.warnings.some((warning) => warning.startsWith("File limit: "))).toBe(true);
    const sent = JSON.parse(
      gunzipSync(Buffer.from(requests[1]?.body as Uint8Array)).toString("utf8"),
    );
    expect(sent.stats).toEqual(parseGraphIR(sent).stats);
    const { droppedCodeFiles, ...otherStats } = sent.stats;
    expect(droppedCodeFiles).toBe(result.outputs.droppedCodeFiles);
    expect(droppedCodeFiles).toBeGreaterThan(0);
    expect(Object.keys(otherStats).sort()).toEqual(
      Object.keys((await runZeroTrustAction({ ...base, dryRun: true })).ir.stats).sort(),
    );
  });

  it("does not add a notice or change the upload when nothing is cut", async () => {
    const requests: Array<{ url: string; body?: Uint8Array }> = [];
    const result = await runZeroTrustAction({
      ...base,
      fetchImpl: uploadFetch(requests) as unknown as typeof fetch,
    });
    expect(result.uploaded).toBe(true);
    expect(result.warnings).toEqual([
      "Risk is unknown because there is no pull request change list. Run on the pull_request event to score changes.",
    ]);
  });

  it.each([true, false])(
    "keeps the notice and local results after an outage (fail-on-upload-error=%s)",
    async (failOnUploadError) => {
      const tmp = await temp();
      const output = path.join(tmp, "output");
      const requests: Array<{ url: string; body?: Uint8Array }> = [];
      const result = await runZeroTrustAction({
        ...base,
        maxFiles: 1,
        failOnUploadError,
        githubOutputPath: output,
        fetchImpl: uploadFetch(requests, 503) as unknown as typeof fetch,
      });
      expect(result.uploaded).toBe(false);
      expect(result.exitCode).toBe(failOnUploadError ? 1 : 0);
      expect(result.warnings.some((warning) => warning.startsWith("File limit: "))).toBe(true);
      expect(await readFile(output, "utf8")).toMatch(/dropped-files=\d+\n/);
    },
  );

  it("reports the cut for a redacted map without leaking file names", async () => {
    const result = await runZeroTrustAction({ ...base, dryRun: true, maxFiles: 1, redact: true });
    expect(result.redacted).toBe(true);
    expect(result.warnings.some((warning) => warning.startsWith("File limit: "))).toBe(true);
    expect(result.stepSummary).toContain("File limit: ");
    expect(JSON.stringify(result.ir)).not.toContain("lib/billing.ts");
  });
});

describe("pull request comparison with a file limit", () => {
  async function pullRequest(removed: "code" | "sql") {
    const tmp = await temp("gittopo-file-limit-pr-");
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: tmp, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    const files = ["a", "b", "c", "d"];
    for (const name of files)
      await writeFile(path.join(tmp, `${name}.ts`), `export const ${name} = 1;\n`);
    await writeFile(path.join(tmp, "old.sql"), "");
    git("add", ".");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    if (removed === "code") git("rm", "-q", "d.ts");
    else git("rm", "-q", "old.sql");
    git("commit", "-qm", "head");
    const head = git("rev-parse", "HEAD");
    const event = path.join(tmp, "..", `${path.basename(tmp)}-event.json`);
    dirs.push(event);
    await writeFile(
      event,
      JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: head } } }),
    );
    return {
      INPUT_WORKING_DIRECTORY: tmp,
      INPUT_DRY_RUN: "true",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: event,
      GITHUB_SHA: head,
    };
  }

  it("reports an unchanged cut of both commits once", async () => {
    const result = await runMain({ ...(await pullRequest("sql")), "INPUT_MAX-FILES": "2" });
    const notices = result.warnings.filter((warning) => warning.includes("File limit"));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(/^File limit: 2 code files dropped\./);
    expect(notices[0]).toContain("base");
    expect(result.stepSummary.match(/File limit/g)).toHaveLength(1);
  });

  it("reports a different cut of the base alongside the head", async () => {
    const result = await runMain({ ...(await pullRequest("code")), "INPUT_MAX-FILES": "2" });
    const notices = result.warnings.filter((warning) => warning.includes("File limit"));
    expect(notices).toEqual([
      "File limit: 1 code file dropped.",
      "Pull request base: File limit: 2 code files dropped.",
    ]);
    expect(result.stepSummary).toContain("Pull request base: File limit: 2 code files dropped.");
  });

  it("states nothing when neither commit is cut", async () => {
    const result = await runMain({ ...(await pullRequest("code")) });
    expect(result.warnings.join("\n")).not.toContain("File limit");
  });

  it("keeps a cut base when the head is not cut", async () => {
    const env = await pullRequest("code");
    const output = path.join(env.INPUT_WORKING_DIRECTORY, "outputs");
    const result = await runMain({ ...env, GITHUB_OUTPUT: output, "INPUT_MAX-FILES": "3" });
    expect((await readFile(output, "utf8")).split("\n")).toContain("base-dropped-files=1");
    expect(result.warnings.filter((warning) => warning.includes("File limit"))).toEqual([
      "Pull request base: File limit: 1 code file dropped.",
    ]);
  });
});
