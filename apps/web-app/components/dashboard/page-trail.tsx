import Link from "next/link";
import { Fragment } from "react";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import type { TrailEntry } from "@/lib/trail";

/**
 * A page's breadcrumbs, a navigation landmark named "Breadcrumb": each entry links up the
 * Workspace, and the last one is the page itself, marked current and not a link. A long
 * repository name wraps rather than widen the page.
 */
export function PageTrail({
  entries,
  className,
}: {
  entries: readonly TrailEntry[];
  className?: string;
}) {
  return (
    <Breadcrumb className={className}>
      <BreadcrumbList>
        {entries.map((entry, index) => {
          const last = index === entries.length - 1;
          return (
            <Fragment key={`${index}:${entry.label}`}>
              {index > 0 ? <BreadcrumbSeparator /> : null}
              <BreadcrumbItem className="min-w-0 wrap-anywhere">
                {last ? (
                  <BreadcrumbPage>{entry.label}</BreadcrumbPage>
                ) : entry.href === undefined ? (
                  <span>{entry.label}</span>
                ) : (
                  <BreadcrumbLink asChild>
                    <Link href={entry.href}>{entry.label}</Link>
                  </BreadcrumbLink>
                )}
              </BreadcrumbItem>
            </Fragment>
          );
        })}
      </BreadcrumbList>
    </Breadcrumb>
  );
}
