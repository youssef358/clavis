import "server-only";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The brand's logo files, in public/brand/: the mark, its small cut with a wider gap for the
 * favicon, and the wordmark.
 */
export const LOGO_FILES = {
  mark: "clavis-mark.svg",
  markSmall: "clavis-mark-small.svg",
  wordmark: "clavis-wordmark.svg",
} as const;
export type Logo = keyof typeof LOGO_FILES;

/** The elements a logo file may hold: shapes and their grouping, nothing that loads or runs. */
const ALLOWED_ELEMENTS = new Set([
  "svg",
  "g",
  "path",
  "circle",
  "ellipse",
  "rect",
  "line",
  "polyline",
  "polygon",
  "defs",
  "clipPath",
  "mask",
  "title",
  "desc",
]);

/**
 * An attribute starts after whitespace or, with none between them, after the closing quote of the
 * one before it: an HTML parser reads both as attributes.
 */
const ATTRIBUTE_START = String.raw`(?:\s|["'])`;

/** Attributes that would style, link or script the logo, or fix its colour. */
const FORBIDDEN_ATTRIBUTE = new RegExp(
  String.raw`${ATTRIBUTE_START}(style|class|color|href|xlink:href|on[a-z]+)\s*=`,
  "i",
);

/** A fill or stroke and its value, in either quote style. */
const PAINT = new RegExp(
  String.raw`${ATTRIBUTE_START}(fill|stroke)\s*=\s*(?:"([^"]*)"|'([^']*)')`,
  "g",
);

/** A url() reference and what it points to. */
const URL_REFERENCE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\)/gi;

/** The root element's opening tag. */
const ROOT = /<svg\b[^>]*>/;

/** The file without its XML declaration, doctype and comments. */
function stripProlog(svg: string): string {
  return svg
    .replace(/<\?xml[^>]*\?>/g, "")
    .replace(/<!DOCTYPE[^>]*>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();
}

/** The root's viewBox as [minX, minY, width, height], or null when it has none that parses. */
export function viewBoxOf(svg: string): [number, number, number, number] | null {
  const root = ROOT.exec(svg)?.[0] ?? "";
  const values = /\sviewBox\s*=\s*"([^"]*)"/
    .exec(root)?.[1]
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  if (values?.length !== 4 || values.some((value) => !Number.isFinite(value))) return null;
  const [minX = 0, minY = 0, width = 0, height = 0] = values;
  return width > 0 && height > 0 ? [minX, minY, width, height] : null;
}

/**
 * What keeps `svg` from being used as a logo here: one root <svg> with a viewBox, only shapes,
 * one colour (`currentColor`, so the page decides it), and nothing that styles, links, loads or
 * runs. Both cuts of the mark must also be square. An empty list means the file is fit.
 */
export function logoProblems(logo: Logo, svg: string): string[] {
  const body = stripProlog(svg);
  const problems: string[] = [];
  if (!body.startsWith("<svg")) problems.push("the file does not start with <svg>");
  const box = viewBoxOf(body);
  if (box === null) problems.push("the root <svg> has no viewBox of four numbers");
  else if (logo !== "wordmark" && box[2] !== box[3]) {
    problems.push("the mark's viewBox is not square");
  }
  for (const [, name = ""] of body.matchAll(/<\s*([A-Za-z][\w:-]*)/g)) {
    if (!ALLOWED_ELEMENTS.has(name)) problems.push(`<${name}> is not a shape`);
  }
  if (FORBIDDEN_ATTRIBUTE.test(body)) {
    problems.push("an attribute styles, links, scripts or colours it (style, class, href, on…)");
  }
  for (const [, property = "", double, single] of body.matchAll(PAINT)) {
    const value = double ?? single ?? "";
    if (value !== "currentColor" && value !== "none") {
      problems.push(`${property}="${value}": use currentColor`);
    }
  }
  for (const [, double, single, bare] of body.matchAll(URL_REFERENCE)) {
    if (!(double ?? single ?? bare ?? "").trim().startsWith("#")) {
      problems.push("url(...) must point inside the file (url(#id))");
    }
  }
  return [...new Set(problems)];
}

const cache = new Map<Logo, string>();

/**
 * The logo file, checked by logoProblems. It is read from the web-app's folder, the working
 * directory of `next dev`, `next start`, the standalone server and Vitest, once per process.
 */
