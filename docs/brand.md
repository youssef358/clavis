# The Clavis brand

_Clavis_ is Latin for the key that unlocks a difficult text. The product reads a codebase and
writes the reference it never had. The brand is modern software, calm and exact: near-white,
neutral surfaces, ink text, one oxblood accent, a deep teal for what can be followed, and a
display serif for a page's title only. The warmth lives in the oxblood alone.

Everything below is code: the tokens are in `apps/web-app/app/globals.css`, the logo in
`apps/web-app/public/brand/`, the components in `apps/web-app/components/ui/`. The specimen page,
`/specimen` in `pnpm dev:web` (a production build answers it not found), shows all of it in both
modes.

## The logo

**The mark** is a solid disc of four quarter-circle pieces with an even, cross-shaped gap. The
top-right quarter is turned round: its right angle sits at the outer top-right corner and its
curve faces the centre. It is a lock's tumbler: one piece turns, and the whole thing opens.
Clavis is that one turn that makes a codebase make sense. It is abstract on purpose.

**The wordmark** is "Clavis" set in Instrument Serif Regular (SIL Open Font License 1.1, Google
Fonts), converted to outlines.

The owner's files, in `apps/web-app/public/brand/`, rebuilt as exact geometry from the owner's
drawing:

| File                    | What                                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------------- |
| `clavis-mark.svg`       | The mark: `viewBox="0 0 100 100"`, radius 46, gap 4, sharp corners.                         |
| `clavis-mark-small.svg` | The small cut for the favicon only (16 and 32 px): radius 44, gap 8, over a pixel at 16 px. |
| `clavis-wordmark.svg`   | The wordmark: 100 units to the em, cap height 72, `viewBox="4 -74 193.7 74.9"`.             |

Each is one colour: the root says `fill="currentColor"` and every shape inherits it, so the page
decides the colour. They hold shapes only: no background, no text, no image, no gradient, no
`<style>`. `logoProblems` (`apps/web-app/lib/brand/logo.ts`) enforces the rules a replacement
file must pass, and a unit test runs it on the three files:

- one root `<svg>` with a `viewBox` of four numbers, square for both cuts of the mark;
- only shape elements (`g`, `path`, `circle`, `ellipse`, `rect`, `line`, `polyline`, `polygon`,
  `defs`, `clipPath`, `mask`, `title`, `desc`);
- every `fill` and `stroke` `currentColor` or `none`, in double or single quotes;
- no `style`, `class`, `color`, `href`, `xlink:href` or `on…` attribute, even one glued to the
  closing quote of the attribute before it;
- a `url()` only to an id inside the file (`url(#id)`).

The page inlines the files' markup, so these rules are what keeps it safe.

**The lockup** is the mark and the wordmark as one drawing (`ClavisLockup`). The mark is 1.1
times the wordmark's cap height, centred on the cap band, so it reaches a little above the cap
line and below the baseline; the gap is a quarter of the mark's height. In the wordmark's units
the lockup is `viewBox="0 -75.6 292.7 79.2"`, the mark at (0, −75.6) sized 79.2, the wordmark
starting at x = 99. In colour, the mark is oxblood (the lighter oxblood in dark mode) and
"Clavis" the text colour (ink, or near-white in dark mode). An all-one-colour lockup (oxblood,
ink or white) serves single-colour uses. The headers draw it 24 px high; below 768 px both
headers, the site's and the Organization's, show the mark alone.

**The icons**, derived from the files, never drawn again by hand:

- **The favicon** (`app/icon.tsx`): the small cut alone, as SVG, oxblood, and the lighter oxblood
  on a dark browser theme.
- **The Apple touch icon** (`app/apple-icon.tsx`): a 180 px tile, the mark in white, 108 px and
  centred, on an oxblood square with corners of radius 40.

There is no Open Graph image: its URL must be absolute, and the web-app does not know its public
origin.

**Rules.** One colour per mark, always: oxblood, ink or white. Keep clear space of a quarter of
the mark's height around the logo. The smallest sizes are 16 px for the mark (the small cut) and
72 px wide for the wordmark.

**Never:**

- rotate the mark: the turned quarter stays top right;
- redraw it as a pie chart or a target;
- put it inside a keyhole or a key;
- draw it in two tones, a gradient, an outline or with a shadow;
- stretch it, put it on a photograph, or recolour part of it.

## Colour

Each token has one role. Dark mode keeps the roles: near-black ink surfaces, near-white text, a
lighter oxblood.

