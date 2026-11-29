import Link from "next/link";
import { ClavisMark } from "@/components/brand/logo";
import { PRIVACY_PATH, TERMS_PATH } from "@/lib/legal";

const LEGAL_LINKS = [
  { href: PRIVACY_PATH, label: "Privacy" },
  { href: TERMS_PATH, label: "Terms" },
] as const;

/**
 * The foot of the pages the site frames: what the name means, what every wiki page promises,
 * and the privacy policy and the terms.
 */
export function SiteFooter() {
  return (
    <footer className="border-t">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-3 px-4 py-8 text-sm text-muted-foreground md:px-6 lg:flex-row lg:items-center lg:justify-between lg:gap-6">
        <p className="flex items-center gap-2">
          <ClavisMark className="h-5 text-primary" />
          <span>
            <i lang="la">Clavis</i>: Latin for the key that unlocks a difficult text.
          </span>
        </p>
        <p>Every topic page cites the code it was written from.</p>
        <nav aria-label="Legal">
          <ul className="flex gap-4">
            {LEGAL_LINKS.map(({ href, label }) => (
              <li key={href}>
                <Link
                  href={href}
                  className="underline-offset-4 hover:text-foreground hover:underline"
                >
                  {label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
      </div>
    </footer>
  );
}
