import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import {
  generationStatus,
  notificationList,
  type GenerationNotificationPayload,
} from "@clavis/shared";
import { createDb, type Db } from "../src/db/client.js";
import {
  InvalidCursorError,
  latestRepoNotice,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from "../src/notifications/inbox.js";
import { notify } from "../src/notifications/notify.js";
import { resetTestDb, seedOrganizations, seedUser, setupTestDb } from "./helpers/test-db.js";

/** The inbox under test. */
const ORG_A = "org_inbox_a";
/** Another tenant. Its rows here name USER too, so only the Organization scope keeps them out of ORG_A's inbox. */
const ORG_B = "org_inbox_b";
const USER = "user_inbox";
/** Another member of ORG_A: their notifications are theirs alone. */
const OTHER_USER = "user_inbox_other";

const REPO = "8a1f0c52-5d0e-4a8e-9a4c-2f1f8f7f6b11";
const OTHER_REPO = "1c2b3a49-5d0e-4a8e-9a4c-2f1f8f7f6b22";
const REVISION = "0b7c6a8e-1a2b-4c3d-8e9f-0a1b2c3d4e5f";

const A = { orgId: ORG_A, userId: USER };

let db: Db;
let close: () => Promise<void>;
/** The migrations owner: inserts rows notify() would refuse, at chosen times, bypassing RLS. */
let owner: Db;
let closeOwner: () => Promise<void>;

function published(repoId = REPO): GenerationNotificationPayload {
  return {
    repoId,
    repoFullName: "acme/widgets",
    revisionId: REVISION,
    outcome: "published",
    failure: null,
  };
}

function failed(repoId = REPO): GenerationNotificationPayload {
  return {
    repoId,
    repoFullName: "acme/widgets",
    revisionId: null,
    outcome: "failed",
    failure: {
      kind: "user_fixable",
      reason: "llm_invalid_key",
      message: "OpenRouter rejected this organization's API key. Update it in the settings.",
    },
  };
}

/** 2026-11-08T10:00:<second>.<micro>Z, with all six fractional digits Postgres keeps. */
function at(second: number, micro = 0): string {
  return `2026-11-08T10:00:${String(second).padStart(2, "0")}.${String(micro).padStart(6, "0")}Z`;
}

/** What JSON.stringify writes for `at(second, micro)`: milliseconds only. */
function iso(second: number, micro = 0): string {
  return new Date(at(second, micro)).toISOString();
}

interface Row {
  createdAt: string;
  orgId?: string;
  userId?: string;
  type?: string;
  payload?: unknown;
  readAt?: string | null;
}

/** Inserts a notification as the owner and returns its id. */
async function insert(row: Row): Promise<string> {
  const [inserted] = await owner.execute<{ id: string }>(sql`
    INSERT INTO notifications (org_id, user_id, type, payload, created_at, read_at)
    VALUES (
      ${row.orgId ?? ORG_A},
      ${row.userId ?? USER},
      ${row.type ?? "generation.succeeded"},
      ${JSON.stringify(row.payload ?? published())}::jsonb,
      ${row.createdAt}::timestamptz,
      ${row.readAt ?? null}::timestamptz
    )
    RETURNING id
  `);
  return inserted!.id;
}

/** Every row's read_at as Postgres prints it (to the microsecond), as the owner sees it. */
async function readAts(): Promise<Map<string, string | null>> {
  const rows = await owner.execute<{ id: string; read_at: string | null }>(
    sql`SELECT id, read_at::text FROM notifications`,
  );
  return new Map(rows.map((row) => [row.id, row.read_at]));
}

/** Follows nextCursor to the end and returns the ids of every page. */
async function allPages(limit: number, unreadOnly = false): Promise<string[][]> {
  const pages: string[][] = [];
  let before: string | null = null;
  do {
    const page = await listNotifications(db, A, { limit, unreadOnly, before });
    pages.push(page.notifications.map((n) => n.id));
    before = page.nextCursor;
  } while (before !== null && pages.length < 100);
  return pages;
}

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  ({ db: owner, close: closeOwner } = createDb(process.env.DATABASE_URL_TEST_MIGRATIONS!));
  await resetTestDb();
  await seedOrganizations([ORG_A, ORG_B]);
  await seedUser(USER, [ORG_A]);
  await seedUser(OTHER_USER, [ORG_A]);
});

