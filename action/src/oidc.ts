import { z } from "zod";
import { readResponseJson } from "./response.js";
import { ACTION_USER_AGENT } from "./user-agent.js";

export interface GitHubOidcTokenOptions {
  requestUrl: string;
  requestToken: string;
  audience: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

const GitHubOidcResponseSchema = z.object({
  value: z.string().min(1),
});

export class OidcTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OidcTokenError";
  }
}

export async function requestGitHubOidcToken(options: GitHubOidcTokenOptions): Promise<string> {
  const requestUrl = options.requestUrl.trim();
  const requestToken = options.requestToken.trim();
  const audience = options.audience.trim();

  if (!requestUrl || !requestToken) {
    throw new OidcTokenError(
      "Missing ACTIONS_ID_TOKEN_REQUEST_URL or ACTIONS_ID_TOKEN_REQUEST_TOKEN. Ensure your GitHub Actions workflow grants `permissions: { id-token: write }`.",
    );
  }
  if (!audience) {
    throw new OidcTokenError("OIDC audience must be a non-empty string.");
  }

  let targetUrl: URL;
  try {
    targetUrl = new URL(requestUrl);
  } catch {
    throw new OidcTokenError("Invalid ACTIONS_ID_TOKEN_REQUEST_URL.");
  }
  targetUrl.searchParams.set("audience", audience);

  const fetchFn = options.fetchImpl ?? fetch;
  const response = await fetchFn(targetUrl.toString(), {
    method: "GET",
    ...(options.signal ? { signal: options.signal } : {}),
    headers: {
      Authorization: `Bearer ${requestToken}`,
      Accept: "application/json; api-version=2.0",
      "User-Agent": ACTION_USER_AGENT,
    },
  });

  if (!response.ok) {
    await response.body?.cancel();
    throw new OidcTokenError(`GitHub OIDC token request failed with HTTP ${response.status}.`);
  }

  const json = await readResponseJson(response, options.signal).catch(() => null);
  const parsed = GitHubOidcResponseSchema.safeParse(json);
  if (!parsed.success) {
    throw new OidcTokenError("GitHub OIDC token endpoint returned an unexpected payload.");
  }

  return parsed.data.value;
}
