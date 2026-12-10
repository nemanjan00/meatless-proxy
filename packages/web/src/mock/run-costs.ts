import type { ActivityRunCost, ActivityRunCosts, ActivityTaskCost, RunCostOutlier, RunCostStats } from '@mp/api'
import { CON, EMP, mockId, rng } from './data.ts'

/**
 * Usage → Activity's cost per run over made-up runs, computed like packages/server/src/http/usage-run-costs.ts:
 * the activity mock's runs plus the runs of three scheduled tasks, one of which (an hourly check made before
 * frequent tasks got a fresh session) continues one session and re-reads a big context every run.
 */

const HOUR = 3_600_000
const FACTOR = 3
const BIG_CONTEXT = 50_000

export interface MockCostRun {
  at: number
  requesterId?: string
  employeeId: string
  sessionId: string
  steps: number
  tokens: number
  costUsd: number
  /** Tokens at the run's last model call. */
  context?: number
  offloaded?: number
  taskId?: string
}

interface MockCostTask {
  id: string
  name: string
  employeeId: string
  requesterId: string
  schedule: string
  sessionMode: 'continue' | 'fresh'
  model: string | null
  /** Hours between firings, and a run's tokens around `tokens`. */
  everyHours: number
  /** How long ago it was made (hours): no runs before. */
  ageHours: number
  /** Only Monday to Friday. */
  weekdays?: boolean
  tokens: number
  steps: number
  context: number
  offloaded: number
}

const TASKS: MockCostTask[] = [
  {
    // Made before frequent tasks got a fresh session by default: every run re-reads the earlier ones.
    id: mockId('tsk', 7),
    name: 'Deploy queue health check',
    employeeId: EMP.infra,
    requesterId: CON.chen,
    schedule: 'every hour UTC',
    sessionMode: 'continue',
    model: null,
    everyHours: 1,
    ageHours: 3 * 24,
    // Clearly costly: its employee's average (with that employee's other runs) stays over three times the usual
    // run whatever the hour, so the demo and its test always show the marks.
    tokens: 2_600_000,
    steps: 7,
    context: 170_000,
    offloaded: 0.3,
  },
  {
    id: mockId('tsk', 2),
    name: 'Triage new PAY issues',
    employeeId: EMP.billing,
    requesterId: CON.bob,
    schedule: 'every weekday 07:00 Europe/Belgrade',
    sessionMode: 'fresh',
    model: null,
    everyHours: 24,
    ageHours: 20 * 24,
    weekdays: true,
    tokens: 90_000,
    steps: 9,
    context: 22_000,
    offloaded: 0,
  },
  {
    id: mockId('tsk', 1),
    name: 'Weekly invoice summary',
    employeeId: EMP.billing,
    requesterId: CON.ana,
    schedule: 'every Friday 14:00 Europe/Belgrade',
    sessionMode: 'continue',
    model: 'k3',
    everyHours: 24 * 7,
    ageHours: 20 * 24,
    tokens: 260_000,
    steps: 12,
    context: 30_000,
    offloaded: 0,
  },
]

const percentile = (sorted: number[], q: number) =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]! : 0
const median = (sorted: number[]) => {
  if (!sorted.length) return 0
  const m = sorted.length >> 1
  return sorted.length % 2 ? sorted[m]! : (sorted[m - 1]! + sorted[m]!) / 2
}

function stats(runs: MockCostRun[]): RunCostStats {
  const t = runs.map((r) => r.tokens).sort((a, b) => a - b)
  const c = runs.map((r) => r.costUsd).sort((a, b) => a - b)
  const tokens = t.reduce((n, x) => n + x, 0)
  const costUsd = c.reduce((n, x) => n + x, 0)
  const n = runs.length
  return {
    runs: n,
    tokens,
    costUsd,
    avgTokens: n ? Math.round(tokens / n) : 0,
    p95Tokens: percentile(t, 0.95),
    avgCostUsd: n ? costUsd / n : 0,
    p95CostUsd: percentile(c, 0.95),
  }
}

/** The task runs in `[since, now)`, the same for the same hour. */
function taskRuns(since: number, now: number): MockCostRun[] {
  const rand = rng(11)
  const out: MockCostRun[] = []
  const end = Math.floor(now / HOUR) * HOUR
  for (const t of TASKS) {
    let n = 0
    for (let at = end; at >= Math.max(since, end - t.ageHours * HOUR); at -= t.everyHours * HOUR) {
      const day = new Date(at).getUTCDay()
      if (t.weekdays && (day === 0 || day === 6)) continue
      n++
      const tokens = Math.round(t.tokens * (0.85 + rand() * 0.3))
      out.push({
        at,
        requesterId: t.requesterId,
        employeeId: t.employeeId,
        // One session for a continuing task; a fork per run for a fresh one.
        sessionId: t.sessionMode === 'continue' ? `${t.id}:s` : `${t.id}:f${n}`,
        steps: Math.max(1, Math.round(t.steps * (0.7 + rand() * 0.6))),
        tokens,
        costUsd: (tokens * (t.model === 'k3' ? 1.2 : 0.6)) / 1_000_000,
        context: Math.round(t.context * (0.9 + rand() * 0.2)),
        offloaded: rand() < t.offloaded ? 1 : 0,
        taskId: t.id,
      })
    }
  }
  return out
}

