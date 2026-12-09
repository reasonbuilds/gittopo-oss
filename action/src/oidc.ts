import { z } from "zod";
import { readResponseText, serverReason } from "./response.js";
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

// GitHub's OIDC client uses the toolkit HTTP client's three-minute inactivity timeout:
// https://github.com/actions/toolkit/blob/0c3a9c332b678ff1e776f93d728a4ad279803abe/packages/core/src/oidc-utils.ts#L13-L25
// https://github.com/actions/toolkit/blob/0c3a9c332b678ff1e776f93d728a4ad279803abe/packages/http-client/src/index.ts#L530-L535
const IDENTITY_IDLE_MS = 3 * 60_000;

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
  const idle = new AbortController();
  const timer = setTimeout(() => idle.abort(), IDENTITY_IDLE_MS);
  const signal = options.signal ? AbortSignal.any([idle.signal, options.signal]) : idle.signal;
  try {
    const response = await fetchFn(targetUrl.toString(), {
      method: "GET",
      signal,
      redirect: "manual",
      headers: {
        Authorization: `Bearer ${requestToken}`,
        Accept: "application/json; api-version=2.0",
        "User-Agent": ACTION_USER_AGENT,
      },
    });

    timer.refresh();
    const text = await readResponseText(response, signal, () => timer.refresh());
    if (!response.ok)
      throw new OidcTokenError(
        `GitHub identity request failed with HTTP ${response.status}${serverReason(text, [requestToken])}`,
      );
    const parsed = GitHubOidcResponseSchema.safeParse(JSON.parse(text));
    if (!parsed.success) throw new OidcTokenError("GitHub returned an invalid identity response.");
    return parsed.data.value;
  } catch (err) {
    if (idle.signal.aborted)
      throw new OidcTokenError(
        "GitHub sent no identity response data for three minutes. The identity request timed out.",
      );
    if (err instanceof OidcTokenError) throw err;
    if (err instanceof SyntaxError)
      throw new OidcTokenError("GitHub returned an invalid identity response.");
    throw new OidcTokenError("Could not complete the GitHub identity request.");
  } finally {
    clearTimeout(timer);
  }
}
