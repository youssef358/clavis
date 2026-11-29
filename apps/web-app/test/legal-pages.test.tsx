import { render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import PrivacyPage, { metadata as privacyMetadata } from "@/app/(legal)/privacy/page";
import TermsPage, { metadata as termsMetadata } from "@/app/(legal)/terms/page";
import { LegalContact } from "@/components/legal/legal-page";
import {
  LEGAL_LAST_UPDATED,
  LEGAL_OPERATOR,
  PRIVACY_PATH,
  SOURCE_REPOSITORY_URL,
  TERMS_PATH,
} from "@/lib/legal";

/** The level-2 headings of the page, in order. */
function sections(): string[] {
  return screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent ?? "");
}

/** The page's text with its whitespace collapsed, as a reader sees it. */
function text(): string {
  return (document.body.textContent ?? "").replace(/\s+/g, " ");
}

describe("the legal constants", () => {
  it("dates both pages with one ISO day", () => {
    expect(LEGAL_LAST_UPDATED).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(Number.isNaN(new Date(LEGAL_LAST_UPDATED).getTime())).toBe(false);
  });

  it("names the pages' paths and the source repository", () => {
    expect(PRIVACY_PATH).toBe("/privacy");
    expect(TERMS_PATH).toBe("/terms");
    expect(SOURCE_REPOSITORY_URL).toBe("https://github.com/youssef358/clavis");
  });
});

describe("LegalContact", () => {
  it("links the address when there is one", () => {
    render(<LegalContact email="privacy@example.com" />);
    const link = screen.getByRole("link", { name: "privacy@example.com" });
    expect(link.getAttribute("href")).toBe("mailto:privacy@example.com");
  });

  it("says no address is published yet, rather than invent one", () => {
    render(<LegalContact email={null} />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(document.body.textContent).toBe("The contact address is not published yet.");
  });
});

describe("/privacy", () => {
  it("is titled, dated, and says it describes how the service works", () => {
    expect(privacyMetadata.title).toBe("Privacy policy · Clavis");
    render(<PrivacyPage />);
    expect(screen.getByRole("heading", { level: 1, name: "Privacy policy" })).toBeDefined();
    const note = screen.getByRole("note");
    expect(note.textContent).toContain("describes how Clavis works today");
    expect(note.textContent).toContain("Last updated 29 Nov 2026");
  });

  it("covers what the policy must, in order", () => {
    render(<PrivacyPage />);
    expect(sections()).toEqual([
      "Who runs Clavis",
      "What Clavis collects when you sign in",
      "What Clavis stores as you use it",
      "Code on Clavis's server",
      "Where your code and questions go",
      "Other services Clavis uses",
      "Who can read what",
      "How long data is kept",
      "Deleting data",
      "Your rights",
      "Cookies and storage in your browser",
      "Changes to this policy",
      "Contact",
    ]);
  });

  it("lists what GitHub sign-in gives Clavis, tokens included", () => {
    render(<PrivacyPage />);
    const collected = text();
    for (const item of [
      "GitHub account's numeric id and username",
      "your name and the address of your avatar",
      "your email address",
      "access token and refresh token",
      "IP address and browser",
    ]) {
      expect(collected).toContain(item);
    }
  });

  it("says plainly that private code without an own key goes to Amazon Bedrock", () => {
    render(<PrivacyPage />);
    expect(text()).toContain(
      "The private code of an Organization that has not saved its own key is sent to Amazon Bedrock, under Clavis's AWS account.",
    );
    expect(text()).toContain("eu-north-1");
    expect(text()).toContain("OpenRouter");
  });

  it("states tracing as off, and as metadata only if it is turned on", () => {
    render(<PrivacyPage />);
    expect(text()).toContain("Clavis does not trace its model calls today.");
    expect(text()).toContain("If tracing is turned on");
    expect(text()).toContain("only metadata");
  });

  it("gives the retention periods and the rules for leaving and deleting", () => {
    render(<PrivacyPage />);
    const policy = text();
    expect(policy).toContain("14 days");
    expect(policy).toContain("30 days");
    expect(policy).toContain("Leaving an Organization");
    expect(policy).toContain("Deleting an Organization");
    expect(policy).toContain("There is no button to delete your account yet");
  });

  it("names the two sign-in cookies and nothing else", () => {
    render(<PrivacyPage />);
    const cookies = screen.getByRole("heading", { name: "Cookies and storage in your browser" });
    const section = cookies.closest("section");
    expect(section).not.toBeNull();
    const items = within(section as HTMLElement)
      .getAllByRole("listitem")
      .map((item) => item.textContent ?? "");
    expect(items.filter((item) => /cookie/i.test(item))).toHaveLength(2);
    expect(text()).toContain("no analytics");
  });

  it("names who runs Clavis and links the terms", () => {
    render(<PrivacyPage />);
    expect(text()).toContain(`Clavis is run by ${LEGAL_OPERATOR}`);
    const terms = screen.getAllByRole("link", { name: "Terms" });
    expect(terms.every((link) => link.getAttribute("href") === TERMS_PATH)).toBe(true);
  });
});

describe("the contact address, from LEGAL_CONTACT_EMAIL", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  /** The page `path` exports, imported again so it reads the environment as stubbed. */
  async function renderFresh(path: "privacy" | "terms"): Promise<HTMLElement> {
    vi.resetModules();
    const { default: Page } =
      path === "privacy"
        ? await import("@/app/(legal)/privacy/page")
        : await import("@/app/(legal)/terms/page");
    render(<Page />);
    const contact = screen.getByRole("heading", { name: "Contact" }).closest("section");
    expect(contact).not.toBeNull();
    return contact as HTMLElement;
  }

  it.each(["privacy", "terms"] as const)(
    "ends /%s with the address when it is set",
    async (path) => {
      vi.stubEnv("LEGAL_CONTACT_EMAIL", "privacy@clavis.example");
      const contact = await renderFresh(path);
      const link = within(contact).getByRole("link", { name: "privacy@clavis.example" });
      expect(link.getAttribute("href")).toBe("mailto:privacy@clavis.example");
    },
  );

  it.each(["privacy", "terms"] as const)(
    "says on /%s that none is published while it is unset",
    async (path) => {
      vi.stubEnv("LEGAL_CONTACT_EMAIL", "");
      const contact = await renderFresh(path);
      expect(within(contact).queryByRole("link")).toBeNull();
      expect(contact.textContent).toContain("The contact address is not published yet.");
    },
  );
});