| Token                  | Role                                                        | Light     | Dark      |
| ---------------------- | ----------------------------------------------------------- | --------- | --------- |
| `background`           | The page                                                    | `#ffffff` | `#0d0f15` |
| `foreground`           | Ink: text                                                   | `#1e2230` | `#f5f3f1` |
| `card`, `popover`      | Raised surfaces: cards, menus, sheets                       | `#fbfaf9` | `#15171d` |
| `muted`                | Quiet surfaces: code, table heads, the current item         | `#f5f3f2` | `#1e2026` |
| `muted-foreground`     | Secondary text                                              | `#5b5d65` | `#a2a4ab` |
| `accent`               | A focused menu item's wash (shadcn's name, not ours)        | `#f1f0ee` | `#24262d` |
| `primary`              | Oxblood: the mark, the one call to action, the current page | `#852416` | `#e39a86` |
| `primary-foreground`   | Text on oxblood                                             | `#ffffff` | `#0d0f15` |
| `secondary`            | Teal wash: secondary buttons and badges                     | `#e4f3f4` | `#143034` |
| `secondary-foreground` | Text on the teal wash                                       | `#19474c` | `#c2dedf` |
| `link`, `ring`         | Deep teal: links and the focus ring                         | `#2f5d62` | `#7abfc3` |
| `destructive`          | Errors and destructive actions                              | `#cb2526` | `#f66d67` |
| `success`              | A finished Generation                                       | `#2a7449` | `#66c189` |
| `border`               | Neutral hairlines between things                            | `#e6e5e3` | `#292b30` |
| `input`                | The edge of a form field                                    | `#8f8b88` | `#696b73` |

The tokens are written in OKLCH in `globals.css` (the hex above is their sRGB, and every value is
inside sRGB); `lib/brand/identity.ts` mirrors the few that must exist as hex (the icons, Mermaid's
theme), and a test fails if a mirror drifts. The `popover` is `#191b22` in dark mode, a step above
the card. Beside these: `overlay`, the ink veil behind a sheet; five `chart-*` colours (oxblood,
teal, ochre, slate and sage); the `sidebar-*` set, mapped onto the tokens above; and
`--shadow-color`.

**Code** has five colours of its own, for a code block's syntax (highlight.js through lowlight):
`code-keyword`, `code-string`, `code-comment`, `code-number` and `code-title` (function and
class names), each held to 4.5:1 on `muted`, the code block's surface, in both modes. Every
other token a grammar marks stays in the text colour, a substitution inside a string (`${…}`)
included. Only a fence that names its language is highlighted, and a Mermaid fence never is.

| Token          | What it colours                                         | Light     | Dark      |
| -------------- | ------------------------------------------------------- | --------- | --------- |
| `code-keyword` | Keywords, tags, section names                           | `#773b84` | `#d4a3df` |
| `code-string`  | Strings, regular expressions, additions                 | `#296a3b` | `#85cf95` |
| `code-comment` | Comments and meta lines: `muted-foreground`             | `#5b5d65` | `#a2a4ab` |
| `code-number`  | Numbers, literals, symbols                              | `#8a5619` | `#e7b876` |
| `code-title`   | Function and class names, types, attributes, properties | `#2d569a` | `#96b9f1` |

Rules:

- **Oxblood once per view,** besides the mark. It marks the one action that matters and where
  the reader is. Two oxblood buttons on a screen means one of them is secondary.
- **Teal is what can be followed:** links and the focus ring.
- **Errors are never oxblood.** `destructive` is a brighter red, and an error is always said in
  words, never by colour alone. A test keeps the two reds apart in both modes.
