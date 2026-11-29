import type { StepResult, ToolSet } from "ai";

/**
 * Characters per token when estimating the size of tool results before the model has counted
 * them. Source code runs at 3–4; the low end makes the estimate err towards stopping early.
 */
const CHARS_PER_TOKEN = 3;

/**
 * The size, in tokens, of the prompt the next step of an agent loop would send: the last
 * prompt, plus what the model answered to it and the tool results it got back, both of which the
 * next call carries on top. The tools answer with text the model has not counted yet, so it is
 * estimated. The page agent and the answer agent compare it with their soft prompt caps.
 */
export function nextPromptTokens(steps: ReadonlyArray<StepResult<ToolSet>>): number {
  const last = steps.at(-1);
  if (last === undefined) return 0;
  const resultChars = last.toolResults.reduce(
    (sum, toolResult) =>
      sum + (typeof toolResult.output === "string" ? toolResult.output.length : 0),
    0,
  );
  return (
    (last.usage.inputTokens ?? 0) +
    (last.usage.outputTokens ?? 0) +
    Math.ceil(resultChars / CHARS_PER_TOKEN)
  );
}
