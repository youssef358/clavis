import { describe, expect, it } from "vitest";
import { CancelledFailure } from "@temporalio/activity";
import {
  APICallError,
  generateText,
  LoadAPIKeyError,
  NoObjectGeneratedError,
  NoOutputGeneratedError,
  Output,
  RetryError,
} from "ai";
import { z } from "zod";
import { classifyLlmError } from "../src/llm/errors.js";
import { createOpenRouterModelFactory } from "../src/llm/models.js";
import {
  chatCompletion,
  interruptedCompletion,
  openRouterErrorBody,
  openRouterFetch,
  type OpenRouterAnswer,
} from "./helpers/openrouter-fetch.js";

/**
 * Runs one generateText call through the REAL OpenRouter adapter against a stand-in
 * fetch that answers as OpenRouter does, and returns what the call threw.
 */
async function errorFrom(answer: OpenRouterAnswer): Promise<unknown> {
  const { fetch } = openRouterFetch(answer);
  const model = createOpenRouterModelFactory({ fetch })("z-ai/glm-5.3-flash", "sk-or-v1-test");
  try {
    await generateText({ model, prompt: "Describe this repository.", maxRetries: 0 });
  } catch (error) {
    return error;
  }
  throw new Error("expected the model call to fail");
}

describe("classifyLlmError — OpenRouter's answers through the real adapter", () => {
  it("401 → llm_invalid_key", async () => {
    const error = await errorFrom({
      status: 401,
      body: openRouterErrorBody(401, "User not found."),
    });
    expect(classifyLlmError(error)).toMatchObject({
      kind: "user_fixable",
      code: "llm_invalid_key",
    });
  });

  it.each([
    [
      "out of credits",
      openRouterErrorBody(
        402,
        "This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 1234.",
      ),
    ],
    [
      "one request costs more than the whole budget (openrouter_credits)",
      openRouterErrorBody(402, "This request would exceed your available credits.", {
        reason: "weight_exceeds_budget",
        limit_source: "openrouter_credits",
      }),
    ],
  ])("402 %s → llm_no_credits", async (_case, body) => {
    const error = await errorFrom({ status: 402, body });
    expect(classifyLlmError(error)).toMatchObject({ kind: "user_fixable", code: "llm_no_credits" });
  });

  /** OpenRouter's in-flight budget 402: transient while recent costs settle. */
  const inFlightBudget = openRouterErrorBody(
    402,
    "This request would exceed your available credits given the requests in flight.",
    { reason: "in_flight_budget_exhausted", limit_source: "openrouter_in_flight_budget" },
  );

  it("402 in-flight budget with Retry-After → retryable", async () => {
    const error = await errorFrom({
      status: 402,
      headers: { "retry-after": "5" },
      body: inFlightBudget,
    });
    expect(classifyLlmError(error)).toEqual({ kind: "retryable" });
  });

  it("402 in-flight budget without its Retry-After header → still retryable", async () => {
    // OpenRouter says to branch on metadata.limit_source; a proxy may drop the header.
    const error = await errorFrom({ status: 402, body: inFlightBudget });
    expect(classifyLlmError(error)).toEqual({ kind: "retryable" });
  });

  it("403 key or budget limit → llm_forbidden", async () => {
    const error = await errorFrom({
      status: 403,
      body: openRouterErrorBody(
        403,
        "Budget limit exceeded (weekly limit). Contact your org admin. $52.00 of $50.00 used; resets 2026-10-12T00:00:00.000Z.",
        {
          limit_source: "openrouter_key_limit",
          scope: "key",
          limit_usd: 50,
          spend_usd: 52,
          resets_at: "2026-10-12T00:00:00.000Z",
          remedy_hint: "Raise the key's limit or wait for the reset.",
        },
      ),
    });
    const verdict = classifyLlmError(error);
    expect(verdict).toMatchObject({ kind: "user_fixable", code: "llm_forbidden" });
    expect(verdict.kind === "user_fixable" && verdict.message).toMatch(/Budget limit exceeded/);
  });

  it("403 moderation flag → fatal", async () => {
    const error = await errorFrom({
      status: 403,
      body: openRouterErrorBody(
        403,
        'openai/gpt-6-luna requires moderation on OpenAI. Your input was flagged for "harassment".',
        {
          reasons: ["harassment"],
          flagged_input: "…",
          provider_name: "OpenAI",
          model_slug: "openai/gpt-6-luna",
        },
      ),
    });
    expect(classifyLlmError(error)).toMatchObject({ kind: "fatal" });
  });

  it.each([
    ["content_policy_violation", "The input was flagged by the provider's content filter."],
    ["refusal", "The provider refused to generate a response."],
  ])("403 %s → fatal", async (errorType, message) => {
    const error = await errorFrom({
      status: 403,
      body: openRouterErrorBody(403, message, { error_type: errorType }),
    });
    expect(classifyLlmError(error)).toMatchObject({ kind: "fatal" });
  });

  it("403 guardrail that matched the prompt → fatal, not a key problem", async () => {
    // Repository text can match a guardrail pattern on every attempt; "raise your
    // spending limit" (llm_forbidden) would send the Organization the wrong way.
    const error = await errorFrom({
      status: 403,
      body: openRouterErrorBody(403, "Request blocked: prompt injection patterns detected", {
        patterns: ["ignore all previous instructions"],
      }),
    });
    const verdict = classifyLlmError(error);
    expect(verdict).toMatchObject({ kind: "fatal" });
    expect(verdict.kind === "fatal" && verdict.message).toMatch(/prompt injection patterns/);
  });

  it("an invalid model id (400) → llm_unknown_model", async () => {
    const error = await errorFrom({
      status: 400,
      body: {
        error: { message: "z-ai/glm-9 is not a valid model ID", code: 400 },
        user_id: "user_2abc",
      },
    });
    expect(classifyLlmError(error)).toMatchObject({
      kind: "user_fixable",
      code: "llm_unknown_model",
    });
  });

  it("404 no endpoint can serve the request → llm_unknown_model", async () => {
    const error = await errorFrom({
      status: 404,
      body: openRouterErrorBody(
        404,
        "No endpoints found that support tool use. To learn more about provider routing, visit: https://openrouter.ai/docs/provider-routing",
      ),
    });
    expect(classifyLlmError(error)).toMatchObject({
      kind: "user_fixable",
      code: "llm_unknown_model",
    });
  });

  it.each([
    [408, "Request timed out", undefined],
    [
      429,
      "Rate limit exceeded",
      { error_type: "rate_limit_exceeded", provider_code: "rate_limited" },
    ],
    [500, "Internal Server Error", { error_type: "server" }],
    [502, "Provider returned error", { error_type: "provider_unavailable" }],
    [
      503,
      "No available provider meets the routing requirements",
      { error_type: "provider_overloaded" },
    ],
    [504, "Upstream request timed out", { error_type: "timeout" }],
  ])("%i → retryable", async (status, message, metadata) => {
    const error = await errorFrom({ status, body: openRouterErrorBody(status, message, metadata) });
    expect(classifyLlmError(error)).toEqual({ kind: "retryable" });
  });

  it("a failure reported in a 200 body is classified by its code", async () => {
    // Once an upstream accepted the request OpenRouter answers 200 and puts the error
    // in the body; the adapter throws an APICallError with statusCode 200.
    const error = await errorFrom({
      status: 200,
      body: openRouterErrorBody(502, "Provider returned error", {
        error_type: "provider_unavailable",
      }),
    });
    expect(APICallError.isInstance(error) && error.statusCode).toBe(200);
    expect(classifyLlmError(error)).toEqual({ kind: "retryable" });
  });

  it("any other 400 → fatal: the same request would fail again", async () => {
    const error = await errorFrom({
      status: 400,
      body: openRouterErrorBody(
        400,
        "This endpoint's maximum context length is 131072 tokens. However, you requested about 140000 tokens.",
        { error_type: "context_length_exceeded" },
      ),
    });
    expect(classifyLlmError(error)).toMatchObject({ kind: "fatal" });
  });
});

