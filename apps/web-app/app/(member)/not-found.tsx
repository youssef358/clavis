import type { Metadata } from "next";
import { PageHeader } from "@/components/dashboard/page-header";
import { WorkspaceLink } from "@/components/dashboard/workspace-link";

export const metadata: Metadata = { title: "Page not found · Clavis" };

/**
 * What a member's page shows when it calls `notFound()` (a repository outside the Workspace, a
 * wiki page that does not exist): rendered inside the member's frame, the Organization's header
 * and `<main>`, so it never brings the site's frame of its own. A URL that matches no route
 * still gets the root `app/not-found.tsx`.
 */
export default function MemberNotFound() {
  return (
    <div className="flex max-w-xl flex-col items-start gap-6">
      <PageHeader
        title="Page not found"
        description="This page does not exist in this organization, or you cannot see it."
      />
      <WorkspaceLink />
    </div>
  );
}
