import { randomBytes } from "node:crypto";
import { format } from "node:util";
import { llmConfigView } from "@clavis/shared";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withOrgContext, type Db } from "../src/db/client.js";
import * as schema from "../src/db/schema.js";
import { orgLlmConfigs } from "../src/db/schema.js";
import { createApp, type AppDeps } from "../src/http/app.js";
import { createOpenRouterModelFactory } from "../src/llm/models.js";
import { loadOrgLlmConfig } from "../src/llm/org-config.js";
import {
  chatCompletion,
  openRouterErrorBody,
  openRouterFetch,
  type OpenRouterAnswer,
} from "./helpers/openrouter-fetch.js";
import {
  resetTestDb,
  seedMember,
  seedOrganizations,
  seedUser,
  setupTestDb,
  TEST_URL,
} from "./helpers/test-db.js";

const ORG = "org_llm_routes";
const OTHER_ORG = "org_llm_routes_other";
/** ORG's first admin, as seedUser makes one. */
const FIRST_ADMIN = "user_llm_first_admin";
const ADMIN = "user_llm_admin";
const MEMBER = "user_llm_member";
/** The admin of OTHER_ORG, whose configuration must stay apart from ORG's. */
const OUTSIDER = "user_llm_outsider";

const MASTER_KEY = randomBytes(32);
const MODEL = "qwen/qwen3-235b-a22b-2507";
const KEY = "sk-or-v1-routes-0123456789abcdef0123456789";
const ROTATED_KEY = "sk-or-v1-rotated-fedcba9876543210fedcba98";

let db: Db;
let close: () => Promise<void>;

/** What the stand-in OpenRouter answers; each test that pings sets it. */
let answer: OpenRouterAnswer = { status: 200, body: chatCompletion("ok", MODEL) };
const openRouter = openRouterFetch(() => answer);

function appFor(userId: string | null, llm?: AppDeps["llm"]) {
  return createApp({
    auth: null,
    db,
    getSession: () => Promise.resolve(userId ? { user: { id: userId } } : null),
    llm:
      llm === undefined
        ? {
            masterKey: MASTER_KEY,
            modelFactory: createOpenRouterModelFactory({ fetch: openRouter.fetch }),
          }
        : llm,
  });
}

/**
 * Every write is typed JSON, as the web-app's client sends it: the CSRF check
 * refuses an untyped or form-typed write without the public Origin.
 */
const JSON_TYPE = { "content-type": "application/json" };

function url(orgId = ORG) {
  return `/api/orgs/${orgId}/llm-config`;
}

function get(userId: string | null, orgId = ORG) {
  return appFor(userId).request(url(orgId));
}

function put(userId: string, body: unknown, orgId = ORG) {
  return appFor(userId).request(url(orgId), {
    method: "PUT",
    headers: JSON_TYPE,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function del(userId: string, orgId = ORG) {
  return appFor(userId).request(url(orgId), { method: "DELETE", headers: JSON_TYPE });
}

/** The body, checked against the contract the web-app parses it with. */
async function view(res: Response) {
  expect(res.status).toBe(200);
  return llmConfigView.parse(await res.json());
}

/** The stored row's sealed key, read in ORG's own context. */
async function sealedKey(orgId = ORG): Promise<string | undefined> {
  const rows = await withOrgContext(db, orgId, (tx) =>
    tx
      .select({ encryptedApiKey: orgLlmConfigs.encryptedApiKey })
      .from(orgLlmConfigs)
      .where(eq(orgLlmConfigs.orgId, orgId)),
  );
  return rows[0]?.encryptedApiKey;
}

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG, OTHER_ORG]);
  await seedUser(FIRST_ADMIN, [ORG]);
  await seedMember(ADMIN, ORG, "admin");
  await seedMember(MEMBER, ORG, "member");
  await seedUser(OUTSIDER, [OTHER_ORG]);
});

afterAll(async () => {
  await close();
});

beforeEach(() => {
  answer = { status: 200, body: chatCompletion("ok", MODEL) };
  openRouter.requests.length = 0;
});

describe("without the LLM dependencies", () => {
  it("answers 503 llm_config_unavailable to every method", async () => {
    const app = appFor(FIRST_ADMIN, null);
    for (const method of ["GET", "PUT", "DELETE"]) {
      const res = await app.request(url(), {
        method,
        headers: JSON_TYPE,
        ...(method === "PUT" ? { body: JSON.stringify({ model: MODEL, apiKey: KEY }) } : {}),
      });
      expect(res.status, method).toBe(503);
      expect(await res.json()).toMatchObject({ error: "llm_config_unavailable" });
    }
    expect(openRouter.requests).toEqual([]);
  });
});

