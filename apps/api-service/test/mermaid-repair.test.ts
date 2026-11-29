import { AISDKError, APICallError, RetryError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createLlmMermaidRepairer,
  extractDiagram,
  type MermaidRepair,
  repairMermaid,
} from "../src/generation/mermaid/repair.js";
import {
  createMermaidValidator,
  type MermaidValidator,
} from "../src/generation/mermaid/validator.js";
import type { TokenUsage } from "../src/llm/usage.js";
import {
  failingModel,
  routedModel,
  scriptedModel,
  stepResult,
  type MockCall,
} from "./helpers/mock-model.js";

const VALID = "flowchart TD\n  A[Start] --> B";
const BROKEN = "flowchart TD\n  A[oops --> B";
const STILL_BROKEN = "flowchart TD\n  A[still oops --> B";
const FIXED = "flowchart TD\n  A[oops] --> B";
const OTHER_BROKEN = "flowchart TD\n  C[also oops --> D";

const fence = (source: string) => "```mermaid\n" + source + "\n```";

describe("repairMermaid", () => {
  // One real validator for the whole file: starting jsdom + mermaid in a worker costs ~2 s.
  let validator: MermaidValidator;

  beforeAll(async () => {
    validator = await createMermaidValidator();
  }, 120_000);

  afterAll(async () => {
    await validator.close();
  });

  it("leaves valid diagrams untouched and never asks for a repair", async () => {
    const markdown = `# Page\n\n${fence(VALID)}\n\nText.\n\n${fence("sequenceDiagram\n  A->>B: hi")}\n`;
    const repair = vi.fn<MermaidRepair>();

    const result = await repairMermaid(markdown, { validator, repair });

    expect(result).toEqual({ markdown, repaired: 0, dropped: 0 });
    expect(repair).not.toHaveBeenCalled();
  });

  it("replaces a diagram that the first repair round fixes", async () => {
    const markdown = `# Page\n\nBefore.\n\n${fence(BROKEN)}\n\nAfter.\n`;
    const repair = vi.fn<MermaidRepair>(() => Promise.resolve(FIXED));

    const result = await repairMermaid(markdown, { validator, repair });

    expect(result).toEqual({
      markdown: `# Page\n\nBefore.\n\n${fence(FIXED)}\n\nAfter.\n`,
      repaired: 1,
      dropped: 0,
    });
    expect(repair).toHaveBeenCalledTimes(1);
    expect(repair.mock.calls[0]?.[0]).toBe(BROKEN);
    expect(repair.mock.calls[0]?.[1]).toMatch(/^Parse error on line \d+/);
  });

  it("feeds the second round the first attempt and its own parser error", async () => {
    const repair = vi
      .fn<MermaidRepair>(() => Promise.resolve(FIXED))
      .mockResolvedValueOnce(STILL_BROKEN);

    const result = await repairMermaid(fence(BROKEN), { validator, repair });

    expect(result).toEqual({ markdown: fence(FIXED), repaired: 1, dropped: 0 });
    expect(repair).toHaveBeenCalledTimes(2);
    expect(repair.mock.calls[1]?.[0]).toBe(STILL_BROKEN);
    expect(repair.mock.calls[1]?.[1]).toMatch(/^Parse error on line \d+/);
  });

  it("drops a diagram still broken after two rounds and keeps the rest of the page", async () => {
    const markdown = `# Page\n\nBefore.\n\n${fence(BROKEN)}\n\nAfter.\n\n${fence(VALID)}\n`;
    const repair = vi.fn<MermaidRepair>(() => Promise.resolve(STILL_BROKEN));

    const result = await repairMermaid(markdown, { validator, repair });

    expect(result).toEqual({
      markdown: `# Page\n\nBefore.\n\nAfter.\n\n${fence(VALID)}\n`,
      repaired: 0,
      dropped: 1,
    });
    expect(repair).toHaveBeenCalledTimes(2);
  });

  it("drops a diagram whose repair parses as a type the pages may not use", async () => {
    const repair = () => Promise.resolve('pie title Pets\n  "Dogs" : 386');

    const result = await repairMermaid(`Text.\n\n${fence(BROKEN)}\n`, { validator, repair });

    expect(result).toEqual({ markdown: "Text.\n\n", repaired: 0, dropped: 1 });
  });

  it("keeps a repaired diagram inside its list item, wherever the fence opens", async () => {
    const indented = (diagram: string) => diagram.split("\n").map((line) => `  ${line}`);
    const page = (diagram: string) =>
      [
        "- Step",
        "",
        "  ```mermaid",
        ...indented(diagram),
        "  ```",
        "- ```mermaid",
        ...indented(diagram),
        "  ```",
        "",
      ].join("\n");

    const result = await repairMermaid(page(BROKEN), {
      validator,
      repair: () => Promise.resolve(FIXED),
    });

    expect(result).toEqual({ markdown: page(FIXED), repaired: 2, dropped: 0 });
  });

  it("repairs and drops diagrams inside a blockquote, keeping the quote intact", async () => {
    const quoted = (diagram: string) => diagram.split("\n").map((line) => `> ${line}`);
    const markdown = [
      "> Note",
      ">",
      "> ```mermaid",
      ...quoted(BROKEN),
      "> ```",
      ">",
      "> Between.",
      ">",
      "> ```mermaid",
      ...quoted(OTHER_BROKEN),
      "> ```",
      ">",
      "> End.",
      "",
    ].join("\n");
    const repair = vi.fn<MermaidRepair>((source) =>
      Promise.resolve(source === BROKEN ? FIXED : STILL_BROKEN),
    );

    const result = await repairMermaid(markdown, { validator, repair });

    expect(result).toEqual({
      markdown: [
        "> Note",
        ">",
        "> ```mermaid",
        ...quoted(FIXED),
        "> ```",
        ">",
        "> Between.",
        ">",
        "> End.",
        "",
      ].join("\n"),
      repaired: 1,
      dropped: 1,
    });
  });

  it("propagates a failed repair call instead of dropping the diagram", async () => {
    const outage = new Error("model unavailable");

    await expect(
      repairMermaid(fence(BROKEN), { validator, repair: () => Promise.reject(outage) }),
    ).rejects.toBe(outage);
  });
});

