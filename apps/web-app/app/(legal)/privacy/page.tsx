import type { Metadata } from "next";
import Link from "next/link";
import { LegalContact, LegalPage, LegalSection } from "@/components/legal/legal-page";
import { LEGAL_OPERATOR, TERMS_PATH } from "@/lib/legal";
import { PUBLIC_WIKIS_PATH } from "@/lib/public-wikis";

export const metadata: Metadata = {
  title: "Privacy policy · Clavis",
  description: "What Clavis collects, where your code and questions go, and how to delete them.",
};

/**
 * The privacy policy, for anyone, signed in or not. Every statement here is what the code
 * does, or what the hosted deployment is set up to do; a change to either changes this page and
 * its date (lib/legal.ts).
 */
export default function PrivacyPage() {
  return (
    <LegalPage
      title="Privacy policy"
      note={
        <>
          This policy describes how Clavis works today and what it does with your data, in plain
          words. It is written from what Clavis&apos;s code does; when that changes, this page
          changes with it. The <Link href={TERMS_PATH}>Terms</Link> cover using the service.
        </>
      }
    >
      <LegalSection id="who-runs-clavis" title="Who runs Clavis">
        <p>
          Clavis is run by {LEGAL_OPERATOR}, who decides what happens to the data described here.
          The hosted service is a trial. Questions about this policy go to the contact address at
          the end of this page.
        </p>
      </LegalSection>

      <LegalSection id="sign-in" title="What Clavis collects when you sign in">
        <p>
          You sign in with your GitHub account; Clavis has no password. GitHub asks you to let
          Clavis read your profile and your email addresses, and Clavis then keeps:
        </p>
        <ul>
          <li>your GitHub account&apos;s numeric id and username;</li>
          <li>your name and the address of your avatar, as GitHub has them;</li>
          <li>
            your email address: the public one on your GitHub profile, or else your primary GitHub
            email address;
          </li>
          <li>
            the access token and refresh token GitHub issues for your sign-in, stored as GitHub
            sends them. Clavis uses them to read public data from GitHub for you, and to renew the
            token when it expires;
          </li>
          <li>
            for each sign-in session, the IP address and browser it came from, as your browser
            reports them.
          </li>
        </ul>
        <p>
          Your profile is copied from GitHub again each time you sign in. Clavis sends you no email.
        </p>
      </LegalSection>

      <LegalSection id="stored" title="What Clavis stores as you use it">
        <ul>
          <li>
            <strong>Your Organization:</strong> its name; its members, with their name, GitHub
            username, role and when they joined; and its invitations. An invitation holds the
            invited GitHub username and account id, can be accepted for 7 days, and is kept until it
            is accepted, declined or withdrawn.
          </li>
          <li>
            <strong>Repositories:</strong> each repository added to the Workspace and who added it;
            for a public repository, its description, main language and number of stars on GitHub;
            for private repositories, the GitHub App installation that opens them (its id and the
            GitHub account it is installed on).
          </li>
          <li>
            <strong>Wikis:</strong> the pages Clavis writes, their Citations (the lines of code each
            page cites), the plan of the wiki and the model&apos;s replies while planning it, and
            the <code>llms.txt</code> files.
          </li>
          <li>
            <strong>Generations:</strong> each time a wiki is generated or refreshed, who started
            it, when, and how it ended.
          </li>
          <li>
            <strong>Chats:</strong> your questions and Clavis&apos;s answers, with the Citations and
            wiki pages each answer used.
          </li>
          <li>
            <strong>Notifications:</strong> the notices that a wiki was published or could not be
            generated.
          </li>
          <li>
            <strong>Usage and its cost:</strong> how many tokens each wiki and answer used, on which
            model, and whose key paid, which Clavis prices to apply its daily limits.
          </li>
          <li>
            <strong>An Organization&apos;s own LLM key,</strong> if an admin saves one, encrypted
            (AES-256-GCM) with a key that is kept out of the database and its backups.
          </li>
        </ul>
      </LegalSection>

      <LegalSection id="code" title="Code on Clavis's server">
        <p>
          To write a wiki or answer a question, Clavis copies the repository, at one commit, onto
          its server, and reads it there. It never runs the code. A copy is deleted after 7 days
          without use, or sooner when the server needs the space, and is not backed up. The GitHub
          App that opens private repositories asks to read their code and metadata only.
        </p>
      </LegalSection>

      <LegalSection id="processing" title="Where your code and questions go">
        <p>
          A language model writes the wikis and the answers. Clavis sends it parts of the
          repository&apos;s code, the wiki&apos;s pages and your question. Which model provider
          receives them depends on whose key pays:
        </p>
        <ul>
          <li>
            <strong>Clavis&apos;s key, on Amazon Bedrock in Stockholm (eu-north-1).</strong> Every
            public repository runs on Clavis&apos;s key, and so do the private repositories of an
            Organization that has not saved its own key. Amazon states that Bedrock does not use
            prompts and answers to train models.{" "}
            <strong>
              The private code of an Organization that has not saved its own key is sent to Amazon
              Bedrock, under Clavis&apos;s AWS account.
            </strong>
          </li>
          <li>
            <strong>An Organization&apos;s own key, on OpenRouter.</strong> Once an admin saves an
            OpenRouter key, the Organization&apos;s private repositories run on it: their code and
            the questions about them go to OpenRouter, which passes them to the provider serving the
            model the admin chose, under the Organization&apos;s OpenRouter account and its terms.
            Public repositories stay on Clavis&apos;s key.
          </li>
          <li>
            <strong>GitHub,</strong> to sign you in and to read repositories: private ones through
            the GitHub App an Organization installs, public ones through Clavis&apos;s GitHub App,
            or through your sign-in&apos;s token when the App cannot read them.
          </li>
        </ul>
      </LegalSection>

      <LegalSection id="services" title="Other services Clavis uses">
        <ul>
          <li>
            <strong>Amazon Web Services</strong> hosts Clavis in Stockholm (eu-north-1): the server,
            the database, its backups and the logs.
          </li>
          <li>
            <strong>Tracing.</strong> Clavis does not trace its model calls today. If tracing is
            turned on, it sends LangWatch (hosted in the EU) only metadata about each model call:
            the model, token counts, timings and Clavis&apos;s own ids for the Generation or the
            chat. Never code, questions, answers, names or email addresses. This page will say so
            before it starts.
          </li>
        </ul>
        <p>
          Clavis runs no analytics and no advertising, loads no script from another site, and does
          not sell your data.
        </p>
      </LegalSection>

      <LegalSection id="who-reads" title="Who can read what">
        <ul>
          <li>
            A public repository&apos;s wiki is public: anyone can read it without signing in, and it
            is listed under <Link href={PUBLIC_WIKIS_PATH}>Public wikis</Link>.
          </li>
          <li>A private repository&apos;s wiki is read only by its Organization&apos;s members.</li>
          <li>
            A chat is yours alone until you share it with your Organization. Its members can then
            read it, but not ask in it, and you can stop sharing it. Chats are never public.
          </li>
          <li>Members of an Organization see each other&apos;s name, GitHub username and role.</li>
          <li>
            {LEGAL_OPERATOR} can read the database, to run the service and to fix what goes wrong.
          </li>
        </ul>
      </LegalSection>

      <LegalSection id="retention" title="How long data is kept">
        <ul>
          <li>The server&apos;s logs, which can include IP addresses: 14 days.</li>
          <li>Backups of the database: one each night, each kept 30 days.</li>
          <li>Copies of repositories: 7 days after their last use.</li>
          <li>Everything else: until it is deleted, as below.</li>
        </ul>
      </LegalSection>

      <LegalSection id="deletion" title="Deleting data">
        <ul>
          <li>
            <strong>Leaving an Organization</strong> deletes the chats you had there and never
            shared, your notifications there and the invitations you sent. Chats you shared stay,
            readable as a former member&apos;s. Repositories you added and the Generations you
            started are the Organization&apos;s and stay. You get a new, empty Organization of your
            own.
          </li>
          <li>
            <strong>Deleting an Organization,</strong> which its admins can do, deletes its
            Workspace, its private wikis, its chats, notifications and Generations, its LLM key, its
            GitHub App installations and its invitations. Each member gets a new, empty Organization
            of their own. Public wikis stay, since they serve everyone. Uninstall the GitHub App on
            GitHub to end its access there too.
          </li>
          <li>
            <strong>There is no button to delete your account yet.</strong> Write to the contact
            address from the email address of your GitHub account, and your account, its sessions
            and its GitHub tokens are deleted by hand, with your Organization if you are its only
            member. Copies in the backups go when those backups expire, within 30 days.
          </li>
          <li>
            You can also revoke Clavis&apos;s access in your GitHub settings at any time, which ends
            its tokens.
          </li>
        </ul>
      </LegalSection>

      <LegalSection id="rights" title="Your rights">
        <p>
          You can ask for a copy of your data, or for it to be corrected or deleted, at the contact
          address. Your profile comes from GitHub: change it there and sign in again. If you are in
          the European Union or the United Kingdom, you can also complain to your data protection
          authority.
        </p>
      </LegalSection>

      <LegalSection id="cookies" title="Cookies and storage in your browser">
        <p>Clavis sets two cookies, both needed to sign in, and no other:</p>
        <ul>
          <li>
            the session cookie, which keeps you signed in for 7 days and is renewed while you use
            Clavis;
          </li>
          <li>
            a state cookie while you sign in with GitHub, which protects the sign-in and expires
            after 5 minutes.
          </li>
        </ul>
        <p>
          Your browser also keeps, on your device only, whether you chose the light or dark theme
          (in its local storage), and a question you typed on a public wiki before signing in, until
          you are back (in its session storage). There are no analytics or advertising cookies, so
          there is no cookie banner. Clavis serves its fonts itself.
        </p>
      </LegalSection>

      <LegalSection id="changes" title="Changes to this policy">
        <p>
          When Clavis changes what it collects or where data goes, this page is updated and its date
          changes.
        </p>
      </LegalSection>

      <LegalSection id="contact" title="Contact">
        <p>
          To ask about this policy, for a copy of your data or for its deletion, write to the
          contact address:
        </p>
        <p>
          <LegalContact />
        </p>
      </LegalSection>
    </LegalPage>
  );
}
