import {
  ConflictError,
  createEventBus,
  type Json,
  DeniedError,
  ManualClock,
  memoryLogger,
  NotFoundError,
  UnavailableError,
  ValidationError,
} from '@mp/core'
import { type FakeDatabaseOptions, fakeDatabaseAdapter } from '@mp/database'
import { createRecords } from '@mp/records'
import { memorySecretStore } from '@mp/secrets'
import { memoryStore, SYSTEM } from '@mp/store'
import { describe, expect, it } from 'vitest'
import { bindArgs, checkParams, createDatabases, DATABASE_KIND } from '../src/index.ts'

const URL = 'fake://reader:example-pass@db.example.com/shop'
const NOW = Date.UTC(2026, 0, 10, 12)
const orders = [
  { id: 1, status: 'paid' },
  { id: 2, status: 'open' },
  { id: 3, status: 'paid' },
]

function setup(o: FakeDatabaseOptions = {}) {
  const clock = new ManualClock(NOW)
  const bus = createEventBus()
  const store = memoryStore({ bus })
  const records = createRecords({ store, bus })
  const secrets = memorySecretStore({ clock })
  const adapter = fakeDatabaseAdapter({ tables: { orders }, ...o })
  const make = () => createDatabases({ records, secrets, adapters: [adapter], clock, logger: memoryLogger([]), bus })
  const add = (employeeId = 'emp_ana', name = 'shop') => dbs.create({ employeeId, name, url: URL, engine: 'postgres' }, SYSTEM)
  const dbs = make()
  return { records, secrets, adapter, dbs, make, add }
}

const byStatus = {
  name: 'orders_by_status',
  description: 'Orders of one status',
  database: 'shop',
  query: 'from orders where status = {{status}}',
  params: [{ name: 'status', type: 'string', default: 'paid', options: ['paid', 'open'] }],
}

describe('databases', () => {
  it('keeps the URL in the secret store, out of the record and every other scope', async () => {
    const t = setup()
    const { database } = await t.add()
    expect(database.data).toMatchObject({ target: 'db.example.com/shop', readOnlyLogin: true, version: 'Fake 1.0' })
    expect(JSON.stringify(await t.records.get(DATABASE_KIND, database.id))).not.toContain('example-pass')
    expect(await t.secrets.resolve(['DATABASE_URL'], { employeeId: 'emp_ana', tool: 'env.up' })).toEqual({})
    await t.dbs.remove(database.id, SYSTEM)
    expect(await t.secrets.list()).toEqual([])
  })

  it('refuses a login that may write, keeping nothing', async () => {
    const t = setup({ check: { readOnly: false, warnings: ['This login may change 3 tables.'] } })
    await expect(t.add()).rejects.toThrow(/only read-only logins.*3 tables/)
    expect(await t.dbs.list('emp_ana')).toEqual([])
    expect(await t.secrets.list()).toEqual([])
    expect(t.adapter.log.open).toBe(0)
  })

  it('refuses a login that was given more since, on the next connection', async () => {
    const check = { readOnly: true as boolean, warnings: [] }
    const t = setup({ check })
    await t.add()
    await t.dbs.query('emp_ana', 'shop', 'from orders')
    check.readOnly = false
    t.adapter.connect = ((connect) => (url: string) => ({
      ...connect(url),
      check: async () => ({ version: 'x', readOnly: false, warnings: [] }),
    }))(t.adapter.connect)
    await expect(t.make().query('emp_ana', 'shop', 'from orders')).rejects.toBeInstanceOf(DeniedError)
  })

  it('is one employee’s own: another has neither the database nor its queries', async () => {
    const t = setup()
    await t.add()
    await t.dbs.queries.save('emp_ana', byStatus, SYSTEM)
    await expect(t.dbs.query('emp_bo', 'shop', 'from orders')).rejects.toBeInstanceOf(NotFoundError)
    await expect(t.dbs.queries.run('emp_bo', byStatus.name)).rejects.toBeInstanceOf(NotFoundError)
    expect(await t.dbs.queries.search('emp_bo')).toEqual([])
    await expect(t.add()).rejects.toBeInstanceOf(ConflictError)
    await expect(t.add('emp_bo')).resolves.toBeTruthy()
  })

  it('shares one connection, and makes a new one for a new URL, after a failure, and never after removal', async () => {
    const t = setup()
    const { database } = await t.add()
    const connects = () => t.adapter.log.urls.length
    const before = connects()
    await Promise.all(Array.from({ length: 10 }, () => t.dbs.query('emp_ana', 'shop', 'from orders')))
    expect(connects()).toBe(before + 1)

    await t.dbs.update(database.id, { url: URL.replace('shop', 'shop2') }, SYSTEM)
    await t.dbs.query('emp_ana', 'shop', 'from orders')
    expect(t.adapter.log.urls.at(-1)).toContain('shop2')
    expect(t.adapter.log.open).toBe(1)

    const other = t.make()
    t.adapter.failure = new UnavailableError('down')
    await expect(other.query('emp_ana', 'shop', 'from orders')).rejects.toBeInstanceOf(UnavailableError)
    delete t.adapter.failure
    expect((await other.query('emp_ana', 'shop', 'from orders')).rows).toHaveLength(3)

    await t.dbs.remove(database.id, SYSTEM)
    await expect(t.dbs.query('emp_ana', 'shop', 'from orders')).rejects.toBeInstanceOf(NotFoundError)
    await other.close()
    expect(t.adapter.log.open).toBe(0)
  })

  it('caps the limits asked for', async () => {
    const t = setup()
    await t.add()
    await t.dbs.query('emp_ana', 'shop', 'from orders', { maxRows: 1e9, timeoutSeconds: 1e9 })
    expect(t.adapter.log.queries.at(-1)).toMatchObject({ maxRows: 5000, timeoutMs: 60_000 })
  })
})

