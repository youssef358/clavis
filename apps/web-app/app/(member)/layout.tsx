import type { ReactNode } from "react";
import { MemberShell } from "@/components/dashboard/member-shell";
import { requireMember } from "@/lib/organizations";
import { getSession } from "@/lib/session";
import { workspacePath } from "@/lib/workspace";

/**
 * Every page of the member's Organization, the Workspace (/workspace), its repositories
 * (/repos/<owner>/<repo> and their wiki and chat pages) and the settings (/settings), in the
 * member's frame (the skip link, the header, the page as <main>, the session keep-alive). The
 * session names the Organization. A page that fills the window below the header (an element
 * marked `data-pane="full"`, the chat) gets <main> at the window's full width, without padding.
 *
 * Signed out, it renders the page alone and leaves the redirect to it: every page under here
 * calls requireMember (or requireWorkspaceRepo) with its own path first, so /sign-in's `next` is
 * the page the user asked for. A layout does not know that path, and a redirect thrown here
 * would win and send a deep link back to the Workspace. Next renders a layout and its page in
 * parallel, so the page's own check is what protects it either way; the session and the account
 * are memoised per request, so the two checks cost one call each.
 */
export default async function MemberLayout({ children }: { children: ReactNode }) {
  if (!(await getSession())) return children;

  const context = await requireMember(workspacePath());

  return (
    <MemberShell
      context={context}
      mainClassName="mx-auto w-full max-w-6xl px-4 py-6 has-data-[pane=full]:max-w-none has-data-[pane=full]:px-0 has-data-[pane=full]:py-0 md:px-6 md:py-8 md:has-data-[pane=full]:px-0 md:has-data-[pane=full]:py-0"
    >
      {children}
    </MemberShell>
  );
}
