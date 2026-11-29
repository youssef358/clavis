import Link from "next/link";
import { citationLinks } from "@/components/wiki/citations";
import { WikiMarkdown } from "@/components/wiki/markdown";
import type { LandingExample } from "@/lib/landing";
import { EXTERNAL_LINK_REL } from "@/lib/wiki/links";
import { wikiBasePath, wikiPagePath } from "@/lib/wiki/paths";

/** How many of the example page's Citations the landing shows. */
const SHOWN_CITATIONS = 2;

/**
 * A real wiki page on the landing, in place of an illustration: its repository and title, its
 * first paragraph and its first two Citations, linked to the cited lines on GitHub as the page
 * links them. The title opens the page; "Read this wiki" opens the wiki.
 */
export function LandingExamplePage({ example }: { example: LandingExample }) {
  const links = citationLinks(example.citations, example.fullName, example.commitSha).slice(
    0,
    SHOWN_CITATIONS,
  );
  const page = wikiPagePath(example.base, example.slug);
  return (
    <figure
      aria-labelledby="example-caption"
      className="flex min-w-0 flex-col gap-3 rounded-lg border bg-card p-6 text-card-foreground shadow-md"
    >
      <p className="font-mono text-xs text-muted-foreground wrap-anywhere">
        {example.fullName} <span aria-hidden>›</span> {example.title}
      </p>
      <p className="font-display text-3xl break-words">
        <Link href={page} className="rounded-sm underline-offset-4 hover:underline">
          {example.title}
        </Link>
      </p>
      <div className="[&_p]:my-0">
        <WikiMarkdown
          markdown={example.paragraph}
          base={example.base}
          slugs={new Set(example.slugs)}
        />
      </div>
      {links.length > 0 ? (
        <div className="border-t pt-3">
          <p className="mb-2 text-sm font-semibold text-muted-foreground">Sources</p>
          <ul className="flex flex-col gap-1 text-sm">
            {links.map(([href, cited]) => (
              <li key={href} className="min-w-0 break-all">
                <a
                  href={href}
                  rel={EXTERNAL_LINK_REL}
                  className="font-mono text-link underline-offset-4 hover:underline"
                >
                  {`${cited.path}:${cited.startLine}-${cited.endLine}`}
                </a>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <figcaption id="example-caption" className="text-sm text-muted-foreground">
        A page of the newest public wiki.{" "}
        <Link
          href={wikiBasePath(example.base)}
          className="font-medium text-link underline underline-offset-4"
        >
          Read this wiki
        </Link>
      </figcaption>
    </figure>
  );
}
