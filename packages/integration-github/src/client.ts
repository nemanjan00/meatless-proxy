import { type Clock, DeniedError, type Logger, MpError, silentLogger, systemClock, UnavailableError } from '@mp/core'

export const DEFAULT_BASE_URL = 'https://github.com'
/** The REST API version the client asks for. */
export const API_VERSION = '2022-11-28'

export interface GithubClientOptions {
  /**
   * The GitHub web address: `https://github.com`, or a GitHub Enterprise Server like `https://ghe.example.com`.
   * The API is at `https://api.github.com` for github.com and at `<baseUrl>/api/v3` (GraphQL `<baseUrl>/api/graphql`) otherwise.
   */
  baseUrl?: string
  /** A personal access token (fine-grained or classic), sent as `Authorization: Bearer`. */
  token: string
  fetch?: typeof fetch
  clock?: Clock
  logger?: Logger
  /** Retries after the first attempt, for 429, 5xx, secondary rate limits and network errors. Default 3. */
  maxRetries?: number
  /** First backoff delay; doubles per retry. Default 500 ms. */
  retryBaseMs?: number
  /** Cap for one backoff delay, Retry-After included. Default 30 000 ms. */
  retryMaxMs?: number
  /** Per attempt. Default 30 000 ms. */
  timeoutMs?: number
}

export type Query = Record<string, string | number | boolean | undefined>

export interface RequestOptions {
  query?: Query
  body?: Record<string, unknown> | unknown[]
  /** Return the body as text instead of parsing JSON (raw files, job logs). */
  raw?: boolean
  /** The Accept header; default `application/vnd.github+json` (`application/vnd.github.raw` when raw). */
  accept?: string
}

export interface GithubResponse<T> {
  status: number
  headers: Headers
  data: T
}

/** A thin GitHub REST v3 and GraphQL client: retries, pagination, typed errors, and a hard refusal of anything that merges. */
export interface GithubClient {
  /** The REST API root, e.g. `https://api.github.com`. */
  readonly apiUrl: string
  /** The web address, e.g. `https://github.com`. */
  readonly baseUrl: string
  request<T = any>(method: string, path: string, opts?: RequestOptions): Promise<GithubResponse<T>>
  get<T = any>(path: string, query?: Query): Promise<T>
  getText(path: string, query?: Query, accept?: string): Promise<string>
  post<T = any>(path: string, body: Record<string, unknown> | unknown[]): Promise<T>
  patch<T = any>(path: string, body: Record<string, unknown>): Promise<T>
  put<T = any>(path: string, body: Record<string, unknown>): Promise<T>
  delete(path: string): Promise<void>
  /** Follows the `Link: rel="next"` header until `limit` items are collected or there are no more pages. */
  paginate<T = any>(path: string, query?: Query, limit?: number, pick?: (data: any) => T[]): Promise<T[]>
  /** A GraphQL query or mutation; GraphQL errors throw. */
  graphql<T = any>(query: string, variables?: Record<string, unknown>): Promise<T>
}

/** The REST API root of a GitHub web address: api.github.com for github.com, `<base>/api/v3` for Enterprise Server. */
export function apiUrlOf(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, '')
  try {
    const host = new URL(base).hostname.toLowerCase()
    if (host === 'github.com' || host === 'www.github.com') return 'https://api.github.com'
    if (host === 'api.github.com') return 'https://api.github.com'
  } catch {}
  return /\/api\/v3$/.test(base) ? base : `${base}/api/v3`
}

/** The GraphQL endpoint of a GitHub web address. */
export function graphqlUrlOf(baseUrl: string): string {
  const api = apiUrlOf(baseUrl)
  return api === 'https://api.github.com' ? `${api}/graphql` : api.replace(/\/api\/v3$/, '/api/graphql')
}

/** `owner/repo` checked and URL-encoded per segment: `acme/widgets` → `acme/widgets`. */
export function repoRef(repo: string): string {
  const s = String(repo)
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/, '')
  const parts = s.split('/')
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw new MpError('validation', `repo must be "owner/name", got "${repo}"`)
  return parts.map(encodeURIComponent).join('/')
}

/** Retry-After in ms: delta-seconds or an HTTP date. */
export function parseRetryAfter(value: string | null, nowMs: number): number | undefined {
  if (!value) return undefined
  const s = Number(value)
  if (Number.isFinite(s)) return Math.max(0, s * 1000)
  const t = Date.parse(value)
  return Number.isNaN(t) ? undefined : Math.max(0, t - nowMs)
}

/**
 * Anything that would merge, approve or set auto-merge, or write to a branch other than through git.
 * Employees never merge (docs/spec.md#no-production-access): the token should not allow it, and this
 * client refuses it anyway, whatever the caller asks for. Writing commits or refs through the API is
 * refused too: employees push their own branches with git, where the harness checks the branch.
 */
