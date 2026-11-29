import { findFencedBlocks } from "../markdown/fences.js";
import { normalizeCommitSha } from "../wiki/identity.js";
import type { Citation, Outline, PageRecord } from "../wiki/types.js";
import { sanitizeInternalLinks } from "./links.js";

/** No slug is known, so sanitizeInternalLinks turns every page link it sees into its text. */
const NO_PAGES: ReadonlySet<string> = new Set();

/** A line of page text that would read as one of llms-full.txt's page markers. */
const MARKER_LIKE_LINE = /^<!-- page:/gm;

/** The fence that opens a fenced code block, with its indentation. */
const OPENING_FENCE = /^[ \t]*(?:`{3,}|~{3,})/;

/**
 * llms.txt for a Wiki Revision, in the https://llmstxt.org layout: an H1 naming the repository,
 * a blockquote with the Overview page's summary, a plain paragraph naming the commit, then one H2
 * file list linking every page in outline order (Overview and Architecture first) with its
 * summary as the "when to read it" note.
 *
 * Links are `./<slug>.md`: the wiki serves each page's markdown there, the ".md version of a page"
 * llmstxt.org recommends. Every entry stays on one line and a title's square brackets become
 * parentheses, because the reference parser (AnswerDotAI/llms-txt) reads an entry as one line
 * and a link's text as `[^\]]+`. The commit is not in the blockquote: that parser keeps only the
 * blockquote's first line, as the summary. The blockquote is left out when there is no Overview
 * summary: only the H1 is required, and an invented summary would be worse than none.
 *
 * The file-list entries are the only page links the file carries. A page link the model wrote
 * into a summary is reduced to its text, so it can never name a page that was dropped or never
 * existed, and publish validation checks every page link llms.txt has.
 */
export function buildLlmsTxt(input: {
  repoFullName: string;
  commitSha: string;
  outline: Outline;
}): string {
  const overview = input.outline.pages.find((page) => page.kind === "overview");
  const summary = plainText(overview?.summary ?? "");
  const entries = input.outline.pages.map((page) => {
    const link = `- [${linkText(page.title, page.slug)}](./${page.slug}.md)`;
    const notes = plainText(page.summary);
    return notes === "" ? link : `${link}: ${notes}`;
  });
  return [
    `# ${input.repoFullName}`,
    "",
    ...(summary === "" ? [] : [`> ${summary}`, ""]),
    `${provenance(input.commitSha)} Each link below is one page of the wiki, as markdown.`,
    "",
    "## Pages",
    "",
    ...entries,
    "",
  ].join("\n");
}

/**
 * llms-full.txt: the whole Wiki Revision in one file, for an agent that wants everything at once.
 * llmstxt.org defines only llms.txt; "-full" is the common name for the concatenation.
 *
 * Layout: an H1 naming the repository and a paragraph naming the commit, then every page in
 * position order. Each page opens with a `<!-- page: <slug> -->` line, invisible when the file is
 * rendered as markdown; a program splits the file on those lines. Then comes the page's markdown
 * as stored (it starts with the page's own `# Title`), then a "Sources:" list of its Citations as
 * `path:start-end` (`path:line` for a single line). A page without Citations has no list.
 *
 * Two repairs keep the pages apart. A page line that starts like a marker gets a space
 * (`<!-- page :`), so only this file's own markers split it. A fence the page leaves open is
 * closed, or every later page would render as code.
 */
export function buildLlmsFullTxt(input: {
  repoFullName: string;
  commitSha: string;
  pages: PageRecord[];
}): string {
  // Array.prototype.sort is stable, so pages that share a position keep their given order.
  const pages = [...input.pages].sort((a, b) => a.position - b.position);
  const sections = pages.map((page) => {
    const parts = [`<!-- page: ${page.slug} -->`, pageBody(page.markdown)];
    if (page.citations.length > 0) {
      const sources = page.citations.map((citation) => `- ${inlineCode(formatCitation(citation))}`);
      parts.push(["Sources:", "", ...sources].join("\n"));
    }
    return parts.join("\n\n");
  });
  const header = [
    `# ${input.repoFullName}`,
    `${provenance(input.commitSha)} Every page follows in reading order; each starts with a ` +
      "`<!-- page: <slug> -->` line and ends with the sources it cites.",
  ];
  return `${[...header, ...sections].join("\n\n")}\n`;
}

/** Which commit the wiki describes; normalizeCommitSha refuses anything but a full SHA. */
function provenance(commitSha: string): string {
  return `Wiki generated from commit \`${normalizeCommitSha(commitSha).slice(0, 7)}\`.`;
}

/**
 * A page's markdown as llms-full.txt carries it: trimmed, with no line that reads as a page
 * marker, and with a fence it leaves open closed by the same fence at the same indentation.
 * findFencedBlocks decides what is a fence, so this agrees with the Mermaid validator and the link
 * sanitiser. A fence opened after a list or blockquote marker is left alone: CommonMark
 * ends it with its container, at the blank line and marker that follow the page.
 */
function pageBody(markdown: string): string {
  const body = markdown.trim().replace(MARKER_LIKE_LINE, "<!-- page :");
  // A probe line after the body is content of a fence that is still open, so that block ends
  // past the body; a closed fence ends inside it.
  const last = findFencedBlocks(`${body}\n.`).at(-1);
  if (last === undefined || last.end <= body.length) return body;
  const fence = OPENING_FENCE.exec(body.slice(last.start))?.[0];
  return fence === undefined ? body : `${body}\n${fence}`;
}

function formatCitation(citation: Citation): string {
  const { path, startLine, endLine } = citation;
  return startLine === endLine ? `${path}:${startLine}` : `${path}:${startLine}-${endLine}`;
}

/** Model-written text on one line: a newline would end a list entry or the blockquote. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** A model-written summary as llms.txt prose: its page links reduced to their text, one line. */
function plainText(text: string): string {
  return oneLine(sanitizeInternalLinks(text, NO_PAGES));
}

/**
 * A model-written title as link text. Square brackets become parentheses (the reference parser
 * reads link text as `[^\]]+`), and a backslash or backtick is escaped: rendered as markdown, an
 * unescaped backtick can open a code span that swallows the closing bracket, and a backslash can
 * escape the bracket itself. Either way the entry would no longer be a link.
 */
function linkText(title: string, slug: string): string {
  const text = oneLine(title).replace(/\[/g, "(").replace(/\]/g, ")").replace(/[\\`]/g, "\\$&");
  return text === "" ? slug : text;
}

/**
 * A code span that survives backticks in its text (a path may legally contain one): CommonMark
 * closes a span only on a backtick run of the opening run's length, so the fence is one longer
 * than the longest run inside, padded with a space when the text starts or ends with a backtick.
 */
function inlineCode(text: string): string {
  const longestRun = Math.max(0, ...Array.from(text.matchAll(/`+/g), (match) => match[0].length));
  const fence = "`".repeat(longestRun + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}
