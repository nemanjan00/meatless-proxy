import { ManualClock } from '@mp/core'
import { reply as modelReply, type ModelRequest } from '@mp/model'
import { COMPACTION_PROMPT } from '@mp/runner'
import { afterEach, describe, expect, it } from 'vitest'
import { loadConfig, taskDefaultModel } from '../src/config.ts'
import { scheduleTick } from '../src/scheduler.ts'
import { errorsIn, testApp, until, type TestApp } from './helpers.ts'

/** Scheduled tasks: a fresh session per firing, a model per task, and compacting a task's long-lived session. */

const apps: TestApp[] = []
afterEach(async () => {
  for (const t of apps.splice(0)) await t.close()
})

const SYSTEM = { type: 'system' as const, id: 'test' }
const textOf = (req: ModelRequest) =>
  req.messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''))).join('\n')
const isSummaryCall = (req: ModelRequest) => req.messages.at(-1)?.content === COMPACTION_PROMPT

async function setup(
  env: Record<string, string> = {},
  answer: (req: ModelRequest, n: number) => string = (_r, n) => `Run ${n} done.`,
) {
  // Tuesday 2026-09-29 09:00 UTC.
  const clock = new ManualClock(Date.parse('2026-09-29T09:00:00Z'))
  const requests: ModelRequest[] = []
  let n = 0
  const t = await testApp({
    overrides: { clock },
    env,
    script: async (req) => {
      requests.push(req)
      if (isSummaryCall(req)) return modelReply('SUMMARY: the earlier runs, in short')
      return modelReply(answer(req, ++n))
    },
  })
  apps.push(t)
  const s = t.a.services
  const employee = (await s.directory.employees.byHandle('meatless'))!
  const fire = async (at: number) => {
    clock.set(at)
    await scheduleTick(s)
    await until(async () => {
      await t.settle()
      return (await s.sessions.runs({ state: ['queued', 'running'] })).length === 0
    }, 'runs to finish')
  }
  return { t, s, clock, employee, requests, fire }
}

describe('TASK_DEFAULT_MODEL', () => {
  it('is a model name, or `router` for ROUTER_MODEL; unset is the usual model', () => {
    const cfg = (env: Record<string, string>) => loadConfig({ MP_BOOTSTRAP: '1', ...env })
    expect(taskDefaultModel(cfg({}))).toBeUndefined()
    expect(taskDefaultModel(cfg({ TASK_DEFAULT_MODEL: 'small-model' }))).toBe('small-model')
    expect(taskDefaultModel(cfg({ TASK_DEFAULT_MODEL: 'router', ROUTER_MODEL: 'router-model' }))).toBe('router-model')
    // `router` without a router model: the usual model.
    expect(taskDefaultModel(cfg({ TASK_DEFAULT_MODEL: 'Router' }))).toBeUndefined()
    expect(cfg({}).TASK_COMPACT_TOKENS).toBe(50_000)
    expect(() => cfg({ TASK_COMPACT_TOKENS: '-1' })).toThrow()
  })
})

