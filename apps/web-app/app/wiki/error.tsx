"use client";

import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";

/**
 * The listing or a public wiki that could not be rendered, most often because api-service
 * failed, inside the public frame (app/wiki/layout.tsx), which draws the header and <main>.
 * The error's message is not shown.
 *
 * Its heading takes focus: a failed search replaces the listing, and the focus that was in the
 * search box would fall to nothing. "Try again" asks the server for the page again and renders
 * it in place of this one (Next's `retry`; `reset` alone would render the same failed page
 * again). Next keeps this page while the path stays the same, and a search changes only the
 * query string: when it changes (the header's "Public wikis", Back), Next has already rendered
 * the new address, and `reset` shows it.
 */
export default function PublicWikiError({
  reset,
  retry,
}: {
  error: unknown;
  reset: () => void;
  retry: () => void;
}) {
  const search = useSearchParams().toString();
  /** The query string of the address that failed. */
  const [failed] = useState(search);
  useEffect(() => {
    if (search !== failed) reset();
  }, [search, failed, reset]);

  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);

  return (
    <div className="mx-auto flex w-full max-w-md flex-col items-center gap-4 px-4 py-24 text-center">
      <h1 ref={heading} tabIndex={-1} className="text-4xl outline-hidden">
        Something went wrong
      </h1>
      <p className="text-muted-foreground">
        Clavis could not load this page. Try again in a moment.
      </p>
      <Button variant="outline" onClick={() => retry()}>
        Try again
      </Button>
    </div>
  );
}
