import type * as Api from '@mp/api'
import { NOISE_TYPES, TRIGGER_RANGES } from '@mp/api'
import { ValidationError } from '@mp/core'
import type { MpEvent } from '@mp/events'
import type { Condition, RecordStore } from '@mp/store'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { principalOf, viewerOf } from '../auth/guard.ts'
import { type ChatVisibility, PRIVATE_TITLE, type Viewer } from '../auth/visibility.ts'
import type { Services } from '../services.ts'
import { eventScope, idsOf, rangeBuckets } from './trigger-flow.ts'
import { BadRequestError, intParam, isoParam } from './util.ts'
import { Views, mapEvent, routingOf, routingRule } from './views.ts'

/**
 * The Events page's queries (docs/spec.md#web-ui): the event list's filters as store conditions (shared with
 * `GET /api/events`), `GET /api/events/summary` (events per outcome, source, type and bucket over a range) and
 * `GET /api/events/groups` (the events of each subject, a page of subjects at a time).
 *
 * Counts are aggregate queries, so tens of thousands of events load no event records; a page of groups loads its
 * groups' newest events (one each) and nothing else.
 */

const zero = (): Api.OutcomeCounts => ({ events: 0, session: 0, trigger: 0, unmatched: 0, nowhere: 0, pending: 0 })

const ROUTED = new Set(['true', 'false', 'matched', 'unmatched', 'nowhere', 'trigger', 'session'])

const MATCHED: Condition[] = [
  { field: 'routed', op: 'eq', value: true },
  // Delivered by a rule: its first delivery has a reason, and that isn't the fallback (which comes alone).
  { field: 'routing.deliveries.0.reason', op: 'exists', value: true },
  { field: 'routing.deliveries.0.reason', op: 'ne', value: 'fallback' },
]

/** The conditions of a `routed` filter. */
export function outcomeConditions(routed: string | undefined): Condition[] {
  if (!routed) return []
  if (!ROUTED.has(routed))
    throw new BadRequestError('routed must be true, false, matched, unmatched, nowhere, trigger or session')
  switch (routed) {
    case 'true':
      return [{ field: 'routed', op: 'eq', value: true }]
    case 'false':
      return [{ field: 'routed', op: 'eq', value: false }]
    case 'unmatched':
      // The fallback router gets an event only when no rule did (see `isUnmatched`), so one fallback delivery says it.
      return [
        { field: 'routed', op: 'eq', value: true },
        { field: 'routing.deliveries', op: 'contains', value: { reason: 'fallback' } },
      ]
    case 'matched':
      return MATCHED
    case 'trigger':
      return [
        { field: 'routed', op: 'eq', value: true },
        { field: 'routing.triggerIds.0', op: 'exists', value: true },
      ]
    case 'session':
      return [...MATCHED, { field: 'routing.triggerIds.0', op: 'exists', value: false }]
    default:
      return [
        { field: 'routed', op: 'eq', value: true },
        { field: 'routing.deliveries', op: 'eq', value: [] },
      ]
  }
}

/**
 * What `noise=hide` leaves out: reactions, and events delivered to nobody (both, by De Morgan, as two "not"s).
 * Asking for the events delivered to nobody keeps them, and leaves out only the reactions.
 */
export function noiseConditions(routed: string | undefined): Condition[] {
  const out: Condition[] = [{ field: 'type', op: 'nin', value: [...NOISE_TYPES] }]
  if (routed !== 'nowhere') out.push({ field: 'routing.deliveries', op: 'ne', value: [] })
  return out
}

/** The filters every Events request shares. */
export interface EventFilters {
  source?: string
  type?: string
  subject?: string
  triggerId?: string
  since?: string
  until?: string
  employeeId?: string
}

/** Reads the shared filters from a query string, checking the timestamps. */
export function readFilters(q: Record<string, string>): EventFilters {
  return {
    ...(q.source ? { source: q.source } : {}),
    ...(q.type ? { type: q.type } : {}),
    ...(q.subject ? { subject: q.subject } : {}),
    ...(q.triggerId ? { triggerId: q.triggerId } : {}),
    ...(q.since ? { since: isoParam(q.since, 'since') } : {}),
    ...(q.until ? { until: isoParam(q.until, 'until') } : {}),
    ...(q.employeeId ? { employeeId: q.employeeId } : {}),
  }
}

