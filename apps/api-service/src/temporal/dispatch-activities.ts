import { eq } from "drizzle-orm";
import { EmptyRemoteError, GitCommandError } from "../clone/git.js";
import type { RepoCache } from "../clone/repo-cache.js";
import type { WorkerConfig } from "../config.js";
import { withOrgContext, type Db } from "../db/client.js";
import { repos } from "../db/schema.js";
import { isLimitRefusal } from "../generation/failures.js";
import type { FailureInfo, GenerateWikiInput } from "../generation/job.js";
import { generationRecipients } from "../generation/requesters.js";
import { countRecentRuns } from "../generation/runs.js";
import { GithubInstallationUnavailableError, type GithubClient } from "../github/client.js";
import { parseRepoRef } from "../github/repo-ref.js";
import { loadOrgLlmConfig } from "../llm/org-config.js";
import { orgPrivateWikiSpentMicros, publicWikiSpentMicros } from "../llm/spend.js";
import { notifyIn } from "../notifications/notify.js";
import {
  deferCheck,
  pauseSchedule,
  recordChecked,
  recordFailedHead,
  scheduleHeads,
  type ScheduledCheck,
} from "../refresh/checks.js";
import { dueItems, nextDueAt } from "../refresh/due.js";
import { checkVisibility, dueForVisibility } from "../refresh/visibility.js";
import { refreshRepo } from "../repos/refresh.js";
import { loadWorkspaceRepo } from "../source/reconcile.js";
import { resolveSource } from "../source/resolve.js";
import { normalizeCommitSha } from "../wiki/identity.js";
import { GENERATION_EXECUTION_TIMEOUT_MS } from "./client.js";
import { generationWorkflowId, platformGenerationWorkflowId } from "./ids.js";

export interface DispatchDeps {
  db: Db;
  config: WorkerConfig;
  github: GithubClient;
  repoCache: Pick<RepoCache, "purgeRepo">;
  gitUrlFor: (fullName: string) => string;
  /** Draws the jitter of each next due time; Math.random in production. */
  random?: () => number;
}

/** A due item as the dispatcher's workflow carries it: whose schedule, and its interval. */
export type DispatchItem = ScheduledCheck;

/**
 * What a due item needs: a Generation of `head`, or nothing more this tick
 * ("done": its check, pause or skip is written), or another try next tick
 * ("deferred": a daily limit, or GitHub out of reach; it is put off by a few
 * minutes, so the next tick finds it behind the items more overdue).
 */
export type DispatchDecision =
  | {
      action: "generate";
      head: string;
      /** The usual id of the repository's Generation, so a run already going refuses this one. */
      workflowId: string;
      input: GenerateWikiInput;
      executionTimeoutMs: number;
    }
  | { action: "done" }
  | { action: "deferred" };

/** This tick's due items, and how many of their Generations may run at once. */
export interface DispatchPlan {
  items: DispatchItem[];
  concurrency: number;
}

/**
 * How the Generation a dispatch started ended, or that another run was
 * already on it. `revisionId` is null when the run claimed nothing; `failure`
 * is null for a run that ended without a result (timed out, terminated).
 */
export interface DispatchOutcome {
  item: DispatchItem;
  head: string;
  outcome: "published" | "cache_hit" | "failed" | "busy" | "running";
  revisionId: string | null;
  failure: Pick<FailureInfo, "kind" | "reason"> | null;
}

/** Why a private schedule pauses, as the paused notification names it. */
type PauseReason = "source_unavailable" | "repo_too_large" | "repo_replaced";

/** How many visibility reads run at once. */
const VISIBILITY_CONCURRENCY = 4;

/**
 * How long an item that could not go ahead is put off: due again before the
 * next tick, which takes it after the items more overdue than it.
 */
const PUT_OFF_MS = 10 * 60_000;

/**
 * The scheduled refresh's activities. Every read and write of a tick is here,
 * so the dispatchRefresh workflow only sequences them; the database holds
 * all the state, and a tick that fails is started over by the next one.
 */
