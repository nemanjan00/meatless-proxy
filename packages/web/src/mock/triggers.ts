import type {
  ApiRecord,
  DeliveryData,
  EventData,
  FlowOutcomes,
  SessionData,
  SubscriptionData,
  SubscriptionSessionGroup,
  SubscriptionSummary,
  TriggerData,
  TriggerFlow,
  TriggerFlowContext,
  TriggerFlowEdge,
  TriggerFlowSource,
  TriggerFlowTrigger,
  TriggerRange,
  TriggersApi,
} from '@mp/api'
import type { MockDb } from './data.ts'

/** What the triggers mock borrows from the mock API. */
export interface MockTriggersHelpers {
  db: MockDb
  delay<T>(v: T): Promise<T>
  get<T>(kind: string, id: string): ApiRecord<T> | undefined
  all<T>(kind: string): ApiRecord<T>[]
}

const HOUR = 3_600_000
const DAY = 24 * HOUR
const RANGES: Record<TriggerRange, { buckets: number; step: number; interval: 'hour' | 'day' }> = {
  '24h': { buckets: 24, step: HOUR, interval: 'hour' },
  '7d': { buckets: 24 * 7, step: HOUR, interval: 'hour' },
  '30d': { buckets: 30, step: DAY, interval: 'day' },
}

/** What routing did to a mock event, like the server reads its stored routing. */
export function mockOutcome(e: EventData): keyof Omit<FlowOutcomes, 'events'> {
  if (!e.routed) return 'pending'
  if ((e.matched ?? []).some((m) => m !== 'fallback')) return 'matched'
  if (e.deliveries === 0) return 'nowhere'
  return 'unmatched'
}

/** The trigger ids each event fired, from the mock's delivery records. */
export function firedTriggers(all: MockTriggersHelpers['all']): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const d of all<DeliveryData>('delivery')) {
    if (!d.data.triggerId) continue
    const ids = out.get(d.data.eventId) ?? []
    if (!ids.includes(d.data.triggerId)) ids.push(d.data.triggerId)
    out.set(d.data.eventId, ids)
  }
  return out
}

