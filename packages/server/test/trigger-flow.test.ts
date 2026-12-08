import type { TriggerFlow } from '@mp/api'
import { ManualClock } from '@mp/core'
import { memoryStore, type Store } from '@mp/store'
import { createTestSchema, postgresStore, type TestSchema } from '@mp/store-postgres'
import pg from 'pg'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { rangeBuckets, subscriptionSummary, triggerFlow, type FlowTrigger } from '../src/http/trigger-flow.ts'
import { testApp, type TestApp } from './helpers.ts'

const HOUR = 3_600_000
const NOW = Date.UTC(2026, 4, 20, 12, 30)
const ago = (hours: number) => new Date(NOW - hours * HOUR).toISOString()

/** Routing facts as the router stores them on an event (src/workers.ts `toStoredRouting`). */
const routing = (deliveries: { reason: string; triggerId?: string; subscriptionId?: string }[]) => ({
  at: ago(0),
  deliveries: deliveries.map((d) => ({ sessionId: 'ses_x', expectedToAct: true, trusted: false, fork: false, ...d })),
  triggerIds: [...new Set(deliveries.flatMap((d) => (d.triggerId ? [d.triggerId] : [])))],
  subscriptionIds: [...new Set(deliveries.flatMap((d) => (d.subscriptionId ? [d.subscriptionId] : [])))],
})

const TRIGGERS: FlowTrigger[] = [
  { id: 'trg_issues', employeeId: 'emp_billing', enabled: true, contextId: 'ses_intake' },
  { id: 'trg_deploys', employeeId: 'emp_infra', enabled: true, contextId: 'ses_deploys' },
  { id: 'trg_off', employeeId: 'emp_billing', enabled: false, contextId: 'ses_intake' },
]

async function seed(store: Store, clock: ManualClock) {
  const event = (hoursAgo: number, source: string, type: string, extra: Record<string, unknown> = {}) => {
    clock.set(NOW - hoursAgo * HOUR)
    return store.records.create('event', { source, type, receivedAt: ago(hoursAgo), routed: true, ...extra })
  }
  // Slack: two fired the issues trigger (one also went to a subscription), one to a subscription only, one
  // unmatched (fallback), one delivered to nobody, one not routed yet.
  await event(1, 'mcp:slack', 'message.posted', { routing: routing([{ reason: 'trigger', triggerId: 'trg_issues' }]) })
  await event(2, 'mcp:slack', 'message.posted', {
    routing: routing([
      { reason: 'trigger', triggerId: 'trg_issues' },
      { reason: 'subscription', subscriptionId: 'sub_1' },
    ]),
  })
  await event(3, 'mcp:slack', 'message.posted', { routing: routing([{ reason: 'subscription', subscriptionId: 'sub_1' }]) })
  await event(4, 'mcp:slack', 'message.posted', { routing: routing([{ reason: 'fallback' }]) })
  await event(5, 'mcp:slack', 'reaction.added', { routing: routing([]) })
  await event(0.5, 'mcp:slack', 'message.posted', { routed: false })
  // GitLab: fired the deploy trigger two days ago; a Linear event fired both triggers.
  await event(48, 'mcp:gitlab', 'pipeline.failed', { routing: routing([{ reason: 'trigger', triggerId: 'trg_deploys' }]) })
  await event(30, 'mcp:linear', 'task.assigned', {
    routing: routing([
      { reason: 'trigger', triggerId: 'trg_issues' },
      { reason: 'trigger', triggerId: 'trg_deploys' },
    ]),
  })
  // Routed before routing facts were stored; and outside every range.
  await event(6, 'chat', 'message.posted')
  await event(24 * 40, 'mcp:slack', 'message.posted', { routing: routing([{ reason: 'trigger', triggerId: 'trg_issues' }]) })
  // A DM of someone else's (hidden from the viewer by scope).
  await event(1, 'chat', 'message.posted', { payload: { channelId: 'chn_dm' }, routing: routing([{ reason: 'fallback' }]) })

  const session = (id: string, employeeId: string, title: string) =>
    store.records.create('session', { employeeId, title }, { id })
  await session('ses_intake', 'emp_billing', 'Billing intake')
  await session('ses_deploys', 'emp_infra', 'Deploy requests')
  await session('ses_lunch', 'emp_billing', 'Lunch anyone?')
  await session('ses_inc', 'emp_infra', 'Staging disk full')
  const sub = (hoursAgo: number, sessionId: string, system: string, id: string, active = true) => {
    clock.set(NOW - hoursAgo * HOUR)
    return store.records.create('subscription', {
      sessionId,
      subject: { system, id },
      subjectKey: `${system}:${id}`,
      primary: true,
      active,
    })
  }
  await sub(10, 'ses_lunch', 'slack', 'C0TEST0001/1700000000.000100')
  await sub(9, 'ses_lunch', 'slack', 'C0TEST0001/1700000000.000200', false)
  await sub(5, 'ses_inc', 'slack', 'C0TEST0002/1700000000.000300')
  await sub(4, 'ses_inc', 'linear', 'INC-42')
  await sub(1, 'ses_intake', 'gitlab', 'acme/app!7')
  clock.set(NOW)
}

