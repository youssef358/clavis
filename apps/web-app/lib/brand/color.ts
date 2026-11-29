/**
 * Colour arithmetic for the brand tokens: CSS's `oklch()` as app/globals.css writes it, converted to
 * sRGB, composited the way a browser paints a translucent layer, and measured with WCAG 2.2's
 * contrast ratio. Pure functions, no DOM: the contrast test, the specimen page and the brand
 * sheet all read the tokens through them.
 */

/** A colour as `oklch()` writes it: lightness 0..1, chroma, hue in degrees, alpha 0..1. */
export interface Oklch {
  l: number;
  c: number;
  h: number;
  alpha: number;
}

/** Gamma-encoded sRGB, each channel 0..1: the space browsers composite layers in. */
export type Rgb = readonly [r: number, g: number, b: number];

const OKLCH =
  /^oklch\(\s*([\d.]+)(%?)\s+([\d.]+)\s+([\d.]+)(?:deg)?\s*(?:\/\s*([\d.]+)(%?)\s*)?\)$/;

/** `oklch(L C H)` or `oklch(L C H / A)`, L and A as numbers or percentages. Throws otherwise. */
export function parseOklch(value: string): Oklch {
  const match = OKLCH.exec(value.trim());
  if (!match) throw new Error(`not an oklch() colour: ${value}`);
  const [, l = "", lPercent, c = "", h = "", alpha, alphaPercent] = match;
  return {
    l: Number(l) / (lPercent ? 100 : 1),
    c: Number(c),
    h: Number(h),
    alpha: alpha === undefined ? 1 : Number(alpha) / (alphaPercent ? 100 : 1),
  };
}

/** OKLCH to linear-light sRGB (Björn Ottosson's OKLab matrices); channels may leave 0..1. */
function toLinearSrgb({ l, c, h }: Oklch): Rgb {
  const a = c * Math.cos((h * Math.PI) / 180);
  const b = c * Math.sin((h * Math.PI) / 180);
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
    -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
    -0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_,
  ];
}

const clamp = (value: number) => Math.min(1, Math.max(0, value));

function encode(linear: number): number {
  const v = clamp(linear);
  return v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
}

function decode(encoded: number): number {
  return encoded <= 0.04045 ? encoded / 12.92 : ((encoded + 0.055) / 1.055) ** 2.4;
}

/** Whether the colour exists in sRGB, so every screen shows the value the token names. */
export function inSrgbGamut(color: Oklch): boolean {
  return toLinearSrgb(color).every((channel) => channel >= -1e-4 && channel <= 1 + 1e-4);
}

/** The colour as gamma-encoded sRGB, clamped into the gamut; alpha is not applied. */
export function toRgb(color: Oklch): Rgb {
  const [r, g, b] = toLinearSrgb(color);
  return [encode(r), encode(g), encode(b)];
}

/** `top` painted at `alpha` over the opaque `bottom`, as a browser composites them. */
export function composite(top: Rgb, alpha: number, bottom: Rgb): Rgb {
  return [
    top[0] * alpha + bottom[0] * (1 - alpha),
    top[1] * alpha + bottom[1] * (1 - alpha),
    top[2] * alpha + bottom[2] * (1 - alpha),
  ];
}

/** WCAG 2.2's relative luminance. */
export function relativeLuminance([r, g, b]: Rgb): number {
  return 0.2126 * decode(r) + 0.7152 * decode(g) + 0.0722 * decode(b);
}

/** WCAG 2.2's contrast ratio, 1 to 21, whichever colour is lighter. */
export function contrastRatio(a: Rgb, b: Rgb): number {
  const [light, dark] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return ((light ?? 0) + 0.05) / ((dark ?? 0) + 0.05);
}

/** `#rrggbb`, lower case: for what needs hex (Mermaid's theme, the icons). */
export function toHex(rgb: Rgb): string {
  return `#${rgb
    .map((channel) =>
      Math.round(clamp(channel) * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}
