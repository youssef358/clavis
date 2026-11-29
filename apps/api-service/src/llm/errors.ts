import {
  APICallError,
  EmptyResponseBodyError,
  InvalidResponseDataError,
  JSONParseError,
  LoadAPIKeyError,
  NoContentGeneratedError,
  NoObjectGeneratedError,
  NoOutputGeneratedError,
  RetryError,
  StreamProviderError,
} from "ai";

export type LlmUserFixableCode =
  "llm_invalid_key" | "llm_no_credits" | "llm_forbidden" | "llm_unknown_model";

/** Amazon Bedrock's refusals that only whoever runs Clavis can fix. */
export type LlmPlatformCode =
  "bedrock_key_refused" | "bedrock_model_unavailable" | "bedrock_quota_exceeded";

/**
 * What a failed model call means for the generation:
 * - user_fixable: only the Organization can fix it (key, credits, limits, model) —
 *   retrying cannot help, so the run fails fast with an actionable message;
 * - platform: only whoever runs Clavis can fix it (Clavis's key on Bedrock, access to the
 *   model, the account's quota) — no Organization can, and retrying cannot help;
 * - retryable: transient, or a cancellation — rethrow the error unchanged and let
 *   Temporal's RetryPolicy (or its cancellation handling) decide. The AI SDK's own
 *   retries are off (`maxRetries: 0`), so this is the only retry layer;
 * - fatal: deterministic — the same request would fail the same way again.
 */
export type LlmErrorClass =
  | { kind: "user_fixable"; code: LlmUserFixableCode; message: string }
  | { kind: "platform"; code: LlmPlatformCode; message: string }
  | { kind: "retryable" }
  | { kind: "fatal"; message: string };

const USER_FIXABLE_SUMMARY: Record<LlmUserFixableCode, string> = {
  llm_invalid_key: "OpenRouter rejected the API key: it is missing, invalid, expired or revoked.",
  llm_no_credits: "The OpenRouter account or key has run out of credits.",
  llm_forbidden:
    "OpenRouter refused this key's request: a spending limit set in OpenRouter (on the key, " +
    "its OpenRouter workspace or an OpenRouter guardrail), or missing permissions.",
  llm_unknown_model:
    "OpenRouter cannot serve the configured model: the model id is unknown, or none of its " +
    "providers can take this request (tool calls, structured output, or the account's data policy).",
};

