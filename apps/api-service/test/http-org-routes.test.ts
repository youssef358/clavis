import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createApp } from "../src/http/app.js";
import { workspaceRepos } from "../src/db/schema.js";
import { createDb, withOrgContext, type Db } from "../src/db/client.js";
import { resetTestDb, seedOrganizations, seedUser, setupTestDb } from "./helpers/test-db.js";

const ORG_ONE = "org_route_one";
const ORG_TWO = "org_route_two";
const USER = "user_routes";

let db: Db;
let close: () => Promise<void>;
let orgTwoRepoId: string;

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG_ONE, ORG_TWO]);
  await seedUser(USER, [ORG_ONE]); // member of ORG_ONE only

  const { db: owner, close: closeOwner } = createDb(process.env.DATABASE_URL_TEST_MIGRATIONS!);
  try {
    const inserted = await owner.execute<{ id: string }>(sql`
      INSERT INTO repos (github_id, full_name, visibility, default_branch)
      VALUES ('gh-routes', 'acme/routes', 'private', 'main')
      RETURNING id
    `);
    const repoId = inserted[0]!.id;
    orgTwoRepoId = repoId;
    // A workspace row owned by ORG_TWO, which USER must never see.
    await owner.execute(sql`
      INSERT INTO workspace_repos (org_id, repo_id, added_by)
      VALUES (${ORG_TWO}, ${repoId}, 'someone_else')
    `);
  } finally {
    await closeOwner();
  }
});

afterAll(async () => {
  await close();
});

function appFor(userId: string | null) {
  return createApp({
    auth: null,
    db,
    getSession: () => Promise.resolve(userId ? { user: { id: userId } } : null),
  });
}

describe("GET /api/orgs/:orgId/repos", () => {
  it("401s without a session", async () => {
    const res = await appFor(null).request(`/api/orgs/${ORG_ONE}/repos`);
    expect(res.status).toBe(401);
  });

  it("403s for an org the user does not belong to", async () => {
    const res = await appFor(USER).request(`/api/orgs/${ORG_TWO}/repos`);
    expect(res.status).toBe(403);
  });

  it("returns the user's own org rows only, never the other org's", async () => {
    // Guard against a vacuous pass: the row really is in the table, and only
    // the org context hides it.
    const asOrgTwo = await withOrgContext(db, ORG_TWO, (tx) =>
      tx.select({ repoId: workspaceRepos.repoId }).from(workspaceRepos),
    );
    expect(asOrgTwo.map((r) => r.repoId)).toEqual([orgTwoRepoId]);

    const res = await appFor(USER).request(`/api/orgs/${ORG_ONE}/repos`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ repos: [] });
  });
});
