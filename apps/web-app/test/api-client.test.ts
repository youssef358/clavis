import { generationStarted } from "@clavis/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clientGet, clientSend } from "@/lib/api/client";
import { ApiError } from "@/lib/api/errors";
import { urlOf } from "./helpers/next";

// Better Auth's browser client: each call resolves to { data, error } as better-fetch does.
const authClient = vi.hoisted(() => ({ signIn: { social: vi.fn() } }));
vi.mock("@/lib/auth-client", () => ({ authClient }));

const fetchMock = vi.fn<typeof fetch>();

/** The `index`th request the client sent: its URL, init and headers. */
function sent(index = 0): { url: string; init: RequestInit; headers: Headers } {
  const [url, init = {}] = fetchMock.mock.calls[index] ?? [];
  return { url: urlOf(url), init, headers: new Headers(init.headers) };
}

beforeEach(() => {
  fetchMock.mockReset();
  authClient.signIn.social.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("clientGet", () => {
  it("GETs the same-origin path, through the web-app's rewrite, and parses the body", async () => {
    fetchMock.mockResolvedValue(Response.json({ workflowId: "w", started: true }));
    await expect(clientGet("/api/orgs/o/thing", generationStarted)).resolves.toEqual({
      workflowId: "w",
      started: true,
    });
    const { url, init, headers } = sent();
    // Relative: the browser adds the page's origin and its own cookie.
    expect(url).toBe("/api/orgs/o/thing");
    expect(init.method ?? "GET").toBe("GET");
    expect(init.cache).toBe("no-store");
    expect(headers.get("accept")).toBe("application/json");
  });

  it("throws an ApiError carrying the API's code and message", async () => {
    fetchMock.mockResolvedValue(
      Response.json(
        { error: "not_in_workspace", message: "This repository is not in this workspace." },
        { status: 404 },
      ),
    );
    const error = await clientGet("/api/orgs/o/thing", generationStarted).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 404,
      code: "not_in_workspace",
      message: "This repository is not in this workspace.",
    });
  });

  it("reads the rewrite's plain-text 500 (api-service down) as http_500", async () => {
    fetchMock.mockResolvedValue(new Response("Internal Server Error", { status: 500 }));
    await expect(clientGet("/api/orgs/o/thing", generationStarted)).rejects.toMatchObject({
      status: 500,
      code: "http_500",
      message: "Clavis could not complete the request. Try again in a moment.",
    });
  });

  it("refuses a body that does not match the schema", async () => {
    fetchMock.mockResolvedValue(Response.json({ workflowId: "w" }));
    await expect(clientGet("/api/orgs/o/thing", generationStarted)).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("turns a request that got no answer into api_unreachable", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(clientGet("/api/orgs/o/thing", generationStarted)).rejects.toMatchObject({
      code: "api_unreachable",
    });
  });
});

describe("clientSend", () => {
  it("always types a write as JSON, with or without a body (api-service's CSRF check)", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(new Response(null, { status: 204 })));
    await clientSend("DELETE", "/api/orgs/o/llm-config");
    await clientSend("POST", "/api/orgs/o/notifications/read-all");
    await clientSend("PUT", "/api/orgs/o/llm-config", { model: "m", apiKey: "k" });
    for (const index of [0, 1, 2]) {
      expect(sent(index).headers.get("content-type")).toBe("application/json");
    }
    expect(sent(0).init).toMatchObject({ method: "DELETE", body: undefined });
    expect(sent(1).init).toMatchObject({ method: "POST", body: undefined });
    expect(sent(2).init).toMatchObject({
      method: "PUT",
      body: JSON.stringify({ model: "m", apiKey: "k" }),
    });
    expect(sent(2).url).toBe("/api/orgs/o/llm-config");
  });

  it("answers undefined for a 204, and for a body nobody asked to read", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(clientSend("POST", "/api/orgs/o/notifications/n/read")).resolves.toBeUndefined();
    fetchMock.mockResolvedValueOnce(Response.json({ updated: 3 }));
    await expect(clientSend("POST", "/api/orgs/o/notifications/read-all")).resolves.toBeUndefined();
  });

  it("parses the body with the schema it is given", async () => {
    fetchMock.mockResolvedValue(Response.json({ workflowId: "w", started: true }, { status: 202 }));
    await expect(
      clientSend("POST", "/api/orgs/o/repos/r/refresh", undefined, generationStarted),
    ).resolves.toEqual({ workflowId: "w", started: true });
  });

  it("throws an ApiError for an API error, and for the CSRF check's plain-text 403", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json(
        { error: "llm_invalid_key", message: "The provider rejected this key." },
        { status: 422 },
      ),
    );
    await expect(
      clientSend("PUT", "/api/orgs/o/llm-config", { model: "m", apiKey: "k" }),
    ).rejects.toMatchObject({
      status: 422,
      code: "llm_invalid_key",
      message: "The provider rejected this key.",
    });
    fetchMock.mockResolvedValueOnce(new Response("Forbidden", { status: 403 }));
    await expect(clientSend("DELETE", "/api/orgs/o/llm-config")).rejects.toMatchObject({
      status: 403,
      code: "http_403",
    });
  });

  it("only ever calls the web-app's own /api routes", async () => {
    for (const path of ["https://evil.example/api/x", "//evil.example/api/x", "/orgs/o"]) {
      await expect(clientSend("POST", path), path).rejects.toThrow(/api-service path/);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("a GitHub sign-in GitHub would not renew (401 github_reauth)", () => {
  const REAUTH = {
    error: "github_reauth",
    message: "Your GitHub sign-in has expired. Sign in with GitHub again.",
  };

  beforeEach(() => {
    window.history.replaceState(null, "", "/workspace?repo=acme%2Fwidgets#add");
  });

  afterEach(() => {
    window.history.replaceState(null, "", "/");
  });

  /** Settles `call`'s outcome into `outcome.value`, which stays "pending" until it does. */
  function track(call: Promise<unknown>) {
    const outcome: { value: unknown } = { value: "pending" };
    const done = call.then(
      () => {
        outcome.value = "resolved";
      },
      (error: unknown) => {
        outcome.value = error;
      },
    );
    return { outcome, done };
  }

  it("signs the member in with GitHub again, back to the page, and shows nothing while it leaves", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockResolvedValue(Response.json(REAUTH, { status: 401 }));
      authClient.signIn.social.mockResolvedValue({
        data: { url: "https://github.com/login/oauth/authorize", redirect: true },
        error: null,
      });

      const { outcome, done } = track(
        clientSend("POST", "/api/orgs/o/repos", { ref: "acme/widgets" }),
      );
      await vi.advanceTimersByTimeAsync(9_999);

      expect(authClient.signIn.social).toHaveBeenCalledOnce();
      expect(authClient.signIn.social).toHaveBeenCalledWith({
        provider: "github",
        callbackURL: "/workspace?repo=acme%2Fwidgets#add",
        errorCallbackURL: "/sign-in?next=%2Fworkspace%3Frepo%3Dacme%252Fwidgets%23add",
      });
      // Better Auth's client sends the browser to GitHub: the caller stays busy, with nothing
      // to show, until the page is gone.
      expect(outcome.value).toBe("pending");

      // A page still here ten seconds later shows the API's message after all.
      await vi.advanceTimersByTimeAsync(1);
      await done;
      expect(outcome.value).toBeInstanceOf(ApiError);
      expect(outcome.value).toMatchObject({
        status: 401,
        code: "github_reauth",
        message: REAUTH.message,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the API's message when signing in cannot start", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(Response.json(REAUTH, { status: 401 })));
    authClient.signIn.social.mockResolvedValueOnce({
      data: null,
      error: { status: 500, message: "boom" },
    });
    authClient.signIn.social.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(clientSend("POST", "/api/orgs/o/repos/r/refresh")).rejects.toMatchObject({
        code: "github_reauth",
        message: REAUTH.message,
      });
    }
    expect(authClient.signIn.social).toHaveBeenCalledTimes(2);
  });

  it("signs in again from a read too, and never for another 401", async () => {
    vi.useFakeTimers();
    try {
      authClient.signIn.social.mockResolvedValue({ data: null, error: null });
      fetchMock.mockResolvedValueOnce(Response.json(REAUTH, { status: 401 }));
      const { outcome, done } = track(clientGet("/api/orgs/o/thing", generationStarted));
      await vi.advanceTimersByTimeAsync(10_000);
      await done;
      expect(outcome.value).toMatchObject({ code: "github_reauth" });
      expect(authClient.signIn.social).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }

    fetchMock.mockResolvedValueOnce(Response.json({ error: "unauthenticated" }, { status: 401 }));
    await expect(clientSend("POST", "/api/orgs/o/repos")).rejects.toMatchObject({
      code: "unauthenticated",
    });
    expect(authClient.signIn.social).toHaveBeenCalledOnce();
  });
});