describe("GET /api/orgs/:orgId/llm-config", () => {
  it("is behind the org check: 401 without a session, 403 outside the organization", async () => {
    expect((await get(null)).status).toBe(401);
    expect((await get(OUTSIDER)).status).toBe(403);
  });

  it("shows no configuration, and whether the reader may save one", async () => {
    expect(await view(await get(MEMBER))).toEqual({ config: null, canManage: false });
    for (const manager of [FIRST_ADMIN, ADMIN]) {
      expect(await view(await get(manager))).toEqual({ config: null, canManage: true });
    }
  });
});

describe("PUT /api/orgs/:orgId/llm-config", () => {
  it("refuses a plain member before reading the body or calling the provider", async () => {
    const res = await put(MEMBER, { model: MODEL, apiKey: KEY });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "forbidden_role",
      message: "Only an admin of this Organization can change its LLM Configuration.",
    });
    expect(openRouter.requests).toEqual([]);
    expect(await sealedKey()).toBeUndefined();
  });

  it("refuses a body that is not a model and a key, without calling the provider", async () => {
    for (const body of [
      "model=x&apiKey=y",
      {},
      { model: MODEL },
      { model: "   ", apiKey: KEY },
      { model: MODEL, apiKey: "" },
      { model: MODEL, apiKey: KEY, provider: "anthropic" },
      { model: 42, apiKey: KEY },
    ]) {
      const res = await put(ADMIN, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      const text = await res.text();
      expect(JSON.parse(text)).toMatchObject({ error: "invalid_body" });
      expect(text).not.toContain(KEY);
    }
    expect(openRouter.requests).toEqual([]);
  });

  it("pings the provider with the key, then saves the configuration sealed", async () => {
    const res = await put(ADMIN, { model: MODEL, apiKey: KEY });
    const text = await res.clone().text();
    expect(await view(res)).toEqual({
      config: { provider: "openrouter", model: MODEL, updatedAt: expect.any(String) as unknown },
      canManage: true,
    });
    expect(text).not.toContain(KEY);

    // The four calls of the check, on the Organization's own key.
    expect(openRouter.requests).toHaveLength(4);
    for (const request of openRouter.requests) {
      expect(request.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    }

    // Sealed under MASTER_KEY: it opens to the key and never holds it.
    const sealed = await sealedKey();
    expect(sealed).toMatch(/^v1\./);
    expect(sealed).not.toContain(KEY);
    expect(await loadOrgLlmConfig(db, MASTER_KEY, ORG)).toEqual({ model: MODEL, apiKey: KEY });
  });

  it("lets each admin save, trimming what they paste", async () => {
    const res = await put(FIRST_ADMIN, { model: ` ${MODEL}\n`, apiKey: ` ${ROTATED_KEY}\n` });
    expect((await view(res)).config?.model).toBe(MODEL);
    // The ping already used the trimmed key.
    expect(openRouter.requests[0]?.headers.get("authorization")).toBe(`Bearer ${ROTATED_KEY}`);
    expect(await loadOrgLlmConfig(db, MASTER_KEY, ORG)).toEqual({
      model: MODEL,
      apiKey: ROTATED_KEY,
    });

    expect((await put(ADMIN, { model: MODEL, apiKey: KEY })).status).toBe(200);
    expect(await loadOrgLlmConfig(db, MASTER_KEY, ORG)).toEqual({ model: MODEL, apiKey: KEY });
  });

  it.each([
    {
      name: "a rejected key",
      reply: { status: 401, body: openRouterErrorBody(401, "No auth credentials found") },
      status: 422,
      error: "llm_invalid_key",
    },
    {
      name: "no credits",
      reply: { status: 402, body: openRouterErrorBody(402, "Insufficient credits") },
      status: 422,
      error: "llm_no_credits",
    },
    {
      name: "a model no route serves with tools and structured output",
      reply: { status: 404, body: openRouterErrorBody(404, "No endpoints found.") },
      status: 422,
      error: "llm_unknown_model",
    },
    {
      name: "a request the provider always refuses",
      reply: { status: 400, body: openRouterErrorBody(400, "Invalid value for 'tool_choice'") },
      status: 422,
      error: "llm_rejected",
    },
    {
      name: "a provider that cannot answer now",
      reply: { status: 503, body: openRouterErrorBody(503, "Service temporarily unavailable") },
      status: 503,
      error: "llm_unreachable",
    },
  ])("answers $name with $status $error and keeps the saved configuration", async (row) => {
    answer = row.reply;
    const res = await put(ADMIN, { model: `${MODEL}-new`, apiKey: ROTATED_KEY });
    expect(res.status).toBe(row.status);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: row.error, message: expect.any(String) as unknown });
    expect(text).not.toContain(ROTATED_KEY);
    // Nothing stored: the previous configuration stands.
    expect(await loadOrgLlmConfig(db, MASTER_KEY, ORG)).toEqual({ model: MODEL, apiKey: KEY });
  });

  it("logs only the database's reason when it refuses the save, and echoes nothing", async () => {
    // Every read passes (membership, role), then the database refuses the
    // INSERT: a real failed query, whose parameters hold the sealed key.
    const client = postgres(TEST_URL, {
      max: 1,
      connection: { default_transaction_read_only: true },
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const app = createApp({
        auth: null,
        db: drizzle(client, { schema }),
        getSession: () => Promise.resolve({ user: { id: ADMIN } }),
        llm: {
          masterKey: MASTER_KEY,
          modelFactory: createOpenRouterModelFactory({ fetch: openRouter.fetch }),
        },
      });
      const res = await app.request(url(), {
        method: "PUT",
        headers: JSON_TYPE,
        body: JSON.stringify({ model: MODEL, apiKey: ROTATED_KEY }),
      });

      // What console.error would have printed, objects and stacks included.
      const logged = errors.mock.calls.map((args: unknown[]) => format(...args)).join("\n");
      expect(logged).toContain("read-only transaction");
      expect(logged).not.toMatch(/v1\.[\w-]+\./);
      expect(logged).not.toContain(ROTATED_KEY);
      expect(logged.toLowerCase()).not.toContain("insert into");

      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "internal_error" });
    } finally {
      errors.mockRestore();
      await client.end({ timeout: 5 });
    }
    expect(await loadOrgLlmConfig(db, MASTER_KEY, ORG)).toEqual({ model: MODEL, apiKey: KEY });
  });
});