afterAll(async () => {
  await closeOwner();
  await close();
});

beforeEach(async () => {
  await owner.execute(sql`TRUNCATE notifications`);
  vi.restoreAllMocks();
});

describe("listNotifications", () => {
  it("lists what notify() wrote, as the shared contract reads it", async () => {
    await notify(db, { ...A, type: "generation.failed", payload: failed() });

    const list = await listNotifications(db, A);
    expect(notificationList.parse(list)).toEqual(list);
    expect(list).toMatchObject({
      notifications: [{ type: "generation.failed", payload: failed(), readAt: null }],
      unreadCount: 1,
      nextCursor: null,
    });
  });

  it("lists the member's own notifications in this organization, newest first", async () => {
    const oldest = await insert({ createdAt: at(1), readAt: at(5) });
    const middle = await insert({
      createdAt: at(2),
      type: "generation.failed",
      payload: failed(),
    });
    const newest = await insert({ createdAt: at(3) });
    // Not USER's, or not in ORG_A: never listed, never counted.
    const others = [
      await insert({ createdAt: at(4), userId: OTHER_USER }),
      await insert({ createdAt: at(4), orgId: ORG_B }),
    ];

    const list = await listNotifications(db, A);
    expect(list.notifications.map((n) => n.id)).toEqual([newest, middle, oldest]);
    expect(list.notifications[2]).toEqual({
      id: oldest,
      type: "generation.succeeded",
      payload: published(),
      readAt: iso(5),
      createdAt: iso(1),
    });
    expect(list.unreadCount).toBe(2);
    expect(list.nextCursor).toBeNull();

    // The other rows are really there: only the user filter and RLS hide them.
    expect((await readAts()).size).toBe(5);
    const theirs = await listNotifications(db, { orgId: ORG_A, userId: OTHER_USER });
    expect(theirs.notifications.map((n) => n.id)).toEqual([others[0]]);
    const inB = await listNotifications(db, { orgId: ORG_B, userId: USER });
    expect(inB.notifications.map((n) => n.id)).toEqual([others[1]]);
    expect(inB.unreadCount).toBe(1);
  });

  it("pages through rows that share a created_at, with none lost and none twice", async () => {
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push(await insert({ createdAt: at(7) }));
    // Ties are ordered by id, descending.
    const expected = [...ids].sort().reverse();

    const pages = await allPages(2);
    expect(pages.map((page) => page.length)).toEqual([2, 2, 1]);
    expect(pages.flat()).toEqual(expected);
  });

  it("keeps apart rows that differ only below the millisecond", async () => {
    // A cursor built from a Date (milliseconds) would skip the two older rows.
    const first = await insert({ createdAt: at(9, 123_456) });
    const second = await insert({ createdAt: at(9, 123_400) });
    const third = await insert({ createdAt: at(9, 123_000) });

    expect((await allPages(1)).flat()).toEqual([first, second, third]);
    const [newest] = (await listNotifications(db, A)).notifications;
    expect(newest?.createdAt).toBe("2026-11-08T10:00:09.123Z");
  });

  it("lists unread notifications only, while unreadCount counts every unread one", async () => {
    const unread = [await insert({ createdAt: at(3) }), await insert({ createdAt: at(1) })];
    await insert({ createdAt: at(2), readAt: at(4) });

    const list = await listNotifications(db, A, { unreadOnly: true });
    expect(list.notifications.map((n) => n.id)).toEqual(unread);
    expect(list.unreadCount).toBe(2);
    expect((await allPages(1, true)).flat()).toEqual(unread);

    const firstOnly = await listNotifications(db, A, { limit: 1 });
    expect(firstOnly.unreadCount).toBe(2);
  });

  it("returns 20 by default and never more than 50", async () => {
    await owner.execute(sql`
      INSERT INTO notifications (org_id, user_id, type, payload, created_at)
      SELECT ${ORG_A}, ${USER}, 'generation.succeeded', ${JSON.stringify(published())}::jsonb,
             timestamptz '2026-11-08T10:00:00Z' + make_interval(secs => n)
      FROM generate_series(1, 55) AS n
    `);

    const byDefault = await listNotifications(db, A);
    expect(byDefault.notifications).toHaveLength(20);
    expect(byDefault.nextCursor).not.toBeNull();
    expect((await listNotifications(db, A, { limit: 100 })).notifications).toHaveLength(50);
    expect((await allPages(50)).map((page) => page.length)).toEqual([50, 5]);
    await expect(listNotifications(db, A, { limit: 0 })).rejects.toThrow(RangeError);
  });

  it("skips a row that breaks the contract, naming only its id", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const valid = await insert({ createdAt: at(1) });
    const broken = [
      // A type this API does not know (a newer worker's, say).
      await insert({ createdAt: at(2), type: "generation.started" }),
      // The worker's diagnostics, which never belong in a notification.
      await insert({
        createdAt: at(3),
        type: "generation.failed",
        payload: { ...failed(), failure: { ...failed().failure, detail: "secret-detail" } },
      }),
      // A type that disagrees with its outcome.
      await insert({ createdAt: at(4), type: "generation.succeeded", payload: failed() }),
      await insert({ createdAt: at(5), payload: "secret-text" }),
    ];

    const list = await listNotifications(db, A);
    expect(list.notifications.map((n) => n.id)).toEqual([valid]);
    // Unread rows the list skips still count: they are what read-all clears.
    expect(list.unreadCount).toBe(5);
    expect(warn).toHaveBeenCalledTimes(4);
    const warned = warn.mock.calls.map((call) => call.join(" "));
    for (const id of broken) expect(warned.some((line) => line.includes(id))).toBe(true);
    expect(warned.join("\n")).not.toMatch(/secret|acme/);
  });

  it("moves past skipped rows: a page can come back short, even empty, and still have a next one", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const newest = await insert({ createdAt: at(3) });
    await insert({ createdAt: at(2), type: "generation.started" });
    const oldest = await insert({ createdAt: at(1) });

    const first = await listNotifications(db, A, { limit: 2 });
    expect(first.notifications.map((n) => n.id)).toEqual([newest]);
    expect(first.nextCursor).not.toBeNull();
    const second = await listNotifications(db, A, { limit: 2, before: first.nextCursor });
    expect(second.notifications.map((n) => n.id)).toEqual([oldest]);
    expect(second.nextCursor).toBeNull();

    // One row a page: the skipped row's page is empty, and paging goes on past it.
    expect(await allPages(1)).toEqual([[newest], [], [oldest]]);
    // Each page reads past the skipped row once, never again.
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("refuses a cursor it did not issue, before any query", async () => {
    await insert({ createdAt: at(2) });
    await insert({ createdAt: at(1) });
    const { nextCursor } = await listNotifications(db, A, { limit: 1 });
    expect(nextCursor).not.toBeNull();

    const encode = (text: string) => Buffer.from(text, "utf8").toString("base64url");
    const id = "6f5e4d3c-2b1a-4f0e-9d8c-7b6a59483726";
    for (const before of [
      "",
      "not a cursor",
      `${nextCursor}A`,
      encode(`${at(1)}`),
      encode(`${at(1)}|${id}|x`),
      encode(`${at(1)}|not-a-uuid`),
      encode(`${iso(1)}|${id}`),
      encode(`2026-02-31T10:00:00.000000Z|${id}`),
      encode(`2026-11-08T24:00:00.000000Z|${id}`),
      encode(`2026-13-01T10:00:00.000000Z|${id}`),
      encode(`0000-01-01T00:00:00.000000Z|${id}`),
    ]) {
      await expect(listNotifications(db, A, { before }), before).rejects.toThrow(
        InvalidCursorError,
      );
    }
  });
});

