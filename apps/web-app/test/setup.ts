import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

// Testing Library unmounts what a test rendered only when the runner exposes a
// global afterEach, and Vitest does not (no `globals: true`).
afterEach(cleanup);

// jsdom has no matchMedia, which the theme store (lib/theme-store.ts) asks for the system's
// colour scheme: a system that prefers light, which never changes. test/theme.test.tsx stubs
// its own to flip it.
if (typeof window !== "undefined" && typeof window.matchMedia !== "function") {
  window.matchMedia = (query: string): MediaQueryList => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  });
}

// Nor ResizeObserver, which Radix's popper (a tooltip's arrow) measures with: one that never
// reports a size.
if (typeof window !== "undefined" && typeof window.ResizeObserver !== "function") {
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

// Nor Element.scrollTo, which @shadcn/react's MessageScroller calls on its viewport. jsdom lays
// nothing out, so a scroll only records the position it was asked for.
if (typeof Element !== "undefined" && typeof Element.prototype.scrollTo !== "function") {
  Element.prototype.scrollTo = function scrollTo(
    this: Element,
    options?: ScrollToOptions | number,
    y?: number,
  ) {
    const top = typeof options === "number" ? y : options?.top;
    if (typeof top === "number") this.scrollTop = top;
  };
}
