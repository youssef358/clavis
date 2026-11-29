import { findFencedBlocks } from "./fences.js";

/**
 * The markup models use for a tool call when they write it as text: `<invoke name=…>` inside
 * `<function_calls>`, a `<tool_call>` tag, a model's own `<…_function_call>` tag, and special
 * tokens such as `<|tool_call|>`.
 */
const TOOL_CALL_MARKUP = /<\s*\|?\s*(?:[a-z0-9]+_)?(?:function|tool)_calls?|<\s*invoke\s+name\s*=/i;

/**
 * The text the Bedrock middleware (toolHistoryAsText, src/llm/bedrock.ts) writes for
 * an earlier tool call and its result on a call with tools off: `[called read_file with {…}]`,
 * and `[result of read_file]` on a line of its own. A model that reads that history can go on
 * writing in the same form instead of answering. A link's text (`[result of x](./x)`) and other
 * bracketed prose do not match: a call is followed by its JSON input, a result by a line break.
 */
const MIDDLEWARE_TOOL_TEXT =
  /\[called [A-Za-z_][\w.-]* with [[{"]|^\[result of [A-Za-z_][\w.-]*\][ \t]*$/m;

/**
 * Whether a model's Markdown reply (a wiki page, an answer) carries tool-call markup outside
 * code, the Bedrock middleware's text for a tool call or its result, or a call to one of
 * `toolNames`, the agent's own tools, in call syntax (`read_file(path="…")`, `grep("…")`): a
 * name glued to a parenthesis that opens on a keyword argument or a literal, which prose ("a
 * glob (a pattern)") never writes. A reply may quote any of them in a fence or a code span;
 * anywhere else it is a call the model wrote out instead of its reply.
 */
export function writesToolCallAsText(markdown: string, toolNames: readonly string[]): boolean {
  let prose = "";
  let at = 0;
  for (const block of findFencedBlocks(markdown)) {
    prose += markdown.slice(at, block.start);
    at = block.end;
  }
  prose += markdown.slice(at);
  prose = prose.replace(/`+[^`\n]*`+/g, "");
  if (TOOL_CALL_MARKUP.test(prose) || MIDDLEWARE_TOOL_TEXT.test(prose)) return true;
  // The tools' names are plain identifiers (read_file, grep, glob, list_dir): nothing to escape.
  const ownCall = new RegExp(`\\b(?:${toolNames.join("|")})\\((?:\\s*\\w+\\s*=|\\s*["'{\\[])`);
  return toolNames.length > 0 && ownCall.test(prose);
}
