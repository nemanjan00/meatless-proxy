import type { ResponseTimes } from '@mp/api'
import { ManualClock } from '@mp/core'
import { memoryStore } from '@mp/store'
import { afterEach, describe, expect, it } from 'vitest'
import { percentile, responseTimes, type ResponseTimesDeps } from '../src/http/response-times.ts'
import { testApp, type TestApp } from './helpers.ts'

const HOUR = 3_600_000
const NOW = Date.UTC(2026, 4, 20, 12)

const NAMES: Record<string, string> = {
  con_ana: 'Ana',
  con_bo: 'Bo',
  emp_billing: 'Billing',
  emp_infra: 'Infra',
  ses_a: 'lunch anyone?',
}

const deps = (store = memoryStore()): ResponseTimesDeps => ({ store, name: async (_k, id) => NAMES[id] })

/** Runs at chosen times (hours before NOW) with the response times they recorded. */
async function seed() {
  const clock = new ManualClock(NOW)
  const store = memoryStore({ clock })
  const run = (hoursAgo: number, employeeId: string, source: string, response: Record<string, unknown> | null) => {
    clock.set(NOW - hoursAgo * HOUR)
    return store.records.create('run', {
      state: 'completed',
      steps: 1,
      employeeId,
      sessionId: 'ses_a',
      cause: { type: 'event', eventId: 'evt_x', source },
      ...(response
        ? { response: { askedAt: new Date(NOW - hoursAgo * HOUR).toISOString(), personId: 'con_ana', ...response } }
        : {}),
    })
  }
  const lunch = { channel: 'C0TEST01', channelName: '#lunch' }
  // Billing in #lunch: replies after 10, 20, 30 and 600 seconds; one never replied.
  for (const s of [10, 20, 30, 600])
    await run(1, 'emp_billing', 'slack', { ...lunch, firstReplyS: s, doneS: s + 60, outcome: 'replied' })
  await run(2, 'emp_billing', 'slack', { ...lunch, doneS: 120, outcome: 'unanswered' })
  // Infra in harness chat, without a channel name, and in GitLab (no channel).
  await run(3, 'emp_infra', 'chat', { channel: 'chn_1', firstReplyS: 5, doneS: 5, outcome: 'replied' })
  await run(3, 'emp_infra', 'gitlab', { firstReplyS: 3600, doneS: 4000, outcome: 'replied' })
  // Left out of the stats: declined, handed off, still working (no outcome), no response at all, out of range.
  await run(4, 'emp_billing', 'slack', { ...lunch, doneS: 2, outcome: 'declined' })
  await run(4, 'emp_billing', 'slack', { ...lunch, doneS: 2, outcome: 'handed_off' })
  await run(4, 'emp_billing', 'slack', { ...lunch })
  await run(4, 'emp_billing', 'slack', null)
  await run(30, 'emp_billing', 'slack', { ...lunch, firstReplyS: 9999, doneS: 9999, outcome: 'replied' })
  return store
}

