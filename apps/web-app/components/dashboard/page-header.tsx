import type { ReactNode } from "react";
import type { TrailEntry } from "@/lib/trail";
import { cn } from "@/lib/utils";
import { PageTrail } from "./page-trail";

/**
 * The top of a page under an Organization: its breadcrumbs, its one `h1` (the display serif,
 * 32 px, from the base layer's `h1` rule), the badges beside the title, a description in the
 * secondary colour, and the page's actions, beside the title from `sm` and below it on a phone.
 * A Server Component with no state: each slot is what the page passes.
 */
export function PageHeader({
  title,
  trail,
  description,
  badges,
  actions,
  className,
}: {
  title: ReactNode;
  trail?: readonly TrailEntry[];
  description?: ReactNode;
  badges?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col gap-3", className)}>
      {trail && trail.length > 0 ? <PageTrail entries={trail} /> : null}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <h1 className="min-w-0 text-[2rem] leading-tight wrap-anywhere">{title}</h1>
            {badges ? <div className="flex flex-wrap items-center gap-2">{badges}</div> : null}
          </div>
          {description ? (
            <div className="text-muted-foreground wrap-anywhere">{description}</div>
          ) : null}
        </div>
        {actions ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>
        ) : null}
      </div>
    </div>
  );
}
