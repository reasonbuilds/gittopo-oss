import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runMain } from "../src/main.js";

const fixture = path.resolve(import.meta.dirname, "../../fixtures/next-saas-demo");
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const serverTexts = [
  '{"error":"Payload exceeds maximum size of 26214400 bytes"}',
  '{"error":"Decompressed payload exceeds maximum size of 52428800 bytes"}',
];

const otherResponses = [
  [
    '{"error":"Upload quota exceeded for this repository"}',
    ": Upload quota exceeded for this repository",
  ],
  [
    "<html><body>Request Entity Too Large</body></html>",
    ": <html><body>Request Entity Too Large</body></html>",
  ],
  [
    "FUNCTION_PAYLOAD_TOO_LARGE secret-looking-text ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    ": [redacted]",
  ],
  ['{"error":"Payload exceeds maximum size"}', ": Payload exceeds maximum size"],
  ["", "."],
];

async function refused(text: string, failOnUploadError: "true" | "false", maxFiles?: string) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gittopo-size-refusal-"));
  dirs.push(tmp);
  const summaryPath = path.join(tmp, "summary");
  let posts = 0;
  const fetchImpl: typeof fetch = async (_, init) => {
    if (init?.method === "GET") return Response.json({ value: "local-identity" });
    posts++;
    return new Response(text, { status: 413 });
  };
  const result = await runMain(
    {
      INPUT_WORKING_DIRECTORY: fixture,
      "INPUT_FAIL-ON-UPLOAD-ERROR": failOnUploadError,
      ...(maxFiles !== undefined ? { "INPUT_MAX-FILES": maxFiles } : {}),
      GITHUB_STEP_SUMMARY: summaryPath,
      GITHUB_REPOSITORY: "acme/demo",
      GITHUB_SHA: "1234567890abcdef",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://identity.example/identity",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "local-request",
    },
    fetchImpl,
  );
  return { result, posts, summary: await readFile(summaryPath, "utf8") };
}

describe("an upload refused as too large (HTTP 413)", () => {
  it.each(serverTexts)("fails with size advice for the site's refusal: %j", async (text) => {
    const { result, posts, summary } = await refused(text, "true");
    expect(posts).toBe(1);
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.uploaded).toBe(false);
    expect(result.failureReason).toContain("map is too large to upload");
    expect(result.failureReason).toContain("max-files");
    expect(result.failureReason).not.toContain("exceeds");
    expect(result.failureReason).not.toContain("Entity");
    expect(result.failureReason).not.toContain("ghp_");
    expect(result.failureReason).not.toContain("FUNCTION_PAYLOAD");
    expect(summary).toContain("map is too large to upload");
    expect(summary).toContain("max-files");
    expect(summary).not.toContain("ghp_");
    expect(summary).not.toContain("exceeds maximum");
  });

  it.each(serverTexts)("warns and exits 0 when uploads may fail: %j", async (text) => {
    const { result, posts, summary } = await refused(text, "false");
    expect(posts).toBe(1);
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.uploaded).toBe(false);
    expect(result.failureReason).toBeUndefined();
    const warnings = result.warnings.join("\n");
    expect(warnings).toContain("map is too large to upload");
    expect(warnings).toContain("max-files");
    expect(warnings).not.toContain("ghp_");
    expect(warnings).not.toContain("exceeds");
    expect(summary).toContain("map is too large to upload");
  });

  describe.each(["true", "false"] as const)("with fail-on-upload-error=%s", (policy) => {
    it.each(otherResponses)(
      "preserves the original reason and summary for other 413 responses: %j",
      async (text, reason) => {
        const message = `GitTopo upload failed with HTTP 413${reason}`;
        const { result, posts, summary } = await refused(text, policy);
        expect(posts).toBe(1);
        expect(result.uploaded).toBe(false);
        expect(result.exitCode).toBe(policy === "true" ? 1 : 0);
        if (policy === "true") {
          expect(result.ok).toBe(false);
          expect(result.failureReason).toBe(message);
        } else {
          expect(result.ok).toBe(true);
          expect(result.failureReason).toBeUndefined();
          expect(result.warnings).toContain(message);
        }
        expect(summary).toContain("Upload failed");
        expect(summary).not.toContain("max-files");
        expect(summary).not.toContain("HTTP 413");
      },
    );
  });

  it("still says the map is too large when a limit was already set", async () => {
    const { result } = await refused(
      '{"error":"Payload exceeds maximum size of 26214400 bytes"}',
      "true",
      "5",
    );
    expect(result.failureReason).toContain("map is too large to upload");
  });
});
