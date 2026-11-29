import type { ReactNode } from "react";
import { SkipLink } from "@/components/site/skip-link";
import type { OrganizationContext } from "@/lib/organizations";
import { cn } from "@/lib/utils";
import { DashboardHeader } from "./header";
import { SessionKeepAlive } from "./session-keep-alive";

/**
 * The frame of a signed-in member's pages: the skip link, the browser-side session keep-alive,
 * the Organization's header, the page as <main>, and an optional footer. `mainClassName` sets
 * <main>'s width and padding: an Organization's pages sit in its column, and a public page
 * read by a member (the listing, a public wiki) sets its own.
 */
export function MemberShell({
  context: { session, organization, invitations },
  mainClassName,
  footer = null,
  children,
}: {
  context: OrganizationContext;
  mainClassName?: string;
  footer?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex min-h-svh flex-col">
      <SkipLink />
      <SessionKeepAlive orgId={organization.id} />
      <DashboardHeader organization={organization} invitations={invitations} user={session.user} />
      <main id="main" tabIndex={-1} className={cn("flex-1 outline-hidden", mainClassName)}>
        {children}
      </main>
      {footer}
    </div>
  );
}
