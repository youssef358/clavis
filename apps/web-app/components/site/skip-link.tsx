/**
 * The first stop of the keyboard on every page: it jumps over the header to the page's own
 * content (`<main id="main">`). Hidden until it has focus.
 */
export function SkipLink() {
  return (
    <a
      href="#main"
      className="sr-only rounded-md bg-background text-sm font-medium shadow-md focus:not-sr-only focus:fixed focus:px-3 focus:py-2 focus:top-3 focus:left-3 focus:z-50"
    >
      Skip to content
    </a>
  );
}
