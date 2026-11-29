import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/errors";
import { llmSetup, readLlmConfig } from "@/lib/llm-setup";
import { apiRoutes, incomingRequest, urlOf } from "./helpers/next";

// readLlmConfig runs in a Server Component: next/headers hands it the incoming request.
vi.mock("next/headers", () => ({ headers: vi.fn() }));

const COOKIE = "better-auth.session_token=t.sig";
const PATH = "/api/orgs/org_a/llm-config";
const SAVED = {
  config: {
    provider: "openrouter",
    model: "qwen/qwen3-235b-a22b-2507",
    updatedAt: "2026-11-08T10:15:30.000Z",
  },
  canManage: false,
} as const;

const fetchMock = vi.fn<typeof fetch>();

function serve(answer: () => Response) {
  fetchMock.mockImplementation(apiRoutes({ [PATH]: answer }));
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  incomingRequest(COOKIE);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("readLlmConfig", () => {
  it("reads the LLM Configuration as the signed-in member", async () => {
    serve(() => Response.json(SAVED));
    expect(await readLlmConfig("org_a")).toEqual({ kind: "view", view: SAVED });
    const [input, init] = fetchMock.mock.calls[0] ?? [];
    expect(urlOf(input)).toBe(`http://localhost:3001${PATH}`);
    expect(new Headers(init?.headers).get("cookie")).toBe(COOKIE);
  });

  it("reads api-service's refusal to hold one as unavailable, with its sentence", async () => {
    serve(() =>
      Response.json(
        {
          error: "llm_config_unavailable",
          message: "LLM Configurations cannot be read or changed on this server.",
        },
        { status: 503 },
      ),
    );
    expect(await readLlmConfig("org_a")).toEqual({
      kind: "unavailable",
      message: "LLM Configurations cannot be read or changed on this server.",
    });
  });

  it("answers null for a 404", async () => {
    serve(() => Response.json({ error: "not_found" }, { status: 404 }));
    expect(await readLlmConfig("org_a")).toBeNull();
  });

  it("throws any other failure", async () => {
    serve(() => Response.json({ error: "internal" }, { status: 500 }));
    await expect(readLlmConfig("org_a")).rejects.toBeInstanceOf(ApiError);
  });
});

describe("llmSetup", () => {
  it("names the saved model", () => {
    expect(llmSetup({ kind: "view", view: SAVED })).toEqual({
      state: "saved",
      model: "qwen/qwen3-235b-a22b-2507",
    });
  });

  it("says none is saved", () => {
    expect(llmSetup({ kind: "view", view: { config: null, canManage: true } })).toEqual({
      state: "missing",
    });
  });

  it("knows nothing when api-service cannot hold one or did not answer", () => {
    expect(llmSetup({ kind: "unavailable", message: "Not here." })).toEqual({
      state: "unavailable",
    });
    expect(llmSetup(null)).toEqual({ state: "unavailable" });
  });
});
