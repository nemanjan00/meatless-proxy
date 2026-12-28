import { DeniedError, isMpError, type Json, UnavailableError, ValidationError } from '@mp/core'
import {
  type DatabaseAdapter,
  type DatabaseCheck,
  type DatabaseConnection,
  type DatabaseSchema,
  parseDatabaseUrl,
  type QueryInput,
  type QueryResult,
  RowLimiter,
  type SchemaInput,
  type SchemaItem,
  tableOf,
  timedOut,
  within,
} from '@mp/database'
import { type Db, type Document, MongoClient, MongoServerError } from 'mongodb'
import { parseQuery, plain, typeOf } from './query.ts'

const CONNECT_MS = 10_000
const IDLE_MS = 60_000
const POOL_SIZE = 4
const LIST_LIMIT = 300
/** Documents looked at to describe a collection. */
const SAMPLE = 100
const EXAMPLE = 'mongodb://user:pass@db.example.com:27017/database (or mongodb+srv://)'

/** A URL naming several hosts isn't a URL to `URL`: the first stands for them. */
const parse = (url: string) =>
  parseDatabaseUrl(
    url.replace(/^(mongodb(?:\+srv)?:\/\/(?:[^@/]*@)?[^,/]*)(?:,[^/]*)/, '$1'),
    ['mongodb:', 'mongodb+srv:'],
    EXAMPLE,
  )

const databaseOf = (url: string) => decodeURIComponent(parse(url).pathname.slice(1))

/** Actions a login that only reads doesn't have. */
const WRITE_ACTIONS = ['insert', 'update', 'remove', 'dropCollection', 'dropDatabase']

function typed(err: unknown, timeoutMs: number): unknown {
  if (isMpError(err) || !(err instanceof Error)) return err
  if (err instanceof MongoServerError) {
    if (err.code === 50) return timedOut(timeoutMs)
    if (err.code === 13) return new DeniedError(err.message)
    if (err.code === 18 || err.code === 8000) return new UnavailableError(`the database refused the login: ${err.message}`)
    return new ValidationError(err.message)
  }
  if (/^Mongo(InvalidArgument|API)Error$|^BSON/.test(err.name)) return new ValidationError(err.message)
  return new UnavailableError(`the database did not answer: ${err.message}`)
}

class MongoConnection implements DatabaseConnection {
  private readonly client: MongoClient
  private readonly db: Db

  constructor(url: string) {
    this.client = new MongoClient(url, {
      appName: 'vegan-read-only',
      maxPoolSize: POOL_SIZE,
      maxIdleTimeMS: IDLE_MS,
      serverSelectionTimeoutMS: 5000,
      connectTimeoutMS: CONNECT_MS,
      retryWrites: false,
    })
    this.db = this.client.db(databaseOf(url))
  }

  private async run<T>(timeoutMs: number, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    signal?.throwIfAborted()
    try {
      return await within(fn(), timeoutMs + 1000, signal)
    } catch (err) {
      throw typed(err, timeoutMs)
    }
  }

  check(): Promise<DatabaseCheck> {
    return this.run(CONNECT_MS, undefined, async () => {
      await this.db.command({ ping: 1 })
      const { version } = await this.db.command({ buildInfo: 1 })
      const { authInfo } = await this.db.command({ connectionStatus: 1, showPrivileges: true })
      const anonymous = !authInfo.authenticatedUsers.length
      const writes =
        anonymous ||
        (authInfo.authenticatedUserPrivileges as { actions: string[] }[]).some((p) =>
          p.actions.some((a) => WRITE_ACTIONS.includes(a)),
        )
      return {
        version: `MongoDB ${version}`,
        readOnly: !writes,
        warnings: writes
          ? [
              `${anonymous ? 'This database takes anyone without a login, who may write' : 'This login may write'}. One that only reads has just the read role on this database.`,
            ]
          : [],
      }
    })
  }

