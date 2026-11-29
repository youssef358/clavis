import { cn } from "cn";
import { Loader2Icon } from "lucide-react";

/**
 * A turning wheel beside the words that say what is happening. It is decoration: hidden from
 * assistive technology and with no role of its own, so a status is announced once, by its words.
 */
function Spinner({ className, ...props }: React.ComponentProps<"svg">) {
  return (
    <Loader2Icon
      data-slot="spinner"
      aria-hidden="true"
      className={cn("size-4 animate-spin", className)}
      {...props}
    />
  );
}

export { Spinner };
