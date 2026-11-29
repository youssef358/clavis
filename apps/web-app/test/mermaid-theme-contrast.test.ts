// @vitest-environment node
import { beforeAll, describe, expect, it } from "vitest";
import { MERMAID_SECURE_DEFAULTS, mermaidConfig } from "@/components/wiki/mermaid-diagram";
import { composite, contrastRatio, type Rgb } from "@/lib/brand/color";
import type { ResolvedTheme } from "@/lib/theme";

// Most colours a diagram is drawn in are ones mermaid derives from the few mermaidConfig gives
// it (lightened, darkened, hue-rotated, or its own defaults), so this test asks the real
// mermaid 12.1.0 for them: initialize, then read back the theme variables it computed.
// initialize needs no DOM; rendering does, and is checked in a browser. Gantt charts are left
// out: mermaid fixes several of their colours ("red", "lightgrey", "white") whatever the theme.

const MODES: readonly ResolvedTheme[] = ["light", "dark"];

/** The colour names mermaid's base theme writes for the variables measured here. */
const NAMED: Readonly<Record<string, Rgb>> = { black: [0, 0, 0], white: [1, 1, 1] };

const clamp = (value: number) => Math.min(1, Math.max(0, value));

/** CSS's hsl() to sRGB, each channel 0..1; the hue may be negative, as khroma writes it. */
function hslToRgb(hue: number, saturation: number, lightness: number): Rgb {
  const h = ((hue % 360) + 360) % 360;
  const s = clamp(saturation / 100);
  const l = clamp(lightness / 100);
  const a = s * Math.min(l, 1 - l);
  const channel = (n: number) => {
    const k = (n + h / 30) % 12;
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [channel(0), channel(8), channel(4)];
}

const HEX = /^#([\da-f]{3}|[\da-f]{6})$/;
const RGB = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/;
const HSL = /^hsla?\(\s*(-?[\d.]+)\s*,\s*([\d.]+)%\s*,\s*([\d.]+)%\s*(?:,\s*([\d.]+)\s*)?\)$/;

/**
 * A colour as mermaid's theme writes it: #rgb, #rrggbb, rgb(), hsl() or a name above. A
 * translucent colour throws: measuring it needs the layer under it, which a pair names instead.
 */
function parseColor(value: string): Rgb {
  const text = value.trim().toLowerCase();
  const named = NAMED[text];
  if (named) return named;
  const hex = HEX.exec(text)?.[1];
  if (hex) {
    const full = hex.length === 3 ? [...hex].map((digit) => digit + digit).join("") : hex;
    return [0, 2, 4].map((at) => parseInt(full.slice(at, at + 2), 16) / 255) as unknown as Rgb;
  }
  const rgb = RGB.exec(text);
  if (rgb && (rgb[4] === undefined || Number(rgb[4]) === 1)) {
    return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])].map((channel) =>
      clamp(channel / 255),
    ) as unknown as Rgb;
  }
  const hsl = HSL.exec(text);
  if (hsl && (hsl[4] === undefined || Number(hsl[4]) === 1)) {
    return hslToRgb(Number(hsl[1]), Number(hsl[2]), Number(hsl[3]));
  }
  throw new Error(`not an opaque colour this test reads: ${value}`);
}

/** A text (or line) colour and what it is drawn on, both named by mermaid's theme variables. */
interface DiagramPair {
  use: string;
  fg: string;
  bg: string;
  /** The opacity mermaid paints `bg` at, over the diagram's background. */
  bgAlpha?: number;
  min: 4.5 | 3;
}

/**
 * The pairs mermaid 12.1's stylesheets draw in the diagrams a code wiki uses: flowcharts,
 * sequence, class, state and ER diagrams, and git graphs. Text needs 4.5:1, lines 3:1.
 */
