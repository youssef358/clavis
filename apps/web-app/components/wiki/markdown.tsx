import type { Element, ElementContent, Root, RootContent } from "hast";
import Link from "next/link";
import type { ComponentProps, ReactElement } from "react";
import Markdown, { type Components, type ExtraProps } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import type { PluggableList } from "unified";
import { cn } from "@/lib/utils";
import { hastText, rehypeHeadingIds } from "@/lib/wiki/headings";
import { HIGHLIGHT_OPTIONS } from "@/lib/wiki/highlight";
import { EXTERNAL_LINK_REL, resolveWikiLink } from "@/lib/wiki/links";
import type { WikiBase } from "@/lib/wiki/paths";
import { MermaidDiagram } from "./mermaid-diagram";

type HastElement = NonNullable<ExtraProps["node"]>;
type HeadingTag = "h2" | "h3" | "h4" | "h5" | "h6";

const MERMAID_LANGUAGE = /^language-mermaid$/i;

/**
 * A wiki page's headings get ids from their text, which "On this page" links to; a chat
 * answer's get none, since one conversation holds many answers whose ids would repeat. Both
 * highlight their code.
 */
const PAGE_PLUGINS: PluggableList = [rehypeHeadingIds, [rehypeHighlight, HIGHLIGHT_OPTIONS]];
const CHAT_PLUGINS: PluggableList = [[rehypeHighlight, HIGHLIGHT_OPTIONS]];

/**
 * An h2 or h3 that rehypeHeadingIds gave an id, then a "#" link to it, for a reader to copy.
 * The link sits beside the heading, not inside it: the heading's name stays its own text, and a
 * link the heading holds is never nested in another. globals.css shows it on hover and focus.
 */
function SectionHeading({
  level,
  node,
  children,
  ...props
}: ComponentProps<"h2"> & ExtraProps & { level: 2 | 3 }) {
  const Heading = level === 2 ? "h2" : "h3";
  if (!node || !props.id || node.properties.dataAnchor === undefined) {
    return <Heading {...props}>{children}</Heading>;
  }
  return (
    <div className="wiki-heading">
      <Heading {...props}>{children}</Heading>
      <a
        href={`#${props.id}`}
        className="wiki-heading-anchor"
        aria-label={`Link to this section: ${hastText(node)}`}
      >
        #
      </a>
    </div>
  );
}

const PAGE_HEADINGS: Components = {
  h2: (props) => <SectionHeading level={2} {...props} />,
  h3: (props) => <SectionHeading level={3} {...props} />,
};

/** A heading of a chat answer, rendered as `tag`: one level below what the answer wrote. */
function demoted(tag: HeadingTag) {
  return function ChatHeading({ node, ...props }: ComponentProps<"h2"> & ExtraProps) {
    void node; // react-markdown's syntax-tree node: not an attribute, so not passed on
    const Heading = tag;
    return <Heading {...props} />;
  };
}

const CHAT_HEADINGS: Components = {
  h1: demoted("h2"),
  h2: demoted("h3"),
  h3: demoted("h4"),
  h4: demoted("h5"),
  h5: demoted("h6"),
  h6: demoted("h6"),
};

/** A block of the page's prose: the element its rules style (see .wiki-prose in globals.css). */
function proseBlock(children: RootContent[], className: string[] = ["wiki-prose"]): Element {
  return {
    type: "element",
    tagName: "div",
    properties: { className },
    children: children.filter((child): child is ElementContent => child.type !== "doctype"),
  };
}

/**
 * A rehype plugin for a page with something to show under its title: the title (the page's
 * first element, when it is an h1, as every stored page's `# ` line is) and the rest of the page
 * become two prose blocks, with an empty `slot` element between them that WikiMarkdown renders
 * as what goes there, outside the prose's element styles. A page that does not open with an h1
 * gets the slot first. It runs last and only moves elements, in the same render as the rest, so
 * every id stays the one wikiHeadings reads and footnotes keep their references.
 */
function rehypeAfterTitle() {
  return (tree: Root): void => {
    const first = tree.children.findIndex((child) => child.type === "element");
    const opening = tree.children[first];
    const split = opening?.type === "element" && opening.tagName === "h1" ? first + 1 : 0;
    const slot: Element = { type: "element", tagName: "slot", properties: {}, children: [] };
    tree.children = [
      ...(split > 0 ? [proseBlock(tree.children.slice(0, split))] : []),
      slot,
      proseBlock(tree.children.slice(split), ["wiki-prose", "wiki-prose-after-title"]),
    ];
  };
}

