import type { Metadata } from "next";
import { OpenLatestChat } from "@/components/chat/open-latest-chat";
import { chatSessionsPath } from "@/lib/chat";
import { requireWorkspaceRepo } from "@/lib/workspace-repo";

export const metadata: Metadata = { title: "Chat · Clavis" };

/**
 * A repository's chat address: the member's most recent chat with it, or a new one when they
 * have none, which the browser opens (OpenLatestChat). The page checks the member and the
 * repository itself (Next renders a layout and its page concurrently), and moves a name spelt in
 * another case to the stored spelling.
 */
export default async function RepositoryChatPage({
  params,
}: PageProps<"/repos/[owner]/[repo]/chat">) {
  const { organization, repo } = await requireWorkspaceRepo(await params, chatSessionsPath);
  return <OpenLatestChat orgId={organization.id} repoId={repo.repoId} fullName={repo.fullName} />;
}
