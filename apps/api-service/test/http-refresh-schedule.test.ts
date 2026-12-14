import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { apiError, refreshSchedule, workspaceRepoList } from "@clavis/shared";
import { withOrgContext, type Db } from "../src/db/client.js";
import { repos, workspaceRepos } from "../src/db/schema.js";
import { createApp } from "../src/http/app.js";
import {
  resetTestDb,
  seedMember,
  seedOrganizations,
  seedUser,
  setupTestDb,
} from "./helpers/test-db.js";

const ORG = "org_schedule_http";
const OTHER_ORG = "org_schedule_http_other";
const ADMIN = "user_schedule_admin";
const MEMBER = "user_schedule_member";
const HOUR = 60 * 60 * 1000;

let db: Db;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG, OTHER_ORG]);
  await seedUser(ADMIN, [ORG]);
  await seedMember(MEMBER, ORG, "member");
});

afterAll(async () => {
  await close();
});

function appFor(userId: string) {
  return createApp({
    auth: null,
    db,
    getSession: () => Promise.resolve({ user: { id: userId } }),
  });
}

function put(repoId: string, body: unknown, userId = ADMIN, orgId = ORG) {
  return appFor(userId).request(`/api/orgs/${orgId}/repos/${repoId}/refresh-schedule`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function expectError(res: Response, status: number, error: string) {
  expect(res.status).toBe(status);
  expect(apiError.parse(await res.json()).error).toBe(error);
}

async function inWorkspace(visibility: "public" | "private", orgId = ORG): Promise<string> {
  const [repo] = await db
    .insert(repos)
    .values({
      githubId: randomUUID(),
      fullName: `schedule/${randomUUID()}`,
      visibility,
      defaultBranch: "main",
    })
    .returning({ id: repos.id });
  await withOrgContext(db, orgId, (tx) =>
    tx.insert(workspaceRepos).values({ orgId, repoId: repo!.id, addedBy: ADMIN }),
  );
  return repo!.id;
}

async function entryOf(repoId: string) {
  const [row] = await withOrgContext(db, ORG, (tx) =>
    tx.select().from(workspaceRepos).where(eq(workspaceRepos.repoId, repoId)),
  );
  return row!;
}

/** The schedule the Workspace list shows for the repository. */
async function listed(repoId: string, userId = ADMIN) {
  const res = await appFor(userId).request(`/api/orgs/${ORG}/repos`);
  expect(res.status).toBe(200);
  const list = workspaceRepoList.parse(await res.json());
  return list.repos.find((repo) => repo.repoId === repoId)!.refreshSchedule;
}

describe("PUT /api/orgs/:orgId/repos/:repoId/refresh-schedule", () => {
  it("sets a private repository's schedule, due one interval from now, and returns it", async () => {
    const repoId = await inWorkspace("private");
    const before = Date.now();

    const res = await put(repoId, { intervalHours: 24 });

    expect(res.status).toBe(200);
    const schedule = refreshSchedule.parse(await res.json());
    expect(schedule).toMatchObject({
      kind: "private",
      intervalHours: 24,
      lastCheckedAt: null,
      pausedReason: null,
    });
    const due = new Date(schedule.nextDueAt!).getTime();
    expect(due).toBeGreaterThanOrEqual(before + 24 * HOUR - 1000);
    expect(due).toBeLessThanOrEqual(Date.now() + 24 * HOUR + 1000);
    expect(await entryOf(repoId)).toMatchObject({ refreshIntervalHours: 24, refreshSetBy: ADMIN });
    expect(await listed(repoId)).toEqual(schedule);
  });

  it("changes the interval, and turns the schedule off", async () => {
    const repoId = await inWorkspace("private");
    await put(repoId, { intervalHours: 24 });

    expect((await put(repoId, { intervalHours: 2160 })).status).toBe(200);
    expect(await entryOf(repoId)).toMatchObject({ refreshIntervalHours: 2160 });

    const off = await put(repoId, { intervalHours: null });
    expect(off.status).toBe(200);
    expect(refreshSchedule.parse(await off.json())).toEqual({
      kind: "private",
      intervalHours: null,
      nextDueAt: null,
      lastCheckedAt: null,
      pausedReason: null,
    });
    expect(await entryOf(repoId)).toMatchObject({ refreshIntervalHours: null, refreshDueAt: null });
  });

  it("keeps the next check when the interval saved is the one already set", async () => {
    const repoId = await inWorkspace("private");
    await put(repoId, { intervalHours: 720 });
    const soon = new Date(Date.now() + HOUR);
    await withOrgContext(db, ORG, (tx) =>
      tx
        .update(workspaceRepos)
        .set({ refreshDueAt: soon })
        .where(eq(workspaceRepos.repoId, repoId)),
    );

    const res = await put(repoId, { intervalHours: 720 });

    expect(res.status).toBe(200);
    expect(refreshSchedule.parse(await res.json())).toMatchObject({
      intervalHours: 720,
      nextDueAt: soon.toISOString(),
    });
  });

  it("resumes a paused schedule: the pause is cleared and it is due now", async () => {
    const repoId = await inWorkspace("private");
    await put(repoId, { intervalHours: 24 });
    await withOrgContext(db, ORG, (tx) =>
      tx
        .update(workspaceRepos)
        .set({ refreshPausedReason: "source_unavailable" })
        .where(eq(workspaceRepos.repoId, repoId)),
    );
    expect(await listed(repoId, MEMBER)).toMatchObject({ pausedReason: "source_unavailable" });

    const res = await put(repoId, { intervalHours: 24 });

    expect(res.status).toBe(200);
    const schedule = refreshSchedule.parse(await res.json());
    expect(schedule).toMatchObject({ pausedReason: null });
    expect(new Date(schedule.nextDueAt!).getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("is an admin's: a member gets 403 and nothing changes", async () => {
    const repoId = await inWorkspace("private");

    await expectError(await put(repoId, { intervalHours: 24 }, MEMBER), 403, "forbidden_role");
    expect(await entryOf(repoId)).toMatchObject({ refreshIntervalHours: null });
  });

  it("refuses a public repository: Clavis refreshes its wiki itself", async () => {
    const repoId = await inWorkspace("public");

    await expectError(await put(repoId, { intervalHours: 24 }), 409, "public_repository");
  });

  it("refuses an interval out of range, or not a whole number of hours", async () => {
    const repoId = await inWorkspace("private");
    for (const body of [
      { intervalHours: 0 },
      { intervalHours: 2161 },
      { intervalHours: 1.5 },
      { intervalHours: "24" },
      {},
      { intervalHours: 24, extra: true },
    ]) {
      await expectError(await put(repoId, body), 400, "invalid_refresh_schedule");
    }
  });

  it("answers 404 for a repository outside the Workspace, a malformed id included", async () => {
    const elsewhere = await inWorkspace("private", OTHER_ORG);

    await expectError(await put(elsewhere, { intervalHours: 24 }), 404, "not_in_workspace");
    await expectError(await put("not-a-uuid", { intervalHours: 24 }), 404, "not_in_workspace");
  });
});

describe("the Workspace list's refreshSchedule", () => {
  it("shows a public repository the Platform's own check, every 7 days", async () => {
    const repoId = await inWorkspace("public");
    const due = new Date("2031-01-01T00:00:00Z");
    const checked = new Date("2030-12-25T00:00:00Z");
    await db
      .update(repos)
      .set({ refreshDueAt: due, lastCheckedAt: checked })
      .where(eq(repos.id, repoId));

    expect(await listed(repoId, MEMBER)).toEqual({
      kind: "public",
      nextDueAt: due.toISOString(),
      lastCheckedAt: checked.toISOString(),
    });
  });

  it("shows no next check for an entry that lost access: none runs until it is fixed", async () => {
    const repoId = await inWorkspace("private");
    await put(repoId, { intervalHours: 24 });
    await withOrgContext(db, ORG, (tx) =>
      tx.update(workspaceRepos).set({ status: "broken" }).where(eq(workspaceRepos.repoId, repoId)),
    );

    expect(await listed(repoId, MEMBER)).toMatchObject({ intervalHours: 24, nextDueAt: null });
  });

  it("shows a private repository with no schedule as off", async () => {
    const repoId = await inWorkspace("private");

    expect(await listed(repoId, MEMBER)).toEqual({
      kind: "private",
      intervalHours: null,
      nextDueAt: null,
      lastCheckedAt: null,
      pausedReason: null,
    });
  });
});
