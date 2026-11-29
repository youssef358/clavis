import type { z } from "zod";
import { ApiError } from "./errors";

const API_PATH = /^\/api\//;

/**
 * A path on api-service, "/api/…". The server prefixes it with API_INTERNAL_URL and the
 * browser with the page's origin, so a caller can never aim a request, and on the server the
 * user's cookie, at another host: anything else (an absolute or protocol-relative URL, a
 * relative path) is a programming error and throws before any request is made.
 */
export function apiPath(path: string): string {
  if (!API_PATH.test(path)) throw new TypeError(`Not an api-service path: ${path}`);
  return path;
}

const UNREADABLE = "Clavis received an answer it could not read. Try again in a moment.";

/** A successful response's body, checked against its contract in @clavis/shared. */
export async function parseResponse<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  let body: unknown;
  try {
    body = await response.json();
  } catch (cause) {
    throw new ApiError(response.status, "invalid_response", UNREADABLE, { cause });
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new ApiError(response.status, "invalid_response", UNREADABLE, { cause: parsed.error });
  }
  return parsed.data;
}
