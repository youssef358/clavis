import { type Citation, citationUrl } from "@clavis/shared";
import { ChevronRightIcon } from "lucide-react";
import { Children, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { EXTERNAL_LINK_REL } from "@/lib/wiki/links";

/**
 * The deep links a list of Citations makes, in order: one per link citationUrl builds from a
 * stored Citation, a repeated one once, and none for a Citation it refuses (a path outside the
 * repository, a bad range).
 */
export function citationLinks(
  citations: Citation[],
  fullName: string,
  commitSha: string,
): Array<[href: string, cited: Citation]> {
  const links = new Map<string, Citation>();
  for (const cited of citations) {
    const href = citationUrl(fullName, commitSha, cited);
    if (href !== null && !links.has(href)) links.set(href, cited);
  }
  return [...links];
}

/** One file's cited ranges, each with the deep link citationUrl builds for it. */
export interface CitationGroup {
  path: string;
  ranges: Array<{ href: string; startLine: number; endLine: number }>;
}

/**
 * The links a list of Citations makes (citationLinks), grouped by file: files in the order first
 * cited, each file's ranges in the order cited. Nothing is merged: ranges that overlap or touch
 * stay apart, as the stored Citations have them.
 */
export function citationGroups(
  citations: Citation[],
  fullName: string,
  commitSha: string,
): CitationGroup[] {
  const groups = new Map<string, CitationGroup>();
  for (const [href, cited] of citationLinks(citations, fullName, commitSha)) {
    const range = { href, startLine: cited.startLine, endLine: cited.endLine };
    const group = groups.get(cited.path);
    if (group) group.ranges.push(range);
    else groups.set(cited.path, { path: cited.path, ranges: [range] });
  }
  return [...groups.values()];
}

/** A range as a grouped list shows it: "12–40", or "7" for a single line. */
function rangeText(startLine: number, endLine: number): string {
  return startLine === endLine ? `${startLine}` : `${startLine}–${endLine}`;
}

/** What a screen reader hears for a range: its file, then its lines as the link shows them. */
function rangeName(path: string, startLine: number, endLine: number): string {
  return `${path}, ${startLine === endLine ? "line" : "lines"} ${rangeText(startLine, endLine)}`;
}

/**
 * One row of a grouped list of sources: what is cited, a file's path in the code's type or a
 * word such as "Wiki" in the text's, muted, then its links, apart by middle dots that a screen
 * reader skips. On a phone the links sit under the label; from 640 px the list's two columns
 * line the rows up. Each link is its own child: a Fragment counts as one, with no dots inside it.
 */
export function SourceRow({
  label,
  code = false,
  children,
}: {
  label: string;
  code?: boolean;
  children: ReactNode;
}) {
  const items = Children.toArray(children);
  return (
    <li className="grid gap-y-0.5 sm:col-span-2 sm:grid-cols-subgrid sm:items-baseline">
      <span className={cn("wrap-anywhere", code ? "font-mono" : "text-muted-foreground")}>
        {label}
      </span>
      <span className="pl-4 sm:pl-0">
        {items.flatMap((item, index) =>
          index === 0
            ? [item]
            : [
                <span key={`dot-${index}`} aria-hidden="true" className="text-muted-foreground">
                  {" · "}
                </span>,
                item,
              ],
        )}
      </span>
    </li>
  );
}

/**
 * Citations grouped by file (citationGroups): one row per file, its path, then each of its
 * ranges as a link to those lines on GitHub at the commit, named with its file for a screen
 * reader ("src/router.ts, lines 12–40"). Rows passed as children (SourceRow) follow in the
 * same columns. With no link and no row it renders nothing. A wiki page's Citations and an
 * answer's Sources both draw their code this way.
 */
export function CitationGroups({
  citations,
  fullName,
  commitSha,
  children,
}: {
  citations: Citation[];
  fullName: string;
  commitSha: string;
  children?: ReactNode;
}) {
  const groups = citationGroups(citations, fullName, commitSha);
  const rows = Children.toArray(children);
  if (groups.length === 0 && rows.length === 0) return null;

  return (
    <ul className="grid gap-y-2 text-sm sm:grid-cols-[auto_minmax(8rem,1fr)] sm:gap-x-4 sm:gap-y-1.5">
      {groups.map((group) => (
        <SourceRow key={group.path} label={group.path} code>
          {group.ranges.map(({ href, startLine, endLine }) => (
            <a
              key={href}
              href={href}
              rel={EXTERNAL_LINK_REL}
              aria-label={rangeName(group.path, startLine, endLine)}
              className="font-mono whitespace-nowrap text-link underline-offset-4 hover:underline"
            >
              {rangeText(startLine, endLine)}
            </a>
          ))}
        </SourceRow>
      ))}
      {rows}
    </ul>
  );
}

/** A count with its noun: "1 source file", "3 source files". */
function counted(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * A wiki page's Citations under its title: a box, closed until the reader opens it, that says
 * how many files the page was written from, with its number of ranges at the right, and opens
 * to them grouped by file (CitationGroups). A native disclosure, so it works without a script
 * and the browser's find in page can open it. Nothing when no Citation makes a link.
 */
export function CitationsBox({
  citations,
  fullName,
  commitSha,
}: {
  citations: Citation[];
  fullName: string;
  commitSha: string;
}) {
  const groups = citationGroups(citations, fullName, commitSha);
  if (groups.length === 0) return null;
  const ranges = groups.reduce((sum, group) => sum + group.ranges.length, 0);

  return (
    <details className="group/citations my-4 rounded-lg border bg-card">
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-lg px-3.5 py-2.5 text-sm font-medium [&::-webkit-details-marker]:hidden">
        <ChevronRightIcon
          aria-hidden
          className="size-4 shrink-0 text-muted-foreground transition-transform duration-(--duration-fast) ease-(--ease-standard) group-open/citations:rotate-90 motion-reduce:transition-none"
        />
        <span>Written from {counted(groups.length, "source file", "source files")}</span>
        <span className="ml-auto text-xs font-normal text-muted-foreground">
          <span className="sr-only">, </span>
          {counted(ranges, "range", "ranges")}
        </span>
      </summary>
      <div className="border-t px-3.5 pt-3 pb-3.5">
        <CitationGroups citations={citations} fullName={fullName} commitSha={commitSha} />
      </div>
    </details>
  );
}

/**
 * A wiki page's Citations at its foot, for a reader who reaches the end: a ruled "Sources"
 * section holding the same grouped list as the box under the title. Nothing when no Citation
 * makes a link.
 */
export function PageSources({
  citations,
  fullName,
  commitSha,
}: {
  citations: Citation[];
  fullName: string;
  commitSha: string;
}) {
  if (citationLinks(citations, fullName, commitSha).length === 0) return null;

  return (
    <section className="mt-10 border-t pt-6">
      <h2 className="mb-3 text-sm font-semibold text-muted-foreground">Sources</h2>
      <CitationGroups citations={citations} fullName={fullName} commitSha={commitSha} />
    </section>
  );
}
