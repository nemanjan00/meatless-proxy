import { randomUUID } from 'node:crypto'
import { DeniedError, isMpError, type Json, UnavailableError, ValidationError } from '@mp/core'
import {
  type DatabaseAdapter,
  type DatabaseCheck,
  type DatabaseConnection,
  type DatabaseSchema,
  fillArgument,
  parseDatabaseUrl,
  type QueryInput,
  type QueryResult,
  RowLimiter,
  type SchemaInput,
  type SchemaItem,
  within,
} from '@mp/database'
import { Redis } from 'ioredis'
import { boundOf, checkScan, type CommandSpec, MAX_ITEMS, specOf, splitCommand } from './commands.ts'

const CONNECT_MS = 10_000
/** Keys looked at to describe what a database holds. */
const SAMPLE_KEYS = 5000
const SAMPLE_ITEMS = 20
const EXAMPLE = 'redis://user:pass@db.example.com:6379/0 (rediss:// for TLS)'
const databaseOf = (url: string) => Number(parse(url).pathname.slice(1) || 0)
const parse = (url: string) => parseDatabaseUrl(url, ['redis:', 'rediss:'], EXAMPLE)

function typed(err: unknown): unknown {
  if (isMpError(err) || !(err instanceof Error)) return err
  const text = err.message
  if (err.name !== 'ReplyError') return new UnavailableError(`the database did not answer: ${text}`)
  if (/^NOPERM/.test(text)) return new DeniedError(text)
  if (/^(WRONGPASS|NOAUTH|LOADING|MASTERDOWN|CLUSTERDOWN|BUSY)/.test(text)) return new UnavailableError(text)
  return new ValidationError(text)
}

/** Reads a query (a line, or a list of arguments) into arguments with its values filled in. */
function argumentsOf({ query, params = {} }: Pick<QueryInput, 'query' | 'params'>): string[] {
  const raw = typeof query === 'string' ? splitCommand(query) : query
  if (!Array.isArray(raw) || !raw.length || raw.some((a) => typeof a !== 'string' && typeof a !== 'number'))
    throw new ValidationError('the query must be one command: "HGETALL user:1", or ["HGETALL", "user:1"]')
  const args = raw.map(String)
  // The command is the query's own: an argument never chooses it.
  specOf(args)
  return args.map((a) => fillArgument(a, params))
}

const pairs = (list: Json[]): Json[][] => list.flatMap((k, i) => (i % 2 ? [] : [[k, list[i + 1] ?? null]]))

function table(spec: CommandSpec, args: string[], reply: Json): Pick<QueryResult, 'columns' | 'rows'> {
  const cols = (...names: string[]) => names.map((name) => ({ name }))
  const list = Array.isArray(reply) ? reply : [reply]
  if (spec.shape === 'scan') {
    const [cursor, items] = list as [string, Json[]]
    const name = args[0]!.toUpperCase()
    // The cursor goes with every row: "0" means everything has been seen.
    const rows = name === 'SCAN' || name === 'SSCAN' ? items.map((i) => [i]) : pairs(items)
    const names =
      name === 'SCAN' ? ['key'] : name === 'SSCAN' ? ['member'] : name === 'HSCAN' ? ['field', 'value'] : ['member', 'score']
    return {
      columns: cols(...names, 'next_cursor'),
      rows: (rows.length ? rows : [names.map(() => null)]).map((r) => [...r, cursor]),
    }
  }
  if (spec.shape === 'stream')
    return {
      columns: cols('id', 'fields'),
      rows: (list as [string, Json[]][]).map(([id, f]) => [id, Object.fromEntries(pairs(f).map(([k, v]) => [String(k), v!]))]),
    }
  if (spec.shape === 'info')
    return {
      columns: cols('name', 'value'),
      rows: String(reply)
        .split(/\r?\n/)
        .filter((l) => l && !l.startsWith('#'))
        .map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1)]),
    }
  if (args.some((a) => a.toUpperCase() === 'WITHSCORES')) return { columns: cols('member', 'score'), rows: pairs(list) }
  if (spec.shape === 'pairs') return { columns: cols(...spec.columns!), rows: pairs(list) }
  return { columns: cols('value'), rows: list.map((v) => [v]) }
}

