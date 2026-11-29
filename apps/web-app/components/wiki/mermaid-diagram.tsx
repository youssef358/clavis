"use client";

import { useEffect, useId, useState } from "react";
import { BRAND_HEX, INK } from "@/lib/brand/identity";
import type { ResolvedTheme } from "@/lib/theme";
import { useTheme } from "@/lib/theme-store";

/** A `#rrggbb` colour as CSS `rgba()` at `alpha`. */
function rgba(hex: string, alpha: number): string {
  const channels = [1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16));
  return `rgba(${channels.join(", ")}, ${alpha})`;
}

/** What every `mermaid.initialize` receives: the whole configuration, never a part of it. */
export interface MermaidConfig {
  startOnLoad: false;
  securityLevel: "strict";
  suppressErrorRendering: true;
  secure: string[];
  theme: "base";
  fontFamily: string;
  themeVariables: Record<string, string | boolean>;
}

/** The keys mermaid 12.1 keeps from a diagram's own configuration by default. */
export const MERMAID_SECURE_DEFAULTS = [
  "secure",
  "securityLevel",
  "startOnLoad",
  "maxTextSize",
  "suppressErrorRendering",
  "maxEdges",
];

/**
 * How diagrams render: the configuration the worker validated them under, in the reader's mode.
 * `securityLevel: "strict"` makes mermaid sanitize every label and the SVG it returns with
 * DOMPurify and turns click directives off. `suppressErrorRendering` stops a diagram that fails
 * from leaving mermaid's "Syntax error" graphic in <body>: mermaid 12.1 draws it into a
 * temporary element and throws before removing it. A diagram's own configuration (a
 * `%%{init}%%` directive or front matter's `config`) cannot change either, nor `startOnLoad`:
 * `secure` lists the keys mermaid ignores there, its own and the theme's. The colours are the
 * brand's (mermaid's "base" theme takes hex), so a diagram reads as part of the page in both
 * modes; test/mermaid-theme-contrast.test.ts measures the colours mermaid derives from them.
 */
export function mermaidConfig(theme: ResolvedTheme): MermaidConfig {
  const brand = BRAND_HEX[theme];
  const dark = theme === "dark";
  return {
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    secure: [
      ...MERMAID_SECURE_DEFAULTS,
      "theme",
      "themeVariables",
      "themeCSS",
      "darkMode",
      "fontFamily",
    ],
    theme: "base",
    fontFamily: "ui-sans-serif, system-ui, sans-serif",
    themeVariables: {
      // The base theme reads darkMode here, not at the top level, and derives the colours it is
      // not given (ER attribute rows, git branches) for a dark page when it is true.
      darkMode: dark,
      background: brand.background,
      primaryColor: brand.muted,
      primaryTextColor: brand.foreground,
      primaryBorderColor: brand.link,
      secondaryColor: brand.secondary,
      secondaryTextColor: brand["secondary-foreground"],
      secondaryBorderColor: brand.link,
      tertiaryColor: brand.card,
      tertiaryTextColor: brand.foreground,
      tertiaryBorderColor: brand.border,
      lineColor: brand["muted-foreground"],
      textColor: brand.foreground,
      noteBkgColor: brand.secondary,
      noteTextColor: brand["secondary-foreground"],
      noteBorderColor: brand.link,
      // In dark mode mermaid would darken edge labels to black; the brand's secondary keeps
      // them the same tint in both modes.
      edgeLabelBackground: brand.secondary,
      // Branch labels in the text colour. In dark mode mermaid lightens the second branch's
      // teal until light text no longer reads on it, so that branch takes the link teal and
      // the page's colour for its label.
      branchLabelColor: brand.foreground,
      ...(dark ? { git1: brand.link, gitBranchLabel1: brand.background } : {}),
      // mermaid's default shadow is a light grey glow, which shows as a halo on a dark page;
      // the light page's shadow is a faint ink.
      dropShadow: dark ? "none" : `drop-shadow(1px 2px 2px ${rgba(INK, 0.18)})`,
    },
  };
}

/** The diagram types whose grammar has `style`, `classDef` or `linkStyle` statements. */
const STYLED_TYPES = new Set([
  "flowchart",
  "graph",
  "classDiagram",
  "classDiagram-v2",
  "stateDiagram",
  "stateDiagram-v2",
  "erDiagram",
]);

/**
 * A statement that styles a diagram's own nodes, edges or subgraphs: `style`, `classDef` or
 * `linkStyle`, a target, for `linkStyle` an optional curve, then `property:value` pairs. A class
 * diagram member such as `style : string` has no pair after its target, so it is not one.
 */
