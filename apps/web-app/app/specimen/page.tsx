import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ChatAnswerMetadata, Citation } from "@clavis/shared";
import { ChevronDownIcon, InfoIcon, MessageSquareIcon, PlusIcon } from "lucide-react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { ClavisLockup, ClavisMark, ClavisWordmark } from "@/components/brand/logo";
import { AnswerSources } from "@/components/chat/answer-sources";
import { AnswerSteps } from "@/components/chat/answer-steps";
import { ChatStopped } from "@/components/chat/chat-status";
import { PageTrail } from "@/components/dashboard/page-trail";
import { ThemeToggle } from "@/components/theme/theme-toggle";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupText,
  InputGroupTextarea,
} from "@/components/ui/input-group";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { Label } from "@/components/ui/label";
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
import { Separator } from "@/components/ui/separator";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { CitationsBox, PageSources } from "@/components/wiki/citations";
import { WikiMarkdown } from "@/components/wiki/markdown";
import { OnThisPage } from "@/components/wiki/on-this-page";
import { WikiScope } from "@/components/wiki/wiki-scope";
import { composite, contrastRatio, toHex, toRgb } from "@/lib/brand/color";
import {
  THEME_MODES,
  pairContrast,
  pairsIn,
  parseTokenBlocks,
  resolveColor,
  type ThemeMode,
  type TokenBlock,
} from "@/lib/brand/tokens";
import type { ChatSteps } from "@/lib/chat-steps";
import type { TrailEntry } from "@/lib/trail";
import { cn } from "@/lib/utils";
import { wikiHeadings } from "@/lib/wiki/headings";
import type { WikiBase } from "@/lib/wiki/paths";

export const metadata: Metadata = {
  title: "Specimen · Clavis",
  robots: { index: false, follow: false },
};

/** Every colour token, with its role. */
const COLOURS: [token: string, role: string][] = [
  ["background", "The page"],
  ["foreground", "Ink: text"],
  ["card", "A raised surface: cards, sidebars"],
  ["popover", "Menus, sheets and tooltips' surface"],
  ["muted", "Quiet surfaces: code, table heads, the current item"],
  ["muted-foreground", "Secondary text"],
  ["accent", "The hover and highlight wash"],
  ["primary", "Oxblood: the one call to action, the current page's mark"],
  ["primary-foreground", "Text on oxblood"],
  ["secondary", "Teal wash: secondary buttons and badges"],
  ["secondary-foreground", "Text on the teal wash"],
  ["link", "Deep teal: links in prose"],
  ["destructive", "Errors and destructive actions, never the accent"],
  ["success", "A finished Generation"],
  ["border", "Hairlines between things"],
  ["input", "The edge of a form field (3:1)"],
  ["ring", "The focus ring (3:1)"],
  ["overlay", "The backdrop behind a sheet"],
  ["chart-1", "Chart colour 1"],
  ["chart-2", "Chart colour 2"],
  ["chart-3", "Chart colour 3"],
  ["chart-4", "Chart colour 4"],
  ["chart-5", "Chart colour 5"],
  ["code-keyword", "Code: keywords"],
  ["code-string", "Code: strings"],
  ["code-comment", "Code: comments"],
  ["code-number", "Code: numbers and literals"],
  ["code-title", "Code: the names of functions and classes"],
];

/**
 * A sample page in the wiki's own renderer, with each element it styles, from its title down.
 * The title is a second `h1` on the specimen, the sample page's own.
 */
const PROSE = `# Request routing

Each request is matched against the route table before any handler runs. The first route whose
pattern matches wins; see [the overview](./overview) and [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110).

## Matching

### The route table

1. The router reads the method and the path.
2. It walks the table in order.

- \`route(path)\` returns a \`Match\` or \`null\`.
- A trailing slash is ignored.

> Routes registered later never shadow earlier ones.

| Method | Path | Handler |
| --- | --- | --- |
| GET | /users/:id | \`showUser\` |

\`\`\`ts
// The first route whose pattern matches wins.
export function route(path: string): Match | null {
  if (path === "/healthz") return HEALTH;
  return table.find((entry) => entry.pattern.test(path)) ?? notFound(404);
}
\`\`\`

\`\`\`mermaid
flowchart LR
  Request --> Router --> Handler
  Router --> NotFound[Not found]
\`\`\`
`;

