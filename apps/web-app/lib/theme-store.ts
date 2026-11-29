import "client-only";
import { useSyncExternalStore } from "react";
import {
  DARK_SCHEME_QUERY,
  THEME_STORAGE_KEY,
  parseThemeChoice,
  resolveTheme,
  type ResolvedTheme,
  type ThemeChoice,
} from "./theme";

/** Sent on window when this tab changes the theme. */
const THEME_CHANGED = "clavis-theme-change";

/** The choice made on this page while storage refuses writes; it outranks storage until a write works. */
let pageChoice: ThemeChoice | null = null;

function storedChoice(): ThemeChoice {
  if (pageChoice !== null) return pageChoice;
  try {
    return parseThemeChoice(localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return "system";
  }
}

function systemPrefersDark(): boolean {
  return window.matchMedia(DARK_SCHEME_QUERY).matches;
}

/** Shows `theme`: the `dark` class and `color-scheme` on <html>, as THEME_SCRIPT sets them. */
function applyTheme(theme: ResolvedTheme): void {
  const root = document.documentElement;
  root.classList.toggle("dark", theme === "dark");
  root.style.colorScheme = theme;
}

/** Remembers the reader's choice (system: forgets it) and shows it at once. */
export function setThemeChoice(choice: ThemeChoice): void {
  try {
    if (choice === "system") localStorage.removeItem(THEME_STORAGE_KEY);
    else localStorage.setItem(THEME_STORAGE_KEY, choice);
    pageChoice = null;
  } catch {
    // Storage blocked: the choice holds for this page only.
    pageChoice = choice;
  }
  applyTheme(resolveTheme(choice, systemPrefersDark()));
  window.dispatchEvent(new Event(THEME_CHANGED));
}

/**
 * Listens for what changes the theme: this tab's choice, another tab's (a storage event), and
 * the system's preference, which is applied here while the choice is "system".
 */
function subscribe(onChange: () => void): () => void {
  const media = window.matchMedia(DARK_SCHEME_QUERY);
  const reapply = () => {
    applyTheme(resolveTheme(storedChoice(), media.matches));
    onChange();
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key === THEME_STORAGE_KEY || event.key === null) reapply();
  };
  media.addEventListener("change", reapply);
  window.addEventListener("storage", onStorage);
  window.addEventListener(THEME_CHANGED, onChange);
  // The page shows the right mode from here on even if THEME_SCRIPT did not run.
  applyTheme(resolveTheme(storedChoice(), media.matches));
  return () => {
    media.removeEventListener("change", reapply);
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(THEME_CHANGED, onChange);
  };
}

/** "<choice>:<shown mode>": a string, so React compares snapshots by value. */
function snapshot(): string {
  const shown = document.documentElement.classList.contains("dark") ? "dark" : "light";
  return `${storedChoice()}:${shown}`;
}

/** The server knows neither: the first render assumes the system's light mode. */
const SERVER_SNAPSHOT = "system:light";

/** The reader's choice, the mode it shows, and the way to change it. */
export function useTheme(): {
  choice: ThemeChoice;
  resolved: ResolvedTheme;
  setChoice: (choice: ThemeChoice) => void;
} {
  const current = useSyncExternalStore(subscribe, snapshot, () => SERVER_SNAPSHOT);
  const [choice, resolved] = current.split(":");
  return {
    choice: parseThemeChoice(choice),
    resolved: resolved === "dark" ? "dark" : "light",
    setChoice: setThemeChoice,
  };
}
