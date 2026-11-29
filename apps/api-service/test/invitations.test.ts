import { DrizzleQueryError, and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  INVITATION_TTL_MS,
  acceptInvitation,
  cancelInvitation,
  declineInvitation,
  ensureAccountOrganization,
  inviteToOrganization,
  listInvitationsFor,
  listOrgInvitations,
  reviewInvitation,
  type AcceptResult,
} from "../src/auth/invitations.js";
import { deleteOrgRows } from "../src/auth/org-deletion.js";
import {
  changeMemberRole,
  createOwnOrganization,
  dropMembership,
  getAccountOrganization,
  leaveOrganization,
  lockMembers,
  removeMember,
  type AccountOrganization,
} from "../src/auth/organizations.js";
import { member, organization, user } from "../src/db/auth-schema.js";
import { setOrgContext, withOrgContext, type Db, type DbTx } from "../src/db/client.js";
import { violatedConstraint } from "../src/db/query-error.js";
import { chatSessions, orgInvitations, workspaceRepos } from "../src/db/schema.js";
import { createChatSession } from "../src/qa/sessions.js";
import {
  resetTestDb,
  seedGithubIdentity,
  seedMember,
  seedOrganizations,
  seedUser,
  setupTestDb,
} from "./helpers/test-db.js";
import { insertRepo, publishWiki } from "./helpers/wiki-fixture.js";

/** The inviting Organization. */
const ORG = "org_invite";
const ADMIN = "user_invite_admin";
const MEMBER = "user_invite_member";
/** The invited GitHub account's id, and the account that signs in with it. */
const INVITED_GITHUB_ID = "2002";
const INVITED = "user_invite_invited";
/** Another account, with another GitHub id: an invitation is not theirs. */
const STRANGER = "user_invite_stranger";
/** A second Organization with two members, from which INVITED may leave. */
const TEAM = "org_invite_team";
const TEAM_ADMIN = "user_invite_team_admin";

let db: Db;
let close: () => Promise<void>;

async function invite(role: "admin" | "member" = "member", by = ADMIN, now?: Date) {
  const result = await inviteToOrganization(db, {
    orgId: ORG,
    by,
    githubId: INVITED_GITHUB_ID,
    githubLogin: "invited-gh",
    role,
    now,
  });
  if (!result.ok) throw new Error(`invite refused: ${result.reason}`);
  return result.invitation;
}

/** The Organization INVITED belongs to now, by id. */
async function invitedOrgId(): Promise<string | null> {
  return (await getAccountOrganization(db, INVITED))?.id ?? null;
}

/** Gives INVITED its own Organization, `withContent` holding a Workspace entry. */
async function ownOrganization(withContent: boolean): Promise<string> {
  const own = await db.transaction((tx) => createOwnOrganization(tx, INVITED));
  if (withContent) {
    const repoId = await insertRepo(db, {
      fullName: "acme/invited-own",
      visibility: "public",
      orgs: [own.id],
    });
    await publishWiki(db, { repoId, orgId: null });
  }
  return own.id;
}

/** The Organizations INVITED has a member row in, by id. */
async function invitedMemberships(): Promise<string[]> {
  const rows = await db
    .select({ orgId: member.organizationId })
    .from(member)
    .where(eq(member.userId, INVITED));
  return rows.map((row) => row.orgId);
}

/** The Organization's members, by user id, sorted. */
async function membersOf(orgId: string): Promise<string[]> {
  const rows = await db
    .select({ userId: member.userId })
    .from(member)
    .where(eq(member.organizationId, orgId));
  return rows.map((row) => row.userId).sort();
}

/** How an Organization's row lock reads in pg_stat_activity, the accept's and lockMembers' alike. */
const ORGANIZATION_LOCK = '%from "organization"%for no key update%';
/** How a member row's insert reads in pg_stat_activity. */
const MEMBER_INSERT = '%insert into "member"%';

