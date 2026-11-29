import { ORGANIZATION_NAME_MAX_LENGTH, orgRole, type OrgRole } from "@clavis/shared";
import { generateId } from "better-auth";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { member, organization, user } from "../db/auth-schema.js";
import { withOrgContext, type Db, type DbTx, type Queryable } from "../db/client.js";
import { chatMessages, chatSessions, notifications, orgInvitations } from "../db/schema.js";

// An account's one Organization, and what its admins change about it. These read
// and write Better Auth's `organization` and `member` tables, which only the auth module may
// touch, since they have no row-level security; the HTTP layer reaches them through these functions. Leaving and removal
// also delete the account's unshared chats and its notifications in the Organization it leaves.
// An invitation lasts only while its inviter is an admin there: leaving, removal and a demotion
// delete the invitations the account sent.

/** The Organization an account belongs to, and its role there. */
export interface AccountOrganization {
  id: string;
  name: string;
  role: OrgRole;
}

/** A member of an Organization, as Settings › Members lists them. */
export interface OrgMember {
  userId: string;
  name: string;
  /** The GitHub username as of the member's last sign-in; null until the member next signs in. */
  githubLogin: string | null;
  role: OrgRole;
  joinedAt: Date;
}

/** Why an admin's change to the members was refused. */
export type MemberChangeRefusal = "forbidden_role" | "not_member" | "last_admin";

export type MemberChange = { ok: true } | { ok: false; reason: MemberChangeRefusal };

/** The account's Organization and its role there, or null when it belongs to none. */
export async function getAccountOrganization(
  db: Queryable,
  userId: string,
): Promise<AccountOrganization | null> {
  const rows = await db
    .select({ id: organization.id, name: organization.name, role: member.role })
    .from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .where(eq(member.userId, userId))
    .limit(1);
  const row = rows[0];
  return row ? { id: row.id, name: row.name, role: orgRole.parse(row.role) } : null;
}

/**
 * What a new Organization of an account is called: its GitHub username, else its name, cut to
 * ORGANIZATION_NAME_MAX_LENGTH UTF-16 code units. The cut keeps whole code points (never half
 * of a surrogate pair) and drops a trailing space, which a confirmation that trims could never
 * be typed back with.
 */
export function ownOrganizationName(account: { name: string; githubLogin: string | null }): string {
  const name = account.githubLogin?.trim() || account.name.trim() || "My Organization";
  let kept = "";
  for (const point of name) {
    if (kept.length + point.length > ORGANIZATION_NAME_MAX_LENGTH) break;
    kept += point;
  }
  return kept.trimEnd();
}

/**
 * Creates the account's own Organization, the account its admin, inside the caller's
 * transaction: the flows that take an account's membership away give it this one in the same
 * transaction, so an account is never left without an Organization. Its slug is its id: Better
 * Auth requires a unique one, and nothing reads it. The account must belong to none:
 * member_user_uq refuses a second membership.
 */
export async function createOwnOrganization(
  tx: DbTx,
  userId: string,
): Promise<AccountOrganization> {
  const [account] = await tx
    .select({ name: user.name, githubLogin: user.githubLogin })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  if (!account) throw new Error(`There is no account ${userId} to give an Organization.`);
  const id = generateId();
  const name = ownOrganizationName(account);
  const now = new Date();
  await tx.insert(organization).values({ id, name, slug: id, createdAt: now });
  await tx
    .insert(member)
    .values({ id: generateId(), organizationId: id, userId, role: "admin", createdAt: now });
  return { id, name, role: "admin" };
}

/** The Organization's members, in the order they joined. */
export async function listMembers(db: Queryable, orgId: string): Promise<OrgMember[]> {
  const rows = await db
    .select({
      userId: member.userId,
      name: user.name,
      githubLogin: user.githubLogin,
      role: member.role,
      joinedAt: member.createdAt,
    })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(eq(member.organizationId, orgId))
    .orderBy(asc(member.createdAt), asc(member.id));
  return rows.map((row) => ({ ...row, role: orgRole.parse(row.role) }));
}

/** A member row as the flows below lock and read it. */
export interface LockedMember {
  id: string;
  userId: string;
  role: OrgRole;
}

