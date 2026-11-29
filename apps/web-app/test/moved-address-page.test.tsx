import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import MovedAddressPage from "@/app/orgs/[orgId]/[[...path]]/page";
import { ACCOUNT, SIGNED_IN, services } from "./helpers/chat";
import { incomingRequest, isNotFound, redirectOf, redirectStatusOf, urlOf } from "./helpers/next";
import { list, repo } from "./helpers/workspace";

vi.mock("next/headers", () => ({ headers: vi.fn() }));

const REPO_ID = "0b6f1d1e-3a4c-4f4e-9a55-1d2c3b4a5f60";
const fetchMock = vi.fn<typeof fetch>();

function serve(signedIn = true) {
  fetchMock.mockImplementation(
    services({
      "GET /api/auth/get-session": () => Response.json(signedIn ? SIGNED_IN : null),
      "GET /api/account": () => Response.json(ACCOUNT),
      "GET /api/orgs/org_a/repos": () =>
        Response.json(list(repo({ repoId: REPO_ID, fullName: "acme/widgets" }))),
    }),
  );
}

function visit(orgId: string, path: string[], query: Record<string, string | string[]> = {}) {
  return MovedAddressPage({
    params: Promise.resolve({ orgId, path }),
    searchParams: Promise.resolve(query),
  });
}

/** How many times any Organization's Workspace list was read. */
function workspaceReads(): number {
  return fetchMock.mock.calls.filter(([input]) =>
    /^\/api\/orgs\/[^/]+\/repos$/.test(new URL(urlOf(input)).pathname),
  ).length;
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  incomingRequest("better-auth.session_token=t.sig");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the moved address page", () => {
  it("sends the member permanently to the repository's new address, the query kept", async () => {
    serve();
    expect(
      await redirectStatusOf(
        visit("org_a", ["repos", REPO_ID, "wiki", "architecture"], { x: "1" }),
      ),
    ).toEqual({ url: "/repos/acme/widgets/wiki/architecture?x=1", status: 308 });
  });

  it("sends the Workspace's address on without reading the Workspace list", async () => {
    serve();
    expect(await redirectStatusOf(visit("org_a", [], { github: "updated" }))).toEqual({
      url: "/workspace?github=updated",
      status: 308,
    });
    expect(workspaceReads()).toBe(0);
  });

  it("is not found for another Organization, before reading any Workspace list", async () => {
    serve();
    expect(await isNotFound(visit("org_b", ["repos", REPO_ID]))).toBe(true);
    expect(workspaceReads()).toBe(0);
  });

  it("is not found for a repository outside the Workspace, and for a path no page had", async () => {
    serve();
    expect(
      await isNotFound(visit("org_a", ["repos", "8a1f0c52-5d0e-4a8e-9a4c-2f1f8f7f6b99"])),
    ).toBe(true);
    expect(await isNotFound(visit("org_a", ["settings", "billing"]))).toBe(true);
  });

  it("signs a visitor in first, back to the old address with its query", async () => {
    serve(false);
    const old = "/orgs/org_a/repos/" + REPO_ID + "/wiki?x=1";
    expect(await redirectOf(visit("org_a", ["repos", REPO_ID, "wiki"], { x: "1" }))).toBe(
      `/sign-in?next=${encodeURIComponent(old)}`,
    );
  });
});
