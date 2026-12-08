import type * as Api from '@mp/api'
import { isAssistantEmployee } from '@mp/api'
import { SCHEDULED_TASK_KIND, type ScheduledTaskData, describeWhen, taskName } from '@mp/events'
import type { Condition, Store } from '@mp/store'

/**
 * Usage → Activity's cost per run (docs/spec.md#usage): tokens and cost per run (average and 95th percentile) per
 * person, employee and scheduled task, from the usage ledger grouped by run (one aggregate query), with the groups
 * whose runs cost far more than the deployment's usual run flagged, and a short why from the runs themselves
 * (context size at the last model call, model calls, tool results kept as previews; one aggregate per outlier).
 *
 * A scheduled task's runs are those in its own session and in the sessions forked from it (a fresh firing, a
 * subtask): their usage carries the task session as its root session.
 */

/** A group is an outlier when its average tokens per run are over this many times the deployment median. */
export const OUTLIER_FACTOR = 3
/** Fewer runs than this are never flagged: one long run says little. */
export const OUTLIER_MIN_RUNS = 2
/** A context this big at a run's last model call is worth a hint (tokens). */
export const BIG_CONTEXT_TOKENS = 50_000
/** Runs per session from which a big context is called long-lived: every run re-reads the history. */
const LONG_LIVED_RUNS_PER_SESSION = 3
/** Model calls per run worth a hint, when also well over the deployment's average. */
const MANY_STEPS = 10
const STEPS_FACTOR = 2
/** Ids per `in` condition. */
const CHUNK = 1000
/** Scheduled tasks read at most (newest first). */
const MAX_TASKS = 5000

export interface RunCostDeps {
  store: Store
  name(kind: 'employee' | 'contact' | 'project', id: string): Promise<string | undefined>
}

interface RunCost {
  tokens: number
  costUsd: number
  requesterId: string | null
  employeeId: string | null
  rootSessionId: string | null
  /** Tokens of the usage row the requester came from: a run that changed hands counts for whom it worked most. */
  weight: number
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)

/** The value at `q` (0..1) of sorted numbers, nearest rank. 0 for none. */
export function percentile(sorted: number[], q: number): number {
  if (!sorted.length) return 0
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))
  return sorted[i]!
}

/** Median of sorted numbers (the mean of the middle two for an even count). 0 for none. */
export function median(sorted: number[]): number {
  if (!sorted.length) return 0
  const m = sorted.length >> 1
  return sorted.length % 2 ? sorted[m]! : (sorted[m - 1]! + sorted[m]!) / 2
}

/** Tokens and cost per run of a group. */
export function runStats(runs: { tokens: number; costUsd: number }[]): Api.RunCostStats {
  const tokens = runs.map((r) => r.tokens).sort((a, b) => a - b)
  const costs = runs.map((r) => r.costUsd).sort((a, b) => a - b)
  const totalTokens = tokens.reduce((n, t) => n + t, 0)
  const totalCost = costs.reduce((n, c) => n + c, 0)
  const n = runs.length
  return {
    runs: n,
    tokens: totalTokens,
    costUsd: totalCost,
    avgTokens: n ? Math.round(totalTokens / n) : 0,
    p95Tokens: percentile(tokens, 0.95),
    avgCostUsd: n ? totalCost / n : 0,
    p95CostUsd: percentile(costs, 0.95),
  }
}

const kTokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : `${Math.round(n / 1000)}k`)

/** What the runs of an outlier have in common, in a few words each. */
export interface RunFacts {
  runs: number
  sessions: number
  steps: number
  contextTokens: number
  /** Runs that recorded their context size. */
  measured: number
  offloaded: number
}

