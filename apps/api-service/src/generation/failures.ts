import { ApplicationFailure } from "@temporalio/activity";
import { AISDKError } from "ai";
import { DrizzleQueryError } from "drizzle-orm";
import { classifyLlmError, type LlmUserFixableCode } from "../llm/errors.js";
import { SourceUnavailableError } from "../source/resolve.js";
import { ClaimLostError } from "../wiki/store.js";

/**
 * The ApplicationFailure types activities throw. Every one is non-retryable, and
 * every activity's RetryPolicy lists all of them in `nonRetryableErrorTypes`, so
 * Temporal never retries a failure that cannot succeed on a second attempt.
 */
export const FAILURE_TYPE = {
  /** Only the Organization can fix it: a key, credits, the quota, access to the repository. */
  userFixable: "UserFixable",
  /** Another run took the revision over; this run's writes would be refused. */
  claimLost: "ClaimLost",
  /** The pre-publish checks rejected the revision's content. */
  validationFailed: "ValidationFailed",
  /** The model provider refused the request itself: the same request fails again. */
  llmFatal: "LlmFatal",
  /** The provider refused the Platform Key, which no Organization can fix. */
  llmPlatform: "LlmPlatform",
  /** The workflow names a repository that is not in the Organization's Workspace. */
  notInWorkspace: "NotInWorkspace",
  /** The outline planned fewer topic pages than the repository's code asks for, twice. */
  outlineTooFewPages: "OutlineTooFewPages",
} as const;

/** The daily limits a Generation can be refused for: retried later, never the member's error. */
const LIMIT_REASONS: ReadonlySet<string> = new Set<UserFixableReason>([
  "quota_exceeded",
  "public_wikis_cap_reached",
  "private_wikis_budget_spent",
]);

/** Whether a failure is a refusal for one of the daily limits. */
export function isLimitRefusal(reason: string): boolean {
  return LIMIT_REASONS.has(reason);
}

export type UserFixableReason =
  | LlmUserFixableCode
  | "llm_config_missing"
  | "quota_exceeded"
  | "public_wikis_cap_reached"
  | "private_wikis_budget_spent"
  | "too_large"
  | "source_unavailable"
  | "empty_repository";

/**
 * What a member is told when a Generation fails for a reason they can fix — the
 * message of the failure, of the revision row and of the notification. Every
 * user-fixable failure carries its reason's sentence here (userFixable), except
 * the Organization's daily public wikis, whose quota_exceeded failure carries
 * PUBLIC_WIKIS_QUOTA_MESSAGE (publicWikisQuotaExceeded). No other text can
 * reach a member this way: each is a fixed sentence of plain words and a next
 * step, never a provider response or a request body, which can quote private
 * source code.
 */
export const USER_FIXABLE_MESSAGES: Record<UserFixableReason, string> = {
  llm_invalid_key:
    "OpenRouter rejected this organization's API key: it is missing, invalid or revoked. " +
    "Save a valid key in the organization's LLM Configuration, then refresh the repository.",
  llm_no_credits:
    "This organization's OpenRouter account has run out of credits. " +
    "Add credits on openrouter.ai, then refresh the repository.",
  llm_forbidden:
    "OpenRouter refused this organization's API key: it reached a spending or rate limit, " +
    "or lacks permission. Raise the key's limit on openrouter.ai or wait for it to reset, " +
    "then refresh the repository.",
  llm_unknown_model:
    "OpenRouter cannot serve the model in this organization's LLM Configuration. " +
    "Choose a model id that exists and supports tool calls and structured output.",
  llm_config_missing:
    "This organization's LLM Configuration was removed while the wiki was generating on it. " +
    "Refresh the repository to generate it again: on Clavis's key, or on a key saved since.",
  quota_exceeded:
    "This organization has used its generation quota for the last 24 hours. Try again " +
    "later. Refreshing a repository whose wiki is already up to date does not count.",
  public_wikis_cap_reached:
    "Clavis has generated as many public wikis as it can today. Try again tomorrow; " +
    "published wikis can still be read.",
  private_wikis_budget_spent:
    "This organization has used today's budget for generating private wikis on Clavis's key. " +
    "Try again tomorrow, or save your own OpenRouter key in Settings to generate on it.",
  too_large:
    "This repository is too large to generate: it has more files or more data than the " +
    "size limit allows.",
  source_unavailable:
    "Clavis can no longer read this repository: it was deleted or made private, or the " +
    "GitHub App lost access to it. Give the organization's GitHub App installation access " +
    "to the repository, then add it again.",
  empty_repository: "This repository has no commits yet. Push a commit, then refresh it.",
};

/**
 * What a member is told when the Organization has had Clavis's key generate as
 * many public wikis as it may in 24 hours: the overall quota's sentence, naming
 * public wikis.
 */
export const PUBLIC_WIKIS_QUOTA_MESSAGE =
  "This organization has asked for as many public wikis as it can in the last 24 hours. " +
  "Try again later. Refreshing a repository whose wiki is already up to date does not count.";

/**
 * Temporal keeps a cause only when it is an Error. Anything else is replaced by
 * a note of its type, never its content, which could be a provider's answer.
 */
function asError(cause: unknown): Error | undefined {
  if (cause === undefined || cause instanceof Error) return cause;
  return new Error(`a non-Error value was thrown (${typeof cause})`);
}

/**
 * Builds a user-fixable failure. Not exported, so every caller goes through
 * userFixable or publicWikisQuotaExceeded, which pass one of the fixed
 * sentences above and never a caller's text.
 */
