import "server-only";
import { llmConfigView, type LlmConfigView } from "@clavis/shared";
import { ApiError } from "@/lib/api/errors";
import { apiGet } from "@/lib/api/server";
import { llmConfigPath, type LlmSetup } from "@/lib/llm-config";

/** The LLM Configuration as this member may see it, or why api-service cannot hold one. */
export type LlmConfigRead =
  { kind: "view"; view: LlmConfigView } | { kind: "unavailable"; message: string };

/**
 * Reads the Organization's LLM Configuration as the signed-in member, with the incoming
 * request's cookie. api-service started without its LLM dependencies answers 503
 * llm_config_unavailable, read here as "unavailable" with its sentence; a 404 is null; any
 * other failure throws, for the page to decide.
 */
export async function readLlmConfig(orgId: string): Promise<LlmConfigRead | null> {
  let view: LlmConfigView | null;
  try {
    view = await apiGet(llmConfigPath(orgId), llmConfigView, { session: true });
  } catch (error) {
    if (error instanceof ApiError && error.code === "llm_config_unavailable") {
      return { kind: "unavailable", message: error.message };
    }
    throw error;
  }
  return view === null ? null : { kind: "view", view };
}

/** What the Workspace says about the LLM Configuration it read (null: no answer to go by). */
export function llmSetup(read: LlmConfigRead | null): LlmSetup {
  if (read?.kind !== "view") return { state: "unavailable" };
  const { config } = read.view;
  return config ? { state: "saved", model: config.model } : { state: "missing" };
}
