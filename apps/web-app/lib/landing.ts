import "server-only";
import { type Citation, type PublicWikiList, publicWikiList } from "@clavis/shared";
import { ApiError } from "@/lib/api/errors";
import { apiGet } from "@/lib/api/server";
import { publicWikisApiPath, SHELF_SIZE } from "@/lib/public-wikis";
import { examplePassage } from "@/lib/wiki/excerpt";
import { loadWikiPage, loadWikiView } from "@/lib/wiki/load";
import type { WikiBase } from "@/lib/wiki/paths";
import { publicWikiBase } from "@/lib/workspace";

/**
 * The landing's example page: the first topic page of the newest public wiki, cut to its title
 * and its first paragraph, with its Citations and what it takes to link them.
 */
export interface LandingExample {
  base: Extract<WikiBase, { kind: "public" }>;
  slug: string;
  title: string;
  paragraph: string;
  citations: Citation[];
  fullName: string;
  commitSha: string;
  /** Every page of the wiki, so the paragraph's own links to them resolve. */
  slugs: string[];
}

/** What the landing shows of the public wikis: the shelf, and an example page from its first. */
export interface Landing {
  shelf: PublicWikiList;
  example: LandingExample | null;
}

/** The first topic page of a public wiki, as the landing's example, or null when it has none. */
async function exampleOf(fullName: string): Promise<LandingExample | null> {
  const base = publicWikiBase(fullName);
  if (!base) return null;
  const topic = (await loadWikiView(base))?.pages.find((page) => page.kind === "topic");
  if (!topic) return null;
  const data = await loadWikiPage({ base, slug: topic.slug });
  const paragraph = data && examplePassage(data.page.markdown);
  if (!data || !paragraph) return null;
  return {
    base,
    slug: data.page.slug,
    title: data.page.title,
    paragraph,
    citations: data.page.citations,
    fullName: data.wiki.repo.fullName,
    commitSha: data.wiki.revision.commitSha,
    slugs: data.wiki.pages.map((page) => page.slug),
  };
}

/** The example page, or null when it cannot be read: the shelf is shown without it. */
async function readExample(fullName: string): Promise<LandingExample | null> {
  try {
    return await exampleOf(fullName);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    console.error(`Could not read the landing's example page: ${error.code} (${error.status})`);
    return null;
  }
}

/**
 * The landing's public wikis, read with no session: the listing's first SHELF_SIZE entries and
 * an example page from the newest of them. With no public wiki, or while api-service fails or
 * cannot be reached, there is nothing to show (logged by its code only), and the landing draws
 * its illustration: a visitor's first page never fails on the listing. If only the example
 * cannot be read, the shelf is kept and the illustration stands in for the page.
 */
export async function loadLanding(): Promise<Landing | null> {
  try {
    const shelf = await apiGet(publicWikisApiPath({ limit: SHELF_SIZE }), publicWikiList);
    const [newest] = shelf?.wikis ?? [];
    if (!shelf || !newest) return null;
    return { shelf, example: await readExample(newest.fullName) };
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    console.error(`Could not read the public wikis: ${error.code} (${error.status})`);
    return null;
  }
}
