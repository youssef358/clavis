import Link from "next/link";
import type { ReactNode } from "react";
import { RUNNING_NOTE } from "@/lib/generation-summary";
import {
  ADMIN_SAVES_KEY,
  NO_LLM_CONFIG_SAVED,
  PRIVATE_CODE_ON_CLAVIS_KEY,
  PRIVATE_REPOS_PAYER,
  type LlmSetup,
} from "@/lib/llm-config";
import { settingsPath } from "@/lib/workspace";

/** Teal, as everything that can be followed. */
const LINK = "font-medium text-link underline underline-offset-4";

/**
 * Whether the Organization has an LLM Configuration, and who pays while it has none; when that
 * could not be known, only who pays.
 */
function LlmState({ llm }: { llm: LlmSetup }) {
  if (llm.state === "unavailable") {
    return <p className="text-muted-foreground">{PRIVATE_REPOS_PAYER}</p>;
  }
  if (llm.state === "saved") {
    return (
      <p className="text-muted-foreground">
        Saved, with the model <code className="font-mono">{llm.model}</code>.
      </p>
    );
  }
  return (
    <p className="text-muted-foreground">
      {NO_LLM_CONFIG_SAVED} {ADMIN_SAVES_KEY.before}
      <Link href={settingsPath()} className={LINK}>
        {ADMIN_SAVES_KEY.settings}
      </Link>
      {ADMIN_SAVES_KEY.after}
    </p>
  );
}

/**
 * An empty Workspace's one panel: what Clavis does, then what a public and a private
 * repository each need, and the add form (`children`). A public repository needs nothing: it
 * is generated on Clavis's own key. A private one needs the GitHub App on the account that
 * owns it, which an admin installs (`canInstall`: the link, when the server has a GitHub App).
 * Its LLM Configuration is optional (without one, Clavis's key pays, within its daily
 * limits); the page read whether one is saved. No hooks: it renders inside the Workspace's
 * Client Component.
 */
export function FirstRun({
  installUrl,
  canInstall,
  llm,
  children,
}: {
  installUrl: string | null;
  canInstall: boolean;
  llm: LlmSetup;
  children: ReactNode;
}) {
  return (
    <section
      aria-labelledby="first-run"
      className="flex flex-col gap-6 rounded-xl border border-dashed p-6"
    >
      <div className="flex flex-col gap-2">
        <h2 id="first-run" className="text-xl font-semibold">
          Add your first repository
        </h2>
        <p className="max-w-prose text-muted-foreground">
          Clavis reads a GitHub repository and writes its wiki: an overview, its architecture and a
          page for each topic, citing the code it was written from. {RUNNING_NOTE}
        </p>
      </div>
      <div className="grid gap-6 md:grid-cols-2">
        <div className="flex flex-col gap-2">
          <h3 className="font-semibold">A public repository</h3>
          <p className="text-sm text-muted-foreground">
            Add it below. Clavis generates its wiki on its own key: there is nothing to set up.
          </p>
        </div>
        <div className="flex flex-col gap-2">
          <h3 className="font-semibold">A private repository</h3>
          <ul className="flex list-disc flex-col gap-3 pl-5 text-sm">
            <li>
              <p>The Clavis GitHub App, installed on the account that owns the repository.</p>
              {!canInstall ? (
                <p className="text-muted-foreground">An admin of this Organization installs it.</p>
              ) : installUrl ? (
                <a href={installUrl} className={LINK}>
                  Install the GitHub App
                </a>
              ) : null}
            </li>
            <li>
              <p>
                Optional: an LLM Configuration, this Organization&apos;s own OpenRouter key.{" "}
                {PRIVATE_CODE_ON_CLAVIS_KEY}
              </p>
              <LlmState llm={llm} />
            </li>
          </ul>
        </div>
      </div>
      {children}
    </section>
  );
}