const STYLE_STATEMENT =
  /^\s*(?:style|classDef|linkStyle)\s+\S+(?:\s+interpolate\s+\S+)?\s+[^\s:]*:/;

/** A YAML front matter block at the very start of a diagram. */
const FRONT_MATTER = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;

/** A `%%` comment line, from the position the regex is set to. */
const COMMENT_LINE = /[ \t]*%%/y;

/**
 * `text` cut at every `separator` outside a double-quoted string: a quoted label may span lines
 * and hold a `;`. A quote inside a `%%` comment line opens no string.
 */
function splitOutsideQuotes(text: string, separator: "\n" | ";"): string[] {
  const pieces: string[] = [];
  let start = 0;
  let quoted = false;
  let comment = false;
  for (let at = 0; at < text.length; at += 1) {
    if (!quoted && (at === 0 || text[at - 1] === "\n")) {
      COMMENT_LINE.lastIndex = at;
      comment = COMMENT_LINE.test(text);
    }
    const char = text[at];
    if (char === '"' && !comment) quoted = !quoted;
    else if (char === separator && !quoted) {
      pieces.push(text.slice(start, at));
      start = at + 1;
    }
  }
  pieces.push(text.slice(start));
  return pieces;
}

/**
 * The keyword a diagram starts with (`flowchart`, `sequenceDiagram`…): its first line that is
 * neither blank nor a comment, nor inside a `%%{` directive that spans lines.
 */
function diagramType(lines: readonly string[]): string {
  let directive = false;
  for (const line of lines) {
    const text = line.trim();
    if (directive) {
      directive = !text.includes("}%%");
    } else if (text.startsWith("%%")) {
      directive = text.startsWith("%%{") && !text.includes("}%%");
    } else if (text !== "") {
      return text.split(/[\s;]/, 1)[0] ?? "";
    }
  }
  return "";
}

/** A sequence diagram's `rect` and `box` lines: the keyword, then what follows it. */
const SEQUENCE_BLOCK = /^(\s*(rect|box)\s+)([^;]*)/;

/** What a `box` line starts with, read as mermaid reads it: a colour, then the box's title. */
const BOX_COLOUR = /^((?:rgba?|hsla?)\s*\(.*\)|\w*)(.*)$/;

/** A `rect` block's background in every diagram: a faint grey that both modes' text reads on. */
const NEUTRAL_RECT = "rgba(128, 128, 128, 0.12)";

/**
 * A sequence diagram's line with its own background colour taken out: a `rect` block takes
 * NEUTRAL_RECT, and a `box` group is transparent, keeping its title. mermaid takes a box's
 * first word as its colour only when the browser reads it as one, so the same check decides
 * here whether that word is dropped.
 */
function neutralBackground(line: string): string {
  const block = SEQUENCE_BLOCK.exec(line);
  if (!block) return line;
  const [whole, keyword, kind, text = ""] = block;
  // A Windows line ending stays after the line's text, outside what is read as colour and title.
  const rest = text.replace(/\r$/, "");
  const after = text.slice(rest.length) + line.slice(whole.length);
  if (kind === "rect") return `${keyword}${NEUTRAL_RECT}${after}`;
  const [, colour = "", title = ""] = BOX_COLOUR.exec(rest) ?? [];
  const isColour = colour !== "" && globalThis.CSS?.supports("color", colour.trim()) === true;
  const kept = isColour ? title.trimStart() : rest;
  return `${keyword}transparent${kept === "" ? "" : ` ${kept}`}${after}`;
}

/**
 * `source` without the colours it sets itself. mermaid applies a diagram's `style`, `classDef`
 * and `linkStyle` statements inline with `!important`, over the theme, and a colour picked for a
 * light page (a near-white fill, a black line) leaves text or lines unreadable on a dark one.
 * Those statements are dropped (their line widths and dashes with them), a sequence diagram's
 * `rect` and `box` backgrounds are made neutral, and every diagram is drawn in the brand's
 * palette, which the contrast test measures. Only the types whose grammar has these statements
 * are touched, so a journey task or a sequence message that reads like one stays. The classes a
 * node names (`A:::name`, `class A name`) stay too: without their `classDef` they style nothing.
 */