describe("createLlmMermaidRepairer", () => {
  it("sends the repair-mermaid task with the parser error and the diagram", async () => {
    const calls: MockCall[] = [];
    const model = routedModel((call) => {
      calls.push(call);
      return { text: fence(FIXED) };
    });

    const repaired = await createLlmMermaidRepairer(model)(BROKEN, "Parse error on line 2: ...");

    expect(repaired).toBe(FIXED);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.system).toMatch(/^TASK: repair-mermaid\n/);
    expect(calls[0]?.user).toContain("Parse error on line 2: ...");
    expect(calls[0]?.user).toContain(fence(BROKEN));
    expect(calls[0]?.wantsJson).toBe(false);
  });

  it("extracts the diagram from a mermaid fence, any fence, or the bare reply", async () => {
    const model = scriptedModel([
      { text: `Here is the fix:\n\n${fence(FIXED)}\n\nIt quotes the label.` },
      { text: "```\n" + FIXED + "\n```" },
      { text: `\n${FIXED}\n\n` },
    ]);
    const repair = createLlmMermaidRepairer(model);

    await expect(repair(BROKEN, "error")).resolves.toBe(FIXED);
    await expect(repair(BROKEN, "error")).resolves.toBe(FIXED);
    await expect(repair(BROKEN, "error")).resolves.toBe(FIXED);
  });

  it("reports each call's token usage", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: stepResult({ text: fence(FIXED) }, { input: 11, output: 7 }),
    });
    const usages: TokenUsage[] = [];

    await createLlmMermaidRepairer(model, undefined, (usage) => usages.push(usage))(BROKEN, "e");

    expect(usages).toHaveLength(1);
    expect(usages[0]).toMatchObject({ inputTokens: 11, outputTokens: 7 });
  });

  it.each([
    // OpenRouter's upstream that broke off mid-answer: a 200 with finish_reason "error".
    ["other", "error"],
    ["length", "length"],
  ] as const)(
    "refuses a reply that ended with finish reason %s, for Temporal to retry",
    async (unified, rawReason) => {
      // The cut-off reply still holds a diagram that parses: only the finish reason tells.
      const model = new MockLanguageModelV4({
        doGenerate: {
          ...stepResult({ text: fence(FIXED) }, { input: 11, output: 7 }),
          finishReason: { unified, raw: rawReason },
        },
      });
      const usages: TokenUsage[] = [];
      const repair = createLlmMermaidRepairer(model, undefined, (usage) => usages.push(usage));

      const error: unknown = await repair(BROKEN, "e").catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toContain(`finish reason "${unified}" (raw "${rawReason}")`);
      // Not the AI SDK's own error, so toActivityFailure rethrows it unchanged.
      expect(AISDKError.isInstance(error)).toBe(false);
      // The call's tokens were spent all the same.
      expect(usages).toEqual([expect.objectContaining({ inputTokens: 11, outputTokens: 7 })]);
      expect(model.doGenerateCalls).toHaveLength(1);
    },
  );

  it("makes exactly one model call, leaving retries to Temporal", async () => {
    const overloaded = new APICallError({
      message: "Provider returned error",
      url: "https://openrouter.ai/api/v1/chat/completions",
      requestBodyValues: {},
      statusCode: 503,
      isRetryable: true,
    });
    const model = failingModel(overloaded);

    const outcome = createLlmMermaidRepairer(model)(BROKEN, "e");

    await expect(outcome).rejects.toBe(overloaded);
    await expect(outcome).rejects.not.toBeInstanceOf(RetryError);
    expect(model.doGenerateCalls).toHaveLength(1);
  });

  it("hands the activity's abort signal to the model call", async () => {
    const controller = new AbortController();
    const model = scriptedModel([{ text: fence(FIXED) }]);

    await createLlmMermaidRepairer(model, controller.signal)(BROKEN, "e");

    expect(model.doGenerateCalls[0]?.abortSignal).toBe(controller.signal);
  });
});

describe("extractDiagram", () => {
  it("prefers a mermaid fence over an earlier fence of another language", () => {
    expect(extractDiagram("```text\nnote\n```\n\n" + fence(FIXED))).toBe(FIXED);
  });
});
