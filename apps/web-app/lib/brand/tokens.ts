import { composite, contrastRatio, parseOklch, toRgb, type Oklch, type Rgb } from "./color";

/** The two colour modes: app/globals.css declares every colour token once for each. */
export const THEME_MODES = ["light", "dark"] as const;
export type ThemeMode = (typeof THEME_MODES)[number];

/** The rule that declares each mode's tokens in app/globals.css. */
const MODE_SELECTORS: Record<ThemeMode, string> = { light: ":root,\n.light", dark: ".dark" };

/** One mode's declarations, as written: `oklch(…)` or `var(--other)`. */
export type TokenBlock = ReadonlyMap<string, string>;

/**
 * Each mode's custom properties, read from the text of app/globals.css. Only the two top-level
 * rules named in MODE_SELECTORS count; a rule that is missing is an error, not an empty mode.
 */
export function parseTokenBlocks(css: string): Record<ThemeMode, TokenBlock> {
  const read = (mode: ThemeMode): TokenBlock => {
    const opening = `\n${MODE_SELECTORS[mode]} {\n`;
    const start = css.indexOf(opening);
    if (start === -1) throw new Error(`app/globals.css has no "${MODE_SELECTORS[mode]}" rule`);
    const end = css.indexOf("\n}", start + opening.length);
    if (end === -1) {
      throw new Error(`the "${MODE_SELECTORS[mode]}" rule in app/globals.css is not closed`);
    }
    const body = css.slice(start + opening.length, end);
    const tokens = new Map<string, string>();
    for (const match of body.matchAll(/^\s*--([a-z0-9-]+):\s*([^;]+);/gm)) {
      const [, name = "", value = ""] = match;
      tokens.set(name, value.trim());
    }
    return tokens;
  };
  return { light: read("light"), dark: read("dark") };
}

/** A token's colour, following `var(--other)` within the same mode. */
export function resolveColor(block: TokenBlock, name: string): Oklch {
  const seen = new Set<string>();
  let current = name;
  for (;;) {
    const value = block.get(current);
    if (value === undefined) throw new Error(`no --${current} token`);
    const reference = /^var\(--([a-z0-9-]+)\)$/.exec(value);
    if (!reference) return parseOklch(value);
    if (seen.has(current)) throw new Error(`--${name} refers to itself`);
    seen.add(current);
    current = reference[1] ?? "";
  }
}

/** A token painted at an opacity: what a Tailwind class such as `bg-destructive/10` draws. */
export interface Layer {
  token: string;
  alpha?: number;
}

/** Something the UI draws in one colour on another, and the WCAG 2.2 AA ratio it needs. */
export interface ContrastPair {
  /** Where the pair appears, for the test's message, the specimen and the brand sheet. */
  use: string;
  /** Text (4.5:1), or a control's edge or a focus ring (3:1). */
  fg: Layer;
  /** The surface under it, bottom layer first; the bottom layer is opaque. */
  bg: readonly Layer[];
  min: 4.5 | 3;
  /** The one mode the pair is drawn in, when a `dark:` class draws it differently. */
  only?: ThemeMode;
}

const on = (...tokens: (string | Layer)[]): Layer[] =>
  tokens.map((token) => (typeof token === "string" ? { token } : token));

/**
 * Every pairing of colour tokens the web-app's components draw, in both modes. A new pairing (a
 * new component, a new class on an existing one) is added here, so test/brand-contrast.test.ts
 * proves it before it ships.
 */
