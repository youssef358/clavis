import type { WorkspaceRepo } from "@clavis/shared";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { chatSessionsPath } from "@/lib/chat";
import { wikiBasePath } from "@/lib/wiki/paths";
import { orgWikiBase } from "@/lib/workspace";

// Pieces of a Workspace repository that the list (a Client Component) and the repository page
// (a Server Component) both show. No "use client": each renders where it is imported.

/** Visibility, and whether Clavis can still read the repository. */
export function RepoBadges({ repo }: { repo: WorkspaceRepo }) {
  return (
    <>
      <Badge variant="secondary">{repo.visibility === "public" ? "Public" : "Private"}</Badge>
      {repo.status === "broken" ? <Badge variant="destructive">Broken</Badge> : null}
    </>
  );
}

/** What a broken entry means and how to mend it: re-adding marks it active again. */
export function BrokenHint({ repo }: { repo: WorkspaceRepo }) {
  if (repo.status !== "broken") return null;
  return (
    <p className="text-sm text-muted-foreground">
      Clavis can no longer read this repository on GitHub. Restore its access, then add it again.
    </p>
  );
}

/** Teal, as everything that can be followed. */
const LINK = "font-medium text-link underline-offset-4 hover:underline";

/**
 * Where a member goes from a repository: its wiki, as the Organization reads it, and the
 * member's chats with it. Both need a served wiki (a chat is pinned to one), so neither shows
 * before the first is published. A public repository's public address is on its page.
 */
export function RepoLinks({ orgId, repo }: { orgId: string; repo: WorkspaceRepo }) {
  if (repo.wiki === null) return null;
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
      <Link href={wikiBasePath(orgWikiBase(orgId, repo.repoId, repo.fullName))} className={LINK}>
        Read the wiki
      </Link>
      <span aria-hidden className="text-muted-foreground">
        ·
      </span>
      <Link href={chatSessionsPath(repo.fullName)} className={LINK}>
        Chat
      </Link>
    </p>
  );
}