describe('a fresh session per firing', () => {
  it('a new hourly task gets one by default; each firing carries only how the previous run ended', async () => {
    const { t, s, employee, requests, fire } = await setup()
    const created = await t.req('POST', '/api/schedules', {
      employeeId: employee.id,
      instruction: 'Count the new signups',
      when: { every: 'hour' },
      timezone: 'UTC',
    })
    expect(created.status).toBe(201)
    expect(created.body).toMatchObject({ sessionMode: 'fresh', model: null, defaultModel: null })
    // A daily one keeps its session, and an explicit mode wins.
    const daily = await t.req('POST', '/api/schedules', {
      employeeId: employee.id,
      instruction: 'Post the daily brief',
      when: { every: 'day at 09:00' },
      timezone: 'UTC',
    })
    expect(daily.body.sessionMode).toBe('continue')
    const kept = await t.req('POST', '/api/schedules', {
      employeeId: employee.id,
      instruction: 'Watch the queue',
      when: { every: '30 minutes' },
      sessionMode: 'continue',
    })
    expect(kept.body.sessionMode).toBe('continue')
    await t.req('DELETE', `/api/schedules/${daily.body.id}`)
    await t.req('DELETE', `/api/schedules/${kept.body.id}`)

    const id = created.body.id as string
    await fire(Date.parse('2026-09-29T10:00:10Z'))
    await fire(Date.parse('2026-09-29T11:00:10Z'))
    const task = await s.scheduledTasks.require(id)
    const forks = await s.sessions.children(task.data.sessionId!)
    expect(forks).toHaveLength(2)
    const last = textOf(requests.at(-1)!)
    // The second firing knows how the first ended, and where to read more, but not its history.
    expect(last).toContain('Previous run (Tue 2026-09-29 10:00 UTC, completed): Run 1 done.')
    expect(last).toMatch(/read more of the previous one in session ses_/)
    expect(last.split('Count the new signups\n\n(Scheduled task').length).toBe(2)
    expect(textOf(requests[0]!)).not.toContain('Previous run')
    expect(errorsIn(t.logs)).toEqual([])
  })
})

describe('a model per task', () => {
  it('runs on TASK_DEFAULT_MODEL unless the task pins one; pinning and unpinning apply from the next firing', async () => {
    const { t, s, employee, requests, fire } = await setup({ TASK_DEFAULT_MODEL: 'router', ROUTER_MODEL: 'small-router' })
    const created = await t.req('POST', '/api/schedules', {
      employeeId: employee.id,
      instruction: 'Post the daily brief',
      when: { every: 'day at 10:00' },
      timezone: 'UTC',
    })
    expect(created.body).toMatchObject({ model: null, defaultModel: 'small-router', sessionMode: 'continue' })
    const id = created.body.id as string
    const briefs = () => requests.filter((r) => textOf(r).includes('Post the daily brief') && !isSummaryCall(r))

    await fire(Date.parse('2026-09-29T10:00:10Z'))
    expect(briefs().at(-1)!.model).toBe('small-router')

    expect((await t.req('PATCH', `/api/schedules/${id}`, { model: 'two words' })).status).toBe(422)
    const pinned = await t.req('PATCH', `/api/schedules/${id}`, { model: 'big-model' })
    expect(pinned.status).toBe(200)
    expect(pinned.body).toMatchObject({ model: 'big-model', defaultModel: 'small-router' })
    await fire(Date.parse('2026-09-30T10:00:10Z'))
    expect(briefs().at(-1)!.model).toBe('big-model')

    const unpinned = await t.req('PATCH', `/api/schedules/${id}`, { model: null })
    expect(unpinned.body.model).toBeNull()
    await fire(Date.parse('2026-10-01T10:00:10Z'))
    expect(briefs().at(-1)!.model).toBe('small-router')

    // A pin given at creation; a fresh fork runs on it too.
    const hourly = await t.req('POST', '/api/schedules', {
      employeeId: employee.id,
      instruction: 'Count the new signups',
      when: { every: 'hour' },
      timezone: 'UTC',
      model: 'tiny-model',
    })
    expect(hourly.body).toMatchObject({ model: 'tiny-model', sessionMode: 'fresh' })
    await fire(Date.parse('2026-10-01T11:00:10Z'))
    const signups = requests.filter((r) => textOf(r).includes('Count the new signups'))
    expect(signups.at(-1)!.model).toBe('tiny-model')
    // Its own session holds the model for the forks to copy.
    const task = await s.scheduledTasks.require(hourly.body.id)
    expect((await s.sessions.require(task.data.sessionId!)).data.model).toBe('tiny-model')
    expect(errorsIn(t.logs)).toEqual([])
  })

  it("an unpinned task runs on its employee's model ahead of TASK_DEFAULT_MODEL; a pin still wins", async () => {
    const { t, s, employee, requests, fire } = await setup({ TASK_DEFAULT_MODEL: 'small-task-model' })
    const created = await t.req('POST', '/api/schedules', {
      employeeId: employee.id,
      instruction: 'Post the daily brief',
      when: { every: 'day at 10:00' },
      timezone: 'UTC',
    })
    const id = created.body.id as string
    const briefs = () => requests.filter((r) => textOf(r).includes('Post the daily brief') && !isSummaryCall(r))
    // No model of its own yet: the task default, stored on the session.
    await fire(Date.parse('2026-09-29T10:00:10Z'))
    expect(briefs().at(-1)!.model).toBe('small-task-model')

    // The employee gets a model: the stored task default is cleared at the next firing, and the run uses the employee's.
    await s.directory.employees.update(employee.id, { model: 'employee-model' })
    expect((await t.req('PATCH', `/api/schedules/${id}`, { model: null })).body).toMatchObject({
      model: null,
      defaultModel: 'employee-model',
    })
    await fire(Date.parse('2026-09-30T10:00:10Z'))
    expect(briefs().at(-1)!.model).toBe('employee-model')
    const task = await s.scheduledTasks.require(id)
    expect((await s.sessions.require(task.data.sessionId!)).data.model).toBeUndefined()
    const detail = await t.req('GET', `/api/sessions/${task.data.sessionId}`)
    expect(detail.body.model).toEqual({ name: 'employee-model', source: 'employee' })

    // A pin beats the employee's model.
    await t.req('PATCH', `/api/schedules/${id}`, { model: 'pinned-model' })
    await fire(Date.parse('2026-10-01T10:00:10Z'))
    expect(briefs().at(-1)!.model).toBe('pinned-model')
    expect((await t.req('GET', `/api/sessions/${task.data.sessionId}`)).body.model).toEqual({
      name: 'pinned-model',
      source: 'session',
    })
    expect(errorsIn(t.logs)).toEqual([])
  })

  it('without TASK_DEFAULT_MODEL an unpinned task runs on the usual model', async () => {
    const { t, s, employee, requests, fire } = await setup()
    const task = await s.schedules!.create(
      {
        employeeId: employee.id,
        instruction: 'Post the daily brief',
        when: { type: 'cron', cron: '0 10 * * *' },
        timezone: 'UTC',
      },
      SYSTEM,
    )
    await fire(Date.parse('2026-09-29T10:00:10Z'))
    expect((await s.sessions.require(task.data.sessionId!)).data.model).toBeUndefined()
    const brief = requests.filter((r) => textOf(r).includes('Post the daily brief')).at(-1)!
    expect(brief.model).not.toBe('small-router')
    expect(errorsIn(t.logs)).toEqual([])
  })
})

