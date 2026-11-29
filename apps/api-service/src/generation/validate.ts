import type { Stats } from "node:fs";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { resolveInsideRoot } from "../clone/safe-path.js";
import type { Citation, PageRecord } from "../wiki/types.js";
import { sanitizeInternalLinks } from "./links.js";

/** Every Wiki Revision has these two pages; normalizeOutline gives them these slugs. */
const REQUIRED_SLUGS = ["overview", "architecture"] as const;

/**
 * read_file's size ceiling. It must stay equal to MAX_FILE_BYTES in src/tools/repo-tools.ts,
 * which keeps that constant private: read_file refuses larger files, so no genuine Citation names
 * one, and a lower value here would fail genuine revisions, non-retryably. A test runs the real
 * read_file on both sides of the ceiling to keep the two in step. Checking the size before
 * reading also keeps validation from loading a huge file into memory.
 */
const MAX_CITED_FILE_BYTES = 1024 * 1024;

/** Problems reported at most; the activity joins them into one failure message. */
const MAX_PROBLEMS = 50;
/** Characters of a path a problem shows; a longer one is cut. */
const MAX_SHOWN_PATH = 200;

const ATX_HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
/** The link that starts an llms.txt file-list entry. */
const LIST_ENTRY_LINK = /^-\s*\[[^\]]*\]\(([^()\s]*)\)/;
const LLMS_PAGE_URL = /^\.\/([^/]+)\.md$/;

type CitedFile =
  | { kind: "missing" }
  | { kind: "not_a_file" }
  | { kind: "outside" }
  | { kind: "too_large"; bytes: number }
  | { kind: "file"; lines: number };

interface Checkout {
  root: string;
  /** The root with every link resolved, to compare real paths against. */
  realRoot: string;
}

/**
 * The deterministic pre-publish checks, run on the pages about to publish and the checkout of
 * their commit. No model is involved: the same input always gives the same answer.
 *
 * - the overview and architecture pages exist;
 * - no page is empty: nothing but headings and blank lines counts as empty;
 * - every Citation names a file of the checkout (through resolveInsideRoot) in the repo-relative
 *   POSIX form read_file records, and its line range lies inside that file, lines counted exactly
 *   as read_file numbers them;
 * - every page link resolves: sanitizeInternalLinks with this revision's slugs would change
 *   nothing (see unresolvedLinkLine);
 * - every llms.txt file-list entry links `./<slug>.md` for a page, and every page has an entry.
 *   buildLlmsTxt reduces page links in summaries to their text, so the entries are its only page
 *   links.
 *
 * Every problem is reported, up to MAX_PROBLEMS, so a failed revision's diagnostics name them.
 * Problems quote slugs, paths, llms.txt link targets and line numbers only, never page text,
 * which describes private source code. A missing checkout or an unreadable file is an
 * infrastructure fault, not a content problem: it throws, and Temporal's RetryPolicy re-runs the
 * activity, which re-clones.
 */
export async function validateRevisionContent(input: {
  root: string;
  pages: PageRecord[];
  llmsTxt: string;
}): Promise<{ ok: true } | { ok: false; problems: string[] }> {
  const rootStats = await stat(input.root);
  if (!rootStats.isDirectory()) throw new Error(`the checkout ${input.root} is not a directory`);
  const checkout: Checkout = { root: input.root, realRoot: await realpath(input.root) };

  const slugs = new Set(input.pages.map((page) => page.slug));
  const files = new Map<string, Promise<CitedFile>>();
  const problems: string[] = [];

  for (const slug of REQUIRED_SLUGS) {
    if (!slugs.has(slug)) problems.push(`the ${slug} page is missing`);
  }

  for (const page of input.pages) {
    if (isEmptyPage(page.markdown)) {
      problems.push(`page "${page.slug}" has nothing but its heading`);
    }
    for (const citation of page.citations) {
      const problem = await citationProblem(checkout, citation, files);
      if (problem !== null) problems.push(`page "${page.slug}" ${problem}`);
    }
    const line = unresolvedLinkLine(page.markdown, slugs);
    if (line !== null) {
      problems.push(
        `page "${page.slug}" links to a page that is not in this revision, or not as ./<slug> (line ${line})`,
      );
    }
  }

  const listed = new Set<string>();
  for (const url of llmsTxtLinks(input.llmsTxt)) {
    const slug = LLMS_PAGE_URL.exec(url)?.[1];
    if (slug !== undefined && slugs.has(slug)) listed.add(slug);
    else problems.push(`llms.txt links to ${shown(url)}, which is not a page of this revision`);
  }
  for (const slug of slugs) {
    if (!listed.has(slug)) problems.push(`llms.txt does not list the page "${slug}"`);
  }

  return verdict(problems);
}

/** The first MAX_PROBLEMS problems, then how many more there are. */
function verdict(problems: string[]): { ok: true } | { ok: false; problems: string[] } {
  if (problems.length === 0) return { ok: true };
  const kept = problems.slice(0, MAX_PROBLEMS);
  const rest = problems.length - kept.length;
  return { ok: false, problems: rest === 0 ? kept : [...kept, `more problems not shown: ${rest}`] };
}

