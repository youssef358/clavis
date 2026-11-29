"use client";

import { ChevronDownIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * The wiki's page list beside the article, and above it on a narrow screen, where it starts
 * folded behind a "Pages" button so the article comes first. Folded only below `md`: wider, the
 * list is always shown and the button is gone.
 */
export function WikiPageList({ count, children }: { count: number; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="flex flex-col gap-4">
      <Button
        type="button"
        variant="outline"
        className="justify-between md:hidden"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        Pages ({count})
        <ChevronDownIcon aria-hidden className={cn("transition-transform", open && "rotate-180")} />
      </Button>
      <div id={id} className={cn("flex flex-col gap-6", !open && "max-md:hidden")}>
        {children}
      </div>
    </div>
  );
}
