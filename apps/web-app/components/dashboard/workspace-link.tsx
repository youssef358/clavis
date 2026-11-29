import Link from "next/link";
import { Button } from "@/components/ui/button";
import { workspacePath } from "@/lib/workspace";

/**
 * The way back from a page the member's Organization does not have, to its Workspace: the
 * session names the Organization, so the address is the same for every member.
 */
export function WorkspaceLink() {
  return (
    <Button asChild variant="outline">
      <Link href={workspacePath()}>Back to the Workspace</Link>
    </Button>
  );
}
