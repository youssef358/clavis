import { ApplicationFailure } from "@temporalio/activity";
import { eq } from "drizzle-orm";
import { withOrgContext } from "../db/client.js";
import { repos } from "../db/schema.js";
import { publicWikiSpentMicros } from "../llm/spend.js";
import {
  findRunningPlatformRun,
  finishPlatformRun,
  startPlatformRun,
} from "../refresh/platform-runs.js";
import { checkVisibility } from "../refresh/visibility.js";
import { normalizeCommitSha } from "../wiki/identity.js";
import { claimRevision, findPublishedRevision, linkPublishedRevision } from "../wiki/store.js";
import type { RevisionIdentity } from "../wiki/types.js";
import { FAILURE_TYPE, userFixable } from "./failures.js";
import type { GenerationJob, PreflightResult } from "./job.js";
import type { PreflightDeps } from "./preflight.js";
import { executionId } from "./runs.js";
import { generatorVersionFor } from "./version.js";

/**
 * Preflight of the Platform's scheduled refresh of a public wiki: the same
 * decisions as a member's, with no Organization in them.
 *
 * It reads the repository straight from `repos` and only anonymously, as
 * anyone on the internet would: a refusal means it turned private or is gone,
 * so the visibility sweep's effects apply and nothing is generated. A
 * published revision for the head is a free cache hit that moves the public
 * wiki's pointer. Otherwise only the scheduler's own daily cap applies, never
 * an Organization's quota, and the claim records that cap as its budget.
 * Another run generating the same revision answers busy at once: the
 * scheduler does not wait for it, since that run is already making the wiki
 * current. The run is recorded in platform_refresh_runs, and nobody is
 * notified of anything.
 */
export async function runPlatformPreflight(
  deps: PreflightDeps,
  input: { repoId: string; workflowId: string; runId: string },
): Promise<PreflightResult> {
  const { db, config } = deps;
  const { repoId } = input;
  const execution = executionId(input.workflowId, input.runId);

  const [repo] = await withOrgContext(db, null, (tx) =>
    tx
      .select({ fullName: repos.fullName, visibility: repos.visibility })
      .from(repos)
      .where(eq(repos.id, repoId)),
  );
  if (repo === undefined) {
    throw ApplicationFailure.create({
      type: FAILURE_TYPE.notInWorkspace,
      nonRetryable: true,
      message: `Repository ${repoId} does not exist.`,
    });
  }
  if (repo.visibility !== "public") {
    throw userFixable(
      "source_unavailable",
      new Error(`${repo.fullName} is stored private: only a member's Refresh may restore it`),
    );
  }

  const check = await checkVisibility(deps, repoId);
  if (check.kind === "quarantined") {
    throw userFixable(
      "source_unavailable",
      new Error(`anonymous git access to ${repo.fullName} was refused`),
    );
  }
  if (check.kind === "unreachable") {
    // Retryable: the activity's retry policy tries again, and a later tick after that.
    throw new Error(`anonymous git access to ${repo.fullName} failed`);
  }

  const commitSha = normalizeCommitSha(check.head.headSha);
  const { provider, model: modelId } = config.llm.platform;
  const identity: RevisionIdentity = {
    repoId,
    orgId: null,
    commitSha,
    generatorVersion: generatorVersionFor(provider, modelId),
  };
  const activeRun = await findRunningPlatformRun(db, execution);

  const cacheHit = async (revisionId: string): Promise<PreflightResult> => {
    await linkPublishedRevision(db, { orgId: null, repoId, revisionId, revisionOrgId: null });
    if (activeRun === null) {
      await startPlatformRun(db, {
        repoId,
        revisionId,
        commitSha,
        workflowId: execution,
        status: "cache_hit",
      });
    } else {
      await finishPlatformRun(db, { runId: activeRun, status: "cache_hit", revisionId });
    }
    return { kind: "cache_hit", revisionId };
  };

  const published = await findPublishedRevision(db, identity);
  if (published !== null) return cacheHit(published);

  // A retried preflight whose earlier attempt was admitted is not checked again.
  if (activeRun === null) {
    const { price } = config.llm.platformSpend;
    const cap = config.scheduledRefresh.dailyCapMicros;
    const spent = await publicWikiSpentMicros(db, price, "schedule");
    if (spent >= cap) {
      throw userFixable(
        "public_wikis_cap_reached",
        new Error(
          `scheduled public refreshes spent ${spent} of ${cap} micro-dollars on Clavis's key ` +
            "in the last 24 hours",
        ),
      );
    }
  }

  const claim = await claimRevision(db, identity, execution, "platform", "schedule");
  if (claim.kind === "published") return cacheHit(claim.revisionId);
  if (claim.kind === "busy") {
    // A retried attempt whose earlier one started a run, before the head moved to a revision
    // another run holds: that run ends here, since nothing else would end it.
    if (activeRun !== null) {
      await finishPlatformRun(db, {
        runId: activeRun,
        status: "failed",
        failure: {
          kind: "system",
          reason: "busy",
          message: "Another run is generating this commit.",
          step: "preflight",
        },
      });
    }
    return { kind: "busy" };
  }

  const runId = await startPlatformRun(db, {
    repoId,
    revisionId: claim.revisionId,
    commitSha,
    workflowId: execution,
    status: "running",
  });
  const job: GenerationJob = {
    orgId: null,
    repoId,
    repoFullName: repo.fullName,
    userId: null,
    trigger: "scheduled",
    revisionId: claim.revisionId,
    revisionOrgId: null,
    claimant: execution,
    runId,
    commitSha,
    cloneUrl: deps.gitUrlFor(repo.fullName),
    installationId: null,
    model: { provider, modelId, keySource: "platform" },
    generatorVersion: identity.generatorVersion,
    pageConcurrency: config.generation.pageConcurrency,
  };
  return { kind: "generate", job };
}
