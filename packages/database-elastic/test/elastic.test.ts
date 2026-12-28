import { type Json, ValidationError } from '@mp/core'
import { databaseContract } from '@mp/database/contract'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { elasticDatabase } from '../src/index.ts'
import { parseQuery } from '../src/query.ts'
import { aggregationRows } from '../src/results.ts'

/** A superuser's URL: the tests make an index and logins of their own. */
const ADMIN_URL = process.env.ELASTIC_TEST_URL
const NAME = `mp-dbtest-${process.pid}`
const PASSWORD = 'fake-reader-pass'
const limits = { maxRows: 100, maxBytes: 100_000, timeoutMs: 10_000 }

describe('elastic queries', () => {
  it('reads only searches and ES|QL, on an index', () => {
    const refused: Json[] = [
      { index: '_all', body: {} },
      { index: 'a/_delete_by_query', body: {} },
      { index: 'a', method: 'DELETE' },
      { index: '{{x}}', body: {} },
      { index: 'a', esql: 'FROM a' },
      {},
    ]
    for (const q of refused)
      expect(() => parseQuery(q, { x: { type: 'string', value: 'b' } }, 10), JSON.stringify(q)).toThrow(ValidationError)
  })

  it('keeps an argument out of scripts, but for their params', () => {
    const p = { x: { type: 'string', value: 'v' } } as const
    const script = (s: Json) => parseQuery({ index: 'a', body: { query: { script: { script: s } } } }, p, 10)
    expect(() => script({ source: '{{x}}' })).toThrow(/script/)
    expect(() => script({ source: 'params.x', params: { x: '{{x}}' } })).not.toThrow()
  })

  it('binds ES|QL by name, and caps the size', () => {
    expect(parseQuery({ esql: 'FROM a | WHERE b == {{x}} OR c == {{x}}' }, { x: { type: 'integer', value: 1 } }, 10)).toEqual({
      kind: 'esql',
      query: 'FROM a | WHERE b == ?p1 OR c == ?p1',
      params: [{ p1: 1 }],
    })
    expect(parseQuery({ index: 'a', body: { size: 9999 } }, {}, 10)).toMatchObject({ body: { size: 11 } })
    expect(parseQuery({ index: 'a', body: { aggs: {} } }, {}, 10)).toMatchObject({ body: { size: 0 } })
  })
})

describe('elastic aggregations', () => {
  it('makes a row per innermost bucket', () => {
    const rows = aggregationRows({
      day: {
        buckets: [
          {
            key: 1,
            key_as_string: '2026-01-01',
            doc_count: 3,
            status: {
              buckets: [
                { key: 'paid', doc_count: 2, total: { value: 9 } },
                { key: 'open', doc_count: 1, total: { value: 4 } },
              ],
            },
          },
          { key: 2, key_as_string: '2026-01-02', doc_count: 0, status: { buckets: [] } },
        ],
      },
    })
    expect(rows).toEqual([
      { day: '2026-01-01', status: 'paid', count: 2, total: 9 },
      { day: '2026-01-01', status: 'open', count: 1, total: 4 },
    ])
  })

  it('spreads metrics with parts, single buckets and named ones', () => {
    expect(aggregationRows({ s: { count: 2, min: 1, max: 3 }, p: { values: { '50.0': 2 } } })).toEqual([
      { 's.count': 2, 's.min': 1, 's.max': 3, 'p.50.0': 2 },
    ])
    expect(aggregationRows({ paid: { doc_count: 3, avg: { value: 2 } } })).toEqual([{ 'paid.count': 3, avg: 2 }])
    expect(aggregationRows({ f: { buckets: { a: { doc_count: 1 }, b: { doc_count: 2 } } } })).toEqual([
      { f: 'a', count: 1 },
      { f: 'b', count: 2 },
    ])
  })
})

