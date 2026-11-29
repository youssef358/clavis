import { and, asc, count, countDistinct, eq, gt, inArray, sql } from "drizzle-orm";
import { member, organization } from "../db/auth-schema.js";
import { withOrgContext, type Db, type DbTx } from "../db/client.js";
import {
  chatMessages,
  chatSessions,
  generationRuns,
  githubInstallations,
  notifications,
  orgInvitations,
  orgLlmConfigs,
  revisionArtifacts,
  wikiPages,
  wikiRevisions,
  workspaceRepos,
} from "../db/schema.js";
import { createOwnOrganization, type AccountOrganization } from "./organizations.js";

// Deleting an Organization. Every org_id foreign key is ON DELETE RESTRICT, so nothing goes
// by cascade: each table an Organization's rows live in is
// cleared here, on purpose, in one transaction. Three tests keep this complete: the tenancy
// suite holds ORG_SCOPED_TABLES equal to the tables that have an org_id column, the query-plans
// suite holds the tables deleteOrgRows deletes from equal to ORG_SCOPED_TABLES (then
// `organization`), in order, and the deletion test seeds a row of the Organization in every one
// of them and finds none left.

/**
 * Every table with an org_id column, in the order deletion clears it: a table before the ones
 * it references (messages before their sessions, sessions and runs before the revisions they
 * name, pages and artifacts before their revision).
 */
export const ORG_SCOPED_TABLES = [
  "chat_messages",
  "chat_sessions",
  "notifications",
  "generation_runs",
  "revision_artifacts",
  "wiki_pages",
  "wiki_revisions",
  "workspace_repos",
  "org_llm_configs",
  "github_installations",
] as const;

/** What deleting an Organization deletes, as an admin is shown it before confirming. */
export interface OrgInventory {
  members: number;
  /** Its Workspace's entries. The repositories themselves, and their public wikis, stay. */
  repositories: number;
  /** Repositories with a wiki of this Organization's own (a private one), in any state. */
  privateWikis: number;
  chats: number;
  llmConfiguration: boolean;
  /** The GitHub accounts its GitHub App installations are on, by name. */
  githubAccounts: string[];
  generationRuns: number;
  notifications: number;
  pendingInvitations: number;
}

/** Whether deleting the Organization would delete anything but its members. */
export function holdsContent(inventory: OrgInventory): boolean {
  return (
    inventory.repositories > 0 ||
    inventory.privateWikis > 0 ||
    inventory.chats > 0 ||
    inventory.llmConfiguration ||
    inventory.githubAccounts.length > 0 ||
    inventory.generationRuns > 0 ||
    inventory.notifications > 0 ||
    inventory.pendingInvitations > 0
  );
}

/** The one count a `select({ value: count() })` reads; 0 when it reads no row. */
export async function countOf(promise: Promise<Array<{ value: number }>>): Promise<number> {
  return (await promise)[0]?.value ?? 0;
}

/** The inventory, read in the caller's transaction, whose org context is `orgId`. */
export async function readInventory(tx: DbTx, orgId: string): Promise<OrgInventory> {
  const members = await countOf(
    tx.select({ value: count() }).from(member).where(eq(member.organizationId, orgId)),
  );
  const repositories = await countOf(
    tx.select({ value: count() }).from(workspaceRepos).where(eq(workspaceRepos.orgId, orgId)),
  );
  const privateWikis = await countOf(
    tx
      .select({ value: countDistinct(wikiRevisions.repoId) })
      .from(wikiRevisions)
      .where(eq(wikiRevisions.orgId, orgId)),
  );
  const chats = await countOf(
    tx.select({ value: count() }).from(chatSessions).where(eq(chatSessions.orgId, orgId)),
  );
  const llm = await tx
    .select({ orgId: orgLlmConfigs.orgId })
    .from(orgLlmConfigs)
    .where(eq(orgLlmConfigs.orgId, orgId));
  const installations = await tx
    .select({ login: githubInstallations.accountLogin })
    .from(githubInstallations)
    .where(eq(githubInstallations.orgId, orgId))
    .orderBy(githubInstallations.accountLogin);
  const generationRunCount = await countOf(
    tx.select({ value: count() }).from(generationRuns).where(eq(generationRuns.orgId, orgId)),
  );
  const notificationCount = await countOf(
    tx.select({ value: count() }).from(notifications).where(eq(notifications.orgId, orgId)),
  );
  const pendingInvitations = await countOf(
    tx
      .select({ value: count() })
      .from(orgInvitations)
      .where(
        and(eq(orgInvitations.organizationId, orgId), gt(orgInvitations.expiresAt, sql`now()`)),
      ),
  );
  return {
    members,
    repositories,
    privateWikis,
    chats,
    llmConfiguration: llm.length > 0,
    githubAccounts: installations.map((row) => row.login),
    generationRuns: generationRunCount,
    notifications: notificationCount,
    pendingInvitations,
  };
}

/** The inventory of `orgId`, read in its own transaction. */
export async function readOrgInventory(db: Db, orgId: string): Promise<OrgInventory> {
  return withOrgContext(db, orgId, (tx) => readInventory(tx, orgId));
}

/**
 * The repositories in the Organization's Workspace: every one a Generation of the Organization
 * may be running for, whether or not its run row exists yet.
 */