const PAIRS: readonly DiagramPair[] = [
  { use: "flowchart node labels", fg: "nodeTextColor", bg: "mainBkg", min: 4.5 },
  {
    use: "nodes in the secondary colour",
    fg: "secondaryTextColor",
    bg: "secondaryColor",
    min: 4.5,
  },
  { use: "nodes in the tertiary colour", fg: "tertiaryTextColor", bg: "tertiaryColor", min: 4.5 },
  { use: "subgraph titles", fg: "titleColor", bg: "clusterBkg", min: 4.5 },
  { use: "flowchart edge labels", fg: "nodeTextColor", bg: "edgeLabelBackground", min: 4.5 },
  { use: "notes", fg: "noteTextColor", bg: "noteBkgColor", min: 4.5 },
  { use: "edges and arrowheads", fg: "lineColor", bg: "background", min: 3 },
  { use: "node borders", fg: "nodeBorder", bg: "background", min: 3 },

  { use: "sequence actors", fg: "actorTextColor", bg: "actorBkg", min: 4.5 },
  { use: "sequence messages", fg: "signalTextColor", bg: "background", min: 4.5 },
  { use: "sequence loop and alt labels", fg: "labelTextColor", bg: "labelBoxBkgColor", min: 4.5 },
  { use: "sequence loop and alt conditions", fg: "loopTextColor", bg: "background", min: 4.5 },
  { use: "sequence numbers", fg: "sequenceNumberColor", bg: "signalColor", min: 4.5 },

  { use: "class names, members and relation labels", fg: "classText", bg: "mainBkg", min: 4.5 },

  { use: "state names", fg: "stateLabelColor", bg: "stateBkg", min: 4.5 },
  { use: "transition labels", fg: "transitionLabelColor", bg: "edgeLabelBackground", min: 4.5 },
  {
    use: "transition label boxes",
    fg: "transitionLabelColor",
    bg: "labelBackgroundColor",
    min: 4.5,
  },
  {
    use: "composite state titles",
    fg: "stateLabelColor",
    bg: "compositeTitleBackground",
    min: 4.5,
  },

  { use: "ER entity names", fg: "nodeTextColor", bg: "mainBkg", min: 4.5 },
  { use: "ER attribute rows, odd", fg: "nodeTextColor", bg: "rowOdd", min: 4.5 },
  { use: "ER attribute rows, even", fg: "nodeTextColor", bg: "rowEven", min: 4.5 },
  { use: "ER relationship labels", fg: "textColor", bg: "edgeLabelBackground", min: 4.5 },

  // mermaid cycles through eight branch colours.
  ...Array.from({ length: 8 }, (_, branch) => ({
    use: `git branch ${branch} labels`,
    fg: `gitBranchLabel${branch}`,
    bg: `git${branch}`,
    min: 4.5 as const,
  })),
  { use: "git tags", fg: "tagLabelColor", bg: "tagLabelBackground", min: 4.5 },
  {
    use: "git commit labels",
    fg: "commitLabelColor",
    bg: "commitLabelBackground",
    bgAlpha: 0.5,
    min: 4.5,
  },
];

type ThemeVariables = Readonly<Record<string, unknown>>;

/** The theme variables mermaid derives from mermaidConfig(mode). */
async function derivedTheme(mode: ResolvedTheme): Promise<ThemeVariables> {
  const { default: mermaid } = await import("mermaid");
  mermaid.initialize(mermaidConfig(mode));
  return mermaid.mermaidAPI.getSiteConfig().themeVariables as ThemeVariables;
}

function colourOf(vars: ThemeVariables, name: string): Rgb {
  const value = vars[name];
  if (typeof value !== "string") throw new Error(`mermaid derived no colour for ${name}`);
  return parseColor(value);
}

function pairContrast(vars: ThemeVariables, pair: DiagramPair): number {
  const bg = colourOf(vars, pair.bg);
  const under =
    pair.bgAlpha === undefined ? bg : composite(bg, pair.bgAlpha, colourOf(vars, "background"));
  return contrastRatio(colourOf(vars, pair.fg), under);
}