export function createDispatchActivities(deps: DispatchDeps) {
  const { db, config } = deps;
  const settings = config.scheduledRefresh;
  const random = deps.random ?? Math.random;

  function nextDue(item: DispatchItem): Date {
    return nextDueAt(new Date(), item.intervalMs, random);
  }

  async function putOff(item: DispatchItem): Promise<{ action: "deferred" }> {
    await deferCheck(db, item, new Date(Date.now() + PUT_OFF_MS));
    return { action: "deferred" };
  }

  async function repoRow(repoId: string) {
    const [row] = await withOrgContext(db, null, (tx) =>
      tx
        .select({ githubId: repos.githubId, fullName: repos.fullName })
        .from(repos)
        .where(eq(repos.id, repoId)),
    );
    return row ?? null;
  }

  /**
   * Pauses a private schedule; the call that paused it tells every member,
   * once, in the pause's own transaction, so a retry after a failed notice
   * pauses and tells them again rather than not at all.
   */
  async function pause(orgId: string, repoId: string, reason: PauseReason): Promise<void> {
    const repoFullName = (await repoRow(repoId))?.fullName ?? repoId;
    const members = await generationRecipients(db, orgId, { trigger: "scheduled" });
    await pauseSchedule(db, orgId, repoId, reason, async (tx) => {
      for (const member of members) {
        await notifyIn(tx, {
          orgId,
          userId: member,
          type: "refresh.schedule_paused",
          payload: { repoId, repoFullName, reason },
        });
      }
    });
  }

  /**
   * Records a check that found nothing to generate: the head is the one
   * served, the one last checked, or the one whose scheduled Generation
   * failed. Null when the head moved and a Generation may be worth it.
   */
  async function unchanged(item: DispatchItem, head: string): Promise<DispatchDecision | null> {
    const heads = await scheduleHeads(db, item);
    if (heads === null) return { action: "done" };
    const seen = [heads.servedHead, heads.lastCheckedHead, heads.lastFailedHead];
    if (!seen.includes(head)) return null;
    await recordChecked(db, item, head, nextDue(item));
    return { action: "done" };
  }

  /**
   * A public wiki whose head moved. Regenerating needs the platform
   * installation, the one credential that reads its GitHub id without an
   * Organization: without it, or for a repository whose name now belongs to
   * another one or that grew past the size Guardrail, the check is recorded
   * and nothing is generated. The scheduler's own daily cap reached defers it.
   */
  async function inspectPublic(item: DispatchItem & { kind: "public" }) {
    const check = await checkVisibility(deps, item.repoId);
    if (check.kind === "quarantined") return { action: "done" } as const;
    if (check.kind === "unreachable") return putOff(item);
    const head = normalizeCommitSha(check.head.headSha);
    const same = await unchanged(item, head);
    if (same !== null) return same;

    const stored = await repoRow(item.repoId);
    const ref = stored === null ? null : parseRepoRef(stored.fullName);
    const installationId = config.githubPlatformInstallationId;
    if (stored === null || ref === null || installationId === null) {
      await recordChecked(db, item, head, nextDue(item));
      return { action: "done" } as const;
    }
    let meta;
    try {
      meta = await deps.github.getRepo({ installationId }, ref.owner, ref.repo);
    } catch (error) {
      if (error instanceof GithubInstallationUnavailableError) return putOff(item);
      throw error;
    }
    if (
      meta === null ||
      meta.githubId !== stored.githubId ||
      meta.visibility !== "public" ||
      meta.sizeKb > config.guardrails.maxRepoSizeKb
    ) {
      await recordChecked(db, item, head, nextDue(item));
      return { action: "done" } as const;
    }

    const spent = await publicWikiSpentMicros(db, config.llm.platformSpend.price, "schedule");
    if (spent >= settings.dailyCapMicros) return putOff(item);
    return {
      action: "generate",
      head,
      workflowId: platformGenerationWorkflowId(item.repoId),
      input: { platform: true, repoId: item.repoId },
      executionTimeoutMs: GENERATION_EXECUTION_TIMEOUT_MS,
    } as const;
  }

  /**
   * A private schedule. Its head is read as the Organization's own run would
   * read it, through its installations. Lost access, a name taken by another
   * repository or a repository grown too large pause it until an admin
   * resumes it; the daily quota, or the private budget on Clavis's key,
   * reached defers it.
   */
  async function inspectPrivate(item: DispatchItem & { kind: "private" }) {
    const { orgId, repoId } = item;
    const repo = await loadWorkspaceRepo(db, orgId, repoId);
    if (repo === null) return { action: "done" } as const;
    let source;
    try {
      source = await resolveSource(deps, { orgId, repo });
    } catch (error) {
      if (error instanceof GitCommandError || error instanceof EmptyRemoteError) {
        return putOff(item);
      }
      throw error;
    }
    if (source.kind === "unavailable") {
      await pause(orgId, repoId, "source_unavailable");
      return { action: "done" } as const;
    }
    const head = normalizeCommitSha(source.head.headSha);
    const same = await unchanged(item, head);
    if (same !== null) return same;

    const checked = await refreshRepo(
      {
        db,
        github: deps.github,
        publicReads: {
          platformInstallationId: config.githubPlatformInstallationId,
          userToken: () => Promise.resolve(null),
        },
        maxRepoSizeKb: config.guardrails.maxRepoSizeKb,
      },
      orgId,
      repoId,
    );
    if (!checked.ok) {
      if (checked.reason === "not_in_workspace") return { action: "done" } as const;
      await pause(
        orgId,
        repoId,
        checked.reason === "too_large" ? "repo_too_large" : "repo_replaced",
      );
      return { action: "done" } as const;
    }

    if ((await countRecentRuns(db, orgId)) >= config.guardrails.maxGenerationsPerOrgPerDay) {
      return putOff(item);
    }
    const ownKey = await loadOrgLlmConfig(db, config.llm.masterKey, orgId);
    if (source.kind === "private" && ownKey === null) {
      const { price, orgPrivateWikisDailyBudgetMicros } = config.llm.platformSpend;
      const spent = await orgPrivateWikiSpentMicros(db, orgId, price);
      if (spent >= orgPrivateWikisDailyBudgetMicros) return putOff(item);
    }
    return {
      action: "generate",
      head,
      workflowId: generationWorkflowId(orgId, repoId),
      input: { orgId, repoId, trigger: "scheduled" },
      executionTimeoutMs: GENERATION_EXECUTION_TIMEOUT_MS,
    } as const;
  }

  return {
    /**
     * Reads every public wiki's repository due for its daily visibility check,
     * a few at a time, quarantining those that refuse an anonymous read.
     */
    sweepVisibility: async (): Promise<{ checked: number; quarantined: number }> => {
      const due = await dueForVisibility(db, new Date(), settings.visibilityIntervalMs);
      let next = 0;
      let quarantined = 0;
      const lane = async (): Promise<void> => {
        while (next < due.length) {
          const repoId = due[next]!;
          next += 1;
          if ((await checkVisibility(deps, repoId)).kind === "quarantined") quarantined += 1;
        }
      };
      await Promise.all(Array.from({ length: VISIBILITY_CONCURRENCY }, lane));
      return { checked: due.length, quarantined };
    },

    /** This tick's due items, most overdue relative to their interval first. */
    listDueItems: async (): Promise<DispatchPlan> => {
      const items = await dueItems(
        db,
        new Date(),
        settings.itemsPerTick,
        settings.publicIntervalMs,
      );
      return {
        items: items.map((due): DispatchItem =>
          due.kind === "public"
            ? { kind: "public", repoId: due.repoId, intervalMs: due.intervalMs }
            : {
                kind: "private",
                orgId: due.orgId,
                repoId: due.repoId,
                intervalMs: due.intervalMs,
              },
        ),
        concurrency: settings.concurrency,
      };
    },

    inspectDueItem: (item: DispatchItem): Promise<DispatchDecision> =>
      item.kind === "public" ? inspectPublic(item) : inspectPrivate(item),

    /** Puts off an item the tick could not inspect, so it does not hold the front of every tick. */
    deferDueItem: async (item: DispatchItem): Promise<void> => {
      await putOff(item);
    },

    /**
     * Records how the Generation a dispatch started ended. Published or a
     * cache hit: the head is checked. Another run already on it, which may
     * publish an older head, a refusal for a daily limit, or a failure before
     * the run claimed anything, which spent nothing: it is put off and tried
     * again. Lost access or a repository grown too large pause a private
     * schedule. Any other failure records the head as failed, not tried again
     * until it moves: it spent money, or needs a member to fix it.
     */
    recordDispatchOutcome: async (input: DispatchOutcome): Promise<void> => {
      const { item, head, outcome, revisionId, failure } = input;
      if (outcome === "published" || outcome === "cache_hit") {
        await recordChecked(db, item, head, nextDue(item));
        return;
      }
      if (outcome === "busy" || outcome === "running") {
        await putOff(item);
        return;
      }
      if (failure !== null && isLimitRefusal(failure.reason)) {
        await putOff(item);
        return;
      }
      if (failure?.kind === "system" && revisionId === null) {
        await putOff(item);
        return;
      }
      if (item.kind === "private" && failure?.reason === "source_unavailable") {
        await pause(item.orgId, item.repoId, "source_unavailable");
        return;
      }
      if (item.kind === "private" && failure?.reason === "too_large") {
        await pause(item.orgId, item.repoId, "repo_too_large");
        return;
      }
      await recordFailedHead(db, item, head, nextDue(item));
    },
  };
}

export type DispatchActivities = ReturnType<typeof createDispatchActivities>;
