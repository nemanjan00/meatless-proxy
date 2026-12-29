import type { ArtifactCapabilities, ArtifactQueryResult } from '@mp/api'
import {
  type Clock,
  DeniedError,
  errorMessage,
  type Json,
  LimitError,
  type Logger,
  NotFoundError,
  stableStringify,
  ValidationError,
} from '@mp/core'

/**
 * Live data (docs/spec.md#live-data): queries an artifact's page runs while people view it, by a name it was given at
 * publishing. The query itself, its database and the values fixed at publishing stay on the server, copied into the
 * version (so a later change to the saved query doesn't change or break a published page); the page names a query and
 * gives values for the parameters it was allowed to set, nothing else.
 */

export interface LiveQueryParam {
  name: string
  type: string
  description?: string
  default?: unknown
  options?: (string | number)[]
  optional?: boolean
}

/** A saved query as it was when a version was published. */
export interface LiveQuery {
  name: string
  revision: number
  /** What it reads: a database, or a tool of the employee's that only reads. */
  database?: string
  tool?: string
  rows?: string
  query: Json
  params: LiveQueryParam[]
}

/** Where saved queries come from and run: the employee's databases (`@mp/databases`), wired by the server. */
export interface LiveQuerySource {
  /** One of the employee's saved queries. `NotFoundError` without it. */
  get(employeeId: string, name: string): Promise<LiveQuery>
  /** Throws `ValidationError` for values the parameters don't take. */
  check(q: LiveQuery, args: Record<string, unknown>): void
  run(
    employeeId: string,
    q: LiveQuery,
    args: Record<string, unknown>,
    limits: { maxRows: number },
  ): Promise<{ columns: { name: string }[]; rows: Json[][]; truncated: boolean }>
}

/** What a page asks for at publishing, by the name it will use. */
export interface QueryRequest {
  /** The saved query's name. */
  query: string
  /** Values fixed now: the page can neither see nor change them. */
  args: Record<string, unknown>
  /** The parameters viewers may set. */
  params: string[]
  /** For these parameters, the only values viewers may give. */
  choices?: Record<string, (string | number)[]>
  /** Seconds a result is shared before the query runs again. */
  refresh: number
  maxRows: number
}

/** A request with the query it named, kept in the version (never sent to a page). */
export interface QueryBinding extends Omit<QueryRequest, 'query'> {
  query: LiveQuery
}

export const LIVE_LIMITS = {
  /** Queries one artifact may use. */
  queries: 60,
  rows: 5000,
  refresh: { default: 60, min: 10, max: 86_400 },
  /** Seconds a tool's answer is shared at least, and how soon a newer one may be asked for: services limit calls. */
  toolRefresh: { min: 300, fresh: 30 },
  /** Queries of artifacts running at once on one employee's database; more wait. */
  concurrent: 3,
  waiting: 200,
  /** Bytes of results kept, all artifacts together. */
  cacheBytes: 64 * 1024 * 1024,
  /** A result asked for anew is still shared for this long, and a failure isn't tried again sooner. */
  freshMs: 5000,
} as const

const NAME_RE = /^[A-Za-z0-9][\w.-]{0,63}$/
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

export function refreshSeconds(v: unknown, where: string): number {
  if (v === undefined || v === null) return LIVE_LIMITS.refresh.default
  const n = Number(v)
  if (!Number.isInteger(n) || n < LIVE_LIMITS.refresh.min || n > LIVE_LIMITS.refresh.max)
    throw new ValidationError(`${where} is seconds, from ${LIVE_LIMITS.refresh.min} to ${LIVE_LIMITS.refresh.max}`)
  return n
}

/** `capabilities.query` of an employee's own page: `{ <name>: { query?, args?, params?, refresh? } }`. */
export function queryRequests(raw: unknown): Record<string, QueryRequest> {
  if (raw === undefined || raw === null || raw === false) return {}
  if (!isObj(raw) || !Object.keys(raw).length)
    throw new ValidationError(
      'capabilities.query names the saved queries the page runs: { signups_by_day: { params: ["from"], args: { app: "shop" }, refresh: 60 } }',
    )
  return Object.fromEntries(
    Object.entries(raw).map(([name, v]) => {
      const w = `capabilities.query.${name}`
      if (!NAME_RE.test(name)) throw new ValidationError(`${w}: a name is letters, digits, _ . - (at most 64)`)
      const q = v === true ? {} : v
      if (!isObj(q)) throw new ValidationError(`${w} is { query?, args?, params?, refresh? }`)
      const extra = Object.keys(q).filter((k) => !['query', 'args', 'params', 'refresh'].includes(k))
      if (extra.length) throw new ValidationError(`${w}: ${extra.join(', ')} is not one of query, args, params, refresh`)
      if (q.args !== undefined && !isObj(q.args)) throw new ValidationError(`${w}.args is { parameter: value }`)
      if (q.params !== undefined && (!Array.isArray(q.params) || q.params.some((p) => typeof p !== 'string')))
        throw new ValidationError(`${w}.params lists the parameters people viewing may set`)
      return [
        name,
        {
          query: String(q.query ?? name),
          args: (q.args ?? {}) as Record<string, unknown>,
          params: (q.params ?? []) as string[],
          refresh: refreshSeconds(q.refresh, `${w}.refresh`),
          maxRows: LIVE_LIMITS.rows,
        },
      ]
    }),
  )
}

