import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withOrgContext, type Db } from "../src/db/client.js";
import { repos, wikiRevisions, workspaceRepos } from "../src/db/schema.js";
import {
  deferCheck,
  pauseSchedule,
  recordChecked,
  recordFailedHead,
  scheduleHeads,
} from "../src/refresh/checks.js";
import { resetTestDb, seedOrganizations, setupTestDb } from "./helpers/test-db.js";

const ORG_A = "org_checks_a";
const ORG_B = "org_checks_b";
const HEAD = "1".repeat(40);
const NEW_HEAD = "2".repeat(40);
const DUE = new Date("2030-01-01T00:00:00Z");
const LATER = new Date("2030-02-01T00:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

let db: Db;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG_A, ORG_B]);
});

afterAll(async () => {
  await close();
});

async function newRepo(visibility: "public" | "private"): Promise<string> {
  const [repo] = await db
    .insert(repos)
    .values({
      githubId: `checks-${randomUUID()}`,
      fullName: `checks/${randomUUID()}`,
      visibility,
      defaultBranch: "main",
      refreshDueAt: visibility === "public" ? DUE : null,
    })
    .returning({ id: repos.id });
  return repo!.id;
}

/** A published revision of `repoId` at `commitSha`, pointed at for the public wiki or `orgId`. */
async function publish(repoId: string, orgId: string | null, commitSha: string): Promise<void> {
  const [revision] = await withOrgContext(db, orgId, (tx) =>
    tx
      .insert(wikiRevisions)
      .values({
        repoId,
        orgId,
        commitSha,
        generatorVersion: "checks",
        status: "published",
        keySource: "platform",
      })
      .returning({ id: wikiRevisions.id }),
  );
  if (orgId === null) {
    await db.update(repos).set({ publishedRevisionId: revision!.id }).where(eq(repos.id, repoId));
  } else {
    await withOrgContext(db, orgId, (tx) =>
      tx
        .update(workspaceRepos)
        .set({ publishedRevisionId: revision!.id })
        .where(eq(workspaceRepos.repoId, repoId)),
    );
  }
}

async function addToWorkspace(orgId: string, repoId: string, hours: number | null): Promise<void> {
  await withOrgContext(db, orgId, (tx) =>
    tx.insert(workspaceRepos).values({
      orgId,
      repoId,
      addedBy: "user_checks",
      refreshIntervalHours: hours,
      refreshDueAt: hours === null ? null : DUE,
    }),
  );
}

async function publicRow(repoId: string) {
  const [row] = await db.select().from(repos).where(eq(repos.id, repoId));
  return row!;
}

async function entryRow(orgId: string, repoId: string) {
  const [row] = await withOrgContext(db, orgId, (tx) =>
    tx.select().from(workspaceRepos).where(eq(workspaceRepos.repoId, repoId)),
  );
  return row!;
}

describe("recordChecked and recordFailedHead", () => {
  it("move a public wiki's check, head and due time", async () => {
    const repoId = await newRepo("public");
    await recordChecked(db, { kind: "public", repoId, intervalMs: WEEK }, HEAD, LATER);
    expect(await publicRow(repoId)).toMatchObject({
      lastCheckedHead: HEAD,
      lastFailedHead: null,
      refreshDueAt: LATER,
    });
    expect((await publicRow(repoId)).lastCheckedAt).toBeInstanceOf(Date);

    await recordFailedHead(db, { kind: "public", repoId, intervalMs: WEEK }, NEW_HEAD, DUE);
    expect(await publicRow(repoId)).toMatchObject({
      lastCheckedHead: NEW_HEAD,
      lastFailedHead: NEW_HEAD,
      refreshDueAt: DUE,
    });
  });

  it("move one Organization's private schedule, and not another's", async () => {
    const repoId = await newRepo("private");
    await addToWorkspace(ORG_A, repoId, 24);
    await addToWorkspace(ORG_B, repoId, 48);

    await recordFailedHead(
      db,
      { kind: "private", orgId: ORG_A, repoId, intervalMs: DAY },
      HEAD,
      LATER,
    );

    expect(await entryRow(ORG_A, repoId)).toMatchObject({
      lastCheckedHead: HEAD,
      lastFailedHead: HEAD,
      refreshDueAt: LATER,
    });
    expect(await entryRow(ORG_B, repoId)).toMatchObject({
      lastCheckedHead: null,
      lastFailedHead: null,
      refreshDueAt: DUE,
    });
  });

  it("keep the due time an admin set meanwhile at another interval", async () => {
    const repoId = await newRepo("private");
    await addToWorkspace(ORG_A, repoId, 1);

    await recordChecked(
      db,
      { kind: "private", orgId: ORG_A, repoId, intervalMs: 720 * HOUR },
      HEAD,
      LATER,
    );

    expect(await entryRow(ORG_A, repoId)).toMatchObject({
      refreshIntervalHours: 1,
      refreshDueAt: DUE,
      lastCheckedHead: HEAD,
    });
  });

  it("leave a repository that turned private without a public due time", async () => {
    const repoId = await newRepo("private");

    await recordChecked(db, { kind: "public", repoId, intervalMs: WEEK }, HEAD, LATER);

    expect(await publicRow(repoId)).toMatchObject({ refreshDueAt: null, lastCheckedHead: null });
  });

  it("leave a schedule an admin turned off meanwhile off", async () => {
    const repoId = await newRepo("private");
    await addToWorkspace(ORG_A, repoId, null);

    await recordChecked(
      db,
      { kind: "private", orgId: ORG_A, repoId, intervalMs: DAY },
      HEAD,
      LATER,
    );

    expect(await entryRow(ORG_A, repoId)).toMatchObject({
      refreshIntervalHours: null,
      refreshDueAt: null,
      lastCheckedHead: null,
    });
  });
});

