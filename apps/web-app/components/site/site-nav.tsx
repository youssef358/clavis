"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { sectionCurrent, sectionLinkClass, withinSection } from "@/lib/sections";
import { PUBLIC_WIKIS_PATH } from "@/lib/public-wikis";

/** The site's one section, the public listing, current on it and on every public wiki. */
export function SiteNav() {
  const pathname = usePathname();
  const active = withinSection(pathname, PUBLIC_WIKIS_PATH);
  return (
    <nav aria-label="Site" className="flex items-center">
      <Link
        href={PUBLIC_WIKIS_PATH}
        aria-current={sectionCurrent(pathname, PUBLIC_WIKIS_PATH, active)}
        className={sectionLinkClass(active)}
      >
        Public wikis
      </Link>
    </nav>
  );
}
