import type { Json } from '@mp/core'
import { asContact } from '../auth/guard.ts'
import type { Services } from '../services.ts'

/**
 * The dashboard assistant's way into the HTTP API (docs/spec.md#the-dashboard-assistant): an in-process
 * request made as the person (`asContact`), so the API's guard, validation, private work and attribution
 * apply exactly as they do for that person in the web UI, with their access read fresh on every call.
 * A few routes stay closed to it: credentials (tokens, sign-in links, preview tokens), routes that take or
 * return secret values, bulk import and export, and the assistant's own routes (it must never confirm its
 * own changes).
 */

export interface ApiCallInput {
  method: string
  path: string
  query?: Record<string, string | number | boolean>
  body?: unknown
}

export interface ApiCallResult {
  status: number
  /** Parsed JSON (secret-looking string fields redacted), or text. */
  body: Json
  /** The text was longer than `ASSISTANT_API_MAX_TEXT` and was cut. */
  truncated?: boolean
  /** With `filter`: how many elements of the list matched, of how many. */
  filtered?: { filter: string; kept: number; of: number }
}

/**
 * A hard safety cap (characters) on one answer. Below it the whole answer goes to the runner, which keeps a
 * result too big for the context in full and shows the model a preview it reads on with `sessions.restore`, as
 * for any employee (CONTEXT.md). Cutting earlier lost the rest: a long list was cut alphabetically and the
 * assistant could not tell whether an item existed.
 */
export const ASSISTANT_API_MAX_TEXT = 5_000_000

interface Blocked {
  method: string
  path: RegExp
  why: string
}

const SECRETS_WHY =
  'secret values never go through the assistant (they would land in the conversation): the person sets them on the page, e.g. Settings › Secrets or the employee page'

/** Routes the assistant may not call, even when the person may. */
export const ASSISTANT_BLOCKED: Blocked[] = [
  { method: '*', path: /^\/api\/assistant(\/|$)/, why: 'the assistant never confirms or edits its own changes' },
  { method: '*', path: /^\/api\/auth(\/|$)/, why: 'sign-in, API tokens and sign-in links are credentials' },
  { method: '*', path: /^\/api\/mcp\/tokens(\/|$)/, why: 'API tokens are credentials' },
  { method: '*', path: /^\/api\/previews(\/|$)/, why: 'preview tokens are credentials' },
  {
    method: '*',
    path: /^\/api\/sessions\/[^/]+\/preview\/shares(\/|$)/,
    why: "a share's keys and personal links are credentials",
  },
  { method: 'POST', path: /^\/api\/environments\/[^/]+\/desktop\/?$/, why: 'desktop tokens are credentials' },
  { method: 'POST', path: /^\/api\/artifacts\/[^/]+\/open\/?$/, why: 'artifact tokens are credentials' },
  { method: '*', path: /^\/api\/(import|export)(\/|$)/, why: 'bulk import and export are done on their pages' },
  { method: 'PUT', path: /^\/api\/secrets\/?$/, why: SECRETS_WHY },
  { method: 'POST', path: /^\/api\/employees\/[^/]+\/integrations\/[^/]+\/secrets\/?$/, why: SECRETS_WHY },
  { method: 'POST', path: /^\/api\/webhooks\/?$/, why: 'a new webhook returns its secret: create it on the employee page' },
  { method: 'POST', path: /^\/api\/webhooks\/[^/]+\/rotate\/?$/, why: 'rotating returns the new secret: do it on the page' },
]

/**
 * The path the API routes a request to: Hono decodes percent-escapes (`/api/aut%68` is `/api/auth`) before its guard
 * and router see it, so the checks here must look at that path, not the one as written. Null when it isn't a plain
 * path once decoded (an escape that doesn't decode, or one that decodes to another escape).
 */
export function routedPath(pathname: string): string | null {
  if (!pathname.includes('%')) return pathname
  let decoded: string
  try {
    decoded = decodeURI(pathname.replace(/%25/g, '%2525'))
  } catch {
    return null
  }
  return decoded.includes('%') ? null : decoded
}

/** Why the assistant may not call this route, or null when it may. */
export function blockedRoute(method: string, pathname: string): string | null {
  const hit = ASSISTANT_BLOCKED.find((b) => (b.method === '*' || b.method === method) && b.path.test(pathname))
  return hit ? hit.why : null
}

const SECRET_KEY = /(secret|password|passwd|token|api[-_]?key|private[-_]?key|authorization|cookie|signing|credential)/i
const NAME_KEY = /(name|names|id|ids|count|at|scope|type|kind|set|configured|present)$/i

