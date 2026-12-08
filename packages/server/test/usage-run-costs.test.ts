import { ManualClock } from '@mp/core'
import { memoryStore } from '@mp/store'
import { describe, expect, it } from 'vitest'
import { usageActivity } from '../src/http/usage-activity.ts'
import { median, outlierHints, percentile, runCosts, runStats } from '../src/http/usage-run-costs.ts'

const HOUR = 3_600_000
const NOW = Date.UTC(2026, 4, 20, 12)
const SINCE = new Date(NOW - 24 * 7 * HOUR).toISOString()
const UNTIL = new Date(NOW).toISOString()

const NAMES: Record<string, string> = { con_ana: 'Ana', con_bo: 'Bo', emp_billing: 'Billing', emp_infra: 'Infra' }

/** Runs, their usage and two scheduled tasks: one hourly task continues one session and re-reads a big context. */
async function seed() {
  const clock = new ManualClock(NOW)
  const store = memoryStore({ clock })
  const at = (hoursAgo: number) => new Date(NOW - hoursAgo * HOUR).toISOString()
  let seq = 0
  const run = async (
    o: { requesterId?: string; employeeId: string; sessionId: string; rootSessionId: string; tokens: number; costUsd?: number },
    extra: Record<string, unknown> = {},
    hoursAgo = 2,
  ) => {
    const id = `run_${++seq}`
    clock.set(NOW - hoursAgo * HOUR)
    await store.records.create(
      'run',
      { state: 'completed', steps: 3, employeeId: o.employeeId, sessionId: o.sessionId, cause: { type: 'event' }, ...extra },
      { id },
    )
    await store.records.create('usage', {
      model: 'm',
      runId: id,
      ...(o.requesterId ? { requesterId: o.requesterId } : {}),
      employeeId: o.employeeId,
      sessionId: o.sessionId,
      rootSessionId: o.rootSessionId,
      promptTokens: o.tokens * 0.9,
      completionTokens: o.tokens * 0.1,
      costUsd: o.costUsd ?? o.tokens / 1_000_000,
      at: at(hoursAgo),
    })
    return id
  }
  clock.set(NOW - 30 * 24 * HOUR)
  await store.records.create(
    'scheduled_task',
    {
      kind: 'task',
      name: 'Hourly order export',
      instruction: 'Export the open orders',
      when: { type: 'cron', cron: '0 * * * *' },
      timezone: 'UTC',
      employeeId: 'emp_infra',
      sessionId: 'ses_task',
      sessionMode: 'continue',
      enabled: true,
      lastRun: { at: at(1), state: 'completed' },
    },
    { id: 'tsk_hourly' },
  )
  await store.records.create(
    'scheduled_task',
    {
      kind: 'task',
      name: 'Signup count',
      instruction: 'Count the signups',
      when: { type: 'cron', cron: '*/30 * * * *' },
      timezone: 'UTC',
      employeeId: 'emp_billing',
      sessionId: 'ses_fresh',
      sessionMode: 'fresh',
      model: 'small-model',
      enabled: false,
    },
    { id: 'tsk_fresh' },
  )
  // A follow-up isn't a task of its own: its runs are the session's.
  await store.records.create('scheduled_task', {
    kind: 'follow_up',
    instruction: 'Check CI',
    when: { type: 'once', at: at(5) },
    timezone: 'UTC',
    employeeId: 'emp_billing',
    sessionId: 'ses_a',
    sessionMode: 'continue',
    enabled: false,
  })

  // Ordinary work: six runs of about 100k tokens.
  for (let i = 0; i < 6; i++)
    await run({ requesterId: 'con_ana', employeeId: 'emp_billing', sessionId: 'ses_a', rootSessionId: 'ses_a', tokens: 100_000 })
  // The hourly task: four runs in one session, each re-reading a big context.
  for (let i = 0; i < 4; i++)
    await run(
      { requesterId: 'con_bo', employeeId: 'emp_infra', sessionId: 'ses_task', rootSessionId: 'ses_task', tokens: 1_000_000 },
      { steps: 6, context: { tokens: 180_000, window: 200_000, chars: 1, model: 'm', at: at(2) } },
    )
  // The fresh task: forks of its session.
  await run({ employeeId: 'emp_billing', sessionId: 'ses_f1', rootSessionId: 'ses_fresh', tokens: 50_000 })
  await run({ employeeId: 'emp_billing', sessionId: 'ses_f2', rootSessionId: 'ses_fresh', tokens: 50_000 })
  // A run whose work changed hands: it counts for whom it worked the most.
  const shared = await run({
    requesterId: 'con_ana',
    employeeId: 'emp_billing',
    sessionId: 'ses_b',
    rootSessionId: 'ses_b',
    tokens: 10_000,
  })
  clock.set(NOW - HOUR)
  await store.records.create('usage', {
    model: 'm',
    runId: shared,
    requesterId: 'con_bo',
    employeeId: 'emp_billing',
    sessionId: 'ses_b',
    rootSessionId: 'ses_b',
    promptTokens: 25_000,
    completionTokens: 5_000,
    costUsd: 0.03,
    at: at(1),
  })
  // Not a run's (a naming call), and outside the period: neither counts.
  await store.records.create('usage', {
    model: 'm',
    employeeId: 'emp_billing',
    promptTokens: 9e6,
    completionTokens: 0,
    costUsd: 9,
    at: at(1),
  })
  await run(
    { requesterId: 'con_ana', employeeId: 'emp_billing', sessionId: 'ses_task', rootSessionId: 'ses_task', tokens: 9e6 },
    {},
    24 * 8,
  )
  const deps = { store, name: async (_kind: string, id: string) => NAMES[id] }
  return { store, deps, shared }
}

