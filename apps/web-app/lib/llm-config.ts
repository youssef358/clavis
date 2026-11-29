/**
 * The Organization's LLM Configuration on api-service: every member reads it, admins
 * save (PUT) or remove (DELETE) it.
 */
export function llmConfigPath(orgId: string): string {
  return `/api/orgs/${encodeURIComponent(orgId)}/llm-config`;
}

/** The model Clavis runs in production: the example the form offers. */
export const LLM_MODEL_EXAMPLE = "qwen/qwen3-235b-a22b-2507";

/** Where a private repository's code goes while Clavis's key pays for it. */
export const PRIVATE_CODE_ON_CLAVIS_KEY =
  "On Clavis's key, a private repository's code is sent to Clavis's model provider.";

/** Who pays for private repositories, said without knowing whether a key is saved. */
export const PRIVATE_REPOS_PAYER =
  "Private repositories are generated and answered on Clavis's key within its daily limits, " +
  "or on the Organization's own key once an admin saves one.";

/** The LLM Configuration's state when none is saved, and who pays meanwhile. */
export const NO_LLM_CONFIG_SAVED =
  "No LLM Configuration is saved: private repositories are generated and answered on " +
  "Clavis's key, within its daily limits.";

/**
 * How the Organization comes to pay with its own key, in parts, so a page other than Settings
 * can link the word; ADMIN_SAVES_KEY_TEXT is the whole sentence.
 */
export const ADMIN_SAVES_KEY = {
  before: "An admin can save an OpenRouter key in ",
  settings: "Settings",
  after: " to use the Organization's own.",
} as const;

export const ADMIN_SAVES_KEY_TEXT =
  ADMIN_SAVES_KEY.before + ADMIN_SAVES_KEY.settings + ADMIN_SAVES_KEY.after;

/**
 * What a page may say about the Organization's LLM Configuration: saved (with its model), not
 * saved, or nothing, when api-service cannot hold one or did not answer.
 */
export type LlmSetup =
  { state: "saved"; model: string } | { state: "missing" } | { state: "unavailable" };
