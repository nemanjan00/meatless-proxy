import type { EventSummary } from '@mp/api'
import { ManualClock } from '@mp/core'
import { type Condition, memoryStore, type Store } from '@mp/store'
import { createTestSchema, postgresStore, type TestSchema } from '@mp/store-postgres'
import pg from 'pg'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { eventGroups, eventSummary, filterConditions, noiseConditions, outcomeConditions } from '../src/http/event-explore.ts'
import { testApp, type TestApp } from './helpers.ts'

const HOUR = 3_600_000
const NOW = Date.UTC(2026, 4, 20, 12, 30)
const ago = (hours: number) => new Date(NOW - hours * HOUR).toISOString()

/** Routing facts as the router stores them on an event (src/workers.ts `toStoredRouting`). */
const routing = (
  deliveries: { reason: string; sessionId: string; triggerId?: string; subscriptionId?: string; runId?: string }[],
) => ({
  at: ago(0),
  deliveries: deliveries.map(({ runId, ...d }) => ({
    expectedToAct: true,
    trusted: false,
    fork: false,
    outcome: { type: runId ? 'started' : 'inbox', sessionId: d.sessionId, ...(runId ? { runId } : {}) },
    ...d,
  })),
  triggerIds: [...new Set(deliveries.flatMap((d) => (d.triggerId ? [d.triggerId] : [])))],
  subscriptionIds: [...new Set(deliveries.flatMap((d) => (d.subscriptionId ? [d.subscriptionId] : [])))],
})

const T1 = { system: 'slack', id: 'C0TEST0001/1700000000.000100' }
const T2 = { system: 'slack', id: 'C0TEST0001/1700000000.000200' }
const T3 = { system: 'slack', id: 'C0TEST0002/1700000000.000300' }
const MR = { system: 'gitlab', id: 'acme/app!7' }
const key = (s: { system: string; id: string }) => `${s.system}:${s.id}`

/** Nine events in the last week (a Slack thread of three, one of two, a merge request, chat, Linear) and one older. */
async function seed(store: Store, clock: ManualClock) {
  const event = (hoursAgo: number, source: string, type: string, extra: Record<string, unknown> = {}) => {
    clock.set(NOW - hoursAgo * HOUR)
    const subject = extra.subject as { system: string; id: string } | undefined
    return store.records.create('event', {
      source,
      type,
      receivedAt: ago(hoursAgo),
      routed: true,
      ...(subject ? { subjectKey: key(subject) } : {}),
      ...extra,
    })
  }
  const e = {
    fired: await event(1, 'mcp:slack', 'message.posted', {
      subject: T1,
      payload: { text: 'lunch anyone?', user: 'U0TEST0001' },
      routing: routing([{ reason: 'trigger', sessionId: 'ses_intake', triggerId: 'trg_food', runId: 'run_1' }]),
    }),
    followed: await event(2, 'mcp:slack', 'message.posted', {
      subject: T1,
      routing: routing([{ reason: 'subscription', sessionId: 'ses_intake', subscriptionId: 'sub_1' }]),
    }),
    reaction: await event(2.5, 'mcp:slack', 'reaction.added', {
      subject: T1,
      routing: routing([{ reason: 'subscription', sessionId: 'ses_intake', subscriptionId: 'sub_1' }]),
    }),
    nobody: await event(3, 'mcp:slack', 'message.posted', { subject: T2, routing: routing([]) }),
    unmatched: await event(4, 'mcp:slack', 'message.posted', {
      subject: T2,
      payload: { text: 'is staging down?' },
      routing: routing([{ reason: 'fallback', sessionId: 'ses_router' }]),
    }),
    mr: await event(5, 'mcp:gitlab', 'merge_request.updated', {
      subject: MR,
      routing: routing([{ reason: 'subscription', sessionId: 'ses_disk', subscriptionId: 'sub_2' }]),
    }),
    pending: await event(0.5, 'chat', 'message.posted', { routed: false }),
    linear: await event(30, 'mcp:linear', 'task.assigned', {
      routing: routing([{ reason: 'trigger', sessionId: 'ses_disk', triggerId: 'trg_disk' }]),
    }),
    // Routed before routing facts were stored.
    legacy: await event(6, 'chat', 'message.posted'),
    old: await event(24 * 40, 'mcp:slack', 'message.posted', {
      subject: T3,
      routing: routing([{ reason: 'trigger', sessionId: 'ses_intake', triggerId: 'trg_food' }]),
    }),
  }
  const session = (id: string, employeeId: string, title: string) =>
    store.records.create('session', { employeeId, title }, { id })
  await session('ses_intake', 'emp_billing', 'Billing intake')
  await session('ses_disk', 'emp_infra', 'Disk alerts')
  await session('ses_router', 'emp_billing', 'Router')
  clock.set(NOW)
  return e
}

