import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeScript } from "@/components/theme/theme-script";
import { ThemeToggle } from "@/components/theme/theme-toggle";
import { setThemeChoice, useTheme } from "@/lib/theme-store";
import {
  DARK_SCHEME_QUERY,
  THEME_SCRIPT,
  THEME_STORAGE_KEY,
  parseThemeChoice,
  resolveTheme,
} from "@/lib/theme";

/** A system preference the test can flip, as an OS setting would. */
function systemScheme(dark: boolean) {
  const listeners = new Set<() => void>();
  const media = {
    get matches() {
      return dark;
    },
    media: DARK_SCHEME_QUERY,
    addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
  };
  const other = {
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query) =>
      (query === DARK_SCHEME_QUERY
        ? media
        : { ...other, media: query }) as unknown as MediaQueryList,
  );
  return {
    flip(next: boolean) {
      dark = next;
      for (const listener of listeners) listener();
    },
  };
}

const root = () => document.documentElement;

beforeEach(() => {
  localStorage.clear();
  root().className = "";
  root().style.colorScheme = "";
});

afterEach(() => {
  vi.restoreAllMocks();
  // Storage works again: this drops a choice the store held in memory for the page.
  setThemeChoice("system");
});

/** Shows what useTheme reports. */
function Probe() {
  const { choice, resolved } = useTheme();
  return <p data-testid="probe">{`${choice}:${resolved}`}</p>;
}
const probe = () => screen.getByTestId("probe").textContent;

describe("parseThemeChoice and resolveTheme", () => {
  it("keeps light and dark, and reads anything else as the system's", () => {
    expect(["light", "dark", "system", null, "blue"].map(parseThemeChoice)).toEqual([
      "light",
      "dark",
      "system",
      "system",
      "system",
    ]);
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
    expect(resolveTheme("light", true)).toBe("light");
  });
});

describe("THEME_SCRIPT", () => {
  /** Runs the script in the page's global scope, as the browser runs an inline script. */
  const run = () => void globalThis.eval(THEME_SCRIPT);

  it("follows the system when nothing is stored", () => {
    systemScheme(true);
    run();
    expect(root().classList.contains("dark")).toBe(true);
    expect(root().style.colorScheme).toBe("dark");
  });

  it("puts the stored choice before the system's", () => {
    systemScheme(true);
    localStorage.setItem(THEME_STORAGE_KEY, "light");
    run();
    expect(root().classList.contains("dark")).toBe(false);
    expect(root().style.colorScheme).toBe("light");

    systemScheme(false);
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    run();
    expect(root().classList.contains("dark")).toBe(true);
  });

  it("falls back to the system when storage throws", () => {
    systemScheme(true);
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    run();
    expect(root().classList.contains("dark")).toBe(true);
  });

  it("is what ThemeScript renders, with the nonce a Content-Security-Policy would give it", () => {
    const html = renderToString(<ThemeScript nonce="abc123" />);
    expect(html).toContain(`<script nonce="abc123">${THEME_SCRIPT}</script>`);
    expect(renderToString(<ThemeScript />)).toContain(`<script>${THEME_SCRIPT}</script>`);
  });
});

describe("ThemeToggle", () => {
  function open() {
    fireEvent.keyDown(screen.getByRole("button", { name: "Theme" }), { key: "Enter" });
    return screen.getByRole("menu");
  }

  it("offers light, dark and the system's, with the current choice checked", () => {
    systemScheme(false);
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    render(<ThemeToggle />);
    const items = within(open()).getAllByRole("menuitemradio");
    expect(items.map((item) => [item.textContent, item.getAttribute("aria-checked")])).toEqual([
      ["Light", "false"],
      ["Dark", "true"],
      ["System", "false"],
    ]);
  });

  it("shows and remembers a choice, and forgets it for the system's", () => {
    systemScheme(false);
    render(<ThemeToggle />);
    fireEvent.click(within(open()).getByRole("menuitemradio", { name: "Dark" }));
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(root().classList.contains("dark")).toBe(true);
    expect(root().style.colorScheme).toBe("dark");

    fireEvent.click(within(open()).getByRole("menuitemradio", { name: "System" }));
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();
    expect(root().classList.contains("dark")).toBe(false);
  });

  it("follows the system while the choice is the system's, and only then", () => {
    const system = systemScheme(false);
    render(<ThemeToggle />);
    act(() => system.flip(true));
    expect(root().classList.contains("dark")).toBe(true);
    act(() => system.flip(false));
    expect(root().classList.contains("dark")).toBe(false);
    act(() => system.flip(true));
    expect(root().classList.contains("dark")).toBe(true);

    fireEvent.click(within(open()).getByRole("menuitemradio", { name: "Light" }));
    act(() => system.flip(false));
    act(() => system.flip(true));
    expect(root().classList.contains("dark")).toBe(false);
  });
});

describe("useTheme", () => {
  it("corrects <html> when it subscribes, as when the script did not run", () => {
    systemScheme(false);
    root().classList.add("dark");
    root().style.colorScheme = "dark";
    render(<Probe />);
    expect(root().classList.contains("dark")).toBe(false);
    expect(root().style.colorScheme).toBe("light");
    expect(probe()).toBe("system:light");
  });

  it("re-applies and re-renders on a storage event for its key, and for a clear", () => {
    systemScheme(false);
    render(<Probe />);

    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    act(() => void window.dispatchEvent(new StorageEvent("storage", { key: THEME_STORAGE_KEY })));
    expect(root().classList.contains("dark")).toBe(true);
    expect(probe()).toBe("dark:dark");

    localStorage.clear();
    act(() => void window.dispatchEvent(new StorageEvent("storage", { key: null })));
    expect(root().classList.contains("dark")).toBe(false);
    expect(probe()).toBe("system:light");
  });

  it("ignores a storage event for another key", () => {
    systemScheme(false);
    render(<Probe />);
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    act(() => void window.dispatchEvent(new StorageEvent("storage", { key: "other" })));
    expect(root().classList.contains("dark")).toBe(false);
    expect(probe()).toBe("system:light");
  });

  it("keeps a choice for the page when storage is blocked", () => {
    const system = systemScheme(false);
    const blocked = () => {
      throw new DOMException("blocked", "SecurityError");
    };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(blocked);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(blocked);
    render(<Probe />);

    act(() => setThemeChoice("dark"));
    expect(probe()).toBe("dark:dark");

    act(() => system.flip(true));
    act(() => system.flip(false));
    expect(root().classList.contains("dark")).toBe(true);
    expect(probe()).toBe("dark:dark");
  });
});
