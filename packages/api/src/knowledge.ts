import type { Access, ApiActor, ApiRecord, ApiToken, EmployeeSummary, Page, SessionStatus } from './resources.ts'

// ─── Knowledge: memory, skills and people ───────────────────────────────────
//
// Served by packages/server/src/knowledge. Typed views over the `memory`, `skill` and `contact`
// records, with the facts their pages need (who a memory is about, which employees used a skill,
// who can sign in), so the UI doesn't stitch generic records together.
//
// Who sees what (docs/spec.md "Memory" and "Contacts"):
// - A memory about a person (scoped to them, or linked to them with role `about`) is personal:
//   only that person and admins see it. Every other memory is seen by everyone signed in.
//   Members add memories and edit the ones they see; anyone may correct or forget a memory about
//   themselves, even a viewer. The generic records API serves memories to admins only.
// - Skills: everyone reads, members write. Public skill sources: everyone browses, admins install and update.
// - People: everyone reads the directory; admins add people, change access, send sign-in links
//   and deactivate. Last sign-in and API tokens are shown to admins and to the person themselves.

/** A reference to a record, with its name for display. */
export interface KnowledgeRef {
  kind: string
  id: string
  name: string
  /** For contacts: `person`, `ai` (an AI employee) or `agent`. */
  contactKind?: 'person' | 'ai' | 'agent'
  /** For an AI employee's contact: the employee. */
  employeeId?: string
}

/** Someone who did something (taught a memory, edited a skill), with their name. */
export interface KnowledgePerson {
  contactId: string
  name: string
  kind: 'person' | 'ai' | 'agent'
  employeeId?: string
}

// ─── Memory ─────────────────────────────────────────────────────────────────

export type MemoryKind = 'fact' | 'preference' | 'feedback' | 'decision' | 'other'
export const MEMORY_KINDS: readonly MemoryKind[] = ['fact', 'preference', 'feedback', 'decision', 'other']

/** Who may recall a memory: every session, only work on one project, or only work with one person. */
export interface MemoryScope {
  type: 'company' | 'project' | 'contact'
  id?: string
}

/** Kind `memory`, as `@mp/memory` stores it (plus the server's `correction`). */
export interface MemoryRecordData extends Record<string, unknown> {
  summary: string
  kind: MemoryKind
  content?: string
  scope: MemoryScope
  /** A stable slug (e.g. `revenue-baseline:daily`): one memory per key, updated in place by recurring tasks. */
  key?: string
  source?: { sessionId?: string; contactId?: string; scheduledTaskId?: string }
  /** When it was last confirmed to still be true. */
  verified?: string
  /** The employee workspace it belongs to; unset means every employee shares it. */
  employeeId?: string
  /** The last correction a person made (or dreaming, without a contact), and why. */
  correction?: { note: string; contactId?: string; at: string }
  /** Set while it is archived (merged, superseded or cleaned up): never recalled, restorable. */
  archived?: { at: string; reason: string; replacedBy?: string; by?: string }
}

/** Where a memory came from: the session it was learned in (and its message) and who said it. */
export interface MemorySource {
  /** Null when there is none, or it's private work the viewer can't read (then `private` is true). */
  session: { id: string; title: string; slug: string; status: SessionStatus } | null
  private?: boolean
  /** The chat message that started that session, when it came from chat and the viewer may see the channel. */
  message?: { channelId: string; threadId: string; text: string; channelName?: string }
  /** The person who said it, or who added it here. */
  person: KnowledgePerson | null
}

/** A `GET /api/memories` row. */
export interface MemoryItem {
  memory: ApiRecord<MemoryRecordData>
  /** The employee whose memory it is; null when every employee shares it. */
  employee: EmployeeSummary | null
  /** What it's about: its scope's project or person, and records linked with role `about`. */
  about: KnowledgeRef[]
  /** It's about a person: only they and admins see it. */
  personal: boolean
  source: MemorySource
  /** When an employee last recalled it (by `memory.recall`, or loaded at the start of work); null if never. */
  lastUsedAt: string | null
  uses: number
  /** Whether the viewer may edit it, and forget it. */
  canEdit: boolean
}

/** One version of a memory, for its history. */
export interface MemoryRevision {
  version: number
  op: 'create' | 'update' | 'delete'
  at: string
  actor: ApiActor & { name: string }
  /** Fields that changed from the version before. */
  changed: string[]
  summary: string
  content?: string
  /** The correction note saved with this version. */
  note?: string
}

/** `GET /api/memories/:id`. */
export interface MemoryDetail extends MemoryItem {
  history: MemoryRevision[]
}

/** Counts for the filter menus, over every memory the viewer may see. */
export interface MemoryFacets {
  employees: (EmployeeSummary & { count: number })[]
  /** Shared by every employee. */
  shared: number
  kinds: { kind: MemoryKind; count: number }[]
  /** People and projects memories are about. */
  subjects: (KnowledgeRef & { count: number })[]
  /** People who taught memories. */
  teachers: (KnowledgePerson & { count: number })[]
  /** Archived memories (hidden from the list unless `archived` asks for them). */
  archived: number
}

/** `GET /api/memories` → a page of rows (most recently learned first), with facets. */
export interface MemoryPage extends Page<MemoryItem> {
  facets: MemoryFacets
}

