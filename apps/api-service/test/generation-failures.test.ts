import { describe, expect, it } from "vitest";
import { ApplicationFailure, CancelledFailure } from "@temporalio/activity";
import { generateText, LoadAPIKeyError, NoObjectGeneratedError, Output, RetryError } from "ai";
import { DrizzleQueryError } from "drizzle-orm";
import { z } from "zod";
import {
  FAILURE_TYPE,
  outlineTooFewPages,
  PUBLIC_WIKIS_QUOTA_MESSAGE,
  publicWikisQuotaExceeded,
  toActivityFailure,
  USER_FIXABLE_MESSAGES,
  userFixable,
  type UserFixableReason,
} from "../src/generation/failures.js";
import { createBedrockModelFactory } from "../src/llm/bedrock.js";
import { createOpenRouterModelFactory } from "../src/llm/models.js";
import { SourceUnavailableError } from "../src/source/resolve.js";
import { ClaimLostError } from "../src/wiki/store.js";
import {
  chatCompletion,
  openRouterErrorBody,
  openRouterFetch,
  type OpenRouterAnswer,
} from "./helpers/openrouter-fetch.js";

/** What one model call through the REAL OpenRouter adapter throws for `answer`. */
async function modelError(answer: OpenRouterAnswer, structured = false): Promise<unknown> {
  const { fetch } = openRouterFetch(answer);
  const model = createOpenRouterModelFactory({ fetch })("z-ai/glm-5.3-flash", "sk-or-v1-test");
  const call = structured
    ? generateText({
        model,
        prompt: "Plan the wiki.",
        maxRetries: 0,
        output: Output.object({ schema: z.object({ pages: z.array(z.string()) }) }),
      })
    : generateText({ model, prompt: "Describe this repository.", maxRetries: 0 });
  return call.then(
    () => {
      throw new Error("expected the model call to fail");
    },
    (error: unknown) => error,
  );
}

const unauthorized: OpenRouterAnswer = {
  status: 401,
  body: openRouterErrorBody(401, "User not found."),
};

/** The ApplicationFailure `toActivityFailure` produced, or a test failure if it produced anything else. */
function asFailure(value: unknown): ApplicationFailure {
  expect(value).toBeInstanceOf(ApplicationFailure);
  return value as ApplicationFailure;
}

describe("userFixable", () => {
  it("is a non-retryable UserFixable failure that carries its reason, message and cause", () => {
    const cause = new Error("no installation covers acme/secret");
    const failure = userFixable("source_unavailable", cause);

    expect(failure).toBeInstanceOf(ApplicationFailure);
    expect(failure.type).toBe(FAILURE_TYPE.userFixable);
    expect(failure.nonRetryable).toBe(true);
    expect(failure.message).toBe(USER_FIXABLE_MESSAGES.source_unavailable);
    expect(failure.details).toEqual([{ reason: "source_unavailable" }]);
    // The cause chain is the revision row's diagnostics.
    expect(failure.cause).toBe(cause);
  });

  it("carries its reason's own message and takes no other, so no caller can pass on a provider's text", () => {
    const providerText = "upstream said: acme/secret src/keys.ts line 4";
    // @ts-expect-error userFixable takes a reason and a cause, never a message.
    const failure = userFixable("quota_exceeded", undefined, providerText);
    expect(failure.message).toBe(USER_FIXABLE_MESSAGES.quota_exceeded);
  });

  it("keeps a non-Error cause only as a note of its type", () => {
    const failure = userFixable("quota_exceeded", { secret: "never stored" });
    expect(failure.cause).toBeInstanceOf(Error);
    expect(failure.cause?.message).toBe("a non-Error value was thrown (object)");
    expect(userFixable("quota_exceeded").cause).toBeUndefined();
  });

  it("has a plain-English message for every reason", () => {
    const reasons: UserFixableReason[] = [
      "llm_invalid_key",
      "llm_no_credits",
      "llm_forbidden",
      "llm_unknown_model",
      "llm_config_missing",
      "quota_exceeded",
      "public_wikis_cap_reached",
      "private_wikis_budget_spent",
      "too_large",
      "source_unavailable",
      "empty_repository",
    ];
    expect(Object.keys(USER_FIXABLE_MESSAGES).sort()).toEqual([...reasons].sort());
    for (const reason of reasons) expect(USER_FIXABLE_MESSAGES[reason]).toMatch(/^[A-Z].+\.$/);
  });

  it("says what each daily limit on Clavis's key means and what the member can do", () => {
    expect(USER_FIXABLE_MESSAGES.public_wikis_cap_reached).toBe(
      "Clavis has generated as many public wikis as it can today. Try again tomorrow; " +
        "published wikis can still be read.",
    );
    expect(USER_FIXABLE_MESSAGES.private_wikis_budget_spent).toBe(
      "This organization has used today's budget for generating private wikis on Clavis's " +
        "key. Try again tomorrow, or save your own OpenRouter key in Settings to generate on it.",
    );
  });

  it("names public wikis when an Organization has asked for as many as it may", () => {
    const cause = new Error("3 of 3 public wikis generated in the last 24 hours");
    const failure = publicWikisQuotaExceeded(cause);

    expect(failure.type).toBe(FAILURE_TYPE.userFixable);
    expect(failure.nonRetryable).toBe(true);
    // The same reason as the overall quota, so every reader of the code treats it alike.
    expect(failure.details).toEqual([{ reason: "quota_exceeded" }]);
    expect(failure.message).toBe(
      "This organization has asked for as many public wikis as it can in the last 24 hours. " +
        "Try again later. Refreshing a repository whose wiki is already up to date does not count.",
    );
    expect(failure.message).toBe(PUBLIC_WIKIS_QUOTA_MESSAGE);
    expect(failure.cause).toBe(cause);
  });
});

