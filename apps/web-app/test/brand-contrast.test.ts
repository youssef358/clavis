// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { composite, contrastRatio, inSrgbGamut, parseOklch, toHex, toRgb } from "@/lib/brand/color";
import { BRAND_HEX } from "@/lib/brand/identity";
import {
  CONTRAST_PAIRS,
  THEME_MODES,
  type ContrastPair,
  pairContrast,
  pairsIn,
  parseTokenBlocks,
  resolveColor,
} from "@/lib/brand/tokens";

// The tokens as the browser gets them: the text of app/globals.css, not a copy.
const CSS = readFileSync(fileURLToPath(new URL("../app/globals.css", import.meta.url)), "utf8");
const TOKENS = parseTokenBlocks(CSS);

describe("colour arithmetic", () => {
  it("reads oklch() as globals.css writes it", () => {
    expect(parseOklch("oklch(0.5 0.1 200)")).toEqual({ l: 0.5, c: 0.1, h: 200, alpha: 1 });
    expect(parseOklch("oklch(50% 0.1 200deg / 40%)")).toEqual({
      l: 0.5,
      c: 0.1,
      h: 200,
      alpha: 0.4,
    });
    expect(() => parseOklch("#ffffff")).toThrow(/oklch/);
  });

  it("gives WCAG's ratios for black, white and a known grey", () => {
    const white = toRgb(parseOklch("oklch(1 0 0)"));
    const black = toRgb(parseOklch("oklch(0 0 0)"));
    expect(contrastRatio(white, black)).toBeCloseTo(21, 1);
    expect(contrastRatio(black, white)).toBeCloseTo(21, 1);
    // #767676 on white is the classic 4.54:1.
    const grey = toRgb(parseOklch("oklch(0.5658 0 0)"));
    expect(contrastRatio(grey, white)).toBeCloseTo(4.54, 1);
  });
});

describe("the brand tokens (app/globals.css)", () => {
  it("declares the same tokens in both modes", () => {
    expect([...TOKENS.dark.keys()].sort()).toEqual(
      [...TOKENS.light.keys()].filter((name) => !NOT_PER_MODE.has(name)).sort(),
    );
  });

  it.each(THEME_MODES)("keeps every %s colour inside sRGB", (mode) => {
    const outside = [...TOKENS[mode].entries()]
      .filter(([, value]) => value.startsWith("oklch("))
      .filter(([, value]) => !inSrgbGamut(parseOklch(value)))
      .map(([name]) => name);
    expect(outside).toEqual([]);
  });

  it.each(THEME_MODES)("meets WCAG 2.2 AA for every pair the components draw, %s", (mode) => {
    const failures = pairsIn(mode)
      .map((pair) => ({
        pair,
        ratio: pairContrast(TOKENS[mode], pair),
      }))
      .filter(({ pair, ratio }) => ratio < pair.min)
      .map(({ pair, ratio }) => `${pair.use}: ${ratio.toFixed(2)} < ${pair.min}`);
    expect(failures).toEqual([]);
  });

  it("keeps the accent and the error colour apart in both modes", () => {
    // Oxblood is never an error colour: the two must not read as the same red.
    for (const mode of THEME_MODES) {
      const primary = resolveColor(TOKENS[mode], "primary");
      const destructive = resolveColor(TOKENS[mode], "destructive");
      const gap = Math.abs(primary.h - destructive.h);
      const hueDistance = Math.min(gap, 360 - gap);
      expect(hueDistance + Math.abs(primary.c - destructive.c) * 100).toBeGreaterThan(5);
    }
  });

  it("holds every code colour to 4.5:1 on a code block's surface", () => {
    const code = [...TOKENS.light.keys()].filter((name) => name.startsWith("code-")).sort();
    expect(code).toEqual([
      "code-comment",
      "code-keyword",
      "code-number",
      "code-string",
      "code-title",
    ]);
    for (const token of code) {
      const pair = CONTRAST_PAIRS.find(
        (candidate) => candidate.fg.token === token && candidate.bg.at(-1)?.token === "muted",
      );
      expect(pair?.min, token).toBe(4.5);
    }
  });
});

describe("the contrast proof's own arithmetic", () => {
  const block = (entries: Record<string, string>) => new Map(Object.entries(entries));

  it("composites white at half alpha over black into mid grey", () => {
    expect(composite([1, 1, 1], 0.5, [0, 0, 0])).toEqual([0.5, 0.5, 0.5]);
  });

  it("measures #cb2526 at 10% over white against #cb2526 text as 4.68", () => {
    const surface = composite([0xcb / 255, 0x25 / 255, 0x26 / 255], 0.1, [1, 1, 1]);
    expect(contrastRatio([0xcb / 255, 0x25 / 255, 0x26 / 255], surface)).toBeCloseTo(4.68, 2);
  });

  it("composites a token's own alpha instead of treating it as opaque", () => {
    const tokens = block({
      page: "oklch(1 0 0)",
      ink: "oklch(0 0 0)",
      veil: "oklch(0 0 0 / 50%)",
    });
    const pair = (fg: string): ContrastPair => ({
      use: "test",
      fg: { token: fg },
      bg: [{ token: "page" }, { token: "veil" }],
      min: 4.5,
    });
    // Black at 50% over white is mid grey, so black on it is far from 21:1.
    const ratio = pairContrast(tokens, pair("ink"));
    const grey = composite([0, 0, 0], 0.5, [1, 1, 1]);
    expect(ratio).toBeCloseTo(contrastRatio([0, 0, 0], grey), 5);
    expect(ratio).toBeLessThan(10);
    // The foreground's own alpha counts too.
    const faint = pairContrast(tokens, {
      use: "test",
      fg: { token: "veil" },
      bg: [{ token: "page" }],
      min: 4.5,
    });
    expect(faint).toBeCloseTo(contrastRatio(grey, [1, 1, 1]), 5);
  });

  it("refuses a surface whose bottom layer is translucent", () => {
    const tokens = block({ veil: "oklch(0 0 0 / 50%)", ink: "oklch(0 0 0)" });
    expect(() =>
      pairContrast(tokens, { use: "test", fg: { token: "ink" }, bg: [{ token: "veil" }], min: 3 }),
    ).toThrow(/opaque/);
  });

  it("refuses a rule that is not closed", () => {
    const css = "\n:root,\n.light {\n  --a: oklch(1 0 0);\n";
    expect(() => parseTokenBlocks(css)).toThrow(/closed/);
  });
});

describe("the hex mirror (lib/brand/identity.ts)", () => {
  it.each(THEME_MODES)("matches the %s tokens", (mode) => {
    const mirrored = Object.entries(BRAND_HEX[mode]).map(([name, hex]) => [name, hex]);
    const actual = mirrored.map(([name = ""]) => [
      name,
      toHex(toRgb(resolveColor(TOKENS[mode], name))),
    ]);
    expect(actual).toEqual(mirrored);
  });
});

/** Tokens only the light rule declares: sizes and timings that do not change with the mode. */
const NOT_PER_MODE = new Set(["radius", "duration-fast", "duration-base", "duration-slow"]);
