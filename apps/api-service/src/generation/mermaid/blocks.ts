import { findFencedBlocks, type FencedBlock } from "../../markdown/fences.js";

/** A ```mermaid (or ~~~mermaid) fence; offsets as in FencedBlock. */
export interface MermaidBlock {
  source: string;
  start: number;
  end: number;
}

/**
 * Whether a fence holds a Mermaid diagram. The match ignores case: a renderer that accepts
 * ```Mermaid must not receive a diagram that skipped validation.
 */
export function isMermaidFence(block: FencedBlock): boolean {
  return block.language === "mermaid";
}

/** The Mermaid diagrams in a page. */
export function findMermaidBlocks(markdown: string): MermaidBlock[] {
  return findFencedBlocks(markdown)
    .filter(isMermaidFence)
    .map(({ source, start, end }) => ({ source, start, end }));
}

/**
 * A ```mermaid fence around `source`. The opening line starts with `openingPrefix` and every other
 * line with `linePrefix`, so a fence rewritten in place stays inside its blockquote or list item.
 * The fence is longer than any backtick run in the diagram, so diagram text can never close it
 * early.
 */
export function fenceMermaid(source: string, linePrefix = "", openingPrefix = linePrefix): string {
  const longestRun = Math.max(0, ...(source.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return [
    `${openingPrefix}${fence}mermaid`,
    ...source.split("\n").map((line) => linePrefix + line),
    linePrefix + fence,
  ].join("\n");
}
