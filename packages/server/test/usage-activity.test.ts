import type { UsageActivity } from '@mp/api'
import { ManualClock } from '@mp/core'
import { memoryStore, type Store } from '@mp/store'
import { afterEach, describe, expect, it } from 'vitest'
import { sourceKey, usageActivity } from '../src/http/usage-activity.ts'
import { testApp, type TestApp } from './helpers.ts'

const HOUR = 3_600_000
const NOW = Date.UTC(2026, 4, 20, 12)

const NAMES: Record<string, string> = {
  con_ana: 'Ana',
  con_bo: 'Bo',
  emp_billing: 'Billing',
  emp_infra: 'Infra',
  pro_payments: 'Payments',
  pro_portal: 'Portal',
}

/** A memory store with runs, usage and events at chosen times (hours before NOW). */
async function seed() {
  const clock = new ManualClock(NOW)
  const store = memoryStore({ clock })
  const at = (hoursAgo: number) => clock.set(NOW - hoursAgo * HOUR)
  const session = async (id: string, employeeId: string, projects: string[]) => {
    await store.records.create('session', { employeeId, title: id }, { id })
    for (const p of projects) {
      if (!(await store.records.get('project', p))) await store.records.create('project', { name: NAMES[p] }, { id: p })
      await store.links.link({ kind: 'session', id }, { kind: 'project', id: p }, 'works_on')
    }
  }
  const run = (hoursAgo: number, data: Record<string, unknown>) => {
    at(hoursAgo)
    return store.records.create('run', { state: 'completed', steps: 0, ...data })
  }
  const usage = (hoursAgo: number, data: Record<string, unknown>) => {
    at(hoursAgo)
    return store.records.create('usage', { model: 'm', costUsd: 0, ...data, at: new Date(NOW - hoursAgo * HOUR).toISOString() })
  }
  const event = (hoursAgo: number, source: string, actorContactId?: string) => {
    at(hoursAgo)
    return store.records.create('event', { source, type: 'message', routed: true, ...(actorContactId ? { actorContactId } : {}) })
  }

  await session('ses_a', 'emp_billing', ['pro_payments'])
  await session('ses_b', 'emp_billing', ['pro_payments', 'pro_portal'])
  await session('ses_c', 'emp_infra', [])
  // A mention isn't work on the project.
  await store.records.create('project', { name: 'Other' }, { id: 'pro_other' })
  await store.links.link({ kind: 'session', id: 'ses_c' }, { kind: 'project', id: 'pro_other' }, 'mentions')

  const slack = { type: 'event', eventId: 'evt_1', source: 'slack' }
  await run(1, {
    requesterId: 'con_ana',
    employeeId: 'emp_billing',
    sessionId: 'ses_a',
    cause: slack,
    steps: 4,
    activeMs: 60_000,
  })
  await run(3, {
    requesterId: 'con_ana',
    employeeId: 'emp_billing',
    sessionId: 'ses_a',
    cause: slack,
    steps: 2,
    activeMs: 30_000,
  })
  await run(30, {
    requesterId: 'con_ana',
    employeeId: 'emp_billing',
    sessionId: 'ses_b',
    cause: { type: 'event', source: 'chat' },
    steps: 1,
  })
  await run(2, {
    requesterId: 'con_bo',
    employeeId: 'emp_infra',
    sessionId: 'ses_c',
    cause: { type: 'event', source: 'gitlab' },
    steps: 7,
  })
  // A subtask (no requester), an old event run without a source, and a delivery that was only noted.
  await run(5, { employeeId: 'emp_infra', sessionId: 'ses_c', cause: { type: 'fork', parentRunId: 'run_x' }, steps: 3 })
  await run(6, { requesterId: 'con_bo', employeeId: 'emp_infra', sessionId: 'ses_c', cause: { type: 'event' } })
  await run(1, {
    requesterId: 'con_bo',
    employeeId: 'emp_billing',
    sessionId: 'ses_a',
    cause: slack,
    result: { status: 'completed', output: 'noted' },
  })
  // Outside the 7 days.
  await run(24 * 8, { requesterId: 'con_bo', employeeId: 'emp_billing', sessionId: 'ses_a', cause: slack, steps: 50 })

  await usage(1, {
    requesterId: 'con_ana',
    employeeId: 'emp_billing',
    sessionId: 'ses_a',
    promptTokens: 1000,
    completionTokens: 100,
    costUsd: 0.5,
  })
  await usage(30, {
    requesterId: 'con_ana',
    employeeId: 'emp_billing',
    sessionId: 'ses_b',
    promptTokens: 400,
    completionTokens: 0,
  })
  await usage(2, {
    requesterId: 'con_bo',
    employeeId: 'emp_infra',
    sessionId: 'ses_c',
    promptTokens: 300,
    completionTokens: 20,
    costUsd: 0.25,
  })
  await usage(24 * 9, {
    requesterId: 'con_bo',
    employeeId: 'emp_infra',
    sessionId: 'ses_c',
    promptTokens: 99_999,
    completionTokens: 0,
  })

  await event(1, 'slack', 'con_ana')
  await event(2, 'slack', 'con_ana')
  await event(2, 'slack', 'con_bo')
  await event(3, 'gitlab', 'con_bo')
  await event(4, 'linear')
  await event(24 * 10, 'slack', 'con_ana')

  clock.set(NOW)
  return store
}

