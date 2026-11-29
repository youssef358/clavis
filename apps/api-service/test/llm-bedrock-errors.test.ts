import { crc32 } from "node:zlib";
import { generateText, streamText } from "ai";
import { describe, expect, it } from "vitest";
import { createBedrockModelFactory } from "../src/llm/bedrock.js";
import { classifyLlmError, type LlmErrorClass } from "../src/llm/errors.js";
import { createOpenRouterModelFactory } from "../src/llm/models.js";
import { openRouterErrorBody, openRouterFetch } from "./helpers/openrouter-fetch.js";

const REGION = "eu-north-1";
const MODEL = "qwen.qwen3-235b-a22b-2507-v1:0";
const KEY = "ABSKbedrock-test-key";

/** The `x-amzn-errortype` header Bedrock sends with a refused request. */
function errorType(type: string): Record<string, string> {
  return { "x-amzn-errortype": `${type}:http://internal.amazon.com/coral/com.amazon.bedrock/` };
}

interface BedrockRefusal {
  status: number;
  headers?: Record<string, string>;
  body: unknown;
}

/**
 * Runs one generateText call through the REAL Bedrock adapter against a stand-in fetch that
 * refuses it as Bedrock's Converse API does, and returns what the call threw.
 */
async function errorFrom(refusal: BedrockRefusal): Promise<unknown> {
  const fetch: typeof globalThis.fetch = () =>
    Promise.resolve(
      new Response(JSON.stringify(refusal.body), {
        status: refusal.status,
        headers: { "content-type": "application/json", ...refusal.headers },
      }),
    );
  const model = createBedrockModelFactory({ region: REGION, fetch })(MODEL, KEY);
  try {
    await generateText({ model, prompt: "Describe this repository.", maxRetries: 0 });
  } catch (error) {
    return error;
  }
  throw new Error("expected the model call to fail");
}

/** One header of an AWS event-stream message: its name, then a string value (type 7). */
function eventHeader(name: string, value: string): Buffer {
  const nameBytes = Buffer.from(name, "utf8");
  const valueBytes = Buffer.from(value, "utf8");
  const header = Buffer.alloc(1 + nameBytes.length + 1 + 2 + valueBytes.length);
  let at = header.writeUInt8(nameBytes.length, 0);
  at += nameBytes.copy(header, at);
  at = header.writeUInt8(7, at);
  at = header.writeUInt16BE(valueBytes.length, at);
  valueBytes.copy(header, at);
  return header;
}

/**
 * One message of Bedrock's ConverseStream answer, as AWS's event-stream encoding frames it:
 * total and headers lengths, the prelude's CRC32, the headers, the JSON payload, the message's
 * CRC32.
 */
function eventMessage(headers: Record<string, string>, payload: unknown): Buffer {
  const headerBytes = Buffer.concat(
    Object.entries(headers).map(([name, value]) => eventHeader(name, value)),
  );
  const payloadBytes = Buffer.from(JSON.stringify(payload), "utf8");
  const total = 12 + headerBytes.length + payloadBytes.length + 4;
  const prelude = Buffer.alloc(8);
  prelude.writeUInt32BE(total, 0);
  prelude.writeUInt32BE(headerBytes.length, 4);
  const preludeCrc = Buffer.alloc(4);
  preludeCrc.writeUInt32BE(crc32(prelude), 0);
  const body = Buffer.concat([prelude, preludeCrc, headerBytes, payloadBytes]);
  const messageCrc = Buffer.alloc(4);
  messageCrc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([body, messageCrc]);
}

/**
 * Runs one streamText call through the REAL Bedrock adapter against a stream that opens and then
 * carries one exception, as ConverseStream reports a failure after it has answered 200, and
 * returns the error the stream reported.
 */
async function streamErrorFrom(exceptionType: string, message: string): Promise<unknown> {
  const frames = Buffer.concat([
    eventMessage(
      {
        ":message-type": "event",
        ":event-type": "messageStart",
        ":content-type": "application/json",
      },
      { role: "assistant" },
    ),
    eventMessage(
      {
        ":message-type": "exception",
        ":exception-type": exceptionType,
        ":content-type": "application/json",
      },
      { message },
    ),
  ]);
  const fetch: typeof globalThis.fetch = () =>
    Promise.resolve(
      new Response(new Uint8Array(frames), {
        status: 200,
        headers: { "content-type": "application/vnd.amazon.eventstream" },
      }),
    );
  const model = createBedrockModelFactory({ region: REGION, fetch })(MODEL, KEY);
  let reported: unknown;
  const result = streamText({
    model,
    prompt: "Describe this repository.",
    maxRetries: 0,
    onError: ({ error }) => {
      reported = error;
    },
  });
  await result.consumeStream();
  if (reported === undefined) throw new Error("expected the stream to report an error");
  return reported;
}

function platform(verdict: LlmErrorClass): { code: string; message: string } {
  if (verdict.kind !== "platform")
    throw new Error(`expected a platform verdict, got ${verdict.kind}`);
  return verdict;
}

