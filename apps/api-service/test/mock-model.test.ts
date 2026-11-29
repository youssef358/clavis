import { describe, expect, it } from "vitest";
import { generateText, isStepCount, Output, tool } from "ai";
import { z } from "zod";
import { toTokenUsage } from "../src/llm/usage.js";
import { failingModel, routedModel, scriptedModel, type MockCall } from "./helpers/mock-model.js";

/** A tool the mock asks for; it echoes its input so the loop has a real tool result. */
const echo = tool({
  description: "Echo the given text back.",
  inputSchema: z.object({ text: z.string() }),
  execute: ({ text }) => Promise.resolve(`echo: ${text}`),
});

describe("scriptedModel", () => {
  it("answers its calls with the scripted steps, in order", async () => {
    const model = scriptedModel([
      { toolCalls: [{ toolName: "echo", input: { text: "hi" } }] },
      { text: "done" },
    ]);

    const result = await generateText({
      model,
      instructions: "Use the echo tool once, then answer.",
      prompt: "Go.",
      tools: { echo },
      stopWhen: isStepCount(5),
      maxRetries: 0,
    });

    expect(result.text).toBe("done");
    expect(result.steps).toHaveLength(2);
    expect(result.steps[0]?.toolResults[0]?.output).toBe("echo: hi");
    expect(model.doGenerateCalls).toHaveLength(2);
    // stepResult's default usage is 10 in / 5 out per step; result.usage sums the steps.
    expect(toTokenUsage(result.usage)).toMatchObject({
      inputTokens: 20,
      outputTokens: 10,
      totalTokens: 30,
    });
  });

  it("fails loudly when called more often than scripted", async () => {
    const model = scriptedModel([]);
    await expect(generateText({ model, prompt: "x", maxRetries: 0 })).rejects.toThrow(
      /no scripted step/,
    );
  });
});

describe("routedModel", () => {
  it("exposes the system text, user text, tool results and JSON mode of each call", async () => {
    const calls: MockCall[] = [];
    const model = routedModel((call) => {
      calls.push(call);
      return call.toolResults === 0
        ? { toolCalls: [{ toolName: "echo", input: { text: "a" } }] }
        : { text: '{"answer":"42"}' };
    });

    const result = await generateText({
      model,
      instructions: "TASK: outline\nAnswer in JSON.",
      prompt: "What is the answer?",
      tools: { echo },
      stopWhen: isStepCount(5),
      output: Output.object({ schema: z.object({ answer: z.string() }) }),
      maxRetries: 0,
    });

    expect(result.output).toEqual({ answer: "42" });
    expect(calls).toEqual([
      {
        system: "TASK: outline\nAnswer in JSON.",
        user: "What is the answer?",
        toolResults: 0,
        wantsJson: true,
      },
      {
        system: "TASK: outline\nAnswer in JSON.",
        user: "What is the answer?",
        toolResults: 1,
        wantsJson: true,
      },
    ]);
  });

  it("reports wantsJson false for a plain text call", async () => {
    let seen: MockCall | undefined;
    const model = routedModel((call) => {
      seen = call;
      return { text: "plain" };
    });
    await generateText({ model, prompt: "x", maxRetries: 0 });
    expect(seen).toMatchObject({ system: "", user: "x", toolResults: 0, wantsJson: false });
  });
});

describe("failingModel", () => {
  it("rejects every call with the given error", async () => {
    const boom = new Error("boom");
    await expect(
      generateText({ model: failingModel(boom), prompt: "x", maxRetries: 0 }),
    ).rejects.toBe(boom);
  });
});
