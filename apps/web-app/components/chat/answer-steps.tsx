"use client";

import type { ChatRead } from "@clavis/shared";
import { CheckIcon, ChevronRightIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Marker, MarkerContent, MarkerIcon } from "@/components/ui/marker";
import { Spinner } from "@/components/ui/spinner";
import {
  STEPS_SHOWN,
  linesText,
  readsOf,
  readsSummary,
  stepText,
  type ChatSteps,
} from "@/lib/chat-steps";
import { cn } from "@/lib/utils";

/**
 * A read in words, done ("Read src/router.ts, lines 1–80", "Read the wiki page Overview") or
 * under way ("Reading src/table.ts…"), a file's path set as code.
 */
function ReadWords({ read, done }: { read: ChatRead; done: boolean }) {
  const verb = done ? "Read" : "Reading";
  if (read.kind === "wiki") {
    return (
      <>
        {verb} the wiki page {read.title}
        {done ? "" : "…"}
      </>
    );
  }
  return (
    <>
      {verb} <code className="font-mono break-all">{read.path}</code>
      {done ? `, ${linesText(read)}` : "…"}
    </>
  );
}

/** A finished read: a check, then the read in words. */
function DoneRow({ read }: { read: ChatRead }) {
  return (
    <Marker asChild>
      <li>
        <MarkerIcon>
          <CheckIcon className="text-success" />
        </MarkerIcon>
        <MarkerContent>
          <ReadWords read={read} done />
        </MarkerContent>
      </li>
    </Marker>
  );
}

/**
 * Before the answer's first words: the reads done, each with a check, then the step under way
 * with the spinner. Past STEPS_SHOWN rows, the oldest fold into "and n more". A screen reader
 * hears each step from the chat's status region, so the list stays out of the log's
 * announcements.
 */
function StepList({ steps }: { steps: ChatSteps }) {
  // The step under way takes the last row.
  const hidden = Math.max(0, steps.done.length - (STEPS_SHOWN - 1));
  const { now } = steps;
  return (
    <ol aria-hidden="true" className="flex flex-col gap-1.5">
      {hidden > 0 ? (
        <Marker asChild>
          <li>
            <MarkerContent className="pl-6">and {hidden} more</MarkerContent>
          </li>
        </Marker>
      ) : null}
      {steps.done.slice(hidden).map((read, index) => (
        <DoneRow key={hidden + index} read={read} />
      ))}
      <Marker asChild>
        <li className="text-foreground">
          <MarkerIcon>
            <Spinner />
          </MarkerIcon>
          <MarkerContent>
            {now.kind === "reading" ? (
              <ReadWords read={now.read} done={false} />
            ) : (
              stepText(steps, false)
            )}
          </MarkerContent>
        </li>
      </Marker>
    </ol>
  );
}

/**
 * Once the answer writes: what it read in one line ("Read 2 files and 1 wiki page"), closed,
 * which opens the list of reads again. Nothing when it read nothing.
 */
function ReadsFold({ reads }: { reads: ChatRead[] }) {
  const [open, setOpen] = useState(false);
  const summary = readsSummary(reads);
  if (summary === null) return null;
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="text-sm">
      <CollapsibleTrigger asChild>
        <Button type="button" variant="ghost" size="sm" className="-ml-2 text-muted-foreground">
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "transition-transform duration-(--duration-fast) ease-(--ease-standard) motion-reduce:transition-none",
              open && "rotate-90",
            )}
          />
          {summary}
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-1">
        <ol className="flex flex-col gap-1.5">
          {reads.map((read, index) => (
            <DoneRow key={index} read={read} />
          ))}
        </ol>
      </CollapsibleContent>
    </Collapsible>
  );
}

/**
 * What an answer is doing, in the answer's own place while it comes: never after the messages,
 * since the scroller keeps a new question in view by watching the messages alone. Before its
 * first words, a list that grows; once it writes (`writing`), that list folded into one line.
 * The words carry the meaning; the spinner is decoration.
 */
export function AnswerSteps({ steps, writing }: { steps: ChatSteps; writing: boolean }) {
  return writing ? <ReadsFold reads={readsOf(steps)} /> : <StepList steps={steps} />;
}
