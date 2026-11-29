import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import { wrapLanguageModel, type LanguageModelMiddleware } from "ai";
import type { ModelFactory } from "./models.js";

type CallOptions = Parameters<NonNullable<LanguageModelMiddleware["transformParams"]>>[0]["params"];
type PromptMessage = CallOptions["prompt"][number];
type ToolResultOutput = Extract<
  Extract<PromptMessage, { role: "tool" }>["content"][number],
  { type: "tool-result" }
>["output"];

/** A tool result as the text a model reads. */
function resultText(output: ToolResultOutput): string {
  switch (output.type) {
    case "text":
    case "error-text":
      return output.value;
    case "json":
    case "error-json":
      return JSON.stringify(output.value);
    case "content":
      return output.value
        .map((part) => (part.type === "text" ? part.text : `[${part.type}]`))
        .join("\n");
    default:
      return `[${output.type}]`;
  }
}

/**
 * Bedrock's Converse API has no "none" tool choice, and refuses a conversation that
 * holds tool calls and results unless tools are defined. @ai-sdk/amazon-bedrock maps
 * toolChoice "none" to "send no tools", then deletes the conversation's tool calls and
 * results to satisfy Bedrock, so the page agent's last, tools-off step would write from
 * nothing it read (an empty answer, or an invented library). On such a call this
 * middleware rewrites the tool calls and results as text and sends no tools; the model
 * still reads every result. Every other call passes through unchanged.
 */
export const toolHistoryAsText: LanguageModelMiddleware = {
  specificationVersion: "v4",
  transformParams: ({ params }) => {
    if (params.toolChoice?.type !== "none") return Promise.resolve(params);
    const prompt = params.prompt.map((message): PromptMessage => {
      if (message.role === "assistant") {
        return {
          ...message,
          content: message.content.map((part) =>
            part.type === "tool-call"
              ? {
                  type: "text" as const,
                  text: `[called ${part.toolName} with ${JSON.stringify(part.input)}]`,
                }
              : part,
          ),
        };
      }
      if (message.role === "tool") {
        return {
          role: "user",
          content: message.content.flatMap((part) =>
            part.type === "tool-result"
              ? [
                  {
                    type: "text" as const,
                    text: `[result of ${part.toolName}]\n${resultText(part.output)}`,
                  },
                ]
              : [],
          ),
        };
      }
      return message;
    });
    return Promise.resolve({ ...params, prompt, tools: undefined, toolChoice: undefined });
  },
};

/**
 * PLATFORM_LLM_PROVIDER=bedrock: the Platform Key's models on Amazon Bedrock,
 * through the Converse API with a long-term Bedrock API key, which works only in the
 * Region it was created in.
 *
 * - An empty key is refused here: @ai-sdk/amazon-bedrock treats a missing key as "read
 *   AWS_BEARER_TOKEN_BEDROCK, else sign with AWS_ACCESS_KEY_ID", which would call
 *   Bedrock on whatever credentials the machine happens to hold.
 * - Every model is wrapped in toolHistoryAsText.
 * - The factory keeps ModelFactory's shape, so the activities need no Bedrock-specific code.
 */
export function createBedrockModelFactory(options: {
  region: string;
  fetch?: typeof globalThis.fetch;
}): ModelFactory {
  return (modelId, apiKey) => {
    if (typeof apiKey !== "string" || apiKey.trim() === "") {
      throw new Error(`Refusing to build Bedrock model ${modelId} without an API key.`);
    }
    if (modelId.trim() === "") {
      throw new Error("Refusing to build a Bedrock model without a model id.");
    }
    const bedrock = createAmazonBedrock({ apiKey, region: options.region, fetch: options.fetch });
    return wrapLanguageModel({ model: bedrock(modelId), middleware: toolHistoryAsText });
  };
}