/** Resolves once another session's query matching `pattern` (ILIKE) waits for a lock. */
async function untilQueryWaits(pattern: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const [row] = await db.execute<{ waiting: number }>(sql`
      SELECT count(*)::int AS waiting
      FROM pg_stat_activity
      WHERE datname = current_database()
        AND pid <> pg_backend_pid()
        AND wait_event_type = 'Lock'
        AND query ILIKE ${pattern}
    `);
    if ((row?.waiting ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`no query like ${pattern} waited for a lock within 10 s`);
}

/** Rejects when `work` has not settled within 10 s, so a holder never keeps its locks for good. */
async function withinTenSeconds<T>(work: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not finish within 10 s`)), 10_000);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs `racing` while a holder transaction keeps the locks `hold` takes: checks `racing` waits
 * for a lock in a query like `waitsIn`, then runs `then` in the holder's transaction (another
 * call may run to its end meanwhile) and commits. Answers what `racing` answered after that.
 * When `racing` never waits, the holder rolls back without running `then`.
 */
async function whileHolding<T>(input: {
  hold: (tx: DbTx) => Promise<unknown>;
  racing: () => Promise<T>;
  waitsIn: string;
  then?: (tx: DbTx) => Promise<unknown>;
}): Promise<T> {
  let release!: (waited: boolean) => void;
  const released = new Promise<boolean>((resolve) => (release = resolve));
  let locked!: () => void;
  let failed!: (error: unknown) => void;
  const holding = new Promise<void>((resolve, reject) => {
    locked = resolve;
    failed = reject;
  });
  const holder = db.transaction(async (tx) => {
    await input.hold(tx);
    locked();
    if (!(await released)) throw new Error("the racing call never waited for the holder");
    await withinTenSeconds(input.then?.(tx) ?? Promise.resolve(), "the holder's work");
  });
  // Settles `holding` when the holder fails before it locks, so the test fails rather than hang.
  void holder.catch(failed);
  await holding;
  const racing = input.racing();
  // Observed at once: a call that fails before it waits is reported as that failure, rather
  // than as the wait's timeout beside an unhandled rejection.
  let racingFailure: unknown;
  void racing.catch((error: unknown) => {
    racingFailure = error;
  });
  let waited = false;
  try {
    await untilQueryWaits(input.waitsIn);
    waited = true;
  } catch (error) {
    throw racingFailure ?? error;
  } finally {
    release(waited);
  }
  await holder;
  return racing;
}

/** Locks the Organization's row in the holder's transaction, in its org context. */
function lockOrganization(orgId: string, strength: "update" | "no key update") {
  return async (tx: DbTx): Promise<void> => {
    await setOrgContext(tx, orgId);
    await tx
      .select({ id: organization.id })
      .from(organization)
      .where(eq(organization.id, orgId))
      .for(strength);
  };
}

beforeAll(() => {
  ({ db, close } = setupTestDb());
});

beforeEach(async () => {
  await resetTestDb();
  await seedOrganizations([ORG, TEAM]);
  await seedUser(ADMIN, [ORG]);
  await seedMember(MEMBER, ORG, "member");
  await seedUser(TEAM_ADMIN, [TEAM]);
  await seedUser(INVITED);
  await seedUser(STRANGER);
  await seedGithubIdentity(ADMIN, "1001");
  await seedGithubIdentity(MEMBER, "1002");
  await seedGithubIdentity(INVITED, INVITED_GITHUB_ID);
  await seedGithubIdentity(STRANGER, "3003");
});

afterAll(async () => {
  await close();
});

describe("inviteToOrganization", () => {
  it("stores an invitation for seven days, which the Organization's admins list", async () => {
    const now = new Date("2020-11-21T10:00:00Z");
    const invitation = await invite("member", ADMIN, now);

    expect(invitation).toMatchObject({ githubLogin: "invited-gh", role: "member" });
    expect(invitation.expiresAt.getTime() - now.getTime()).toBe(INVITATION_TTL_MS);
    expect(INVITATION_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
    // Sent in 2020, it has expired by the real clock: not listed. Sent again now, it is pending.
    expect(await listOrgInvitations(db, ORG)).toEqual([]);
    const fresh = await invite();
    expect(fresh.inviterName).toBe(ADMIN);
    expect(await listOrgInvitations(db, ORG)).toEqual([fresh]);
  });

  it("replaces a pending invitation to the same GitHub account", async () => {
    await invite("member");
    const second = await invite("admin");
    const rows = await db
      .select()
      .from(orgInvitations)
      .where(eq(orgInvitations.organizationId, ORG));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: second.id, role: "admin" });
  });

  it("refuses a member, and a GitHub account already in the Organization", async () => {
    expect(
      await inviteToOrganization(db, {
        orgId: ORG,
        by: MEMBER,
        githubId: INVITED_GITHUB_ID,
        githubLogin: "invited-gh",
        role: "member",
      }),
    ).toEqual({ ok: false, reason: "forbidden_role" });
    expect(
      await inviteToOrganization(db, {
        orgId: ORG,
        by: ADMIN,
        githubId: "1002",
        githubLogin: "member-gh",
        role: "admin",
      }),
    ).toEqual({ ok: false, reason: "already_member" });
    expect(await db.select().from(orgInvitations)).toEqual([]);
  });
});

describe("cancelInvitation", () => {
  it("lets an admin cancel, and refuses a member and anything that is not the Organization's", async () => {
    const invitation = await invite();
    const input = { orgId: ORG, invitationId: invitation.id };
    expect(await cancelInvitation(db, { ...input, by: MEMBER })).toBe("forbidden_role");
    expect(await cancelInvitation(db, { ...input, orgId: TEAM, by: TEAM_ADMIN })).toBe("not_found");
    expect(await cancelInvitation(db, { ...input, invitationId: "not-a-uuid", by: ADMIN })).toBe(
      "not_found",
    );
    expect(await cancelInvitation(db, { ...input, by: ADMIN })).toBe("cancelled");
    expect(await listOrgInvitations(db, ORG)).toEqual([]);
  });
});

describe("listInvitationsFor", () => {
  it("lists the invitations open to the account's GitHub id, whatever its username now", async () => {
    const invitation = await invite();
    // The account was renamed on GitHub since: the invitation goes by its id.
    await db.update(user).set({ githubLogin: "renamed-gh" }).where(eq(user.id, INVITED));

    expect(await listInvitationsFor(db, INVITED)).toEqual([
      {
        id: invitation.id,
        organizationId: ORG,
        organizationName: ORG,
        role: "member",
        inviterName: ADMIN,
        expiresAt: invitation.expiresAt,
      },
    ]);
    expect(await listInvitationsFor(db, STRANGER)).toEqual([]);
  });

  it("leaves out an expired invitation", async () => {
    await invite("member", ADMIN, new Date(Date.now() - INVITATION_TTL_MS - 1_000));
    expect(await listInvitationsFor(db, INVITED)).toEqual([]);
    expect(await listOrgInvitations(db, ORG)).toEqual([]);
  });
});

describe("reviewInvitation", () => {
  it("says what accepting does to the account's current Organization", async () => {
    const { id } = await invite();
    expect((await reviewInvitation(db, INVITED, id))?.outcome).toEqual({ kind: "join" });

    const own = await ownOrganization(false);
    expect((await reviewInvitation(db, INVITED, id))?.outcome).toMatchObject({
      kind: "discard",
      organization: { id: own },
    });

    const repoId = await insertRepo(db, { fullName: "acme/x", visibility: "public", orgs: [own] });
    expect(repoId).toBeDefined();
    expect((await reviewInvitation(db, INVITED, id))?.outcome).toMatchObject({
      kind: "delete",
      organization: { id: own },
      inventory: { repositories: 1 },
    });
  });

  it("is leave in an Organization with other members, and last_admin for its last admin", async () => {
    const { id } = await invite();
    await seedMember(INVITED, TEAM, "member");
    expect((await reviewInvitation(db, INVITED, id))?.outcome).toMatchObject({ kind: "leave" });
    await seedMember(INVITED, TEAM, "admin");
    await seedMember(TEAM_ADMIN, TEAM, "member");
    expect((await reviewInvitation(db, INVITED, id))?.outcome).toMatchObject({
      kind: "last_admin",
    });
  });

  it("is null for another account, an expired invitation and an unknown id", async () => {
    const { id } = await invite();
    expect(await reviewInvitation(db, STRANGER, id)).toBeNull();
    expect(await reviewInvitation(db, INVITED, "not-a-uuid")).toBeNull();
    await db.update(orgInvitations).set({ expiresAt: new Date(Date.now() - 1_000) });
    expect(await reviewInvitation(db, INVITED, id)).toBeNull();
  });
});

describe("acceptInvitation", () => {
  it("makes someone new a member with the invitation's role, once", async () => {
    const { id } = await invite("admin");
    expect(await acceptInvitation(db, { userId: INVITED, invitationId: id })).toEqual({
      ok: true,
      organization: { id: ORG, name: ORG, role: "admin" },
      deleted: null,
    });
    expect(await getAccountOrganization(db, INVITED)).toEqual({
      id: ORG,
      name: ORG,
      role: "admin",
    });
    expect(await acceptInvitation(db, { userId: INVITED, invitationId: id })).toEqual({
      ok: false,
      reason: "not_found",
    });
  });

  it("discards the account's empty Organization in one click", async () => {
    const own = await ownOrganization(false);
    const { id } = await invite();
    expect(await acceptInvitation(db, { userId: INVITED, invitationId: id })).toMatchObject({
      ok: true,
      deleted: own,
    });
    expect(await invitedOrgId()).toBe(ORG);
    expect(await db.select().from(organization).where(eq(organization.id, own))).toEqual([]);
  });

  it("deletes the account's Organization with content once its name is typed", async () => {
    const own = await ownOrganization(true);
    const { id } = await invite();
    // A delete the caller did not prepare is refused whatever was typed.
    expect(await acceptInvitation(db, { userId: INVITED, invitationId: id })).toEqual({
      ok: false,
      reason: "outcome_changed",
    });
    for (const confirm of [undefined, "", "not its name"]) {
      expect(
        await acceptInvitation(db, { userId: INVITED, invitationId: id, confirm, deleting: own }),
      ).toEqual({
        ok: false,
        reason: "confirmation_required",
      });
    }
    expect(await invitedOrgId()).toBe(own);

    const [row] = await db
      .select({ name: organization.name })
      .from(organization)
      .where(eq(organization.id, own));
    // The right name is not enough: only the Organization the caller stopped is deleted.
    for (const deleting of [undefined, null, TEAM]) {
      expect(
        await acceptInvitation(db, {
          userId: INVITED,
          invitationId: id,
          confirm: row!.name,
          deleting,
        }),
      ).toEqual({ ok: false, reason: "outcome_changed" });
    }
    expect(await invitedOrgId()).toBe(own);
    expect(await db.select().from(organization).where(eq(organization.id, own))).toHaveLength(1);

    expect(
      await acceptInvitation(db, {
        userId: INVITED,
        invitationId: id,
        confirm: row!.name,
        deleting: own,
      }),
    ).toMatchObject({ ok: true, deleted: own });
    expect(await invitedOrgId()).toBe(ORG);
    expect(await db.select().from(organization).where(eq(organization.id, own))).toEqual([]);
    expect(
      await withOrgContext(db, own, (tx) =>
        tx.select().from(workspaceRepos).where(eq(workspaceRepos.orgId, own)),
      ),
    ).toEqual([]);
  });

  it("leaves an Organization with other members, deleting the account's unshared chats there", async () => {
    await seedMember(INVITED, TEAM, "member");
    const repoId = await insertRepo(db, {
      fullName: "acme/team",
      visibility: "public",
      orgs: [TEAM],
    });
    const revisionId = await publishWiki(db, { repoId, orgId: null });
    await createChatSession(db, { orgId: TEAM, userId: INVITED, repoId, revisionId });
    const { id } = await invite();

    expect(await acceptInvitation(db, { userId: INVITED, invitationId: id })).toMatchObject({
      ok: true,
    });
    expect(await invitedOrgId()).toBe(ORG);
    expect(await db.select().from(member).where(eq(member.organizationId, TEAM))).toHaveLength(1);
    expect(
      await withOrgContext(db, TEAM, (tx) =>
        tx.select().from(chatSessions).where(eq(chatSessions.userId, INVITED)),
      ),
    ).toEqual([]);
  });

  it("refuses the last admin of an Organization with other members, changing nothing", async () => {
    await seedMember(INVITED, TEAM, "admin");
    await seedMember(TEAM_ADMIN, TEAM, "member");
    const { id } = await invite();
    expect(await acceptInvitation(db, { userId: INVITED, invitationId: id })).toEqual({
      ok: false,
      reason: "last_admin",
    });
    expect(await invitedOrgId()).toBe(TEAM);
    expect(await listInvitationsFor(db, INVITED)).toHaveLength(1);
  });

  it("refuses another account and an expired invitation", async () => {
    const { id } = await invite();
    expect(await acceptInvitation(db, { userId: STRANGER, invitationId: id })).toEqual({
      ok: false,
      reason: "not_found",
    });
    await db.execute(sql`UPDATE org_invitations SET expires_at = now() - interval '1 second'`);
    expect(await acceptInvitation(db, { userId: INVITED, invitationId: id })).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(await invitedOrgId()).toBeNull();
  });
});

describe("acceptInvitation under concurrency", () => {
  const accept = (invitationId: string) => () =>
    acceptInvitation(db, { userId: INVITED, invitationId });

  it("waits for a deletion of the inviting Organization, then answers not_found", async () => {
    const own = await ownOrganization(false);
    const { id } = await invite();

    const accepted = await whileHolding({
      // The lock deleteOrgRows takes first, then the deletion itself.
      hold: lockOrganization(ORG, "update"),
      racing: accept(id),
      waitsIn: ORGANIZATION_LOCK,
      then: (tx) => deleteOrgRows(tx, ORG),
    });

    expect(accepted).toEqual({ ok: false, reason: "not_found" });
    expect(await invitedMemberships()).toEqual([own]);
    expect(await db.select().from(organization).where(eq(organization.id, ORG))).toEqual([]);
  });

  it("decides again when the account is removed meanwhile: it discards the Organization the removal gave it, and joins", async () => {
    await seedMember(INVITED, TEAM, "member");
    const { id } = await invite();

    const accepted = await whileHolding({
      hold: async (tx) => {
        await setOrgContext(tx, TEAM);
        await lockMembers(tx, TEAM);
      },
      racing: accept(id),
      waitsIn: ORGANIZATION_LOCK,
      // What removeMember does under that lock.
      then: async (tx) => {
        await dropMembership(tx, TEAM, INVITED);
        await createOwnOrganization(tx, INVITED);
      },
    });

    // The accept found the account gone from TEAM, decided again on the empty Organization the
    // removal gave it (discarded in one click), and joined ORG: one Organization, TEAM untouched.
    expect(accepted).toMatchObject({
      ok: true,
      organization: { id: ORG, name: ORG, role: "member" },
    });
    expect(accepted.ok && accepted.deleted).toEqual(expect.stringMatching(/\S/));
    expect(await invitedMemberships()).toEqual([ORG]);
    expect(await membersOf(TEAM)).toEqual([TEAM_ADMIN]);
    const orgIds = await db.select({ id: organization.id }).from(organization);
    expect(orgIds.map((row) => row.id).sort()).toEqual([ORG, TEAM]);
  });

  it("joins one Organization when an account with none accepts two invitations at once", async () => {
    const first = await invite();
    const second = await inviteToOrganization(db, {
      orgId: TEAM,
      by: TEAM_ADMIN,
      githubId: INVITED_GITHUB_ID,
      githubLogin: "invited-gh",
      role: "member",
    });
    if (!second.ok) throw new Error(`invite refused: ${second.reason}`);

    let teamAccepted: AcceptResult | undefined;
    const orgAccepted = await whileHolding({
      hold: lockOrganization(ORG, "no key update"),
      racing: accept(first.id),
      waitsIn: ORGANIZATION_LOCK,
      // The other accept runs to its end while the first waits for ORG's row.
      then: async () => {
        teamAccepted = await accept(second.invitation.id)();
      },
    });

    expect(teamAccepted).toEqual({
      ok: true,
      organization: { id: TEAM, name: TEAM, role: "member" },
      deleted: null,
    });
    // The first finds the account in TEAM once it holds the locks, and decides again: it leaves
    // TEAM, where it is not the last admin, and joins ORG. Nothing throws, one Organization left.
    expect(orgAccepted).toEqual({
      ok: true,
      organization: { id: ORG, name: ORG, role: "member" },
      deleted: null,
    });
    expect(await invitedMemberships()).toEqual([ORG]);
    expect(await membersOf(TEAM)).toEqual([TEAM_ADMIN]);
    expect(await listInvitationsFor(db, INVITED)).toEqual([]);
  });

  it("answers not_found when the invitation is cancelled while the accept waits for its locks", async () => {
    const { id } = await invite();

    let cancelled: string | undefined;
    const accepted = await whileHolding({
      hold: lockOrganization(ORG, "no key update"),
      racing: accept(id),
      waitsIn: ORGANIZATION_LOCK,
      then: async () => {
        cancelled = await cancelInvitation(db, { orgId: ORG, by: ADMIN, invitationId: id });
      },
    });

    expect(cancelled).toBe("cancelled");
    expect(accepted).toEqual({ ok: false, reason: "not_found" });
    expect(await invitedMemberships()).toEqual([]);
    expect(await membersOf(ORG)).toEqual([ADMIN, MEMBER].sort());
  });
});

describe("an invitation and its inviter's authority", () => {
  /**
   * Makes MEMBER a second admin of ORG, who invites INVITED as an admin, beside ADMIN's
   * invitation of STRANGER. Answers MEMBER's invitation's id.
   */
  async function inviteBySecondAdmin(): Promise<string> {
    await seedMember(MEMBER, ORG, "admin");
    const { id } = await invite("admin", MEMBER);
    const admins = await inviteToOrganization(db, {
      orgId: ORG,
      by: ADMIN,
      githubId: "3003",
      githubLogin: "stranger-gh",
      role: "member",
    });
    if (!admins.ok) throw new Error(`invite refused: ${admins.reason}`);
    return id;
  }

  /** MEMBER's invitation can no longer be accepted; ADMIN's is still pending. */
  async function expectOnlyAdminsInvitation(id: string): Promise<void> {
    expect(await listInvitationsFor(db, INVITED)).toEqual([]);
    expect(await acceptInvitation(db, { userId: INVITED, invitationId: id })).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(await invitedOrgId()).toBeNull();
    expect((await listOrgInvitations(db, ORG)).map((row) => row.githubLogin)).toEqual([
      "stranger-gh",
    ]);
  }

  it("goes when its inviter leaves", async () => {
    const id = await inviteBySecondAdmin();
    expect(await leaveOrganization(db, { orgId: ORG, userId: MEMBER })).toMatchObject({
      ok: true,
    });
    await expectOnlyAdminsInvitation(id);
  });

  it("goes when its inviter is removed", async () => {
    const id = await inviteBySecondAdmin();
    expect(await removeMember(db, { orgId: ORG, by: ADMIN, userId: MEMBER })).toEqual({
      ok: true,
    });
    await expectOnlyAdminsInvitation(id);
  });

  it("goes when its inviter stops being an admin", async () => {
    const id = await inviteBySecondAdmin();
    expect(
      await changeMemberRole(db, { orgId: ORG, by: ADMIN, userId: MEMBER, role: "member" }),
    ).toEqual({ ok: true });
    await expectOnlyAdminsInvitation(id);
  });

  it("goes when its inviter leaves by accepting another Organization's invitation", async () => {
    // INVITED is an admin of TEAM beside TEAM_ADMIN, and invites STRANGER there.
    await seedMember(INVITED, TEAM, "admin");
    const teams = await inviteToOrganization(db, {
      orgId: TEAM,
      by: INVITED,
      githubId: "3003",
      githubLogin: "stranger-gh",
      role: "admin",
    });
    if (!teams.ok) throw new Error(`invite refused: ${teams.reason}`);
    const { id } = await invite();

    expect(await acceptInvitation(db, { userId: INVITED, invitationId: id })).toMatchObject({
      ok: true,
      organization: { id: ORG },
    });
    expect(await listInvitationsFor(db, STRANGER)).toEqual([]);
    expect(await listOrgInvitations(db, TEAM)).toEqual([]);
  });

  it("is refused when its inviter's demotion commits while the invite waits for the members", async () => {
    await seedMember(MEMBER, ORG, "admin");

    const invited = await whileHolding({
      // The lock changeMemberRole holds while it demotes ADMIN.
      hold: (tx) => lockMembers(tx, ORG),
      racing: () =>
        inviteToOrganization(db, {
          orgId: ORG,
          by: ADMIN,
          githubId: INVITED_GITHUB_ID,
          githubLogin: "invited-gh",
          role: "admin",
        }),
      waitsIn: ORGANIZATION_LOCK,
      then: (tx) =>
        tx
          .update(member)
          .set({ role: "member" })
          .where(and(eq(member.organizationId, ORG), eq(member.userId, ADMIN))),
    });

    expect(invited).toEqual({ ok: false, reason: "forbidden_role" });
    expect(await db.select().from(orgInvitations)).toEqual([]);
  });
});

describe("ensureAccountOrganization", () => {
  it("creates the account's own Organization when it has none and no invitation waits", async () => {
    const created = await ensureAccountOrganization(db, STRANGER);
    expect(created.organization).toMatchObject({ role: "admin" });
    expect(created.invitations).toEqual([]);
    expect(await ensureAccountOrganization(db, STRANGER)).toEqual(created);
  });

  it("creates none while an invitation waits for the account's answer", async () => {
    const { id } = await invite();
    const ensured = await ensureAccountOrganization(db, INVITED);
    expect(ensured.organization).toBeNull();
    expect(ensured.invitations.map((invitation) => invitation.id)).toEqual([id]);
    expect(await invitedOrgId()).toBeNull();
  });

  it("creates one Organization when asked twice at once", async () => {
    let holders: AccountOrganization | undefined;
    const ensured = await whileHolding({
      // The other request has created the account's Organization and not committed yet.
      hold: async (tx) => {
        holders = await createOwnOrganization(tx, STRANGER);
      },
      racing: () => ensureAccountOrganization(db, STRANGER),
      // Its own member row waits on member_user_uq for the holder's.
      waitsIn: MEMBER_INSERT,
    });

    expect(holders).toBeDefined();
    expect(ensured.organization).toEqual(holders);
    expect(await db.select().from(member).where(eq(member.userId, STRANGER))).toHaveLength(1);
    // The loser's Organization row rolled back with its member row.
    expect(await db.select({ id: organization.id }).from(organization)).toHaveLength(3);
  });
});

describe("violatedConstraint", () => {
  it("names the constraint a failed query violated, through a wrapped cause", async () => {
    let failure: unknown;
    try {
      await db.insert(member).values({
        id: "second-membership",
        organizationId: TEAM,
        userId: ADMIN,
        role: "member",
        createdAt: new Date(),
      });
    } catch (error) {
      failure = error;
    }
    expect(violatedConstraint(failure)).toBe("member_user_uq");
    expect(violatedConstraint(new Error("while joining", { cause: failure }))).toBe(
      "member_user_uq",
    );
  });

  it("is null for a plain Error, and for a failed query that names no constraint", () => {
    expect(violatedConstraint(new Error("not a query"))).toBeNull();
    expect(violatedConstraint("not an error")).toBeNull();
    const refused = new DrizzleQueryError("select 1", [], new Error("connection refused"));
    expect(violatedConstraint(new Error("wrapped", { cause: refused }))).toBeNull();
  });
});

describe("declineInvitation", () => {
  it("deletes the invitation, and gives someone new their own Organization once none is left", async () => {
    const { id } = await invite();
    expect(await declineInvitation(db, { userId: INVITED, invitationId: id })).toMatchObject({
      declined: true,
      organization: { role: "admin" },
    });
    expect(await listOrgInvitations(db, ORG)).toEqual([]);
    expect(await declineInvitation(db, { userId: INVITED, invitationId: id })).toMatchObject({
      declined: false,
    });
  });

  it("keeps someone new without an Organization while another invitation waits", async () => {
    const { id } = await invite();
    await inviteToOrganization(db, {
      orgId: TEAM,
      by: TEAM_ADMIN,
      githubId: INVITED_GITHUB_ID,
      githubLogin: "invited-gh",
      role: "member",
    });
    expect(await declineInvitation(db, { userId: INVITED, invitationId: id })).toEqual({
      declined: true,
      organization: null,
    });
  });
});
