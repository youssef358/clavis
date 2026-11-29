import { PublicFrame } from "@/components/site/public-frame";

/**
 * The listing and the public wikis: anyone reads them, a member under their Organization's
 * header and anyone else under the site's, with "Sign in".
 */
export default function PublicWikiLayout({ children }: LayoutProps<"/wiki">) {
  return <PublicFrame>{children}</PublicFrame>;
}
