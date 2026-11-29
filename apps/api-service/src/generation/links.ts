import { findFencedBlocks } from "../markdown/fences.js";

/**
 * Normalises the links a page agent wrote between wiki pages, so that every page link the wiki
 * carries either resolves or is plain text.
 *
 * Internal links are written `[text](./<slug>)`. A link that names a known slug as `(slug)`,
 * `(/slug)`, `(./slug)` or `(slug.md)` (also with a trailing `/`, a `#fragment` or a title, and
 * ignoring the slug's case) is rewritten to `(./slug)`, keeping the fragment and dropping the
 * title. Any other link that looks like a page link — no scheme, not an anchor, no `/` inside, and
 * no file extension except `.md` on a slug-shaped name — becomes its link text: it names a page
 * the outline does not have (or one that was dropped) and would render as a dead link.
 *
 * Left untouched: links with a scheme (https:, mailto:, …) and protocol-relative ones, anchors,
 * images, and links that look like repository files (`config.ts`, `docs/guide`, `README.md`).
 * Fenced code blocks (Mermaid included) and inline code spans are never rewritten: a snippet such
 * as `handlers[0](request)` is code, not a link.
 *
 * It reads a deliberate subset of CommonMark: inline links, whose text may hold brackets and
 * other links; fenced code (at any indentation, through findFencedBlocks); code spans; and
 * backslash escapes. Code spans, link text and titles end at a blank line. Indented code blocks,
 * reference links, autolinks and raw HTML are not recognised, so a `[x](y)` inside an unfenced
 * indented code block is read, and rewritten, as a link.
 *
 * The result is a fixed point: sanitising it again with the same slugs changes nothing, which is
 * how publish validation checks a page's links. One pass is not always enough, because
 * removing a link's brackets can join the text around it into a new link
 * (`[[a]](./gone)(storage)` becomes `[a](storage)`), so passes repeat until one changes nothing.
 * A page still changing after MAX_PASSES passes gets every `[` outside code escaped instead: it
 * keeps no links, so none can be dead. Each pass takes time linear in the page's length, however
 * many brackets, backticks or parentheses it holds.
 */
export function sanitizeInternalLinks(markdown: string, slugs: ReadonlySet<string>): string {
  const pages = new Map([...slugs].map((slug) => [slug.toLowerCase(), slug]));
  let current = markdown;
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const next = mapProse(current, (prose) => rewriteLinks(prose, pages));
    if (next === current) return current;
    current = next;
  }
  return mapProse(current, disableLinks);
}

/**
 * How many passes may run before a page's links are disabled. A real page settles in one pass
 * and the next confirms it; each link that a pass exposes costs one more.
 */
const MAX_PASSES = 4;

/** Unbalanced `(` a link destination may hold, as in cmark. */
const MAX_DESTINATION_DEPTH = 32;

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const FILE_EXTENSION = /\.[A-Za-z0-9]+$/;
const SLUG_SHAPE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** A blank line ends a paragraph, and with it any code span, link text or title. */
const BLANK_LINE = /\n[ \t]*\r?\n/g;

/** A `[` (or the `!` of a `![`) the scanner met in prose, and the link it opens, if any. */
interface Opener {
  at: number;
  image: boolean;
  link: InlineLink | null;
}

interface InlineLink {
  /** Offset of the closing `]`. */
  close: number;
  /** Offset just past the closing `)`. */
  end: number;
  /** The destination, without angle brackets or title. */
  destination: string;
}

type LinkTarget = { kind: "page"; href: string } | { kind: "text" } | { kind: "keep" };

/** Applies `rewrite` to each stretch of the page outside fenced code. */
function mapProse(markdown: string, rewrite: (prose: string) => string): string {
  let output = "";
  let cursor = 0;
  // The Mermaid validator's own fence reading, so the two always agree on what is code.
  for (const block of findFencedBlocks(markdown)) {
    output += rewrite(markdown.slice(cursor, block.start));
    output += markdown.slice(block.start, block.end);
    cursor = block.end;
  }
  return output + rewrite(markdown.slice(cursor));
}

