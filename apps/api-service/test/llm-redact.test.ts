import { ApplicationFailure } from "@temporalio/activity";
import { APICallError, generateText, NoObjectGeneratedError, RetryError } from "ai";
import { describe, expect, it } from "vitest";
import {
  toActivityFailure,
  USER_FIXABLE_MESSAGES,
  userFixable,
} from "../src/generation/failures.js";
import { createOpenRouterModelFactory } from "../src/llm/models.js";
import { redactForLog } from "../src/llm/redact.js";
import { openRouterErrorBody, openRouterFetch } from "./helpers/openrouter-fetch.js";

// Strings that must never reach a log line: what a provider answered, what it was
// sent (the prompt quotes private source code), and credentials.
const BODY_MARKER = "BODY_MARKER_7f3a";
const HEADER_MARKER = "HEADER_MARKER_c41d";
const PROMPT_MARKER = "PROMPT_MARKER_9e2b";
const KEY_MARKER = "KEY_MARKER_51aa";
const MARKERS = [BODY_MARKER, HEADER_MARKER, PROMPT_MARKER, KEY_MARKER];

const CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";

function expectNoMarker(value: unknown): void {
  const printed = JSON.stringify(value);
  for (const marker of MARKERS) expect(printed).not.toContain(marker);
}

/** An APICallError as the AI SDK builds one for a refused request. */
function rejectedCall(overrides: Partial<ConstructorParameters<typeof APICallError>[0]> = {}) {
  const body = openRouterErrorBody(401, "User not found.", { raw: BODY_MARKER });
  return new APICallError({
    message: "User not found.",
    url: CHAT_URL,
    requestBodyValues: {
      model: "qwen/qwen3-235b-a22b-2507",
      messages: [{ role: "user", content: `${PROMPT_MARKER} export const secret = 1;` }],
    },
    statusCode: 401,
    responseHeaders: {
      "content-type": "application/json",
      authorization: `Bearer ${HEADER_MARKER}`,
    },
    responseBody: JSON.stringify(body),
    data: body,
    isRetryable: false,
    ...overrides,
  });
}

/** A real model call through the real OpenRouter adapter, answered by the stand-in. */
async function failedCall(status: number, body: unknown): Promise<unknown> {
  const { fetch } = openRouterFetch({ status, body });
  const model = createOpenRouterModelFactory({ fetch })(
    "qwen/qwen3-235b-a22b-2507",
    `sk-or-v1-${KEY_MARKER}`,
  );
  try {
    await generateText({
      model,
      prompt: `${PROMPT_MARKER} export const secret = 1;`,
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(5_000),
    });
  } catch (error) {
    return error;
  }
  throw new Error("the model call did not fail");
}

