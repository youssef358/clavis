import { randomBytes } from "node:crypto";
import { APICallError, type LanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PlatformLlmConfig } from "../src/config.js";
import type { Db } from "../src/db/client.js";
import type { ModelFactory } from "../src/llm/models.js";
import { saveOrgLlmConfig } from "../src/llm/org-config.js";
import { resolveChatModel, type ChatModelDeps } from "../src/qa/model.js";
import {
  INCOMPLETE_NOTICE,
  STOPPED_NOTICE,
  TOOL_CALL_TEXT_NOTICE,
  WIKI_ONLY_NOTICES,
  failedAnswerNotice,
} from "../src/qa/notices.js";
import { openRouterErrorBody } from "./helpers/openrouter-fetch.js";
import { resetTestDb, seedOrganizations, setupTestDb } from "./helpers/test-db.js";

/** An Organization with an LLM Configuration. */
const ORG_A = "org_chat_model_a";
/** An Organization without one. */
const ORG_B = "org_chat_model_b";
const MASTER_KEY = randomBytes(32);
const ORG_KEY = "sk-or-v1-chat-model-org-secret";
const OPENROUTER_PLATFORM: PlatformLlmConfig = {
  provider: "openrouter",
  model: "platform/model",
  apiKey: "platform-openrouter-key",
};
const BEDROCK_PLATFORM: PlatformLlmConfig = {
  provider: "bedrock",
  model: "qwen.qwen3-235b-a22b-2507-v1:0",
  apiKey: "platform-bedrock-key",
  region: "eu-north-1",
};
/** Stands for whatever a provider says: it must never reach a member. */
const PROVIDER_MARKER = "provider-words-41c8";

let db: Db;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG_A, ORG_B]);
  await saveOrgLlmConfig(db, MASTER_KEY, { orgId: ORG_A, model: "org/model", apiKey: ORG_KEY });
});

afterAll(async () => {
  await close();
});

interface Built {
  modelId: string;
  apiKey: string;
  model: LanguageModel;
}

/** A ModelFactory that records what it built: one mock model per call, named after its id. */
function recordingFactory(): { factory: ModelFactory; built: Built[] } {
  const built: Built[] = [];
  return {
    built,
    factory: (modelId, apiKey) => {
      const model = new MockLanguageModelV4({ modelId });
      built.push({ modelId, apiKey, model });
      return model;
    },
  };
}

function depsWith(
  platform: PlatformLlmConfig,
  factories: { openRouter: ModelFactory; bedrock: ModelFactory | null },
): ChatModelDeps {
  return {
    db,
    masterKey: MASTER_KEY,
    platform,
    openRouterModelFactory: factories.openRouter,
    bedrockModelFactory: factories.bedrock,
  };
}

function keysOf(built: Built[]): Array<{ modelId: string; apiKey: string }> {
  return built.map(({ modelId, apiKey }) => ({ modelId, apiKey }));
}

describe("resolveChatModel", () => {
  it("answers a public revision on the Platform Key, through OpenRouter", async () => {
    const openRouter = recordingFactory();

    const chat = await resolveChatModel(
      depsWith(OPENROUTER_PLATFORM, { openRouter: openRouter.factory, bedrock: null }),
      { orgId: null },
    );
    expect(keysOf(openRouter.built)).toEqual([
      { modelId: "platform/model", apiKey: "platform-openrouter-key" },
    ]);
    expect(chat.model).toBe(openRouter.built[0]?.model);
    expect(chat).toMatchObject({ modelUsed: "openrouter:platform/model", keySource: "platform" });
  });

  it("answers a public revision on Bedrock when the Platform Key is set to it", async () => {
    const openRouter = recordingFactory();
    const bedrock = recordingFactory();

    const chat = await resolveChatModel(
      depsWith(BEDROCK_PLATFORM, { openRouter: openRouter.factory, bedrock: bedrock.factory }),
      { orgId: null },
    );
    expect(keysOf(bedrock.built)).toEqual([
      { modelId: "qwen.qwen3-235b-a22b-2507-v1:0", apiKey: "platform-bedrock-key" },
    ]);
    expect(openRouter.built).toEqual([]);
    expect(chat).toMatchObject({
      modelUsed: "bedrock:qwen.qwen3-235b-a22b-2507-v1:0",
      keySource: "platform",
    });
  });

  it("refuses a Bedrock Platform Key it has no Bedrock factory for", async () => {
    const openRouter = recordingFactory();

    await expect(
      resolveChatModel(
        depsWith(BEDROCK_PLATFORM, { openRouter: openRouter.factory, bedrock: null }),
        { orgId: null },
      ),
    ).rejects.toThrow(/Bedrock/);
    expect(openRouter.built).toEqual([]);
  });

  it("answers a private revision on the Organization's own key, always through OpenRouter", async () => {
    const openRouter = recordingFactory();
    const bedrock = recordingFactory();

    const chat = await resolveChatModel(
      depsWith(BEDROCK_PLATFORM, { openRouter: openRouter.factory, bedrock: bedrock.factory }),
      { orgId: ORG_A },
    );
    expect(keysOf(openRouter.built)).toEqual([{ modelId: "org/model", apiKey: ORG_KEY }]);
    expect(bedrock.built).toEqual([]);
    expect(chat).toMatchObject({ modelUsed: "openrouter:org/model", keySource: "org" });
  });

  it("answers a private revision of an Organization with no LLM Configuration on Clavis's key", async () => {
    const openRouter = recordingFactory();

    const chat = await resolveChatModel(
      depsWith(OPENROUTER_PLATFORM, { openRouter: openRouter.factory, bedrock: null }),
      { orgId: ORG_B },
    );
    expect(keysOf(openRouter.built)).toEqual([
      { modelId: "platform/model", apiKey: "platform-openrouter-key" },
    ]);
    expect(chat.model).toBe(openRouter.built[0]?.model);
    expect(chat).toMatchObject({ modelUsed: "openrouter:platform/model", keySource: "platform" });
  });

  it("answers it on Bedrock when Clavis's key is set to it", async () => {
    const openRouter = recordingFactory();
    const bedrock = recordingFactory();

    const chat = await resolveChatModel(
      depsWith(BEDROCK_PLATFORM, { openRouter: openRouter.factory, bedrock: bedrock.factory }),
      { orgId: ORG_B },
    );
    expect(keysOf(bedrock.built)).toEqual([
      { modelId: "qwen.qwen3-235b-a22b-2507-v1:0", apiKey: "platform-bedrock-key" },
    ]);
    expect(openRouter.built).toEqual([]);
    expect(chat).toMatchObject({ keySource: "platform" });
  });
});

