import type {
  ApiEvent,
  ApiRecord,
  ContactData,
  DeliveryData,
  EmployeeData,
  EmployeeSummary,
  EventActor,
  EventData,
  EventDetail,
  EventGroup,
  EventGroupsQuery,
  EventHandler,
  EventListQuery,
  EventNames,
  EventOutcome,
  EventsApi,
  EventSummary,
  OutcomeCounts,
  SessionData,
  SubscriptionData,
  TriggerData,
} from '@mp/api'
import { NOISE_TYPES } from '@mp/api'
import type { MockTriggersHelpers } from './triggers.ts'
import { firedTriggers, mockOutcome } from './triggers.ts'

/**
 * The Events page in `dev:mock`: the list's filters, who sent each event and who took it, the summary (per outcome,
 * source, type and bucket) and the groups by subject, computed over the mock's events like the server counts them.
 */

const HOUR = 3_600_000
const DAY = 24 * HOUR
const RANGES = { '24h': { n: 24, step: HOUR }, '7d': { n: 24 * 7, step: HOUR }, '30d': { n: 30, step: DAY } } as const

type Ev = ApiRecord<EventData>

export const mockSubjectKey = (d: EventData) => (d.subject ? `${d.subject.system}:${d.subject.ref}` : null)

interface StoredRouting {
  deliveries?: { sessionId?: string; reason?: string; triggerId?: string; outcome?: { sessionId?: string; runId?: string } }[]
  triggerIds?: string[]
}
const routingOf = (e: Ev) => (e.data as { routing?: StoredRouting }).routing

/** Each event's delivery records. */
function deliveriesByEvent(all: MockTriggersHelpers['all']): Map<string, ApiRecord<DeliveryData>[]> {
  const out = new Map<string, ApiRecord<DeliveryData>[]>()
  for (const d of all<DeliveryData>('delivery')) out.set(d.data.eventId, [...(out.get(d.data.eventId) ?? []), d])
  return out
}

/** What happened to an event, telling triggers from the other rules. */
export function mockEventOutcome(e: Ev, fired: Map<string, string[]>): EventOutcome {
  const o = mockOutcome(e.data)
  if (o !== 'matched') return o
  const r = routingOf(e)
  if (r?.triggerIds?.length || fired.get(e.id)?.length || (e.data.matched ?? []).includes('trigger')) return 'trigger'
  return 'session'
}

const isNoise = (e: Ev, outcome: EventOutcome) => NOISE_TYPES.includes(e.data.type) || outcome === 'nowhere'

/** The mock's events matching a list query (or a groups query), newest first. */
export function filterMockEvents(h: MockTriggersHelpers, q: EventListQuery = {}): Ev[] {
  const fired = firedTriggers(h.all)
  const dels = q.employeeId ? deliveriesByEvent(h.all) : null
  const needle = q.q?.trim().toLowerCase()
  const employeeOf = (sessionId: string | undefined) =>
    sessionId ? h.get<SessionData>('session', sessionId)?.data.employeeId : undefined
  return h
    .all<EventData>('event')
    .filter((e) => {
      const d = e.data
      if (q.source && d.source !== q.source) return false
      if (q.type && d.type !== q.type) return false
      if (q.subject) {
        const key = mockSubjectKey(d)
        if (q.subject === 'none' ? key !== null : key !== q.subject && d.subject?.ref !== q.subject) return false
      }
      if (q.since && d.receivedAt < q.since) return false
      if (q.until && d.receivedAt >= q.until) return false
      if (q.triggerId && !(fired.get(e.id) ?? []).includes(q.triggerId)) return false
      if (needle && !JSON.stringify(d).toLowerCase().includes(needle)) return false
      if (dels) {
        const first = routingOf(e)?.deliveries?.[0]?.sessionId ?? dels.get(e.id)?.[0]?.data.sessionId
        if (employeeOf(first) !== q.employeeId) return false
      }
      const outcome = mockEventOutcome(e, fired)
      if (q.routed === 'true' && !d.routed) return false
      if (q.routed === 'false' && d.routed) return false
      if (q.routed === 'matched' && outcome !== 'session' && outcome !== 'trigger') return false
      if (q.routed && !['true', 'false', 'matched'].includes(q.routed) && outcome !== q.routed) return false
      if (q.noise === 'hide' && (NOISE_TYPES.includes(d.type) || (q.routed !== 'nowhere' && outcome === 'nowhere'))) return false
      return true
    })
    .sort((a, b) => b.data.receivedAt.localeCompare(a.data.receivedAt))
}

