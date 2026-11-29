import {
  type AccountView,
  confirmation,
  confirmsName,
  type InvitationForYou,
  type InvitationOutcome,
  type InvitationReview,
} from "@clavis/shared";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import {
  acceptInvitation,
  declineInvitation,
  ensureAccountOrganization,
  reviewInvitation,
  type InvitationForAccount,
  type InvitationOutcome as StoredOutcome,
} from "../auth/invitations.js";
import type { SessionUser } from "../auth/org-context.js";
import type { Db } from "../db/client.js";
import type { GenerationStopper } from "../temporal/client.js";
import {
  bodyOf,
  inventoryView,
  refuse,
  stopGenerations,
  sweepGenerations,
} from "./organizations.js";

/** What the account routes need beyond the database. */
export interface AccountRouteDeps {
  db: Db;
  getSession: (headers: Headers) => Promise<SessionUser | null>;
  /** Stops the running Generations of an Organization that accepting deletes. */
  stopper: GenerationStopper | null;
}

/** The Hono variables of the account routes: the signed-in account, no Organization. */
type AccountEnv = { Variables: { userId: string } };

function invitationView(invitation: InvitationForAccount): InvitationForYou {
  return {
    id: invitation.id,
    organizationName: invitation.organizationName,
    role: invitation.role,
    inviterName: invitation.inviterName,
    expiresAt: invitation.expiresAt.toISOString(),
  };
}

function outcomeView(outcome: StoredOutcome): InvitationOutcome {
  if (outcome.kind === "join") return { kind: "join" };
  const organization = { id: outcome.organization.id, name: outcome.organization.name };
  if (outcome.kind === "delete") {
    return { kind: "delete", organization, inventory: inventoryView(outcome.inventory) };
  }
  return { kind: outcome.kind, organization };
}

/**
 * The signed-in account's routes, outside any Organization (no orgContext: the account may
 * have none yet): its Organization, which the first read creates when no invitation waits
 * (every account has one), and the invitations open to its GitHub account, which it
 * reviews, accepts or declines. Mounted under /api/account, behind the API's CSRF check.
 */
export function accountRoutes(deps: AccountRouteDeps): Hono<AccountEnv> {
  const { db } = deps;
  const app = new Hono<AccountEnv>();

  app.use(
    "*",
    createMiddleware<AccountEnv>(async (c, next) => {
      const session = await deps.getSession(c.req.raw.headers);
      if (!session) return c.json({ error: "unauthenticated" }, 401);
      c.set("userId", session.user.id);
      await next();
    }),
  );

  // Not safe in the HTTP sense for an account with no Organization and no invitation waiting:
  // it creates the account's Organization, as its first sign-in must. A repeat finds it.
  app.get("/", async (c) => {
    const userId = c.get("userId");
    const { organization, invitations } = await ensureAccountOrganization(db, userId);
    const view: AccountView = { organization, invitations: invitations.map(invitationView) };
    return c.json(view);
  });

  app.get("/invitations/:invitationId", async (c) => {
    const review = await reviewInvitation(db, c.get("userId"), c.req.param("invitationId"));
    if (!review) return refuse(c, "no_invitation");
    const view: InvitationReview = {
      invitation: invitationView(review.invitation),
      outcome: outcomeView(review.outcome),
    };
    return c.json(view);
  });

  // Accepting may delete the account's own Organization: then its name must be typed, and its
  // running Generations are stopped first, as deleting it from Settings does. The name is
  // checked here as a first refusal. acceptInvitation decides again under its locks and deletes
  // only the Organization stopped here; any other it refuses as outcome_changed.
  app.post("/invitations/:invitationId/accept", async (c) => {
    const userId = c.get("userId");
    const invitationId = c.req.param("invitationId");
    const body = await bodyOf(c, confirmation);
    if (!body) return refuse(c, "invalid_body");
    const review = await reviewInvitation(db, userId, invitationId);
    if (!review) return refuse(c, "no_invitation");
    // What the route stopped: the Organization it saw deleted, and its repositories.
    let stopped: { orgId: string; repoIds: string[] } | null = null;
    if (review.outcome.kind === "delete") {
      const doomed = review.outcome.organization;
      if (!confirmsName(body.confirm, doomed.name)) return refuse(c, "confirmation_required");
      const repoIds = await stopGenerations(deps, doomed.id);
      if (!repoIds) return refuse(c, "generations_not_stopped");
      stopped = { orgId: doomed.id, repoIds };
    }
    // The name and the stopped Organization go to acceptInvitation only when the route stopped
    // one: it deletes no other.
    const result = await acceptInvitation(db, {
      userId,
      invitationId,
      confirm: stopped ? body.confirm : undefined,
      deleting: stopped?.orgId,
    });
    if (!result.ok) {
      return refuse(c, result.reason === "not_found" ? "no_invitation" : result.reason);
    }
    if (stopped && result.deleted === stopped.orgId) {
      await sweepGenerations(deps, stopped.orgId, stopped.repoIds);
    }
    return c.json({ organization: result.organization });
  });

  app.post("/invitations/:invitationId/decline", async (c) => {
    const result = await declineInvitation(db, {
      userId: c.get("userId"),
      invitationId: c.req.param("invitationId"),
    });
    if (!result.declined) return refuse(c, "no_invitation");
    return c.json({ organization: result.organization });
  });

  return app;
}
