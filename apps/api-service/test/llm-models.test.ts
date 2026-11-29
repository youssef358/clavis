import { afterEach, describe, expect, it, vi } from "vitest";
import { generateText } from "ai";
import { createOpenRouterModelFactory } from "../src/llm/models.js";
import { toTokenUsage } from "../src/llm/usage.js";
import { chatCompletion, openRouterFetch } from "./helpers/openrouter-fetch.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("createOpenRouterModelFactory", () => {
  it("refuses an empty key instead of falling back to OPENROUTER_API_KEY", () => {
    // The provider reads this variable whenever apiKey is undefined; the factory must
    // never get that far without a key of its own.
    vi.stubEnv("OPENROUTER_API_KEY", "sk-or-v1-from-the-environment");
    const factory = createOpenRouterModelFactory();
    expect(() => factory("z-ai/glm-5.3-flash", "")).toThrow(/without an API key/);
    expect(() => factory("z-ai/glm-5.3-flash", "   ")).toThrow(/without an API key/);
    expect(() => factory("z-ai/glm-5.3-flash", undefined as unknown as string)).toThrow(
      /without an API key/,
    );
  });

  it("refuses an empty model id", () => {
    expect(() => createOpenRouterModelFactory()("", "sk-or-v1-test")).toThrow(/model id/);
  });

  it("calls OpenRouter's chat completions with the key, the model and require_parameters", async () => {
    const standIn = openRouterFetch({ status: 200, body: chatCompletion("Hello from GLM.") });
    const model = createOpenRouterModelFactory({ fetch: standIn.fetch })(
      "z-ai/glm-5.3-flash",
      "sk-or-v1-test",
    );

    const result = await generateText({ model, prompt: "Say hello.", maxRetries: 0 });

    expect(result.text).toBe("Hello from GLM.");
    expect(standIn.requests).toHaveLength(1);
    const [request] = standIn.requests;
    expect(request?.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(request?.headers.get("authorization")).toBe("Bearer sk-or-v1-test");
    expect(request?.headers.get("x-openrouter-title")).toBe("Clavis");
    expect(request?.body).toMatchObject({
      model: "z-ai/glm-5.3-flash",
      provider: { require_parameters: true },
    });
    // The real adapter's usage, through toTokenUsage: cached and reasoning counts survive.
    expect(toTokenUsage(result.usage)).toEqual({
      inputTokens: 120,
      outputTokens: 30,
      totalTokens: 150,
      cacheReadTokens: 100,
      reasoningTokens: 10,
    });
  });
});