/** Replaces string values of secret-looking fields (`token`, `password`, `privateKey`, …) with `[redacted]`. */
export function redactSecrets(value: unknown, key = ''): Json {
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v, key))
  if (value && typeof value === 'object') {
    const out: Record<string, Json> = {}
    for (const [k, v] of Object.entries(value)) out[k] = redactSecrets(v, k)
    return out
  }
  if (typeof value === 'string' && key && SECRET_KEY.test(key) && !NAME_KEY.test(key) && value.length > 0) return '[redacted]'
  if (value === undefined) return null
  return value as Json
}

/**
 * Keeps the elements of a JSON list (the body itself, or its `items`) whose JSON contains `filter`, ignoring case.
 * Anything else is returned as it is, with `filtered` unset.
 */
export function filterBody(body: Json, filter: string): { body: Json; filtered?: ApiCallResult['filtered'] } {
  const needle = filter.trim().toLowerCase()
  if (!needle) return { body }
  const keep = (list: Json[]) => list.filter((x) => JSON.stringify(x).toLowerCase().includes(needle))
  if (Array.isArray(body)) {
    const kept = keep(body)
    return { body: kept, filtered: { filter, kept: kept.length, of: body.length } }
  }
  if (body && typeof body === 'object' && Array.isArray((body as Record<string, Json>).items)) {
    const items = (body as Record<string, Json[]>).items!
    const kept = keep(items)
    return { body: { ...body, items: kept }, filtered: { filter, kept: kept.length, of: items.length } }
  }
  return { body }
}

function clip(s: string): { text: string; truncated: boolean } {
  return s.length > ASSISTANT_API_MAX_TEXT
    ? { text: `${s.slice(0, ASSISTANT_API_MAX_TEXT)}\n… cut at ${ASSISTANT_API_MAX_TEXT} characters`, truncated: true }
    : { text: s, truncated: false }
}

export class AssistantApiCaller {
  /**
   * @param fetch the HTTP app (`app.fetch`)
   * @param base the origin requests are made on (the harness's own)
   */
  constructor(
    private s: Pick<Services, 'logger'>,
    private fetch: (req: Request) => Response | Promise<Response>,
    private base: string,
  ) {}

  /** The URL of a call, or why it can't be made (outside /api/, or a blocked route). */
  resolve(method: string, path: string, query?: ApiCallInput['query']): URL | string {
    let url: URL
    try {
      url = new URL(path, this.base)
    } catch {
      return `not a path: ${path}`
    }
    // The URL resolves `..` and the like: what counts is where it lands.
    if (url.origin !== new URL(this.base).origin || !url.pathname.startsWith('/api/')) return `only /api/ paths: ${path}`
    const routed = routedPath(url.pathname)
    if (routed === null || !routed.startsWith('/api/') || routed.includes('//') || /(^|\/)\.\.?(\/|$)/.test(routed))
      return `only plain /api/ paths (no escapes that change the path): ${path}`
    const why = blockedRoute(method, routed)
    if (why) return `not available to the assistant: ${why}`
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, String(v))
    return url
  }

  /** Calls the API as `contactId`. Throws when the route can't be called (see `resolve`). */
  async call(contactId: string, input: ApiCallInput): Promise<ApiCallResult> {
    const method = input.method.toUpperCase()
    const url = this.resolve(method, input.path, input.query)
    if (typeof url === 'string') throw new Error(url)
    const withBody = input.body !== undefined && input.body !== null && method !== 'GET'
    const headers = new Headers({ accept: 'application/json', 'user-agent': 'vegan-assistant' })
    if (withBody) headers.set('content-type', 'application/json')
    const req = asContact(
      new Request(url, { method, headers, ...(withBody ? { body: JSON.stringify(input.body) } : {}) }),
      contactId,
      blockedRoute,
    )
    const res = await this.fetch(req)
    const type = res.headers.get('content-type') ?? ''
    this.s.logger.info('assistant api request', { method, path: url.pathname, status: res.status, contactId })
    if (/json/.test(type)) {
      const raw = await res.text()
      let parsed: unknown = raw
      try {
        parsed = raw ? JSON.parse(raw) : null
      } catch {}
      const redacted = redactSecrets(parsed)
      const { text, truncated } = clip(JSON.stringify(redacted))
      return truncated ? { status: res.status, body: text, truncated } : { status: res.status, body: redacted }
    }
    if (!type || /^text\/|xml|yaml/.test(type)) {
      const { text, truncated } = clip(await res.text())
      return { status: res.status, body: text, ...(truncated ? { truncated } : {}) }
    }
    await res.body?.cancel().catch(() => {})
    return { status: res.status, body: `a ${type} file: open it in the web UI` }
  }
}

/** A short line about an API answer, for a change's card: the API's error message, or "ok". */
export function resultMessage(r: ApiCallResult): string {
  if (r.status < 400) return 'ok'
  const b = r.body as { error?: { message?: unknown } } | string | null
  const msg = typeof b === 'string' ? b : typeof b?.error?.message === 'string' ? b.error.message : `HTTP ${r.status}`
  return msg.length > 300 ? `${msg.slice(0, 300)}…` : msg
}
