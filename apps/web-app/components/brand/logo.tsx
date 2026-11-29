import { inlineLogo, lockupSvg } from "@/lib/brand/logo";
import { cn } from "@/lib/utils";

/**
 * The brand's logo files, inline so they take a colour from the page: one colour per mark,
 * always (oxblood, ink or white). Server Components (they read public/brand/); a Client
 * Component receives them as children.
 */

/**
 * The mark alone, in the text colour (`text-primary` for oxblood). Decorative unless `label`
 * names it. `small` is the cut with a wider gap, for 16 to 32 px. Sized by its height (`h-*`).
 */
export function ClavisMark({
  className,
  label,
  small = false,
}: {
  className?: string;
  label?: string;
  small?: boolean;
}) {
  return (
    <span
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={cn("inline-flex h-6 shrink-0 [&>svg]:h-full [&>svg]:w-auto", className)}
      dangerouslySetInnerHTML={{ __html: inlineLogo(small ? "markSmall" : "mark") }}
    />
  );
}

/** The wordmark alone, named "Clavis", in the text colour. Sized by its height (`h-*`). */
export function ClavisWordmark({ className }: { className?: string }) {
  return (
    <span
      role="img"
      aria-label="Clavis"
      className={cn("inline-flex h-5 shrink-0 [&>svg]:h-full [&>svg]:w-auto", className)}
      dangerouslySetInnerHTML={{ __html: inlineLogo("wordmark") }}
    />
  );
}

/**
 * The lockup, named "Clavis": the mark in oxblood (the lighter oxblood in dark mode) and the
 * wordmark in the text colour, in the lockup's proportions (lockupSvg). `mono` draws both in
 * the text colour. Sized by its height (`h-*`), which is the mark's.
 */
export function ClavisLockup({ className, mono = false }: { className?: string; mono?: boolean }) {
  return (
    <span
      role="img"
      aria-label="Clavis"
      className={cn("inline-flex h-6 shrink-0 [&>svg]:h-full [&>svg]:w-auto", className)}
      dangerouslySetInnerHTML={{ __html: lockupSvg(mono ? "mono" : "brand") }}
    />
  );
}
