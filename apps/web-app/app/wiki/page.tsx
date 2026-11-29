import { publicWikiList } from "@clavis/shared";
import type { Metadata } from "next";
import { PublicWikiListing } from "@/components/public/public-wiki-listing";
import { apiGet } from "@/lib/api/server";
import { getPublicReader } from "@/lib/public-reader";
import { publicWikisApiPath, searchQuery } from "@/lib/public-wikis";

export const metadata: Metadata = {
  title: "Public wikis · Clavis",
  description:
    "Every public repository Clavis has written a wiki for. Free to read, no account needed.",
};

const EMPTY = { wikis: [], total: 0, nextCursor: null };

/**
 * The public listing, for anyone, in the public frame (app/wiki/layout.tsx): every public
 * repository whose wiki an anonymous reader is served, newest published first, searched by
 * `?q=`. The first page is read here with no session; the listing searches and pages from the
 * browser. A failing API fails the page, as a public wiki's does.
 */
export default async function PublicWikisPage({ searchParams }: PageProps<"/wiki">) {
  const query = searchQuery((await searchParams).q);
  const [list, reader] = await Promise.all([
    apiGet(publicWikisApiPath({ query }), publicWikiList),
    getPublicReader(),
  ]);

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 py-8 md:px-6 md:py-10">
      <div className="flex flex-col gap-2">
        <h1 className="text-4xl md:text-5xl">Public wikis</h1>
        <p className="text-muted-foreground">
          Every public repository Clavis has written a wiki for. Free to read, no account needed.
        </p>
      </div>
      <PublicWikiListing
        initial={list ?? EMPTY}
        initialQuery={query}
        signedIn={reader.kind !== "visitor"}
      />
    </div>
  );
}