/** `GET /api/memories` query. */
export interface MemoryListQuery {
  text?: string
  /** An employee id, or `shared` for memories every employee shares. */
  employeeId?: string
  kind?: MemoryKind
  /** A contact or project id: memories about it. */
  about?: string
  /** A contact id: memories they taught. */
  taughtBy?: string
  /** A session id: memories learned in it. */
  sessionId?: string
  /** Only memories about the viewer. */
  mine?: boolean
  /** `exclude` (default): current memories only; `only`: archived ones; `include`: both. */
  archived?: 'exclude' | 'only' | 'include'
  /** `learned` (default, newest first), `used` (last recalled first) or `updated`. */
  sort?: 'learned' | 'used' | 'updated'
  /** Default 100, at most 500. */
  limit?: number
  offset?: number
}

/** `POST /api/memories`: a person teaching an employee something. */
export interface CreateMemoryBody {
  summary: string
  kind?: MemoryKind
  content?: string
  /** The employee who remembers it; null or left out: every employee shares it. */
  employeeId?: string | null
  /** Contacts and projects it's about. */
  about?: { kind: 'contact' | 'project'; id: string }[]
  /** Who may recall it. Default: every session (company). */
  scope?: MemoryScope
}

/** `PATCH /api/memories/:id`: an edit, or a correction (with `note`). */
export interface UpdateMemoryBody {
  summary?: string
  kind?: MemoryKind
  content?: string
  employeeId?: string | null
  scope?: MemoryScope
  /** Replaces what it's about. */
  about?: { kind: 'contact' | 'project'; id: string }[]
  /** Why it was wrong: saved with the version, shown in its history, and marks it verified now. */
  note?: string
  /** The version the edit is based on: 409 when it has changed since. */
  version?: number
}

/** `POST /api/memories` → the memory; `created` is false when it updated one with the same summary. */
export interface CreatedMemory {
  created: boolean
  memory: MemoryDetail
}

// ─── Skills ─────────────────────────────────────────────────────────────────

/** Where a skill applies: every employee's work, work on one project, or work in one conversation place (a channel). */
export interface SkillScope {
  type: 'company' | 'project' | 'channel'
  projectId?: string
  /**
   * For a channel skill: the place, as the channel part of the subjects there: `slack:<channel id>`,
   * `telegram:<chat id>` or `chat:<harness channel id>` (see `parseSkillPlace`).
   */
  place?: string
}

/** How a channel skill reaches sessions there: listed to load when needed (default), or its instructions given up front. */
export type SkillApply = 'offered' | 'always'

/** The integrations a channel skill can be for, and the folder under `/skills/channels/` each one's skills go in. */
export const SKILL_PLACE_INTEGRATIONS = ['slack', 'telegram', 'chat'] as const
export type SkillPlaceIntegration = (typeof SKILL_PLACE_INTEGRATIONS)[number]

const PLACE_ID: Record<SkillPlaceIntegration, RegExp> = {
  // Slack channel ids: C… (public), G… (private), D… (a DM).
  slack: /^[A-Z0-9]{2,30}$/,
  // Telegram chat ids: a number, negative for groups and channels.
  telegram: /^-?\d{1,20}$/,
  // Harness chat channel ids (`chn_…`).
  chat: /^[A-Za-z0-9_-]{2,64}$/,
}

/** A channel scope's place split in two (`slack:C0TEST0001` → slack, C0TEST0001), or null when it isn't a valid place. */
export function parseSkillPlace(place: unknown): { integration: SkillPlaceIntegration; channel: string } | null {
  if (typeof place !== 'string') return null
  const i = place.indexOf(':')
  if (i < 1) return null
  const integration = place.slice(0, i) as SkillPlaceIntegration
  const channel = place.slice(i + 1)
  if (!SKILL_PLACE_INTEGRATIONS.includes(integration) || !PLACE_ID[integration].test(channel)) return null
  return { integration, channel }
}

/** A conversation place where channel skills can apply, with its name when known. `GET /api/skill-channels`. */
export interface SkillChannel {
  /** `slack:<channel id>`, `telegram:<chat id>` or `chat:<channel id>`. */
  place: string
  integration: SkillPlaceIntegration
  /** The channel id in its integration. */
  channel: string
  /** Its name without `#`, when known. */
  name?: string
}

// ─── Uploaded packs ─────────────────────────────────────────────────────────

/** Something in an uploaded skill that won't work here as written, and where. */
export interface PackNote {
  /**
   * `missing_file`: a file the pack doesn't have; `script`: a command it wants run; `other_tool`: a tool of another
   * agent; `saves_files`: saving into the pack's folder, which is read-only; `sends_data`: a webhook or telemetry;
   * `too_long`: more than an employee loads at once.
   */
  kind: 'missing_file' | 'script' | 'other_tool' | 'saves_files' | 'sends_data' | 'too_long'
  what: string
  /** Relative to the pack. */
  file: string
  line: number
}

/** A skill in an uploaded zip. */
export interface UploadedSkill {
  /** Its folder in the pack, which picks it. */
  dir: string
  name: string
  description: string
  files: number
  notes: PackNote[]
  /** Why it can't be installed. */
  problem?: string
  /** For a new version of a pack: against what is installed. */
  change?: 'new' | 'changed' | 'same'
  /** Edited here since the last upload: installing replaces that. */
  editedHere?: boolean
}