/**
 * The shared filters as store conditions. An employee's filter is their sessions, matched against each event's
 * first delivery (where a trigger's context or a subscribed session is; a fork's context is the employee's too).
 */
export async function filterConditions(records: RecordStore, f: EventFilters): Promise<Condition[]> {
  const where: Condition[] = []
  if (f.source) where.push({ field: 'source', op: 'eq', value: f.source })
  if (f.type) where.push({ field: 'type', op: 'eq', value: f.type })
  // `none`: events without a subject (the Events page's group of them).
  if (f.subject === 'none') where.push({ field: 'subjectKey', op: 'exists', value: false })
  else if (f.subject) where.push({ field: f.subject.includes(':') ? 'subjectKey' : 'subject.id', op: 'eq', value: f.subject })
  if (f.triggerId) where.push({ field: 'routing.triggerIds', op: 'contains', value: f.triggerId })
  if (f.since) where.push({ field: 'receivedAt', op: 'gte', value: f.since })
  if (f.until) where.push({ field: 'receivedAt', op: 'lt', value: f.until })
  if (f.employeeId) {
    const sessions = await idsOf(records, 'session', [{ field: 'employeeId', op: 'eq', value: f.employeeId }])
    where.push({ field: 'routing.deliveries.0.sessionId', op: 'in', value: sessions })
  }
  return where
}

/** The outcome of an aggregate group: routed, whether routing was stored, its first delivery's reason and trigger. */
export function outcomeOf(routed: unknown, routingAt: unknown, firstReason: unknown, firstTrigger: unknown): Api.EventOutcome {
  if (routed !== true) return 'pending'
  // Routed before routing facts were stored on the event: nothing to tell; counted with "delivered to nobody".
  if (routingAt === null) return 'nowhere'
  if (firstReason === 'fallback') return 'unmatched'
  if (firstReason === null) return 'nowhere'
  return firstTrigger !== null ? 'trigger' : 'session'
}

/** Whether `noise=hide` leaves an aggregate group out (see `noiseConditions`). */
const isNoise = (type: unknown, routingAt: unknown, firstReason: unknown, routed: unknown) =>
  (typeof type === 'string' && NOISE_TYPES.includes(type)) || (routed === true && routingAt !== null && firstReason === null)

/** The group fields an outcome needs, in `outcomeOf`'s order. */
const OUTCOME_FIELDS = [
  'routed',
  { field: 'routing.at', prefix: 1 },
  'routing.deliveries.0.reason',
  'routing.triggerIds.0',
] as const

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)

/** Characters of an ISO timestamp that make its bucket. */
const PREFIX = { hour: 13, day: 10 } as const

/** At most this many sources get their own series; the rest are `other`. */
const SERIES_SOURCES = 4

export interface SummaryOptions {
  range: Api.TriggerRange
  /** Conditions from the shared filters, without `since`, `until` or an outcome. */
  where: Condition[]
  /** Conditions from the shared filters except source and type (the filter's choices). */
  choices: Condition[]
  text?: string
}

