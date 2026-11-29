import { cn } from "@/lib/utils";

// The sections a header links to (the Organization's, and the site's public listing): when one
// is the current page or holds it, and how its link looks.

/** Whether `pathname` is the section at `path` or a page below it. */
export function withinSection(pathname: string, path: string): boolean {
  return pathname === path || pathname.startsWith(`${path}/`);
}

/**
 * A section link's `aria-current`: "page" on the section's own page, "true" below it (a
 * repository in the Workspace, a public wiki under the listing), none elsewhere.
 */
export function sectionCurrent(
  pathname: string,
  path: string,
  active: boolean,
): "page" | "true" | undefined {
  if (!active) return undefined;
  return pathname === path ? "page" : "true";
}

/** A section link: muted, on one line, and on a muted ground while it is current. */
export function sectionLinkClass(active: boolean): string {
  return cn(
    "rounded-md px-2.5 py-1.5 text-sm whitespace-nowrap text-muted-foreground transition-colors hover:text-foreground",
    active && "bg-muted font-medium text-foreground",
  );
}
