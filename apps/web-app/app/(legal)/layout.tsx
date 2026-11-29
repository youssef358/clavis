import type { ReactNode } from "react";
import { PublicFrame } from "@/components/site/public-frame";

/**
 * The privacy policy and the terms: anyone reads them, a member under their Organization's
 * header and anyone else under the site's, with "Sign in".
 */
export default function LegalLayout({ children }: { children: ReactNode }) {
  return <PublicFrame>{children}</PublicFrame>;
}
