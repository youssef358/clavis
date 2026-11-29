import { classifyLlmError, type LlmUserFixableCode } from "../llm/errors.js";

// What a member is told with an answer that did not simply finish from the code. Each notice
// is stored in the answer's metadata and shown under it. Plain words and a next step; never a
// provider's response, which can quote the request and so private source code.

/**
 * The Organization's own key failed, so only its admins can fix it: modelled on the
 * Generation's USER_FIXABLE_MESSAGES (src/generation/failures.ts), with "ask again" as the
 * next step.
 */
const ORG_KEY_MESSAGES: Record<LlmUserFixableCode, string> = {
  llm_invalid_key:
    "OpenRouter rejected this organization's API key: it is missing, invalid or revoked. " +
    "Save a valid key in the organization's LLM Configuration, then ask again.",
  llm_no_credits:
    "This organization's OpenRouter account has run out of credits. " +
    "Add credits on openrouter.ai, then ask again.",
  llm_forbidden:
    "OpenRouter refused this organization's API key: it reached a spending or rate limit, " +
    "or lacks permission. Raise the key's limit on openrouter.ai or wait for it to reset, " +
    "then ask again.",
  llm_unknown_model:
    "OpenRouter cannot serve the model in this organization's LLM Configuration. " +
    "Choose a model id that exists and supports tool calls, then ask again.",
};

/** Anything a member cannot fix: the Platform Key's problems, an upstream, a fault of ours. */
const ANSWER_FAILED_MESSAGE = "Clavis could not finish this answer. Ask again in a moment.";

/**
 * The notice of an answer that failed (`failed`), from the error that ended it, classified by
 * classifyLlmError, the only reader of provider errors. A problem with the Organization's own
 * key (`keySource` "org") says what to fix; everything else gets the same generic notice,
 * including the same problems with the Platform Key, which no member can fix.
 */
export function failedAnswerNotice(
  error: unknown,
  keySource: "platform" | "org",
): { code: string; message: string } {
  const verdict = classifyLlmError(error);
  if (verdict.kind === "user_fixable" && keySource === "org") {
    return { code: verdict.code, message: ORG_KEY_MESSAGES[verdict.code] };
  }
  return { code: "answer_failed", message: ANSWER_FAILED_MESSAGE };
}

/** The answer has no complete `answer` call with a non-empty markdown (cut short), or ran out of time. */
export const INCOMPLETE_NOTICE: { code: "incomplete"; message: string } = {
  code: "incomplete",
  message:
    "This answer was cut short before the model finished it. Ask again, or ask more narrowly.",
};

/** The model wrote a tool call into its answer instead of finishing it. */
export const TOOL_CALL_TEXT_NOTICE: { code: "tool_call_as_text"; message: string } = {
  code: "tool_call_as_text",
  message:
    "The model wrote a tool call into this answer instead of finishing it, so the answer may " +
    "be incomplete. Ask again.",
};

/** The member stopped the answer, or left the page while it was written. */
export const STOPPED_NOTICE: { code: "stopped"; message: string } = {
  code: "stopped",
  message: "This answer was stopped before it finished.",
};

/** The answer could read the wiki but not the code at the pinned commit. */
export const WIKI_ONLY_NOTICES: Record<
  "checkout_pending" | "checkout_failed",
  { code: string; message: string }
> = {
  checkout_pending: {
    code: "checkout_pending",
    message:
      "The repository's code was still being fetched, so this answer comes from the wiki only. " +
      "Ask again in a minute for an answer that also reads the code.",
  },
  checkout_failed: {
    code: "checkout_failed",
    message:
      "Clavis could not read the repository's code for this answer, so it comes from the wiki " +
      "only.",
  },
};