describe("an interrupted generation does not throw", () => {
  // OpenRouter's documented "error inside a 200": the choice carries the error and
  // finish_reason "error". The adapter ignores choices[0].error, so generateText
  // RESOLVES and classifyLlmError never sees it — callers must check finishReason.
  function interruptedModel(partialText: string) {
    const { fetch } = openRouterFetch({ status: 200, body: interruptedCompletion(partialText) });
    return createOpenRouterModelFactory({ fetch })("z-ai/glm-5.3-flash", "sk-or-v1-test");
  }
  const pages = Output.object({ schema: z.object({ pages: z.array(z.string()) }) });

  it("resolves with the partial text and finishReason other", async () => {
    const result = await generateText({
      model: interruptedModel("partial output..."),
      prompt: "x",
      maxRetries: 0,
    });

    expect(result.text).toBe("partial output...");
    expect(result.finishReason).toBe("other");
    expect(result.rawFinishReason).toBe("error");
  });

  it("returns a cut-off structured answer that still parses — only finishReason tells", async () => {
    // The dangerous case for an outline or a Mermaid repair: valid, but unfinished.
    const result = await generateText({
      model: interruptedModel('{"pages":["a"]}'),
      prompt: "x",
      maxRetries: 0,
      output: pages,
    });
    expect(result.output).toEqual({ pages: ["a"] });
    expect(result.finishReason).toBe("other");
  });

  it("throws NoObjectGeneratedError for a cut-off structured answer that does not parse → retryable", async () => {
    const error = await generateText({
      model: interruptedModel('{"pages":["a"'),
      prompt: "x",
      maxRetries: 0,
      output: pages,
    }).catch((e: unknown) => e);
    expect(NoObjectGeneratedError.isInstance(error)).toBe(true);
    expect(classifyLlmError(error)).toEqual({ kind: "retryable" });
  });

  it("with nothing written, reading the structured output throws NoOutputGeneratedError → retryable", async () => {
    const result = await generateText({
      model: interruptedModel(""),
      prompt: "x",
      maxRetries: 0,
      output: pages,
    });
    expect(result.finishReason).toBe("other");
    let error: unknown;
    try {
      void result.output;
    } catch (thrown) {
      error = thrown;
    }
    expect(NoOutputGeneratedError.isInstance(error)).toBe(true);
    expect(classifyLlmError(error)).toEqual({ kind: "retryable" });
  });
});

