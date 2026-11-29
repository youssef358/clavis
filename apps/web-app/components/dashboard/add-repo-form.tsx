"use client";

import { repoAdded, type RepoAdded } from "@clavis/shared";
import { type FormEvent, type Ref, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { clientSend } from "@/lib/api/client";
import { failureMessage } from "@/lib/api/errors";
import { REPO_REF_MAX_LENGTH, workspaceApiPath } from "@/lib/workspace";

const UNEXPECTED = "Could not add the repository. Try again.";

function addedNotice(added: RepoAdded): string {
  // generation is null when the API could not reach Temporal: the repository is in the
  // Workspace all the same, and a Refresh starts its Generation later.
  return added.generation
    ? `${added.fullName} is in the Workspace. Its wiki is being generated.`
    : `${added.fullName} is in the Workspace, but its wiki could not be started. Use Refresh in a few minutes.`;
}

/**
 * Adds a repository to the Workspace (`POST /api/orgs/:orgId/repos { ref }`), which also
 * starts its Generation. The reference is passed as typed: api-service parses it (owner/name,
 * a github.com URL, an SSH remote) and its refusal says what was wrong. `inputRef` reaches the
 * field, for a page that hands focus to it; `suggested` fills it in, for a reader sent here to
 * add a repository they looked for elsewhere.
 */
export function AddRepoForm({
  orgId,
  onAdded,
  inputRef,
  suggested = "",
}: {
  orgId: string;
  onAdded: (added: RepoAdded) => void;
  inputRef?: Ref<HTMLInputElement>;
  suggested?: string;
}) {
  const [ref, setRef] = useState(suggested);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = ref.trim();
    setNotice(null);
    if (!trimmed) {
      setError("Enter a repository: owner/name or its GitHub URL.");
      return;
    }
    setPending(true);
    setError(null);
    try {
      const added = await clientSend("POST", workspaceApiPath(orgId), { ref: trimmed }, repoAdded);
      setRef("");
      setNotice(addedNotice(added));
      onAdded(added);
    } catch (failure) {
      setError(failureMessage(failure, UNEXPECTED));
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="flex flex-col gap-2" noValidate onSubmit={(event) => void add(event)}>
      <Label htmlFor="repo-ref">Repository</Label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input
          ref={inputRef}
          id="repo-ref"
          name="ref"
          placeholder="owner/name"
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          maxLength={REPO_REF_MAX_LENGTH}
          value={ref}
          aria-describedby="repo-ref-help"
          onChange={(event) => setRef(event.target.value)}
        />
        <Button type="submit" disabled={pending}>
          Add repository
        </Button>
      </div>
      <p id="repo-ref-help" className="text-sm text-muted-foreground">
        owner/name, a github.com URL or an SSH remote.
      </p>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p role="status" className="text-sm">
          {notice}
        </p>
      ) : null}
    </form>
  );
}
