// Comments explain the code in their own words. A comment that points at a document kept
// beside the code (a decision record, a numbered constraint, a plan or a task, a section of a
// design document, the hand-over notes), at a date or at a testing session only makes sense
// to someone who has read that document, and it goes stale when the document changes.
//
// The ESLint rule in eslint-plugin.mjs and the script in check-comments.mjs both read comments
// through this module. Each pattern is narrow enough that ordinary words ("a query plan", "a
// UNIQUE constraint", "the repository owner", "pages.spec.ts") never match.

/** @typedef {{ pattern: RegExp, what: string }} ReferencePattern */

/** @type {ReferencePattern[]} */
export const REFERENCE_PATTERNS = [
  { pattern: /\bADRs?(?:\s+\d+)?\b/, what: "an architecture decision record" },
  { pattern: /\b[Cc]onstraints?\s+#?\d+/, what: "a numbered constraint" },
  { pattern: /\b(?:Plan|Task)\s+\d+/, what: "a plan or a task" },
  { pattern: /\bAmendments?\s+\d+/, what: "an amendment to a plan" },
  { pattern: /\bdecisions?\s+#?\d+\b(?!-)/i, what: "a numbered decision" },
  { pattern: /\bowner(?:'s)?\s+decisions?\b/i, what: "an owner's decision" },
  // A section of a design document; a section of an RFC is a public standard and stays.
  { pattern: /(?<!\bRFC\s?\d+\s?)§\s*\d+/, what: "a section of a design document" },
  { pattern: /\bHANDOFF\b/, what: "the hand-over notes" },
  { pattern: /\bCONTEXT\.md\b/, what: "the glossary" },
  {
    // docs/… as a path in this repository, not inside a URL or another path.
    pattern:
      /(?<![\w./-])docs\/[\w./-]*\.md\b|(?<![\w./-])docs\/(?:adr|brand|plans|specs|superpowers)\b/,
    what: "a project document",
  },
  { pattern: /\bQA\b/, what: "a testing session" },
  {
    // A date that records when something was seen or decided. A date the code handles
    // ("Date.parse rolls 2026-02-31 over") or a timestamp ("2026-11-08T10:00Z") stays.
    pattern:
      /(?:(?<=\()|\b(?:decided|decision|measured|seen|found|observed|noted|recorded|as of|since|until|on)\s+)\d{4}-\d{2}-\d{2}\b(?!T)/i,
    what: "a date",
  },
  { pattern: /\b(?:PR|pull request)\s*#\d+/i, what: "a pull request" },
  { pattern: /\broadmap\b/i, what: "the roadmap" },
];

/**
 * @typedef {{ text: string, start: number }} CommentPiece
 * One line of comment text without its markers, and the offset of its first character in
 * the file.
 */

/**
 * @typedef {{ start: number, end: number, match: string, what: string }} Reference
 * A reference found in the comment, with its offsets in the file.
 */

/**
 * The references in one comment, given as consecutive pieces. The pieces are joined with a
 * space, so a reference split over two lines ("constraint" at the end of one, "12" at the
 * start of the next) is still found.
 *
 * @param {CommentPiece[]} pieces
 * @returns {Reference[]}
 */
export function findReferences(pieces) {
  let text = "";
  /** @type {number[]} */
  const offsets = [];
  for (const piece of pieces) {
    if (text.length > 0) {
      text += " ";
      offsets.push(offsets[offsets.length - 1] ?? piece.start);
    }
    for (let i = 0; i < piece.text.length; i++) {
      text += piece.text[i];
      offsets.push(piece.start + i);
    }
  }

  /** @type {Reference[]} */
  const found = [];
  for (const { pattern, what } of REFERENCE_PATTERNS) {
    const global = new RegExp(pattern.source, `${pattern.flags}g`);
    for (const match of text.matchAll(global)) {
      const first = match.index;
      const last = first + match[0].length - 1;
      const words = match[0].replace(/\s+/g, " ");
      found.push({ start: offsets[first], end: offsets[last] + 1, match: words, what });
    }
  }
  return found.sort((a, b) => a.start - b.start);
}

/**
 * The lines of a block comment's body (the text between its opening and closing markers) as
 * pieces, each without the indentation and the leading "*" of a JSDoc-style comment.
 *
 * @param {string} body
 * @param {number} start the offset of the body's first character in the file
 * @returns {CommentPiece[]}
 */
export function blockCommentPieces(body, start) {
  /** @type {CommentPiece[]} */
  const pieces = [];
  let offset = start;
  for (const line of body.split("\n")) {
    const prefix = /^[ \t]*\*?[ \t]?/.exec(line)?.[0] ?? "";
    const text = line.slice(prefix.length).replace(/\r$/, "");
    if (text.trim().length > 0) pieces.push({ text, start: offset + prefix.length });
    offset += line.length + 1;
  }
  return pieces;
}

/** How comments are written in a file ESLint does not lint, or null when it is not checked. */
export function commentSyntax(path) {
  const name = path.split("/").pop() ?? path;
  if (/\.ya?ml$/.test(name) || /^Dockerfile/.test(name) || /\.dockerignore$/.test(name)) {
    return "hash";
  }
  if (/^\.env/.test(name) || /^\.(gitignore|prettierignore|gitattributes)$/.test(name)) {
    return "hash";
  }
  if (path.startsWith(".husky/") || /\.sh$/.test(name)) return "hash";
  if (/\.sql$/.test(name)) return "sql";
  if (/\.css$/.test(name)) return "css";
  return null;
}

/**
 * The comments of a file ESLint does not lint, each as the pieces findReferences reads.
 * Consecutive line comments form one comment. "#" starts a comment at the start of a line or
 * after whitespace; "--" in SQL; "/* … *\/" in SQL and CSS. Quotes are not parsed, so a "#"
 * inside a quoted YAML value reads as a comment too.
 *
 * @param {"hash" | "sql" | "css"} syntax
 * @param {string} text
 * @returns {CommentPiece[][]}
 */
export function commentsOf(syntax, text) {
  /** @type {CommentPiece[][]} */
  const comments = [];
  /** @type {CommentPiece[]} */
  let run = [];
  const endRun = () => {
    if (run.length > 0) comments.push(run);
    run = [];
  };

  const lineMarker = syntax === "hash" ? /(?:^|\s)#/ : syntax === "sql" ? /--/ : null;
  let offset = 0;
  let inBlock = false;
  /** @type {number} */
  let blockStart = 0;

  for (const rawLine of text.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    let lineComment = null;

    if (syntax !== "hash") {
      let cursor = 0;
      while (cursor <= line.length) {
        if (inBlock) {
          const close = line.indexOf("*/", cursor);
          if (close === -1) break;
          comments.push(blockCommentPieces(text.slice(blockStart, offset + close), blockStart));
          inBlock = false;
          cursor = close + 2;
          continue;
        }
        const open = line.indexOf("/*", cursor);
        const dash = lineMarker ? line.slice(cursor).search(lineMarker) : -1;
        const dashAt = dash === -1 ? -1 : cursor + dash;
        if (dashAt !== -1 && (open === -1 || dashAt < open)) {
          lineComment = { text: line.slice(dashAt + 2), start: offset + dashAt + 2 };
          break;
        }
        if (open === -1) break;
        inBlock = true;
        blockStart = offset + open + 2;
        cursor = open + 2;
      }
    } else {
      const hash = lineMarker?.exec(line);
      if (hash) {
        const at = hash.index + hash[0].length;
        lineComment = { text: line.slice(at), start: offset + at };
      }
    }

    if (lineComment && lineComment.text.trim().length > 0) run.push(lineComment);
    else endRun();
    offset += rawLine.length + 1;
  }
  endRun();
  if (inBlock) comments.push(blockCommentPieces(text.slice(blockStart), blockStart));
  return comments;
}
