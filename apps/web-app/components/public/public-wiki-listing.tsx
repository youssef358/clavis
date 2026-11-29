"use client";

import { publicWikiList, type PublicWikiList } from "@clavis/shared";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  type FormEvent,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useTransition,
} from "react";
import { SignInAgreement } from "@/components/auth/sign-in-agreement";
import { SignInButton } from "@/components/auth/sign-in-button";
import { Button } from "@/components/ui/button";
import { clientGet } from "@/lib/api/client";
import {
  publicWikisApiPath,
  publicWikisPath,
  SEARCH_DEBOUNCE_MS,
  searchQuery,
  wikiCountText,
} from "@/lib/public-wikis";
import { addRepositoryPath } from "@/lib/workspace";
import { PublicWikiCard } from "./public-wiki-card";
import { WikiSearchField } from "./wiki-search-field";

const SHOW_MORE_FAILED = "Could not show more wikis. Try again in a moment.";

/**
 * Where a search that finds nothing, or an empty listing, leads: adding the repository, which
 * a visitor signs in for. The page's one oxblood element.
 */
function AddPrompt({ query, signedIn }: { query: string; signedIn: boolean }) {
  const next = addRepositoryPath(query);
  const searched = query !== "";
  return (
    <div className="flex flex-col items-start gap-3 rounded-lg border bg-card p-6">
      <h2 className="max-w-full text-lg font-semibold wrap-anywhere">
        {searched ? `No public wiki matches “${query}”` : "No public wiki yet"}
      </h2>
      <p className="text-muted-foreground">
        {searched
          ? "Add the repository and Clavis writes its wiki, once, for everyone to read."
          : "Add a repository and Clavis writes its wiki, once, for everyone to read."}
      </p>
      {signedIn ? (
        <Button asChild size="lg">
          <Link href={next}>
            {searched ? "Add it to your Workspace" : "Add one to your Workspace"}
          </Link>
        </Button>
      ) : (
        <>
          <SignInButton
            next={next}
            label={searched ? "Sign in to add it" : "Sign in to add one"}
            className="items-start"
          />
          <SignInAgreement />
        </>
      )}
    </div>
  );
}

/**
 * The public listing, below its title: the search box, the count, the cards and "Show more".
 * The page reads the first page on the server for the address's `?q=` and hands it here; what
 * is listed is always that first page, plus the pages "Show more" appended to it.
 *
 * Searching filters as you type: SEARCH_DEBOUNCE_MS after the last key (or at once on Enter)
 * the listing replaces the route with `/wiki?q=<words>` through Next's router, which renders
 * the page again on the server and hands the listing the new first page; the box keeps its
 * focus, and the address can be shared, survives a reload and agrees with Back and with the
 * header's link. The debounce compares the box with the words last asked for, so one Enter
 * asks once and a box emptied mid-search asks for every wiki. When a render arrives for any
 * words asked since the last render, the box is left as the reader has it (they may have typed
 * on, and the debounce asks again); a render for words not asked came from elsewhere (Back, a
 * link, a reload), and the box takes its words. Either way the pages "Show more" added are
 * dropped. While a render is on its way the count says "Searching…", outside the results, which
 * are marked busy. A failed search fails the page's render, which app/wiki/error.tsx answers.
 *
 * "Show more" reads the next page from the browser, through the rewrite, and appends it; focus
 * moves to its first wiki unless the reader took it elsewhere meanwhile. An answer that arrives
 * after a new render is dropped. While it loads the button stays focusable and says so. Without
 * JavaScript the form still searches, as a GET of /wiki.
 */
