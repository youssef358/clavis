import { describe, expect, it } from "vitest";
import {
  LLM_CHECK_TIMEOUT_MS,
  checkLlmConfig,
  type LlmConfigCheck,
} from "../src/llm/check-config.js";
import { createOpenRouterModelFactory } from "../src/llm/models.js";
import {
  chatCompletion,
  interruptedCompletion,
  openRouterErrorBody,
  openRouterFetch,
  toolCallCompletion,
  type OpenRouterAnswer,
  type RecordedRequest,
} from "./helpers/openrouter-fetch.js";

// The validation ping through the real OpenRouter adapter: only fetch is stood
// in, answering with OpenRouter's documented statuses and bodies.

const MODEL = "qwen/qwen3-235b-a22b-2507";
const KEY = "sk-or-v1-0123456789abcdef0123456789abcdef-org-key";

/** Runs the check against a stand-in OpenRouter. */
async function check(
  answer: OpenRouterAnswer | ((request: RecordedRequest) => OpenRouterAnswer),
  options?: Parameters<typeof checkLlmConfig>[2],
) {
  const standIn = openRouterFetch(answer);
  const factory = createOpenRouterModelFactory({ fetch: standIn.fetch });
  const result = await checkLlmConfig(factory, { model: MODEL, apiKey: KEY }, options);
  return { result, requests: standIn.requests };
}

/**
 * Which of the check's calls a request is: tools with tool_choice "none", a tool call forced
 * with "required" or by name, or structured output.
 */
type CallKind = "none" | "required" | "named" | "structured";

function kindOf(request: RecordedRequest): CallKind {
  const choice = request.body.tool_choice;
  if (choice === "none") return "none";
  if (choice === "required") return "required";
  return choice === undefined ? "structured" : "named";
}

/** The call that defines a tool and sends tool_choice "none". */
function isNoneCall(request: RecordedRequest): boolean {
  return kindOf(request) === "none";
}

/** One answer per kind of call; a kind left out answers as `rest` does. */
function byCall(answers: Partial<Record<CallKind, OpenRouterAnswer>>, rest: OpenRouterAnswer) {
  return (request: RecordedRequest) => answers[kindOf(request)] ?? rest;
}

/**
 * A fetch that never answers, and rejects once its signal aborts, with the
 * signal's reason, as Node's fetch does.
 */
function hangingFetch(sent: string[]): typeof globalThis.fetch {
  return (input, init) => {
    sent.push(input instanceof Request ? input.url : input.toString());
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) return;
      const abort = () => reject(signal.reason as Error);
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
  };
}

const ok: OpenRouterAnswer = { status: 200, body: chatCompletion("ok", MODEL) };

function error(status: number, message: string, metadata?: Record<string, unknown>) {
  return { status, body: openRouterErrorBody(status, message, metadata) };
}

/** The refusal, or a failed expectation when the check passed. */
function refused(result: LlmConfigCheck) {
  if (result.ok) throw new Error("expected the check to refuse the configuration");
  return result;
}

