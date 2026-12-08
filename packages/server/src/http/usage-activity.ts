import type * as Api from '@mp/api'
import { ACTIVITY_RANGES, ASSISTANT_NAME, isAssistantEmployee } from '@mp/api'
import { DeniedError, ValidationError } from '@mp/core'
import type { AggregateRow, Condition, Store } from '@mp/store'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { principalOf } from '../auth/guard.ts'
import type { Services } from '../services.ts'
import { runCosts } from './usage-run-costs.ts'

/**
 * Usage → Activity (docs/spec.md#usage): who asks the employees for work, how much each employee and
 * project gets, and where it comes from, over a period. Admins only: `GET /api/usage/activity?range=`.
 *
 * Everything comes from four aggregate queries (the store groups and counts; nothing is loaded record by
 * record): runs started in the period by requester, employee, session and source; runs per time bucket
 * and source; the usage ledger by requester, employee and session (tokens and cost); and events received
 * by source and sender. Projects are reached through the sessions linked to them.
 */

const HOUR = 3_600_000
const RANGE_HOURS: Record<Api.ActivityRange, number> = { '24h': 24, '7d': 24 * 7, '30d': 24 * 30, '90d': 24 * 90 }

/** Deliveries only noted into a session's history (no model call) end with this output; they aren't work. */
const NOTED_OUTPUT = 'noted'

const CAUSE_LABELS: Record<string, string> = {
  'cause:fork': 'Subtasks',
  'cause:loop': 'Loops',
  'cause:manual': 'Manual',
  'cause:wake': 'Wake-ups',
  'cause:event': 'Events (source not recorded)',
}

/** The source key of a run: its event's source, else `cause:<type>`. */
export const sourceKey = (source: unknown, type: unknown): string =>
  typeof source === 'string' && source ? source : `cause:${typeof type === 'string' ? type : 'event'}`

export const sourceLabel = (key: string): string => CAUSE_LABELS[key] ?? key