/** What the OpenRouter adapter throws for a refused call: OpenRouter's error body as data. */
function refused(
  statusCode: number,
  message: string,
  metadata?: Record<string, unknown>,
): APICallError {
  const body = openRouterErrorBody(statusCode, `${message} ${PROVIDER_MARKER}`, metadata);
  return new APICallError({
    message: `${message} ${PROVIDER_MARKER}`,
    url: "https://openrouter.ai/api/v1/chat/completions",
    requestBodyValues: {},
    statusCode,
    responseBody: JSON.stringify(body),
    data: body,
    isRetryable: false,
  });
}

/** What the Bedrock adapter throws when Bedrock refuses Clavis's key. */
function bedrockRefused(): APICallError {
  const body = {
    message: `The security token included in the request is invalid. ${PROVIDER_MARKER}`,
  };
  return new APICallError({
    message: `UnrecognizedClientException: ${body.message}`,
    url: "https://bedrock-runtime.eu-north-1.amazonaws.com/model/qwen.qwen3-235b-a22b-2507-v1%3A0/converse",
    requestBodyValues: {},
    statusCode: 403,
    responseHeaders: {
      "x-amzn-errortype":
        "UnrecognizedClientException:http://internal.amazon.com/coral/com.amazon.bedrock/",
    },
    responseBody: JSON.stringify(body),
    data: body,
    isRetryable: false,
  });
}

describe("failedAnswerNotice", () => {
  it("tells a member what to fix in the Organization's own key, then to ask again", () => {
    const cases = [
      [401, "llm_invalid_key"],
      [402, "llm_no_credits"],
      [403, "llm_forbidden"],
      [404, "llm_unknown_model"],
    ] as const;
    for (const [status, code] of cases) {
      const notice = failedAnswerNotice(refused(status, "Refused."), "org");
      expect(notice.code, String(status)).toBe(code);
      expect(notice.message, String(status)).toMatch(/then ask again\.$/);
      expect(notice.message, String(status)).not.toContain(PROVIDER_MARKER);
    }
  });

  it("words everything else the same: the Platform Key, a refusal, an upstream, a fault of ours", () => {
    const generic = failedAnswerNotice(new Error("a fault of ours"), "org");
    expect(generic.code).toBe("answer_failed");
    const failures: Array<[unknown, "platform" | "org"]> = [
      [refused(401, "User not found."), "platform"],
      [refused(402, "Insufficient credits."), "platform"],
      [bedrockRefused(), "platform"],
      [refused(403, "Flagged.", { reasons: ["violence"] }), "org"],
      [refused(503, "No available model provider."), "org"],
      [{ code: 502, message: `Provider disconnected ${PROVIDER_MARKER}` }, "platform"],
      [new TypeError("fetch failed"), "org"],
    ];
    for (const [error, keySource] of failures) {
      expect(failedAnswerNotice(error, keySource)).toEqual(generic);
    }
    expect(generic.message).not.toContain(PROVIDER_MARKER);
  });

  it("gives every other notice a code and a sentence", () => {
    for (const notice of [
      INCOMPLETE_NOTICE,
      TOOL_CALL_TEXT_NOTICE,
      STOPPED_NOTICE,
      WIKI_ONLY_NOTICES.checkout_pending,
      WIKI_ONLY_NOTICES.checkout_failed,
    ]) {
      expect(notice.code).toMatch(/^[a-z_]+$/);
      expect(notice.message).toMatch(/^[A-Z].*\.$/);
    }
  });
});
