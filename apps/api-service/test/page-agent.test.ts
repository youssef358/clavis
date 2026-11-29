import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APICallError, RetryError, type LanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createMermaidValidator,
  type MermaidValidator,
} from "../src/generation/mermaid/validator.js";
import { writePage, type WritePageInput } from "../src/generation/page-agent.js";
import type { Outline, OutlinePage } from "../src/wiki/types.js";
import {
  failingModel,
  routedModel,
  scriptedModel,
  stepResult,
  type MockCall,
  type MockStep,
} from "./helpers/mock-model.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";

const OUTLINE: Outline = {
  pages: [
    {
      slug: "overview",
      title: "Overview",
      summary: "What lib is for.",
      kind: "overview",
      candidateFiles: ["README.md"],
    },
    {
      slug: "architecture",
      title: "Architecture",
      summary: "How the parts fit.",
      kind: "architecture",
      candidateFiles: [],
    },
    {
      slug: "core",
      title: "Core",
      summary: "The exported answer.",
      kind: "topic",
      candidateFiles: ["src/index.ts"],
    },
    {
      slug: "storage",
      title: "Storage",
      summary: "Where values live.",
      kind: "topic",
      candidateFiles: ["src/store.ts"],
    },
  ],
};

const INDEX_TS = [
  'import { store } from "./store.js";',
  "// The answer is stored, with a default.",
  "export function answer(): number {",
  '  return store.get("answer") ?? 42;',
  "}",
  "",
].join("\n");

const CORE_PAGE = [
  "# Core",
  "",
  "`answer` in `src/index.ts` reads the store; see [Architecture](./architecture).",
  "",
  "```mermaid",
  "flowchart TD",
  "  A[answer] --> B[store]",
  "```",
  "",
].join("\n");

/** A page with its own code block and diagram, which a model may still wrap in a fence. */
const PAGE_WITH_FENCES = [
  "# Core",
  "",
  "Intro.",
  "",
  "```ts",
  "const x = 1;",
  "```",
  "",
  "More text after the code.",
  "",
  "```mermaid",
  "flowchart TD",
  "  A[answer] --> B[store]",
  "```",
  "",
  "Closing paragraph.",
].join("\n");

const READ_LINES_2_TO_4: MockStep = {
  toolCalls: [{ toolName: "read_file", input: { path: "src/index.ts", startLine: 2, endLine: 4 } }],
};

/** A page whose diagram does not parse: writing it would cost a Mermaid repair call. */
const PAGE_WITH_BROKEN_DIAGRAM = "# Core\n\n```mermaid\nflowchart TD\n  A[oops --> B\n```\n";

/** A model that reads lines 2-4 of src/index.ts, then replies `text`: a page rests on a read. */
function readThen(text: string): MockLanguageModelV4 {
  return scriptedModel([READ_LINES_2_TO_4, { text }]);
}

/** Like routedModel, but a page call reads lines 2-4 of src/index.ts before anything else. */
function readingModel(route: (call: MockCall) => MockStep): MockLanguageModelV4 {
  return routedModel((call) =>
    call.system.startsWith("TASK: page") && call.toolResults === 0
      ? READ_LINES_2_TO_4
      : route(call),
  );
}

let base: string;
let root: string;
// One validator for the whole file: starting jsdom + mermaid in a worker costs ~2 s.
let validator: MermaidValidator;

beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), "clavis-page-agent-"));
  root = join(base, "checkout");
  mkdirSync(join(root, "src"), { recursive: true });
  // A sibling of the checkout, standing in for another tenant's checkout in the same cache.
  writeFileSync(join(base, "outside.txt"), "another tenant's secret\n");
  writeFileSync(join(root, "README.md"), "# lib\n\nAnswers questions.\n");
  writeFileSync(join(root, "src", "index.ts"), INDEX_TS);
  writeFileSync(join(root, "src", "store.ts"), "export const store = new Map<string, number>();\n");
  validator = await createMermaidValidator();
}, 120_000);

afterAll(async () => {
  await validator?.close();
  if (base) rmSync(base, { recursive: true, force: true });
});

function pageOf(slug: string): OutlinePage {
  const page = OUTLINE.pages.find((candidate) => candidate.slug === slug);
  if (page === undefined) throw new Error(`no page ${slug} in the test outline`);
  return page;
}