/** One pass: each inline link in the prose rewritten, flattened or kept, as classify says. */
function rewriteLinks(prose: string, pages: ReadonlyMap<string, string>): string {
  // Links nest, so walking their openers in order with a stack of the links still open meets
  // every bracket in document order, and a link's text is cleaned in the same pass.
  let output = "";
  let cursor = 0;
  const open: Array<{ link: InlineLink; target: LinkTarget; image: boolean }> = [];
  let openImages = 0;
  const closeLink = () => {
    const entry = open.pop();
    if (entry === undefined) return;
    const { link, target, image } = entry;
    output += prose.slice(cursor, link.close);
    if (target.kind === "page") output += `](${target.href})`;
    if (target.kind === "keep") output += prose.slice(link.close, link.end);
    cursor = link.end;
    if (image) openImages -= 1;
  };
  for (const { at, image, link } of scanProse(prose, true)) {
    if (link === null) continue;
    while ((open.at(-1)?.link.end ?? Infinity) <= at) closeLink();
    // An image, and any link in its text, is left as it is.
    const target: LinkTarget =
      image || openImages > 0 ? { kind: "keep" } : classify(link.destination, pages);
    if (target.kind === "text") {
      output += prose.slice(cursor, at);
      cursor = at + 1;
    }
    open.push({ link, target, image });
    if (image) openImages += 1;
  }
  while (open.length > 0) closeLink();
  return output + prose.slice(cursor);
}

/** The prose with every `[` outside code escaped, so that it holds no link at all. */
function disableLinks(prose: string): string {
  let output = "";
  let cursor = 0;
  for (const { at, image } of scanProse(prose, false)) {
    const bracket = image ? at + 1 : at;
    output += `${prose.slice(cursor, bracket)}\\`;
    cursor = bracket;
  }
  return output + prose.slice(cursor);
}

/**
 * Every `[` and `![` in the prose outside code spans and escapes, in order, each with the inline
 * link it opens. A `]` closes the latest `[` still open in its paragraph, as in CommonMark; when
 * no destination follows the `]`, both are plain text. With `links` false no link is formed.
 */
function scanProse(prose: string, links: boolean): Opener[] {
  const openers: Opener[] = [];
  const stack: Opener[] = [];
  const paragraphEnds = [...prose.matchAll(BLANK_LINE)].map((match) => match.index);
  const codeSpanEnd = codeSpanFinder(prose);
  let paragraph = 0;
  let i = 0;
  while (i < prose.length) {
    while (i >= (paragraphEnds[paragraph] ?? Infinity)) {
      paragraph += 1;
      stack.length = 0;
    }
    const limit = paragraphEnds[paragraph] ?? prose.length;
    const char = prose.charAt(i);
    if (char === "\\") {
      // An escaped character is literal text: `\[` never opens a link.
      i += 2;
    } else if (char === "`") {
      i = codeSpanEnd(i, limit);
    } else if (char === "[" || (char === "!" && prose.charAt(i + 1) === "[")) {
      const opener: Opener = { at: i, image: char === "!", link: null };
      openers.push(opener);
      stack.push(opener);
      i += opener.image ? 2 : 1;
    } else if (char === "]" && links && stack.length > 0) {
      const opener = stack.pop();
      const tail = parseDestination(prose, i + 1, limit);
      if (opener !== undefined && tail !== null) {
        opener.link = { close: i, end: tail.end, destination: tail.destination };
        i = tail.end;
      } else {
        i += 1;
      }
    } else {
      i += 1;
    }
  }
  return openers;
}

/**
 * Where code spans end: `codeSpanEnd(start, limit)` is the offset past the code span that the
 * backtick run at `start` opens, or past the run itself when no run of exactly as many backticks
 * follows before `limit` (CommonMark), so a stray backtick never hides the links after it. The
 * scanner asks from left to right, so each run length keeps a cursor that only moves forward.
 */
