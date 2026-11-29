import { expect, vi } from "vitest";
import { headers } from "next/headers";

/**
 * Where redirect() sent the browser. Next's real redirect() throws an error whose digest is
 * "NEXT_REDIRECT;<type>;<url>;<status>;"; the tests keep the real function and read it back.
 */
export async function redirectOf(promise: Promise<unknown>): Promise<string> {
  return (await redirectStatusOf(promise)).url;
}

/** Where redirect() or permanentRedirect() sent the browser, and with which status. */
export async function redirectStatusOf(
  promise: Promise<unknown>,
): Promise<{ url: string; status: number }> {
  const error: unknown = await promise.then(
    () => expect.unreachable("expected a redirect"),
    (e: unknown) => e,
  );
  const digest = (error as { digest?: unknown }).digest;
  if (typeof digest !== "string" || !digest.startsWith("NEXT_REDIRECT;")) throw error;
  const [, , url = "", status = ""] = digest.split(";");
  return { url, status: Number(status) };
}

/** Whether `promise` failed with Next's real notFound(). */
export async function isNotFound(promise: Promise<unknown>): Promise<boolean> {
  const error: unknown = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  return (error as { digest?: unknown } | null)?.digest === "NEXT_HTTP_ERROR_FALLBACK;404";
}

/**
 * The incoming request's headers as next/headers hands them to a Server Component. The test
 * file must `vi.mock("next/headers", () => ({ headers: vi.fn() }))` first: outside a request
 * the real headers() throws.
 */
export function incomingRequest(cookie: string | null): void {
  const request = new Headers({ "user-agent": "test" });
  if (cookie !== null) request.set("cookie", cookie);
  vi.mocked(headers).mockResolvedValue(request);
}

/** The URL a fetch() call was given, whichever form it took. */
export function urlOf(input: RequestInfo | URL | undefined): string {
  if (input === undefined) return "";
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

/** A fake api-service: answers each request by its path (query string ignored). */
export function apiRoutes(
  routes: Record<string, () => Response | Promise<Response>>,
): (input: RequestInfo | URL) => Promise<Response> {
  return (input) => {
    const { pathname } = new URL(urlOf(input));
    const route = routes[pathname];
    return route
      ? Promise.resolve(route())
      : Promise.resolve(Response.json({ error: "not_found" }, { status: 404 }));
  };
}