/** Adds who sent an event and which sessions took it, like the server's list does. */
export function mockEnricher(h: MockTriggersHelpers, employeeSummary: (id: string) => EmployeeSummary) {
  const dels = deliveriesByEvent(h.all)
  const employeeOfContact = (contactId: string) => h.all<EmployeeData>('employee').find((x) => x.data.contactId === contactId)
  const session = (id: string) => {
    const s = h.get<SessionData>('session', id)
    return s ? { title: s.data.title, employee: employeeSummary(s.data.employeeId) } : null
  }
  const who = (e: Ev): EventActor | undefined => {
    const p = (e.data.payload ?? {}) as Record<string, unknown>
    const author = p.author as { kind?: string; id?: string } | undefined
    const contactId = e.data.actorId ?? (author?.kind === 'contact' ? author.id : undefined)
    if (contactId) {
      const c = h.get<ContactData>('contact', contactId)
      const emp = c?.data.kind === 'ai' ? employeeOfContact(contactId) : undefined
      if (emp) return { type: 'employee', id: emp.id, name: emp.data.name }
      return { type: 'person', id: contactId, name: c?.data.name ?? contactId }
    }
    if (author?.kind === 'session' && author.id) {
      const s = session(author.id)
      return { type: 'session', id: author.id, name: s?.title ?? author.id }
    }
    if (typeof p.bot_id === 'string') return { type: 'bot', name: p.bot_id }
    if (typeof p.user === 'string') return { type: 'unknown', name: p.user }
    return undefined
  }
  const handledBy = (e: Ev): EventHandler[] | undefined => {
    if (!e.data.routed) return undefined
    return (dels.get(e.id) ?? []).map((d) => {
      const s = session(d.data.sessionId)
      return {
        sessionId: d.data.sessionId,
        title: s?.title ?? d.data.sessionId,
        employee: s?.employee ?? null,
        rule: d.data.rule,
        ...(d.data.triggerId ? { triggerId: d.data.triggerId } : {}),
        ...(d.data.runId ? { runId: d.data.runId } : {}),
      }
    })
  }
  const event = (e: Ev): ApiEvent => {
    const w = who(e)
    const by = handledBy(e)
    return { ...e, data: { ...e.data, ...(w ? { who: w } : {}), ...(by ? { handledBy: by } : {}) } }
  }
  const names = (e: Ev): EventNames => {
    const out: EventNames = { sessions: {}, triggers: {}, subscriptions: {} }
    for (const d of dels.get(e.id) ?? []) {
      const s = session(d.data.sessionId)
      if (s) out.sessions[d.data.sessionId] = s
      const t = d.data.triggerId ? h.get<TriggerData>('trigger', d.data.triggerId) : undefined
      if (t) out.triggers[t.id] = { name: t.data.name, source: t.data.source, type: t.data.type }
      const sub = d.data.subscriptionId ? h.get<SubscriptionData>('subscription', d.data.subscriptionId) : undefined
      if (sub) out.subscriptions[sub.id] = { subject: `${sub.data.subject.system}:${sub.data.subject.ref}` }
    }
    return out
  }
  return { event, names, deliveries: (id: string) => dels.get(id) ?? [] }
}

const counts = (): OutcomeCounts => ({ events: 0, session: 0, trigger: 0, unmatched: 0, nowhere: 0, pending: 0 })

