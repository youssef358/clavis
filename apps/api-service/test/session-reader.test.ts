import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../src/auth/auth.js";
import { createSessionReader } from "../src/auth/session-reader.js";
import { account } from "../src/db/auth-schema.js";
import type { Db } from "../src/db/client.js";
import { OAUTH_APP } from "./helpers/github-oauth.js";
import { OCTOCAT, signInWithGithub } from "./helpers/github-sign-in.js";
import { resetTestDb, setupTestDb } from "./helpers/test-db.js";

const SECRET = "session-reader-test-secret-of-at-least-32-characters";
const PUBLIC_ORIGIN = "http://localhost:3000";

let db: Db;
let close: () => Promise<void>;

/** The API's instance: GitHub sign-in included. */
function apiAuth(baseUrl = PUBLIC_ORIGIN, secret = SECRET) {
  return createAuth({ db, auth: { secret, baseUrl, github: OAUTH_APP } });
}

/** The user Better Auth created for OCTOCAT's GitHub account. */
async function octocatUserId(): Promise<string> {
  const [row] = await db
    .select({ userId: account.userId })
    .from(account)
    .where(and(eq(account.providerId, "github"), eq(account.accountId, String(OCTOCAT.id))));
  if (!row) throw new Error("no GitHub account was stored");
  return row.userId;
}

beforeAll(() => {
  // Better Auth writes real rows (the user, the account, the session, the
  // sign-in's state), so this must hit the test database.
  ({ db, close } = setupTestDb());
});

beforeEach(async () => {
  await resetTestDb();
});

afterAll(async () => {
  await close();
});

describe("createSessionReader", () => {
  it.each([PUBLIC_ORIGIN, "https://clavis.example"])(
    "reads the session the API's GitHub sign-in created, as the same user (%s)",
    async (baseUrl) => {
      const auth = apiAuth(baseUrl);
      const cookie = await signInWithGithub(auth, baseUrl);
      const headers = new Headers({ cookie });

      const read = await createSessionReader({ db, secret: SECRET, baseUrl })(headers);

      const userId = await octocatUserId();
      expect(read).toEqual({ user: { id: userId } });
      expect((await auth.api.getSession({ headers }))?.user.id).toBe(userId);
    },
  );

  it("names the cookie after the base URL: an https reader never reads an http cookie", async () => {
    // Better Auth puts __Secure- in front of its cookies' names when the base URL
    // is https, so the API and the chat service must share BETTER_AUTH_URL.
    const cookie = await signInWithGithub(apiAuth(), PUBLIC_ORIGIN);
    expect(cookie).toMatch(/^better-auth\.session_token=/);
    const reader = createSessionReader({ db, secret: SECRET, baseUrl: "https://clavis.example" });
    expect(await reader(new Headers({ cookie }))).toBeNull();
  });

  it("is no session without a cookie", async () => {
    const reader = createSessionReader({ db, secret: SECRET, baseUrl: PUBLIC_ORIGIN });
    expect(await reader(new Headers())).toBeNull();
    expect(await reader(new Headers({ cookie: "theme=dark" }))).toBeNull();
  });

  it("refuses a cookie whose token was changed, or whose signature was dropped", async () => {
    const cookie = await signInWithGithub(apiAuth(), PUBLIC_ORIGIN);
    const [name, value] = cookie.split("=") as [string, string];
    const signed = decodeURIComponent(value);
    const dot = signed.lastIndexOf(".");
    const token = signed.slice(0, dot);
    const signature = signed.slice(dot + 1);
    const otherToken = (token.startsWith("a") ? "b" : "a") + token.slice(1);
    const reader = createSessionReader({ db, secret: SECRET, baseUrl: PUBLIC_ORIGIN });

    const tampered = `${name}=${encodeURIComponent(`${otherToken}.${signature}`)}`;
    expect(await reader(new Headers({ cookie: tampered }))).toBeNull();
    expect(await reader(new Headers({ cookie: `${name}=${token}` }))).toBeNull();
    // The cookie as signed still reads: only the changes were refused.
    expect(await reader(new Headers({ cookie }))).not.toBeNull();
  });

  it("refuses a cookie when it was built with another secret", async () => {
    const cookie = await signInWithGithub(apiAuth(), PUBLIC_ORIGIN);
    const reader = createSessionReader({
      db,
      secret: "another-secret-of-at-least-32-characters-long",
      baseUrl: PUBLIC_ORIGIN,
    });
    expect(await reader(new Headers({ cookie }))).toBeNull();
  });

  it("reads the database, not only the signature: a signed-out session is no session", async () => {
    const auth = apiAuth();
    const cookie = await signInWithGithub(auth, PUBLIC_ORIGIN);
    const reader = createSessionReader({ db, secret: SECRET, baseUrl: PUBLIC_ORIGIN });
    expect(await reader(new Headers({ cookie }))).not.toBeNull();

    const signedOut = await auth.handler(
      new Request(`${PUBLIC_ORIGIN}/api/auth/sign-out`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie, origin: PUBLIC_ORIGIN },
        body: "{}",
      }),
    );
    expect(signedOut.status).toBe(200);

    expect(await reader(new Headers({ cookie }))).toBeNull();
  });
});
