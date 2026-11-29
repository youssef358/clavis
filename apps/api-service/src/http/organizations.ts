import {
  type AccountOrganization,
  confirmation,
  confirmsName,
  invitationInput,
  type MemberList,
  memberRoleInput,
  organizationInput,
  type OrgInventory,
  type PendingInvitation,
} from "@clavis/shared";
import type { Context, Hono } from "hono";
import { RequestError } from "octokit";
import type { z } from "zod";
import {
  cancelInvitation,
  inviteToOrganization,
  listOrgInvitations,
  type PendingInvitation as StoredInvitation,
} from "../auth/invitations.js";
import { canManageOrg, getMemberRole } from "../auth/membership.js";
import type { OrgEnv } from "../auth/org-context.js";
import {
  deleteOrganization,
  listWorkspaceRepoIds,
  readOrgInventory,
  type OrgInventory as StoredInventory,
} from "../auth/org-deletion.js";
import {
  changeMemberRole,
  getAccountOrganization,
  leaveOrganization,
  listMembers,
  removeMember,
  renameOrganization,
} from "../auth/organizations.js";
import type { Db } from "../db/client.js";
import type { GithubClient, GithubUser } from "../github/client.js";
import { listInstallations } from "../github/installations.js";
import { readPublicly, type PublicReadAccess } from "../github/public-reads.js";
import { redactForLog } from "../llm/redact.js";
import type { GenerationStopper } from "../temporal/client.js";

/** What the Organization routes need beyond the database. */
export interface OrganizationRouteDeps {
  db: Db;
  /**
   * GitHub, to resolve an invited username to its account (public metadata, read with what
   * `publicReads` gives for the admin). Without it, inviting answers 503.
   */
  github: { client: GithubClient; publicReads: (userId: string) => PublicReadAccess } | null;
  /** Stops the Generations of the Workspace's repositories before the Organization is deleted. */
  stopper: GenerationStopper | null;
}

/** Each refusal's status and what the user is told. */
export const ORGANIZATION_REFUSAL = {
  invalid_body: { status: 400, message: "The request's body is not one this route takes." },
  forbidden_role: { status: 403, message: "Only an admin of this Organization can do this." },
  not_member: { status: 404, message: "This Organization has no such member." },
  no_invitation: { status: 404, message: "There is no such invitation." },
  unknown_github_user: { status: 404, message: "GitHub has no account by that username." },
  not_a_person: {
    status: 422,
    message: "That username is not a person's GitHub account. Invite a person's account.",
  },
  already_member: { status: 409, message: "That GitHub account is already a member here." },
  last_admin: {
    status: 409,
    message: "An Organization always keeps an admin: make another member an admin first.",
  },
  only_member: {
    status: 409,
    message: "You are this Organization's only member: delete it instead of leaving.",
  },
  self: { status: 409, message: "Leave the Organization rather than remove yourself." },
  outcome_changed: {
    status: 409,
    message: "What accepting this invitation does has changed. Review it again.",
  },
  confirmation_required: {
    status: 422,
    message: "Type the Organization's name to confirm that it is deleted.",
  },
  github_unavailable: {
    status: 503,
    message: "Clavis cannot look GitHub accounts up on this server.",
  },
  github_busy: {
    status: 503,
    message: "GitHub is not answering right now. Try again in a few minutes.",
  },
  generations_not_stopped: {
    status: 503,
    message:
      "Clavis could not stop this Organization's wiki generations, so nothing was deleted. " +
      "Some may have been stopped. Try again in a moment.",
  },
} as const;

export type OrganizationRefusal = keyof typeof ORGANIZATION_REFUSAL;

/** The refusal's JSON response: its code and the sentence for the user. */
export function refuse(c: Context, code: OrganizationRefusal) {
  const { status, message } = ORGANIZATION_REFUSAL[code];
  return c.json({ error: code, message }, status);
}

/** The request's JSON body as `schema` reads it, or null when it is missing or does not parse. */
export async function bodyOf<T extends z.ZodType>(
  c: Context,
  schema: T,
): Promise<z.infer<T> | null> {
  const parsed = schema.safeParse(await c.req.json().catch(() => null));
  return parsed.success ? parsed.data : null;
}

