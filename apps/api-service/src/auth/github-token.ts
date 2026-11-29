import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { AuthConfig } from "../config.js";
import { account } from "../db/auth-schema.js";
import type { Db } from "../db/client.js";

/** GitHub's token endpoint, which also refreshes a user access token. */
const GITHUB_TOKEN_ENDPOINT = "https://github.com/login/oauth/access_token";

/**
 * A token this close to its expiry is refreshed before use: a lookup takes a few seconds, and a
 * token that expires in the middle of one fails it.
 */
const EXPIRY_MARGIN_MS = 60_000;

/** How long a refresh may take. The account row stays locked meanwhile. */
const REFRESH_TIMEOUT_MS = 10_000;

/**
 * GitHub's answer to a successful refresh ("Refreshing user access tokens"): `expires_in` is 8
 * hours and `refresh_token_expires_in` 6 months, both omitted for a token that never expires.
 */
const refreshed = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive().optional(),
  refresh_token: z.string().min(1).optional(),
  refresh_token_expires_in: z.number().positive().optional(),
});

/** GitHub's error codes are snake_case words; anything else is not echoed into a message. */
const GITHUB_ERROR_CODE = /^[a-z0-9_]{1,64}$/;

/**
 * The user's GitHub sign-in can no longer be used: its token expired and GitHub refused to
 * refresh it, or there was nothing to refresh it with. Only signing in again gives a new one.
 * Names no token.
 */
export class GithubSignInExpiredError extends Error {
  override readonly name = "GithubSignInExpiredError";
}

export interface GithubTokenDeps {
  db: Db;
  /** The OAuth login App's client id and secret, never the GitHub App's. */
  oauthApp: AuthConfig["github"];
  /**
   * Replaces the HTTP transport. Production leaves it unset; tests pass a fetch that answers
   * as GitHub's token endpoint does.
   */
  fetch?: typeof globalThis.fetch;
}

/**
 * The signed-in user's GitHub OAuth access token, which reads public GitHub data at 5,000 req/h
 * when no installation of the GitHub App can (readPublicly). Null when the user has no GitHub
 * account row (or no token in it), in which case callers fall back to unauthenticated requests.
 *
 * The login App issues tokens that expire after 8 hours, with a refresh token. A token that
 * has expired, or expires within the minute, is refreshed first through GitHub's documented
 * refresh, and the new access token, its expiry and the rotated refresh token are stored
 * before it is returned: GitHub invalidates the old refresh token on use. The row is locked
 * (`FOR UPDATE`) from the read to the write, so two requests that find the token expired
 * together refresh it once; the second waits and reads the new token. Better Auth's own
 * `getAccessToken` is not used: its refresh takes GitHub's refusal, which GitHub sends as a
 * 200 with an `error` field, for an answer with no token, stores that and returns the expired
 * token, and it does not serialise concurrent refreshes.
 *
 * GitHub can also refuse a token whose stored expiry is still ahead: it was revoked, or a copy of
 * the database refreshed the sign-in first, which ended the token stored here. A caller that met
 * that refusal names the token in `rejected`, and it is refreshed in the same way whatever its
 * expiry says, unless the row already holds another token, which a concurrent request renewed or
 * a new sign-in wrote: that one is returned as it is.
 *
 * Throws GithubSignInExpiredError when GitHub refuses the refresh (or the token has no refresh
 * token); the row is then left as it was. A GitHub outage (no answer, a 5xx or a 429) throws a
 * plain Error: the refresh token was not spent, and the next request tries again.
 *
 * Lives in the auth module: `account` is RLS-free and must not be queried from feature code.
 * Never logs a token, and no error it throws names one.
 */
export async function getGithubAccessToken(
  deps: GithubTokenDeps,
  userId: string,
  options: { rejected?: string } = {},
): Promise<string | null> {
  return deps.db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        id: account.id,
        accessToken: account.accessToken,
        accessTokenExpiresAt: account.accessTokenExpiresAt,
        refreshToken: account.refreshToken,
      })
      .from(account)
      .where(and(eq(account.userId, userId), eq(account.providerId, "github")))
      .orderBy(desc(account.updatedAt))
      .limit(1)
      .for("update");
    if (!row?.accessToken) return null;

    const refused = row.accessToken === options.rejected;
    const expiresAt = row.accessTokenExpiresAt;
    const fresh = expiresAt === null || expiresAt.getTime() - Date.now() > EXPIRY_MARGIN_MS;
    if (fresh && !refused) return row.accessToken;
    if (!row.refreshToken) {
      throw new GithubSignInExpiredError(
        "The GitHub sign-in can no longer be used and has no refresh token to renew it with.",
      );
    }

    const sentAt = Date.now();
    const tokens = await refreshAtGithub(deps, row.refreshToken);
    const after = (seconds: number | undefined) =>
      seconds === undefined ? null : new Date(sentAt + seconds * 1000);
    await tx
      .update(account)
      .set({
        accessToken: tokens.access_token,
        accessTokenExpiresAt: after(tokens.expires_in),
        // Omitted only for a token that never expires, which needs no refresh token.
        refreshToken: tokens.refresh_token ?? null,
        refreshTokenExpiresAt: after(tokens.refresh_token_expires_in),
      })
      .where(eq(account.id, row.id));
    return tokens.access_token;
  });
}

/**
 * GitHub's documented refresh: POST the login App's client id and secret, `grant_type
 * refresh_token` and the refresh token, as a form body (never in the URL), asking for JSON.
 * Redirects are refused, as Better Auth refuses them on its own token requests.
 */
async function refreshAtGithub(
  deps: GithubTokenDeps,
  refreshToken: string,
): Promise<z.infer<typeof refreshed>> {
  const send = deps.fetch ?? globalThis.fetch;
  let response: Response;
  try {
    response = await send(GITHUB_TOKEN_ENDPOINT, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        client_id: deps.oauthApp.clientId,
        client_secret: deps.oauthApp.clientSecret,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });
  } catch (error) {
    // Network failures and the timeout name the URL at most, never the body.
    throw new Error("GitHub's token endpoint could not be reached to refresh a sign-in.", {
      cause: error,
    });
  }
  if (response.status >= 500 || response.status === 429) {
    throw new Error(`GitHub's token endpoint answered ${response.status} to a sign-in refresh.`);
  }

  const body: unknown = await response.json().catch(() => null);
  const tokens = refreshed.safeParse(body);
  if (response.ok && tokens.success) return tokens.data;

  // GitHub refuses with a 200 that carries `error` (bad_refresh_token for a refresh token that
  // is unknown, spent or expired), or with a 4xx.
  const code = (body as { error?: unknown } | null)?.error;
  const reason =
    typeof code === "string" && GITHUB_ERROR_CODE.test(code) ? code : `HTTP ${response.status}`;
  throw new GithubSignInExpiredError(`GitHub refused to refresh the sign-in (${reason}).`);
}
