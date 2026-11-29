import { blockCommentPieces, findReferences } from "./comment-references.mjs";

/**
 * Reports a comment that cites something outside the code: a decision record, a numbered
 * constraint, a plan, a task, a section of a design document, the hand-over notes, a date or
 * a testing session. Consecutive line comments are read as one comment, so a reference split
 * over two lines is found too.
 *
 * @type {import("eslint").Rule.RuleModule}
 */
const noDocumentReferences = {
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Disallow comments that cite documents, dates or testing sessions outside the code",
    },
    schema: [],
    messages: {
      reference:
        'This comment cites {{what}} ("{{match}}"). Say what the code does and why in the comment\'s own words.',
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;
    return {
      Program() {
        for (const pieces of commentGroups(sourceCode)) {
          for (const reference of findReferences(pieces)) {
            context.report({
              loc: {
                start: sourceCode.getLocFromIndex(reference.start),
                end: sourceCode.getLocFromIndex(reference.end),
              },
              messageId: "reference",
              data: { what: reference.what, match: reference.match },
            });
          }
        }
      },
    };
  },
};

/**
 * Every comment of the file as the pieces findReferences reads: a block comment alone, and
 * line comments on consecutive lines together.
 *
 * @param {import("eslint").SourceCode} sourceCode
 */
function commentGroups(sourceCode) {
  /** @type {import("./comment-references.mjs").CommentPiece[][]} */
  const groups = [];
  /** @type {import("estree").Comment | undefined} */
  let previous;
  for (const comment of sourceCode.getAllComments()) {
    if (comment.type === "Block") {
      groups.push(blockCommentPieces(comment.value, comment.range[0] + 2));
      previous = undefined;
      continue;
    }
    if (comment.type !== "Line") continue;
    const piece = { text: comment.value, start: comment.range[0] + 2 };
    const between = previous ? sourceCode.text.slice(previous.range[1], comment.range[0]) : "";
    if (previous && /^[ \t]*\r?\n[ \t]*$/.test(between)) groups[groups.length - 1].push(piece);
    else groups.push([piece]);
    previous = comment;
  }
  return groups;
}

export default {
  meta: { name: "clavis" },
  rules: { "no-document-references": noDocumentReferences },
};