describe("markNotificationRead", () => {
  it("marks the member's own notification read, and keeps the first read time", async () => {
    const id = await insert({ createdAt: at(1) });

    expect(await markNotificationRead(db, A, id)).toBe(true);
    const firstRead = (await readAts()).get(id);
    expect(firstRead).toEqual(expect.any(String));
    expect(await markNotificationRead(db, A, id)).toBe(true);
    expect((await readAts()).get(id)).toEqual(firstRead);
    expect((await listNotifications(db, A)).unreadCount).toBe(0);
  });

  it("answers false for another member's, another organization's, an unknown id or a non-uuid", async () => {
    const theirs = await insert({ createdAt: at(1), userId: OTHER_USER });
    const inB = await insert({ createdAt: at(2), orgId: ORG_B });

    for (const id of [theirs, inB, "00000000-0000-4000-8000-000000000000", "not-a-uuid", ""]) {
      expect(await markNotificationRead(db, A, id), id).toBe(false);
    }
    expect([...(await readAts()).values()]).toEqual([null, null]);
    // ORG_B's own context marks it read.
    expect(await markNotificationRead(db, { orgId: ORG_B, userId: USER }, inB)).toBe(true);
  });
});

describe("markAllNotificationsRead", () => {
  it("marks every unread notification of the member in this organization, and only those", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const mine = [
      await insert({ createdAt: at(1) }),
      await insert({ createdAt: at(2), type: "generation.started" }),
    ];
    const alreadyRead = await insert({ createdAt: at(3), readAt: at(4) });
    const untouched = [
      await insert({ createdAt: at(5), userId: OTHER_USER }),
      await insert({ createdAt: at(6), orgId: ORG_B }),
    ];
    const before = await readAts();

    expect(await markAllNotificationsRead(db, A)).toBe(2);
    const after = await readAts();
    for (const id of mine) expect(after.get(id)).toEqual(expect.any(String));
    expect(after.get(alreadyRead)).toEqual(before.get(alreadyRead));
    for (const id of untouched) expect(after.get(id)).toBeNull();
    expect((await listNotifications(db, A)).unreadCount).toBe(0);

    expect(await markAllNotificationsRead(db, A)).toBe(0);
  });
});

