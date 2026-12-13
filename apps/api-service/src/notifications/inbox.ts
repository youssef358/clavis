import {
  GENERATION_NOTIFICATION_TYPES,
  notificationView,
  type GenerationStatus,
  type NotificationList,
  type NotificationView,
} from "@clavis/shared";
import { and, count, desc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { withOrgContext, type Db, type DbTx } from "../db/client.js";
import {
  decodeCursor,
  encodeCursor,
  exactUtc,
  olderThan,
  type TimePosition,
} from "../db/cursor.js";
import { notifications } from "../db/schema.js";
import { isUuid } from "../db/uuid.js";

/** Whose inbox: one member, in one Organization. */
export type InboxTarget = { orgId: string; userId: string };

/** The largest page `listNotifications` returns; the route refuses a larger `limit`. */
export const NOTIFICATION_PAGE_MAX = 50;

const NOTIFICATION_PAGE_DEFAULT = 20;

/** Rows `olderRepoNotice` reads at a time while it skips rows that break the contract. */
const NOTICE_SCAN_BATCH = 20;

// A `before` cursor that `listNotifications` did not issue: the route answers 400.
export { InvalidCursorError } from "../db/cursor.js";

/** created_at to the microsecond, as the cursor carries it. */
const createdAtExact = exactUtc(notifications.createdAt);

/** Rows strictly after `position` in the inbox order, newest first by (created_at, id). */
function olderInInbox(position: TimePosition): SQL {
  return olderThan(notifications.createdAt, notifications.id, position);
}

type InboxRow = {
  id: string;
  type: string;
  payload: unknown;
  readAt: Date | null;
  createdAt: Date;
  createdAtExact: string;
};

/** Up to `limit` rows matching `where`, newest first. */
function selectRows(tx: DbTx, where: SQL | undefined, limit: number): Promise<InboxRow[]> {
  return tx
    .select({
      id: notifications.id,
      type: notifications.type,
      payload: notifications.payload,
      readAt: notifications.readAt,
      createdAt: notifications.createdAt,
      createdAtExact,
    })
    .from(notifications)
    .where(where)
    .orderBy(desc(notifications.createdAt), desc(notifications.id))
    .limit(limit);
}

function positionOf(row: InboxRow): TimePosition {
  return { at: row.createdAtExact, id: row.id };
}

/**
 * A row as the shared contract shows it, or null when it breaks the contract:
 * a type outside NOTIFICATION_TYPES, a payload generationNotificationPayload
 * refuses, or a type that disagrees with the outcome. notify() checks all
 * three before it writes, so such a row comes from another writer (a newer
 * worker's type, a hand-made row); the inbox skips it rather than fail the
 * member's whole list. The warning names the row id only: the payload of a
 * malformed row could hold anything.
 */
function toView(row: InboxRow): NotificationView | null {
  const parsed = notificationView.safeParse({
    id: row.id,
    type: row.type,
    payload: row.payload,
    readAt: row.readAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  });
  if (parsed.success) return parsed.data;
  console.warn(`notification ${row.id} skipped: it does not match the notification contract`);
  return null;
}

/** Only this member's rows. The Organization comes from RLS (withOrgContext). */
function ownedBy(target: InboxTarget): SQL {
  return eq(notifications.userId, target.userId);
}

function pageSize(limit: number | undefined): number {
  if (limit === undefined) return NOTIFICATION_PAGE_DEFAULT;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(`limit must be a positive integer, got ${limit}`);
  }
  return Math.min(limit, NOTIFICATION_PAGE_MAX);
}

/**
 * The member's notifications in the Organization, newest first by
 * (created_at, id); with `unreadOnly`, the unread ones. `limit` defaults to 20
 * and is capped at 50; `before` is the `nextCursor` of the previous page, and
 * a malformed one throws InvalidCursorError.
 *
 * `nextCursor` is null on the last page. It points past the last row read,
 * skipped rows included, so a page may hold fewer than `limit` notifications
 * and still have a next one. `unreadCount` counts every unread row of the
 * member in the Organization, whatever the filter and cursor, skipped rows
 * included: it is what markAllNotificationsRead would clear.
 */
export async function listNotifications(
  db: Db,
  target: InboxTarget,
  options: { unreadOnly?: boolean; limit?: number; before?: string | null } = {},
): Promise<NotificationList> {
  const limit = pageSize(options.limit);
  const after = options.before == null ? null : decodeCursor(options.before);

  return withOrgContext(db, target.orgId, async (tx) => {
    const rows = await selectRows(
      tx,
      and(
        ownedBy(target),
        options.unreadOnly ? isNull(notifications.readAt) : undefined,
        after ? olderInInbox(after) : undefined,
      ),
      // One row more than the page, to know whether there is a next page.
      limit + 1,
    );
    const [unread] = await tx
      .select({ n: count() })
      .from(notifications)
      .where(and(ownedBy(target), isNull(notifications.readAt)));

    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      notifications: page.map(toView).filter((view) => view !== null),
      unreadCount: unread?.n ?? 0,
      nextCursor: rows.length > limit && last ? encodeCursor(positionOf(last)) : null,
    };
  });
}

