import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { withOrgContext, type Db } from "../src/db/client.js";
import { orgLlmConfigs } from "../src/db/schema.js";
import {
  deleteOrgLlmConfig,
  getOrgLlmConfigSummary,
  loadOrgLlmConfig,
  saveOrgLlmConfig,
} from "../src/llm/org-config.js";
import { resetTestDb, seedOrganizations, setupTestDb } from "./helpers/test-db.js";

const ORG = "org_llm_a";
const OTHER_ORG = "org_llm_b";
const MASTER_KEY = randomBytes(32);
const API_KEY = "sk-or-v1-org-a-secret";

let db: Db;
let close: () => Promise<void>;

/** The rows for `rowOrgId` as seen from `orgId`'s context — RLS-bound, like the app. */
function storedRows(orgId: string, rowOrgId: string) {
  return withOrgContext(db, orgId, (tx) =>
    tx
      .select({ provider: orgLlmConfigs.provider, encryptedApiKey: orgLlmConfigs.encryptedApiKey })
      .from(orgLlmConfigs)
      .where(eq(orgLlmConfigs.orgId, rowOrgId)),
  );
}

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG, OTHER_ORG]);
});

afterAll(async () => {
  await close();
});

describe("saveOrgLlmConfig / loadOrgLlmConfig", () => {
  it("returns null for an organization with no LLM Configuration", async () => {
    expect(await loadOrgLlmConfig(db, MASTER_KEY, ORG)).toBeNull();
  });

  it("round-trips the model and the API key", async () => {
    await saveOrgLlmConfig(db, MASTER_KEY, {
      orgId: ORG,
      model: "z-ai/glm-5.3-flash",
      apiKey: API_KEY,
    });
    expect(await loadOrgLlmConfig(db, MASTER_KEY, ORG)).toEqual({
      model: "z-ai/glm-5.3-flash",
      apiKey: API_KEY,
    });
  });

  it("stores the key sealed, never in plaintext, under the openrouter provider", async () => {
    const [row] = await storedRows(ORG, ORG);
    expect(row?.provider).toBe("openrouter");
    expect(row?.encryptedApiKey).toMatch(/^v1\./);
    expect(row?.encryptedApiKey).not.toContain(API_KEY);
  });

  it("is invisible to another organization", async () => {
    expect(await loadOrgLlmConfig(db, MASTER_KEY, OTHER_ORG)).toBeNull();
    // Not merely filtered by org id: in OTHER_ORG's context RLS hides ORG's row even
    // when it is asked for by id, while ORG's own context still sees it.
    expect(await storedRows(OTHER_ORG, ORG)).toEqual([]);
    expect(await storedRows(ORG, ORG)).toHaveLength(1);
  });

  it("replaces the configuration when saved again", async () => {
    await saveOrgLlmConfig(db, MASTER_KEY, {
      orgId: ORG,
      model: "anthropic/claude-haiku-5.5",
      apiKey: " sk-or-v1-rotated\n",
    });
    expect(await loadOrgLlmConfig(db, MASTER_KEY, ORG)).toEqual({
      model: "anthropic/claude-haiku-5.5",
      apiKey: "sk-or-v1-rotated",
    });
    expect(await storedRows(ORG, ORG)).toHaveLength(1);
  });

  it("refuses an empty key or model before touching the database", async () => {
    await expect(
      saveOrgLlmConfig(db, MASTER_KEY, {
        orgId: OTHER_ORG,
        model: "z-ai/glm-5.3-flash",
        apiKey: " ",
      }),
    ).rejects.toThrow(/non-empty API key/);
    await expect(
      saveOrgLlmConfig(db, MASTER_KEY, { orgId: OTHER_ORG, model: "", apiKey: API_KEY }),
    ).rejects.toThrow(/model id/);
    expect(await loadOrgLlmConfig(db, MASTER_KEY, OTHER_ORG)).toBeNull();
  });

  it("cannot be opened with another master key", async () => {
    await expect(loadOrgLlmConfig(db, randomBytes(32), ORG)).rejects.toThrow(
      /failed authentication/,
    );
  });

  it("refuses a stored row that names another provider", async () => {
    await withOrgContext(db, ORG, (tx) =>
      tx.update(orgLlmConfigs).set({ provider: "zai" }).where(eq(orgLlmConfigs.orgId, ORG)),
    );
    await expect(loadOrgLlmConfig(db, MASTER_KEY, ORG)).rejects.toThrow(/provider "zai"/);
  });
});

