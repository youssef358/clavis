import type { RunFailure } from "@clavis/shared";
import { ApplicationFailure, Context } from "@temporalio/activity";
import type { LanguageModel } from "ai";
import { eq } from "drizzle-orm";
import type { RepoCache } from "../clone/repo-cache.js";
import type { LlmProvider, WorkerConfig } from "../config.js";
import type { Db } from "../db/client.js";
import { repos } from "../db/schema.js";
import { buildLlmsFullTxt, buildLlmsTxt } from "../generation/artifacts.js";
import {
  FAILURE_TYPE,
  isLimitRefusal,
  outlineTooFewPages,
  toActivityFailure,
  userFixable,
} from "../generation/failures.js";
import { buildInventory } from "../generation/inventory.js";
import type {
  FailureInfo,
  GenerateWikiInput,
  GenerationJob,
  OutlineSummary,
  PreflightResult,
} from "../generation/job.js";
import { sanitizeInternalLinks } from "../generation/links.js";
import type { MermaidValidator } from "../generation/mermaid/validator.js";
import {
  createLlmStructureProvider,
  SecondOutlineCallError,
  topicPageCount,
  type OutlinePlan,
} from "../generation/outline.js";
import { writePage, type WritePageInput } from "../generation/page-agent.js";
import { runPreflight } from "../generation/preflight.js";
import { generationRecipients } from "../generation/requesters.js";
import { executionId, findActiveRun, finishRun } from "../generation/runs.js";
import { findRunningPlatformRun, finishPlatformRun } from "../refresh/platform-runs.js";
import { validateRevisionContent } from "../generation/validate.js";
import type { GithubClient } from "../github/client.js";
import type { ModelFactory, ModelRef } from "../llm/models.js";
import { loadOrgLlmConfig } from "../llm/org-config.js";
import { notify } from "../notifications/notify.js";
import { mintTokenFor, type RepoRow, type SourceDeps } from "../source/resolve.js";
import {
  failRevision,
  getArtifact,
  listPages,
  loadOutline,
  publishRevision,
  putArtifact,
  recordUsage,
  renewClaim,
  saveOutline,
  saveOutlineReplies,
  upsertPage,
} from "../wiki/store.js";
import type { ClaimRef, Outline, PageRecord } from "../wiki/types.js";

export interface ActivityDeps {
  db: Db;
  config: WorkerConfig;
  github: GithubClient;
  repoCache: RepoCache;
  /** OpenRouter models: the Platform Key's by default, and every Organization's. */
  modelFactory: ModelFactory;
  /** The Platform Key's models on Amazon Bedrock (PLATFORM_LLM_PROVIDER=bedrock). */
  bedrockModelFactory?: ModelFactory;
  mermaid: MermaidValidator;
  /** Production: `https://github.com/<fullName>.git`. Tests map names to local fixtures. */
  gitUrlFor: (fullName: string) => string;
}

/**
 * How often a long activity heartbeats. Well inside the shortest heartbeat
 * timeout the workflow sets (1 minute); the SDK throttles what reaches the
 * server anyway.
 */
const HEARTBEAT_INTERVAL_MS = 10_000;

/** The claim a job holds on its revision. Every claim-checked write passes it. */
function claimOf(job: GenerationJob): ClaimRef {
  return { revisionId: job.revisionId, orgId: job.revisionOrgId, claimant: job.claimant };
}

function revisionOf(job: GenerationJob): { revisionId: string; orgId: string | null } {
  return { revisionId: job.revisionId, orgId: job.revisionOrgId };
}

/**
 * Every activity body runs through here, so every error leaves the activity
 * already classified: user-fixable, lost-claim, platform-key and fatal model
 * failures become non-retryable ApplicationFailures; anything transient — a
 * provider 503, a git or database hiccup — passes through unchanged for the
 * RetryPolicy.
 *
 * `keySource` says whose key a model call used. Only an activity that calls
 * the model passes it: a rejected Organization key is the Organization's to
 * fix (UserFixable), while a rejected Platform Key — the default — is ours
 * (LlmPlatform, a system failure).
 */
async function classified<T>(
  body: () => Promise<T>,
  ctx: { keySource?: "platform" | "org" } = {},
): Promise<T> {
  try {
    return await body();
  } catch (error) {
    throw toActivityFailure(error, ctx);
  }
}

