/**
 * The storage contract. Every implementation of `Store` must pass it:
 *
 *   storeContract('postgres', () => postgresStore(...))
 *
 * `make` must return a fresh, empty store each time (or at least one where
 * kinds used here don't collide, e.g. a new schema).
 */
import { ConflictError, NotFoundError, createEventBus, type EventBus } from '@mp/core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { StoreTopics, type Condition, type Store } from './types.ts'

export interface ContractContext {
  bus: EventBus
}

export function storeContract(name: string, make: (ctx: ContractContext) => Promise<Store>) {
  describe(`store contract: ${name}`, () => {
    let store: Store
    let bus: EventBus
    let events: { topic: string; payload: any }[]

    beforeEach(async () => {
      bus = createEventBus()
      events = []
      bus.subscribe('**', (m) => void events.push({ topic: m.topic, payload: m.payload }))
      store = await make({ bus })
    })

    afterEach(async () => {
      await store.close()
    })

    describe('records', () => {
      it('creates and reads records', async () => {
        const r = await store.records.create('contact', { name: 'Ana', tags: ['a'] }, { prefix: 'con' })
        expect(r.id).toMatch(/^con_/)
        expect(r.version).toBe(1)
        expect(r.key).toBeNull()
        expect(r.data).toEqual({ name: 'Ana', tags: ['a'] })
        expect(await store.records.get('contact', r.id)).toEqual(r)
        expect(await store.records.find(r.id)).toEqual(r)
        expect(await store.records.get('project', r.id)).toBeNull()
        expect(await store.records.get('contact', 'con_missing')).toBeNull()
      })

      it('accepts a given id and refuses duplicates', async () => {
        await store.records.create('contact', { name: 'A' }, { id: 'con_fixed' })
        await expect(store.records.create('contact', { name: 'B' }, { id: 'con_fixed' })).rejects.toBeInstanceOf(ConflictError)
      })

      it('enforces unique keys per kind', async () => {
        await store.records.create('event', { n: 1 }, { key: 'slack:1' })
        await expect(store.records.create('event', { n: 2 }, { key: 'slack:1' })).rejects.toBeInstanceOf(ConflictError)
        await store.records.create('other', { n: 3 }, { key: 'slack:1' })
        expect((await store.records.getByKey('event', 'slack:1'))?.data).toEqual({ n: 1 })
      })

      it('createOrGet deduplicates by key', async () => {
        const a = await store.records.createOrGet('event', 'k1', { n: 1 })
        const b = await store.records.createOrGet('event', 'k1', { n: 2 })
        expect(a.created).toBe(true)
        expect(b.created).toBe(false)
        expect(b.record.id).toBe(a.record.id)
        expect(b.record.data).toEqual({ n: 1 })
      })

      it('merges updates, removes undefined keys, and bumps the version', async () => {
        const r = await store.records.create('project', { name: 'X', status: 'active', note: 'n' })
        const u = await store.records.update('project', r.id, { status: 'sunset', note: undefined })
        expect(u.version).toBe(2)
        expect(u.data).toEqual({ name: 'X', status: 'sunset' })
        const rep = await store.records.update('project', r.id, { name: 'Y' }, { replace: true })
        expect(rep.data).toEqual({ name: 'Y' })
        expect(rep.version).toBe(3)
      })

      it('compare-and-swap on version', async () => {
        const r = await store.records.create('session', { head: 'a' })
        await store.records.update('session', r.id, { head: 'b' }, { expectedVersion: 1 })
        await expect(store.records.update('session', r.id, { head: 'c' }, { expectedVersion: 1 })).rejects.toBeInstanceOf(
          ConflictError,
        )
        expect((await store.records.get<any>('session', r.id))?.data.head).toBe('b')
      })

      it('only one of many concurrent CAS updates wins', async () => {
        const r = await store.records.create('run', { state: 'queued' })
        const attempts = await Promise.allSettled(
          Array.from({ length: 8 }, (_, i) =>
            store.records.update('run', r.id, { state: 'running', worker: `w${i}` }, { expectedVersion: 1 }),
          ),
        )
        expect(attempts.filter((a) => a.status === 'fulfilled')).toHaveLength(1)
      })

      it('changes keys', async () => {
        const r = await store.records.create('session', { t: 1 }, { key: 'slug-a' })
        await store.records.create('session', { t: 2 }, { key: 'slug-b' })
        await expect(store.records.update('session', r.id, {}, { key: 'slug-b' })).rejects.toBeInstanceOf(ConflictError)
        await store.records.update('session', r.id, {}, { key: 'slug-c' })
        expect((await store.records.getByKey('session', 'slug-c'))?.id).toBe(r.id)
        expect(await store.records.getByKey('session', 'slug-a')).toBeNull()
      })

      it('fails to update or delete missing records', async () => {
        await expect(store.records.update('x', 'x_nope', {})).rejects.toBeInstanceOf(NotFoundError)
        await expect(store.records.delete('x', 'x_nope')).rejects.toBeInstanceOf(NotFoundError)
      })

      it('deletes records and frees their key', async () => {
        const r = await store.records.create('thing', { a: 1 }, { key: 'k' })
        await store.records.delete('thing', r.id)
        expect(await store.records.get('thing', r.id)).toBeNull()
        await store.records.create('thing', { a: 2 }, { key: 'k' })
      })

      it('keeps revisions with actors', async () => {
        const actor = { type: 'contact' as const, id: 'con_ana' }
        const r = await store.records.create('doc', { body: 'v1' }, { actor })
        await store.records.update('doc', r.id, { body: 'v2' })
        await store.records.delete('doc', r.id, { actor })
        const revs = await store.records.revisions<any>('doc', r.id)
        expect(revs.map((x) => [x.version, x.op, x.data?.body ?? null, x.actor.type])).toEqual([
          [1, 'create', 'v1', 'contact'],
          [2, 'update', 'v2', 'system'],
          [3, 'delete', null, 'contact'],
        ])
      })

      it('queries by conditions, text, order and paging', async () => {
        const mk = (name: string, age: number, tags: string[], extra: Record<string, unknown> = {}) =>
          store.records.create('person', { name, age, tags, ...extra })
        await mk('Ana', 30, ['owner'], { team: { name: 'Payments' } })
        await mk('Bob', 25, ['member'], { handles: [{ system: 'slack', id: 'U2' }] })
        await mk('Cyd', 41, ['owner', 'member'])
        await store.records.create('other', { name: 'Ana' })

        const names = async (q: Parameters<Store['records']['query']>[1]) =>
          (await store.records.query<any>('person', q)).items.map((r) => r.data.name)

        expect(await names({ where: { name: 'Bob' } })).toEqual(['Bob'])
        expect(await names({ where: [{ field: 'age', op: 'gte', value: 30 }], orderBy: { field: 'age', dir: 'desc' } })).toEqual([
          'Cyd',
          'Ana',
        ])
        expect(await names({ where: [{ field: 'tags', op: 'contains', value: 'owner' }] })).toEqual(['Ana', 'Cyd'])
        expect(await names({ where: [{ field: 'handles', op: 'contains', value: { system: 'slack' } }] })).toEqual(['Bob'])
        expect(await names({ where: { 'team.name': 'Payments' } })).toEqual(['Ana'])
        expect(await names({ where: [{ field: 'name', op: 'in', value: ['Ana', 'Cyd'] }] })).toEqual(['Ana', 'Cyd'])
        expect(await names({ where: [{ field: 'name', op: 'nin', value: ['Ana', 'Cyd'] }] })).toEqual(['Bob'])
        expect(await names({ where: [{ field: 'name', op: 'ne', value: 'Ana' }] })).toEqual(['Bob', 'Cyd'])
        expect(await names({ where: [{ field: 'name', op: 'like', value: 'y' }] })).toEqual(['Cyd'])
        expect(await names({ where: [{ field: 'team', op: 'exists', value: true }] })).toEqual(['Ana'])
        expect(await names({ where: [{ field: 'team', op: 'exists', value: false }] })).toEqual(['Bob', 'Cyd'])
        expect(await names({ text: 'payMENTS' })).toEqual(['Ana'])
        expect(await names({ orderBy: { field: 'name', dir: 'asc' }, limit: 2, offset: 1 })).toEqual(['Bob', 'Cyd'])
        const page = await store.records.query('person', { limit: 1 })
        expect(page.total).toBe(3)
        expect(page.items).toHaveLength(1)
        expect(await store.records.count('person', [{ field: 'age', op: 'lt', value: 40 }])).toBe(2)
        expect(await store.records.sum('person', 'age')).toBe(96)
        expect(await store.records.sum('person', 'age', { name: 'Ana' })).toBe(30)
        expect(await store.records.sum('person', 'missing')).toBe(0)
        expect(await store.records.kinds()).toEqual(['other', 'person'])
      })

      it('aggregates per group: counts, sums, maxima, distinct counts and prefixes', async () => {
        const mk = (data: Record<string, unknown>) => store.records.create('visit', data)
        await mk({ who: 'Ana', where: 'slack', at: '2026-05-01T09:15:00.000Z', steps: 3, sid: 's1' })
        await mk({ who: 'Ana', where: 'slack', at: '2026-05-01T17:40:00.000Z', steps: 2, sid: 's1' })
        await mk({ who: 'Ana', where: 'chat', at: '2026-05-02T08:00:00.000Z', steps: 'x', sid: 's2' })
        await mk({ who: 'Bo', where: 'slack', at: '2026-05-02T10:00:00.000Z', steps: 4, sid: null })
        await mk({ where: 'gitlab', at: '2026-05-03T10:00:00.000Z', sid: 's3', score: 7 })
        await mk({ who: null, where: 'gitlab', at: 9, sid: 's3', score: 'high' })
        await store.records.create('other', { who: 'Ana', steps: 100 })

        const sorted = (rows: Awaited<ReturnType<Store['records']['aggregate']>>) =>
          [...rows].sort((a, b) => (JSON.stringify(a.group) < JSON.stringify(b.group) ? -1 : 1))

        expect(
          sorted(await store.records.aggregate('visit', { groupBy: ['who'], sum: ['steps'], max: ['at'], distinct: ['sid'] })),
        ).toEqual([
          { group: ['Ana'], count: 3, sum: { steps: 5 }, max: { at: '2026-05-02T08:00:00.000Z' }, distinct: { sid: 2 } },
          { group: ['Bo'], count: 1, sum: { steps: 4 }, max: { at: '2026-05-02T10:00:00.000Z' }, distinct: { sid: 0 } },
          // Missing and null group together; a number beats any string for max.
          { group: [null], count: 2, sum: { steps: 0 }, max: { at: 9 }, distinct: { sid: 1 } },
        ])

        const byDay = sorted(
          await store.records.aggregate('visit', {
            where: [{ field: 'where', op: 'ne', value: 'gitlab' }],
            groupBy: [{ field: 'at', prefix: 10 }, 'where'],
          }),
        ).map((r) => [...r.group, r.count])
        expect(byDay).toEqual([
          ['2026-05-01', 'slack', 2],
          ['2026-05-02', 'chat', 1],
          ['2026-05-02', 'slack', 1],
        ])

        // A prefix leaves non-strings as they are.
        const hours = sorted(
          await store.records.aggregate('visit', { where: { where: 'gitlab' }, groupBy: [{ field: 'at', prefix: 13 }] }),
        ).map((r) => r.group[0])
        expect(hours).toEqual(['2026-05-03T10', 9])

        expect(await store.records.aggregate('visit', { sum: ['score'], max: ['score', 'missing'] })).toEqual([
          { group: [], count: 6, sum: { score: 7 }, max: { score: 7, missing: null }, distinct: {} },
        ])
        expect(await store.records.aggregate('visit', { where: { who: 'Cyd' } })).toEqual([])
        expect(await store.records.aggregate('visit', { where: { who: 'Cyd' }, groupBy: ['who'] })).toEqual([])
        await expect(store.records.aggregate('visit', { groupBy: [{ field: 'at', prefix: 0 }] })).rejects.toThrow()
      })

      it('aggregates by arrays, array elements and ids, and filters on arrays of objects', async () => {
        // Shaped like routed events: the trigger ids that fired, and the deliveries with their reasons.
        const mk = (data: Record<string, unknown>) => store.records.create('hop', data)
        const a = await mk({ src: 'slack', r: { ids: ['t1'], ds: [{ reason: 'trigger', s: 'x' }] } })
        await mk({ src: 'slack', r: { ids: ['t1'], ds: [{ reason: 'trigger', s: 'y' }] } })
        await mk({ src: 'slack', r: { ids: [], ds: [{ reason: 'fallback', s: 'z' }] } })
        await mk({ src: 'slack', r: { ids: [], ds: [] } })
        await mk({ src: 'linear', r: { ids: ['t1', 't2'], ds: [{ reason: 'trigger' }, { reason: 'trigger' }] } })
        await mk({ src: 'linear' })

        const rows = (await store.records.aggregate('hop', { groupBy: ['src', 'r.ids', 'r.ds.0.reason'], max: ['createdAt'] }))
          .map((r) => [...r.group, r.count, typeof r.max.createdAt])
          .sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1))
        expect(rows).toEqual([
          ['linear', ['t1', 't2'], 'trigger', 1, 'string'],
          ['linear', null, null, 1, 'string'],
          ['slack', ['t1'], 'trigger', 2, 'string'],
          ['slack', [], 'fallback', 1, 'string'],
          ['slack', [], null, 1, 'string'],
        ])
        const ids = await store.records.aggregate('hop', { where: { src: 'slack' }, groupBy: ['id'] })
        expect(ids).toHaveLength(4)
        expect(ids.map((r) => r.group[0])).toContain(a.id)
        const count = (where: Condition[]) => store.records.count('hop', where)
        expect(await count([{ field: 'r.ds', op: 'contains', value: { reason: 'fallback' } }])).toBe(1)
        expect(await count([{ field: 'r.ds', op: 'contains', value: { reason: 'trigger' } }])).toBe(3)
        expect(await count([{ field: 'r.ds', op: 'eq', value: [] }])).toBe(1)
        expect(await count([{ field: 'r.ids', op: 'contains', value: 't2' }])).toBe(1)
        // An array's first element: there or not (an empty array and a missing one have none), and one of a list.
        expect(await count([{ field: 'r.ids.0', op: 'exists', value: true }])).toBe(3)
        expect(await count([{ field: 'r.ids.0', op: 'exists', value: false }])).toBe(3)
        expect(await count([{ field: 'r.ds.0.s', op: 'in', value: ['x', 'z', 'nope'] }])).toBe(2)
        // Not an empty array: a missing field counts too, like `ne` everywhere.
        expect(await count([{ field: 'r.ds', op: 'ne', value: [] }])).toBe(5)
      })

      it('aggregates only the records a text search finds', async () => {
        await store.records.create('note', { who: 'Ana', text: 'Lunch anyone?', tags: ['food'] })
        await store.records.create('note', { who: 'Bo', text: 'deploying now' })
        await store.records.create('note', { who: 'Ana', text: 'never mind', extra: { said: 'LUNCH later' } })
        const rows = await store.records.aggregate('note', { text: 'lunch', groupBy: ['who'] })
        expect(rows.map((r) => [r.group[0], r.count])).toEqual([['Ana', 2]])
        expect(await store.records.aggregate('note', { text: 'nothing like it' })).toEqual([])
        expect(
          (await store.records.aggregate('note', { text: 'o', where: { who: 'Bo' }, groupBy: ['who'] })).map((r) => r.count),
        ).toEqual([1])
      })

      it('aggregates nested numbers of records picked by id, and only those where a field exists', async () => {
        // Shaped like runs: Usage → Activity sums each outlier's context sizes, model calls and offloaded results.
        const mk = (data: Record<string, unknown>) => store.records.create('trip', data)
        const a = await mk({ sid: 's1', steps: 2, ctx: { tokens: 1000 }, off: 1 })
        const b = await mk({ sid: 's1', steps: 3, ctx: { tokens: 500 } })
        const c = await mk({ sid: 's2', steps: 4 })
        await mk({ sid: 's2', steps: 100, ctx: { tokens: 9999 }, off: 9 })
        const where: Condition[] = [{ field: 'id', op: 'in', value: [a.id, b.id, c.id] }]
        const rows = (await store.records.aggregate('trip', { where, groupBy: ['sid'], sum: ['steps', 'ctx.tokens', 'off'] }))
          .map((r) => [r.group[0], r.count, r.sum.steps, r.sum['ctx.tokens'], r.sum.off])
          .sort((x, y) => (String(x[0]) < String(y[0]) ? -1 : 1))
        expect(rows).toEqual([
          ['s1', 2, 5, 1500, 1],
          ['s2', 1, 4, 0, 0],
        ])
        const measured = await store.records.aggregate('trip', {
          where: [...where, { field: 'ctx.tokens', op: 'exists', value: true }],
        })
        expect(measured.map((r) => r.count)).toEqual([2])
        expect(await store.records.aggregate('trip', { where: [{ field: 'id', op: 'in', value: [] }] })).toEqual([])
      })

      it('groups by nested numbers and orders by one, as response times do', async () => {
        // Shaped like runs with response times: seconds to the first reply, an outcome, a channel name.
        const mk = (data: Record<string, unknown>) => store.records.create('reply', data)
        await mk({ emp: 'e1', r: { s: 30, out: 'replied', name: '#lunch' } })
        await mk({ emp: 'e1', r: { s: 30, out: 'replied', name: '#lunch' } })
        await mk({ emp: 'e1', r: { s: 600, out: 'replied' } })
        await mk({ emp: 'e1', r: { out: 'unanswered' } })
        await mk({ emp: 'e2', r: { s: 5.5, out: 'replied' } })
        await mk({ emp: 'e2', r: { out: 'declined' } })
        await mk({ emp: 'e2' })

        const rows = (
          await store.records.aggregate('reply', {
            where: [{ field: 'r.out', op: 'in', value: ['replied', 'unanswered'] }],
            groupBy: ['emp', 'r.out', 'r.s'],
            max: ['r.name'],
          })
        )
          .map((r) => [...r.group, r.count, r.max['r.name']])
          .sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1))
        expect(rows).toEqual([
          ['e1', 'replied', 30, 2, '#lunch'],
          ['e1', 'replied', 600, 1, null],
          ['e1', 'unanswered', null, 1, null],
          ['e2', 'replied', 5.5, 1, null],
        ])
        expect(await store.records.count('reply', [{ field: 'r.out', op: 'exists', value: true }])).toBe(6)

        // Slowest first: numbers in numeric order (600 before 30), and only records that have one.
        const page = await store.records.query<{ r: { s: number } }>('reply', {
          where: [{ field: 'r.s', op: 'exists', value: true }],
          orderBy: { field: 'r.s', dir: 'desc' },
          limit: 3,
        })
        expect(page.items.map((r) => r.data.r.s)).toEqual([600, 30, 30])
        expect(page.total).toBe(4)
      })

      it('ne and nin match records where the field is missing', async () => {
        await store.records.create('flag', { n: 1 })
        await store.records.create('flag', { n: 2, deleted: false })
        await store.records.create('flag', { n: 3, deleted: true })
        const ns = async (where: any) =>
          (await store.records.query<any>('flag', { where, orderBy: { field: 'n' } })).items.map((r) => r.data.n)
        expect(await ns([{ field: 'deleted', op: 'ne', value: true }])).toEqual([1, 2])
        expect(await ns([{ field: 'deleted', op: 'nin', value: [true] }])).toEqual([1, 2])
        expect(await ns([{ field: 'deleted', op: 'eq', value: true }])).toEqual([3])
      })

      it('treats `kind` as a data field (queries are per kind)', async () => {
        await store.records.create('memory', { kind: 'fact', n: 1 })
        await store.records.create('memory', { kind: 'preference', n: 2 })
        expect((await store.records.query<any>('memory', { where: { kind: 'fact' } })).items.map((r) => r.data.n)).toEqual([1])
      })

      it('orders by top-level fields', async () => {
        const a = await store.records.create('t', { n: 1 })
        const b = await store.records.create('t', { n: 2 })
        const ids = (await store.records.query('t', { orderBy: { field: 'createdAt', dir: 'desc' } })).items.map((r) => r.id)
        expect(ids).toEqual([b.id, a.id])
        expect((await store.records.query('t', { where: { id: a.id } })).items).toHaveLength(1)
      })

      it('returns copies, not live objects', async () => {
        const r = await store.records.create('t', { list: [1] })
        ;(r.data.list as number[]).push(2)
        expect((await store.records.get<any>('t', r.id))?.data.list).toEqual([1])
      })

      it('publishes record.changed', async () => {
        const r = await store.records.create('t', { a: 1 })
        await store.records.update('t', r.id, { a: 2 })
        await bus.idle()
        const changes = events.filter((e) => e.topic === StoreTopics.recordChanged).map((e) => [e.payload.op, e.payload.version])
        expect(changes).toEqual([
          ['create', 1],
          ['update', 2],
        ])
      })

      it('scrubs a record and its revisions in place, without a new version', async () => {
        const r = await store.records.create('message', { text: 'key LEAKED-VALUE-1', n: 1 })
        await store.records.update('message', r.id, { text: 'still LEAKED-VALUE-1', n: 2 })
        await store.records.update('message', r.id, { n: 3 })
        await bus.idle()
        const before = events.length
        const fn = (d: any) => ({ ...d, text: String(d.text).replaceAll('LEAKED-VALUE-1', '[removed]') })
        expect(await store.records.scrub('message', r.id, fn)).toBe(4)
        const now = await store.records.get<any>('message', r.id)
        expect(now?.version).toBe(3)
        expect(now?.data).toEqual({ text: 'still [removed]', n: 3 })
        const revs = await store.records.revisions('message', r.id)
        expect(revs.map((x: any) => x.data.text)).toEqual(['key [removed]', 'still [removed]', 'still [removed]'])
        expect(JSON.stringify(revs)).not.toContain('LEAKED')
        // Nothing left to change; a missing record or the wrong kind changes nothing.
        expect(await store.records.scrub('message', r.id, fn)).toBe(0)
        expect(await store.records.scrub('event', r.id, fn)).toBe(0)
        expect(await store.records.scrub('message', 'msg_missing', fn)).toBe(0)
        await bus.idle()
        expect(events.length).toBe(before)
      })

      it('scrubs the revisions of a deleted record', async () => {
        const r = await store.records.create('message', { text: 'LEAKED-VALUE-2' })
        await store.records.delete('message', r.id)
        expect(await store.records.scrub('message', r.id, (d: any) => ({ ...d, text: 'x' }))).toBe(0)
      })
    })

    describe('links', () => {
      it('links existing records, deduplicates, and queries both ways', async () => {
        const ana = await store.records.create('contact', { name: 'Ana' })
        const bob = await store.records.create('contact', { name: 'Bob' })
        const pay = await store.records.create('project', { name: 'Payments' })
        const a = { kind: 'contact', id: ana.id }
        const b = { kind: 'contact', id: bob.id }
        const p = { kind: 'project', id: pay.id }
        const l1 = await store.links.link(a, p, 'owner', { since: '2026' })
        const again = await store.links.link(a, p, 'owner')
        expect(again.id).toBe(l1.id)
        await store.links.link(a, p, 'reviewer')
        await store.links.link(b, p, 'member')

        expect((await store.links.query({ to: p })).map((l) => l.role).sort()).toEqual(['member', 'owner', 'reviewer'])
        expect((await store.links.query({ from: a })).length).toBe(2)
        expect((await store.links.query({ to: p, role: 'owner' }))[0]?.from.id).toBe(ana.id)
        expect((await store.links.query({ to: p, role: ['member', 'reviewer'] })).length).toBe(2)
        expect((await store.links.query({ from: { kind: 'contact' } })).length).toBe(3)
        expect((await store.links.query({ touching: b })).length).toBe(1)
        expect((await store.links.get(l1.id))?.data).toEqual({ since: '2026' })

        await store.links.update(l1.id, { since: '2025' })
        expect((await store.links.get(l1.id))?.data).toEqual({ since: '2025' })
        await store.links.unlinkPair(a, p, 'reviewer')
        expect((await store.links.query({ from: a })).length).toBe(1)
        await store.links.unlink(l1.id)
        expect(await store.links.get(l1.id)).toBeNull()
      })

      it('refuses links to missing records', async () => {
        const ana = await store.records.create('contact', { name: 'Ana' })
        await expect(
          store.links.link({ kind: 'contact', id: ana.id }, { kind: 'project', id: 'pro_missing' }, 'owner'),
        ).rejects.toBeInstanceOf(NotFoundError)
        await expect(
          store.links.link({ kind: 'project', id: ana.id }, { kind: 'contact', id: ana.id }, 'x'),
        ).rejects.toBeInstanceOf(NotFoundError)
      })

      it('protects linked records from deletion unless cascading', async () => {
        const a = await store.records.create('contact', { name: 'Ana' })
        const p = await store.records.create('project', { name: 'P' })
        await store.links.link({ kind: 'contact', id: a.id }, { kind: 'project', id: p.id }, 'owner')
        await expect(store.records.delete('project', p.id)).rejects.toBeInstanceOf(ConflictError)
        await store.records.delete('project', p.id, { cascade: true })
        expect(await store.links.query({ touching: { kind: 'contact', id: a.id } })).toEqual([])
      })
    })

    describe('entries', () => {
      it('appends a tree and walks paths', async () => {
        const root = await store.entries.append({ parent: null, kind: 'system', content: { text: 'you are…' } })
        const a = await store.entries.append({ parent: root.id, kind: 'user', content: { text: 'hi' }, meta: { run: 'r1' } })
        const b1 = await store.entries.append({ parent: a.id, kind: 'assistant', content: { text: 'branch 1' } })
        const b2 = await store.entries.append({ parent: a.id, kind: 'assistant', content: { text: 'branch 2' } })
        expect((await store.entries.path(b1.id)).map((e) => e.id)).toEqual([root.id, a.id, b1.id])
        expect((await store.entries.path(b2.id)).map((e) => e.id)).toEqual([root.id, a.id, b2.id])
        expect((await store.entries.children(a.id)).map((e) => e.id)).toEqual([b1.id, b2.id])
        expect((await store.entries.get(a.id))?.meta).toEqual({ run: 'r1' })
        expect((await store.entries.getMany([b2.id, 'ent_missing', b1.id])).map((e) => e.id)).toEqual([b2.id, b1.id])
        expect(await store.entries.get('ent_missing')).toBeNull()
      })

      it('stores identical content once, by hash', async () => {
        const big = { text: 'x'.repeat(10_000), n: [1, 2, 3] }
        const e1 = await store.entries.append({ parent: null, kind: 'tool_result', content: big })
        const e2 = await store.entries.append({
          parent: null,
          kind: 'tool_result',
          content: { n: [1, 2, 3], text: 'x'.repeat(10_000) },
        })
        expect(e1.hash).toBe(e2.hash)
        expect(e1.hash).toMatch(/^[0-9a-f]{64}$/)
        expect(await store.entries.blob(e1.hash)).toEqual(big)
        expect(await store.entries.blob('0'.repeat(64))).toBeNull()
      })

      it('searches entry content by text, kinds and meta', async () => {
        const a = await store.entries.append({
          parent: null,
          kind: 'user',
          content: { text: 'Deploy the Billing service' },
          meta: { sessionId: 'ses_a' },
        })
        const b = await store.entries.append({
          parent: a.id,
          kind: 'assistant',
          content: { text: 'billing deploy started' },
          meta: { sessionId: 'ses_a' },
        })
        await store.entries.append({
          parent: null,
          kind: 'user',
          content: { text: 'billing question' },
          meta: { sessionId: 'ses_b' },
        })
        await store.entries.append({ parent: null, kind: 'user', content: { text: 'unrelated' }, meta: { sessionId: 'ses_b' } })
        const all = await store.entries.search({ text: 'BILLING' })
        expect(all.total).toBe(3)
        expect(all.items[0]!.content).toEqual({ text: 'billing question' })
        expect((await store.entries.search({ text: 'billing', meta: { sessionId: 'ses_a' } })).items.map((e) => e.id)).toEqual([
          b.id,
          a.id,
        ])
        expect((await store.entries.search({ text: 'billing', kinds: ['assistant'] })).items.map((e) => e.id)).toEqual([b.id])
        expect((await store.entries.search({ text: 'billing', meta: { sessionId: ['ses_b', 'ses_x'] } })).total).toBe(1)
        const page = await store.entries.search({ text: 'billing', limit: 1, offset: 1 })
        expect(page.items).toHaveLength(1)
        expect(page.total).toBe(3)
        expect((await store.entries.search({ text: 'nothing matches this' })).total).toBe(0)
        // The total is every match, whatever the page.
        for (const page of [{ limit: 1 }, { limit: 50 }, { limit: 1, offset: 50 }])
          expect((await store.entries.search({ text: 'billing', ...page })).total).toBe(all.total)
        // Every word, in any order, instead of one phrase.
        expect((await store.entries.search({ text: 'service deploy' })).total).toBe(0)
        expect((await store.entries.search({ text: 'service  DEPLOY', allWords: true })).items.map((e) => e.id)).toEqual([a.id])
        expect((await store.entries.search({ text: 'billing nope', allWords: true })).total).toBe(0)
        // Leaving out a session's entries.
        expect(
          (await store.entries.search({ text: 'billing', excludeMeta: { sessionId: 'ses_b' } })).items.map((e) => e.id),
        ).toEqual([b.id, a.id])
        expect((await store.entries.search({ text: 'billing', excludeMeta: { sessionId: ['ses_a', 'ses_b'] } })).total).toBe(0)
      })

      it('searches inside tool call arguments, which are JSON strings in the content', async () => {
        await store.entries.append({
          parent: null,
          kind: 'assistant',
          content: {
            text: null,
            toolCalls: [
              {
                id: 'c1',
                name: 'git.write_file',
                arguments: JSON.stringify({ path: 'README.md', content: '# Parser\nParses invoices.' }),
              },
            ],
          },
          meta: { sessionId: 'ses_a' },
        })
        expect((await store.entries.search({ text: 'parses invoices' })).total).toBe(1)
        expect((await store.entries.search({ text: 'parser invoices', allWords: true })).total).toBe(1)
      })

      it('refuses a missing parent', async () => {
        await expect(store.entries.append({ parent: 'ent_nope', kind: 'user', content: 'x' })).rejects.toBeInstanceOf(
          NotFoundError,
        )
      })

      it('finds the entries with the most of some words, newest first among equals, within the newest it scans', async () => {
        const add = (text: string, sessionId: string, kind: 'user' | 'assistant' = 'assistant') =>
          store.entries.append({ parent: null, kind, content: { text }, meta: { sessionId } })
        const three = await add('Lunch at the noodle bar, 100% closed on Mondays', 'ses_a')
        const old = await add('the noodle bar was open', 'ses_a')
        await add('only noodles here', 'ses_a')
        const recent = await add('NOODLE BAR again', 'ses_b')
        const asked = await add('is the noodle bar closed?', 'ses_b', 'user')
        const find = async (more: object = {}) =>
          (await store.entries.closest({ words: ['noodle', 'BAR', '100%', 'mondays'], scan: 100, limit: 10, ...more })).map(
            (e) => e.id,
          )
        expect(await find()).toEqual([three.id, asked.id, recent.id, old.id])
        expect(await find({ kinds: ['assistant'], excludeMeta: { sessionId: ['ses_b'] } })).toEqual([three.id, old.id])
        expect(await find({ meta: { sessionId: 'ses_b' }, limit: 1 })).toEqual([asked.id])
        expect(await find({ scan: 2 })).toEqual([asked.id, recent.id])
        expect(await find({ words: ['noodle', 'Noodle'] })).toEqual([])
        expect((await store.entries.closest({ words: ['noodle', 'mondays'], scan: 100, limit: 1 }))[0]!.content).toEqual(
          three.content,
        )
      })

      it('scrubs an entry: same id, parent, kind and meta, new content and hash', async () => {
        const root = await store.entries.append({ parent: null, kind: 'system', content: 'root' })
        const leaked = { text: 'my key LEAKED-VALUE-3' }
        const a = await store.entries.append({ parent: root.id, kind: 'user', content: leaked, meta: { sessionId: 's1' } })
        const twin = await store.entries.append({ parent: null, kind: 'user', content: leaked })
        const child = await store.entries.append({ parent: a.id, kind: 'assistant', content: 'ok' })
        const clean = { text: 'my key [removed]' }
        const scrubbed = await store.entries.scrub(a.id, clean)
        expect(scrubbed).toMatchObject({ id: a.id, parent: root.id, kind: 'user', meta: { sessionId: 's1' }, content: clean })
        expect(scrubbed.hash).not.toBe(a.hash)
        expect((await store.entries.get(a.id))?.content).toEqual(clean)
        expect((await store.entries.path(child.id)).map((e) => e.content)).toEqual(['root', clean, 'ok'])
        // Another entry still has the old content: it's kept until that one is scrubbed too.
        expect(await store.entries.blob(a.hash)).toEqual(leaked)
        await store.entries.scrub(twin.id, clean)
        expect(await store.entries.blob(a.hash)).toBeNull()
        expect((await store.entries.search({ text: 'LEAKED-VALUE-3' })).total).toBe(0)
        await expect(store.entries.scrub('ent_missing', 'x')).rejects.toBeInstanceOf(NotFoundError)
      })

      it('publishes entry.appended', async () => {
        await store.entries.append({ parent: null, kind: 'user', content: 'x' })
        await bus.idle()
        expect(events.some((e) => e.topic === StoreTopics.entryAppended)).toBe(true)
      })
    })

    describe('transactions', () => {
      it('commits everything together', async () => {
        const out = await store.transaction(async (tx) => {
          const a = await tx.records.create('a', { n: 1 })
          const b = await tx.records.create('b', { n: 2 })
          await tx.links.link({ kind: 'a', id: a.id }, { kind: 'b', id: b.id }, 'rel')
          const e = await tx.entries.append({ parent: null, kind: 'user', content: 'x' })
          expect(await tx.records.get('a', a.id)).not.toBeNull()
          return { a, b, e }
        })
        expect(await store.records.get('a', out.a.id)).not.toBeNull()
        expect(await store.entries.get(out.e.id)).not.toBeNull()
        expect(await store.links.query({ from: { kind: 'a', id: out.a.id } })).toHaveLength(1)
      })

      it('rolls everything back when the function throws', async () => {
        const before = await store.records.create('a', { n: 0 })
        let createdId = ''
        await expect(
          store.transaction(async (tx) => {
            createdId = (await tx.records.create('a', { n: 1 })).id
            await tx.records.update('a', before.id, { n: 99 })
            await tx.entries.append({ parent: null, kind: 'user', content: 'rolled back', id: 'ent_rolledback0000000000000000' })
            throw new Error('boom')
          }),
        ).rejects.toThrow('boom')
        expect(await store.records.get('a', createdId)).toBeNull()
        expect((await store.records.get<any>('a', before.id))?.data.n).toBe(0)
        expect(await store.entries.get('ent_rolledback0000000000000000')).toBeNull()
      })

      it('nested transactions reuse the outer one', async () => {
        await expect(
          store.transaction(async (tx) => {
            await tx.transaction(async (inner) => {
              await inner.records.create('nested', { n: 1 })
            })
            throw new Error('outer fails')
          }),
        ).rejects.toThrow('outer fails')
        expect(await store.records.count('nested')).toBe(0)
      })

      it('publishes changes only after commit', async () => {
        await store
          .transaction(async (tx) => {
            await tx.records.create('quiet', { n: 1 })
            throw new Error('no')
          })
          .catch(() => undefined)
        await bus.idle()
        expect(events.filter((e) => e.payload?.kind === 'quiet')).toHaveLength(0)
        await store.transaction(async (tx) => {
          await tx.records.create('loud', { n: 1 })
        })
        await bus.idle()
        expect(events.filter((e) => e.payload?.kind === 'loud')).toHaveLength(1)
      })
    })
  })
}