describe('saved queries', () => {
  it('saves what works, and runs it with arguments', async () => {
    const t = setup()
    await t.add()
    const { saved, result } = await t.dbs.queries.save('emp_ana', byStatus, SYSTEM)
    expect([saved.version, result.rows.length]).toEqual([1, 2])
    const r = await t.dbs.queries.run('emp_ana', byStatus.name, { status: 'open' })
    expect([r.args, r.result.rows]).toEqual([{ status: 'open' }, [[2, 'open']]])
    await expect(t.dbs.queries.run('emp_ana', byStatus.name, { status: 'gone' })).rejects.toThrow(/one of paid, open/)
    await expect(t.dbs.queries.run('emp_ana', byStatus.name, { sql: 'x' })).rejects.toThrow(/no parameter sql.*status/)
  })

  it('does not save one that fails, and keeps the last that worked', async () => {
    const t = setup()
    await t.add()
    await t.dbs.queries.save('emp_ana', byStatus, SYSTEM)
    await expect(t.dbs.queries.save('emp_ana', { ...byStatus, query: 'from gone', params: [] }, SYSTEM)).rejects.toThrow(
      /does not exist/,
    )
    const again = await t.dbs.queries.save('emp_ana', { ...byStatus, description: 'Orders, by status' }, SYSTEM)
    expect(again.saved.version).toBe(2)
    expect((await t.dbs.queries.search('emp_ana', 'ORDERS shop')).map((q) => q.data.query)).toEqual([byStatus.query])
    expect(await t.dbs.queries.search('emp_ana', 'refunds')).toEqual([])
  })
})

