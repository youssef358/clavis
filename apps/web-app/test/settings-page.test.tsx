import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SettingsPage from "@/app/(member)/settings/page";
import { ApiError } from "@/lib/api/errors";
import { apiRoutes, incomingRequest, isNotFound, redirectOf, urlOf } from "./helpers/next";
import { accountOf } from "./helpers/account";

// A Server Component: each test awaits it, as Next does, against a fake api-service, and
// renders what it returns. redirect() and notFound() are Next's real ones.
vi.mock("next/headers", () => ({ headers: vi.fn() }));

const COOKIE = "better-auth.session_token=t.sig";
const SESSION = {
  session: { id: "s", token: "t", userId: "user_1", expiresAt: "2026-11-15T10:00:00.000Z" },
  user: { id: "user_1", name: "Ada Lovelace", email: "ada@example.com", image: null },
};
const ACCOUNT = accountOf({ id: "org_b", name: "Acme" });
const CONFIG_PATH = "/api/orgs/org_b/llm-config";

const fetchMock = vi.fn<typeof fetch>();

function api(llmConfig: () => Response) {
  fetchMock.mockImplementation(
    apiRoutes({
      "/api/auth/get-session": () => Response.json(SESSION),
      "/api/account": () => Response.json(ACCOUNT),
      [CONFIG_PATH]: llmConfig,
    }),
  );
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  incomingRequest(COOKIE);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("/settings", () => {
  it("reads the LLM Configuration as the signed-in member and shows it", async () => {
    api(() =>
      Response.json({
        config: {
          provider: "openrouter",
          model: "qwen/qwen3-235b-a22b-2507",
          updatedAt: "2026-11-08T10:15:30.000Z",
        },
        canManage: false,
      }),
    );
    render(await SettingsPage());
    expect(
      screen.getAllByRole("heading", { level: 1 }).map((heading) => heading.textContent),
    ).toEqual(["Settings"]);
    expect(screen.getByText("Acme")).toBeDefined();
    expect(screen.getByRole("heading", { level: 2, name: "LLM Configuration" })).toBeDefined();
    // Who pays, and where a private repository's code goes on Clavis's key.
    expect(
      screen.getByText(
        "The OpenRouter model and API key that this Organization's private repositories are " +
          "generated and answered with. Public repositories are generated on Clavis's key. On " +
          "Clavis's key, a private repository's code is sent to Clavis's model provider.",
      ),
    ).toBeDefined();
    expect(screen.getByRole("region", { name: "Current LLM Configuration" }).textContent).toContain(
      "Modelqwen/qwen3-235b-a22b-2507",
    );
    expect(screen.getByText("Only admins can change it.")).toBeDefined();

    const call = fetchMock.mock.calls.find(([input]) => urlOf(input).endsWith(CONFIG_PATH));
    expect(urlOf(call?.[0])).toBe(`http://localhost:3001${CONFIG_PATH}`);
    expect(new Headers(call?.[1]?.headers).get("cookie")).toBe(COOKIE);
  });

  it("gives an admin the form", async () => {
    api(() => Response.json({ config: null, canManage: true }));
    render(await SettingsPage());
    expect(screen.getByLabelText("OpenRouter API key")).toBeDefined();
    expect(screen.getByRole("button", { name: "Save" })).toBeDefined();
  });

  it("says so when this server cannot hold LLM Configurations", async () => {
    api(() =>
      Response.json(
        {
          error: "llm_config_unavailable",
          message: "LLM Configurations cannot be read or changed on this server.",
        },
        { status: 503 },
      ),
    );
    render(await SettingsPage());
    expect(screen.getByRole("alert").textContent).toContain(
      "LLM Configurations cannot be read or changed on this server.",
    );
    expect(screen.queryByLabelText("OpenRouter API key")).toBeNull();
  });

  it("fails the page on any other API failure", async () => {
    api(() => Response.json({ error: "internal" }, { status: 500 }));
    await expect(SettingsPage()).rejects.toBeInstanceOf(ApiError);
  });

  it("is not found when api-service does not know the Organization", async () => {
    api(() => Response.json({ error: "not_found" }, { status: 404 }));
    expect(await isNotFound(SettingsPage())).toBe(true);
  });

  it("reads the settings of the Organization the session's account belongs to, and no other", async () => {
    fetchMock.mockImplementation(
      apiRoutes({
        "/api/auth/get-session": () => Response.json(SESSION),
        "/api/account": () => Response.json(accountOf({ id: "org_x", name: "Initech" })),
        "/api/orgs/org_x/llm-config": () => Response.json({ config: null, canManage: true }),
      }),
    );
    render(await SettingsPage());
    expect(screen.getByText("Initech")).toBeDefined();
    expect(fetchMock.mock.calls.some(([input]) => urlOf(input).includes("/org_b/"))).toBe(false);
  });

  it("sends a signed-out visitor to sign in, back to this page", async () => {
    fetchMock.mockImplementation(apiRoutes({ "/api/auth/get-session": () => Response.json(null) }));
    expect(await redirectOf(SettingsPage())).toBe("/sign-in?next=%2Fsettings");
  });
});
