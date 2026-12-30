import { eventLabel, sourceLabel } from './glossary.ts'
import type {
  ApiEvent,
  EventDetail,
  EventGroupsQuery,
  EventListQuery,
  EventOutcome,
  EventSummaryQuery,
  Json,
  TriggerRange,
} from '@mp/api'
import { NOISE_TYPES } from '@mp/api'
import { routingOutcome } from '@/lib/routing.ts'
import { RANGES } from '@/lib/trigger-explore.ts'

/**
 * The Events page's state and the pure logic behind it: what the URL says is shown (so a view can be shared), the
 * API queries it makes, what happened to an event in words, and the payload as it may be shown.
 */

/** Which events the list shows: every outcome, or one. */
export type OutcomeFilter = 'all' | EventOutcome

export const OUTCOME_FILTERS: OutcomeFilter[] = ['all', 'session', 'trigger', 'unmatched', 'nowhere', 'pending']

export const OUTCOME_LABEL: Record<OutcomeFilter, string> = {
  all: 'All events',
  session: 'Handled by a session',
  trigger: 'Fired a trigger',
  unmatched: 'Went to intake',
  nowhere: 'Delivered to nobody',
  pending: 'Waiting',
}

/** Everything the page shows that a link should keep. */
export interface EventView {
  range: TriggerRange
  outcome: OutcomeFilter
  source: string
  type: string
  /** Handled by a session of this employee. */
  employee: string
  q: string
  /** A subject key (`slack:C…/…`), or `none` for events without one. */
  subject: string
  /** One bucket of the chart (its ISO start): the list shows only that hour or day. */
  at: string
  /** Events of a thread, issue or merge request as one row. */
  group: boolean
  /** Groups with the most events first (else newest activity first). */
  busy: boolean
  /** Reactions and what went to nobody are shown too. */
  noise: boolean
  /** The selected event (the detail panel). */
  event: string
  page: number
}

export const DEFAULT_VIEW: EventView = {
  range: '7d',
  outcome: 'all',
  source: '',
  type: '',
  employee: '',
  q: '',
  subject: '',
  at: '',
  group: false,
  busy: false,
  noise: false,
  event: '',
  page: 0,
}

/** Rows per page of the list (events or groups). */
export const PAGE_SIZE = 50

const int = (v: string | null) => {
  const n = Number(v)
  return Number.isInteger(n) && n > 0 ? n : 0
}

export function readView(p: URLSearchParams): EventView {
  const range = p.get('range') as TriggerRange | null
  const outcome = p.get('outcome') as OutcomeFilter | null
  const at = p.get('at') ?? ''
  return {
    range: range && RANGES.some((r) => r.key === range) ? range : DEFAULT_VIEW.range,
    outcome: outcome && OUTCOME_FILTERS.includes(outcome) ? outcome : DEFAULT_VIEW.outcome,
    source: p.get('source') ?? '',
    type: p.get('type') ?? '',
    employee: p.get('employee') ?? '',
    q: p.get('q') ?? '',
    subject: p.get('subject') ?? '',
    at: at && !Number.isNaN(Date.parse(at)) ? at : '',
    group: p.get('group') === 'thread',
    busy: p.get('sort') === 'busy',
    noise: p.get('noise') === '1',
    event: p.get('event') ?? '',
    page: int(p.get('page')),
  }
}

/** The view as URL parameters, leaving out what is the default (so plain `/events` stays plain). */
export function writeView(v: EventView, keep?: URLSearchParams): URLSearchParams {
  const out = new URLSearchParams()
  // Parameters this page doesn't own (e.g. the assistant's) survive.
  for (const [k, val] of keep ?? []) if (!(k in DEFAULT_VIEW) && k !== 'sort') out.set(k, val)
  const set = (k: keyof EventView, s: string) => {
    if (s) out.set(k, s)
  }
  if (v.range !== DEFAULT_VIEW.range) set('range', v.range)
  if (v.outcome !== DEFAULT_VIEW.outcome) set('outcome', v.outcome)
  set('source', v.source)
  set('type', v.type)
  set('employee', v.employee)
  set('q', v.q)
  set('subject', v.subject)
  set('at', v.at)
  if (v.group) set('group', 'thread')
  if (v.busy) out.set('sort', 'busy')
  if (v.noise) set('noise', '1')
  set('event', v.event)
  if (v.page) set('page', String(v.page))
  return out
}

