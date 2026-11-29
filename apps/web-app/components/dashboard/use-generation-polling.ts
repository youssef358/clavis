"use client";

import type { GenerationStatus, WorkspaceRepoList } from "@clavis/shared";
import { useCallback, useEffect, useState } from "react";
import useSWR from "swr";
import type { z } from "zod";
import { clientGet } from "@/lib/api/client";
import { pollInterval, START_GRACE_MS } from "@/lib/workspace";

/**
 * Whether a Generation this page started may still be on its way (START_GRACE_MS after the
 * API accepted it), and the function that says one just was. While it is, the page polls
 * although no run shows yet.
 */
function useAwaitingStart(): [awaiting: boolean, started: () => void] {
  const [until, setUntil] = useState(0);

  useEffect(() => {
    if (until === 0) return;
    const timer = setTimeout(() => setUntil(0), Math.max(0, until - Date.now()));
    return () => clearTimeout(timer);
  }, [until]);

  const started = useCallback(() => setUntil(Date.now() + START_GRACE_MS), []);
  return [until !== 0, started];
}

/**
 * The Workspace list or one repository's Generation status, read through SWR from the copy the
 * page read on the server (`initial`, SWR's fallback, so it shows before any request): polled
 * every 3 s while a Generation runs or was just started (pollInterval), and re-read on window
 * focus. `generationStarted` is for an add or a Refresh the page started: it re-reads at once
 * and keeps polling until the run shows, for a while.
 */
export function useGenerationPolling<T extends WorkspaceRepoList | GenerationStatus>(
  path: string,
  schema: z.ZodType<T>,
  initial: T,
): { data: T; error: unknown; generationStarted: () => void } {
  const [awaitingStart, started] = useAwaitingStart();
  const swr = useSWR(path, (key: string) => clientGet(key, schema), {
    fallbackData: initial,
    // A function, so each poll decides from the newest data; written inline, so a change of
    // awaitingStart (a new function) restarts SWR's polling. Before the first fetch SWR's
    // cache is empty, and the server's copy stands in.
    refreshInterval: (latest) => pollInterval(latest ?? initial, awaitingStart),
    revalidateOnFocus: true,
  });
  const { data, mutate } = swr;
  // SWR types its error as any; the fetcher only ever throws ApiError.
  const error: unknown = swr.error;
  const generationStarted = useCallback(() => {
    started();
    void mutate();
  }, [started, mutate]);
  return { data, error, generationStarted };
}
