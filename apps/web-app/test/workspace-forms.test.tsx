import { generationStarted, repoAdded } from "@clavis/shared";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AddRepoForm } from "@/components/dashboard/add-repo-form";
import { GithubBanner } from "@/components/dashboard/github-banner";
import { RefreshButton } from "@/components/dashboard/refresh-button";
import { ApiError } from "@/lib/api/errors";
import { githubBanner } from "@/lib/workspace";
import { ORG_ID, REPO_IDS } from "./helpers/workspace";

// The browser client: the forms are tested against what it resolves or throws
// (api-client.test.ts tests the client itself).
const client = vi.hoisted(() => ({ clientGet: vi.fn(), clientSend: vi.fn() }));
vi.mock("@/lib/api/client", () => client);

/** The add route's body as api-service sends it, parsed with the shared contract. */
const ADDED = repoAdded.parse({
  repoId: REPO_IDS.is,
  githubId: "1234",
  fullName: "sindresorhus/is",
  visibility: "public",
  defaultBranch: "main",
  sizeKb: 812,
  cloneUrl: "https://github.com/sindresorhus/is.git",
  generation: { workflowId: `generate-${ORG_ID}-${REPO_IDS.is}`, started: true },
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("AddRepoForm", () => {
  const field = () => screen.getByLabelText<HTMLInputElement>("Repository");
  const submit = () => fireEvent.click(screen.getByRole("button", { name: "Add repository" }));

  it("adds the repository as typed, then says its wiki is being generated", async () => {
    client.clientSend.mockResolvedValue(ADDED);
    const onAdded = vi.fn();
    render(<AddRepoForm orgId={ORG_ID} onAdded={onAdded} />);
    fireEvent.change(field(), { target: { value: "  https://github.com/sindresorhus/is  " } });
    submit();

    expect((await screen.findByRole("status")).textContent).toBe(
      "sindresorhus/is is in the Workspace. Its wiki is being generated.",
    );
    expect(client.clientSend).toHaveBeenCalledExactlyOnceWith(
      "POST",
      "/api/orgs/org_a/repos",
      { ref: "https://github.com/sindresorhus/is" },
      repoAdded,
    );
    expect(onAdded).toHaveBeenCalledExactlyOnceWith(ADDED);
    expect(field().value).toBe("");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says so when the repository was added but its Generation could not start", async () => {
    client.clientSend.mockResolvedValue({ ...ADDED, generation: null });
    render(<AddRepoForm orgId={ORG_ID} onAdded={vi.fn()} />);
    fireEvent.change(field(), { target: { value: "sindresorhus/is" } });
    submit();
    expect((await screen.findByRole("status")).textContent).toBe(
      "sindresorhus/is is in the Workspace, but its wiki could not be started. Use Refresh in a few minutes.",
    );
  });

  it("shows the API's own sentence when it refuses, and keeps what was typed", async () => {
    const message =
      "This repository is not visible publicly. If it is private, install the GitHub App for this organization; otherwise check the name.";
    client.clientSend.mockRejectedValue(new ApiError(409, "installation_required", message));
    const onAdded = vi.fn();
    render(<AddRepoForm orgId={ORG_ID} onAdded={onAdded} />);
    fireEvent.change(field(), { target: { value: "acme/secret" } });
    submit();

    expect((await screen.findByRole("alert")).textContent).toBe(message);
    expect(onAdded).not.toHaveBeenCalled();
    expect(field().value).toBe("acme/secret");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Add repository" }).disabled).toBe(
      false,
    );
  });

  it("shows the generic sentence of an answer that was not the API's", async () => {
    client.clientSend.mockRejectedValue(new ApiError(500, "http_500"));
    render(<AddRepoForm orgId={ORG_ID} onAdded={vi.fn()} />);
    fireEvent.change(field(), { target: { value: "acme/x" } });
    submit();
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Clavis could not complete the request. Try again in a moment.",
    );
  });

  it("starts with the repository a reader was sent here to add", async () => {
    client.clientSend.mockResolvedValue(ADDED);
    render(<AddRepoForm orgId={ORG_ID} onAdded={vi.fn()} suggested="sindresorhus/is" />);
    expect(field()).toHaveProperty("value", "sindresorhus/is");
    submit();
    await waitFor(() => expect(client.clientSend).toHaveBeenCalledOnce());
    expect(client.clientSend.mock.calls[0]?.[2]).toEqual({ ref: "sindresorhus/is" });
  });

  it("asks for a repository instead of sending an empty one", () => {
    render(<AddRepoForm orgId={ORG_ID} onAdded={vi.fn()} />);
    fireEvent.change(field(), { target: { value: "   " } });
    submit();
    expect(screen.getByRole("alert").textContent).toBe(
      "Enter a repository: owner/name or its GitHub URL.",
    );
    expect(client.clientSend).not.toHaveBeenCalled();
  });
});

describe("RefreshButton", () => {
  function renderButton(onStarted = vi.fn()) {
    render(
      <RefreshButton
        orgId={ORG_ID}
        repoId={REPO_IDS.is}
        fullName="sindresorhus/is"
        onStarted={onStarted}
      />,
    );
    return { onStarted, button: screen.getByRole("button", { name: "Refresh sindresorhus/is" }) };
  }

  it("starts a Refresh, typed as JSON by the client, and reports it started", async () => {
    client.clientSend.mockResolvedValue({ workflowId: "w", started: true });
    const { onStarted, button } = renderButton();
    fireEvent.click(button);
    await waitFor(() => expect(onStarted).toHaveBeenCalledOnce());
    expect(client.clientSend).toHaveBeenCalledExactlyOnceWith(
      "POST",
      `/api/orgs/org_a/repos/${REPO_IDS.is}/refresh`,
      undefined,
      generationStarted,
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    [
      404,
      "not_in_workspace",
      "This repository is not in this organization's workspace. Add it first.",
    ],
    [
      409,
      "replaced",
      "The repository at this name is no longer the one in your workspace. If it was renamed, add it again under its new name.",
    ],
    [413, "too_large", "This repository is above the size limit."],
    [
      503,
      "generation_unavailable",
      "Wiki generation is unavailable right now. Try again in a few minutes.",
    ],
  ])("shows the API's sentence for a %i", async (status, code, message) => {
    client.clientSend.mockRejectedValue(new ApiError(status, code, message));
    const { onStarted, button } = renderButton();
    fireEvent.click(button);
    expect((await screen.findByRole("alert")).textContent).toBe(message);
    expect(onStarted).not.toHaveBeenCalled();
    expect((button as HTMLButtonElement).disabled).toBe(false);
  });

  it("is disabled while the request is on its way", async () => {
    let answer: (value: unknown) => void = () => undefined;
    client.clientSend.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const { button } = renderButton();
    fireEvent.click(button);
    expect((button as HTMLButtonElement).disabled).toBe(true);
    answer({ workflowId: "w", started: false });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  });
});

describe("GithubBanner", () => {
  it("shows what GitHub's redirect reported", () => {
    const banner = githubBanner("installed");
    if (!banner) throw new Error("expected a banner");
    render(<GithubBanner banner={banner} />);
    expect(screen.getByRole("alert").textContent).toBe(
      "GitHub App installedYou can now add the repositories you granted it to this organization, private ones included.",
    );
  });
});