/**
 * The line of the first page link that does not resolve, or null when every one does.
 *
 * sanitizeInternalLinks is the one definition of a page link: it rewrites a link to a known page
 * as `./<slug>` and turns any other page link into its text. A page it would leave unchanged with
 * this revision's slugs has only page links that resolve. assembleArtifacts has already sanitised
 * every page with those slugs, and sanitising is idempotent (its own tests check that), so a page
 * that went through it passes; a page that skipped it, or links to a page this revision lacks,
 * fails. Reading links any other way would fail revisions over markdown the sanitiser accepts (an
 * escaped bracket, a code span across lines), and non-retryably.
 */
function unresolvedLinkLine(markdown: string, slugs: ReadonlySet<string>): number | null {
  const sanitized = sanitizeInternalLinks(markdown, slugs);
  if (sanitized === markdown) return null;
  let offset = 0;
  while (markdown.charCodeAt(offset) === sanitized.charCodeAt(offset)) offset += 1;
  return markdown.slice(0, offset).split("\n").length;
}

async function citationProblem(
  checkout: Checkout,
  citation: Citation,
  files: Map<string, Promise<CitedFile>>,
): Promise<string | null> {
  const { path, startLine, endLine } = citation;
  const absolute = repoFile(checkout.root, path);
  if (absolute === null) {
    return `cites ${JSON.stringify(shown(path))}, which is not a repository file path`;
  }
  if (!isLineNumber(startLine) || !isLineNumber(endLine) || endLine < startLine) {
    return `cites ${shown(path)} with the invalid line range ${startLine}-${endLine}`;
  }

  // Pages cite the same files over and over; each one is inspected once.
  let pending = files.get(path);
  if (pending === undefined) {
    pending = inspectFile(checkout, absolute);
    files.set(path, pending);
  }
  const file = await pending;
  switch (file.kind) {
    case "missing":
      return `cites ${shown(path)}, which does not exist at this commit`;
    case "not_a_file":
      return `cites ${shown(path)}, which is not a regular file`;
    case "outside":
      return `cites ${shown(path)}, which is reached through a link out of the checkout`;
    case "too_large":
      return `cites ${shown(path)}, which is larger than read_file reads (${file.bytes} bytes)`;
    case "file": {
      if (endLine <= file.lines) return null;
      const length = file.lines === 1 ? "1 line" : `${file.lines} lines`;
      return `cites ${shown(path)}:${startLine}-${endLine}, but the file has ${length}`;
    }
  }
}

/**
 * The absolute path of a Citation's file, or null when the path is not what read_file records:
 * repo-relative (no leading slash), POSIX (no backslash), canonical (no empty, "." or ".."
 * segment) and outside .git — the form a GitHub deep link needs, on every platform.
 * resolveInsideRoot stays the containment boundary; the lexical rules make a malformed path a
 * reported problem instead of a filesystem error or a platform-dependent answer.
 */
function repoFile(root: string, path: string): string | null {
  const segments = path.split("/");
  const canonical =
    !/[\\\0]/.test(path) &&
    segments.every((segment) => segment !== "" && segment !== "." && segment !== "..") &&
    segments[0]?.toLowerCase() !== ".git";
  if (!canonical) return null;
  try {
    return resolveInsideRoot(root, path);
  } catch {
    return null;
  }
}

/**
 * What a cited path is, judged as read_file judges it. Checkouts set core.symlinks=false,
 * so a clone holds no link; these checks are the second wall. lstat refuses a link as the last
 * path component, and the real-path comparison refuses a file reached through a linked directory,
 * which lstat follows.
 */
async function inspectFile(checkout: Checkout, absolute: string): Promise<CitedFile> {
  let stats: Stats;
  try {
    stats = await lstat(absolute);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    throw error;
  }
  if (!stats.isFile()) return { kind: "not_a_file" };
  if (!isInside(checkout.realRoot, await realpath(absolute))) return { kind: "outside" };
  if (stats.size > MAX_CITED_FILE_BYTES) return { kind: "too_large", bytes: stats.size };
  return { kind: "file", lines: countLines(await readFile(absolute, "utf8")) };
}

function isInside(root: string, path: string): boolean {
  try {
    resolveInsideRoot(root, path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Lines as read_file numbers them: CRLF is one break, and a final newline ends the last
 * line rather than starting an empty one. Counting newline characters instead would reject a
 * Citation of the last line of a file that has no final newline.
 */
function countLines(text: string): number {
  const lines = text.split(/\r?\n/);
  return lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
}

function isLineNumber(value: number): boolean {
  return Number.isInteger(value) && value >= 1;
}

/** A page is empty when nothing but headings and blank lines remains: a title documents nothing. */
function isEmptyPage(markdown: string): boolean {
  return markdown.split(/\r?\n/).every((line) => line.trim() === "" || ATX_HEADING.test(line));
}

function llmsTxtLinks(llmsTxt: string): string[] {
  const links: string[] = [];
  for (const line of llmsTxt.split(/\r?\n/)) {
    const url = LIST_ENTRY_LINK.exec(line)?.[1];
    if (url !== undefined) links.push(url);
  }
  return links;
}

/** A path or URL as a problem shows it: whole, unless it is longer than MAX_SHOWN_PATH. */
function shown(text: string): string {
  return text.length > MAX_SHOWN_PATH ? `${text.slice(0, MAX_SHOWN_PATH)}…` : text;
}

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}