describe("redactForLog: AI SDK errors", () => {
  it("keeps name, message, status, URL and retryability of an APICallError, nothing else", () => {
    const redacted = redactForLog(rejectedCall());

    expect(redacted).toStrictEqual({
      name: "AI_APICallError",
      message: "User not found.",
      statusCode: 401,
      url: CHAT_URL,
      isRetryable: false,
    });
    expectNoMarker(redacted);
  });

  it("clips a long provider message to 500 characters", () => {
    const redacted = redactForLog(rejectedCall({ message: "x".repeat(2_000) }));

    expect(redacted).toMatchObject({ message: `${"x".repeat(499)}…` });
  });

  it("redacts what the real OpenRouter adapter throws for a transient failure", async () => {
    // A 503 is retryable: toActivityFailure rethrows the APICallError itself, the
    // shape the worker logs.
    const error = await failedCall(
      503,
      openRouterErrorBody(503, "Provider returned error", {
        provider_name: "Venice",
        raw: JSON.stringify({ error: { message: "upstream overloaded" }, echo: BODY_MARKER }),
      }),
    );
    const thrown = toActivityFailure(error, { keySource: "platform" });
    expect(thrown).toBe(error);

    const redacted = redactForLog(thrown);

    expect(redacted).toStrictEqual({
      name: "AI_APICallError",
      message: "[Venice] upstream overloaded",
      statusCode: 503,
      url: CHAT_URL,
      isRetryable: true,
    });
    expectNoMarker(redacted);
  });

  it("follows toActivityFailure's cause chain down to the provider's refusal", async () => {
    // Moderation quotes the prompt back in metadata.flagged_input.
    const error = await failedCall(
      403,
      openRouterErrorBody(403, "Input was flagged", {
        reasons: ["violence"],
        flagged_input: `${PROMPT_MARKER} export const`,
        provider_name: "Venice",
        model_slug: "qwen/qwen3-235b-a22b-2507",
      }),
    );
    const failure = toActivityFailure(error, { keySource: "org" });
    expect(failure).toBeInstanceOf(ApplicationFailure);

    const redacted = redactForLog(failure);

    expect(redacted).toStrictEqual({
      name: "ApplicationFailure",
      message: "The model provider refused the content: Input was flagged",
      type: "LlmFatal",
      nonRetryable: true,
      stack: expect.stringContaining(
        "ApplicationFailure: The model provider refused the content",
      ) as unknown,
      cause: {
        name: "AI_APICallError",
        message: "[Venice] Input was flagged",
        statusCode: 403,
        url: CHAT_URL,
        isRetryable: false,
      },
    });
    expectNoMarker(redacted);
  });

  it("redacts a cause chain at every level: failure → APICallError → network errors", () => {
    const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    const network = new TypeError("fetch failed", { cause: reset });
    const failure = ApplicationFailure.create({
      type: "LlmFatal",
      nonRetryable: true,
      message: "The model call failed.",
      cause: rejectedCall({ statusCode: undefined, isRetryable: true, cause: network }),
    });

    const redacted = redactForLog(failure);

    expect(redacted).toStrictEqual({
      name: "ApplicationFailure",
      message: "The model call failed.",
      type: "LlmFatal",
      nonRetryable: true,
      stack: expect.any(String) as unknown,
      cause: {
        name: "AI_APICallError",
        message: "User not found.",
        url: CHAT_URL,
        isRetryable: true,
        cause: {
          name: "TypeError",
          message: "fetch failed",
          stack: expect.any(String) as unknown,
          cause: {
            name: "Error",
            message: "read ECONNRESET",
            stack: expect.any(String) as unknown,
          },
        },
      },
    });
    expectNoMarker(redacted);
  });

  it("keeps only the name and message of other AI SDK errors (RetryError, NoObjectGeneratedError)", () => {
    const retry = new RetryError({
      message: "Failed after 2 attempts. Last error: User not found.",
      reason: "maxRetriesExceeded",
      errors: [rejectedCall(), rejectedCall()],
    });
    const noObject = new NoObjectGeneratedError({
      message: "No object generated: could not parse the response.",
      text: `{"pages": [{"summary": "${PROMPT_MARKER}"`,
      response: {
        id: "gen-1",
        timestamp: new Date(0),
        modelId: "qwen/qwen3-235b-a22b-2507",
        headers: { "x-request-id": HEADER_MARKER },
      },
      usage: {
        inputTokens: 10,
        inputTokenDetails: {
          noCacheTokens: 10,
          cacheReadTokens: undefined,
          cacheWriteTokens: undefined,
        },
        outputTokens: 5,
        outputTokenDetails: { textTokens: 5, reasoningTokens: undefined },
        totalTokens: 15,
      },
      finishReason: "stop",
    });

    expect(redactForLog(retry)).toStrictEqual({
      name: "AI_RetryError",
      message: "Failed after 2 attempts. Last error: User not found.",
    });
    expect(redactForLog(noObject)).toStrictEqual({
      name: "AI_NoObjectGeneratedError",
      message: "No object generated: could not parse the response.",
    });
    expectNoMarker([redactForLog(retry), redactForLog(noObject)]);
  });
});