function userFixableFailure(
  reason: UserFixableReason,
  message: string,
  cause: unknown,
): ApplicationFailure {
  return ApplicationFailure.create({
    type: FAILURE_TYPE.userFixable,
    nonRetryable: true,
    message,
    details: [{ reason }],
    cause: asError(cause),
  });
}

/**
 * The failure for something only the Organization can fix, with its reason's
 * message. Non-retryable, so the run fails before it spends anything more.
 * `create()` rather than `nonRetryable()`, because only `create()` keeps the
 * cause: the revision row's diagnostics are read from that chain.
 */
export function userFixable(reason: UserFixableReason, cause?: unknown): ApplicationFailure {
  return userFixableFailure(reason, USER_FIXABLE_MESSAGES[reason], cause);
}

/**
 * The Organization has had Clavis's key generate as many public wikis as it may in 24 hours. It is
 * a quota like the overall one, so it keeps that reason, and its message names public wikis.
 */
export function publicWikisQuotaExceeded(cause?: unknown): ApplicationFailure {
  return userFixableFailure("quota_exceeded", PUBLIC_WIKIS_QUOTA_MESSAGE, cause);
}

/**
 * The outline planned fewer topic pages than its repository's code asks for
 * (minTopicPages) on both of the outline calls the planOutline activity makes.
 * A system failure: no Organization can fix it, and the published wiki, if
 * there is one, keeps serving, so a thin outline never replaces a richer wiki.
 * Non-retryable: the activity has already asked twice, the second time saying
 * what was missing, and a retry by Temporal would ask twice more, at the same
 * cost, for the same reply. `planned` is the second call's count, which the
 * message names as such: the first call may have planned more or fewer (both
 * replies are on the revision). The message is the member's: the workflow
 * passes it on as it is.
 */
export function outlineTooFewPages(planned: number, floor: number): ApplicationFailure {
  const pages = planned === 1 ? "1 topic page" : `${planned} topic pages`;
  return ApplicationFailure.create({
    type: FAILURE_TYPE.outlineTooFewPages,
    nonRetryable: true,
    message:
      `The wiki's outline planned ${pages} on its second try, where this repository needs ` +
      `at least ${floor}, so no wiki was written. The wiki already published, if any, stays ` +
      "as it is. Refresh the repository to try again.",
  });
}

/**
 * A failed query, still retryable, minus its parameters. drizzle writes them into
 * the error's message (and so its stack), and whatever an activity throws lands in
 * Temporal's history, outside RLS: a page write's parameters are the page, and
 * llms-full.txt is every page. The database's own reason travels on as the cause.
 */
function withoutQueryParams(error: DrizzleQueryError): Error {
  const reason = error.cause instanceof Error ? error.cause : undefined;
  return new Error(`Failed query: ${error.query}${reason ? `: ${reason.message}` : ""}`, {
    cause: reason,
  });
}

/**
 * Maps an error thrown inside an activity onto what Temporal should do with it.
 *
 * It classifies only what it recognises. An ApplicationFailure is already
 * classified. A lost claim cannot be won back by retrying. A repository that no
 * installation of the Organization can read any more (SourceUnavailableError) is
 * the Organization's to fix (`source_unavailable`). An error the AI SDK owns is
 * classified by `classifyLlmError`. Everything else — git, the network,
 * the database, the Mermaid validator, a page agent that wrote nothing — is
 * handed back unchanged (a failed query minus its parameters), so Temporal's
 * RetryPolicy retries it. (`classifyLlmError`
 * calls any error it does not know fatal, which is right for a model call and
 * wrong for a dropped database connection.)
 *
 * A user-fixable model verdict is the Organization's to fix only when the
 * Organization's own key made the call (`keySource: "org"`). The Platform Key
 * (`"platform"`, or no context) is ours: its rejection is a system failure, and so is every
 * refusal the classifier calls `platform`, since only Clavis's key runs on Bedrock.
 */
export function toActivityFailure(
  error: unknown,
  ctx: { keySource?: "platform" | "org" } = {},
): unknown {
  if (error instanceof ApplicationFailure) return error;
  if (error instanceof DrizzleQueryError) return withoutQueryParams(error);
  if (error instanceof ClaimLostError) {
    return ApplicationFailure.create({
      type: FAILURE_TYPE.claimLost,
      nonRetryable: true,
      message: error.message,
      cause: error,
    });
  }
  if (error instanceof SourceUnavailableError) return userFixable("source_unavailable", error);
  if (!AISDKError.isInstance(error)) return error;

  const verdict = classifyLlmError(error);
  switch (verdict.kind) {
    case "retryable":
      return error;
    case "user_fixable":
      if (ctx.keySource === "org") return userFixable(verdict.code, error);
      return ApplicationFailure.create({
        type: FAILURE_TYPE.llmPlatform,
        nonRetryable: true,
        message: `The platform's model provider rejected the request (${verdict.code}).`,
        cause: error,
      });
    case "platform":
      return ApplicationFailure.create({
        type: FAILURE_TYPE.llmPlatform,
        nonRetryable: true,
        message: `${verdict.message} (${verdict.code})`,
        cause: error,
      });
    case "fatal":
      return ApplicationFailure.create({
        type: FAILURE_TYPE.llmFatal,
        nonRetryable: true,
        message: verdict.message,
        cause: error,
      });
  }
}
