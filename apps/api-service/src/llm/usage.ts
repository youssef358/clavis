import type { LanguageModelUsage } from "ai";

/**
 * Token usage as Clavis records it on a Wiki Revision (`wiki_revisions.token_usage`).
 *
 * Flat and fully numeric on purpose: the AI SDK's usage leaves any field a provider
 * did not report `undefined`, and nests the cache and reasoning counts. Summing that
 * shape across pages, or incrementing it atomically in jsonb, would need a null check
 * at every step, so it is converted once, here.
 */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens: number;
  reasoningTokens: number;
}

export const ZERO_USAGE: TokenUsage = Object.freeze({
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  cacheReadTokens: 0,
  reasoningTokens: 0,
});

/** A count the provider did not report (or reported as NaN) counts as 0. */
function count(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) ? value : 0;
}

/**
 * Converts the AI SDK's usage — in v7 `result.usage` is already the total over every
 * step of a tool loop — into a TokenUsage.
 */
export function toTokenUsage(usage: LanguageModelUsage): TokenUsage {
  return {
    inputTokens: count(usage.inputTokens),
    outputTokens: count(usage.outputTokens),
    totalTokens: count(usage.totalTokens),
    // The SDK itself reads the detail objects with `?.` (addLanguageModelUsage):
    // a provider may omit them entirely despite the declared type.
    cacheReadTokens: count(usage.inputTokenDetails?.cacheReadTokens),
    reasoningTokens: count(usage.outputTokenDetails?.reasoningTokens),
  };
}

export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
  };
}
