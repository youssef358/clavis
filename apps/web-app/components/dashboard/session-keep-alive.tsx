"use client";

import { useEffect } from "react";
import { authClient } from "@/lib/auth-client";

/**
 * Keeps the browser's session cookie alive; renders nothing.
 *
 * Better Auth's cookie lasts `expiresIn` (7 days) from the last response that set it. Its
 * session row is extended by any read once `updateAge` (a day) has passed, but every read
 * here is server-side (api-service's orgContext, this app's Server Components), and their
 * refreshed Set-Cookie never reaches the browser; a later browser `get-session` finds nothing
 * due and sets no cookie. So once per mount, from the browser and through the same-origin
 * rewrite, this asks Better Auth to make the shown Organization the session's active one:
 * `organization/set-active` re-issues the session cookie on every call, with a fresh
 * `expiresIn`. The web-app never reads the active Organization (the URL names it), so that
 * side effect only keeps it in step. A failure changes nothing and is ignored: the session is
 * still valid until its cookie runs out.
 */
export function SessionKeepAlive({ orgId }: { orgId: string }) {
  useEffect(() => {
    void (async () => {
      try {
        await authClient.organization.setActive({ organizationId: orgId });
      } catch {
        // Offline, or the API is down: the next mount tries again.
      }
    })();
  }, [orgId]);

  return null;
}
