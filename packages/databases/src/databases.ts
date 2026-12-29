import {
  type Clock,
  ConflictError,
  DeniedError,
  type EventBus,
  errorMessage,
  type Json,
  type Logger,
  newId,
  NotFoundError,
  ValidationError,
} from '@mp/core'
import type {
  BoundParams,
  DatabaseAdapter,
  DatabaseCheck,
  DatabaseConnection,
  DatabaseEngine,
  DatabaseQuery,
  DatabaseSchema,
  QueryResult,
} from '@mp/database'
import type { Records } from '@mp/records'
import type { SecretScope, SecretStore } from '@mp/secrets'
import type { Actor, StoredRecord } from '@mp/store'
import { argsOf, bindArgs, checkParams } from './params.ts'
import { toolArguments, toolTable } from './tool-rows.ts'
import {
  DATABASE_KIND,
  type DatabaseData,
  databaseKind,
  type QueryParam,
  SAVED_QUERY_KIND,
  type SavedQueryData,
  savedQueryKind,
} from './schema.ts'

/** Limits of one query: what is used when none is asked for, and the most that can be. */
export const QUERY_LIMITS = {
  rows: { default: 100, max: 5000 },
  seconds: { default: 15, max: 60 },
  bytes: 1024 * 1024,
  /** Tools answer slower than databases. */
  toolSeconds: 30,
}
const NAME_RE = /^[a-z0-9](?:[a-z0-9_-]{0,58}[a-z0-9])?$/
/** The secret holding a database's URL, in a scope of its own: nothing else resolves it. */
const URL_SECRET = 'DATABASE_URL'
const urlScope = (id: string): SecretScope => ({ type: 'tool', name: `database:${id}` })

/** The engine a URL is for, by its protocol. */
const PROTOCOLS: Record<string, DatabaseEngine> = {
  postgres: 'postgres',
  postgresql: 'postgres',
  redis: 'redis',
  rediss: 'redis',
  mongodb: 'mongo',
  'mongodb+srv': 'mongo',
  http: 'elastic',
  https: 'elastic',
}

export type DatabaseRecord = StoredRecord<DatabaseData>
export type SavedQuery = StoredRecord<SavedQueryData>

export interface RunLimits {
  maxRows?: number
  timeoutSeconds?: number
  signal?: AbortSignal
}

export interface SaveQueryInput {
  name: string
  description: string
  /** The database it is for; or `tool`. */
  database?: string
  /** The tool it calls, with `query` as its arguments. */
  tool?: string
  /** For a tool: where the rows are in its answer. */
  rows?: string
  query: DatabaseQuery
  params?: unknown
  /** Values to try it with, for parameters without a default. */
  args?: Record<string, unknown>
}

export interface DatabasesDeps {
  records: Records
  secrets: SecretStore
  adapters: DatabaseAdapter[]
  /**
   * Calls a tool as the employee, for queries that read through one. It refuses any that isn't the employee's or doesn't
   * only read. Without it, queries are of databases only.
   */
  callTool?: (
    employeeId: string,
    tool: string,
    args: Record<string, unknown>,
    opts: { timeoutMs: number; signal?: AbortSignal },
  ) => Promise<Json>
  clock: Clock
  logger: Logger
  bus?: EventBus
}

export interface Databases {
  list(employeeId: string): Promise<DatabaseRecord[]>
  /** Connects first, and keeps nothing when that fails or the login may write. */
  create(
    input: { employeeId: string; name: string; url: string; description?: string; engine?: string },
    actor: Actor,
  ): Promise<{ database: DatabaseRecord; warnings: string[] }>
  /** A new URL is tried like a first one, and stays with the same engine: the saved queries are in its language. */
  update(
    id: string,
    patch: { description?: string; url?: string },
    actor: Actor,
  ): Promise<{ database: DatabaseRecord; warnings: string[] }>
  /** Connects with a URL and keeps nothing: what `create` would find. Throws what went wrong. */
  test(input: { url: string; engine?: string }): Promise<DatabaseCheck>
  /** Connects anew. Throws what went wrong. */
  check(id: string): Promise<DatabaseCheck>
  /** Its URL goes with it. Saved queries stay, for a database set up again under its name. */
  remove(id: string, actor: Actor): Promise<void>

  schema(
    employeeId: string,
    name: string,
    input?: { name?: string; search?: string; signal?: AbortSignal },
  ): Promise<DatabaseSchema>
  query(employeeId: string, name: string, query: DatabaseQuery, limits?: RunLimits): Promise<QueryResult>

