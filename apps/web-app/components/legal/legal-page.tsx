import type { ReactNode } from "react";
import { serverEnv } from "@/lib/env";
import { LEGAL_LAST_UPDATED } from "@/lib/legal";
import { formatUtcDay } from "@/lib/utc-time";

/**
 * A page of the privacy policy or the terms: its title, a note saying what the page is and when
 * it last changed, then its sections in the wiki's prose styles.
 */
export function LegalPage({
  title,
  note,
  children,
}: {
  title: string;
  /** What the page describes, said before anything else. */
  note: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-8 md:px-6 md:py-12">
      <h1 className="text-4xl md:text-5xl">{title}</h1>
      <div
        role="note"
        className="flex flex-col gap-1 rounded-lg border bg-card p-4 text-sm leading-6 text-card-foreground [&_a]:font-medium [&_a]:text-link [&_a]:underline [&_a]:decoration-link/40 [&_a]:underline-offset-4 [&_a]:hover:decoration-link"
      >
        <p>{note}</p>
        <p className="text-muted-foreground">Last updated {formatUtcDay(LEGAL_LAST_UPDATED)}</p>
      </div>
      <div className="wiki-prose">{children}</div>
    </div>
  );
}

/** One section of a legal page, named by its heading. */
export function LegalSection({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={id}>
      <h2 id={id}>{title}</h2>
      {children}
    </section>
  );
}

/**
 * The contact address (LEGAL_CONTACT_EMAIL, deploy configuration) as a mail link, or a sentence
 * saying none is published yet.
 */
export function LegalContact({ email = serverEnv.legalContactEmail }: { email?: string | null }) {
  if (email === null) return <>The contact address is not published yet.</>;
  return <a href={`mailto:${email}`}>{email}</a>;
}
