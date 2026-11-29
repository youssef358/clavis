import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { orgContext, type OrgEnv } from "../src/auth/org-context.js";
import type { Db } from "../src/db/client.js";
import { resetTestDb, seedOrganizations, seedUser, setupTestDb } from "./helpers/test-db.js";

const ORG = "org_mw";
const MEMBER_USER = "user_member";
const OUTSIDER = "user_outsider";

let db: Db;
let close: () => Promise<void>;

/** Builds an app whose session resolver returns the given user, or none. */
function appFor(userId: string | null) {
  const app = new Hono<OrgEnv>();
  app.use(
    "/api/orgs/:orgId/*",
    orgContext({
      db,
      getSession: () => Promise.resolve(userId ? { user: { id: userId } } : null),
    }),
  );
  app.get("/api/orgs/:orgId/ping", (c) =>
    c.json({ orgId: c.get("orgId"), userId: c.get("userId") }),
  );
  return app;
}

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG]);
  await seedUser(MEMBER_USER, [ORG]);
  await seedUser(OUTSIDER, []);
});

afterAll(async () => {
  await close();
});

describe("orgContext middleware", () => {
  it("401s without a session", async () => {
    const res = await appFor(null).request(`/api/orgs/${ORG}/ping`);
    expect(res.status).toBe(401);
  });

  it("403s when the user is not a member of the org", async () => {
    const res = await appFor(OUTSIDER).request(`/api/orgs/${ORG}/ping`);
    expect(res.status).toBe(403);
  });

  it("403s for an organization that does not exist", async () => {
    const res = await appFor(MEMBER_USER).request("/api/orgs/org_nope/ping");
    expect(res.status).toBe(403);
  });

  it("passes through and exposes the verified context for a member", async () => {
    const res = await appFor(MEMBER_USER).request(`/api/orgs/${ORG}/ping`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ orgId: ORG, userId: MEMBER_USER });
  });
});
