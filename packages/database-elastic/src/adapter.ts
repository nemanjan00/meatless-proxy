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
  type SchemaField,
  type SchemaInput,
  tableOf,
  timedOut,
} from '@mp/database'
import { isObject, parseQuery } from './query.ts'
import { aggregationRows, hitRows } from './results.ts'

type Obj = Record<string, any>

const CONNECT_MS = 10_000
const LIST_LIMIT = 300
const FIELD_LIMIT = 300
/** An answer's bytes at most, however few rows were asked for: it is read whole. */
const MAX_ANSWER = 32 * 1024 * 1024
const EXAMPLE = 'https://user:pass@db.example.com:9200, or https://host:9200?api_key=…'
const parse = (url: string) => parseDatabaseUrl(url, ['http:', 'https:'], EXAMPLE)

/** The reason inside an Elasticsearch error: the root cause says more than the wrapper. */
function reasonOf(body: Obj | undefined, status: number): string {
  const e = body?.error
  if (typeof e === 'string') return e
  const root = e?.root_cause?.[0]?.reason ?? e?.reason
  const cause = e?.caused_by?.reason
  return [root ?? `HTTP ${status}`, cause && cause !== root ? cause : ''].filter(Boolean).join(': ')
}

class ElasticConnection implements DatabaseConnection {
  private readonly base: string
  private readonly authorization: string | undefined

