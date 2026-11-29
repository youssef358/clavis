import type { LanguageModel } from "ai";
import type { PlatformLlmConfig } from "../config.js";
import type { Db } from "../db/client.js";
import type { KeySource, ModelFactory } from "../llm/models.js";
import { loadOrgLlmConfig } from "../llm/org-config.js";

export interface ChatModelDeps {
  db: Db;
  /** The 32 bytes MASTER_KEY decodes to: opens an Organization's sealed key. Never log this. */
  masterKey: Buffer;
  /**
   * Clavis's key: it pays for public repositories, and for the private ones of an Organization
   * with no LLM Configuration. Never log its apiKey.
   */
  platform: PlatformLlmConfig;
  openRouterModelFactory: ModelFactory;
  /** Set only when platform.provider is "bedrock". */
  bedrockModelFactory: ModelFactory | null;
}

/** The model an answer runs on, as its row records it ("<provider>:<modelId>"), and whose key pays. */
export type ChatModel = { model: LanguageModel; modelUsed: string; keySource: KeySource };

/**
 * The model that answers questions about a Wiki Revision, built through a factory (never a bare
 * string, which the AI SDK would send to the Vercel AI Gateway). A public revision runs on the
 * Platform Key, Clavis's key, on Bedrock when PLATFORM_LLM_PROVIDER says so. A private
 * one runs on its Organization's own LLM Configuration, which is always OpenRouter, when it has
 * saved one, and on Clavis's key when it has not. It is decided for each answer, so a session's
 * answers change payer when the Organization saves or removes its key. The Organization's key is
 * decrypted here, for this answer only, and is never stored, logged or returned.
 *
 * A Bedrock Platform Key without a Bedrock factory is a wiring mistake and throws, rather than
 * send the key to the wrong provider.
 */
export async function resolveChatModel(
  deps: ChatModelDeps,
  revision: { orgId: string | null },
): Promise<ChatModel> {
  if (revision.orgId === null) return platformModel(deps);
  const configured = await loadOrgLlmConfig(deps.db, deps.masterKey, revision.orgId);
  if (configured === null) return platformModel(deps);
  return {
    model: deps.openRouterModelFactory(configured.model, configured.apiKey),
    modelUsed: `openrouter:${configured.model}`,
    keySource: "org",
  };
}

function platformModel(deps: ChatModelDeps): ChatModel {
  const { platform } = deps;
  if (platform.provider === "openrouter") {
    return {
      model: deps.openRouterModelFactory(platform.model, platform.apiKey),
      modelUsed: `openrouter:${platform.model}`,
      keySource: "platform",
    };
  }
  if (deps.bedrockModelFactory === null) {
    throw new Error(
      "The Platform Key is set to Amazon Bedrock, but the chat service has no Bedrock model factory.",
    );
  }
  return {
    model: deps.bedrockModelFactory(platform.model, platform.apiKey),
    modelUsed: `bedrock:${platform.model}`,
    keySource: "platform",
  };
}
