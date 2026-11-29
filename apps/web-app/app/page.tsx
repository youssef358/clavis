import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { SignInAgreement } from "@/components/auth/sign-in-agreement";
import { SignInButton } from "@/components/auth/sign-in-button";
import { LandingExamplePage } from "@/components/public/landing-example";
import { WikiSearchField } from "@/components/public/wiki-search-field";
import { WikiShelf } from "@/components/public/wiki-shelf";
import { SiteShell } from "@/components/site/site-shell";
import { loadLanding } from "@/lib/landing";
import { invitationsPagePath } from "@/lib/members";
import { getAccount } from "@/lib/organizations";
import { PUBLIC_WIKIS_PATH } from "@/lib/public-wikis";
import { getOptionalSession } from "@/lib/session";
import { suggestedRepository, withSuggestion, workspacePath } from "@/lib/workspace";

export const metadata: Metadata = {
  title: "Clavis: a wiki for every repository, cited line by line",
};

/** The three steps from a repository to its wiki, in the product's own words. */
const STEPS = [
  {
    title: "Add a repository",
    text: "Sign in with GitHub and add it to your Workspace.",
  },
  {
    title: "Clavis writes its wiki",
    text: "From the code at its latest commit; you are told when it is published.",
  },
  {
    title: "Read, follow, ask",
    text: "Follow each Citation to GitHub, and ask in a chat grounded in the code.",
  },
] as const;

/** A wiki page as the product shows one, for a landing with no public wiki to show yet. */
function ExamplePage() {
  return (
    <figure
      aria-labelledby="example-caption"
      className="flex flex-col gap-4 rounded-lg border bg-card p-6 text-card-foreground shadow-md"
    >
      <p className="font-display text-3xl">Request routing</p>
      <p className="leading-7">
        Each request is matched against the route table before any handler runs. The first route
        whose pattern matches wins, and its handler receives the parsed parameters.
      </p>
      <div className="border-t pt-4">
        <p className="mb-2 text-sm font-semibold text-muted-foreground">Sources</p>
        <ul className="flex flex-col gap-1 font-mono text-sm">
          <li>src/router.ts:12-40</li>
          <li>src/handlers/index.ts:1-25</li>
        </ul>
      </div>
      <figcaption id="example-caption" className="text-sm text-muted-foreground">
        An example page. Its Sources link to the cited lines on GitHub.
      </figcaption>
    </figure>
  );
}

/**
 * Where a signed-in user lands: their Organization's Workspace (api-service creates it at their
 * first sign-in), or, while invitations wait for their answer before any Organization is made
 * for them, the invitations. Two flags ride along to the Workspace: GitHub's "Redirect on
 * update" (`?github=updated`, from api-service's setup callback), which the Workspace reports,
 * and a repository to add (`?add=`, from the public listing), which fills in its add form.
 */
async function memberHome(searchParams: PageProps<"/">["searchParams"]): Promise<never> {
  const { organization } = await getAccount();
  const { github, add } = await searchParams;
  const suggested = suggestedRepository(add);
  if (!organization) redirect(invitationsPagePath(suggested));
  const workspace = workspacePath();
  redirect(
    withSuggestion(github === "updated" ? `${workspace}?github=updated` : workspace, suggested),
  );
}

/**
 * Home. A signed-in user goes to their Workspace; a signed-out visitor, or anyone while
 * api-service cannot answer, sees the landing: what Clavis does, a search of the public wikis,
 * a real wiki page (the newest public wiki's first topic page), a shelf of the newest public
 * wikis, how it works, and one way in. With no public wiki to show, the page is an
 * illustration and there is no shelf.
 */
export default async function HomePage({ searchParams }: PageProps<"/">) {
  if (await getOptionalSession()) return memberHome(searchParams);
  const landing = await loadLanding();

  return (
    <SiteShell>
      <section aria-labelledby="landing-title" className={landing ? undefined : "border-b"}>
        <div className="mx-auto grid w-full max-w-6xl items-center gap-12 px-4 py-14 md:grid-cols-[minmax(0,1fr)_minmax(0,28rem)] md:px-6 md:py-20">
          <div className="flex min-w-0 flex-col items-start gap-6">
            <h1 id="landing-title" className="text-5xl md:text-display">
              A wiki for every repository, cited line by line.
            </h1>
            <p className="max-w-measure text-lg leading-8 text-muted-foreground">
              Clavis reads a GitHub repository and writes its wiki: an overview, the architecture, a
              page per topic and diagrams. Every topic page cites the lines of code it was written
              from.
            </p>
            <form role="search" action={PUBLIC_WIKIS_PATH} className="w-full max-w-xl">
              <WikiSearchField label="Search the public wikis" placeholder="Find a public wiki" />
            </form>
            <div className="flex flex-col items-start gap-3">
              <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center">
                <SignInButton next="/" className="items-start" />
                <p className="text-sm text-muted-foreground">
                  to add your own repositories, public or private
                </p>
              </div>
              <SignInAgreement />
            </div>
          </div>
          {landing?.example ? <LandingExamplePage example={landing.example} /> : <ExamplePage />}
        </div>
      </section>

      {landing ? <WikiShelf shelf={landing.shelf} /> : null}

      <section aria-labelledby="how-it-works">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 py-12 md:px-6">
          <h2 id="how-it-works" className="text-2xl font-semibold">
            How it works
          </h2>
          <ol className="grid gap-6 md:grid-cols-3">
            {STEPS.map((step, index) => (
              <li key={step.title} className="flex gap-4">
                <span
                  aria-hidden
                  className="flex size-9 shrink-0 items-center justify-center rounded-full border border-input text-base font-semibold text-foreground"
                >
                  {index + 1}
                </span>
                <div className="flex flex-col gap-1">
                  <h3 className="text-lg font-semibold">{step.title}</h3>
                  <p className="leading-7 text-muted-foreground">{step.text}</p>
                </div>
              </li>
            ))}
          </ol>
          <p className="leading-7 text-muted-foreground">
            For coding agents, each wiki also publishes{" "}
            <code className="font-mono text-foreground">llms.txt</code> (at{" "}
            <code className="font-mono text-foreground">
              /wiki/&lt;owner&gt;/&lt;repo&gt;/llms.txt
            </code>
            ), <code className="font-mono text-foreground">llms-full.txt</code> and every page as
            markdown.
          </p>
        </div>
      </section>
    </SiteShell>
  );
}