/** Events over a range per outcome, source, type and bucket: three aggregate queries. */
export async function eventSummary(records: RecordStore, o: SummaryOptions, now: number): Promise<Api.EventSummary> {
  const { since, buckets, interval } = rangeBuckets(o.range, now)
  const inRange: Condition = { field: 'receivedAt', op: 'gte', value: since }
  const text = o.text ? { text: o.text } : {}
  const [byOutcome, bySeries, byKind] = await Promise.all([
    records.aggregate('event', { where: [...o.where, inRange], ...text, groupBy: ['type', ...OUTCOME_FIELDS] }),
    records.aggregate('event', {
      where: [...o.where, inRange],
      ...text,
      groupBy: [{ field: 'receivedAt', prefix: PREFIX[interval] }, 'source'],
    }),
    records.aggregate('event', { where: [...o.choices, inRange], ...text, groupBy: ['source', 'type'] }),
  ])

  const totals = zero()
  const noise = zero()
  for (const r of byOutcome) {
    const [type, routed, routingAt, reason, trigger] = r.group
    const outcome = outcomeOf(routed, routingAt, reason, trigger)
    totals.events += r.count
    totals[outcome] += r.count
    if (isNoise(type, routingAt, reason, routed)) {
      noise.events += r.count
      noise[outcome] += r.count
    }
  }

  const perSource = new Map<string, number>()
  for (const r of bySeries) {
    const source = str(r.group[1]) ?? ''
    perSource.set(source, (perSource.get(source) ?? 0) + r.count)
  }
  const top = [...perSource.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, perSource.size > SERIES_SOURCES + 1 ? SERIES_SOURCES : SERIES_SOURCES + 1)
    .map(([s]) => s)
  const index = new Map(buckets.map((b, i) => [b.slice(0, PREFIX[interval]), i]))
  const series = new Map<string, number[]>(top.map((s) => [s, buckets.map(() => 0)]))
  for (const r of bySeries) {
    const i = typeof r.group[0] === 'string' ? index.get(r.group[0]) : undefined
    if (i === undefined) continue
    const source = str(r.group[1]) ?? ''
    const key = series.has(source) ? source : 'other'
    if (!series.has(key))
      series.set(
        key,
        buckets.map(() => 0),
      )
    series.get(key)![i]! += r.count
  }

  const sources = new Map<string, number>()
  const types: Api.EventSummary['types'] = []
  for (const r of byKind) {
    const source = str(r.group[0]) ?? ''
    sources.set(source, (sources.get(source) ?? 0) + r.count)
    types.push({ source, type: str(r.group[1]) ?? '', count: r.count })
  }
  return {
    range: o.range,
    since,
    until: new Date(now).toISOString(),
    interval,
    buckets,
    totals,
    noise,
    series: [...series.entries()].map(([source, counts]) => ({ source, counts })),
    sources: [...sources.entries()]
      .map(([source, count]) => ({ source, count }))
      .sort((a, b) => b.count - a.count || a.source.localeCompare(b.source)),
    types: types.sort((a, b) => b.count - a.count || a.source.localeCompare(b.source) || a.type.localeCompare(b.type)),
  }
}

export interface GroupsOptions {
  /** Every condition of the list (filters, outcome, noise, the viewer's scope). */
  where: Condition[]
  text?: string
  /** Newest activity first (default), or most events first. */
  sort?: 'latest' | 'count'
  limit: number
  offset: number
}

/** A group with its newest event still a domain record (the route enriches it for the viewer). */
export type RawGroup = Omit<Api.EventGroup, 'latest' | 'subject'> & { latest: MpEvent | null }

/**
 * The events of each subject, newest activity first, a page of subjects at a time: one aggregate query for every
 * group's counts, then each shown group's newest event.
 */
