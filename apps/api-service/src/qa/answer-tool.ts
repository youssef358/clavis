import { jsonSchema, tool, type JSONSchema7, type Tool } from "ai";

/** The name of the tool the answer agent finishes with. */
export const ANSWER_TOOL_NAME = "answer";

/**
 * The answer tool's input once validated: the answer's Markdown, and the entries the model
 * named in `files` and `wikiPages`, unchecked (relied-on.ts checks them one by one against
 * what the agent read).
 */
export interface AnswerInput {
  markdown: string;
  files: unknown[];
  wikiPages: unknown[];
}

/**
 * The schema the model is given: every field and entry described exactly, so a model writes
 * them well. What is accepted is looser (readAnswerInput).
 */
export const ANSWER_INPUT_JSON_SCHEMA: JSONSchema7 = {
  type: "object",
  properties: {
    markdown: {
      type: "string",
      description: "The whole answer, in Markdown, as the member reads it.",
    },
    files: {
      type: "array",
      description:
        "The line ranges of the files you read with read_file that the answer rests on, the " +
        "most important first.",
      items: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "The file's path relative to the repository root, as read_file took it.",
          },
          startLine: { type: "integer", minimum: 1, description: "The range's first line." },
          endLine: { type: "integer", minimum: 1, description: "The range's last line." },
        },
        required: ["path", "startLine", "endLine"],
        additionalProperties: false,
      },
    },
    wikiPages: {
      type: "array",
      description: "The wiki pages you read with read_wiki_page that the answer rests on.",
      items: {
        type: "object",
        properties: { slug: { type: "string", description: "The page's slug." } },
        required: ["slug"],
        additionalProperties: false,
      },
    },
  },
  required: ["markdown", "files", "wikiPages"],
  additionalProperties: false,
};

/**
 * The answer tool's input, or null when it has no `markdown` string. Only `markdown` is
 * required: `files` and `wikiPages` that are missing or not arrays read as empty, and their
 * entries are kept whatever they hold, so one malformed entry is dropped later rather than
 * failing the whole answer.
 */
export function readAnswerInput(value: unknown): AnswerInput | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (typeof input.markdown !== "string") return null;
  return {
    markdown: input.markdown,
    files: Array.isArray(input.files) ? (input.files as unknown[]) : [],
    wikiPages: Array.isArray(input.wikiPages) ? (input.wikiPages as unknown[]) : [],
  };
}

/**
 * The tool the answer agent finishes with. It has no `execute`: the AI SDK ends the loop on
 * a call to it, and the answerer streams its `markdown` to the member as the answer's text
 * (answer-stream.ts). A call whose input has no `markdown` is an invalid tool call.
 */
export function createAnswerTool(): Tool<AnswerInput, never> {
  return tool({
    description:
      "Give the member your answer. Call it once, when you have read what the question " +
      "needs: markdown is the whole answer, and files and wikiPages the code ranges and wiki " +
      "pages you read that it rests on.",
    inputSchema: jsonSchema<AnswerInput>(ANSWER_INPUT_JSON_SCHEMA, {
      validate: (value) => {
        const input = readAnswerInput(value);
        return input === null
          ? { success: false, error: new Error("the answer needs its markdown, as a string") }
          : { success: true, value: input };
      },
    }),
  });
}