export function readLogo(logo: Logo): string {
  const cached = cache.get(logo);
  if (cached !== undefined) return cached;
  const svg = stripProlog(
    readFileSync(join(process.cwd(), "public", "brand", LOGO_FILES[logo]), "utf8"),
  );
  const problems = logoProblems(logo, svg);
  if (problems.length > 0) {
    throw new Error(`public/brand/${LOGO_FILES[logo]}: ${problems.join("; ")}`);
  }
  cache.set(logo, svg);
  return svg;
}

/** The root tag with `attributes` added and its width and height dropped. */
function withRoot(svg: string, attributes: string): string {
  return svg.replace(ROOT, (tag) =>
    tag.replace(/\s(width|height)\s*=\s*"[^"]*"/g, "").replace(/^<svg/, `<svg ${attributes}`),
  );
}

/**
 * The logo for a page, drawn in the text colour around it (`currentColor`) and hidden from
 * assistive technology: the element that holds it carries the name. CSS sizes it by its height;
 * its viewBox gives the width.
 */
export function inlineLogo(logo: Logo): string {
  return withRoot(readLogo(logo), 'aria-hidden="true" focusable="false"');
}

/**
 * The logo as a stand-alone image in one colour: `currentColor` resolves to the root's `color`.
 * `darkColor`, when given, takes over where the viewer prefers a dark scheme (a browser tab).
 */
export function colouredLogo(logo: Logo, color: string, darkColor?: string): string {
  const svg = withRoot(readLogo(logo), `color="${color}"`);
  if (darkColor === undefined) return svg;
  const style = `<style>@media (prefers-color-scheme: dark) { svg { color: ${darkColor}; } }</style>`;
  return svg.replace(ROOT, (tag) => `${tag}${style}`);
}

/** The logo's width over its height, from its viewBox. */
export function logoAspect(logo: Logo): number {
  const box = viewBoxOf(readLogo(logo));
  return box === null ? 1 : box[2] / box[3];
}

/** An SVG document as a data: URL, for an <img> in a generated image. */
export function svgDataUrl(svg: string): string {
  return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
}

const tenth = (value: number) => Math.round(value * 10) / 10;

/**
 * The lockup's geometry, in the wordmark's units (100 = 1 em, the baseline at 0, the cap height
 * 72): the mark is 1.1 times the cap height, centred on the cap band, so it reaches a little
 * above the cap line and below the baseline, and the wordmark starts a quarter of the mark's
 * height after it.
 */
const CAP_HEIGHT = 72;
const MARK_SIZE = tenth(1.1 * CAP_HEIGHT);
const MARK_TOP = tenth(-CAP_HEIGHT / 2 - MARK_SIZE / 2);
const WORDMARK_LEFT = tenth(MARK_SIZE * 1.25);

/** A logo file as an <svg> nested at `x`, `y` and sized, its own viewBox kept. */
function nested(
  svg: string,
  box: { x: number; y: number; width: number; height: number },
  attributes = "",
): string {
  return svg.replace(ROOT, (tag) =>
    tag
      .replace(/\s(xmlns|x|y|width|height)\s*=\s*"[^"]*"/g, "")
      .replace(
        /^<svg/,
        `<svg x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}"${attributes}`,
      ),
  );
}

/**
 * The mark and the wordmark as one drawing, hidden from assistive technology like
 * `inlineLogo`. `brand` draws the mark in the primary colour (oxblood, the lighter oxblood in
 * dark mode) and the wordmark in the text colour; `mono` draws both in the text colour, for a
 * one-colour use.
 */
export function lockupSvg(tone: "brand" | "mono"): string {
  const wordmark = readLogo("wordmark");
  const [, top = 0, width = 0, height = 0] = viewBoxOf(wordmark) ?? [];
  const markColour = tone === "brand" ? ' style="color: var(--primary)"' : "";
  const viewBox = `0 ${MARK_TOP} ${tenth(WORDMARK_LEFT + width)} ${MARK_SIZE}`;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" aria-hidden="true" focusable="false">` +
    nested(
      readLogo("mark"),
      { x: 0, y: MARK_TOP, width: MARK_SIZE, height: MARK_SIZE },
      markColour,
    ) +
    nested(wordmark, { x: WORDMARK_LEFT, y: top, width, height }) +
    "</svg>"
  );
}
