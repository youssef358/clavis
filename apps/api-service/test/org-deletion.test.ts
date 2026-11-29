import { randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  ORG_SCOPED_TABLES,
  deleteOrgRows,
  deleteOrganization,
  holdsContent,
  readOrgInventory,
} from "../src/auth/org-deletion.js";
import {
  getAccountOrganization,
  leaveOrganization,
  removeMember,
} from "../src/auth/organizations.js";
import { member, organization } from "../src/db/auth-schema.js";
import { createDb, setOrgContext, withOrgContext, type Db, type DbTx } from "../src/db/client.js";
import { chatSessions, orgInvitations, repos, wikiRevisions } from "../src/db/schema.js";
import { startRun } from "../src/generation/runs.js";
import { recordInstallation } from "../src/github/installations.js";
import { saveOrgLlmConfig } from "../src/llm/org-config.js";
import { notify } from "../src/notifications/notify.js";
import { addQuestion, createChatSession } from "../src/qa/sessions.js";
import {
  resetTestDb,
  seedMember,
  seedOrganizations,
  seedUser,
  setupTestDb,
} from "./helpers/test-db.js";
import { insertRepo, publishWiki } from "./helpers/wiki-fixture.js";

/** The Organization that is deleted, left or removed from. */
const ORG = "org_deletion";
/** Another Organization, holding the same kinds of rows: never touched. */
const OTHER_ORG = "org_deletion_other";
const ADMIN = "user_deletion_admin";
const MEMBER = "user_deletion_member";
const OTHER_ADMIN = "user_deletion_other_admin";
/** A second account of ORG, for the tests that need two admins. */
const MEMBER2 = "user_deletion_member2";
const MASTER_KEY = randomBytes(32);

let db: Db;
let close: () => Promise<void>;
/** A public repository in both Workspaces, with the platform's public wiki. */
let shared: string;
let publicRevision: string;

