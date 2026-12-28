/**
 * The database contract. Every `DatabaseAdapter` must pass it, against a database holding five orders:
 * `id` 1 to 5, `status` `paid` for the first three and `open` for the others.
 */
import { DeniedError, isMpError, UnavailableError, ValidationError } from '@mp/core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DatabaseAdapter, DatabaseConnection, DatabaseQuery } from './types.ts'

export interface DatabaseContractSetup {
  adapter: DatabaseAdapter
  url: string
  /** The password in `url`. */
  password: string
  /** A URL nothing listens on, with the same password in it. */
  deadUrl: string
  /** The schema name of the orders, and a field it lists. */
  orders: { name: string; field: string }
  /** All orders, one row each. */
  all: DatabaseQuery
  /** The ids of the orders of status `{{status}}`, one row each, in the first column. */
  byStatus: DatabaseQuery
  /** Queries that would change something, or run code on the server. */
  writes: DatabaseQuery[]
  /** A query the database can't run. */
  wrong: DatabaseQuery
  /** How many orders there are now, read past the adapter. */
  count(): Promise<number>
  cleanup?(): Promise<void>
}

const limits = { maxRows: 100, maxBytes: 100_000, timeoutMs: 10_000 }

export function databaseContract(name: string, setup: () => Promise<DatabaseContractSetup>) {
  describe(`database contract: ${name}`, () => {
    let s: DatabaseContractSetup
    let db: DatabaseConnection

    beforeAll(async () => {
      s = await setup()
      db = s.adapter.connect(s.url)
    }, 60_000)
    afterAll(async () => {
      await db?.close()
      await s?.cleanup?.()
    })
    const byStatus = (value: string) =>
      db.query({ ...limits, query: s.byStatus, params: { status: { type: 'string', value } } }).then((r) => r.rows)

    it('says where a URL points, without the credentials', () => {
      expect(s.adapter.target(s.url)).not.toContain(s.password)
      const login = `x:${s.password}`
      const bad = `nonsense://${login}@db.example.com`
      expect(() => s.adapter.target(bad)).toThrow(ValidationError)
      expect(() => s.adapter.target(bad)).not.toThrow(s.password)
    })

    it('checks the connection', async () => {
      expect((await db.check()).version).toMatch(/\d/)
    })

    it('lists what is there, filters it, and describes one', async () => {
      expect((await db.schema({ timeoutMs: 10_000 })).items.length).toBeGreaterThan(0)
      // Asked for by name: a server shared with other tests may hold more than one listing shows.
      const found = await db.schema({ search: s.orders.name, timeoutMs: 10_000 })
      expect(found.items.map((i) => i.name)).toContain(s.orders.name)
      expect((await db.schema({ search: 'zzz-nothing', timeoutMs: 10_000 })).items).toEqual([])
      const one = await db.schema({ name: s.orders.name, timeoutMs: 10_000 })
      expect(one.items[0]!.fields!.map((f) => f.name)).toContain(s.orders.field)
    })

    it('answers with a table', async () => {
      const r = await db.query({ ...limits, query: s.all })
      expect(r.rows).toHaveLength(5)
      expect(r.truncated).toBe(false)
      for (const row of r.rows) expect(row).toHaveLength(r.columns.length)
    })

    it('stops at the row and byte limits, and says so', async () => {
      expect(await db.query({ ...limits, maxRows: 2, query: s.all })).toMatchObject({ truncated: true, rows: { length: 2 } })
      const small = await db.query({ ...limits, maxBytes: 5, query: s.all })
      expect(small).toMatchObject({ truncated: true, rows: [] })
    })

    it('fills placeholders with values that stay values', async () => {
      expect(await byStatus('paid')).toHaveLength(3)
      expect(await byStatus('open')).toHaveLength(2)
      for (const hostile of [
        `paid' or '1'='1`,
        `paid"; drop table orders; --`,
        '{"$ne":null}',
        '*',
        'paid OR open',
        '{{status}}',
      ])
        expect(await byStatus(hostile), hostile).toEqual([])
      expect(await s.count()).toBe(5)
    })

    it('refuses a placeholder without a value', async () => {
      await expect(db.query({ ...limits, query: s.byStatus })).rejects.toBeInstanceOf(ValidationError)
    })

    it('never writes', async () => {
      for (const query of s.writes)
        await expect(db.query({ ...limits, query }), JSON.stringify(query)).rejects.toSatisfy(
          (e) => e instanceof DeniedError || e instanceof ValidationError,
        )
      expect(await s.count()).toBe(5)
    })

    it('explains a wrong query, and works afterwards', async () => {
      await expect(db.query({ ...limits, query: s.wrong })).rejects.toBeInstanceOf(ValidationError)
      expect(await byStatus('paid')).toHaveLength(3)
    })

    it('stops when it is aborted, and works afterwards', async () => {
      const reason = new Error('cancelled')
      await expect(db.query({ ...limits, query: s.all, signal: AbortSignal.abort(reason) })).rejects.toBe(reason)
      expect(await byStatus('paid')).toHaveLength(3)
    })

    it('runs queries side by side', async () => {
      const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => byStatus(i % 2 ? 'paid' : 'open')))
      expect(rs.map((r) => r.length)).toEqual(Array.from({ length: 12 }, (_, i) => (i % 2 ? 3 : 2)))
    })

    it('says a database is unavailable without its password', async () => {
      const dead = s.adapter.connect(s.deadUrl)
      const err = await dead.query({ ...limits, timeoutMs: 8000, query: s.all }).catch((e) => e)
      await dead.close()
      expect(isMpError(err)).toBe(true)
      expect(err).toBeInstanceOf(UnavailableError)
      expect(err.message).not.toContain(s.password)
    })
  })
}