- **Every pairing the components draw meets WCAG 2.2 AA in both modes:** 4.5:1 for text, 3:1 for
  the edges that identify a control (a form field's `input` edge, an invalid field's
  `destructive` edge), the focus ring and the current page's oxblood rule. `CONTRAST_PAIRS`
  (`lib/brand/tokens.ts`) lists them and `test/brand-contrast.test.ts` measures them from
  `globals.css`, compositing each translucent layer (a token's own alpha included) over the
  surface under it. A new pairing is added there before it ships. `border` is decorative (it
  separates, it does not identify a control), so it is not held to 3:1; `input` is.
- **Diagrams too:** `test/mermaid-theme-contrast.test.ts` asks mermaid 12.1.0 for the colours it
  derives from the brand's and holds a diagram's text and lines to the same ratios. Gantt charts
  are left out: mermaid fixes some of their colours whatever the theme. A diagram cannot bring
  colours of its own: its `style`, `classDef` and `linkStyle` statements are dropped before it is
  drawn (mermaid would apply them over the theme, and a fill picked for a light page hides a label
  on a dark one), a sequence diagram's `rect` blocks take a faint neutral grey and its boxes no
  colour, and its `%%{init}%%` directive or front matter cannot change the theme. The source shown
  when a diagram cannot render keeps those statements.

## Type

| Face             | Use                                                                          | Token          |
| ---------------- | ---------------------------------------------------------------------------- | -------------- |
| Instrument Serif | A page's title only: the landing's title, a page's `h1`, a wiki page's title | `font-display` |
| Geist            | Every other heading (`h2` to `h4`), the UI and the body                      | `font-sans`    |
| Geist Mono       | Code, paths, commits, raw files                                              | `font-mono`    |

All three come from Google Fonts through `next/font/google`, downloaded at `next build` and
served from Clavis's own origin. Instrument Serif has one weight (400): every `h1` is set in it at
that weight with `font-synthesis: none`, so a browser never fakes a bold, even where an older page
still asks for one. Mermaid's labels use the system's sans, not Geist (`next/font` hashes the
family names).

| Step      | Face and size                  | Where                                                |
| --------- | ------------------------------ | ---------------------------------------------------- |
| Display   | Instrument Serif, 56 px / 1.02 | The landing's title only (48 px on a phone)          |
| Title     | Instrument Serif, 24 to 40 px  | A page's `h1`; a wiki page's title (40 px)           |
| Heading 2 | Geist semibold, 24 px          | Sections of a wiki page                              |
| Heading 3 | Geist semibold, 20 px          | Subsections                                          |
| Body      | Geist, 16 px / 1.75            | Wiki prose                                           |
| Small     | Geist, 14 px                   | Controls, secondary text, metadata                   |
| Mono      | Geist Mono, 14 px              | Code blocks; inline code at 0.875em of its paragraph |

A wiki article is set at a reading measure of at most 42 rem, about 75 characters. From 1,280 px,
where the layout keeps a 12 rem column on the right for "On this page", the article is 39 rem.

## Space, shape and motion

- **Space:** Tailwind's 4 px steps. Page gutters are 16 px on a phone and 24 px from 768 px; the
  content is at most 72 rem wide. On a 360 px phone no page scrolls sideways.
- **Radii:** small and crisp, from `--radius: 0.375rem` (6 px).
- **Shadows:** few and soft, tinted with ink (`shadow-xs` to `shadow-lg`, `--shadow-color`).
- **Motion:** `--duration-fast` 120 ms, `--duration-base` 200 ms, `--duration-slow` 320 ms, eased
  by `ease-standard` (`ease-exit` for leaving). A reader who prefers reduced motion gets no
  animation; transitions, which only fade colours here, are left alone, because shortening every
  element's transition makes mermaid 12.1 lay a diagram out several times too wide. Every
  component uses these tokens, tw-animate's entrances and exits included. The few that move
  something drop that movement for a reader who prefers reduced motion: the progress fill and
  the chevrons of an answer's Sources and of a wiki page's Citations box change at once, and the
  chat's "Scroll to end" button only fades.

## Components

The components are shadcn/ui's, style `radix-nova` on the unified `radix-ui` package (pinned at
1.8.1), copied into `components/ui/` and restyled to these tokens. Add one with the pinned CLI,
from `apps/web-app`:

    pnpm dlx shadcn@4.23.0 add <component>

Never `shadcn@latest`. Answer "no" when it offers to overwrite a component that is already here,
format the new file with Prettier, and restyle it:

