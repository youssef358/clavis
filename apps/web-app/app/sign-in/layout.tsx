import { SiteShell } from "@/components/site/site-shell";

/** The sign-in page in the site's frame, without a "Sign in" link to itself. */
export default function SignInLayout({ children }: LayoutProps<"/sign-in">) {
  return <SiteShell signInHref={null}>{children}</SiteShell>;
}
