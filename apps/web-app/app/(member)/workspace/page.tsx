import { workspaceRepoList } from "@clavis/shared";
import type { Metadata } from "next";
import { GithubBanner } from "@/components/dashboard/github-banner";
import { PageHeader } from "@/components/dashboard/page-header";
import { Workspace } from "@/components/dashboard/workspace";
import { InvitationList } from "@/components/invitations/invitations";
import { ApiError } from "@/lib/api/errors";
import { apiGet } from "@/lib/api/server";
import { llmSetup, readLlmConfig } from "@/lib/llm-setup";
import { requireMember } from "@/lib/organizations";
import {
  githubBanner,
  installUrl,
  installUrlApiPath,
  suggestedRepository,
  workspaceApiPath,
  workspacePath,
} from "@/lib/workspace";

export const metadata: Metadata = { title: "Workspace · Clavis" };

/**
 * A failed read of the LLM Configuration, logged (an API's failure by its code, as the session's
 * is) and read as unknown: only the first-run panel uses it, and it never fails the Workspace.
 */
function llmConfigUnknown(error: unknown): null {
  if (error instanceof ApiError) {
    console.error(`Could not read the LLM Configuration: ${error.code} (${error.status})`);
  } else {
    console.error("Could not read the LLM Configuration:", error);
  }
  return null;
}

/**
 * The Workspace: an invitation open to the member (accepting moves them to another
 * Organization), its repositories with what each serves and how its Generation is going, the
 * add form, the GitHub App's install link (an admin's: a member is told an admin installs it),
 * the LLM Configuration's state for the first-run panel, what GitHub's redirect back reported
 * (`?github=installed|claimed|updated`), and a repository to fill the add form with (`?add=`,
 * from the public listing). The list is read here, on the server, and polled by the client from
 * then on.
 */
export default async function WorkspacePage({ searchParams }: PageProps<"/workspace">) {
  const { organization, invitations } = await requireMember(workspacePath());
  const canInstall = organization.role === "admin";

  const [list, install, llm] = await Promise.all([
    apiGet(workspaceApiPath(organization.id), workspaceRepoList, { session: true }),
    // An admin's alone (a member's answer is 403); 404 when api-service runs without a GitHub
    // App: no link then.
    canInstall ? apiGet(installUrlApiPath(organization.id), installUrl, { session: true }) : null,
    readLlmConfig(organization.id).catch(llmConfigUnknown),
  ]);
  const { github, add } = await searchParams;
  const banner = githubBanner(github);

  return (
    <div className="flex flex-col gap-8">
      <PageHeader
        title={organization.name}
        description="The repositories of this organization's Workspace and their wikis."
      />
      <InvitationList
        invitations={invitations}
        variant="banner"
        suggested={suggestedRepository(add)}
      />
      {banner ? <GithubBanner banner={banner} /> : null}
      <Workspace
        orgId={organization.id}
        initial={list ?? { repos: [] }}
        installUrl={install?.url ?? null}
        canInstall={canInstall}
        llm={llmSetup(llm)}
        suggested={suggestedRepository(add)}
      />
    </div>
  );
}