describe("checkLlmConfig: what it sends", () => {
  it("passes when OpenRouter accepts all four calls, each built as a Generation or an answer needs it", async () => {
    const { result, requests } = await check(ok);
    expect(result).toEqual({ ok: true });

    expect(requests).toHaveLength(4);
    expect(requests.map(kindOf).sort()).toEqual(["named", "none", "required", "structured"]);
    for (const request of requests) {
      expect(request.url).toBe("https://openrouter.ai/api/v1/chat/completions");
      expect(request.headers.get("authorization")).toBe(`Bearer ${KEY}`);
      // Through the ModelFactory: routed only to upstreams that honour every
      // parameter, which is what makes this check meaningful.
      expect(request.body).toMatchObject({ model: MODEL, provider: { require_parameters: true } });
    }

    const tools = requests.find(isNoneCall);
    const structured = requests.find((request) => kindOf(request) === "structured");
    // The page agent's last step sends tools with tool_choice "none".
    expect(tools?.body).toMatchObject({
      tool_choice: "none",
      tools: [{ type: "function", function: { name: "ping" } }],
      max_tokens: 16,
    });
    expect(tools?.body).not.toHaveProperty("response_format");
    // The outline is structured output: a json_schema response format.
    expect(structured?.body).toMatchObject({
      response_format: { type: "json_schema" },
      max_tokens: 32,
    });
    expect(structured?.body).not.toHaveProperty("tools");
    // Every step of an answer must call a tool, its last one the answer tool.
    expect(requests.find((request) => kindOf(request) === "required")?.body).toMatchObject({
      tool_choice: "required",
      tools: [{ type: "function", function: { name: "ping" } }],
      max_tokens: 32,
    });
    expect(requests.find((request) => kindOf(request) === "named")?.body).toMatchObject({
      tool_choice: { type: "function", function: { name: "ping" } },
      tools: [{ type: "function", function: { name: "ping" } }],
      max_tokens: 32,
    });
  });

  it("passes when the model calls the tool it is made to call", async () => {
    const { result } = await check(
      byCall(
        {
          required: { status: 200, body: toolCallCompletion("ping", {}, MODEL) },
          named: { status: 200, body: toolCallCompletion("ping", {}, MODEL) },
        },
        ok,
      ),
    );
    expect(result).toEqual({ ok: true });
  });

  it("passes whatever the model answers: only the provider's acceptance is checked", async () => {
    // Prose instead of the JSON asked for or the tool call forced (the AI SDK's
    // ToolChoiceViolationError), a reply cut at max_tokens, and an upstream that
    // broke off mid-answer (HTTP 200, finish_reason "error"): in each the provider
    // accepted the request's parameters.
    const truncated = chatCompletion('{"ok": tr', MODEL) as {
      choices: Array<{ finish_reason: string }>;
    };
    truncated.choices[0]!.finish_reason = "length";
    for (const answer of [
      ok,
      { status: 200, body: chatCompletion("I'd rather not.", MODEL) },
      { status: 200, body: truncated },
      { status: 200, body: interruptedCompletion("o", MODEL) },
    ]) {
      expect((await check(answer)).result).toEqual({ ok: true });
    }
  });

  it("makes one attempt per call: the AI SDK's retries are off", async () => {
    // maxRetries defaults to 2, which would send twelve requests here.
    const { requests } = await check(error(503, "Service temporarily unavailable"));
    expect(requests).toHaveLength(4);
  });
});

