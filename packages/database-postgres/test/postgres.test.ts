import { DeniedError, LimitError, ValidationError } from '@mp/core'
import type { DatabaseConnection } from '@mp/database'
import { databaseContract } from '@mp/database/contract'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { exactNumber, resultTypes } from '../src/values.ts'
import { postgresDatabase } from '../src/index.ts'

/** A superuser's URL (the tests make a schema and a login of their own): the harness's test database, or a Timescale one. */
const ADMIN_URL = process.env.TIMESCALE_TEST_URL ?? process.env.DATABASE_URL
const NAME = `mp_dbtest_${process.pid}`
const PASSWORD = 'fake-reader-pass'
const limits = { maxRows: 100, maxBytes: 100_000, timeoutMs: 10_000 }

describe('postgres values', () => {
  const read = (oid: number, text: string) => resultTypes.getTypeParser(oid)(text)

  it('gives numbers only when they are exact', () => {
    expect(exactNumber('42')).toBe(42)
    expect(exactNumber('-12.50')).toBe(-12.5)
    expect(exactNumber('9007199254740993')).toBe('9007199254740993')
    expect(exactNumber('0.12345678901234567890')).toBe('0.12345678901234567890')
    expect(exactNumber('NaN')).toBe('NaN')
  })

  it('gives ISO times, and text for what has no JSON', () => {
    expect(read(1184, '2026-01-02 03:04:05.678+02')).toBe('2026-01-02T01:04:05.678Z')
    expect(read(1184, 'infinity')).toBe('infinity')
    expect(read(1114, '2026-01-02 03:04:05')).toBe('2026-01-02T03:04:05')
    expect(read(1186, '1 day')).toBe('1 day')
    expect(read(1009, '{a,b}')).toEqual(['a', 'b'])
    expect(read(3802, '{"a":1}')).toEqual({ a: 1 })
  })
})

describe('postgres URLs', () => {
  it('needs a database', () => {
    expect(() => postgresDatabase().target('postgres://u:p@host')).toThrow(/name a database/)
    expect(postgresDatabase().target('postgres://u:p@host/shop?sslmode=require')).toBe('host:5432/shop')
  })
})