  schema(input: SchemaInput): Promise<DatabaseSchema> {
    const { timeoutMs, signal } = input
    return this.run(timeoutMs, signal, async () => {
      const all = await this.db.listCollections({}, { nameOnly: true, authorizedCollections: true }).toArray()
      const found = all
        .filter((c) => !c.name.startsWith('system.'))
        .filter((c) => (input.name ? c.name === input.name : c.name.toLowerCase().includes((input.search ?? '').toLowerCase())))
        .sort((a, b) => a.name.localeCompare(b.name))
      const kind = (c: { type?: string }) => (c.type === 'view' ? 'view' : c.type === 'timeseries' ? 'time series' : 'collection')
      if (input.name) {
        const items = await Promise.all(
          found.map(async (c) => ({ name: c.name, kind: kind(c), ...(await this.describe(c.name, timeoutMs)) })),
        )
        return { items, truncated: false }
      }
      return {
        items: found.slice(0, LIST_LIMIT).map((c) => ({ name: c.name, kind: kind(c) })),
        truncated: found.length > LIST_LIMIT,
      }
    })
  }

  private async describe(name: string, maxTimeMS: number): Promise<Omit<SchemaItem, 'name' | 'kind'>> {
    const c = this.db.collection(name)
    const [docs, count, indexes] = await Promise.all([
      c.aggregate([{ $sample: { size: SAMPLE } }], { maxTimeMS }).toArray(),
      c.estimatedDocumentCount({ maxTimeMS }).catch(() => undefined),
      c.indexes().catch(() => []),
    ])
    const fields = new Map<string, { types: Set<string>; seen: number }>()
    // Fields of nested objects are named by their path, as queries name them.
    const visit = (d: Document, prefix: string) => {
      for (const [k, v] of Object.entries(d)) {
        const path = `${prefix}${k}`
        const f = fields.get(path) ?? { types: new Set(), seen: 0 }
        f.types.add(typeOf(v))
        f.seen++
        fields.set(path, f)
        if (typeOf(v) === 'object' && prefix.split('.').length < 3) visit(v as Document, `${path}.`)
      }
    }
    for (const d of docs) visit(d, '')
    return {
      ...(count !== undefined ? { count } : {}),
      description: `fields as seen in ${docs.length} sampled documents`,
      fields: [...fields].slice(0, 200).map(([f, { types, seen }]) => ({
        name: f,
        type: [...types].join(' | '),
        ...(seen < docs.length ? { note: `in ${Math.max(1, Math.round((100 * seen) / docs.length))}%` } : {}),
      })),
      indexes: indexes.map((i) => `${JSON.stringify(i.key)}${i.unique ? ' unique' : ''}`),
    }
  }

  async query(input: QueryInput): Promise<QueryResult> {
    const q = parseQuery(input.query, input.params ?? {})
    const c = this.db.collection(q.collection)
    const maxTimeMS = input.timeoutMs
    return this.run(input.timeoutMs, input.signal, async () => {
      if (q.kind === 'count') return tableOf([{ count: await c.countDocuments(q.filter, { maxTimeMS }) }], input)
      if (q.kind === 'distinct') {
        const values = await c.distinct(q.field, q.filter, { maxTimeMS })
        return tableOf(
          values.map((v) => ({ [q.field]: plain(v) })),
          input,
        )
      }
      const max = input.maxRows + 1
      const cursor =
        q.kind === 'find'
          ? c.find(q.filter, {
              maxTimeMS,
              limit: Math.min(q.limit ?? max, max),
              ...(q.projection ? { projection: q.projection } : {}),
              ...(q.sort ? { sort: q.sort } : {}),
              ...(q.skip ? { skip: q.skip } : {}),
            })
          : c.aggregate([...q.pipeline, { $limit: max }], { maxTimeMS, allowDiskUse: false })
      const docs: Record<string, Json>[] = []
      // Counted as they arrive: big documents stop the reading before they fill the memory.
      const size = new RowLimiter(input)
      try {
        for await (const d of cursor) {
          const doc = plain(d) as Record<string, Json>
          if (!size.add([doc])) break
          docs.push(doc)
        }
      } finally {
        await cursor.close()
      }
      const t = tableOf(docs, { maxRows: input.maxRows, maxBytes: Number.POSITIVE_INFINITY })
      return { ...t, truncated: t.truncated || size.truncated }
    })
  }

  async close() {
    await this.client.close()
  }
}

/** MongoDB. Finds, counts, distincts and aggregations without the stages that write or run code. */
export function mongoDatabase(): DatabaseAdapter {
  return {
    engine: 'mongo',
    target(url) {
      const u = parse(url)
      if (!databaseOf(url)) throw new ValidationError(`the connection URL must name a database, like ${EXAMPLE}`)
      return `${u.hostname}${u.port ? `:${u.port}` : ''}${u.pathname}`
    },
    connect: (url) => new MongoConnection(url),
  }
}