describe('percentiles and stats', () => {
  it('takes the nearest rank for p95 and the middle for the median', () => {
    const xs = Array.from({ length: 20 }, (_, i) => i + 1)
    expect(percentile(xs, 0.95)).toBe(19)
    expect(percentile([7], 0.95)).toBe(7)
    expect(percentile([], 0.95)).toBe(0)
    expect(median([1, 2, 3])).toBe(2)
    expect(median([1, 2, 3, 10])).toBe(2.5)
    expect(median([])).toBe(0)
    expect(runStats([])).toEqual({ runs: 0, tokens: 0, costUsd: 0, avgTokens: 0, p95Tokens: 0, avgCostUsd: 0, p95CostUsd: 0 })
    expect(
      runStats([
        { tokens: 10, costUsd: 1 },
        { tokens: 30, costUsd: 3 },
      ]),
    ).toEqual({
      runs: 2,
      tokens: 40,
      costUsd: 4,
      avgTokens: 20,
      p95Tokens: 30,
      avgCostUsd: 2,
      p95CostUsd: 3,
    })
  })

  it('says why runs cost much: a long-lived context, many steps, big tool results, or nothing in particular', () => {
    const base = { runs: 4, sessions: 4, steps: 12, contextTokens: 0, measured: 4, offloaded: 0 }
    expect(outlierHints(base, 3)).toEqual(['No single cause stands out: the runs are long or read a lot'])
    const longLived = outlierHints({ ...base, sessions: 1, contextTokens: 4 * 180_000 }, 3, { task: { sessionMode: 'continue' } })
    expect(longLived).toEqual([
      "Large context: about 180k tokens at each run's last model call; 4 runs continue one session, so every model call re-reads the earlier runs (a fresh session per firing would start small)",
    ])
    // A big context in separate sessions isn't long-lived.
    expect(outlierHints({ ...base, contextTokens: 4 * 60_000 }, 3)[0]).toBe(
      "Large context: about 60k tokens at each run's last model call",
    )
    expect(outlierHints({ ...base, steps: 4 * 40 }, 5)).toEqual(['Many steps: 40 model calls per run (usually 5)'])
    // Many steps only when well over the usual.
    expect(outlierHints({ ...base, steps: 4 * 12 }, 8)).toEqual(['No single cause stands out: the runs are long or read a lot'])
    expect(outlierHints({ ...base, offloaded: 6 }, 3)).toEqual([
      'Large tool results: 6 too long for the context, kept as previews (1.5 per run)',
    ])
    // Runs that never recorded a context size give no context hint.
    expect(outlierHints({ ...base, measured: 0, contextTokens: 0 }, 3)).toHaveLength(1)
  })
})

