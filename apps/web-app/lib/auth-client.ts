import "client-only";
import { organizationClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";

/**
 * Better Auth's browser client, with the organization plugin's actions. Client Components only:
 * "client-only" fails the build if a Server Component imports it, and Server Components read the
 * session through lib/session.ts.
 *
 * No baseURL: in the browser it calls `<page origin>/api/auth`, the public origin, which the
 * web-app rewrites to api-service, so Better Auth's cookie and its Origin check both see the
 * public origin. Nothing calls it while rendering on the server.
 */
export const authClient = createAuthClient({ plugins: [organizationClient()] });