describe("reading a saved configuration", () => {
  it("shows every member the provider, model and date, and never the key", async () => {
    const res = await get(MEMBER);
    const text = await res.clone().text();
    expect(await view(res)).toEqual({
      config: { provider: "openrouter", model: MODEL, updatedAt: expect.any(String) as unknown },
      canManage: false,
    });
    expect(text).not.toContain(KEY);
    expect(text).not.toContain((await sealedKey()) ?? "unreachable");
  });

  it("keeps each organization's configuration to itself", async () => {
    // OUTSIDER administers OTHER_ORG, which has none: ORG's row is invisible there.
    expect(await view(await get(OUTSIDER, OTHER_ORG))).toEqual({ config: null, canManage: true });
    expect(
      (await put(OUTSIDER, { model: "z-ai/glm-5.3-flash", apiKey: ROTATED_KEY }, OTHER_ORG)).status,
    ).toBe(200);
    expect(await loadOrgLlmConfig(db, MASTER_KEY, ORG)).toEqual({ model: MODEL, apiKey: KEY });
    expect((await view(await get(MEMBER))).config?.model).toBe(MODEL);
  });
});

describe("DELETE /api/orgs/:orgId/llm-config", () => {
  it("refuses a plain member", async () => {
    const res = await del(MEMBER);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "forbidden_role" });
    expect(await loadOrgLlmConfig(db, MASTER_KEY, ORG)).not.toBeNull();
  });

  it("is refused by the CSRF check when untyped and sent from no origin", async () => {
    const res = await appFor(ADMIN).request(url(), { method: "DELETE" });
    expect(res.status).toBe(403);
    expect(await res.text()).toBe("Forbidden");
    expect(await loadOrgLlmConfig(db, MASTER_KEY, ORG)).not.toBeNull();
  });

  it("removes the configuration for an admin, idempotently", async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await del(ADMIN);
      expect(res.status).toBe(204);
      expect(await res.text()).toBe("");
    }
    expect(await view(await get(MEMBER))).toEqual({ config: null, canManage: false });
    // The worker no longer finds it either; OTHER_ORG's is untouched.
    expect(await loadOrgLlmConfig(db, MASTER_KEY, ORG)).toBeNull();
    expect(await loadOrgLlmConfig(db, MASTER_KEY, OTHER_ORG)).not.toBeNull();
    expect(openRouter.requests).toEqual([]);
  });
});
