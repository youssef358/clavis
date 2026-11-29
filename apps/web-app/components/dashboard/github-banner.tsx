import { CircleAlert, CircleCheck } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import type { GithubBannerText } from "@/lib/workspace";

/** What GitHub's redirect back to the Workspace reported (api-service's setup route). */
export function GithubBanner({ banner }: { banner: GithubBannerText }) {
  const refused = banner.outcome === "claimed";
  const Icon = refused ? CircleAlert : CircleCheck;
  return (
    <Alert variant={refused ? "destructive" : "default"}>
      <Icon aria-hidden />
      <AlertTitle>{banner.title}</AlertTitle>
      <AlertDescription>{banner.message}</AlertDescription>
    </Alert>
  );
}