/** How many rows each org-scoped table holds for `orgId`, read past RLS as the owner. */
async function rowsOf(orgId: string): Promise<Record<string, number>> {
  const owner = createDb(process.env.DATABASE_URL_TEST_MIGRATIONS!);
  try {
    const counts: Record<string, number> = {};
    for (const table of ORG_SCOPED_TABLES) {
      const [row] = await owner.db.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)} WHERE org_id = ${orgId}`,
      );
      counts[table] = row?.n ?? 0;
    }
    return counts;
  } finally {
    await owner.close();
  }
}

/**
 * Gives `orgId` a row in every org-scoped table: a private repository with its private wiki
 * (pages and artifacts), the shared public repository, a chat of `userId` with a question, a
 * notification, a Generation Run (running when `running`), an LLM Configuration, a GitHub App
 * installation, and a pending invitation.
 */
async function seedContent(orgId: string, userId: string, running = false): Promise<void> {
  const secret = await insertRepo(db, {
    fullName: `acme/${orgId}-secret`,
    visibility: "private",
    orgs: [orgId],
  });
  const privateRevision = await publishWiki(db, { repoId: secret, orgId });
  await withOrgContext(db, orgId, (tx) =>
    tx.execute(sql`INSERT INTO workspace_repos (org_id, repo_id, added_by)
      VALUES (${orgId}, ${shared}, ${userId}) ON CONFLICT DO NOTHING`),
  );
  const session = await createChatSession(db, {
    orgId,
    userId,
    repoId: shared,
    revisionId: publicRevision,
  });
  await addQuestion(db, { orgId, sessionId: session.id, text: "Why?", limit: 1_000 });
  await notify(db, {
    orgId,
    userId,
    type: "generation.succeeded",
    payload: {
      repoId: secret,
      repoFullName: `acme/${orgId}-secret`,
      revisionId: privateRevision,
      outcome: "published",
      failure: null,
    },
  });
  await startRun(db, {
    orgId,
    repoId: secret,
    trigger: "add",
    triggeredBy: userId,
    workflowId: `generate-wiki:${orgId}:${secret}/run`,
    status: running ? "running" : "cache_hit",
    revisionId: privateRevision,
  });
  await saveOrgLlmConfig(db, MASTER_KEY, { orgId, model: "test/model", apiKey: "sk-test" });
  await recordInstallation(db, {
    orgId,
    installationId: `inst-${orgId}`,
    accountLogin: `${orgId}-gh`,
  });
  await db.insert(orgInvitations).values({
    organizationId: orgId,
    githubId: "777",
    githubLogin: "invitee",
    role: "member",
    inviterId: userId,
    expiresAt: new Date(Date.now() + 86_400_000),
  });
}

/** Gives `userId` an unshared chat with one question, and a notification, in `orgId`. */
async function seedChatAndNotice(orgId: string, userId: string): Promise<void> {
  const session = await createChatSession(db, {
    orgId,
    userId,
    repoId: shared,
    revisionId: publicRevision,
  });
  await addQuestion(db, { orgId, sessionId: session.id, text: "Mine?", limit: 1_000 });
  await notify(db, {
    orgId,
    userId,
    type: "generation.succeeded",
    payload: {
      repoId: shared,
      repoFullName: "acme/shared",
      revisionId: publicRevision,
      outcome: "published",
      failure: null,
    },
  });
}

/** What `userId` holds in `orgId`: its chats and their messages, and its notifications. */
interface MemberRows {
  unsharedChats: number;
  unsharedMessages: number;
  sharedChats: number;
  sharedMessages: number;
  notifications: number;
}

/** The rows `userId` holds in `orgId`, read past RLS as the owner. */
async function rowsOfMember(orgId: string, userId: string): Promise<MemberRows> {
  const owner = createDb(process.env.DATABASE_URL_TEST_MIGRATIONS!);
  try {
    const [row] = await owner.db.execute<{
      unshared_chats: number;
      unshared_messages: number;
      shared_chats: number;
      shared_messages: number;
      notifications: number;
    }>(sql`
      SELECT
        (SELECT count(*)::int FROM chat_sessions
          WHERE org_id = ${orgId} AND user_id = ${userId} AND shared_at IS NULL) AS unshared_chats,
        (SELECT count(*)::int FROM chat_messages m JOIN chat_sessions s ON s.id = m.session_id
          WHERE s.org_id = ${orgId} AND s.user_id = ${userId} AND s.shared_at IS NULL)
          AS unshared_messages,
        (SELECT count(*)::int FROM chat_sessions
          WHERE org_id = ${orgId} AND user_id = ${userId} AND shared_at IS NOT NULL) AS shared_chats,
        (SELECT count(*)::int FROM chat_messages m JOIN chat_sessions s ON s.id = m.session_id
          WHERE s.org_id = ${orgId} AND s.user_id = ${userId} AND s.shared_at IS NOT NULL)
          AS shared_messages,
        (SELECT count(*)::int FROM notifications
          WHERE org_id = ${orgId} AND user_id = ${userId}) AS notifications
    `);
    return {
      unsharedChats: row!.unshared_chats,
      unsharedMessages: row!.unshared_messages,
      sharedChats: row!.shared_chats,
      sharedMessages: row!.shared_messages,
      notifications: row!.notifications,
    };
  } finally {
    await owner.close();
  }
}

/** One unshared chat with its question, and one notification. */
const CHAT_AND_NOTICE: MemberRows = {
  unsharedChats: 1,
  unsharedMessages: 1,
  sharedChats: 0,
  sharedMessages: 0,
  notifications: 1,
};
const NOTHING: MemberRows = {
  unsharedChats: 0,
  unsharedMessages: 0,
  sharedChats: 0,
  sharedMessages: 0,
  notifications: 0,
};

beforeAll(() => {
  ({ db, close } = setupTestDb());
});

beforeEach(async () => {
  await resetTestDb();
  await seedOrganizations([ORG, OTHER_ORG]);
  await seedUser(ADMIN, [ORG]);
  await seedMember(MEMBER, ORG, "member");
  await seedUser(OTHER_ADMIN, [OTHER_ORG]);
  shared = await insertRepo(db, { fullName: "acme/shared", visibility: "public", orgs: [] });
  publicRevision = await publishWiki(db, { repoId: shared, orgId: null });
});

afterAll(async () => {
  await close();
});

describe("readOrgInventory", () => {
  it("counts what deleting the Organization would delete", async () => {
    await seedContent(ORG, ADMIN);
    expect(await readOrgInventory(db, ORG)).toEqual({
      members: 2,
      repositories: 2,
      privateWikis: 1,
      chats: 1,
      llmConfiguration: true,
      githubAccounts: [`${ORG}-gh`],
      generationRuns: 1,
      notifications: 1,
      pendingInvitations: 1,
    });
  });

  it("finds nothing but its members in an empty Organization", async () => {
    const inventory = await readOrgInventory(db, ORG);
    expect(inventory.members).toBe(2);
    expect(holdsContent(inventory)).toBe(false);
  });
});

describe("deleteOrganization", () => {
  it("clears every org-scoped table of the Organization and gives each member a new one", async () => {
    await seedContent(ORG, ADMIN);
    await seedContent(OTHER_ORG, OTHER_ADMIN);
    // Every table ORG_SCOPED_TABLES lists holds a row of ORG, so each one's clear is seen.
    expect(
      Object.entries(await rowsOf(ORG))
        .filter(([, n]) => n === 0)
        .map(([table]) => table),
    ).toEqual([]);
    const otherBefore = await rowsOf(OTHER_ORG);

    const deleted = await deleteOrganization(db, { orgId: ORG, by: ADMIN });

    expect(deleted.ok).toBe(true);
    const formers = deleted.ok ? deleted.formers : [];
    expect(Object.values(await rowsOf(ORG)).every((n) => n === 0)).toBe(true);
    expect(await db.select().from(organization).where(eq(organization.id, ORG))).toEqual([]);
    expect(
      await db.select().from(orgInvitations).where(eq(orgInvitations.organizationId, ORG)),
    ).toEqual([]);
    expect(formers.map((former) => former.userId).sort()).toEqual([ADMIN, MEMBER].sort());
    for (const former of formers) {
      expect(await getAccountOrganization(db, former.userId)).toEqual(former.organization);
      expect(former.organization.role).toBe("admin");
      expect(await rowsOf(former.organization.id)).toEqual(
        Object.fromEntries(ORG_SCOPED_TABLES.map((table) => [table, 0])),
      );
    }
    // The other Organization, the public wiki and the global repository are untouched.
    expect(await rowsOf(OTHER_ORG)).toEqual(otherBefore);
    expect(
      await db
        .select({ id: wikiRevisions.id })
        .from(wikiRevisions)
        .where(eq(wikiRevisions.id, publicRevision)),
    ).toHaveLength(1);
    expect(await db.select().from(repos).where(eq(repos.id, shared))).toHaveLength(1);
    // A second deletion, as by another admin who asked at the same time, finds nothing to delete.
    expect(await deleteOrganization(db, { orgId: ORG, by: ADMIN })).toEqual({
      ok: false,
      reason: "forbidden_role",
    });
  });

  it("refuses a member, an admin removed before deleting, and another Organization's admin", async () => {
    await seedContent(ORG, ADMIN);
    // A second admin, removed between asking to delete and the deletion's transaction.
    await seedMember(MEMBER2, ORG, "admin");
    expect(await removeMember(db, { orgId: ORG, by: ADMIN, userId: MEMBER2 })).toEqual({
      ok: true,
    });
    const before = await rowsOf(ORG);

    for (const by of [MEMBER, MEMBER2, OTHER_ADMIN]) {
      expect(await deleteOrganization(db, { orgId: ORG, by }), by).toEqual({
        ok: false,
        reason: "forbidden_role",
      });
    }

    expect(await rowsOf(ORG)).toEqual(before);
    expect(await db.select().from(organization).where(eq(organization.id, ORG))).toHaveLength(1);
    expect(
      (await db.select().from(member).where(eq(member.organizationId, ORG)))
        .map((row) => row.userId)
        .sort(),
    ).toEqual([ADMIN, MEMBER].sort());
  });
});

describe("leaveOrganization", () => {
  it("deletes the leaver's unshared chats and notifications there, keeps its shared chats and the others' rows, and gives it a new Organization", async () => {
    await seedContent(ORG, MEMBER);
    const sharedChat = await createChatSession(db, {
      orgId: ORG,
      userId: MEMBER,
      repoId: shared,
      revisionId: publicRevision,
    });
    await addQuestion(db, { orgId: ORG, sessionId: sharedChat.id, text: "Shared?", limit: 1_000 });
    await withOrgContext(db, ORG, (tx) =>
      tx
        .update(chatSessions)
        .set({ sharedAt: new Date() })
        .where(eq(chatSessions.id, sharedChat.id)),
    );
    await seedChatAndNotice(ORG, ADMIN);
    expect(await rowsOfMember(ORG, MEMBER)).toEqual({
      ...CHAT_AND_NOTICE,
      sharedChats: 1,
      sharedMessages: 1,
    });
    expect(await rowsOfMember(ORG, ADMIN)).toEqual(CHAT_AND_NOTICE);
    const before = await rowsOf(ORG);

    const left = await leaveOrganization(db, { orgId: ORG, userId: MEMBER });

    expect(left).toMatchObject({ ok: true, organization: { role: "admin" } });
    expect(await getAccountOrganization(db, MEMBER)).toEqual(left.ok && left.organization);
    // The leaver's unshared chat (and its question) and its notification went; its shared chat
    // stayed with its question, and the admin's chat, question and notification are untouched.
    expect(await rowsOfMember(ORG, MEMBER)).toEqual({
      ...NOTHING,
      sharedChats: 1,
      sharedMessages: 1,
    });
    expect(await rowsOfMember(ORG, ADMIN)).toEqual(CHAT_AND_NOTICE);
    const after = await rowsOf(ORG);
    expect(after.chat_sessions).toBe(before.chat_sessions! - 1);
    expect(after.chat_messages).toBe(before.chat_messages! - 1);
    expect(after.notifications).toBe(before.notifications! - 1);
    // What the Organization owns stays: its repositories, wikis and runs.
    expect(after.workspace_repos).toBe(before.workspace_repos);
    expect(after.generation_runs).toBe(before.generation_runs);
    // The shared chat is still the Organization's, under RLS as before.
    expect(
      await withOrgContext(db, ORG, (tx) =>
        tx
          .select({ id: chatSessions.id })
          .from(chatSessions)
          .where(eq(chatSessions.id, sharedChat.id)),
      ),
    ).toEqual([{ id: sharedChat.id }]);
  });

  it("lets an admin leave while another admin remains", async () => {
    await seedMember(MEMBER, ORG, "admin");

    const left = await leaveOrganization(db, { orgId: ORG, userId: ADMIN });

    expect(left).toMatchObject({ ok: true, organization: { role: "admin" } });
    expect((await getAccountOrganization(db, ADMIN))?.id).not.toBe(ORG);
    expect(await getAccountOrganization(db, MEMBER)).toEqual({ id: ORG, name: ORG, role: "admin" });
  });

  it("refuses the last admin while others remain, and the only member", async () => {
    expect(await leaveOrganization(db, { orgId: ORG, userId: ADMIN })).toEqual({
      ok: false,
      reason: "last_admin",
    });
    expect(await leaveOrganization(db, { orgId: OTHER_ORG, userId: OTHER_ADMIN })).toEqual({
      ok: false,
      reason: "only_member",
    });
    expect(await leaveOrganization(db, { orgId: ORG, userId: OTHER_ADMIN })).toEqual({
      ok: false,
      reason: "not_member",
    });
    expect((await getAccountOrganization(db, ADMIN))?.id).toBe(ORG);
  });
});

describe("removeMember", () => {
  it("takes a member out, as leaving does, and gives them a new Organization", async () => {
    await seedChatAndNotice(ORG, MEMBER);
    await seedChatAndNotice(ORG, ADMIN);
    expect(await rowsOfMember(ORG, MEMBER)).toEqual(CHAT_AND_NOTICE);

    expect(await removeMember(db, { orgId: ORG, by: ADMIN, userId: MEMBER })).toEqual({
      ok: true,
    });
    const after = await getAccountOrganization(db, MEMBER);
    expect(after).toMatchObject({ role: "admin" });
    expect(after?.id).not.toBe(ORG);
    expect(await db.select().from(member).where(eq(member.organizationId, ORG))).toHaveLength(1);
    // The removed member's chat, question and notification went; the admin's stayed.
    expect(await rowsOfMember(ORG, MEMBER)).toEqual(NOTHING);
    expect(await rowsOfMember(ORG, ADMIN)).toEqual(CHAT_AND_NOTICE);
  });

  it("refuses a member, an admin removing itself, and someone who is no member", async () => {
    expect(await removeMember(db, { orgId: ORG, by: MEMBER, userId: ADMIN })).toEqual({
      ok: false,
      reason: "forbidden_role",
    });
    expect(await removeMember(db, { orgId: ORG, by: ADMIN, userId: ADMIN })).toEqual({
      ok: false,
      reason: "self",
    });
    expect(await removeMember(db, { orgId: ORG, by: ADMIN, userId: OTHER_ADMIN })).toEqual({
      ok: false,
      reason: "not_member",
    });
  });
});

describe("a membership change during a deletion", () => {
  /** Resolves once lockMembers' lock of the Organization's row waits for another session. */
  async function untilOrganizationLockWaits(): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const [row] = await db.execute<{ waiting: number }>(sql`
        SELECT count(*)::int AS waiting
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND pid <> pg_backend_pid()
          AND wait_event_type = 'Lock'
          AND query ILIKE '%from "organization"%for no key update%'
      `);
      if ((row?.waiting ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("leaving did not wait for the Organization's row within 10 s");
  }

  /**
   * Locks ORG's row FOR UPDATE, as deleteOrgRows does first, starts MEMBER's leave, checks the
   * leave waits for that lock, then runs `thenInHolder` in the holder's transaction and commits.
   * Answers what the leave answered once the holder committed.
   */
  async function leaveDuringLock(
    thenInHolder: (tx: DbTx) => Promise<unknown>,
  ): Promise<Awaited<ReturnType<typeof leaveOrganization>>> {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    let failed!: (error: unknown) => void;
    const holding = new Promise<void>((resolve, reject) => {
      locked = resolve;
      failed = reject;
    });
    const holder = db.transaction(async (tx) => {
      await setOrgContext(tx, ORG);
      await tx
        .select({ id: organization.id })
        .from(organization)
        .where(eq(organization.id, ORG))
        .for("update");
      locked();
      await released;
      await thenInHolder(tx);
    });
    // Settles `holding` when the holder fails before it locks, so the test fails rather than hang.
    void holder.catch(failed);
    await holding;
    const leaving = leaveOrganization(db, { orgId: ORG, userId: MEMBER });
    // Observed at once: a leave that fails before it waits is reported as that failure, rather
    // than as the wait's timeout beside an unhandled rejection.
    let leaveFailure: unknown;
    void leaving.catch((error: unknown) => {
      leaveFailure = error;
    });
    try {
      await untilOrganizationLockWaits();
    } catch (error) {
      throw leaveFailure ?? error;
    } finally {
      release();
    }
    await holder;
    return leaving;
  }

  it("waits for the lock a deletion takes on the Organization's row, then leaves", async () => {
    const left = await leaveDuringLock(() => Promise.resolve());

    expect(left).toMatchObject({ ok: true, organization: { role: "admin" } });
    expect((await getAccountOrganization(db, MEMBER))?.id).not.toBe(ORG);
  });

  it("finds no membership to leave once the deletion it waited for commits", async () => {
    const left = await leaveDuringLock((tx) => deleteOrgRows(tx, ORG));

    expect(left).toEqual({ ok: false, reason: "not_member" });
    expect(await db.select().from(organization).where(eq(organization.id, ORG))).toEqual([]);
  });
});
