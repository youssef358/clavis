import { ApplicationFailure } from "@temporalio/activity";
import { EmptyRemoteError } from "../clone/git.js";
import type { RepoCache } from "../clone/repo-cache.js";
import type { WorkerConfig } from "../config.js";
import { withOrgContext } from "../db/client.js";
import type { ModelRef } from "../llm/models.js";
import { loadOrgLlmConfig } from "../llm/org-config.js";
import { orgPrivateWikiSpentMicros, publicWikiSpentMicros } from "../llm/spend.js";
import { notify } from "../notifications/notify.js";
import { recordChecked } from "../refresh/checks.js";
import { nextDueAt } from "../refresh/due.js";
import { loadWorkspaceRepo, reconcileVisibility } from "../source/reconcile.js";
import { resolveSource, type SourceDeps, type SourceResolution } from "../source/resolve.js";
import { normalizeCommitSha } from "../wiki/identity.js";
import { claimRevision, findPublishedRevision, linkPublishedRevision } from "../wiki/store.js";
import type { RevisionIdentity } from "../wiki/types.js";
import { FAILURE_TYPE, publicWikisQuotaExceeded, userFixable } from "./failures.js";
import type { GenerateWikiInput, GenerationJob, PreflightResult } from "./job.js";
import { runPlatformPreflight } from "./platform-preflight.js";
import { generationRecipients } from "./requesters.js";
import {
  closeTimedOutRuns,
  countRecentPublicRuns,
  countRecentRuns,
  executionId,
  findActiveRun,
  finishRun,
  startRun,
} from "./runs.js";
import { generatorVersionFor } from "./version.js";

export interface PreflightDeps extends SourceDeps {
  config: WorkerConfig;
  repoCache: RepoCache;
}

type PreflightInput = GenerateWikiInput & { workflowId: string; runId: string };

/**
 * Public repositories generate with the Platform Key's model, Clavis's key. A
 * private one generates with the Organization's LLM Configuration when it has
 * saved one, and on Clavis's key when it has not: saving a key is what moves its
 * private repositories onto it. Only the model id leaves here: the key is read
 * again by the activity that calls the model, so it never enters workflow
 * history.
 */
async function resolveModel(
  deps: PreflightDeps,
  orgId: string,
  source: "public" | "private",
): Promise<ModelRef> {
  if (source === "private") {
    const configured = await loadOrgLlmConfig(deps.db, deps.config.llm.masterKey, orgId);
    if (configured !== null) {
      return { provider: "openrouter", modelId: configured.model, keySource: "org", orgId };
    }
  }
  const { provider, model } = deps.config.llm.platform;
  return { provider, modelId: model, keySource: "platform" };
}

/**
 * Refuses a Generation on Clavis's key that its daily limits leave no room
 * for. A public wiki: once the public wikis members asked for have spent the
 * Platform's cap in the last 24 hours (the scheduled refresh's spend has a cap
 * of its own), then once the Organization has had its daily number of them.
 * A private wiki: once the Organization's private wikis have spent its budget.
 * Each limit is reached when what it counts equals it, so 0 refuses all such
 * work.
 */
async function refuseOverClavisKeyLimits(
  deps: PreflightDeps,
  orgId: string,
  source: "public" | "private",
): Promise<void> {
  const { db, config } = deps;
  const { price, publicWikisDailyCapMicros, orgPrivateWikisDailyBudgetMicros } =
    config.llm.platformSpend;
  if (source === "public") {
    const spent = await publicWikiSpentMicros(db, price, "members");
    if (spent >= publicWikisDailyCapMicros) {
      throw userFixable(
        "public_wikis_cap_reached",
        new Error(
          `public wikis spent ${spent} of ${publicWikisDailyCapMicros} micro-dollars on ` +
            "Clavis's key in the last 24 hours",
        ),
      );
    }
    const generated = await countRecentPublicRuns(db, orgId);
    const limit = config.guardrails.maxPublicWikisPerOrgPerDay;
    if (generated >= limit) {
      throw publicWikisQuotaExceeded(
        new Error(`${generated} of ${limit} public wikis generated in the last 24 hours`),
      );
    }
    return;
  }
  const spent = await orgPrivateWikiSpentMicros(db, orgId, price);
  if (spent >= orgPrivateWikisDailyBudgetMicros) {
    throw userFixable(
      "private_wikis_budget_spent",
      new Error(
        `private wikis spent ${spent} of ${orgPrivateWikisDailyBudgetMicros} micro-dollars on ` +
          "Clavis's key in the last 24 hours",
      ),
    );
  }
}

