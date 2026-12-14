import type { RefreshSchedule } from "@clavis/shared";
import { and, eq, sql } from "drizzle-orm";
import { withOrgContext, type Db } from "../db/client.js";
import { repos, workspaceRepos } from "../db/schema.js";
import { isUuid } from "../db/uuid.js";
import { scheduleColumns, scheduleOf } from "./list.js";

export type SetRefreshScheduleResult =
  | { ok: true; schedule: RefreshSchedule }
  | { ok: false; reason: "not_in_workspace" }
  | { ok: false; reason: "public_repository" };

/**
 * Sets, changes or turns off a private repository's refresh schedule in the
 * Organization's Workspace, as `userId`, an admin. A schedule is first due one
 * interval from now; saving the interval already set keeps its next check. One
 * that had paused resumes: the pause is cleared and it is due now, so an admin
 * who fixed the cause sees it checked within the hour.
 * A public repository has no schedule of the Organization's: Clavis refreshes
 * its wiki itself.
 */
export async function setRefreshSchedule(
  db: Db,
  target: { orgId: string; repoId: string; userId: string },
  intervalHours: number | null,
): Promise<SetRefreshScheduleResult> {
  const { orgId, repoId, userId } = target;
  if (!isUuid(repoId)) return { ok: false, reason: "not_in_workspace" };
  return withOrgContext(db, orgId, async (tx) => {
    const where = and(eq(workspaceRepos.orgId, orgId), eq(workspaceRepos.repoId, repoId));
    const [entry] = await tx
      .select({
        visibility: repos.visibility,
        intervalHours: workspaceRepos.refreshIntervalHours,
        dueAt: workspaceRepos.refreshDueAt,
        pausedReason: workspaceRepos.refreshPausedReason,
      })
      .from(workspaceRepos)
      .innerJoin(repos, eq(repos.id, workspaceRepos.repoId))
      .where(where)
      .for("update", { of: workspaceRepos })
      .limit(1);
    if (!entry) return { ok: false, reason: "not_in_workspace" } as const;
    if (entry.visibility === "public") return { ok: false, reason: "public_repository" } as const;

    const dueAt =
      intervalHours === null
        ? null
        : entry.pausedReason !== null
          ? sql`now()`
          : intervalHours === entry.intervalHours
            ? entry.dueAt
            : sql`now() + make_interval(hours => ${intervalHours})`;
    await tx
      .update(workspaceRepos)
      .set({
        refreshIntervalHours: intervalHours,
        refreshDueAt: dueAt,
        refreshPausedReason: null,
        refreshSetBy: userId,
        refreshSetAt: sql`now()`,
      })
      .where(where);
    const [row] = await tx
      .select(scheduleColumns)
      .from(workspaceRepos)
      .innerJoin(repos, eq(repos.id, workspaceRepos.repoId))
      .where(where);
    return { ok: true, schedule: scheduleOf(row!) } as const;
  });
}
