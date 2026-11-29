import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { organization } from "better-auth/plugins";
import type { AuthConfig } from "../config.js";
import type { Db } from "../db/client.js";

export interface CreateAuthDeps {
  db: Db;
  auth: AuthConfig;
}

/**
 * The one organization endpoint Better Auth still serves: the web-app's session keep-alive
 * calls it to have the session cookie issued again (components/dashboard/session-keep-alive).
 */
export const KEPT_ORGANIZATION_PATHS = ["/organization/set-active"] as const;

/**
 * The Better Auth endpoints this app turns off: every organization endpoint but those kept,
 * because api-service's own routes create, join, leave and delete Organizations under this app's
 * rules (one per account, admins and members, invitations by GitHub account), which Better
 * Auth's do not know; and /update-user, so the user's fields change only at sign-in, from
 * GitHub, the GitHub username among them. Read from the plugin instance the app mounts, so an
 * endpoint a later Better Auth adds, or one an option given to the plugin adds (teams...), is
 * off too. Server-only endpoints have no path and are skipped.
 */
export function disabledAuthPaths(plugin: {
  endpoints: Record<string, { path?: string }>;
}): string[] {
  const kept: readonly string[] = KEPT_ORGANIZATION_PATHS;
  const organizationPaths = Object.values(plugin.endpoints).flatMap((endpoint) =>
    typeof endpoint.path === "string" && !kept.includes(endpoint.path) ? [endpoint.path] : [],
  );
  return ["/update-user", ...organizationPaths];
}

/**
 * The fields this app adds to Better Auth's user: the GitHub username, which names a new
 * Organization and shows in its member list. Shared with the chat service's session reader, so
 * both instances read one schema.
 */
export const USER_FIELDS = {
  additionalFields: { githubLogin: { type: "string", required: false } },
} as const;

/**
 * Better Auth owns identity (users, sessions, GitHub accounts) and
 * Organizations (organization, member, invitation). Its tables are NOT under
 * RLS, so feature code never touches them; only src/auth does. Authorization
 * for org-scoped routes is enforced by the orgContext middleware, not by the
 * database.
 */
export function createAuth({ db, auth }: CreateAuthDeps) {
  const organizationPlugin = organization();
  return betterAuth({
    database: drizzleAdapter(db, { provider: "pg" }),
    secret: auth.secret,
    baseURL: auth.baseUrl,
    // Better Auth checks the Origin of every write that carries a cookie (and
    // of every callback URL) against this list. It would add baseURL's origin
    // by itself; it is spelled out because it is the security boundary of
    // /api/auth/*, which the API's own CSRF check does not wrap. That origin is
    // the public one, the web-app's, never this process's port behind the
    // web-app's rewrite.
    trustedOrigins: [new URL(auth.baseUrl).origin],
    // Better Auth skips that check whenever NODE_ENV is "test". Pinned on, so
    // no environment variable can turn it off and the tests see what runs.
    advanced: { disableOriginCheck: false },
    // GitHub is the only identity provider: every user of this product already
    // has a GitHub account, and the GitHub App install flow assumes one.
    socialProviders: {
      github: {
        clientId: auth.github.clientId,
        clientSecret: auth.github.clientSecret,
        // The username, from GitHub's profile, at every sign-in: GitHub's name, avatar and email
        // are written again then too, so a renamed account shows its new username.
        mapProfileToUser: (profile) => ({ githubLogin: profile.login }),
        overrideUserInfoOnSignIn: true,
      },
    },
    user: USER_FIELDS,
    disabledPaths: disabledAuthPaths(organizationPlugin),
    plugins: [organizationPlugin],
  });
}

export type Auth = ReturnType<typeof createAuth>;

// The instance the schema generator evaluates lives in auth.cli.ts, so that
// importing this module has no side effects.