  queries: {
    /** The employee's saved queries whose name, description or database contains every word. */
    search(employeeId: string, text?: string): Promise<SavedQuery[]>
    /** Runs it once, then keeps it: under a name that is taken, as its next revision. */
    save(
      employeeId: string,
      input: SaveQueryInput,
      actor: Actor,
      signal?: AbortSignal,
    ): Promise<{ saved: SavedQuery; result: QueryResult }>
    run(
      employeeId: string,
      name: string,
      args?: Record<string, unknown>,
      limits?: RunLimits,
    ): Promise<{ saved: SavedQuery; args: Record<string, Json>; result: QueryResult }>
    remove(employeeId: string, name: string, actor: Actor): Promise<void>
    /** One saved query, `NotFoundError` without it. */
    get(employeeId: string, name: string): Promise<SavedQuery>
    /** Throws `ValidationError` for values these parameters don't take. */
    check(params: QueryParam[], args: Record<string, unknown>): void
    /** Runs a copy of a saved query (a published artifact keeps the one it was published with). */
    runCopy(
      employeeId: string,
      q: Pick<SavedQueryData, 'database' | 'tool' | 'rows' | 'query' | 'params'>,
      args: Record<string, unknown>,
      limits?: RunLimits,
    ): Promise<QueryResult>
  }
  close(): Promise<void>
}

const keyOf = (employeeId: string, name: string) => `${employeeId}:${name}`

function checkName(name: unknown, what: string): string {
  if (typeof name !== 'string' || !NAME_RE.test(name))
    throw new ValidationError(`${what} must be lowercase letters, digits, - and _ (at most 60)`)
  return name
}

const within = (v: number | undefined, { default: usual, max }: { default: number; max: number }) =>
  v === undefined || !Number.isFinite(v) ? usual : Math.min(Math.max(1, Math.floor(v)), max)

/** Refuses a login that may write, so reading only never rests on the harness alone. */
function assertReadOnly(check: DatabaseCheck) {
  if (check.readOnly === false) throw new DeniedError(`only read-only logins are accepted. ${check.warnings.join(' ')}`)
}

