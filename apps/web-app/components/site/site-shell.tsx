import type { ReactNode } from "react";
import type { WebSession } from "@/lib/session";
import { SiteFooter } from "./site-footer";
import { SiteHeader } from "./site-header";
import { SkipLink } from "./skip-link";

/**
 * The frame of the pages a visitor reads signed out (the landing, sign-in, a public wiki, not
 * found), of a public page read by an account with no Organization yet, and of someone new's
 * invitations (`/invitations`): the skip link, the header, the page as <main>, and the footer.
 * Each page sets its own width inside it.
 */
export function SiteShell({
  children,
  signInHref = "/sign-in",
  user,
}: {
  children: ReactNode;
  signInHref?: string | null;
  /** The signed-in account, which has no Organization's header: its menu replaces "Sign in". */
  user?: WebSession["user"];
}) {
  return (
    <div className="flex min-h-svh flex-col">
      <SkipLink />
      <SiteHeader signInHref={signInHref} user={user} />
      <main id="main" tabIndex={-1} className="flex-1 outline-hidden">
        {children}
      </main>
      <SiteFooter />
    </div>
  );
}