const MERGE_PATHS = [/\/pulls\/[^/]+\/merge$/, /^\/repos\/[^/]+\/[^/]+\/merges$/, /\/merge-upstream$/]
const API_WRITE_PATHS = [/^\/repos\/[^/]+\/[^/]+\/contents\//, /^\/repos\/[^/]+\/[^/]+\/git\/(refs|commits|trees|blobs)\b/]
const GRAPHQL_MERGE =
  /\b(mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|mergeBranch|approvePullRequest|addPullRequestReview|submitPullRequestReview|createCommitOnBranch|updateRef|updateRefs|createRef|deleteRef|updatePullRequestBranch)\b/

export function assertNotMerging(method: string, path: string, body?: unknown): void {
  const m = method.toUpperCase()
  if (m === 'GET' || m === 'HEAD') return
  const bare = path.split('?')[0]!
  if (bare === '/graphql') {
    const q = String((body as { query?: unknown } | undefined)?.query ?? '')
    const hit = /\bmutation\b/.test(q) ? GRAPHQL_MERGE.exec(q) : null
    if (hit) throw new DeniedError(`employees never merge, approve or write branches through the API: '${hit[1]}' is refused`)
    return
  }
  if (MERGE_PATHS.some((re) => re.test(bare))) throw new DeniedError('employees never merge pull requests or branches')
  if (API_WRITE_PATHS.some((re) => re.test(bare)))
    throw new DeniedError('employees never write commits or branches through the API: push your own branch with git')
  if (/\/pulls\/[^/]+\/reviews(\/[^/]+\/events)?$/.test(bare) && body && typeof body === 'object') {
    const event = String((body as { event?: unknown }).event ?? '').toUpperCase()
    if (event === 'APPROVE') throw new DeniedError('employees never approve pull requests')
  }
  if (body && typeof body === 'object' && /\/pulls\b/.test(bare)) {
    const field = ['merge_method', 'auto_merge', 'merged'].find((f) => f in (body as object))
    if (field) throw new DeniedError(`employees never merge: '${field}' is refused`)
  }
}

const RETRYABLE = (status: number) => status === 408 || status === 429 || status >= 500

/** GitHub's secondary rate limit is a 403 with a Retry-After or an exhausted primary limit. */
const rateLimited = (res: Response) =>
  res.status === 403 && (!!res.headers.get('retry-after') || res.headers.get('x-ratelimit-remaining') === '0')

/** How long until the primary rate limit resets, from `X-RateLimit-Reset` (epoch seconds). */
const resetWait = (res: Response, nowMs: number) => {
  const reset = Number(res.headers.get('x-ratelimit-reset'))
  return Number.isFinite(reset) && reset > 0 ? Math.max(0, reset * 1000 - nowMs) : undefined
}

/** The `rel="next"` URL of a Link header. */
export function nextLink(link: string | null): string | undefined {
  if (!link) return undefined
  for (const part of link.split(',')) {
    const m = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part)
    if (m) return m[1]
  }
  return undefined
}