/** Runs at most `max` at once, the others in order after them. */
function limiter(max: number, maxWaiting: number) {
  let running = 0
  const waiting: (() => void)[] = []
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (running >= max) {
      if (waiting.length >= maxWaiting) throw new LimitError('too many are asking at once: try again in a moment')
      await new Promise<void>((go) => waiting.push(go))
    } else running++
    try {
      return await fn()
    } finally {
      // The place goes to the next in line, or is free.
      const next = waiting.shift()
      if (next) next()
      else running--
    }
  }
}

interface Entry {
  result?: ArtifactQueryResult
  bytes: number
  /** When it last ran, and whether that failed. */
  ranAt: number
  error?: unknown
  running?: Promise<ArtifactQueryResult>
}

export interface LiveData {
  /** The parameters of saved queries, by name. */
  queries(employeeId: string, names: string[]): Promise<Map<string, LiveQuery>>
  /**
   * Binds what a page asked for, and runs each once (`first`: the values it starts with), so a page that can't work
   * isn't published. Returns the results too.
   */
  bind(
    employeeId: string,
    requests: Record<string, QueryRequest>,
    first?: Record<string, Record<string, unknown>>,
  ): Promise<{
    bindings: Record<string, QueryBinding>
    capability: NonNullable<ArtifactCapabilities['query']>
    results: Record<string, ArtifactQueryResult>
  }>
  /** One run of a page: shared with everyone asking the same within `refresh`. `details`: errors in full. */
  run(o: {
    scope: string
    employeeId: string
    name: string
    binding: QueryBinding
    args: Record<string, unknown>
    fresh?: boolean
    details?: boolean
  }): Promise<ArtifactQueryResult>
}