/** Provider wording is appended for diagnosis but kept short: it is shown to users. */
function clip(text: string, max = 200): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function userFixable(code: LlmUserFixableCode, providerMessage: string): LlmErrorClass {
  return {
    kind: "user_fixable",
    code,
    message: `${USER_FIXABLE_SUMMARY[code]} (OpenRouter: ${clip(providerMessage)})`,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** OpenRouter's documented error object: `{ error: { code, message, metadata? } }`. */
interface OpenRouterError {
  code: number | null;
  message: string;
  metadata: Record<string, unknown>;
}

/**
 * Reads OpenRouter's error object out of `APICallError.data`. The provider stores the
 * whole parsed body (`{ error: {...} }`) for an HTTP error status, but only the inner
 * error object when OpenRouter answered 200 and reported the failure in the body.
 */
function openRouterError(data: unknown): OpenRouterError | null {
  const candidate = isRecord(data) && isRecord(data.error) ? data.error : data;
  if (!isRecord(candidate) || typeof candidate.message !== "string") return null;
  // The provider's schema accepts a number or a string and defaults a missing code
  // to null; Number(null) would be 0, so convert only what looks like a status.
  const raw = candidate.code;
  const code =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^\d+$/.test(raw)
        ? Number(raw)
        : NaN;
  return {
    code: Number.isInteger(code) ? code : null,
    message: candidate.message,
    metadata: isRecord(candidate.metadata) ? candidate.metadata : {},
  };
}

/**
 * A 403 caused by the content itself fails the same way on every attempt: moderation
 * (`metadata.reasons`, `metadata.flagged_input`), a content filter or a model refusal
 * (`metadata.error_type`), or a guardrail that matched the prompt (`metadata.patterns`,
 * e.g. "prompt injection patterns detected" — repository text can trip it on every
 * run). Telling the Organization to raise a spending limit would send it the wrong way.
 * Any other 403 — an OpenRouter key, workspace or guardrail budget (`metadata.limit_source`;
 * OpenRouter's terms, not Clavis's Workspace or Guardrail), a key without permission — is
 * the key owner's to fix.
 */
function isContentRefusal(error: OpenRouterError): boolean {
  const { metadata } = error;
  return (
    "reasons" in metadata ||
    "flagged_input" in metadata ||
    "patterns" in metadata ||
    metadata.error_type === "content_policy_violation" ||
    metadata.error_type === "refusal"
  );
}

/**
 * OpenRouter's in-flight budget: a 402 that means "wait, then retry" — transient while
 * recent costs settle. OpenRouter says to branch on `metadata.limit_source`
 * (`openrouter_in_flight_budget`) and may send Retry-After with it; either signal is
 * enough, so a proxy that drops the header cannot turn a transient 402 into "out of
 * credits". `limit_source: "openrouter_credits"` (one request costs more than the whole
 * budget) comes without Retry-After and stays llm_no_credits.
 */
function isInFlightBudget(error: APICallError, body: OpenRouterError | null): boolean {
  const headers = error.responseHeaders;
  return (
    body?.metadata.limit_source === "openrouter_in_flight_budget" ||
    (headers !== undefined && ("retry-after" in headers || "retry-after-ms" in headers))
  );
}

const PLATFORM_SUMMARY: Record<LlmPlatformCode, string> = {
  bedrock_key_refused:
    "Amazon Bedrock refused Clavis's key: the API key is invalid, expired, deactivated, or " +
    "lacks permission to call the model.",
  bedrock_model_unavailable:
    "Amazon Bedrock cannot serve the configured model in this Region: the model id is unknown, " +
    "the account has no access to it, or the Region does not serve it on demand.",
  bedrock_quota_exceeded:
    "Amazon Bedrock refused the call: the account's quota for this model is used up.",
};

function platformRefusal(code: LlmPlatformCode, providerMessage: string): LlmErrorClass {
  return {
    kind: "platform",
    code,
    message: `${PLATFORM_SUMMARY[code]} (Amazon Bedrock: ${clip(providerMessage)})`,
  };
}

/** Where the Converse API answers: `bedrock-runtime.<region>.amazonaws.com`. */
const BEDROCK_RUNTIME_HOST = /^bedrock-runtime(?:-fips)?\.[a-z0-9-]+\.amazonaws\.com$/;

function isBedrockHost(url: string): boolean {
  try {
    return BEDROCK_RUNTIME_HOST.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * The exception's name Bedrock sends in `x-amzn-errortype`
 * (`ValidationException:http://internal.amazon.com/…`), or null.
 */
function amazonErrorType(headers: Record<string, string> | undefined): string | null {
  const name = headers?.["x-amzn-errortype"]?.split(":")[0]?.trim();
  return name === undefined || name === "" ? null : name;
}

/**
 * Bedrock's own words. Its JSON body says `message`, but a refusal made before the request
 * reaches the model can say `Message`, which the adapter's schema does not read.
 */
function bedrockMessage(error: APICallError): string {
  if (isRecord(error.data) && typeof error.data.message === "string") return error.data.message;
  if (error.responseBody !== undefined) {
    try {
      const parsed: unknown = JSON.parse(error.responseBody);
      if (isRecord(parsed) && typeof parsed.Message === "string") return parsed.Message;
    } catch {
      // Not JSON: the adapter's own message stands.
    }
  }
  return error.message;
}

/** The model is the problem, not the key: an unknown id, no access, or not served on demand. */
const MODEL_UNAVAILABLE =
  /model identifier is invalid|access to the model|on-demand throughput|foundation model|model .*not (?:found|supported)/i;

/**
 * Classifies a refusal from Bedrock by the exception's name, else by its status. Only Clavis's
 * key runs on Bedrock (an Organization's own key is OpenRouter's), so none of it is an
 * Organization's to fix.
 */
function classifyBedrock(type: string | null, status: number, message: string): LlmErrorClass {
  switch (type) {
    case "ThrottlingException":
    case "ModelNotReadyException":
    case "ModelTimeoutException":
    case "ModelErrorException":
    case "ModelStreamErrorException":
    case "InternalServerException":
    case "ServiceUnavailableException":
      return { kind: "retryable" };
    case "ServiceQuotaExceededException":
      return platformRefusal("bedrock_quota_exceeded", message);
    case "ResourceNotFoundException":
      return platformRefusal("bedrock_model_unavailable", message);
  }
  if ((status === 400 || status === 403 || status === 404) && MODEL_UNAVAILABLE.test(message)) {
    return platformRefusal("bedrock_model_unavailable", message);
  }
  if (
    status === 401 ||
    status === 403 ||
    type === "UnrecognizedClientException" ||
    type === "AccessDeniedException"
  ) {
    return platformRefusal("bedrock_key_refused", message);
  }
  if (status === 404) return platformRefusal("bedrock_model_unavailable", message);
  if (status === 408 || status === 424 || status === 429 || status >= 500) {
    return { kind: "retryable" };
  }
  const named = type === null ? `HTTP ${status}` : `HTTP ${status}, ${type}`;
  return {
    kind: "fatal",
    message: `Amazon Bedrock rejected the request (${named}): ${clip(message)}`,
  };
}

/**
 * An exception Bedrock sent inside a stream it had already opened with a 200. The AI SDK
 * reports it as a StreamProviderError naming the exception in camel case
 * (`throttlingException`), with the status it stands for.
 */
function bedrockStreamException(
  error: StreamProviderError,
): { type: string; status: number; message: string } | null {
  const { type } = error;
  if (type === undefined || !/^[a-z][A-Za-z]*Exception$/.test(type)) return null;
  return {
    type: `${type.charAt(0).toUpperCase()}${type.slice(1)}`,
    status: error.statusCode ?? 500,
    message: error.message,
  };
}

function classifyApiCallError(error: APICallError): LlmErrorClass {
  const amazonType = amazonErrorType(error.responseHeaders);
  if (isBedrockHost(error.url) || amazonType !== null) {
    if (error.statusCode === undefined) return { kind: "retryable" };
    return classifyBedrock(amazonType, error.statusCode, bedrockMessage(error));
  }
  const body = openRouterError(error.data);
  const providerMessage = body?.message ?? error.message;

  // No HTTP answer at all: the connection failed before a status arrived.
  if (error.statusCode === undefined) return { kind: "retryable" };
  // OpenRouter answers 200 once an upstream accepted the request and reports a later
  // failure in the body, whose `code` carries the real status. A 200 with no error
  // code is a response the provider could not parse — an upstream glitch.
  const status = error.statusCode === 200 ? body?.code : error.statusCode;
  if (status === undefined || status === null) return { kind: "retryable" };

  switch (status) {
    case 401:
      return userFixable("llm_invalid_key", providerMessage);
    case 402:
      // Any other 402 means the credits are simply gone.
      return isInFlightBudget(error, body)
        ? { kind: "retryable" }
        : userFixable("llm_no_credits", providerMessage);
    case 403:
      return body !== null && isContentRefusal(body)
        ? {
            kind: "fatal",
            message: `The model provider refused the content: ${clip(providerMessage)}`,
          }
        : userFixable("llm_forbidden", providerMessage);
    case 404:
      // OpenRouter's typed `not_found`, and "No endpoints found that support …" when
      // require_parameters leaves no upstream that can serve the request.
      return userFixable("llm_unknown_model", providerMessage);
  }
  // An unknown model id is a plain 400: `"<id> is not a valid model ID"`.
  if (status === 400 && /is not a valid model id/i.test(providerMessage)) {
    return userFixable("llm_unknown_model", providerMessage);
  }
  if (status === 408 || status === 409 || status === 429 || status >= 500) {
    return { kind: "retryable" };
  }
  return {
    kind: "fatal",
    message: `OpenRouter rejected the request (HTTP ${status}): ${clip(providerMessage)}`,
  };
}

/**
 * An aborted call. `CancelledFailure` is matched by name: Temporal aborts an activity's
 * cancellationSignal with one as the reason, fetch rejects with that reason as-is, and
 * this module must not depend on Temporal.
 */
function isAbort(error: unknown): boolean {
  return (
    isRecord(error) &&
    typeof error.name === "string" &&
    ["AbortError", "TimeoutError", "ResponseAborted", "CancelledFailure"].includes(error.name)
  );
}

/**
 * Classifies an error THROWN by a model call (generateText and friends).
 *
 * - Only for errors from a model call: anything it does not recognise is called fatal,
 *   which is right for a model call and wrong for a dropped database connection or a
 *   git failure. `toActivityFailure` (src/generation/failures.ts) therefore hands it AI
 *   SDK errors only (`AISDKError.isInstance`) and rethrows everything else unchanged.
 * - It cannot see a failure that does not throw. OpenRouter reports a generation an
 *   upstream broke off mid-answer as HTTP 200 with the partial text, `finish_reason:
 *   "error"` and the error on the choice; the adapter resolves that with
 *   `finishReason: "other"`. Every caller must treat `finishReason !== "stop"` as a
 *   failed attempt and throw a plain Error, which Temporal retries.
 * - A `retryable` verdict carries no delay: Retry-After is not honoured, Temporal retries
 *   on the activity's own backoff (`maxRetries: 0` turned the SDK's handling off).
 */
export function classifyLlmError(error: unknown): LlmErrorClass {
  // With maxRetries 0 the SDK throws the raw error, but unwrap a RetryError anyway
  // so a call site that forgot it is still classified by its real cause.
  const cause =
    RetryError.isInstance(error) && error.lastError !== undefined ? error.lastError : error;

  if (LoadAPIKeyError.isInstance(cause)) {
    return userFixable("llm_invalid_key", cause.message);
  }
  if (APICallError.isInstance(cause)) return classifyApiCallError(cause);
  const streamed = StreamProviderError.isInstance(cause) ? bedrockStreamException(cause) : null;
  if (streamed !== null) return classifyBedrock(streamed.type, streamed.status, streamed.message);
  if (
    // The model answered, but with nothing usable (bad JSON, no choices, empty body):
    // another attempt may well succeed.
    NoObjectGeneratedError.isInstance(cause) ||
    NoOutputGeneratedError.isInstance(cause) ||
    NoContentGeneratedError.isInstance(cause) ||
    EmptyResponseBodyError.isInstance(cause) ||
    InvalidResponseDataError.isInstance(cause) ||
    JSONParseError.isInstance(cause) ||
    isAbort(cause)
  ) {
    return { kind: "retryable" };
  }
  const description =
    cause instanceof Error ? `${cause.name}: ${cause.message}` : "a non-Error value was thrown";
  return { kind: "fatal", message: `The model call failed: ${clip(description)}` };
}