const FILTER_KEYS: (keyof EventView)[] = [
  'range',
  'outcome',
  'source',
  'type',
  'employee',
  'q',
  'subject',
  'at',
  'group',
  'noise',
]

/** A change to the view. Changing what is listed goes back to the first page; a new range drops the chosen bucket. */
export function patchView(v: EventView, patch: Partial<EventView>): EventView {
  const next = { ...v, ...patch }
  if (FILTER_KEYS.some((k) => k in patch) && !('page' in patch)) next.page = 0
  if ('range' in patch && patch.range !== v.range && !('at' in patch)) next.at = ''
  // A type belongs to its source.
  if ('source' in patch && !('type' in patch) && patch.source !== v.source) next.type = ''
  return next
}

/** Whether a filter narrows the list (for "Clear filters"); the range, grouping and noise aren't filters. */
export const isFiltered = (v: EventView) =>
  !!(v.source || v.type || v.employee || v.q || v.subject || v.at || v.outcome !== 'all')

/** The filters that clear, as a patch. */
export const CLEARED: Partial<EventView> = {
  outcome: 'all',
  source: '',
  type: '',
  employee: '',
  q: '',
  subject: '',
  at: '',
}

/** The bucket length of a range: hours, or days for 30 days (as the summary counts them). */
export const bucketMs = (range: TriggerRange) => (range === '30d' ? 24 : 1) * 3_600_000

const ROUTED: Record<OutcomeFilter, EventListQuery['routed'] | undefined> = {
  all: undefined,
  session: 'session',
  trigger: 'trigger',
  unmatched: 'unmatched',
  nowhere: 'nowhere',
  pending: 'false',
}

/** The filters the summary counts with: everything but the outcome, the bucket and noise (they are what it shows). */
export function summaryQuery(v: EventView): EventSummaryQuery {
  return {
    range: v.range,
    ...(v.source ? { source: v.source } : {}),
    ...(v.type ? { type: v.type } : {}),
    ...(v.subject ? { subject: v.subject } : {}),
    ...(v.employee ? { employeeId: v.employee } : {}),
    ...(v.q ? { q: v.q } : {}),
  }
}

/** The event list's query for a view (`since` is the range's start, as the summary says it). */
export function listQuery(v: EventView, since: string): EventListQuery & EventGroupsQuery {
  const routed = ROUTED[v.outcome]
  const until = v.at ? new Date(Date.parse(v.at) + bucketMs(v.range)).toISOString() : undefined
  return {
    ...(routed ? { routed } : {}),
    ...(v.source ? { source: v.source } : {}),
    ...(v.type ? { type: v.type } : {}),
    ...(v.subject ? { subject: v.subject } : {}),
    ...(v.employee ? { employeeId: v.employee } : {}),
    ...(v.q ? { q: v.q } : {}),
    // Waiting events are listed whenever they came in; a chosen bucket narrows to it.
    ...(v.at ? { since: v.at } : v.outcome === 'pending' ? {} : { since }),
    ...(until ? { until } : {}),
    ...(noiseHidden(v) ? { noise: 'hide' as const } : {}),
    ...(v.group && v.busy ? { sort: 'count' as const } : {}),
    limit: PAGE_SIZE,
    offset: v.page * PAGE_SIZE,
  }
}

/** Whether the list leaves noise out: unless asked to show it, or looking at a single thread. */
export const noiseHidden = (v: EventView) => !v.noise && !v.subject

// ─── one event ──────────────────────────────────────────────────────────────

interface StoredRouting {
  at?: string
  deliveries?: { reason?: string; sessionId?: string; triggerId?: string; fork?: boolean }[]
  triggerIds?: string[]
}

export const routingFacts = (e: ApiEvent): StoredRouting | undefined => {
  const r = (e.data as { routing?: unknown }).routing
  return r && typeof r === 'object' ? (r as StoredRouting) : undefined
}

