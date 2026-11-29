import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { organization } from "better-auth/plugins";
import type { Db } from "../db/client.js";
import { USER_FIELDS } from "./auth.js";
import type { SessionUser } from "./org-context.js";

export interface SessionReaderDeps {
  db: Db;
  /** BETTER_AUTH_SECRET: the API's, which signed the cookie. */
  secret: string;
  /** BETTER_AUTH_URL: the API's, which names the cookie. */
  baseUrl: string;
}

/**
 * The session a request's cookie names, read by a Better Auth instance with no
 * identity provider: the chat service checks the sessions the API's GitHub
 * sign-in created, and never holds the login App's client secret.
 *
 * Better Auth names its session cookie after the base URL
 * (`better-auth.session_token`, with `__Secure-` in front when BETTER_AUTH_URL is
 * https) and signs it: the value is the session's token and an HMAC-SHA256 of it
 * under BETTER_AUTH_SECRET. getSession checks that signature, then reads the
 * `session` row the token names (neither instance caches sessions in a cookie).
 * With the API's secret, base URL and database, this instance therefore reads
 * exactly the API's sessions: a cookie it cannot verify, or one whose session was
 * signed out or has expired, is no session.
 *
 * The instance is built when this is called, so importing the module has no side
 * effect. It serves no route: nothing mounts its handler.
 */
export function createSessionReader(
  deps: SessionReaderDeps,
): (headers: Headers) => Promise<SessionUser | null> {
  const auth = betterAuth({
    database: drizzleAdapter(deps.db, { provider: "pg" }),
    secret: deps.secret,
    baseURL: deps.baseUrl,
    // The same origin rules as src/auth/auth.ts, so the two instances are the
    // same Better Auth configuration but for the identity provider.
    trustedOrigins: [new URL(deps.baseUrl).origin],
    advanced: { disableOriginCheck: false },
    user: USER_FIELDS,
    plugins: [organization()],
  });
  return async (headers) => {
    const session = await auth.api.getSession({ headers });
    // Only the user's id leaves: orgContext needs nothing else.
    return session ? { user: { id: session.user.id } } : null;
  };
}
