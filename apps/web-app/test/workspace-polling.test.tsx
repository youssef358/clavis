import { generationStatus, repoAdded, workspaceRepoList } from "@clavis/shared";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Workspace } from "@/components/dashboard/workspace";
import { RepoStatus } from "@/components/dashboard/repo-status";
import { ApiError } from "@/lib/api/errors";
import type { LlmSetup } from "@/lib/llm-config";
import {
  ORG_ID,
  REPO_IDS,
  finished,
  list,
  renderWithSwr,
  repo,
  running,
  status,
} from "./helpers/workspace";

const client = vi.hoisted(() => ({ clientGet: vi.fn(), clientSend: vi.fn() }));
vi.mock("@/lib/api/client", () => client);

const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const INSTALL = "https://github.com/apps/clavis-dev/installations/new?state=org_a";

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

/** Three repositories: a published public wiki, a private one being written, a broken one. */
const WORKSPACE = list(
  repo(),
  repo({
    repoId: REPO_IDS.secret,
    fullName: "acme/secret",
    visibility: "private",
    wiki: {
      revisionId: "rev_2",
      commitSha: "9a8b7c6d5e",
      publishedAt: "2026-11-07T10:00:00.000Z",
      scope: "org",
    },
    generation: status({ running: running("pages", [3, 14]) }),
  }),
  repo({
    repoId: REPO_IDS.gone,
    fullName: "acme/gone",
    status: "broken",
    wiki: null,
    generation: status({ lastFinished: finished("failed") }),
  }),
);

