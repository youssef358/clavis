"use client";

import { workspaceRepoList, type WorkspaceRepo, type WorkspaceRepoList } from "@clavis/shared";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { PRIVATE_CODE_ON_CLAVIS_KEY, PRIVATE_REPOS_PAYER, type LlmSetup } from "@/lib/llm-config";
import { repoPagePath, workspaceApiPath, workspacePath } from "@/lib/workspace";
import { AddRepoForm } from "./add-repo-form";
import { FirstRun } from "./first-run";
import { GenerationState } from "./generation-state";
import { RefreshButton } from "./refresh-button";
import { BrokenHint, RepoBadges, RepoLinks } from "./repo-summary";
import { useGenerationPolling } from "./use-generation-polling";

function RepoRow({
  orgId,
  repo,
  onStarted,
}: {
  orgId: string;
  repo: WorkspaceRepo;
  onStarted: () => void;
}) {
  return (
    <li className="flex flex-col gap-3 rounded-lg border p-4 sm:flex-row sm:items-start sm:justify-between">
      <div className="flex min-w-0 flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Link
            href={repoPagePath(repo.fullName)}
            className="font-medium break-all underline-offset-4 hover:underline"
          >
            {repo.fullName}
          </Link>
          <RepoBadges repo={repo} />
        </div>
        <BrokenHint repo={repo} />
        <GenerationState status={repo.generation} publishedAt={repo.wiki?.publishedAt ?? null} />
        <RepoLinks orgId={orgId} repo={repo} />
      </div>
      <RefreshButton
        orgId={orgId}
        repoId={repo.repoId}
        fullName={repo.fullName}
        onStarted={onStarted}
      />
    </li>
  );
}

/** Beside the add form once the Workspace holds repositories: the first-run panel in a line. */
function AddHint({ installUrl, canInstall }: { installUrl: string | null; canInstall: boolean }) {
  return (
    <p className="text-sm text-muted-foreground">
      Public repositories are generated on Clavis&apos;s key. Private ones need the GitHub App on
      the account that owns them. {PRIVATE_REPOS_PAYER} {PRIVATE_CODE_ON_CLAVIS_KEY}{" "}
      {!canInstall ? (
        "An admin of this Organization installs the App."
      ) : installUrl ? (
        <a href={installUrl} className="font-medium text-link underline underline-offset-4">
          Install the GitHub App
        </a>
      ) : null}
    </p>
  );
}

/**
 * The Workspace: while it is empty, the first-run panel with the add form inside; then the add
 * form with its hint, and every repository with its Generation status, polled every 3 s while
 * a Generation runs and re-read on window focus. The page reads the list on the server and
 * hands it here as SWR's fallback, so it shows before any request. When the first repository
 * replaces the panel, focus that the panel took with it goes to the list's add form.
 * `suggested` fills in the add form (`?add=`) until a repository is added: then neither form
 * offers it again, and `?add=` leaves the address, so a reload does not fill it in either.
 */
export function Workspace({
  orgId,
  initial,
  installUrl,
  canInstall,
  llm,
  suggested = "",
}: {
  orgId: string;
  initial: WorkspaceRepoList;
  installUrl: string | null;
  /** Whether the reader may install the GitHub App: an admin's. */
  canInstall: boolean;
  llm: LlmSetup;
  suggested?: string;
}) {
  const router = useRouter();
  const { data, error, generationStarted } = useGenerationPolling(
    workspaceApiPath(orgId),
    workspaceRepoList,
    initial,
  );
  const [suggestion, setSuggestion] = useState(suggested);
  function added() {
    generationStarted();
    if (suggestion === "") return;
    setSuggestion("");
    router.replace(workspacePath(), { scroll: false });
  }
  const empty = data.repos.length === 0;
  // The list layout's add form field.
  const field = useRef<HTMLInputElement>(null);
  const wasEmpty = useRef(empty);
  useEffect(() => {
    // The panel and its add form unmount when the first repository arrives: focus inside them
    // falls to the body. The list layout's add form, the same field, takes it back.
    const active = document.activeElement;
    if (wasEmpty.current && !empty && (active === null || active === document.body)) {
      field.current?.focus();
    }
    wasEmpty.current = empty;
  }, [empty]);

  const failure =
    error instanceof Error ? (
      <p role="alert" className="text-sm text-destructive">
        Could not update the list: {error.message}
      </p>
    ) : null;

  if (empty) {
    return (
      <div className="flex flex-col gap-4">
        {failure}
        <FirstRun installUrl={installUrl} canInstall={canInstall} llm={llm}>
          <AddRepoForm orgId={orgId} onAdded={added} suggested={suggestion} />
        </FirstRun>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-8">
      <section aria-labelledby="add-repository" className="flex flex-col gap-3">
        <h2 id="add-repository" className="text-lg font-semibold">
          Add a repository
        </h2>
        <AddRepoForm orgId={orgId} onAdded={added} inputRef={field} suggested={suggestion} />
        <AddHint installUrl={installUrl} canInstall={canInstall} />
      </section>

      <section aria-labelledby="repositories" className="flex flex-col gap-3">
        <h2 id="repositories" className="text-lg font-semibold">
          Repositories
        </h2>
        {failure}
        <ul className="flex flex-col gap-3">
          {data.repos.map((repo) => (
            <RepoRow key={repo.repoId} orgId={orgId} repo={repo} onStarted={generationStarted} />
          ))}
        </ul>
      </section>
    </div>
  );
}
