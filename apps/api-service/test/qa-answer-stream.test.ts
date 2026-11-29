import type { UIMessageChunk } from "ai";
import { describe, expect, it } from "vitest";
import { createAnswerStream, type AnswerTextChunk } from "../src/qa/answer-stream.js";

/** Feeds `chunks` to a new answer stream; returns what it sent and the stream itself. */
async function feed(chunks: UIMessageChunk[]) {
  const stream = createAnswerStream();
  const sent: AnswerTextChunk[] = [];
  for (const chunk of chunks) sent.push(...(await stream.accept(chunk)));
  return { stream, sent };
}

/** The answer call `id` as toUIMessageStream reports it: its start, then each input delta. */
function answerInput(id: string, deltas: string[]): UIMessageChunk[] {
  return [
    { type: "tool-input-start", toolCallId: id, toolName: "answer" },
    ...deltas.map((inputTextDelta): UIMessageChunk => ({
      type: "tool-input-delta",
      toolCallId: id,
      inputTextDelta,
    })),
  ];
}

function available(id: string, input: unknown): UIMessageChunk {
  return { type: "tool-input-available", toolCallId: id, toolName: "answer", input };
}

/** The deltas sent, in order. */
function deltas(sent: AnswerTextChunk[]): string[] {
  return sent.flatMap((chunk) => (chunk.type === "text-delta" ? [chunk.delta] : []));
}

