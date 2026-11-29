// From the client package, which both processes load anyway: the API process never
// loads @temporalio/activity or @temporalio/worker.
import { TemporalFailure } from "@temporalio/client";
import { AISDKError } from "ai";

/** Levels below the value that are copied; anything deeper becomes a stand-in. */
const MAX_DEPTH = 6;

/** A provider's message is kept for diagnosis, but bounded: it can quote upstream text. */
const MAX_MESSAGE_LENGTH = 500;

/**
 * Keys never copied, compared case-insensitively: what a provider answered, what it
 * was sent (the prompt quotes private source code) and credentials.
 */
const DROPPED_KEYS = new Set([
  "responsebody",
  "responseheaders",
  "requestbodyvalues",
  "headers",
  "authorization",
  "apikey",
]);

function clip(message: string): string {
  return message.length > MAX_MESSAGE_LENGTH
    ? `${message.slice(0, MAX_MESSAGE_LENGTH - 1)}…`
    : message;
}

/** What a value too deep to copy prints as, like util.inspect's own stand-ins. */
function standIn(value: object): string {
  if (value instanceof Error) return `[${value.name}]`;
  return Array.isArray(value) ? "[Array]" : "[Object]";
}

/**
 * An error the AI SDK threw, by allow-list. APICallError carries the request body
 * (`requestBodyValues`: the whole prompt), the response body and headers, and the
 * parsed body (`data`); NoObjectGeneratedError the model's text and response; a
 * RetryError every attempt's error. None of that is needed to operate the worker.
 */
function redactAiSdkError(error: AISDKError, depth: number, path: Set<object>): object {
  const fields: Record<string, unknown> = { ...error };
  const copy: Record<string, unknown> = { name: error.name, message: clip(error.message) };
  if (typeof fields.statusCode === "number") copy.statusCode = fields.statusCode;
  if (typeof fields.url === "string") copy.url = fields.url;
  if (typeof fields.isRetryable === "boolean") copy.isRetryable = fields.isRetryable;
  if (error.cause !== undefined) copy.cause = redactValue(error.cause, depth + 1, path);
  return copy;
}

/**
 * Any other error: its own fields are not copied, only what identifies it. A Temporal
 * failure also keeps `type` and `nonRetryable`, which say how Temporal treats it
 * (UserFixable, LlmFatal, …: src/generation/failures.ts); its `details` and its
 * encoded `failure` are not copied.
 */
function redactError(error: Error, depth: number, path: Set<object>): object {
  const copy: Record<string, unknown> = { name: error.name, message: error.message };
  if (error instanceof TemporalFailure) {
    const fields: Record<string, unknown> = { ...error };
    if (typeof fields.type === "string") copy.type = fields.type;
    if (typeof fields.nonRetryable === "boolean") copy.nonRetryable = fields.nonRetryable;
  }
  copy.stack = error.stack;
  if (error.cause !== undefined) copy.cause = redactValue(error.cause, depth + 1, path);
  return copy;
}

function redactValue(value: unknown, depth: number, path: Set<object>): unknown {
  if (typeof value !== "object" || value === null || value instanceof Date) return value;
  // Only the objects on the way down count: a value shared by two branches is
  // copied twice, a value that contains itself is a cycle.
  if (path.has(value)) return "[Circular]";
  if (depth > MAX_DEPTH) return standIn(value);
  // Binary data (a Buffer can hold a key) is summarised, never printed.
  if (ArrayBuffer.isView(value)) return `[${value.constructor.name}: ${value.byteLength} bytes]`;
  path.add(value);
  try {
    if (AISDKError.isInstance(value)) return redactAiSdkError(value, depth, path);
    if (value instanceof Error) return redactError(value, depth, path);
    if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1, path));
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (!DROPPED_KEYS.has(key.toLowerCase())) copy[key] = redactValue(item, depth + 1, path);
    }
    return copy;
  } finally {
    path.delete(value);
  }
}

/**
 * A copy of `value` safe to log: AI SDK errors become { name, message (≤ 500 chars), statusCode?,
 * url?, isRetryable?, cause? } with no response body, response headers or request body; other
 * errors { name, message, stack, cause? }; plain objects and arrays are copied to depth 6 with the
 * keys responseBody, responseHeaders, requestBodyValues, headers, authorization and apiKey dropped.
 * Circular references become "[Circular]".
 *
 * Temporal failures (ApplicationFailure and the other TemporalFailure subclasses) also keep
 * `type` and `nonRetryable`. Primitives and dates are returned as they are, binary data as
 * its size. Other objects (class instances) are copied like plain objects: their own
 * enumerable properties.
 */
export function redactForLog(value: unknown): unknown {
  return redactValue(value, 0, new Set());
}
