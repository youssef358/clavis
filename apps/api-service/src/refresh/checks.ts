import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { withOrgContext, type Db, type DbTx } from "../db/client.js";
import { repos, wikiRevisions, workspaceRepos } from "../db/schema.js";

/** Whose schedule a check belongs to: a public wiki's, or one Organization's private one. */
export type ScheduleTarget =
  { kind: "public"; repoId: string } | { kind: "private"; orgId: string; repoId: string };

/** A scheduled check: whose schedule, at the interval it was listed with. */
export type ScheduledCheck = ScheduleTarget & { intervalMs: number };

const HOUR_MS = 3_600_000;

/** What a check compares a new head with. */
export interface ScheduleHeads {
  /** The head the last check saw. */
  lastCheckedHead: string | null;
  /** The head whose scheduled Generation failed: not tried again until the head moves. */
  lastFailedHead: string | null;
  /** The commit of the wiki served now, whatever model wrote it. */
  servedHead: string | null;
}

/**
 * Records a check of `check` that saw `head`, and when it is due next. A
 * public wiki's columns are global and written in the platform context, only
 * while it is still public; a private schedule's are written in its
 * Organization's context, and only while the schedule is still on, so a
 * check that ends after an admin turned it off leaves it off. An admin who
 * changed the interval meanwhile keeps the due time they set.
 */
export async function recordChecked(
  db: Db,
  check: ScheduledCheck,
  head: string,
  nextDue: Date,
): Promise<void> {
  await writeCheck(db, check, { lastCheckedHead: head, refreshDueAt: nextDue });
}

/**
 * Records that the scheduled Generation of `head` failed. It spent money, so
 * the same head is not tried again until it moves or a member refreshes.
 */
export async function recordFailedHead(
  db: Db,
  check: ScheduledCheck,
  head: string,
  nextDue: Date,
): Promise<void> {
  await writeCheck(db, check, {
    lastCheckedHead: head,
    lastFailedHead: head,
    refreshDueAt: nextDue,
  });
}

/**
 * Puts off the next check of `check` until `until`, recording nothing else:
 * an item that could not be checked or generated this tick (a daily limit, a
 * run already going, GitHub out of reach) is tried again then, behind the
 * items more overdue, so a few put off every hour never fill a tick.
 */
export async function deferCheck(db: Db, check: ScheduledCheck, until: Date): Promise<void> {
  await writeSchedule(db, check, { refreshDueAt: until });
}

async function writeCheck(
  db: Db,
  check: ScheduledCheck,
  values: { lastCheckedHead: string; lastFailedHead?: string; refreshDueAt: Date },
): Promise<void> {
  await writeSchedule(db, check, { ...values, lastCheckedAt: sql`now()` });
}

async function writeSchedule(
  db: Db,
  check: ScheduledCheck,
  values: { refreshDueAt: Date } & Record<string, unknown>,
): Promise<void> {
  if (check.kind === "public") {
    await withOrgContext(db, null, (tx) =>
      tx
        .update(repos)
        .set(values)
        .where(and(eq(repos.id, check.repoId), eq(repos.visibility, "public"))),
    );
    return;
  }
  const { orgId, repoId } = check;
  const listedHours = Math.round(check.intervalMs / HOUR_MS);
  const refreshDueAt = sql`case when ${workspaceRepos.refreshIntervalHours} = ${listedHours}
    then ${values.refreshDueAt.toISOString()}::timestamptz else ${workspaceRepos.refreshDueAt} end`;
  await withOrgContext(db, orgId, (tx) =>
    tx
      .update(workspaceRepos)
      .set({ ...values, refreshDueAt })
      .where(
        and(
          eq(workspaceRepos.orgId, orgId),
          eq(workspaceRepos.repoId, repoId),
          isNotNull(workspaceRepos.refreshIntervalHours),
        ),
      ),
  );
}

/**
 * Pauses a private schedule with `reason`, which an admin reads and clears
 * by resuming it. True only for the call that paused it, and only that call
 * runs `then`, in the same transaction: its members are told once, and a
 * failure to tell them undoes the pause, so a retry pauses and tells again.
 */
export async function pauseSchedule(
  db: Db,
  orgId: string,
  repoId: string,
  reason: string,
  then?: (tx: DbTx) => Promise<void>,
): Promise<boolean> {
  return withOrgContext(db, orgId, async (tx) => {
    const paused = await tx
      .update(workspaceRepos)
      .set({ refreshPausedReason: reason })
      .where(
        and(
          eq(workspaceRepos.orgId, orgId),
          eq(workspaceRepos.repoId, repoId),
          isNotNull(workspaceRepos.refreshIntervalHours),
          isNull(workspaceRepos.refreshPausedReason),
        ),
      )
      .returning({ id: workspaceRepos.id });
    if (paused.length === 0) return false;
    await then?.(tx);
    return true;
  });
}

/** The heads a check of `target` compares with; null when the repository or entry is gone. */
export async function scheduleHeads(db: Db, target: ScheduleTarget): Promise<ScheduleHeads | null> {
  if (target.kind === "public") {
    const [row] = await withOrgContext(db, null, (tx) =>
      tx
        .select({
          lastCheckedHead: repos.lastCheckedHead,
          lastFailedHead: repos.lastFailedHead,
          servedHead: wikiRevisions.commitSha,
        })
        .from(repos)
        .leftJoin(
          wikiRevisions,
          and(
            eq(wikiRevisions.id, repos.publishedRevisionId),
            eq(wikiRevisions.status, "published"),
          ),
        )
        .where(eq(repos.id, target.repoId)),
    );
    return row ?? null;
  }
  const { orgId, repoId } = target;
  const [row] = await withOrgContext(db, orgId, (tx) =>
    tx
      .select({
        lastCheckedHead: workspaceRepos.lastCheckedHead,
        lastFailedHead: workspaceRepos.lastFailedHead,
        servedHead: wikiRevisions.commitSha,
      })
      .from(workspaceRepos)
      .leftJoin(
        wikiRevisions,
        and(
          eq(wikiRevisions.id, workspaceRepos.publishedRevisionId),
          eq(wikiRevisions.status, "published"),
        ),
      )
      .where(and(eq(workspaceRepos.orgId, orgId), eq(workspaceRepos.repoId, repoId))),
  );
  return row ?? null;
}
