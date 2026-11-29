import type { Metadata } from "next";
import Link from "next/link";
import { LegalContact, LegalPage, LegalSection } from "@/components/legal/legal-page";
import { LEGAL_OPERATOR, PRIVACY_PATH, SOURCE_REPOSITORY_URL } from "@/lib/legal";
import { PUBLIC_WIKIS_PATH } from "@/lib/public-wikis";

export const metadata: Metadata = {
  title: "Terms of use · Clavis",
  description: "Using the hosted Clavis during its trial: the limits, what you may add, and more.",
};

/** The repository's address as the page prints it: without its scheme. */
const SOURCE_REPOSITORY_LABEL = SOURCE_REPOSITORY_URL.replace(/^https:\/\//, "");

/**
 * The terms, for anyone, signed in or not. The daily limits are the hosted service's settings
 * (api-service's PLATFORM_PUBLIC_WIKIS_DAILY_CAP_USD and the GUARDRAIL_* variables), written out
 * here because the web-app does not read them; a change there changes this page and its date.
 */
export default function TermsPage() {
  return (
    <LegalPage
      title="Terms of use"
      note={
        <>
          These terms describe how Clavis works today and what using it means, in plain words. The{" "}
          <Link href={PRIVACY_PATH}>Privacy policy</Link> says what happens to your data.
        </>
      }
    >
      <LegalSection id="service" title="The service">
        <p>
          Clavis reads GitHub repositories, writes a wiki for each, with Citations to the lines of
          code each page was written from, and answers questions about them. Clavis is run by{" "}
          {LEGAL_OPERATOR}. The hosted service is a trial: it is offered as it is, it may change,
          and it may stop at any time.
        </p>
      </LegalSection>

      <LegalSection id="account" title="Your account">
        <p>
          You need a GitHub account to sign in. Signing in creates your Clavis account and its
          Organization. By signing in you agree to these terms and to the{" "}
          <Link href={PRIVACY_PATH}>Privacy policy</Link>. You answer for what is done with your
          account.
        </p>
      </LegalSection>

      <LegalSection id="content" title="What you may add">
        <ul>
          <li>
            Add only repositories you are allowed to share with Clavis and with the model provider
            that will read them.
          </li>
          <li>
            A private repository&apos;s code is sent to a language model to write its wiki and
            answer questions: to Amazon Bedrock on Clavis&apos;s key, unless your Organization saves
            its own OpenRouter key. The{" "}
            <Link href={`${PRIVACY_PATH}#processing`}>Privacy policy</Link> explains where it goes.
          </li>
          <li>
            Public wikis are public. The wiki of a public repository can be read by anyone, and is
            listed under <Link href={PUBLIC_WIKIS_PATH}>Public wikis</Link>.
          </li>
        </ul>
      </LegalSection>

      <LegalSection id="limits" title="Daily limits">
        <p>
          Clavis pays for the model on public repositories, and on the private repositories of an
          Organization that has not saved its own key. So it limits that use, each limit counted
          over the last 24 hours:
        </p>
        <ul>
          <li>
            new public wikis: $5 of model use a day for the whole service, and at most 3 per
            Organization a day;
          </li>
          <li>private wikis on Clavis&apos;s key: $5 of model use a day per Organization;</li>
          <li>
            questions on Clavis&apos;s key, about public or private repositories: $1 of model use a
            day per Organization.
          </li>
        </ul>
        <p>
          Whoever pays, an Organization&apos;s limit is 100 Generations and 200 questions a day. An
          Organization&apos;s own key is billed to it by OpenRouter. Work already running finishes;
          a limit only refuses new work, until the last 24 hours fall back under it. The limits
          never stop anyone reading a published wiki, and they may change during the trial: this
          page gives the current ones.
        </p>
      </LegalSection>

      <LegalSection id="acceptable-use" title="Acceptable use">
        <p>Do not use Clavis to:</p>
        <ul>
          <li>break the law, or someone else&apos;s rights, including their copyright;</li>
          <li>send code or questions you are not allowed to share;</li>
          <li>get past the limits, for example with several accounts;</li>
          <li>reach data that is not yours, or attack, overload or probe Clavis or GitHub.</li>
        </ul>
        <p>Access may be suspended, without notice, for anyone who does.</p>
      </LegalSection>

      <LegalSection id="generated" title="Generated wikis and answers">
        <p>
          A language model writes the wikis and the answers from the code. They can be wrong or
          incomplete: check the cited code before relying on them. Your code stays yours.
        </p>
      </LegalSection>

      <LegalSection id="open-source" title="Open source">
        <p>
          Clavis&apos;s code is open source under the MIT License, at{" "}
          <a href={SOURCE_REPOSITORY_URL}>{SOURCE_REPOSITORY_LABEL}</a>. You may run your own copy
          under that licence. The Clavis name and logo are not covered by it.
        </p>
      </LegalSection>

      <LegalSection id="warranty" title="No warranty">
        <p>
          The service is provided as it is and as available, without any warranty: no promise that
          it works, that it stays up, that it keeps your data, or that its wikis and answers are
          correct.
        </p>
      </LegalSection>

      <LegalSection id="liability" title="Liability">
        <p>
          As far as the law allows, {LEGAL_OPERATOR} is not liable for any loss or damage that comes
          from using Clavis or from not being able to use it, including lost data and decisions
          taken on a generated wiki or answer. Nothing here limits a liability that the law does not
          allow to be limited.
        </p>
      </LegalSection>

      <LegalSection id="ending" title="Ending">
        <p>
          You can stop using Clavis at any time, and ask for your data to be deleted, as the{" "}
          <Link href={`${PRIVACY_PATH}#deletion`}>Privacy policy</Link> explains. The trial, or your
          access, may end at any time.
        </p>
      </LegalSection>

      <LegalSection id="changes" title="Changes to these terms">
        <p>
          When these terms change, the new version is posted here with a new date. Using Clavis
          after that means accepting it.
        </p>
      </LegalSection>

      <LegalSection id="contact" title="Contact">
        <p>Questions about these terms go to the contact address:</p>
        <p>
          <LegalContact />
        </p>
      </LegalSection>
    </LegalPage>
  );
}
