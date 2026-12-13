import { and, asc, eq, isNotNull, lte, sql } from "drizzle-orm";
import { withOrgContext, type Db } from "../db/client.js";
import { repos } from "../db/schema.js";

const HOUR_MS = 60 * 60 * 1000;
/** The most jitter a due time gets, whatever the interval. */
const MAX_JITTER_MS = 6 * HOUR_MS;
/** Jitter is up to this share of the interval. */
const JITTER_SHARE = 0.1;

/**
 * When an item is due again: one interval from `now`, plus up to a tenth of
 * it and at most 6 hours, so items checked together drift apart instead of
 * coming due in the same tick for ever. `random` returns a number in [0, 1).
 */
export function nextDueAt(now: Date, intervalMs: number, random: () => number): Date {
  const jitter = Math.min(random() * JITTER_SHARE * intervalMs, MAX_JITTER_MS);
  return new Date(now.getTime() + intervalMs + Math.floor(jitter));
}

/** A repository whose scheduled check is due: a public wiki, or one Organization's private schedule. */
export type DueItem =
  | { kind: "public"; repoId: string; dueAt: Date; intervalMs: number }
  | { kind: "private"; orgId: string; repoId: string; dueAt: Date; intervalMs: number };

/** How overdue an item is, as a share of its interval. */
function overdueShare(item: DueItem, now: Date): number {
  return (now.getTime() - item.dueAt.getTime()) / item.intervalMs;
}

/**
 * Up to `limit` items due at `now`, most overdue relative to their interval
 * first, so an hourly private schedule is not starved by weekly public ones
 * after a long downtime.
 *
 * Public items are public repositories with a published wiki; private items
 * come from due_private_refreshes, the one read across Organizations, which
 * leaves out paused schedules and broken entries and returns ids and times
 * only.
 */
export async function dueItems(
  db: Db,
  now: Date,
  limit: number,
  publicIntervalMs: number,
): Promise<DueItem[]> {
  const publicRows = await withOrgContext(db, null, (tx) =>
    tx
      .select({ repoId: repos.id, dueAt: repos.refreshDueAt })
      .from(repos)
      .where(
        and(
          lte(repos.refreshDueAt, now),
          eq(repos.visibility, "public"),
          isNotNull(repos.publishedRevisionId),
        ),
      )
      .orderBy(asc(repos.refreshDueAt), asc(repos.id))
      .limit(limit),
  );
  const privateRows = await withOrgContext(db, null, (tx) =>
    tx.execute<{
      org_id: string;
      repo_id: string;
      refresh_due_at: Date | string;
      refresh_interval_hours: number;
    }>(sql`
      SELECT org_id, repo_id, refresh_due_at, refresh_interval_hours
      FROM due_private_refreshes(${now.toISOString()}::timestamptz, ${limit})
    `),
  );

  const items: DueItem[] = [
    ...publicRows.map((row): DueItem => ({
      kind: "public",
      repoId: row.repoId,
      dueAt: row.dueAt!,
      intervalMs: publicIntervalMs,
    })),
    ...privateRows.map((row): DueItem => ({
      kind: "private",
      orgId: row.org_id,
      repoId: row.repo_id,
      dueAt: new Date(row.refresh_due_at),
      intervalMs: row.refresh_interval_hours * HOUR_MS,
    })),
  ];
  return items
    .sort(
      (a, b) =>
        overdueShare(b, now) - overdueShare(a, now) ||
        a.dueAt.getTime() - b.dueAt.getTime() ||
        a.repoId.localeCompare(b.repoId),
    )
    .slice(0, limit);
}
