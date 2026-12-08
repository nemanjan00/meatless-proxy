import type * as Api from '@mp/api'
import { TRIGGER_RANGES } from '@mp/api'
import { ValidationError } from '@mp/core'
import type { AggregateRow, Condition, RecordStore } from '@mp/store'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { principalOf, viewerOf } from '../auth/guard.ts'
import type { ChatVisibility, Viewer } from '../auth/visibility.ts'
import type { Services } from '../services.ts'
import { intParam } from './util.ts'
import { Views } from './views.ts'

/**
 * The Triggers page's counts (docs/spec.md#web-ui): `GET /api/triggers/flow` (events per source and type,
 * per trigger and per context over a range, with series) and `GET /api/subscriptions/summary` (subscriptions
 * per system, and the subscribed sessions a page at a time).
 *
 * Everything is an aggregate query: the store groups and counts, so a deployment with tens of thousands of
 * events and a thousand subscriptions loads no event or subscription records for it.
 */

const HOUR = 3_600_000
const DAY = 24 * HOUR

const RANGES: Record<Api.TriggerRange, { buckets: number; interval: 'hour' | 'day' }> = {
  '24h': { buckets: 24, interval: 'hour' },
  '7d': { buckets: 24 * 7, interval: 'hour' },
  '30d': { buckets: 30, interval: 'day' },
}

/** Characters of an ISO timestamp that make its bucket: `YYYY-MM-DDTHH` for hours, `YYYY-MM-DD` for days. */
const PREFIX = { hour: 13, day: 10 } as const

/** The bucket starts of a range ending now, oldest first, and the first one (the range's start). */
export function rangeBuckets(
  range: Api.TriggerRange,
  now: number,
): { since: string; buckets: string[]; interval: 'hour' | 'day' } {
  const { buckets: n, interval } = RANGES[range]
  const step = interval === 'hour' ? HOUR : DAY
  const last = Math.floor(now / step) * step
  const buckets = Array.from({ length: n }, (_, i) => new Date(last - (n - 1 - i) * step).toISOString())
  return { since: buckets[0]!, buckets, interval }
}

/** The routing outcome of an aggregate group: routed, whether routing was stored, and its first delivery's reason. */
function outcomeOf(routed: unknown, routingAt: unknown, firstReason: unknown): keyof Omit<Api.FlowOutcomes, 'events'> {
  if (routed !== true) return 'pending'
  // Routed before routing facts were stored on the event: nothing to tell; counted with "delivered to nobody".
  if (routingAt === null) return 'nowhere'
  // The fallback router gets an event only when nothing else did, so its delivery is then the only one.
  if (firstReason === 'fallback') return 'unmatched'
  if (firstReason === null) return 'nowhere'
  return 'matched'
}

const triggerIdsOf = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)
const later = (a: string | null, b: unknown): string | null => (typeof b === 'string' && (!a || b > a) ? b : a)

/** A trigger as the flow needs it. */
export interface FlowTrigger {
  id: string
  employeeId: string
  enabled: boolean
  contextId: string | null
}

export interface FlowDeps {
  records: RecordStore
  /** Every trigger (the flow keeps those of `employeeId`). */
  triggers: FlowTrigger[]
  /** A context's title and employee, for the contexts column. */
  context(id: string): Promise<{ title: string; employee: Api.EmployeeSummary | null } | null>
}

export interface FlowOptions {
  range: Api.TriggerRange
  employeeId?: string
  source?: string
  type?: string
  /** Conditions on events the viewer may count (hidden DMs left out). */
  scope?: Condition[]
}

