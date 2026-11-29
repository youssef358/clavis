import { confirmsName, INVITATION_DAYS, orgRole, type OrgRole } from "@clavis/shared";
import { generateId } from "better-auth";
import { and, asc, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { account, member, organization, user } from "../db/auth-schema.js";
import { setOrgContext, type Db, type DbTx, type Queryable } from "../db/client.js";
import { violatedConstraint } from "../db/query-error.js";
import { orgInvitations } from "../db/schema.js";
import { isUuid } from "../db/uuid.js";
import { getMemberRole } from "./membership.js";
import {
  deleteOrgRows,
  holdsContent,
  lockOrganizationRow,
  readInventory,
  type OrgInventory,
} from "./org-deletion.js";
import {
  adminCount,
  createOwnOrganization,
  dropMembership,
  getAccountOrganization,
  lockMembers,
  type AccountOrganization,
  type LockedMember,
} from "./organizations.js";

// Invitations by GitHub username. An admin names a GitHub account; the HTTP layer
// resolves it to GitHub's numeric id, and the invitation is matched to that id, so a renamed
// account still finds it. org_invitations sits with the auth tables, outside RLS:
// the invited person reads it before they belong to the Organization.

/** How long an invitation stays open. */
export const INVITATION_TTL_MS = INVITATION_DAYS * 24 * 60 * 60 * 1000;

/** A pending invitation, as the Organization's admins see it. */
export interface PendingInvitation {
  id: string;
  githubLogin: string;
  role: OrgRole;
  inviterName: string;
  createdAt: Date;
  expiresAt: Date;
}

/** A pending invitation, as the invited account sees it. */
export interface InvitationForAccount {
  id: string;
  organizationId: string;
  organizationName: string;
  role: OrgRole;
  inviterName: string;
  expiresAt: Date;
}

/** What accepting an invitation does to the account's current Organization. */
export type InvitationOutcome =
  /** It has none: it joins. */
  | { kind: "join" }
  /** It is the only member of an empty one, which is discarded. */
  | { kind: "discard"; organization: AccountOrganization }
  /** It is the only member of one with content, which is deleted once its name is typed. */
  | { kind: "delete"; organization: AccountOrganization; inventory: OrgInventory }
  /** It leaves one that has other members. */
  | { kind: "leave"; organization: AccountOrganization }
  /** It is the last admin of one with other members: refused until it promotes someone. */
  | { kind: "last_admin"; organization: AccountOrganization };

export type InviteResult =
  | { ok: true; invitation: PendingInvitation }
  | { ok: false; reason: "forbidden_role" | "already_member" };

export type AcceptResult =
  | {
      ok: true;
      organization: AccountOrganization;
      /** The Organization the accept deleted (discarded or deleted), else null. */
      deleted: string | null;
    }
  | {
      ok: false;
      reason: "not_found" | "last_admin" | "confirmation_required" | "outcome_changed";
    };

/** The GitHub account's numeric id an account signed in with, or null (none linked). */
async function githubIdOf(db: Queryable, userId: string): Promise<string | null> {
  const rows = await db
    .select({ githubId: account.accountId })
    .from(account)
    .where(and(eq(account.userId, userId), eq(account.providerId, "github")))
    .limit(1);
  return rows[0]?.githubId ?? null;
}

/**
 * Invites a GitHub account, already resolved to its id, as one of the Organization's admins
 * (`by`). A second invitation to the same account replaces the pending one: its role, its
 * inviter and seven fresh days. A member of the Organization is not invited.
 *
 * `by`'s role is read under the members' lock (lockMembers), which a demotion, a leave and a
 * removal take too: each either commits before the invite reads the role, or waits for the
 * invite and then deletes the invitation with the rest of its inviter's.
 */
export async function inviteToOrganization(
  db: Db,
  input: {
    orgId: string;
    by: string;
    githubId: string;
    githubLogin: string;
    role: OrgRole;
    now?: Date;
  },
): Promise<InviteResult> {
  return db.transaction(async (tx): Promise<InviteResult> => {
    const members = await lockMembers(tx, input.orgId);
    if (members.find((row) => row.userId === input.by)?.role !== "admin") {
      return { ok: false, reason: "forbidden_role" };
    }
    const invitedMember = await tx
      .select({ userId: member.userId })
      .from(member)
      .innerJoin(account, eq(account.userId, member.userId))
      .where(
        and(
          eq(member.organizationId, input.orgId),
          eq(account.providerId, "github"),
          eq(account.accountId, input.githubId),
        ),
      )
      .limit(1);
    if (invitedMember.length > 0) return { ok: false, reason: "already_member" };

    const now = input.now ?? new Date();
    const values = {
      githubLogin: input.githubLogin,
      role: input.role,
      inviterId: input.by,
      createdAt: now,
      expiresAt: new Date(now.getTime() + INVITATION_TTL_MS),
    };
    const [row] = await tx
      .insert(orgInvitations)
      .values({ organizationId: input.orgId, githubId: input.githubId, ...values })
      .onConflictDoUpdate({
        target: [orgInvitations.organizationId, orgInvitations.githubId],
        set: values,
      })
      .returning({ id: orgInvitations.id });
    const [inviter] = await tx
      .select({ name: user.name })
      .from(user)
      .where(eq(user.id, input.by))
      .limit(1);
    if (!row || !inviter) throw new Error(`no invitation was stored for ${input.githubLogin}`);
    return {
      ok: true,
      invitation: {
        id: row.id,
        githubLogin: input.githubLogin,
        role: input.role,
        inviterName: inviter.name,
        createdAt: values.createdAt,
        expiresAt: values.expiresAt,
      },
    };
  });
}

/** The Organization's invitations that have not expired, newest first. */
export async function listOrgInvitations(db: Db, orgId: string): Promise<PendingInvitation[]> {
  const rows = await db
    .select({
      id: orgInvitations.id,
      githubLogin: orgInvitations.githubLogin,
      role: orgInvitations.role,
      inviterName: user.name,
      createdAt: orgInvitations.createdAt,
      expiresAt: orgInvitations.expiresAt,
    })
    .from(orgInvitations)
    .innerJoin(user, eq(user.id, orgInvitations.inviterId))
    .where(and(eq(orgInvitations.organizationId, orgId), gt(orgInvitations.expiresAt, sql`now()`)))
    .orderBy(desc(orgInvitations.createdAt), desc(orgInvitations.id));
  return rows.map((row) => ({ ...row, role: orgRole.parse(row.role) }));
}

/**
 * Cancels one of the Organization's invitations, as one of its admins (`by`). An expired
 * invitation is cancelled too; another Organization's, an unknown id and a malformed one are
 * not found.
 */
export async function cancelInvitation(
  db: Db,
  input: { orgId: string; by: string; invitationId: string },
): Promise<"cancelled" | "forbidden_role" | "not_found"> {
  if ((await getMemberRole(db, input.by, input.orgId)) !== "admin") return "forbidden_role";
  if (!isUuid(input.invitationId)) return "not_found";
  const rows = await db
    .delete(orgInvitations)
    .where(
      and(
        eq(orgInvitations.id, input.invitationId),
        eq(orgInvitations.organizationId, input.orgId),
      ),
    )
    .returning({ id: orgInvitations.id });
  return rows.length > 0 ? "cancelled" : "not_found";
}

const forAccountColumns = {
  id: orgInvitations.id,
  organizationId: orgInvitations.organizationId,
  organizationName: organization.name,
  role: orgInvitations.role,
  inviterName: user.name,
  expiresAt: orgInvitations.expiresAt,
};

/** The invitations open to the account's GitHub id, newest first; none without a GitHub id. */
export async function listInvitationsFor(
  db: Queryable,
  userId: string,
): Promise<InvitationForAccount[]> {
  const githubId = await githubIdOf(db, userId);
  if (githubId === null) return [];
  const rows = await db
    .select(forAccountColumns)
    .from(orgInvitations)
    .innerJoin(organization, eq(organization.id, orgInvitations.organizationId))
    .innerJoin(user, eq(user.id, orgInvitations.inviterId))
    .where(and(eq(orgInvitations.githubId, githubId), gt(orgInvitations.expiresAt, sql`now()`)))
    .orderBy(desc(orgInvitations.createdAt), desc(orgInvitations.id));
  return rows.map((row) => ({ ...row, role: orgRole.parse(row.role) }));
}

/**
 * One invitation open to the GitHub account, or null: another account's, an expired one, an
 * unknown id and a malformed one alike. Takes no lock.
 */
async function invitationFor(
  db: Queryable,
  githubId: string | null,
  invitationId: string,
): Promise<InvitationForAccount | null> {
  if (githubId === null || !isUuid(invitationId)) return null;
  const rows = await db
    .select(forAccountColumns)
    .from(orgInvitations)
    .innerJoin(organization, eq(organization.id, orgInvitations.organizationId))
    .innerJoin(user, eq(user.id, orgInvitations.inviterId))
    .where(
      and(
        eq(orgInvitations.id, invitationId),
        eq(orgInvitations.githubId, githubId),
        gt(orgInvitations.expiresAt, sql`now()`),
      ),
    )
    .limit(1);
  const row = rows[0];
  return row ? { ...row, role: orgRole.parse(row.role) } : null;
}

/**
 * Locks the invitation's row until the transaction ends, by its id alone: a join would make
 * Postgres re-check the joined rows after the wait, and a re-invite (a new inviter) would then
 * hide a row that is still open. The caller checks what it answers.
 */
async function lockInvitation(tx: DbTx, invitationId: string) {
  const rows = await tx
    .select({
      id: orgInvitations.id,
      organizationId: orgInvitations.organizationId,
      githubId: orgInvitations.githubId,
      role: orgInvitations.role,
      open: sql<boolean>`${orgInvitations.expiresAt} > now()`,
    })
    .from(orgInvitations)
    .where(eq(orgInvitations.id, invitationId))
    .for("update");
  const row = rows[0];
  return row ? { ...row, role: orgRole.parse(row.role) } : null;
}

/**
 * Locks the Organizations' rows FOR NO KEY UPDATE until the transaction ends, in id order, so two
 * accepts that lock the same two (each into the other's Organization) cannot deadlock; answers
 * the name of each one that still exists. It is the lock lockMembers takes first, so taking it
 * here makes lockMembers' own a no-op.
 */
async function lockOrganizations(
  tx: DbTx,
  orgIds: readonly string[],
): Promise<Map<string, string>> {
  const rows = await tx
    .select({ id: organization.id, name: organization.name })
    .from(organization)
    .where(inArray(organization.id, [...orgIds]))
    .orderBy(asc(organization.id))
    .for("no key update");
  return new Map(rows.map((row) => [row.id, row.name]));
}

/** The Organization's member rows, read without a lock: what a review shows, not a guarantee. */
async function readMembers(db: Queryable, orgId: string): Promise<LockedMember[]> {
  const rows = await db
    .select({ id: member.id, userId: member.userId, role: member.role })
    .from(member)
    .where(eq(member.organizationId, orgId));
  return rows.map((row) => ({ ...row, role: orgRole.parse(row.role) }));
}

/**
 * What accepting does to the account's current Organization, decided from its members as the
 * caller read them, the account among them. When the account is the only member, the
 * inventory is read in the caller's transaction, whose org context must be `current`'s.
 */
async function outcomeOf(
  tx: DbTx,
  userId: string,
  current: AccountOrganization | null,
  members: readonly LockedMember[],
): Promise<InvitationOutcome> {
  if (current === null) return { kind: "join" };
  if (members.length === 1) {
    const inventory = await readInventory(tx, current.id);
    return holdsContent(inventory)
      ? { kind: "delete", organization: current, inventory }
      : { kind: "discard", organization: current };
  }
  const me = members.find((row) => row.userId === userId);
  if (me?.role === "admin" && adminCount(members) === 1) {
    return { kind: "last_admin", organization: current };
  }
  return { kind: "leave", organization: current };
}

/**
 * An invitation open to the account, and what accepting it would do; null when there is none.
 * A read behind a GET: it locks nothing, and acceptInvitation decides again under its locks.
 */
export async function reviewInvitation(
  db: Db,
  userId: string,
  invitationId: string,
): Promise<{ invitation: InvitationForAccount; outcome: InvitationOutcome } | null> {
  return db.transaction(async (tx) => {
    const invitation = await invitationFor(tx, await githubIdOf(tx, userId), invitationId);
    if (!invitation) return null;
    const current = await getAccountOrganization(tx, userId);
    // The inventory is read under RLS, in the current Organization's context.
    if (current) await setOrgContext(tx, current.id);
    const members = current ? await readMembers(tx, current.id) : [];
    return { invitation, outcome: await outcomeOf(tx, userId, current, members) };
  });
}

/** How many times an accept decides, when the account's Organization changes under it. */
const ACCEPT_ATTEMPTS = 3;

/**
 * Rolls an accept's transaction back when the account's Organization, read before the locks, is
 * not the one it is in under them: it was removed, left or joined another meanwhile.
 */
class OrganizationChanged extends Error {}

/**
 * Deletes the Organization the account is the only member of, in the caller's transaction, whose
 * org context must be `orgId`. The accept's locks keep any other member out; should one be there
 * all the same, this throws, and the transaction rolls back: a refusal returned instead would
 * commit the deletion.
 */
async function deleteOwnOrganization(tx: DbTx, orgId: string, userId: string): Promise<void> {
  const formers = await deleteOrgRows(tx, orgId);
  if (formers.length !== 1 || formers[0] !== userId) {
    throw new Error(`Organization ${orgId} had members besides ${userId} when it was deleted.`);
  }
}

/** What an accept takes: `deleting` is the Organization whose Generations the caller stopped. */
interface AcceptInput {
  userId: string;
  invitationId: string;
  confirm?: string | null;
  deleting?: string | null;
}

/**
 * One attempt at accepting, in the caller's transaction. It reads, without a lock, which
 * Organization invites and which one the account is in; then locks in the order every
 * Organization flow follows: both Organizations' rows, the current one's member rows, then the
 * invitation's row. What it read first is checked again under the locks: a deleted inviting
 * Organization or a used invitation is not_found, and a changed membership throws
 * OrganizationChanged.
 */
async function acceptOnce(tx: DbTx, input: AcceptInput): Promise<AcceptResult> {
  const githubId = await githubIdOf(tx, input.userId);
  const seen = await invitationFor(tx, githubId, input.invitationId);
  if (!seen) return { ok: false, reason: "not_found" };
  const inviting = seen.organizationId;
  const read = await getAccountOrganization(tx, input.userId);

  const names = await lockOrganizations(tx, read ? [read.id, inviting] : [inviting]);
  const invitingName = names.get(inviting);
  if (invitingName === undefined) return { ok: false, reason: "not_found" };
  const members = read ? await lockMembers(tx, read.id) : [];
  const invitation = await lockInvitation(tx, seen.id);
  if (
    !invitation?.open ||
    invitation.githubId !== githubId ||
    invitation.organizationId !== inviting
  ) {
    return { ok: false, reason: "not_found" };
  }

  // Under these locks the account's membership of `read` holds still; a change that landed
  // before them shows here.
  const current = await getAccountOrganization(tx, input.userId);
  if (current?.id !== read?.id || (read && !members.some((row) => row.userId === input.userId))) {
    throw new OrganizationChanged();
  }
  if (current?.id === inviting) {
    // Already a member: the invitation is used up.
    await tx.delete(orgInvitations).where(eq(orgInvitations.id, invitation.id));
    return { ok: true, organization: current, deleted: null };
  }
  if (current) {
    await setOrgContext(tx, current.id);
    // Its only member discards or deletes it: FOR UPDATE keeps a write that names it (a
    // repository added, say) from landing between the inventory and the deletion.
    if (members.length === 1) await lockOrganizationRow(tx, current.id);
  }

  const outcome = await outcomeOf(tx, input.userId, current, members);
  let deleted: string | null = null;
  switch (outcome.kind) {
    case "last_admin":
      return { ok: false, reason: "last_admin" };
    case "delete":
      // Only the Organization whose Generations the caller stopped is deleted; a delete it did
      // not prepare is refused before the name is looked at.
      if (outcome.organization.id !== input.deleting) {
        return { ok: false, reason: "outcome_changed" };
      }
      if (!confirmsName(input.confirm, outcome.organization.name)) {
        return { ok: false, reason: "confirmation_required" };
      }
      await deleteOwnOrganization(tx, outcome.organization.id, input.userId);
      deleted = outcome.organization.id;
      break;
    case "discard":
      await deleteOwnOrganization(tx, outcome.organization.id, input.userId);
      deleted = outcome.organization.id;
      break;
    case "leave":
      await dropMembership(tx, outcome.organization.id, input.userId);
      break;
    case "join":
      break;
  }
  await tx.insert(member).values({
    id: generateId(),
    organizationId: inviting,
    userId: input.userId,
    role: invitation.role,
    createdAt: new Date(),
  });
  await tx.delete(orgInvitations).where(eq(orgInvitations.id, invitation.id));
  return {
    ok: true,
    organization: { id: inviting, name: invitingName, role: invitation.role },
    deleted,
  };
}

/**
 * Accepts an invitation open to the account, in one transaction: the account's current
 * Organization is discarded (empty, its only member), deleted (with content, its only member,
 * once `confirm` is its name) or left (it has other members, and the account is not their last
 * admin); then the account joins with the invitation's role and the invitation is used up. The
 * caller has stopped the Generations of the Organization it names in `deleting`: a deletion of
 * any other is refused (outcome_changed), and the result names what was deleted.
 *
 * When the account's Organization changed between the first read and the locks (it was removed,
 * left, or joined another: member_user_uq refusing the new membership says the same), the
 * attempt rolls back and the decision is made again, up to ACCEPT_ATTEMPTS times in all; an
 * Organization that keeps changing is an error.
 */
export async function acceptInvitation(db: Db, input: AcceptInput): Promise<AcceptResult> {
  let lastChange: unknown;
  for (let attempt = 0; attempt < ACCEPT_ATTEMPTS; attempt++) {
    try {
      return await db.transaction((tx) => acceptOnce(tx, input));
    } catch (error) {
      const changed =
        error instanceof OrganizationChanged || violatedConstraint(error) === "member_user_uq";
      if (!changed) throw error;
      lastChange = error;
    }
  }
  throw new Error(
    `The Organization of account ${input.userId} kept changing while it accepted an invitation.`,
    { cause: lastChange },
  );
}

/**
 * The account's Organization; when it has none and no invitation is open to it, its own is
 * created (first sign-in, or an account whose invitations ran out). The Organization is null
 * while invitations wait for its answer; the invitations are the ones that decision read. Two
 * requests at once create one: member_user_uq refuses the second membership, and the loser reads
 * the winner's.
 */
export async function ensureAccountOrganization(
  db: Db,
  userId: string,
): Promise<{ organization: AccountOrganization | null; invitations: InvitationForAccount[] }> {
  const invitations = await listInvitationsFor(db, userId);
  const current = await getAccountOrganization(db, userId);
  if (current) return { organization: current, invitations };
  if (invitations.length > 0) return { organization: null, invitations };
  try {
    const created = await db.transaction((tx) => createOwnOrganization(tx, userId));
    return { organization: created, invitations };
  } catch (error) {
    if (violatedConstraint(error) !== "member_user_uq") throw error;
    return { organization: await getAccountOrganization(db, userId), invitations };
  }
}

/**
 * Declines an invitation open to the account: it is deleted, in one statement, so an accept of
 * the same invitation that commits first leaves nothing to decline. An account with no
 * Organization gets its own once no invitation is left (ensureAccountOrganization). Answers
 * whether there was one to decline, and the account's Organization after.
 */
export async function declineInvitation(
  db: Db,
  input: { userId: string; invitationId: string },
): Promise<{ declined: boolean; organization: AccountOrganization | null }> {
  const githubId = isUuid(input.invitationId) ? await githubIdOf(db, input.userId) : null;
  const deleted =
    githubId === null
      ? []
      : await db
          .delete(orgInvitations)
          .where(
            and(
              eq(orgInvitations.id, input.invitationId),
              eq(orgInvitations.githubId, githubId),
              gt(orgInvitations.expiresAt, sql`now()`),
            ),
          )
          .returning({ id: orgInvitations.id });
  return {
    declined: deleted.length > 0,
    organization: (await ensureAccountOrganization(db, input.userId)).organization,
  };
}
