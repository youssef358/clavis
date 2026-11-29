import { eq, sql } from "drizzle-orm";
import { withOrgContext, type Db } from "../db/client.js";
import { orgLlmConfigs } from "../db/schema.js";
import { openSecret, sealSecret } from "./crypto.js";

/**
 * The only provider an LLM Configuration speaks: OpenRouter, as the Platform Key does
 * in production. The column stays free text so a second provider needs no migration —
 * but until one exists, any other value is a corrupted row, not a choice.
 */
export const LLM_PROVIDER = "openrouter" as const;

/** A stored provider other than LLM_PROVIDER is a corrupted row: refuse to use it. */
function knownProvider(orgId: string, provider: string): typeof LLM_PROVIDER {
  if (provider !== LLM_PROVIDER) {
    throw new Error(
      `The LLM Configuration of ${orgId} names provider "${provider}"; only ` +
        `"${LLM_PROVIDER}" is supported.`,
    );
  }
  return LLM_PROVIDER;
}

/**
 * Stores an Organization's LLM Configuration with its API key sealed under the
 * MASTER_KEY. Saving again replaces the previous configuration.
 *
 * `ON CONFLICT (org_id) DO UPDATE` is safe here, unlike in recordInstallation, where
 * the conflicting row can be another org's: org_id is this table's primary key and
 * the write runs in that same org's context, so the only row it can conflict with is
 * the org's own, which RLS lets it update. A cross-org conflict cannot arise.
 */
export async function saveOrgLlmConfig(
  db: Db,
  masterKey: Buffer,
  config: { orgId: string; model: string; apiKey: string },
): Promise<void> {
  // Whitespace is never part of a key or a model id; it arrives from copy-paste or a
  // trailing newline on stdin, and a stored blank key would fail every generation.
  const model = config.model.trim();
  const apiKey = config.apiKey.trim();
  if (model === "") throw new Error("An LLM Configuration needs a model id.");
  if (apiKey === "") throw new Error("An LLM Configuration needs a non-empty API key.");

  const encryptedApiKey = sealSecret(apiKey, masterKey);
  await withOrgContext(db, config.orgId, async (tx) => {
    await tx
      .insert(orgLlmConfigs)
      .values({ orgId: config.orgId, provider: LLM_PROVIDER, model, encryptedApiKey })
      .onConflictDoUpdate({
        target: orgLlmConfigs.orgId,
        set: { provider: LLM_PROVIDER, model, encryptedApiKey, updatedAt: sql`now()` },
      });
  });
}

/**
 * The Organization's model and decrypted API key, or null when it has none. Runs in
 * the org's own context, so another Organization's configuration is invisible (RLS)
 * rather than merely filtered out.
 */
export async function loadOrgLlmConfig(
  db: Db,
  masterKey: Buffer,
  orgId: string,
): Promise<{ model: string; apiKey: string } | null> {
  const rows = await withOrgContext(db, orgId, (tx) =>
    tx
      .select({
        provider: orgLlmConfigs.provider,
        model: orgLlmConfigs.model,
        encryptedApiKey: orgLlmConfigs.encryptedApiKey,
      })
      .from(orgLlmConfigs)
      .where(eq(orgLlmConfigs.orgId, orgId))
      .limit(1),
  );
  const row = rows[0];
  if (!row) return null;
  knownProvider(orgId, row.provider);
  // Decrypt after the transaction: it needs no connection.
  return { model: row.model, apiKey: openSecret(row.encryptedApiKey, masterKey) };
}

/**
 * What every member may see of the Organization's LLM Configuration: the provider,
 * the model and when it was last saved, or null when it has none. The sealed key is
 * never selected, so this needs no MASTER_KEY, decrypts nothing and cannot leak the
 * key into a response. In the org's own context, like loadOrgLlmConfig.
 */
export async function getOrgLlmConfigSummary(
  db: Db,
  orgId: string,
): Promise<{ provider: "openrouter"; model: string; updatedAt: Date } | null> {
  const rows = await withOrgContext(db, orgId, (tx) =>
    tx
      .select({
        provider: orgLlmConfigs.provider,
        model: orgLlmConfigs.model,
        updatedAt: orgLlmConfigs.updatedAt,
      })
      .from(orgLlmConfigs)
      .where(eq(orgLlmConfigs.orgId, orgId))
      .limit(1),
  );
  const row = rows[0];
  if (!row) return null;
  return {
    provider: knownProvider(orgId, row.provider),
    model: row.model,
    updatedAt: row.updatedAt,
  };
}

/**
 * Removes the Organization's LLM Configuration; true when there was one. Its private
 * repositories then generate and are answered on Clavis's key again, within its daily
 * limits, until a new one is saved. In the org's own context: RLS lets it delete only
 * that row.
 */
export async function deleteOrgLlmConfig(db: Db, orgId: string): Promise<boolean> {
  const deleted = await withOrgContext(db, orgId, (tx) =>
    tx
      .delete(orgLlmConfigs)
      .where(eq(orgLlmConfigs.orgId, orgId))
      .returning({ orgId: orgLlmConfigs.orgId }),
  );
  return deleted.length > 0;
}