/** Source → trigger → context over a range, from three aggregate queries and two counts. */
export async function triggerFlow(d: FlowDeps, o: FlowOptions, now: number): Promise<Api.TriggerFlow> {
  const { since, buckets, interval } = rangeBuckets(o.range, now)
  const base: Condition[] = [...(o.scope ?? [])]
  if (o.source) base.push({ field: 'source', op: 'eq', value: o.source })
  if (o.type) base.push({ field: 'type', op: 'eq', value: o.type })
  const inRange: Condition[] = [...base, { field: 'receivedAt', op: 'gte', value: since }]
  const triggers = d.triggers.filter((t) => !o.employeeId || t.employeeId === o.employeeId)
  const shown = new Set(triggers.map((t) => t.id))
  const ago = (ms: number): Condition => ({ field: 'receivedAt', op: 'gte', value: new Date(now - ms).toISOString() })

  const [byOutcome, bySeries, last24h, last7d, subs] = await Promise.all([
    d.records.aggregate('event', {
      where: inRange,
      groupBy: [
        'source',
        'type',
        'routed',
        { field: 'routing.at', prefix: 1 },
        'routing.deliveries.0.reason',
        'routing.triggerIds',
      ],
      max: ['receivedAt'],
    }),
    d.records.aggregate('event', {
      where: inRange,
      groupBy: [
        { field: 'receivedAt', prefix: PREFIX[interval] },
        'routed',
        { field: 'routing.at', prefix: 1 },
        'routing.deliveries.0.reason',
        'routing.triggerIds',
      ],
    }),
    d.records.count('event', [...base, ago(DAY)]),
    d.records.count('event', [...base, ago(7 * DAY)]),
    d.records.aggregate('subscription', { groupBy: ['active'] }),
  ])

  const totals = { events: 0, matched: 0, unmatched: 0, nowhere: 0, pending: 0, last24h, last7d, triggerFires: 0 }
  const sources = new Map<string, Api.TriggerFlowSource>()
  const edges = new Map<string, Api.TriggerFlowEdge>()
  const perTrigger = new Map<string, Api.TriggerFlowTrigger>(
    triggers.map((t) => [t.id, { triggerId: t.id, fires: 0, lastAt: null, series: buckets.map(() => 0) }]),
  )
  for (const row of byOutcome) {
    const [source, type, routed, routingAt, reason, ids] = row.group
    const key = `${str(source) ?? ''}\u0000${str(type) ?? ''}`
    let src = sources.get(key)
    if (!src) {
      src = {
        source: str(source) ?? '',
        type: str(type) ?? '',
        events: 0,
        matched: 0,
        unmatched: 0,
        nowhere: 0,
        pending: 0,
        triggered: 0,
        lastAt: null,
      }
      sources.set(key, src)
    }
    const outcome = outcomeOf(routed, routingAt, reason)
    src.events += row.count
    src[outcome] += row.count
    src.lastAt = later(src.lastAt, row.max.receivedAt)
    totals.events += row.count
    totals[outcome] += row.count
    const fired = triggerIdsOf(ids)
    if (fired.length) src.triggered += row.count
    for (const id of fired) {
      totals.triggerFires += row.count
      const t = perTrigger.get(id)
      if (t) {
        t.fires += row.count
        t.lastAt = later(t.lastAt, row.max.receivedAt)
      }
      if (!shown.has(id)) continue
      const ek = `${key}\u0000${id}`
      const e = edges.get(ek) ?? { source: src.source, type: src.type, triggerId: id, count: 0 }
      e.count += row.count
      edges.set(ek, e)
    }
  }

  const index = new Map(buckets.map((b, i) => [b.slice(0, PREFIX[interval]), i]))
  const series = { events: buckets.map(() => 0), unmatched: buckets.map(() => 0) }
  for (const row of bySeries) {
    const [bucket, routed, routingAt, reason, ids] = row.group
    const i = typeof bucket === 'string' ? index.get(bucket) : undefined
    if (i === undefined) continue
    series.events[i]! += row.count
    if (outcomeOf(routed, routingAt, reason) === 'unmatched') series.unmatched[i]! += row.count
    for (const id of triggerIdsOf(ids)) {
      const t = perTrigger.get(id)
      if (t) t.series[i]! += row.count
    }
  }

  const contexts = new Map<string, Api.TriggerFlowContext>()
  for (const t of triggers) {
    if (!t.contextId) continue
    let c = contexts.get(t.contextId)
    if (!c) {
      const info = await d.context(t.contextId)
      c = {
        sessionId: t.contextId,
        title: info?.title ?? t.contextId,
        employee: info?.employee ?? null,
        triggerIds: [],
        fires: 0,
      }
      contexts.set(t.contextId, c)
    }
    c.triggerIds.push(t.id)
    c.fires += perTrigger.get(t.id)?.fires ?? 0
  }

  const subCount = { total: 0, active: 0 }
  for (const r of subs) {
    subCount.total += r.count
    if (r.group[0] === true) subCount.active += r.count
  }

  return {
    range: o.range,
    since,
    until: new Date(now).toISOString(),
    interval,
    buckets,
    totals,
    series,
    sources: [...sources.values()].sort(
      (a, b) => b.events - a.events || a.source.localeCompare(b.source) || a.type.localeCompare(b.type),
    ),
    triggers: [...perTrigger.values()],
    edges: [...edges.values()].sort((a, b) => b.count - a.count),
    contexts: [...contexts.values()].sort((a, b) => b.fires - a.fires || a.title.localeCompare(b.title)),
    triggerCount: { total: triggers.length, enabled: triggers.filter((t) => t.enabled).length },
    subscriptionCount: subCount,
  }
}

