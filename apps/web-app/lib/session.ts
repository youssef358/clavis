import "server-only";
import { redirect } from "next/navigation";
import { cache } from "react";
import { z } from "zod";
import { ApiError } from "@/lib/api/errors";
import { apiGet } from "@/lib/api/server";
import { signInPath } from "@/lib/next-path";

/** The signed-in user, as the web-app's server sees them. */
export interface WebSession {
  user: { id: string; name: string; email: string; image: string | null };
}

/**
 * Better Auth's get-session body: `{ session, user }`, or null when there is no valid session.
 * Not strict, because the shape is Better Auth's, not api-service's: only the user's public
 * fields are read, and the session row (its token included) is dropped here.
 */
const sessionBody = z
  .object({
    user: z.object({
      id: z.string().min(1),
      name: z.string(),
      email: z.string(),
      image: z.string().nullish(),
    }),
  })
  .nullable();

/**
 * The signed-in user, or null. Asks Better Auth (`GET /api/auth/get-session` on api-service)
 * with the incoming request's cookie. Throws an ApiError when api-service fails or cannot be
 * reached: a dashboard page must not read an outage as a sign-out. Memoised per request, so a
 * layout and its page share one call.
 */
export const getSession = cache(async (): Promise<WebSession | null> => {
  let body: z.infer<typeof sessionBody> | null;
  try {
    body = await apiGet("/api/auth/get-session", sessionBody, { session: true });
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return null;
    throw error;
  }
  if (!body) return null;
  const { id, name, email, image } = body.user;
  return { user: { id, name, email, image: image ?? null } };
});

/**
 * The session, or a redirect to /sign-in that brings the user back to `nextPath` (a path on
 * this site; anything else is dropped).
 */
export async function requireSession(nextPath: string): Promise<WebSession> {
  const session = await getSession();
  if (!session) redirect(signInPath(nextPath));
  return session;
}

/**
 * getSession for the pages that also work signed out (/ and /sign-in): an API that fails or
 * cannot be reached reads as signed out, logged by its code only.
 */
export async function getOptionalSession(): Promise<WebSession | null> {
  try {
    return await getSession();
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    console.error(`Could not read the session: ${error.code} (${error.status})`);
    return null;
  }
}