export function PublicWikiListing({
  initial,
  initialQuery,
  signedIn,
}: {
  initial: PublicWikiList;
  initialQuery: string;
  signedIn: boolean;
}) {
  const router = useRouter();
  const [searching, startSearch] = useTransition();
  const [value, setValue] = useState(initialQuery);
  /**
   * The words this listing asked the router for since the last render arrived, oldest first: a
   * render for any of them answers its own search.
   */
  const [asked, setAsked] = useState<string[]>([]);
  /** The words a search last asked for, or else the ones the page was rendered for. */
  const lastAsked = asked.at(-1) ?? initialQuery;
  /** The pages "Show more" appended to the server's first page. */
  const [added, setAdded] = useState<PublicWikiList[]>([]);
  const [showingMore, setShowingMore] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  /** The index of the first wiki "Show more" added, until it has taken focus. */
  const focusAt = useRef<number | null>(null);
  /** Counts "Show more" requests and server renders: an answer is kept only if none came since. */
  const latest = useRef(0);

  // A server render hands a new first page: what "Show more" added belongs to the old one.
  const [served, setServed] = useState(initial);
  if (served !== initial) {
    setServed(initial);
    setAdded([]);
    setShowingMore(false);
    setFailure(null);
    const own = asked.includes(initialQuery);
    // Newer words than these are still on their way; anything older is answered or superseded.
    setAsked(own && lastAsked !== initialQuery ? [lastAsked] : []);
    // Not the answer to this listing's search: the box takes the words it was rendered for.
    if (!own) setValue(initialQuery);
  }
  // Drops the answer to a request made before that render. A layout effect runs in the render's
  // own commit, so no click on the new page can start a request before the count moves on.
  useLayoutEffect(() => {
    latest.current += 1;
  }, [initial]);

  const wikis = [...initial.wikis, ...added.flatMap((page) => page.wikis)];
  const last = added.at(-1);
  const nextCursor = last ? last.nextCursor : initial.nextCursor;

  function search(query: string) {
    setAsked((words) => [...words, query]);
    setFailure(null);
    startSearch(() => router.replace(publicWikisPath(query), { scroll: false }));
  }

  async function showMore() {
    if (showingMore || !nextCursor) return;
    const ticket = ++latest.current;
    const from = wikis.length;
    setShowingMore(true);
    setFailure(null);
    try {
      const page = await clientGet(
        publicWikisApiPath({ query: initialQuery, cursor: nextCursor }),
        publicWikiList,
      );
      if (ticket !== latest.current) return;
      focusAt.current = from;
      setAdded((pages) => [...pages, page]);
    } catch {
      if (ticket !== latest.current) return;
      setFailure(SHOW_MORE_FAILED);
    }
    setShowingMore(false);
  }

  /**
   * Gives the first wiki "Show more" added the focus, once it is drawn, if focus is still where
   * "Show more" left it: on the button, or on nothing once the button went. A reader who moved
   * on meanwhile (back to the search box, say) keeps their place.
   */
  function takeFocus(item: HTMLLIElement | null, index: number) {
    if (item === null || index !== focusAt.current) return;
    focusAt.current = null;
    const active = document.activeElement;
    if (active === null || active === document.body || active === moreButton.current) {
      item.querySelector("a")?.focus();
    }
  }

  const searchTyped = useEffectEvent((query: string) => search(query));
  // Searches once the reader stops typing; a box that says what was last asked asks nothing.
  // A search changes `lastAsked`, which clears a timer still pending for the same words.
  useEffect(() => {
    const query = searchQuery(value);
    if (query === lastAsked) return;
    const timer = setTimeout(() => searchTyped(query), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [value, lastAsked]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const query = searchQuery(value);
    if (query !== lastAsked) search(query);
  }

  return (
    <div className="flex flex-col gap-6">
      <form role="search" action="/wiki" className="max-w-2xl" onSubmit={submit}>
        <WikiSearchField
          label="Search the public wikis"
          placeholder="Search by name or description"
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
      </form>
      <div className="flex flex-col gap-4">
        <p role="status" className="text-sm text-muted-foreground">
          {searching ? "Searching…" : wikiCountText(initial.total)}
        </p>
        <div className="flex flex-col gap-4" aria-busy={searching}>
          {wikis.length === 0 ? (
            <AddPrompt query={initialQuery} signedIn={signedIn} />
          ) : (
            <ul className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
              {wikis.map((wiki, index) => (
                <li key={wiki.fullName} className="min-w-0" ref={(item) => takeFocus(item, index)}>
                  <PublicWikiCard wiki={wiki} />
                </li>
              ))}
            </ul>
          )}
          {nextCursor ? (
            <div className="flex justify-center">
              <Button
                ref={moreButton}
                variant="outline"
                aria-disabled={showingMore || undefined}
                onClick={() => void showMore()}
              >
                {showingMore ? "Showing more…" : "Show more"}
              </Button>
            </div>
          ) : null}
          {failure ? (
            <p role="alert" className="text-center text-sm text-destructive">
              {failure}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