describe("classifyLlmError — Amazon Bedrock refusing Clavis's key", () => {
  it.each([
    [
      "an invalid or deactivated API key (UnrecognizedClientException)",
      {
        status: 403,
        headers: errorType("UnrecognizedClientException"),
        body: { message: "The security token included in the request is invalid." },
      },
    ],
    [
      "an access denial that is not about the model",
      {
        status: 403,
        headers: errorType("AccessDeniedException"),
        body: { Message: "Authentication failed: Please make sure your API Key is valid." },
      },
    ],
    ["a 401 with no error type", { status: 401, body: { message: "Unauthorized" } }],
  ])("%s → platform bedrock_key_refused", async (_case, refusal) => {
    const verdict = platform(classifyLlmError(await errorFrom(refusal)));
    expect(verdict.code).toBe("bedrock_key_refused");
    expect(verdict.message).toMatch(/^Amazon Bedrock refused Clavis's key/);
    expect(verdict.message).not.toMatch(/OpenRouter/);
  });

  it.each([
    [
      "an unknown model id",
      {
        status: 400,
        headers: errorType("ValidationException"),
        body: { message: "The provided model identifier is invalid." },
      },
    ],
    [
      "a model the account has no access to",
      {
        status: 403,
        headers: errorType("AccessDeniedException"),
        body: { message: "You don't have access to the model with the specified model ID." },
      },
    ],
    [
      "a model this Region does not serve on demand",
      {
        status: 400,
        headers: errorType("ValidationException"),
        body: {
          message:
            "Invocation of model ID qwen.qwen3-235b-a22b-2507-v1:0 with on-demand throughput isn’t supported. Retry your request with the ID or ARN of an inference profile that contains this model.",
        },
      },
    ],
    [
      "a model that is not found",
      {
        status: 404,
        headers: errorType("ResourceNotFoundException"),
        body: {
          message: "Could not resolve the foundation model from the provided model identifier.",
        },
      },
    ],
  ])("%s → platform bedrock_model_unavailable", async (_case, refusal) => {
    const verdict = platform(classifyLlmError(await errorFrom(refusal)));
    expect(verdict.code).toBe("bedrock_model_unavailable");
    expect(verdict.message).toMatch(/^Amazon Bedrock cannot serve the configured model/);
  });

  it("a used-up quota (ServiceQuotaExceededException) → platform bedrock_quota_exceeded", async () => {
    const error = await errorFrom({
      status: 400,
      headers: errorType("ServiceQuotaExceededException"),
      body: { message: "Your request exceeds the service quota for your account." },
    });
    const verdict = platform(classifyLlmError(error));
    expect(verdict.code).toBe("bedrock_quota_exceeded");
    expect(verdict.message).toMatch(/quota/);
    expect(verdict.message).toMatch(/Your request exceeds the service quota/);
  });

  it.each([
    [
      "throttling",
      429,
      "ThrottlingException",
      "Too many requests, please wait before trying again.",
    ],
    ["a model still loading", 429, "ModelNotReadyException", "The model is not ready."],
    ["a model that timed out", 408, "ModelTimeoutException", "The model timed out."],
    ["a model error", 424, "ModelErrorException", "The model failed to process the request."],
    ["an internal error", 500, "InternalServerException", "An internal server error occurred."],
    ["an unavailable service", 503, "ServiceUnavailableException", "Service unavailable."],
  ])("%s → retryable", async (_case, status, type, message) => {
    const error = await errorFrom({ status, headers: errorType(type), body: { message } });
    expect(classifyLlmError(error)).toEqual({ kind: "retryable" });
  });

  it("any other refused request → fatal, worded as Bedrock's, not OpenRouter's", async () => {
    const error = await errorFrom({
      status: 400,
      headers: errorType("ValidationException"),
      body: { message: "Input is too long for requested model." },
    });
    const verdict = classifyLlmError(error);
    expect(verdict).toMatchObject({ kind: "fatal" });
    const message = verdict.kind === "fatal" ? verdict.message : "";
    expect(message).toMatch(/^Amazon Bedrock rejected the request \(HTTP 400/);
    expect(message).toMatch(/Input is too long/);
    expect(message).not.toMatch(/OpenRouter/);
  });

  it("clips Bedrock's own words to 200 characters", async () => {
    const error = await errorFrom({
      status: 403,
      headers: errorType("UnrecognizedClientException"),
      body: { message: "x".repeat(500) },
    });
    expect(platform(classifyLlmError(error)).message).not.toMatch(/x{200}/);
  });
});

describe("classifyLlmError — a Bedrock stream that fails after it opened", () => {
  it.each([
    ["throttlingException", "Too many requests, please wait before trying again."],
    ["internalServerException", "An internal server error occurred."],
    ["serviceUnavailableException", "Service unavailable."],
    ["modelStreamErrorException", "The model stopped streaming."],
  ])("%s → retryable", async (type, message) => {
    expect(classifyLlmError(await streamErrorFrom(type, message))).toEqual({ kind: "retryable" });
  });

  it("validationException → fatal, worded as Bedrock's", async () => {
    const verdict = classifyLlmError(
      await streamErrorFrom("validationException", "Input is too long for requested model."),
    );
    expect(verdict).toMatchObject({ kind: "fatal" });
    expect(verdict.kind === "fatal" && verdict.message).toMatch(/^Amazon Bedrock rejected/);
  });
});

describe("classifyLlmError — OpenRouter's answers keep their own classification", () => {
  it("a 403 from OpenRouter is still the Organization's llm_forbidden", async () => {
    const { fetch } = openRouterFetch({
      status: 403,
      body: openRouterErrorBody(403, "Key limit exceeded."),
    });
    const model = createOpenRouterModelFactory({ fetch })("z-ai/glm-5.3-flash", "sk-or-v1-test");
    const error = await generateText({ model, prompt: "x", maxRetries: 0 }).catch(
      (e: unknown) => e,
    );
    expect(classifyLlmError(error)).toMatchObject({ kind: "user_fixable", code: "llm_forbidden" });
  });
});