export function createMockTriggersApi(h: MockTriggersHelpers): TriggersApi {
  return {
    triggerFlow: (q = {}) => {
      const range = q.range ?? '7d'
      const { buckets: n, step, interval } = RANGES[range]
      const now = h.db.now()
      const last = Math.floor(now / step) * step
      const buckets = Array.from({ length: n }, (_, i) => new Date(last - (n - 1 - i) * step).toISOString())
      const since = buckets[0]!
      const triggers = h.all<TriggerData>('trigger').filter((t) => !q.employeeId || t.data.employeeId === q.employeeId)
      const shown = new Set(triggers.map((t) => t.id))
      const fired = firedTriggers(h.all)
      const totals = { events: 0, matched: 0, unmatched: 0, nowhere: 0, pending: 0, last24h: 0, last7d: 0, triggerFires: 0 }
      const series = { events: buckets.map(() => 0), unmatched: buckets.map(() => 0) }
      const sources = new Map<string, TriggerFlowSource>()
      const edges = new Map<string, TriggerFlowEdge>()
      const per = new Map<string, TriggerFlowTrigger>(
        triggers.map((t) => [t.id, { triggerId: t.id, fires: 0, lastAt: null, series: buckets.map(() => 0) }]),
      )
      for (const e of h.all<EventData>('event')) {
        const d = e.data
        if ((q.source && d.source !== q.source) || (q.type && d.type !== q.type)) continue
        const t = Date.parse(d.receivedAt)
        if (now - t <= DAY) totals.last24h++
        if (now - t <= 7 * DAY) totals.last7d++
        if (d.receivedAt < since) continue
        const outcome = mockOutcome(d)
        const key = `${d.source}|${d.type}`
        const src = sources.get(key) ?? {
          source: d.source,
          type: d.type,
          events: 0,
          matched: 0,
          unmatched: 0,
          nowhere: 0,
          pending: 0,
          triggered: 0,
          lastAt: null,
        }
        src.events++
        src[outcome]++
        if (!src.lastAt || d.receivedAt > src.lastAt) src.lastAt = d.receivedAt
        sources.set(key, src)
        totals.events++
        totals[outcome]++
        const b = Math.min(n - 1, Math.floor((t - Date.parse(since)) / step))
        series.events[b]!++
        if (outcome === 'unmatched') series.unmatched[b]!++
        const ids = fired.get(e.id) ?? []
        if (ids.length) src.triggered++
        for (const id of ids) {
          totals.triggerFires++
          const tr = per.get(id)
          if (!tr) continue
          tr.fires++
          tr.series[b]!++
          if (!tr.lastAt || d.receivedAt > tr.lastAt) tr.lastAt = d.receivedAt
          if (!shown.has(id)) continue
          const ek = `${key}|${id}`
          const edge = edges.get(ek) ?? { source: d.source, type: d.type, triggerId: id, count: 0 }
          edge.count++
          edges.set(ek, edge)
        }
      }
      const contexts = new Map<string, TriggerFlowContext>()
      for (const t of triggers) {
        const id = t.data.contextId
        if (!id) continue
        const s = h.get<SessionData>('session', id)
        const c = contexts.get(id) ?? {
          sessionId: id,
          title: s?.data.title ?? id,
          employee: s
            ? { id: s.data.employeeId, name: h.get<{ name: string }>('employee', s.data.employeeId)?.data.name ?? '' }
            : null,
          triggerIds: [],
          fires: 0,
        }
        c.triggerIds.push(t.id)
        c.fires += per.get(t.id)?.fires ?? 0
        contexts.set(id, c)
      }
      const subs = h.all<SubscriptionData>('subscription')
      const flow: TriggerFlow = {
        range,
        since,
        until: new Date(now).toISOString(),
        interval,
        buckets,
        totals,
        series,
        sources: [...sources.values()].sort((a, b) => b.events - a.events),
        triggers: [...per.values()],
        edges: [...edges.values()].sort((a, b) => b.count - a.count),
        contexts: [...contexts.values()].sort((a, b) => b.fires - a.fires),
        triggerCount: { total: triggers.length, enabled: triggers.filter((t) => t.data.enabled).length },
        subscriptionCount: { total: subs.length, active: subs.filter((s) => s.data.active).length },
      }
      return h.delay(flow)
    },

    subscriptionSummary: (q = {}) => {
      const needle = q.q?.trim().toLowerCase()
      const title = (id: string) => h.get<SessionData>('session', id)?.data.title ?? null
      const scoped = h.all<SubscriptionData>('subscription').filter((s) => {
        if (q.employeeId && h.get<SessionData>('session', s.data.sessionId)?.data.employeeId !== q.employeeId) return false
        return true
      })
      // Like the server: `q` picks sessions (by a subject or the title), then every subscription of theirs counts.
      const sessionsMatching = needle
        ? new Set(
            scoped
              .filter(
                (s) =>
                  `${s.data.subject.system}:${s.data.subject.ref}`.toLowerCase().includes(needle) ||
                  (title(s.data.sessionId) ?? '').toLowerCase().includes(needle),
              )
              .map((s) => s.data.sessionId),
          )
        : null
      const inScope = scoped.filter((s) => !sessionsMatching || sessionsMatching.has(s.data.sessionId))
      const systems = new Map<string, { system: string; active: number; ended: number }>()
      for (const s of inScope) {
        const x = systems.get(s.data.subject.system) ?? { system: s.data.subject.system, active: 0, ended: 0 }
        if (s.data.active) x.active++
        else x.ended++
        systems.set(x.system, x)
      }
      const filtered = inScope.filter(
        (s) =>
          (!q.system || s.data.subject.system === q.system) && (q.active === undefined || String(s.data.active) === q.active),
      )
      const groups = new Map<string, SubscriptionSessionGroup>()
      for (const s of filtered) {
        const g = groups.get(s.data.sessionId) ?? {
          sessionId: s.data.sessionId,
          title: null,
          count: 0,
          active: 0,
          latestAt: null,
        }
        g.count++
        if (s.data.active) g.active++
        if (!g.latestAt || s.createdAt > g.latestAt) g.latestAt = s.createdAt
        groups.set(g.sessionId, g)
      }
      const ordered = [...groups.values()].sort((a, b) => (b.latestAt ?? '').localeCompare(a.latestAt ?? ''))
      const off = q.offset ?? 0
      const page = ordered.slice(off, off + (q.limit ?? 25)).map((g) => ({ ...g, title: title(g.sessionId) }))
      const out: SubscriptionSummary = {
        total: filtered.length,
        systems: [...systems.values()].sort(
          (a, b) => b.active + b.ended - (a.active + a.ended) || a.system.localeCompare(b.system),
        ),
        sessions: { total: ordered.length, items: page },
      }
      return h.delay(out)
    },
  }
}