describe("outlineTooFewPages", () => {
  it("is a non-retryable system failure whose message says what was planned and needed", () => {
    const failure = outlineTooFewPages(0, 3);

    expect(failure.type).toBe(FAILURE_TYPE.outlineTooFewPages);
    expect(failure.nonRetryable).toBe(true);
    // The count is the second try's: the first may have planned more.
    expect(failure.message).toBe(
      "The wiki's outline planned 0 topic pages on its second try, where this repository " +
        "needs at least 3, so no wiki was written. The wiki already published, if any, stays " +
        "as it is. Refresh the repository to try again.",
    );
    expect(outlineTooFewPages(1, 2).message).toContain(
      "The wiki's outline planned 1 topic page on its second try, where this repository " +
        "needs at least 2,",
    );
    // Already classified: toActivityFailure passes it through as it is.
    expect(toActivityFailure(failure)).toBe(failure);
  });
});

describe("toActivityFailure", () => {
  it("passes an ApplicationFailure through untouched", () => {
    const failure = userFixable("too_large");
    expect(toActivityFailure(failure)).toBe(failure);
  });

  it("makes a lost claim a non-retryable ClaimLost failure", () => {
    const lost = new ClaimLostError("revision r1 is no longer claimed by wf/run");
    const failure = asFailure(toActivityFailure(lost));
    expect(failure.type).toBe(FAILURE_TYPE.claimLost);
    expect(failure.nonRetryable).toBe(true);
    expect(failure.message).toBe(lost.message);
    expect(failure.cause).toBe(lost);
  });

  it("makes a repository no installation can read any more a UserFixable source_unavailable", () => {
    const lost = new SourceUnavailableError(
      "no installation of organization org_a can read GitHub repository 4001 as acme/moving: " +
        "installation inst-a cannot see it",
    );

    for (const failure of [
      asFailure(toActivityFailure(lost)),
      asFailure(toActivityFailure(lost, { keySource: "org" })),
    ]) {
      expect(failure.type).toBe(FAILURE_TYPE.userFixable);
      expect(failure.nonRetryable).toBe(true);
      expect(failure.message).toBe(USER_FIXABLE_MESSAGES.source_unavailable);
      expect(failure.details).toEqual([{ reason: "source_unavailable" }]);
      // The revision row's diagnostics are the cause chain's messages.
      expect(failure.cause).toBe(lost);
    }
  });

  it("hands back unchanged every error it does not own, so Temporal retries it", () => {
    const network = new Error("git fetch failed: Could not resolve host: github.com");
    const database = Object.assign(new Error("Connection terminated unexpectedly"), {
      code: "57P01",
    });
    const cancelled = new CancelledFailure("CANCELLED");
    expect(toActivityFailure(network)).toBe(network);
    expect(toActivityFailure(database)).toBe(database);
    expect(toActivityFailure(cancelled)).toBe(cancelled);
    expect(toActivityFailure("a thrown string")).toBe("a thrown string");
  });

  it("hands back a failed query without its parameters, which can hold private page text", () => {
    // drizzle puts a failed query's parameters in its message, and a failure's message, stack
    // and causes all land in Temporal's history: a page write would copy the page there.
    const driver = Object.assign(new Error("Connection terminated unexpectedly"), {
      code: "57P01",
    });
    const page = "# Billing\n\nThe private source says SECRET_PAGE_TEXT.";
    const failed = new DrizzleQueryError(
      'insert into "wiki_pages" ("slug", "markdown") values ($1, $2)',
      ["billing", page],
      driver,
    );

    const handed = toActivityFailure(failed);

    // Still retried: a dropped connection is worth another attempt.
    expect(handed).toBeInstanceOf(Error);
    expect(handed).not.toBeInstanceOf(ApplicationFailure);
    const error = handed as Error;
    expect(error.message).toContain('insert into "wiki_pages"');
    expect(error.message).toContain("Connection terminated unexpectedly");
    expect(error.cause).toBe(driver);
    for (const text of [error.message, error.stack ?? ""]) {
      expect(text).not.toContain("SECRET_PAGE_TEXT");
      expect(text).not.toContain("params");
    }
  });

  it("hands back a failed query that has no cause without its parameters", () => {
    const handed = toActivityFailure(
      new DrizzleQueryError('select * from "wiki_pages" where "slug" = $1', ["SECRET_SLUG"]),
    ) as Error;
    expect(handed.message).toContain('select * from "wiki_pages"');
    expect(handed.message).not.toContain("SECRET_SLUG");
    expect(handed.cause).toBeUndefined();
  });

  it("hands back a retryable model error unchanged", async () => {
    const unavailable = await modelError({
      status: 503,
      body: openRouterErrorBody(503, "No available provider meets the routing requirements"),
    });
    const badJson = await modelError(
      { status: 200, body: chatCompletion("Sure! Here is the outline.") },
      true,
    );
    expect(NoObjectGeneratedError.isInstance(badJson)).toBe(true);
    expect(toActivityFailure(unavailable, { keySource: "org" })).toBe(unavailable);
    expect(toActivityFailure(badJson, { keySource: "platform" })).toBe(badJson);
  });

  it("makes a rejected Organization key a UserFixable failure with the reason's message", async () => {
    const rejected = await modelError(unauthorized);
    const failure = asFailure(toActivityFailure(rejected, { keySource: "org" }));
    expect(failure.type).toBe(FAILURE_TYPE.userFixable);
    expect(failure.nonRetryable).toBe(true);
    expect(failure.details).toEqual([{ reason: "llm_invalid_key" }]);
    expect(failure.message).toBe(USER_FIXABLE_MESSAGES.llm_invalid_key);
    expect(failure.cause).toBe(rejected);
  });

  it("classifies the last error of a RetryError, and a missing key", async () => {
    const rejected = await modelError({
      status: 402,
      body: openRouterErrorBody(402, "This request requires more credits."),
    });
    const wrapped = new RetryError({
      message: "Failed after 2 attempts.",
      reason: "errorNotRetryable",
      errors: [new Error("first attempt"), rejected],
    });
    expect(asFailure(toActivityFailure(wrapped, { keySource: "org" })).details).toEqual([
      { reason: "llm_no_credits" },
    ]);
    const missing = new LoadAPIKeyError({ message: "OpenRouter API key is missing." });
    expect(asFailure(toActivityFailure(missing, { keySource: "org" })).details).toEqual([
      { reason: "llm_invalid_key" },
    ]);
  });

  it("makes a rejected Platform Key a system failure the Organization is not asked to fix", async () => {
    const rejected = await modelError(unauthorized);
    for (const failure of [
      asFailure(toActivityFailure(rejected, { keySource: "platform" })),
      asFailure(toActivityFailure(rejected)),
    ]) {
      expect(failure.type).toBe(FAILURE_TYPE.llmPlatform);
      expect(failure.nonRetryable).toBe(true);
      expect(failure.message).toBe(
        "The platform's model provider rejected the request (llm_invalid_key).",
      );
      expect(failure.cause).toBe(rejected);
    }
  });

  it("makes Bedrock's refusal of Clavis's key a system failure that says so", async () => {
    const fetch: typeof globalThis.fetch = () =>
      Promise.resolve(
        new Response(
          JSON.stringify({ message: "The security token included in the request is invalid." }),
          {
            status: 403,
            headers: {
              "content-type": "application/json",
              "x-amzn-errortype":
                "UnrecognizedClientException:http://internal.amazon.com/coral/com.amazon.bedrock/",
            },
          },
        ),
      );
    const model = createBedrockModelFactory({ region: "eu-north-1", fetch })(
      "qwen.qwen3-235b-a22b-2507-v1:0",
      "ABSKbedrock-test-key",
    );
    const rejected = await generateText({ model, prompt: "x", maxRetries: 0 }).then(
      () => {
        throw new Error("expected the model call to fail");
      },
      (error: unknown) => error,
    );
    const failure = asFailure(toActivityFailure(rejected, { keySource: "platform" }));
    expect(failure.type).toBe(FAILURE_TYPE.llmPlatform);
    expect(failure.nonRetryable).toBe(true);
    expect(failure.message).toMatch(/^Amazon Bedrock refused Clavis's key/);
    expect(failure.message).toMatch(/\(bedrock_key_refused\)/);
    expect(failure.cause).toBe(rejected);
  });

  it("makes a request the provider will always refuse a non-retryable LlmFatal failure", async () => {
    const tooLong = await modelError({
      status: 400,
      body: openRouterErrorBody(
        400,
        "This endpoint's maximum context length is 131072 tokens. However, you requested about 140000 tokens.",
        { error_type: "context_length_exceeded" },
      ),
    });
    const failure = asFailure(toActivityFailure(tooLong, { keySource: "org" }));
    expect(failure.type).toBe(FAILURE_TYPE.llmFatal);
    expect(failure.nonRetryable).toBe(true);
    expect(failure.message).toMatch(/HTTP 400/);
    expect(failure.cause).toBe(tooLong);
  });

  it("never copies the request — which holds private source — into a failure message", async () => {
    const rejected = await modelError(unauthorized);
    for (const keySource of ["org", "platform"] as const) {
      const failure = asFailure(toActivityFailure(rejected, { keySource }));
      // Temporal serialises a failure's message, stack and cause chain, and no
      // other property of the cause (such as the AI SDK's requestBodyValues).
      expect(failure.message).not.toContain("Describe this repository.");
      expect(failure.cause?.message).not.toContain("Describe this repository.");
    }
  });
});