export const CONTRAST_PAIRS: readonly ContrastPair[] = [
  { use: "Body text", fg: { token: "foreground" }, bg: on("background"), min: 4.5 },
  { use: "Text on a card", fg: { token: "card-foreground" }, bg: on("card"), min: 4.5 },
  {
    use: "Text in a menu or sheet",
    fg: { token: "popover-foreground" },
    bg: on("popover"),
    min: 4.5,
  },
  { use: "Text on a muted surface", fg: { token: "foreground" }, bg: on("muted"), min: 4.5 },
  { use: "Secondary text", fg: { token: "muted-foreground" }, bg: on("background"), min: 4.5 },
  { use: "Secondary text on a card", fg: { token: "muted-foreground" }, bg: on("card"), min: 4.5 },
  {
    use: "Secondary text in a menu",
    fg: { token: "muted-foreground" },
    bg: on("popover"),
    min: 4.5,
  },
  {
    use: "Secondary text on a muted surface",
    fg: { token: "muted-foreground" },
    bg: on("muted"),
    min: 4.5,
  },
  { use: "Highlighted menu item", fg: { token: "accent-foreground" }, bg: on("accent"), min: 4.5 },
  { use: "Primary button", fg: { token: "primary-foreground" }, bg: on("primary"), min: 4.5 },
  {
    use: "Primary button, hovered",
    fg: { token: "primary-foreground" },
    bg: on("background", { token: "primary", alpha: 0.9 }),
    min: 4.5,
  },
  { use: "Text in the primary colour", fg: { token: "primary" }, bg: on("background"), min: 4.5 },
  {
    use: "Text in the primary colour on a card",
    fg: { token: "primary" },
    bg: on("card"),
    min: 4.5,
  },
  {
    use: "Secondary button and badge",
    fg: { token: "secondary-foreground" },
    bg: on("secondary"),
    min: 4.5,
  },
  { use: "Link", fg: { token: "link" }, bg: on("background"), min: 4.5 },
  { use: "Link on a card", fg: { token: "link" }, bg: on("card"), min: 4.5 },
  { use: "Link on a muted surface", fg: { token: "link" }, bg: on("muted"), min: 4.5 },
  { use: "Code: a keyword", fg: { token: "code-keyword" }, bg: on("muted"), min: 4.5 },
  { use: "Code: a string", fg: { token: "code-string" }, bg: on("muted"), min: 4.5 },
  { use: "Code: a comment", fg: { token: "code-comment" }, bg: on("muted"), min: 4.5 },
  { use: "Code: a number", fg: { token: "code-number" }, bg: on("muted"), min: 4.5 },
  { use: "Code: a name", fg: { token: "code-title" }, bg: on("muted"), min: 4.5 },
  { use: "Error text", fg: { token: "destructive" }, bg: on("background"), min: 4.5 },
  { use: "Error text on a card", fg: { token: "destructive" }, bg: on("card"), min: 4.5 },
  { use: "Error text in a popover", fg: { token: "destructive" }, bg: on("popover"), min: 4.5 },
  {
    use: "Error alert description",
    fg: { token: "destructive", alpha: 0.9 },
    bg: on("card"),
    min: 4.5,
  },
  {
    use: "Destructive button and badge",
    fg: { token: "destructive" },
    bg: on("background", { token: "destructive", alpha: 0.1 }),
    min: 4.5,
    only: "light",
  },
  {
    use: "Destructive button and badge",
    fg: { token: "destructive" },
    bg: on("background", { token: "destructive", alpha: 0.2 }),
    min: 4.5,
    only: "dark",
  },
  {
    use: "Destructive button on a card",
    fg: { token: "destructive" },
    bg: on("card", { token: "destructive", alpha: 0.1 }),
    min: 4.5,
    only: "light",
  },
  {
    use: "Destructive button on a card",
    fg: { token: "destructive" },
    bg: on("card", { token: "destructive", alpha: 0.2 }),
    min: 4.5,
    only: "dark",
  },
  {
    use: "Destructive menu item, focused",
    fg: { token: "destructive" },
    bg: on("popover", { token: "destructive", alpha: 0.1 }),
    min: 4.5,
  },
  {
    use: "Edge of an invalid field",
    fg: { token: "destructive" },
    bg: on("background"),
    min: 3,
  },
  {
    use: "Edge of an invalid field on a card",
    fg: { token: "destructive" },
    bg: on("card"),
    min: 3,
  },
  {
    use: "Error text on the teal wash",
    fg: { token: "destructive" },
    bg: on("secondary"),
    min: 4.5,
  },
  { use: "Success text", fg: { token: "success" }, bg: on("background"), min: 4.5 },
  { use: "Success text on a card", fg: { token: "success" }, bg: on("card"), min: 4.5 },
  {
    use: "Progress bar's fill on its track",
    fg: { token: "secondary-foreground" },
    bg: on("secondary"),
    min: 3,
  },
  { use: "Tooltip", fg: { token: "background" }, bg: on("foreground"), min: 4.5 },
  {
    use: "Unread count on the notifications bell",
    fg: { token: "background" },
    bg: on("foreground"),
    min: 4.5,
  },
  {
    use: "Typed text in a field",
    fg: { token: "foreground" },
    bg: on("background", { token: "input", alpha: 0.3 }),
    min: 4.5,
  },
  {
    use: "Placeholder in a field",
    fg: { token: "muted-foreground" },
    bg: on("background", { token: "input", alpha: 0.3 }),
    min: 4.5,
  },
  {
    use: "Placeholder in a field on a card",
    fg: { token: "muted-foreground" },
    bg: on("card", { token: "input", alpha: 0.3 }),
    min: 4.5,
    only: "dark",
  },
  {
    use: "Placeholder in a field in a sheet",
    fg: { token: "muted-foreground" },
    bg: on("popover", { token: "input", alpha: 0.3 }),
    min: 4.5,
    only: "dark",
  },
  { use: "Edge of a form field", fg: { token: "input" }, bg: on("background"), min: 3 },
  { use: "Edge of a form field on a card", fg: { token: "input" }, bg: on("card"), min: 3 },
  { use: "Focus ring", fg: { token: "ring" }, bg: on("background"), min: 3 },
  { use: "Focus ring on a card", fg: { token: "ring" }, bg: on("card"), min: 3 },
  { use: "Focus ring on the teal wash", fg: { token: "ring" }, bg: on("secondary"), min: 3 },
  { use: "Current page's rule", fg: { token: "primary" }, bg: on("muted"), min: 3 },
  { use: "Focus ring on a muted surface", fg: { token: "ring" }, bg: on("muted"), min: 3 },
  { use: "Focus ring in a menu or sheet", fg: { token: "ring" }, bg: on("popover"), min: 3 },
  { use: "Focus ring on a highlighted menu item", fg: { token: "ring" }, bg: on("accent"), min: 3 },
  {
    use: "Focus ring on a highlighted destructive menu item",
    fg: { token: "ring" },
    bg: on("popover", { token: "destructive", alpha: 0.1 }),
    min: 3,
  },
];