export interface SubscriptionSummaryOptions {
  system?: string
  active?: boolean
  q?: string
  /** Only sessions of this employee. */
  employeeId?: string
  /** Sessions the viewer may not see. */
  hiddenSessions?: Set<string>
  limit: number
  offset: number
}

/** The ids of a kind's records matching `where`, from an aggregate (no records loaded). */
export async function idsOf(records: RecordStore, kind: string, where: Condition[]): Promise<string[]> {
  const rows = await records.aggregate(kind, { where, groupBy: ['id'] })
  return rows.flatMap((r) => (typeof r.group[0] === 'string' ? [r.group[0]] : []))
}

/**
 * Subscriptions per system, and the subscribed sessions (latest subscription first), a page at a time.
 * `q` matches the subject's key or the session's title.
 */
export async function subscriptionSummary(records: RecordStore, o: SubscriptionSummaryOptions): Promise<Api.SubscriptionSummary> {
  const scope: Condition[] = []
  if (o.hiddenSessions?.size) scope.push({ field: 'sessionId', op: 'nin', value: [...o.hiddenSessions] })
  if (o.employeeId)
    scope.push({
      field: 'sessionId',
      op: 'in',
      value: await idsOf(records, 'session', [{ field: 'employeeId', op: 'eq', value: o.employeeId }]),
    })
  if (o.q) {
    const [bySubject, byTitle] = await Promise.all([
      records.aggregate('subscription', { where: [{ field: 'subjectKey', op: 'like', value: o.q }], groupBy: ['sessionId'] }),
      idsOf(records, 'session', [{ field: 'title', op: 'like', value: o.q }]),
    ])
    const ids = new Set([...bySubject.flatMap((r) => (typeof r.group[0] === 'string' ? [r.group[0]] : [])), ...byTitle])
    scope.push({ field: 'sessionId', op: 'in', value: [...ids] })
  }
  const filtered: Condition[] = [...scope]
  if (o.system) filtered.push({ field: 'subject.system', op: 'eq', value: o.system })
  if (o.active !== undefined) filtered.push({ field: 'active', op: 'eq', value: o.active })

  const [bySystem, bySession] = await Promise.all([
    records.aggregate('subscription', {
      where: scope,
      groupBy: ['subject.system', 'active'],
    }),
    records.aggregate('subscription', { where: filtered, groupBy: ['sessionId', 'active'], max: ['createdAt'] }),
  ])
  const systems = new Map<string, { system: string; active: number; ended: number }>()
  for (const r of bySystem) {
    const system = str(r.group[0]) ?? 'unknown'
    const s = systems.get(system) ?? { system, active: 0, ended: 0 }
    if (r.group[1] === true) s.active += r.count
    else s.ended += r.count
    systems.set(system, s)
  }
  const sessions = new Map<string, Api.SubscriptionSessionGroup>()
  let total = 0
  for (const r of bySession as AggregateRow[]) {
    const id = str(r.group[0])
    if (!id) continue
    total += r.count
    const g = sessions.get(id) ?? { sessionId: id, title: null, count: 0, active: 0, latestAt: null }
    g.count += r.count
    if (r.group[1] === true) g.active += r.count
    g.latestAt = later(g.latestAt, r.max.createdAt)
    sessions.set(id, g)
  }
  const ordered = [...sessions.values()].sort(
    (a, b) => (b.latestAt ?? '').localeCompare(a.latestAt ?? '') || a.sessionId.localeCompare(b.sessionId),
  )
  const page = ordered.slice(o.offset, o.offset + o.limit)
  if (page.length) {
    const found = await records.query<{ title?: string }>('session', {
      where: [{ field: 'id', op: 'in', value: page.map((g) => g.sessionId) }],
      limit: page.length,
    })
    const titles = new Map(found.items.map((x) => [x.id, x.data.title]))
    for (const g of page) g.title = titles.get(g.sessionId) ?? null
  }
  return {
    total,
    systems: [...systems.values()].sort((a, b) => b.active + b.ended - (a.active + a.ended) || a.system.localeCompare(b.system)),
    sessions: { total: ordered.length, items: page },
  }
}

