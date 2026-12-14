import {
  ActivityFailure,
  ApplicationFailure,
  CancellationScope,
  isCancellation,
  log,
  proxyActivities,
  type RetryPolicy,
  sleep,
  workflowInfo,
} from "@temporalio/workflow";
// Workflow code is replayed in Temporal's deterministic sandbox, so it imports
// only @temporalio/workflow and erased, type-only views of everything else:
// no `ai`, no database, no node:* module ever enters the bundle.
import type { FAILURE_TYPE } from "../../generation/failures.js";
import type {
  FailureInfo,
  GenerateWikiInput,
  GenerateWikiResult,
  GenerationJob,
  OutlineSummary,
  PreflightResult,
} from "../../generation/job.js";
import type { Activities } from "../activities.js";

// The queue of requests that found a Generation running: a workflow of its own, registered
// with this one (the worker loads this directory's index).
export { generationRequested, queuedGeneration } from "./queued-generation.js";
// The hourly tick of the scheduled refresh, which starts generateWiki as a child.
export { dispatchRefresh } from "./dispatch-refresh.js";

/**
 * The failure types activities throw (src/generation/failures.ts). Workflow
 * code cannot import that module's values, so they are spelled out here; the
 * mapped type turns a missing, extra or misspelled type into a compile error
 * instead of a failure the RetryPolicy silently retries.
 */
const FAILURE: { readonly [K in keyof typeof FAILURE_TYPE]: (typeof FAILURE_TYPE)[K] } = {
  userFixable: "UserFixable",
  claimLost: "ClaimLost",
  validationFailed: "ValidationFailed",
  llmFatal: "LlmFatal",
  llmPlatform: "LlmPlatform",
  notInWorkspace: "NotInWorkspace",
  outlineTooFewPages: "OutlineTooFewPages",
};

/**
 * All of them: the same input fails the same way again, so a retry would only
 * spend time and tokens.
 */
const NON_RETRYABLE_TYPES: string[] = Object.values(FAILURE);

/** Thrown by this workflow itself when another run never releases the revision. */
const BUSY_TIMEOUT = "BusyTimeout";

/** A system failure's stable reason, by failure type; any other type is "system_error". */
const SYSTEM_REASONS: ReadonlyMap<string, string> = new Map([
  [FAILURE.validationFailed, "validation_failed"],
  [FAILURE.claimLost, "claim_lost"],
  [FAILURE.llmPlatform, "llm_platform"],
  [FAILURE.llmFatal, "llm_fatal"],
  [FAILURE.notInWorkspace, "not_in_workspace"],
]);

/** A topic page that fails with one of these dooms every other page too. */
const ENDS_GENERATION: ReadonlySet<string> = new Set([
  FAILURE.userFixable,
  FAILURE.claimLost,
  FAILURE.llmPlatform,
]);

/** Diagnostics kept on the revision row, and how far a cause chain is followed. */
const MAX_DETAIL_CHARS = 2_000;
const MAX_CAUSE_DEPTH = 8;

// Typed, so each interval is checked as Temporal's Duration: untyped, "2 seconds" widens to
// string, which stops compiling once ms's types resolve (they do as soon as any workspace
// package installs @types/ms, as the web-app's markdown parser, micromark, does).
function retry(maximumAttempts: number): RetryPolicy {
  return {
    maximumAttempts,
    initialInterval: "2 seconds",
    backoffCoefficient: 2,
    nonRetryableErrorTypes: NON_RETRYABLE_TYPES,
  };
}

const { preflight } = proxyActivities<Activities>({
  startToCloseTimeout: "5 minutes",
  retry: retry(5),
});
const { acquireSource } = proxyActivities<Activities>({
  startToCloseTimeout: "20 minutes",
  heartbeatTimeout: "1 minute",
  retry: retry(3),
});
const { planOutline } = proxyActivities<Activities>({
  startToCloseTimeout: "10 minutes",
  heartbeatTimeout: "2 minutes",
  retry: retry(3),
});
const { generatePage } = proxyActivities<Activities>({
  startToCloseTimeout: "15 minutes",
  heartbeatTimeout: "2 minutes",
  retry: retry(3),
});
const { assembleArtifacts, publish } = proxyActivities<Activities>({
  startToCloseTimeout: "5 minutes",
  retry: retry(5),
});
const { finalizeSuccess, finalizeFailure } = proxyActivities<Activities>({
  startToCloseTimeout: "2 minutes",
  retry: retry(10),
});

/** Another run holds the revision: ask again this often, at most this many times (3 hours). */
const BUSY_POLL_INTERVAL = "2 minutes";
const MAX_BUSY_POLLS = 90;

