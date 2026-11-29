"use client";

import { MenuIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { DashboardNav } from "./dashboard-nav";

/**
 * The Organization's name and sections on a narrow screen, where the header has no room for
 * them: a menu button that opens them in a sheet, under the name, which closes once a section
 * is chosen.
 */
export function MobileNav({ organizationName }: { organizationName: string }) {
  const [open, setOpen] = useState(false);
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <Button variant="ghost" size="icon" aria-label="Menu" className="md:hidden">
          <MenuIcon aria-hidden />
        </Button>
      </SheetTrigger>
      <SheetContent side="right" className="data-[side=right]:w-72">
        <SheetHeader>
          <SheetTitle className="pr-8 wrap-anywhere">{organizationName}</SheetTitle>
          <SheetDescription className="sr-only">The organization&apos;s sections.</SheetDescription>
        </SheetHeader>
        <DashboardNav vertical className="px-2" onNavigate={() => setOpen(false)} />
      </SheetContent>
    </Sheet>
  );
}
