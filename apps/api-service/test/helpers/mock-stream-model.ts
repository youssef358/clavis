import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";

// Streaming counterparts of mock-model.ts, for code that calls streamText. As there, the V4
// provider types are derived from the mock (api-service does not depend on @ai-sdk/provider),
// so they cannot drift from the version ai uses.

/** What a V4 language model returns from one doStream call. */
export type LanguageModelV4StreamResult = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;
/** One part of a V4 model stream: the shapes a provider adapter emits. */
export type LanguageModelV4StreamPart =
  LanguageModelV4StreamResult["stream"] extends ReadableStream<infer Part> ? Part : never;
/** What the AI SDK passes to doStream: the prompt, the tools, toolChoice, the abort signal… */
export type LanguageModelV4StreamOptions = MockLanguageModelV4["doStreamCalls"][number];

type FinishPart = Extract<LanguageModelV4StreamPart, { type: "finish" }>;
type ToolCallPart = Extract<LanguageModelV4StreamPart, { type: "tool-call" }>;

/**
 * One streamed model turn: text, tool calls, or an answer cut short. Text may finish for another
 * reason than "stop" (`finishReason`), or break off with an `error` part, as an upstream that
 * fails mid-answer does. Tool calls may follow text the model wrote first (`text`), and a tool
 * call may carry the metadata a provider adapter attaches to it (`providerMetadata`). An answer
 * cut short (`answerCut`) is a call to the answer tool whose input stops inside its `markdown`,
 * at the output limit (`finishReason`, "length" by default) or at an `error` part. A call cut
 * short (`callCut`) is a call to any tool whose input stops after `input`, at the output limit.
 */
export type StreamedStep =
  | {
      text: string;
      finishReason?: Exclude<FinishPart["finishReason"]["unified"], "tool-calls" | "error">;
      error?: unknown;
    }
  | {
      text?: string;
      toolCalls: Array<{
        toolName: string;
        input: unknown;
        providerMetadata?: ToolCallPart["providerMetadata"];
      }>;
    }
  | {
      answerCut: string;
      finishReason?: Exclude<FinishPart["finishReason"]["unified"], "tool-calls" | "error">;
      error?: unknown;
    }
  | { callCut: { toolName: string; input: string } };

/**
 * A step that answers: one call to the answer tool, with `markdown` and the code ranges and
 * wiki pages it names (none unless given).
 */
export function answerStep(
  markdown: string,
  named: { files?: unknown[]; wikiPages?: unknown[] } = {},
): StreamedStep {
  return {
    toolCalls: [
      {
        toolName: "answer",
        input: { markdown, files: named.files ?? [], wikiPages: named.wikiPages ?? [] },
      },
    ],
  };
}

/** The answer tool's input as a model starts it: `markdown` opened, and `text` written so far. */
function openAnswerInput(text: string): string {
  return `{"markdown":${JSON.stringify(text).slice(0, -1)}`;
}

export interface StepUsage {
  input: number;
  output: number;
}

let partCounter = 0;

/** Usage in the V4 shape: nested, with the counts a provider did not report left undefined. */
function v4Usage(usage: StepUsage): FinishPart["usage"] {
  return {
    inputTokens: {
      total: usage.input,
      noCache: usage.input,
      cacheRead: undefined,
      cacheWrite: undefined,
    },
    outputTokens: { total: usage.output, text: usage.output, reasoning: undefined },
  };
}

/** `text` in two halves, as a provider streams it in pieces; an empty half is left out. */
function halves(text: string): string[] {
  const middle = Math.ceil(text.length / 2);
  return [text.slice(0, middle), text.slice(middle)].filter((half) => half !== "");
}

/** Text as a provider adapter streams it: text-start, two deltas and text-end. */
function textParts(text: string): LanguageModelV4StreamPart[] {
  const id = `text-${++partCounter}`;
  return [
    { type: "text-start", id },
    ...halves(text).map((delta): LanguageModelV4StreamPart => ({ type: "text-delta", id, delta })),
    { type: "text-end", id },
  ];
}

/**
 * A step as a provider adapter streams it: stream-start; the text as text-start, two deltas and
 * text-end; each tool call as tool-input-start, its JSON-encoded input in two deltas,
 * tool-input-end and the tool-call itself (with its provider metadata when it has any); an answer
 * cut short as tool-input-start and the answer tool's input up to the cut, in two deltas, and a
 * call cut short the same way with its own tool and input; then
 * finish, with the unified finish reason and the usage (default 10 input and 5 output tokens). A
 * step with `error` sends the error part last before finish, which has the reason "error".
 */