function hints(runs: MockCostRun[], avgSteps: number, task?: MockCostTask): string[] {
  const out: string[] = []
  const measured = runs.filter((r) => r.context !== undefined)
  const context = measured.length ? measured.reduce((n, r) => n + r.context!, 0) / measured.length : 0
  const sessions = new Set(runs.map((r) => r.sessionId)).size
  if (context >= BIG_CONTEXT) {
    let h = `Large context: about ${Math.round(context / 1000)}k tokens at each run's last model call`
    if (runs.length / sessions >= 3)
      h += `; ${runs.length} runs continue ${sessions === 1 ? 'one session' : `${sessions} sessions`}, so every model call re-reads the earlier runs`
    if (task?.sessionMode === 'continue') h += ' (a fresh session per firing would start small)'
    out.push(h)
  }
  const steps = runs.reduce((n, r) => n + r.steps, 0) / runs.length
  if (steps >= 10 && steps >= 2 * avgSteps)
    out.push(`Many steps: ${Math.round(steps)} model calls per run (usually ${Math.max(1, Math.round(avgSteps))})`)
  const offloaded = runs.reduce((n, r) => n + (r.offloaded ?? 0), 0)
  if (offloaded)
    out.push(
      `Large tool results: ${offloaded} too long for the context, kept as previews (${(offloaded / runs.length).toFixed(1)} per run)`,
    )
  if (!out.length) out.push('No single cause stands out: the runs are long or read a lot')
  return out
}

/** Cost per run of `runs` (the activity mock's, in the period) and the task runs in `[since, now)`. */
export function mockRunCosts(
  runs: MockCostRun[],
  since: number,
  now: number,
  name: (kind: 'contact' | 'employee', id: string) => string,
): ActivityRunCosts {
  const all = [...runs, ...taskRuns(since, now)]
  const medianTokens = median(all.map((r) => r.tokens).sort((a, b) => a - b))
  const avgSteps = all.length ? all.reduce((n, r) => n + r.steps, 0) / all.length : 0
  const outlier = (s: RunCostStats, group: MockCostRun[], task?: MockCostTask): RunCostOutlier | undefined =>
    medianTokens > 0 && s.runs >= 2 && s.avgTokens > FACTOR * medianTokens
      ? { times: Math.round((s.avgTokens / medianTokens) * 10) / 10, hints: hints(group, avgSteps, task) }
      : undefined
  const groupBy = (key: (r: MockCostRun) => string | undefined) => {
    const m = new Map<string, MockCostRun[]>()
    for (const r of all) {
      const k = key(r)
      if (!k) continue
      const list = m.get(k)
      if (list) list.push(r)
      else m.set(k, [r])
    }
    return m
  }
  const rows = (kind: 'contact' | 'employee', m: Map<string, MockCostRun[]>): ActivityRunCost[] =>
    [...m].map(([id, group]) => {
      const s = stats(group)
      const o = outlier(s, group)
      return { id, name: name(kind, id), ...s, ...(o ? { outlier: o } : {}) }
    })
  const byCost = <T extends RunCostStats>(a: T, b: T) => b.costUsd - a.costUsd || b.tokens - a.tokens
  const tasks: ActivityTaskCost[] = [...groupBy((r) => r.taskId)].map(([taskId, group]) => {
    const t = TASKS.find((x) => x.id === taskId)!
    const s = stats(group)
    const o = outlier(s, group, t)
    const last = Math.max(...group.map((r) => r.at))
    return {
      taskId,
      name: t.name,
      employee: { id: t.employeeId, name: name('employee', t.employeeId) },
      schedule: t.schedule,
      sessionMode: t.sessionMode,
      model: t.model,
      enabled: true,
      lastRun: { at: new Date(last).toISOString(), state: 'completed' },
      ...s,
      ...(o ? { outlier: o } : {}),
    }
  })
  return {
    medianTokens,
    outlierFactor: FACTOR,
    people: rows(
      'contact',
      groupBy((r) => r.requesterId),
    ).sort(byCost),
    employees: rows(
      'employee',
      groupBy((r) => r.employeeId),
    ).sort(byCost),
    tasks: tasks.sort(byCost),
  }
}
