import GithubSlugger, { slug } from "github-slugger";
import type { Element, Root, RootContent } from "hast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";

/**
 * Ids the page around a wiki page already uses: the skip link's target (`main#main`) and the
 * label remark-gfm gives a page's footnotes. A heading never takes one: "Main" becomes `main-1`.
 */
export const RESERVED_IDS: readonly string[] = ["main", "footnote-label"];

/** A section of a wiki page, as "On this page" lists it. */
export interface WikiHeading {
  depth: 2 | 3;
  id: string;
  text: string;
}

const HEADING = /^h[1-6]$/;

/**
 * Slugs a heading's id must not start with. An element's id is also a property of `window`, so
 * an id such as `__next_f` would shadow a global that a script reads before it sets it (Next's
 * own inline scripts do), and the page would never hydrate; React's useId ids start with `_`
 * too. remark-gfm's footnotes and their back references take ids starting with
 * `user-content-`, so a heading "User content fn 1" would repeat one.
 */
const UNSAFE_SLUG = /^(?:_|user-content-)/;

/** The word an unsafe slug is prefixed with, so `__next_f` becomes `section-__next_f`. */
const SAFE_PREFIX = "section";

/** A hast node's text, with or without its raw HTML. */
function textOf(node: Root | RootContent, raw: boolean): string {
  if (node.type === "text") return node.value;
  if (node.type === "raw") return raw ? node.value : "";
  if ("children" in node) return node.children.map((child) => textOf(child, raw)).join("");
  return "";
}

/**
 * A hast node's text as a reader sees it: its text nodes and its raw HTML, in order. Raw HTML
 * is still a `raw` node while the rehype plugins run, and react-markdown shows it as written
 * afterwards, so "Returns Promise<void>" reads in full in "On this page" and the "#" link's name.
 */
export function hastText(node: Root | RootContent): string {
  return textOf(node, true);
}

/**
 * The text a heading's id is made from: its text nodes alone, as hast-util-to-string reads
 * them. GitHub drops the raw HTML from a heading before it slugs it, so `## Returns
 * Promise<void>` has the id `returns-promise` on both.
 */
function slugText(node: Root | RootContent): string {
  return textOf(node, false);
}

/** Every heading of a tree in document order, those inside a quote or a list included. */
function headingsIn(node: Root | Element, found: Element[] = []): Element[] {
  for (const child of node.children) {
    if (child.type !== "element") continue;
    if (HEADING.test(child.tagName)) found.push(child);
    else headingsIn(child, found);
  }
  return found;
}

/**
 * A rehype plugin that gives a wiki page's headings ids from their text, as GitHub does
 * (github-slugger): lower case, punctuation dropped, a repeat numbered (`setup`, `setup-1`).
 * A slug that could shadow a global or repeat a footnote's id (UNSAFE_SLUG) is prefixed with
 * SAFE_PREFIX. A heading that already has an id (remark-gfm's footnote label) or whose text
 * makes no slug keeps what it has, however many there are: the text's own slug is checked
 * before the slugger counts it, since the slugger would number a second empty slug `-1`.
 * Each heading given an id is marked `data-anchor`, so the renderer knows which headings to
 * link to themselves.
 */
export function rehypeHeadingIds() {
  return (tree: Root): void => {
    const slugger = new GithubSlugger();
    for (const id of RESERVED_IDS) slugger.slug(id);
    for (const heading of headingsIn(tree)) {
      if (heading.properties.id !== undefined) continue;
      const text = slugText(heading);
      const own = slug(text);
      if (own === "") continue;
      const id = slugger.slug(UNSAFE_SLUG.test(own) ? `${SAFE_PREFIX} ${text}` : text);
      heading.properties.id = id;
      heading.properties.dataAnchor = "";
    }
  };
}

/**
 * WikiMarkdown's own pipeline up to its first rehype plugin: react-markdown 10 parses with
 * remark-parse, runs the page's remark plugins (remark-gfm), builds HTML's tree with
 * remark-rehype and `allowDangerousHtml`, then runs the rehype plugins. An id depends only on
 * the headings before it, so these steps give the ids the page renders with.
 */
const outline = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkRehype, { allowDangerousHtml: true })
  .use(rehypeHeadingIds);

/** A wiki page's h2 and h3 sections, with the ids WikiMarkdown gives their headings. */
export function wikiHeadings(markdown: string): WikiHeading[] {
  const tree = outline.runSync(outline.parse(markdown));
  return headingsIn(tree).flatMap((heading): WikiHeading[] => {
    const depth = heading.tagName === "h2" ? 2 : heading.tagName === "h3" ? 3 : null;
    const { id, dataAnchor } = heading.properties;
    if (depth === null || typeof id !== "string" || dataAnchor === undefined) return [];
    return [{ depth, id, text: hastText(heading) }];
  });
}
