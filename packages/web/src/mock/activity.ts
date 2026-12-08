import {
  type ActivityApi,
  type ActivityCounts,
  type ActivityRange,
  type ApiRecord,
  ApiRequestError,
  type ContactData,
  type EmployeeData,
  type ProjectData,
  type UsageActivity,
} from '@mp/api'
import { CON, EMP, type MockDb, mockId, PRO, rng } from './data.ts'
import { mockRunCosts } from './run-costs.ts'

/** What the activity mock borrows from the mock API. */
export interface MockActivityHelpers {
  db: MockDb
  delay<T>(v: T): Promise<T>
  get<T>(kind: string, id: string): ApiRecord<T> | undefined
  whoami(): Promise<{ access: string }>
}

const HOUR = 3_600_000
const DAY = 24 * HOUR
const RANGE_HOURS: Record<ActivityRange, number> = { '24h': 24, '7d': 24 * 7, '30d': 24 * 30, '90d': 24 * 90 }
const LABELS: Record<string, string> = { 'cause:fork': 'Subtasks', 'cause:manual': 'Manual' }

interface MockRun {
  at: number
  requesterId?: string
  employeeId: string
  sessionId: string
  projectId?: string
  source: string
  steps: number
  activeMs: number
  tokens: number
  costUsd: number
}

/** Who asks for what: each person's usual employee, sources and how busy they are. */
const PEOPLE: { id: string; weight: number; employees: string[]; sources: string[] }[] = [
  {
    id: CON.ana,
    weight: 0.34,
    employees: [EMP.billing, EMP.billing, EMP.billing, EMP.support],
    sources: ['slack', 'slack', 'linear', 'chat'],
  },
  { id: CON.bob, weight: 0.26, employees: [EMP.infra, EMP.infra, EMP.billing], sources: ['slack', 'gitlab', 'gitlab', 'chat'] },
  { id: CON.chen, weight: 0.2, employees: [EMP.support, EMP.support, EMP.infra], sources: ['slack', 'chat', 'chat'] },
  { id: CON.eli, weight: 0.1, employees: [EMP.billing], sources: ['chat', 'slack'] },
  { id: CON.dana, weight: 0.04, employees: [EMP.billing, EMP.infra, EMP.support], sources: ['slack'] },
]
const PROJECTS: Record<string, string[]> = {
  [EMP.billing]: [PRO.payments, PRO.payments, PRO.invoicing],
  [EMP.infra]: [PRO.platform],
  [EMP.support]: [PRO.portal, PRO.portal, PRO.payments],
}

/** Ninety days of made-up runs, the same for the same `now` hour. */
function generate(now: number): MockRun[] {
  const rand = rng(7)
  const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)]!
  const sessions: Record<string, number> = {}
  const out: MockRun[] = []
  const end = Math.floor(now / HOUR) * HOUR
  for (let t = end - 90 * DAY; t <= end; t += HOUR) {
    const d = new Date(t)
    const work = d.getUTCHours() >= 7 && d.getUTCHours() <= 18 ? 1 : 0.12
    const weekend = d.getUTCDay() === 0 || d.getUTCDay() === 6 ? 0.25 : 1
    // A little growth over the period, so the chart isn't flat.
    const growth = 0.6 + 0.4 * ((t - (end - 90 * DAY)) / (90 * DAY))
    const n = Math.round(rand() * 3.2 * work * weekend * growth)
    for (let i = 0; i < n; i++) {
      let r = rand()
      const person = PEOPLE.find((p) => (r -= p.weight) < 0)
      const employeeId = person ? pick(person.employees) : pick([EMP.billing, EMP.infra, EMP.support])
      // A new session about a fifth of the time, else one of the employee's recent ones.
      sessions[employeeId] = (sessions[employeeId] ?? 0) + (rand() < 0.2 ? 1 : 0)
      const sessionId = mockId('ses', 1000 + Object.keys(sessions).indexOf(employeeId) * 10_000 + sessions[employeeId]!)
      const steps = 1 + Math.floor(rand() * rand() * 30)
      const tokens = steps * Math.round(12_000 + rand() * 30_000)
      out.push({
        at: t + Math.floor(rand() * HOUR),
        ...(person ? { requesterId: person.id } : {}),
        employeeId,
        sessionId,
        projectId: rand() < 0.85 ? pick(PROJECTS[employeeId]!) : undefined,
        source: person ? pick(person.sources) : rand() < 0.8 ? 'cause:fork' : 'schedule',
        steps,
        activeMs: steps * Math.round(8_000 + rand() * 40_000),
        tokens,
        costUsd: (tokens * (0.4 + rand() * 0.6)) / 1_000_000,
      })
    }
  }
  return out
}

interface Acc {
  runs: number
  sessions: Set<string>
  steps: number
  activeMs: number
  tokens: number
  costUsd: number
  lastActive: number
  people: Set<string>
  employees: Set<string>
  bySource: Record<string, number>
  events: number
}
const acc = (): Acc => ({
  runs: 0,
  sessions: new Set(),
  steps: 0,
  activeMs: 0,
  tokens: 0,
  costUsd: 0,
  lastActive: 0,
  people: new Set(),
  employees: new Set(),
  bySource: {},
  events: 0,
})
const counts = (a: Acc): ActivityCounts => ({
  runs: a.runs,
  sessions: a.sessions.size,
  steps: a.steps,
  activeMs: a.activeMs,
  tokens: a.tokens,
  costUsd: a.costUsd,
  lastActive: a.lastActive ? new Date(a.lastActive).toISOString() : null,
})

