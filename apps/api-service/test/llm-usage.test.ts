import { describe, expect, it } from "vitest";
import type { LanguageModelUsage } from "ai";
import { addUsage, toTokenUsage, ZERO_USAGE } from "../src/llm/usage.js";

describe("toTokenUsage", () => {
  it("maps every field of the AI SDK's usage", () => {
    const usage: LanguageModelUsage = {
      inputTokens: 1200,
      inputTokenDetails: { noCacheTokens: 200, cacheReadTokens: 1000, cacheWriteTokens: 0 },
      outputTokens: 300,
      outputTokenDetails: { textTokens: 250, reasoningTokens: 50 },
      totalTokens: 1500,
    };
    expect(toTokenUsage(usage)).toEqual({
      inputTokens: 1200,
      outputTokens: 300,
      totalTokens: 1500,
      cacheReadTokens: 1000,
      reasoningTokens: 50,
    });
  });

  it("counts every field a provider did not report as 0", () => {
    const usage: LanguageModelUsage = {
      inputTokens: undefined,
      inputTokenDetails: {
        noCacheTokens: undefined,
        cacheReadTokens: undefined,
        cacheWriteTokens: undefined,
      },
      outputTokens: undefined,
      outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
      totalTokens: undefined,
    };
    expect(toTokenUsage(usage)).toEqual(ZERO_USAGE);
  });

  it("tolerates missing detail objects and NaN counts", () => {
    // Off-type on purpose: the SDK reads the details with `?.` itself, and NaN would
    // not survive the jsonb increment.
    const usage = {
      inputTokens: 7,
      outputTokens: Number.NaN,
      totalTokens: 7,
    } as unknown as LanguageModelUsage;
    expect(toTokenUsage(usage)).toEqual({ ...ZERO_USAGE, inputTokens: 7, totalTokens: 7 });
  });
});

describe("addUsage", () => {
  it("sums field by field", () => {
    const a = {
      inputTokens: 1,
      outputTokens: 2,
      totalTokens: 3,
      cacheReadTokens: 4,
      reasoningTokens: 5,
    };
    const b = {
      inputTokens: 10,
      outputTokens: 20,
      totalTokens: 30,
      cacheReadTokens: 40,
      reasoningTokens: 50,
    };
    expect(addUsage(a, b)).toEqual({
      inputTokens: 11,
      outputTokens: 22,
      totalTokens: 33,
      cacheReadTokens: 44,
      reasoningTokens: 55,
    });
    expect(addUsage(ZERO_USAGE, a)).toEqual(a);
  });
});