/** What happened to an event: from its stored routing, else from the older `matched` and `deliveries`. */
export function eventOutcome(e: ApiEvent): EventOutcome {
  const d = e.data
  if (!d.routed) return 'pending'
  const r = routingFacts(e)
  if (r?.deliveries) {
    if (!r.deliveries.length) return 'nowhere'
    if (r.deliveries[0]?.reason === 'fallback') return 'unmatched'
    return r.triggerIds?.length ? 'trigger' : 'session'
  }
  // Routed before routing was recorded on events: nothing to tell (the server counts these with "nobody").
  if (d.matched === undefined && d.deliveries === undefined) return 'nowhere'
  // Older servers: the rules that matched and how many sessions got it (as `routingOutcome` reads them).
  const outcome = routingOutcome(e)
  if (outcome !== 'matched') return outcome
  return (d.matched ?? []).includes('trigger') ? 'trigger' : 'session'
}

/** Whether `noise=hide` leaves an event out. */
export const isNoise = (e: ApiEvent) =>
  NOISE_TYPES.includes(e.data.type) || (e.data.routed && routingFacts(e)?.deliveries?.length === 0)

const payloadOf = (e: ApiEvent): Record<string, unknown> => {
  const p = e.data.payload
  return p && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : {}
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()

/** An event's text: what was said, else its subject's title, else the line the harness stored, else a reaction. */
export function eventText(e: ApiEvent): string | undefined {
  const p = payloadOf(e)
  if (typeof p.text === 'string' && p.text.trim()) return p.text
  if (e.data.subject?.title) return e.data.subject.title
  const text = (e.data as { text?: unknown }).text
  if (typeof text === 'string' && text.trim()) return text
  const reaction = typeof p.reaction === 'string' ? p.reaction : typeof p.emoji === 'string' ? p.emoji : undefined
  if (reaction) return reaction.startsWith(':') || /\p{Extended_Pictographic}/u.test(reaction) ? reaction : `:${reaction}:`
  return undefined
}

/** The one-line preview of a row. */
export const eventPreview = (e: ApiEvent) => {
  const t = eventText(e)
  return t ? oneLine(t) : undefined
}

/** Who caused an event, as a short name, or undefined. */
export const whoName = (e: ApiEvent) => e.data.who?.name

/** What a subject is called in words: a thread, an issue, a merge request. */
export function subjectNoun(system: string | undefined): string {
  switch (system) {
    case 'slack':
    case 'mp':
    case 'telegram':
    case 'whatsapp':
      return 'thread'
    case 'linear':
    case 'github':
      return 'issue'
    case 'gitlab':
      return 'merge request'
    default:
      return 'subject'
  }
}

/** An event type in words (`message.posted` → Message posted), from the shared glossary. */
export const typeLabel = eventLabel

/** A group's event types, short: `48 messages · 30 reactions` (by what each is about, most first). */
export function typeCounts(types: { type: string; count: number }[], shown = 2): string {
  const by = new Map<string, number>()
  for (const t of types) {
    const noun = (t.type.split('.')[0] ?? t.type).replace(/_/g, ' ')
    by.set(noun, (by.get(noun) ?? 0) + t.count)
  }
  return [...by.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, shown)
    .map(([noun, n]) => `${n} ${n === 1 ? noun : `${noun}s`}`)
    .join(' · ')
}

// ─── routing in words ───────────────────────────────────────────────────────

export interface RoutingLine {
  text: string
  sessionId?: string
  sessionTitle?: string
  runId?: string
  /** What the delivery did, e.g. `started a run`. */
  did?: string
}

const DID: Record<string, string> = {
  started: 'started a run',
  run: 'started a run',
  inbox: 'went to the inbox of its run',
  woke: 'woke its waiting run',
  skipped: 'was skipped',
  noted: 'was noted, no model call',
}

/** Why an event went where it did, in words: one sentence, then a line per delivery. */
export function explainRouting(detail: EventDetail): { summary: string; lines: RoutingLine[] } {
  const e = detail.event
  const outcome = eventOutcome(e)
  const names = detail.names
  const facts = routingFacts(e)
  const noun = subjectNoun(e.data.subject?.system)
  const p = payloadOf(e)
  const session = (id: string) => names?.sessions[id]?.title ?? id
  const employee = (id: string) => names?.sessions[id]?.employee?.name
  const lines: RoutingLine[] = detail.deliveries.map((d, i) => {
    const sid = d.data.sessionId
    const raw = facts?.deliveries?.[i]
    const reason = d.data.reason ?? raw?.reason ?? d.data.rule
    const trig = d.data.triggerId ? names?.triggers[d.data.triggerId] : undefined
    const sub = d.data.subscriptionId ? names?.subscriptions[d.data.subscriptionId] : undefined
    const who = employee(sid)
    let text: string
    switch (reason) {
      case 'trigger':
        text = trig
          ? `Trigger “${trig.name}” (${sourceLabel(trig.source)} · ${eventLabel(trig.type)}) matched and ${raw?.fork ? 'started a separate session for it from' : 'sent it to'} its session`
          : 'A trigger matched and sent it to its session'
        break
      case 'subscription':
        text = sub ? `The session follows ${sub.subject}` : `The session follows this ${noun}`
        break
      case 'member':
        text = `The session is a member of this ${noun}`
        break
      case 'session_tag':
        text = 'It tagged the session'
        break
      case 'employee_tag':
        text = who ? `It tagged ${who}` : 'It tagged the employee'
        break
      case 'thread_participant':
        text = who ? `${who} takes part in this ${noun}` : `The employee takes part in this ${noun}`
        break
      case 'watch':
        text = 'The session watches this'
        break
      case 'fallback':
        text = 'No rule matched, so the employee’s intake read it and decided what to do'
        break
      default:
        text = `Delivered (${reason})`
    }
    const outcomeType = d.data.outcome ?? (d.data.runId ? 'started' : d.data.inbox ? 'inbox' : undefined)
    const did = outcomeType ? (DID[outcomeType] ?? outcomeType) : undefined
    return {
      text,
      sessionId: sid,
      sessionTitle: session(sid),
      ...(d.data.runId ? { runId: d.data.runId } : {}),
      ...(did ? { did: d.data.skipped ? `${did}: ${d.data.skipped}` : did } : {}),
    }
  })
  return { summary: outcomeSummary(e, outcome, noun, p, facts, lines.length), lines }
}

function outcomeSummary(
  e: ApiEvent,
  outcome: EventOutcome,
  noun: string,
  p: Record<string, unknown>,
  facts: StoredRouting | undefined,
  deliveries: number,
): string {
  switch (outcome) {
    case 'pending':
      return 'Not routed yet. Events are routed in the order they came in.'
    case 'unmatched':
      return 'No trigger, follow or tag matched it, so the employee’s intake read it and decided what to do.'
    case 'trigger':
      return deliveries > 1 ? `A trigger’s rule matched it; ${deliveries} sessions got it.` : 'A trigger’s rule matched it.'
    case 'session':
      if (!e.data.subject)
        return deliveries > 1 ? `${deliveries} sessions got it: it tagged them.` : 'A session got it: it was tagged.'
      return deliveries > 1
        ? `${deliveries} sessions got it: they follow this ${noun} or were tagged.`
        : `A session got it: it follows this ${noun} or was tagged.`
    case 'nowhere': {
      if (!facts) return 'Routed before routing was recorded on events, so there is nothing more to tell.'
      if (NOISE_TYPES.includes(e.data.type)) return `A reaction in a ${noun} no session follows, so nobody got it.`
      const who = e.data.who?.type
      if (who === 'employee' || who === 'session')
        return 'An employee’s own message: a session is never sent what it said itself.'
      if (who === 'bot') return `A bot’s message in a ${noun} no session follows, so nobody got it.`
      if (p.plainConversation === true)
        return `People talking among themselves: nobody was mentioned, and no session follows this ${noun}.`
      return 'No trigger, follow or tag matched it, and it wasn’t one for an intake, so nobody got it.'
    }
  }
}

// ─── the payload ────────────────────────────────────────────────────────────

const SECRET_KEY = /(token|secret|password|passwd|authorization|api[-_]?key|signature|cookie|session[-_]?key|private[-_]?key)/i
const SECRET_VALUE = /^(xox[abposr]-|sk-|ghp_|gho_|glpat-|lin_api_|Bearer\s)/i

/** The payload as shown: values under secret-looking keys, and token-looking strings, are replaced. */
export function redactPayload(v: Json | undefined): Json {
  if (v === undefined) return null
  if (typeof v === 'string') return SECRET_VALUE.test(v) ? '[redacted]' : v
  if (Array.isArray(v)) return v.map((x) => redactPayload(x))
  if (v && typeof v === 'object')
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [k, SECRET_KEY.test(k) && x !== null && x !== '' ? '[redacted]' : redactPayload(x)]),
    )
  return v
}
