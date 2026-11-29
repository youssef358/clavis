import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Badge } from "@/components/ui/badge";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "@/components/ui/input-group";
import { Kbd } from "@/components/ui/kbd";
import { Marker, MarkerContent } from "@/components/ui/marker";
import { Message, MessageContent } from "@/components/ui/message";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import { Progress } from "@/components/ui/progress";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

// The focus ring is the exact --ring class, never a translucent one (ring-ring/50 and the like).
function expectBrandRing(control: HTMLElement) {
  expect(control.classList.contains("focus-visible:ring-ring")).toBe(true);
  expect(control.className).not.toMatch(/ring-ring\//);
}

// The components added from shadcn/ui's radix-nova registry, as this design system draws them.
describe("the added shadcn/ui components", () => {
  it("Sheet: a named dialog with a close button, dismissed by Escape", async () => {
    render(
      <Sheet>
        <SheetTrigger asChild>
          <Button>Open</Button>
        </SheetTrigger>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>Menu</SheetTitle>
            <SheetDescription>The sections.</SheetDescription>
          </SheetHeader>
        </SheetContent>
      </Sheet>,
    );
    const trigger = screen.getByRole("button", { name: "Open" });
    fireEvent.click(trigger);
    const sheet = await screen.findByRole("dialog", { name: "Menu" });
    expect(screen.getByRole("button", { name: "Close" })).toBeDefined();
    await waitFor(() => expect(sheet.contains(document.activeElement)).toBe(true));
    fireEvent.keyDown(sheet, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("Collapsible: the trigger says whether its content is shown", () => {
    render(
      <Collapsible>
        <CollapsibleTrigger>Sources</CollapsibleTrigger>
        <CollapsibleContent>src/router.ts:12-40</CollapsibleContent>
      </Collapsible>,
    );
    const trigger = screen.getByRole("button", { name: "Sources" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("src/router.ts:12-40")).toBeNull();
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("src/router.ts:12-40")).toBeDefined();
  });

  it("Tooltip: shown on keyboard focus, named for its trigger", async () => {
    render(
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button>Copy</Button>
          </TooltipTrigger>
          <TooltipContent>Copy the link</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );
    const trigger = screen.getByRole("button", { name: "Copy" });
    fireEvent.focus(trigger);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toBe("Copy the link");
    const describedBy = trigger.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy ?? "")?.textContent).toBe("Copy the link");
  });

  it("Textarea and Button: the brand's focus ring, two pixels in --ring, offset", () => {
    render(
      <>
        <Textarea aria-label="Question" />
        <Button>Send</Button>
      </>,
    );
    for (const control of [screen.getByRole("textbox"), screen.getByRole("button")]) {
      expectBrandRing(control);
      expect(control.classList.contains("focus-visible:ring-2")).toBe(true);
      expect(control.classList.contains("focus-visible:ring-offset-2")).toBe(true);
    }
  });

  it("one focus ring: destructive and invalid controls keep --ring and add no ring of their own", () => {
    render(
      <>
        <Button variant="destructive">Delete</Button>
        <Input aria-label="Name" aria-invalid="true" />
        <Textarea aria-label="Question" aria-invalid="true" />
      </>,
    );
    const controls = [
      screen.getByRole("button", { name: "Delete" }),
      screen.getByRole("textbox", { name: "Name" }),
      screen.getByRole("textbox", { name: "Question" }),
    ];
    for (const control of controls) {
      expectBrandRing(control);
      expect(control.className).not.toContain("ring-destructive");
      expect(control.className).not.toContain("aria-invalid:ring");
    }
    for (const field of controls.slice(1)) {
      expect(field.className).toContain("aria-invalid:border-destructive");
      expect(field.className).not.toMatch(/aria-invalid:border-destructive\//);
    }
  });
});

describe("the components the screens are built from", () => {
  it("Breadcrumb: a named trail whose last entry is the current page, not a link", () => {
    render(
      <Breadcrumb>
        <BreadcrumbList>
          <BreadcrumbItem>
            <BreadcrumbLink href="/workspace">Workspace</BreadcrumbLink>
          </BreadcrumbItem>
          <BreadcrumbSeparator />
          <BreadcrumbItem>
            <BreadcrumbPage>acme/widgets</BreadcrumbPage>
          </BreadcrumbItem>
        </BreadcrumbList>
      </Breadcrumb>,
    );
    const trail = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(
      within(trail)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Workspace"]);
    const current = within(trail).getByText("acme/widgets");
    expect(current.getAttribute("aria-current")).toBe("page");
    expect(current.getAttribute("role")).toBeNull();
    expect(current.getAttribute("aria-disabled")).toBeNull();
  });

  it("Spinner: decorative, so a status is announced once, by its words", () => {
    const { container } = render(
      <p role="status">
        <Spinner /> Writing the answer…
      </p>,
    );
    const wheel = container.querySelector("[data-slot=spinner]");
    expect(wheel?.getAttribute("aria-hidden")).toBe("true");
    expect(wheel?.getAttribute("role")).toBeNull();
    expect(wheel?.getAttribute("aria-label")).toBeNull();
    expect(screen.getAllByRole("status")).toHaveLength(1);
  });

  it("Progress: a named bar with its value and maximum, a teal fill in proportion", () => {
    render(<Progress value={3} max={8} aria-label="Pages written" />);
    const bar = screen.getByRole("progressbar", { name: "Pages written" });
    expect(bar.getAttribute("aria-valuenow")).toBe("3");
    expect(bar.getAttribute("aria-valuemax")).toBe("8");
    expect(bar.classList.contains("bg-secondary")).toBe(true);
    const fill = bar.querySelector<HTMLElement>("[data-slot=progress-indicator]");
    expect(fill?.classList.contains("bg-secondary-foreground")).toBe(true);
    expect(fill?.style.transform).toBe("translateX(-62.5%)");
  });

  it("InputGroup: the group draws the brand's ring for its textarea, which draws none", () => {
    render(
      <InputGroup>
        <InputGroupTextarea aria-label="Your question" />
        <InputGroupAddon align="block-end">
          <InputGroupButton>Send</InputGroupButton>
        </InputGroupAddon>
      </InputGroup>,
    );
    const field = screen.getByRole("textbox", { name: "Your question" });
    expect(field.getAttribute("data-slot")).toBe("input-group-control");
    expect(field.classList.contains("focus-visible:ring-0")).toBe(true);
    expect(field.classList.contains("focus-visible:ring-2")).toBe(false);
    const group = field.closest<HTMLElement>("[data-slot=input-group]");
    const classes = group?.className ?? "";
    expect(classes).toContain("has-[[data-slot=input-group-control]:focus-visible]:ring-2");
    expect(classes).toContain("has-[[data-slot=input-group-control]:focus-visible]:ring-ring");
    expect(classes).toContain("has-[[data-slot][aria-invalid=true]]:border-destructive");
    expect(classes).not.toMatch(/ring-ring\/|ring-3|ring-destructive/);
    // A click on the addon's own space, not on its button, puts the caret in the field.
    const addon = group?.querySelector("[data-slot=input-group-addon]");
    expect(addon).not.toBeNull();
    fireEvent.click(addon as HTMLElement);
    expect(document.activeElement).toBe(field);
  });

  it("Bubble: a question at the end of its message; interactive content takes the ring", () => {
    render(
      <Message align="end">
        <MessageContent>
          <Bubble variant="muted" align="end">
            <BubbleContent>What is this project for?</BubbleContent>
          </Bubble>
          <Bubble variant="outline">
            <BubbleContent asChild>
              <button type="button">Ask again</button>
            </BubbleContent>
          </Bubble>
        </MessageContent>
      </Message>,
    );
    const question = screen.getByText("What is this project for?");
    expect(question.closest("[data-slot=message]")?.getAttribute("data-align")).toBe("end");
    expect(question.closest("[data-slot=bubble]")?.getAttribute("data-variant")).toBe("muted");
    const button = screen.getByRole("button", { name: "Ask again" });
    expect(button.className).toContain("[button,a]:focus-visible:ring-2");
    expect(button.className).toContain("[button,a]:focus-visible:ring-ring");
    expect(button.className).not.toMatch(/ring-ring\/|ring-3/);
  });

  it("MessageScroller: a focusable region named Messages holding a log; its button waits inert", () => {
    render(
      <MessageScrollerProvider>
        <MessageScroller>
          <MessageScrollerViewport>
            <MessageScrollerContent>
              <MessageScrollerItem messageId="q1">What is this project for?</MessageScrollerItem>
            </MessageScrollerContent>
          </MessageScrollerViewport>
          <MessageScrollerButton />
        </MessageScroller>
      </MessageScrollerProvider>,
    );
    const viewport = screen.getByRole("region", { name: "Messages" });
    expect(viewport.tabIndex).toBe(0);
    expect(viewport.className).toContain("focus-visible:ring-ring");
    expect(viewport.className).toContain("focus-visible:ring-inset");
    expect(within(viewport).getByRole("log").textContent).toContain("What is this project for?");
    // Nothing lies below the last message, so the button is out of the way and out of reach.
    const toEnd = document.querySelector<HTMLElement>("[data-slot=message-scroller-button]");
    expect(toEnd?.textContent).toBe("Scroll to end");
    expect(toEnd?.getAttribute("data-active")).toBe("false");
    expect(toEnd?.hasAttribute("inert")).toBe(true);
    expect(toEnd?.tabIndex).toBe(-1);
  });

  it("Marker and Kbd: quiet status words and keys", () => {
    render(
      <Marker>
        <MarkerContent>
          <Kbd>Enter</Kbd> sends
        </MarkerContent>
      </Marker>,
    );
    const key = screen.getByText("Enter");
    expect(key.tagName).toBe("KBD");
    expect(key.closest("[data-slot=marker]")?.className).toContain("text-muted-foreground");
  });
});

describe("links and menus", () => {
  it("draw a link variant in teal, which is what can be followed, never in oxblood", () => {
    render(
      <>
        <Button variant="link">Read the wiki</Button>
        <Badge variant="link">Public</Badge>
      </>,
    );
    for (const element of [screen.getByRole("button"), screen.getByText("Public")]) {
      expect(element.classList.contains("text-link")).toBe(true);
      expect(element.classList.contains("text-primary")).toBe(false);
    }
  });

  it("ring a focused menu item inside its edge, beside its wash", async () => {
    render(
      <DropdownMenu open>
        <DropdownMenuContent>
          <DropdownMenuItem>Sign out</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    const item = await screen.findByRole("menuitem", { name: "Sign out" });
    for (const name of [
      "focus:bg-accent",
      "focus-visible:ring-2",
      "focus-visible:ring-ring",
      "focus-visible:ring-inset",
    ]) {
      expect(item.classList.contains(name)).toBe(true);
    }
  });
});
