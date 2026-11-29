import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import type { LanguageModel } from "ai";
import type { LlmProvider } from "../config.js";

/**
 * Which model a generation uses and whose key pays for it. Nothing in a ModelRef is
 * secret: it travels through Temporal workflow history, and the key itself is
 * resolved inside the activity that calls the model. Public repositories use the
 * Platform Key, and so do the private ones of an Organization with no LLM
 * Configuration; an Organization that saved one pays for its private repositories
 * with its own key.
 *
 * `provider` says which provider serves the call. The Platform Key's comes from
 * PLATFORM_LLM_PROVIDER (OpenRouter or Bedrock) and is pinned at preflight;
 * an Organization's LLM Configuration is always OpenRouter.
 */
export type ModelRef =
  | { provider: LlmProvider; modelId: string; keySource: "platform" }
  | { provider: "openrouter"; modelId: string; keySource: "org"; orgId: string };

/**
 * Whose key pays for a model call: Clavis's, the Platform Key ("platform"), or the
 * Organization's own LLM Configuration ("org"). Revisions and answers record it.
 */
export type KeySource = ModelRef["keySource"];

/**
 * Builds a language model for one model id and one API key. Activities receive a
 * factory rather than a model so tests can hand them a mock (a model instance cannot
 * cross a workflow boundary).
 */
export type ModelFactory = (modelId: string, apiKey: string) => LanguageModel;

/**
 * The production ModelFactory: every model, Platform Key or BYOK, goes through OpenRouter.
 *
 * - `provider.require_parameters: true` makes OpenRouter route only to upstreams that
 *   honour every parameter sent — tools and `response_format` — instead of silently
 *   dropping them on a cheaper endpoint.
 * - An empty key is refused here. The provider treats `apiKey: undefined` as "read
 *   OPENROUTER_API_KEY from the environment", so an Organization whose key failed to
 *   load could otherwise generate a private repository on someone else's credentials.
 *   (That is also why the Platform Key's variable is PLATFORM_LLM_API_KEY.)
 * - Never pass a bare model string to the AI SDK: it routes strings to the Vercel AI
 *   Gateway. This factory always returns a provider instance.
 */
export function createOpenRouterModelFactory(
  options: { fetch?: typeof globalThis.fetch } = {},
): ModelFactory {
  return (modelId, apiKey) => {
    if (typeof apiKey !== "string" || apiKey.trim() === "") {
      throw new Error(`Refusing to build model ${modelId} without an API key.`);
    }
    if (modelId.trim() === "") {
      throw new Error("Refusing to build a model without a model id.");
    }
    const openrouter = createOpenRouter({ apiKey, appName: "Clavis", fetch: options.fetch });
    return openrouter.chat(modelId, { provider: { require_parameters: true } });
  };
}
