"use client";

import { generationStatus, type GenerationStatus } from "@clavis/shared";
import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { generationApiPath } from "@/lib/workspace";
import { GenerationState } from "./generation-state";
import { RefreshButton } from "./refresh-button";
import { useGenerationPolling } from "./use-generation-polling";

/**
 * One repository's Generation status with its Refresh button, polled every 3 s while a run is
 * going. When a run finishes the page around it is re-rendered on the server, since what it
 * serves (the wiki and its pages) may have changed with it.
 */
export function RepoStatus({
  orgId,
  repoId,
  fullName,
  initial,
  publishedAt,
}: {
  orgId: string;
  repoId: string;
  fullName: string;
  initial: GenerationStatus;
  /** When the served wiki was published, null for none: said when no run wrote it. */
  publishedAt: string | null;
}) {
  const router = useRouter();
  const { data, error, generationStarted } = useGenerationPolling(
    generationApiPath(orgId, repoId),
    generationStatus,
    initial,
  );

  const finished = data.lastFinished?.runId ?? null;
  const seen = useRef(finished);
  useEffect(() => {
    if (seen.current === finished) return;
    seen.current = finished;
    router.refresh();
  }, [finished, router]);

  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="flex flex-col gap-2">
        <GenerationState status={data} publishedAt={publishedAt} />
        {error instanceof Error ? (
          <p role="alert" className="text-sm text-destructive">
            Could not update the status: {error.message}
          </p>
        ) : null}
      </div>
      <RefreshButton
        orgId={orgId}
        repoId={repoId}
        fullName={fullName}
        onStarted={generationStarted}
      />
    </div>
  );
}