- every control takes the brand's one focus ring, never a translucent one:
  `focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background`
  with `outline-hidden` (which keeps an outline in Windows' forced colours); anything a component
  does not style gets a 2 px `--ring` outline, offset 2 px, from the base layer;
- a destructive or invalid control keeps that ring: an invalid one shows only its
  `aria-invalid:border-destructive` edge, so drop every `aria-invalid:ring-*` and
  `ring-destructive` class the CLI brings (the class merge would let them replace the ring);
- a destructive button or linked badge marks hover with its border, not a darker wash, and the
  primary button's hover is `bg-primary/90`: both keep their text at 4.5:1;
- a component that uses a `data-*` state variant `globals.css` does not define yet needs that
  variant's block copied from shadcn 4.23.0's `tailwind.css`.

Every package the CLI adds is pinned exactly. Backing out is a revert: the code is ours, so a
component can be swapped for another library's one at a time. A tooltip needs a
`TooltipProvider` above it; none is mounted for the whole app.

`test/one-ring.test.ts` reads every file under `components/` and `lib/` and fails on a
translucent or missing ring (`ring-ring/`, `ring-3`, `ring-[3px]`, `aria-invalid:ring`,
`ring-destructive`, `outline-none`) and on a duration or easing that is not a motion token
(`duration-<digits>`, `ease-in`, `ease-out`, `ease-in-out`, `ease-linear`, `ease-[…]`), naming
the file and line.
Motion is written `duration-(--duration-fast|base|slow)` with `ease-standard`, or `ease-exit`
for leaving. The `link` variants of the button and the badge are teal, like every link.

**Citations** are drawn by one component wherever they show (`CitationGroups`,
`components/wiki/citations.tsx`): one row per file, its path in the mono type, then its ranges as
teal links, "12–40" (a single line: "7"), apart by middle dots a screen reader skips. Each link is
named with its file and holds the text a reader sees ("src/router.ts, lines 12–40"). From 640 px
the rows line up in two columns, the ranges keeping at least 8rem, so a path too long for its
column wraps; on a phone a file's ranges sit under its path. A range never breaks at its dash. A
row that is not a file, such as an answer's "Wiki" row, is labelled in muted text.

**Pages** share a page header: breadcrumbs ("Workspace › owner/repo › …", the last entry the
current page), one `h1` in Instrument Serif at 32 px, a muted description, badges beside the
title and actions to its right. A wiki page keeps its 40 px title and the chat's slim bar a 24
px one, under the same breadcrumbs (the public wiki has none: it has no Workspace). Oxblood
stays once per view: "Add repository" on the Workspace, Send in a chat (in a closed chat, "New
chat"; in someone else's shared chat, "Start your own chat"), "Invite" on an admin's
Settings › Members, Accept on an invitation's review; a wiki page's question box asks with the
teal secondary button, because a wiki page's oxblood is the current page's rule. The one view
with more than one is someone new's first sign-in: each invitation offered there has its own
oxblood Accept, since accepting any one of them is the page's action. A wiki page's Citations
are folded under its title in a box, "Written from n source files" with its number of ranges at
the right (a native `details`, closed), and listed again at its foot under "Sources"; a page
with none shows neither.

**The public address.** On a member's wiki page and repository page of a public wiki, under "The
public wiki: anyone can read it.", "Public address:" is followed by the address of the same page
on the public wiki (a wiki page's for that page, the repository page's for the wiki) as a teal
link in the mono type, wrapping anywhere, and "Copy", a small outline button with a copy icon,
named "Copy the public address". It copies the full URL and says "Copied", or "Clavis could not
copy the address. Copy it from the link.", beside it in muted small text, a polite status. An
Organization's own wiki shows no public address.

**Asking.** A wiki page, an Organization's or a public one, ends with a question box pinned to
the bottom of the article column, the text behind it fading out: the placeholder "Ask about
owner/repo", a chip naming the page with "This page goes with your question" (the chip can be
removed), and "Ask", the teal secondary button. Below 768 px it is a one-line bar, Ask an icon,
that grows while it has the focus or holds a question. Ask starts a new chat and sends the
question there. On a public wiki, a visitor's button reads "Sign in to ask", with a sign-in icon
in place of Send, still the teal secondary and never off: the question waits through sign-in and
is back in the box afterwards, focused and unsent. A member whose Workspace lacks the repository reads "Asking adds owner/repo to your
Workspace" under the box, in muted small text that the box names as its description; their Ask
adds it, then opens the chat. A member whose Workspace holds it never sees the public page's
box: they land on their own address of the page. A refusal is said under the box, the question
kept.

**The public pages.** The landing keeps its title and pitch, with the public listing's search
(a form that opens `/wiki?q=`) above "Sign in with GitHub", the newest public wiki's first topic
page in place of the illustration (its title, its first paragraph that stands alone and its
first two Citations), a shelf of the six newest public wikis on the card ground (three on a
phone) and "How it works" in one row. The listing (`/wiki`) has its own `h1`, the search, the
count and a grid of cards: three columns from 1,024 px, two from 768 px, one below. A card is the
owner's two letters in a muted tile where an avatar would be, the repository's name as its one
link (the whole card answers to it), GitHub's description in two lines at most, then the
language, the stars ("1.7k"), the page count and the publish day; a language has no colour of
its own. A card's name and the landing example's title are links in ink, not teal: the whole
card is the target, and the example's title reads as the page's title; every other link in
their content stays teal. Oxblood: on the landing "Sign in with GitHub" (the "How it works"
numbers are in ink); on the listing only the button that adds a repository no wiki matches. The
site's header links "Public wikis" at every width (below `md` the lockup shrinks to the mark),
and a signed-in member reads the listing and the public wikis under the Organization's header,
whose sections are Workspace, Public wikis and Settings. The section links of both headers stay
on one line; the Organization's name truncates instead.

**The Organization's frame.** The header names the Organization as plain text after the lockup
and a "/", never a menu (an account has one Organization), with a visually hidden
"Organization: " before it, and the phone's menu is titled with its name, wrapping clear of the
close button. Settings lists its sections on the left (a row of links on a phone): LLM
Configuration, Members and Organization. Members is a list, each member's initials, name, GitHub
username, role and "you"; an admin's adds the invite form above it (a GitHub username, a role,
"Invite" in oxblood, and the line saying Clavis sends no message), a role menu and Remove on each
other member, and the pending invitations under it with Cancel. The role menu is a dropdown whose
radio items change the role only when one is chosen, never while the keyboard moves through
them. Organization holds the name (an outline Save for an admin), "Leave the Organization"
(outline) and, for an admin, "Delete the Organization", whose list of what goes and typed name
come before the destructive button. A destructive action is the destructive button, shown in
place only after a first, quiet one ("Remove", then "Remove Charles Babbage" beside "Keep";
"Leave the Organization", then "Leave Acme" beside "Stay"), never a dialog: the focus moves to
it, and back to the first button on Keep or Stay; deleting waits for the name typed (spaces
around it aside). A button whose call is under way stays focusable, `aria-disabled` and dimmed,
and a double-click acts once. A refusal is said beside the control it concerns, in api-service's
words, and stays when the page is read again. An invitation for the reader is a banner on the
Workspace in the teal wash (`bg-secondary`): who invited them, where, as what and until when,
then Decline (ghost) and "Review and accept" (outline), which opens the review page; Accept is
oxblood there, or destructive ("Delete Acme and accept", once the name is typed) when accepting
deletes the reader's Organization, beside "Not now" (ghost). The bell lists the same invitations
above the notifications. Someone new, before any Organization is made for them, sees their
invitations at `/invitations` under the site's header with the account menu, each with Accept
and Decline.

