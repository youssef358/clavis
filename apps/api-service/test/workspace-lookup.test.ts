import { workspaceRepoName } from "@clavis/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { withOrgContext, type Db } from "../src/db/client.js";
import { workspaceRepos } from "../src/db/schema.js";
import { createApp } from "../src/http/app.js";
import { findWorkspaceRepo } from "../src/repos/list.js";
import { resetTestDb, seedOrganizations, seedUser, setupTestDb } from "./helpers/test-db.js";
import { insertRepo } from "./helpers/wiki-fixture.js";

const ORG = "org_lookup";
const OTHER_ORG = "org_lookup_other";
const USER = "user_lookup";
const OTHER_USER = "user_lookup_other";

let db: Db;
let close: () => Promise<void>;
/** acme/widgets as GitHub first named it: renamed since, its row still holds the old name. */
let renamed: string;
/** The repository that took the name acme/widgets, added to the Workspace after the first. */
let taker: string;
let gadgets: string;
/** When the entry of `renamed` joined the Workspace, unless a test moves it. */
const RENAMED_ADDED = "2026-04-01T00:00:00Z";

/** When the repository joined the Organization's Workspace. */
async function addedAt(orgId: string, repoId: string, at: string) {
  await withOrgContext(db, orgId, (tx) =>
    tx
      .update(workspaceRepos)
      .set({ createdAt: new Date(at) })
      .where(and(eq(workspaceRepos.orgId, orgId), eq(workspaceRepos.repoId, repoId))),
  );
}

function appFor(userId: string | null) {
  return createApp({
    auth: null,
    db,
    getSession: () => Promise.resolve(userId ? { user: { id: userId } } : null),
  });
}

async function lookup(path: string, userId: string | null = USER) {
  const res = await appFor(userId).request(`/api/orgs/${ORG}/workspace/${path}`);
  return { status: res.status, body: (await res.json()) as unknown };
}

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG, OTHER_ORG]);
  await seedUser(USER, [ORG]);
  await seedUser(OTHER_USER, [OTHER_ORG]);
  // The newer row is the older Workspace entry: the entry's own date decides, not the row's.
  renamed = await insertRepo(db, {
    fullName: "acme/widgets",
    visibility: "public",
    orgs: [ORG],
    createdAt: new Date("2026-03-01T00:00:00Z"),
  });
  taker = await insertRepo(db, {
    fullName: "acme/widgets",
    visibility: "public",
    orgs: [ORG],
    createdAt: new Date("2026-01-01T00:00:00Z"),
  });
  await addedAt(ORG, renamed, RENAMED_ADDED);
  await addedAt(ORG, taker, "2026-05-01T00:00:00Z");
  gadgets = await insertRepo(db, { fullName: "Acme/Gadgets", visibility: "private", orgs: [ORG] });
  await insertRepo(db, { fullName: "acme/elsewhere", visibility: "public", orgs: [OTHER_ORG] });
});

afterAll(async () => {
  await close();
});

describe("GET /api/orgs/:orgId/workspace/:owner/:repo", () => {
  it("finds an entry by its name, ignoring case, and gives the stored spelling", async () => {
    const { status, body } = await lookup("ACME/gadgets");
    expect(status).toBe(200);
    expect(workspaceRepoName.parse(body)).toEqual({ repoId: gadgets, fullName: "Acme/Gadgets" });
  });

  it("answers the entry added last among those that share the name", async () => {
    const { body } = await lookup("acme/widgets");
    expect(body).toEqual({ repoId: taker, fullName: "acme/widgets" });
    await addedAt(ORG, renamed, "2026-06-01T00:00:00Z");
    onTestFinished(() => addedAt(ORG, renamed, RENAMED_ADDED));
    expect((await lookup("acme/widgets")).body).toEqual({
      repoId: renamed,
      fullName: "acme/widgets",
    });
  });

  it("answers a broken entry too", async () => {
    const setStatus = (status: "active" | "broken") =>
      withOrgContext(db, ORG, (tx) =>
        tx
          .update(workspaceRepos)
          .set({ status })
          .where(and(eq(workspaceRepos.orgId, ORG), eq(workspaceRepos.repoId, taker))),
      );
    await setStatus("broken");
    onTestFinished(async () => {
      await setStatus("active");
    });
    expect((await lookup("acme/widgets")).body).toEqual({
      repoId: taker,
      fullName: "acme/widgets",
    });
  });

  it("is not found for a name the Workspace does not hold, another Organization's included", async () => {
    for (const path of ["acme/nothing", "acme/elsewhere"]) {
      const { status, body } = await lookup(path);
      expect(status).toBe(404);
      expect(body).toMatchObject({ error: "not_in_workspace" });
    }
  });

  it("compares whole names: no pattern, no slash inside a part", async () => {
    expect((await lookup("acme/widget_")).status).toBe(404);
    expect((await lookup("acme/%25idgets")).status).toBe(404);
    expect((await lookup("acme%2Fwidgets/x")).status).toBe(404);
    expect((await lookup("acme/wid%00gets")).status).toBe(404);
  });

  it("answers a member of the Organization only", async () => {
    expect((await lookup("acme/widgets", null)).status).toBe(401);
    expect((await lookup("acme/widgets", OTHER_USER)).status).toBe(403);
  });
});

describe("findWorkspaceRepo", () => {
  it("reads in the Organization's context only", async () => {
    expect(await findWorkspaceRepo(db, OTHER_ORG, "acme", "widgets")).toBeNull();
    expect(await findWorkspaceRepo(db, OTHER_ORG, "acme", "elsewhere")).toMatchObject({
      fullName: "acme/elsewhere",
    });
  });
});
