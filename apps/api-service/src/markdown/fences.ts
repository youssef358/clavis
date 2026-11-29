/** A fenced code block, as a CommonMark renderer reads one. */
export interface FencedBlock {
  /** The info string's first word, lower-cased ("" when there is none). */
  language: string;
  /** The content: LF line endings, container markers and the fence's indentation removed, and
   *  no final newline. */
  source: string;
  /** [start, end) of the whole block: from the opening line's start (container markers included)
   *  to the end of its last line, excluding the line terminator. The last line is the closing
   *  fence, or the last content line when the document or the fence's blockquote ends first. */
  start: number;
  end: number;
  /** What precedes the fence characters on the opening line, e.g. "> ", "- ", "1. ", "  ". */
  openingPrefix: string;
  /** What every later line of the block starts with: the same blockquote markers, list markers
   *  turned into spaces, and the fence's indentation, e.g. "> ", "  ", ">    ". */
  linePrefix: string;
}

// A fence may sit inside containers, and the renderer shows it as a code block (a diagram, for
// ```mermaid) all the same, so the finder must see it too: otherwise an invalid diagram would skip
// validation, and the checks that read only prose would read code as prose.
// - Blockquotes (`> `, nested `> > `): every line of the fence carries the markers. A line without
//   them ends the blockquote, and the fence with it (CommonMark; marked, mermaid's own Markdown
//   library, agrees); a blank line does too.
// - A list item whose first block is the fence (`- ```mermaid`, `1. ```mermaid`): later lines are
//   indented by the marker's width. A less-indented line stays in the fence, as marked reads it.
// - Indentation: any amount, beyond CommonMark's three spaces, because a fence inside a list item
//   sits deeper and still renders as a code block. The price: a top-level fence indented four or
//   more spaces is really an indented code block that shows the fence's text literally, yet it is
//   read as a fence. For ```mermaid that is over-validation: it is validated, and repaired or
//   dropped when invalid, like any diagram. Validating too much keeps the guarantee that no invalid
//   diagram is stored; validating too little would break it. Pages are asked for fenced blocks, so
//   only a code example written as an indented block can be touched.
const CONTAINER_MARKER = /^[ \t]*(?:>[ \t]?|(?:[-+*]|\d{1,9}[.)])[ \t]+)/;
const QUOTE_MARKER = /^[ \t]*>[ \t]?/;
const OPENING_FENCE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
const CLOSING_FENCE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;

interface Line {
  text: string;
  start: number;
  /** Offset of the line terminator (or of the end of the document). */
  end: number;
}

type Container = { kind: "quote" } | { kind: "list"; width: number };

interface Opening {
  containers: Container[];
  openingPrefix: string;
  linePrefix: string;
  /** Width of the fence's own indentation, inside its containers. */
  indent: number;
  fenceChar: string;
  fenceLength: number;
  language: string;
}

function splitLines(markdown: string): Line[] {
  const lines: Line[] = [];
  const terminator = /\r\n|\n|\r/g;
  let start = 0;
  for (let match = terminator.exec(markdown); match; match = terminator.exec(markdown)) {
    lines.push({ text: markdown.slice(start, match.index), start, end: match.index });
    start = match.index + match[0].length;
  }
  if (start < markdown.length) {
    lines.push({ text: markdown.slice(start), start, end: markdown.length });
  }
  return lines;
}

/** Removes up to `width` leading spaces or tabs, as CommonMark does for an indented fence. */
function dedent(line: string, width: number): string {
  let cut = 0;
  while (cut < width && (line[cut] === " " || line[cut] === "\t")) cut++;
  return line.slice(cut);
}

/** The fence a line opens, with the containers it sits in, or null. */
function parseOpening(text: string): Opening | null {
  const containers: Container[] = [];
  let linePrefix = "";
  let rest = text;
  for (let marker = CONTAINER_MARKER.exec(rest); marker; marker = CONTAINER_MARKER.exec(rest)) {
    const [matched] = marker;
    if (matched.trimStart().startsWith(">")) {
      containers.push({ kind: "quote" });
      linePrefix += matched;
    } else {
      containers.push({ kind: "list", width: matched.length });
      linePrefix += " ".repeat(matched.length);
    }
    rest = rest.slice(matched.length);
  }

  const match = OPENING_FENCE.exec(rest);
  const indent = match?.[1];
  const fence = match?.[2];
  const info = match?.[3]?.trim();
  if (indent === undefined || fence === undefined || info === undefined) return null;
  // CommonMark: a backtick fence's info string cannot contain a backtick (that is inline code).
  if (fence.startsWith("`") && info.includes("`")) return null;
  return {
    containers,
    openingPrefix: text.slice(0, text.length - rest.length) + indent,
    linePrefix: linePrefix + indent,
    indent: indent.length,
    fenceChar: fence.charAt(0),
    fenceLength: fence.length,
    language: (info.split(/\s+/)[0] ?? "").toLowerCase(),
  };
}

/**
 * A later line of the fence with its containers' markers and the fence's indentation removed, or
 * null when the line is outside the fence's blockquote (which ends the fence).
 */
function lineInside(text: string, opening: Opening): string | null {
  let rest = text;
  for (const container of opening.containers) {
    if (container.kind === "quote") {
      const marker = QUOTE_MARKER.exec(rest);
      if (marker === null) return null;
      rest = rest.slice(marker[0].length);
    } else {
      rest = dedent(rest, container.width);
    }
  }
  return dedent(rest, opening.indent);
}

function closes(line: string, opening: Opening): boolean {
  const closing = CLOSING_FENCE.exec(line)?.[1];
  return (
    closing !== undefined &&
    closing.startsWith(opening.fenceChar) &&
    closing.length >= opening.fenceLength
  );
}

/**
 * Every fenced code block in a Markdown document, in order. Fences are tracked whatever their
 * language, so a ```mermaid shown as an example inside a longer ```` fence is content, not a
 * diagram — exactly as the renderer will see it. An unclosed fence runs to the end of the
 * document (or of its blockquote), as in CommonMark.
 */
export function findFencedBlocks(markdown: string): FencedBlock[] {
  const lines = splitLines(markdown);
  const blocks: FencedBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const first = lines[index];
    index++;
    const opening = first === undefined ? null : parseOpening(first.text);
    if (first === undefined || opening === null) continue;

    const content: string[] = [];
    let end = first.end;
    for (let line = lines[index]; line !== undefined; line = lines[index]) {
      const inside = lineInside(line.text, opening);
      // The blockquote ended, and the fence with it; the line is read again on its own.
      if (inside === null) break;
      index++;
      end = line.end;
      if (closes(inside, opening)) break;
      content.push(inside);
    }
    blocks.push({
      language: opening.language,
      source: content.join("\n"),
      start: first.start,
      end,
      openingPrefix: opening.openingPrefix,
      linePrefix: opening.linePrefix,
    });
  }
  return blocks;
}