/**
 * Locks the Organization's row, then its member rows, until the transaction ends: two changes
 * to one Organization's members (a role change, a leave, a removal) wait for each other, so the
 * last-admin rule is checked against what is really there. Every membership change locks the
 * Organization's row first and its member rows second, so two flows always lock in the same
 * order and cannot deadlock; the member rows are taken in id order for the same reason. The
 * Organization's row is taken FOR NO KEY UPDATE, which does not block the KEY SHARE locks that
 * inserts referencing the Organization take.
 */
export async function lockMembers(tx: DbTx, orgId: string): Promise<LockedMember[]> {
  await tx
    .select({ id: organization.id })
    .from(organization)
    .where(eq(organization.id, orgId))
    .for("no key update");
  const rows = await tx
    .select({ id: member.id, userId: member.userId, role: member.role })
    .from(member)
    .where(eq(member.organizationId, orgId))
    .orderBy(asc(member.id))
    .for("update");
  return rows.map((row) => ({ ...row, role: orgRole.parse(row.role) }));
}

/** How many admins the members hold. */
export function adminCount(members: readonly LockedMember[]): number {
  return members.filter((row) => row.role === "admin").length;
}

/**
 * Gives a member a role, as one of the Organization's admins (`by`). The last admin cannot
 * step down: an Organization always has one. A member who is no longer an admin loses the
 * invitations they sent there.
 */
export async function changeMemberRole(
  db: Db,
  change: { orgId: string; by: string; userId: string; role: OrgRole },
): Promise<MemberChange> {
  return db.transaction(async (tx): Promise<MemberChange> => {
    const members = await lockMembers(tx, change.orgId);
    if (members.find((row) => row.userId === change.by)?.role !== "admin") {
      return { ok: false, reason: "forbidden_role" };
    }
    const target = members.find((row) => row.userId === change.userId);
    if (!target) return { ok: false, reason: "not_member" };
    if (target.role === "admin" && change.role === "member" && adminCount(members) === 1) {
      return { ok: false, reason: "last_admin" };
    }
    await tx
      .update(member)
      .set({ role: change.role })
      .where(and(eq(member.id, target.id), eq(member.organizationId, change.orgId)));
    if (change.role === "member") {
      await deleteInvitationsBy(tx, change.orgId, change.userId);
    }
    return { ok: true };
  });
}

/** Deletes the invitations the account sent in the Organization, expired ones included. */
async function deleteInvitationsBy(tx: DbTx, orgId: string, inviterId: string): Promise<void> {
  await tx
    .delete(orgInvitations)
    .where(and(eq(orgInvitations.organizationId, orgId), eq(orgInvitations.inviterId, inviterId)));
}

/** Renames the Organization, as one of its admins (`by`), decided under the members' lock. */
export async function renameOrganization(
  db: Db,
  change: { orgId: string; by: string; name: string },
): Promise<MemberChange> {
  return db.transaction(async (tx): Promise<MemberChange> => {
    const members = await lockMembers(tx, change.orgId);
    if (members.find((row) => row.userId === change.by)?.role !== "admin") {
      return { ok: false, reason: "forbidden_role" };
    }
    await tx
      .update(organization)
      .set({ name: change.name })
      .where(eq(organization.id, change.orgId));
    return { ok: true };
  });
}

/**
 * Takes the account out of the Organization, in the caller's transaction, whose org context
 * must be `orgId`: its unshared chats there (and their messages), its notifications there and
 * the invitations it sent there are deleted, then its member row. Its shared chats stay,
 * readable by the Organization as a former member's; repositories it added and Generations it
 * started are the Organization's.
 *
 * The unshared chats are locked first and deleted by id: a share, a question or an answer
 * written to one of them at the same time waits for the leave, then finds the chat gone. A
 * share that commits first takes its chat out of the locked set, so it keeps its messages.
 */