export interface ActivityDeps {
  store: Store
  /** Display names; unknown ids fall back to the id. */
  name(kind: 'employee' | 'contact' | 'project', id: string): Promise<string | undefined>
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
const later = (a: string | null, b: unknown) => (typeof b === 'string' && (!a || b > a) ? b : a)

interface Acc {
  runs: number
  sessions: Set<string>
  steps: number
  activeMs: number
  tokens: number
  costUsd: number
  lastActive: string | null
  people: Set<string>
  employees: Set<string>
  bySource: Record<string, number>
}

const acc = (): Acc => ({
  runs: 0,
  sessions: new Set(),
  steps: 0,
  activeMs: 0,
  tokens: 0,
  costUsd: 0,
  lastActive: null,
  people: new Set(),
  employees: new Set(),
  bySource: {},
})

const countsOf = (a: Acc): Api.ActivityCounts => ({
  runs: a.runs,
  sessions: a.sessions.size,
  steps: a.steps,
  activeMs: a.activeMs,
  tokens: a.tokens,
  costUsd: a.costUsd,
  lastActive: a.lastActive,
})

const byTraffic = <T extends Api.ActivityCounts>(a: T, b: T) => b.runs - a.runs || b.tokens - a.tokens

/** The activity over `range`, ending at `now` (ms). */
export async function usageActivity(d: ActivityDeps, range: Api.ActivityRange, now: number): Promise<Api.UsageActivity> {
  const hours = RANGE_HOURS[range]
  const since = new Date(now - hours * HOUR).toISOString()
  const until = new Date(now).toISOString()
  const interval = hours <= 48 ? 'hour' : 'day'
  const inRange: Condition[] = [
    { field: 'createdAt', op: 'gte', value: since },
    { field: 'createdAt', op: 'lt', value: until },
  ]
  const runWhere: Condition[] = [...inRange, { field: 'result.output', op: 'ne', value: NOTED_OUTPUT }]
  const records = d.store.records

  const [runs, buckets, usage, events, projectLinks, perRun] = await Promise.all([
    records.aggregate('run', {
      where: runWhere,
      groupBy: ['requesterId', 'employeeId', 'sessionId', 'cause.source', 'cause.type'],
      sum: ['steps', 'activeMs'],
      max: ['createdAt'],
    }),
    records.aggregate('run', {
      where: runWhere,
      groupBy: [{ field: 'createdAt', prefix: interval === 'hour' ? 13 : 10 }, 'cause.source', 'cause.type'],
    }),
    records.aggregate('usage', {
      where: [
        { field: 'at', op: 'gte', value: since },
        { field: 'at', op: 'lt', value: until },
      ],
      groupBy: ['requesterId', 'employeeId', 'sessionId'],
      sum: ['promptTokens', 'completionTokens', 'costUsd'],
    }),
    records.aggregate('event', { where: inRange, groupBy: ['source', 'actorContactId'] }),
    d.store.links.query({ from: { kind: 'session' }, to: { kind: 'project' } }),
    runCosts(d, since, until),
  ])

  // Sessions → projects (any link but a mention, like the session list).
  const projectsOf = new Map<string, string[]>()
  for (const l of projectLinks) {
    if (l.role === 'mentions') continue
    const list = projectsOf.get(l.from.id) ?? []
    if (!list.includes(l.to.id)) list.push(l.to.id)
    projectsOf.set(l.from.id, list)
  }

  const people = new Map<string, Acc & { events: number }>()
  const employees = new Map<string, Acc>()
  const projects = new Map<string, Acc>()
  const sources = new Map<string, Acc & { events: number }>()
  const total = { ...acc(), events: 0 }
  const personAcc = (id: string) => people.get(id) ?? people.set(id, { ...acc(), events: 0 }).get(id)!
  const get = (m: Map<string, Acc>, id: string) => m.get(id) ?? m.set(id, acc()).get(id)!
  const sourceAcc = (key: string) => sources.get(key) ?? sources.set(key, { ...acc(), events: 0 }).get(key)!

  const addRun = (a: Acc, r: AggregateRow, who: string | null, employee: string | null, session: string | null, src: string) => {
    a.runs += r.count
    a.steps += r.sum.steps ?? 0
    a.activeMs += r.sum.activeMs ?? 0
    a.lastActive = later(a.lastActive, r.max.createdAt)
    if (session) a.sessions.add(session)
    if (who) a.people.add(who)
    if (employee) a.employees.add(employee)
    a.bySource[src] = (a.bySource[src] ?? 0) + r.count
  }

  for (const r of runs) {
    const [who, employee, session] = r.group.slice(0, 3).map(str)
    const src = sourceKey(r.group[3], r.group[4])
    const targets: Acc[] = [total, sourceAcc(src)]
    if (who) targets.push(personAcc(who))
    if (employee) targets.push(get(employees, employee))
    for (const p of session ? (projectsOf.get(session) ?? []) : []) targets.push(get(projects, p))
    for (const a of targets) addRun(a, r, who ?? null, employee ?? null, session ?? null, src)
  }

  for (const r of usage) {
    const [who, employee, session] = r.group.map(str)
    const tokens = (r.sum.promptTokens ?? 0) + (r.sum.completionTokens ?? 0)
    const cost = r.sum.costUsd ?? 0
    const targets: Acc[] = [total]
    if (who) targets.push(personAcc(who))
    if (employee) targets.push(get(employees, employee))
    for (const p of session ? (projectsOf.get(session) ?? []) : []) targets.push(get(projects, p))
    for (const a of targets) {
      a.tokens += tokens
      a.costUsd += cost
    }
  }

  for (const r of events) {
    const source = str(r.group[0]) ?? 'unknown'
    const who = str(r.group[1])
    total.events += r.count
    const s = sourceAcc(source)
    s.events += r.count
    if (who) {
      s.people.add(who)
      personAcc(who).events += r.count
    }
  }

  const named = async (kind: 'employee' | 'contact' | 'project', key: string) =>
    (await d.name(kind, key).catch(() => undefined)) ?? key

  const personRows = await Promise.all(
    [...people.entries()].map(
      async ([contactId, a]): Promise<Api.ActivityPerson> => ({
        contactId,
        name: await named('contact', contactId),
        ...countsOf(a),
        events: a.events,
        employees: a.employees.size,
      }),
    ),
  )
  const employeeRows = await Promise.all(
    [...employees.entries()].map(
      async ([employeeId, a]): Promise<Api.ActivityEmployee> => ({
        employeeId,
        name: await named('employee', employeeId),
        ...(isAssistantEmployee(employeeId) ? { assistant: true as const } : {}),
        ...countsOf(a),
        people: a.people.size,
        bySource: a.bySource,
      }),
    ),
  )
  const projectRows = await Promise.all(
    [...projects.entries()].map(
      async ([projectId, a]): Promise<Api.ActivityProject> => ({
        projectId,
        name: await named('project', projectId),
        ...countsOf(a),
        people: a.people.size,
      }),
    ),
  )
  const sourceRows: Api.ActivitySource[] = [...sources.entries()]
    .map(([key, a]) => ({
      key,
      label: sourceLabel(key),
      runs: a.runs,
      sessions: a.sessions.size,
      people: a.people.size,
      events: a.events,
    }))
    .sort((a, b) => b.runs - a.runs || b.events - a.events || (a.key < b.key ? -1 : 1))

  // Runs per bucket, one series per source (most runs first).
  const points = new Map<string, Record<string, number>>()
  const keyTotals = new Map<string, number>()
  for (const r of buckets) {
    const t = str(r.group[0])
    if (!t) continue
    const key = sourceKey(r.group[1], r.group[2])
    const p = points.get(t) ?? {}
    p[key] = (p[key] ?? 0) + r.count
    points.set(t, p)
    keyTotals.set(key, (keyTotals.get(key) ?? 0) + r.count)
  }
  const keys = [...keyTotals.entries()].sort((a, b) => b[1] - a[1]).map(([key]) => key)
  const series: Api.UsageSeries = {
    interval,
    keys: keys.map((key) => ({ key, label: sourceLabel(key) })),
    points: [...points.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([t, p]) => ({ t: interval === 'hour' ? `${t}:00` : t, ...Object.fromEntries(keys.map((k) => [k, p[k] ?? 0])) })),
  }

  return {
    range,
    since,
    until,
    interval,
    totals: { ...countsOf(total), people: total.people.size, events: total.events },
    people: personRows.sort(byTraffic),
    employees: employeeRows.sort(byTraffic),
    projects: projectRows.sort(byTraffic),
    sources: sourceRows,
    series,
    runCosts: perRun,
  }
}

const adminOnly = (c: Context) => {
  if (principalOf(c).access !== 'admin') throw new DeniedError('only admins can see who uses the employees')
}

export function usageActivityRoutes(s: Services): Hono {
  const app = new Hono()
  const deps: ActivityDeps = {
    store: s.records.store,
    async name(kind, id) {
      if (kind === 'employee') return isAssistantEmployee(id) ? ASSISTANT_NAME : (await s.directory.employees.get(id))?.data.name
      if (kind === 'contact') return (await s.directory.contacts.get(id))?.data.name
      return (await s.directory.projects.get(id))?.data.name
    },
  }
  app.get('/api/usage/activity', async (c) => {
    adminOnly(c)
    const range = (c.req.query('range') || '7d') as Api.ActivityRange
    if (!ACTIVITY_RANGES.includes(range)) throw new ValidationError(`range must be one of ${ACTIVITY_RANGES.join(', ')}`)
    return c.json((await usageActivity(deps, range, s.clock.now())) satisfies Api.UsageActivity)
  })
  return app
}
