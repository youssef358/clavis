import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canManageOrg, getMemberRole, isMember } from "../src/auth/membership.js";
import type { Db } from "../src/db/client.js";
import {
  resetTestDb,
  seedMember,
  seedOrganizations,
  seedUser,
  setupTestDb,
} from "./helpers/test-db.js";

const ORG = "org_membership";
const OTHER_ORG = "org_membership_other";
const MEMBER = "user_in";
const OUTSIDER = "user_out";
const PLAIN_MEMBER = "user_role_member";
/** An admin of OTHER_ORG: roles are per organization. */
const OTHER_ADMIN = "user_role_other_admin";

let db: Db;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG, OTHER_ORG]);
  await seedUser(MEMBER, [ORG]);
  await seedUser(OUTSIDER, []);
  await seedMember(PLAIN_MEMBER, ORG, "member");
  await seedMember(OTHER_ADMIN, OTHER_ORG, "admin");
});

afterAll(async () => {
  await close();
});

describe("isMember", () => {
  it("is true for a member", async () => {
    expect(await isMember(db, MEMBER, ORG)).toBe(true);
  });

  it("is false for a non-member", async () => {
    expect(await isMember(db, OUTSIDER, ORG)).toBe(false);
  });

  it("is false for an organization that does not exist", async () => {
    expect(await isMember(db, MEMBER, "org_nope")).toBe(false);
  });
});

describe("getMemberRole", () => {
  it("reads the admin role seedUser gives, and a member's", async () => {
    expect(await getMemberRole(db, MEMBER, ORG)).toBe("admin");
    expect(await getMemberRole(db, PLAIN_MEMBER, ORG)).toBe("member");
  });

  it("reads the role in the organization asked about only", async () => {
    expect(await getMemberRole(db, OTHER_ADMIN, OTHER_ORG)).toBe("admin");
    expect(await getMemberRole(db, OTHER_ADMIN, ORG)).toBeNull();
  });

  it("is null for a non-member and for an organization that does not exist", async () => {
    expect(await getMemberRole(db, OUTSIDER, ORG)).toBeNull();
    expect(await getMemberRole(db, MEMBER, "org_nope")).toBeNull();
  });
});

describe("canManageOrg", () => {
  it("is true for an admin only", () => {
    expect(canManageOrg("admin")).toBe(true);
    expect(canManageOrg("member")).toBe(false);
    expect(canManageOrg(null)).toBe(false);
  });
});
