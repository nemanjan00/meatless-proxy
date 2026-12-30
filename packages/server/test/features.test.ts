import type * as Api from '@mp/api'
import { ManualClock, memoryLogger, type LogLine } from '@mp/core'
import { scriptedModel } from '@mp/model'
import { afterEach, describe, expect, it } from 'vitest'
import { createFeatures, gatedSkillSources } from '../src/features.ts'
import { countingLogger, deepHealthReport, HealthMonitor } from '../src/health.ts'
import { Housekeeping } from '../src/housekeeping/index.ts'
import { taskNamer } from '../src/schedules/names.ts'
import { createSettings } from '../src/settings.ts'
import { testApp, type TestApp, type TestAppOptions } from './helpers.ts'

const apps: TestApp[] = []
afterEach(async () => {
  for (const t of apps.splice(0)) await t.close()
})

async function make(opts: TestAppOptions = {}) {
  const t = await testApp({ workers: false, ...opts })
  apps.push(t)
  return t
}

const off = async (t: TestApp, name: string) => {
  const r = await t.req<Api.FeatureView>('PUT', `/api/features/${name}`, { enabled: false })
  expect(r.status).toBe(200)
  expect(r.body.enabled).toBe(false)
}

describe('feature flags', () => {
  it('lists every flag on by default (but skills.run_scripts), and FEATURES_OFF changes the default', async () => {
    const t = await make({ env: { FEATURES_OFF: 'assistant, integrations.telegram' } })
    const r = await t.req<Api.FeatureView[]>('GET', '/api/features')
    expect(r.status).toBe(200)
    const byName = Object.fromEntries(r.body.map((f) => [f.name, f]))
    expect(Object.keys(byName).sort()).toEqual(
      [
        'assistant',
        'dreaming',
        'dreaming.autoApply',
        'housekeeping.learning',
        'housekeeping.review',
        'integrations.telegram',
        'schedules.modelNames',
        'secrets.capture',
        'skills.publicSources',
        'skills.run_scripts',
        'thumbnails',
      ].sort(),
    )
    expect(byName.dreaming).toMatchObject({ enabled: true, default: true, override: null })
    // Running skill scripts is off until an admin turns it on.
    expect(byName['skills.run_scripts']).toMatchObject({ enabled: false, default: false, override: null })
    expect(byName.assistant).toMatchObject({ enabled: false, default: false, override: null })
    expect(byName['integrations.telegram']!.enabled).toBe(false)
  })

  it('admins override a flag and reset it; members and unknown names are refused', async () => {
    const t = await make()
    const ana = await t.a.services.directory.contacts.create({ name: 'Ana', kind: 'person', status: 'active' })
    const member = await t.as(ana.id)
    expect((await t.req('PUT', '/api/features/dreaming', { enabled: false }, member)).status).toBe(403)
    expect((await t.req('PUT', '/api/features/nope', { enabled: false })).status).toBe(404)
    expect((await t.req('PUT', '/api/features/dreaming', { enabled: 'no' })).status).toBe(400)
    await off(t, 'dreaming')
    // Members read the flags (the web UI hides what is off).
    const seen = await t.req<Api.FeatureView[]>('GET', '/api/features', undefined, member)
    expect(seen.body.find((f) => f.name === 'dreaming')).toMatchObject({ enabled: false, override: false })
    const reset = await t.req<Api.FeatureView>('PUT', '/api/features/dreaming', { enabled: null })
    expect(reset.body).toMatchObject({ enabled: true, override: null })
    expect(await t.a.services.features.enabled('dreaming')).toBe(true)
  })

  it('another instance sees a change once its cache expires, without a restart', async () => {
    const t = await make()
    const clock = new ManualClock(1_000_000)
    const other = createFeatures({ settings: createSettings(t.a.services.records), clock, cacheMs: 5000 })
    expect(await other.enabled('assistant')).toBe(true)
    await off(t, 'assistant')
    expect(await other.enabled('assistant')).toBe(true) // cached
    clock.advance(5001)
    expect(await other.enabled('assistant')).toBe(false)
  })

  it('the assistant: off, its API refuses and says so; the Docs page still works', async () => {
    const t = await make()
    expect((await t.req('GET', '/api/assistant')).status).toBe(200)
    await off(t, 'assistant')
    const r = await t.req('POST', '/api/assistant/messages', { text: 'hi', page: { path: '/now' } })
    expect(r.status).toBe(403)
    expect(r.body.error.message).toContain('Dashboard assistant is turned off (Settings → Features)')
    expect((await t.req('GET', '/api/assistant')).status).toBe(403)
    expect((await t.req('GET', '/api/docs')).status).toBe(200)
  })

  it('dreaming: off, no scheduled runs, Run now is refused, and a queued run is skipped with a note', async () => {
    const t = await make({ env: { DREAMING_ENABLED: '1', DREAMING_CRON: '* * * * *' } })
    const s = t.a.services
    const hk = new Housekeeping(s)
    const bo = await s.directory.employees.create({ name: 'Bo' })
    const admin = await t.admin()
    const { run } = await hk.runNow(bo.id, 'dreaming', admin.contactId)
    await off(t, 'dreaming')
    const done = await hk.execute(run.id)
    expect(done!.data.state).toBe('done')
    expect(done!.data.note).toContain('Dreaming is turned off')
    await expect(hk.runNow(bo.id, 'dreaming', admin.contactId)).rejects.toMatchObject({ code: 'denied' })
    const runNow = await t.req('POST', `/api/employees/${bo.id}/housekeeping/run`, { type: 'dreaming' })
    expect(runNow.status).toBe(403)
    // The tick claims nothing for dreaming while it is off.
    const claimed = await hk.tick(s.clock.now() + 120_000)
    for (const id of claimed) expect((await hk.get(id))!.data.type).not.toBe('dreaming')
    const o = await t.req<Api.HousekeepingOverview>('GET', `/api/employees/${bo.id}/housekeeping`)
    expect(o.body.schedules.dreaming).toMatchObject({ enabled: false, featureOff: true, nextAt: null })
  })

  it('dreaming auto-apply: off, dreaming behaves as DREAMING_APPLY=none', async () => {
    const t = await make({ env: { DREAMING_APPLY: 'all' } })
    const s = t.a.services
    const hk = new Housekeeping(s)
    const bo = await s.directory.employees.create({ name: 'Bo' })
    expect((await hk.applyMode(bo.id)).mode).toBe('all')
    await hk.setApplyMode(bo.id, 'safe')
    await off(t, 'dreaming.autoApply')
    expect(await hk.applyMode(bo.id)).toEqual({ mode: 'none', default: 'all', override: 'safe', featureOff: true })
    const o = await t.req<Api.HousekeepingOverview>('GET', `/api/employees/${bo.id}/housekeeping`)
    expect(o.body.dreamingApply).toMatchObject({ mode: 'none', featureOff: true })
  })

  it('the review: off, Run now is refused and the overview says so', async () => {
    const t = await make()
    const s = t.a.services
    const bo = await s.directory.employees.create({ name: 'Bo' })
    await off(t, 'housekeeping.review')
    const r = await t.req('POST', `/api/employees/${bo.id}/housekeeping/run`, { type: 'review' })
    expect(r.status).toBe(403)
    expect(r.body.error.message).toContain('Housekeeping review is turned off')
    const o = await t.req<Api.HousekeepingOverview>('GET', `/api/employees/${bo.id}/housekeeping`)
    expect(o.body.schedules.review.featureOff).toBe(true)
    expect(o.body.schedules.dreaming.featureOff).toBeUndefined()
  })

  it('Telegram: off, its webhook is refused, its tools are hidden and refuse calls', async () => {
    const t = await make()
    const s = t.a.services
    expect(s.integrations?.specs.telegram).toBeDefined()
    const bo = await s.directory.employees.create({ name: 'Bo' })
    await s.secrets.set('TELEGRAM_BOT_TOKEN', '123:test', { type: 'employee', id: bo.id })
    expect(await s.integrations!.hiddenToolsFor(bo.id)).not.toContain('mcp.telegram.*')
    await off(t, 'integrations.telegram')
    expect(await s.integrations!.hiddenToolsFor(bo.id)).toContain('mcp.telegram.*')
    const hook = await t.a.app.request('/webhooks/telegram', { method: 'POST', body: '{}' })
    expect(hook.status).toBe(404)
    expect(await hook.text()).toContain('Telegram is turned off')
    const name = s.integrations!.toolNames.find((n) => n.startsWith('mcp.telegram.'))!
    const res = await s.tools.get(name)!.handler({}, { employeeId: bo.id } as never)
    expect(res.isError).toBe(true)
    expect(JSON.stringify(res.output)).toContain('turned off')
  })

  it('public skill sources: off, the catalog and installs are refused', async () => {
    const t = await make()
    await off(t, 'skills.publicSources')
    const cat = await t.req('GET', '/api/skill-catalog')
    expect(cat.status).toBe(403)
    expect(cat.body.error.message).toContain('Public skill sources is turned off')
    expect((await t.req('POST', '/api/skill-catalog/install', { ref: 'acme/skills/pdf' })).status).toBe(403)
  })

  it('gatedSkillSources reads only the cache for status while off', async () => {
    const calls: unknown[] = []
    const inner = {
      status: async (_k: unknown, o?: unknown) => {
        calls.push(o)
        return null
      },
    } as never
    let on = false
    const g = gatedSkillSources({ enabled: async () => on, require: async () => {} }, inner)
    await g.status({} as never)
    on = true
    await g.status({} as never)
    expect(calls).toEqual([{ cachedOnly: true }, undefined])
  })

  it('model-named scheduled tasks: off, no model call and an empty name (the stdlib falls back)', async () => {
    const model = scriptedModel(['Daily brief'])
    let enabled = false
    const name = taskNamer({
      enabled: async () => enabled,
      model,
      sessions: {} as never,
      usage: { record: async () => {} } as never,
    })
    const input = { instruction: 'Post the daily brief', kind: 'task', employeeId: 'emp_1' } as never
    expect(await name(input)).toBe('')
    expect(model.calls).toHaveLength(0)
    enabled = true
    expect(await name(input)).toBe('Daily brief')
  })
})