/**
 * Markdown from a generated wiki page, or from a chat answer, rendered with one set of rules.
 * The text is untrusted, so:
 *
 * - Raw HTML is never rendered as HTML. react-markdown 10 turns it into text (no
 *   rehype-raw), so `<script>` reads as written and creates no element. That is chosen
 *   over `skipHtml`, which deletes it and with it prose such as `Promise<void>`, which
 *   CommonMark reads as an HTML tag.
 * - Links go through resolveWikiLink: only page links, same-page fragments and http(s)
 *   URLs keep an href; every other link is its text.
 * - Images are never loaded, so a page cannot make every reader's browser request a URL
 *   that a repository planted; their alt text is shown instead.
 * - A ```mermaid fence becomes a MermaidDiagram, rendered in the browser. Other code is
 *   <pre tabindex="0"><code class="hljs language-*">, highlighted when its fence names a
 *   language lowlight knows (lib/wiki/highlight.ts). Code blocks and tables are tab stops,
 *   so a keyboard can scroll one wider than the page.
 *
 * The "page" variant gives headings ids (rehypeHeadingIds, lib/wiki/headings.ts) and an h2 or
 * h3 a "#" link to itself beside it: fragments of the page, never a link out. Given
 * `afterTitle`, it shows that under the page's title, between two blocks of prose
 * (rehypeAfterTitle). The "chat" variant sets every heading one level down, so an answer's `#`
 * is never a second page title, and compactly (`.wiki-prose-chat`).
 */
export function WikiMarkdown({
  markdown,
  base,
  slugs,
  variant = "page",
  afterTitle = null,
}: {
  markdown: string;
  base: WikiBase;
  slugs: ReadonlySet<string>;
  variant?: "page" | "chat";
  afterTitle?: ReactElement | null;
}) {
  const components: Components = {
    a: ({ node, href, children, ...props }) => {
      void node; // react-markdown's syntax-tree node: not an attribute, so not passed on
      // react-markdown has already emptied an unsafe scheme's href (defaultUrlTransform);
      // the rules below decide everything else.
      const link = resolveWikiLink(href ?? "", base, slugs);
      if (link.kind === "text") return <>{children}</>;
      if (link.kind === "internal") {
        return (
          <Link {...props} href={link.href}>
            {children}
          </Link>
        );
      }
      return (
        <a {...props} href={link.href} rel={EXTERNAL_LINK_REL}>
          {children}
        </a>
      );
    },
    ...(variant === "chat" ? CHAT_HEADINGS : PAGE_HEADINGS),
    img: WikiImage,
    pre: WikiPre,
    table: WikiTable,
  };

  if (variant === "page" && afterTitle !== null) {
    // react-markdown never makes a `slot` from markdown (raw HTML stays text), so the only one
    // is rehypeAfterTitle's.
    return (
      <div>
        <Markdown
          remarkPlugins={[remarkGfm]}
          rehypePlugins={[...PAGE_PLUGINS, rehypeAfterTitle]}
          components={{ ...components, slot: () => afterTitle }}
        >
          {markdown}
        </Markdown>
      </div>
    );
  }

  return (
    <div className={cn("wiki-prose", variant === "chat" && "wiki-prose-chat")}>
      <Markdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={variant === "chat" ? CHAT_PLUGINS : PAGE_PLUGINS}
        components={components}
      >
        {markdown}
      </Markdown>
    </div>
  );
}

function WikiImage({ alt }: ComponentProps<"img"> & ExtraProps) {
  return <span className="text-muted-foreground">{alt ? `[image: ${alt}]` : "[image]"}</span>;
}

function WikiPre({ node, children, ...props }: ComponentProps<"pre"> & ExtraProps) {
  const source = mermaidSource(node);
  if (source !== null) return <MermaidDiagram source={source} />;
  // A long line scrolls sideways inside the block, so the keyboard must be able to reach it.
  return (
    <pre {...props} tabIndex={0}>
      {children}
    </pre>
  );
}

// A table wider than the page scrolls sideways as its own box (see .wiki-prose in globals.css),
// so the keyboard must be able to reach it too.
function WikiTable({ node, children, ...props }: ComponentProps<"table"> & ExtraProps) {
  void node; // react-markdown's syntax-tree node: not an attribute, so not passed on
  return (
    <table {...props} tabIndex={0}>
      {children}
    </table>
  );
}

/**
 * The diagram in a ```mermaid (or ~~~mermaid) fence, or null for any other block. The
 * language is matched without case, as the worker's validator reads it, so every fence
 * it validated as a diagram renders as one; highlighting leaves such a fence's text alone.
 */
function mermaidSource(pre: HastElement | undefined): string | null {
  const code = pre?.children[0];
  if (code?.type !== "element" || code.tagName !== "code") return null;
  const classes = code.properties.className;
  const isMermaid =
    Array.isArray(classes) &&
    classes.some((name) => typeof name === "string" && MERMAID_LANGUAGE.test(name));
  // remark ends a code block's text with a newline.
  return isMermaid ? hastText(code).replace(/\n$/, "") : null;
}