export function createGithubClient(opts: GithubClientOptions): GithubClient {
  const baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
  const apiUrl = apiUrlOf(baseUrl)
  const graphqlUrl = graphqlUrlOf(baseUrl)
  const doFetch = opts.fetch ?? globalThis.fetch
  const clock = opts.clock ?? systemClock
  const logger = opts.logger ?? silentLogger
  const maxRetries = opts.maxRetries ?? 3
  const retryBaseMs = opts.retryBaseMs ?? 500
  const retryMaxMs = opts.retryMaxMs ?? 30_000
  const timeoutMs = opts.timeoutMs ?? 30_000
  const redact = (s: string) => (opts.token ? s.split(opts.token).join('[redacted]') : s)

  const buildUrl = (path: string, query?: Query) => {
    const url = new URL(/^https?:\/\//.test(path) ? path : apiUrl + (path.startsWith('/') ? path : `/${path}`))
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v))
    return url.toString()
  }

  const backoff = (attempt: number, retryAfterMs?: number) =>
    Math.min(retryMaxMs, retryAfterMs ?? retryBaseMs * 2 ** attempt * (0.75 + Math.random() * 0.5))

  async function request<T>(method: string, path: string, ro: RequestOptions = {}): Promise<GithubResponse<T>> {
    const target = path === '/graphql' ? graphqlUrl : buildUrl(path, ro.query)
    const where = { method, path: path === '/graphql' ? '/graphql' : new URL(target).pathname }
    assertNotMerging(
      method,
      path === '/graphql' ? '/graphql' : where.path.replace(new URL(apiUrl).pathname.replace(/\/+$/, ''), ''),
      ro.body,
    )
    let lastError = ''
    let lastStatus: number | undefined
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let res: Response
      try {
        res = await doFetch(target, {
          method,
          headers: {
            authorization: `Bearer ${opts.token}`,
            accept: ro.accept ?? (ro.raw ? 'application/vnd.github.raw' : 'application/vnd.github+json'),
            'x-github-api-version': API_VERSION,
            'user-agent': 'mp-integration-github',
            ...(ro.body ? { 'content-type': 'application/json' } : {}),
          },
          ...(ro.body ? { body: JSON.stringify(ro.body) } : {}),
          signal: AbortSignal.timeout(timeoutMs),
        })
      } catch (e) {
        lastError = redact(e instanceof Error ? e.message : String(e))
        lastStatus = undefined
        if (attempt < maxRetries) {
          const wait = backoff(attempt)
          logger.warn('github request failed, retrying', { ...where, error: lastError, attempt, waitMs: Math.round(wait) })
          await sleep(wait)
          continue
        }
        break
      }
      if (res.ok) {
        const data = (ro.raw ? await res.text() : res.status === 204 ? null : await res.json().catch(() => null)) as T
        logger.debug('github request', { ...where, status: res.status })
        return { status: res.status, headers: res.headers, data }
      }
      const text = redact(await res.text().catch(() => ''))
      lastStatus = res.status
      lastError = apiMessage(text) || res.statusText || `HTTP ${res.status}`
      const limited = rateLimited(res)
      if ((RETRYABLE(res.status) || limited) && attempt < maxRetries) {
        const after =
          parseRetryAfter(res.headers.get('retry-after'), clock.now()) ?? (limited ? resetWait(res, clock.now()) : undefined)
        const wait = backoff(attempt, after)
        logger.warn('github request retrying', { ...where, status: res.status, attempt, waitMs: Math.round(wait) })
        await sleep(wait)
        continue
      }
      if (RETRYABLE(res.status) || limited) break
      throw new MpError('integration_request', `GitHub ${method} ${where.path}: ${res.status} ${lastError}`, {
        status: res.status,
        ...where,
      })
    }
    throw new UnavailableError(`GitHub ${method} ${where.path} unavailable: ${lastStatus ?? 'network'} ${lastError}`.trim(), {
      ...(lastStatus ? { status: lastStatus } : {}),
      ...where,
    })
  }

  const client: GithubClient = {
    apiUrl,
    baseUrl,
    request,
    get: async (path, query) => (await request<any>('GET', path, { query })).data,
    getText: async (path, query, accept) =>
      (await request<string>('GET', path, { query, raw: true, ...(accept ? { accept } : {}) })).data,
    post: async (path, body) => (await request<any>('POST', path, { body })).data,
    patch: async (path, body) => (await request<any>('PATCH', path, { body })).data,
    put: async (path, body) => (await request<any>('PUT', path, { body })).data,
    delete: async (path) => {
      await request('DELETE', path)
    },
    async paginate(path, query = {}, limit = 100, pick) {
      const out: any[] = []
      const perPage = Math.max(1, Math.min(100, limit))
      let next: string | undefined = buildUrl(path, { ...query, per_page: perPage })
      for (let n = 0; next && out.length < limit && n < 100; n++) {
        const res: GithubResponse<any> = await request<any>('GET', next)
        const items = pick ? pick(res.data) : res.data
        if (!Array.isArray(items)) break
        out.push(...items)
        next = nextLink(res.headers.get('link'))
      }
      return out.slice(0, limit)
    },
    async graphql(query, variables = {}) {
      const res = await request<{ data?: any; errors?: { message?: string; type?: string }[] }>('POST', '/graphql', {
        body: { query, variables },
      })
      const errors = res.data?.errors
      if (errors?.length) {
        const notFound = errors.some((e) => e.type === 'NOT_FOUND')
        throw new MpError('integration_request', `GitHub GraphQL: ${errors.map((e) => e.message).join('; ')}`, {
          status: notFound ? 404 : 422,
          method: 'POST',
          path: '/graphql',
        })
      }
      return res.data?.data
    },
  }
  return client
}

/** GitHub errors look like `{"message": …, "errors": [{ "message" | "code" | "field" }]}`. */
function apiMessage(text: string): string {
  try {
    const j = JSON.parse(text)
    const details = Array.isArray(j?.errors)
      ? j.errors
          .map((e: any) => (typeof e === 'string' ? e : (e?.message ?? [e?.field, e?.code].filter(Boolean).join(' '))))
          .filter(Boolean)
      : []
    const m = typeof j?.message === 'string' ? j.message : ''
    if (m || details.length) return [m, ...details].filter(Boolean).join(': ')
  } catch {}
  return text.slice(0, 300)
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
