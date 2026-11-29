// @vitest-environment node
import { generationStarted } from "@clavis/shared";
import { headers } from "next/headers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/errors";
import { apiGet } from "@/lib/api/server";
import { incomingRequest as incoming, urlOf } from "./helpers/next";

// next/headers only works inside a request; here it hands apiGet the incoming
// request's headers, which is all apiGet reads from it.
vi.mock("next/headers", () => ({ headers: vi.fn() }));

const fetchMock = vi.fn<typeof fetch>();

/** The one request apiGet sent: its URL and init. */
function sent(): { url: string; init: RequestInit; headers: Headers } {
  expect(fetchMock).toHaveBeenCalledOnce();
  const [url, init = {}] = fetchMock.mock.calls[0] ?? [];
  return { url: urlOf(url), init, headers: new Headers(init.headers) };
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.mocked(headers).mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("apiGet", () => {
  it("GETs api-service at API_INTERNAL_URL and parses the body with the schema", async () => {
    fetchMock.mockResolvedValue(Response.json({ workflowId: "generate-wiki:o:r", started: true }));
    await expect(apiGet("/api/orgs/o/thing", generationStarted)).resolves.toEqual({
      workflowId: "generate-wiki:o:r",
      started: true,
    });
    const { url, init, headers: requestHeaders } = sent();
    expect(url).toBe("http://localhost:3001/api/orgs/o/thing");
    expect(init.method ?? "GET").toBe("GET");
    expect(init.cache).toBe("no-store");
    expect(requestHeaders.get("accept")).toBe("application/json");
  });

  it("forwards the incoming request's cookie only when asked to", async () => {
    incoming("better-auth.session_token=abc.sig; theme=dark");
    fetchMock.mockImplementation(() =>
      Promise.resolve(Response.json({ workflowId: "w", started: false })),
    );

    await apiGet("/api/public/wiki/acme/widgets", generationStarted);
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).has("cookie")).toBe(false);
    // A public read never even looks at the incoming request.
    expect(headers).not.toHaveBeenCalled();

    await apiGet("/api/orgs/o/thing", generationStarted, { session: true });
    expect(new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get("cookie")).toBe(
      "better-auth.session_token=abc.sig; theme=dark",
    );
  });

  it("sends no cookie header when the incoming request has none", async () => {
    incoming(null);
    fetchMock.mockResolvedValue(Response.json({ workflowId: "w", started: false }));
    await apiGet("/api/orgs/o/thing", generationStarted, { session: true });
    expect(sent().headers.has("cookie")).toBe(false);
  });

  it("answers null for a 404, whatever its body", async () => {
    fetchMock.mockResolvedValue(Response.json({ error: "no_wiki" }, { status: 404 }));
    await expect(apiGet("/api/public/wiki/a/b", generationStarted)).resolves.toBeNull();
  });

  it("throws the API's error code and message", async () => {
    fetchMock.mockResolvedValue(
      Response.json(
        { error: "forbidden_role", message: "Only owners and admins can." },
        { status: 403 },
      ),
    );
    const error = await apiGet("/api/orgs/o/thing", generationStarted).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      name: "ApiError",
      status: 403,
      code: "forbidden_role",
      message: "Only owners and admins can.",
    });
  });

  it("gives an error body without a message the status's generic sentence", async () => {
    fetchMock.mockResolvedValue(Response.json({ error: "unauthenticated" }, { status: 401 }));
    await expect(apiGet("/api/orgs/o/thing", generationStarted)).rejects.toMatchObject({
      status: 401,
      code: "unauthenticated",
      message: "You are signed out. Sign in again to continue.",
    });
  });

  it("reads a body that is not an API error as http_<status>, and never echoes it", async () => {
    for (const body of ["Internal Server Error", "<html>proxy error</html>", '{"code":"X"}']) {
      fetchMock.mockResolvedValueOnce(new Response(body, { status: 500 }));
      const error = await apiGet("/api/orgs/o/thing", generationStarted).catch((e: unknown) => e);
      expect(error).toMatchObject({ status: 500, code: "http_500" });
      expect((error as Error).message).not.toContain(body);
    }
  });

  it("refuses a success whose body does not match the schema", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ workflowId: "", started: true }));
    await expect(apiGet("/api/orgs/o/thing", generationStarted)).rejects.toMatchObject({
      status: 200,
      code: "invalid_response",
    });
    fetchMock.mockResolvedValueOnce(new Response("not json", { status: 200 }));
    await expect(apiGet("/api/orgs/o/thing", generationStarted)).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("turns no answer at all (refused, timed out) into api_unreachable", async () => {
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    await expect(apiGet("/api/orgs/o/thing", generationStarted)).rejects.toMatchObject({
      status: 503,
      code: "api_unreachable",
    });
    // Bounded: a hung API fails the page instead of holding it open.
    expect(sent().init.signal).toBeInstanceOf(AbortSignal);
  });

  it("does not follow a redirect, which could carry the cookie to another host", async () => {
    incoming("better-auth.session_token=abc.sig");
    fetchMock.mockResolvedValue(
      new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
    );
    await expect(
      apiGet("/api/orgs/o/thing", generationStarted, { session: true }),
    ).rejects.toMatchObject({ code: "http_302" });
    expect(sent().init.redirect).toBe("manual");
  });

  it("only ever calls api-service's /api routes", async () => {
    incoming("better-auth.session_token=abc.sig");
    for (const path of [
      "https://evil.example/api/x",
      "//evil.example/api/x",
      "@evil.example/api/x",
      "api/orgs/o/thing",
      "/health",
    ]) {
      await expect(apiGet(path, generationStarted, { session: true }), path).rejects.toThrow(
        /api-service path/,
      );
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("takes its base URL from API_INTERNAL_URL", async () => {
    vi.stubEnv("API_INTERNAL_URL", "http://api.internal:4000/");
    vi.resetModules();
    const server = await import("@/lib/api/server");
    fetchMock.mockResolvedValue(Response.json({ workflowId: "w", started: true }));
    await server.apiGet("/api/orgs/o/thing", generationStarted);
    expect(sent().url).toBe("http://api.internal:4000/api/orgs/o/thing");
  });
});