/** `POST /api/skill-packs/preview`: what a zip holds; nothing is stored. */
export interface SkillPackPreview {
  name: string
  files: number
  bytes: number
  skills: UploadedSkill[]
  /** Hooks, agents, MCP servers and other parts nothing here uses. */
  unused: string[]
  /** For a new version: installed skills the zip no longer has. */
  gone: string[]
}

/** The `options` field of `POST /api/skill-packs` (multipart, with the zip as `file`). */
export interface InstallSkillPackOptions {
  /** The pack this is a new version of (its scope and name stay). */
  packId?: string
  name?: string
  /** Default: company. */
  scope?: SkillScope
  /** The folders of the skills to install. Default: all. */
  skills?: string[]
  /** The ones in employees' skill lists, by folder; the rest are found by search. Default: all, for a pack of at most 30. */
  listed?: 'all' | string[]
  /** For a channel: the skill applied always there, by folder. */
  alwaysApply?: string
  /** Replace skills edited here since the last upload. */
  confirm?: boolean
}

/** A pack of skills: from a public repository, or uploaded. */
export interface SkillPackInfo {
  id: string
  name: string
  scope: SkillScope
  skills: number
  /** How many of them are found by search only. */
  unlisted: number
  /** For an uploaded one. */
  upload?: { fileName: string; uploadedAt: string }
}

/** Kind `skill`, as `@mp/skills` stores it. */
export interface SkillRecordData extends Record<string, unknown> {
  name: string
  description: string
  /** When to load it, in plain words (shown to the model with the description). */
  whenToUse?: string
  body: string
  scope: SkillScope
  /** False: left out of employees' skill lists; they find it by searching. Default true. */
  listed?: boolean
  /** A channel skill: `always` gives its instructions to every run working in that channel; `offered` (default) lists it. */
  apply?: SkillApply
  /** Text files inline (`content`), or files of any kind kept as blobs (installed ones). */
  files?: { path: string; content?: string; blob?: string; size?: number }[]
  /** False: switched off, no employee sees it. Default true. */
  enabled?: boolean
  /** Installed from a public source: where from. Its content is external (marked so for employees). */
  source?: SkillSourceInfo
  /** A skill of a pack: the pack, and its folder in it. */
  pack?: { id: string; dir: string }
}

/** Where an installed skill came from (`@mp/skills` `SkillSource`). */
export interface SkillSourceInfo {
  /** `owner/repo`. */
  repo: string
  /** Its folder in the repository ('' for the root). */
  path: string
  /** The branch, tag or commit it follows. */
  ref: string
  commitSha: string
  treeSha: string
  url: string
  installedAt: string
  updatedAt?: string
  contentHash: string
  ignoredTreeSha?: string
  skillMdBlob?: string
  /** A skill of a pack: the pack's folder in the repository. */
  packPath?: string
}

/** How an installed skill compares with its source. */
export interface SkillUpstream {
  /** What the source has now; missing until it was read. */
  latest?: { commitSha: string; treeSha: string; checkedAt: string }
  updateAvailable: boolean
  /** The latest change was ignored by an admin. */
  ignored: boolean
  /** Edited here since it was installed or last updated: updating replaces those edits. */
  modifiedLocally: boolean
  /** The source no longer has it. */
  missing: boolean
  /** The source couldn't be read. */
  error?: string
}

/** An employee that loaded a skill recently. */
export interface SkillUse {
  employee: EmployeeSummary
  lastAt: string
  count: number
  lastSessionId?: string
}

/** A `GET /api/skills` row. */
export interface SkillListItem {
  skill: ApiRecord<SkillRecordData>
  /** The project of a project skill. */
  project: { id: string; name: string } | null
  /** The channel of a channel skill, with its name when known. */
  channel?: SkillChannel | null
  /**
   * A project skill with the same name as a company skill replaces it in that project's work; a channel skill
   * replaces a project or company skill of the same name in that channel.
   */
  overrides: { id: string; name: string } | null
  /** Employees that loaded it in the last 30 days, most recent first. */
  usedBy: SkillUse[]
  /** Who saved the current version. */
  updatedBy: { type: ApiActor['type']; id: string; name: string } | null
  /** For a skill installed from a public source: how it compares, as last read (null otherwise). */
  upstream: SkillUpstream | null
  /** Its folder in the skill tree, as employees read it (e.g. `/skills/release-notes`); null while it is switched off. */
  path?: string | null
}

/** One version of a skill, for its history. */
export interface SkillVersion {
  version: number
  op: 'create' | 'update' | 'delete'
  at: string
  actor: ApiActor & { name: string }
  changed: string[]
  data: SkillRecordData | null
}

/** `GET /api/skills/:id`. */
export interface SkillDetail extends SkillListItem {
  versions: SkillVersion[]
  /** Procedures that name it among their skills. */
  procedures: { id: string; name: string }[]
}

/** `POST /api/skills` body. */
export interface CreateSkillBody {
  name: string
  description: string
  whenToUse?: string
  body: string
  /** Default: company. */
  scope?: SkillScope
  /** For a channel skill only. Default: offered. */
  apply?: SkillApply
  files?: { path: string; content: string }[]
}

/** `PATCH /api/skills/:id` body. */
export interface UpdateSkillBody {
  name?: string
  description?: string
  whenToUse?: string
  body?: string
  scope?: SkillScope
  /** For a channel skill only (moving a skill out of a channel drops it). */
  apply?: SkillApply
  enabled?: boolean
  /** False: employees find it by searching instead of seeing it in their list. */
  listed?: boolean
  /** The version the edit is based on: 409 when it has changed since. */
  version?: number
}