/** The parts of a key that look like ids become `*`, so keys group by what they're for. */
export const keyPattern = (key: string) =>
  key
    .split(':')
    .map((p) => (/^\d+$|^[0-9a-f-]{16,}$|^[0-9A-HJKMNP-TV-Z]{26}$|\d{3,}|@/i.test(p) ? '*' : p))
    .join(':')

const SIZES: Record<string, string> = {
  hash: 'HLEN',
  set: 'SCARD',
  zset: 'ZCARD',
  list: 'LLEN',
  stream: 'XLEN',
  string: 'STRLEN',
}

class RedisConnection implements DatabaseConnection {
  private client: Redis | undefined

  constructor(private readonly url: string) {}

  /** The connection, made on first use and again after it was lost. */
  private async live(): Promise<Redis> {
    if (this.client && this.client.status !== 'end') return this.client
    const client = new Redis(this.url, {
      lazyConnect: true,
      connectTimeout: CONNECT_MS,
      connectionName: 'vegan-read-only',
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      // A lost connection is made again by the next query, not in the background.
      retryStrategy: () => null,
    })
    let why: Error | undefined
    client.on('error', (e: Error) => {
      why = e
    })
    try {
      await client.connect()
      // Asked for again: the client ignores a refusal of its own SELECT, and would go on reading database 0.
      const number = databaseOf(this.url)
      if (number)
        await client.select(number).catch((err: Error) => {
          throw new DeniedError(`database ${number} can't be selected (a login needs +select for any but 0): ${err.message}`)
        })
    } catch (err) {
      client.disconnect()
      throw typed(isMpError(err) ? err : (why ?? err))
    }
    this.client = client
    return client
  }

  private connecting: Promise<Redis> | undefined
  private connected(): Promise<Redis> {
    this.connecting ??= this.live().finally(() => {
      this.connecting = undefined
    })
    return this.connecting
  }

  private async run<T>(timeoutMs: number, signal: AbortSignal | undefined, fn: (r: Redis) => Promise<T>): Promise<T> {
    signal?.throwIfAborted()
    const work = async () => fn(await this.connected())
    try {
      return await within(work(), timeoutMs, signal)
    } catch (err) {
      throw typed(err)
    }
  }

  check(): Promise<DatabaseCheck> {
    return this.run(CONNECT_MS, undefined, async (r) => {
      const info = await r.info('server')
      const version = /^(?:valkey|redis)_version:(.+?)\r?$/m.exec(info)?.[1] ?? 'unknown'
      const readOnly = await this.readOnly(r)
      return {
        version: `${/^valkey_version:/m.test(info) ? 'Valkey' : 'Redis'} ${version}`,
        readOnly,
        warnings: readOnly
          ? []
          : [
              `${readOnly === false ? 'This login may write' : 'Whether this login may write is not known'}. One that only reads: ACL SETUSER vegan on >password ~* resetchannels -@all +@read +info +ping +select.`,
            ],
      }
    })
  }

  /**
   * Redis doesn't tell a login what it may do, so this asks to delete a random key that doesn't exist: nothing happens,
   * and a login that only reads (or a read-only replica) refuses it.
   */
  private async readOnly(r: Redis): Promise<boolean | null> {
    try {
      await r.del(`vegan:read-only-check:${randomUUID()}`)
      return false
    } catch (err) {
      const text = (err as Error).message
      if (/^READONLY|^NOPERM.*\bcommand\b/.test(text)) return true
      if (/^NOPERM/.test(text)) return null
      throw err
    }
  }

