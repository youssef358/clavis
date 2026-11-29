import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatSessionPath } from "@/lib/chat";
import { repoPagePath } from "@/lib/workspace";
import { isStoredSpelling, requireWorkspaceRepo } from "@/lib/workspace-repo";
import { ACCOUNT, SIGNED_IN, services } from "./helpers/chat";
import { incomingRequest, isNotFound, redirectOf, redirectStatusOf, urlOf } from "./helpers/next";
import { lookup, workspaceEntry } from "./helpers/workspace";

vi.mock("next/headers", () => ({ headers: vi.fn() }));

const REPO_ID = "0b6f1d1e-3a4c-4f4e-9a55-1d2c3b4a5f60";
const fetchMock = vi.fn<typeof fetch>();

/** A repository's wiki, as the wiki page builds its own address. */
const wiki = (fullName: string) => `${repoPagePath(fullName)}/wiki`;

function serve(signedIn = true) {
  fetchMock.mockImplementation(
    services({
      "GET /api/auth/get-session": () => Response.json(signedIn ? SIGNED_IN : null),
      "GET /api/account": () => Response.json(ACCOUNT),
      ...lookup("acme/widgets", REPO_ID),
      ...lookup("acme/widgets", REPO_ID, "ACME/Widgets"),
    }),
  );
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  incomingRequest("better-auth.session_token=t.sig");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("requireWorkspaceRepo", () => {
  it("gives the member and the Workspace entry the address names, read with their cookie", async () => {
    serve();
    const context = await requireWorkspaceRepo({ owner: "acme", repo: "widgets" }, wiki);
    expect(context.organization.id).toBe("org_a");
    expect(context.repo).toEqual(workspaceEntry("acme/widgets", REPO_ID));
    const [, init] =
      fetchMock.mock.calls.find(([input]) => urlOf(input).includes("/workspace/acme/")) ?? [];
    expect(new Headers(init?.headers).get("cookie")).toBe("better-auth.session_token=t.sig");
  });

  it("moves a name spelt in another case permanently to the stored spelling, keeping the page", async () => {
    serve();
    expect(
      await redirectStatusOf(
        requireWorkspaceRepo({ owner: "ACME", repo: "Widgets" }, (name) =>
          chatSessionPath(name, "s-1"),
        ),
      ),
    ).toEqual({ url: "/repos/acme/widgets/chat/s-1", status: 308 });
  });

  it("is not found for a name the Workspace does not hold", async () => {
    serve();
    expect(
      await isNotFound(requireWorkspaceRepo({ owner: "acme", repo: "nothing" }, repoPagePath)),
    ).toBe(true);
  });

  it("is not found, without a lookup, for a name a URL parser would collapse", async () => {
    serve();
    for (const [owner, repo] of [
      ["..", "widgets"],
      ["acme", "."],
    ] as const) {
      expect(
        await isNotFound(requireWorkspaceRepo({ owner, repo }, repoPagePath)),
        `${owner}/${repo}`,
      ).toBe(true);
    }
    const looked = fetchMock.mock.calls.filter(([input]) =>
      new URL(urlOf(input), "http://localhost:3000").pathname.startsWith("/api/orgs/"),
    );
    expect(looked).toEqual([]);
  });

  it("sends a visitor to sign in, back to the page they asked for", async () => {
    serve(false);
    expect(await redirectOf(requireWorkspaceRepo({ owner: "acme", repo: "widgets" }, wiki))).toBe(
      `/sign-in?next=${encodeURIComponent("/repos/acme/widgets/wiki")}`,
    );
  });
});

describe("isStoredSpelling", () => {
  it("is true only for the stored spelling of the name", () => {
    const entry = workspaceEntry("acme/widgets", REPO_ID);
    expect(isStoredSpelling(entry, { owner: "acme", repo: "widgets" })).toBe(true);
    expect(isStoredSpelling(entry, { owner: "ACME", repo: "widgets" })).toBe(false);
    expect(isStoredSpelling(entry, { owner: "acme/widgets", repo: "" })).toBe(false);
  });
});
