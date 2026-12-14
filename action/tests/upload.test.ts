import { execFile, execFileSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  env?: Record<string, string>;
  outFile?: string;
}) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gittopo-upload-"));
  cleanups.push(() => rm(tmp, { recursive: true, force: true }));
  const output = path.join(tmp, "output");
  const summary = path.join(tmp, "summary");
  let beforeToken = "";
  let posts = 0;
  let redirectedRequests = 0;
  const requests: Array<{
    method?: string | undefined;
    url?: string | undefined;
    headers: Record<string, unknown>;
  }> = [];
  const server = createServer(async (req, res) => {
    requests.push({ method: req.method, url: req.url, headers: { ...req.headers } });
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
      ...(options.outFile ? { INPUT_OUT_FILE: options.outFile } : {}),
      ...options.env,
    },
  }).catch((err: { code: number; stdout: string; stderr: string }) => err);
  return {
    posts,
    redirectedRequests,
    requests,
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

it("keeps the upload failure in the summary when only the leak gate fails the step", async () => {
  const result = await upload({ status: 503, warn: true, env: { INPUT_FAIL_ON_LEAKS: "true" } });
  expect("code" in result ? result.code : 0).toBe(1);
  expect(result.summary).toContain("FAILED (client code imports server code)");
  expect(result.summary).toContain("\n- Upload failed\n");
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

const TOKEN = "gt_mcp_0123456789ab_0123456789abcdef0123456789abcdef0123";
const TOKEN_HEADER = "x-gittopo-workspace-token";

function tokenEnv(value = TOKEN) {
  return { "INPUT_WORKSPACE-TOKEN": value };
}

function logWithoutMaskCommand(text: string): string {
  return text.replace(`::add-mask::${TOKEN}\n`, "");
}

it("sends the workspace token on the upload request only, and masks it first", async () => {
  const result = await upload({ env: tokenEnv() });
  expect(result.stdout).toContain("uploaded=true");
  expect(result.requests.map((r) => [r.method, r.url?.split("?")[0]])).toEqual([
    ["GET", "/oidc"],
    ["POST", "/v1/oidc/upload"],
  ]);
  const [identity, upload_] = result.requests;
  expect(identity?.headers[TOKEN_HEADER]).toBeUndefined();
  expect(JSON.stringify(identity)).not.toContain(TOKEN);
  expect(upload_?.headers[TOKEN_HEADER]).toBe(TOKEN);
  expect(result.stdout.startsWith(`::add-mask::${TOKEN}\n`)).toBe(true);
});

it.each([undefined, "", "   "])("sends no workspace header when the input is %j", async (value) => {
  const result = await upload(value === undefined ? {} : { env: tokenEnv(value) });
  expect(result.stdout).toContain("uploaded=true");
  for (const request of result.requests) expect(request.headers[TOKEN_HEADER]).toBeUndefined();
  expect(result.stdout).not.toContain("::add-mask::");
});

it("sends the token again on the retry and never leaves it in any output", async () => {
  const outDir = await mkdtemp(path.join(os.tmpdir(), "gittopo-out-"));
  cleanups.push(() => rm(outDir, { recursive: true, force: true }));
  const outFile = path.join(outDir, "graph.json");
  const result = await upload({
    status: 503,
    warn: true,
    reason: `bad token ${TOKEN} and Bearer ${TOKEN}`,
    env: { ...tokenEnv(), ACTIONS_STEP_DEBUG: "true", RUNNER_DEBUG: "1" },
    outFile,
  });
  const posts = result.requests.filter((r) => r.method === "POST");
  expect(posts).toHaveLength(2);
  for (const post of posts) expect(post.headers[TOKEN_HEADER]).toBe(TOKEN);
  expect(result.stderr).toContain(
    "::warning::GitTopo upload failed with HTTP 503: bad token [redacted]",
  );
  expect(logWithoutMaskCommand(result.stdout)).not.toContain(TOKEN);
  expect(result.stderr).not.toContain(TOKEN);
  expect(result.output).not.toContain(TOKEN);
  expect(result.summary).not.toContain(TOKEN);
  expect(await readFile(outFile, "utf8")).not.toContain(TOKEN);
});

it("does not print the token when the server repeats it in a hard failure", async () => {
  const result = await upload({ status: 403, reason: `denied for ${TOKEN}`, env: tokenEnv() });
  expect(result.stderr).toContain(
    "::error::GitTopo upload failed with HTTP 403: denied for [redacted]",
  );
  expect(logWithoutMaskCommand(result.stdout)).not.toContain(TOKEN);
  expect(result.stderr).not.toContain(TOKEN);
  expect(result.summary).not.toContain(TOKEN);
});

it("sends nothing and does not use the token in a dry run", async () => {
  const result = await upload({ env: { ...tokenEnv(), INPUT_DRY_RUN: "true" } });
  expect(result.requests).toEqual([]);
  expect(result.stdout).toContain("uploaded=false");
  expect(logWithoutMaskCommand(result.stdout)).not.toContain(TOKEN);
});

it("sends nothing when the upload is skipped on pull_request_target", async () => {
  const result = await upload({
    env: { ...tokenEnv(), GITHUB_EVENT_NAME: "pull_request_target" },
  });
  expect(result.requests).toEqual([]);
  expect(logWithoutMaskCommand(result.stdout)).not.toContain(TOKEN);
  expect(result.stderr).not.toContain(TOKEN);
  expect(result.summary).not.toContain(TOKEN);
});

it.each(["\n", "\r", "\u001b", "\u0007", "\t", "\u00e9", "\u2028"])(
  "refuses a workspace token with %j at its edge, without printing it",
  async (bad) => {
    for (const value of [`secretAAA${bad}`, `${bad}secretAAA`, ...(bad === "\n" ? [bad] : [])]) {
      const result = await upload({ env: tokenEnv(value) });
      expect(result.requests).toEqual([]);
      expect("code" in result ? result.code : 0).toBe(1);
      expect(result.stderr).toContain("The workspace-token input cannot be sent");
      for (const text of [result.stdout, result.stderr, result.summary, result.output]) {
        expect(text).not.toContain("secretAAA");
      }
    }
  },
);

it.each(["\n", "\r", "\u001b", "\u0007", "\t", "\u00e9", "\u2028"])(
  "refuses a workspace token that cannot be a header value, without printing it: %j",
  async (bad) => {
    const result = await upload({ env: tokenEnv(`secretAAA${bad}secretBBB`) });
    expect(result.requests).toEqual([]);
    expect("code" in result ? result.code : 0).toBe(1);
    expect(result.stderr).toContain(
      "::error::The workspace-token input cannot be sent because it holds a line break, a control character or a character outside printable ASCII. Nothing was uploaded.",
    );
    for (const text of [result.stdout, result.stderr, result.summary, result.output]) {
      expect(text).not.toContain("secretAAA");
      expect(text).not.toContain("secretBBB");
    }
    expect(result.stdout).not.toContain("::add-mask::");
    expect(result.output).toContain("cycle-count=1\nrisk-level=unknown\n");
  },
);

it.each([
  "Invalid workspace Bearer token.",
  "Workspace Bearer token has been revoked.",
  "Workspace Bearer token has expired.",
  "Token is not authorized to access the requested workspace.",
  "The workspace token was revoked. Use a new token.",
  "The workspace token has expired. Use a new token.",
  "Use a valid workspace token.",
  "Use a token for the workspace that owns this repository.",
  "This repository belongs to another workspace.",
])("shows the server's reason for a refused workspace token unchanged: %s", async (reason) => {
  const result = await upload({ status: 401, reason, env: tokenEnv() });
  expect(result.posts).toBe(1);
  expect(result.stderr).toContain(`::error::GitTopo upload failed with HTTP 401: ${reason}\n`);
});

it.each([
  `Bearer ${TOKEN} rejected`,
  "Bearer eyJhbGciOiJIUzI1NiJ9.e30.c2lnbmF0dXJl rejected",
  "Bearer token.abc.def rejected",
  "Bearer tokenabc rejected",
])("still hides a credential repeated after Bearer: %s", async (reason) => {
  const result = await upload({ status: 401, reason, env: tokenEnv() });
  expect(result.stderr).toContain("HTTP 401: Bearer [redacted] rejected\n");
  expect(result.stderr).not.toContain(reason.split(" ")[1]);
});

it("turns a refused oversized header into a plain message that says what is known", async () => {
  const long = "a".repeat(40_000);
  const result = await upload({ env: tokenEnv(long) });
  expect("code" in result ? result.code : 0).toBe(1);
  expect(result.stderr).toContain(
    "::error::GitTopo refused the upload with HTTP 431, which means the request headers were too large. The workspace-token input has 40000 characters and may be the cause. Nothing from it is shown.\n",
  );
  expect(result.stderr).not.toContain("aaaaaaaaaa");
  expect(result.summary).not.toContain("aaaaaaaaaa");
  expect(result.output).toContain("cycle-count=1\nrisk-level=unknown\n");
});

it.each([431, 494])(
  "does not blame a short workspace token for HTTP %i, and prints none of it",
  async (status) => {
    const result = await upload({ status, reason: "Request Header Too Large", env: tokenEnv() });
    expect(result.posts).toBe(1);
    expect(result.stderr).toContain(
      `::error::GitTopo refused the upload with HTTP ${status}, which means the request headers were too large. The workspace-token input has ${TOKEN.length} characters and may be the cause. Nothing from it is shown.\n`,
    );
    expect(result.stderr).not.toContain(TOKEN);
    expect(result.stderr).not.toContain("too long to send");
  },
);

it.each([400, 413])(
  "keeps the usual message for HTTP %i with a workspace token",
  async (status) => {
    const result = await upload({
      status,
      reason: "Request Header Or Cookie Too Large",
      env: tokenEnv(),
    });
    expect(result.stderr).toContain(
      `::error::GitTopo upload failed with HTTP ${status}: Request Header Or Cookie Too Large\n`,
    );
  },
);

it.each([431, 494])(
  "keeps the usual HTTP %i message when no workspace token was sent",
  async (status) => {
    const result = await upload({ status });
    expect(result.stderr).toContain(`::error::GitTopo upload failed with HTTP ${status}`);
    expect(result.stderr).not.toContain("workspace-token");
  },
);

it("prints the mask line before anything else on stdout or stderr", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gittopo-order-"));
  cleanups.push(() => rm(tmp, { recursive: true, force: true }));
  const event = path.join(tmp, "event.json");
  await writeFile(
    event,
    JSON.stringify({ repository: { full_name: "acme/demo", default_branch: "main" } }),
  );
  const log = path.join(tmp, "log");
  const fd = openSync(log, "w");
  try {
    execFileSync(process.execPath, [entry], {
      cwd: fixture,
      stdio: ["ignore", fd, fd],
      env: {
        ...tokenEnv(),
        INPUT_DRY_RUN: "true",
        GITHUB_REPOSITORY: "acme/demo",
        GITHUB_EVENT_NAME: "push",
        GITHUB_EVENT_PATH: event,
        PATH: process.env.PATH ?? "",
      },
    });
  } finally {
    closeSync(fd);
  }
  const lines = (await readFile(log, "utf8")).split("\n");
  expect(lines[0]).toBe(`::add-mask::${TOKEN}`);
  expect(lines.length).toBeGreaterThan(2);
});