**The chat** uses shadcn/ui's AI Elements (radix-nova): `message` and `bubble` (a question in a
muted bubble on the right; an answer full width, without one), `message-scroller` (on
`@shadcn/react`, pinned at 0.3.1: it follows a streaming answer and offers "Scroll to end"),
`input-group` (the composer: the textarea, the Enter hint in `kbd`, Send or Stop, one ring
around the group) and `marker` (an answer's steps, with a decorative `spinner`). An answer is
rendered by Clavis's own renderer in its chat variant (headings one level down and compact, no
heading ids), never Streamdown. Its Sources sit under it: what the answer relied on, open in a
card headed "Sources", then everything read folded under "Everything read (n)"; an answer that
relied on nothing keeps the one fold "Sources (n)". Their links are teal. While an answer comes,
its own place shows its steps: each read done with a check in `--success`, the step under way
with the spinner ("Reading `src/table.ts`…"), the oldest folded into "and n more" past six; once
the answer writes they fold into one ghost button ("Read 2 files and 1 wiki page") that opens
them again, and when it ends its Sources take their place (a stopped answer says "You stopped
this answer." there; one stopped before its stream began says it above the composer, until the
next question). The chat page fills the window under the Organization's header in two columns:
the rail (272 px: the repository and "Read the wiki", "New chat" in outline, "Your chats" newest
first, each its first question, its day and its Closed or Stale badge, the open one current, 20
then "Show more") and the conversation, a 768 px column under a slim bar whose 24 px `h1` is the
chat's first question, or "New chat". Below 1,024 px the rail is a sheet that "Chats" opens. An
empty chat offers "Ask about…" chips, outline buttons for the overview, the architecture and six
topic pages; a chip puts the page's name before what the composer holds. A chat's author has the
Share control in its slim bar once the chat has a question, an outline button ("Share", "Shared"
with a check once shared) opening a small menu: "Who can read this chat", the radio choices
"Only you" and "Everyone in {Organization}" ("Members read it; only you ask in it."), applied at
once, and, once shared, "Copy link". The button keeps the focus, and the chat's hidden status
region says what changed ("Everyone in Acme can read this chat.", "Link copied."); a refusal
shows in the bar, under the title. The rail marks the reader's shared chats with a "Shared" badge and lists
"Shared with the Organization" under "Your chats", each entry with its author ("Grace Hopper
(former member)" for someone who left, "A former member" when the account is gone); a chat with
no question is in neither list, except the one open. Someone else's shared chat reads "Shared by … · day" under its
title and, where the composer was, a muted box with who may ask ("Only Charles Babbage can ask
here.") and "Start your own chat"; read again after its author stops sharing it, it keeps the
bar and says "This chat is no longer shared." as its `h1`. Not used: Base UI, React Aria,
Vercel's UI SDK (a beta) and Streamdown.

## Dark mode

The system's preference by default; the theme menu in every header chooses light, dark or the
system's, and the browser remembers it (`localStorage`, key `clavis-theme`; where storage is
blocked, the choice holds for the page). A small constant script in `<head>` sets the mode before
the page is drawn, so nothing flashes; once the page runs, the theme store applies the mode too,
so a page follows the system even where the script did not run. With JavaScript off the page is
light. Mermaid diagrams are drawn in the same palette and again when the mode changes. The
browser's toolbar colour follows the system's preference only, not the reader's choice.

A Content-Security-Policy allows the script by the request's nonce, passed to `ThemeScript`. The
script's hash is stable, but the App Router adds inline scripts of its own to every response, so
a policy built on hashes alone cannot allow them.

## Tone of voice

- **Sentence case** everywhere: titles, buttons, menu items ("Add repository", "Sign in with
  GitHub").
- **Plain and exact.** Say what happened and what to do next: "Clavis can no longer read this
  repository on GitHub. Restore its access, then add it again." No exclamation marks, no jokes,
  no "Oops".
- **CONTEXT.md's words, as written:** Organization, Workspace, Wiki, Wiki Revision, Generation,
  Refresh, Citation, Chat Session, LLM Configuration, Platform Key, Guardrail, admin and member,
  Invitation, Shared chat (the UI says "shared with the Organization"). Never the words it
  lists under "Avoid" (dashboard, repo list, indexing, sync, …) in what a reader sees.
- **Numbers and times** as people read them: "3 of 8 pages", "8 Nov 2026, 10:15 UTC".
- **The reader is "you"; Clavis is "Clavis",** never "we".
- **Promise only what holds:** topic pages cite their code; the overview and the architecture are
  written from those pages and may cite nothing of their own, so the landing and the footer say
  "every topic page", not "every page".

## Accessibility

WCAG 2.2 AA. Every page of the product has a "Skip to content" link as its first Tab stop,
landmarks, one `h1` and a visible focus ring at every stop. (The development-only specimen has no
skip link, and its sample wiki page brings a second `h1`.) The current page is marked
`aria-current="page"`; a section's link on the pages below it is `aria-current="true"`. Code
blocks, tables and a diagram's fallback source are Tab stops, so a keyboard can scroll one wider
than the screen. The account button is named in screen-reader text ("Account: …"); its initials
are decorative. A wiki page's headings carry ids (never `main`, the skip link's target), and its
`h2` and `h3` a "#" link named "Link to this section: …", shown on hover and on focus; "On this
page" lists them from 1,280 px. In a chat, the messages are a focusable region named "Messages"
holding a `log`, so a screen reader hears each new message, and what an answer is doing is said
in one status region above the composer, visually hidden: the steps drawn in the answer's place
stay out of the log's announcements, so each step is heard once; a spinner is never the only
sign of work. The public
listing's count is a status region, so a screen reader hears how many wikis a search found;
"Show more" moves focus to the first wiki it added; a card's stars are read in full ("1,700
stars").

The browser tests (`apps/web-app/test/browser/`) run axe at WCAG 2.2 AA, walk the first eight Tab
stops of each page, follow the skip link and check that a phone never scrolls sideways, on a
desktop in light and a 360 px phone in dark; they ask a question in a chat against a stub chat
service and read its steps, the streamed answer and its Sources, list the chats in the rail and
ask from a wiki page's question box.
