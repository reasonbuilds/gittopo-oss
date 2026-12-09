import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";

const fixture = path.resolve(import.meta.dirname, "../../fixtures/next-saas-demo");
const entry = path.resolve(import.meta.dirname, "../runtime/dist/index.mjs");
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function upload(options: {
  status?: number;
  mapUrl?: string;
  warn?: boolean;
  stallFirst?: boolean;
  reason?: string;
  identityStatus?: number;
  failOnCycles?: boolean;
}) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gittopo-upload-"));
  cleanups.push(() => rm(tmp, { recursive: true, force: true }));
  const output = path.join(tmp, "output");
  const summary = path.join(tmp, "summary");
  let beforeToken = "";
  let posts = 0;
  let redirectedRequests = 0;
  const server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.method === "GET" && req.url?.startsWith("/oidc?")) {
      beforeToken = await readFile(output, "utf8").catch(() => "");
      res
        .writeHead(options.identityStatus ?? 200)
        .end(
          JSON.stringify(
            options.identityStatus ? { message: options.reason } : { value: "local-test-identity" },
          ),
        );
    } else if (req.method === "POST" && req.url === "/v1/oidc/upload") {
      posts++;
      req.resume();
      if (options.status === 307) res.setHeader("Location", "/redirect-target");
      res.writeHead(options.status ?? 200);
      if (options.stallFirst && posts === 1) res.write("{");
      else
        res.end(
          JSON.stringify({ ok: !options.status, mapUrl: options.mapUrl, error: options.reason }),
        );
    } else if (req.url === "/redirect-target") {
      redirectedRequests++;
      res.end(JSON.stringify({ ok: true }));
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const result = await promisify(execFile)(process.execPath, [entry], {
    cwd: fixture,
    env: {
      INPUT_API_URL: url,
      INPUT_FAIL_ON_UPLOAD_ERROR: options.warn ? "false" : "true",
      INPUT_FAIL_ON_CYCLES: String(!!options.failOnCycles),
      ACTIONS_ID_TOKEN_REQUEST_URL: `${url}/oidc`,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "local-test-request",
      GITHUB_REPOSITORY: "acme/demo",
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary,
    },
  }).catch((err: { code: number; stdout: string; stderr: string }) => err);
  return {
    posts,
    redirectedRequests,
    beforeToken,
    ...result,
    output: await readFile(output, "utf8").catch(() => ""),
    summary: await readFile(summary, "utf8").catch(() => ""),
  };
}

it("writes the local results before requesting identity and accepts the returned map", async () => {
  const mapUrl = "https://gittopo.com/acme/demo?sha=0000000";
  const result = await upload({ mapUrl });
  expect(result.posts).toBe(1);
  expect(result.beforeToken).toMatch(
    /^node-count=\d+\nedge-count=\d+\ncycle-count=1\nrisk-level=unknown\n$/,
  );
  expect(result.output).toBe(`${result.beforeToken}map-url=${mapUrl}\n`);
  expect(result.stdout).toContain("uploaded=true");
});

it.each([false, true])("keeps local results after an outage (warn=%s)", async (warn) => {
  const result = await upload({ status: 503, warn });
  expect(result.posts).toBe(2);
  expect("code" in result ? result.code : 0).toBe(warn ? 0 : 1);
  expect(result.stderr).toContain(
    `${warn ? "::warning::" : "::error::"}GitTopo upload failed with HTTP 503`,
  );
  expect(result.output).toContain("cycle-count=1\nrisk-level=unknown\n");
  expect(result.summary).toContain("Upload failed");
});

it.each(["identity", "upload"])(
  "reports a clipped %s failure reason alongside a failed cycle gate",
  async (stage) => {
    const reason = "x".repeat(201);
    const result = await upload({
      ...(stage === "identity" ? { identityStatus: 403 } : { status: 403 }),
      failOnCycles: true,
      reason,
    });
    expect(result.stderr).toContain("Circular dependencies");
    expect(result.stderr).toContain(`403: ${"x".repeat(200)}…`);
    expect(result.stderr).not.toContain(reason);
  },
);

it("reports an upload redirect without retrying it", async () => {
  const result = await upload({ status: 307 });
  expect(result.posts).toBe(1);
  expect(result.stderr).toContain("redirect");
  expect(result.redirectedRequests).toBe(0);
});

it(
  "stops reading a stalled upload response and retries once",
  async () => {
    const result = await upload({ stallFirst: true });
    expect(result.posts).toBe(2);
    expect(result.stdout).toContain("uploaded=true");
  },
  2 * 60_000,
);

it.each([
  "https://gittopo.com/acme/\ndemo",
  "https://gittopo.com/acme/\rdemo",
  "https://gittopo.com/acme/\u2028demo",
  "https://other.example/acme/demo",
  "http://gittopo.com/acme/demo",
])("ignores an invalid returned map address: %j", async (mapUrl) => {
  const result = await upload({ mapUrl });
  expect(result.output).toBe(
    `${result.beforeToken}map-url=https://gittopo.com/acme/demo?sha=0000000\n`,
  );
  expect(result.summary).not.toContain(mapUrl);
});

it("only emits the known map link for an oversized same-host reply", async () => {
  const result = await upload({
    mapUrl: `https://gittopo.com/acme/demo?run=${"a".repeat(1_000_000)}`,
  });
  expect(result.output).toBe(
    `${result.beforeToken}map-url=https://gittopo.com/acme/demo?sha=0000000\n`,
  );
  expect(result.summary).not.toContain("?run=");
});