/** The inventory as it crosses the wire: field by field, so nothing else ever leaves. */
export function inventoryView(inventory: StoredInventory): OrgInventory {
  return {
    members: inventory.members,
    repositories: inventory.repositories,
    privateWikis: inventory.privateWikis,
    chats: inventory.chats,
    llmConfiguration: inventory.llmConfiguration,
    githubAccounts: [...inventory.githubAccounts],
    generationRuns: inventory.generationRuns,
    notifications: inventory.notifications,
    pendingInvitations: inventory.pendingInvitations,
  };
}

function invitationView(invitation: StoredInvitation): PendingInvitation {
  return {
    id: invitation.id,
    githubLogin: invitation.githubLogin,
    role: invitation.role,
    inviterName: invitation.inviterName,
    createdAt: invitation.createdAt.toISOString(),
    expiresAt: invitation.expiresAt.toISOString(),
  };
}

/**
 * Stops every Generation the Organization may have, before it is deleted: those of each
 * repository in its Workspace, not only the ones with a run row, since a Generation has none
 * from its start until preflight records it (and for hours while it waits for a revision
 * another Organization holds). Answers the repositories it stopped, or null when it could not
 * (no Temporal, or Temporal failed): some may then have been stopped. With an empty Workspace
 * nothing needs stopping, and no Temporal either.
 */
export async function stopGenerations(
  deps: Pick<OrganizationRouteDeps, "db" | "stopper">,
  orgId: string,
): Promise<string[] | null> {
  const repoIds = await listWorkspaceRepoIds(deps.db, orgId);
  if (repoIds.length === 0) return repoIds;
  if (!deps.stopper) return null;
  try {
    await deps.stopper.stop(orgId, repoIds);
    return repoIds;
  } catch (error) {
    console.error(`Could not stop the Generations of ${orgId}`, redactForLog(error));
    return null;
  }
}

/**
 * Stops again the Generations of the repositories stopGenerations read, for those started
 * between that stop and the deletion: a Refresh, or an Add of a repository already in the
 * Workspace. A repository newly added in between is not in the list; its Generation fails on
 * the deleted Organization's foreign key. Best effort: a failure is logged and changes no answer.
 */
export async function sweepGenerations(
  deps: Pick<OrganizationRouteDeps, "stopper">,
  orgId: string,
  repoIds: readonly string[],
): Promise<void> {
  if (repoIds.length === 0 || !deps.stopper) return;
  try {
    await deps.stopper.stop(orgId, repoIds);
  } catch (error) {
    console.error(`Could not sweep the Generations of the deleted ${orgId}`, redactForLog(error));
  }
}

/** Whether GitHub is rate limiting or failing, or cannot be reached: a retry later may work. */
function githubIsBusy(error: unknown): boolean {
  return (
    error instanceof RequestError &&
    (error.status === 403 || error.status === 429 || error.status >= 500)
  );
}

/**
 * An Organization's own routes, behind orgContext and CSRF: its members and pending
 * invitations, roles, removal, leaving, its name, and its deletion. Every change is an admin's
 * but leaving. A role change, a removal, a rename and a cancelled invitation are checked only
 * by the auth module, inside the change's transaction, where the last-admin rule is decided;
 * the routes that read the role first (the lists, inviting, deleting) do so to spare GitHub and
 * Temporal a call, and the deletion checks it again under the Organization's lock.
 */
