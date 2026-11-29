import Link from "next/link";
import { PRIVACY_PATH, TERMS_PATH } from "@/lib/legal";
import { cn } from "@/lib/utils";

const LINK = "underline underline-offset-4 hover:text-foreground";

/** The sentence beside a button that signs in: what signing in agrees to, linked. */
export function SignInAgreement({ className }: { className?: string }) {
  return (
    <p className={cn("text-sm text-muted-foreground", className)}>
      By signing in you agree to the{" "}
      <Link href={TERMS_PATH} className={LINK}>
        Terms
      </Link>{" "}
      and the{" "}
      <Link href={PRIVACY_PATH} className={LINK}>
        Privacy policy
      </Link>
      .
    </p>
  );
}