describe("compacting a continuing task's session", () => {
  it('compacts before a run once the session is over TASK_COMPACT_TOKENS; a fresh task is never compacted', async () => {
    // Well over what compaction keeps verbatim (15% of the whole request, the tools' definitions included).
    const big = 'row '.repeat(8000)
    const { t, s, employee, requests, fire } = await setup({ TASK_COMPACT_TOKENS: '2000' }, (_r, n) => `Rows ${n}: ${big}`)
    const task = await s.schedules!.create(
      {
        employeeId: employee.id,
        instruction: 'Pull the open orders',
        when: { type: 'cron', cron: '0 10 * * *' },
        timezone: 'UTC',
      },
      SYSTEM,
    )
    expect(task.data.sessionMode).toBe('continue')
    await fire(Date.parse('2026-09-29T10:00:10Z'))
    expect(requests.filter(isSummaryCall)).toHaveLength(0)
    await fire(Date.parse('2026-09-30T10:00:10Z'))
    // The second run started over the size: one summary call, then the run sees the summary instead.
    expect(requests.filter(isSummaryCall)).toHaveLength(1)
    const last = textOf(requests.filter((r) => !isSummaryCall(r)).at(-1)!)
    expect(last).toContain('SUMMARY: the earlier runs, in short')
    expect(last).not.toContain('Rows 1:')
    const session = await s.sessions.require(task.data.sessionId!)
    expect(session.data.document).toMatch(/context compacted automatically/)
    expect(errorsIn(t.logs)).toEqual([])
  })
})