/** A layer's colour with its token's own alpha folded into the layer's. */
function layerColor(block: TokenBlock, layer: Layer): { rgb: Rgb; alpha: number } {
  const color = resolveColor(block, layer.token);
  return { rgb: toRgb(color), alpha: color.alpha * (layer.alpha ?? 1) };
}

/** The colour a stack of layers paints, bottom first. */
function paint(block: TokenBlock, layers: readonly Layer[]): Rgb {
  const [bottom, ...rest] = layers;
  if (!bottom) throw new Error("a surface needs at least one layer");
  const base = layerColor(block, bottom);
  if (base.alpha !== 1) throw new Error(`the bottom layer --${bottom.token} is not opaque`);
  let surface = base.rgb;
  for (const layer of rest) {
    const { rgb, alpha } = layerColor(block, layer);
    surface = composite(rgb, alpha, surface);
  }
  return surface;
}

/** The pairs drawn in `mode`. */
export function pairsIn(mode: ThemeMode): ContrastPair[] {
  return CONTRAST_PAIRS.filter((pair) => pair.only === undefined || pair.only === mode);
}

/** A pair's contrast ratio in one mode: its foreground composited over its surface. */
export function pairContrast(block: TokenBlock, pair: ContrastPair): number {
  const surface = paint(block, pair.bg);
  const { rgb, alpha } = layerColor(block, pair.fg);
  const fg = composite(rgb, alpha, surface);
  return contrastRatio(fg, surface);
}
