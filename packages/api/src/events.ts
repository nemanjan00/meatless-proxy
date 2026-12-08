import type { ApiEvent, EmployeeSummary, EventSubject, RoutingRule } from './resources.ts'
import type { TriggerRange } from './triggers.ts'

// The Events page (docs/spec.md#web-ui): what came in, where it went, and why. The counts (per outcome, source,
// type and hour) and the threads are counted by the store (aggregate queries), so a page over tens of thousands of
// events loads one page of event records and no more.

/**
 * What happened to an event, as the Events page tells it apart:
 * - `session`: a subscription or a tag delivered it to a session (no trigger)
 * - `trigger`: it fired a trigger
 * - `unmatched`: no rule matched, so it went to a router session
 * - `nowhere`: delivered to nobody (a session's own message, people talking among themselves)
 * - `pending`: not routed yet
 */
export type EventOutcome = 'session' | 'trigger' | 'unmatched' | 'nowhere' | 'pending'

export const EVENT_OUTCOMES: readonly EventOutcome[] = ['session', 'trigger', 'unmatched', 'nowhere', 'pending']

/**
 * Event types that are noise by default: reactions. With `noise=hide`, a list leaves out these and every event
 * delivered to nobody (unless it asks for `routed=nowhere`, which then only leaves out the reactions).
 */
export const NOISE_TYPES: readonly string[] = ['reaction.added', 'reaction.removed']

/** Counts per outcome, and all of them. */
export type OutcomeCounts = Record<EventOutcome, number> & { events: number }

/** Who caused an event, as an event list shows it. */
export interface EventActor {
  /** `bot`: an integration's bot user; `unknown`: an id the harness has no contact for. */
  type: 'person' | 'employee' | 'session' | 'bot' | 'unknown'
  id?: string
  name: string
}

/** A session an event was delivered to, as an event list shows it. */
export interface EventHandler {
  sessionId: string
  /** `Private session` for a session the viewer can't read. */
  title: string
  employee: EmployeeSummary | null
  rule: RoutingRule
  triggerId?: string
  runId?: string
}

/** Filters every Events page request shares. */
export interface EventFilterQuery {
  source?: string
  type?: string
  /** A subject key (`slack:C…/…`) or a subject id; `none` for events without a subject. */
  subject?: string
  /** Only events handled by a session of this employee (their first delivery's session). */
  employeeId?: string
  /** Case-insensitive search over the whole event. */
  q?: string
}

/** `GET /api/events/summary` query. */
export interface EventSummaryQuery extends EventFilterQuery {
  /** Default `7d`. */
  range?: TriggerRange
}

/** `GET /api/events/summary`: events over a range, per outcome, source, type and bucket. */
export interface EventSummary {
  range: TriggerRange
  since: string
  until: string
  interval: 'hour' | 'day'
  /** Each bucket's start, oldest first. */
  buckets: string[]
  totals: OutcomeCounts
  /** Of `totals`, the events `noise=hide` leaves out (reactions, and what was delivered to nobody). */
  noise: OutcomeCounts
  /** Events per bucket of the busiest sources (at most four), then `other` for the rest. */
  series: { source: string; counts: number[] }[]
  /** Every source and type in the range, busiest first, whatever `source` and `type` ask for (they are the filter's choices). */
  sources: { source: string; count: number }[]
  types: { source: string; type: string; count: number }[]
}

/** `GET /api/events/groups` query: the event list's filters, then a page of groups. */
export interface EventGroupsQuery extends EventFilterQuery {
  routed?: 'true' | 'false' | 'matched' | 'unmatched' | 'nowhere' | 'trigger' | 'session'
  triggerId?: string
  since?: string
  until?: string
  noise?: 'hide'
  /** `latest` (default): newest activity first; `count`: most events first. */
  sort?: 'latest' | 'count'
  /** Groups per page, default 25, at most 100. */
  limit?: number
  offset?: number
}

/** The events of one subject (a Slack thread, an issue, a merge request), or of none (`subjectKey` null). */
export interface EventGroup {
  subjectKey: string | null
  subject: EventSubject | null
  count: number
  latestAt: string | null
  outcomes: Record<EventOutcome, number>
  /** Its event types, most first. */
  types: { type: string; count: number }[]
  /** Its newest event (enriched like a list's). */
  latest: ApiEvent | null
}

/** `GET /api/events/groups`: subjects with their events, newest activity (or most events) first, a page at a time. */
export interface EventGroups {
  /** Groups matching. */
  total: number
  /** Events in them. */
  events: number
  items: EventGroup[]
}

/** The names `GET /api/events/:id` needs to explain where an event went. */
export interface EventNames {
  sessions: Record<string, { title: string; employee: EmployeeSummary | null }>
  triggers: Record<string, { name: string; source: string; type: string }>
  subscriptions: Record<string, { subject: string }>
}

/** The routes of this section (merged into `ROUTES`). */
export const EVENT_ROUTES = {
  eventSummary: ['GET', '/api/events/summary'],
  eventGroups: ['GET', '/api/events/groups'],
} as const

/** The client methods of this section (part of `ApiClient`). */
export interface EventsApi {
  /** `GET /api/events/summary?range=&source=&type=&subject=&employeeId=&q=` → counts per outcome, source, type and bucket. */
  eventSummary(query?: EventSummaryQuery): Promise<EventSummary>
  /** `GET /api/events/groups?…list filters…&limit=&offset=` → a page of subjects with their counts and newest event. */
  eventGroups(query?: EventGroupsQuery): Promise<EventGroups>
}

type Call = <T>(
  route: keyof typeof EVENT_ROUTES,
  params?: Record<string, string>,
  query?: Record<string, string | number | boolean | undefined | null>,
  body?: unknown,
) => Promise<T>

/** The `EventsApi` half of `createApiClient`. */
export function eventsMethods(call: Call): EventsApi {
  return {
    eventSummary: (q = {}) => call('eventSummary', undefined, { ...q }),
    eventGroups: (q = {}) => call('eventGroups', undefined, { ...q }),
  }
}
