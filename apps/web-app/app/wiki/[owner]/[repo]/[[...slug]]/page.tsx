import type { Metadata } from "next";
import { notFound, permanentRedirect, redirect } from "next/navigation";
import { AskBox } from "@/components/chat/ask-box";
import { WikiPageView } from "@/components/wiki/wiki-page-view";
import { ApiError } from "@/lib/api/errors";
import { getPublicReader } from "@/lib/public-reader";
import { loadWikiPage } from "@/lib/wiki/load";
import { memberWikiPath } from "@/lib/wiki/paths";
import {
  canonicalWikiRoute,
  resolvePublicWikiRoute,
  wikiPageMetadata,
  wikiRoutePath,
} from "@/lib/wiki/route";
import { getWorkspaceRepo } from "@/lib/workspace-repo";

type Props = PageProps<"/wiki/[owner]/[repo]/[[...slug]]">;

/**
 * A public wiki page, for anyone, in the public frame (app/wiki/layout.tsx). api-service is
 * asked with no session, and serves only a public repository's public published revision. A
 * URL that cannot name a page and every API 404 are this site's not-found page; a name spelt in
 * another case moves permanently to the repository's own spelling, so each page has one URL.
 */
async function load(params: Props["params"]) {
  const route = resolvePublicWikiRoute(await params);
  if (!route) notFound();
  const data = await loadWikiPage(route);
  if (!data) notFound();
  const canonical = canonicalWikiRoute(route, data.wiki.repo.fullName);
  if (canonical) permanentRedirect(wikiRoutePath(canonical));
  return { route, data };
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return wikiPageMetadata((await load(params)).data);
}

/**
 * The member's Workspace entry by the public wiki's name, or null; a failure to read it reads as
 * none, logged by its code: a public page never fails for want of it.
 */
async function ownEntry(orgId: string, fullName: string) {
  const [owner = "", name = ""] = fullName.split("/");
  try {
    return await getWorkspaceRepo(orgId, owner, name);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    console.error(`Could not read the reader's Workspace entry: ${error.code} (${error.status})`);
    return null;
  }
}

/**
 * The page, as its reader may use it. A member whose Workspace holds this very repository is
 * sent to their own address of the page, where their chats are; another member asks here, and
 * Ask adds the repository to their Workspace without a Generation; an account with no
 * Organization yet is offered nothing, having no Workspace; a visitor's Ask keeps the question
 * and signs in first: a chat is an Organization's, on its Workspace.
 */
export default async function PublicWikiPage({ params }: Props) {
  const { route, data } = await load(params);
  const reader = await getPublicReader();
  const { repo } = data.wiki;
  if (reader.kind === "member") {
    const own = await ownEntry(reader.organization.id, repo.fullName);
    // The same repository, not merely one of the same name. Temporary, since where it leads
    // depends on who asks.
    if (own?.repoId === repo.repoId) redirect(memberWikiPath(own.fullName, route.slug));
  }
  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-8 md:px-6">
      <WikiPageView
        data={data}
        base={route.base}
        ask={
          reader.kind === "account" ? null : (
            <AskBox
              fullName={repo.fullName}
              page={{ title: data.page.title }}
              asker={
                reader.kind === "member"
                  ? { kind: "adding", orgId: reader.organization.id }
                  : { kind: "visitor" }
              }
            />
          )
        }
      />
    </div>
  );
}