export async function listWorkspaceRepoIds(db: Db, orgId: string): Promise<string[]> {
  const rows = await withOrgContext(db, orgId, (tx) =>
    tx
      .select({ repoId: workspaceRepos.repoId })
      .from(workspaceRepos)
      .where(eq(workspaceRepos.orgId, orgId)),
  );
  return rows.map((row) => row.repoId);
}

/**
 * Locks the Organization's row FOR UPDATE until the transaction ends; answers whether it exists.
 * Every membership change waits for this lock (lockMembers takes the same row first), and so do
 * the writes that name the Organization in a foreign key. Taking it again in the same
 * transaction changes nothing.
 */
export async function lockOrganizationRow(tx: DbTx, orgId: string): Promise<boolean> {
  const rows = await tx
    .select({ id: organization.id })
    .from(organization)
    .where(eq(organization.id, orgId))
    .for("update");
  return rows.length > 0;
}

/**
 * Deletes everything the Organization holds and the Organization itself, in the caller's
 * transaction, whose org context must be `orgId`; answers who its members were. Its row is
 * locked first, so a write that names it (a Generation's run, say) waits, then fails on the
 * foreign key, rather than land after the clear. Its member rows are locked next, in id order:
 * the order every membership change locks them in (lockMembers), so a leave or a removal either
 * commits before this reads the members or waits for the deletion, and the two cannot deadlock.
 * Public wikis, `repos` and other Organizations' rows are never touched: every statement names
 * this org_id, or a revision or session of it.
 *
 * It names no table or column that migration 0017 adds, so the one-off script that reduces
 * an older database to one Organization per account runs it before that migration: the
 * Organization's invitations go with its row (org_invitations' foreign key cascades, as Better
 * Auth's member and invitation tables do). For the same reason it reads the members' ids alone
 * and not their roles, which hold Better Auth's own values before that migration.
 */
export async function deleteOrgRows(tx: DbTx, orgId: string): Promise<string[]> {
  await lockOrganizationRow(tx, orgId);
  const members = await tx
    .select({ userId: member.userId })
    .from(member)
    .where(eq(member.organizationId, orgId))
    .orderBy(asc(member.id))
    .for("update");

  const sessions = tx
    .select({ id: chatSessions.id })
    .from(chatSessions)
    .where(eq(chatSessions.orgId, orgId));
  const revisions = tx
    .select({ id: wikiRevisions.id })
    .from(wikiRevisions)
    .where(eq(wikiRevisions.orgId, orgId));
  await tx
    .delete(chatMessages)
    .where(and(eq(chatMessages.orgId, orgId), inArray(chatMessages.sessionId, sessions)));
  await tx.delete(chatSessions).where(eq(chatSessions.orgId, orgId));
  await tx.delete(notifications).where(eq(notifications.orgId, orgId));
  await tx.delete(generationRuns).where(eq(generationRuns.orgId, orgId));
  await tx
    .delete(revisionArtifacts)
    .where(
      and(eq(revisionArtifacts.orgId, orgId), inArray(revisionArtifacts.revisionId, revisions)),
    );
  await tx
    .delete(wikiPages)
    .where(and(eq(wikiPages.orgId, orgId), inArray(wikiPages.revisionId, revisions)));
  await tx.delete(wikiRevisions).where(eq(wikiRevisions.orgId, orgId));
  await tx.delete(workspaceRepos).where(eq(workspaceRepos.orgId, orgId));
  await tx.delete(orgLlmConfigs).where(eq(orgLlmConfigs.orgId, orgId));
  await tx.delete(githubInstallations).where(eq(githubInstallations.orgId, orgId));
  // Better Auth's member and invitation rows, and org_invitations, cascade from this one.
  await tx.delete(organization).where(eq(organization.id, orgId));
  return members.map((row) => row.userId);
}

/** Who each former member is, and the new Organization they were given. */
export interface FormerMember {
  userId: string;
  organization: AccountOrganization;
}

export type DeleteOrganizationResult =
  { ok: true; formers: FormerMember[] } | { ok: false; reason: "forbidden_role" };

/**
 * One of the Organization's admins (`by`) deletes it and everything it holds, then each of its
 * former members gets a new empty Organization of their own, all in one transaction. Whether
 * `by` is an admin is read under the lock of the Organization's row, which every membership
 * change and every other deletion waits for: an admin removed or demoted before the deletion
 * reaches the lock is refused, and of two admins deleting at once, the second finds no
 * Organization and is refused too. The caller has stopped the Generations of the
 * Workspace's repositories (stopGenerations) first, which can take a while; nothing it read
 * before is relied on.
 */
export async function deleteOrganization(
  db: Db,
  input: { orgId: string; by: string },
): Promise<DeleteOrganizationResult> {
  return withOrgContext(db, input.orgId, async (tx): Promise<DeleteOrganizationResult> => {
    if (!(await lockOrganizationRow(tx, input.orgId))) {
      return { ok: false, reason: "forbidden_role" };
    }
    const [by] = await tx
      .select({ role: member.role })
      .from(member)
      .where(and(eq(member.organizationId, input.orgId), eq(member.userId, input.by)));
    if (by?.role !== "admin") return { ok: false, reason: "forbidden_role" };

    const members = await deleteOrgRows(tx, input.orgId);
    // The new Organizations are auth rows, outside RLS, whatever the context.
    const formers: FormerMember[] = [];
    for (const userId of members) {
      formers.push({ userId, organization: await createOwnOrganization(tx, userId) });
    }
    return { ok: true, formers };
  });
}