export function streamedParts(
  step: StreamedStep,
  usage: StepUsage = { input: 10, output: 5 },
): LanguageModelV4StreamPart[] {
  const parts: LanguageModelV4StreamPart[] = [{ type: "stream-start", warnings: [] }];
  let unified: FinishPart["finishReason"]["unified"];
  if ("toolCalls" in step) {
    if (step.text !== undefined) parts.push(...textParts(step.text));
    for (const call of step.toolCalls) {
      const id = `call-${++partCounter}`;
      const input = JSON.stringify(call.input);
      parts.push(
        { type: "tool-input-start", id, toolName: call.toolName },
        ...halves(input).map((delta): LanguageModelV4StreamPart => ({
          type: "tool-input-delta",
          id,
          delta,
        })),
        { type: "tool-input-end", id },
        {
          type: "tool-call",
          toolCallId: id,
          toolName: call.toolName,
          input,
          ...(call.providerMetadata === undefined
            ? {}
            : { providerMetadata: call.providerMetadata }),
        },
      );
    }
    unified = "tool-calls";
  } else if ("answerCut" in step) {
    const id = `call-${++partCounter}`;
    parts.push(
      { type: "tool-input-start", id, toolName: "answer" },
      ...halves(openAnswerInput(step.answerCut)).map((delta): LanguageModelV4StreamPart => ({
        type: "tool-input-delta",
        id,
        delta,
      })),
    );
    if (step.error !== undefined) parts.push({ type: "error", error: step.error });
    unified = step.error !== undefined ? "error" : (step.finishReason ?? "length");
  } else if ("callCut" in step) {
    const id = `call-${++partCounter}`;
    parts.push(
      { type: "tool-input-start", id, toolName: step.callCut.toolName },
      ...halves(step.callCut.input).map((delta): LanguageModelV4StreamPart => ({
        type: "tool-input-delta",
        id,
        delta,
      })),
    );
    unified = "length";
  } else {
    const text = textParts(step.text);
    if (step.error !== undefined) text.splice(-1, 0, { type: "error", error: step.error });
    parts.push(...text);
    unified = step.error !== undefined ? "error" : (step.finishReason ?? "stop");
  }
  parts.push({ type: "finish", finishReason: { unified, raw: undefined }, usage: v4Usage(usage) });
  return parts;
}

/** A doStream result that streams `parts` at once. */
export function streamResult(parts: LanguageModelV4StreamPart[]): LanguageModelV4StreamResult {
  return {
    stream: simulateReadableStream({ chunks: parts, initialDelayInMs: null, chunkDelayInMs: null }),
  };
}

/**
 * A model that streams `steps` in order, one per call. A call beyond the script fails loudly
 * rather than returning undefined (which the SDK reports confusingly).
 */
export function streamingModel(steps: StreamedStep[], usage?: StepUsage): MockLanguageModelV4 {
  let next = 0;
  return new MockLanguageModelV4({
    doStream: () => {
      const step = steps[next];
      next += 1;
      if (step === undefined) {
        throw new Error(
          `streamingModel: call ${next} has no scripted step (${steps.length} given)`,
        );
      }
      return Promise.resolve(streamResult(streamedParts(step, usage)));
    },
  });
}

/**
 * A doStream result that starts answering with `text`, the answer tool's `markdown` so far, then
 * waits, like an upstream that is slow to go on, until the call's abort signal fires, and then
 * fails the way fetch does: with the signal's reason.
 */
export function stallingResult(
  text: string,
  abortSignal: AbortSignal | undefined,
): LanguageModelV4StreamResult {
  return {
    stream: new ReadableStream<LanguageModelV4StreamPart>({
      start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        controller.enqueue({ type: "tool-input-start", id: "stalled", toolName: "answer" });
        controller.enqueue({
          type: "tool-input-delta",
          id: "stalled",
          delta: openAnswerInput(text),
        });
        const fail = () => {
          const reason: unknown = abortSignal?.reason;
          controller.error(
            reason instanceof Error
              ? reason
              : new DOMException("The operation was aborted", "AbortError"),
          );
        };
        if (abortSignal?.aborted) fail();
        else abortSignal?.addEventListener("abort", fail, { once: true });
      },
    }),
  };
}

/** A model whose every call starts with `text` and stalls until it is aborted. */
export function stallingModel(text: string): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    doStream: ({ abortSignal }) => Promise.resolve(stallingResult(text, abortSignal)),
  });
}

/** Fails `controller` the way fetch does when `abortSignal` fires: with the signal's reason. */
function failOnAbort(
  controller: ReadableStreamDefaultController<LanguageModelV4StreamPart>,
  abortSignal: AbortSignal | undefined,
  stop: () => void,
): void {
  const fail = () => {
    stop();
    const reason: unknown = abortSignal?.reason;
    controller.error(
      reason instanceof Error
        ? reason
        : new DOMException("The operation was aborted", "AbortError"),
    );
  };
  if (abortSignal?.aborted) fail();
  else abortSignal?.addEventListener("abort", fail, { once: true });
}

