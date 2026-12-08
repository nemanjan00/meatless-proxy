import type * as Api from '@mp/api'
import { ACTIVITY_RANGES, ASSISTANT_NAME, isAssistantEmployee } from '@mp/api'
import { DeniedError, ValidationError } from '@mp/core'
import type { RunData, RunResponse } from '@mp/sessions'
import type { Condition, StoredRecord, Store } from '@mp/store'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { principalOf } from '../auth/guard.ts'
import type { Services } from '../services.ts'
import { sourceLabel } from './usage-activity.ts'

/**
 * Usage → Activity, response times (docs/spec.md#response-times): for runs a person's message started, the time
 * to the first reply that reached them and to the run's end, per employee and per channel, how many got no
 * reply, and the slowest. Admins only: `GET /api/usage/response-times?range=`.
 *
 * The runs keep their times (`data.response`, set by the stdlib's response-time policy), so this is two aggregate
 * queries (the first-reply times and the end times, each grouped by employee, source, channel and value) and two
 * small queries for the lists. Percentiles come from the grouped values and their counts.
 */

const HOUR = 3_600_000
const RANGE_HOURS: Record<Api.ActivityRange, number> = { '24h': 24, '7d': 24 * 7, '30d': 24 * 30, '90d': 24 * 90 }
/** Runs in the slowest and unanswered lists. */
const LIST = 10

export interface ResponseTimesDeps {
  store: Store
  /** Display names; unknown ids fall back to the id. */
  name(kind: 'employee' | 'contact' | 'session', id: string): Promise<string | undefined>
}

/** Nearest-rank percentile `p` (0–1) of values given as `[value, count]`, sorted by value. */
export function percentile(sorted: [number, number][], p: number): number | null {
  const n = sorted.reduce((a, [, c]) => a + c, 0)
  if (!n) return null
  const rank = Math.max(1, Math.ceil(p * n))
  let seen = 0
  for (const [v, c] of sorted) {
    seen += c
    if (seen >= rank) return v
  }
  return sorted[sorted.length - 1]![0]
}