const deps = (store: Store) => ({ store, name: async (_kind: string, id: string) => NAMES[id] })

describe('usage activity', () => {
  it('counts runs, sessions, steps, tokens and events per person, employee, project and source', async () => {
    const a = await usageActivity(deps(await seed()), '7d', NOW)
    expect(a).toMatchObject({ range: '7d', interval: 'day', until: new Date(NOW).toISOString() })
    expect(a.totals).toEqual({
      runs: 6,
      sessions: 3,
      steps: 17,
      activeMs: 90_000,
      tokens: 1820,
      costUsd: 0.75,
      lastActive: new Date(NOW - HOUR).toISOString(),
      people: 2,
      events: 5,
    })

    expect(a.people.map((p) => [p.name, p.runs, p.sessions, p.steps, p.tokens, p.events, p.employees])).toEqual([
      ['Ana', 3, 2, 7, 1500, 2, 1],
      ['Bo', 2, 1, 7, 320, 2, 1],
    ])
    expect(a.people[0]!.lastActive).toBe(new Date(NOW - HOUR).toISOString())

    const billing = a.employees.find((e) => e.name === 'Billing')!
    expect(billing).toMatchObject({ runs: 3, sessions: 2, steps: 7, activeMs: 90_000, tokens: 1500, costUsd: 0.5, people: 1 })
    expect(billing.bySource).toEqual({ slack: 2, chat: 1 })
    const infra = a.employees.find((e) => e.name === 'Infra')!
    expect(infra).toMatchObject({ runs: 3, sessions: 1, steps: 10, tokens: 320, people: 1 })
    expect(infra.bySource).toEqual({ gitlab: 1, 'cause:fork': 1, 'cause:event': 1 })

    // A session on two projects counts for both; a mention isn't work on a project.
    expect(a.projects.map((p) => [p.name, p.runs, p.sessions, p.tokens, p.people])).toEqual([
      ['Payments', 3, 2, 1500, 1],
      ['Portal', 1, 1, 400, 1],
    ])

    expect(a.sources.map((s) => [s.key, s.label, s.runs, s.events, s.people])).toEqual([
      ['slack', 'slack', 2, 3, 2],
      ['gitlab', 'gitlab', 1, 1, 1],
      ['cause:event', 'Events (source not recorded)', 1, 0, 1],
      ['cause:fork', 'Subtasks', 1, 0, 0],
      ['chat', 'chat', 1, 0, 1],
      ['linear', 'linear', 0, 1, 0],
    ])
  })

  it('buckets runs by hour or day and splits them by source', async () => {
    const store = await seed()
    const day = await usageActivity(deps(store), '7d', NOW)
    expect(day.series.interval).toBe('day')
    expect(day.series.keys[0]).toEqual({ key: 'slack', label: 'slack' })
    expect(day.series.points).toEqual([
      { t: '2026-05-19', slack: 0, gitlab: 0, chat: 1, 'cause:fork': 0, 'cause:event': 0 },
      { t: '2026-05-20', slack: 2, gitlab: 1, chat: 0, 'cause:fork': 1, 'cause:event': 1 },
    ])

    const hour = await usageActivity(deps(store), '24h', NOW)
    expect(hour.interval).toBe('hour')
    expect(hour.totals.runs).toBe(5)
    expect(hour.series.points.map((p) => p.t)).toEqual([
      '2026-05-20T06:00',
      '2026-05-20T07:00',
      '2026-05-20T09:00',
      '2026-05-20T10:00',
      '2026-05-20T11:00',
    ])
  })

  it('is empty, not an error, with nothing in the period', async () => {
    const a = await usageActivity(deps(memoryStore()), '90d', NOW)
    expect(a.totals).toMatchObject({ runs: 0, sessions: 0, people: 0, events: 0, tokens: 0, lastActive: null })
    expect([a.people, a.employees, a.projects, a.sources, a.series.points]).toEqual([[], [], [], [], []])
  })

  it('names what it can and keeps the id of what it cannot', async () => {
    const store = memoryStore({ clock: new ManualClock(NOW - HOUR) })
    await store.records.create('run', {
      requesterId: 'con_gone',
      employeeId: 'emp_gone',
      sessionId: 's',
      cause: { type: 'manual' },
      steps: 1,
    })
    const a = await usageActivity(
      {
        store,
        name: async () => {
          throw new Error('directory down')
        },
      },
      '24h',
      NOW,
    )
    expect(a.people[0]!.name).toBe('con_gone')
    expect(a.employees[0]!.name).toBe('emp_gone')
    expect(a.sources[0]).toMatchObject({ key: 'cause:manual', label: 'Manual', runs: 1 })
  })

  it('keys sources by the event source, else the cause type', () => {
    expect(sourceKey('slack', 'event')).toBe('slack')
    expect(sourceKey(undefined, 'fork')).toBe('cause:fork')
    expect(sourceKey('', 'event')).toBe('cause:event')
    expect(sourceKey(null, null)).toBe('cause:event')
  })
})

