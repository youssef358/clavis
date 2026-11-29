"use client";

import * as React from "react";
import { cn } from "cn";
import { Progress as ProgressPrimitive } from "radix-ui";

/**
 * How far something has gone, out of `max` (100 unless given): a deep teal fill on the teal wash.
 * Radix reads `value` and `max` into the bar's ARIA values, so both reach it; name the bar
 * (`aria-label`), since a bar alone does not say what it measures. A value outside [0, max] is
 * clamped and a non-finite one counts as 0, so the bar and its ARIA values never disagree; no
 * value at all leaves the bar indeterminate, as Radix draws it.
 */
function Progress({
  className,
  value,
  max = 100,
  ...props
}: React.ComponentProps<typeof ProgressPrimitive.Root>) {
  const measured =
    value === null || value === undefined
      ? null
      : Math.min(Math.max(Number.isFinite(value) ? value : 0, 0), Math.max(max, 0));
  const percent = measured === null || max <= 0 ? 0 : (measured / max) * 100;

  return (
    <ProgressPrimitive.Root
      data-slot="progress"
      value={measured}
      max={max}
      className={cn(
        "relative flex h-1.5 w-full items-center overflow-x-hidden rounded-full bg-secondary",
        className,
      )}
      {...props}
    >
      <ProgressPrimitive.Indicator
        data-slot="progress-indicator"
        className="size-full flex-1 bg-secondary-foreground transition-transform duration-(--duration-base) ease-standard motion-reduce:transition-none"
        style={{ transform: `translateX(-${100 - percent}%)` }}
      />
    </ProgressPrimitive.Root>
  );
}

export { Progress };
