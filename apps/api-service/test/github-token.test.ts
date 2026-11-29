import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  GithubSignInExpiredError,
  getGithubAccessToken,
  type GithubTokenDeps,
} from "../src/auth/github-token.js";
import { account } from "../src/db/auth-schema.js";
import type { Db } from "../src/db/client.js";
import {
  ACCESS_TOKEN_SECONDS,
  GITHUB_TOKEN_URL,
  OAUTH_APP,
  REFRESH_TOKEN_SECONDS,
  createGithubOAuthStandIn,
  type GithubOAuthStandIn,
} from "./helpers/github-oauth.js";
import { resetTestDb, seedGithubAccount, seedUser, setupTestDb } from "./helpers/test-db.js";

const USER = "user_github_token";
const HOUR = 3_600_000;

let db: Db;
let close: () => Promise<void>;
let github: GithubOAuthStandIn;

function deps(): GithubTokenDeps {
  return { db, oauthApp: OAUTH_APP, fetch: github.fetch };
}

async function storedAccount() {
  const [row] = await db
    .select({
      accessToken: account.accessToken,
      accessTokenExpiresAt: account.accessTokenExpiresAt,
      refreshToken: account.refreshToken,
      refreshTokenExpiresAt: account.refreshTokenExpiresAt,
      scope: account.scope,
    })
    .from(account)
    .where(eq(account.userId, USER));
  return row;
}

/** Seeds USER's GitHub account with a token pair the stand-in issued, expiring at `expiresAt`. */
async function signedIn(expiresAt: Date | null) {
  const tokens = github.signIn();
  await seedGithubAccount(USER, {
    accessToken: tokens.accessToken,
    accessTokenExpiresAt: expiresAt,
    refreshToken: tokens.refreshToken,
  });
  return tokens;
}

/** Every secret the tests hand out or configure: none may reach an error, a log or a body. */
function secrets(): string[] {
  return [
    OAUTH_APP.clientSecret,
    ...github.requests.flatMap((request) => [
      request.form.refresh_token ?? "",
      request.form.client_secret ?? "",
    ]),
  ].filter((secret) => secret !== "");
}

beforeAll(() => {
  ({ db, close } = setupTestDb());
});

beforeEach(async () => {
  await resetTestDb();
  await seedUser(USER);
  github = createGithubOAuthStandIn();
});

afterAll(async () => {
  await close();
});