function inputFor(model: LanguageModel, overrides: Partial<WritePageInput> = {}): WritePageInput {
  return {
    model,
    root,
    repoFullName: "acme/lib",
    commitSha: SHA,
    page: pageOf("core"),
    outline: OUTLINE,
    limits: { maxSteps: 8, maxPromptTokens: 90_000 },
    validator,
    ...overrides,
  };
}

/** The text of every tool result the model was shown in its call number `call` (0-based). */
function toolResultsSeen(model: MockLanguageModelV4, call: number): string[] {
  const options = model.doGenerateCalls[call];
  if (options === undefined) throw new Error(`the model has no call ${call}`);
  return options.prompt.flatMap((message) =>
    message.role === "tool"
      ? message.content.flatMap((part) =>
          part.type === "tool-result" && part.output.type === "text" ? [part.output.value] : [],
        )
      : [],
  );
}

/**
 * A model that keeps calling read_file (`readsPerStep` calls at once, each returning ~110
 * characters) until tools are switched off, then writes the page.
 */
function tirelessReader(promptTokensPerStep = 10, readsPerStep = 1): MockLanguageModelV4 {
  const read = { toolName: "read_file", input: { path: "src/index.ts", startLine: 1, endLine: 2 } };
  return new MockLanguageModelV4({
    doGenerate: (options) =>
      Promise.resolve(
        stepResult(
          options.toolChoice?.type === "none"
            ? { text: CORE_PAGE }
            : { toolCalls: Array.from({ length: readsPerStep }, () => read) },
          { input: promptTokensPerStep, output: 5 },
        ),
      ),
  });
}