/**
 * A doStream result that streams each group of parts `afterMs` after the one before it, then
 * ends: a provider whose events arrive with pauses between them. When the call's abort signal
 * fires first, it fails the way fetch does: with the signal's reason.
 */
export function timedResult(
  groups: Array<{ afterMs: number; parts: LanguageModelV4StreamPart[] }>,
  abortSignal: AbortSignal | undefined,
): LanguageModelV4StreamResult {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    stream: new ReadableStream<LanguageModelV4StreamPart>({
      start(controller) {
        let ended = false;
        const stop = () => {
          ended = true;
          clearTimeout(timer);
        };
        const send = (index: number) => {
          const group = groups[index];
          if (ended) return;
          if (group === undefined) {
            stop();
            controller.close();
            return;
          }
          timer = setTimeout(() => {
            if (ended) return;
            for (const part of group.parts) controller.enqueue(part);
            send(index + 1);
          }, group.afterMs);
        };
        failOnAbort(controller, abortSignal, stop);
        send(0);
      },
      cancel() {
        clearTimeout(timer);
      },
    }),
  };
}

/**
 * A doStream result that streams `parts` at once, then the parts `next` gives every `everyMs`,
 * and never finishes on its own: a model that writes on toward its output limit. When the call's
 * abort signal fires, it fails the way fetch does: with the signal's reason.
 */
export function endlessResult(
  parts: LanguageModelV4StreamPart[],
  next: () => LanguageModelV4StreamPart[],
  abortSignal: AbortSignal | undefined,
  everyMs = 20,
): LanguageModelV4StreamResult {
  let timer: ReturnType<typeof setInterval> | undefined;
  return {
    stream: new ReadableStream<LanguageModelV4StreamPart>({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        timer = setInterval(() => {
          for (const part of next()) controller.enqueue(part);
        }, everyMs);
        failOnAbort(controller, abortSignal, () => clearInterval(timer));
      },
      cancel() {
        clearInterval(timer);
      },
    }),
  };
}

/**
 * A step's parts without its finish part: what a provider has sent of a step that goes on.
 */
export function partsBeforeFinish(step: StreamedStep): LanguageModelV4StreamPart[] {
  return streamedParts(step).filter((part) => part.type !== "finish");
}

/**
 * The parts of a call to the answer tool that has started writing `text` as its `markdown` and
 * then broken a string escape (`\q`), so the input no longer parses and the `markdown` stops
 * growing; `spiralPart` is one more piece of that broken input, as the model goes on writing it.
 */
export function brokenEscapeAnswer(text: string): {
  parts: LanguageModelV4StreamPart[];
  spiralPart: () => LanguageModelV4StreamPart;
} {
  const id = `call-${++partCounter}`;
  return {
    parts: [
      { type: "stream-start", warnings: [] },
      { type: "tool-input-start", id, toolName: "answer" },
      { type: "tool-input-delta", id, delta: openAnswerInput(text) },
      { type: "tool-input-delta", id, delta: "\\q" },
    ],
    spiralPart: () => ({ type: "tool-input-delta", id, delta: "q" }),
  };
}

/** A finish part as a provider ends a step with tool calls, with `usage` (default 10 in, 5 out). */
export function toolCallsFinish(
  usage: StepUsage = { input: 10, output: 5 },
): LanguageModelV4StreamPart {
  return {
    type: "finish",
    finishReason: { unified: "tool-calls", raw: undefined },
    usage: v4Usage(usage),
  };
}

/**
 * The parts of one call to the answer tool, `{ markdown, files: [], wikiPages: [] }`, with its
 * input in the pieces given: the call's start, each piece as a tool-input-delta, its end and the
 * tool-call. The pieces must join into the whole input.
 */
export function answerCallParts(markdown: string, pieces?: string[]): LanguageModelV4StreamPart[] {
  const id = `call-${++partCounter}`;
  const input = JSON.stringify({ markdown, files: [], wikiPages: [] });
  const deltas = pieces ?? [input];
  if (deltas.join("") !== input) throw new Error("answerCallParts: the pieces are not the input");
  return [
    { type: "tool-input-start", id, toolName: "answer" },
    ...deltas.map((delta): LanguageModelV4StreamPart => ({ type: "tool-input-delta", id, delta })),
    { type: "tool-input-end", id },
    { type: "tool-call", toolCallId: id, toolName: "answer", input },
  ];
}