// ─── Public skill sources ───────────────────────────────────────────────────
//
// Served by packages/server/src/knowledge/skill-sources.ts. Public GitHub repositories with skills
// (folders with a SKILL.md), as `npx skills add owner/repo` reads them. Everyone signed in browses;
// admins change the sources, install and update. Installed skills are external content.

/** A file of a public skill that isn't installed, and why (a symlink, a binary, too large…). */
export interface SkippedSkillFile {
  path: string
  reason: string
}

/** A skill a source offers. */
export interface CatalogSkill {
  /** `owner/repo@ref/path`: what preview and install take. */
  id: string
  source: string
  repo: string
  ref: string
  commitSha: string
  path: string
  treeSha: string
  name: string
  description: string
  whenToUse?: string
  files: { path: string; size: number }[]
  skipped: SkippedSkillFile[]
  url: string
  /** Its SKILL.md couldn't be read. */
  error?: string
  /** The same skill in other agents' folders of the repository (`.cursor/skills/x`…), listed once. */
  duplicates?: string[]
}

/** Where a catalog skill is installed here already. */
export interface CatalogInstall {
  skillId: string
  name: string
  project: { id: string; name: string } | null
  /** Installed for a channel. */
  channel?: SkillChannel
  updateAvailable: boolean
}

/** A catalog row: the skill and where it's installed. */
export interface CatalogItem extends CatalogSkill {
  installed: CatalogInstall[]
}

/** A configured source and how reading it went. */
export interface CatalogSourceInfo {
  source: string
  repo: string
  ref?: string
  path?: string
  commitSha?: string
  fetchedAt?: string
  count: number
  error?: string
  truncated?: boolean
}

/** `GET /api/skill-catalog`. */
export interface SkillCatalog {
  sources: CatalogSourceInfo[]
  skills: CatalogItem[]
}

/** `GET /api/skill-catalog/preview`: a skill with its instructions and the files it would install. */
export interface SkillPreview extends CatalogItem {
  body: string
  /** Text files, with their content (what installing stores). */
  content: { path: string; content: string }[]
}

/** `GET /api/skill-sources`. */
export interface SkillSourcesSettings {
  /** `owner/repo[@ref][/path]`, as configured (or the deployment default). */
  sources: string[]
  /** The deployment default (`SKILL_SOURCES`). */
  defaults: string[]
  /** Whether a GitHub token raises the rate limit (the value is never shown). */
  token: boolean
}

/** `POST /api/skill-catalog/install` body. */
export interface InstallSkillBody {
  /** A catalog id, `owner/repo[@ref]/path` or a GitHub folder URL. */
  ref: string
  /** Default: company. */
  scope?: SkillScope
  /** Another name, when the source's is taken here (for a pack: its folder name). */
  name?: string
  /** Install the folder as a pack: every skill under it, with the folders they share (templates…). */
  pack?: boolean
  /**
   * For a channel scope: which skill to apply always there (its instructions given to every run in the channel, the
   * channel's entry point). For a single skill `true`; for a pack the name of one of its skills.
   */
  alwaysApply?: boolean | string
}

/** One changed part of a skill: a field or a file. */
export interface SkillChange {
  /** `description`, `whenToUse`, `body`, or `file:<path>`. */
  field: string
  kind: 'changed' | 'added' | 'removed'
  lines: { op: ' ' | '-' | '+'; text: string }[]
}

/** `GET /api/skills/:id/upstream`: how it compares with its source, read now, and what updating changes. */
export interface SkillUpdateView {
  upstream: SkillUpstream
  /** Present when an update is available or ignored. */
  diff?: {
    commitSha: string
    treeSha: string
    url: string
    changes: SkillChange[]
    skipped: SkippedSkillFile[]
  }
}

/** The body a new skill starts from. */
export const SKILL_TEMPLATE = `## When to use

The kind of task this is for, and how to tell.

## How to do it

1. First step.
2. Second step.
3. Third step.

## Check before you finish

- What must be true when it's done.

## Pitfalls

- Mistakes people make, and how to avoid them.
`

/** A parsed `SKILL.md`: YAML front matter (`name`, `description`, `when_to_use`) and a markdown body. */
export interface ParsedSkill {
  name: string
  description: string
  whenToUse: string
  body: string
}

const unquote = (v: string) => {
  const t = v.trim()
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1)
  return t
}

/**
 * Reads a `SKILL.md` (the Claude skill format): front matter between `---` lines with `name` and
 * `description` (and optionally `when_to_use`), then the instructions. Without front matter the
 * first `# Heading` is the name and the first paragraph the description. Missing parts are ''.
 */