export async function dropMembership(tx: DbTx, orgId: string, userId: string): Promise<void> {
  const unshared = await tx
    .select({ id: chatSessions.id })
    .from(chatSessions)
    .where(
      and(
        eq(chatSessions.orgId, orgId),
        eq(chatSessions.userId, userId),
        isNull(chatSessions.sharedAt),
      ),
    )
    .for("update");
  const ids = unshared.map((row) => row.id);
  if (ids.length > 0) {
    await tx
      .delete(chatMessages)
      .where(and(eq(chatMessages.orgId, orgId), inArray(chatMessages.sessionId, ids)));
    await tx
      .delete(chatSessions)
      .where(and(eq(chatSessions.orgId, orgId), inArray(chatSessions.id, ids)));
  }
  await tx
    .delete(notifications)
    .where(and(eq(notifications.orgId, orgId), eq(notifications.userId, userId)));
  await deleteInvitationsBy(tx, orgId, userId);
  await tx.delete(member).where(and(eq(member.organizationId, orgId), eq(member.userId, userId)));
}

export type LeaveResult =
  | { ok: true; organization: AccountOrganization }
  | { ok: false; reason: "not_member" | "only_member" | "last_admin" };

/**
 * The account leaves the Organization and gets a new empty one of its own, in one transaction.
 * Its only member deletes it instead; its last admin promotes someone first.
 */
export async function leaveOrganization(
  db: Db,
  input: { orgId: string; userId: string },
): Promise<LeaveResult> {
  return withOrgContext(db, input.orgId, async (tx): Promise<LeaveResult> => {
    const members = await lockMembers(tx, input.orgId);
    const me = members.find((row) => row.userId === input.userId);
    if (!me) return { ok: false, reason: "not_member" };
    if (members.length === 1) return { ok: false, reason: "only_member" };
    if (me.role === "admin" && adminCount(members) === 1) {
      return { ok: false, reason: "last_admin" };
    }
    await dropMembership(tx, input.orgId, input.userId);
    return { ok: true, organization: await createOwnOrganization(tx, input.userId) };
  });
}

/**
 * One of the Organization's admins (`by`) removes another member, who gets a new empty
 * Organization of their own, in one transaction. An admin leaves rather than remove itself.
 */
export async function removeMember(
  db: Db,
  input: { orgId: string; by: string; userId: string },
): Promise<MemberChange | { ok: false; reason: "self" }> {
  return withOrgContext(db, input.orgId, async (tx) => {
    const members = await lockMembers(tx, input.orgId);
    if (members.find((row) => row.userId === input.by)?.role !== "admin") {
      return { ok: false, reason: "forbidden_role" } as const;
    }
    if (input.userId === input.by) return { ok: false, reason: "self" } as const;
    if (!members.some((row) => row.userId === input.userId)) {
      return { ok: false, reason: "not_member" } as const;
    }
    await dropMembership(tx, input.orgId, input.userId);
    await createOwnOrganization(tx, input.userId);
    return { ok: true } as const;
  });
}

/**
 * Locks the account's member row in the Organization against a leave or a removal (which lock it
 * FOR UPDATE through lockMembers) until the caller's transaction ends. False when the account
 * no longer belongs to the Organization.
 */
export async function lockAccountMembership(
  tx: DbTx,
  orgId: string,
  userId: string,
): Promise<boolean> {
  const rows = await tx
    .select({ id: member.id })
    .from(member)
    .where(and(eq(member.organizationId, orgId), eq(member.userId, userId)))
    .for("share");
  return rows.length > 0;
}

/** An account that started a Chat Session, as its readers are told. */
export interface ChatAuthor {
  name: string;
  /** Whether the account still belongs to the Organization: a former member's shared chats stay. */
  member: boolean;
}

/** The accounts `userIds` name, by id, and whether each still belongs to the Organization. */
export async function describeAuthors(
  db: Db,
  orgId: string,
  userIds: readonly string[],
): Promise<Map<string, ChatAuthor>> {
  if (userIds.length === 0) return new Map();
  const rows = await db
    .select({ id: user.id, name: user.name, memberId: member.id })
    .from(user)
    .leftJoin(member, and(eq(member.userId, user.id), eq(member.organizationId, orgId)))
    .where(inArray(user.id, [...new Set(userIds)]));
  return new Map(rows.map((row) => [row.id, { name: row.name, member: row.memberId !== null }]));
}