const pgUrl = process.env.DATABASE_URL
const pgSchemas: TestSchema[] = []
let pool: pg.Pool | null = null

const stores: [string, (clock: ManualClock) => Promise<Store>][] = [['memory', async (clock) => memoryStore({ clock })]]
if (pgUrl)
  stores.push([
    'postgres',
    async (clock) => {
      pool ??= new pg.Pool({ connectionString: pgUrl, max: 4 })
      const schema = await createTestSchema(pool, 'mp_test_events')
      pgSchemas.push(schema)
      return postgresStore({ pool, schema: schema.schema, clock })
    },
  ])

afterAll(async () => {
  for (const s of pgSchemas) await s.drop()
  await pool?.end()
})

describe.each(stores)('event explore (%s store)', (_name, make) => {
  const setup = async () => {
    const clock = new ManualClock(NOW)
    const store = await make(clock)
    const e = await seed(store, clock)
    const ids = async (where: Condition[]) =>
      (await store.records.query('event', { where, orderBy: { field: 'receivedAt', dir: 'desc' }, limit: 50 })).items.map(
        (x) => x.id,
      )
    return { store, e, ids }
  }

  it('filters by outcome, trigger or not, and hides noise', async () => {
    const { store, e, ids } = await setup()
    expect(await ids(outcomeConditions('trigger'))).toEqual([e.fired.id, e.linear.id, e.old.id])
    expect(await ids(outcomeConditions('session'))).toEqual([e.followed.id, e.reaction.id, e.mr.id])
    expect(await ids(outcomeConditions('matched'))).toHaveLength(6)
    expect(await ids(outcomeConditions('unmatched'))).toEqual([e.unmatched.id])
    expect(await ids(outcomeConditions('nowhere'))).toEqual([e.nobody.id])
    expect(await ids(outcomeConditions('false'))).toEqual([e.pending.id])
    expect(() => outcomeConditions('maybe')).toThrow(/routed must be/)

    // Noise: reactions and what went to nobody; asking for "nobody" keeps those (and still drops reactions).
    const quiet = await ids(noiseConditions(undefined))
    expect(quiet).not.toContain(e.reaction.id)
    expect(quiet).not.toContain(e.nobody.id)
    expect(quiet).toContain(e.pending.id)
    expect(quiet).toContain(e.legacy.id)
    expect(quiet).toHaveLength(8)
    expect(await ids([...outcomeConditions('nowhere'), ...noiseConditions('nowhere')])).toEqual([e.nobody.id])
    expect(await ids([...outcomeConditions('session'), ...noiseConditions('session')])).toEqual([e.followed.id, e.mr.id])

    // An employee's events are those their sessions got first; a subject by key or by id.
    expect(await ids(await filterConditions(store.records, { employeeId: 'emp_infra' }))).toEqual([e.mr.id, e.linear.id])
    expect(await ids(await filterConditions(store.records, { employeeId: 'emp_nobody' }))).toEqual([])
    expect(await ids(await filterConditions(store.records, { subject: key(T2) }))).toEqual([e.nobody.id, e.unmatched.id])
    expect(await ids(await filterConditions(store.records, { subject: MR.id }))).toEqual([e.mr.id])
    expect(await ids(await filterConditions(store.records, { subject: 'none' }))).toEqual([
      e.pending.id,
      e.legacy.id,
      e.linear.id,
    ])
    expect(await ids(await filterConditions(store.records, { source: 'mcp:slack', since: ago(2.2), until: ago(0.9) }))).toEqual([
      e.fired.id,
      e.followed.id,
    ])
  })

  it('counts a range per outcome, noise, source, type and bucket', async () => {
    const { store } = await setup()
    const s: EventSummary = await eventSummary(store.records, { range: '7d', where: [], choices: [] }, NOW)
    expect(s).toMatchObject({ range: '7d', interval: 'hour', until: new Date(NOW).toISOString() })
    expect(s.buckets).toHaveLength(168)
    expect(s.totals).toEqual({ events: 9, trigger: 2, session: 3, unmatched: 1, nowhere: 2, pending: 1 })
    // The reaction (to a session) and the message to nobody; the legacy event isn't noise.
    expect(s.noise).toEqual({ events: 2, trigger: 0, session: 1, unmatched: 0, nowhere: 1, pending: 0 })
    expect(s.sources).toEqual([
      { source: 'mcp:slack', count: 5 },
      { source: 'chat', count: 2 },
      { source: 'mcp:gitlab', count: 1 },
      { source: 'mcp:linear', count: 1 },
    ])
    expect(s.types[0]).toEqual({ source: 'mcp:slack', type: 'message.posted', count: 4 })
    expect(s.series.map((x) => x.source).sort()).toEqual(['chat', 'mcp:gitlab', 'mcp:linear', 'mcp:slack'])
    expect(s.series.reduce((n, x) => n + x.counts.reduce((a, b) => a + b, 0), 0)).toBe(9)
    const slack = s.series.find((x) => x.source === 'mcp:slack')!
    expect(slack.counts.at(-2)).toBe(1) // an hour ago: the bucket before the current one

    // Filters narrow the counts, but the source and type choices stay every source's.
    const where = await filterConditions(store.records, { source: 'mcp:slack' })
    const slackOnly = await eventSummary(store.records, { range: '7d', where, choices: [] }, NOW)
    expect(slackOnly.totals.events).toBe(5)
    expect(slackOnly.sources).toHaveLength(4)
    const infra = await eventSummary(
      store.records,
      { range: '7d', where: await filterConditions(store.records, { employeeId: 'emp_infra' }), choices: [] },
      NOW,
    )
    expect(infra.totals).toMatchObject({ events: 2, trigger: 1, session: 1 })
    expect((await eventSummary(store.records, { range: '7d', where: [], choices: [], text: 'LUNCH' }, NOW)).totals).toMatchObject(
      {
        events: 1,
        trigger: 1,
      },
    )
    const day = await eventSummary(store.records, { range: '24h', where: [], choices: [] }, NOW)
    expect(day.totals.events).toBe(8)
    expect(day.buckets).toHaveLength(24)
    const month = await eventSummary(store.records, { range: '30d', where: [], choices: [] }, NOW)
    expect(month).toMatchObject({ interval: 'day' })
    expect(month.totals.events).toBe(9)
  })

  it('folds more than five sources into "other"', async () => {
    const { store } = await setup()
    for (const src of ['webhook', 'timer', 'mcp:telegram'])
      await store.records.create('event', { source: src, type: 'x', receivedAt: ago(1), routed: false })
    const s = await eventSummary(store.records, { range: '7d', where: [], choices: [] }, NOW)
    expect(s.series).toHaveLength(5)
    expect(s.series.map((x) => x.source)).toContain('other')
    expect(s.series.find((x) => x.source === 'other')!.counts.reduce((a, b) => a + b, 0)).toBe(3)
  })

  it('groups events by subject, newest activity first, a page at a time', async () => {
    const { store, e } = await setup()
    const all = await eventGroups(store.records, { where: [], limit: 2, offset: 0 })
    // Events without a subject (the chat ones, the Linear task) are one group of their own.
    expect(all.total).toBe(5)
    expect(all.events).toBe(10)
    expect(all.items.map((g) => [g.subjectKey, g.count])).toEqual([
      [null, 3],
      [key(T1), 3],
    ])
    const t1 = all.items[1]!
    expect(t1.latest?.id).toBe(e.fired.id)
    expect(t1.latestAt).toBe(ago(1))
    expect(t1.outcomes).toEqual({ trigger: 1, session: 2, unmatched: 0, nowhere: 0, pending: 0 })
    expect(t1.types).toEqual([
      { type: 'message.posted', count: 2 },
      { type: 'reaction.added', count: 1 },
    ])
    expect(all.items[0]!.latest?.id).toBe(e.pending.id)

    const next = await eventGroups(store.records, { where: [], limit: 10, offset: 2 })
    expect(next.items.map((g) => g.subjectKey)).toEqual([key(T2), key(MR), key(T3)])
    // Busiest first: ties by newest activity.
    const busy = await eventGroups(store.records, { where: [], sort: 'count', limit: 3, offset: 0 })
    expect(busy.items.map((g) => [g.subjectKey, g.count])).toEqual([
      [null, 3],
      [key(T1), 3],
      [key(T2), 2],
    ])

    // The list's filters apply: noise, an outcome, a search, a range.
    const quiet = await eventGroups(store.records, { where: noiseConditions(undefined), limit: 10, offset: 0 })
    expect(quiet.items.find((g) => g.subjectKey === key(T1))!.count).toBe(2)
    expect(quiet.items.find((g) => g.subjectKey === key(T2))!.count).toBe(1)
    const fired = await eventGroups(store.records, { where: outcomeConditions('trigger'), limit: 10, offset: 0 })
    expect(fired.items.map((g) => g.subjectKey)).toEqual([key(T1), null, key(T3)])
    expect(fired.items[1]!.latest?.id).toBe(e.linear.id)
    const lunch = await eventGroups(store.records, { where: [], text: 'lunch', limit: 10, offset: 0 })
    expect(lunch.items.map((g) => [g.subjectKey, g.count])).toEqual([[key(T1), 1]])
    expect((await eventGroups(store.records, { where: [], text: 'nothing like it', limit: 10, offset: 0 })).total).toBe(0)
    expect((await eventGroups(store.records, { where: [], limit: 10, offset: 50 })).items).toEqual([])
  })
})