describe("checkLlmConfig: refusals", () => {
  it.each([
    {
      name: "a rejected key",
      answer: error(401, "No auth credentials found"),
      code: "llm_invalid_key",
    },
    {
      name: "no credits",
      answer: error(
        402,
        "This request requires more credits, or fewer max_tokens. You requested up to 16 tokens, but can only afford 0.",
      ),
      code: "llm_no_credits",
    },
    {
      name: "a spending limit",
      answer: error(403, "Key limit exceeded (monthly limit)", { limit_source: "key" }),
      code: "llm_forbidden",
    },
    {
      name: "a model no route can serve with these parameters",
      answer: error(404, "No endpoints found that can handle the requested parameters."),
      code: "llm_unknown_model",
    },
    {
      name: "an unknown model id",
      answer: error(400, `${MODEL}-typo is not a valid model ID`),
      code: "llm_unknown_model",
    },
  ])("names $name for the member to fix", async ({ answer, code }) => {
    const refusal = refused((await check(answer)).result);
    expect(refusal).toMatchObject({ kind: "user_fixable", code });
    // classifyLlmError's sentence, with OpenRouter's own words for diagnosis.
    expect(refusal.message).toContain("(OpenRouter: ");
  });

  it("refuses a model that serves tools but not structured output", async () => {
    const { result, requests } = await check(
      byCall(
        {
          structured: error(404, "No endpoints found that support the provided 'response_format'."),
        },
        ok,
      ),
    );
    expect(refused(result)).toMatchObject({ kind: "user_fixable", code: "llm_unknown_model" });
    expect(requests).toHaveLength(4);
  });

  it.each<CallKind>(["required", "named"])(
    "refuses a model whose route cannot force a tool call (%s)",
    async (kind) => {
      const { result } = await check(
        byCall(
          {
            [kind]: error(404, "No endpoints found that support the provided 'tool_choice' value."),
          },
          ok,
        ),
      );
      expect(refused(result)).toMatchObject({ kind: "user_fixable", code: "llm_unknown_model" });
      expect(refused(result).message).toContain("'tool_choice'");
    },
  );

  it("calls a request OpenRouter will always refuse fatal", async () => {
    const invalid = refused((await check(error(400, "Invalid value for 'tool_choice'"))).result);
    expect(invalid).toEqual({
      ok: false,
      kind: "fatal",
      message: "OpenRouter rejected the request (HTTP 400): Invalid value for 'tool_choice'",
    });
    const moderated = refused(
      (await check(error(403, "Input flagged", { reasons: ["violence"], flagged_input: "x" })))
        .result,
    );
    expect(moderated.kind).toBe("fatal");
  });

  it.each([
    { name: "rate limited", answer: error(429, "Rate limit exceeded") },
    { name: "down", answer: error(503, "Service temporarily unavailable") },
    {
      name: "settling recent costs",
      answer: error(402, "Request exceeds in-flight budget", {
        limit_source: "openrouter_in_flight_budget",
      }),
    },
  ])("calls OpenRouter $name unavailable, to try again later", async ({ answer }) => {
    expect(refused((await check(answer)).result)).toEqual({
      ok: false,
      kind: "unavailable",
      message:
        "OpenRouter could not take the request right now (a rate limit or an outage). Try again in a few minutes.",
    });
  });

  it("reports a definite refusal over a transient one", async () => {
    const { result } = await check(
      byCall({ none: error(429, "Rate limit exceeded") }, error(404, "No endpoints found.")),
    );
    expect(refused(result)).toMatchObject({ kind: "user_fixable", code: "llm_unknown_model" });
  });

  it("reports the first call's refusal when every call is refused", async () => {
    const { result } = await check(
      byCall(
        { none: error(404, "No endpoints found that support the provided 'tool_choice' value.") },
        error(403, "Key limit exceeded", { limit_source: "key" }),
      ),
    );
    expect(refused(result)).toMatchObject({ kind: "user_fixable", code: "llm_unknown_model" });
    expect(refused(result).message).toContain("'tool_choice'");
  });
});

describe("checkLlmConfig: time and cancellation", () => {
  it("gives each call 20 seconds by default", () => {
    expect(LLM_CHECK_TIMEOUT_MS).toBe(20_000);
  });

  it("calls a provider that does not answer in time unavailable, with every call sent at once", async () => {
    const sent: string[] = [];
    const started = Date.now();
    const result = await checkLlmConfig(
      createOpenRouterModelFactory({ fetch: hangingFetch(sent) }),
      { model: MODEL, apiKey: KEY },
      { timeoutMs: 50 },
    );
    expect(refused(result)).toEqual({
      ok: false,
      kind: "unavailable",
      message: "OpenRouter did not answer within 0.05 seconds. Try again in a few minutes.",
    });
    // Every call shares the one deadline, so the check takes about timeoutMs.
    expect(sent).toHaveLength(4);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("stops as soon as the caller's signal aborts", async () => {
    const sent: string[] = [];
    const caller = new AbortController();
    const started = Date.now();
    const pending = checkLlmConfig(
      createOpenRouterModelFactory({ fetch: hangingFetch(sent) }),
      { model: MODEL, apiKey: KEY },
      { signal: caller.signal },
    );
    setTimeout(() => caller.abort(), 20);
    expect(refused(await pending)).toEqual({
      ok: false,
      kind: "unavailable",
      message: "The check was cancelled before OpenRouter answered.",
    });
    // Not at the 20-second deadline: the requests themselves were aborted.
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("checkLlmConfig: the key", () => {
  it("never appears in a message, even when the provider quotes it", async () => {
    const quoted = [
      error(401, `Invalid API key: ${KEY}`),
      error(400, `Malformed request for key ${KEY}`),
      // classifyLlmError clips OpenRouter's words at 200 characters, which can
      // cut a quoted key short: its prefix must go too.
      error(401, `${"x".repeat(180)} ${KEY}`),
    ];
    for (const answer of quoted) {
      const { message } = refused((await check(answer)).result);
      expect(message).not.toContain(KEY);
      expect(message).not.toContain(KEY.slice(0, 12));
      expect(message).toContain("[key]");
    }
  });
});
