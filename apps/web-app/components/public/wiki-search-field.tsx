import { PUBLIC_WIKI_QUERY_MAX_LENGTH } from "@clavis/shared";
import { SearchIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { cn } from "@/lib/utils";

/**
 * The public listing's search box, on the listing and the landing: a search field named `q`,
 * labelled for screen readers by `label`, with a magnifier before it. It is a form control
 * only; the form around it decides what a search does.
 */
export function WikiSearchField({
  label,
  className,
  ...input
}: { label: string } & Omit<ComponentProps<"input">, "type" | "name">) {
  return (
    <InputGroup className={cn("h-11 bg-background", className)}>
      <InputGroupAddon>
        <SearchIcon aria-hidden />
      </InputGroupAddon>
      <InputGroupInput
        type="search"
        name="q"
        aria-label={label}
        autoComplete="off"
        spellCheck={false}
        maxLength={PUBLIC_WIKI_QUERY_MAX_LENGTH}
        className="text-base md:text-sm"
        {...input}
      />
    </InputGroup>
  );
}