/**
 * Preflight, a Generation's first step: decides whether this run generates,
 * waits, or is already done — and fails fast, before any cost, when it cannot
 * succeed.
 *
 * In order: the Organization's runs that the execution timeout ended are
 * closed (closeTimedOutRuns); the repository must be in its Workspace; its source
 * is resolved (a repository with no commit yet fails here, before anything is
 * written) and its visibility reconciled; the commit, the model and so the
 * Generator Version give the revision identity; a published revision with that
 * identity is a cache hit (free: linked, recorded and notified); otherwise, on
 * Clavis's key, its daily limits are checked (refuseOverClavisKeyLimits), then
 * the overall daily quota, and the revision is claimed for this execution,
 * recording whose key pays for it.
 *
 * Temporal retries this activity, so every step is safe to repeat. The
 * execution id `<workflowId>/<runId>` is both the claimant and the run's
 * workflow id: a retry re-claims its own revision and finds its own run, and a
 * run that was already admitted is not checked against the limits a second time.
 */
export async function runPreflight(
  deps: PreflightDeps,
  input: PreflightInput,
): Promise<PreflightResult> {
  if ("platform" in input) return runPlatformPreflight(deps, input);
  const { db, config } = deps;
  const { orgId, repoId, trigger } = input;
  // A run a private schedule started has no member: every member is told how it ends.
  const userId = "userId" in input ? input.userId : null;
  const requestedBy = "requestedBy" in input ? input.requestedBy : undefined;
  const execution = executionId(input.workflowId, input.runId);

  // Before anything below can refuse, so a run the execution timeout ended
  // stops showing as running whatever this run's outcome. Closed, it still
  // counts toward the quota checked further down.
  await withOrgContext(db, orgId, (tx) => closeTimedOutRuns(tx, orgId));

  const repo = await loadWorkspaceRepo(db, orgId, repoId);
  if (repo === null) {
    // The API starts a generation only for a Workspace entry, so this is a bug
    // or a stale workflow, not something the Organization can act on.
    throw ApplicationFailure.create({
      type: FAILURE_TYPE.notInWorkspace,
      nonRetryable: true,
      message: `Repository ${repoId} is not in organization ${orgId}'s workspace.`,
    });
  }

  let source: SourceResolution;
  try {
    source = await resolveSource(deps, { orgId, repo });
  } catch (error) {
    // Nobody has pushed a commit yet: retrying cannot help, a first push does.
    if (error instanceof EmptyRemoteError) throw userFixable("empty_repository", error);
    throw error;
  }
  // repo.visibility is still what the row held before this run reconciled it.
  await reconcileVisibility(deps, { orgId, repoId }, repo.visibility, source);
  if (source.kind === "unavailable") {
    throw userFixable(
      "source_unavailable",
      new Error(
        `anonymous git access to ${repo.fullName} failed, and no installation of ` +
          `organization ${orgId} can read GitHub repository ${repo.githubId} under that name`,
      ),
    );
  }

  const commitSha = normalizeCommitSha(source.head.headSha);
  const model = await resolveModel(deps, orgId, source.kind);
  const identity: RevisionIdentity = {
    repoId,
    orgId: source.kind === "public" ? null : orgId,
    commitSha,
    generatorVersion: generatorVersionFor(model.provider, model.modelId),
  };
  const activeRun = await findActiveRun(db, orgId, execution);

  /**
   * A member's run that gets as far as the public wiki's claim has read its
   * head, so it is the wiki's scheduled check too: the next one is a public
   * interval away. A run refused before that checked nothing.
   */
  const recordPublicCheck = async (): Promise<void> => {
    if (identity.orgId !== null) return;
    const intervalMs = config.scheduledRefresh.publicIntervalMs;
    const nextDue = nextDueAt(new Date(), intervalMs, Math.random);
    await recordChecked(db, { kind: "public", repoId, intervalMs }, commitSha, nextDue);
  };

  /** Serves an already-published revision: no model call, and no quota spent. */
  const cacheHit = async (revisionId: string): Promise<PreflightResult> => {
    await recordPublicCheck();
    await linkPublishedRevision(db, {
      orgId,
      repoId,
      revisionId,
      revisionOrgId: identity.orgId,
    });
    if (activeRun === null) {
      await startRun(db, {
        orgId,
        repoId,
        trigger,
        triggeredBy: userId,
        workflowId: execution,
        status: "cache_hit",
        revisionId,
      });
    } else {
      // An earlier attempt of this execution started a run (the commit has
      // moved since): it ends here, free, instead of staying "running". The
      // revision that attempt claimed is not released, because nothing here
      // knows its id: it stays generating until its lease runs out.
      await finishRun(db, { orgId, runId: activeRun, status: "cache_hit", revisionId });
    }
    for (const member of await generationRecipients(db, orgId, { trigger, userId, requestedBy })) {
      await notify(db, {
        orgId,
        userId: member,
        type: "generation.succeeded",
        payload: {
          repoId,
          repoFullName: repo.fullName,
          revisionId,
          outcome: "cache_hit",
          failure: null,
          ...(trigger === "scheduled" ? { trigger } : {}),
        },
      });
    }
    return { kind: "cache_hit", revisionId };
  };

  const published = await findPublishedRevision(db, identity);
  if (published !== null) return cacheHit(published);

  // Soft limits: two runs that start together can both pass them, and a
  // running Generation's spend grows past them. They are a throttle, not a
  // ledger. They are checked before the claim, so an Organization at a limit is
  // refused even for a revision another run is generating right now, which
  // would be a free cache hit once published.
  if (activeRun === null) {
    if (model.keySource === "platform") await refuseOverClavisKeyLimits(deps, orgId, source.kind);
    const recent = await countRecentRuns(db, orgId);
    const limit = config.guardrails.maxGenerationsPerOrgPerDay;
    if (recent >= limit) {
      throw userFixable(
        "quota_exceeded",
        new Error(`${recent} of ${limit} generations used in the last 24 hours`),
      );
    }
  }

  const claim = await claimRevision(db, identity, execution, model.keySource, "members");
  if (claim.kind === "published") return cacheHit(claim.revisionId);
  await recordPublicCheck();
  if (claim.kind === "busy") return { kind: "busy" };

  const runId = await startRun(db, {
    orgId,
    repoId,
    trigger,
    triggeredBy: userId,
    workflowId: execution,
    status: "running",
    revisionId: claim.revisionId,
  });
  const job: GenerationJob = {
    orgId,
    repoId,
    repoFullName: repo.fullName,
    userId,
    ...(requestedBy === undefined ? {} : { requestedBy }),
    trigger,
    revisionId: claim.revisionId,
    revisionOrgId: identity.orgId,
    claimant: execution,
    runId,
    commitSha,
    cloneUrl: deps.gitUrlFor(repo.fullName),
    installationId: source.kind === "private" ? source.installationId : null,
    model,
    generatorVersion: identity.generatorVersion,
    pageConcurrency: config.generation.pageConcurrency,
  };
  return { kind: "generate", job };
}
