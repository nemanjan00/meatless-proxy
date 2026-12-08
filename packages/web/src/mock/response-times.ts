import {
  type ActivityRange,
  type ApiRecord,
  ApiRequestError,
  type ContactData,
  type EmployeeData,
  type ResponsePercentiles,
  type ResponseRun,
  type ResponseStats,
  type ResponseTimes,
  type ResponseTimesApi,
} from '@mp/api'
import { CON, EMP, rng, SES } from './data.ts'

/** What the response-times mock borrows from the mock API. */
export interface MockResponseTimesHelpers {
  delay<T>(v: T): Promise<T>
  get<T>(kind: string, id: string): ApiRecord<T> | undefined
  whoami(): Promise<{ access: string }>
}

const HOUR = 3_600_000
const RANGE_HOURS: Record<ActivityRange, number> = { '24h': 24, '7d': 24 * 7, '30d': 24 * 30, '90d': 24 * 90 }

interface MockAsk {
  at: number
  employeeId: string
  personId: string
  sessionId: string
  source: string
  channel: string | null
  firstReplyS: number | null
  doneS: number
  outcome: ResponseRun['outcome']
}

const PEOPLE = [CON.ana, CON.bob, CON.chen, CON.eli]
/** Where each employee is asked, and how quick it usually is (seconds to a first reply). */
const EMPLOYEES: { id: string; typical: number; places: [string, string | null][]; sessions: string[] }[] = [
  {
    id: EMP.billing,
    typical: 40,
    places: [
      ['slack', '#billing'],
      ['slack', '#lunch'],
      ['chat', '#general'],
    ],
    sessions: [SES.pay123, SES.inv1001, SES.pay131],
  },
  {
    id: EMP.infra,
    typical: 120,
    places: [
      ['slack', '#infra'],
      ['gitlab', null],
    ],
    sessions: [SES.inc42, SES.deploy214],
  },
  {
    id: EMP.support,
    typical: 25,
    places: [
      ['chat', '#support'],
      ['slack', 'DM'],
    ],
    sessions: [SES.sup88, SES.sup91],
  },
]

/** Ninety days of made-up requests from people, the same for the same `now` hour. */
function generate(now: number): MockAsk[] {
  const rand = rng(11)
  const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)]!
  const end = Math.floor(now / HOUR) * HOUR
  const out: MockAsk[] = []
  for (let t = end - 90 * 24 * HOUR; t <= end; t += HOUR) {
    const h = new Date(t).getUTCHours()
    if (h < 7 || h > 18 || rand() < 0.4) continue
    const e = pick(EMPLOYEES)
    const [source, channel] = pick(e.places)
    const r = rand()
    const outcome: MockAsk['outcome'] = r < 0.05 ? 'unanswered' : r < 0.1 ? 'declined' : r < 0.16 ? 'handed_off' : 'replied'
    // Mostly quick, now and then a long tail.
    const first = Math.round(e.typical * (0.3 + rand() * 1.4) * (rand() < 0.08 ? 20 + rand() * 40 : 1))
    out.push({
      at: t + Math.floor(rand() * HOUR),
      employeeId: e.id,
      personId: pick(PEOPLE),
      sessionId: pick(e.sessions),
      source,
      channel,
      firstReplyS: outcome === 'replied' ? first : null,
      doneS: first + Math.round(rand() * 600),
      outcome,
    })
  }
  return out
}

const percentiles = (xs: number[]): ResponsePercentiles => {
  if (!xs.length) return { median: null, p90: null }
  const s = [...xs].sort((a, b) => a - b)
  const at = (p: number) => s[Math.max(0, Math.ceil(p * s.length) - 1)]!
  return { median: at(0.5), p90: at(0.9) }
}

const stats = (asks: MockAsk[]): ResponseStats => {
  const counted = asks.filter((a) => a.outcome === 'replied' || a.outcome === 'unanswered')
  return {
    asked: counted.length,
    replied: counted.filter((a) => a.outcome === 'replied').length,
    unanswered: counted.filter((a) => a.outcome === 'unanswered').length,
    firstReply: percentiles(counted.flatMap((a) => (a.firstReplyS !== null ? [a.firstReplyS] : []))),
    done: percentiles(counted.map((a) => a.doneS)),
  }
}

export function createMockResponseTimesApi({ delay, get, whoami }: MockResponseTimesHelpers): ResponseTimesApi {
  let cache: { hour: number; asks: MockAsk[] } | null = null
  const asks = () => {
    const hour = Math.floor(Date.now() / HOUR)
    if (cache?.hour !== hour) cache = { hour, asks: generate(Date.now()) }
    return cache.asks
  }
  return {
    async responseTimes(range = '7d') {
      if ((await whoami()).access !== 'admin') throw new ApiRequestError(403, 'denied', 'only admins can see response times')
      const now = Date.now()
      const since = now - RANGE_HOURS[range] * HOUR
      const inRange = asks().filter((a) => a.at >= since && a.at < now)
      const name = <T extends { name?: string }>(kind: string, id: string) => get<T>(kind, id)?.data.name ?? id
      const group = (key: (a: MockAsk) => string) => {
        const m = new Map<string, MockAsk[]>()
        for (const a of inRange) m.set(key(a), [...(m.get(key(a)) ?? []), a])
        return m
      }
      const row = (a: MockAsk): ResponseRun => ({
        runId: `run_mock_${a.at}`,
        sessionId: a.sessionId,
        sessionTitle: get<{ title?: string }>('session', a.sessionId)?.data.title ?? a.sessionId,
        employeeId: a.employeeId,
        employeeName: name<EmployeeData>('employee', a.employeeId),
        personId: a.personId,
        personName: name<ContactData>('contact', a.personId),
        source: a.source,
        channelName: a.channel,
        askedAt: new Date(a.at).toISOString(),
        firstReplyS: a.firstReplyS,
        doneS: a.doneS,
        outcome: a.outcome,
      })
      const out: ResponseTimes = {
        range,
        since: new Date(since).toISOString(),
        until: new Date(now).toISOString(),
        totals: {
          ...stats(inRange),
          declined: inRange.filter((a) => a.outcome === 'declined').length,
          handedOff: inRange.filter((a) => a.outcome === 'handed_off').length,
        },
        employees: [...group((a) => a.employeeId).entries()]
          .map(([employeeId, xs]) => ({ employeeId, name: name<EmployeeData>('employee', employeeId), ...stats(xs) }))
          .sort((a, b) => b.asked - a.asked),
        channels: [...group((a) => `${a.source}:${a.channel ?? ''}`).entries()]
          .map(([key, xs]) => ({ key, source: xs[0]!.source, label: xs[0]!.channel ?? xs[0]!.source, ...stats(xs) }))
          .filter((c) => c.asked)
          .sort((a, b) => b.asked - a.asked),
        slowest: inRange
          .filter((a) => a.firstReplyS !== null)
          .sort((a, b) => b.firstReplyS! - a.firstReplyS!)
          .slice(0, 10)
          .map(row),
        unanswered: inRange
          .filter((a) => a.outcome === 'unanswered')
          .sort((a, b) => b.at - a.at)
          .slice(0, 10)
          .map(row),
      }
      return delay(out)
    },
  }
}
