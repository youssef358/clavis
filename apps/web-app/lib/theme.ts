/** Where the reader's choice is kept: "light" or "dark"; nothing means the system's. */
export const THEME_STORAGE_KEY = "clavis-theme";

export const THEME_CHOICES = ["light", "dark", "system"] as const;
export type ThemeChoice = (typeof THEME_CHOICES)[number];
export type ResolvedTheme = "light" | "dark";

/** The media query a browser answers with the system's preference. */
export const DARK_SCHEME_QUERY = "(prefers-color-scheme: dark)";

/** A stored value as a choice: anything but "light" or "dark" follows the system. */
export function parseThemeChoice(stored: string | null | undefined): ThemeChoice {
  return stored === "light" || stored === "dark" ? stored : "system";
}

/** The mode a choice shows, given what the system prefers. */
export function resolveTheme(choice: ThemeChoice, prefersDark: boolean): ResolvedTheme {
  if (choice !== "system") return choice;
  return prefersDark ? "dark" : "light";
}

/**
 * Runs in <head>, before the body is parsed, so the first paint is already in the reader's mode:
 * the stored choice (THEME_STORAGE_KEY), else the system's (DARK_SCHEME_QUERY), as the `dark`
 * class and `color-scheme` on <html>. Storage that throws (blocked cookies) falls back to the
 * system's. Plain ES5 with no dependency, since it runs before any bundle. It is one constant
 * string, so its hash is stable; the App Router also emits inline scripts per request, so a hash
 * alone cannot satisfy a Content-Security-Policy, and the nonce ThemeScript takes is the way to
 * allow it.
 */
export const THEME_SCRIPT =
  `(function(){var c=null;try{c=localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)})}catch(e){}` +
  `var d=c==="dark"||(c!=="light"&&window.matchMedia(${JSON.stringify(DARK_SCHEME_QUERY)}).matches);` +
  'var r=document.documentElement;r.classList.toggle("dark",d);' +
  'r.style.colorScheme=d?"dark":"light"})();';
