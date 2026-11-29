import type { WikiPageResponse } from "@clavis/shared";
import Link from "next/link";
import { type ReactNode, useId } from "react";
import { PageTrail } from "@/components/dashboard/page-trail";
import type { TrailEntry } from "@/lib/trail";
import { cn } from "@/lib/utils";
import { wikiHeadings } from "@/lib/wiki/headings";
import { publicWikiBase } from "@/lib/workspace";
import { type WikiBase, wikiBasePath, wikiFilePath, wikiPagePath } from "@/lib/wiki/paths";
import { CitationsBox, PageSources, citationLinks } from "./citations";
import { WikiMarkdown } from "./markdown";
import { OnThisPage } from "./on-this-page";
import { WikiPageList } from "./wiki-page-list";
import { WikiScope } from "./wiki-scope";

/** Publication dates in UTC, so every reader and every server prints the same day. */
const PUBLISHED = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });

/** The public address of a page of the wiki of `fullName`, or null for a name that is not one. */
function publicPage(fullName: string, slug: string): string | null {
  const base = publicWikiBase(fullName);
  return base ? wikiPagePath(base, slug) : null;
}

/**
 * One page of a published wiki, public or an Organization's, in the reading layout: the page
 * list and the raw files on the left, the article in the middle at a reading measure, and from
 * 1,280 px "On this page", the page's own sections, on the right. An Organization's wiki has
 * its breadcrumbs above (`trail`) and says which wiki the member reads, the public one or the
 * Organization's own (WikiScope); the public site says only which commit it was generated
 * from. `ask`, a question box, is pinned to the bottom of the article column and stays in view
 * as the page scrolls, the text behind it fading out; it rests after the page's Sources at the
 * end. A Server Component: nothing here runs in the browser except the Mermaid diagrams, the
 * narrow screen's page-list button and what `ask` holds.
 *
 * The page's title is its own first line, the `# ` heading every stored page starts with, so
 * no second heading is added. Its Citations show twice, grouped by file: folded under the title
 * (CitationsBox, which the renderer places after the title) and at the foot (PageSources); a
 * page whose Citations make no link shows neither. "On this page" is read from the same
 * markdown with the renderer's own pipeline (wikiHeadings), so its links are the ids the
 * headings render with. The raw files are plain links, not next/link: they are text that the
 * rewrites in next.config.ts fetch from api-service, never routes to prefetch.
 */
export function WikiPageView({
  data,
  base,
  trail,
  ask = null,
}: {
  data: WikiPageResponse;
  base: WikiBase;
  trail?: readonly TrailEntry[];
  ask?: ReactNode;
}) {
  const { wiki, page } = data;
  const { commitSha, publishedAt } = wiki.revision;
  const slugs = new Set(wiki.pages.map((entry) => entry.slug));
  const headings = wikiHeadings(page.markdown);
  const cited = citationLinks(page.citations, wiki.repo.fullName, commitSha).length > 0;
  const rawFilesId = useId();

  return (
    <div className="flex flex-col gap-6">
      {trail ? <PageTrail entries={trail} /> : null}
      <div className="grid gap-8 md:grid-cols-[13rem_minmax(0,1fr)] md:gap-10 xl:grid-cols-[13rem_minmax(0,1fr)_12rem]">
        <aside className="md:sticky md:top-6 md:-m-1 md:max-h-[calc(100svh-3rem)] md:self-start md:overflow-y-auto md:p-1">
          <WikiPageList count={wiki.pages.length}>
            <nav aria-label="Pages">
              <Link href={wikiBasePath(base)} className="font-semibold break-all">
                {wiki.repo.fullName}
              </Link>
              <ol className="mt-3 flex flex-col gap-0.5 text-sm">
                {wiki.pages.map((entry) => {
                  const current = entry.slug === page.slug;
                  return (
                    <li key={entry.slug}>
                      <Link
                        href={wikiPagePath(base, entry.slug)}
                        aria-current={current ? "page" : undefined}
                        className={cn(
                          "block rounded-md border-l-2 border-transparent px-2 py-1 text-muted-foreground transition-colors hover:text-foreground",
                          current &&
                            "rounded-l-none border-primary bg-muted font-medium text-foreground",
                        )}
                      >
                        {entry.title}
                      </Link>
                    </li>
                  );
                })}
              </ol>
            </nav>
            <nav aria-labelledby={rawFilesId} className="text-sm">
              <h2
                id={rawFilesId}
                className="mb-2 font-sans text-sm font-semibold text-muted-foreground"
              >
                For coding agents
              </h2>
              <ul className="flex flex-col gap-1 font-mono">
                {[`${page.slug}.md`, "llms.txt", "llms-full.txt"].map((file) => (
                  <li key={file}>
                    <a
                      href={wikiFilePath(base, file)}
                      className="underline-offset-4 hover:underline"
                    >
                      {file}
                    </a>
                  </li>
                ))}
              </ul>
            </nav>
          </WikiPageList>
        </aside>
        <article className="min-w-0 max-w-measure">
          <div className="mb-6 flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
            {base.kind === "org" ? (
              <WikiScope
                scope={wiki.revision.scope}
                commitSha={commitSha}
                publishedAt={publishedAt}
                publicAddress={publicPage(wiki.repo.fullName, page.slug)}
              />
            ) : (
              <p className="text-sm text-muted-foreground">
                Generated from{" "}
                <code title={commitSha} className="font-mono">
                  {commitSha.slice(0, 7)}
                </code>{" "}
                · published{" "}
                <time dateTime={publishedAt}>{PUBLISHED.format(new Date(publishedAt))}</time>
              </p>
            )}
          </div>
          <WikiMarkdown
            markdown={page.markdown}
            base={base}
            slugs={slugs}
            afterTitle={
              cited ? (
                <CitationsBox
                  citations={page.citations}
                  fullName={wiki.repo.fullName}
                  commitSha={commitSha}
                />
              ) : null
            }
          />
          <PageSources
            citations={page.citations}
            fullName={wiki.repo.fullName}
            commitSha={commitSha}
          />
          {ask ? (
            <div
              data-slot="ask-dock"
              className="sticky bottom-0 z-10 -mx-3 mt-10 bg-linear-to-b from-transparent to-background to-40% px-3 pt-6 pb-4 md:pb-6"
            >
              {ask}
            </div>
          ) : null}
        </article>
        <div className="hidden xl:sticky xl:top-6 xl:-m-1 xl:block xl:max-h-[calc(100svh-3rem)] xl:self-start xl:overflow-y-auto xl:p-1">
          <OnThisPage headings={headings} />
        </div>
      </div>
    </div>
  );
}