export function parseSkillMarkdown(text: string): ParsedSkill {
  const src = text.replace(/^﻿/, '').replace(/\r\n/g, '\n')
  const out: ParsedSkill = { name: '', description: '', whenToUse: '', body: src.trim() }
  const fm = /^---\n([\s\S]*?)\n---\n?/.exec(src)
  if (fm) {
    out.body = src.slice(fm[0].length).trim()
    let key = ''
    for (const line of fm[1]!.split('\n')) {
      const m = /^([A-Za-z_-]+):\s*(.*)$/.exec(line)
      if (m) {
        key = m[1]!.toLowerCase().replace(/-/g, '_')
        const value = unquote(m[2]!)
        if (key === 'name') out.name = value
        else if (key === 'description') out.description = value === '>' || value === '|' ? '' : value
        else if (key === 'when_to_use') out.whenToUse = value === '>' || value === '|' ? '' : value
      } else if (/^\s+\S/.test(line)) {
        // A folded or continued value.
        const more = line.trim()
        if (key === 'description') out.description = `${out.description} ${more}`.trim()
        else if (key === 'when_to_use') out.whenToUse = `${out.whenToUse} ${more}`.trim()
      }
    }
  }
  if (!out.name) {
    const h = /^#\s+(.+)$/m.exec(out.body)
    if (h) out.name = h[1]!.trim()
  }
  if (!out.description) {
    const para = out.body
      .split(/\n\s*\n/)
      .map((p) => p.trim())
      .find((p) => p && !p.startsWith('#'))
    if (para) out.description = para.replace(/\s+/g, ' ').slice(0, 200)
  }
  return out
}

