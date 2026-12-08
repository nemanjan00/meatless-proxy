import type { EmployeeSummary } from './resources.ts'

// The Triggers page (docs/spec.md#web-ui): where events come from, which triggers take them to which
// contexts, what matched nothing, and which sessions are subscribed to what. Everything here is counted
// by the store (aggregate queries), so a page over tens of thousands of events loads no event records.

export type TriggerRange = '24h' | '7d' | '30d'

export const TRIGGER_RANGES: readonly TriggerRange[] = ['24h', '7d', '30d']

/** `GET /api/triggers/flow` query. */
export interface TriggerFlowQuery {
  /** Default `7d`. */
  range?: TriggerRange
  /** Only this employee's triggers (and their edges and contexts). Sources are counted across employees. */
  employeeId?: string
  /** Only events of this source (exact). */
  source?: string
  /** Only events of this type (exact). */
  type?: string
}

/**
 * What happened to events once routed:
 * - `matched`: a rule (a trigger, a subscription, a tag) delivered it
 * - `unmatched`: no rule matched, and it went to a fallback router
 * - `nowhere`: delivered to nobody, e.g. a session's own reply or people talking to each other
 * - `pending`: not routed yet
 */
export interface FlowOutcomes {
  events: number
  matched: number
  unmatched: number
  nowhere: number
  pending: number
}

/** One source and event type over the range. */
export interface TriggerFlowSource extends FlowOutcomes {
  source: string
  type: string
  /** Events of it that fired at least one trigger. */
  triggered: number
  /** The latest event received. */
  lastAt: string | null
}

/** One trigger over the range. */
export interface TriggerFlowTrigger {
  triggerId: string
  /** Events it fired on in the range. */
  fires: number
  lastAt: string | null
  /** Fires per bucket (`TriggerFlow.buckets`). */
  series: number[]
}

/** Events of a source and type that fired a trigger. */
export interface TriggerFlowEdge {
  source: string
  type: string
  triggerId: string
  count: number
}

/** A context (session) triggers deliver into, with what they delivered in the range. */
export interface TriggerFlowContext {
  sessionId: string
  title: string
  employee: EmployeeSummary | null
  triggerIds: string[]
  fires: number
}

/** `GET /api/triggers/flow`: source → trigger → context, counted over the range. */
export interface TriggerFlow {
  range: TriggerRange
  since: string
  until: string
  /** The bucket size: hours for 24 hours and 7 days, days for 30 days (UTC). */
  interval: 'hour' | 'day'
  /** The start of each bucket, oldest first. */
  buckets: string[]
  totals: FlowOutcomes & {
    /** Events received in the last 24 hours and 7 days, whatever the range. */
    last24h: number
    last7d: number
    /** Trigger firings in the range (an event that fired two triggers counts twice). */
    triggerFires: number
  }
  /** Events and unmatched events per bucket. */
  series: { events: number[]; unmatched: number[] }
  /** Most events first. */
  sources: TriggerFlowSource[]
  triggers: TriggerFlowTrigger[]
  edges: TriggerFlowEdge[]
  contexts: TriggerFlowContext[]
  triggerCount: { total: number; enabled: number }
  subscriptionCount: { total: number; active: number }
}

/** `GET /api/subscriptions/summary` query. */
export interface SubscriptionSummaryQuery {
  /** Only subscriptions to subjects of this system (`slack`, `linear`, `gitlab`, `mp` for harness threads…). */
  system?: string
  /** `true`: active only; `false`: ended only. */
  active?: 'true' | 'false'
  /** Case-insensitive: the subject (channel, issue, merge request) or the session's title. */
  q?: string
  /** Only sessions of this employee. */
  employeeId?: string
  /** Sessions per page, default 25, at most 100. */
  limit?: number
  offset?: number
}

/** A session and how many subscriptions it has. */
export interface SubscriptionSessionGroup {
  sessionId: string
  title: string | null
  count: number
  active: number
  /** When its latest subscription was made. */
  latestAt: string | null
}

/** `GET /api/subscriptions/summary`: counts by system, and the subscribed sessions, latest first, a page at a time. */
export interface SubscriptionSummary {
  /** Subscriptions matching the query. */
  total: number
  /** Per system, active and ended (every system, whatever `system` asks for, so it can be a filter). */
  systems: { system: string; active: number; ended: number }[]
  sessions: { total: number; items: SubscriptionSessionGroup[] }
}

/** The routes of this section (merged into `ROUTES`). */
export const TRIGGER_ROUTES = {
  triggerFlow: ['GET', '/api/triggers/flow'],
  subscriptionSummary: ['GET', '/api/subscriptions/summary'],
} as const

/** The client methods of this section (part of `ApiClient`). */
export interface TriggersApi {
  /** `GET /api/triggers/flow?range=&employeeId=&source=&type=` → counts per source, trigger and context, and series. */
  triggerFlow(query?: TriggerFlowQuery): Promise<TriggerFlow>
  /**
   * `GET /api/subscriptions/summary?system=&active=&q=&employeeId=&limit=&offset=` → counts per system and a page
   * of subscribed sessions; load a page's subscriptions with `subscriptions({ sessionIds })`.
   */
  subscriptionSummary(query?: SubscriptionSummaryQuery): Promise<SubscriptionSummary>
}

type Call = <T>(
  route: keyof typeof TRIGGER_ROUTES,
  params?: Record<string, string>,
  query?: Record<string, string | number | boolean | undefined | null>,
  body?: unknown,
) => Promise<T>

/** The `TriggersApi` half of `createApiClient`. */
export function triggersMethods(call: Call): TriggersApi {
  return {
    triggerFlow: (q = {}) => call('triggerFlow', undefined, { ...q }),
    subscriptionSummary: (q = {}) => call('subscriptionSummary', undefined, { ...q }),
  }
}
