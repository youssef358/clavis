import type { ReactNode } from "react";
import { MemberShell } from "@/components/dashboard/member-shell";
import { getPublicReader } from "@/lib/public-reader";
import { SiteFooter } from "./site-footer";
import { SiteShell } from "./site-shell";

/**
 * The frame of a page anyone may read (the listing, a public wiki): a signed-in member reads it
 * under their Organization's header, so "Public wikis" never takes them out of the app; anyone
 * else under the site's header, with "Sign in" for a visitor. The site's footer closes both.
 */
export async function PublicFrame({ children }: { children: ReactNode }) {
  const reader = await getPublicReader();
  if (reader.kind === "member") {
    return (
      <MemberShell context={reader} footer={<SiteFooter />}>
        {children}
      </MemberShell>
    );
  }
  return (
    <SiteShell
      signInHref={reader.kind === "visitor" ? "/sign-in" : null}
      user={reader.kind === "account" ? reader.session.user : undefined}
    >
      {children}
    </SiteShell>
  );
}