describe("writePage", () => {
  it("writes a topic page from what it read and cites exactly those lines", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: [
        stepResult(READ_LINES_2_TO_4, { input: 100, output: 20 }),
        stepResult({ text: CORE_PAGE }, { input: 150, output: 60 }),
      ],
    });

    const result = await writePage(inputFor(model));

    expect(result).toEqual({
      markdown: CORE_PAGE,
      citations: [{ path: "src/index.ts", startLine: 2, endLine: 4 }],
      usage: {
        inputTokens: 250,
        outputTokens: 80,
        totalTokens: 330,
        cacheReadTokens: 0,
        reasoningTokens: 0,
      },
      mermaid: { repaired: 0, dropped: 0 },
    });
    // The real read_file ran against the checkout and the model saw its numbered lines.
    expect(toolResultsSeen(model, 1)).toEqual([
      [
        "src/index.ts (lines 2-4 of 5)",
        "2\t// The answer is stored, with a default.",
        "3\texport function answer(): number {",
        '4\t  return store.get("answer") ?? 42;',
      ].join("\n"),
    ]);
  });

  it("puts the page markers, the allowed slugs and the assignment in the prompt", async () => {
    const calls: MockCall[] = [];
    const model = readingModel((call) => {
      calls.push(call);
      return { text: CORE_PAGE };
    });

    await writePage(inputFor(model));

    expect(calls).toHaveLength(1);
    expect(calls[0]?.system).toMatch(/^TASK: page\nPAGE_SLUG: core\n/);
    expect(calls[0]?.system).toContain(
      "using only these slugs: overview, architecture, core, storage.",
    );
    expect(calls[0]?.system).toContain("This is a topic page");
    expect(calls[0]?.system).toContain("a page that cites no file is refused");
    expect(calls[0]?.user).toContain(`Commit: ${SHA}`);
    expect(calls[0]?.user).toContain('Write the page "Core" (slug "core").');
    expect(calls[0]?.user).toContain("Scope: The exported answer.");
    expect(calls[0]?.user).toContain("- `src/index.ts`");
    expect(calls[0]?.wantsJson).toBe(false);
    const offered = model.doGenerateCalls[0]?.tools?.map((tool) => tool.name).sort();
    expect(offered).toEqual(["glob", "grep", "list_dir", "read_file"]);
    expect(model.doGenerateCalls[0]?.toolChoice).toEqual({ type: "auto" });
    // Explicit, so that an upstream's default output limit cannot cut a page short.
    expect(model.doGenerateCalls[0]?.maxOutputTokens).toBe(16_384);
  });

  it("makes one attempt per model call and rethrows the model's error unchanged", async () => {
    const overloaded = new APICallError({
      message: "Provider returned error",
      url: "https://openrouter.ai/api/v1/chat/completions",
      requestBodyValues: {},
      statusCode: 503,
      isRetryable: true,
    });
    const model = failingModel(overloaded);

    const outcome = writePage(inputFor(model));

    await expect(outcome).rejects.toBe(overloaded);
    await expect(outcome).rejects.not.toBeInstanceOf(RetryError);
    expect(model.doGenerateCalls).toHaveLength(1);
  });

  it("switches tools off on the last allowed step, so the run still ends in a page", async () => {
    const model = tirelessReader();

    const result = await writePage(
      inputFor(model, { limits: { maxSteps: 3, maxPromptTokens: 1e6 } }),
    );

    expect(model.doGenerateCalls.map((call) => call.toolChoice)).toEqual([
      { type: "auto" },
      { type: "auto" },
      { type: "none" },
    ]);
    const lastSystem = model.doGenerateCalls[2]?.prompt[0];
    expect(lastSystem?.role === "system" && lastSystem.content).toMatch(
      /^TASK: page\n[\s\S]*You have no tool calls left\./,
    );
    expect(result.markdown).toBe(CORE_PAGE);
    expect(result.citations).toEqual([{ path: "src/index.ts", startLine: 1, endLine: 2 }]);
  });

  // The next prompt is the last one (input), plus its output (5) and the tool results it got
  // back (~37 tokens per read at 3 characters a token), so both cases pass the 400 budget.
  it.each([
    ["a prompt close to the budget", 380, 1],
    ["three reads in one step", 300, 3],
  ])(
    "switches tools off once the next prompt would outgrow maxPromptTokens: %s",
    async (_case, promptTokens, readsPerStep) => {
      const model = tirelessReader(promptTokens, readsPerStep);

      const result = await writePage(
        inputFor(model, { limits: { maxSteps: 10, maxPromptTokens: 400 } }),
      );

      expect(model.doGenerateCalls.map((call) => call.toolChoice)).toEqual([
        { type: "auto" },
        { type: "none" },
      ]);
      expect(result.markdown).toBe(CORE_PAGE);
    },
  );

  it.each([
    ["no text", () => scriptedModel([{ text: "  \n" }])],
    // A model that ignores toolChoice "none" ends the loop on a tool call.
    [
      "a final step that still calls tools",
      () =>
        new MockLanguageModelV4({
          doGenerate: () => Promise.resolve(stepResult(READ_LINES_2_TO_4)),
        }),
    ],
    // Some upstreams report "stop" beside tool calls: the text is a preamble, not a page.
    [
      "text beside tool calls under finish reason stop",
      () =>
        new MockLanguageModelV4({
          doGenerate: () => {
            const reading = stepResult(READ_LINES_2_TO_4);
            return Promise.resolve({
              ...reading,
              content: [{ type: "text", text: "Let me read one more file." }, ...reading.content],
              finishReason: { unified: "stop", raw: "stop" },
            });
          },
        }),
    ],
    // The provider stopped the answer at its output limit: half a page is not a page.
    [
      "an answer cut off at the output limit",
      () =>
        new MockLanguageModelV4({
          doGenerate: {
            ...stepResult({ text: "# Core\n\nThe answer is read from" }),
            finishReason: { unified: "length", raw: "length" },
          },
        }),
    ],
  ])("throws, for the activity to retry, when the run ends with %s", async (_case, model) => {
    await expect(
      writePage(inputFor(model(), { limits: { maxSteps: 2, maxPromptTokens: 1e6 } })),
    ).rejects.toThrow(/^page agent produced no page for "core"/);
  });

  it.each([
    // Asked for the page with tools off, dots-3-note-preview:free can write its next read_file
    // call as text, which would otherwise be published as the page.
    [
      "a tool call in the model's own markup",
      '# Core\n\n<dots_function_call>\n<invoke name="read_file">\n<parameter name="path">\n' +
        "src/index.ts\n</parameter>\n</invoke>\n</dots_function_call>\n",
    ],
    [
      "an invoke block",
      '<function_calls>\n<invoke name="grep">\n<parameter name="pattern">x</parameter>\n</invoke>\n' +
        "</function_calls>",
    ],
    [
      "a tool_call tag after some prose",
      '# Core\n\nThe core reads files.\n\n<tool_call>\n{"name": "read_file", "arguments": ' +
        '{"path": "src/index.ts"}}\n</tool_call>',
    ],
    ["a special-token tool call", '<|tool_call|>read_file(path="src/index.ts")'],
    // zai.glm-4.7-flash on Bedrock can end a page with a read_file call written in its own
    // bracketed syntax.
    [
      "a call to one of its own tools in call syntax",
      '# Core\n\nThe entry point defines the exports. [read_file(path="source/index.ts")]\n',
    ],
    ["a grep call with a string argument", '# Core\n\nLet me check: grep("export function")'],
  ])("throws, for the activity to retry, when the reply is %s", async (_case, reply) => {
    await expect(writePage(inputFor(readThen(reply)))).rejects.toThrow(
      /^page agent produced no page for "core": the model wrote a tool call as text/,
    );
  });

  // A model that writes from memory produces uncited, wrong pages, and publish validation
  // does not require a Citation. Only read_file records one.
  it.each([
    ["called no tool", null],
    [
      "only tried to read a file outside the checkout",
      { toolCalls: [{ toolName: "read_file", input: { path: "../outside.txt" } }] },
    ],
  ] satisfies Array<[string, MockStep | null]>)(
    "refuses a topic page whose model %s, before any Mermaid repair",
    async (_case, exploring) => {
      const systems: string[] = [];
      const model = routedModel((call) => {
        systems.push(call.system.split("\n")[0] ?? "");
        if (call.system.startsWith("TASK: repair-mermaid")) {
          return { text: "```mermaid\nflowchart TD\n  A[fixed] --> B\n```" };
        }
        return exploring !== null && call.toolResults === 0
          ? exploring
          : { text: PAGE_WITH_BROKEN_DIAGRAM };
      });

      await expect(writePage(inputFor(model))).rejects.toThrow(
        /^page agent produced no page for "core": the model read no file with read_file/,
      );
      // The repair would spend model calls on a page that is refused anyway.
      expect(systems).toEqual(exploring === null ? ["TASK: page"] : ["TASK: page", "TASK: page"]);
    },
  );

  it("refuses a page whose model only listed, globbed and grepped: a search hit is no read", async () => {
    const model = scriptedModel([
      {
        toolCalls: [
          { toolName: "list_dir", input: { path: "src" } },
          { toolName: "glob", input: { pattern: "src/*.ts" } },
          { toolName: "grep", input: { pattern: "answer" } },
        ],
      },
      { text: CORE_PAGE },
    ]);

    await expect(writePage(inputFor(model))).rejects.toThrow(
      /^page agent produced no page for "core": the model read no file with read_file/,
    );
    // The searches really ran and found the code; the model saw it only as hits.
    const [listed, globbed, grepped] = toolResultsSeen(model, 1);
    expect(listed).toContain("index.ts");
    expect(globbed).toContain("src/index.ts");
    expect(grepped).toContain('src/index.ts:4:  return store.get("answer") ?? 42;');
  });

  // The Overview and Architecture pages synthesise the finished topic pages, which are written
  // first, so the read gate applies to topic pages only.
  it.each(["overview", "architecture"])(
    "returns the %s page although its model read nothing, with no Citation",
    async (slug) => {
      const title = pageOf(slug).title;
      const reply = `# ${title}\n\nBuilt from the finished pages; see [Core](./core).\n`;
      const model = scriptedModel([{ text: reply }]);

      const result = await writePage(inputFor(model, { page: pageOf(slug) }));

      expect(result.markdown).toBe(reply);
      expect(result.citations).toEqual([]);
      expect(model.doGenerateCalls).toHaveLength(1);
    },
  );

  it("names a tool call written as text rather than the missing read, when both apply", async () => {
    // The more specific diagnosis: the model wrote its read as text instead of calling it.
    const model = scriptedModel([
      { text: '# Core\n\n<tool_call>{"name": "read_file"}</tool_call>' },
    ]);

    await expect(writePage(inputFor(model))).rejects.toThrow(
      /^page agent produced no page for "core": the model wrote a tool call as text/,
    );
  });

  it("keeps tool-call markup that the page quotes in code", async () => {
    const reply = [
      "# Core",
      "",
      'The model answers with calls such as `<invoke name="read_file">`:',
      "",
      "```xml",
      "<tool_call>",
      '<invoke name="read_file">',
      "</tool_call>",
      "```",
    ].join("\n");

    const result = await writePage(inputFor(readThen(reply)));

    expect(result.markdown).toBe(`${reply}\n`);
  });

  it("keeps prose that names a tool, and a tool call quoted in code", async () => {
    const reply = [
      "# Core",
      "",
      "A glob (a wildcard pattern) selects the files; grep searches them.",
      "",
      'The agent calls `read_file(path="src/core.ts")` to read a file.',
    ].join("\n");

    const result = await writePage(inputFor(readThen(reply)));

    expect(result.markdown).toBe(`${reply}\n`);
  });

  it("keeps a page that is only its heading: publish validation judges it", async () => {
    const result = await writePage(inputFor(readThen("# Core\n")));

    expect(result.markdown).toBe("# Core\n");
  });

  it.each([
    ["drops a preamble", "Here is the page:\n\n# Core\n\nBody.", "# Core\n\nBody.\n"],
    [
      "unwraps a page in a markdown fence",
      "```markdown\n# Core\n\nBody.\n```",
      "# Core\n\nBody.\n",
    ],
    [
      "unwraps a fenced page between remarks",
      "Sure!\n\n```md\n# Core\n\nBody.\n```\n\nHope it helps.",
      "# Core\n\nBody.\n",
    ],
    // A wrapper as long as the page's own fences: CommonMark would close it at the first one.
    [
      "unwraps a markdown fence around a page that holds code and a diagram",
      "```markdown\n" + PAGE_WITH_FENCES + "\n```",
      PAGE_WITH_FENCES + "\n",
    ],
    [
      "unwraps such a page between remarks",
      "Here is the page:\n\n```md\n" + PAGE_WITH_FENCES + "\n```\n\nHope it helps.",
      PAGE_WITH_FENCES + "\n",
    ],
    [
      "unwraps such a page in a bare fence that is the whole reply",
      "```\n" + PAGE_WITH_FENCES + "\n```",
      PAGE_WITH_FENCES + "\n",
    ],
    ["adds the title when there is no heading", "Body.", "# Core\n\nBody.\n"],
    [
      "keeps a markdown example that holds no heading",
      "Example:\n\n```md\n*emphasis*\n```",
      "# Core\n\nExample:\n\n```md\n*emphasis*\n```\n",
    ],
    [
      "keeps a bare code block that opens the reply but does not close it",
      "```\n# install\nnpm i lib\n```\n\nThen run it.",
      "# Core\n\n```\n# install\nnpm i lib\n```\n\nThen run it.\n",
    ],
    [
      "does not take a comment in code for a heading",
      "Install it:\n\n```bash\n# install\nnpm i lib\n```",
      "# Core\n\nInstall it:\n\n```bash\n# install\nnpm i lib\n```\n",
    ],
    ["normalises CRLF line endings", "# Core\r\n\r\nBody.\r\n", "# Core\n\nBody.\n"],
  ])("keeps only the page: %s", async (_case, reply, expected) => {
    const result = await writePage(inputFor(readThen(reply)));

    expect(result.markdown).toBe(expected);
  });

  it("repairs an invalid diagram through the repair task, drops an unrepairable one, and counts the repairs' tokens", async () => {
    const fence = (source: string) => "```mermaid\n" + source + "\n```";
    const fixable = "flowchart TD\n  A[oops --> B";
    const fixed = "flowchart TD\n  A[oops] --> B";
    const hopeless = "flowchart TD\n  C[bad --> D";
    const systems: string[] = [];
    const model = readingModel((call) => {
      systems.push(call.system.split("\n")[0] ?? "");
      if (call.system.startsWith("TASK: repair-mermaid")) {
        return {
          text: fence(call.user.includes("A[oops") ? fixed : "flowchart TD\n  C[still bad --> D"),
        };
      }
      return {
        text: `# Core\n\nBefore.\n\n${fence(fixable)}\n\nMiddle.\n\n${fence(hopeless)}\n\nAfter.\n`,
      };
    });

    const result = await writePage(inputFor(model));

    expect(result.markdown).toBe(`# Core\n\nBefore.\n\n${fence(fixed)}\n\nMiddle.\n\nAfter.\n`);
    expect(result.mermaid).toEqual({ repaired: 1, dropped: 1 });
    // After the read, one page call, one repair round for the fixable diagram, two for the
    // hopeless one.
    expect(systems).toEqual([
      "TASK: page",
      "TASK: repair-mermaid",
      "TASK: repair-mermaid",
      "TASK: repair-mermaid",
    ]);
    // Five calls of 10 input and 5 output tokens: the read, the page, three repairs.
    expect(result.usage).toMatchObject({ inputTokens: 50, outputTokens: 25, totalTokens: 75 });
  });

  it("flattens links to unknown pages and normalises links to known ones", async () => {
    const reply = [
      "# Core",
      "",
      "See [Storage](storage.md), [the overview](/overview) and [Plugins](./plugins).",
      "Upstream: [docs](https://example.com/docs). Code: `table[0](row)`.",
    ].join("\n");

    const result = await writePage(inputFor(readThen(reply)));

    expect(result.markdown).toBe(
      [
        "# Core",
        "",
        "See [Storage](./storage), [the overview](./overview) and Plugins.",
        "Upstream: [docs](https://example.com/docs). Code: `table[0](row)`.",
        "",
      ].join("\n"),
    );
  });

  it("answers a path escape with an error result, and cites only what it read inside the checkout", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: [
        stepResult({ toolCalls: [{ toolName: "read_file", input: { path: "../outside.txt" } }] }),
        stepResult(READ_LINES_2_TO_4),
        stepResult({ text: CORE_PAGE }),
      ],
    });

    const result = await writePage(inputFor(model));

    const [seen] = toolResultsSeen(model, 1);
    expect(seen).toMatch(/^Error: .*outside the repository/);
    expect(seen).not.toContain("secret");
    expect(result.citations).toEqual([{ path: "src/index.ts", startLine: 2, endLine: 4 }]);
    expect(result.markdown).toBe(CORE_PAGE);
  });

  it("gives the overview the finished topic pages, cut to 4000 characters, and still offers the tools", async () => {
    const calls: MockCall[] = [];
    const model = readingModel((call) => {
      calls.push(call);
      return { text: "# Overview\n\nlib answers questions; see [Core](./core).\n" };
    });

    await writePage(
      inputFor(model, {
        page: pageOf("overview"),
        finishedPages: [
          {
            slug: "core",
            title: "Core",
            summary: "The exported answer.",
            markdown: `# Core\n\n${"x".repeat(10_000)}`,
          },
          {
            slug: "storage",
            title: "Storage",
            summary: "Where values live.",
            markdown: "# Storage\n\nA map.\n",
          },
        ],
      }),
    );

    const user = calls[0]?.user ?? "";
    expect(calls[0]?.system).toMatch(/^TASK: page\nPAGE_SLUG: overview\n/);
    expect(calls[0]?.system).toContain("This is the Overview page");
    // The finished pages are no substitute for the code: the overview is asked to read too, but
    // is not told it would be refused, because it is not.
    expect(calls[0]?.system).toContain(
      "- Rest the page on files you read with read_file, not only on the finished pages",
    );
    expect(calls[0]?.system).not.toContain("is refused");
    expect(user).toContain('<page slug="core" title="Core">');
    expect(user).toContain(`# Core\n\n${"x".repeat(3_992)}\n[cut]\n</page>`);
    expect(user).not.toContain("x".repeat(3_993));
    expect(user).toContain('<page slug="storage" title="Storage">\nSummary: Where values live.');
    expect(user).toContain("# Storage\n\nA map.\n</page>");
    expect(model.doGenerateCalls[0]?.tools).toHaveLength(4);
  });

  it("heartbeats on every tool call and after every step", async () => {
    let beats = 0;
    const model = scriptedModel([READ_LINES_2_TO_4, { text: CORE_PAGE }]);

    await writePage(inputFor(model, { heartbeat: () => (beats += 1) }));

    // read_file's call, then the end of each of the two steps.
    expect(beats).toBe(3);
  });

  it("hands the abort signal to the model and stops when the activity is cancelled", async () => {
    const controller = new AbortController();
    const cancelled = new Error("activity cancelled");
    const model = new MockLanguageModelV4({
      doGenerate: (options) => {
        // As fetch does: an aborted request rejects with the signal's reason.
        options.abortSignal?.throwIfAborted();
        controller.abort(cancelled);
        return Promise.resolve(stepResult(READ_LINES_2_TO_4));
      },
    });

    await expect(writePage(inputFor(model, { abortSignal: controller.signal }))).rejects.toBe(
      cancelled,
    );
    expect(model.doGenerateCalls).toHaveLength(1);
    expect(model.doGenerateCalls[0]?.abortSignal).toBe(controller.signal);
  });
});
