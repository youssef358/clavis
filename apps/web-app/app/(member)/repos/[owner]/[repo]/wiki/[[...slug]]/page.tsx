import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AskBox } from "@/components/chat/ask-box";
import { WikiPageView } from "@/components/wiki/wiki-page-view";
import { repoTrail } from "@/lib/trail";
import { loadWikiPage } from "@/lib/wiki/load";
import { wikiBasePath } from "@/lib/wiki/paths";
import { wikiPageMetadata, wikiPageSlug } from "@/lib/wiki/route";
import { orgWikiBase, repoPagePath } from "@/lib/workspace";
import { requireWorkspaceRepo } from "@/lib/workspace-repo";

type Props = PageProps<"/repos/[owner]/[repo]/wiki/[[...slug]]">;

/**
 * A wiki as the member's Organization reads it: what api-service serves it, its own private
 * revision or the public one, for a repository of its Workspace named in the address. The
 * reader must be signed in (else /sign-in, back here) and a member, checked first so that any
 * address of the member's pages sends a signed-out reader to sign in; then a URL that cannot
 * name a page, a name the Workspace does not hold and every API 404 (no wiki, no page) are not
 * found.
 */
async function load(params: Props["params"]) {
  const { owner, repo, slug: segments = [] } = await params;
  const { organization, repo: entry } = await requireWorkspaceRepo({ owner, repo }, (name) =>
    [`${repoPagePath(name)}/wiki`, ...segments.map(encodeURIComponent)].join("/"),
  );
  const slug = wikiPageSlug(segments);
  if (slug === undefined) notFound();
  const route = { base: orgWikiBase(organization.id, entry.repoId, entry.fullName), slug };
  const data = await loadWikiPage(route);
  if (!data) notFound();
  return { route, data, orgId: organization.id };
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return wikiPageMetadata((await load(params)).data);
}

/**
 * The page under its breadcrumbs (the Workspace, the repository, its wiki, this page), ending
 * with the question box, whose question starts a chat on the repository about this page.
 */
export default async function MemberWikiPage({ params }: Props) {
  const { route, data, orgId } = await load(params);
  const { repo } = data.wiki;
  return (
    <WikiPageView
      data={data}
      base={route.base}
      trail={[
        ...repoTrail(repo.fullName),
        { label: "Wiki", href: wikiBasePath(route.base) },
        { label: data.page.title },
      ]}
      ask={
        <AskBox
          fullName={repo.fullName}
          page={{ title: data.page.title }}
          asker={{ kind: "member", orgId, repoId: repo.repoId }}
        />
      }
    />
  );
}