describe("getGithubAccessToken", () => {
  it("returns null when the user has no GitHub account", async () => {
    expect(await getGithubAccessToken(deps(), USER)).toBeNull();
    expect(github.requests).toEqual([]);
  });

  it.each([
    ["a token valid for hours", new Date(Date.now() + 2 * HOUR)],
    ["a token that never expires (no expiry stored)", null],
  ])("uses %s as is, without asking GitHub", async (_case, expiresAt) => {
    const { accessToken } = await signedIn(expiresAt);

    expect(await getGithubAccessToken(deps(), USER)).toBe(accessToken);
    expect(github.requests).toEqual([]);
  });

  it("refreshes an expired token, and stores the new token, its expiry and the rotated refresh token", async () => {
    const before = await signedIn(new Date(Date.now() - HOUR));
    github.expire(before.accessToken);
    const startedAt = Date.now();

    const token = await getGithubAccessToken(deps(), USER);

    expect(token).not.toBe(before.accessToken);
    expect(github.accepts(token)).toBe(true);
    // GitHub's documented refresh: the login App's credentials in a form body, never the URL.
    expect(github.requests).toEqual([
      {
        url: GITHUB_TOKEN_URL,
        method: "POST",
        accept: "application/json",
        form: {
          client_id: OAUTH_APP.clientId,
          client_secret: OAUTH_APP.clientSecret,
          grant_type: "refresh_token",
          refresh_token: before.refreshToken,
        },
      },
    ]);
    const stored = await storedAccount();
    expect(stored?.accessToken).toBe(token);
    // The old refresh token no longer works: storing anything but the rotated one would lose
    // the sign-in at the next refresh.
    expect(stored?.refreshToken).toMatch(/^ghr_/);
    expect(stored?.refreshToken).not.toBe(before.refreshToken);
    const expiresAt = stored?.accessTokenExpiresAt?.getTime() ?? 0;
    expect(expiresAt).toBeGreaterThanOrEqual(startedAt + ACCESS_TOKEN_SECONDS * 1000 - 1000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + ACCESS_TOKEN_SECONDS * 1000);
    const refreshExpiresAt = stored?.refreshTokenExpiresAt?.getTime() ?? 0;
    expect(refreshExpiresAt).toBeGreaterThanOrEqual(
      startedAt + REFRESH_TOKEN_SECONDS * 1000 - 1000,
    );
    // Sign-in's own record of what was granted is not GitHub's refresh answer to rewrite.
    expect(stored?.scope).toBe("read:user,user:email");

    // The next request uses the stored token as is.
    expect(await getGithubAccessToken(deps(), USER)).toBe(token);
    expect(github.requests).toHaveLength(1);
  });

  it("refreshes a token that expires within the minute, before a request can outlive it", async () => {
    const before = await signedIn(new Date(Date.now() + 20_000));

    const token = await getGithubAccessToken(deps(), USER);

    expect(token).not.toBe(before.accessToken);
    expect(github.requests).toHaveLength(1);
  });

  it("refreshes once when two requests find the token expired together", async () => {
    // Each refresh rotates the refresh token, so a second refresh with the same one would be
    // refused and sign the user out for nothing. GitHub takes a while to answer, long enough
    // for the second request to read the row while the first refresh is in flight.
    await signedIn(new Date(Date.now() - HOUR));
    github.latencyMs = 500;

    const tokens = await Promise.all([
      getGithubAccessToken(deps(), USER),
      getGithubAccessToken(deps(), USER),
    ]);

    expect(github.requests).toHaveLength(1);
    expect(tokens[0]).toBe(tokens[1]);
    expect(github.accepts(tokens[0] ?? null)).toBe(true);
  });

  it("throws GithubSignInExpiredError when GitHub refuses the refresh, and keeps the row", async () => {
    await seedGithubAccount(USER, {
      accessToken: "gho_expired",
      accessTokenExpiresAt: new Date(Date.now() - HOUR),
      // Unknown to GitHub: already used, or past its six months.
      refreshToken: "ghr_spent",
    });
    const before = await storedAccount();

    const failure = await getGithubAccessToken(deps(), USER).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(GithubSignInExpiredError);
    expect(String(failure)).toContain("bad_refresh_token");
    for (const secret of [...secrets(), "gho_expired"]) {
      expect(String(failure)).not.toContain(secret);
      expect(JSON.stringify(failure)).not.toContain(secret);
    }
    expect(await storedAccount()).toEqual(before);
  });

  it("throws GithubSignInExpiredError for an expired token with no refresh token, without asking GitHub", async () => {
    await seedGithubAccount(USER, {
      accessToken: "gho_expired",
      accessTokenExpiresAt: new Date(Date.now() - HOUR),
      refreshToken: null,
    });

    await expect(getGithubAccessToken(deps(), USER)).rejects.toBeInstanceOf(
      GithubSignInExpiredError,
    );
    expect(github.requests).toEqual([]);
  });

  // GitHub can refuse a token whose stored expiry is still hours away: a copy of the database
  // spent its refresh token, or GitHub revoked it. The caller names the token GitHub refused.
  it("renews a token GitHub refused although it has not expired, and stores the rotated pair", async () => {
    const before = await signedIn(new Date(Date.now() + 2 * HOUR));
    github.expire(before.accessToken);

    const token = await getGithubAccessToken(deps(), USER, { rejected: before.accessToken });

    expect(github.requests).toHaveLength(1);
    expect(github.requests[0]?.form.refresh_token).toBe(before.refreshToken);
    expect(token).not.toBe(before.accessToken);
    expect(github.accepts(token)).toBe(true);
    const stored = await storedAccount();
    expect(stored?.accessToken).toBe(token);
    expect(stored?.refreshToken).not.toBe(before.refreshToken);
    expect(stored?.refreshToken).toMatch(/^ghr_/);
  });

  it("returns the stored token without asking GitHub when another request already renewed the refused one", async () => {
    const current = await signedIn(new Date(Date.now() + 2 * HOUR));

    const token = await getGithubAccessToken(deps(), USER, { rejected: "ghu_renewed_away" });

    expect(token).toBe(current.accessToken);
    expect(github.requests).toEqual([]);
  });

  it("renews a refused token once when two requests were refused together", async () => {
    const before = await signedIn(new Date(Date.now() + 2 * HOUR));
    github.expire(before.accessToken);
    github.latencyMs = 500;

    const tokens = await Promise.all([
      getGithubAccessToken(deps(), USER, { rejected: before.accessToken }),
      getGithubAccessToken(deps(), USER, { rejected: before.accessToken }),
    ]);

    expect(github.requests).toHaveLength(1);
    expect(tokens[0]).toBe(tokens[1]);
    expect(github.accepts(tokens[0] ?? null)).toBe(true);
  });

  it("throws GithubSignInExpiredError when GitHub will not renew a refused token, and keeps the row", async () => {
    await seedGithubAccount(USER, {
      accessToken: "gho_refused",
      accessTokenExpiresAt: new Date(Date.now() + 2 * HOUR),
      refreshToken: "ghr_spent_by_a_copy",
    });
    const before = await storedAccount();

    const failure = await getGithubAccessToken(deps(), USER, { rejected: "gho_refused" }).catch(
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(GithubSignInExpiredError);
    expect(github.requests).toHaveLength(1);
    for (const secret of [...secrets(), "gho_refused"]) {
      expect(String(failure)).not.toContain(secret);
      expect(JSON.stringify(failure)).not.toContain(secret);
    }
    expect(await storedAccount()).toEqual(before);
  });

  it("throws GithubSignInExpiredError for a refused token with no refresh token, without asking GitHub", async () => {
    await seedGithubAccount(USER, {
      accessToken: "gho_never_expires",
      accessTokenExpiresAt: null,
      refreshToken: null,
    });

    await expect(
      getGithubAccessToken(deps(), USER, { rejected: "gho_never_expires" }),
    ).rejects.toBeInstanceOf(GithubSignInExpiredError);
    expect(github.requests).toEqual([]);
  });

  it("treats GitHub's outage during a refresh as an error to retry, not as a lost sign-in", async () => {
    const before = await signedIn(new Date(Date.now() - HOUR));
    github.outage = true;
    const stored = await storedAccount();

    const failure = await getGithubAccessToken(deps(), USER).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(GithubSignInExpiredError);
    expect(String(failure)).toContain("503");
    for (const secret of [...secrets(), before.accessToken]) {
      expect(String(failure)).not.toContain(secret);
    }
    // The refresh token was not spent: the next request refreshes with it.
    expect(await storedAccount()).toEqual(stored);
    github.outage = false;
    expect(github.accepts(await getGithubAccessToken(deps(), USER))).toBe(true);
  });
});
