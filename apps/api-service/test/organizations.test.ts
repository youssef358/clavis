import { organizationName } from "@clavis/shared";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  changeMemberRole,
  createOwnOrganization,
  getAccountOrganization,
  listMembers,
  ownOrganizationName,
  renameOrganization,
} from "../src/auth/organizations.js";
import { member, organization, user } from "../src/db/auth-schema.js";
import type { Db } from "../src/db/client.js";
import {
  resetTestDb,
  seedMember,
  seedOrganizations,
  seedUser,
  setupTestDb,
} from "./helpers/test-db.js";

const ORG = "org_members";
const OTHER_ORG = "org_members_other";
/** ORG's first admin. */
const ADMIN = "user_members_admin";
const MEMBER = "user_members_member";
/** OTHER_ORG's admin, who has no say in ORG. */
const OTHER_ADMIN = "user_members_other_admin";
/** An account that belongs to no Organization yet. */
const LONER = "user_members_loner";
/** A second admin of ORG, for the test that races two admins. */
const MEMBER2 = "user_members_member2";

let db: Db;
let close: () => Promise<void>;

/** Sets an account's GitHub username, as a sign-in writes it. */
async function signedInAs(userId: string, githubLogin: string | null): Promise<void> {
  await db.update(user).set({ githubLogin }).where(eq(user.id, userId));
}

beforeAll(() => {
  ({ db, close } = setupTestDb());
});

beforeEach(async () => {
  await resetTestDb();
  await seedOrganizations([ORG, OTHER_ORG]);
  await seedUser(ADMIN, [ORG]);
  await seedMember(MEMBER, ORG, "member");
  await seedUser(OTHER_ADMIN, [OTHER_ORG]);
  await seedUser(LONER);
});

afterAll(async () => {
  await close();
});

describe("getAccountOrganization", () => {
  it("is the account's one Organization, with its role there", async () => {
    expect(await getAccountOrganization(db, ADMIN)).toEqual({ id: ORG, name: ORG, role: "admin" });
    expect(await getAccountOrganization(db, MEMBER)).toEqual({
      id: ORG,
      name: ORG,
      role: "member",
    });
  });

  it("is null for an account that belongs to none", async () => {
    expect(await getAccountOrganization(db, LONER)).toBeNull();
  });
});

describe("ownOrganizationName", () => {
  it("is the GitHub username, else the account's name", () => {
    expect(ownOrganizationName({ name: "Ada Lovelace", githubLogin: "ada" })).toBe("ada");
    expect(ownOrganizationName({ name: "Ada Lovelace", githubLogin: null })).toBe("Ada Lovelace");
    expect(ownOrganizationName({ name: " ", githubLogin: " " })).toBe("My Organization");
  });

  it("keeps at most 100 UTF-16 code units, never half of a character", () => {
    const name = ownOrganizationName({ name: "😀".repeat(150), githubLogin: null });
    expect(name).toHaveLength(100);
    expect(name).toBe("😀".repeat(50));
    const odd = ownOrganizationName({ name: "a" + "😀".repeat(80), githubLogin: null });
    expect(odd).toBe("a" + "😀".repeat(49));
    expect(odd).toHaveLength(99);
  });

  it("drops a space that falls at the cut", () => {
    const name = ownOrganizationName({ name: "a".repeat(99) + " b", githubLogin: null });
    expect(name).toBe("a".repeat(99));
  });

  it("always gives a name the Organization name schema takes", () => {
    const accounts = [
      { name: "x", githubLogin: "😀".repeat(150) },
      { name: "a".repeat(99) + " b", githubLogin: null },
      { name: " ", githubLogin: " " },
    ];
    for (const account of accounts) {
      const name = ownOrganizationName(account);
      expect(organizationName.parse(name)).toBe(name);
    }
    expect(ownOrganizationName({ name: " ", githubLogin: " " })).toBe("My Organization");
  });
});

describe("createOwnOrganization", () => {
  it("makes the account the admin of a new Organization named after its GitHub username", async () => {
    await signedInAs(LONER, "loner-gh");
    const created = await db.transaction((tx) => createOwnOrganization(tx, LONER));

    expect(created).toMatchObject({ name: "loner-gh", role: "admin" });
    expect(await getAccountOrganization(db, LONER)).toEqual(created);
    const [row] = await db.select().from(organization).where(eq(organization.id, created.id));
    expect(row).toMatchObject({ name: "loner-gh", slug: created.id });
  });

  it("is refused for an account that already belongs to one", async () => {
    const before = await db.select().from(organization);
    const error = await db
      .transaction((tx) => createOwnOrganization(tx, ADMIN))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as { cause?: { constraint_name?: string } }).cause?.constraint_name).toBe(
      "member_user_uq",
    );
    expect(await db.select().from(organization)).toHaveLength(before.length);
    expect(await db.select().from(member).where(eq(member.userId, ADMIN))).toHaveLength(1);
  });
});