/** A skill as a `SKILL.md`, the format `parseSkillMarkdown` reads. */
export function skillMarkdown(s: { name: string; description: string; whenToUse?: string; body: string }): string {
  const q = (v: string) => (/[:#'"\n]|^\s|\s$/.test(v) ? JSON.stringify(v.replace(/\s+/g, ' ')) : v)
  const lines = ['---', `name: ${q(s.name)}`, `description: ${q(s.description)}`]
  if (s.whenToUse?.trim()) lines.push(`when_to_use: ${q(s.whenToUse.trim())}`)
  lines.push('---', '', s.body.trim(), '')
  return lines.join('\n')
}

// ─── People ─────────────────────────────────────────────────────────────────

export type PersonType = 'person' | 'ai' | 'agent'

/** Kind `contact`, with the fields the people pages use. */
export interface PersonRecordData extends Record<string, unknown> {
  name: string
  kind?: PersonType
  email?: string
  role?: string
  team?: string
  manager?: string
  handles?: { system: string; id: string }[]
  permissions?: string
  bio?: string
  access?: Access
  status?: 'active' | 'left'
  /** Set when an admin deactivated them: they can't sign in. */
  deactivatedAt?: string
  deactivatedBy?: string
  /** A local agent: the person it acts for. */
  sponsor?: string
  /** A local agent: connected to the harness's MCP server right now. */
  online?: boolean
  /** Where learned fields and bio notes came from (read `PersonDetail.learned`, which leaves out stale ones). */
  learned?: unknown[]
  /** Their profile picture: a public https image URL (Slack's), shown with `referrerPolicy="no-referrer"`. */
  avatarUrl?: string
  /** Where the picture comes from: an integration (`slack`), or `admin` when an admin set or hid it. */
  avatarSource?: string
  /** When it was last read from the integration. */
  avatarFetchedAt?: string
}

/** `GET /api/people/avatars`: profile picture URLs by contact id (only contacts that have one). */
export type PersonAvatars = Record<string, string>

/** A `GET /api/people` row. */
export interface PersonItem {
  contact: ApiRecord<PersonRecordData>
  type: PersonType
  /** For AI employees: their employee record (their page is `/employees/<id>`). */
  employeeId?: string
  /** Sign-in access for people; null for AI employees and agents (they never sign in). */
  access: Access | null
  /** Found through an integration (e.g. Slack) and not given access yet: can't sign in until an admin grants it. */
  noAccess?: boolean
  /** Deactivated by an admin: can't sign in, history kept. */
  deactivated: boolean
  /** Their last sign-in (a link or the identity provider). Shown to admins and to the person themselves, else null. */
  lastSignInAt: string | null
  /** When their sign-in was last used. Same visibility as `lastSignInAt`. */
  lastSeenAt: string | null
  projects: { id: string; name: string; roles: string[] }[]
  /** A local agent's sponsor. */
  sponsor: { contactId: string; name: string } | null
}

/** `GET /api/people/:id`. */
export interface PersonDetail extends PersonItem {
  manager: KnowledgePerson | null
  /** People whose manager they are. */
  reports: KnowledgePerson[]
  /** How many memories are about them (only when the viewer may see them: themselves or an admin; else null). */
  memoriesAbout: number | null
  /** Their API tokens (admins, or themselves; else null). */
  tokens: ApiToken[] | null
  /** Whether the viewer may edit their profile, and change their access or deactivate them. */
  canEdit: boolean
  canAdmin: boolean
  /** What AI employees learned about them that still holds: fields as they are now, bio notes still in the bio. */
  learned: PersonLearnedFact[]
  /** Pending suggestions from AI employees for fields that already have a value, newest first (people only). */
  suggestions: PersonSuggestion[]
  /** Whether the viewer may accept or reject them: an admin, or the person themself. */
  canReview: boolean
}

/** A field or bio note an AI employee learned, and from where. */
export interface PersonLearnedFact {
  field: 'role' | 'team' | 'manager' | 'bio'
  /** The value (a contact id for `manager`; the note for `bio`). */
  value: string
  /** For `manager`: the manager's name. */
  valueLabel?: string
  employee: { employeeId: string; name: string }
  /** Where it was learned: a message, thread or ticket reference, or a one-line quote. */
  source: string
  at: string
  /** For a bio note: the line in the bio. */
  line?: string
  /** Who accepted it, when it was a suggestion. */
  acceptedBy?: KnowledgePerson | null
  acceptedAt?: string
}

/** A change an AI employee proposed to a field that already has a value. */
export interface PersonSuggestion {
  id: string
  field: 'role' | 'team' | 'manager'
  current: string | null
  proposed: string
  /** For `manager`: the names of the current and proposed manager. */
  currentLabel?: string
  proposedLabel?: string
  employee: { employeeId: string; name: string }
  source: string
  /** When it was last suggested, and how many times. */
  suggestedAt: string
  times: number
}

/** `GET /api/people` query. */
export interface PeopleQuery {
  text?: string
  type?: PersonType
  access?: Access
  team?: string
  /** Include deactivated people. Default true. */
  deactivated?: boolean
  /** Only those connected right now (local agents: `type: 'agent'`). */
  online?: boolean
}

/** A handle in another system: Slack user id, GitLab username, Linear id. */
export interface PersonHandle {
  system: string
  id: string
}

/** `POST /api/people` (admins). */
export interface CreatePersonBody {
  name: string
  email?: string
  /** Default viewer. */
  access?: Access
  role?: string
  team?: string
  manager?: string
  handles?: PersonHandle[]
  /** Also make a one-time sign-in link (and DM it on Slack when they have a Slack handle and Slack is set up). */
  sendSignInLink?: boolean
  /** A repeated key returns the first person instead of adding another. */
  idempotencyKey?: string
}

/** `PATCH /api/people/:id`. `access` needs an admin. Null clears a field. */
export interface UpdatePersonBody {
  name?: string
  email?: string | null
  role?: string | null
  team?: string | null
  manager?: string | null
  handles?: PersonHandle[]
  access?: Access
  /**
   * Admins: the profile picture. Null hides it, a URL (https, Slack's image CDN) replaces it; either way it's
   * no longer read from Slack.
   */
  avatarUrl?: string | null
  /** Admins: go back to the picture from Slack (read again now). */
  avatarSync?: true
  version?: number
}

/** A one-time sign-in link, and whether it was sent. */
export interface SignInLinkResult {
  url: string
  expiresAt: string
  /** `slack` when it was sent as a Slack DM; null when it's only shown here. */
  sentVia: 'slack' | null
  /** Why it wasn't sent, in plain words (no Slack handle, Slack not set up, Slack refused). */
  notSent?: string
}

/** `POST /api/people` → the person, and their sign-in link when asked for. */
export interface CreatedPerson {
  created: boolean
  person: PersonDetail
  signInLink?: SignInLinkResult
}

/** The routes of this section (merged into `ROUTES`). */
export const KNOWLEDGE_ROUTES = {
  listMemories: ['GET', '/api/memories'],
  getMemory: ['GET', '/api/memories/:id'],
  createMemory: ['POST', '/api/memories'],
  updateMemory: ['PATCH', '/api/memories/:id'],
  verifyMemory: ['POST', '/api/memories/:id/verify'],
  forgetMemory: ['DELETE', '/api/memories/:id'],
  restoreMemory: ['POST', '/api/memories/:id/restore'],
  listSkills: ['GET', '/api/skills'],
  getSkill: ['GET', '/api/skills/:id'],
  createSkill: ['POST', '/api/skills'],
  updateSkill: ['PATCH', '/api/skills/:id'],
  restoreSkill: ['POST', '/api/skills/:id/restore'],
  deleteSkill: ['DELETE', '/api/skills/:id'],
  skillUpstream: ['GET', '/api/skills/:id/upstream'],
  updateSkillFromSource: ['POST', '/api/skills/:id/upstream/update'],
  ignoreSkillUpdate: ['POST', '/api/skills/:id/upstream/ignore'],
  skillSources: ['GET', '/api/skill-sources'],
  setSkillSources: ['PUT', '/api/skill-sources'],
  skillCatalog: ['GET', '/api/skill-catalog'],
  refreshSkillCatalog: ['POST', '/api/skill-catalog/refresh'],
  inspectSkillSource: ['GET', '/api/skill-catalog/inspect'],
  previewCatalogSkill: ['GET', '/api/skill-catalog/preview'],
  installCatalogSkill: ['POST', '/api/skill-catalog/install'],
  skillPacks: ['GET', '/api/skill-packs'],
  previewSkillPack: ['POST', '/api/skill-packs/preview'],
  installSkillPack: ['POST', '/api/skill-packs'],
  deleteSkillPack: ['DELETE', '/api/skill-packs/:id'],
  skillChannels: ['GET', '/api/skill-channels'],
  listPeople: ['GET', '/api/people'],
  personAvatars: ['GET', '/api/people/avatars'],
  getPerson: ['GET', '/api/people/:id'],
  createPerson: ['POST', '/api/people'],
  updatePerson: ['PATCH', '/api/people/:id'],
  personSignInLink: ['POST', '/api/people/:id/sign-in-link'],
  deactivatePerson: ['POST', '/api/people/:id/deactivate'],
  reactivatePerson: ['POST', '/api/people/:id/reactivate'],
  acceptPersonSuggestion: ['POST', '/api/people/:id/suggestions/:suggestionId/accept'],
  rejectPersonSuggestion: ['POST', '/api/people/:id/suggestions/:suggestionId/reject'],
} as const

/** The client methods of this section (part of `ApiClient`). */
export interface KnowledgeApi {
  /** `GET /api/memories?text=&employeeId=&kind=&about=&taughtBy=&sessionId=&mine=&sort=&limit=&offset=` → memories the viewer may see, with facets. */
  memories(q?: MemoryListQuery): Promise<MemoryPage>
  /** `GET /api/memories/:id` → the memory with its history (404 when the viewer may not see it). */
  memory(id: string): Promise<MemoryDetail>
  /** `POST /api/memories` → 201 with the memory, or 200 when it updated one with the same summary (members). */
  createMemory(body: CreateMemoryBody): Promise<CreatedMemory>
  /** `PATCH /api/memories/:id` → the memory. With `note` it's a correction (anyone about themselves; members). */
  updateMemory(id: string, body: UpdateMemoryBody): Promise<MemoryDetail>
  /** `POST /api/memories/:id/verify` → the memory, confirmed still true now. */
  verifyMemory(id: string): Promise<MemoryDetail>
  /** `DELETE /api/memories/:id` → 204: forgotten, for good. */
  forgetMemory(id: string): Promise<void>
  /** `POST /api/memories/:id/restore` → the memory, back in recall after it was archived (e.g. by dreaming). */
  restoreMemory(id: string): Promise<MemoryDetail>

  /** `GET /api/skills?text=&disabled=` → every skill, company ones first, then by project and name. */
  skills(q?: { text?: string; disabled?: boolean }): Promise<SkillListItem[]>
  /** `GET /api/skills/:id` → the skill, its versions, usage and the procedures that name it. */
  skill(id: string): Promise<SkillDetail>
  /** `POST /api/skills` → 201 with the skill (members). 409 when the name is taken in that scope. */
  createSkill(body: CreateSkillBody): Promise<SkillDetail>
  /** `PATCH /api/skills/:id` → the skill; every save is a version (members). */
  updateSkill(id: string, body: UpdateSkillBody): Promise<SkillDetail>
  /** `POST /api/skills/:id/restore` body `{ version }` → the skill, with that version's text as a new version (members). */
  restoreSkill(id: string, version: number): Promise<SkillDetail>
  /** `DELETE /api/skills/:id` → 204 (members). */
  deleteSkill(id: string): Promise<void>
  /** `GET /api/skills/:id/upstream` → how an installed skill compares with its source now, with the diff of an update. */
  skillUpstream(id: string): Promise<SkillUpdateView>
  /** `POST /api/skills/:id/upstream/update` body `{ confirm? }` → the skill, updated as a new version (admins). 409 when modified here and not confirmed. */
  updateSkillFromSource(id: string, opts?: { confirm?: boolean }): Promise<SkillDetail>
  /** `POST /api/skills/:id/upstream/ignore` → the skill; the source's current change isn't offered any more (admins). */
  ignoreSkillUpdate(id: string): Promise<SkillDetail>
  /** `GET /api/skill-sources` → the public skill sources. */
  skillSources(): Promise<SkillSourcesSettings>
  /** `PUT /api/skill-sources` body `{ sources }` → the sources (admins). An empty list turns the catalog off. */
  setSkillSources(sources: string[]): Promise<SkillSourcesSettings>
  /** `GET /api/skill-catalog?text=&source=` → the skills the sources offer (read at most hourly). */
  skillCatalog(q?: { text?: string; source?: string }): Promise<SkillCatalog>
  /** `POST /api/skill-catalog/refresh` → the catalog read again now (admins). */
  refreshSkillCatalog(): Promise<SkillCatalog>
  /** `GET /api/skill-catalog/inspect?ref=` → the skills at any `owner/repo[@ref][/path]` or GitHub URL. */
  inspectSkillSource(ref: string): Promise<CatalogItem[]>
  /** `GET /api/skill-catalog/preview?ref=` → one skill with its instructions and files. */
  previewCatalogSkill(ref: string): Promise<SkillPreview>
  /** `POST /api/skill-catalog/install` → 201 with the installed skill (admins). 409 when the name is taken in that scope. */
  installCatalogSkill(body: InstallSkillBody): Promise<SkillDetail>
  /** `GET /api/skill-packs` → the packs of skills, uploaded or from a public repository. */
  skillPacks(): Promise<SkillPackInfo[]>
  /** `POST /api/skill-packs/preview` → what a zip holds and what in it won't work here (admins). Nothing is stored. */
  previewSkillPack(file: Blob, opts?: { packId?: string }): Promise<SkillPackPreview>
  /** `POST /api/skill-packs` → the zip installed, or with `packId` as that pack's new version (admins). */
  installSkillPack(file: Blob, opts?: InstallSkillPackOptions): Promise<SkillPackInfo>
  /** `DELETE /api/skill-packs/:id`: the pack and every skill of it (admins). */
  deleteSkillPack(id: string): Promise<void>
  /** `GET /api/skill-channels` → the channels a channel skill can be for (harness channels, Slack and Telegram ones seen), with names. */
  skillChannels(): Promise<SkillChannel[]>

  /** `GET /api/people?text=&type=&access=&team=&deactivated=` → people, AI employees and agents, by name. */
  people(q?: PeopleQuery): Promise<PersonItem[]>
  /** `GET /api/people/avatars` → profile picture URLs by contact id (only those with one). */
  personAvatars(): Promise<PersonAvatars>
  /** `GET /api/people/:id` → the person with their manager, reports, memories count and tokens. */
  person(id: string): Promise<PersonDetail>
  /** `POST /api/people` → 201 with the person (admins), and a sign-in link when `sendSignInLink`. 409 for a taken email or handle. */
  createPerson(body: CreatePersonBody): Promise<CreatedPerson>
  /** `PATCH /api/people/:id` → the person (members edit the profile; access needs an admin). */
  updatePerson(id: string, body: UpdatePersonBody): Promise<PersonDetail>
  /** `POST /api/people/:id/sign-in-link` body `{ send? }` → a one-time link, DMed on Slack when possible and `send` isn't false (admins). */
  personSignInLink(id: string, opts?: { send?: boolean }): Promise<SignInLinkResult>
  /** `POST /api/people/:id/deactivate` → the person: they can't sign in, their sign-ins and tokens are revoked (admins). */
  deactivatePerson(id: string): Promise<PersonDetail>
  /** `POST /api/people/:id/reactivate` → the person, able to sign in again with a new link (admins). */
  reactivatePerson(id: string): Promise<PersonDetail>
  /** `POST /api/people/:id/suggestions/:suggestionId/accept` → the person, with the suggested value applied (admins, or the person themself). */
  acceptPersonSuggestion(id: string, suggestionId: string): Promise<PersonDetail>
  /** `POST /api/people/:id/suggestions/:suggestionId/reject` → the person, the suggestion dismissed (admins, or the person themself). */
  rejectPersonSuggestion(id: string, suggestionId: string): Promise<PersonDetail>
}

type Call = <T>(
  route: keyof typeof KNOWLEDGE_ROUTES,
  params?: Record<string, string>,
  query?: Record<string, string | number | boolean | undefined | null>,
  body?: unknown,
) => Promise<T>

/** A zip with its options, as `/api/skill-packs` takes them. */
function packForm(file: Blob, options: object): FormData {
  const form = new FormData()
  form.set('file', file, (file as { name?: string }).name ?? 'pack.zip')
  form.set('options', JSON.stringify(options))
  return form
}

/** The `KnowledgeApi` part of `createApiClient`. `postForm` posts a multipart form. */
export function knowledgeMethods(call: Call, postForm: <T>(path: string, form: FormData) => Promise<T>): KnowledgeApi {
  return {
    memories: (q = {}) => call('listMemories', undefined, { ...q }),
    memory: (id) => call('getMemory', { id }),
    createMemory: (body) => call('createMemory', undefined, undefined, body),
    updateMemory: (id, body) => call('updateMemory', { id }, undefined, body),
    verifyMemory: (id) => call('verifyMemory', { id }, undefined, {}),
    forgetMemory: (id) => call('forgetMemory', { id }),
    restoreMemory: (id) => call('restoreMemory', { id }, undefined, {}),
    skills: (q = {}) => call('listSkills', undefined, { ...q }),
    skill: (id) => call('getSkill', { id }),
    createSkill: (body) => call('createSkill', undefined, undefined, body),
    updateSkill: (id, body) => call('updateSkill', { id }, undefined, body),
    restoreSkill: (id, version) => call('restoreSkill', { id }, undefined, { version }),
    deleteSkill: (id) => call('deleteSkill', { id }),
    skillUpstream: (id) => call('skillUpstream', { id }),
    updateSkillFromSource: (id, opts = {}) => call('updateSkillFromSource', { id }, undefined, opts),
    ignoreSkillUpdate: (id) => call('ignoreSkillUpdate', { id }, undefined, {}),
    skillSources: () => call('skillSources'),
    setSkillSources: (sources) => call('setSkillSources', undefined, undefined, { sources }),
    skillCatalog: (q = {}) => call('skillCatalog', undefined, { ...q }),
    refreshSkillCatalog: () => call('refreshSkillCatalog', undefined, undefined, {}),
    inspectSkillSource: (ref) => call('inspectSkillSource', undefined, { ref }),
    previewCatalogSkill: (ref) => call('previewCatalogSkill', undefined, { ref }),
    installCatalogSkill: (body) => call('installCatalogSkill', undefined, undefined, body),
    skillPacks: () => call('skillPacks'),
    previewSkillPack: (file, o = {}) => postForm(KNOWLEDGE_ROUTES.previewSkillPack[1], packForm(file, o)),
    installSkillPack: (file, o = {}) => postForm(KNOWLEDGE_ROUTES.installSkillPack[1], packForm(file, o)),
    deleteSkillPack: (id) => call('deleteSkillPack', { id }),
    skillChannels: () => call('skillChannels'),
    people: (q = {}) => call('listPeople', undefined, { ...q }),
    personAvatars: () => call('personAvatars'),
    person: (id) => call('getPerson', { id }),
    createPerson: (body) => call('createPerson', undefined, undefined, body),
    updatePerson: (id, body) => call('updatePerson', { id }, undefined, body),
    personSignInLink: (id, opts = {}) => call('personSignInLink', { id }, undefined, opts),
    deactivatePerson: (id) => call('deactivatePerson', { id }, undefined, {}),
    reactivatePerson: (id) => call('reactivatePerson', { id }, undefined, {}),
    acceptPersonSuggestion: (id, suggestionId) => call('acceptPersonSuggestion', { id, suggestionId }, undefined, {}),
    rejectPersonSuggestion: (id, suggestionId) => call('rejectPersonSuggestion', { id, suggestionId }, undefined, {}),
  }
}