export function createDatabases(d: DatabasesDeps): Databases {
  const { records, secrets, clock } = d
  const log = d.logger.child({ component: 'databases' })
  for (const kind of [databaseKind, savedQueryKind]) if (!records.kinds.has(kind.kind)) records.kinds.define(kind)
  const adapters = new Map(d.adapters.map((a) => [a.engine, a]))
  /** Open connections by database id. `ready` is the check every new one starts with. */
  const open = new Map<string, { urlRef: string; connection: DatabaseConnection; ready: Promise<DatabaseCheck> }>()

  const drop = (id: string) => {
    const c = open.get(id)
    open.delete(id)
    c?.connection
      .close()
      .catch((err) => log.warn('a database connection did not close', { databaseId: id, err: errorMessage(err) }))
  }
  const off = d.bus?.subscribe<{ kind: string; id: string; op: string }>('record.changed', ({ payload: p }) => {
    if (p.kind === DATABASE_KIND && p.op === 'delete') drop(p.id)
  })

  const adapterFor = (engine: DatabaseEngine): DatabaseAdapter => {
    const a = adapters.get(engine)
    if (!a) throw new ValidationError(`${engine} databases are not supported here`)
    return a
  }

  const engineOf = (url: unknown, given?: string): DatabaseEngine => {
    if (typeof url !== 'string' || !url.trim()) throw new ValidationError('the connection URL is missing')
    if (given !== undefined && !adapters.has(given as DatabaseEngine))
      throw new ValidationError(`engine must be one of ${[...adapters.keys()].join(', ')}`)
    const engine = given ?? PROTOCOLS[url.split('://')[0]!.toLowerCase()]
    if (!engine)
      throw new ValidationError(
        'the connection URL must start with postgres://, redis://, mongodb:// or https:// (Elasticsearch)',
      )
    return engine as DatabaseEngine
  }

  /** Looks at a URL before it is kept. */
  const tryUrl = async (url: string, given?: string) => {
    const adapter = adapterFor(engineOf(url, given))
    const target = adapter.target(url)
    const connection = adapter.connect(url)
    try {
      const check = await connection.check()
      assertReadOnly(check)
      return {
        fields: {
          engine: adapter.engine,
          target,
          version: check.version,
          readOnlyLogin: check.readOnly === true,
          urlRef: newId('url'),
        },
        warnings: check.warnings,
      }
    } catch (err) {
      // For the admin setting it up it's a mistake in what they gave, whatever it is for a query.
      throw new ValidationError(errorMessage(err))
    } finally {
      await connection.close().catch(() => {})
    }
  }

  const connect = async (rec: DatabaseRecord): Promise<DatabaseConnection> => {
    const { id } = rec
    let c = open.get(id)
    if (c && c.urlRef !== rec.data.urlRef) {
      drop(id)
      c = undefined
    }
    if (!c) {
      const url = (await secrets.resolve([URL_SECRET], { only: urlScope(id) }))[URL_SECRET]
      if (!url) throw new ValidationError(`the database ${rec.data.name} has no connection URL: an admin must set it up again`)
      // Someone else may have connected meanwhile.
      c = open.get(id)
      if (!c || c.urlRef !== rec.data.urlRef) {
        const connection = adapterFor(rec.data.engine).connect(url)
        // Checked again on every new connection: the login may have been given more since it was set up.
        const ready = connection.check().then((check) => {
          assertReadOnly(check)
          return check
        })
        c = { urlRef: rec.data.urlRef, connection, ready }
        open.set(id, c)
      }
    }
    try {
      await c.ready
    } catch (err) {
      if (open.get(id) === c) drop(id)
      throw err
    }
    return c.connection
  }

  const list = async (employeeId: string) =>
    (await records.query<DatabaseData>(DATABASE_KIND, { where: { employeeId }, limit: 200 })).items.sort((a, b) =>
      a.data.name.localeCompare(b.data.name),
    )

  const named = async (employeeId: string, name: string): Promise<DatabaseRecord> => {
    const rec = await records.getByKey<DatabaseData>(DATABASE_KIND, keyOf(employeeId, name))
    if (rec) return rec
    const have = (await list(employeeId)).map((r) => r.data.name)
    throw new NotFoundError(`database ${name}`, undefined, {
      hint: have.length ? `your databases: ${have.join(', ')}` : 'no database is set up for you: an admin adds them on your page',
    })
  }

  const execute = async (
    employeeId: string,
    database: string,
    query: DatabaseQuery,
    params: BoundParams,
    limits: RunLimits = {},
  ) => {
    const rec = await named(employeeId, database)
    const connection = await connect(rec)
    return connection.query({
      query,
      params,
      maxRows: within(limits.maxRows, QUERY_LIMITS.rows),
      maxBytes: QUERY_LIMITS.bytes,
      timeoutMs: within(limits.timeoutSeconds, QUERY_LIMITS.seconds) * 1000,
      ...(limits.signal ? { signal: limits.signal } : {}),
    })
  }

  /** Runs a saved query where it reads: its database, or its tool. */
  const runSaved = async (
    employeeId: string,
    q: Pick<SavedQueryData, 'database' | 'tool' | 'rows' | 'query'>,
    params: BoundParams,
    limits: RunLimits = {},
  ): Promise<QueryResult> => {
    if (q.database) return execute(employeeId, q.database, q.query, params, limits)
    if (!q.tool || !d.callTool) throw new ValidationError('queries through tools are not available here')
    const seconds = within(limits.timeoutSeconds, { default: QUERY_LIMITS.toolSeconds, max: QUERY_LIMITS.seconds.max })
    const answer = await d.callTool(employeeId, q.tool, toolArguments(q.query, params), {
      timeoutMs: seconds * 1000,
      ...(limits.signal ? { signal: limits.signal } : {}),
    })
    return toolTable(answer, q.rows, { maxRows: within(limits.maxRows, QUERY_LIMITS.rows), maxBytes: QUERY_LIMITS.bytes })
  }

  const savedNamed = async (employeeId: string, name: string): Promise<SavedQuery> => {
    const rec = await records.getByKey<SavedQueryData>(SAVED_QUERY_KIND, keyOf(employeeId, name))
    if (!rec) throw new NotFoundError(`saved query ${name}`)
    return rec
  }

  return {
    list,

    async create(input, actor) {
      const name = checkName(input.name, 'the name')
      if (!input.employeeId) throw new ValidationError('employeeId is missing')
      const key = keyOf(input.employeeId, name)
      const taken = () => new ConflictError(`this employee already has a database named ${name}`)
      if (await records.getByKey(DATABASE_KIND, key)) throw taken()
      const { fields, warnings } = await tryUrl(input.url, input.engine)
      const database = await records.create<DatabaseData>(
        DATABASE_KIND,
        { employeeId: input.employeeId, name, ...(input.description ? { description: input.description } : {}), ...fields },
        { actor, key },
      )
      try {
        await secrets.set(URL_SECRET, input.url, urlScope(database.id), actor.id)
      } catch (err) {
        await records.delete(DATABASE_KIND, database.id, { actor })
        throw err
      }
      return { database, warnings }
    },

    async update(id, patch, actor) {
      const rec = await records.require<DatabaseData>(DATABASE_KIND, id)
      const { fields, warnings } = patch.url ? await tryUrl(patch.url, rec.data.engine) : { fields: {}, warnings: [] }
      // The URL first: a reader that sees the new `urlRef` then finds the new URL.
      if (patch.url) await secrets.set(URL_SECRET, patch.url, urlScope(id), actor.id)
      const database = await records.update<DatabaseData>(
        DATABASE_KIND,
        id,
        {
          ...(patch.description !== undefined ? { description: patch.description || undefined } : {}),
          ...fields,
        } as Partial<DatabaseData>,
        { actor, expectedVersion: rec.version },
      )
      return { database, warnings }
    },

    async test(input) {
      const { fields, warnings } = await tryUrl(input.url, input.engine)
      return { version: fields.version, readOnly: fields.readOnlyLogin || null, warnings }
    },

    async check(id) {
      const rec = await records.require<DatabaseData>(DATABASE_KIND, id)
      drop(id)
      await connect(rec)
      return open.get(id)!.ready
    },

    async remove(id, actor) {
      await records.require(DATABASE_KIND, id)
      await records.delete(DATABASE_KIND, id, { actor, cascade: true })
      await secrets.delete(URL_SECRET, urlScope(id))
      drop(id)
    },

    async schema(employeeId, name, input = {}) {
      const connection = await connect(await named(employeeId, name))
      return connection.schema({ ...input, timeoutMs: QUERY_LIMITS.seconds.default * 1000 })
    },

    query: (employeeId, name, query, limits) => execute(employeeId, name, query, {}, limits),

    queries: {
      async search(employeeId, text = '') {
        const words = text.toLowerCase().split(/\s+/).filter(Boolean)
        const all = await records.query<SavedQueryData>(SAVED_QUERY_KIND, { where: { employeeId }, limit: 1000 })
        return all.items
          .filter(({ data: q }) => {
            const hay = `${q.name} ${q.description} ${q.database ?? q.tool}`.toLowerCase()
            return words.every((w) => hay.includes(w))
          })
          .sort((a, b) => a.data.name.localeCompare(b.data.name))
      },

      async save(employeeId, input, actor, signal) {
        const name = checkName(input.name, 'the name')
        if (typeof input.description !== 'string' || !input.description.trim())
          throw new ValidationError('say in description what the query answers: it is how it is found again')
        if (!input.database === !input.tool)
          throw new ValidationError(
            'a query is for one of your databases (database) or through one of your tools (tool): give one',
          )
        if (input.rows !== undefined && !input.tool) throw new ValidationError("rows is for a tool's answer")
        const from = input.tool
          ? { tool: input.tool, ...(input.rows ? { rows: input.rows } : {}) }
          : { database: input.database! }
        const params: QueryParam[] = checkParams(input.params, input.query, clock.now())
        const result = await runSaved(
          employeeId,
          { ...from, query: input.query },
          bindArgs(params, input.args ?? {}, clock.now()),
          signal ? { signal } : {},
        )
        const data: SavedQueryData = {
          employeeId,
          name,
          description: input.description.trim(),
          ...from,
          query: input.query,
          params,
        }
        const key = keyOf(employeeId, name)
        const before = await records.getByKey<SavedQueryData>(SAVED_QUERY_KIND, key)
        const saved = before
          ? await records.update<SavedQueryData>(SAVED_QUERY_KIND, before.id, data, {
              actor,
              replace: true,
              expectedVersion: before.version,
            })
          : await records.create<SavedQueryData>(SAVED_QUERY_KIND, data, { actor, key })
        return { saved, result }
      },

      async run(employeeId, name, args = {}, limits) {
        const saved = await savedNamed(employeeId, name)
        const bound = bindArgs(saved.data.params, args, clock.now())
        return {
          saved,
          args: argsOf(bound),
          result: await runSaved(employeeId, saved.data, bound, limits),
        }
      },

      get: savedNamed,

      check(params, args) {
        bindArgs(params, args, clock.now())
      },

      runCopy: async (employeeId, q, args, limits) => runSaved(employeeId, q, bindArgs(q.params, args, clock.now()), limits),

      async remove(employeeId, name, actor) {
        const saved = await savedNamed(employeeId, name)
        await records.delete(SAVED_QUERY_KIND, saved.id, { actor, cascade: true })
      },
    },

    async close() {
      off?.()
      const all = [...open.values()]
      open.clear()
      await Promise.all(all.map((c) => c.connection.close().catch(() => {})))
    },
  }
}
