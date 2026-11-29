import { describe, expect, it } from "vitest";
import { writesToolCallAsText } from "../src/markdown/tool-call-text.js";

/** The page agent's tools, as createRepoTools names them. */
const REPO_TOOLS = ["read_file", "grep", "glob", "list_dir"];

describe("writesToolCallAsText", () => {
  it.each([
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
    [
      "a call to one of its own tools in call syntax",
      '# Core\n\nThe entry point defines the exports. [read_file(path="source/index.ts")]\n',
    ],
    ["a grep call with a string argument", '# Core\n\nLet me check: grep("export function")'],
    [
      "markup after a tool named in a code span",
      'Use `grep` like this:\n\n<tool_call>{"name": "grep"}</tool_call>',
    ],
    [
      "a call after the same call quoted in a code span",
      'Quoted: `read_file(path="a.ts")`, then read_file(path="b.ts")',
    ],
    [
      "a call in the text the Bedrock middleware writes for one",
      '[called read_file with {"path":"test/test.ts","startLine":1601}]',
    ],
    [
      "a result in the text the Bedrock middleware writes for one",
      "The tests go on.\n\n[result of read_file]\ntest/test.ts (lines 1601-1700 of 2822)",
    ],
    [
      "a result header the model ended with trailing spaces",
      "The tests go on.\n\n[result of read_file]  \ntest/test.ts (lines 1601-1700 of 2822)",
    ],
  ])("catches %s", (_case, markdown) => {
    expect(writesToolCallAsText(markdown, REPO_TOOLS)).toBe(true);
  });

  it("keeps tool-call markup quoted in a code span or a fence", () => {
    const markdown = [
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

    expect(writesToolCallAsText(markdown, REPO_TOOLS)).toBe(false);
  });

  it("keeps prose that names a tool, and a call quoted in a code span", () => {
    const markdown = [
      "# Core",
      "",
      "A glob (a wildcard pattern) selects the files; grep searches them.",
      "",
      'The agent calls `read_file(path="src/core.ts")` to read a file.',
    ].join("\n");

    expect(writesToolCallAsText(markdown, REPO_TOOLS)).toBe(false);
  });

  it("keeps a call quoted in a fence inside a blockquote, or in a fence left open", () => {
    const quoted = '> Example:\n>\n> ```text\n> read_file(path="src/a.ts")\n> ```\n';
    const unclosed = 'Example:\n\n```\ngrep("export function")\n';

    expect(writesToolCallAsText(quoted, REPO_TOOLS)).toBe(false);
    expect(writesToolCallAsText(unclosed, REPO_TOOLS)).toBe(false);
  });

  it("keeps the middleware's text quoted in code, and prose that looks like it", () => {
    const markdown = [
      'On Bedrock a call reads `[called grep with {"pattern":"x"}]` in the history.',
      "",
      "```text",
      "[result of read_file]",
      "```",
      "",
      "We [called it with care](./care) and kept [result of the merge] as it was.",
      "",
      "[result of parse](./parse)",
      "",
      "We kept [result of merge] as it was.",
    ].join("\n");

    expect(writesToolCallAsText(markdown, REPO_TOOLS)).toBe(false);
  });

  it("reads call syntax only for the tools it is given", () => {
    const markdown = 'Then it reads the page: read_wiki_page(slug="core")';

    expect(writesToolCallAsText(markdown, REPO_TOOLS)).toBe(false);
    expect(writesToolCallAsText(markdown, ["read_wiki_page"])).toBe(true);
    expect(writesToolCallAsText(markdown, [])).toBe(false);
  });
});