  schema(input: SchemaInput): Promise<DatabaseSchema> {
    return this.run(input.timeoutMs, input.signal, async (r) => {
      if (input.name && !input.name.includes('*')) return { items: await this.describe(r, input.name), truncated: false }
      const search = input.name ?? input.search
      const match = search ? (search.includes('*') ? search : `*${search}*`) : '*'
      const keys = new Set<string>()
      let cursor = '0'
      let steps = 0
      do {
        const [next, found] = await r.scan(cursor, 'MATCH', match, 'COUNT', 1000)
        for (const k of found) keys.add(k)
        cursor = next
      } while (cursor !== '0' && keys.size < SAMPLE_KEYS && ++steps < 100)
      const groups = new Map<string, string[]>()
      for (const k of keys) {
        const p = keyPattern(k)
        groups.set(p, [...(groups.get(p) ?? []), k])
      }
      const top = [...groups].sort((a, b) => b[1].length - a[1].length).slice(0, 100)
      const items: SchemaItem[] = []
      for (const [name, ks] of top) {
        items.push({
          name,
          kind: `${await r.type(ks[0]!)} keys`,
          count: ks.length,
          ...(name === ks[0] ? {} : { description: `e.g. ${ks[0]}` }),
        })
      }
      return { items, truncated: cursor !== '0' || groups.size > top.length }
    })
  }

  private async describe(r: Redis, key: string): Promise<SchemaItem[]> {
    const type = await r.type(key)
    if (type === 'none') return []
    const size = SIZES[type]
    const ttl = await r.ttl(key)
    const fields = type === 'hash' ? (await r.hscan(key, '0', 'COUNT', SAMPLE_ITEMS))[1].filter((_, i) => i % 2 === 0) : []
    return [
      {
        name: key,
        kind: type,
        ...(size ? { count: Number(await r.call(size, key)) } : {}),
        description: ttl >= 0 ? `expires in ${ttl} s` : 'does not expire',
        fields: fields.slice(0, SAMPLE_ITEMS).map((name) => ({ name, type: 'string' })),
      },
    ]
  }

  async query(input: QueryInput): Promise<QueryResult> {
    const args = argumentsOf(input)
    const spec = specOf(args)
    checkScan(spec, args)
    return this.run(input.timeoutMs, input.signal, async (r) => {
      if (spec.size && args[1] !== undefined) await this.checkSize(r, spec, args, input.maxBytes)
      const reply = (await r.call(args[0]!, ...args.slice(1))) as Json
      const t = table(spec, args, reply)
      const limiter = new RowLimiter(input)
      t.rows.every((row) => limiter.add(row))
      return { columns: t.columns, rows: limiter.rows, truncated: limiter.truncated }
    })
  }

  /** Refuses to read a huge value or collection whole, saying how to read a part. */
  private async checkSize(r: Redis, spec: CommandSpec, args: string[], maxBytes: number) {
    const bound = boundOf(spec, args)
    if (bound !== undefined && bound >= 0 && bound <= MAX_ITEMS) return
    const size = Number(await r.call(spec.size!, args[1]!))
    if (spec.size === 'STRLEN') {
      if (size > maxBytes) throw new ValidationError(`${args[1]} holds ${size} bytes: read a part with GETRANGE`)
    } else if (size > MAX_ITEMS)
      throw new ValidationError(
        `${args[1]} holds ${size} items: read at most ${MAX_ITEMS}, by a smaller range, with COUNT or LIMIT, or with HSCAN, SSCAN or ZSCAN`,
      )
  }

  async close() {
    this.client?.disconnect()
    this.client = undefined
  }
}

/** Redis and Valkey. Only an allowlist of commands that read runs. */
export function redisDatabase(): DatabaseAdapter {
  return {
    engine: 'redis',
    target(url) {
      const u = parse(url)
      if (!/^\/?\d*$/.test(u.pathname)) throw new ValidationError(`the database must be a number, like ${EXAMPLE}`)
      return `${u.hostname}:${u.port || 6379}/${u.pathname.slice(1) || 0}`
    },
    connect: (url) => new RedisConnection(url),
  }
}