function codeSpanFinder(prose: string): (start: number, limit: number) => number {
  const runs = new Map<number, { starts: number[]; next: number }>();
  for (let at = prose.indexOf("`"); at !== -1;) {
    const length = runLength(prose, at);
    const sameLength = runs.get(length) ?? { starts: [], next: 0 };
    sameLength.starts.push(at);
    runs.set(length, sameLength);
    at = prose.indexOf("`", at + length);
  }
  return (start, limit) => {
    const length = runLength(prose, start);
    const after = start + length;
    const sameLength = runs.get(length);
    if (sameLength === undefined) return after;
    while ((sameLength.starts[sameLength.next] ?? Infinity) < after) sameLength.next += 1;
    const closer = sameLength.starts[sameLength.next] ?? Infinity;
    return closer < limit ? closer + length : after;
  };
}

function runLength(text: string, start: number): number {
  let end = start;
  while (text.charAt(end) === "`") end += 1;
  return end - start;
}

/**
 * The `(destination "title")` at `open`, just after a `]`, or null when there is none. The
 * destination is `<…>` or holds balanced parentheses, and the title ends before `limit`, as in
 * CommonMark. Each part stops where the next link's syntax starts, so all of a page's failed
 * attempts together still read it in linear time.
 */
function parseDestination(
  text: string,
  open: number,
  limit: number,
): { destination: string; end: number } | null {
  if (text.charAt(open) !== "(") return null;
  let i = skipSpaces(text, open + 1);
  let destination: string;
  if (text.charAt(i) === "<") {
    const start = i + 1;
    i = start;
    while (i < limit && !"<>\n".includes(text.charAt(i))) {
      i += text.charAt(i) === "\\" && "<>".includes(text.charAt(i + 1)) ? 2 : 1;
    }
    if (text.charAt(i) !== ">") return null;
    destination = text.slice(start, i);
    i += 1;
  } else {
    const start = i;
    let depth = 0;
    while (i < limit) {
      const char = text.charAt(i);
      if (char === "\\") {
        i += 2;
        continue;
      }
      if (char === " " || char === "\t" || char === "\n") break;
      if (char === "(") {
        depth += 1;
        if (depth > MAX_DESTINATION_DEPTH) return null;
      }
      if (char === ")") {
        if (depth === 0) break;
        depth -= 1;
      }
      i += 1;
    }
    destination = text.slice(start, i);
  }

  i = skipSpaces(text, i);
  const quote = text.charAt(i);
  if (quote === '"' || quote === "'" || quote === "(") {
    const closer = quote === "(" ? ")" : quote;
    let j = i + 1;
    while (j < limit && text.charAt(j) !== closer) {
      // A title in parentheses cannot hold an unescaped "(".
      if (quote === "(" && text.charAt(j) === "(") return null;
      j += text.charAt(j) === "\\" ? 2 : 1;
    }
    if (j >= limit) return null;
    i = skipSpaces(text, j + 1);
  }
  if (text.charAt(i) !== ")") return null;
  return { destination, end: i + 1 };
}

function classify(destination: string, pages: ReadonlyMap<string, string>): LinkTarget {
  if (SCHEME.test(destination) || destination.startsWith("#")) return { kind: "keep" };
  const hash = destination.indexOf("#");
  const path = hash === -1 ? destination : destination.slice(0, hash);
  const fragment = hash === -1 ? "" : destination.slice(hash);
  const bare = path.replace(/^\.?\//, "").replace(/\/$/, "");
  const isMarkdown = /\.md$/i.test(bare);
  const name = isMarkdown ? bare.slice(0, -3) : bare;

  const slug = pages.get(name.toLowerCase());
  if (slug !== undefined) return { kind: "page", href: `./${slug}${fragment}` };
  // A directory or a file extension makes it a path into the repository (or, for `//host/…`, a
  // protocol-relative URL), not a page.
  if (bare.includes("/")) return { kind: "keep" };
  if (isMarkdown ? !SLUG_SHAPE.test(name) : FILE_EXTENSION.test(bare)) return { kind: "keep" };
  return { kind: "text" };
}

function skipSpaces(text: string, start: number): number {
  let i = start;
  while (text.charAt(i) === " " || text.charAt(i) === "\t") i += 1;
  return i;
}