describe("deferCheck", () => {
  it("moves only the due time, of a public wiki and of a private schedule", async () => {
    const publicRepo = await newRepo("public");
    await deferCheck(db, { kind: "public", repoId: publicRepo, intervalMs: WEEK }, LATER);
    expect(await publicRow(publicRepo)).toMatchObject({
      refreshDueAt: LATER,
      lastCheckedHead: null,
      lastCheckedAt: null,
    });

    const privateRepo = await newRepo("private");
    await addToWorkspace(ORG_A, privateRepo, 24);
    await deferCheck(
      db,
      { kind: "private", orgId: ORG_A, repoId: privateRepo, intervalMs: DAY },
      LATER,
    );
    expect(await entryRow(ORG_A, privateRepo)).toMatchObject({
      refreshDueAt: LATER,
      lastCheckedHead: null,
      lastCheckedAt: null,
    });
  });

  it("leaves a schedule an admin changed or turned off meanwhile as the admin left it", async () => {
    const changed = await newRepo("private");
    await addToWorkspace(ORG_A, changed, 6);
    await deferCheck(
      db,
      { kind: "private", orgId: ORG_A, repoId: changed, intervalMs: DAY },
      LATER,
    );
    expect((await entryRow(ORG_A, changed)).refreshDueAt).toEqual(DUE);

    const off = await newRepo("private");
    await addToWorkspace(ORG_A, off, null);
    await deferCheck(db, { kind: "private", orgId: ORG_A, repoId: off, intervalMs: DAY }, LATER);
    expect((await entryRow(ORG_A, off)).refreshDueAt).toBeNull();
  });
});

describe("pauseSchedule", () => {
  it("pauses a private schedule once, keeping its interval and due time", async () => {
    const repoId = await newRepo("private");
    await addToWorkspace(ORG_A, repoId, 24);

    expect(await pauseSchedule(db, ORG_A, repoId, "source_unavailable")).toBe(true);
    expect(await pauseSchedule(db, ORG_A, repoId, "too_large")).toBe(false);

    expect(await entryRow(ORG_A, repoId)).toMatchObject({
      refreshPausedReason: "source_unavailable",
      refreshIntervalHours: 24,
      refreshDueAt: DUE,
    });
  });

  it("runs what follows a pause in its transaction: if that fails, nothing is paused", async () => {
    const repoId = await newRepo("private");
    await addToWorkspace(ORG_A, repoId, 24);

    await expect(
      pauseSchedule(db, ORG_A, repoId, "source_unavailable", () =>
        Promise.reject(new Error("the notices could not be written")),
      ),
    ).rejects.toThrow("the notices could not be written");
    expect((await entryRow(ORG_A, repoId)).refreshPausedReason).toBeNull();

    const followed: string[] = [];
    expect(
      await pauseSchedule(db, ORG_A, repoId, "source_unavailable", async (tx) => {
        const [row] = await tx
          .select({ reason: workspaceRepos.refreshPausedReason })
          .from(workspaceRepos)
          .where(eq(workspaceRepos.repoId, repoId));
        followed.push(row!.reason!);
      }),
    ).toBe(true);
    expect(followed).toEqual(["source_unavailable"]);
    expect(
      await pauseSchedule(db, ORG_A, repoId, "source_unavailable", () => {
        followed.push("again");
        return Promise.resolve();
      }),
    ).toBe(false);
    expect(followed).toEqual(["source_unavailable"]);
  });

  it("does nothing to an entry with no schedule or of another Organization", async () => {
    const repoId = await newRepo("private");
    await addToWorkspace(ORG_A, repoId, null);
    await addToWorkspace(ORG_B, repoId, 24);

    expect(await pauseSchedule(db, ORG_A, repoId, "source_unavailable")).toBe(false);
    expect((await entryRow(ORG_B, repoId)).refreshPausedReason).toBeNull();
  });
});

describe("scheduleHeads", () => {
  it("gives a public wiki's checked, failed and served heads", async () => {
    const repoId = await newRepo("public");
    expect(await scheduleHeads(db, { kind: "public", repoId })).toEqual({
      lastCheckedHead: null,
      lastFailedHead: null,
      servedHead: null,
    });
    await publish(repoId, null, HEAD);
    await recordFailedHead(db, { kind: "public", repoId, intervalMs: WEEK }, NEW_HEAD, LATER);

    expect(await scheduleHeads(db, { kind: "public", repoId })).toEqual({
      lastCheckedHead: NEW_HEAD,
      lastFailedHead: NEW_HEAD,
      servedHead: HEAD,
    });
  });

  it("gives an Organization's own served head for a private schedule", async () => {
    const repoId = await newRepo("private");
    await addToWorkspace(ORG_A, repoId, 24);
    await addToWorkspace(ORG_B, repoId, 24);
    await publish(repoId, ORG_A, HEAD);

    expect(await scheduleHeads(db, { kind: "private", orgId: ORG_A, repoId })).toMatchObject({
      servedHead: HEAD,
    });
    expect(await scheduleHeads(db, { kind: "private", orgId: ORG_B, repoId })).toMatchObject({
      servedHead: null,
    });
    expect(
      await scheduleHeads(db, { kind: "private", orgId: ORG_A, repoId: randomUUID() }),
    ).toBeNull();
  });
});