/** Usage → Activity over made-up runs, aggregated like packages/server/src/http/usage-activity.ts. */
export function createMockActivityApi({ db, delay, get, whoami }: MockActivityHelpers): ActivityApi {
  let cache: { hour: number; runs: MockRun[] } | null = null
  const runs = () => {
    const hour = Math.floor(db.now() / HOUR)
    if (cache?.hour !== hour) cache = { hour, runs: generate(db.now()) }
    return cache.runs
  }
  return {
    async usageActivity(range = '7d') {
      if ((await whoami()).access !== 'admin') {
        throw new ApiRequestError(403, 'denied', 'only admins can see who uses the employees')
      }
      const now = db.now()
      const since = now - RANGE_HOURS[range] * HOUR
      const interval = range === '24h' ? 'hour' : 'day'
      const total = acc()
      const maps = { people: new Map<string, Acc>(), employees: new Map<string, Acc>(), projects: new Map<string, Acc>() }
      const sources = new Map<string, Acc>()
      const of = (m: Map<string, Acc>, k: string) => m.get(k) ?? m.set(k, acc()).get(k)!
      const points = new Map<string, Record<string, number>>()
      for (const r of runs()) {
        if (r.at < since || r.at >= now) continue
        const targets = [total, of(sources, r.source), of(maps.employees, r.employeeId)]
        if (r.requesterId) targets.push(of(maps.people, r.requesterId))
        if (r.projectId) targets.push(of(maps.projects, r.projectId))
        for (const a of targets) {
          a.runs++
          a.sessions.add(r.sessionId)
          a.steps += r.steps
          a.activeMs += r.activeMs
          a.tokens += r.tokens
          a.costUsd += r.costUsd
          a.lastActive = Math.max(a.lastActive, r.at)
          if (r.requesterId) a.people.add(r.requesterId)
          a.employees.add(r.employeeId)
          a.bySource[r.source] = (a.bySource[r.source] ?? 0) + 1
        }
        // Messages and changes from people: a few per run in chat systems, fewer elsewhere.
        if (r.requesterId && !r.source.startsWith('cause:')) {
          const events = r.source === 'slack' ? 3 : r.source === 'chat' ? 2 : 1
          total.events += events
          of(sources, r.source).events += events
          of(maps.people, r.requesterId).events += events
        }
        const t = new Date(r.at).toISOString().slice(0, interval === 'hour' ? 13 : 10)
        const p = points.get(t) ?? {}
        p[r.source] = (p[r.source] ?? 0) + 1
        points.set(t, p)
      }
      const name = <T extends { name?: string }>(kind: string, id: string) => get<T>(kind, id)?.data.name ?? id
      const byTraffic = <T extends ActivityCounts>(a: T, b: T) => b.runs - a.runs || b.tokens - a.tokens
      const keys = [...sources.entries()].sort((a, b) => b[1].runs - a[1].runs).map(([k]) => k)
      const out: UsageActivity = {
        range,
        since: new Date(since).toISOString(),
        until: new Date(now).toISOString(),
        interval,
        totals: { ...counts(total), people: total.people.size, events: total.events },
        people: [...maps.people.entries()]
          .map(([contactId, a]) => ({
            contactId,
            name: name<ContactData>('contact', contactId),
            ...counts(a),
            events: a.events,
            employees: a.employees.size,
          }))
          .sort(byTraffic),
        employees: [...maps.employees.entries()]
          .map(([employeeId, a]) => ({
            employeeId,
            name: name<EmployeeData>('employee', employeeId),
            ...counts(a),
            people: a.people.size,
            bySource: a.bySource,
          }))
          .sort(byTraffic),
        projects: [...maps.projects.entries()]
          .map(([projectId, a]) => ({
            projectId,
            name: name<ProjectData>('project', projectId),
            ...counts(a),
            people: a.people.size,
          }))
          .sort(byTraffic),
        sources: keys.map((key) => {
          const a = sources.get(key)!
          return {
            key,
            label: LABELS[key] ?? key,
            runs: a.runs,
            sessions: a.sessions.size,
            people: a.people.size,
            events: a.events,
          }
        }),
        series: {
          interval,
          keys: keys.map((key) => ({ key, label: LABELS[key] ?? key })),
          points: [...points.entries()]
            .sort((a, b) => (a[0] < b[0] ? -1 : 1))
            .map(([t, p]) => ({ t, ...Object.fromEntries(keys.map((k) => [k, p[k] ?? 0])) })),
        },
        runCosts: mockRunCosts(
          runs().filter((r) => r.at >= since && r.at < now),
          since,
          now,
          (kind, id) => (kind === 'contact' ? name<ContactData>('contact', id) : name<EmployeeData>('employee', id)),
        ),
      }
      return delay(out)
    },
  }
}
