import type { PublicWikiList } from "@clavis/shared";
import Link from "next/link";
import { PUBLIC_WIKIS_PATH, groupDigits } from "@/lib/public-wikis";
import { cn } from "@/lib/utils";
import { PublicWikiCard } from "./public-wiki-card";

/** How many of the shelf's wikis a phone shows. */
const PHONE_SHELF = 3;

/**
 * The landing's shelf: the newest public wikis, the listing's first entries, as its cards (three
 * of them on a phone), and a link to all of them.
 */
export function WikiShelf({ shelf }: { shelf: PublicWikiList }) {
  return (
    <section aria-labelledby="public-wikis" className="border-y bg-card">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-5 px-4 py-10 md:px-6">
        <div className="flex items-baseline justify-between gap-4">
          <h2 id="public-wikis" className="text-2xl font-semibold">
            Public wikis
          </h2>
          <Link
            href={PUBLIC_WIKIS_PATH}
            className="text-sm font-medium text-link underline underline-offset-4"
          >
            Browse all {groupDigits(shelf.total)}
          </Link>
        </div>
        <ul className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {shelf.wikis.map((wiki, index) => (
            <li
              key={wiki.fullName}
              className={cn("min-w-0", index >= PHONE_SHELF && "max-md:hidden")}
            >
              <PublicWikiCard wiki={wiki} heading="h3" className="bg-background" />
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
