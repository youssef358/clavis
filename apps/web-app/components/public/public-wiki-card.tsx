import type { PublicWikiEntry } from "@clavis/shared";
import { StarIcon } from "lucide-react";
import Link from "next/link";
import { formatStars, groupDigits, ownerInitials, pageCountText } from "@/lib/public-wikis";
import { formatUtcDay } from "@/lib/utc-time";
import { cn } from "@/lib/utils";
import { wikiBasePath } from "@/lib/wiki/paths";
import { publicWikiBase } from "@/lib/workspace";

/**
 * One public wiki, on the listing and the landing's shelf: a two-letter tile of the owner's name
 * where an avatar would be; the repository's name, a link to its wiki that the whole card
 * answers to; GitHub's description, as plain text in at most two lines; then the language, the
 * stars, the page count and the publish day. A field GitHub gave no value for is left out.
 * `heading` is the name's level in the page's outline; `className` may change the card's ground.
 */
export function PublicWikiCard({
  wiki,
  heading: Heading = "h2",
  className,
}: {
  wiki: PublicWikiEntry;
  heading?: "h2" | "h3";
  className?: string;
}) {
  const base = publicWikiBase(wiki.fullName);
  return (
    <div
      className={cn(
        "relative flex h-full flex-col gap-3 rounded-lg border bg-card p-5 text-card-foreground transition-colors hover:border-ring",
        className,
      )}
    >
      <Heading className="flex min-w-0 items-center gap-3 text-base font-semibold">
        <span
          aria-hidden
          className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted font-mono text-xs font-medium text-muted-foreground"
        >
          {ownerInitials(wiki.fullName)}
        </span>
        {base ? (
          <Link
            href={wikiBasePath(base)}
            className="min-w-0 rounded-sm wrap-anywhere after:absolute after:inset-0 after:rounded-lg"
          >
            {wiki.fullName}
          </Link>
        ) : (
          <span className="min-w-0 wrap-anywhere">{wiki.fullName}</span>
        )}
      </Heading>
      {wiki.description ? (
        <p className="line-clamp-2 text-sm leading-6 text-muted-foreground">{wiki.description}</p>
      ) : null}
      <p className="mt-auto flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
        {wiki.language ? <span>{wiki.language}</span> : null}
        {wiki.stars !== null ? (
          <span className="inline-flex items-center gap-1">
            <StarIcon aria-hidden className="size-3.5" />
            <span aria-hidden>{formatStars(wiki.stars)}</span>
            <span className="sr-only">
              {groupDigits(wiki.stars)} {wiki.stars === 1 ? "star" : "stars"}
            </span>
          </span>
        ) : null}
        <span>{pageCountText(wiki.pageCount)}</span>
        <span>
          <span className="sr-only">Published </span>
          <time dateTime={wiki.publishedAt}>{formatUtcDay(wiki.publishedAt)}</time>
        </span>
      </p>
    </div>
  );
}
