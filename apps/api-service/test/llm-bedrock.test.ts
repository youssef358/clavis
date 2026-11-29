import { APICallError, generateText, hasToolCall, isStepCount, tool, type ToolSet } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createBedrockModelFactory } from "../src/llm/bedrock.js";
import { classifyLlmError } from "../src/llm/errors.js";
import { writesToolCallAsText } from "../src/markdown/tool-call-text.js";
import { createAnswerTool } from "../src/qa/answer-tool.js";

const REGION = "eu-north-1";
const MODEL = "zai.glm-4.7-flash";
const KEY = "bedrock-test-key";
const README = "acme-lib parses CSV files into typed rows.";

interface CapturedRequest {
  url: string;
  authorization: string | null;
  body: Record<string, unknown>;
}

/**
 * Answers as Bedrock's Converse API does (`POST …/model/<id>/converse`), one answer per
 * call in order, and records each request.
 */
function converseFetch(answers: Array<{ status?: number; body: unknown }>): {
  fetch: typeof globalThis.fetch;
  requests: CapturedRequest[];
} {
  const requests: CapturedRequest[] = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body = typeof init?.body === "string" ? init.body : "{}";
    requests.push({
      url,
      authorization: new Headers(init?.headers).get("authorization"),
      body: JSON.parse(body) as Record<string, unknown>,
    });
    const answer = answers[requests.length - 1];
    if (answer === undefined) {
      return Promise.reject(new Error(`unexpected call ${requests.length}`));
    }
    return Promise.resolve(
      new Response(JSON.stringify(answer.body), {
        status: answer.status ?? 200,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  return { fetch, requests };
}

/** A Converse answer that calls read_file on README.md. */
const READ_README = {
  output: {
    message: {
      role: "assistant",
      content: [
        { toolUse: { toolUseId: "call-1", name: "read_file", input: { path: "README.md" } } },
      ],
    },
  },
  stopReason: "tool_use",
  usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
};

function textAnswer(text: string) {
  return {
    output: { message: { role: "assistant", content: [{ text }] } },
    stopReason: "end_turn",
    usage: { inputTokens: 20, outputTokens: 8, totalTokens: 28 },
  };
}

const tools: ToolSet = {
  read_file: tool({
    description: "Read a file of the repository",
    inputSchema: z.object({ path: z.string() }),
    execute: () => Promise.resolve(README),
  }),
};

/** Every `text` string anywhere in a request body: what the model reads. */
function textsOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(textsOf);
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([key, inner]) =>
      key === "text" && typeof inner === "string" ? [inner] : textsOf(inner),
    );
  }
  return [];
}

/** The page agent's shape: tools on for two steps, then a last step with tools off. */
async function pageLikeLoop() {
  const { fetch, requests } = converseFetch([
    { body: READ_README },
    { body: READ_README },
    { body: textAnswer("# Core\n\nacme-lib parses CSV files.") },
  ]);
  const model = createBedrockModelFactory({ region: REGION, fetch })(MODEL, KEY);
  const result = await generateText({
    model,
    prompt: "Read README.md, then write the page.",
    tools,
    stopWhen: isStepCount(3),
    maxRetries: 0,
    prepareStep: ({ stepNumber }) => (stepNumber < 2 ? undefined : { toolChoice: "none" }),
  });
  return { result, requests };
}