export function mountOrganizationRoutes(app: Hono<OrgEnv>, deps: OrganizationRouteDeps): void {
  const { db } = deps;
  const isAdmin = async (c: Context<OrgEnv>) =>
    canManageOrg(await getMemberRole(db, c.get("userId"), c.get("orgId")));
  /** The reader's Organization after a change: what the web-app shows next. */
  const movedTo = (organization: AccountOrganization | null) => ({ organization });

  app.get("/api/orgs/:orgId/members", async (c) => {
    const orgId = c.get("orgId");
    const userId = c.get("userId");
    const [members, admin] = await Promise.all([listMembers(db, orgId), isAdmin(c)]);
    const invitations = admin ? await listOrgInvitations(db, orgId) : null;
    const view: MemberList = {
      members: members.map((row) => ({
        userId: row.userId,
        name: row.name,
        githubLogin: row.githubLogin,
        role: row.role,
        joinedAt: row.joinedAt.toISOString(),
        you: row.userId === userId,
      })),
      invitations: invitations?.map(invitationView) ?? null,
      canManage: admin,
    };
    return c.json(view);
  });

  app.patch("/api/orgs/:orgId/members/:userId", async (c) => {
    const body = await bodyOf(c, memberRoleInput);
    if (!body) return refuse(c, "invalid_body");
    const result = await changeMemberRole(db, {
      orgId: c.get("orgId"),
      by: c.get("userId"),
      userId: c.req.param("userId"),
      role: body.role,
    });
    return result.ok ? c.body(null, 204) : refuse(c, result.reason);
  });

  app.delete("/api/orgs/:orgId/members/:userId", async (c) => {
    const result = await removeMember(db, {
      orgId: c.get("orgId"),
      by: c.get("userId"),
      userId: c.req.param("userId"),
    });
    return result.ok ? c.body(null, 204) : refuse(c, result.reason);
  });

  app.post("/api/orgs/:orgId/leave", async (c) => {
    const result = await leaveOrganization(db, { orgId: c.get("orgId"), userId: c.get("userId") });
    return result.ok ? c.json(movedTo(result.organization)) : refuse(c, result.reason);
  });

  app.patch("/api/orgs/:orgId", async (c) => {
    const body = await bodyOf(c, organizationInput);
    if (!body) return refuse(c, "invalid_body");
    const result = await renameOrganization(db, {
      orgId: c.get("orgId"),
      by: c.get("userId"),
      name: body.name,
    });
    if (!result.ok) return refuse(c, result.reason);
    return c.json(movedTo(await getAccountOrganization(db, c.get("userId"))));
  });

  app.get("/api/orgs/:orgId/deletion", async (c) => {
    if (!(await isAdmin(c))) return refuse(c, "forbidden_role");
    return c.json(inventoryView(await readOrgInventory(db, c.get("orgId"))));
  });

  // Deleting asks for the Organization's name as typed, stops its Generations (a write of
  // theirs after the clear is refused by the foreign key, and retried for a long while), then
  // deletes it and moves every member to a new one, and stops once more whatever started in
  // between.
  app.delete("/api/orgs/:orgId", async (c) => {
    const orgId = c.get("orgId");
    const userId = c.get("userId");
    const current = await getAccountOrganization(db, userId);
    if (current?.id !== orgId || !canManageOrg(current.role)) return refuse(c, "forbidden_role");
    const body = await bodyOf(c, confirmation);
    if (!body) return refuse(c, "invalid_body");
    if (!confirmsName(body.confirm, current.name)) return refuse(c, "confirmation_required");
    const repoIds = await stopGenerations(deps, orgId);
    if (!repoIds) return refuse(c, "generations_not_stopped");
    const result = await deleteOrganization(db, { orgId, by: userId });
    if (!result.ok) return refuse(c, result.reason);
    await sweepGenerations(deps, orgId, repoIds);
    const mine = result.formers.find((former) => former.userId === userId);
    return c.json(movedTo(mine?.organization ?? null));
  });

  // An admin invites a GitHub account by its username, resolved on GitHub as a public read
  // (readPublicly: Clavis's own installation, the Organization's, else the admin's own sign-in
  // token): the invitation is matched to the account's id, so a rename keeps it.
  app.post("/api/orgs/:orgId/invitations", async (c) => {
    const userId = c.get("userId");
    if (!(await isAdmin(c))) return refuse(c, "forbidden_role");
    const body = await bodyOf(c, invitationInput);
    if (!body) return refuse(c, "invalid_body");
    const github = deps.github;
    if (!github) return refuse(c, "github_unavailable");
    const installations = await listInstallations(db, c.get("orgId"));
    let found: GithubUser | null;
    try {
      found = await readPublicly(
        github.publicReads(userId),
        installations.map(({ installationId }) => installationId),
        (reader) => github.client.getUserByLogin(reader, body.githubLogin),
      );
    } catch (error) {
      if (githubIsBusy(error)) return refuse(c, "github_busy");
      throw error;
    }
    if (!found) return refuse(c, "unknown_github_user");
    if (found.type !== "User") return refuse(c, "not_a_person");
    const result = await inviteToOrganization(db, {
      orgId: c.get("orgId"),
      by: userId,
      githubId: found.githubId,
      githubLogin: found.login,
      role: body.role,
    });
    return result.ok ? c.json(invitationView(result.invitation), 201) : refuse(c, result.reason);
  });

  app.delete("/api/orgs/:orgId/invitations/:invitationId", async (c) => {
    const outcome = await cancelInvitation(db, {
      orgId: c.get("orgId"),
      by: c.get("userId"),
      invitationId: c.req.param("invitationId"),
    });
    if (outcome === "cancelled") return c.body(null, 204);
    return refuse(c, outcome === "not_found" ? "no_invitation" : outcome);
  });
}
