import { DeniedError, errorMessage, isMpError, type Json, UnavailableError, ValidationError } from '@mp/core'
import {
  bindText,
  type DatabaseAdapter,
  type DatabaseCheck,
  type DatabaseConnection,
  parseDatabaseUrl,
  type QueryInput,
  type QueryResult,
  RowLimiter,
  timedOut,
  within,
} from '@mp/database'
import pg from 'pg'
import Cursor from 'pg-cursor'
import { readSchema } from './schema.ts'
import { resultTypes, typeName } from './values.ts'

/** Connections to one database at most, and how long an unused one is kept. */
const POOL_SIZE = 4
const IDLE_MS = 60_000
const CONNECT_MS = 10_000
/** Rows read from the cursor at a time. */
const BATCH = 200

const EXAMPLE = 'postgres://user:pass@db.example.com:5432/database'
const parse = (url: string) => parseDatabaseUrl(url, ['postgres:', 'postgresql:'], EXAMPLE)

/** Roles that reach the server's files or shell: a read-only transaction doesn't hold them. */
const SERVER_ROLES = ['pg_execute_server_program', 'pg_write_server_files', 'pg_read_server_files']

function typed(err: unknown, timeoutMs: number): unknown {
  if (isMpError(err) || !(err instanceof Error)) return err
  const { code, hint, position } = err as Error & { code?: string; hint?: string; position?: string }
  if (code === '57014') return timedOut(timeoutMs)
  if (code === '25006') return new DeniedError(`only reads are allowed: ${err.message}`)
  // SQLSTATEs of a query the server took and refused; without one (or for these classes) it's the connection.
  if (code && /^[0-9A-Z]{5}$/.test(code) && !/^(08|28|3D|53|57|58|XX)/.test(code)) {
    const at = position ? ` (at character ${position})` : ''
    return new ValidationError(`${err.message}${at}${hint ? `. Hint: ${hint}` : ''}`)
  }
  return new UnavailableError(`the database did not answer: ${errorMessage(err)}`)
}

class PostgresConnection implements DatabaseConnection {
  private readonly pool: pg.Pool

  constructor(url: string) {
    this.pool = new pg.Pool({
      connectionString: url,
      max: POOL_SIZE,
      idleTimeoutMillis: IDLE_MS,
      connectionTimeoutMillis: CONNECT_MS,
      application_name: 'vegan (read-only)',
      allowExitOnIdle: true,
    })
    // An idle connection the server closed: the pool replaces it. Without a listener it would end the process.
    this.pool.on('error', () => {})
  }

  /**
   * Runs `fn` in a read-only transaction that is always rolled back. A connection whose use failed is thrown away; any
   * other leaves nothing behind for the next user (settings, advisory locks, temporary tables).
   */
  private async reading<T>(timeoutMs: number, signal: AbortSignal | undefined, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    signal?.throwIfAborted()
    let client: pg.PoolClient
    try {
      client = await this.pool.connect()
    } catch (err) {
      throw typed(err, timeoutMs)
    }
    let released = false
    const release = (destroy: boolean) => {
      if (released) return
      released = true
      client.off('error', ignore)
      client.release(destroy)
    }
    // Checked out, its errors are the client's own: the query in progress fails with them.
    const ignore = () => {}
    client.on('error', ignore)
    const run = async () => {
      await client.query(`begin transaction read only; set local statement_timeout = ${Math.round(timeoutMs)}`)
      const out = await fn(client)
      await client.query('rollback')
      await client.query('discard all')
      return out
    }
    try {
      // The server stops the statement itself; the extra time is for its error to arrive.
      const out = await within(run(), timeoutMs + 2000, signal, () => release(true))
      release(false)
      return out
    } catch (err) {
      release(true)
      throw typed(err, timeoutMs)
    }
  }

