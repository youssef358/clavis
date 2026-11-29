import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

/** The shortest and longest an example paragraph may be, in characters of text as read. */
const MIN_LENGTH = 40;
const MAX_LENGTH = 600;

/** The parts of a markdown node this reads. */
interface Node {
  type: string;
  url?: string;
  value?: string;
  children?: Node[];
}

/** Nodes that only work on the page itself: a footnote, a definition, an image. */
const NEEDS_THE_PAGE = new Set(["footnoteReference", "linkReference", "imageReference", "image"]);

/** The text of a node as a reader sees it, and whether it stands on its own. */
function readOf(node: Node): { text: string; selfContained: boolean } {
  if (NEEDS_THE_PAGE.has(node.type)) return { text: "", selfContained: false };
  if (node.type === "link" && node.url?.startsWith("#")) return { text: "", selfContained: false };
  let text = node.value ?? "";
  let selfContained = true;
  for (const child of node.children ?? []) {
    const read = readOf(child);
    text += read.text;
    selfContained &&= read.selfContained;
  }
  return { text, selfContained };
}

/**
 * A wiki page's first paragraph fit to stand alone as an example, as the markdown it was written
 * in (its inline code, emphasis and links kept), or null when none is. Only a paragraph at the
 * top level counts: one inside a list, a quote or a table is part of something else. It must
 * read 40 to 600 characters, and hold no image, footnote, reference-style link or link to a
 * heading of its own page, none of which works away from the page. Parsed with the renderer's
 * own remark plugins, so what counts as a paragraph here is what the page shows as one.
 */
export function examplePassage(markdown: string): string | null {
  const tree = unified().use(remarkParse).use(remarkGfm).parse(markdown);
  for (const node of tree.children) {
    if (node.type !== "paragraph") continue;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) continue;
    const { text, selfContained } = readOf(node);
    const length = text.trim().length;
    if (!selfContained || length < MIN_LENGTH || length > MAX_LENGTH) continue;
    return markdown.slice(start, end).trim();
  }
  return null;
}
