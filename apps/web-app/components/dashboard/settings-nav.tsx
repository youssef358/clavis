"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { membersPath, organizationSettingsPath } from "@/lib/members";
import { cn } from "@/lib/utils";
import { settingsPath } from "@/lib/workspace";

/** The sections of an Organization's settings: its LLM Configuration, its members, itself. */
export function SettingsNav() {
  const pathname = usePathname();
  const items = [
    { href: settingsPath(), label: "LLM Configuration" },
    { href: membersPath(), label: "Members" },
    { href: organizationSettingsPath(), label: "Organization" },
  ];
  return (
    <nav aria-label="Settings" className="flex flex-wrap gap-1 md:flex-col md:flex-nowrap">
      {items.map((item) => {
        const active = pathname === item.href;
        return (
          <Link
            key={item.href}
            href={item.href}
            aria-current={active ? "page" : undefined}
            className={cn(
              "rounded-md px-2.5 py-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground",
              active && "bg-muted font-medium text-foreground",
            )}
          >
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}