/**
 * Conditions on the events a viewer may count: never DMs hidden from them, and for anyone but an admin, no
 * private (integration DM) events. Counts only; listing events checks each one (`visibleEventsPage`).
 */
export async function eventScope(vis: ChatVisibility, viewer: Viewer): Promise<Condition[]> {
  const hidden = [...(await vis.hiddenChannels(viewer.contactId))]
  const out: Condition[] = hidden.length ? [{ field: 'payload.channelId', op: 'nin', value: hidden }] : []
  if (!viewer.admin) out.push({ field: 'private', op: 'exists', value: false })
  return out
}

export function triggerFlowRoutes(s: Services, vis: ChatVisibility): Hono {
  const app = new Hono()
  const viewer = (c: Context) => viewerOf(principalOf(c))

  app.get('/api/triggers/flow', async (c) => {
    const q = c.req.query()
    const range = (q.range || '7d') as Api.TriggerRange
    if (!TRIGGER_RANGES.includes(range)) throw new ValidationError(`range must be one of ${TRIGGER_RANGES.join(', ')}`)
    const v = new Views(s)
    const triggers = await Promise.all(
      (await s.events.triggers.list()).map(
        async (t): Promise<FlowTrigger> => ({
          id: t.id,
          employeeId: t.data.employeeId,
          enabled: t.data.enabled,
          contextId: await v.triggerContext(t),
        }),
      ),
    )
    const flow = await triggerFlow(
      {
        records: s.records.store.records,
        triggers,
        async context(id) {
          const session = await v.session(id)
          if (!session) return null
          // A private context the viewer can't read shows as private, like everywhere else.
          const readable = await vis.canReadSession(viewer(c), session)
          return {
            title: readable ? session.data.title : 'Private session',
            employee: await v.employeeSummary(session.data.employeeId),
          }
        },
      },
      {
        range,
        ...(q.employeeId ? { employeeId: q.employeeId } : {}),
        ...(q.source ? { source: q.source } : {}),
        ...(q.type ? { type: q.type } : {}),
        scope: await eventScope(vis, viewer(c)),
      },
      s.clock.now(),
    )
    return c.json(flow satisfies Api.TriggerFlow)
  })

  app.get('/api/subscriptions/summary', async (c) => {
    const q = c.req.query()
    if (q.active !== undefined && q.active !== 'true' && q.active !== 'false')
      throw new ValidationError('active must be true or false')
    const hidden = await vis.hiddenWork(viewer(c))
    const summary = await subscriptionSummary(s.records.store.records, {
      ...(q.system ? { system: q.system } : {}),
      ...(q.active ? { active: q.active === 'true' } : {}),
      ...(q.q?.trim() ? { q: q.q.trim() } : {}),
      ...(q.employeeId ? { employeeId: q.employeeId } : {}),
      hiddenSessions: hidden.sessions,
      limit: intParam(q.limit, 'limit', 25, 100, 1),
      offset: intParam(q.offset, 'offset', 0),
    })
    return c.json(summary satisfies Api.SubscriptionSummary)
  })

  return app
}
