import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withOrgContext, type Db } from "../src/db/client.js";
import { repos, wikiRevisions, workspaceRepos } from "../src/db/schema.js";
import { dueItems, nextDueAt, type DueItem } from "../src/refresh/due.js";
import { resetTestDb, seedOrganizations, setupTestDb } from "./helpers/test-db.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const ORG_A = "org_due_a";
const ORG_B = "org_due_b";
/** Long before any due time another test or the migration writes, so only this file's rows are due. */
const NOW = new Date("2001-01-10T00:00:00Z");

function at(offsetMs: number): Date {
  return new Date(NOW.getTime() + offsetMs);
}

describe("nextDueAt", () => {
  it("adds the interval and up to a tenth of it more", () => {
    const now = new Date("2026-12-13T10:00:00Z");
    expect(nextDueAt(now, DAY, () => 0)).toEqual(new Date(now.getTime() + DAY));
    expect(nextDueAt(now, DAY, () => 0.5)).toEqual(new Date(now.getTime() + DAY + 0.05 * DAY));
    // random() is below 1, so the jitter is below a tenth.
    const late = nextDueAt(now, 10 * HOUR, () => 0.999_999).getTime() - now.getTime();
    expect(late).toBeGreaterThan(10 * HOUR);
    expect(late).toBeLessThan(11 * HOUR);
  });

  it("never adds more than 6 hours", () => {
    const now = new Date("2026-12-13T10:00:00Z");
    expect(nextDueAt(now, WEEK, () => 0.999_999)).toEqual(
      new Date(now.getTime() + WEEK + 6 * HOUR),
    );
    expect(nextDueAt(now, 90 * DAY, () => 0.5)).toEqual(
      new Date(now.getTime() + 90 * DAY + 6 * HOUR),
    );
  });
});

describe("dueItems", () => {
  let db: Db;
  let close: () => Promise<void>;
  const ids: Record<string, string> = {};

  /** A public repository due at `due`, with a published wiki unless `published` is false. */
  async function publicRepo(
    name: string,
    due: Date | null,
    options: { published?: boolean; visibility?: "public" | "private" } = {},
  ): Promise<void> {
    const [repo] = await db
      .insert(repos)
      .values({
        githubId: `due-${name}-${randomUUID()}`,
        fullName: `due/${name}`,
        visibility: options.visibility ?? "public",
        defaultBranch: "main",
        refreshDueAt: due,
      })
      .returning({ id: repos.id });
    ids[name] = repo!.id;
    if (options.published === false) return;
    const [revision] = await withOrgContext(db, null, (tx) =>
      tx
        .insert(wikiRevisions)
        .values({
          repoId: repo!.id,
          orgId: null,
          commitSha: "a".repeat(40),
          generatorVersion: "due",
          status: "published",
          keySource: "platform",
        })
        .returning({ id: wikiRevisions.id }),
    );
    await db.update(repos).set({ publishedRevisionId: revision!.id }).where(eqId(repo!.id));
  }

  /** A private repository in `orgId`'s Workspace with a schedule of `hours`, due at `due`. */
  async function privateRepo(
    name: string,
    orgId: string,
    schedule: { hours: number; due: Date } | null,
    entry: { paused?: string; status?: "active" | "broken"; visibility?: "public" } = {},
  ): Promise<void> {
    const [repo] = await db
      .insert(repos)
      .values({
        githubId: `due-${name}-${randomUUID()}`,
        fullName: `due/${name}`,
        visibility: entry.visibility ?? "private",
        defaultBranch: "main",
      })
      .returning({ id: repos.id });
    ids[name] = repo!.id;
    await withOrgContext(db, orgId, (tx) =>
      tx.insert(workspaceRepos).values({
        orgId,
        repoId: repo!.id,
        addedBy: "user_due",
        refreshIntervalHours: schedule?.hours ?? null,
        refreshDueAt: schedule?.due ?? null,
        refreshPausedReason: entry.paused ?? null,
        status: entry.status ?? "active",
      }),
    );
  }

  function eqId(id: string) {
    return sql`${repos.id} = ${id}`;
  }

  function names(items: DueItem[]): string[] {
    const byId = new Map(Object.entries(ids).map(([name, id]) => [id, name]));
    return items.flatMap((item) => {
      const name = byId.get(item.repoId);
      return name === undefined ? [] : [name];
    });
  }

  beforeAll(async () => {
    ({ db, close } = setupTestDb());
    await resetTestDb();
    await seedOrganizations([ORG_A, ORG_B]);
    // Public, weekly: 1 day overdue is 1/7 of the interval; 3.5 days is 1/2.
    await publicRepo("public-day", at(-DAY));
    await publicRepo("public-half", at(-3.5 * DAY));
    await publicRepo("public-later", at(HOUR));
    await publicRepo("public-unpublished", at(-WEEK), { published: false });
    await publicRepo("public-never", null);
    await publicRepo("turned-private", at(-WEEK), { visibility: "private" });
    // Private: 3 hours overdue on a 4-hour schedule is 3/4; 2 days on 30 days is 1/15.
    await privateRepo("private-hourly", ORG_A, { hours: 4, due: at(-3 * HOUR) });
    await privateRepo("private-monthly", ORG_B, { hours: 720, due: at(-2 * DAY) });
    await privateRepo("private-later", ORG_A, { hours: 24, due: at(HOUR) });
    await privateRepo("private-paused", ORG_A, { hours: 1, due: at(-WEEK) }, { paused: "x" });
    await privateRepo("private-broken", ORG_B, { hours: 1, due: at(-WEEK) }, { status: "broken" });
    await privateRepo("private-off", ORG_B, null);
    // An Organization's schedule of a repository that turned public: Clavis refreshes it now.
    await privateRepo("now-public", ORG_A, { hours: 1, due: at(-WEEK) }, { visibility: "public" });
  });

  afterAll(async () => {
    await close();
  });

  it("merges public and private items, most overdue relative to their interval first", async () => {
    const due = await dueItems(db, NOW, 25, WEEK);
    expect(names(due)).toEqual(["private-hourly", "public-half", "public-day", "private-monthly"]);
  });

  it("describes each item with its kind, due time and interval", async () => {
    const due = await dueItems(db, NOW, 25, WEEK);
    expect(due).toContainEqual({
      kind: "public",
      repoId: ids["public-day"],
      dueAt: at(-DAY),
      intervalMs: WEEK,
    });
    expect(due).toContainEqual({
      kind: "private",
      orgId: ORG_A,
      repoId: ids["private-hourly"],
      dueAt: at(-3 * HOUR),
      intervalMs: 4 * HOUR,
    });
  });

  it("takes at most `limit` items", async () => {
    expect(names(await dueItems(db, NOW, 2, WEEK))).toEqual(["private-hourly", "public-half"]);
  });
});
