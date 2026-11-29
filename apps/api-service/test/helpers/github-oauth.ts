/** The OAuth login App's credentials the tests configure (AuthConfig.github). */
export const OAUTH_APP = { clientId: "Iv1.login-app-test", clientSecret: "login-app-secret-test" };

export const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";

/** GitHub's documented lifetimes: a user access token lives 8 hours, a refresh token 6 months. */
export const ACCESS_TOKEN_SECONDS = 28_800;
export const REFRESH_TOKEN_SECONDS = 15_897_600;

export interface GithubOAuthStandIn {
  /** Answers as GitHub's token endpoint does; any other URL is a test bug and throws. */
  fetch: typeof globalThis.fetch;
  /** A user access token and its refresh token, as a sign-in issues them. */
  signIn(): { accessToken: string; refreshToken: string };
  /** Whether GitHub's REST API accepts this access token now (a 401 otherwise). */
  accepts(accessToken: string | null): boolean;
  /** Ends an access token's life, as GitHub does eight hours after issuing it. */
  expire(accessToken: string): void;
  /** Every request the endpoint received: its URL and its form fields by name. */
  requests: Array<{
    url: string;
    method: string;
    accept: string | null;
    form: Record<string, string>;
  }>;
  /** While true, the endpoint answers 503, as GitHub does during an outage. */
  outage: boolean;
  /** How long the endpoint takes to answer, as a round trip to GitHub does. Default 0. */
  latencyMs: number;
}

/**
 * GitHub's token endpoint, refreshing user access tokens as its docs describe ("Refreshing user
 * access tokens"): POST client_id, client_secret, grant_type=refresh_token and refresh_token;
 * the answer is a new access token valid 8 hours and a new refresh token, and "once you use a
 * refresh token, that refresh token and the old user access token will no longer work".
 *
 * GitHub reports a refused request in a 200 body that carries `error`, `error_description` and
 * `error_uri`, never as a 4xx: Octokit's own OAuth client (`@octokit/oauth-methods`) checks for
 * `error` on every successful response for that reason, and Better Auth's GitHub sign-in does
 * too. A refresh token that is unknown, already used or expired is `bad_refresh_token`; wrong
 * client credentials are `incorrect_client_credentials`.
 */
export function createGithubOAuthStandIn(app = OAUTH_APP): GithubOAuthStandIn {
  let issued = 0;
  /** refresh token -> the access token issued with it. */
  const refreshTokens = new Map<string, string>();
  const liveAccessTokens = new Set<string>();

  const issue = () => {
    issued += 1;
    const accessToken = `ghu_access_${issued}`;
    const refreshToken = `ghr_refresh_${issued}`;
    refreshTokens.set(refreshToken, accessToken);
    liveAccessTokens.add(accessToken);
    return { accessToken, refreshToken };
  };

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  const refused = (error: string, description: string) =>
    json(200, {
      error,
      error_description: description,
      error_uri:
        "https://docs.github.com/apps/managing-oauth-apps/troubleshooting-oauth-app-access-token-request-errors",
    });

  const standIn: GithubOAuthStandIn = {
    requests: [],
    outage: false,
    latencyMs: 0,
    signIn: issue,
    accepts: (accessToken) => accessToken !== null && liveAccessTokens.has(accessToken),
    expire: (accessToken) => {
      liveAccessTokens.delete(accessToken);
    },
    fetch: async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (new URL(url).origin + new URL(url).pathname !== GITHUB_TOKEN_URL) {
        throw new Error(`unexpected request to ${url}: only GitHub's token endpoint is stood in`);
      }
      const method = (init?.method ?? "GET").toUpperCase();
      const accept = new Headers(init?.headers).get("accept");
      const body = init?.body;
      const form = Object.fromEntries(
        new URLSearchParams(
          typeof body === "string" || body instanceof URLSearchParams ? body : "",
        ),
      );
      standIn.requests.push({ url, method, accept, form });
      if (standIn.latencyMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, standIn.latencyMs));
      }

      if (standIn.outage) return new Response("Service Unavailable", { status: 503 });
      if (method !== "POST") return new Response("Not Found", { status: 404 });
      if (form.client_id !== app.clientId || form.client_secret !== app.clientSecret) {
        return refused(
          "incorrect_client_credentials",
          "The client_id and/or client_secret passed are incorrect.",
        );
      }
      const oldAccessToken =
        form.grant_type === "refresh_token" && form.refresh_token !== undefined
          ? refreshTokens.get(form.refresh_token)
          : undefined;
      if (oldAccessToken === undefined || form.refresh_token === undefined) {
        return refused("bad_refresh_token", "The refresh token passed is incorrect or expired.");
      }
      // Rotation: the refresh token and the access token issued with it stop working.
      refreshTokens.delete(form.refresh_token);
      liveAccessTokens.delete(oldAccessToken);
      const fresh = issue();
      return json(200, {
        access_token: fresh.accessToken,
        expires_in: ACCESS_TOKEN_SECONDS,
        refresh_token: fresh.refreshToken,
        refresh_token_expires_in: REFRESH_TOKEN_SECONDS,
        scope: "",
        token_type: "bearer",
      });
    },
  };
  return standIn;
}