/**
 * Runs `body` while heartbeating on a timer. Cancellation only reaches an
 * activity that heartbeats, and the heartbeat timeout is how the workflow
 * notices a dead worker long before startToClose. A timer, rather than
 * heartbeats from inside the work, covers the long silent stretches — a git
 * fetch, one slow model call — that report no progress of their own.
 */
async function whileHeartbeating<T>(body: (context: Context) => Promise<T>): Promise<T> {
  const context = Context.current();
  const timer = setInterval(() => context.heartbeat(), HEARTBEAT_INTERVAL_MS);
  try {
    return await body(context);
  } finally {
    clearInterval(timer);
  }
}

/**
 * The generation pipeline's activities, bound to their dependencies.
 *
 * Activities never return page content: each one persists what it produced
 * through the storage accessor and returns only small metadata, because
 * Temporal payloads are capped at 2 MB and workflow history keeps every one.
 * Nothing secret travels through history either: an API key is resolved here
 * from the job's ModelRef, and an installation token is minted here, only on a
 * cache miss, from the job's installation id.
 *
 * Every activity may run again (a retry, or a second worker host), so each is
 * an idempotent upsert guarded by the revision claim.
 */
export function createActivities(deps: ActivityDeps) {
  const { db, config, repoCache } = deps;
  const sourceDeps: SourceDeps = { db, github: deps.github, gitUrlFor: deps.gitUrlFor };

  /** `repos` is global and RLS-free, so it is read without an org context. */
  async function findRepo(repoId: string): Promise<RepoRow | null> {
    const [row] = await db
      .select({
        id: repos.id,
        githubId: repos.githubId,
        fullName: repos.fullName,
        visibility: repos.visibility,
        defaultBranch: repos.defaultBranch,
      })
      .from(repos)
      .where(eq(repos.id, repoId))
      .limit(1);
    return row ?? null;
  }

  /**
   * The job's checkout, cloning it on a miss. Every activity that reads the
   * source calls this rather than trusting acquireSource's clone: the next
   * activity may run on another host, whose cache does not have it yet.
   */
  function checkout(job: GenerationJob, signal: AbortSignal): Promise<string> {
    return repoCache.ensureCheckout({
      repoId: job.repoId,
      commitSha: job.commitSha,
      cloneUrl: job.cloneUrl,
      signal,
      // Only a miss asks for a token. A private repo's covering installation
      // is resolved again now, not taken from preflight: its grants may have
      // changed since.
      getToken: async () => {
        // A Platform run reads public repositories only, anonymously.
        if (job.installationId === null || job.orgId === null) return null;
        const repo = await findRepo(job.repoId);
        if (repo === null) throw userFixable("source_unavailable");
        return mintTokenFor(sourceDeps, {
          orgId: job.orgId,
          repo,
          preferred: job.installationId,
        });
      },
    });
  }

  /**
   * The model a job generates with, on the key preflight chose for it: the
   * Platform Key for a public repository and for a private one whose
   * Organization had no LLM Configuration, else the Organization's own key, read
   * (and decrypted) here so it never enters workflow history. The model id and
   * the provider stay the ones preflight resolved: the Generator Version was
   * computed from them, so a worker whose Platform Key has since moved to another
   * provider refuses the job rather than send the key to the wrong one, and a job
   * on the Organization's key whose configuration was removed meanwhile fails
   * rather than move to Clavis's.
   */
  async function modelFor(ref: ModelRef): Promise<LanguageModel> {
    if (ref.keySource === "platform") {
      const platform = config.llm.platform;
      if (ref.provider !== platform.provider) {
        throw new Error(
          `This generation started on the ${ref.provider} Platform Key, ` +
            `but the worker now uses ${platform.provider}.`,
        );
      }
      return platformFactory(ref.provider)(ref.modelId, platform.apiKey);
    }
    const stored = await loadOrgLlmConfig(db, config.llm.masterKey, ref.orgId);
    if (stored === null) throw userFixable("llm_config_missing");
    return deps.modelFactory(ref.modelId, stored.apiKey);
  }

  function platformFactory(provider: LlmProvider): ModelFactory {
    if (provider === "openrouter") return deps.modelFactory;
    if (deps.bedrockModelFactory === undefined) {
      throw new Error(
        "The Platform Key is set to Amazon Bedrock, but this worker has no Bedrock model factory.",
      );
    }
    return deps.bedrockModelFactory;
  }

  /** The topic pages already written, which overview and architecture synthesise. */
  async function finishedTopics(
    job: GenerationJob,
    outline: Outline,
  ): Promise<NonNullable<WritePageInput["finishedPages"]>> {
    const summaries = new Map(
      outline.pages
        .filter((page) => page.kind === "topic")
        .map((page) => [page.slug, page.summary]),
    );
    const written = await listPages(db, revisionOf(job));
    return written.flatMap(({ slug, title, markdown }) => {
      const summary = summaries.get(slug);
      return summary === undefined ? [] : [{ slug, title, summary, markdown }];
    });
  }

  /**
   * Finishes, as failed, a run this workflow execution started although the
   * workflow never received its job: an earlier preflight attempt claimed the
   * revision and recorded the run, then was lost (a crashed worker, a timeout),
   * and a later attempt failed. Left alone, that run would stay `running` and
   * count against the quota for good. The run is found by this activity's own
   * execution id, `<workflowId>/<runId>`, which is the string preflight
   * recorded it under, and records the failure the workflow reported. Its
   * revision keeps the lost attempt's claim until the lease expires; a later
   * run then takes it over.
   */
  async function finishOrphanedRun(orgId: string | null, failure: RunFailure): Promise<void> {
    const execution = Context.current().info.workflowExecution;
    if (execution === undefined) return;
    const claimant = executionId(execution.workflowId, execution.runId);
    if (orgId === null) {
      const runId = await findRunningPlatformRun(db, claimant);
      if (runId !== null) await finishPlatformRun(db, { runId, status: "failed", failure });
      return;
    }
    const runId = await findActiveRun(db, orgId, claimant);
    if (runId !== null) {
      await finishRun(db, { orgId, runId, status: "failed", revisionId: null, failure });
    }
  }

  return {
    preflight: (input: GenerateWikiInput & { workflowId: string; runId: string }) =>
      classified<PreflightResult>(() => runPreflight({ ...sourceDeps, config, repoCache }, input)),

    /**
     * Clones the exact commit, then applies the precise Guardrails that only a
     * checkout can measure (GitHub's size field is the packed history, and it
     * has no file count).
     */
    acquireSource: (job: GenerationJob) =>
      classified(() =>
        whileHeartbeating(async (context) => {
          await checkout(job, context.cancellationSignal);
          const meta = await repoCache.readMeta(job.repoId, job.commitSha);
          // An eviction can land between the clone and this read; the retry
          // clones again.
          if (meta === null) {
            throw new Error(`the checkout of ${job.repoId}@${job.commitSha} vanished`);
          }
          const { maxRepoFiles, maxRepoSizeKb } = config.guardrails;
          if (meta.fileCount > maxRepoFiles || meta.sizeBytes > maxRepoSizeKb * 1024) {
            await repoCache.evict(job.repoId, job.commitSha);
            throw userFixable("too_large");
          }
          await renewClaim(db, claimOf(job));
        }),
      ),

    planOutline: (job: GenerationJob) =>
      classified<OutlineSummary>(
        () =>
          whileHeartbeating(async (context) => {
            const root = await checkout(job, context.cancellationSignal);
            const inventory = await buildInventory(root);
            const model = await modelFor(job.model);
            const provider = createLlmStructureProvider(model, {
              maxPages: config.generation.maxPages,
            });
            let plan: OutlinePlan;
            try {
              plan = await provider.planOutline({
                repoFullName: job.repoFullName,
                inventory,
                abortSignal: context.cancellationSignal,
              });
            } catch (error) {
              if (!(error instanceof SecondOutlineCallError)) throw error;
              // The first call answered before the second failed: its tokens are
              // spent and its reply is what explains the second call, so both are
              // kept, the tokens first, before the claim-checked save. The second
              // call's own error is what leaves, so it is classified, and retried
              // or not, as it would be on its own, unless recording the tokens or
              // storing the replies fails first: that error then leaves instead.
              await recordUsage(db, revisionOf(job), error.usage);
              await saveOutlineReplies(db, claimOf(job), error.replies);
              throw error.cause;
            }
            // The tokens are spent once the model has answered, so they are
            // recorded before the claim-checked saves that may still fail. The
            // replies are kept whatever the outline is, a short one above all.
            await recordUsage(db, revisionOf(job), plan.usage);
            await saveOutlineReplies(db, claimOf(job), plan.replies);
            const { outline } = plan;
            // A short outline here is the second call's: the provider asks again
            // whenever the first falls short.
            const planned = topicPageCount(outline);
            if (planned < plan.minTopicPages) {
              throw outlineTooFewPages(planned, plan.minTopicPages);
            }
            await saveOutline(db, claimOf(job), outline);
            return { pages: outline.pages.map(({ slug, kind }) => ({ slug, kind })) };
          }),
        { keySource: job.model.keySource },
      ),

    generatePage: (job: GenerationJob, slug: string) =>
      classified(
        () =>
          whileHeartbeating(async (context) => {
            await renewClaim(db, claimOf(job));
            const outline = await loadOutline(db, revisionOf(job));
            const position = outline.pages.findIndex((page) => page.slug === slug);
            const page = outline.pages[position];
            if (page === undefined) {
              throw ApplicationFailure.create({
                type: "UnknownPage",
                nonRetryable: true,
                message: `"${slug}" is not a page of this revision's outline`,
              });
            }
            const root = await checkout(job, context.cancellationSignal);
            const model = await modelFor(job.model);
            const result = await writePage({
              model,
              root,
              repoFullName: job.repoFullName,
              commitSha: job.commitSha,
              page,
              outline,
              finishedPages: page.kind === "topic" ? undefined : await finishedTopics(job, outline),
              limits: {
                maxSteps: config.generation.pageMaxSteps,
                maxPromptTokens: config.generation.pageMaxPromptTokens,
              },
              validator: deps.mermaid,
              heartbeat: () => context.heartbeat(),
              abortSignal: context.cancellationSignal,
            });
            await recordUsage(db, revisionOf(job), result.usage);
            await upsertPage(db, claimOf(job), {
              slug,
              title: page.title,
              markdown: result.markdown,
              citations: result.citations,
              position,
            });
          }),
        { keySource: job.model.keySource },
      ),

    /**
     * Builds llms.txt and llms-full.txt from the pages that survived. A page
     * written before a topic page was dropped may still link to it; such links
     * are flattened to their text here and the page re-saved, so publishing
     * validates only links that resolve.
     */
    assembleArtifacts: (job: GenerationJob, keepSlugs: string[]) =>
      classified(async () => {
        const keep = new Set(keepSlugs);
        const outline = await loadOutline(db, revisionOf(job));
        const pages: PageRecord[] = [];
        for (const page of await listPages(db, revisionOf(job))) {
          if (!keep.has(page.slug)) continue;
          const markdown = sanitizeInternalLinks(page.markdown, keep);
          if (markdown !== page.markdown) {
            await upsertPage(db, claimOf(job), { ...page, markdown });
          }
          pages.push({ ...page, markdown });
        }
        const kept: Outline = { pages: outline.pages.filter((page) => keep.has(page.slug)) };
        const source = { repoFullName: job.repoFullName, commitSha: job.commitSha };
        await putArtifact(db, claimOf(job), "llms_txt", buildLlmsTxt({ ...source, outline: kept }));
        await putArtifact(
          db,
          claimOf(job),
          "llms_full_txt",
          buildLlmsFullTxt({ ...source, pages }),
        );
      }),

    /**
     * The deterministic pre-publish checks, then one transaction that marks the
     * revision published and moves the pointer. A failed check publishes
     * nothing, so the last good revision keeps serving.
     */
    publish: (job: GenerationJob, keepSlugs: string[]) =>
      classified(() =>
        whileHeartbeating(async (context) => {
          const keep = new Set(keepSlugs);
          const root = await checkout(job, context.cancellationSignal);
          const pages = (await listPages(db, revisionOf(job))).filter((page) =>
            keep.has(page.slug),
          );
          const llmsTxt = await getArtifact(db, revisionOf(job), "llms_txt");
          const verdict =
            llmsTxt === null
              ? { ok: false as const, problems: ["llms.txt was never assembled"] }
              : await validateRevisionContent({ root, pages, llmsTxt });
          if (!verdict.ok) {
            throw ApplicationFailure.create({
              type: FAILURE_TYPE.validationFailed,
              nonRetryable: true,
              message: verdict.problems.join("; "),
            });
          }
          await publishRevision(db, {
            ...claimOf(job),
            repoId: job.repoId,
            keepSlugs,
            modelUsed: job.model.modelId,
          });
        }),
      ),

    /**
     * Records a published generation: the run, and the notification of every
     * member who asked for it. A Platform run records its own run and tells
     * nobody.
     */
    finalizeSuccess: (job: GenerationJob) =>
      classified(async () => {
        const { orgId } = job;
        if (orgId === null) {
          await finishPlatformRun(db, {
            runId: job.runId,
            status: "succeeded",
            revisionId: job.revisionId,
          });
          return;
        }
        await finishRun(db, {
          orgId,
          runId: job.runId,
          status: "succeeded",
          revisionId: job.revisionId,
        });
        for (const member of await generationRecipients(db, orgId, job)) {
          await notify(db, {
            orgId,
            userId: member,
            type: "generation.succeeded",
            payload: {
              repoId: job.repoId,
              repoFullName: job.repoFullName,
              revisionId: job.revisionId,
              outcome: "published",
              failure: null,
              ...(job.trigger === "scheduled" ? { trigger: job.trigger } : {}),
            },
          });
        }
      }),

    /**
     * Records a failed generation: the revision (only while this run still
     * holds its claim, so a run that lost it cannot fail its successor's), the
     * run, and the notification of every member who asked for it. `job` is
     * null when the generation failed before preflight handed one over.
     *
     * The revision row keeps the diagnostics: failRevision stores the message,
     * then " — " and the cause chain when there is one, as `failure_reason`
     * (it joins them, callers never do). The notification carries only kind,
     * reason and message, and the run row those three and the step, for the
     * Generation status; all copied by name — never `detail`, which can quote a
     * provider's answer, and which both strict schemas reject as an unknown
     * key. Every member who asked for the Generation is notified
     * (membersToNotify). A Platform run records the failure on its revision
     * and its own run, and tells nobody.
     */
    finalizeFailure: (input: {
      generate: GenerateWikiInput;
      job: GenerationJob | null;
      step: string;
      failure: FailureInfo;
    }) =>
      classified(async () => {
        const { generate, job, step, failure } = input;
        const runFailure: RunFailure = {
          kind: failure.kind,
          reason: failure.reason,
          message: failure.message,
          step,
        };
        const orgId = "platform" in generate ? null : generate.orgId;
        if (job !== null) {
          await failRevision(db, claimOf(job), {
            step,
            message: failure.message,
            detail: failure.detail,
          });
          if (job.orgId === null) {
            await finishPlatformRun(db, {
              runId: job.runId,
              status: "failed",
              failure: runFailure,
            });
          } else {
            await finishRun(db, {
              orgId: job.orgId,
              runId: job.runId,
              status: "failed",
              revisionId: job.revisionId,
              failure: runFailure,
            });
          }
        } else {
          await finishOrphanedRun(orgId, runFailure);
        }
        if ("platform" in generate) return;
        const scheduled = generate.trigger === "scheduled";
        // A schedule refused for a limit, or failed for the system's own reason, before any
        // run started is tried again within the hour; telling every member each time would
        // fill the bell.
        if (
          scheduled &&
          job === null &&
          (failure.kind === "system" || isLimitRefusal(failure.reason))
        ) {
          return;
        }
        const repoFullName =
          job?.repoFullName ?? (await findRepo(generate.repoId))?.fullName ?? generate.repoId;
        for (const member of await generationRecipients(db, generate.orgId, generate)) {
          await notify(db, {
            orgId: generate.orgId,
            userId: member,
            type: "generation.failed",
            payload: {
              repoId: generate.repoId,
              repoFullName,
              revisionId: job?.revisionId ?? null,
              outcome: "failed",
              failure: { kind: failure.kind, reason: failure.reason, message: failure.message },
              ...(scheduled ? { trigger: "scheduled" as const } : {}),
            },
          });
        }
      }),
  };
}

export type Activities = ReturnType<typeof createActivities>;
