import { PublicFrame } from "@/components/site/public-frame";

/**
 * The invitations open to the signed-in account: under their Organization's header when they
 * have one, else under the site's (someone new, whose invitations wait for an answer before any
 * Organization is made for them). Each page checks the session itself.
 */
export default function InvitationsLayout({ children }: LayoutProps<"/invitations">) {
  return <PublicFrame>{children}</PublicFrame>;
}
