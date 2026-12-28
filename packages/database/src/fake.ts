import { DeniedError, type Json, ValidationError } from '@mp/core'
import { placeholdersIn } from './placeholders.ts'
import { tableOf } from './results.ts'
import type { DatabaseAdapter, DatabaseCheck, DatabaseEngine, QueryInput, SchemaItem } from './types.ts'
import { parseDatabaseUrl } from './url.ts'

export interface FakeDatabaseOptions {
  engine?: DatabaseEngine
  /** Rows by table name. A query is `from <table>`, optionally `where <field> = {{param}}`. */
  tables?: Record<string, Record<string, Json>[]>
  check?: Partial<DatabaseCheck>
}

export interface FakeDatabaseAdapter extends DatabaseAdapter {
  /** Every URL connected to, every query run, and how many connections are open. */
  readonly log: { urls: string[]; queries: QueryInput[]; open: number }
  /** Makes every use fail with this until it is cleared. */
  failure?: Error
}

/** An in-memory database adapter with a tiny query language, for tests. Anything that isn't `from …` is refused as a write. */
export function fakeDatabaseAdapter(o: FakeDatabaseOptions = {}): FakeDatabaseAdapter {
  const tables = o.tables ?? {}
  const log = { urls: [] as string[], queries: [] as QueryInput[], open: 0 }
  const adapter: FakeDatabaseAdapter = {
    engine: o.engine ?? 'postgres',
    log,
    target: (url) => {
      const u = parseDatabaseUrl(url, ['fake:'], 'fake://user:pass@db.example.com/name')
      return `${u.host}${u.pathname}`
    },
    connect(url) {
      log.urls.push(url)
      log.open++
      const alive = () => {
        if (adapter.failure) throw adapter.failure
      }
      return {
        async check() {
          alive()
          return { version: 'Fake 1.0', readOnly: true, warnings: [], ...o.check }
        },
        async schema({ name, search }) {
          alive()
          const items: SchemaItem[] = Object.entries(tables)
            .filter(([n]) => (name ? n === name : !search || n.includes(search)))
            .map(([n, rows]) => ({
              name: n,
              kind: 'table',
              count: rows.length,
              ...(name ? { fields: Object.entries(rows[0] ?? {}).map(([f, v]) => ({ name: f, type: typeof v })) } : {}),
            }))
          return { items, truncated: false }
        },
        async query(input) {
          alive()
          log.queries.push(input)
          const m = /^from (\w+)(?: where (\w+) = \{\{(\w+)\}\})?$/.exec(String(input.query))
          if (!m) throw new DeniedError('only reads are allowed')
          const rows = tables[m[1]!]
          if (!rows) throw new ValidationError(`table ${m[1]} does not exist`)
          const missing = placeholdersIn(input.query).find((n) => !input.params?.[n])
          if (missing) throw new ValidationError(`the query uses {{${missing}}}, which is not one of its parameters`)
          return tableOf(m[2] ? rows.filter((r) => r[m[2]!] === input.params![m[3]!]!.value) : rows, input)
        },
        async close() {
          log.open--
        },
      }
    },
  }
  return adapter
}
