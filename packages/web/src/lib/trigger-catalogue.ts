import type { ApiEvent, Json } from '@mp/api'
import { globMatch } from './trigger-explore.ts'

/**
 * The trigger builder's catalogue (docs/spec.md, Web UI › Triggers): for each integration, the events a trigger can
 * wait for, in words ("A message is posted in…"), the event type behind each, and what narrows it (a Slack
 * channel, a GitLab project, a Linear team, a person). `buildMatch` turns the choices into the trigger's match;
 * `matchesEvent` replays a match on past events for the builder's preview.
 */

/** What a scope picker picks, and where its value goes in the match. */
export type ScopeKind =
  | 'slack-channel'
  | 'chat-channel'
  | 'gitlab-project'
  | 'github-repo'
  | 'linear-team'
  | 'person'
  | 'telegram-chat'

export interface ScopeSpec {
  kind: ScopeKind
  /** The picker's label: "Channel", "Project". */
  label: string
  placeholder: string
  /** Leaving it empty means "anywhere". */
  optional: boolean
}

export interface EventChoice {
  key: string
  /** The sentence the picker shows: "A message is posted in…". */
  phrase: string
  /** The event type it matches (a glob for a family, e.g. `issue.*`). */
  type: string
  scope?: ScopeSpec
}

export interface SourceChoice {
  /** The integration's name (`slack`), `chat`, or `custom`. */
  key: string
  label: string
  /** The events' source. Empty for `custom` (typed in). */
  source: string
  /** Set up per employee (`GET /api/employees/:id/integrations`), or always there (chat, custom). */
  integration: boolean
  events: EventChoice[]
}

const channel = (optional = true): ScopeSpec => ({
  kind: 'slack-channel',
  label: 'Channel',
  placeholder: 'Any channel',
  optional,
})
const project: ScopeSpec = { kind: 'gitlab-project', label: 'Project', placeholder: 'Any project', optional: true }
const repo: ScopeSpec = { kind: 'github-repo', label: 'Repository', placeholder: 'Any repository', optional: true }
const team: ScopeSpec = { kind: 'linear-team', label: 'Team', placeholder: 'Any team', optional: true }
const person = (placeholder: string): ScopeSpec => ({ kind: 'person', label: 'Person', placeholder, optional: false })

export const CATALOGUE: SourceChoice[] = [
  {
    key: 'slack',
    label: 'Slack',
    source: 'integration:slack',
    integration: true,
    events: [
      { key: 'posted', phrase: 'A message is posted in…', type: 'message.posted', scope: channel() },
      { key: 'mentioned', phrase: 'The employee is mentioned in…', type: 'message.mentioned', scope: channel() },
      { key: 'replied', phrase: 'Someone replies in a thread in…', type: 'message.replied', scope: channel() },
      { key: 'direct', phrase: 'Someone sends it a direct message', type: 'message.direct' },
      { key: 'reaction', phrase: 'A reaction is added in…', type: 'reaction.added', scope: channel() },
    ],
  },
  {
    key: 'chat',
    label: 'Harness chat',
    source: 'chat',
    integration: false,
    events: [
      {
        key: 'posted',
        phrase: 'A message is posted in…',
        type: 'message.posted',
        scope: { kind: 'chat-channel', label: 'Channel', placeholder: 'Pick a channel', optional: false },
      },
      {
        key: 'replied',
        phrase: 'Someone replies in a thread in…',
        type: 'message.replied',
        scope: { kind: 'chat-channel', label: 'Channel', placeholder: 'Any channel', optional: true },
      },
    ],
  },
  {
    key: 'gitlab',
    label: 'GitLab',
    source: 'integration:gitlab',
    integration: true,
    events: [
      { key: 'assigned', phrase: 'An issue is assigned to…', type: 'issue.*', scope: person('GitLab username') },
      { key: 'issue-opened', phrase: 'An issue is opened in…', type: 'issue.opened', scope: project },
      { key: 'mr-opened', phrase: 'A merge request is opened in…', type: 'merge_request.opened', scope: project },
      { key: 'mr-merged', phrase: 'A merge request is merged in…', type: 'merge_request.merged', scope: project },
      { key: 'pipeline', phrase: 'A pipeline fails in…', type: 'pipeline.failed', scope: project },
      { key: 'job', phrase: 'A CI job fails in…', type: 'job.failed', scope: project },
      { key: 'comment', phrase: 'Someone comments in…', type: 'comment.created', scope: project },
    ],
  },
  {
    key: 'github',
    label: 'GitHub',
    source: 'integration:github',
    integration: true,
    events: [
      { key: 'assigned', phrase: 'An issue is assigned to…', type: 'issue.assigned', scope: person('GitHub login') },
      { key: 'issue-opened', phrase: 'An issue is opened in…', type: 'issue.opened', scope: repo },
      { key: 'pr-opened', phrase: 'A pull request is opened in…', type: 'pull_request.opened', scope: repo },
      { key: 'pipeline', phrase: 'A workflow run fails in…', type: 'pipeline.failed', scope: repo },
      { key: 'job', phrase: 'A CI job fails in…', type: 'job.failed', scope: repo },
      { key: 'comment', phrase: 'Someone comments in…', type: 'comment.created', scope: repo },
    ],
  },
  {
    key: 'linear',
    label: 'Linear',
    source: 'integration:linear',
    integration: true,
    events: [
      { key: 'created', phrase: 'An issue is created in…', type: 'issue.created', scope: team },
      { key: 'assigned', phrase: 'An issue is assigned to…', type: 'issue.assigned', scope: person('Name or email') },
      { key: 'state', phrase: 'An issue changes status in…', type: 'issue.state_changed', scope: team },
      { key: 'labeled', phrase: 'An issue is labelled in…', type: 'issue.labeled', scope: team },
      { key: 'comment', phrase: 'Someone comments on an issue', type: 'comment.created' },
    ],
  },
  {
    key: 'telegram',
    label: 'Telegram',
    source: 'integration:telegram',
    integration: true,
    events: [
      { key: 'direct', phrase: 'Someone sends it a direct message', type: 'message.direct' },
      { key: 'mentioned', phrase: 'It is mentioned in a group', type: 'message.mentioned' },
      {
        key: 'posted',
        phrase: 'A message is posted in…',
        type: 'message.posted',
        scope: { kind: 'telegram-chat', label: 'Group', placeholder: 'Any group', optional: true },
      },
    ],
  },
  {
    key: 'whatsapp',
    label: 'WhatsApp',
    source: 'integration:whatsapp',
    integration: true,
    events: [{ key: 'direct', phrase: 'Someone it knows sends it a message', type: 'message.direct' }],
  },
  {
    key: 'custom',
    label: 'Something else',
    source: '',
    integration: false,
    events: [{ key: 'custom', phrase: 'An event of a source and type I name', type: '' }],
  },
]