describe('cost per run', () => {
  it('per person, employee and task, with the outliers flagged and why', async () => {
    const { deps } = await seed()
    const c = await runCosts(deps, SINCE, UNTIL)
    // 13 runs: 40k, 50k ×2, 100k ×6, 1M ×4 (the naming call and the old run don't count).
    expect(c.medianTokens).toBe(100_000)
    expect(c.outlierFactor).toBe(3)

    expect(c.tasks.map((t) => [t.taskId, t.runs, t.avgTokens])).toEqual([
      ['tsk_hourly', 4, 1_000_000],
      ['tsk_fresh', 2, 50_000],
    ])
    const hourly = c.tasks[0]!
    expect(hourly).toMatchObject({
      name: 'Hourly order export',
      employee: { id: 'emp_infra', name: 'Infra' },
      schedule: 'every hour UTC',
      sessionMode: 'continue',
      model: null,
      enabled: true,
      lastRun: { state: 'completed' },
      tokens: 4_000_000,
      p95Tokens: 1_000_000,
      outlier: { times: 10 },
    })
    expect(hourly.costUsd).toBeCloseTo(4)
    expect(hourly.outlier!.hints[0]).toMatch(/^Large context: about 180k tokens .* 4 runs continue one session/)
    expect(c.tasks[1]).toMatchObject({ sessionMode: 'fresh', model: 'small-model', enabled: false, lastRun: null })
    expect(c.tasks[1]!.outlier).toBeUndefined()

    // People: the shared run counts for Bo, who it worked for the most.
    const bo = c.people.find((p) => p.id === 'con_bo')!
    expect(bo).toMatchObject({ name: 'Bo', runs: 5, tokens: 4_040_000 })
    expect(bo.outlier?.times).toBeGreaterThan(3)
    const ana = c.people.find((p) => p.id === 'con_ana')!
    expect(ana).toMatchObject({ runs: 6, avgTokens: 100_000, p95Tokens: 100_000 })
    expect(ana.outlier).toBeUndefined()
    // Most cost first.
    expect(c.people.map((p) => p.id)).toEqual(['con_bo', 'con_ana'])
    expect(c.employees.map((e) => [e.id, e.runs, !!e.outlier])).toEqual([
      ['emp_infra', 4, true],
      ['emp_billing', 9, false],
    ])
  })

  it('flags nothing when there is too little to compare, and is empty without usage', async () => {
    const store = memoryStore({ clock: new ManualClock(NOW) })
    const deps = { store, name: async () => undefined }
    expect(await runCosts(deps, SINCE, UNTIL)).toEqual({
      medianTokens: 0,
      outlierFactor: 3,
      people: [],
      employees: [],
      tasks: [],
    })
    // One costly run is never an outlier on its own.
    await store.records.create(
      'run',
      { state: 'completed', steps: 1, employeeId: 'emp_x', sessionId: 'ses_x' },
      { id: 'run_big' },
    )
    await store.records.create('usage', {
      model: 'm',
      runId: 'run_big',
      employeeId: 'emp_x',
      promptTokens: 5e6,
      completionTokens: 0,
      costUsd: 5,
      at: new Date(NOW - HOUR).toISOString(),
    })
    await store.records.create('usage', {
      model: 'm',
      runId: 'run_small',
      employeeId: 'emp_y',
      promptTokens: 1000,
      completionTokens: 0,
      costUsd: 0,
      at: new Date(NOW - HOUR).toISOString(),
    })
    const c = await runCosts(deps, SINCE, UNTIL)
    expect(c.employees.map((e) => [e.id, e.name, !!e.outlier])).toEqual([
      ['emp_x', 'emp_x', false],
      ['emp_y', 'emp_y', false],
    ])
  })

  it('comes with the activity', async () => {
    const { deps } = await seed()
    const a = await usageActivity(deps, '7d', NOW)
    expect(a.runCosts?.tasks.map((t) => t.taskId)).toEqual(['tsk_hourly', 'tsk_fresh'])
  })
})