export function createMockEventsApi(
  h: MockTriggersHelpers,
  employeeSummary: (id: string) => EmployeeSummary,
): EventsApi & { eventDetail(e: Ev, base: EventDetail): EventDetail } {
  return {
    eventSummary: (q = {}) => {
      const range = q.range ?? '7d'
      const { n, step } = RANGES[range]
      const now = h.db.now()
      const last = Math.floor(now / step) * step
      const buckets = Array.from({ length: n }, (_, i) => new Date(last - (n - 1 - i) * step).toISOString())
      const since = buckets[0]!
      const fired = firedTriggers(h.all)
      const { source, type, ...rest } = q
      const choices = filterMockEvents(h, { ...rest, since })
      const shown = choices.filter((e) => (!source || e.data.source === source) && (!type || e.data.type === type))
      const totals = counts()
      const noise = counts()
      const perSource = new Map<string, number[]>()
      for (const e of shown) {
        const o = mockEventOutcome(e, fired)
        totals.events++
        totals[o]++
        if (isNoise(e, o)) {
          noise.events++
          noise[o]++
        }
        const b = Math.min(n - 1, Math.floor((Date.parse(e.data.receivedAt) - Date.parse(since)) / step))
        const s = perSource.get(e.data.source) ?? buckets.map(() => 0)
        s[b]!++
        perSource.set(e.data.source, s)
      }
      const ranked = [...perSource.entries()].sort(
        (a, b) => b[1].reduce((x, y) => x + y, 0) - a[1].reduce((x, y) => x + y, 0) || a[0].localeCompare(b[0]),
      )
      const keep = ranked.length > 5 ? 4 : 5
      const series = ranked.slice(0, keep).map(([s, c]) => ({ source: s, counts: c }))
      if (ranked.length > keep) {
        const other = buckets.map(() => 0)
        for (const [, c] of ranked.slice(keep))
          c.forEach((v, i) => {
            other[i]! += v
          })
        series.push({ source: 'other', counts: other })
      }
      const sources = new Map<string, number>()
      const types = new Map<string, { source: string; type: string; count: number }>()
      for (const e of choices) {
        sources.set(e.data.source, (sources.get(e.data.source) ?? 0) + 1)
        const k = `${e.data.source}|${e.data.type}`
        const t = types.get(k) ?? { source: e.data.source, type: e.data.type, count: 0 }
        t.count++
        types.set(k, t)
      }
      const out: EventSummary = {
        range,
        since,
        until: new Date(now).toISOString(),
        interval: range === '30d' ? 'day' : 'hour',
        buckets,
        totals,
        noise,
        series,
        sources: [...sources.entries()]
          .map(([s, count]) => ({ source: s, count }))
          .sort((a, b) => b.count - a.count || a.source.localeCompare(b.source)),
        types: [...types.values()].sort((a, b) => b.count - a.count || a.type.localeCompare(b.type)),
      }
      return h.delay(out)
    },

    eventGroups: (q: EventGroupsQuery = {}) => {
      const fired = firedTriggers(h.all)
      const enrich = mockEnricher(h, employeeSummary)
      const groups = new Map<string | null, EventGroup & { typeCounts: Map<string, number>; newest: Ev }>()
      const events = filterMockEvents(h, q)
      for (const e of events) {
        const key = mockSubjectKey(e.data)
        let g = groups.get(key)
        if (!g) {
          g = {
            subjectKey: key,
            subject: null,
            count: 0,
            latestAt: e.data.receivedAt,
            outcomes: { session: 0, trigger: 0, unmatched: 0, nowhere: 0, pending: 0 },
            types: [],
            latest: null,
            typeCounts: new Map(),
            newest: e,
          }
          groups.set(key, g)
        }
        g.count++
        g.outcomes[mockEventOutcome(e, fired)]++
        g.typeCounts.set(e.data.type, (g.typeCounts.get(e.data.type) ?? 0) + 1)
      }
      // Newest activity first (the events are newest first already), or most events first.
      const ordered = [...groups.values()]
      if (q.sort === 'count') ordered.sort((a, b) => b.count - a.count || (b.latestAt ?? '').localeCompare(a.latestAt ?? ''))
      const off = q.offset ?? 0
      const items = ordered.slice(off, off + (q.limit ?? 25)).map(({ typeCounts, newest, ...g }): EventGroup => {
        const latest = enrich.event(newest)
        return {
          ...g,
          subject: latest.data.subject ?? null,
          latest,
          types: [...typeCounts.entries()].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count),
        }
      })
      return h.delay({ total: ordered.length, events: events.length, items })
    },

    eventDetail: (e, base) => {
      const enrich = mockEnricher(h, employeeSummary)
      return {
        ...base,
        event: enrich.event(e),
        deliveries: enrich.deliveries(e.id).map((d) => ({ ...d, data: { ...d.data } })),
        names: enrich.names(e),
      }
    },
  }
}
