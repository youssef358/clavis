import {
  NoObjectGeneratedError,
  NoOutputGeneratedError,
  Output,
  ToolChoiceViolationError,
  generateText,
  tool,
  type LanguageModel,
} from "ai";
import { z } from "zod";
import { classifyLlmError, type LlmUserFixableCode } from "./errors.js";
import type { ModelFactory } from "./models.js";

/** How long each call of the check may take. Every call runs at once, under one deadline. */
export const LLM_CHECK_TIMEOUT_MS = 20_000;

export type LlmConfigCheck =
  | { ok: true }
  | { ok: false; kind: "user_fixable"; code: LlmUserFixableCode; message: string }
  | { ok: false; kind: "fatal"; message: string }
  | { ok: false; kind: "unavailable"; message: string };

type Refusal = Exclude<LlmConfigCheck, { ok: true }>;

/**
 * Defined so the request carries `tools`, and never callable: the page agent's last
 * step sends its tools with toolChoice "none", which some routes refuse.
 */
const PING_TOOLS = {
  ping: tool({ description: "Does nothing. Do not call it.", inputSchema: z.object({}) }),
};

/**
 * Defined to be called: the answer agent makes every step call a tool (toolChoice
 * "required") and its last step call one by name. It has no execute, so a call ends the
 * check's one step.
 */
const FORCED_TOOLS = {
  ping: tool({ description: "Does nothing. Call it once.", inputSchema: z.object({}) }),
};

const PING_OBJECT = z.object({ ok: z.boolean() });

const UNAVAILABLE =
  "OpenRouter could not take the request right now (a rate limit or an outage). " +
  "Try again in a few minutes.";

/**
 * `message` without the key. A provider may quote the key it refused, and
 * classifyLlmError clips the provider's words at 200 characters, which can cut a
 * quoted key short before its "…": that prefix goes too (from 8 characters up).
 */
function withoutKey(message: string, apiKey: string): string {
  if (apiKey === "") return message;
  let text = message.split(apiKey).join("[key]");
  for (let length = apiKey.length - 1; length >= 8; length--) {
    text = text.split(`${apiKey.slice(0, length)}…`).join("[key]…");
  }
  return text;
}

/**
 * Checks an Organization's LLM Configuration without running a Generation: four tiny
 * calls on its own key, of the kinds a Generation and a chat answer depend on. One
 * defines a tool and sends toolChoice "none" (the page agent's last step); two force
 * a tool call, one with toolChoice "required" (every step of an answer) and one
 * naming the tool (an answer's last step); the last asks for structured output (the
 * outline's json_schema). All go through the factory, so OpenRouter routes them
 * under require_parameters: a model with no route for these parameters is refused
 * here, not at the last step of every page or in the middle of an answer.
 *
 * A call the provider accepted passes, whatever the model answers: prose for the JSON
 * asked for, prose where a tool call was forced, a reply cut at max_tokens, or an
 * upstream that broke off (the finish reason other than "stop" that a Generation
 * would retry). Only the key, its credits, the model id and the routes are checked. A
 * rejection is classified by classifyLlmError: user_fixable keeps its code and
 * message, fatal its message, and a transient one (or no answer within `timeoutMs`)
 * is unavailable. When several calls are refused, a definite refusal wins over a
 * transient one, then the calls in the order above. No message ever contains the key.
 *
 * Every call runs at once under one deadline, so a check takes about `timeoutMs` at
 * most, which the request that saves the configuration waits for, through the
 * web-app's rewrite. Each call is one attempt (`maxRetries: 0`) of a few dozen
 * tokens, which the Organization pays for.
 */
export async function checkLlmConfig(
  modelFactory: ModelFactory,
  config: { model: string; apiKey: string },
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<LlmConfigCheck> {
  const timeoutMs = options.timeoutMs ?? LLM_CHECK_TIMEOUT_MS;
  const deadline = AbortSignal.timeout(timeoutMs);
  const caller = options.signal;
  const abortSignal = caller ? AbortSignal.any([caller, deadline]) : deadline;

  const refusal = (error: unknown): Refusal => {
    // The signals first: an abort's error shape varies between the SDK and fetch.
    if (caller?.aborted) {
      return {
        ok: false,
        kind: "unavailable",
        message: "The check was cancelled before OpenRouter answered.",
      };
    }
    if (deadline.aborted) {
      return {
        ok: false,
        kind: "unavailable",
        message: `OpenRouter did not answer within ${timeoutMs / 1000} seconds. Try again in a few minutes.`,
      };
    }
    const verdict = classifyLlmError(error);
    switch (verdict.kind) {
      case "user_fixable":
        return {
          ok: false,
          kind: "user_fixable",
          code: verdict.code,
          message: withoutKey(verdict.message, config.apiKey),
        };
      case "platform":
      case "fatal":
        return { ok: false, kind: "fatal", message: withoutKey(verdict.message, config.apiKey) };
      case "retryable":
        return { ok: false, kind: "unavailable", message: UNAVAILABLE };
    }
  };

  const attempt = async (call: (model: LanguageModel) => Promise<unknown>) => {
    try {
      await call(modelFactory(config.model, config.apiKey));
      return { ok: true } as const;
    } catch (error) {
      // The model answered, but not with the object or the tool call asked for: the
      // provider took the request, so it is accepted all the same.
      if (
        NoObjectGeneratedError.isInstance(error) ||
        NoOutputGeneratedError.isInstance(error) ||
        ToolChoiceViolationError.isInstance(error)
      ) {
        return { ok: true } as const;
      }
      return refusal(error);
    }
  };

  const results: LlmConfigCheck[] = await Promise.all([
    attempt((model) =>
      generateText({
        model,
        prompt: "Reply with the word ok.",
        tools: PING_TOOLS,
        toolChoice: "none",
        maxOutputTokens: 16,
        maxRetries: 0,
        abortSignal,
      }),
    ),
    attempt((model) =>
      generateText({
        model,
        prompt: "Call the ping tool.",
        tools: FORCED_TOOLS,
        toolChoice: "required",
        maxOutputTokens: 32,
        maxRetries: 0,
        abortSignal,
      }),
    ),
    attempt((model) =>
      generateText({
        model,
        prompt: "Call the ping tool.",
        tools: FORCED_TOOLS,
        toolChoice: { type: "tool", toolName: "ping" },
        maxOutputTokens: 32,
        maxRetries: 0,
        abortSignal,
      }),
    ),
    attempt((model) =>
      generateText({
        model,
        prompt: 'Reply with the JSON object {"ok": true}.',
        output: Output.object({ schema: PING_OBJECT, name: "ping" }),
        maxOutputTokens: 32,
        maxRetries: 0,
        abortSignal,
      }),
    ),
  ]);
  const refusals = results.filter((result): result is Refusal => !result.ok);
  return refusals.find((result) => result.kind !== "unavailable") ?? refusals[0] ?? { ok: true };
}