if (!ADMIN_URL) it.skip('set ELASTIC_TEST_URL for the Elasticsearch database tests', () => {})
else {
  const root = new URL(ADMIN_URL)
  const auth = `Basic ${Buffer.from(`${root.username}:${root.password}`).toString('base64')}`
  const admin = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${root.origin}${path}`, {
      method,
      headers: { authorization: auth, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`)
    return r.json() as Promise<any>
  }
  const urlOf = (user: string) => {
    const u = new URL(ADMIN_URL)
    u.username = user
    u.password = PASSWORD
    return u
  }

  beforeAll(async () => {
    await admin('PUT', `/${NAME}`, {
      settings: { number_of_replicas: 0 },
      mappings: { properties: { id: { type: 'integer' }, status: { type: 'keyword' }, note: { type: 'text' } } },
    })
    for (const id of [1, 2, 3, 4, 5])
      await admin('PUT', `/${NAME}/_doc/${id}?refresh=true`, { id, status: id <= 3 ? 'paid' : 'open', note: 'hello' })
    // One login that may write (the adapter must hold it back), and one that only reads.
    await admin('PUT', `/_security/role/${NAME}`, { cluster: ['monitor'], indices: [{ names: ['*'], privileges: ['all'] }] })
    await admin('PUT', `/_security/role/${NAME}-ro`, {
      cluster: ['monitor'],
      indices: [{ names: [NAME], privileges: ['read', 'view_index_metadata'] }],
    })
    for (const n of [NAME, `${NAME}-ro`]) await admin('PUT', `/_security/user/${n}`, { password: PASSWORD, roles: [n] })
  }, 60_000)
  afterAll(async () => {
    for (const n of [NAME, `${NAME}-ro`]) {
      await admin('DELETE', `/_security/user/${n}`)
      await admin('DELETE', `/_security/role/${n}`)
    }
    await admin('DELETE', `/${NAME}`)
  })

  databaseContract('elastic', async () => {
    const dead = urlOf(NAME)
    dead.port = '1'
    const writes: Json[] = [
      { index: `${NAME}/_delete_by_query`, body: { query: { match_all: {} } } },
      { index: NAME, method: 'DELETE' },
      { esql: `DROP ${NAME}` },
    ]
    return {
      adapter: elasticDatabase(),
      url: urlOf(NAME).toString(),
      password: PASSWORD,
      deadUrl: dead.toString(),
      orders: { name: NAME, field: 'status' },
      all: { index: NAME, body: { sort: ['id'] } },
      byStatus: { index: NAME, body: { _source: ['id'], query: { term: { status: '{{status}}' } } } },
      writes,
      wrong: { index: NAME, body: { query: { nope: {} } } },
      count: async () => (await admin('GET', `/${NAME}/_count`)).count,
    }
  })

  describe('elastic', () => {
    it('runs ES|QL with bound values', async () => {
      const db = elasticDatabase().connect(urlOf(`${NAME}-ro`).toString())
      const r = await db.query({
        ...limits,
        query: { esql: `FROM ${NAME} | WHERE status == {{s}} | STATS n = COUNT(*) BY status` },
        params: { s: { type: 'string', value: 'paid' } },
      })
      expect(r).toMatchObject({
        columns: [
          { name: 'n', type: 'long' },
          { name: 'status', type: 'keyword' },
        ],
        rows: [[3, 'paid']],
      })
    })

    it('tells a login that may write from one that only reads', async () => {
      expect(await elasticDatabase().connect(urlOf(NAME).toString()).check()).toMatchObject({ readOnly: false })
      expect(
        await elasticDatabase()
          .connect(urlOf(`${NAME}-ro`).toString())
          .check(),
      ).toMatchObject({ readOnly: true, warnings: [] })
    })

    it('takes an API key', async () => {
      const key = await admin('POST', '/_security/api_key', { name: NAME })
      const u = `${root.origin}?api_key=${encodeURIComponent(key.encoded)}`
      expect(elasticDatabase().target(u)).toBe(root.host)
      const r = await elasticDatabase()
        .connect(u)
        .query({ ...limits, query: { index: NAME, body: {} } })
      expect(r.rows).toHaveLength(5)
      await admin('DELETE', '/_security/api_key', { ids: [key.id] })
    })
  })
}
