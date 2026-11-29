import { notFound } from "next/navigation";
import { ChatFrame } from "@/components/chat/chat-frame";
import { requireMember } from "@/lib/organizations";
import { getSession } from "@/lib/session";
import { workspacePath } from "@/lib/workspace";
import { getWorkspaceRepo, isStoredSpelling } from "@/lib/workspace-repo";

/**
 * Every chat page of a repository of the Workspace, in the chat's frame: the rail of the
 * member's chats beside the page. The repository is the Workspace entry the address names; one
 * it does not hold is not found. The rail reads the chats in the browser: no Server Component
 * calls the chat service.
 *
 * It never redirects. Signed out, it renders the page alone, whose own check sends the member to
 * sign in and back to the chat they asked for; for a name spelt in another case it renders the
 * page alone too, which moves to the stored spelling with the chat's id: a layout does not know
 * the page's path.
 */
export default async function ChatLayout({
  children,
  params,
}: LayoutProps<"/repos/[owner]/[repo]/chat">) {
  const { owner, repo } = await params;
  if (!(await getSession())) return children;

  // The session was read just above: requireMember never sends this reader to sign in.
  const { organization } = await requireMember(workspacePath());
  const entry = await getWorkspaceRepo(organization.id, owner, repo);
  if (!entry) notFound();
  if (!isStoredSpelling(entry, { owner, repo })) return children;

  return (
    <ChatFrame orgId={organization.id} repoId={entry.repoId} fullName={entry.fullName}>
      {children}
    </ChatFrame>
  );
}
