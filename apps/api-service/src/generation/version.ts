import type { LlmProvider } from "../config.js";

/**
 * The version of everything in this codebase that shapes what a Generation
 * writes: the prompts, the page agent's refusal rules and what its tools
 * answer, the inventory's ignore list and high-signal picks, and the outline
 * normalisation. Bump it (date + counter) in the same commit as any such
 * change. Every revision generated afterwards gets a new Generator Version, so
 * the next Refresh of each repository regenerates its wiki instead of serving
 * one written by the old code.
 */
export const GENERATOR_CODE_VERSION = "2026-11-27.1";

/**
 * The Generator Version stored on a Wiki Revision: the code version plus the provider
 * and the model that write it. It is part of the revision identity, so a model change
 * misses the revision cache for exactly the revisions it affects: the Platform model
 * for public repositories, each Organization's own model for its private ones. A model
 * served by Bedrock never satisfies an OpenRouter run's cache, nor the reverse.
 */
export function generatorVersionFor(provider: LlmProvider, modelId: string): string {
  if (modelId.trim() === "") {
    throw new Error("A Generator Version needs a model id.");
  }
  return `${GENERATOR_CODE_VERSION}+${provider}:${modelId}`;
}