const deps = (store: Store) => ({
  records: store.records,
  triggers: TRIGGERS,
  context: async (id: string) => {
    const s = await store.records.get<{ title: string; employeeId: string }>('session', id)
    return s ? { title: s.data.title, employee: { id: s.data.employeeId, name: s.data.employeeId } } : null
  },
})

const pgUrl = process.env.DATABASE_URL
const pgSchemas: TestSchema[] = []
let pool: pg.Pool | null = null

const stores: [string, (clock: ManualClock) => Promise<Store>][] = [['memory', async (clock) => memoryStore({ clock })]]
if (pgUrl)
  stores.push([
    'postgres',
    async (clock) => {
      pool ??= new pg.Pool({ connectionString: pgUrl, max: 4 })
      const schema = await createTestSchema(pool, 'mp_test_flow')
      pgSchemas.push(schema)
      return postgresStore({ pool, schema: schema.schema, clock })
    },
  ])

afterAll(async () => {
  for (const s of pgSchemas) await s.drop()
  await pool?.end()
})

describe.each(stores)('trigger flow (%s store)', (_name, make) => {
  const setup = async () => {
    const clock = new ManualClock(NOW)
    const store = await make(clock)
    await seed(store, clock)
    return store
  }

  it('counts events per source and outcome, per trigger and per context, with series', async () => {
    const store = await setup()
    const scope = [{ field: 'payload.channelId', op: 'nin' as const, value: ['chn_dm'] }]
    const f: TriggerFlow = await triggerFlow(deps(store), { range: '7d', scope }, NOW)
    expect(f).toMatchObject({ range: '7d', interval: 'hour', until: new Date(NOW).toISOString() })
    expect(f.buckets).toHaveLength(168)
    expect(f.since).toBe(f.buckets[0])
    expect(f.totals).toEqual({
      events: 9,
      matched: 5,
      unmatched: 1,
      nowhere: 2,
      pending: 1,
      last24h: 7,
      last7d: 9,
      triggerFires: 5,
    })
    const slack = f.sources.find((s) => s.source === 'mcp:slack' && s.type === 'message.posted')!
    expect(slack).toMatchObject({ events: 5, matched: 3, unmatched: 1, nowhere: 0, pending: 1, triggered: 2, lastAt: ago(0.5) })
    expect(f.sources[0]).toBe(slack)
    expect(f.sources.find((s) => s.type === 'reaction.added')).toMatchObject({ events: 1, nowhere: 1 })

    const issues = f.triggers.find((t) => t.triggerId === 'trg_issues')!
    expect(issues).toMatchObject({ fires: 3, lastAt: ago(1) })
    expect(issues.series.reduce((a, b) => a + b, 0)).toBe(3)
    expect(issues.series.at(-2)).toBe(1) // an hour ago: the bucket before the current one
    expect(f.triggers.find((t) => t.triggerId === 'trg_deploys')).toMatchObject({ fires: 2 })
    expect(f.triggers.find((t) => t.triggerId === 'trg_off')).toMatchObject({ fires: 0, lastAt: null })

    expect(f.edges).toEqual(
      expect.arrayContaining([
        { source: 'mcp:slack', type: 'message.posted', triggerId: 'trg_issues', count: 2 },
        { source: 'mcp:linear', type: 'task.assigned', triggerId: 'trg_issues', count: 1 },
        { source: 'mcp:linear', type: 'task.assigned', triggerId: 'trg_deploys', count: 1 },
        { source: 'mcp:gitlab', type: 'pipeline.failed', triggerId: 'trg_deploys', count: 1 },
      ]),
    )
    expect(f.edges).toHaveLength(4)
    expect(f.contexts.map((c) => [c.sessionId, c.title, c.fires, c.triggerIds.length])).toEqual([
      ['ses_intake', 'Billing intake', 3, 2],
      ['ses_deploys', 'Deploy requests', 2, 1],
    ])
    expect(f.series.events.reduce((a, b) => a + b, 0)).toBe(9)
    expect(f.series.unmatched.reduce((a, b) => a + b, 0)).toBe(1)
    expect(f.triggerCount).toEqual({ total: 3, enabled: 2 })
    expect(f.subscriptionCount).toEqual({ total: 5, active: 4 })
  })

  it('narrows to a range, a source and type, and an employee', async () => {
    const store = await setup()
    const day = await triggerFlow(deps(store), { range: '24h' }, NOW)
    expect(day.buckets).toHaveLength(24)
    // The hidden DM counts without a scope; the 30-hour-old Linear event and the 2-day-old GitLab one don't.
    expect(day.totals.events).toBe(8)
    expect(day.sources.some((s) => s.source === 'mcp:gitlab')).toBe(false)

    const month = await triggerFlow(deps(store), { range: '30d' }, NOW)
    expect(month).toMatchObject({ interval: 'day' })
    expect(month.buckets).toHaveLength(30)
    expect(month.totals.events).toBe(10)

    const linear = await triggerFlow(deps(store), { range: '7d', source: 'mcp:linear', type: 'task.assigned' }, NOW)
    expect(linear.totals).toMatchObject({ events: 1, matched: 1, last24h: 0, last7d: 1, triggerFires: 2 })
    expect(linear.sources).toHaveLength(1)

    const infra = await triggerFlow(deps(store), { range: '7d', employeeId: 'emp_infra' }, NOW)
    expect(infra.triggers.map((t) => t.triggerId)).toEqual(['trg_deploys'])
    expect(infra.edges.every((e) => e.triggerId === 'trg_deploys')).toBe(true)
    expect(infra.contexts.map((c) => c.sessionId)).toEqual(['ses_deploys'])
    expect(infra.triggerCount).toEqual({ total: 1, enabled: 1 })
  })

  it('summarises subscriptions per system and pages the sessions, latest first', async () => {
    const store = await setup()
    const all = await subscriptionSummary(store.records, { limit: 2, offset: 0 })
    expect(all.total).toBe(5)
    expect(all.systems).toEqual([
      { system: 'slack', active: 2, ended: 1 },
      { system: 'gitlab', active: 1, ended: 0 },
      { system: 'linear', active: 1, ended: 0 },
    ])
    expect(all.sessions.total).toBe(3)
    expect(all.sessions.items).toEqual([
      { sessionId: 'ses_intake', title: 'Billing intake', count: 1, active: 1, latestAt: ago(1) },
      { sessionId: 'ses_inc', title: 'Staging disk full', count: 2, active: 2, latestAt: ago(4) },
    ])
    const next = await subscriptionSummary(store.records, { limit: 2, offset: 2 })
    expect(next.sessions.items.map((g) => [g.sessionId, g.count, g.active])).toEqual([['ses_lunch', 2, 1]])

    const slackEnded = await subscriptionSummary(store.records, { system: 'slack', active: false, limit: 10, offset: 0 })
    expect(slackEnded.total).toBe(1)
    expect(slackEnded.sessions.items.map((g) => g.sessionId)).toEqual(['ses_lunch'])
    // Systems still list every system (they are the filter's choices).
    expect(slackEnded.systems).toHaveLength(3)

    // `q` matches a subject or a session title; an employee narrows to its sessions; hidden sessions never show.
    expect((await subscriptionSummary(store.records, { q: 'inc-42', limit: 10, offset: 0 })).sessions.items[0]!.sessionId).toBe(
      'ses_inc',
    )
    expect(
      (await subscriptionSummary(store.records, { q: 'LUNCH', limit: 10, offset: 0 })).sessions.items.map((g) => g.sessionId),
    ).toEqual(['ses_lunch'])
    expect((await subscriptionSummary(store.records, { q: 'nothing like it', limit: 10, offset: 0 })).total).toBe(0)
    const infra = await subscriptionSummary(store.records, { employeeId: 'emp_infra', limit: 10, offset: 0 })
    expect(infra.sessions.items.map((g) => g.sessionId)).toEqual(['ses_inc'])
    const hidden = await subscriptionSummary(store.records, { hiddenSessions: new Set(['ses_inc']), limit: 10, offset: 0 })
    expect(hidden.total).toBe(3)
    expect(hidden.sessions.items.some((g) => g.sessionId === 'ses_inc')).toBe(false)
  })
})