describe("classifyLlmError — errors that are not HTTP answers", () => {
  it("unwraps a RetryError and classifies its last error", async () => {
    const lastError = await errorFrom({
      status: 401,
      body: openRouterErrorBody(401, "User not found."),
    });
    const wrapped = new RetryError({
      message: "Failed after 2 attempts.",
      reason: "errorNotRetryable",
      errors: [new Error("first attempt"), lastError],
    });
    expect(classifyLlmError(wrapped)).toMatchObject({ code: "llm_invalid_key" });
  });

  it("a missing key (LoadAPIKeyError) → llm_invalid_key", () => {
    const error = new LoadAPIKeyError({ message: "OpenRouter API key is missing." });
    expect(classifyLlmError(error)).toMatchObject({
      kind: "user_fixable",
      code: "llm_invalid_key",
    });
  });

  it("a network failure → retryable", async () => {
    const model = createOpenRouterModelFactory({
      fetch: () =>
        Promise.reject(new TypeError("fetch failed", { cause: new Error("ECONNRESET") })),
    })("z-ai/glm-5.3-flash", "sk-or-v1-test");
    const error = await generateText({ model, prompt: "x", maxRetries: 0 }).catch(
      (e: unknown) => e,
    );
    expect(classifyLlmError(error)).toEqual({ kind: "retryable" });
  });

  it("a structured answer that is not the requested JSON → retryable", async () => {
    const { fetch } = openRouterFetch({
      status: 200,
      body: chatCompletion("Sure! Here is the outline."),
    });
    const model = createOpenRouterModelFactory({ fetch })("z-ai/glm-5.3-flash", "sk-or-v1-test");
    const error = await generateText({
      model,
      prompt: "x",
      maxRetries: 0,
      output: Output.object({ schema: z.object({ pages: z.array(z.string()) }) }),
    }).catch((e: unknown) => e);
    expect(NoObjectGeneratedError.isInstance(error)).toBe(true);
    expect(classifyLlmError(error)).toEqual({ kind: "retryable" });
  });

  it("an aborted call — including Temporal's CancelledFailure reason — → retryable", async () => {
    const controller = new AbortController();
    // What Temporal does when it cancels an activity: abort its cancellationSignal
    // with a CancelledFailure as the reason.
    controller.abort(new CancelledFailure("CANCELLED"));
    const { fetch } = openRouterFetch({ status: 200, body: {} });
    const model = createOpenRouterModelFactory({ fetch })("z-ai/glm-5.3-flash", "sk-or-v1-test");
    const error = await generateText({
      model,
      prompt: "x",
      maxRetries: 0,
      abortSignal: controller.signal,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CancelledFailure);
    expect(classifyLlmError(error)).toEqual({ kind: "retryable" });
    expect(classifyLlmError(new DOMException("The operation was aborted.", "AbortError"))).toEqual({
      kind: "retryable",
    });
  });

  it("anything else → fatal", () => {
    expect(classifyLlmError(new TypeError("x is not a function"))).toMatchObject({
      kind: "fatal",
      message: expect.stringContaining("TypeError: x is not a function") as unknown,
    });
    expect(classifyLlmError("a string")).toMatchObject({ kind: "fatal" });
  });
});
