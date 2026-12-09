# Web UI stylebook

The [web UI](spec.md#web-ui) copies **Linear's styling**: dark by default, calm,
dense, keyboard-first, a single indigo accent on near-black greys, and Inter. It
is built with **[shadcn/ui](https://ui.shadcn.com)**. The tokens below are
defined as shadcn's CSS variables, so every shadcn component picks up the look
without changes.

**Sources.** Colour, type, radius, shadow and motion values were taken from
the CSS served by linear.app on 2026-09-29. linear.app is Linear's marketing
site. The app itself needs a login and wasn't inspected, so the
[density](#density-and-layout) values are an adaptation of those tokens for an
app screen.

**What we copy and what we don't.** We copy the look: colours, type scale,
spacing, radii, motion, and the layout patterns. We don't copy Linear's name,
logo, icons, illustrations or marketing imagery, and we don't use their
commercial fonts (see [type](#type)).

## Stack

- **shadcn/ui** on React and Tailwind CSS v4. Components are copied into the
  repo and owned by us, per shadcn's model.
- **lucide-react** icons (shadcn's default), at 16 px, 1.5 px stroke.
- **Inter Variable** for UI text, **JetBrains Mono** for code, ids and logs.
  Both are open-source (OFL).
- **File type icons** come from the Material file icon set
  (`material-file-icons`, MIT) at 16 px: a language's logo for code, kinds for
  images, archives, documents and sheets. Folders are lucide's, in text
  tertiary. They are the one place the UI uses colourful icons.
- **Source code** is highlighted with Shiki, GitHub's default light and dark
  themes (the closest to these greys), on bg level 1 with line numbers in text
  quaternary. Shiki and each language load on first use.

## Themes

- **Dark is the default** and the one to design for first. Light is fully
  supported.
- The theme follows the system setting until the user picks one. It's
  switched with the `.dark` class, per shadcn.

## Colour

### Linear's palette

| Role              | Dark      | Light     | Used for                                  |
|-------------------|-----------|-----------|-------------------------------------------|
| bg level 0        | `#08090a` | `#ffffff` | app background                            |
| bg level 1        | `#0f1011` | `#f8f8f8` | sidebar, panels, cards                    |
| bg level 2        | `#141516` | `#f4f4f4` | popovers, muted areas                     |
| bg level 3        | `#191a1b` | `#f0f0f0` | raised elements on panels                 |
| bg secondary      | `#1c1c1f` | `#f9f8f9` | secondary buttons, selected rows          |
| bg tertiary       | `#232326` | `#f4f2f4` | hover                                     |
| border primary    | `#23252a` | `#e9e8ea` | default borders, dividers                 |
| border secondary  | `#34343a` | `#e4e2e4` | inputs                                    |
| border tertiary   | `#3e3e44` | `#dcdbdd` | strong borders, focused inputs            |
| text primary      | `#f7f8f8` | `#282a30` | main text                                 |
| text secondary    | `#d0d6e0` | `#3c4149` | secondary text, row titles in lists       |
| text tertiary     | `#8a8f98` | `#6f6e77` | metadata, labels, placeholders            |
| text quaternary   | `#62666d` | `#86848d` | disabled, timestamps, faint hints         |
| brand             | `#5e6ad2` | `#7070ff` | primary buttons, selection                |
| accent            | `#7170ff` | `#7170ff` | focus ring, active states                 |
| accent hover      | `#828fff` | `#8989f0` | links, hovered accent                     |
| accent tint       | `#18182f` | `#f1f1ff` | accent backgrounds (selected nav item)    |

Named colours (same in both themes): red `#eb5757`, orange `#fc7840`, yellow
`#f0bf00`, green `#27a644`, teal `#00b8cc`, blue `#4ea7fc`, indigo `#5e6ad2`.

### Status colours

Session and [run states](execution.md#runs) use Linear's status language: a
small coloured icon in front of the title, never a coloured row.

| State      | Colour                 | Icon (lucide)      |
|------------|------------------------|--------------------|
| queued     | text quaternary        | `circle-dashed`    |
| running    | yellow `#f0bf00` (dark); `#a87f00` in light mode, for 3:1 on white | `circle-dot` (animated) |
| suspended / waiting | blue `#4ea7fc` | `circle-pause`     |
| paused     | orange `#fc7840`       | `circle-alert`     |
| completed  | indigo `#5e6ad2`       | `circle-check`     |
| failed     | red `#eb5757`          | `circle-x`         |
| cancelled  | text tertiary          | `circle-slash`     |

## Type

- **Family:** `"Inter Variable", "SF Pro Display", -apple-system,
  BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`, with Linear's font
  features `font-feature-settings: "cv01", "ss03"` and
  `font-variation-settings: "opsz" auto`.
- **Mono:** `"JetBrains Mono", ui-monospace, "SF Mono", Menlo, monospace`.
  Linear uses Berkeley Mono, which is commercial.
- **Weights:** 400 normal, 510 medium, 590 semibold, 680 bold. These are
  Linear's in-between variable weights. Use medium for emphasis in the UI and
  semibold for titles. Bold is rare.

| Token     | Size             | Line height | Letter spacing | Used for                          |
|-----------|------------------|-------------|----------------|-----------------------------------|
| tiny      | 10 px (0.625rem) | 1.5         | −0.015em       | badges, counters                  |
| micro     | 12 px (0.75rem)  | 1.4         | 0              | labels, metadata, table headers   |
| mini      | 13 px (0.8125rem)| 1.5         | −0.01em        | **default UI text**: lists, sidebar, buttons, menus |
| small     | 14 px (0.875rem) | 1.5         | −0.013em       | form fields, chat messages        |
| regular   | 15 px (0.9375rem)| 1.6         | −0.011em       | docs and session documents (reading) |
| title 1   | 17 px (1.0625rem)| 1.4         | −0.012em       | panel titles                      |
| title 2   | 20 px (1.25rem)  | 1.33        | −0.012em       | page titles                       |
| title 3   | 24 px (1.5rem)   | 1.33        | −0.012em       | document titles                   |

Titles are semibold. Larger titles (32 px and up, −0.022em) are for empty
states and onboarding only.

## Shape, depth and motion

- **Radius:** 4 px (small controls, badges), 6 px (buttons, inputs, menu items),
  8 px (popovers, dropdowns), 12 px (cards, dialogs, panels), full (avatars,
  pills). shadcn's `--radius: 0.5rem` produces exactly these steps: `sm` 4,
  `md` 6, `lg` 8, `xl` 12.
- **Borders over shadows.** Surfaces are separated by 1 px borders and a step
  in background level. Shadows only for things that float: popovers, menus,
  dialogs, toasts.
- **Shadows** (dark / light):
  - low `0 2px 4px #0000001a` / `0 1px 4px -1px #00000017`
  - medium `0 4px 24px #00000033` / `0 3px 12px #00000017`
  - high `0 7px 32px #00000059` / `0 7px 24px #0000000f`
- **Focus:** a 2 px ring in the accent colour, 2 px offset, only on keyboard
  focus (`:focus-visible`).
- **Selection:** the brand colour at 20 % for text selection and selected rows.
- **Motion:** quick 100 ms for hover and press, regular 250 ms for panels and
  dialogs, eased with `cubic-bezier(.25, .46, .45, .94)` (ease-out-quad).
  Nothing bounces. Respect `prefers-reduced-motion`. Switching between dark
  and light is the one long animation: the new theme grows as a circle from
  the theme button over the page, 1 s ease-in-out (a View Transition; a plain
  switch where that's unsupported or motion is reduced).

## Density and layout

The app is dense, like Linear's app. The layout follows its patterns:

- **Sidebar** (bg level 1, 240 px, collapsible). At the top is the
  **employee switcher**: each [employee](spec.md#multiple-employees) is a
  workspace, like Linear's workspace switcher. Below it, the groups of
  [navigation](spec.md#navigation), by what people do:
  - Inbox, Now, Sessions, Environments, Chat
  - **Employees**: each employee's page (its avatar, its name) and
    Proposals, with a count badge (text tertiary, `tiny`)
  - **Automation**: Triggers, Schedules, Events
  - **Knowledge**: Projects, Procedures, People, Memory, Skills, Files,
    Artifacts
  - **Workspace**: Usage, Docs, Settings
- **Lists**, for sessions, projects, contacts and memories:
  - rows 36 px high, 13 px text (sessions: two lines, below)
  - a status icon, then the title in text secondary
  - metadata (links, avatars, timestamps) right-aligned in text tertiary
  - a hairline border between groups, not between rows
  - grouping and filters in a bar above the list
- **Session rows** tell a story, so they are two lines (52 px): the status
  icon and the title (medium, text secondary) with its loop and project
  badges, then in `micro` text tertiary who asked whom and where ("Ana Novak
  asked Billing Bot `hash` in Slack #billing", the place's icon in text
  quaternary) and how it stands in plain words, the lead in text secondary
  ("Done 2h ago — sent the report", "Waiting for review of …", "Failed —
  couldn't reach Stripe"). On the right: forks and checklist counts, the
  requester's 20 px picture with the employee's avatar over its corner (a
  2 px ring in the background colour), and the time. The slug and tokens are
  the time's tooltip. Grouped by day by default (In progress, Today,
  Yesterday, Earlier, each header with a `calendar-days` icon, In progress
  with the running icon). On a phone the second line may wrap to two.
- **Detail view**, like a Linear issue: the document takes the main column
  (max 720 px, 15 px reading text). A right-hand **properties panel**
  (280 px) shows the record's fields (core and extension fields, from the
  schema) and its links, edited inline.
- **Session view:** the page opens with a summary in words: the plain status
  (`mini`, medium, in the status colour, after its icon), the title (title 3),
  the avatar pair and "Ana Novak asked Billing Bot in #billing · 3h ago", the
  request as a quote (a 2 px left border in border secondary, 14 px text
  secondary, up to four lines), the last result or what went wrong in a
  bordered box on bg level 1 (12 px radius), what it made as cards in a
  two-column grid (merge requests, branches, files, conversations, then its
  artifacts), and one `micro` line in text quaternary with the people
  involved (overlapping 20 px pictures), how long it worked and its cost
  (tokens on hover). Tabs use plain words with a tooltip each (History,
  Preview, Versions, Related, Work log, Checklist, Conversations, Cost), and a
  tab with nothing in it is hidden. The properties panel keeps what people
  ask about (status, employee, asked by, where, checklist, started, last
  change, environment, links, follows); the engineering facts (handle, run,
  context, tokens, model, tools, default run, dates, session id, fork tree)
  are under a **Details** collapsible at its end, closed, "for engineers" in
  text quaternary.
- **History** reads like a story by default. Tool calls and reasoning between
  two messages fold into one step on the rail (a `wrench`, a spinner while a
  call runs): "**Worked:** searched Slack ×2, read 2 files, ran code" in
  `micro`, the step count and how long it took on the right (the time hidden
  on a phone); it opens to every call as the technical view draws it. A
  failed call shows under its step while folded, as a callout (red at 30 %
  border, 5 % fill, 6 px radius): a `circle-alert`, what went wrong in words
  ("Couldn't reach Stripe") and its error line, with **Show error** for the
  raw output. Files a step made show under it (images previewed, up to
  192 px high, the rest as file chips), unless a chat message already shows
  them. The employee's words have its avatar on the rail; its answer, the last
  words of a turn in which it posted no chat message, is in a box on the
  accent tint with an indigo border at 30 % and an **Answer** label. System
  entries are one folded line ("Instructions", "Note") with the text in text
  quaternary. A gap of 30 minutes or more is a centred hairline with "2 hours
  later · Dec 9, 14:05". **Show technical details** (a small switch at the
  top right of the history, remembered per viewer in this browser) draws the
  timeline as it is: every entry, tool calls on one line each, token counts
  and raw labels. Slack, Telegram and harness
  chat messages in it are chat bubbles (14 px): a person's on the left on bg level 1 with
  their 24 px picture, the employee's on the right on the accent tint with a
  border of indigo at 30 %, each with a 12 px radius (4 px at the corner by
  the avatar). Above the bubble, in `micro`: the name, the conversation (a
  `hash` or `user` icon), "thread", the time in text quaternary, badges, the
  open-in-app icon and a **Details** / **Tool call** toggle (a chevron, text
  quaternary). Files are 28 px chips with their file icon; reactions are
  20 px pills (accent tint when the employee reacted). A message continuing
  the thread above it has a small dot on the rail instead of the source icon,
  and no conversation label. A message forwarded by another session has a
  dashed border and "Forwarded by" before the session's name; an answer to
  the assistant's question sits under it in a bordered box on bg level 1.
- **Assistant sidebar** (`⌘J` / `Ctrl J`, or the ✨ button at the right of
  every page header): the [dashboard assistant](spec.md#the-dashboard-assistant)
  in a resizable panel on the right (380 px by default, 300–640 px), a
  right-hand sheet on phones. Its header is the 44 px bar like a page's; the
  person's messages are right-aligned bubbles (bg secondary, 14 px), its
  replies are rendered markdown next to a sparkle mark on the accent tint,
  a page it opened is one tertiary line, and a change it prepared is a card
  (bg level 1, 12 px radius) with the summary, the request in mono, and
  **Confirm** (primary) / **Cancel** (ghost). A question it asked an
  employee is a card of the same kind: "Asked *name* for you", the question,
  **Open thread** (a link to the DM thread) and, while it waits, a running
  spinner line; the employee's reply sits under it with the employee's
  avatar, in a bordered box, so it never reads as the assistant's own words.
  A field or section it points
  at gets a 2 px accent outline (4 px offset) for 2.5 s, after scrolling
  into view (no smooth scroll with reduced motion). Pages mark what it can
  point at with `data-assistant-target`. Wherever an employee is shown
  (Now, Sessions, Usage, proposals), the assistant is **Assistant** with
  that sparkle mark instead of the employee avatar (`EmployeeAvatar` with
  its `id`), and its rows don't link to an employee page.
- **Command menu** (`⌘K` / `Ctrl K`) to jump anywhere and run any action. Every
  common action has a keyboard shortcut, shown in menus and tooltips as
  `<kbd>` hints.
- **Spacing** on a 4 px grid: 8 px inside controls, 12–16 px inside panels,
  24 px page padding.
- **Empty states:** one line of text tertiary and one action, with no
  illustration.

## Phone patterns

Below 768 px (`useIsMobile`) every page uses the same three patterns instead
of squeezing the desktop layout:

- **Filters sheet** (`components/filter-bar.tsx`, `FilterBar`). A list page
  passes its search, its filters and its trailing items (a count, a view
  switch) to `FilterBar` as the page's `filters`. Wide, they sit in one bar
  with **Clear filters** once anything is set. On a phone the bar keeps the
  search and the trailing items, and the filters (and how the list is
  sorted, FilterBar's `view`) move into a bottom sheet
  behind an outline **Filters** button with the number set (a `tiny` count on
  bg level 3); the sheet stacks them full width, with **Clear filters** and
  **Done**. Used by Sessions, Triggers, Events, Schedules, Memory, People and
  Procedures.
- **Row actions** (`components/row-actions.tsx`, `RowActions`). Wide: small
  ghost buttons at the end of the row, an icon and a label each (an obvious
  one, like logs or open, may be icon-only with its label as the tooltip),
  aligned in a fixed-width column so rows line up. On a phone: one ⋯ button
  (`MoreHorizontal`, 28 px) that opens a menu with all of them, destructive
  ones last in red after a separator. A tap on the actions never opens the
  row. Used by Environments, Schedules, Secrets and Triggers.
- **Card rows** (`components/card-row.tsx`, `CardRow`; `DataTable`'s `card`).
  A table wider than the screen becomes a list of cards (bg card, 12 px
  radius, 8 px apart): an icon, the title and a trailing control (a switch,
  the ⋯ menu) on the first line, then up to three lines of metadata in text
  tertiary that may wrap. Used by Environments, Triggers, Secrets,
  Integrations and Pricing.

## Plain language

Internal terms never reach the UI as they are: names come from one glossary
(`lib/glossary.ts`, see [the spec](spec.md#plain-language)), sources and event
types in words (`mcp:slack` → Slack, `message.posted` → Message posted), the
routing concepts by what they do (Intake, Ongoing session, Separate session per
event, Follows, Sent to). The raw id is the tooltip (`Raw`, `SourceName`,
`EventName` in `components/term.tsx`), and a concept's name may carry a small
"what's this?" mark (`TermHint`: `circle-help` at 12 px in text quaternary)
with its one-line explanation.

## Controls that look the same everywhere

- **Dropdowns** are the shadcn `Select` (filter bars: `BarSelect`, 28 px;
  forms: `FormSelect`, 32 px), never a native `<select>`.
- **Ranges** read `24h · 7d · 30d` (and `90d`) in a segmented control
  (`RangePicker`), with "Last 7 days" as the tooltip, on every page that has
  one.
- **New / Add** buttons in a page header or section are outline, small, with a
  `plus` icon; the empty state's own button is the primary one.
- **Settings screens** (Settings, an app's settings) use `components/settings-ui.tsx`:
  a centred column (880 px) with the title and one line under it; each
  section a 13 px heading with one line of help, then a card (bg card, 12 px
  radius, hairlines between rows). A row is the label and its help on the
  left, the control on the right (switches, selects, short inputs), or the
  control under them for text areas and lists. A long form keeps its Save in
  a bar stuck to the bottom. Raw names (environment variables, flags) go in
  a footnote or a tooltip, never as the label.
- **Confirm** what can't be undone or stops everyone (delete, Pause all) in a
  dialog that says what happens, never the browser's `confirm()`.

## shadcn components

| Need                          | shadcn component                               |
|-------------------------------|------------------------------------------------|
| app shell, sidebar            | `Sidebar`                                      |
| command menu                  | `Command` in a `Dialog`                        |
| lists and tables              | `Table` + TanStack Table (shadcn's data table pattern) |
| properties panel, forms       | `Form` (react-hook-form + zod), generated from the record's schema |
| menus                         | `DropdownMenu`, `ContextMenu`                  |
| pickers (status, contact, project) | `Popover` + `Command`                     |
| side panels, fork tree        | `Resizable`, `Sheet`, `Collapsible`            |
| status, tags                  | `Badge`                                        |
| people, employees             | `Avatar`                                       |
| hints                         | `Tooltip`, `Kbd`                               |
| notifications                 | `Sonner`                                       |
| usage charts                  | `Chart` (Recharts)                             |
| tabs, dialogs, scroll areas   | `Tabs`, `Dialog`, `ScrollArea`                 |

shadcn has no markdown editor and no tree view. The fork tree is built from
`Collapsible`. The repository tree (Projects, GitLab's projects) is plain
36 px list rows (a chevron, a folder icon, the group and a count) with ARIA
tree roles; search highlights matched characters in the brand colour. The
markdown editor is still an open question (see below).

## Pages the server renders

A few pages come from the server, not the web UI: refusals on the preview,
artifact and apps origins (private, expired, not shared, gone), an app's
"Starting <name>…" page, the private-preview page that says whom to ask for a
link, and an app that can't connect with OAuth. They can't load the UI's
stylesheet (another origin, a strict CSP), so they share one small template,
`noticePage` in `packages/server/src/http/notice-page.ts`, in the house style:
a 400 px card centred on bg level 1 (light) or 0 (dark) like the sign-in page,
the leaf mark and the product name, a 32 px tone mark (info indigo, warning
orange, error red, success green, a spinning progress ring), the title at
20 px semibold, what happened and what to do next in text tertiary, and
36 px full-width buttons (the first is primary). The system font stack (no web
font), light and dark from `prefers-color-scheme`, no requests at all; the CSP
allows the stylesheet by its hash and a script only by the page's nonce. Only a
browser's page load gets the page: scripts, frames and API calls still get one
line of text. Copy says what happened in plain words and what to do next, and
says "vegan", never "the harness".

## Tokens

The theme as shadcn CSS variables (Tailwind v4 `globals.css`). The `@theme
inline` block that maps these to Tailwind utilities stays as shadcn generates
it. The last group holds extra tokens for the parts of Linear's palette that
shadcn has no slot for.

```css
:root {
  --radius: 0.5rem;
  --font-sans: "Inter Variable", "SF Pro Display", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  --font-mono: "JetBrains Mono", ui-monospace, "SF Mono", Menlo, monospace;

  --background: #ffffff;
  --foreground: #282a30;
  --card: #ffffff;
  --card-foreground: #282a30;
  --popover: #ffffff;
  --popover-foreground: #282a30;
  --primary: #7070ff;
  --primary-foreground: #ffffff;
  --secondary: #f9f8f9;
  --secondary-foreground: #282a30;
  --muted: #f4f2f4;
  --muted-foreground: #6f6e77;
  --accent: #eeedef;
  --accent-foreground: #282a30;
  --destructive: #eb5757;
  --border: #e9e8ea;
  --input: #dcdbdd;
  --ring: #7170ff;
  --chart-1: #7170ff;
  --chart-2: #4ea7fc;
  --chart-3: #27a644;
  --chart-4: #f0bf00;
  --chart-5: #fc7840;
  --sidebar: #f9f8f9;
  --sidebar-foreground: #3c4149;
  --sidebar-primary: #7070ff;
  --sidebar-primary-foreground: #ffffff;
  --sidebar-accent: #eeedef;
  --sidebar-accent-foreground: #282a30;
  --sidebar-border: #e9e8ea;
  --sidebar-ring: #7170ff;

  /* Linear palette beyond shadcn's slots */
  --fg-secondary: #3c4149;
  --fg-tertiary: #6f6e77;
  --fg-quaternary: #86848d;
  --bg-level-1: #f8f8f8;
  --bg-level-2: #f4f4f4;
  --bg-level-3: #f0f0f0;
  --accent-tint: #f1f1ff;
  --status-running: #a87f00;
  --status-waiting: #4ea7fc;
  --status-paused: #fc7840;
  --status-completed: #5e6ad2;
  --status-failed: #eb5757;
}

.dark {
  --status-running: #f0bf00;
  --background: #08090a;
  --foreground: #f7f8f8;
  --card: #0f1011;
  --card-foreground: #f7f8f8;
  --popover: #141516;
  --popover-foreground: #f7f8f8;
  --primary: #5e6ad2;
  --primary-foreground: #ffffff;
  --secondary: #1c1c1f;
  --secondary-foreground: #f7f8f8;
  --muted: #141516;
  --muted-foreground: #8a8f98;
  --accent: #232326;
  --accent-foreground: #f7f8f8;
  --destructive: #eb5757;
  --border: #23252a;
  --input: #34343a;
  --ring: #7170ff;
  --sidebar: #0f1011;
  --sidebar-foreground: #d0d6e0;
  --sidebar-primary: #5e6ad2;
  --sidebar-primary-foreground: #ffffff;
  --sidebar-accent: #1c1c1f;
  --sidebar-accent-foreground: #f7f8f8;
  --sidebar-border: #23252a;
  --sidebar-ring: #7170ff;

  --fg-secondary: #d0d6e0;
  --fg-tertiary: #8a8f98;
  --fg-quaternary: #62666d;
  --bg-level-1: #0f1011;
  --bg-level-2: #141516;
  --bg-level-3: #191a1b;
  --accent-tint: #18182f;
}

body {
  font-feature-settings: "cv01", "ss03";
  font-variation-settings: "opsz" auto;
  font-size: 0.8125rem;
  line-height: 1.5;
  letter-spacing: -0.01em;
}
```

## Open questions

- Which markdown editor for docs and session documents: Tiptap, Milkdown, or a
  plain editor with a live preview? It has to support links to contacts,
  projects and sessions by id.
- Should the app be checked against Linear's app itself (which needs a
  login), to refine the density values?