describe('response times', () => {
  it('computes medians and p90s per employee and channel from the runs, and lists the slowest and unanswered', async () => {
    const r = await responseTimes(deps(await seed()), '24h', NOW)
    expect(r.totals).toMatchObject({ asked: 7, replied: 6, unanswered: 1, declined: 1, handedOff: 1 })
    // First replies 5, 10, 20, 30, 600, 3600: the median is the 3rd, the p90 the 6th.
    expect(r.totals.firstReply).toEqual({ median: 20, p90: 3600 })
    const billing = r.employees.find((e) => e.employeeId === 'emp_billing')!
    expect(billing).toMatchObject({ name: 'Billing', asked: 5, replied: 4, unanswered: 1, firstReply: { median: 20, p90: 600 } })
    // Done: 70, 80, 90, 120, 660.
    expect(billing.done).toEqual({ median: 90, p90: 660 })
    expect(r.employees[0]!.employeeId).toBe('emp_billing')
    expect(r.channels.map((c) => [c.key, c.label, c.asked])).toEqual([
      ['slack:C0TEST01', '#lunch', 5],
      ['chat:chn_1', 'chn_1', 1],
      ['gitlab', 'gitlab', 1],
    ])
    expect(r.slowest.map((x) => x.firstReplyS)).toEqual([3600, 600, 30, 20, 10, 5])
    expect(r.slowest[1]).toMatchObject({
      sessionId: 'ses_a',
      sessionTitle: 'lunch anyone?',
      employeeName: 'Billing',
      personName: 'Ana',
      channelName: '#lunch',
      source: 'slack',
      outcome: 'replied',
    })
    expect(r.unanswered).toEqual([expect.objectContaining({ outcome: 'unanswered', firstReplyS: null, doneS: 120 })])
  })

  it('is empty, not an error, with nothing in the period, and keeps ids it cannot name', async () => {
    const empty = await responseTimes(deps(), '7d', NOW)
    expect(empty.totals).toMatchObject({ asked: 0, firstReply: { median: null, p90: null }, done: { median: null, p90: null } })
    expect([empty.employees, empty.channels, empty.slowest, empty.unanswered]).toEqual([[], [], [], []])
    const r = await responseTimes(
      {
        store: await seed(),
        name: async () => {
          throw new Error('directory down')
        },
      },
      '24h',
      NOW,
    )
    expect(r.slowest[0]).toMatchObject({ employeeName: 'emp_infra', personName: 'con_ana', sessionTitle: 'ses_a' })
  })

  it('takes nearest-rank percentiles of counted values', () => {
    expect(percentile([], 0.5)).toBeNull()
    expect(percentile([[7, 1]], 0.9)).toBe(7)
    expect(
      percentile(
        [
          [1, 9],
          [100, 1],
        ],
        0.9,
      ),
    ).toBe(1)
    expect(
      percentile(
        [
          [1, 8],
          [100, 2],
        ],
        0.9,
      ),
    ).toBe(100)
    expect(
      percentile(
        [
          [1, 1],
          [2, 1],
          [3, 1],
          [4, 1],
        ],
        0.5,
      ),
    ).toBe(2)
  })
})

describe('GET /api/usage/response-times', () => {
  let t: TestApp | undefined
  afterEach(async () => {
    await t?.close()
    t = undefined
  })

  it('is for admins, takes a range and answers from the runs', async () => {
    t = await testApp({ workers: false })
    const s = t.a.services
    const ana = (await s.directory.contacts.create({ name: 'Ana', kind: 'person', status: 'active' })).id
    const employee = (await s.directory.employees.byHandle('meatless'))!
    const session = await s.sessions.create({ employeeId: employee.id, title: 'lunch anyone?' })
    const run = await s.sessions.createRun({ sessionId: session.id, cause: { type: 'event', source: 'chat' }, requesterId: ana })
    await s.sessions.updateRun(run.id, {
      response: {
        askedAt: s.clock.iso(),
        personId: ana,
        firstReplyAt: s.clock.iso(),
        firstReplyS: 12,
        doneS: 40,
        outcome: 'replied',
      },
    })

    expect((await t.req('GET', '/api/usage/response-times', undefined, { 'x-mp-contact': ana })).status).toBe(403)
    expect((await t.req('GET', '/api/usage/response-times?range=1y')).status).toBe(422)
    const res = await t.req<ResponseTimes>('GET', '/api/usage/response-times?range=24h')
    expect(res.status).toBe(200)
    expect(res.body.totals).toMatchObject({ asked: 1, replied: 1, firstReply: { median: 12, p90: 12 } })
    expect(res.body.employees).toEqual([expect.objectContaining({ employeeId: employee.id, name: employee.data.name })])
    expect(res.body.slowest).toEqual([
      expect.objectContaining({ sessionId: session.id, sessionTitle: 'lunch anyone?', personName: 'Ana', firstReplyS: 12 }),
    ])
    expect((await t.req<ResponseTimes>('GET', '/api/usage/response-times')).body.range).toBe('7d')
  })
})