export async function eventGroups(
  records: RecordStore,
  o: GroupsOptions,
): Promise<{ total: number; events: number; items: RawGroup[] }> {
  const rows = await records.aggregate('event', {
    where: o.where,
    ...(o.text ? { text: o.text } : {}),
    groupBy: ['subjectKey', 'type', ...OUTCOME_FIELDS],
    max: ['receivedAt'],
  })
  const groups = new Map<string | null, RawGroup & { typeCounts: Map<string, number> }>()
  let events = 0
  for (const r of rows) {
    const [key, type, routed, routingAt, reason, trigger] = r.group
    const k = str(key)
    let g = groups.get(k)
    if (!g) {
      g = {
        subjectKey: k,
        count: 0,
        latestAt: null,
        outcomes: { session: 0, trigger: 0, unmatched: 0, nowhere: 0, pending: 0 },
        types: [],
        latest: null,
        typeCounts: new Map(),
      }
      groups.set(k, g)
    }
    events += r.count
    g.count += r.count
    g.outcomes[outcomeOf(routed, routingAt, reason, trigger)] += r.count
    const t = str(type) ?? ''
    g.typeCounts.set(t, (g.typeCounts.get(t) ?? 0) + r.count)
    const at = str(r.max.receivedAt)
    if (at && (!g.latestAt || at > g.latestAt)) g.latestAt = at
  }
  const ordered = [...groups.values()].sort(
    (a, b) =>
      (o.sort === 'count' ? b.count - a.count : 0) ||
      (b.latestAt ?? '').localeCompare(a.latestAt ?? '') ||
      (a.subjectKey ?? '').localeCompare(b.subjectKey ?? ''),
  )
  const page = ordered.slice(o.offset, o.offset + o.limit)
  const items = await Promise.all(
    page.map(async ({ typeCounts, ...g }): Promise<RawGroup> => {
      const own: Condition =
        g.subjectKey === null
          ? { field: 'subjectKey', op: 'exists', value: false }
          : { field: 'subjectKey', op: 'eq', value: g.subjectKey }
      const latest = await records.query('event', {
        where: [...o.where, own],
        ...(o.text ? { text: o.text } : {}),
        orderBy: { field: 'receivedAt', dir: 'desc' },
        limit: 1,
      })
      return {
        ...g,
        types: [...typeCounts.entries()]
          .map(([type, count]) => ({ type, count }))
          .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type)),
        latest: (latest.items[0] as MpEvent | undefined) ?? null,
      }
    }),
  )
  return { total: ordered.length, events, items }
}

/** Who caused an event and which sessions took it, named for the viewer (private sessions stay private). */
export class EventEnricher {
  private readable = new Map<string, Promise<{ title: string; employee: Api.EmployeeSummary | null } | null>>()

  constructor(
    readonly v: Views,
    readonly vis: ChatVisibility,
    readonly viewer: Viewer,
  ) {}

  /** A session's title (or `PRIVATE_TITLE`) and employee, or null for one that is gone. */
  session(id: string) {
    if (!this.readable.has(id))
      this.readable.set(
        id,
        (async () => {
          const s = await this.v.session(id)
          if (!s) return null
          const title = (await this.vis.canReadSession(this.viewer, s)) ? s.data.title : PRIVATE_TITLE
          return { title, employee: await this.v.employeeSummary(s.data.employeeId) }
        })(),
      )
    return this.readable.get(id)!
  }

  async who(e: MpEvent): Promise<Api.EventActor | undefined> {
    const d = e.data
    const p = (d.payload && typeof d.payload === 'object' && !Array.isArray(d.payload) ? d.payload : {}) as Record<
      string,
      unknown
    >
    const author = p.author as { kind?: unknown; id?: unknown } | undefined
    const ref =
      d.actorContactId !== undefined
        ? { kind: 'contact', id: d.actorContactId }
        : author && typeof author.kind === 'string' && typeof author.id === 'string'
          ? { kind: author.kind, id: author.id }
          : null
    if (ref) {
      const a = await this.v.author(ref)
      if (a.type === 'session') {
        const s = await this.session(a.id)
        return { type: 'session', id: a.id, name: s?.title ?? a.name }
      }
      return { type: a.type === 'employee' ? 'employee' : 'person', id: a.id, name: a.name }
    }
    if (typeof p.bot_id === 'string') return { type: 'bot', name: p.bot_id }
    if (typeof p.user === 'string') return { type: 'unknown', name: p.user }
    return undefined
  }

  async handledBy(e: MpEvent): Promise<Api.EventHandler[] | undefined> {
    const routing = routingOf(e)
    if (!routing) return undefined
    return Promise.all(
      routing.deliveries.map(async (d): Promise<Api.EventHandler> => {
        // Routing facts are stored data: an older or partial one may lack the outcome.
        const sessionId = d.outcome?.sessionId ?? d.sessionId
        const s = await this.session(sessionId)
        return {
          sessionId,
          title: s?.title ?? sessionId,
          employee: s?.employee ?? null,
          rule: routingRule(d.reason),
          ...(d.triggerId ? { triggerId: d.triggerId } : {}),
          ...(d.outcome?.runId ? { runId: d.outcome.runId } : {}),
        }
      }),
    )
  }