describe("the answer's markdown stream", () => {
  it("streams the answer call's markdown as one text part, and nothing else", async () => {
    const { stream, sent } = await feed([
      { type: "start-step" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "Let me look at the tests." },
      { type: "text-end", id: "t1" },
      { type: "tool-input-start", toolCallId: "r1", toolName: "read_file" },
      { type: "tool-input-delta", toolCallId: "r1", inputTextDelta: '{"markdown":"no"}' },
      { type: "tool-input-available", toolCallId: "r1", toolName: "read_file", input: {} },
      { type: "tool-output-available", toolCallId: "r1", output: "1\tconst x = 1;" },
      { type: "finish-step" },
      ...answerInput("a1", ['{"markdown":"It ret', "urns `42`.", '","files":[],"wikiPages":[]}']),
      available("a1", { markdown: "It returns `42`.", files: [], wikiPages: [] }),
    ]);

    expect(sent).toEqual([
      { type: "text-start", id: "a1" },
      { type: "text-delta", id: "a1", delta: "It ret" },
      { type: "text-delta", id: "a1", delta: "urns `42`." },
      { type: "text-end", id: "a1" },
    ]);
    expect(stream.text()).toBe("It returns `42`.");
    expect(stream.call()).toEqual({
      status: "complete",
      input: { markdown: "It returns `42`.", files: [], wikiPages: [] },
    });
    expect(stream.end()).toEqual([]);
  });

  it("holds an escape cut between deltas until it is whole", async () => {
    const { sent } = await feed(
      answerInput("a1", ['{"markdown":"line one\\', "nline two\\u00", 'e9t\\"s"}']),
    );
    expect(deltas(sent)).toEqual(["line one", "\nline two", 'ét"s']);
  });

  it("holds the first half of a character outside the BMP until its second half arrives", async () => {
    // As a JSON escape pair, and as the raw character cut between its two UTF-16 units.
    const escaped = await feed(answerInput("a1", ['{"markdown":"ok \\ud83d', '\\ude00 done"}']));
    expect(deltas(escaped.sent)).toEqual(["ok ", "😀 done"]);
    const raw = await feed(answerInput("a1", ['{"markdown":"ok \ud83d', '\ude00 done"}']));
    expect(deltas(raw.sent)).toEqual(["ok ", "😀 done"]);
  });

  it("holds a value that does not extend what was sent until one does", async () => {
    // A second "markdown" key: the partial value starts over, behind what was sent.
    const { stream, sent } = await feed([
      ...answerInput("a1", ['{"markdown":"Hello",', '"markdown":"He', 'llo world"}']),
      available("a1", { markdown: "Hello world" }),
    ]);
    expect(deltas(sent)).toEqual(["Hello", " world"]);
    expect(stream.call()).toMatchObject({ status: "complete" });
  });

  it("sends what the complete input adds, and reads files and wiki pages leniently", async () => {
    const { stream, sent } = await feed([
      ...answerInput("a1", ['{"markdown":"Abc']),
      available("a1", { markdown: "Abcdef", files: "src/a.ts", wikiPages: [{ slug: 1 }] }),
    ]);
    expect(deltas(sent)).toEqual(["Abc", "def"]);
    expect(sent.at(-1)).toEqual({ type: "text-end", id: "a1" });
    expect(stream.call()).toEqual({
      status: "complete",
      input: { markdown: "Abcdef", files: [], wikiPages: [{ slug: 1 }] },
    });
  });

  it("is broken when the complete input does not continue what was streamed", async () => {
    const { stream, sent } = await feed([
      ...answerInput("a1", ['{"markdown":"First draft']),
      available("a1", { markdown: "Second draft" }),
    ]);
    expect(deltas(sent)).toEqual(["First draft"]);
    expect(sent.at(-1)).toEqual({ type: "text-end", id: "a1" });
    expect(stream.text()).toBe("First draft");
    expect(stream.call()).toEqual({ status: "broken" });
  });

  it("is broken when the input is invalid: no markdown, or not JSON", async () => {
    const { stream, sent } = await feed([
      ...answerInput("a1", ['{"markdown":"Half', '", "files": [}']),
      {
        type: "tool-input-error",
        toolCallId: "a1",
        toolName: "answer",
        input: '{"markdown":"Half", "files": [}',
        errorText: "Invalid input",
      },
    ]);
    expect(deltas(sent)).toEqual(["Half"]);
    expect(sent.at(-1)).toEqual({ type: "text-end", id: "a1" });
    expect(stream.call()).toEqual({ status: "broken" });

    const without = await feed([
      ...answerInput("a1", ['{"files":[]}']),
      {
        type: "tool-input-error",
        toolCallId: "a1",
        toolName: "answer",
        input: { files: [] },
        errorText: "Invalid input",
      },
    ]);
    expect(without.sent).toEqual([
      { type: "text-start", id: "a1" },
      { type: "text-end", id: "a1" },
    ]);
    expect(without.stream.call()).toEqual({ status: "broken" });
  });

  it("sends an input that arrives in one piece, with no start, at once", async () => {
    const { stream, sent } = await feed([available("a1", { markdown: "All at once." })]);
    expect(sent).toEqual([
      { type: "text-start", id: "a1" },
      { type: "text-delta", id: "a1", delta: "All at once." },
      { type: "text-end", id: "a1" },
    ]);
    expect(stream.call()).toMatchObject({ status: "complete" });
  });

  it("takes the first answer call only: a second never adds to what was read", async () => {
    const { stream, sent } = await feed([
      ...answerInput("a1", ['{"markdown":"One."}']),
      available("a1", { markdown: "One." }),
      ...answerInput("a2", ['{"markdown":"Two."}']),
      available("a2", { markdown: "Two." }),
    ]);
    expect(deltas(sent)).toEqual(["One."]);
    expect(stream.text()).toBe("One.");
    expect(stream.call()).toEqual({
      status: "complete",
      input: { markdown: "One.", files: [], wikiPages: [] },
    });
  });

  it("is still writing when the stream ends inside the answer, and closes its text part", async () => {
    const { stream, sent } = await feed(answerInput("a1", ['{"markdown":"Partial ans']));
    expect(deltas(sent)).toEqual(["Partial ans"]);
    expect(stream.call()).toEqual({ status: "writing" });
    expect(stream.end()).toEqual([{ type: "text-end", id: "a1" }]);
    expect(stream.end()).toEqual([]);
  });

  it("is missing when the model never called the answer tool", async () => {
    const { stream, sent } = await feed([
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "Plain text." },
      { type: "text-end", id: "t1" },
    ]);
    expect(sent).toEqual([]);
    expect(stream.text()).toBe("");
    expect(stream.call()).toEqual({ status: "missing" });
    expect(stream.end()).toEqual([]);
  });

  it("is broken when the answer call's input is invalid and no start was seen", async () => {
    const { stream, sent } = await feed([
      {
        type: "tool-input-error",
        toolCallId: "a1",
        toolName: "answer",
        input: "{",
        errorText: "Invalid input",
      },
    ]);
    expect(sent).toEqual([]);
    expect(stream.text()).toBe("");
    expect(stream.call()).toEqual({ status: "broken" });
    expect(stream.end()).toEqual([]);
  });

  it("ignores another tool's input chunks while the answer call is writing", async () => {
    const { stream, sent } = await feed([
      ...answerInput("a1", ['{"markdown":"Be']),
      { type: "tool-input-start", toolCallId: "r1", toolName: "read_file" },
      { type: "tool-input-delta", toolCallId: "r1", inputTextDelta: '{"markdown":"other"}' },
      { type: "tool-input-available", toolCallId: "r1", toolName: "read_file", input: {} },
      { type: "tool-input-delta", toolCallId: "a1", inputTextDelta: 'fore"}' },
      available("a1", { markdown: "Before" }),
    ]);
    expect(deltas(sent)).toEqual(["Be", "fore"]);
    expect(stream.text()).toBe("Before");
    expect(stream.call()).toMatchObject({ status: "complete" });
  });

  it("sends nothing once the text part is closed", async () => {
    const { stream } = await feed(answerInput("a1", ['{"markdown":"Cut']));
    expect(stream.end()).toEqual([{ type: "text-end", id: "a1" }]);
    const late = await stream.accept({
      type: "tool-input-delta",
      toolCallId: "a1",
      inputTextDelta: ' short"}',
    });
    expect(late).toEqual([]);
    expect(stream.text()).toBe("Cut");
  });
});