/** The hints for an outlier: why its runs seem expensive. `avgSteps` is the deployment's average model calls per run. */
export function outlierHints(
  f: RunFacts,
  avgSteps: number,
  opts: { task?: Pick<ScheduledTaskData, 'sessionMode'> } = {},
): string[] {
  const hints: string[] = []
  const context = f.measured ? f.contextTokens / f.measured : 0
  if (context >= BIG_CONTEXT_TOKENS) {
    const perSession = f.sessions ? f.runs / f.sessions : 0
    const longLived = perSession >= LONG_LIVED_RUNS_PER_SESSION
    let hint = `Large context: about ${kTokens(context)} tokens at each run's last model call`
    if (longLived)
      hint += `; ${f.runs} runs continue ${f.sessions === 1 ? 'one session' : `${f.sessions} sessions`}, so every model call re-reads the earlier runs`
    if (opts.task?.sessionMode === 'continue') hint += ' (a fresh session per firing would start small)'
    hints.push(hint)
  }
  const steps = f.runs ? f.steps / f.runs : 0
  if (steps >= MANY_STEPS && steps >= STEPS_FACTOR * avgSteps)
    hints.push(`Many steps: ${Math.round(steps)} model calls per run (usually ${Math.max(1, Math.round(avgSteps))})`)
  if (f.offloaded > 0)
    hints.push(
      `Large tool results: ${f.offloaded} too long for the context, kept as previews (${(f.offloaded / Math.max(1, f.runs)).toFixed(1)} per run)`,
    )
  if (!hints.length) hints.push('No single cause stands out: the runs are long or read a lot')
  return hints
}