interface Acc {
  replied: number
  unanswered: number
  first: Map<number, number>
  done: Map<number, number>
}
const acc = (): Acc => ({ replied: 0, unanswered: 0, first: new Map(), done: new Map() })
const add = (m: Map<number, number>, v: number, c: number) => m.set(v, (m.get(v) ?? 0) + c)
const pct = (m: Map<number, number>): Api.ResponsePercentiles => {
  const sorted = [...m.entries()].sort((a, b) => a[0] - b[0])
  return { median: percentile(sorted, 0.5), p90: percentile(sorted, 0.9) }
}
const statsOf = (a: Acc): Api.ResponseStats => ({
  asked: a.replied + a.unanswered,
  replied: a.replied,
  unanswered: a.unanswered,
  firstReply: pct(a.first),
  done: pct(a.done),
})

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/** The response times of runs started over `range`, ending at `now` (ms). */
export async function responseTimes(d: ResponseTimesDeps, range: Api.ActivityRange, now: number): Promise<Api.ResponseTimes> {
  const since = new Date(now - RANGE_HOURS[range] * HOUR).toISOString()
  const until = new Date(now).toISOString()
  const inRange: Condition[] = [
    { field: 'createdAt', op: 'gte', value: since },
    { field: 'createdAt', op: 'lt', value: until },
  ]
  const records = d.store.records
  const groupBy = ['employeeId', 'cause.source', 'response.channel']
  const [firsts, dones, slowest, unanswered] = await Promise.all([
    records.aggregate('run', {
      where: [...inRange, { field: 'response.outcome', op: 'exists', value: true }],
      groupBy: [...groupBy, 'response.outcome', 'response.firstReplyS'],
      max: ['response.channelName'],
    }),
    records.aggregate('run', {
      where: [...inRange, { field: 'response.outcome', op: 'in', value: ['replied', 'unanswered'] }],
      groupBy: [...groupBy, 'response.doneS'],
    }),
    records.query<RunData>('run', {
      where: [...inRange, { field: 'response.firstReplyS', op: 'exists', value: true }],
      orderBy: { field: 'response.firstReplyS', dir: 'desc' },
      limit: LIST,
    }),
    records.query<RunData>('run', {
      where: [...inRange, { field: 'response.outcome', op: 'eq', value: 'unanswered' }],
      orderBy: { field: 'createdAt', dir: 'desc' },
      limit: LIST,
    }),
  ])

  const total = acc()
  let declined = 0
  let handedOff = 0
  const employees = new Map<string, Acc>()
  const channels = new Map<string, Acc & { source: string; label: string }>()
  const employeeAcc = (id: string) => employees.get(id) ?? employees.set(id, acc()).get(id)!
  const channelAcc = (source: string, channel: string | null, name: string | null) => {
    const key = channel ? `${source}:${channel}` : source
    let a = channels.get(key)
    if (!a) {
      a = { ...acc(), source, label: name ?? channel ?? sourceLabel(source) }
      channels.set(key, a)
    } else if (name && a.label === channel) a.label = name
    return a
  }

  for (const r of firsts) {
    const [employee, source, channel, outcome, first] = [
      str(r.group[0]),
      str(r.group[1]) ?? 'unknown',
      str(r.group[2]),
      r.group[3],
      num(r.group[4]),
    ]
    if (outcome === 'declined') declined += r.count
    if (outcome === 'handed_off') handedOff += r.count
    if (outcome !== 'replied' && outcome !== 'unanswered') continue
    const targets = [total, channelAcc(source, channel, str(r.max['response.channelName']))]
    if (employee) targets.push(employeeAcc(employee))
    for (const a of targets) {
      if (outcome === 'unanswered') a.unanswered += r.count
      else {
        a.replied += r.count
        if (first !== null) add(a.first, first, r.count)
      }
    }
  }
  for (const r of dones) {
    const [employee, source, channel, done] = [str(r.group[0]), str(r.group[1]) ?? 'unknown', str(r.group[2]), num(r.group[3])]
    if (done === null) continue
    const targets = [total, channelAcc(source, channel, null)]
    if (employee) targets.push(employeeAcc(employee))
    for (const a of targets) add(a.done, done, r.count)
  }

  const named = async (kind: 'employee' | 'contact' | 'session', id: string) => {
    if (kind === 'employee' && isAssistantEmployee(id)) return ASSISTANT_NAME
    return (await d.name(kind, id).catch(() => undefined)) ?? id
  }
  const byAsked = <T extends Api.ResponseStats>(a: T, b: T) => b.asked - a.asked || b.unanswered - a.unanswered
  const runRow = async (r: StoredRecord<RunData>): Promise<Api.ResponseRun> => {
    const x = r.data.response as RunResponse
    return {
      runId: r.id,
      sessionId: r.data.sessionId,
      sessionTitle: await named('session', r.data.sessionId),
      employeeId: r.data.employeeId,
      employeeName: await named('employee', r.data.employeeId),
      personId: x.personId,
      personName: await named('contact', x.personId),
      source: r.data.cause.source ?? 'unknown',
      channelName: x.channelName ?? x.channel ?? null,
      askedAt: x.askedAt,
      firstReplyS: x.firstReplyS ?? null,
      doneS: x.doneS ?? null,
      outcome: x.outcome ?? 'unanswered',
    }
  }

  return {
    range,
    since,
    until,
    totals: { ...statsOf(total), declined, handedOff },
    employees: (
      await Promise.all(
        [...employees.entries()].map(async ([employeeId, a]) => ({
          employeeId,
          name: await named('employee', employeeId),
          ...statsOf(a),
        })),
      )
    ).sort(byAsked),
    channels: [...channels.entries()]
      .map(([key, a]) => ({ key, source: a.source, label: a.label, ...statsOf(a) }))
      .filter((c) => c.asked > 0)
      .sort(byAsked),
    slowest: await Promise.all(slowest.items.map(runRow)),
    unanswered: await Promise.all(unanswered.items.map(runRow)),
  }
}

const adminOnly = (c: Context) => {
  if (principalOf(c).access !== 'admin') throw new DeniedError('only admins can see response times')
}

export function responseTimesRoutes(s: Services): Hono {
  const app = new Hono()
  const deps: ResponseTimesDeps = {
    store: s.records.store,
    async name(kind, id) {
      if (kind === 'employee') return (await s.directory.employees.get(id))?.data.name
      if (kind === 'contact') return (await s.directory.contacts.get(id))?.data.name
      return (await s.sessions.get(id))?.data.title
    },
  }
  app.get('/api/usage/response-times', async (c) => {
    adminOnly(c)
    const range = (c.req.query('range') || '7d') as Api.ActivityRange
    if (!ACTIVITY_RANGES.includes(range)) throw new ValidationError(`range must be one of ${ACTIVITY_RANGES.join(', ')}`)
    return c.json((await responseTimes(deps, range, s.clock.now())) satisfies Api.ResponseTimes)
  })
  return app
}
