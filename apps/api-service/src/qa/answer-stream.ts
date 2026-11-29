import { parsePartialJson, type UIMessageChunk } from "ai";
import { ANSWER_TOOL_NAME, readAnswerInput, type AnswerInput } from "./answer-tool.js";

/** A text chunk of the answer as the browser gets it. */
export type AnswerTextChunk = Extract<
  UIMessageChunk,
  { type: "text-start" } | { type: "text-delta" } | { type: "text-end" }
>;

/**
 * What became of the answer tool's call, once the stream has ended.
 *
 * - `missing`: the model never called it.
 * - `writing`: its input was still streaming when the stream ended (a stop, the time budget,
 *   a failure, or the output limit when the provider reports no call at all). A provider that
 *   sends a cut input as a call that fails to parse gives `broken` instead.
 * - `complete`: its input came back whole, valid, and its `markdown` continues what was
 *   streamed.
 * - `broken`: its input came back invalid (not JSON, or no `markdown`), or with a `markdown`
 *   that does not continue what was already streamed.
 */
export type AnswerCall =
  | { status: "missing" }
  | { status: "writing" }
  | { status: "complete"; input: AnswerInput }
  | { status: "broken" };

export interface AnswerStream {
  /**
   * The text chunks one UI message chunk of the agent's stream becomes: the first answer
   * call's `markdown` as it grows, as one text part whose id is the call's. Every other chunk
   * (text the model wrote outside the answer, other tools, a second answer call) becomes none.
   * The caller awaits each call before making the next, so chunks are read in order; once the
   * text part is closed, no further delta is sent.
   */
  accept(chunk: UIMessageChunk): Promise<AnswerTextChunk[]>;
  /** The `text-end` of a text part still open when the stream ended, or nothing. */
  end(): AnswerTextChunk[];
  /** The answer's text as streamed so far. */
  text(): string;
  call(): AnswerCall;
}

/** A UTF-16 high surrogate: the first half of a character outside the Basic Multilingual Plane. */
const HIGH_SURROGATE = /[\uD800-\uDBFF]$/;

/**
 * Turns the answer tool's streamed input into the answer's text. Each `tool-input-delta` of
 * the first answer call is added to the call's input text, which parsePartialJson reads (a
 * string cut inside an escape reads as the string before the escape); when its `markdown`
 * extends what was already sent, the new part goes out as a `text-delta`, and a value that
 * does not extend it is held until one does. A high surrogate at the end is held until the
 * character's second half arrives. The complete input (`tool-input-available`) sends what is
 * left, then `text-end`; an invalid one (`tool-input-error`) ends the text part where it is.
 * A provider that sends the call's input in one piece, with no start, has it sent at once.
 *
 * No I/O: the answerer writes what it returns.
 */
export function createAnswerStream(): AnswerStream {
  let id: string | null = null;
  let input = "";
  let sent = "";
  let open = false;
  let call: AnswerCall = { status: "missing" };

  const deltaTo = (markdown: string): AnswerTextChunk[] => {
    const ready = HIGH_SURROGATE.test(markdown) ? markdown.slice(0, -1) : markdown;
    if (!open || id === null || ready.length <= sent.length || !ready.startsWith(sent)) return [];
    const delta = ready.slice(sent.length);
    sent = ready;
    return [{ type: "text-delta", id, delta }];
  };

  const close = (): AnswerTextChunk[] => {
    if (!open || id === null) return [];
    open = false;
    return [{ type: "text-end", id }];
  };

  const start = (callId: string): AnswerTextChunk[] => {
    id = callId;
    open = true;
    call = { status: "writing" };
    return [{ type: "text-start", id: callId }];
  };

  return {
    async accept(chunk) {
      switch (chunk.type) {
        case "tool-input-start": {
          if (chunk.toolName !== ANSWER_TOOL_NAME || id !== null) return [];
          return start(chunk.toolCallId);
        }
        case "tool-input-delta": {
          if (chunk.toolCallId !== id || call.status !== "writing") return [];
          input += chunk.inputTextDelta;
          const { value } = await parsePartialJson(input);
          const markdown = readAnswerInput(value)?.markdown;
          return markdown === undefined ? [] : deltaTo(markdown);
        }
        case "tool-input-available": {
          if (chunk.toolName !== ANSWER_TOOL_NAME) return [];
          const opening = id === null ? start(chunk.toolCallId) : [];
          if (chunk.toolCallId !== id || call.status !== "writing") return [];
          const answer = readAnswerInput(chunk.input);
          if (answer === null || !answer.markdown.startsWith(sent)) {
            call = { status: "broken" };
            return [...opening, ...close()];
          }
          const rest = answer.markdown.slice(sent.length);
          sent = answer.markdown;
          call = { status: "complete", input: answer };
          return [
            ...opening,
            ...(rest === ""
              ? []
              : [{ type: "text-delta" as const, id: chunk.toolCallId, delta: rest }]),
            ...close(),
          ];
        }
        case "tool-input-error": {
          if (chunk.toolName !== ANSWER_TOOL_NAME) return [];
          if (id === null) {
            id = chunk.toolCallId;
            call = { status: "broken" };
            return [];
          }
          if (chunk.toolCallId !== id || call.status !== "writing") return [];
          call = { status: "broken" };
          return close();
        }
        default:
          return [];
      }
    },
    end: close,
    text: () => sent,
    call: () => call,
  };
}