describe("/terms", () => {
  it("is titled, dated, and says it describes how the service works", () => {
    expect(termsMetadata.title).toBe("Terms of use · Clavis");
    render(<TermsPage />);
    expect(screen.getByRole("heading", { level: 1, name: "Terms of use" })).toBeDefined();
    const note = screen.getByRole("note");
    expect(note.textContent).toContain("describe how Clavis works today");
    expect(note.textContent).toContain("Last updated 29 Nov 2026");
  });

  it("covers what the terms must, in order", () => {
    render(<TermsPage />);
    expect(sections()).toEqual([
      "The service",
      "Your account",
      "What you may add",
      "Daily limits",
      "Acceptable use",
      "Generated wikis and answers",
      "Open source",
      "No warranty",
      "Liability",
      "Ending",
      "Changes to these terms",
      "Contact",
    ]);
  });

  it("says the trial is offered as it is, and may stop", () => {
    render(<TermsPage />);
    expect(text()).toContain("The hosted service is a trial");
    expect(text()).toContain("as it is");
    expect(text()).toContain("may stop at any time");
  });

  it("writes out the daily limits", () => {
    render(<TermsPage />);
    const limits = screen.getByRole("heading", { name: "Daily limits" }).closest("section");
    const said = (limits?.textContent ?? "").replace(/\s+/g, " ");
    expect(said).toContain("$5 of model use a day for the whole service");
    expect(said).toContain("at most 3 per Organization a day");
    expect(said).toContain("$5 of model use a day per Organization");
    expect(said).toContain("$1 of model use a day per Organization");
    expect(said).toContain("100 Generations and 200 questions a day");
  });

  it("links the source under the MIT License, and the privacy policy", () => {
    render(<TermsPage />);
    expect(text()).toContain("open source under the MIT License, at github.com/youssef358/clavis");
    const source = screen.getByRole("link", { name: "github.com/youssef358/clavis" });
    expect(source.getAttribute("href")).toBe(SOURCE_REPOSITORY_URL);
    const privacy = screen.getAllByRole("link", { name: "Privacy policy" });
    expect(privacy.map((link) => link.getAttribute("href"))).toEqual([
      PRIVACY_PATH,
      PRIVACY_PATH,
      `${PRIVACY_PATH}#processing`,
      `${PRIVACY_PATH}#deletion`,
    ]);
    expect(text()).toContain(`Clavis is run by ${LEGAL_OPERATOR}`);
  });
});