if (!ADMIN_URL) it.skip('set DATABASE_URL or TIMESCALE_TEST_URL for the Postgres database tests', () => {})
else {
  const admin = new pg.Pool({ connectionString: ADMIN_URL, max: 2 })
  const readerUrl = (() => {
    const u = new URL(ADMIN_URL)
    u.username = NAME
    u.password = PASSWORD
    u.searchParams.set('options', `-c search_path=${NAME}`)
    return u.toString()
  })()

  beforeAll(async () => {
    await admin.query(`
      create schema ${NAME};
      create table ${NAME}.orders (id int primary key, status text not null, total numeric, at timestamptz);
      comment on table ${NAME}.orders is 'What customers bought';
      insert into ${NAME}.orders select i, case when i <= 3 then 'paid' else 'open' end, i * 1.5, '2026-01-01Z' from generate_series(1, 5) i;
      create role ${NAME} login password '${PASSWORD}';
      grant usage on schema ${NAME} to ${NAME};
      -- More than a reader should have: the transaction must hold it back.
      grant all on ${NAME}.orders to ${NAME};
    `)
  })
  afterAll(async () => {
    await admin.query(`drop schema ${NAME} cascade; drop owned by ${NAME}; drop role ${NAME}`)
    await admin.end()
  })

  databaseContract('postgres', async () => {
    const dead = new URL(readerUrl)
    dead.port = '1'
    return {
      adapter: postgresDatabase(),
      url: readerUrl,
      password: PASSWORD,
      deadUrl: dead.toString(),
      orders: { name: `${NAME}.orders`, field: 'status' },
      all: 'select * from orders order by id',
      byStatus: 'select id from orders where status = {{status}}',
      writes: [
        'delete from orders',
        'commit; delete from orders',
        'with d as (delete from orders returning id) select * from d',
        'do $$ begin delete from orders; end $$',
        'do $$ begin commit; delete from orders; end $$',
        "select set_config('transaction_read_only', 'off', true); delete from orders",
        'set transaction read write; delete from orders',
        "copy orders to program 'true'",
        '/* x */ copy (select 1) to stdout',
        'create table t (a int)',
        'explain analyze delete from orders',
        '',
      ],
      wrong: 'select nope from orders',
      count: async () => (await admin.query(`select count(*)::int as n from ${NAME}.orders`)).rows[0].n,
    }
  })

  describe('postgres', () => {
    let db: DatabaseConnection
    beforeAll(() => {
      db = postgresDatabase().connect(readerUrl)
    })
    afterAll(() => db.close())
    const run = (query: string, params = {}) => db.query({ ...limits, query, params })

    it('gives typed columns and JSON values', async () => {
      const r = await run('select id, total, at, null as none from orders where id = 1')
      expect(r.columns.map((c) => c.type)).toEqual(['int4', 'numeric', 'timestamptz', 'text'])
      expect(r.rows).toEqual([[1, 1.5, '2026-01-01T00:00:00.000Z', null]])
    })

    it('binds lists, dates and missing optional values', async () => {
      expect(
        (await run('select id from orders where id = any({{ids}}) order by 1', { ids: { type: 'number[]', value: [1, 4] } }))
          .rows,
      ).toEqual([[1], [4]])
      const optional = 'select count(*) from orders where ({{status}}::text is null or status = {{status}}) and at >= {{from}}'
      const from = { type: 'datetime', value: '2025-12-31T00:00:00.000Z' }
      expect((await run(optional, { from, status: { type: 'string', value: null } })).rows).toEqual([[5]])
      expect((await run(optional, { from, status: { type: 'string', value: 'open' } })).rows).toEqual([[2]])
      await expect(run("select 1 where 'a' = '{{x}}'", { x: { type: 'string', value: 'a' } })).rejects.toThrow(/without quotes/)
    })

    it('leaves nothing behind: a lock, a setting, a commit', async () => {
      await run('select pg_advisory_lock(4242)')
      await run('set default_transaction_read_only = off')
      await run('set session characteristics as transaction read write')
      await run('commit')
      await expect(run('delete from orders')).rejects.toBeInstanceOf(DeniedError)
      const { rows } = await admin.query("select count(*)::int as n from pg_locks where locktype = 'advisory' and objid = 4242")
      expect(rows[0].n).toBe(0)
    })

    it('stops a slow query, on the server too', async () => {
      await expect(db.query({ ...limits, timeoutMs: 300, query: 'select pg_sleep(30)' })).rejects.toBeInstanceOf(LimitError)
      const { rows } = await admin.query(
        "select count(*)::int as n from pg_stat_activity where query like 'select pg_sleep(30)%' and state = 'active'",
      )
      expect(rows[0].n).toBe(0)
    })

    it('says where a query is wrong', async () => {
      await expect(run('select statsu from orders')).rejects.toThrow(/character 8.*Hint/)
      await expect(run('select statsu from orders')).rejects.toBeInstanceOf(ValidationError)
    })

    it('warns about a login that may write, and refuses a superuser', async () => {
      const c = await db.check()
      expect(c.readOnly).toBe(false)
      expect(c.warnings[0]).toMatch(/may change 1 table\b/)
      const root = postgresDatabase().connect(ADMIN_URL)
      await expect(root.check()).rejects.toBeInstanceOf(DeniedError)
      await root.close()
    })

    it('describes a table', async () => {
      const { items } = await db.schema({ name: 'orders', timeoutMs: 5000 })
      const mine = items.find((i) => i.name === `${NAME}.orders`)!
      expect(mine.description).toBe('What customers bought')
      expect(mine.fields).toContainEqual({ name: 'status', type: 'text', note: 'not null' })
      expect(mine.indexes!.join()).toContain('PRIMARY KEY (id)')
    })

    it('knows a hypertable, and hides its chunks', async (t) => {
      const { rows } = await admin.query("select 1 from pg_available_extensions where name = 'timescaledb'")
      if (!rows.length) return t.skip()
      await admin.query('create extension if not exists timescaledb')
      await admin.query(`create table ${NAME}.ticks (at timestamptz not null, v int)`)
      await admin.query(`select create_hypertable('${NAME}.ticks', 'at')`)
      await admin.query(`insert into ${NAME}.ticks values ('2026-01-01', 1), ('2026-03-01', 2)`)
      await admin.query(`grant select on ${NAME}.ticks to ${NAME}`)
      const { items } = await db.schema({ timeoutMs: 5000 })
      expect(items.find((i) => i.name === `${NAME}.ticks`)?.kind).toBe('hypertable')
      expect(items.some((i) => i.name.includes('chunk'))).toBe(false)
      expect(
        (await run("select public.time_bucket('1 month', at) as m, sum(v) from ticks group by 1 order by 1")).rows,
      ).toHaveLength(2)
      expect((await db.check()).version).toMatch(/TimescaleDB \d/)
    })
  })
}