describe("latestRepoNotice", () => {
  it("returns the member's newest valid notice about the repository, read or not", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await insert({ createdAt: at(1), type: "generation.failed", payload: failed() });
    const latest = await insert({ createdAt: at(2), readAt: at(3) });
    // Newer, but about another repository, for another member, in another
    // organization, or breaking the contract.
    await insert({ createdAt: at(4), payload: published(OTHER_REPO) });
    await insert({ createdAt: at(5), userId: OTHER_USER });
    await insert({ createdAt: at(6), orgId: ORG_B });
    await insert({ createdAt: at(7), type: "generation.failed" });

    const notice = await latestRepoNotice(db, { ...A, repoId: REPO });
    expect(notice).toEqual({ notificationId: latest, createdAt: iso(2), payload: published() });
    const status = { running: null, lastFinished: null, lastNotice: notice };
    expect(generationStatus.parse(status)).toEqual(status);
  });

  it("finds a valid notice behind more broken rows than one read returns", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const valid = await insert({ createdAt: at(1), type: "generation.failed", payload: failed() });
    // About the repository, of a Generation type, and with a payload the contract refuses.
    for (let i = 0; i < 45; i++) {
      await insert({ createdAt: at(2), payload: { repoId: REPO, outcome: "started" } });
    }

    const notice = await latestRepoNotice(db, { ...A, repoId: REPO });
    expect(notice?.notificationId).toBe(valid);
    expect(notice?.payload).toEqual(failed());
  });

  it("lists a paused schedule in the inbox, but never as a repository's Generation notice", async () => {
    const generation = await insert({ createdAt: at(1) });
    const paused = await insert({
      createdAt: at(2),
      type: "refresh.schedule_paused",
      payload: { repoId: REPO, repoFullName: "acme/api", reason: "source_unavailable" },
    });

    const list = await listNotifications(db, A);
    expect(notificationList.parse(list)).toEqual(list);
    expect(list.notifications.map((notification) => notification.id)).toEqual([paused, generation]);
    expect((await latestRepoNotice(db, { ...A, repoId: REPO }))?.notificationId).toBe(generation);
  });

  it("returns null when the member was told nothing about the repository", async () => {
    await insert({ createdAt: at(1), payload: published(OTHER_REPO) });
    await insert({ createdAt: at(2), userId: OTHER_USER });

    expect(await latestRepoNotice(db, { ...A, repoId: REPO })).toBeNull();
  });
});