export function createLiveData(deps: { source: LiveQuerySource; clock: Clock; logger?: Logger }): LiveData {
  const { source, clock } = deps
  const cache = new Map<string, Entry>()
  const lanes = new Map<string, ReturnType<typeof limiter>>()
  let cached = 0

  /** One line per database, or per MCP server (`mcp.<server>.<tool>`). */
  const lane = (employeeId: string, q: LiveQuery) => {
    const key = `${employeeId}:${q.tool ? q.tool.split('.').slice(0, 2).join('.') : q.database}`
    let l = lanes.get(key)
    if (!l) lanes.set(key, (l = limiter(LIVE_LIMITS.concurrent, LIVE_LIMITS.waiting)))
    return l
  }

  const execute = async (employeeId: string, b: QueryBinding, args: Record<string, unknown>): Promise<ArtifactQueryResult> => {
    const r = await lane(
      employeeId,
      b.query,
    )(() => source.run(employeeId, b.query, { ...args, ...b.args }, { maxRows: b.maxRows }))
    return { columns: r.columns.map((c) => c.name), rows: r.rows, truncated: r.truncated, at: clock.iso() }
  }

  /** Keeps the most recently used results within the budget. An entry in use is never dropped. */
  const trim = () => {
    for (const [k, e] of cache) {
      if (cached <= LIVE_LIMITS.cacheBytes && cache.size <= 5000) break
      if (e.running) continue
      cache.delete(k)
      cached -= e.bytes
    }
  }

  /** What viewers may give: only the parameters opened to them, and only the values offered. */
  const viewerArgs = (b: QueryBinding, args: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(args)) {
      if (!b.params.includes(k)) throw new DeniedError(`${k} can't be set from the page`)
      const choices = b.choices?.[k]
      if (choices && v !== null && v !== undefined && !choices.includes(v as string | number))
        throw new ValidationError(`${k} must be one of ${choices.join(', ')}`)
    }
    source.check(b.query, { ...args, ...b.args })
    return args
  }

  return {
    async queries(employeeId, names) {
      const found = await Promise.all([...new Set(names)].map(async (n) => [n, await source.get(employeeId, n)] as const))
      return new Map(found)
    },

    async bind(employeeId, requests, first = {}) {
      const names = Object.keys(requests)
      if (names.length > LIVE_LIMITS.queries) throw new ValidationError(`an artifact runs at most ${LIVE_LIMITS.queries} queries`)
      const saved = await this.queries(
        employeeId,
        Object.values(requests).map((r) => r.query),
      )
      const bindings: Record<string, QueryBinding> = {}
      const capability: NonNullable<ArtifactCapabilities['query']> = {}
      for (const [name, r] of Object.entries(requests)) {
        const query = saved.get(r.query)!
        const known = query.params.map((p) => p.name)
        const wrong = [...Object.keys(r.args), ...r.params].find((p) => !known.includes(p))
        if (wrong)
          throw new ValidationError(
            `${name}: the query ${r.query} has no parameter ${wrong} (it has ${known.join(', ') || 'none'})`,
          )
        const both = r.params.find((p) => Object.hasOwn(r.args, p))
        if (both) throw new ValidationError(`${name}: ${both} is either fixed (args) or set by viewers (params), not both`)
        const refresh = query.tool ? Math.max(r.refresh, LIVE_LIMITS.toolRefresh.min) : r.refresh
        bindings[name] = { ...r, refresh, query }
        capability[name] = {
          refresh,
          params: query.params
            .filter((p) => r.params.includes(p.name))
            .map((p) => {
              const options = r.choices?.[p.name] ?? p.options
              return { name: p.name, type: p.type, ...(options ? { options } : {}), ...(p.optional ? { optional: true } : {}) }
            }),
        }
      }
      const results = Object.fromEntries(
        await Promise.all(
          Object.entries(bindings).map(async ([name, b]) => {
            // A parameter viewers must give, without a value to start with: nothing to run it with yet.
            const args = first[name]
            const open = b.query.params.filter((p) => b.params.includes(p.name) && p.default === undefined && !p.optional)
            if (!args && open.length) return [name, null] as const
            try {
              return [name, await execute(employeeId, b, viewerArgs(b, args ?? {}))] as const
            } catch (err) {
              throw new ValidationError(`${name} (query ${b.query.name}) doesn't run: ${errorMessage(err)}`)
            }
          }),
        ),
      )
      return {
        bindings,
        capability,
        results: Object.fromEntries(Object.entries(results).filter(([, r]) => r)) as Record<string, ArtifactQueryResult>,
      }
    },

    async run({ scope, employeeId, name, binding, args, fresh, details }) {
      viewerArgs(binding, args)
      // By the values as given: `now-7d` is the same question a minute later.
      const key = `${scope}|${name}|${stableStringify(args)}`
      const entry: Entry = cache.get(key) ?? { bytes: 0, ranAt: Number.NEGATIVE_INFINITY }
      // To the end of the line: what is used last is dropped last.
      cache.delete(key)
      cache.set(key, entry)
      const age = clock.now() - entry.ranAt
      const soonest = binding.query.tool ? LIVE_LIMITS.toolRefresh.fresh * 1000 : LIVE_LIMITS.freshMs
      const keep = entry.error || fresh ? soonest : binding.refresh * 1000

      if (!entry.running && age >= keep) {
        entry.running = execute(employeeId, binding, args).then(
          (result) => {
            const bytes = JSON.stringify(result).length
            cached += bytes - entry.bytes
            Object.assign(entry, { result, bytes, error: undefined })
            return result
          },
          (err) => {
            entry.error = err
            deps.logger?.warn('a live query of an artifact failed', { scope, query: binding.query.name, err: errorMessage(err) })
            throw err
          },
        )
        const done = () => {
          entry.running = undefined
          entry.ranAt = clock.now()
          trim()
        }
        entry.running.then(done, done)
      }
      try {
        if (entry.running) return await entry.running
        if (entry.error) throw entry.error
        return entry.result!
      } catch (err) {
        // The last good numbers, marked as old, are better than none.
        if (entry.result) return { ...entry.result, stale: true }
        if (details) throw new ValidationError(errorMessage(err))
        throw new ValidationError('The query behind this failed: the employee who made this page can see why.')
      }
    },
  }
}

export function requireBinding(bindings: Record<string, QueryBinding> | undefined, name: unknown): QueryBinding {
  if (typeof name !== 'string' || !bindings || !Object.hasOwn(bindings, name))
    throw new NotFoundError(`query ${String(name).slice(0, 64)} of this artifact`)
  return bindings[name]!
}
