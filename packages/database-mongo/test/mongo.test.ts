import { DeniedError, type Json, ValidationError } from '@mp/core'
import type { DatabaseConnection } from '@mp/database'
import { databaseContract } from '@mp/database/contract'
import { BSON, MongoClient } from 'mongodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mongoDatabase } from '../src/index.ts'
import { parseQuery, plain } from '../src/query.ts'

/** An admin's URL without a database: the tests make one of their own. */
const ADMIN_URL = process.env.MONGO_TEST_URL
const NAME = `mp_dbtest_${process.pid}`
const PASSWORD = 'fake-reader-pass'
const limits = { maxRows: 100, maxBytes: 100_000, timeoutMs: 10_000 }

describe('mongo queries', () => {
  it('refuses writes and server-side code at any depth', () => {
    const stages: Json[] = [
      { $out: 'x' },
      { $merge: { into: 'x' } },
      { $facet: { a: [{ $match: { $where: 'true' } }] } },
      { $set: { a: { $function: { body: 'x', args: [], lang: 'js' } } } },
      { $currentOp: {} },
    ]
    for (const stage of stages) expect(() => parseQuery({ collection: 'a', aggregate: [stage] }, {})).toThrow(DeniedError)
  })

  it('keeps an argument a value', () => {
    const q = { collection: 'a', find: { x: '{{v}}' } }
    expect(() => parseQuery(q, { v: { type: 'string', value: '$secret' } })).toThrow(/can't start with/)
    expect(() => parseQuery({ collection: '{{v}}', find: {} }, { v: { type: 'string', value: 'users' } })).toThrow(/can't name/)
    const at = '2026-01-02T00:00:00.000Z'
    expect(parseQuery(q, { v: { type: 'datetime', value: at } })).toMatchObject({ filter: { x: new Date(at) } })
    expect(parseQuery(q, { v: { type: 'string[]', value: ['a'] } })).toMatchObject({ filter: { x: ['a'] } })
  })

  it('reads extended JSON, and says what is wrong with a query', () => {
    const id = '65a000000000000000000001'
    const q = parseQuery(`{"collection":"a","find":{"_id":{"$oid":"${id}"}}}`, {})
    expect((q as unknown as { filter: { _id: BSON.ObjectId } }).filter._id.toString()).toBe(id)
    expect(() => parseQuery('db.a.find()', {})).toThrow(/must be JSON/)
    expect(() => parseQuery({ collection: 'a' }, {})).toThrow(/one of find/)
    expect(() => parseQuery({ collection: 'a', count: {}, limit: 1 }, {})).toThrow(/can't be used with count/)
    expect(() => parseQuery({ collection: 'system.users', find: {} }, {})).toThrow(ValidationError)
  })

  it('gives plain values', () => {
    expect(
      plain({
        l: BSON.Long.fromString('9007199254740993'),
        d: BSON.Decimal128.fromString('1.5'),
        t: new Date(0),
        n: [undefined, Number.NaN],
      }),
    ).toEqual({ l: '9007199254740993', d: 1.5, t: '1970-01-01T00:00:00.000Z', n: [null, 'NaN'] })
  })

  it('shows several hosts by the first, and needs a database', () => {
    expect(mongoDatabase().target('mongodb://u:p@a:1,b:2/shop?replicaSet=r')).toBe('a:1/shop')
    expect(() => mongoDatabase().target('mongodb://u:p@a')).toThrow(/name a database/)
  })
})

if (!ADMIN_URL) it.skip('set MONGO_TEST_URL for the MongoDB database tests', () => {})
else {
  const admin = new MongoClient(ADMIN_URL)
  const url = new URL(ADMIN_URL)
  url.username = NAME
  url.password = PASSWORD
  url.pathname = `/${NAME}`
  url.search = ''

  beforeAll(async () => {
    const db = admin.db(NAME)
    await db.collection('orders').insertMany(
      [1, 2, 3, 4, 5].map((id) => ({
        id,
        status: id <= 3 ? 'paid' : 'open',
        customer: { name: 'Ana' },
        at: new Date(id * 1e6),
      })),
    )
    // A login that may write: the adapter must hold it back.
    await db.command({ createUser: NAME, pwd: PASSWORD, roles: ['readWrite'] })
    await db.command({ createUser: `${NAME}_ro`, pwd: PASSWORD, roles: ['read'] })
  })
  afterAll(async () => {
    const db = admin.db(NAME)
    await db.command({ dropAllUsersFromDatabase: 1 })
    await db.dropDatabase()
    await admin.close()
  })

  databaseContract('mongo', async () => {
    const dead = new URL(url)
    dead.port = '1'
    const writes: Json[] = [
      { collection: 'orders', aggregate: [{ $match: {} }, { $out: 'orders' }] },
      { collection: 'orders', aggregate: [{ $merge: 'copy' }] },
      { collection: 'orders', find: { $where: 'sleep(1) || true' } },
      { collection: 'orders', deleteMany: {} },
      { collection: 'orders', find: {}, insertOne: {} },
    ]
    return {
      adapter: mongoDatabase(),
      url: url.toString(),
      password: PASSWORD,
      deadUrl: dead.toString(),
      orders: { name: 'orders', field: 'customer.name' },
      all: { collection: 'orders', find: {} },
      byStatus: { collection: 'orders', find: { status: '{{status}}' }, projection: { _id: 0, id: 1 } },
      writes,
      wrong: { collection: 'orders', find: { $nope: 1 } },
      count: () => admin.db(NAME).collection('orders').countDocuments(),
    }
  })

  describe('mongo', () => {
    let db: DatabaseConnection
    beforeAll(() => {
      db = mongoDatabase().connect(url.toString())
    })
    afterAll(() => db.close())

    it('aggregates, counts and lists distinct values', async () => {
      const group = { $group: { _id: '$status', n: { $sum: 1 } } }
      const r = await db.query({ ...limits, query: { collection: 'orders', aggregate: [group, { $sort: { _id: 1 } }] } })
      expect(r).toMatchObject({
        columns: [{ name: '_id' }, { name: 'n' }],
        rows: [
          ['open', 2],
          ['paid', 3],
        ],
      })
      expect((await db.query({ ...limits, query: { collection: 'orders', count: { status: 'paid' } } })).rows).toEqual([[3]])
      const d = await db.query({ ...limits, query: { collection: 'orders', distinct: 'status' } })
      expect(d.rows.flat().sort()).toEqual(['open', 'paid'])
    })

    it('warns about a login that may write, not about one that only reads', async () => {
      expect(await db.check()).toMatchObject({ readOnly: false, warnings: [expect.stringContaining('may write')] })
      const ro = new URL(url)
      ro.username = `${NAME}_ro`
      const reader = mongoDatabase().connect(ro.toString())
      expect(await reader.check()).toMatchObject({ readOnly: true, warnings: [] })
      await reader.close()
    })
  })
}