/** Where a generation was when it failed; stored as the revision's failed_step. */
type Step =
  | "preflight"
  | "clone"
  | "outline"
  | "pages"
  | "overview"
  | "architecture"
  | "artifacts"
  | "publish";

/**
 * Generates one repository's wiki for one Organization.
 *
 * The workflow only sequences: every read and write happens in an activity.
 * A failed generation is a recorded outcome, not a workflow failure — the
 * revision, the run and the user's notification say what went wrong, and the
 * workflow completes with `outcome: "failed"`. Only a cancellation ends the
 * workflow as cancelled, after recording the same way.
 */
export async function generateWiki(input: GenerateWikiInput): Promise<GenerateWikiResult> {
  const { workflowId, runId } = workflowInfo();
  let job: GenerationJob | null = null;
  let step: Step = "preflight";
  try {
    const decided = await preflightUntilDecided({ ...input, workflowId, runId });
    if (decided.kind === "cache_hit") {
      return { outcome: "cache_hit", revisionId: decided.revisionId, failure: null };
    }
    if (decided.kind === "busy") return { outcome: "busy", revisionId: null, failure: null };
    job = decided.job;

    step = "clone";
    await acquireSource(job);

    step = "outline";
    const outline = await planOutline(job);

    step = "pages";
    const topics = outline.pages.filter((page) => page.kind === "topic").map((page) => page.slug);
    const written = await writeTopicPages(job, topics);

    // Overview and architecture synthesise the finished topic pages, so they
    // come last, and a revision without either is not worth publishing.
    step = "overview";
    await generatePage(job, slugOfKind(outline, "overview"));
    step = "architecture";
    await generatePage(job, slugOfKind(outline, "architecture"));

    const keepSlugs = outline.pages
      .filter((page) => page.kind !== "topic" || written.has(page.slug))
      .map((page) => page.slug);
    step = "artifacts";
    await assembleArtifacts(job, keepSlugs);
    step = "publish";
    await publish(job, keepSlugs);
  } catch (error) {
    const failure = describeFailure(error, step);
    await recordFailure({ generate: input, job, step, failure });
    if (isCancellation(error)) throw error;
    return { outcome: "failed", revisionId: job?.revisionId ?? null, failure };
  }

  // The revision is published whatever happens next; a run row or a
  // notification that cannot be written does not undo that.
  try {
    await finalizeSuccess(job);
  } catch (error) {
    log.error("could not record a published generation", { error: String(error) });
  }
  return { outcome: "published", revisionId: job.revisionId, failure: null };
}

/**
 * Preflight, repeated while another run holds a live claim on the same
 * revision (two Organizations generating one public commit at once). That run
 * either publishes — the next preflight is a cache hit — or fails or expires,
 * and this run takes the claim over. A Platform run does not wait: the run
 * holding the claim is already bringing the public wiki up to date, so it
 * answers busy at once.
 */
async function preflightUntilDecided(
  input: GenerateWikiInput & { workflowId: string; runId: string },
): Promise<PreflightResult> {
  for (let poll = 1; ; poll += 1) {
    const result = await preflight(input);
    if (result.kind !== "busy" || "platform" in input) return result;
    if (poll >= MAX_BUSY_POLLS) {
      throw ApplicationFailure.create({
        type: BUSY_TIMEOUT,
        nonRetryable: true,
        message: "Timed out waiting for another generation of this revision to finish.",
      });
    }
    await sleep(BUSY_POLL_INTERVAL);
  }
}

/**
 * Writes the topic pages through `job.pageConcurrency` lanes and returns the
 * slugs that were written. Each lane takes the next slug when its page is
 * done; the shared index is safe because workflow code is single-threaded,
 * and deterministic because activity results replay in history order.
 *
 * A page whose activity exhausts its retries is dropped and the rest still
 * publish. A failure that dooms every page — a rejected key (the
 * Organization's or the platform's), a lost claim, a cancellation — stops the
 * lanes from starting more pages, lets the ones in flight finish, and fails
 * the generation.
 */
async function writeTopicPages(job: GenerationJob, slugs: string[]): Promise<Set<string>> {
  const written = new Set<string>();
  const fatal: unknown[] = [];
  let next = 0;
  const lane = async (): Promise<void> => {
    while (fatal.length === 0 && next < slugs.length) {
      const slug = slugs[next];
      next += 1;
      if (slug === undefined) return;
      try {
        await generatePage(job, slug);
        written.add(slug);
      } catch (error) {
        if (endsGeneration(error)) {
          fatal.push(error);
        } else {
          log.warn("dropping an unwritable topic page", { slug, error: String(error) });
        }
      }
    }
  };
  const lanes = Math.min(job.pageConcurrency, slugs.length);
  await Promise.all(Array.from({ length: lanes }, () => lane()));
  if (fatal.length > 0) throw fatal[0];
  return written;
}