describe('GET /api/usage/activity', () => {
  let t: TestApp | undefined
  afterEach(async () => {
    await t?.close()
    t = undefined
  })

  it('is for admins, takes a range and answers from the store', async () => {
    t = await testApp({ workers: false })
    const s = t.a.services
    const ana = (await s.directory.contacts.create({ name: 'Ana', kind: 'person', status: 'active' })).id
    const employee = (await s.directory.employees.byHandle('meatless'))!
    const session = await s.sessions.create({ employeeId: employee.id, title: 'lunch anyone?' })
    await s.sessions.createRun({ sessionId: session.id, cause: { type: 'event', source: 'chat' }, requesterId: ana })

    expect((await t.req('GET', '/api/usage/activity', undefined, { 'x-mp-contact': ana })).status).toBe(403)
    expect((await t.req('GET', '/api/usage/activity', undefined, { authorization: '' })).status).toBe(401)
    expect((await t.req('GET', '/api/usage/activity?range=1y')).status).toBe(422)

    const res = await t.req<UsageActivity>('GET', '/api/usage/activity?range=24h')
    expect(res.status).toBe(200)
    expect(res.body.range).toBe('24h')
    expect(res.body.people).toEqual([expect.objectContaining({ contactId: ana, name: 'Ana', runs: 1, sessions: 1 })])
    expect(res.body.employees).toEqual([expect.objectContaining({ employeeId: employee.id, runs: 1, bySource: { chat: 1 } })])
    expect(res.body.sources[0]).toMatchObject({ key: 'chat', runs: 1 })
    expect((await t.req<UsageActivity>('GET', '/api/usage/activity')).body.range).toBe('7d')
  })
})