export const sourceChoice = (key: string) => CATALOGUE.find((c) => c.key === key)

/** The catalogue entries for a source and type (a draft from an unmatched event), or null when it isn't listed. */
export function choiceFor(source: string | undefined, type: string | undefined): { source: string; event: string } | null {
  if (!source) return null
  const bare = source.replace(/^(mcp|integration):/, '')
  const src = CATALOGUE.find((c) => c.source === source || (c.integration && c.key === bare))
  if (!src) return null
  const ev = src.events.find((e) => e.type === type) ?? (type ? null : src.events[0])
  return ev ? { source: src.key, event: ev.key } : null
}

/** A trigger's match, as `POST /api/records/trigger` takes it. */
export interface BuiltMatch {
  source: string
  type: string
  where?: Record<string, Json>
  filter?: Json
}

/** A scope value from a picker: what is stored, and how it reads. */
export interface ScopeValue {
  value: string
  label: string
}

const SLACK_ID = /^[CGD][A-Z0-9]{6,}$/

/** The match fields one scope value adds. */
export function scopeMatch(kind: ScopeKind, raw: string, type: string): Pick<BuiltMatch, 'where' | 'filter'> {
  const v = raw.trim()
  if (!v) return {}
  switch (kind) {
    case 'slack-channel':
      return SLACK_ID.test(v) ? { where: { 'payload.channel': v } } : { where: { 'payload.channel_name': v.replace(/^#/, '') } }
    case 'chat-channel':
      return { where: { 'payload.channelId': v } }
    case 'gitlab-project':
      return { where: { 'payload.project': v } }
    case 'github-repo':
      return { where: { 'payload.repo': v } }
    case 'linear-team':
      return { where: { 'payload.team': v.toUpperCase() } }
    case 'telegram-chat':
      return { where: { 'payload.chat_title': v } }
    case 'person': {
      const who = v.replace(/^@/, '')
      // GitLab lists assignees' usernames; GitHub names the one assigned; Linear has a name and an email.
      if (type === 'issue.*') return { filter: { 'payload.assignees': who } }
      if (type === 'issue.assigned' && who.includes('@'))
        return { filter: { $or: [{ 'payload.assignee.email': who }, { 'payload.assignee.name': who }] } }
      return {
        filter: { $or: [{ 'payload.assignee': who }, { 'payload.assignee.name': who }, { 'payload.assignee.login': who }] },
      }
    }
  }
}

/** The whole match: the source and type, the scope, and the raw `field = value` filters from Advanced. */
export function buildMatch(
  source: string,
  type: string,
  scope: { kind: ScopeKind; value: string } | null,
  extraWhere: Record<string, Json> = {},
): BuiltMatch {
  const s = scope ? scopeMatch(scope.kind, scope.value, type) : {}
  const where = { ...(s.where ?? {}), ...extraWhere }
  return {
    source: source.trim(),
    type: type.trim(),
    ...(Object.keys(where).length ? { where } : {}),
    ...(s.filter !== undefined ? { filter: s.filter } : {}),
  }
}

/** A dot path into an event (`payload.channel`, `subject.id`): the event's data, then the record itself. */
function at(e: ApiEvent, path: string): unknown {
  let cur: unknown = e.data
  for (const k of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[k]
  }
  return cur
}

/** `where` semantics: scalars equal, objects partially, arrays exactly. */
function deepMatch(actual: unknown, expected: unknown): boolean {
  if (expected === null || typeof expected !== 'object') return actual === expected || (expected === null && actual === undefined)
  if (Array.isArray(expected)) return JSON.stringify(actual) === JSON.stringify(expected)
  if (!actual || typeof actual !== 'object') return false
  return Object.entries(expected).every(([k, v]) => deepMatch((actual as Record<string, unknown>)[k], v))
}

/** The part of MongoDB-style filters the builder writes: equality (an array field contains the value) and `$or`/`$and`. */
function filterMatch(e: ApiEvent, f: Json): boolean {
  if (!f || typeof f !== 'object' || Array.isArray(f)) return true
  return Object.entries(f).every(([k, v]) => {
    if (k === '$or') return Array.isArray(v) && v.some((x) => filterMatch(e, x))
    if (k === '$and') return Array.isArray(v) && v.every((x) => filterMatch(e, x))
    const got = at(e, k)
    if (v !== null && typeof v === 'object') return true // operators the builder doesn't write: let the server decide
    return Array.isArray(got) ? got.includes(v) : got === v
  })
}

/** Whether a past event would have fired a trigger with this match (the builder's preview). */
export function matchesEvent(m: BuiltMatch, e: ApiEvent): boolean {
  if (m.source && !globMatch(m.source, e.data.source)) return false
  if (m.type && !globMatch(m.type, e.data.type)) return false
  for (const [path, v] of Object.entries(m.where ?? {})) if (!deepMatch(at(e, path), v)) return false
  return m.filter === undefined || filterMatch(e, m.filter)
}

/** Scope values seen on past events (channels, projects, teams), most frequent first, for the picker. */
export function seenScopes(kind: ScopeKind, events: ApiEvent[]): ScopeValue[] {
  const counts = new Map<string, ScopeValue & { n: number }>()
  for (const e of events) {
    const p = (e.data.payload ?? {}) as Record<string, unknown>
    const str = (x: unknown) => (typeof x === 'string' && x ? x : undefined)
    let hit: ScopeValue | undefined
    if (kind === 'slack-channel') {
      const id = str(p.channel)
      const name = str(p.channel_name)
      if (id && p.channel_type !== 'im') hit = { value: id, label: name ? `#${name}` : id }
    } else if (kind === 'gitlab-project') {
      const v = str(p.project)
      if (v) hit = { value: v, label: v }
    } else if (kind === 'github-repo') {
      const v = str(p.repo)
      if (v) hit = { value: v, label: v }
    } else if (kind === 'linear-team') {
      const v = str(p.team)
      if (v) hit = { value: v, label: v }
    } else if (kind === 'telegram-chat') {
      const v = str(p.chat_title)
      if (v) hit = { value: v, label: v }
    }
    if (!hit) continue
    const c = counts.get(hit.value) ?? { ...hit, n: 0 }
    c.n++
    counts.set(hit.value, c)
  }
  const out = [...counts.values()].sort((a, b) => b.n - a.n)
  // Two channels with one name (another workspace, a renamed one): tell them apart by their id.
  const seen = new Map<string, number>()
  for (const o of out) seen.set(o.label, (seen.get(o.label) ?? 0) + 1)
  return out.map(({ value, label }) => ({ value, label: (seen.get(label) ?? 0) > 1 ? `${label} · ${value}` : label }))
}

/** A name for the trigger from what was picked: "Slack: a message is posted in #deploys". */
export function suggestName(src: SourceChoice | undefined, ev: EventChoice | undefined, scope: ScopeValue | null): string {
  if (!src || !ev || src.key === 'custom') return ''
  const phrase = ev.phrase.replace(/…$/, '').replace(/^./, (c) => c.toLowerCase())
  if (!ev.phrase.endsWith('…')) return `${src.label}: ${phrase}`
  return `${src.label}: ${scope ? `${phrase} ${scope.label}` : phrase.replace(/ (in|to)$/, '')}`
}
