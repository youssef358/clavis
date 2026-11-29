"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { PUBLIC_WIKIS_PATH } from "@/lib/public-wikis";
import { sectionCurrent, sectionLinkClass, withinSection } from "@/lib/sections";
import { cn } from "@/lib/utils";
import { REPOS_PATH, settingsPath, workspacePath } from "@/lib/workspace";

/**
 * The Organization's sections, and the public listing between them. Repository and wiki pages
 * belong to the Workspace; a public wiki belongs to the listing. A row in the header, a column
 * in the narrow screen's menu (`vertical`), which passes `onNavigate` to close itself when a
 * section is chosen.
 */
export function DashboardNav({
  vertical = false,
  className,
  onNavigate,
}: {
  vertical?: boolean;
  className?: string;
  onNavigate?: () => void;
}) {
  const pathname = usePathname();
  const workspace = workspacePath();
  const settings = settingsPath();
  const items = [
    {
      href: workspace,
      label: "Workspace",
      active: withinSection(pathname, workspace) || withinSection(pathname, REPOS_PATH),
    },
    {
      href: PUBLIC_WIKIS_PATH,
      label: "Public wikis",
      active: withinSection(pathname, PUBLIC_WIKIS_PATH),
    },
    { href: settings, label: "Settings", active: withinSection(pathname, settings) },
  ];

  return (
    <nav
      aria-label="Organization"
      className={cn("flex gap-1", vertical ? "flex-col" : "items-center", className)}
    >
      {items.map((item) => (
        <Link
          key={item.href}
          href={item.href}
          aria-current={sectionCurrent(pathname, item.href, item.active)}
          onClick={onNavigate}
          className={sectionLinkClass(item.active)}
        >
          {item.label}
        </Link>
      ))}
    </nav>
  );
}