export function withoutOwnColours(source: string): string {
  const frontMatter = FRONT_MATTER.exec(source)?.[0] ?? "";
  const body = source.slice(frontMatter.length);
  const type = diagramType(body.split("\n"));
  if (type === "sequenceDiagram") {
    return frontMatter + body.split("\n").map(neutralBackground).join("\n");
  }
  if (!STYLED_TYPES.has(type)) return source;
  const isComment = (line: string) => line.trimStart().startsWith("%%");
  const kept = splitOutsideQuotes(body, "\n").flatMap((line) => {
    if (isComment(line)) return [line];
    const statements = splitOutsideQuotes(line, ";");
    const rest = statements.filter((statement) => !STYLE_STATEMENT.test(statement));
    if (rest.length === statements.length) return [line];
    return rest.some((statement) => statement.trim() !== "") ? [rest.join(";")] : [];
  });
  return frontMatter + kept.join("\n");
}

type Mermaid = (typeof import("mermaid"))["default"];

let mermaidReady: Promise<Mermaid> | null = null;
let configuredFor: ResolvedTheme | null = null;
let queue: Promise<unknown> = Promise.resolve();
let renders = 0;

/**
 * mermaid, imported on the first diagram a page shows: a page without a diagram never downloads
 * it, and it needs `window`, so it never runs on the server. A failed download is forgotten, so
 * the next diagram tries again.
 */
function loadMermaid(): Promise<Mermaid> {
  mermaidReady ??= import("mermaid").then(
    ({ default: mermaid }) => mermaid,
    (error: unknown) => {
      mermaidReady = null;
      throw error;
    },
  );
  return mermaidReady;
}

/**
 * Renders one diagram in `theme`, without its own colours, giving its SVG, or null
 * when the diagram no longer wants it (`wanted` turned false while the render waited its turn).
 * mermaid's configuration is global, so renders run one at a time, and mermaid is initialized
 * again only when the theme changes.
 */
function renderDiagram(
  id: string,
  source: string,
  theme: ResolvedTheme,
  wanted: () => boolean,
): Promise<string | null> {
  const job = queue.then(async () => {
    const mermaid = await loadMermaid();
    // An unmounted diagram, a superseded mode or a source that grew since (a streaming answer):
    // nothing would show the result, so mermaid does not run.
    if (!wanted()) return null;
    if (configuredFor !== theme) {
      configuredFor = null;
      mermaid.initialize(mermaidConfig(theme));
      configuredFor = theme;
    }
    // mermaid starts by removing any element that has the render's id, and the SVG on screen
    // has the id of the render that drew it: each render gets an id of its own, so the diagram
    // shown stays until its replacement arrives.
    renders += 1;
    const { svg } = await mermaid.render(`${id}-${renders}`, withoutOwnColours(source));
    return svg;
  });
  queue = job.catch(() => undefined);
  return job;
}

/** What rendering `source` gave: its SVG, or null when mermaid could not render it. */
type Outcome = { source: string; svg: string | null };

/**
 * A Mermaid diagram. The server (and the first client render) sends its source in a
 * <pre>; an effect then renders it in the browser and swaps in the SVG, and renders it again
 * when the reader's mode changes. A diagram that fails to render stays as its source, whole,
 * with a note.
 */
export function MermaidDiagram({ source }: { source: string }) {
  // mermaid looks its element up as "#<id>". React 19.2+ ids ("_R_…_") are valid there;
  // the tests pin that, so a React that changes the format fails them, not a reader.
  const id = `mermaid-${useId()}`;
  const { resolved } = useTheme();
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  useEffect(() => {
    let current = true;
    renderDiagram(id, source, resolved, () => current).then(
      (svg) => {
        if (current && svg !== null) setOutcome({ source, svg });
      },
      () => {
        if (current) setOutcome({ source, svg: null });
      },
    );
    return () => {
      current = false;
    };
  }, [id, source, resolved]);

  // An outcome for an earlier source is stale: show the new source until it renders. One for
  // an earlier mode stays until the new mode's SVG replaces it.
  const shown = outcome?.source === source ? outcome : null;

  if (shown?.svg) {
    return (
      <div
        className="my-6 flex justify-center overflow-x-auto"
        // mermaid built this SVG under securityLevel "strict", which passes it through
        // DOMPurify before returning it: it holds no script, handler or foreign markup.
        dangerouslySetInnerHTML={{ __html: shown.svg }}
      />
    );
  }

  return (
    <figure className="my-6">
      <pre
        tabIndex={0}
        className="overflow-x-auto rounded-md border bg-muted p-4 font-mono text-sm"
      >
        <code className="language-mermaid">{source}</code>
      </pre>
      {shown !== null && (
        <figcaption className="mt-2 text-sm text-muted-foreground">
          This diagram could not be rendered.
        </figcaption>
      )}
    </figure>
  );
}
