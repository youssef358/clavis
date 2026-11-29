"use client";

import type { ChatAnswerMetadata, ChatWikiSource, Citation } from "@clavis/shared";
import { ChevronRightIcon } from "lucide-react";
import Link from "next/link";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { CitationGroups, SourceRow, citationLinks } from "@/components/wiki/citations";
import { cn } from "@/lib/utils";
import { resolveWikiLink } from "@/lib/wiki/links";
import type { WikiBase } from "@/lib/wiki/paths";

/** Each page once, first listed first. */
function uniquePages(pages: ChatWikiSource[]): ChatWikiSource[] {
  return [...new Map(pages.map((page) => [page.slug, page])).values()];
}

/**
 * A wiki page linked to its page under the renderer's rules: a page the pinned revision does
 * not hold is its title alone.
 */
function WikiPageLink({
  page,
  base,
  slugs,
}: {
  page: ChatWikiSource;
  base: WikiBase;
  slugs: ReadonlySet<string>;
}) {
  const link = resolveWikiLink(`./${page.slug}`, base, slugs);
  if (link.kind !== "internal") return <span>{page.title}</span>;
  return (
    <Link href={link.href} className="text-link underline-offset-4 hover:underline">
      {page.title}
    </Link>
  );
}

/** The wiki pages the agent read for an answer, first read first. */
function WikiPagesRead({
  pages,
  base,
  slugs,
}: {
  pages: ChatWikiSource[];
  base: WikiBase;
  slugs: ReadonlySet<string>;
}) {
  if (pages.length === 0) return null;
  return (
    <nav aria-label="Wiki pages read">
      <h3 className="mb-2 font-semibold text-muted-foreground">Wiki pages read</h3>
      <ul className="flex flex-col gap-1">
        {pages.map((page) => (
          <li key={page.slug}>
            <WikiPageLink page={page} base={base} slugs={slugs} />
          </li>
        ))}
      </ul>
    </nav>
  );
}

/**
 * Everything an answer's agent read, folded under `label (n)` and closed until the member opens
 * it: the code ranges it read with read_file, grouped by file and linked to GitHub at the pinned
 * commit (CitationGroups, through citationUrl), then the wiki pages it read. n counts the ranges
 * that make a link and the pages, each once.
 */
function EverythingRead({
  label,
  citations,
  code,
  pages,
  count,
  base,
  slugs,
  fullName,
  commitSha,
}: {
  label: string;
  citations: Citation[];
  code: number;
  pages: ChatWikiSource[];
  count: number;
  base: WikiBase;
  slugs: ReadonlySet<string>;
  fullName: string;
  commitSha: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="text-sm">
      <CollapsibleTrigger asChild>
        <Button type="button" variant="ghost" size="sm" className="-ml-2 text-muted-foreground">
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "transition-transform duration-(--duration-fast) ease-(--ease-standard) motion-reduce:transition-none",
              open && "rotate-90",
            )}
          />
          {label} ({count})
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2 flex flex-col gap-4 border-l pl-4">
        {code > 0 ? (
          <div>
            <h3 className="mb-2 font-semibold text-muted-foreground">Code read</h3>
            <CitationGroups citations={citations} fullName={fullName} commitSha={commitSha} />
          </div>
        ) : null}
        <WikiPagesRead pages={pages} base={base} slugs={slugs} />
      </CollapsibleContent>
    </Collapsible>
  );
}

/**
 * An answer's Sources. When the answer said what it rests on (`reliedOn`, which the server
 * checked against what the agent read), those come first, open, under "Sources": the code
 * ranges grouped by file and linked at the pinned commit, then the wiki pages on a row of their
 * own; everything the agent read follows, folded under "Everything read (n)". Otherwise, as for
 * an answer stored before `reliedOn` existed, everything read is folded under "Sources (n)".
 * Nothing the model wrote is listed unchecked, and an answer that read nothing has no Sources.
 */
export function AnswerSources({
  metadata,
  base,
  slugs,
  fullName,
  commitSha,
}: {
  metadata: ChatAnswerMetadata;
  base: WikiBase;
  slugs: ReadonlySet<string>;
  fullName: string;
  commitSha: string;
}) {
  const headingId = useId();
  const pages = uniquePages(metadata.wikiPages);
  const code = citationLinks(metadata.citations, fullName, commitSha).length;
  const count = code + pages.length;
  if (count === 0) return null;

  const reliedOn = metadata.reliedOn;
  const reliedCode = reliedOn?.citations ?? [];
  const reliedPages = uniquePages(reliedOn?.wikiPages ?? []);
  const relied = citationLinks(reliedCode, fullName, commitSha).length + reliedPages.length;
  const everything = (
    <EverythingRead
      label={relied > 0 ? "Everything read" : "Sources"}
      citations={metadata.citations}
      code={code}
      pages={pages}
      count={count}
      base={base}
      slugs={slugs}
      fullName={fullName}
      commitSha={commitSha}
    />
  );
  if (relied === 0) return everything;

  return (
    <div className="flex flex-col gap-2 text-sm">
      <section
        aria-labelledby={headingId}
        className="flex flex-col gap-2.5 rounded-lg border bg-card px-3.5 py-3"
      >
        <h3 id={headingId} className="font-semibold text-muted-foreground">
          Sources
        </h3>
        <CitationGroups citations={reliedCode} fullName={fullName} commitSha={commitSha}>
          {reliedPages.length > 0 ? (
            <SourceRow label="Wiki">
              {reliedPages.map((page) => (
                <WikiPageLink key={page.slug} page={page} base={base} slugs={slugs} />
              ))}
            </SourceRow>
          ) : null}
        </CitationGroups>
      </section>
      {everything}
    </div>
  );
}