describe("the colour notations mermaid's theme writes", () => {
  it("reads hex, rgb(), hsl() and names as sRGB", () => {
    expect(parseColor("#1e2230")).toEqual([30 / 255, 34 / 255, 48 / 255]);
    expect(parseColor("#fff")).toEqual([1, 1, 1]);
    expect(parseColor("rgb(60, 56.25, 71.25)")).toEqual([60 / 255, 56.25 / 255, 71.25 / 255]);
    expect(parseColor("black")).toEqual([0, 0, 0]);
    expect(parseColor("hsl(0, 0%, 100%)")).toEqual([1, 1, 1]);
    const teal = parseColor("hsl(-180, 100%, 25%)");
    expect(teal.map((channel) => Math.round(channel * 255))).toEqual([0, 128, 128]);
    expect(() => parseColor("rgba(185, 185, 185, 0.5)")).toThrow(/opaque/);
    expect(() => parseColor("lightgrey")).toThrow(/opaque/);
  });
});

// mermaid's first import takes a few seconds on a loaded machine: it happens here, under the
// hook's own timeout, rather than inside the first test's.
beforeAll(async () => {
  await import("mermaid");
}, 30_000);

describe("a diagram's own configuration, under mermaidConfig", () => {
  it("lists every key mermaid 12.1.0 keeps from a diagram by default", async () => {
    const { default: mermaid } = await import("mermaid");
    expect(MERMAID_SECURE_DEFAULTS).toEqual(mermaid.mermaidAPI.defaultConfig.secure);
    for (const mode of MODES) {
      expect(mermaidConfig(mode).secure).toEqual(expect.arrayContaining(MERMAID_SECURE_DEFAULTS));
    }
  });

  it.each(MODES)("cannot change the %s theme, from a directive or front matter", async (mode) => {
    const { default: mermaid } = await import("mermaid");
    const config = mermaidConfig(mode);
    mermaid.initialize(config);
    const overrides = JSON.stringify({
      theme: "dark",
      themeVariables: { primaryColor: "#ff0000", darkMode: mode !== "dark" },
      themeCSS: ".node rect { fill: red }",
      darkMode: mode !== "dark",
      fontFamily: "Comic Sans MS",
      flowchart: { theme: "dark" },
    });
    for (const source of [
      `%%{init: ${overrides}}%%\nflowchart TD\n  A --> B`,
      `---\nconfig: ${overrides}\n---\nflowchart TD\n  A --> B`,
    ]) {
      await mermaid.parse(source);
      const applied = mermaid.mermaidAPI.getConfig();
      const vars = applied.themeVariables as ThemeVariables;
      expect(applied.theme).toBe("base");
      expect(vars.primaryColor).toBe(config.themeVariables.primaryColor);
      expect(vars.darkMode).toBe(mode === "dark");
      expect(applied.themeCSS).toBeUndefined();
      expect(applied.fontFamily).toBe(config.fontFamily);
      // mermaid also reads a theme nested under the diagram's own section: it keeps its default.
      expect(applied.flowchart?.theme).toBe(mermaid.mermaidAPI.defaultConfig.flowchart?.theme);
    }
  });
});

describe("mermaid's theme, as mermaid 12.1.0 derives it from mermaidConfig", () => {
  it.each(MODES)("takes darkMode and the node shadow from the %s config", async (mode) => {
    const vars = await derivedTheme(mode);
    expect(vars.darkMode).toBe(mode === "dark");
    expect(vars.dropShadow).toBe(mermaidConfig(mode).themeVariables.dropShadow);
  });

  it.each(MODES)("meets WCAG 2.2 AA for the text and lines diagrams draw, %s", async (mode) => {
    const vars = await derivedTheme(mode);
    const failures = PAIRS.map((pair) => ({ pair, ratio: pairContrast(vars, pair) }))
      .filter(({ pair, ratio }) => ratio < pair.min)
      .map(({ pair, ratio }) => `${pair.use}: ${pair.fg} on ${pair.bg}, ${ratio.toFixed(2)}:1`);
    expect(failures).toEqual([]);
  });
});
