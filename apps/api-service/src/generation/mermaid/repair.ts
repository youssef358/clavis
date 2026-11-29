import { generateText, type LanguageModel } from "ai";
import { toTokenUsage, type TokenUsage } from "../../llm/usage.js";
import { findFencedBlocks, type FencedBlock } from "../../markdown/fences.js";
import { fenceMermaid, isMermaidFence } from "./blocks.js";
import type { MermaidValidator } from "./validator.js";

/** Asks for a corrected diagram; the page agent supplies one built on its own model. */
export type MermaidRepair = (source: string, error: string) => Promise<string>;

const DEFAULT_MAX_ROUNDS = 2;

/** Up to `maxRounds` repair attempts, each fed the previous attempt and its own parser error. */
async function attemptRepair(
  source: string,
  error: string,
  opts: { validator: MermaidValidator; repair: MermaidRepair; maxRounds: number },
): Promise<string | null> {
  let candidate = source;
  let problem = error;
  for (let round = 1; round <= opts.maxRounds; round++) {
    candidate = (await opts.repair(candidate, problem)).trimEnd();
    const verdict = await opts.validator.validate(candidate);
    if (verdict.ok) return candidate;
    problem = verdict.error;
  }
  return null;
}

function lineTerminatorAt(text: string, offset: number): number {
  if (text.startsWith("\r\n", offset)) return 2;
  return text[offset] === "\n" || text[offset] === "\r" ? 1 : 0;
}

/** A line holding only whitespace and blockquote markers: a blank line in its blockquote. */
const BLANK_LINE = /^[ \t>]*$/;

function quoteDepth(line: string): number {
  return line.split(">").length - 1;
}

/**
 * Where the text after a dropped fence resumes: past the closing line's terminator and, when a
 * blank line of the same blockquote depth stands on each side of the fence, past the one after
 * it too, so removing a diagram leaves a single blank line between the paragraphs it separated.
 */
function resumeAfterDrop(markdown: string, block: FencedBlock): number {
  const afterFence = block.end + lineTerminatorAt(markdown, block.end);
  if (afterFence >= markdown.length) return afterFence;
  const before = markdown.slice(0, block.start).replace(/(\r\n|\n|\r)$/, "");
  const previous = before.slice(Math.max(before.lastIndexOf("\n"), before.lastIndexOf("\r")) + 1);
  const next = /^[^\r\n]*/.exec(markdown.slice(afterFence))?.[0] ?? "";
  const blankAround =
    BLANK_LINE.test(previous) && BLANK_LINE.test(next) && quoteDepth(previous) === quoteDepth(next);
  if (!blankAround) return afterFence;
  const nextEnd = afterFence + next.length;
  return nextEnd + lineTerminatorAt(markdown, nextEnd);
}

/**
 * Makes every Mermaid diagram in a page valid or removes it, so invalid Mermaid never reaches the
 * database. Each ```mermaid fence findMermaidBlocks would find, inside blockquotes and list items
 * too, is validated; an invalid one gets up to `maxRounds` (default 2) repair attempts, each
 * re-validated. A repaired diagram is written back in place, inside the same blockquote or list
 * item. A diagram still invalid after the last round is removed with its fence (and, for a fence
 * on a list marker's line, with that marker) while the rest of the page stays. Valid diagrams are
 * left byte-for-byte as they were. A repair call that throws (the model is down, the key was
 * revoked) propagates: that is the activity's failure to classify, not a reason to drop the
 * diagram. So does MermaidValidatorUnavailableError.
 */
export async function repairMermaid(
  markdown: string,
  opts: { validator: MermaidValidator; repair: MermaidRepair; maxRounds?: number },
): Promise<{ markdown: string; repaired: number; dropped: number }> {
  const maxRounds = opts.maxRounds ?? DEFAULT_MAX_ROUNDS;
  let output = "";
  let cursor = 0;
  let repaired = 0;
  let dropped = 0;

  for (const block of findFencedBlocks(markdown).filter(isMermaidFence)) {
    const verdict = await opts.validator.validate(block.source);
    if (verdict.ok) continue;

    const fixed = await attemptRepair(block.source, verdict.error, {
      validator: opts.validator,
      repair: opts.repair,
      maxRounds,
    });
    output += markdown.slice(cursor, block.start);
    if (fixed === null) {
      cursor = resumeAfterDrop(markdown, block);
      dropped++;
    } else {
      output += fenceMermaid(fixed, block.linePrefix, block.openingPrefix);
      cursor = block.end;
      repaired++;
    }
  }

  return { markdown: output + markdown.slice(cursor), repaired, dropped };
}

const REPAIR_INSTRUCTIONS = [
  "TASK: repair-mermaid",
  "You fix Mermaid diagrams that the Mermaid parser rejected.",
  "Reply with the corrected diagram in a single ```mermaid fenced block and nothing else.",
  "Keep the diagram's meaning, nodes and labels; change only what the parser error points at.",
  "Use only flowchart, sequenceDiagram, classDiagram, stateDiagram-v2 or erDiagram.",
  'Wrap any label that contains punctuation, brackets or quotes in double quotes, like A["load (cache)"].',
  "Do not use HTML, click handlers, %%{init}%% directives or styling.",
].join("\n");

/** The diagram in a model's reply: its ```mermaid fence, else its first fence, else the reply. */
export function extractDiagram(reply: string): string {
  const fences = findFencedBlocks(reply);
  const chosen = fences.find(isMermaidFence) ?? fences[0];
  return (chosen ? chosen.source : reply).trim();
}

/**
 * A MermaidRepair that asks `model` for the fix. Like every model call in the product it makes
 * exactly one attempt (maxRetries: 0): Temporal's RetryPolicy is the only retry layer. `onUsage`
 * receives each call's token usage, so the page agent can add repairs to the page's cost. A reply
 * whose finish reason is not "stop" was cut off: the call reports its usage, then throws a plain
 * Error, and the activity is retried.
 */
export function createLlmMermaidRepairer(
  model: LanguageModel,
  abortSignal?: AbortSignal,
  onUsage?: (usage: TokenUsage) => void,
): MermaidRepair {
  return async (source, error) => {
    const result = await generateText({
      model,
      maxRetries: 0,
      abortSignal,
      instructions: REPAIR_INSTRUCTIONS,
      prompt: [
        "The Mermaid parser rejected this diagram.",
        "",
        "Parser error:",
        error,
        "",
        "Diagram:",
        fenceMermaid(source),
      ].join("\n"),
    });
    onUsage?.(toTokenUsage(result.usage));
    // Only "stop" is a finished reply. OpenRouter reports an upstream that broke off mid-answer as
    // a 200 with finish reason "other", and a cut-off diagram can still parse. A plain
    // Error is not the AI SDK's, so the activity rethrows it unchanged and Temporal retries.
    if (result.finishReason !== "stop") {
      const raw = result.rawFinishReason === undefined ? "" : ` (raw "${result.rawFinishReason}")`;
      throw new Error(
        `The Mermaid repair call ended with finish reason "${result.finishReason}"${raw}, not "stop": the diagram may be unfinished.`,
      );
    }
    return extractDiagram(result.text);
  };
}
