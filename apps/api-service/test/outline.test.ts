import { describe, expect, it } from "vitest";
import { AISDKError, APICallError, NoObjectGeneratedError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import type { Inventory } from "../src/generation/inventory.js";
import {
  createLlmStructureProvider,
  minTopicPages,
  normalizeOutline,
  RawOutlineSchema,
  SecondOutlineCallError,
  TOPIC_PAGE_FLOOR_CAP,
} from "../src/generation/outline.js";
import {
  failingModel,
  scriptedModel,
  stepResult,
  toMockCall,
  type MockCall,
} from "./helpers/mock-model.js";

const INVENTORY: Inventory = {
  files: [
    { path: "README.md", sizeBytes: 120, language: "Markdown" },
    { path: "package.json", sizeBytes: 80, language: "JSON" },
    { path: "src/index.ts", sizeBytes: 300, language: "TypeScript" },
    { path: "src/router.ts", sizeBytes: 900, language: "TypeScript" },
    { path: "src/store.ts", sizeBytes: 400, language: "TypeScript" },
  ],
  totalFiles: 5,
  truncated: false,
  highSignal: [
    { path: "README.md", content: "# acme widgets\n" },
    { path: "package.json", content: '{ "name": "acme-widgets" }\n' },
  ],
};

// Built from code points, never written as escapes: a raw NUL or a lone
// surrogate does not survive being copied into a UTF-8 source file.
const NUL = String.fromCharCode(0);
const LONE_HIGH_SURROGATE = String.fromCharCode(0xd83d);
const REPLACEMENT_CHARACTER = String.fromCharCode(0xfffd);

type RawPage = z.infer<typeof RawOutlineSchema>["pages"][number];

function raw(...pages: Array<Partial<RawPage>>): { pages: RawPage[] } {
  return {
    pages: pages.map((page) => ({
      slug: "topic",
      title: "Topic",
      summary: "A topic.",
      kind: "topic",
      candidateFiles: [],
      ...page,
    })),
  };
}

const OVERVIEW_SUMMARY = "What the repository is for and how to find your way around it.";
const ARCHITECTURE_SUMMARY = "How the main parts of the repository fit together.";

describe("normalizeOutline", () => {
  it("puts the overview first and the architecture page second, topics in the model's order", () => {
    const outline = normalizeOutline(
      raw(
        { slug: "routing", title: "Routing", summary: "How requests are routed." },
        {
          slug: "arch",
          title: "How it fits",
          summary: "The parts.",
          kind: "architecture",
          candidateFiles: ["src/index.ts"],
        },
        {
          slug: "intro",
          title: "Acme widgets",
          summary: "Widgets.",
          kind: "overview",
          candidateFiles: ["README.md"],
        },
        { slug: "storage", title: "Storage", candidateFiles: ["src/store.ts"] },
      ),
      INVENTORY,
      { maxPages: 20 },
    );

    expect(outline).toEqual({
      pages: [
        {
          slug: "overview",
          title: "Acme widgets",
          summary: "Widgets.",
          kind: "overview",
          candidateFiles: ["README.md"],
        },
        {
          slug: "architecture",
          title: "How it fits",
          summary: "The parts.",
          kind: "architecture",
          candidateFiles: ["src/index.ts"],
        },
        {
          slug: "routing",
          title: "Routing",
          summary: "How requests are routed.",
          kind: "topic",
          candidateFiles: [],
        },
        {
          slug: "storage",
          title: "Storage",
          summary: "A topic.",
          kind: "topic",
          candidateFiles: ["src/store.ts"],
        },
      ],
    });
  });

  it("synthesises a missing overview and architecture page from the key files", () => {
    const outline = normalizeOutline(raw({ slug: "routing" }), INVENTORY, { maxPages: 20 });

    expect(outline.pages.slice(0, 2)).toEqual([
      {
        slug: "overview",
        title: "Overview",
        summary: OVERVIEW_SUMMARY,
        kind: "overview",
        candidateFiles: ["README.md", "package.json"],
      },
      {
        slug: "architecture",
        title: "Architecture",
        summary: ARCHITECTURE_SUMMARY,
        kind: "architecture",
        candidateFiles: ["README.md", "package.json"],
      },
    ]);
    expect(outline.pages.map((page) => page.slug)).toEqual(["overview", "architecture", "routing"]);
  });

  it("takes a topic slugged overview or architecture as that page when no page has the kind", () => {
    const outline = normalizeOutline(
      raw(
        { slug: "routing", title: "Routing" },
        { slug: "Architecture", title: "How it fits", candidateFiles: ["src/index.ts"] },
        { slug: "overview", title: "Acme widgets", summary: "Widgets." },
      ),
      INVENTORY,
      { maxPages: 20 },
    );

    expect(outline.pages).toEqual([
      {
        slug: "overview",
        title: "Acme widgets",
        summary: "Widgets.",
        kind: "overview",
        candidateFiles: ["README.md", "package.json"],
      },
      {
        slug: "architecture",
        title: "How it fits",
        summary: "A topic.",
        kind: "architecture",
        candidateFiles: ["src/index.ts"],
      },
      { slug: "routing", title: "Routing", summary: "A topic.", kind: "topic", candidateFiles: [] },
    ]);
  });

  it("demotes extra overview and architecture pages to topics", () => {
    const outline = normalizeOutline(
      raw(
        { slug: "overview", kind: "overview" },
        { slug: "project-overview", kind: "overview" },
        { slug: "architecture", kind: "architecture" },
        { slug: "internals", kind: "architecture" },
      ),
      INVENTORY,
      { maxPages: 20 },
    );

    expect(outline.pages.map(({ slug, kind }) => ({ slug, kind }))).toEqual([
      { slug: "overview", kind: "overview" },
      { slug: "architecture", kind: "architecture" },
      { slug: "project-overview", kind: "topic" },
      { slug: "internals", kind: "topic" },
    ]);
  });

  it("slugifies, deduplicates and falls back to the title, then to page-N", () => {
    const outline = normalizeOutline(
      raw(
        { slug: "Request Routing!" },
        { slug: "request-routing" },
        { slug: "Café Ünïcode" },
        { slug: "!!!", title: "Data Store" },
        { slug: "", title: "" },
        { slug: "--Getting started" },
        // A topic may not take a fixed page's slug: this one has an overview.
        { slug: "overview" },
        { slug: "intro", kind: "overview" },
      ),
      INVENTORY,
      { maxPages: 20 },
    );

    expect(outline.pages.map((page) => page.slug)).toEqual([
      "overview",
      "architecture",
      "request-routing",
      "request-routing-2",
      "cafe-unicode",
      "data-store",
      "page-5",
      "getting-started",
      "overview-2",
    ]);
  });

  it("caps slugs at 60 characters, leaving room for a dedupe suffix", () => {
    const long = "a".repeat(70);
    const outline = normalizeOutline(raw({ slug: long }, { slug: long }), INVENTORY, {
      maxPages: 20,
    });

    expect(outline.pages.map((page) => page.slug).slice(2)).toEqual([
      "a".repeat(60),
      `${"a".repeat(58)}-2`,
    ]);
  });

  it("keeps only candidate files the inventory lists, in their listed form, at most 20", () => {
    const outline = normalizeOutline(
      raw({
        candidateFiles: [
          "./src/index.ts",
          "/src/router.ts",
          "src\\store.ts",
          "src/index.ts",
          "src/missing.ts",
          "../outside.txt",
        ],
      }),
      INVENTORY,
      { maxPages: 20 },
    );
    expect(outline.pages[2]?.candidateFiles).toEqual([
      "src/index.ts",
      "src/router.ts",
      "src/store.ts",
    ]);

    const paths = Array.from({ length: 30 }, (_, i) => `src/file-${i}.ts`);
    const big: Inventory = {
      ...INVENTORY,
      files: paths.map((path) => ({ path, sizeBytes: 1, language: "TypeScript" })),
    };
    const capped = normalizeOutline(raw({ candidateFiles: paths }), big, { maxPages: 20 });
    expect(capped.pages[2]?.candidateFiles).toEqual(paths.slice(0, 20));
  });

  it("caps the page count at maxPages, always keeping the overview and architecture", () => {
    const topics = ["one", "two", "three", "four", "five"].map((slug) => ({ slug }));

    const four = normalizeOutline(raw(...topics), INVENTORY, { maxPages: 4 });
    expect(four.pages.map((page) => page.slug)).toEqual(["overview", "architecture", "one", "two"]);

    const one = normalizeOutline(raw(...topics), INVENTORY, { maxPages: 1 });
    expect(one.pages.map((page) => page.slug)).toEqual(["overview", "architecture"]);
  });

  it("makes titles and summaries single clean lines, derived when empty", () => {
    const outline = normalizeOutline(
      raw(
        {
          slug: "routing",
          title: "  Request\n  routing\t",
          summary: `Line one.\nLine${NUL}two ${LONE_HIGH_SURROGATE}.`,
        },
        { slug: "data-layer", title: " ", summary: "" },
        { slug: "long", title: "T".repeat(200), summary: "🙂".repeat(500) },
      ),
      INVENTORY,
      { maxPages: 20 },
    );
    const [routing, dataLayer, long] = outline.pages.slice(2);

    expect(routing).toMatchObject({
      title: "Request routing",
      summary: `Line one. Line two ${REPLACEMENT_CHARACTER}.`,
    });
    expect(dataLayer).toMatchObject({ title: "Data layer", summary: "Data layer" });
    expect(Array.from(long?.title ?? "")).toHaveLength(120);
    expect(long?.title.endsWith("T…")).toBe(true);
    expect(Array.from(long?.summary ?? "")).toHaveLength(400);
    expect(long?.summary.endsWith("🙂…")).toBe(true);
  });

  it.each([
    ["null", null],
    ["a string", "nope"],
    ["pages that are not a list", { pages: "x" }],
    ["a page with a numeric slug", { pages: [{ slug: 1 }] }],
    ["an unknown page kind", raw({ kind: "guide" as RawPage["kind"] })],
  ])("rejects %s", (_label, value) => {
    expect(() => normalizeOutline(value, INVENTORY, { maxPages: 20 })).toThrow();
  });
});

describe("minTopicPages", () => {
  it.each([
    ["a README alone", 0, 20, 0],
    ["one script", 1, 20, 1],
    ["three code files", 3, 20, 2],
    ["sindresorhus/is (5 code files)", 5, 20, 3],
    ["a 20-file library", 20, 20, 5],
    ["a 500-file repository", 500, 20, TOPIC_PAGE_FLOOR_CAP],
    ["a 500-file repository with room for 4 pages", 500, 4, 2],
    ["any repository when only the overview and architecture fit", 500, 2, 0],
  ])("asks %s for its floor", (_case, codeFiles, maxPages, floor) => {
    expect(minTopicPages(codeFiles, maxPages)).toBe(floor);
  });

  it("stays well below the default page cap", () => {
    expect(TOPIC_PAGE_FLOOR_CAP).toBe(6);
    expect(minTopicPages(4000, 20)).toBeLessThanOrEqual(20 - 2);
  });
});

describe("createLlmStructureProvider", () => {
  // The inventory lists three code files: the floor is two topic pages.
  const REPLY = raw(
    { slug: "overview", title: "Acme widgets", kind: "overview", candidateFiles: ["README.md"] },
    { slug: "architecture", title: "Architecture", kind: "architecture" },
    { slug: "request-routing", title: "Request routing", candidateFiles: ["src/router.ts"] },
    { slug: "storage", title: "Storage", candidateFiles: ["src/store.ts"] },
  );
  /** One topic page: under the floor of two. */
  const THIN = raw(
    { slug: "overview", title: "Acme widgets", kind: "overview" },
    { slug: "architecture", title: "Architecture", kind: "architecture" },
    { slug: "request-routing", title: "Request routing", candidateFiles: ["src/router.ts"] },
  );

  function onlyCall(model: MockLanguageModelV4): MockCall {
    expect(model.doGenerateCalls).toHaveLength(1);
    const [options] = model.doGenerateCalls;
    if (options === undefined) throw new Error("the model was never called");
    return toMockCall(options);
  }

  /** What planOutline rejected with, or null when it resolved. */
  function rejectionOf(model: MockLanguageModelV4): Promise<unknown> {
    return createLlmStructureProvider(model, { maxPages: 5 })
      .planOutline({ repoFullName: "acme/widgets", inventory: INVENTORY })
      .then(
        () => null,
        (rejection: unknown) => rejection,
      );
  }

  it("plans the outline with one structured-output call and returns its usage", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: stepResult({ text: JSON.stringify(REPLY) }, { input: 1200, output: 300 }),
    });

    const {
      outline,
      usage,
      replies,
      minTopicPages: floor,
    } = await createLlmStructureProvider(model, {
      maxPages: 5,
    }).planOutline({ repoFullName: "acme/widgets", inventory: INVENTORY });

    expect(outline).toEqual(normalizeOutline(REPLY, INVENTORY, { maxPages: 5 }));
    expect(outline.pages.map((page) => page.slug)).toEqual([
      "overview",
      "architecture",
      "request-routing",
      "storage",
    ]);
    expect(replies).toEqual([JSON.stringify(REPLY)]);
    expect(floor).toBe(2);
    expect(usage).toEqual({
      inputTokens: 1200,
      outputTokens: 300,
      totalTokens: 1500,
      cacheReadTokens: 0,
      reasoningTokens: 0,
    });
    expect(onlyCall(model).wantsJson).toBe(true);
    expect(model.doGenerateCalls[0]?.responseFormat).toMatchObject({
      type: "json",
      name: "outline",
    });
  });

  it("sends the TASK marker, the page budget, the listing, the key files and the JSON Schema", async () => {
    const model = scriptedModel([{ text: JSON.stringify(REPLY) }]);

    await createLlmStructureProvider(model, { maxPages: 5 }).planOutline({
      repoFullName: "acme/widgets",
      inventory: INVENTORY,
    });

    const call = onlyCall(model);
    expect(call.system.startsWith("TASK: outline\n")).toBe(true);
    expect(call.system).toContain("Plan at least 2 and at most 3 topic pages");
    expect(call.user).toContain("Repository: acme/widgets");
    expect(call.user).toContain("The repository has 5 files, listed by path.");
    expect(call.user).toContain("Languages (files): TypeScript 3, JSON 1, Markdown 1.");
    expect(call.user).toContain("\nsrc/router.ts (900 bytes)\n");
    expect(call.user).toContain(
      "----- BEGIN FILE README.md -----\n# acme widgets\n\n----- END FILE README.md -----",
    );
    expect(call.user).toContain(JSON.stringify(z.toJSONSchema(RawOutlineSchema), null, 2));
  });

  it("asks once more, saying what is missing, when the outline plans too few topic pages", async () => {
    // Indented, so the reply as written differs from the outline serialised again.
    const thinReply = JSON.stringify(THIN, null, 2);
    let calls = 0;
    const model = new MockLanguageModelV4({
      doGenerate: () => {
        calls += 1;
        const text = calls === 1 ? thinReply : JSON.stringify(REPLY);
        return Promise.resolve(stepResult({ text }, { input: 1000, output: 100 }));
      },
    });

    const plan = await createLlmStructureProvider(model, { maxPages: 5 }).planOutline({
      repoFullName: "acme/widgets",
      inventory: INVENTORY,
    });

    expect(plan.outline).toEqual(normalizeOutline(REPLY, INVENTORY, { maxPages: 5 }));
    expect(plan.replies).toEqual([thinReply, JSON.stringify(REPLY)]);
    expect(plan.usage).toMatchObject({ inputTokens: 2000, outputTokens: 200, totalTokens: 2200 });
    expect(model.doGenerateCalls).toHaveLength(2);
    // The second call goes on from the first: its reply, then what it is told.
    const second = model.doGenerateCalls[1]?.prompt ?? [];
    expect(second.map((message) => message.role)).toEqual(["system", "user", "assistant", "user"]);
    const answered = second[2];
    expect(answered?.role === "assistant" ? answered.content : null).toEqual([
      { type: "text", text: thinReply },
    ]);
    expect(toMockCall(model.doGenerateCalls[1]!).user).toContain(
      "Your outline plans 1 topic page. This repository has 3 code files, so its wiki needs " +
        "at least 2 topic pages besides the overview and the architecture page.",
    );
  });

  it("says the shortfall in the singular when one code file asks for one topic page", async () => {
    const oneScript: Inventory = {
      files: [
        { path: "README.md", sizeBytes: 120, language: "Markdown" },
        { path: "main.py", sizeBytes: 300, language: "Python" },
      ],
      totalFiles: 2,
      truncated: false,
      highSignal: [{ path: "README.md", content: "# script\n" }],
    };
    const model = scriptedModel([
      { text: JSON.stringify(raw({ slug: "overview", kind: "overview" })) },
      { text: JSON.stringify(raw({ slug: "overview", kind: "overview" }, { slug: "cli" })) },
    ]);

    const plan = await createLlmStructureProvider(model, { maxPages: 5 }).planOutline({
      repoFullName: "acme/script",
      inventory: oneScript,
    });

    expect(plan.minTopicPages).toBe(1);
    expect(model.doGenerateCalls).toHaveLength(2);
    expect(toMockCall(model.doGenerateCalls[1]!).user).toContain(
      "Your outline plans 0 topic pages. This repository has 1 code file, so its wiki needs " +
        "at least 1 topic page besides the overview and the architecture page.\n" +
        "Plan the outline again with at least 1 topic page, each about a part of the code",
    );
  });

  it("passes the abort signal to the second call too", async () => {
    const model = scriptedModel([{ text: JSON.stringify(THIN) }, { text: JSON.stringify(REPLY) }]);
    const controller = new AbortController();

    await createLlmStructureProvider(model, { maxPages: 5 }).planOutline({
      repoFullName: "acme/widgets",
      inventory: INVENTORY,
      abortSignal: controller.signal,
    });

    expect(model.doGenerateCalls).toHaveLength(2);
    expect(model.doGenerateCalls[0]?.abortSignal).toBe(controller.signal);
    expect(model.doGenerateCalls[1]?.abortSignal).toBe(controller.signal);
  });

  /** The SecondOutlineCallError planOutline rejected with. */
  async function secondCallFailure(model: MockLanguageModelV4): Promise<SecondOutlineCallError> {
    const error = await rejectionOf(model);
    expect(error).toBeInstanceOf(SecondOutlineCallError);
    return error as SecondOutlineCallError;
  }

  it("keeps the first reply and its tokens when the second call meets a provider error", async () => {
    const unavailable = new APICallError({
      message: "No available model provider that meets your routing requirements",
      url: "https://openrouter.ai/api/v1/chat/completions",
      requestBodyValues: {},
      statusCode: 503,
    });
    let calls = 0;
    const model = new MockLanguageModelV4({
      doGenerate: () => {
        calls += 1;
        if (calls === 1) {
          return Promise.resolve(
            stepResult({ text: JSON.stringify(THIN) }, { input: 1000, output: 100 }),
          );
        }
        throw unavailable;
      },
    });

    const failure = await secondCallFailure(model);

    // The provider's error itself, for the activity to rethrow and classify.
    expect(failure.cause).toBe(unavailable);
    expect(failure.replies).toEqual([JSON.stringify(THIN)]);
    expect(failure.usage).toEqual({
      inputTokens: 1000,
      outputTokens: 100,
      totalTokens: 1100,
      cacheReadTokens: 0,
      reasoningTokens: 0,
    });
    expect(model.doGenerateCalls).toHaveLength(2);
  });

  it("keeps both replies and both calls' tokens when the second reply is unreadable", async () => {
    const model = scriptedModel([
      { text: JSON.stringify(THIN) },
      { text: "I cannot help with that." },
    ]);

    const failure = await secondCallFailure(model);

    // The AI SDK's own error, never the first outline.
    expect(NoObjectGeneratedError.isInstance(failure.cause)).toBe(true);
    expect(failure.replies).toEqual([JSON.stringify(THIN), "I cannot help with that."]);
    expect(failure.usage).toMatchObject({ inputTokens: 20, outputTokens: 10, totalTokens: 30 });
    expect(model.doGenerateCalls).toHaveLength(2);
  });

  it("keeps both replies when the second call ends with a finish reason other than stop", async () => {
    let calls = 0;
    const model = new MockLanguageModelV4({
      doGenerate: () => {
        calls += 1;
        if (calls === 1) return Promise.resolve(stepResult({ text: JSON.stringify(THIN) }));
        return Promise.resolve({
          ...stepResult({ text: JSON.stringify(REPLY) }),
          finishReason: { unified: "length" as const, raw: "length" },
        });
      },
    });

    const failure = await secondCallFailure(model);

    // A plain Error, as when the first call ends that way, so Temporal retries the step.
    expect(failure.cause).toBeInstanceOf(Error);
    expect(AISDKError.isInstance(failure.cause)).toBe(false);
    expect(String(failure.cause)).toContain('finish reason "length" (raw "length")');
    expect(failure.replies).toEqual([JSON.stringify(THIN), JSON.stringify(REPLY)]);
    expect(failure.usage).toMatchObject({ inputTokens: 20, outputTokens: 10, totalTokens: 30 });
  });

  it("cleans the replies it keeps when the second call fails", async () => {
    const model = scriptedModel([
      { text: JSON.stringify(THIN) + NUL },
      { text: "No." + LONE_HIGH_SURROGATE },
    ]);

    const failure = await secondCallFailure(model);

    expect(failure.replies).toEqual([
      JSON.stringify(THIN) + REPLACEMENT_CHARACTER,
      "No." + REPLACEMENT_CHARACTER,
    ]);
  });

  it("hands back an outline still short after the second attempt, with both replies", async () => {
    const model = scriptedModel([{ text: JSON.stringify(THIN) }, { text: JSON.stringify(THIN) }]);

    const plan = await createLlmStructureProvider(model, { maxPages: 5 }).planOutline({
      repoFullName: "acme/widgets",
      inventory: INVENTORY,
    });

    expect(plan.outline.pages.filter((page) => page.kind === "topic")).toHaveLength(1);
    expect(plan.minTopicPages).toBe(2);
    expect(plan.replies).toEqual([JSON.stringify(THIN), JSON.stringify(THIN)]);
    expect(model.doGenerateCalls).toHaveLength(2);
  });

  it("holds a repository with no code to no floor, and asks once", async () => {
    const readmeOnly: Inventory = {
      files: [{ path: "README.md", sizeBytes: 120, language: "Markdown" }],
      totalFiles: 1,
      truncated: false,
      highSignal: [{ path: "README.md", content: "# notes\n" }],
    };
    const model = scriptedModel([
      { text: JSON.stringify(raw({ slug: "overview", kind: "overview" })) },
    ]);

    const plan = await createLlmStructureProvider(model, { maxPages: 5 }).planOutline({
      repoFullName: "acme/notes",
      inventory: readmeOnly,
    });

    expect(plan.minTopicPages).toBe(0);
    expect(plan.outline.pages.map((page) => page.kind)).toEqual(["overview", "architecture"]);
    expect(onlyCall(model).system).toContain("Plan at most 3 topic pages");
  });

  it("keeps a reply clean of what jsonb refuses, as the model wrote it otherwise", async () => {
    const text = "Sure! " + JSON.stringify(REPLY) + NUL + LONE_HIGH_SURROGATE;
    const model = scriptedModel([{ text }]);

    const plan = await createLlmStructureProvider(model, { maxPages: 5 }).planOutline({
      repoFullName: "acme/widgets",
      inventory: INVENTORY,
    });

    expect(plan.replies).toEqual([
      "Sure! " + JSON.stringify(REPLY) + REPLACEMENT_CHARACTER + REPLACEMENT_CHARACTER,
    ]);
  });

  it("cuts a long reply to 100,000 code points, the ellipsis included, never inside an emoji", async () => {
    const EMOJI = String.fromCodePoint(0x1f600);
    // The summary runs past the cut, so the last character kept is an emoji:
    // two UTF-16 code units, one code point.
    const text = JSON.stringify(
      raw(
        { slug: "overview", kind: "overview" },
        { slug: "request-routing" },
        { slug: "storage", summary: EMOJI.repeat(100_000) },
      ),
    );
    const model = scriptedModel([{ text }]);

    const plan = await createLlmStructureProvider(model, { maxPages: 5 }).planOutline({
      repoFullName: "acme/widgets",
      inventory: INVENTORY,
    });

    const [stored = ""] = plan.replies;
    expect(Array.from(stored)).toHaveLength(100_000);
    expect(stored).toBe(Array.from(text).slice(0, 99_999).join("") + "…");
    expect(stored.endsWith(EMOJI + "…")).toBe(true);
    expect(/\p{Cs}/u.test(stored)).toBe(false);
  });

  it("says when the listing was cut", async () => {
    const model = scriptedModel([{ text: JSON.stringify(REPLY) }]);

    await createLlmStructureProvider(model, { maxPages: 5 }).planOutline({
      repoFullName: "acme/widgets",
      inventory: { ...INVENTORY, totalFiles: 9000, truncated: true },
    });

    expect(onlyCall(model).user).toContain(
      "The repository has 9000 files; only the 5 shallowest are listed, by path.",
    );
  });

  it("makes one attempt and hands a provider error back unchanged, with the abort signal", async () => {
    const unavailable = new APICallError({
      message: "No available model provider that meets your routing requirements",
      url: "https://openrouter.ai/api/v1/chat/completions",
      requestBodyValues: {},
      statusCode: 503,
      responseBody: JSON.stringify({
        error: {
          code: 503,
          message: "No available model provider that meets your routing requirements",
        },
      }),
    });
    const model = failingModel(unavailable);
    const controller = new AbortController();

    await expect(
      createLlmStructureProvider(model, { maxPages: 5 }).planOutline({
        repoFullName: "acme/widgets",
        inventory: INVENTORY,
        abortSignal: controller.signal,
      }),
    ).rejects.toBe(unavailable);
    // The AI SDK's default would have retried twice more: maxRetries is 0.
    expect(model.doGenerateCalls).toHaveLength(1);
    expect(model.doGenerateCalls[0]?.abortSignal).toBe(controller.signal);
  });

  it.each([
    // OpenRouter's upstream that broke off mid-answer: a 200 with finish_reason "error".
    ["other", "error"],
    ["length", "length"],
  ] as const)(
    "refuses a valid outline that ended with finish reason %s, for Temporal to retry",
    async (unified, rawReason) => {
      const model = new MockLanguageModelV4({
        doGenerate: {
          ...stepResult({ text: JSON.stringify(REPLY) }),
          finishReason: { unified, raw: rawReason },
        },
      });

      const error = await rejectionOf(model);

      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toContain(`finish reason "${unified}" (raw "${rawReason}")`);
      // Not the AI SDK's own error, so toActivityFailure rethrows it unchanged.
      expect(AISDKError.isInstance(error)).toBe(false);
      expect(model.doGenerateCalls).toHaveLength(1);
    },
  );

  it.each([
    ["a code fence", "Here is the outline:\n```json\n" + JSON.stringify(REPLY) + "\n```\n"],
    ["a sentence", "Sure! " + JSON.stringify(REPLY)],
    [
      "an example fence before the answer's fence",
      "For example:\n```json\n" +
        JSON.stringify(raw({ slug: "example" })) +
        "\n```\nThe outline:\n```json\n" +
        JSON.stringify(REPLY) +
        "\n```\n",
    ],
    ["a preamble holding braces", "<think>{draft} pages</think>\n" + JSON.stringify(REPLY)],
  ])("recovers an outline wrapped in %s, with its usage", async (_label, text) => {
    const model = scriptedModel([{ text }]);

    const { outline, usage } = await createLlmStructureProvider(model, {
      maxPages: 5,
    }).planOutline({ repoFullName: "acme/widgets", inventory: INVENTORY });

    expect(outline).toEqual(normalizeOutline(REPLY, INVENTORY, { maxPages: 5 }));
    expect(usage).toMatchObject({ inputTokens: 10, outputTokens: 5, totalTokens: 15 });
    expect(model.doGenerateCalls).toHaveLength(1);
  });

  it("does not recover a wrapped outline from a reply that was cut off", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: {
        ...stepResult({ text: "```json\n" + JSON.stringify(REPLY) + "\n```\n" }),
        finishReason: { unified: "length", raw: "length" },
      },
    });

    expect(NoObjectGeneratedError.isInstance(await rejectionOf(model))).toBe(true);
  });

  it.each([
    ["no JSON at all", "I cannot help with that."],
    ["an outline of the wrong shape", JSON.stringify(raw({ kind: "guide" as RawPage["kind"] }))],
  ])("rejects a reply holding %s with NoObjectGeneratedError", async (_label, text) => {
    const error = await rejectionOf(scriptedModel([{ text }]));

    expect(NoObjectGeneratedError.isInstance(error)).toBe(true);
  });
});