describe("getOrgLlmConfigSummary / deleteOrgLlmConfig", () => {
  // Their own organizations: the tests above leave ORG's row naming "zai".
  const SAVED_ORG = "org_llm_saved";
  const BARE_ORG = "org_llm_bare";
  const MODEL = "qwen/qwen3-235b-a22b-2507";

  /** Overwrites a column of `orgId`'s row, in its own context. */
  function corrupt(orgId: string, set: { provider?: string; encryptedApiKey?: string }) {
    return withOrgContext(db, orgId, (tx) =>
      tx.update(orgLlmConfigs).set(set).where(eq(orgLlmConfigs.orgId, orgId)),
    );
  }

  beforeAll(async () => {
    await seedOrganizations([SAVED_ORG, BARE_ORG]);
  });

  it("is null for an organization with no LLM Configuration", async () => {
    expect(await getOrgLlmConfigSummary(db, BARE_ORG)).toBeNull();
  });

  it("names the provider, the model and when the configuration was saved", async () => {
    await saveOrgLlmConfig(db, MASTER_KEY, { orgId: SAVED_ORG, model: MODEL, apiKey: API_KEY });
    const summary = await getOrgLlmConfigSummary(db, SAVED_ORG);
    expect(summary).toEqual({
      provider: "openrouter",
      model: MODEL,
      updatedAt: expect.any(Date) as unknown,
    });
    // The database's clock, not this process's: a minute covers any skew.
    expect(Math.abs(summary!.updatedAt.getTime() - Date.now())).toBeLessThan(60_000);
  });

  it("never decrypts: it summarises a row that no master key can open", async () => {
    await corrupt(SAVED_ORG, { encryptedApiKey: "v1.not.a.sealed-key" });
    await expect(loadOrgLlmConfig(db, MASTER_KEY, SAVED_ORG)).rejects.toThrow();
    expect(await getOrgLlmConfigSummary(db, SAVED_ORG)).toMatchObject({ model: MODEL });
  });

  it("is invisible to another organization", async () => {
    expect(await getOrgLlmConfigSummary(db, BARE_ORG)).toBeNull();
    expect(await storedRows(BARE_ORG, SAVED_ORG)).toEqual([]);
  });

  it("refuses a stored row that names another provider, as loading does", async () => {
    await corrupt(SAVED_ORG, { provider: "zai" });
    await expect(getOrgLlmConfigSummary(db, SAVED_ORG)).rejects.toThrow(/provider "zai"/);
  });

  it("deletes the organization's configuration, and says whether there was one", async () => {
    expect(await deleteOrgLlmConfig(db, BARE_ORG)).toBe(false);
    expect(await deleteOrgLlmConfig(db, SAVED_ORG)).toBe(true);
    expect(await getOrgLlmConfigSummary(db, SAVED_ORG)).toBeNull();
    expect(await loadOrgLlmConfig(db, MASTER_KEY, SAVED_ORG)).toBeNull();
    expect(await deleteOrgLlmConfig(db, SAVED_ORG)).toBe(false);
  });

  it("deletes only that organization's row", async () => {
    for (const orgId of [SAVED_ORG, BARE_ORG]) {
      await saveOrgLlmConfig(db, MASTER_KEY, { orgId, model: MODEL, apiKey: API_KEY });
    }
    expect(await deleteOrgLlmConfig(db, BARE_ORG)).toBe(true);
    expect(await getOrgLlmConfigSummary(db, BARE_ORG)).toBeNull();
    expect(await loadOrgLlmConfig(db, MASTER_KEY, SAVED_ORG)).toEqual({
      model: MODEL,
      apiKey: API_KEY,
    });
  });
});
