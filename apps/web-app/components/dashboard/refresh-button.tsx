"use client";

import { generationStarted } from "@clavis/shared";
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { clientSend } from "@/lib/api/client";
import { failureMessage } from "@/lib/api/errors";
import { cn } from "@/lib/utils";
import { refreshApiPath } from "@/lib/workspace";

/** Shown when something other than an API answer failed (a bug, never expected). */
const UNEXPECTED = "Could not start a refresh. Try again.";

/**
 * Starts a Refresh of one repository. Never disabled by a running Generation: the API joins a
 * run already going instead of starting a second, and a run that looks stuck must stay
 * refreshable. The API's own sentence is shown on failure (not in the Workspace, renamed or
 * replaced, too large, generation unavailable).
 */
export function RefreshButton({
  orgId,
  repoId,
  fullName,
  onStarted,
}: {
  orgId: string;
  repoId: string;
  fullName: string;
  onStarted: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function refresh() {
    setPending(true);
    setError(null);
    try {
      await clientSend("POST", refreshApiPath(orgId, repoId), undefined, generationStarted);
      onStarted();
    } catch (failure) {
      setError(failureMessage(failure, UNEXPECTED));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col items-start gap-1 sm:items-end">
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={pending}
        aria-label={`Refresh ${fullName}`}
        onClick={() => void refresh()}
      >
        <RefreshCw aria-hidden className={cn(pending && "animate-spin")} />
        Refresh
      </Button>
      {error ? (
        <p role="alert" className="max-w-xs text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