describe('Events page API', () => {
  let t: TestApp
  afterEach(async () => {
    await t?.close()
  })

  it('serves the summary, groups and enriched, filtered events, with their routing named', async () => {
    t = await testApp({ workers: false })
    const s = t.a.services
    const at = (hoursAgo: number) => new Date(s.clock.now() - hoursAgo * HOUR).toISOString()
    const employee = (await s.directory.employees.list()).items[0]!
    const session = await s.sessions.create({ employeeId: employee.id, title: 'Lunch thread' })
    const ana = await s.directory.contacts.create({ name: 'Ana Example', kind: 'person', access: 'member' })
    const bo = await s.directory.contacts.create({ name: 'Bo Example', kind: 'person', access: 'member' })
    const trigger = await s.events.triggers.create({
      name: 'Lunch requests',
      employeeId: employee.id,
      match: { source: 'mcp:slack', type: 'message.posted' },
      target: { type: 'session', sessionId: session.id },
    } as never)
    const ev = (hoursAgo: number, type: string, extra: Record<string, unknown> = {}) =>
      s.records.create('event', {
        source: 'mcp:slack',
        type,
        receivedAt: at(hoursAgo),
        routed: true,
        subject: T1,
        subjectKey: key(T1),
        ...extra,
      })
    const fired = await ev(1, 'message.posted', {
      actorContactId: ana.id,
      payload: { text: 'lunch anyone?' },
      routing: {
        at: at(1),
        deliveries: [
          {
            sessionId: session.id,
            reason: 'trigger',
            triggerId: trigger.id,
            expectedToAct: true,
            trusted: false,
            fork: false,
            outcome: { type: 'started', sessionId: session.id, runId: 'run_x' },
          },
        ],
        triggerIds: [trigger.id],
        subscriptionIds: [],
      },
    })
    await ev(2, 'reaction.added', { payload: { user: 'U0TEST0001', reaction: 'eyes' }, routing: routing([]) })
    await ev(3, 'message.posted', { payload: { bot_id: 'B0TEST0001', text: 'deployed' }, routing: routing([]) })
    // A DM of Ana's (an integration DM: `private`), which Bo never sees, counted or listed.
    await ev(1.5, 'message.direct', {
      subject: T2,
      subjectKey: key(T2),
      private: { contacts: [ana.id] },
      payload: { text: 'my salary question' },
      routing: routing([]),
    })

    const list = await t.req('GET', '/api/events?routed=trigger')
    expect(list.status).toBe(200)
    expect(list.body.items.map((e: any) => e.id)).toEqual([fired.id])
    const item = list.body.items[0]
    expect(item.data.who).toEqual({ type: 'person', id: ana.id, name: 'Ana Example' })
    expect(item.data.handledBy).toEqual([
      {
        sessionId: session.id,
        title: 'Lunch thread',
        employee: { id: employee.id, name: employee.data.name },
        rule: 'trigger',
        triggerId: trigger.id,
        runId: 'run_x',
      },
    ])
    const all = (await t.req('GET', '/api/events')).body.items
    expect(all.find((e: any) => e.data.type === 'reaction.added').data.who).toEqual({ type: 'unknown', name: 'U0TEST0001' })
    expect(all.find((e: any) => e.data.payload?.bot_id).data.who).toEqual({ type: 'bot', name: 'B0TEST0001' })
    // Noise hidden: the reaction and the messages to nobody (the bot's, the DM) are left out.
    expect((await t.req('GET', '/api/events?noise=hide')).body.items.map((e: any) => e.id)).toEqual([fired.id])
    expect((await t.req('GET', '/api/events?noise=hide&routed=nowhere')).body.total).toBe(2)
    expect((await t.req('GET', `/api/events?employeeId=${employee.id}`)).body.total).toBe(1)
    expect((await t.req('GET', '/api/events?noise=all')).status).toBe(400)
    expect((await t.req('GET', '/api/events?routed=session')).body.total).toBe(0)

    const summary = await t.req('GET', '/api/events/summary?range=24h')
    expect(summary.status).toBe(200)
    expect(summary.body.totals).toMatchObject({ events: 4, trigger: 1, nowhere: 3 })
    expect(summary.body.noise).toMatchObject({ events: 3 })
    expect(summary.body.series.map((x: any) => x.source)).toEqual(['mcp:slack'])
    expect((await t.req('GET', '/api/events/summary?range=1y')).status).toBe(422)
    expect((await t.req('GET', '/api/events/summary?q=lunch')).body.totals.events).toBe(1)

    const groups = await t.req('GET', '/api/events/groups?limit=1')
    expect(groups.status).toBe(200)
    expect(groups.body).toMatchObject({ total: 2, events: 4 })
    expect(groups.body.items[0]).toMatchObject({ subjectKey: key(T1), count: 3, subject: { system: 'slack', ref: T1.id } })
    expect(groups.body.items[0].latest.id).toBe(fired.id)
    expect(groups.body.items[0].latest.data.who.name).toBe('Ana Example')
    expect((await t.req('GET', '/api/events/groups?noise=hide')).body).toMatchObject({ total: 1, events: 1 })
    expect((await t.req('GET', '/api/events/groups?routed=maybe')).status).toBe(400)
    expect((await t.req('GET', '/api/events/groups?sort=random')).status).toBe(400)
    expect((await t.req('GET', '/api/events/groups?sort=count')).body.items[0].count).toBe(3)

    // Bo (a member) doesn't see Ana's DM in the counts, the groups or the list.
    const h = await t.as(bo.id)
    expect((await t.req('GET', '/api/events/summary?range=24h', undefined, h)).body.totals.events).toBe(3)
    expect((await t.req('GET', '/api/events/groups', undefined, h)).body).toMatchObject({ total: 1, events: 3 })
    expect((await t.req('GET', '/api/events', undefined, h)).body.total).toBe(3)

    const detail = await t.req('GET', `/api/events/${fired.id}`)
    expect(detail.status).toBe(200)
    expect(detail.body.names.triggers[trigger.id]).toEqual({
      name: 'Lunch requests',
      source: 'mcp:slack',
      type: 'message.posted',
    })
    expect(detail.body.names.sessions[session.id]).toMatchObject({ title: 'Lunch thread' })
    expect(detail.body.deliveries[0].data).toMatchObject({ reason: 'trigger', outcome: 'started', runId: 'run_x' })
    expect(detail.body.event.data.who.name).toBe('Ana Example')
  })
})