/** Where the samples' links lead: the public wiki of acme/widgets. */
const SAMPLE_BASE: WikiBase = { kind: "public", owner: "acme", repo: "widgets" };
const SAMPLE_SHA = "3f786850e387550fdab836ed7e6dc881de23001b";
const SAMPLE_SLUGS = new Set(["overview", "request-routing"]);

/** The sample page's Citations: three ranges in two files. */
const PAGE_CITATIONS: Citation[] = [
  { path: "src/router.ts", startLine: 12, endLine: 40 },
  { path: "src/router.ts", startLine: 55, endLine: 80 },
  { path: "src/table.ts", startLine: 1, endLine: 9 },
];

/** The trail above an Organization's wiki page. */
const TRAIL: TrailEntry[] = [
  { label: "Workspace", href: "/specimen" },
  { label: "acme/widgets", href: "/specimen" },
  { label: "Wiki", href: "/specimen" },
  { label: "Request routing" },
];

/** A chat answer with a heading of its own, which the chat variant sets below the page's. */
const ANSWER = `# In short

The router walks its table in order, and the first route that matches wins.
[Request routing](./request-routing) follows a request from start to end.`;

/**
 * What the agent read for that answer, one range of code and one wiki page, and what the answer
 * relied on: part of that range, and the page.
 */
const ANSWER_METADATA: ChatAnswerMetadata = {
  outcome: "answered",
  mode: "source",
  citations: [{ path: "src/router.ts", startLine: 12, endLine: 40 }],
  wikiPages: [{ slug: "request-routing", title: "Request routing" }],
  notice: null,
  wikiOnly: null,
  reliedOn: {
    citations: [{ path: "src/router.ts", startLine: 20, endLine: 31 }],
    wikiPages: [{ slug: "request-routing", title: "Request routing" }],
  },
};

/** A sample of what each code colour marks, as the highlighter colours it. */
const CODE_COLOURS: [token: string, sample: string][] = [
  ["code-keyword", "export function"],
  ["code-string", '"/healthz"'],
  ["code-comment", "// the first route that matches wins"],
  ["code-number", "404"],
  ["code-title", "route"],
];

/** A named region: its heading's id is a single slug, which `aria-labelledby` needs. */
function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = `specimen-${title.toLowerCase().replace(/[^a-z]+/g, "-")}`;
  return (
    <section aria-labelledby={id} className="flex flex-col gap-4 border-t pt-8">
      <h2 id={id} className="text-2xl font-semibold">
        {title}
      </h2>
      {children}
    </section>
  );
}

/**
 * A token's hex as it reads on the page: a translucent token is composited over the background,
 * and its alpha is named.
 */
function describeColour(block: TokenBlock, token: string): string {
  const color = resolveColor(block, token);
  if (color.alpha === 1) return toHex(toRgb(color));
  const onPage = composite(toRgb(color), color.alpha, toRgb(resolveColor(block, "background")));
  return `${toHex(onPage)} at ${Math.round(color.alpha * 100)}% alpha`;
}

