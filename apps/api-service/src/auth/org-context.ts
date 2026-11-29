import type { MiddlewareHandler } from "hono";
import { createMiddleware } from "hono/factory";
import type { Db } from "../db/client.js";
import { isMember } from "./membership.js";

export interface SessionUser {
  user: { id: string };
}

/** The Hono variables orgContext attaches for the handlers behind it. */
export type OrgEnv = { Variables: { orgId: string; userId: string } };

export interface OrgContextDeps {
  db: Db;
  /**
   * Injected so tests need no real OAuth. The API passes its Better Auth
   * instance's getSession, the chat service createSessionReader's reader.
   */
  getSession: (headers: Headers) => Promise<SessionUser | null>;
}

/**
 * Resolves and verifies the org context for /api/orgs/:orgId routes, in the API
 * and in the chat service alike: one membership check for both, in the auth
 * module, the only code that reads Better Auth's tables.
 *
 * A non-member and a nonexistent organization both yield 403 — deliberately
 * indistinguishable, so the endpoint cannot be used to enumerate which
 * organizations exist.
 *
 * This only verifies the context; it does not open a transaction. Handlers call
 * withOrgContext(db, c.get("orgId"), …) per operation, because a transaction
 * must not span an entire request.
 */
export function orgContext(deps: OrgContextDeps): MiddlewareHandler<OrgEnv> {
  return createMiddleware<OrgEnv>(async (c, next) => {
    const session = await deps.getSession(c.req.raw.headers);
    if (!session) return c.json({ error: "unauthenticated" }, 401);

    const orgId = c.req.param("orgId");
    if (!orgId) return c.json({ error: "missing orgId" }, 400);

    // Shared with the GitHub setup callback, which GitHub redirects to outside
    // /api/orgs/:orgId/* and so cannot reach this middleware.
    if (!(await isMember(deps.db, session.user.id, orgId))) {
      return c.json({ error: "forbidden" }, 403);
    }

    c.set("orgId", orgId);
    c.set("userId", session.user.id);
    await next();
  });
}