describe("listMembers", () => {
  it("lists the members in the order they joined, with their GitHub usernames and roles", async () => {
    await signedInAs(ADMIN, "ada");
    expect(
      (await listMembers(db, ORG)).map(({ userId, name, githubLogin, role, joinedAt }) => ({
        userId,
        name,
        githubLogin,
        role,
        joinedAtIsDate: joinedAt instanceof Date,
      })),
    ).toEqual([
      { userId: ADMIN, name: ADMIN, githubLogin: "ada", role: "admin", joinedAtIsDate: true },
      { userId: MEMBER, name: MEMBER, githubLogin: null, role: "member", joinedAtIsDate: true },
    ]);
  });
});

describe("changeMemberRole", () => {
  it("lets an admin promote a member and step down once another admin exists", async () => {
    expect(
      await changeMemberRole(db, { orgId: ORG, by: ADMIN, userId: MEMBER, role: "admin" }),
    ).toEqual({ ok: true });
    expect(
      await changeMemberRole(db, { orgId: ORG, by: ADMIN, userId: ADMIN, role: "member" }),
    ).toEqual({ ok: true });
    expect((await getAccountOrganization(db, ADMIN))?.role).toBe("member");
    expect((await getAccountOrganization(db, MEMBER))?.role).toBe("admin");
  });

  it("keeps the last admin: they cannot step down", async () => {
    expect(
      await changeMemberRole(db, { orgId: ORG, by: ADMIN, userId: ADMIN, role: "member" }),
    ).toEqual({ ok: false, reason: "last_admin" });
    expect((await getAccountOrganization(db, ADMIN))?.role).toBe("admin");
  });

  it("refuses a member, another Organization's admin, and someone who is no member", async () => {
    expect(
      await changeMemberRole(db, { orgId: ORG, by: MEMBER, userId: MEMBER, role: "admin" }),
    ).toEqual({ ok: false, reason: "forbidden_role" });
    expect(
      await changeMemberRole(db, { orgId: ORG, by: OTHER_ADMIN, userId: MEMBER, role: "admin" }),
    ).toEqual({ ok: false, reason: "forbidden_role" });
    expect(
      await changeMemberRole(db, { orgId: ORG, by: ADMIN, userId: OTHER_ADMIN, role: "member" }),
    ).toEqual({ ok: false, reason: "not_member" });
    expect((await getAccountOrganization(db, MEMBER))?.role).toBe("member");
    expect((await getAccountOrganization(db, OTHER_ADMIN))?.role).toBe("admin");
  });
});

describe("changeMemberRole under concurrency", () => {
  /** Resolves once a query on the member rows waits for a lock held by another session. */
  async function untilMemberQueryWaits(): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const [row] = await db.execute<{ waiting: number }>(sql`
        SELECT count(*)::int AS waiting
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND pid <> pg_backend_pid()
          AND wait_event_type = 'Lock'
          AND query ILIKE '%from "member"%'
      `);
      if ((row?.waiting ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("the role change did not wait for the member rows within 10 s");
  }

  it("checks the last-admin rule against the rows another change has just committed", async () => {
    await seedMember(MEMBER2, ORG, "admin");
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const holding = new Promise<void>((resolve) => (locked = resolve));
    const holder = db.transaction(async (tx) => {
      // Only the member rows are held, so the role change reaches them and waits there.
      await tx.select().from(member).where(eq(member.organizationId, ORG)).for("update");
      locked();
      await released;
      await tx.update(member).set({ role: "member" }).where(eq(member.userId, ADMIN));
    });
    await holding;
    const racing = changeMemberRole(db, {
      orgId: ORG,
      by: MEMBER2,
      userId: MEMBER2,
      role: "member",
    });
    try {
      await untilMemberQueryWaits();
    } finally {
      release();
    }
    await holder;

    expect(await racing).toEqual({ ok: false, reason: "last_admin" });
    const roles = (await listMembers(db, ORG)).map((row) => row.role);
    expect(roles.filter((role) => role === "admin")).toHaveLength(1);
  });
});

describe("renameOrganization", () => {
  it("lets an admin rename the Organization alone", async () => {
    expect(await renameOrganization(db, { orgId: ORG, by: ADMIN, name: "Acme Widgets" })).toEqual({
      ok: true,
    });
    expect((await getAccountOrganization(db, MEMBER))?.name).toBe("Acme Widgets");
    expect((await getAccountOrganization(db, OTHER_ADMIN))?.name).toBe(OTHER_ORG);
  });

  it("refuses a member and another Organization's admin", async () => {
    for (const by of [MEMBER, OTHER_ADMIN]) {
      expect(await renameOrganization(db, { orgId: ORG, by, name: "Acme Widgets" })).toEqual({
        ok: false,
        reason: "forbidden_role",
      });
    }
    expect((await getAccountOrganization(db, MEMBER))?.name).toBe(ORG);
  });
});
