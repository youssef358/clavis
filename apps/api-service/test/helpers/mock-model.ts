import { MockLanguageModelV4 } from "ai/test";

// The V4 provider types live in @ai-sdk/provider, which api-service does not depend
// on directly (ai pins its own exact copy). Derive them from the mock instead, so
// they can never drift from the version ai actually uses.
/** What a V4 language model returns from one doGenerate call. */
export type LanguageModelV4GenerateResult = Awaited<ReturnType<MockLanguageModelV4["doGenerate"]>>;
/** What the AI SDK passes to doGenerate: the prompt messages, tools, responseFormat, … */
export type LanguageModelV4CallOptions = MockLanguageModelV4["doGenerateCalls"][number];

/** One model turn: final text, or one or more tool calls (inputs are JSON-encoded for you). */
export type MockStep =
  { text: string } | { toolCalls: Array<{ toolName: string; input: unknown }> };

/** The parts of a doGenerate call a test routes on. */
export interface MockCall {
  /** Every system message joined — `instructions` arrive as the first one. */
  system: string;
  /** The text of every user message joined. */
  user: string;
  /** Tool results (including tool errors) already in the conversation. */
  toolResults: number;
  /** True when the call asks for JSON output (`output: Output.object(...)`). */
  wantsJson: boolean;
}

let toolCallCounter = 0;

/**
 * A doGenerate result in the exact V4 shape: finishReason is `{ unified, raw }`, usage
 * is nested, and a tool call's input is a JSON string. Defaults to 10 input and 5
 * output tokens per step.
 */
export function stepResult(
  step: MockStep,
  usage: { input: number; output: number } = { input: 10, output: 5 },
): LanguageModelV4GenerateResult {
  const content: LanguageModelV4GenerateResult["content"] =
    "text" in step
      ? [{ type: "text", text: step.text }]
      : step.toolCalls.map((call) => ({
          type: "tool-call" as const,
          toolCallId: `call-${++toolCallCounter}`,
          toolName: call.toolName,
          input: JSON.stringify(call.input),
        }));
  return {
    content,
    finishReason: { unified: "text" in step ? "stop" : "tool-calls", raw: undefined },
    usage: {
      inputTokens: {
        total: usage.input,
        noCache: usage.input,
        cacheRead: undefined,
        cacheWrite: undefined,
      },
      outputTokens: { total: usage.output, text: usage.output, reasoning: undefined },
    },
    warnings: [],
  };
}

/**
 * A model that answers its calls with `steps`, in order. A call beyond the script
 * fails loudly rather than returning undefined (which the SDK reports confusingly).
 */
export function scriptedModel(steps: MockStep[]): MockLanguageModelV4 {
  let next = 0;
  return new MockLanguageModelV4({
    doGenerate: () => {
      const step = steps[next];
      next += 1;
      if (!step) {
        throw new Error(`scriptedModel: call ${next} has no scripted step (${steps.length} given)`);
      }
      return Promise.resolve(stepResult(step));
    },
  });
}

function textOf(parts: ReadonlyArray<{ type: string }>): string {
  return parts
    .map((part) => ("text" in part && typeof part.text === "string" ? part.text : ""))
    .join("");
}

/** Extracts what a route needs from the options the AI SDK passed to doGenerate. */
export function toMockCall(options: LanguageModelV4CallOptions): MockCall {
  const system: string[] = [];
  const user: string[] = [];
  let toolResults = 0;
  for (const message of options.prompt) {
    if (message.role === "system") system.push(message.content);
    else if (message.role === "user") user.push(textOf(message.content));
    else if (message.role === "tool") {
      toolResults += message.content.filter((part) => part.type === "tool-result").length;
    }
  }
  return {
    system: system.join("\n"),
    user: user.join("\n"),
    toolResults,
    wantsJson: options.responseFormat?.type === "json",
  };
}

/**
 * A model whose every answer is decided by `route` from the call it receives — for
 * concurrent callers (page fan-out) whose call order is not fixed. `route` may throw
 * to make that call fail, e.g. with an APICallError.
 */
export function routedModel(route: (call: MockCall) => MockStep): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    doGenerate: (options) => Promise.resolve(stepResult(route(toMockCall(options)))),
  });
}

/** A model whose every call fails with `error`. */
export function failingModel(error: unknown): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    doGenerate: () => {
      throw error;
    },
  });
}
