import { z } from "zod";

/**
 * Slugs as the pipeline writes them: lowercase ASCII words joined by single
 * dashes (api-service's SLUG_SHAPE in src/generation/links.ts), at most
 * WIKI_SLUG_MAX_LENGTH characters (MAX_SLUG_LENGTH in src/generation/outline.ts).
 * A slug becomes a URL segment and a file name, so nothing else is ever served.
 */
export const WIKI_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const WIKI_SLUG_MAX_LENGTH = 60;

/** Whether `slug` is one the pipeline can write: WIKI_SLUG, at most WIKI_SLUG_MAX_LENGTH characters. */
export function isWikiSlug(slug: string): boolean {
  return slug.length <= WIKI_SLUG_MAX_LENGTH && WIKI_SLUG.test(slug);
}

/**
 * A source reference recorded on a wiki page for code an agent actually read:
 * a repo-relative POSIX path and a 1-based, inclusive line range. api-service's
 * own declaration in src/wiki/types.ts must stay the same type; a type test
 * there says so.
 */
export interface Citation {
  path: string;
  startLine: number;
  endLine: number;
}

export const citation: z.ZodType<Citation> = z
  .strictObject({
    path: z.string().min(1),
    startLine: z.int().min(1),
    endLine: z.int().min(1),
  })
  .refine((cited) => cited.endLine >= cited.startLine, {
    path: ["endLine"],
    message: "a citation's range ends at or after its first line",
  });

/**
 * One segment of a URL path built from stored data. An empty, "." or ".."
 * segment would be dropped or resolved by the browser and point the link
 * somewhere else, and a backslash is a path separator to some readers.
 */
function isPlainSegment(segment: string): boolean {
  return segment !== "" && segment !== "." && segment !== ".." && !segment.includes("\\");
}

/** The segments of `value` split on "/", percent-encoded; null when one is not plain. */
function encodeSegments(value: string): string[] | null {
  const segments = value.split("/");
  if (!segments.every(isPlainSegment)) return null;
  try {
    return segments.map((segment) => encodeURIComponent(segment));
  } catch {
    // encodeURIComponent throws a URIError on a lone surrogate.
    return null;
  }
}

/**
 * https://github.com/<fullName>/blob/<commitSha>/<path>#L<start>-L<end>, every path segment
 * percent-encoded. Null when the citation is not a plain repo-relative POSIX path (an empty, "." or
 * ".." segment, a backslash, a leading "/") or its range is invalid: such a link is never rendered.
 *
 * Both segments of `fullName` and the commit are encoded too, and a `fullName`
 * that is not exactly `owner/repo` is null, so stored data can only ever name a
 * file under github.com/<owner>/<repo>/blob/<commit>/.
 */
export function citationUrl(fullName: string, commitSha: string, cited: Citation): string | null {
  const { startLine, endLine } = cited;
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine)) return null;
  if (startLine < 1 || endLine < startLine) return null;

  const name = encodeSegments(fullName);
  const commit = encodeSegments(commitSha);
  const path = encodeSegments(cited.path);
  if (name?.length !== 2 || commit?.length !== 1 || path === null) return null;

  return (
    `https://github.com/${name.join("/")}/blob/${commit.join("/")}/${path.join("/")}` +
    `#L${startLine}-L${endLine}`
  );
}

/** A file served under a wiki's base path: one of the two artifacts, or a page's raw markdown. */
export type WikiFile =
  { kind: "artifact"; artifact: "llms_txt" | "llms_full_txt" } | { kind: "page"; slug: string };

const PAGE_FILE_SUFFIX = ".md";

/**
 * "llms.txt", "llms-full.txt" or "<slug>.md" (WIKI_SLUG, ≤ 60); anything else is null.
 *
 * `llms.txt` links every page as `./<slug>.md`. "llms.md" is the raw markdown
 * of a page whose slug is "llms", not an artifact.
 */
export function parseWikiFileName(name: string): WikiFile | null {
  if (name === "llms.txt") return { kind: "artifact", artifact: "llms_txt" };
  if (name === "llms-full.txt") return { kind: "artifact", artifact: "llms_full_txt" };
  if (!name.endsWith(PAGE_FILE_SUFFIX)) return null;
  const slug = name.slice(0, -PAGE_FILE_SUFFIX.length);
  if (!isWikiSlug(slug)) return null;
  return { kind: "page", slug };
}