/** Settles SWR's mount revalidation and the promises it starts (fake timers). */
async function settle(ms = 50) {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

/**
 * The window regains focus. SWR listens with `setTimeout.bind(…)`, taken when its cache was
 * created, so the event object becomes the delay: Node prints a TimeoutNaNWarning and waits
 * 1 ms on a timer that fake time may not drive. Wait for the re-read rather than advance once.
 */
async function focusWindow() {
  const before = client.clientGet.mock.calls.length;
  act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  await vi.waitFor(() => expect(client.clientGet.mock.calls.length).toBeGreaterThan(before));
  await settle();
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Workspace", () => {
  const MISSING: LlmSetup = { state: "missing" };

  it("shows each repository with its badges, status, links and Refresh", () => {
    client.clientGet.mockResolvedValue(WORKSPACE);
    renderWithSwr(
      <Workspace
        orgId={ORG_ID}
        initial={WORKSPACE}
        installUrl={INSTALL}
        canInstall
        llm={MISSING}
      />,
    );
    const rows = within(screen.getByRole("list")).getAllByRole("listitem");
    expect(rows).toHaveLength(3);

    const [is, secret, gone] = rows as [HTMLElement, HTMLElement, HTMLElement];
    expect(within(is).getByRole("link", { name: "sindresorhus/is" }).getAttribute("href")).toBe(
      "/repos/sindresorhus/is",
    );
    expect(within(is).getByText("Public")).toBeDefined();
    expect(within(is).queryByText("Broken")).toBeNull();
    expect(within(is).queryByText(/no longer read this repository/)).toBeNull();
    expect(within(is).getByText("Wiki published")).toBeDefined();
    expect(within(is).getByRole("link", { name: "Read the wiki" }).getAttribute("href")).toBe(
      "/repos/sindresorhus/is/wiki",
    );
    expect(within(is).getByRole("link", { name: "Chat" }).getAttribute("href")).toBe(
      "/repos/sindresorhus/is/chat",
    );
    // The public address is on the repository page: a row links to the wiki once.
    expect(within(is).queryByRole("link", { name: "Public wiki" })).toBeNull();
    expect(within(is).getByRole("button", { name: "Refresh sindresorhus/is" })).toBeDefined();

    expect(within(secret).getByText("Private")).toBeDefined();
    expect(within(secret).getByText("Writing pages: 3 of 14 done.")).toBeDefined();
    expect(within(secret).getByRole("progressbar", { name: "Pages written" })).toBeDefined();
    expect(within(secret).getByRole("link", { name: "Read the wiki" })).toBeDefined();

    // A broken entry says how to mend it; with nothing served there is no wiki link.
    expect(within(gone).getByText("Broken")).toBeDefined();
    expect(within(gone).getByText(/no longer read this repository/)).toBeDefined();
    expect(within(gone).getByText("The repository could not be cloned.")).toBeDefined();
    expect(within(gone).queryByRole("link", { name: "Read the wiki" })).toBeNull();
    expect(within(gone).queryByRole("link", { name: "Chat" })).toBeNull();

    // With repositories, the add form leads, with its one-line hint and the install link.
    expect(screen.queryByRole("region", { name: "Add your first repository" })).toBeNull();
    expect(screen.getByRole("heading", { level: 2, name: "Add a repository" })).toBeDefined();
    expect(screen.getByLabelText("Repository")).toBeDefined();
    expect(
      screen.getByText(
        "Public repositories are generated on Clavis's key. Private ones need the GitHub App " +
          "on the account that owns them. Private repositories are generated and answered on " +
          "Clavis's key within its daily limits, or on the Organization's own key once an " +
          "admin saves one. On Clavis's key, a private repository's code is sent to Clavis's " +
          "model provider.",
        { exact: false },
      ),
    ).toBeDefined();
    expect(screen.getByRole("link", { name: "Install the GitHub App" }).getAttribute("href")).toBe(
      INSTALL,
    );
  });

  it("shows the first-run panel while the Workspace is empty, the add form inside it", () => {
    client.clientGet.mockResolvedValue(list());
    renderWithSwr(
      <Workspace orgId={ORG_ID} initial={list()} installUrl={INSTALL} canInstall llm={MISSING} />,
    );
    const panel = screen.getByRole("region", { name: "Add your first repository" });
    expect(within(panel).getByLabelText("Repository")).toBeDefined();
    expect(
      within(panel).getByRole("link", { name: "Install the GitHub App" }).getAttribute("href"),
    ).toBe(INSTALL);
    expect(within(panel).getByRole("link", { name: "Settings" }).getAttribute("href")).toBe(
      "/settings",
    );
    // No empty list beside it (no "Repositories" section, no row's Refresh), and no second
    // add form.
    expect(screen.queryByRole("heading", { name: "Repositories" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Add a repository" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Refresh / })).toBeNull();
    expect(screen.getAllByLabelText("Repository")).toHaveLength(1);
  });

  it("leaves the install link out when api-service offers none", () => {
    client.clientGet.mockResolvedValue(list());
    const { unmount } = renderWithSwr(
      <Workspace orgId={ORG_ID} initial={list()} installUrl={null} canInstall llm={MISSING} />,
    );
    expect(screen.queryByRole("link", { name: "Install the GitHub App" })).toBeNull();
    unmount();

    renderWithSwr(
      <Workspace
        orgId={ORG_ID}
        initial={list(repo())}
        installUrl={null}
        canInstall
        llm={MISSING}
      />,
    );
    expect(screen.queryByRole("link", { name: "Install the GitHub App" })).toBeNull();
  });

  it("tells a member, beside the add form, that an admin installs the GitHub App", () => {
    client.clientGet.mockResolvedValue(list(repo()));
    renderWithSwr(
      <Workspace
        orgId={ORG_ID}
        initial={list(repo())}
        installUrl={null}
        canInstall={false}
        llm={MISSING}
      />,
    );
    const form = screen.getByRole("region", { name: "Add a repository" });
    expect(form.textContent).toContain("An admin of this Organization installs the App.");
    expect(screen.queryByRole("link", { name: "Install the GitHub App" })).toBeNull();
  });

  it("gives way to the list once the first repository arrives", async () => {
    client.clientGet.mockResolvedValue(list(repo()));
    renderWithSwr(
      <Workspace orgId={ORG_ID} initial={list()} installUrl={null} canInstall llm={MISSING} />,
    );
    expect(screen.getByRole("region", { name: "Add your first repository" })).toBeDefined();
    // SWR's mount revalidation reads the list, which now holds a repository.
    expect(await screen.findByRole("link", { name: "sindresorhus/is" })).toBeDefined();
    expect(screen.queryByRole("region", { name: "Add your first repository" })).toBeNull();
  });

  it("hands focus to the list's add form when the first repository replaces the panel", async () => {
    client.clientGet.mockResolvedValueOnce(list()).mockResolvedValue(list(repo()));
    client.clientSend.mockResolvedValue(ADDED);
    renderWithSwr(
      <Workspace orgId={ORG_ID} initial={list()} installUrl={null} canInstall llm={MISSING} />,
    );
    await vi.waitFor(() => expect(client.clientGet).toHaveBeenCalledOnce());

    const panel = screen.getByRole("region", { name: "Add your first repository" });
    const field = within(panel).getByLabelText("Repository");
    field.focus();
    fireEvent.change(field, { target: { value: "sindresorhus/is" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Add repository" }));

    // The add re-reads the list, which now holds the repository: the panel, and the field that
    // had focus, give way to the list's layout, whose own add form takes focus.
    expect(await screen.findByRole("link", { name: "sindresorhus/is" })).toBeDefined();
    expect(screen.queryByRole("region", { name: "Add your first repository" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByLabelText("Repository"));
    // No repository was suggested: the address has nothing to drop.
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("uses a suggested repository once, then drops ?add= from the address", async () => {
    client.clientGet.mockResolvedValueOnce(list()).mockResolvedValue(list(repo()));
    client.clientSend.mockResolvedValue(ADDED);
    renderWithSwr(
      <Workspace
        orgId={ORG_ID}
        initial={list()}
        installUrl={null}
        canInstall
        llm={MISSING}
        suggested="sindresorhus/is"
      />,
    );
    await vi.waitFor(() => expect(client.clientGet).toHaveBeenCalledOnce());

    const panel = screen.getByRole("region", { name: "Add your first repository" });
    const field = within(panel).getByLabelText("Repository");
    expect(field).toHaveProperty("value", "sindresorhus/is");
    field.focus();
    fireEvent.click(within(panel).getByRole("button", { name: "Add repository" }));

    // The list layout's add form takes focus: it starts empty, so one more Enter adds nothing,
    // and a reload of the address fills nothing in.
    expect(await screen.findByRole("link", { name: "sindresorhus/is" })).toBeDefined();
    expect(document.activeElement).toBe(screen.getByLabelText("Repository"));
    expect(screen.getByLabelText("Repository")).toHaveProperty("value", "");
    expect(router.replace).toHaveBeenCalledExactlyOnceWith("/workspace", { scroll: false });
    expect(client.clientSend).toHaveBeenCalledOnce();
  });

  it("leaves focus alone unless the panel took it away", async () => {
    // A Workspace that already holds repositories takes no focus when it renders.
    client.clientGet.mockResolvedValue(list(repo()));
    const { unmount } = renderWithSwr(
      <Workspace
        orgId={ORG_ID}
        initial={list(repo())}
        installUrl={null}
        canInstall
        llm={MISSING}
      />,
    );
    await vi.waitFor(() => expect(client.clientGet).toHaveBeenCalledOnce());
    expect(document.activeElement).toBe(document.body);
    unmount();

    // Focus held elsewhere stays there when the first repository arrives.
    renderWithSwr(
      <>
        <button type="button">Elsewhere</button>
        <Workspace orgId={ORG_ID} initial={list()} installUrl={null} canInstall llm={MISSING} />
      </>,
    );
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();
    expect(await screen.findByRole("link", { name: "sindresorhus/is" })).toBeDefined();
    expect(document.activeElement).toBe(elsewhere);
  });

  it("polls every 3 s while a Generation runs, and shows where it got to", async () => {
    vi.useFakeTimers();
    const pages = (done: number) =>
      list(repo({ generation: status({ running: running("pages", [done, 14]) }) }));
    client.clientGet
      .mockResolvedValueOnce(pages(3))
      .mockResolvedValueOnce(pages(9))
      .mockResolvedValue(list(repo()));
    renderWithSwr(
      <Workspace orgId={ORG_ID} initial={pages(3)} installUrl={null} canInstall llm={MISSING} />,
    );
    await settle();
    expect(client.clientGet).toHaveBeenCalledExactlyOnceWith(
      "/api/orgs/org_a/repos",
      workspaceRepoList,
    );

    await settle(3000);
    expect(client.clientGet).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Writing pages: 9 of 14 done.")).toBeDefined();

    await settle(3000);
    expect(client.clientGet).toHaveBeenCalledTimes(3);
    expect(screen.getByText("Wiki published")).toBeDefined();

    // Nothing runs any more: no more polling.
    await settle(30_000);
    expect(client.clientGet).toHaveBeenCalledTimes(3);
  });

  it("does not poll while nothing runs, and re-reads the list on focus", async () => {
    vi.useFakeTimers();
    client.clientGet.mockResolvedValue(list(repo()));
    renderWithSwr(
      <Workspace
        orgId={ORG_ID}
        initial={list(repo())}
        installUrl={null}
        canInstall
        llm={MISSING}
      />,
    );
    await settle();
    await settle(30_000);
    expect(client.clientGet).toHaveBeenCalledOnce();

    await focusWindow();
    expect(client.clientGet).toHaveBeenCalledTimes(2);
  });

  it("re-reads at once after a Refresh, and polls until the run shows, for a while", async () => {
    vi.useFakeTimers();
    client.clientGet.mockResolvedValue(list(repo()));
    client.clientSend.mockResolvedValue({ workflowId: "w", started: true });
    renderWithSwr(
      <Workspace
        orgId={ORG_ID}
        initial={list(repo())}
        installUrl={null}
        canInstall
        llm={MISSING}
      />,
    );
    await settle();
    expect(client.clientGet).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Refresh sindresorhus/is" }));
    await settle();
    expect(client.clientGet).toHaveBeenCalledTimes(2);

    // No run shows yet (the workflow has not recorded it): keep polling.
    await settle(3000);
    expect(client.clientGet).toHaveBeenCalledTimes(3);
    await settle(3000);
    expect(client.clientGet).toHaveBeenCalledTimes(4);

    // After the grace period, with still nothing running, polling stops.
    await settle(30_000);
    const calls = client.clientGet.mock.calls.length;
    await settle(15_000);
    expect(client.clientGet).toHaveBeenCalledTimes(calls);
  });

  it("keeps the list it has and says why when a re-read fails", async () => {
    client.clientGet.mockRejectedValue(
      new ApiError(401, "unauthenticated", "You are signed out. Sign in again to continue."),
    );
    renderWithSwr(
      <Workspace
        orgId={ORG_ID}
        initial={list(repo())}
        installUrl={null}
        canInstall
        llm={MISSING}
      />,
    );
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not update the list: You are signed out. Sign in again to continue.",
    );
    expect(screen.getByRole("link", { name: "sindresorhus/is" })).toBeDefined();
  });
});

describe("RepoStatus", () => {
  function renderStatus(initial = status({ lastFinished: finished("succeeded") })) {
    return renderWithSwr(
      <RepoStatus
        orgId={ORG_ID}
        repoId={REPO_IDS.is}
        fullName="sindresorhus/is"
        initial={initial}
        publishedAt={null}
      />,
    );
  }

  it("polls the repository's status while it runs, and re-renders the page once it finished", async () => {
    vi.useFakeTimers();
    const busy = status({ running: running("preparing") });
    client.clientGet
      .mockResolvedValueOnce(busy)
      .mockResolvedValue(
        status({ lastFinished: finished("succeeded", "2026-11-08T09:30:00.000Z") }),
      );
    renderStatus(busy);
    await settle();
    expect(client.clientGet).toHaveBeenCalledExactlyOnceWith(
      `/api/orgs/org_a/repos/${REPO_IDS.is}/generation`,
      generationStatus,
    );
    expect(screen.getByText("Reading the repository and planning the pages.")).toBeDefined();
    expect(router.refresh).not.toHaveBeenCalled();

    await settle(3000);
    expect(screen.getByText("Wiki published")).toBeDefined();
    // The served wiki and its contents are the server's to render again.
    expect(router.refresh).toHaveBeenCalledOnce();

    await settle(30_000);
    expect(client.clientGet).toHaveBeenCalledTimes(2);
  });

  it("does not re-render the page while the outcome stays the same", async () => {
    vi.useFakeTimers();
    client.clientGet.mockResolvedValue(status({ lastFinished: finished("succeeded") }));
    renderStatus();
    // SWR ignores focus for focusThrottleInterval (5 s) after mounting.
    await settle(6000);
    await focusWindow();
    expect(client.clientGet).toHaveBeenCalledTimes(2);
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("starts a Refresh from the repository's page", async () => {
    vi.useFakeTimers();
    client.clientGet.mockResolvedValue(status({ lastFinished: finished("succeeded") }));
    client.clientSend.mockResolvedValue({ workflowId: "w", started: true });
    renderStatus();
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Refresh sindresorhus/is" }));
    await settle();
    expect(client.clientSend).toHaveBeenCalledOnce();
    expect(client.clientGet).toHaveBeenCalledTimes(2);
    await settle(3000);
    expect(client.clientGet).toHaveBeenCalledTimes(3);
  });
});