/** One mode's tokens, drawn inside that mode whatever the page shows. */
function Swatches({ mode, block }: { mode: ThemeMode; block: TokenBlock }) {
  return (
    <div className={cn(mode, "rounded-lg border bg-background p-4 text-foreground")}>
      <h3 className="mb-3 text-lg font-semibold capitalize">{mode}</h3>
      <ul className="grid gap-2 sm:grid-cols-2">
        {COLOURS.map(([token, role]) => (
          <li key={token} className="flex items-center gap-3">
            <span
              aria-hidden
              className="size-10 shrink-0 rounded-md border"
              style={{ backgroundColor: `var(--${token})` }}
            />
            <span className="flex min-w-0 flex-col text-sm">
              <code className="font-mono">--{token}</code>
              <span className="text-muted-foreground">{role}</span>
              <span className="font-mono text-xs text-muted-foreground">
                {describeColour(block, token)}
              </span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * One mode's code colours, each sample set in its colour on a code block's surface, with its
 * hex and its contrast against that surface (test/brand-contrast.test.ts holds them to 4.5:1).
 */
function CodeColours({ mode, block }: { mode: ThemeMode; block: TokenBlock }) {
  const surface = toRgb(resolveColor(block, "muted"));
  return (
    <div className={cn(mode, "rounded-lg border bg-background p-4 text-foreground")}>
      <h3 className="mb-3 text-lg font-semibold capitalize">{mode}: code</h3>
      <ul className="flex flex-col gap-1.5 rounded-md bg-muted p-4 font-mono text-sm">
        {CODE_COLOURS.map(([token, sample]) => (
          <li key={token} className="flex flex-wrap items-baseline justify-between gap-x-4">
            <span style={{ color: `var(--${token})` }}>{sample}</span>
            <span className="text-xs text-muted-foreground">
              {`--${token} ${describeColour(block, token)} · `}
              {`${contrastRatio(toRgb(resolveColor(block, token)), surface).toFixed(2)}:1`}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The contrast of every pair lib/brand/tokens.ts lists, as the unit test measures it. A `use`
 * is unique within a mode but a few are drawn differently in each, so a row is one `use` and
 * reads each mode's own pair.
 */
function ContrastTable({ blocks }: { blocks: Record<ThemeMode, TokenBlock> }) {
  const rows: string[] = [];
  for (const mode of THEME_MODES) {
    for (const pair of pairsIn(mode)) if (!rows.includes(pair.use)) rows.push(pair.use);
  }
  const ratio = (mode: ThemeMode, use: string) => {
    const pair = pairsIn(mode).find((candidate) => candidate.use === use);
    return pair ? `${pairContrast(blocks[mode], pair).toFixed(2)} (${pair.min})` : "not drawn";
  };
  return (
    <div className="overflow-x-auto" tabIndex={0} role="region" aria-label="Contrast of every pair">
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr className="bg-muted text-left">
            <th className="border px-3 py-2">Pair</th>
            <th className="border px-3 py-2">Light (needs)</th>
            <th className="border px-3 py-2">Dark (needs)</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((use) => (
            <tr key={use}>
              <th scope="row" className="border px-3 py-2 text-left font-normal">
                {use}
              </th>
              <td className="border px-3 py-2 font-mono">{ratio("light", use)}</td>
              <td className="border px-3 py-2 font-mono">{ratio("dark", use)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Components() {
  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-wrap items-center gap-2">
        {(["default", "secondary", "outline", "ghost", "destructive", "link"] as const).map(
          (variant) => (
            <Button key={variant} variant={variant}>
              {variant}
            </Button>
          ),
        )}
        <Button disabled>disabled</Button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {(["xs", "sm", "default", "lg"] as const).map((size) => (
          <Button key={size} size={size} variant="outline">
            size {size}
          </Button>
        ))}
        <Button size="icon" variant="outline" aria-label="Add">
          <PlusIcon />
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {(["default", "secondary", "outline", "destructive", "ghost", "link"] as const).map(
          (variant) => (
            <Badge key={variant} variant={variant}>
              {variant}
            </Badge>
          ),
        )}
      </div>
      <div className="grid max-w-xl gap-4">
        <div className="flex flex-col gap-2">
          <Label htmlFor="specimen-input">Repository</Label>
          <Input id="specimen-input" placeholder="owner/name" />
        </div>
        <div className="flex flex-col gap-2">
          <Label htmlFor="specimen-invalid">Slug</Label>
          <Input id="specimen-invalid" aria-invalid defaultValue="Not A Slug" />
        </div>
        <div className="flex flex-col gap-2">
          <Label htmlFor="specimen-textarea">Question</Label>
          <Textarea id="specimen-textarea" placeholder="Ask about this repository" />
        </div>
      </div>
      <div className="grid max-w-xl gap-3">
        <Alert>
          <InfoIcon aria-hidden />
          <AlertTitle>GitHub App installed</AlertTitle>
          <AlertDescription>You can now add the repositories you granted it.</AlertDescription>
        </Alert>
        <Alert variant="destructive">
          <InfoIcon aria-hidden />
          <AlertTitle>Installation not connected</AlertTitle>
          <AlertDescription>That installation belongs to another organization.</AlertDescription>
        </Alert>
      </div>
      <Card className="max-w-sm">
        <CardHeader>
          <CardTitle>LLM Configuration</CardTitle>
          <CardDescription>The model and key private repositories run on.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <Skeleton className="h-4 w-48" />
          <Separator />
          <Skeleton className="h-4 w-32" />
        </CardContent>
      </Card>
      <TooltipProvider>
        <div className="flex flex-wrap items-center gap-3">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline">
                Menu <ChevronDownIcon aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuLabel>Organizations</DropdownMenuLabel>
              <DropdownMenuItem>Acme</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive">Remove</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="outline">Tooltip</Button>
            </TooltipTrigger>
            <TooltipContent>Copied to the clipboard</TooltipContent>
          </Tooltip>
          <Sheet>
            <SheetTrigger asChild>
              <Button variant="outline">Sheet</Button>
            </SheetTrigger>
            <SheetContent>
              <SheetHeader>
                <SheetTitle>Menu</SheetTitle>
                <SheetDescription>A sheet slides in from the side.</SheetDescription>
              </SheetHeader>
            </SheetContent>
          </Sheet>
          <ThemeToggle />
        </div>
      </TooltipProvider>
      <Collapsible className="max-w-xl rounded-lg border p-3">
        <CollapsibleTrigger asChild>
          <Button variant="ghost">Details (2)</Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="px-3 pt-2 text-sm">
          Folded content, closed until opened.
        </CollapsibleContent>
      </Collapsible>
      <PageTrail entries={TRAIL} />
      <div className="flex flex-wrap items-center gap-6 text-sm text-muted-foreground">
        <span className="inline-flex items-center gap-2">
          <Spinner />
          Loading the chat…
        </span>
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <Kbd>Enter</Kbd> sends ·
          <KbdGroup>
            <Kbd>Shift</Kbd>
            <span>+</span>
            <Kbd>Enter</Kbd>
          </KbdGroup>
          adds a line
        </span>
      </div>
      <div className="flex max-w-xs flex-col gap-1.5 text-sm">
        <p>Writing pages: 4 of 8 done.</p>
        <Progress value={50} aria-label="Pages written" />
      </div>
      <Empty className="max-w-md border">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <MessageSquareIcon aria-hidden />
          </EmptyMedia>
          <EmptyTitle>No chats yet</EmptyTitle>
          <EmptyDescription>
            Ask a question about this repository: its answer cites the code it read.
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button variant="outline">New chat</Button>
        </EmptyContent>
      </Empty>
    </div>
  );
}

/** An answer's steps while the agent reads: two reads done, a third under way. */
const SAMPLE_STEPS: ChatSteps = {
  done: [
    { kind: "wiki", slug: "request-routing", title: "Request routing" },
    { kind: "file", path: "src/router.ts", startLine: 1, endLine: 80 },
  ],
  now: { kind: "reading", read: { kind: "file", path: "src/table.ts", startLine: 1, endLine: 40 } },
  mode: "source",
};

/**
 * The chat's pieces as the session pane puts them together: a question in a bubble and an
 * answer in the renderer's chat variant with its Sources, what it relied on open and everything
 * read folded, in the scroller; then what an answer on its way shows in its place, the steps
 * while the agent reads and the line they fold into once it writes, and a stopped answer's
 * line; a separator; and the composer's input group. Static: nothing here asks or streams.
 */
function ChatSample() {
  return (
    <div className="flex max-w-2xl flex-col gap-4">
      <div className="h-80 overflow-hidden rounded-lg border">
        <MessageScrollerProvider>
          <MessageScroller>
            <MessageScrollerViewport>
              <MessageScrollerContent className="p-4">
                <MessageScrollerItem messageId="question" scrollAnchor>
                  <Message align="end">
                    <MessageContent>
                      <Bubble variant="muted" align="end">
                        <BubbleContent>How does a request find its handler?</BubbleContent>
                      </Bubble>
                    </MessageContent>
                  </Message>
                </MessageScrollerItem>
                <MessageScrollerItem messageId="answer">
                  <Message>
                    <MessageContent>
                      <WikiMarkdown
                        markdown={ANSWER}
                        base={SAMPLE_BASE}
                        slugs={SAMPLE_SLUGS}
                        variant="chat"
                      />
                      <AnswerSources
                        metadata={ANSWER_METADATA}
                        base={SAMPLE_BASE}
                        slugs={SAMPLE_SLUGS}
                        fullName="acme/widgets"
                        commitSha={SAMPLE_SHA}
                      />
                    </MessageContent>
                  </Message>
                </MessageScrollerItem>
              </MessageScrollerContent>
            </MessageScrollerViewport>
            <MessageScrollerButton />
          </MessageScroller>
        </MessageScrollerProvider>
      </div>
      <div className="flex flex-col gap-3">
        <AnswerSteps steps={SAMPLE_STEPS} writing={false} />
        <AnswerSteps steps={SAMPLE_STEPS} writing />
        <ChatStopped />
      </div>
      <Marker variant="separator">
        <MarkerContent>Wiki of commit {SAMPLE_SHA.slice(0, 7)}</MarkerContent>
      </Marker>
      <InputGroup>
        <InputGroupTextarea
          aria-label="Your question"
          placeholder="Ask about acme/widgets"
          rows={3}
        />
        <InputGroupAddon align="block-end">
          <InputGroupText>
            <Kbd>Enter</Kbd> sends · <Kbd>Shift</Kbd>+<Kbd>Enter</Kbd> adds a line
          </InputGroupText>
          <InputGroupButton variant="default" size="sm" className="ml-auto">
            Send
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
    </div>
  );
}

/**
 * Every token and component of the design system, for review in `next dev`. Not a page of the
 * product: a production build answers it not found, because `next build` inlines NODE_ENV and
 * prerenders this route as a 404. It renders its own `main` (it has no frame); its `h1` is the
 * specimen's title, and the sample wiki page brings a second.
 */
export default function SpecimenPage() {
  if (process.env.NODE_ENV === "production") notFound();
  const blocks = parseTokenBlocks(readFileSync(join(process.cwd(), "app", "globals.css"), "utf8"));

  return (
    <main id="main" className="mx-auto flex w-full max-w-6xl flex-col gap-10 px-4 py-10 md:px-6">
      <header className="flex flex-wrap items-center gap-4">
        <ClavisLockup className="h-9" />
        <div className="flex flex-col">
          <h1 className="text-4xl">Specimen</h1>
          <p className="text-sm text-muted-foreground">
            Development only: a production build answers this page not found. docs/brand.md explains
            each choice.
          </p>
        </div>
        <div className="ml-auto">
          <ThemeToggle />
        </div>
      </header>

      <Section title="Logo">
        <div className="grid gap-4 md:grid-cols-2">
          {THEME_MODES.map((mode) => (
            <div
              key={mode}
              className={cn(
                mode,
                "flex flex-wrap items-end gap-6 rounded-lg border bg-background p-6 text-foreground",
              )}
            >
              <h3 className="w-full text-lg font-semibold capitalize">{mode}</h3>
              <ClavisLockup className="h-10" />
              <ClavisLockup mono className="h-10 text-primary" />
              <ClavisLockup mono className="h-10" />
              <span className="inline-flex rounded-lg bg-primary p-3 text-primary-foreground">
                <ClavisLockup mono className="h-8" />
              </span>
              <ClavisMark label="Clavis" className="h-10 text-primary" />
              <ClavisMark
                label="Clavis, the small cut at 32 px"
                small
                className="h-8 text-primary"
              />
              <ClavisMark
                label="Clavis, the small cut at 16 px"
                small
                className="h-4 text-primary"
              />
              <ClavisWordmark className="h-6" />
            </div>
          ))}
        </div>
      </Section>

      <Section title="Colour">
        <div className="grid gap-4 lg:grid-cols-2">
          {THEME_MODES.map((mode) => (
            <Swatches key={mode} mode={mode} block={blocks[mode]} />
          ))}
        </div>
        <div className="grid gap-4 lg:grid-cols-2">
          {THEME_MODES.map((mode) => (
            <CodeColours key={mode} mode={mode} block={blocks[mode]} />
          ))}
        </div>
        <ContrastTable blocks={blocks} />
      </Section>

      <Section title="Type">
        <div className="flex flex-col gap-3">
          <p className="font-display text-display">Display, Instrument Serif</p>
          <p className="font-display text-[2.5rem] leading-tight tracking-[-0.01em]">
            Title, Instrument Serif
          </p>
          <p className="text-2xl font-semibold">Heading two, Geist</p>
          <p className="text-xl font-semibold">Heading three, Geist</p>
          <p className="text-base">Body, Geist: every page cites the code it was written from.</p>
          <p className="text-sm text-muted-foreground">Small, Geist: published 8 Nov 2026.</p>
          <p className="font-mono text-sm">Mono, Geist Mono: src/router.ts:12-40</p>
        </div>
      </Section>

      <Section title="Spacing, radii, shadows and motion">
        <div className="flex flex-wrap items-end gap-3">
          {[1, 2, 3, 4, 6, 8, 12, 16].map((step) => (
            <div key={step} className="flex flex-col items-center gap-1 text-xs">
              <span
                className="block bg-primary"
                style={{ width: `${step * 4}px`, height: "16px" }}
              />
              {step * 4}px
            </div>
          ))}
        </div>
        <div className="flex flex-wrap gap-4">
          {(["rounded-sm", "rounded-md", "rounded-lg", "rounded-xl"] as const).map((radius) => (
            <div key={radius} className={cn("size-20 border bg-card p-2 text-xs", radius)}>
              {radius}
            </div>
          ))}
          {(["shadow-xs", "shadow-sm", "shadow-md", "shadow-lg"] as const).map((shadow) => (
            <div key={shadow} className={cn("size-20 rounded-md bg-card p-2 text-xs", shadow)}>
              {shadow}
            </div>
          ))}
        </div>
        <div className="flex flex-wrap gap-4">
          {(["--duration-fast", "--duration-base", "--duration-slow"] as const).map((duration) => (
            <Button
              key={duration}
              variant="outline"
              className="ease-standard hover:translate-x-2"
              style={{ transitionDuration: `var(${duration})` }}
            >
              Hover: {duration}
            </Button>
          ))}
        </div>
      </Section>

      <Section title="Components">
        <Components />
      </Section>

      <Section title="Chat">
        <ChatSample />
      </Section>

      <Section title="A wiki page">
        <WikiScope scope="public" commitSha={SAMPLE_SHA} publishedAt="2026-11-08T10:15:00.000Z" />
        <div className="grid gap-8 xl:grid-cols-[minmax(0,1fr)_12rem]">
          <div className="max-w-measure">
            <WikiMarkdown
              markdown={PROSE}
              base={SAMPLE_BASE}
              slugs={new Set(["overview"])}
              afterTitle={
                <CitationsBox
                  citations={PAGE_CITATIONS}
                  fullName="acme/widgets"
                  commitSha={SAMPLE_SHA}
                />
              }
            />
            <PageSources
              citations={PAGE_CITATIONS}
              fullName="acme/widgets"
              commitSha={SAMPLE_SHA}
            />
          </div>
          <OnThisPage headings={wikiHeadings(PROSE)} />
        </div>
      </Section>
    </main>
  );
}
