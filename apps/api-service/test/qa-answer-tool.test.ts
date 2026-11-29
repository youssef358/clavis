import { asSchema } from "ai";
import { describe, expect, it } from "vitest";
import {
  ANSWER_INPUT_JSON_SCHEMA,
  ANSWER_TOOL_NAME,
  createAnswerTool,
  readAnswerInput,
} from "../src/qa/answer-tool.js";

describe("the answer tool", () => {
  it("has no execute, so a call to it ends the agent's loop", () => {
    expect(ANSWER_TOOL_NAME).toBe("answer");
    expect(createAnswerTool().execute).toBeUndefined();
  });

  it("gives the model a schema that describes every entry exactly", async () => {
    const schema = await asSchema(createAnswerTool().inputSchema).jsonSchema;
    expect(schema).toBe(ANSWER_INPUT_JSON_SCHEMA);
    expect(schema).toMatchObject({
      required: ["markdown", "files", "wikiPages"],
      properties: {
        files: { items: { required: ["path", "startLine", "endLine"] } },
        wikiPages: { items: { required: ["slug"] } },
      },
    });
  });

  it("accepts any entries in files and wikiPages, and requires only markdown", async () => {
    const validate = asSchema(createAnswerTool().inputSchema).validate;
    if (validate === undefined) throw new Error("the answer tool validates its input");

    expect(
      await validate({ markdown: "42.", files: [{ path: 1 }], wikiPages: ["overview"] }),
    ).toEqual({
      success: true,
      value: { markdown: "42.", files: [{ path: 1 }], wikiPages: ["overview"] },
    });
    expect(await validate({ markdown: "42." })).toEqual({
      success: true,
      value: { markdown: "42.", files: [], wikiPages: [] },
    });
    for (const input of [{ files: [] }, { markdown: 42 }, "42.", null, [{ markdown: "42." }]]) {
      expect(await validate(input), JSON.stringify(input)).toMatchObject({ success: false });
    }
  });

  it("reads files and wiki pages that are not arrays as none", () => {
    expect(readAnswerInput({ markdown: "", files: "src/a.ts", wikiPages: { slug: "x" } })).toEqual({
      markdown: "",
      files: [],
      wikiPages: [],
    });
  });
});
