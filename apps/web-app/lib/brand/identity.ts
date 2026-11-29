/**
 * The brand's colours where CSS cannot reach them: the icons, which are drawn without a
 * stylesheet, and Mermaid's theme, which takes hex values. Each value is the sRGB of a token in
 * app/globals.css, and test/brand-contrast.test.ts fails when the two disagree, so the tokens
 * stay the single source of the palette.
 */
export const BRAND_HEX = {
  light: {
    background: "#ffffff",
    foreground: "#1e2230",
    card: "#fbfaf9",
    muted: "#f5f3f2",
    "muted-foreground": "#5b5d65",
    primary: "#852416",
    secondary: "#e4f3f4",
    "secondary-foreground": "#19474c",
    link: "#2f5d62",
    border: "#e6e5e3",
  },
  dark: {
    background: "#0d0f15",
    foreground: "#f5f3f1",
    card: "#15171d",
    muted: "#1e2026",
    "muted-foreground": "#a2a4ab",
    primary: "#e39a86",
    secondary: "#143034",
    "secondary-foreground": "#c2dedf",
    link: "#7abfc3",
    border: "#292b30",
  },
} as const;

/** The colours a mark may take: oxblood, ink or white, one per mark. */
export const OXBLOOD = BRAND_HEX.light.primary;
export const INK = BRAND_HEX.light.foreground;
export const WHITE = BRAND_HEX.light.background;
/** Oxblood as dark mode draws it, light enough to read on ink. */
export const OXBLOOD_ON_DARK = BRAND_HEX.dark.primary;
/** The deep teal: links and the focus ring. */
export const TEAL = BRAND_HEX.light.link;
