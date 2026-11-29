import "client-only";
import type { z } from "zod";
import { GITHUB_SIGN_IN_EXPIRED, signInWithGithubAgain } from "@/lib/github-sign-in";
import { type ApiError, readApiError, unreachableApiError } from "./errors";
import { apiPath, parseResponse } from "./request";

/** How long a page that started leaving for GitHub waits before it shows the API's message. */
const LEAVING_FOR_GITHUB_MS = 10_000;

/**
 * Sends a same-origin request to `path`. The page's origin rewrites /api/* to api-service, and
 * the browser attaches the session cookie itself.
 */
async function send(path: string, init: RequestInit): Promise<Response> {
  const url = apiPath(path);
  try {
    return await fetch(url, { ...init, cache: "no-store", credentials: "same-origin" });
  } catch (cause) {
    throw unreachableApiError(cause);
  }
}

/**
 * The ApiError a non-2xx response stands for. When the API says the member's GitHub sign-in
 * must be renewed and GitHub would not (`401 github_reauth`), the member is first signed in
 * with GitHub again, back to this page. While the browser leaves, the call does not settle, so
 * the page shows nothing and its control stays busy; the error, with the API's message, comes
 * only when signing in cannot start or the page is still here after LEAVING_FOR_GITHUB_MS.
 */
async function failure(response: Response): Promise<ApiError> {
  const error = await readApiError(response);
  if (error.code === GITHUB_SIGN_IN_EXPIRED && (await signInWithGithubAgain())) {
    await new Promise((resolve) => setTimeout(resolve, LEAVING_FOR_GITHUB_MS));
  }
  return error;
}

/** GET from a Client Component; the body is parsed with `schema`. Throws ApiError. */
export async function clientGet<T>(path: string, schema: z.ZodType<T>): Promise<T> {
  const response = await send(path, { headers: { accept: "application/json" } });
  if (!response.ok) throw await failure(response);
  return parseResponse(response, schema);
}

/**
 * A write from a Client Component. Always typed `application/json`, even with no body:
 * api-service's CSRF check refuses an untyped (form-like) write that lacks the public Origin
 * with a plain-text 403. Resolves to the body parsed with `schema` when one is given, else to
 * undefined (a 204, or a body nobody reads). Throws ApiError.
 */
export async function clientSend<T = undefined>(
  method: "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
  schema?: z.ZodType<T>,
): Promise<T> {
  const response = await send(path, {
    method,
    headers: { accept: "application/json", "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw await failure(response);
  if (response.status === 204 || schema === undefined) return undefined as T;
  return parseResponse(response, schema);
}