describe('parameters', () => {
  const at = (type: string, v: unknown) => bindArgs([{ name: 'p', type: type as never }], { p: v }, NOW).p!.value

  it('checks and converts values', () => {
    expect(at('integer', '12')).toBe(12)
    expect(at('boolean', 'false')).toBe(false)
    expect(at('string[]', 'a')).toEqual(['a'])
    expect(at('date', '2026-01-31T10:00:00Z')).toBe('2026-01-31')
    for (const [type, v] of [
      ['integer', 1.5],
      ['number', 'x'],
      ['number', ''],
      ['string', { $ne: null }],
      ['string', ['a']],
      ['number[]', [1, 'x']],
      ['date', 'yesterday'],
      ['date', '2026-13-45'],
      ['datetime', 5],
    ] as const)
      expect(() => at(type, v), `${type} ${JSON.stringify(v)}`).toThrow(ValidationError)
  })

  it('reads times relative to now', () => {
    expect(at('datetime', 'now-24h')).toBe('2026-01-09T12:00:00.000Z')
    expect(at('date', 'now-1w')).toBe('2026-01-03')
  })

  it('fills defaults and nulls, and asks for what is missing', () => {
    const p = [{ name: 'a', type: 'date', default: 'now' } as const, { name: 'b', type: 'string', optional: true } as const]
    expect(bindArgs(p, {}, NOW)).toEqual({ a: { type: 'date', value: '2026-01-10' }, b: { type: 'string', value: null } })
    expect(() => bindArgs([{ name: 'c', type: 'string' }], {}, NOW)).toThrow(/c is required/)
  })

  it('keeps parameters and placeholders in step', () => {
    const p = { name: 'a', type: 'string' }
    expect(() => checkParams([], 'x {{a}}', NOW)).toThrow(/add it to params/)
    expect(() => checkParams([p], 'x', NOW)).toThrow(/doesn't use/)
    expect(() => checkParams([p, p], '{{a}}', NOW)).toThrow(/twice/)
    expect(() => checkParams([{ ...p, type: 'sql' }], '{{a}}', NOW)).toThrow(/type must be/)
    expect(() => checkParams([{ ...p, type: 'date', default: 'soon' }], '{{a}}', NOW)).toThrow(/must be a date/)
    expect(checkParams([{ ...p, type: 'date', default: 'now-7d' }], '{{a}}', NOW)[0]!.default).toBe('now-7d')
  })
})

describe('queries through a tool', () => {
  const answer: Json = {
    list: [
      { subscription: { id: 's1', plan: { id: 'pro' }, tags: ['a'] }, customer: { email: 'ana@example.com' } },
      { subscription: { id: 's2', plan: { id: 'free' } }, customer: { email: 'bo@example.com' } },
    ],
    next: 'x',
  }
  function withTool(reply: Json = JSON.stringify(answer)) {
    const calls: { employeeId: string; tool: string; args: Record<string, unknown> }[] = []
    const t = setup()
    const dbs = createDatabases({
      records: t.records,
      secrets: t.secrets,
      adapters: [t.adapter],
      clock: new ManualClock(NOW),
      logger: memoryLogger([]),
      callTool: async (employeeId, tool, args) => {
        calls.push({ employeeId, tool, args })
        return reply
      },
    })
    return { dbs, calls }
  }
  const subs = {
    name: 'subs',
    description: 'Subscriptions',
    tool: 'mcp.billing.list',
    query: { filter: { status: '{{status}}', plans: ['{{plan}}'] }, limit: 50 },
    params: [
      { name: 'status', type: 'string', default: 'active' },
      { name: 'plan', type: 'string', optional: true },
    ],
  }

  it('saves the call, fills its arguments, and makes a table of the answer', async () => {
    const { dbs, calls } = withTool()
    const { saved, result } = await dbs.queries.save('emp_ana', subs, SYSTEM)
    expect(saved.data).toMatchObject({ tool: 'mcp.billing.list' })
    expect(saved.data.database).toBeUndefined()
    expect(result.columns.map((c) => c.name)).toEqual([
      'subscription.id',
      'subscription.plan.id',
      'subscription.tags',
      'customer.email',
    ])
    expect(result.rows[1]).toEqual(['s2', 'free', null, 'bo@example.com'])
    // An optional value that isn't given leaves its argument out.
    expect(calls[0]).toEqual({
      employeeId: 'emp_ana',
      tool: 'mcp.billing.list',
      args: { filter: { status: 'active', plans: [] }, limit: 50 },
    })
    await dbs.queries.run('emp_ana', 'subs', { plan: '{"$ne":1}' })
    expect(calls[1]!.args).toEqual({ filter: { status: 'active', plans: ['{"$ne":1}'] }, limit: 50 })
  })

  it('finds the rows, or says where they could be', async () => {
    const save = (reply: Json, more: object = {}) => withTool(reply).dbs.queries.save('emp_ana', { ...subs, ...more }, SYSTEM)
    expect((await save([1, 2])).result.rows).toEqual([[1], [2]])
    expect((await save({ total: 7 })).result).toMatchObject({ columns: [{ name: 'total' }], rows: [[7]] })
    expect((await save({ a: { items: [{ n: 1 }] }, b: [] }, { rows: 'a.items' })).result.rows).toEqual([[1]])
    await expect(save({ a: { items: [] }, b: [] })).rejects.toThrow(/a\.items, b/)
    await expect(save(answer, { rows: 'data' })).rejects.toThrow(/no rows at data: lists in the answer: list/)
    await expect(save('Found 3 subscriptions')).rejects.toThrow(/text, not JSON.*Found 3/)
    expect((await save(answer as unknown as Json)).result.rows).toHaveLength(2)
  })

  it('is of a database or through a tool, not both or neither', async () => {
    const { dbs } = withTool()
    const { tool: _t, ...neither } = subs
    await expect(dbs.queries.save('emp_ana', neither, SYSTEM)).rejects.toThrow(/give one/)
    await expect(dbs.queries.save('emp_ana', { ...subs, database: 'shop' }, SYSTEM)).rejects.toThrow(/give one/)
    await expect(
      dbs.queries.save('emp_ana', { ...subs, query: { '{{status}}': 1 }, params: subs.params.slice(0, 1) }, SYSTEM),
    ).rejects.toThrow(/field name/)
  })
})
