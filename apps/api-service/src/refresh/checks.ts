import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { withOrgContext, type Db } from "../db/client.js";
import { repos, wikiRevisions, workspaceRepos } from "../db/schema.js";

/** Whose schedule a check belongs to: a public wiki's, or one Organization's private one. */
export type ScheduleTarget =
  { kind: "public"; repoId: string } | { kind: "private"; orgId: string; repoId: string };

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
 * Records a check of `target` that saw `head`, and when it is due next. A
 * public wiki's columns are global and written in the platform context; a
 * private schedule's are written in its Organization's context, and only
 * while the schedule is still on, so a check that ends after an admin turned
 * it off leaves it off.
 */
export async function recordChecked(
  db: Db,
  target: ScheduleTarget,
  head: string,
  nextDue: Date,
): Promise<void> {
  await writeCheck(db, target, { lastCheckedHead: head, refreshDueAt: nextDue });
}

/**
 * Records that the scheduled Generation of `head` failed. It spent money, so
 * the same head is not tried again until it moves or a member refreshes.
 */
export async function recordFailedHead(
  db: Db,
  target: ScheduleTarget,
  head: string,
  nextDue: Date,
): Promise<void> {
  await writeCheck(db, target, {
    lastCheckedHead: head,
    lastFailedHead: head,
    refreshDueAt: nextDue,
  });
}

async function writeCheck(
  db: Db,
  target: ScheduleTarget,
  values: { lastCheckedHead: string; lastFailedHead?: string; refreshDueAt: Date },
): Promise<void> {
  const set = { ...values, lastCheckedAt: sql`now()` };
  if (target.kind === "public") {
    await withOrgContext(db, null, (tx) =>
      tx.update(repos).set(set).where(eq(repos.id, target.repoId)),
    );
    return;
  }
  const { orgId, repoId } = target;
  await withOrgContext(db, orgId, (tx) =>
    tx
      .update(workspaceRepos)
      .set(set)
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
 * by resuming it. True only for the call that paused it, so its members are
 * told once.
 */
export async function pauseSchedule(
  db: Db,
  orgId: string,
  repoId: string,
  reason: string,
): Promise<boolean> {
  const paused = await withOrgContext(db, orgId, (tx) =>
    tx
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
      .returning({ id: workspaceRepos.id }),
  );
  return paused.length > 0;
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