/** Cost per run over `[since, until)`. */
export async function runCosts(d: RunCostDeps, since: string, until: string): Promise<Api.ActivityRunCosts> {
  const records = d.store.records
  const [usage, taskPage, allRuns] = await Promise.all([
    records.aggregate('usage', {
      where: [
        { field: 'at', op: 'gte', value: since },
        { field: 'at', op: 'lt', value: until },
        { field: 'runId', op: 'exists', value: true },
      ],
      groupBy: ['runId', 'requesterId', 'employeeId', 'rootSessionId'],
      sum: ['promptTokens', 'completionTokens', 'costUsd'],
    }),
    records.query<ScheduledTaskData>(SCHEDULED_TASK_KIND, {
      where: { kind: 'task' },
      orderBy: { field: 'createdAt', dir: 'desc' },
      limit: MAX_TASKS,
    }),
    records.aggregate('run', {
      where: [
        { field: 'createdAt', op: 'gte', value: since },
        { field: 'createdAt', op: 'lt', value: until },
      ],
      sum: ['steps'],
    }),
  ])
  const avgSteps = allRuns[0]?.count ? (allRuns[0].sum.steps ?? 0) / allRuns[0].count : 0

  // One entry per run: a run whose requests changed hands has a row per requester.
  const perRun = new Map<string, RunCost>()
  for (const r of usage) {
    const runId = str(r.group[0])
    if (!runId) continue
    const tokens = (r.sum.promptTokens ?? 0) + (r.sum.completionTokens ?? 0)
    const cost = r.sum.costUsd ?? 0
    const [requesterId, employeeId, rootSessionId] = r.group.slice(1).map(str)
    const c = perRun.get(runId)
    if (!c) {
      perRun.set(runId, {
        tokens,
        costUsd: cost,
        requesterId: requesterId ?? null,
        employeeId: employeeId ?? null,
        rootSessionId: rootSessionId ?? null,
        weight: tokens,
      })
      continue
    }
    c.tokens += tokens
    c.costUsd += cost
    if (tokens > c.weight && requesterId) {
      c.requesterId = requesterId
      c.weight = tokens
    }
    c.employeeId ??= employeeId ?? null
    c.rootSessionId ??= rootSessionId ?? null
  }

  const tasks = new Map(taskPage.items.filter((t) => t.data.sessionId).map((t) => [t.data.sessionId!, t]))
  const groups = {
    people: new Map<string, string[]>(),
    employees: new Map<string, string[]>(),
    tasks: new Map<string, string[]>(),
  }
  const add = (m: Map<string, string[]>, key: string, runId: string) => {
    const list = m.get(key)
    if (list) list.push(runId)
    else m.set(key, [runId])
  }
  for (const [runId, c] of perRun) {
    if (c.requesterId) add(groups.people, c.requesterId, runId)
    if (c.employeeId) add(groups.employees, c.employeeId, runId)
    const task = c.rootSessionId ? tasks.get(c.rootSessionId) : undefined
    if (task) add(groups.tasks, task.id, runId)
  }

  const medianTokens = median([...perRun.values()].map((c) => c.tokens).sort((a, b) => a - b))
  const statsOf = (ids: string[]) => runStats(ids.map((id) => perRun.get(id)!))
  const isOutlier = (s: Api.RunCostStats) =>
    medianTokens > 0 && s.runs >= OUTLIER_MIN_RUNS && s.avgTokens > OUTLIER_FACTOR * medianTokens

  /** What the runs of a group did: one aggregate per chunk of their ids. */
  const factsOf = async (ids: string[]): Promise<RunFacts> => {
    const f: RunFacts = { runs: 0, sessions: 0, steps: 0, contextTokens: 0, measured: 0, offloaded: 0 }
    const sessions = new Set<string>()
    for (let i = 0; i < ids.length; i += CHUNK) {
      const where: Condition[] = [{ field: 'id', op: 'in', value: ids.slice(i, i + CHUNK) }]
      const rows = await records.aggregate('run', {
        where,
        groupBy: ['sessionId'],
        sum: ['steps', 'context.tokens', 'offloaded'],
      })
      const measured = await records.aggregate('run', {
        where: [...where, { field: 'context.tokens', op: 'exists', value: true }],
      })
      for (const r of rows) {
        f.runs += r.count
        f.steps += r.sum.steps ?? 0
        f.contextTokens += r.sum['context.tokens'] ?? 0
        f.offloaded += r.sum.offloaded ?? 0
        const s = str(r.group[0])
        if (s) sessions.add(s)
      }
      f.measured += measured[0]?.count ?? 0
    }
    f.sessions = sessions.size
    return f
  }
  const outlierOf = async (
    s: Api.RunCostStats,
    ids: string[],
    task?: Pick<ScheduledTaskData, 'sessionMode'>,
  ): Promise<Api.RunCostOutlier | undefined> => {
    if (!isOutlier(s)) return undefined
    const facts = await factsOf(ids)
    return {
      times: Math.round((s.avgTokens / medianTokens) * 10) / 10,
      hints: outlierHints(facts, avgSteps, task ? { task } : {}),
    }
  }

  const named = async (kind: 'employee' | 'contact', id: string) => (await d.name(kind, id).catch(() => undefined)) ?? id
  const byCost = <T extends Api.RunCostStats>(a: T, b: T) => b.costUsd - a.costUsd || b.tokens - a.tokens

  const people = await Promise.all(
    [...groups.people].map(async ([id, ids]): Promise<Api.ActivityRunCost> => {
      const s = statsOf(ids)
      const outlier = await outlierOf(s, ids)
      return { id, name: await named('contact', id), ...s, ...(outlier ? { outlier } : {}) }
    }),
  )
  const employees = await Promise.all(
    [...groups.employees].map(async ([id, ids]): Promise<Api.ActivityRunCost> => {
      const s = statsOf(ids)
      const outlier = await outlierOf(s, ids)
      return {
        id,
        name: await named('employee', id),
        ...(isAssistantEmployee(id) ? { assistant: true as const } : {}),
        ...s,
        ...(outlier ? { outlier } : {}),
      }
    }),
  )
  const byId = new Map(taskPage.items.map((t) => [t.id, t]))
  const taskRows = await Promise.all(
    [...groups.tasks].map(async ([taskId, ids]): Promise<Api.ActivityTaskCost> => {
      const t = byId.get(taskId)!
      const s = statsOf(ids)
      const outlier = await outlierOf(s, ids, t.data)
      return {
        taskId,
        name: taskName(t.data),
        employee: { id: t.data.employeeId, name: await named('employee', t.data.employeeId) },
        schedule: describeWhen(t.data.when, t.data.timezone),
        sessionMode: t.data.sessionMode,
        model: t.data.model ?? null,
        enabled: t.data.enabled,
        lastRun: t.data.lastRun ? { at: t.data.lastRun.at, state: t.data.lastRun.state } : null,
        ...s,
        ...(outlier ? { outlier } : {}),
      }
    }),
  )
  return {
    medianTokens,
    outlierFactor: OUTLIER_FACTOR,
    people: people.sort(byCost),
    employees: employees.sort(byCost),
    tasks: taskRows.sort(byCost),
  }
}
