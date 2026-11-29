import { useId } from "react";
import { cn } from "@/lib/utils";
import type { WikiHeading } from "@/lib/wiki/headings";

/**
 * A wiki page's own contents: its h2 and h3 sections in order, each a link to its heading's id,
 * the h3s set in under their h2. The links are fragments of the page, so plain anchors: there is
 * nothing to prefetch. A page with fewer than two sections has no contents to list.
 */
export function OnThisPage({ headings }: { headings: readonly WikiHeading[] }) {
  const titleId = useId();
  if (headings.length < 2) return null;
  return (
    <nav aria-labelledby={titleId} className="text-sm">
      <h2 id={titleId} className="mb-3 text-sm font-semibold text-muted-foreground">
        On this page
      </h2>
      <ol className="flex flex-col gap-1.5">
        {headings.map((heading) => (
          <li key={heading.id} className={cn(heading.depth === 3 && "pl-3")}>
            <a
              href={`#${heading.id}`}
              className="block text-muted-foreground transition-colors duration-(--duration-fast) ease-(--ease-standard) hover:text-foreground"
            >
              {heading.text}
            </a>
          </li>
        ))}
      </ol>
    </nav>
  );
}
