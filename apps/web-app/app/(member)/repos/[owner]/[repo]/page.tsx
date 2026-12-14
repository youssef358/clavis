import { wikiView, workspaceRepoList, type WikiView } from "@clavis/shared";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHeader } from "@/components/dashboard/page-header";
import { BrokenHint, RepoBadges, RepoLinks } from "@/components/dashboard/repo-summary";
import { RefreshScheduleSettings } from "@/components/dashboard/refresh-schedule";
import { RepoStatus } from "@/components/dashboard/repo-status";
import { WikiScope } from "@/components/wiki/wiki-scope";
import { apiGet } from "@/lib/api/server";
import { workspaceTrail } from "@/lib/trail";
import { wikiBasePath, wikiPagePath } from "@/lib/wiki/paths";
import {
  orgWikiBase,
  publicWikiBase,
  repoPagePath,
  repoWikiApiPath,
  workspaceApiPath,
} from "@/lib/workspace";
import { requireWorkspaceRepo } from "@/lib/workspace-repo";

export const metadata: Metadata = { title: "Repository · Clavis" };

function TableOfContents({ wiki, orgId }: { wiki: WikiView; orgId: string }) {
  const base = orgWikiBase(orgId, wiki.repo.repoId, wiki.repo.fullName);
  return (
    <ol className="flex flex-col gap-3">
      {wiki.pages.map((page) => (
        <li key={page.slug} className="flex flex-col gap-0.5">
          <Link
            href={wikiPagePath(base, page.slug)}
            className="font-medium text-link underline-offset-4 hover:underline"
          >
            {page.title}
          </Link>
          {page.summary ? (
            <span className="text-sm text-muted-foreground">{page.summary}</span>
          ) : null}
        </li>
      ))}
    </ol>
  );
}

/**
 * One repository of the Workspace, named in the address by its "owner/name": which wiki a
 * member reads and of which commit, with the public address of a public one, then its
 * Generation status (polled while a run is going) and Refresh, then its automatic refresh (an
 * admin sets a private repository's), then the table of contents of the wiki it serves. A name the Workspace does not hold is not found; one spelt in another case
 * moves to the stored spelling.
 */
export default async function RepositoryPage({ params }: PageProps<"/repos/[owner]/[repo]">) {
  const { organization, repo: entry } = await requireWorkspaceRepo(await params, repoPagePath);

  // The lookup by name gives the entry's id; the Workspace list carries its metadata, the
  // summary of the wiki it serves and its status. The wiki route answers 404 (null) when
  // nothing is served; only the table of contents needs it.
  const [list, wiki] = await Promise.all([
    apiGet(workspaceApiPath(organization.id), workspaceRepoList, { session: true }),
    apiGet(repoWikiApiPath(organization.id, entry.repoId), wikiView, { session: true }),
  ]);
  const repo = list?.repos.find((listed) => listed.repoId === entry.repoId);
  if (!repo) notFound();
  const served = repo.wiki;
  const publicBase = publicWikiBase(repo.fullName);

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col gap-3">
        <PageHeader
          trail={[...workspaceTrail(), { label: repo.fullName }]}
          title={repo.fullName}
          badges={<RepoBadges repo={repo} />}
        />
        <BrokenHint repo={repo} />
      </div>

      <section aria-labelledby="wiki" className="flex flex-col gap-3">
        <h2 id="wiki" className="text-lg font-semibold">
          Wiki
        </h2>
        {served ? (
          <>
            <WikiScope
              scope={served.scope}
              commitSha={served.commitSha}
              publishedAt={served.publishedAt}
              publicAddress={publicBase ? wikiBasePath(publicBase) : null}
            />
            <RepoLinks orgId={organization.id} repo={repo} />
          </>
        ) : (
          <p className="text-sm text-muted-foreground">No wiki is published yet.</p>
        )}
      </section>

      <section aria-labelledby="generation" className="flex flex-col gap-3">
        <h2 id="generation" className="text-lg font-semibold">
          Generation
        </h2>
        <RepoStatus
          orgId={organization.id}
          repoId={repo.repoId}
          fullName={repo.fullName}
          initial={repo.generation}
          publishedAt={served?.publishedAt ?? null}
        />
      </section>

      <section aria-labelledby="automatic-refresh" className="flex flex-col gap-3">
        <h2 id="automatic-refresh" className="text-lg font-semibold">
          Automatic refresh
        </h2>
        <RefreshScheduleSettings
          orgId={organization.id}
          repoId={repo.repoId}
          fullName={repo.fullName}
          initial={repo.refreshSchedule}
          canManage={organization.role === "admin"}
        />
      </section>

      {wiki ? (
        <section aria-labelledby="contents" className="flex flex-col gap-3">
          <h2 id="contents" className="text-lg font-semibold">
            Contents
          </h2>
          <TableOfContents wiki={wiki} orgId={organization.id} />
        </section>
      ) : null}
    </div>
  );
}