describe("redactForLog: Temporal failures", () => {
  it("keeps a failure's type and retryability, not its details", () => {
    // What an activity throws for an Organization's rejected key: an operator reads
    // the type (UserFixable, LlmFatal, …) to know how Temporal treated the attempt.
    const failure = userFixable("llm_invalid_key", rejectedCall());

    expect(redactForLog(failure)).toStrictEqual({
      name: "ApplicationFailure",
      message: USER_FIXABLE_MESSAGES.llm_invalid_key,
      type: "UserFixable",
      nonRetryable: true,
      stack: expect.any(String) as unknown,
      cause: {
        name: "AI_APICallError",
        message: "User not found.",
        statusCode: 401,
        url: CHAT_URL,
        isRetryable: false,
      },
    });
    expect(redactForLog(ApplicationFailure.retryable("busy", "BusyTimeout"))).toStrictEqual({
      name: "ApplicationFailure",
      message: "busy",
      type: "BusyTimeout",
      nonRetryable: false,
      stack: expect.any(String) as unknown,
    });
    expect(redactForLog(ApplicationFailure.create({ message: "untyped" }))).toStrictEqual({
      name: "ApplicationFailure",
      message: "untyped",
      nonRetryable: false,
      stack: expect.any(String) as unknown,
    });
  });

  it("keeps type and nonRetryable only on Temporal failures", () => {
    const lookalike = Object.assign(new Error("not Temporal's"), {
      type: "UserFixable",
      nonRetryable: true,
    });

    expect(redactForLog(lookalike)).toStrictEqual({
      name: "Error",
      message: "not Temporal's",
      stack: expect.any(String) as unknown,
    });
  });
});

describe("redactForLog: other values", () => {
  it("copies plain objects and arrays without the listed keys, whatever their case", () => {
    const meta = {
      activityType: "generatePage",
      durationMs: 60,
      request: {
        url: CHAT_URL,
        headers: { authorization: `Bearer ${HEADER_MARKER}` },
        Authorization: `Bearer ${HEADER_MARKER}`,
        apiKey: `sk-or-v1-${KEY_MARKER}`,
        APIKEY: KEY_MARKER,
        requestBodyValues: { prompt: PROMPT_MARKER },
      },
      attempts: [{ responseBody: BODY_MARKER, responseHeaders: { "x-id": HEADER_MARKER }, n: 1 }],
    };

    const redacted = redactForLog(meta);

    expect(redacted).toStrictEqual({
      activityType: "generatePage",
      durationMs: 60,
      request: { url: CHAT_URL },
      attempts: [{ n: 1 }],
    });
    expectNoMarker(redacted);
    // A copy: the caller's object is untouched.
    expect(meta.request.apiKey).toBe(`sk-or-v1-${KEY_MARKER}`);
  });

  it("replaces a circular reference with [Circular] and copies a shared one", () => {
    const shared = { id: 1 };
    const node: Record<string, unknown> = { name: "root", left: shared, right: shared };
    node.self = node;
    const error = new Error("loop");
    error.cause = error;

    expect(redactForLog(node)).toStrictEqual({
      name: "root",
      left: { id: 1 },
      right: { id: 1 },
      self: "[Circular]",
    });
    expect(redactForLog(error)).toStrictEqual({
      name: "Error",
      message: "loop",
      stack: expect.any(String) as unknown,
      cause: "[Circular]",
    });
  });

  it("copies six levels deep and stands in for anything deeper", () => {
    let nested: unknown = { leaf: true };
    for (let i = 0; i < 8; i += 1) nested = { next: nested };
    const list: unknown[] = [[[[[[[["deep"]]]]]]]];

    // Level 0 is the value itself; levels 1 to 6 are copied; level 7 is a stand-in.
    expect(redactForLog({ nested, list })).toStrictEqual({
      nested: { next: { next: { next: { next: { next: { next: "[Object]" } } } } } },
      list: [[[[[["[Array]"]]]]]],
    });
    expect(redactForLog([[[[[[[rejectedCall()]]]]]]])).toStrictEqual([
      [[[[[["[AI_APICallError]"]]]]]],
    ]);
  });

  it("leaves primitives and dates as they are and summarises binary data", () => {
    const date = new Date(0);

    expect(redactForLog("text")).toBe("text");
    expect(redactForLog(42)).toBe(42);
    expect(redactForLog(null)).toBeNull();
    expect(redactForLog(undefined)).toBeUndefined();
    expect(redactForLog(date)).toBe(date);
    expect(redactForLog({ key: Buffer.from(KEY_MARKER) })).toStrictEqual({
      key: "[Buffer: 15 bytes]",
    });
  });
});