/**
 * Marks one of the member's notifications read. Idempotent: a second call
 * keeps the first `read_at`. False when there is no such notification for
 * this member in this Organization (another member's and another
 * Organization's included, indistinguishably), or the id is not a uuid.
 */
export async function markNotificationRead(
  db: Db,
  target: InboxTarget,
  id: string,
): Promise<boolean> {
  if (!isUuid(id)) return false;
  return withOrgContext(db, target.orgId, async (tx) => {
    const updated = await tx
      .update(notifications)
      .set({ readAt: sql`coalesce(${notifications.readAt}, now())` })
      .where(and(eq(notifications.id, id), ownedBy(target)))
      .returning({ id: notifications.id });
    return updated.length > 0;
  });
}

/** Marks every unread notification of the member in the Organization read; returns how many. */
export async function markAllNotificationsRead(db: Db, target: InboxTarget): Promise<number> {
  return withOrgContext(db, target.orgId, async (tx) => {
    const updated = await tx
      .update(notifications)
      .set({ readAt: sql`now()` })
      .where(and(ownedBy(target), isNull(notifications.readAt)))
      .returning({ id: notifications.id });
    return updated.length;
  });
}

/** The member's last notice about a repository, as the Generation status shows it. */
export type RepoNotice = NonNullable<GenerationStatus["lastNotice"]>;

/** The repository a notification is about, as its payload names it. */
const aboutRepoId = sql<string>`${notifications.payload} ->> 'repoId'`;

/** Only a notification about a Generation is a repository's notice; a paused schedule is not. */
const aboutGeneration = inArray(notifications.type, [...GENERATION_NOTIFICATION_TYPES]);

function noticeOf(view: NotificationView): RepoNotice | null {
  if (view.type === "refresh.schedule_paused") return null;
  return { notificationId: view.id, createdAt: view.createdAt, payload: view.payload };
}

/**
 * The member's newest notice about one repository that the shared contract
 * accepts, among the rows older than `after`; null when none is left.
 */
async function olderRepoNotice(
  tx: DbTx,
  target: InboxTarget,
  repoId: string,
  after: TimePosition | null,
): Promise<RepoNotice | null> {
  const aboutRepo = and(ownedBy(target), aboutGeneration, sql`${aboutRepoId} = ${repoId}`);
  for (;;) {
    const rows = await selectRows(
      tx,
      and(aboutRepo, after ? olderInInbox(after) : undefined),
      NOTICE_SCAN_BATCH,
    );
    for (const row of rows) {
      const view = toView(row);
      const notice = view ? noticeOf(view) : null;
      if (notice) return notice;
    }
    const last = rows.at(-1);
    if (rows.length < NOTICE_SCAN_BATCH || !last) return null;
    after = positionOf(last);
  }
}

/**
 * The member's newest notification about each repository that the shared
 * contract accepts; a repository with none has no entry. It also reports an
 * attempt refused before any Generation Run existed, which only a notification
 * records. Read or not: the status shows what the member was last told.
 *
 * One query reads the newest notification about every repository at once. A
 * repository whose newest one breaks the contract (a row notify() never
 * writes) has its older ones read on their own, NOTICE_SCAN_BATCH at a time.
 */
export async function latestRepoNotices(
  db: Db,
  target: InboxTarget & { repoIds: readonly string[] },
): Promise<Map<string, RepoNotice>> {
  const repoIds = [...new Set(target.repoIds)];
  const notices = new Map<string, RepoNotice>();
  if (repoIds.length === 0) return notices;
  return withOrgContext(db, target.orgId, async (tx) => {
    const newest = await tx
      .selectDistinctOn([aboutRepoId], {
        repoId: aboutRepoId,
        id: notifications.id,
        type: notifications.type,
        payload: notifications.payload,
        readAt: notifications.readAt,
        createdAt: notifications.createdAt,
        createdAtExact,
      })
      .from(notifications)
      .where(and(ownedBy(target), aboutGeneration, inArray(aboutRepoId, repoIds)))
      .orderBy(aboutRepoId, desc(notifications.createdAt), desc(notifications.id));
    for (const row of newest) {
      const view = toView(row);
      const notice = view
        ? noticeOf(view)
        : await olderRepoNotice(tx, target, row.repoId, positionOf(row));
      if (notice) notices.set(row.repoId, notice);
    }
    return notices;
  });
}

/** The member's newest notification about one repository: latestRepoNotices for one. */
export async function latestRepoNotice(
  db: Db,
  target: InboxTarget & { repoId: string },
): Promise<RepoNotice | null> {
  const notices = await latestRepoNotices(db, { ...target, repoIds: [target.repoId] });
  return notices.get(target.repoId) ?? null;
}