describe('deep health', () => {
  it('is public, reports the invariants and the error rate, and fails over the thresholds', async () => {
    const t = await make({ env: { HEALTH_MAX_ERRORS: '3', GIT_SHA: 'abc1234' } })
    const ok = await t.req<Api.DeepHealth>('GET', '/api/health/deep', undefined, { authorization: '' })
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({
      ok: true,
      revision: 'abc1234',
      checks: { database: true, queue: true, migrations: true, model: null },
      problems: [],
    })
    for (let i = 0; i < 4; i++) t.a.services.logger.child({ component: 'x' }).error('boom')
    const bad = await t.req<Api.DeepHealth>('GET', '/api/health/deep', undefined, { authorization: '' })
    expect(bad.status).toBe(503)
    expect(bad.body.ok).toBe(false)
    expect(bad.body.errors.logged).toBe(4)
    expect(bad.body.problems[0]).toContain('4 errors logged')
  })

  it('counts failed runs, the model state, and forgets what is older than the window', () => {
    const clock = new ManualClock(1_000_000)
    const m = new HealthMonitor(clock)
    const report = () =>
      deepHealthReport({
        version: 'v',
        checks: { database: true, queue: true, migrations: true },
        monitor: m,
        windowMinutes: 5,
        maxErrors: 10,
        maxRunFailureRate: 0.5,
        minRuns: 4,
      })
    m.noteRun(true)
    m.noteRun(true)
    m.noteRun(true)
    expect(report().ok).toBe(true) // fewer than minRuns
    m.noteRun(false)
    expect(report()).toMatchObject({ ok: false, errors: { runsFailed: 3, runsFinished: 4, runFailureRate: 0.75 } })
    clock.advance(6 * 60_000)
    expect(report()).toMatchObject({ ok: true, errors: { runsFailed: 0, runsFinished: 0 } })
    m.noteModel(false)
    expect(report().problems).toContain('model provider failing')
    m.noteModel(true)
    expect(report().checks.model).toBe(true)
  })

  it('countingLogger counts errors of children too, and still logs them', () => {
    const lines: LogLine[] = []
    let n = 0
    const log = countingLogger(memoryLogger(lines), () => n++)
    log.error('a')
    log.child({ c: 1 }).child({ d: 2 }).error('b')
    log.warn('not an error')
    expect(n).toBe(2)
    expect(lines.map((l) => l.msg)).toEqual(['a', 'b', 'not an error'])
  })
})