  async event(e: MpEvent): Promise<Api.ApiEvent> {
    const mapped = mapEvent(e)
    const [who, handledBy] = await Promise.all([this.who(e), this.handledBy(e)])
    return { ...mapped, data: { ...mapped.data, ...(who ? { who } : {}), ...(handledBy ? { handledBy } : {}) } }
  }

  events(es: MpEvent[]): Promise<Api.ApiEvent[]> {
    return Promise.all(es.map((e) => this.event(e)))
  }

  /** The sessions, triggers and subscriptions an event's routing names. */
  async names(s: Services, e: MpEvent): Promise<Api.EventNames> {
    const out: Api.EventNames = { sessions: {}, triggers: {}, subscriptions: {} }
    const routing = routingOf(e)
    for (const d of routing?.deliveries ?? []) {
      for (const id of new Set([d.sessionId, d.outcome?.sessionId].filter((x): x is string => !!x))) {
        const ses = await this.session(id)
        if (ses) out.sessions[id] = ses
      }
      if (d.triggerId && !out.triggers[d.triggerId]) {
        const t = await s.events.triggers.get(d.triggerId)
        if (t)
          out.triggers[d.triggerId] = { name: t.data.name, source: t.data.match.source ?? '*', type: t.data.match.type ?? '*' }
      }
      if (d.subscriptionId && !out.subscriptions[d.subscriptionId]) {
        const sub = await s.records.get<{ subject: { system: string; id: string } }>('subscription', d.subscriptionId)
        if (sub) out.subscriptions[d.subscriptionId] = { subject: `${sub.data.subject.system}:${sub.data.subject.id}` }
      }
    }
    return out
  }
}

export function eventExploreRoutes(s: Services, vis: ChatVisibility): Hono {
  const app = new Hono()
  const viewer = (c: Context) => viewerOf(principalOf(c))
  const records = () => s.records.store.records

  app.get('/api/events/summary', async (c) => {
    const q = c.req.query()
    const range = (q.range || '7d') as Api.TriggerRange
    if (!TRIGGER_RANGES.includes(range)) throw new ValidationError(`range must be one of ${TRIGGER_RANGES.join(', ')}`)
    const scope = await eventScope(vis, viewer(c))
    const f = readFilters(q)
    // A range is the summary's own: `since` and `until` narrow lists, not the counts above them.
    const { since: _s, until: _u, ...rest } = f
    const where = [...scope, ...(await filterConditions(records(), rest))]
    const { source: _src, type: _t, ...others } = rest
    const choices = [...scope, ...(await filterConditions(records(), others))]
    const summary = await eventSummary(
      records(),
      { range, where, choices, ...(q.q?.trim() ? { text: q.q.trim() } : {}) },
      s.clock.now(),
    )
    return c.json(summary satisfies Api.EventSummary)
  })

  app.get('/api/events/groups', async (c) => {
    const q = c.req.query()
    if (q.noise !== undefined && q.noise !== 'hide') throw new BadRequestError('noise must be hide')
    if (q.sort !== undefined && q.sort !== 'latest' && q.sort !== 'count')
      throw new BadRequestError('sort must be latest or count')
    const where = [
      ...(await eventScope(vis, viewer(c))),
      ...(await filterConditions(records(), readFilters(q))),
      ...outcomeConditions(q.routed),
      ...(q.noise === 'hide' ? noiseConditions(q.routed) : []),
    ]
    const page = await eventGroups(records(), {
      where,
      ...(q.q?.trim() ? { text: q.q.trim() } : {}),
      ...(q.sort === 'count' ? { sort: 'count' as const } : {}),
      limit: intParam(q.limit, 'limit', 25, 100, 1),
      offset: intParam(q.offset, 'offset', 0),
    })
    const enrich = new EventEnricher(new Views(s), vis, viewer(c))
    const items = await Promise.all(
      page.items.map(async (g): Promise<Api.EventGroup> => {
        const latest = g.latest ? await enrich.event(g.latest) : null
        return { ...g, subject: latest?.data.subject ?? null, latest }
      }),
    )
    return c.json({ total: page.total, events: page.events, items } satisfies Api.EventGroups)
  })

  return app
}
