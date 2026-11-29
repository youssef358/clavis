import type { Metadata } from "next";
import { ChatSession } from "@/components/chat/chat-session";
import { chatSessionPath } from "@/lib/chat";
import { requireWorkspaceRepo } from "@/lib/workspace-repo";

export const metadata: Metadata = { title: "Chat · Clavis" };

/**
 * One chat the member may read: their own, or one another member shared with the Organization.
 * The page checks the member and the repository itself, so a deep link survives sign-in and a
 * name spelt in another case moves to the stored spelling with the chat's id; the chat is read
 * and streamed in the browser, from the chat service through the web-app's rewrite, which also
 * answers for another member's private session (404).
 */
export default async function ChatSessionPage({
  params,
}: PageProps<"/repos/[owner]/[repo]/chat/[sessionId]">) {
  const { owner, repo, sessionId } = await params;
  const { organization, repo: entry } = await requireWorkspaceRepo({ owner, repo }, (name) =>
    chatSessionPath(name, sessionId),
  );
  return (
    <ChatSession
      orgId={organization.id}
      repoId={entry.repoId}
      fullName={entry.fullName}
      sessionId={sessionId}
      organizationName={organization.name}
    />
  );
}