describe("createBedrockModelFactory", () => {
  it("calls Converse in the key's Region with the key as a Bearer token", async () => {
    const { fetch, requests } = converseFetch([{ body: textAnswer("ok") }]);
    const model = createBedrockModelFactory({ region: REGION, fetch })(MODEL, KEY);

    const result = await generateText({ model, prompt: "hi", maxRetries: 0 });

    expect(result.text).toBe("ok");
    expect(requests.map((request) => request.url)).toEqual([
      `https://bedrock-runtime.${REGION}.amazonaws.com/model/${MODEL}/converse`,
    ]);
    expect(requests[0]!.authorization).toBe(`Bearer ${KEY}`);
  });

  it("keeps the tool history as Bedrock's own blocks while tools are on", async () => {
    const { requests } = await pageLikeLoop();

    const second = JSON.stringify(requests[1]!.body);
    expect(second).toContain("toolSpec");
    expect(second).toContain("toolUse");
    expect(second).toContain("toolResult");
  });

  it("sends the tool history as text, and no tools, on a step that switches tools off", async () => {
    // Without this, @ai-sdk/amazon-bedrock deletes the tool calls and results from such a
    // call (Bedrock refuses them without tool definitions): the page would be written
    // from nothing the agent read.
    const { result, requests } = await pageLikeLoop();

    expect(result.text).toContain("acme-lib");
    const last = requests[2]!.body;
    const raw = JSON.stringify(last);
    expect(raw).not.toContain("toolSpec");
    expect(raw).not.toContain("toolUse");
    expect(raw).not.toContain("toolResult");
    const read = textsOf(last.messages).join("\n");
    expect(read).toContain('[called read_file with {"path":"README.md"}]');
    expect(read).toContain(`[result of read_file]\n${README}`);
  });

  it("writes that history in a form the tool-call guard refuses when a model repeats it", async () => {
    // A model that reads this text can go on in the same form instead of answering: the guard
    // both agents apply must recognise every line the middleware writes, so the two cannot drift.
    const { requests } = await pageLikeLoop();

    const rendered = textsOf(requests[2]!.body.messages).filter(
      (text) => text.startsWith("[called ") || text.startsWith("[result of "),
    );
    expect(rendered).toHaveLength(4);
    for (const text of rendered) {
      expect(writesToolCallAsText(text, [])).toBe(true);
    }
  });

  it("passes the answer agent's calls through unchanged: a tool call forced on every step", async () => {
    // Chat never switches tools off: every step must call a tool, the last one the answer tool.
    const answerUse = {
      output: {
        message: {
          role: "assistant",
          content: [
            {
              toolUse: {
                toolUseId: "call-2",
                name: "answer",
                input: { markdown: "It parses CSV.", files: [], wikiPages: [] },
              },
            },
          ],
        },
      },
      stopReason: "tool_use",
      usage: { inputTokens: 30, outputTokens: 9, totalTokens: 39 },
    };
    const { fetch, requests } = converseFetch([{ body: READ_README }, { body: answerUse }]);
    const model = createBedrockModelFactory({ region: REGION, fetch })(MODEL, KEY);

    const result = await generateText({
      model,
      prompt: "What does acme-lib do?",
      tools: { ...tools, answer: createAnswerTool() },
      toolChoice: "required",
      stopWhen: [hasToolCall("answer"), isStepCount(2)],
      maxRetries: 0,
      prepareStep: ({ stepNumber }) =>
        stepNumber < 1 ? undefined : { toolChoice: { type: "tool", toolName: "answer" } },
    });

    expect(result.steps.map((step) => step.toolCalls.map((call) => call.toolName))).toEqual([
      ["read_file"],
      ["answer"],
    ]);
    const [first, last] = requests.map((request) => request.body);
    expect(first?.toolConfig).toMatchObject({ toolChoice: { any: {} } });
    expect(last?.toolConfig).toMatchObject({ toolChoice: { tool: { name: "answer" } } });
    // A forced step sends every tool, the reading tool and the answer tool.
    expect(
      (first?.toolConfig as { tools: Array<{ toolSpec: { name: string } }> }).tools
        .map((tool) => tool.toolSpec.name)
        .sort(),
    ).toEqual(["answer", "read_file"]);
    // Bedrock sends the named tool alone, and keeps the tool history as its own blocks.
    expect(
      (last?.toolConfig as { tools: Array<{ toolSpec: { name: string } }> }).tools.map(
        (tool) => tool.toolSpec.name,
      ),
    ).toEqual(["answer"]);
    const raw = JSON.stringify(last);
    expect(raw).toContain("toolUse");
    expect(raw).toContain("toolResult");
    expect(textsOf(last?.messages).join("\n")).not.toContain("[called ");
  });

  it("refuses an empty key or model id: the provider would fall back to the environment's AWS credentials", () => {
    const factory = createBedrockModelFactory({ region: REGION });
    expect(() => factory(MODEL, " ")).toThrow(/API key/);
    expect(() => factory(" ", KEY)).toThrow(/model id/);
  });

  // Converse's documented error statuses, through the real adapter into the classifier, with no
  // error type header: only Clavis's key runs on Bedrock, so no Organization can fix any of them.
  it.each([
    [401, "Invalid API key", { kind: "platform", code: "bedrock_key_refused" }],
    [
      403,
      "You don't have access to the model with the specified model ID.",
      { kind: "platform", code: "bedrock_model_unavailable" },
    ],
    [429, "Too many requests, please wait before trying again.", { kind: "retryable" }],
    [503, "Bedrock is unable to process your request.", { kind: "retryable" }],
    [
      400,
      "The provided model identifier is invalid.",
      { kind: "platform", code: "bedrock_model_unavailable" },
    ],
    [400, "Input is too long for requested model.", { kind: "fatal" }],
  ])("classifies Bedrock's HTTP %i as the pipeline expects", async (status, message, expected) => {
    const { fetch } = converseFetch([{ status, body: { message } }]);
    const model = createBedrockModelFactory({ region: REGION, fetch })(MODEL, KEY);

    const error = await generateText({ model, prompt: "hi", maxRetries: 0 }).then(
      () => null,
      (thrown: unknown) => thrown,
    );

    expect(APICallError.isInstance(error)).toBe(true);
    expect(classifyLlmError(error)).toMatchObject(expected);
  });
});
