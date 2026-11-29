import "server-only";
import { headers } from "next/headers";
import type { z } from "zod";
import { serverEnv } from "@/lib/env";
import { readApiError, unreachableApiError } from "./errors";
import { apiPath, parseResponse } from "./request";

/** How long a Server Component waits for api-service: a hung API fails the page, not hangs it. */
export const API_REQUEST_TIMEOUT_MS = 15_000;

/**
 * GET api-service directly at API_INTERNAL_URL, from a Server Component. With `session: true`
 * the incoming request's cookie is forwarded (and nothing else of it), so api-service sees the
 * signed-in user; without it the request carries no credentials. 404 answers null; any other
 * failure throws an ApiError.
 */
export async function apiGet<T>(
  path: string,
  schema: z.ZodType<T>,
  options: { session?: boolean } = {},
): Promise<T | null> {
  const url = `${serverEnv.apiInternalUrl}${apiPath(path)}`;
  const requestHeaders = new Headers({ accept: "application/json" });
  if (options.session) {
    const cookie = (await headers()).get("cookie");
    if (cookie) requestHeaders.set("cookie", cookie);
  }

  let response: Response;
  try {
    response = await fetch(url, {
      headers: requestHeaders,
      // Per-user answers, and status that changes by the second: never cached.
      cache: "no-store",
      // A followed redirect would resend the cookie to wherever it points.
      redirect: "manual",
      signal: AbortSignal.timeout(API_REQUEST_TIMEOUT_MS),
    });
  } catch (cause) {
    throw unreachableApiError(cause);
  }

  if (response.status === 404) return null;
  if (!response.ok) throw await readApiError(response);
  return parseResponse(response, schema);
}