  check(): Promise<DatabaseCheck> {
    return this.reading(CONNECT_MS, undefined, async (c) => {
      const one = async (sql: string, values: unknown[] = []) => (await c.query(sql, values)).rows[0]
      const { version } = await one("select 'PostgreSQL ' || current_setting('server_version') as version")
      const timescale = await one("select extversion as v from pg_extension where extname = 'timescaledb'")
      const role = await one(
        `select r.rolsuper as super, exists (
           select 1 from pg_roles s where s.rolname = any($1) and pg_has_role(current_user, s.oid, 'member')) as server
         from pg_roles r where r.rolname = current_user`,
        [SERVER_ROLES],
      )
      if (role?.super || role?.server)
        throw new DeniedError(
          'this login is a superuser (or may reach the server’s files and programs), which a read-only transaction does not hold back: use a login that can only read',
        )
      const { writes } = await one(
        `select count(*)::int as writes from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where c.relkind in ('r', 'p') and n.nspname !~ '^(pg_|_timescaledb_)' and n.nspname <> 'information_schema'
           and has_table_privilege(c.oid, 'insert, update, delete, truncate')`,
      )
      return {
        version: `${version}${timescale ? `, TimescaleDB ${timescale.v}` : ''}`,
        readOnly: writes === 0,
        warnings: writes
          ? [
              `This login may change ${writes} ${writes === 1 ? 'table' : 'tables'}. One that only reads has select and nothing else: grant pg_read_all_data, or select on the tables it needs.`,
            ]
          : [],
      }
    })
  }

  schema: DatabaseConnection['schema'] = (input) => this.reading(input.timeoutMs, input.signal, (c) => readSchema(c, input))

  async query(input: QueryInput): Promise<QueryResult> {
    if (typeof input.query !== 'string' || !input.query.trim())
      throw new ValidationError('the query must be one SQL statement, as text')
    // In the extended protocol COPY has no rows to give, and the cursor couldn't end it.
    if (/^(\s|--[^\n]*\n|\/\*[\s\S]*?\*\/|\()*copy\b/i.test(input.query))
      throw new DeniedError('only reads are allowed: use SELECT, not COPY')
    if (/'\s*\{\{[^{}]*\}\}\s*'/.test(input.query))
      throw new ValidationError("a placeholder is a value already: write {{name}} without quotes, and add '%' with ||")
    const { text, values } = bindText(input.query, input.params ?? {}, (n) => `$${n}`)
    return this.reading(input.timeoutMs, input.signal, async (client) => {
      // A cursor uses the extended protocol: one statement, so nothing can follow a `commit;`.
      const cursor = client.query(new Cursor<Json[]>(text, values, { rowMode: 'array', types: resultTypes as never }))
      const limiter = new RowLimiter(input)
      let columns: QueryResult['columns'] = []
      const next = () =>
        new Promise<Json[][]>((resolve, reject) =>
          cursor.read(Math.min(BATCH, input.maxRows + 1 - limiter.rows.length), (err, rows, result) => {
            if (err) return reject(err)
            // A read after the last row comes without the result.
            if (result?.fields)
              columns = result.fields.map((f) => {
                const type = typeName(f.dataTypeID)
                return { name: f.name, ...(type ? { type } : {}) }
              })
            resolve(rows)
          }),
        )
      for (let rows = await next(); rows.length; rows = await next()) if (!rows.every((r) => limiter.add(r))) break
      await cursor.close()
      return { columns, rows: limiter.rows, truncated: limiter.truncated }
    })
  }

  async close() {
    await this.pool.end()
  }
}

/** Postgres and TimescaleDB. Every query is one statement in a read-only transaction that is rolled back. */
export function postgresDatabase(): DatabaseAdapter {
  return {
    engine: 'postgres',
    target(url) {
      const u = parse(url)
      if (u.pathname.length < 2) throw new ValidationError(`the connection URL must name a database, like ${EXAMPLE}`)
      return `${u.hostname}:${u.port || 5432}${u.pathname}`
    },
    connect: (url) => new PostgresConnection(url),
  }
}