describe('rangeBuckets', () => {
  it('ends with the bucket now falls in', () => {
    const r = rangeBuckets('24h', NOW)
    expect(r.buckets.at(-1)).toBe('2026-05-20T12:00:00.000Z')
    expect(r.since).toBe('2026-05-19T13:00:00.000Z')
    expect(rangeBuckets('30d', NOW).buckets.at(-1)).toBe('2026-05-20T00:00:00.000Z')
  })
})

describe('Triggers page API', () => {
  let t: TestApp
  afterEach(async () => {
    await t?.close()
  })

  it('serves the flow, the subscription summary, and filtered, paged events and subscriptions', async () => {
    t = await testApp({ workers: false })
    const s = t.a.services
    const clock = s.clock
    const at = (hoursAgo: number) => new Date(clock.now() - hoursAgo * HOUR).toISOString()
    const ev = (hoursAgo: number, source: string, type: string, extra: Record<string, unknown> = {}) =>
      s.records.create('event', { source, type, receivedAt: at(hoursAgo), routed: true, ...extra })
    const fired = await ev(1, 'mcp:slack', 'message.posted', {
      text: 'lunch anyone?',
      routing: routing([{ reason: 'trigger', triggerId: 'trg_x' }]),
    })
    const unmatched = await ev(2, 'mcp:slack', 'message.posted', { routing: routing([{ reason: 'fallback' }]) })
    const nowhere = await ev(3, 'mcp:slack', 'reaction.added', { routing: routing([]) })
    await ev(24 * 3, 'mcp:gitlab', 'pipeline.failed', { routing: routing([{ reason: 'fallback' }]) })

    const flow = await t.req('GET', '/api/triggers/flow?range=24h')
    expect(flow.status).toBe(200)
    expect(flow.body).toMatchObject({ range: '24h', interval: 'hour' })
    expect(flow.body.totals).toMatchObject({ events: 3, matched: 1, unmatched: 1, nowhere: 1 })
    expect((await t.req('GET', '/api/triggers/flow?range=1y')).status).toBe(422)
    expect((await t.req('GET', '/api/triggers/flow')).body.range).toBe('7d')

    const ids = async (q: string) => (await t.req('GET', `/api/events?${q}`)).body.items.map((e: any) => e.id)
    expect(await ids('routed=unmatched&source=mcp:slack')).toEqual([unmatched.id])
    expect(await ids(`routed=unmatched&since=${encodeURIComponent(at(48))}`)).toEqual([unmatched.id])
    expect(await ids('routed=nowhere')).toEqual([nowhere.id])
    expect(await ids('routed=matched')).toEqual([fired.id])
    expect(await ids('triggerId=trg_x')).toEqual([fired.id])
    expect(await ids('q=LUNCH')).toEqual([fired.id])
    expect(await ids(`until=${encodeURIComponent(at(2.5))}&source=mcp:slack`)).toEqual([nowhere.id])
    expect((await t.req('GET', '/api/events?since=yesterday-ish')).status).toBe(400)

    const session = await s.sessions.create({
      employeeId: (await s.directory.employees.list()).items[0]!.id,
      title: 'Bo’s thread',
    })
    for (const n of [1, 2, 3])
      await s.events.subscriptions.subscribe(
        session.id,
        { system: 'slack', id: `C0TEST0001/17000000${n}.0001` },
        { primary: true },
      )
    await s.events.subscriptions.subscribe(session.id, { system: 'linear', id: 'PAY-9' }, { primary: false })
    const subs = async (q: string) => (await t.req('GET', `/api/subscriptions?${q}`)).body as any[]
    expect(await subs('system=slack&limit=2')).toHaveLength(2)
    expect((await subs('system=slack&limit=2&offset=2')).length).toBe(1)
    expect((await subs(`sessionIds=${session.id}&system=linear`)).map((x) => x.data.subject.ref)).toEqual(['PAY-9'])
    expect((await subs(`sessionId=${session.id}&q=pay-9`)).length).toBe(1)
    expect((await subs('active=false&system=slack')).length).toBe(0)
    expect((await t.req('GET', '/api/subscriptions?active=maybe')).status).toBe(400)

    const summary = await t.req('GET', '/api/subscriptions/summary?system=slack')
    expect(summary.status).toBe(200)
    expect(summary.body.total).toBe(3)
    expect(summary.body.sessions.items[0]).toMatchObject({ sessionId: session.id, title: 'Bo’s thread', count: 3, active: 3 })
    expect(summary.body.systems.find((x: any) => x.system === 'linear')).toEqual({ system: 'linear', active: 1, ended: 0 })
  })
})