function endsGeneration(error: unknown): boolean {
  if (isCancellation(error)) return true;
  if (!(error instanceof ActivityFailure)) return true;
  const cause = error.cause;
  return (
    cause instanceof ApplicationFailure &&
    typeof cause.type === "string" &&
    ENDS_GENERATION.has(cause.type)
  );
}

function slugOfKind(outline: OutlineSummary, kind: "overview" | "architecture"): string {
  const page = outline.pages.find((candidate) => candidate.kind === kind);
  if (page === undefined) {
    throw ApplicationFailure.create({
      type: "InvalidOutline",
      nonRetryable: true,
      message: `the outline has no ${kind} page`,
    });
  }
  return page.slug;
}

/**
 * Sorts a failure into its class: user-fixable or system. A user-fixable
 * failure carries the reason and the human message its activity chose;
 * anything else is a system failure whose message names only the step. Either
 * way `detail` holds the diagnostics for the revision row; finalizeFailure
 * keeps it out of the notification.
 */
function describeFailure(error: unknown, step: Step): FailureInfo {
  if (isCancellation(error)) {
    return {
      kind: "system",
      reason: "cancelled",
      message: "Generation was cancelled.",
      detail: null,
    };
  }
  const failure = error instanceof ActivityFailure ? error.cause : error;
  if (failure instanceof ApplicationFailure && failure.type === FAILURE.userFixable) {
    // The message is already the member's instruction (USER_FIXABLE_MESSAGES);
    // the provider's own words, when there are any, are in the cause.
    return {
      kind: "user_fixable",
      reason: userFixableReason(failure),
      message: failure.message,
      detail: diagnostics(failure.cause),
    };
  }
  if (failure instanceof ApplicationFailure && failure.type === BUSY_TIMEOUT) {
    return { kind: "system", reason: "busy_timeout", message: failure.message, detail: null };
  }
  if (failure instanceof ApplicationFailure && failure.type === FAILURE.outlineTooFewPages) {
    // The activity's message is already the member's: how many pages, and how many were needed.
    return {
      kind: "system",
      reason: "outline_too_few_pages",
      message: failure.message,
      detail: null,
    };
  }
  const type = failure instanceof ApplicationFailure ? failure.type : null;
  return {
    kind: "system",
    reason: (typeof type === "string" ? SYSTEM_REASONS.get(type) : undefined) ?? "system_error",
    message: `Generation failed during the ${step} step.`,
    detail: diagnostics(failure),
  };
}

/** userFixable() puts `{ reason }` in the failure's first detail. */
function userFixableReason(failure: ApplicationFailure): string {
  const detail: unknown = failure.details?.[0];
  if (typeof detail === "object" && detail !== null && "reason" in detail) {
    const { reason } = detail;
    if (typeof reason === "string") return reason;
  }
  return "user_fixable";
}

/**
 * The messages of a failure's cause chain, outermost first, joined with
 * " <- " and cut to 2,000 characters; null when there are none. Messages only:
 * Temporal carries a failure's message, stack and cause chain into history and
 * no other property, so a request body (which can quote private source) never
 * reaches this. An ActivityFailure's own message ("Activity task failed") says
 * nothing, so its chain starts at its cause.
 */
function diagnostics(error: unknown): string | null {
  const messages: string[] = [];
  let current: unknown = error instanceof ActivityFailure ? error.cause : error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current instanceof Error; depth += 1) {
    const message = current.message.trim();
    if (message !== "" && !messages.includes(message)) messages.push(message);
    current = current.cause;
  }
  if (messages.length === 0) return null;
  // Code points, so a cut never splits a surrogate pair.
  const characters = Array.from(messages.join(" <- "));
  return characters.length <= MAX_DETAIL_CHARS
    ? characters.join("")
    : `${characters.slice(0, MAX_DETAIL_CHARS - 1).join("")}…`;
}

/**
 * Records the failure even when the workflow itself is being cancelled — a
 * cancelled scope would otherwise cancel this activity before it ran. If even
 * that fails (ten attempts), the workflow still completes: the claim lease
 * expires and a later run takes the revision over.
 */
async function recordFailure(input: {
  generate: GenerateWikiInput;
  job: GenerationJob | null;
  step: Step;
  failure: FailureInfo;
}): Promise<void> {
  try {
    await CancellationScope.nonCancellable(() => finalizeFailure(input));
  } catch (error) {
    log.error("could not record a failed generation", { step: input.step, error: String(error) });
  }
}