  constructor(url: string) {
    const u = parse(url)
    const key = u.searchParams.get('api_key')
    this.base = `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`
    this.authorization = key
      ? `ApiKey ${key}`
      : u.username
        ? `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')}`
        : undefined
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<any> {
    signal?.throwIfAborted()
    const timer = AbortSignal.timeout(timeoutMs)
    try {
      const res = await fetch(`${this.base}${path}`, {
        method,
        // Following one could take the login to another host.
        redirect: 'error',
        headers: {
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(this.authorization ? { authorization: this.authorization } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        // Elasticsearch cancels a search whose connection closes.
        signal: signal ? AbortSignal.any([signal, timer]) : timer,
      })
      const text = await this.read(res)
      let json: Obj | undefined
      try {
        json = JSON.parse(text)
      } catch {
        // Not Elasticsearch's own answer: a proxy's page, say.
      }
      if (res.ok && json) return json
      const why = reasonOf(json, res.status)
      if (res.status === 401) throw new UnavailableError(`the database refused the login: ${why}`)
      if (res.status === 403) throw new DeniedError(why)
      if (json && res.status < 500) throw new ValidationError(why)
      throw new UnavailableError(`the database answered with an error: ${why}`)
    } catch (err) {
      if (isMpError(err)) throw err
      if (signal?.aborted) throw signal.reason
      if (timer.aborted) throw timedOut(timeoutMs)
      const cause = (err as { cause?: { code?: string; message?: string } }).cause
      throw new UnavailableError(`the database did not answer: ${cause?.code ?? cause?.message ?? (err as Error).message}`)
    }
  }

  private async read(res: Response): Promise<string> {
    const parts: Uint8Array[] = []
    let size = 0
    for await (const part of res.body ?? []) {
      size += part.byteLength
      if (size > MAX_ANSWER) throw new ValidationError('the answer is too big: ask for fewer documents or fields (_source)')
      parts.push(part)
    }
    return Buffer.concat(parts).toString('utf8')
  }

  async check(): Promise<DatabaseCheck> {
    const info = await this.request('GET', '/', undefined, CONNECT_MS)
    const opensearch = info.version?.distribution === 'opensearch'
    const privileges = await this.request(
      'POST',
      '/_security/user/_has_privileges',
      { index: [{ names: ['*'], privileges: ['write', 'delete_index', 'create_index', 'manage'] }] },
      CONNECT_MS,
    ).catch((err) => {
      if (err instanceof UnavailableError) throw err
      return null
    })
    const granted = Object.values((privileges?.index?.['*'] ?? {}) as Record<string, boolean>)
    const readOnly = granted.length ? !granted.some(Boolean) : null
    return {
      version: `${opensearch ? 'OpenSearch' : 'Elasticsearch'} ${info.version?.number ?? 'unknown'}`,
      readOnly,
      warnings: readOnly
        ? []
        : [
            `${readOnly === false ? 'This login may write' : 'Whether this login may write is not known'}. One that only reads has the read and view_index_metadata privileges on the indices it needs.`,
          ],
    }
  }

  async schema({ name, search, timeoutMs, signal }: SchemaInput): Promise<DatabaseSchema> {
    const get = (path: string) => this.request('GET', path, undefined, timeoutMs, signal)
    if (name) {
      let mappings: Record<string, Obj>
      try {
        mappings = await get(`/${encodeURIComponent(name)}/_mapping`)
      } catch (err) {
        if (err instanceof ValidationError) return { items: [], truncated: false }
        throw err
      }
      const fields = new Map<string, SchemaField>()
      const visit = (properties: Obj, prefix: string) => {
        for (const [k, def] of Object.entries(properties)) {
          const path = `${prefix}${k}`
          if (def.properties) visit(def.properties, `${path}.`)
          if (def.type) fields.set(path, { name: path, type: def.type })
          // The exact form of a text field: what terms and sorting need.
          for (const [sub, d] of Object.entries((def.fields ?? {}) as Obj))
            fields.set(`${path}.${sub}`, { name: `${path}.${sub}`, type: d.type })
        }
      }
      for (const m of Object.values(mappings)) visit(m.mappings?.properties ?? {}, '')
      const indices = Object.keys(mappings)
      return {
        items: indices.length
          ? [
              {
                name,
                kind: 'index',
                ...(indices.length > 1 || indices[0] !== name
                  ? { description: `indices: ${indices.slice(0, 20).join(', ')}` }
                  : {}),
                fields: [...fields.values()].slice(0, FIELD_LIMIT),
              },
            ]
          : [],
        truncated: fields.size > FIELD_LIMIT,
      }
    }
    const found = await get('/_resolve/index/*')
    const wanted = (n: string) => !n.startsWith('.') && n.toLowerCase().includes((search ?? '').toLowerCase())
    const items = [
      ...(found.data_streams ?? []).map((d: Obj) => ({ name: d.name, kind: 'data stream' })),
      ...(found.aliases ?? []).map((a: Obj) => ({
        name: a.name,
        kind: 'alias',
        description: `of ${[a.indices].flat().slice(0, 5).join(', ')}`,
      })),
      ...(found.indices ?? []).filter((i: Obj) => !i.data_stream).map((i: Obj) => ({ name: i.name, kind: 'index' })),
    ].filter((i) => wanted(i.name))
    return { items: items.slice(0, LIST_LIMIT), truncated: items.length > LIST_LIMIT }
  }

  async query(input: QueryInput): Promise<QueryResult> {
    const q = parseQuery(input.query, input.params ?? {}, input.maxRows)
    if (q.kind === 'esql') {
      const r = await this.request('POST', '/_query', { query: q.query, params: q.params }, input.timeoutMs, input.signal)
      const limiter = new RowLimiter(input)
      ;(r.values as Json[][]).every((row) => limiter.add(row))
      return { columns: r.columns, rows: limiter.rows, truncated: limiter.truncated || r.is_partial === true }
    }
    // A pattern's commas and stars are part of the path; everything else is encoded.
    const index = q.index.split(',').map(encodeURIComponent).join(',')
    const r = await this.request('POST', `/${index}/_search`, q.body, input.timeoutMs, input.signal)
    if (r.timed_out) throw timedOut(input.timeoutMs)
    const rows = isObject(r.aggregations) ? aggregationRows(r.aggregations) : hitRows(r.hits.hits)
    return tableOf(rows, input)
  }

  async close() {}
}

/** Elasticsearch and OpenSearch, over HTTP: only searches, ES|QL and mappings are ever requested. */
export function elasticDatabase(): DatabaseAdapter {
  return {
    engine: 'elastic',
    target(url) {
      const u = parse(url)
      return `${u.host}${u.pathname === '/' ? '' : u.pathname}`
    },
    connect: (url) => new ElasticConnection(url),
  }
}
