import {
  Agent,
  STATUS_CODES,
  createServer,
  request,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http'
import { connect, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import type { ContainerRuntime, PreviewTarget } from '@mp/containers'
import { errorMessage, isMpError, type Logger } from '@mp/core'
import type { ContactData, Directory } from '@mp/directory'
import type { StoredRecord } from '@mp/store'
import { accessOf, atLeast } from '../auth/access.ts'
import { RateLimiter } from '../auth/rate-limit.ts'
import { resolveClientAddress, type TrustProxy } from '../http/client-address.ts'
import { noticeCsp, statusNotice, wantsPage } from '../http/notice-page.ts'
import {
  DESKTOP_COOKIE,
  DESKTOP_SOCKET,
  NOVNC_PREFIX,
  VIEWER_SCRIPT_PATH,
  desktopPage,
  desktopPageCsp,
  desktopPath,
  novncFile,
  parseDesktopPath,
  viewerScript,
} from './desktop.ts'
import { PERSONAL_LINK_PREFIX } from './shares.ts'
import { PREVIEW_OPEN_PATH, parsePreviewHost, previewLabel, type PreviewMode } from './origins.ts'
import type { PreviewGrant, PreviewScope, PreviewSigner } from './tokens.ts'

/** The preview cookie: httpOnly, scoped to the preview origin, signed (see tokens.ts). */
export const PREVIEW_COOKIE = 'mp_preview'
/** The path the preview origin exchanges a token at. Everything else under the prefix is 404. */
export const PREVIEW_AUTH_PATH = '/__mp_preview/auth'
/** The path the preview origin exchanges a public share's key at (`?id=<share>&key=<key>`). */
export const PREVIEW_SHARE_PATH = '/__mp_preview/share'
/**
 * The harness route a viewer without a valid preview cookie is bounced to (src/previews/index.ts): it checks who they
 * are, mints a fresh token and sends them back to the same path, so a clean preview URL works for anyone allowed.
 */
export const HARNESS_OPEN_PATH = '/previews/open'
/** Which preview the single port-mode origin showed last (`<env>~<port>`): not a credential, only where to bounce. */
export const PREVIEW_WHERE_COOKIE = 'mp_preview_where'
const WHERE_TTL_S = 30 * 24 * 3600
/** Public share keys tried per client address per minute on the preview origin. */
const SHARE_EXCHANGE_LIMIT = 30
/** How long a share's verdict is trusted before it is checked again (a revoked share stops working within this). */
const SHARE_CACHE_MS = 5_000
const RESERVED_PREFIX = '/__mp_preview/'
/** Cookies of the harness (and our own): never passed to a preview, never set by one. */
const HARNESS_COOKIE_RE = /^mp_/i
/** How long a viewer's access is trusted before it is looked up again. */
const ACCESS_CACHE_MS = 30_000

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])
/** Request headers a preview never sees: credentials for the harness, and the harness's own CSRF header. */
const STRIPPED_REQUEST = new Set(['authorization', 'cookie', 'host', 'x-mp-csrf', 'forwarded'])

/**
 * Requests for other hosts the listener serves (apps, src/apps): checked before anything else, so a host it handles
 * never reaches the previews, desktops or artifacts.
 */
export interface HostHandler {
  matches(host: string): boolean
  request(req: IncomingMessage, res: ServerResponse): Promise<void>
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void>
}

export interface PreviewProxyDeps {
  mode: PreviewMode
  signer: PreviewSigner
  /** Null when live previews are off (the listener then serves only what `reserved` handles, e.g. artifacts). */
  containers: ContainerRuntime | null
  /**
   * Handlers for paths under the reserved `/__mp_preview/` prefix besides the desktop viewer (artifacts,
   * src/artifacts). Each returns true when it answered.
   */
  reserved?: ((req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>)[]
  /** Hosts served by someone else (apps): their requests and sockets go there. */
  hosts?: HostHandler[]
  directory: Pick<Directory, 'contacts'>
  logger: Logger
  now: () => number
  /** The harness UI's origin, the only one that may frame a preview. Null: nobody may. */
  harnessOrigin: (previewHost: string) => string | null
  /** `Secure` on the preview cookie (https). */
  secure: (req: IncomingMessage) => boolean
  /** The trusted reverse proxies (`x-forwarded-*`), or false. */
  trustProxy: TrustProxy
  /** The desktop port that is view-only (its viewer page doesn't send input either). */
  desktopViewPort?: number
  /**
   * Someone used an environment's preview or desktop: a request (`sockets` 0), or a socket opened (1)
   * or closed (-1). An environment people are looking at isn't idle.
   */
  onUse?: (envId: string, sockets: -1 | 0 | 1) => void
  /**
   * Grants made through a share (`shareId`): whether the share still lets this viewer (or, for `share:<id>`, anyone)
   * in. Without it share grants are refused.
   */
  shareAllows?: (grant: PreviewScope) => Promise<boolean>
  /** A public share's key, exchanged on the preview origin: the environment and port it opens, or why not. */
  openPublicShare?: (
    shareId: string,
    key: string,
  ) => Promise<{ ok: true; envId: string; port: number } | { ok: false; status: number; message: string }>
  /** A person's own link to a `people` share: the environment and port it opens for them, or why not. */
  openPersonalLink?: (
    shareId: string,
    contactId: string,
    key: string,
  ) => Promise<{ ok: true; envId: string; port: number } | { ok: false; status: number; message: string }>
}

type Resolved =
  | { ok: true; grant: PreviewGrant; target: PreviewTarget; refresh: boolean }
  /** `bounce`: the viewer has no (valid) cookie: the harness may give them one. */
  | { ok: false; status: number; message: string; bounce?: boolean }

/**
 * A path a redirect may go to on the same origin: absolute, not protocol-relative (`//host`, `/\host`), without
 * control characters or backslashes, and not too long. Anything else could leave the origin.
 */
export function safeLocalPath(p: string | null | undefined): string | null {
  if (typeof p !== 'string' || !p.startsWith('/') || p.length > 2048) return null
  if (p.startsWith('//') || p.includes('\\')) return null
  for (let i = 0; i < p.length; i++) {
    const c = p.charCodeAt(i)
    if (c < 0x20 || c === 0x7f) return null
  }
  return p
}

/** The client's address of a raw request (src/http/client-address.ts). */
export function clientAddressOf(req: IncomingMessage, trust: TrustProxy): string {
  return resolveClientAddress(
    req.socket.remoteAddress,
    { forwardedFor: req.headers['x-forwarded-for'], realIp: req.headers['x-real-ip'] },
    trust,
  )
}

/** The host a request was made to: the first `x-forwarded-host` behind a trusted proxy, else `Host`. */
export function requestHost(req: IncomingMessage, trustProxy: boolean): string {
  const fwd = trustProxy
    ? String(req.headers['x-forwarded-host'] ?? '')
        .split(',')[0]
        ?.trim()
    : ''
  return fwd || req.headers.host || ''
}

/** Parses a `cookie` header into name/value pairs, keeping the raw pairs for rebuilding. */
export function parseCookies(header: string | undefined): { name: string; value: string; raw: string }[] {
  if (!header) return []
  return header
    .split(';')
    .map((p) => p.trim())
    .filter(Boolean)
    .map((raw) => {
      const i = raw.indexOf('=')
      const name = (i < 0 ? raw : raw.slice(0, i)).trim()
      const value = i < 0 ? '' : raw.slice(i + 1).trim()
      return { name, value, raw }
    })
}

/** The `cookie` header a preview gets: everything but the harness's cookies (`mp_*`). */
export function previewRequestCookies(header: string | undefined): string | undefined {
  const kept = parseCookies(header).filter((c) => !HARNESS_COOKIE_RE.test(c.name))
  return kept.length ? kept.map((c) => c.raw).join('; ') : undefined
}

/**
 * Whether a preview's `Set-Cookie` may reach the browser: only host-only cookies for the preview
 * origin itself (no `Domain`, which would reach other hosts such as the harness), and never one
 * named like the harness's cookies.
 */
export function allowedSetCookie(line: string): boolean {
  const [pair, ...attrs] = line.split(';')
  const name = (pair ?? '').split('=')[0]!.trim()
  if (!name || HARNESS_COOKIE_RE.test(name) || /^__(host|secure)-mp_/i.test(name)) return false
  return !attrs.some((a) => /^\s*domain\s*=/i.test(a))
}

/** `Content-Security-Policy` of every preview response: only the harness UI may frame it. */
export const frameAncestors = (harnessOrigin: string | null) => `frame-ancestors ${harnessOrigin ?? "'none'"}`

/**
 * The preview listener: a plain Node HTTP server that serves nothing but the proxied app.
 *
 * - `GET /__mp_preview/auth?token=` exchanges a preview token for the preview cookie and redirects
 *   to `/`.
 * - Everything else (HTTP and WebSocket upgrades) is proxied to the environment's port, found from
 *   the cookie (and, in domain mode, checked against the host), with the harness's cookies and any
 *   `Authorization` stripped, `Host` rewritten, and `frame-ancestors <harness>` added to responses.
 */
export function createPreviewProxy(deps: PreviewProxyDeps): {
  server: Server
  /** Forgets what it knew about a share (revoked, approved, ended): the next request asks again. */
  forgetShare(shareId: string): void
  close(): void
} {
  const agent = new Agent({ keepAlive: true, maxSockets: 64 })
  const accessCache = new Map<string, { at: number; ok: boolean }>()
  /** Upgraded connections: the HTTP server doesn't close those itself. */
  const tunnels = new Set<Duplex>()
  /** The grant each open client socket was let in with: checked again while it stays open. */
  const opened = new Map<Duplex, PreviewScope>()
  const log = deps.logger
  const shareCache = new Map<string, { at: number; ok: boolean }>()
  const shareTries = new RateLimiter(SHARE_EXCHANGE_LIMIT, 60_000, deps.now)

  /** Whether a grant may open the preview: the viewer's own access, or the share it came through. */
  const grantAllowed = async (grant: PreviewScope) => {
    if (!grant.shareId) return viewerMayPreview(grant.contactId)
    if (!deps.shareAllows) return false
    const k = `${grant.shareId}\0${grant.contactId}\0${grant.envId}\0${grant.port}`
    const hit = shareCache.get(k)
    if (hit && deps.now() - hit.at < SHARE_CACHE_MS) return hit.ok
    const ok = await deps.shareAllows(grant).catch(() => false)
    if (shareCache.size > 5000) shareCache.clear()
    shareCache.set(k, { at: deps.now(), ok })
    return ok
  }

  const clientOf = (req: IncomingMessage) => clientAddressOf(req, deps.trustProxy)

  const viewerMayPreview = async (contactId: string) => {
    const hit = accessCache.get(contactId)
    if (hit && deps.now() - hit.at < ACCESS_CACHE_MS) return hit.ok
    const contact = (await deps.directory.contacts.get(contactId)) as StoredRecord<ContactData> | null
    const access = accessOf(contact)
    const ok = !!access && atLeast(access, 'member')
    accessCache.set(contactId, { at: deps.now(), ok })
    return ok
  }

  const hostOf = (req: IncomingMessage) => requestHost(req, !!deps.trustProxy)

  /** In domain mode the host names the preview; the grant must be for that very one. */
  const hostMatches = (req: IncomingMessage, scope: PreviewScope) => {
    if (deps.mode.kind !== 'domain') return true
    const parsed = parsePreviewHost(hostOf(req), deps.mode.domain)
    return !!parsed && parsed.label === previewLabel(scope.envId, scope.port)
  }

  const target = async (scope: PreviewScope): Promise<PreviewTarget | { status: number; message: string }> => {
    if (!deps.containers?.previewTarget) return { status: 404, message: 'live previews are off' }
    try {
      return await deps.containers.previewTarget!(scope.envId, scope.port)
    } catch (e) {
      if (isMpError(e, 'not_found')) return { status: 404, message: 'this preview has ended: its environment is gone' }
      log.warn('preview target unavailable', { envId: scope.envId, port: scope.port, err: errorMessage(e) })
      return { status: 502, message: 'the preview is not reachable right now' }
    }
  }

  /** The grant behind the request's preview cookie, and where it points. */
  const resolve = async (req: IncomingMessage): Promise<Resolved> => {
    const cookie = parseCookies(req.headers.cookie).find((c) => c.name === PREVIEW_COOKIE)
    if (!cookie) return { ok: false, status: 401, message: 'open this preview from the harness UI', bounce: true }
    const r = deps.signer.checkCookie(decodeURIComponent(cookie.value))
    // A desktop's grant opens its viewer only, never the port as an app.
    if (!r.ok || r.grant.desktop)
      return { ok: false, status: 401, message: 'this preview link has expired: open it again from the harness UI', bounce: true }
    if (!hostMatches(req, r.grant)) return { ok: false, status: 403, message: 'this preview cookie is for another preview' }
    if (!(await grantAllowed(r.grant)))
      return {
        ok: false,
        status: 403,
        message: r.grant.shareId ? 'this share has ended or was revoked' : 'you may not open previews',
        // A share that ended: the viewer may still be allowed on their own, or by another share.
        ...(r.grant.shareId ? { bounce: true } : {}),
      }
    const t = await target(r.grant)
    if ('status' in t) return { ok: false, ...t }
    return { ok: true, grant: r.grant, target: t, refresh: deps.signer.dueForRefresh(r.grant) }
  }

  /**
   * The grant behind a desktop page's (or its socket's) cookie: a desktop grant for exactly this
   * environment and port. Its cookie's `Path` is the desktop's page, so each desktop has its own.
   */
  const resolveDesktop = async (req: IncomingMessage, envId: string, port: number): Promise<Resolved> => {
    const grants = parseCookies(req.headers.cookie)
      .filter((c) => c.name === DESKTOP_COOKIE)
      .map((c) => deps.signer.checkCookie(decodeURIComponent(c.value)))
    const r = grants.find((g) => g.ok && g.grant.desktop && g.grant.envId === envId && g.grant.port === port)
    if (!r?.ok) return { ok: false, status: 401, message: 'open this desktop from the harness UI', bounce: true }
    if (!hostMatches(req, r.grant)) return { ok: false, status: 403, message: 'this desktop cookie is for another preview' }
    if (!(await viewerMayPreview(r.grant.contactId))) return { ok: false, status: 403, message: 'you may not open desktops' }
    const t = await target(r.grant)
    if ('status' in t) return { ok: false, ...t }
    return { ok: true, grant: r.grant, target: t, refresh: false }
  }

  const cookieHeader = (req: IncomingMessage, scope: PreviewScope) => {
    const secure = deps.secure(req)
    const maxAge = Math.floor(deps.signer.cookieTtlMs / 1000)
    return [
      scope.desktop
        ? `${DESKTOP_COOKIE}=${encodeURIComponent(deps.signer.cookie(scope))}`
        : `${PREVIEW_COOKIE}=${encodeURIComponent(deps.signer.cookie(scope))}`,
      scope.desktop ? `Path=${desktopPath(scope.envId, scope.port)}` : 'Path=/',
      'HttpOnly',
      `Max-Age=${maxAge}`,
      // SameSite=None lets the harness UI's frame send it; browsers only accept that with Secure.
      secure ? 'SameSite=None; Secure' : 'SameSite=Lax',
    ].join('; ')
  }

  const baseHeaders = (req: IncomingMessage): OutgoingHttpHeaders => ({
    'content-security-policy': frameAncestors(deps.harnessOrigin(hostOf(req))),
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
  })

  /** A refusal: a line of text, or for a browser's page load a notice page (src/http/notice-page.ts) back to the harness. */
  const page = (req: IncomingMessage, res: ServerResponse, status: number, message: string) => {
    if (!wantsPage(req.headers, req.method)) {
      res.writeHead(status, { ...baseHeaders(req), 'content-type': 'text/plain; charset=utf-8' })
      return res.end(`${message}\n`)
    }
    const harness = deps.harnessOrigin(hostOf(req))
    res.writeHead(status, {
      ...baseHeaders(req),
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': noticeCsp({ frameAncestors: harness ?? "'none'" }),
    })
    res.end(
      req.method === 'HEAD'
        ? undefined
        : statusNotice(status, message, harness ? { actions: [{ label: 'Open vegan', href: `${harness}/` }] } : {}),
    )
  }

  /** Which preview a request is for, when the request says: the host in domain mode, else the where cookie. */
  const whereOf = (req: IncomingMessage): { env: string; port: number } | null => {
    if (deps.mode.kind === 'domain') {
      const parsed = parsePreviewHost(hostOf(req), deps.mode.domain)
      if (!parsed) return null
      return { env: parsed.label.slice(0, -(String(parsed.port).length + 1)), port: parsed.port }
    }
    const w = parseCookies(req.headers.cookie).find((c) => c.name === PREVIEW_WHERE_COOKIE)
    const m = w ? /^([A-Za-z0-9_.-]{1,128})~(\d{1,5})$/.exec(decodeURIComponent(w.value)) : null
    return m ? { env: m[1]!, port: Number(m[2]) } : null
  }

  /**
   * Sends a viewer without a valid cookie to the harness (HARNESS_OPEN_PATH), which checks who they are and sends them
   * back to `path` with a fresh token. Only for page loads (GET of a document): a frame or a script can't follow a
   * sign-in, and a socket can't be redirected. False when it can't (then the caller answers with its own error).
   */
  function bounce(req: IncomingMessage, res: ServerResponse, where: { env: string; port: number } | null, path: string): boolean {
    if (!where || (req.method !== 'GET' && req.method !== 'HEAD')) return false
    const dest = req.headers['sec-fetch-dest']
    if (dest !== undefined && dest !== 'document') return false
    const harness = deps.harnessOrigin(hostOf(req))
    const safe = safeLocalPath(path)
    if (!harness || !safe) return false
    const q = new URLSearchParams({ env: where.env, port: String(where.port), path: safe })
    res.writeHead(302, { ...baseHeaders(req), location: `${harness}${HARNESS_OPEN_PATH}?${q}` })
    res.end()
    return true
  }

  /** The port-mode cookie that remembers which preview this origin shows (see PREVIEW_WHERE_COOKIE). */
  const whereCookie = (req: IncomingMessage, scope: PreviewScope) =>
    [
      `${PREVIEW_WHERE_COOKIE}=${encodeURIComponent(`${scope.envId}~${scope.port}`)}`,
      'Path=/',
      'HttpOnly',
      `Max-Age=${WHERE_TTL_S}`,
      deps.secure(req) ? 'SameSite=None; Secure' : 'SameSite=Lax',
    ].join('; ')

  /** `/__mp_preview/open?env=&port=`: the app at `/` with a cookie for it, else the harness to get one. */
  async function openEntry(req: IncomingMessage, res: ServerResponse, url: URL) {
    const env = url.searchParams.get('env') ?? ''
    const port = Number(url.searchParams.get('port'))
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(env) || !Number.isInteger(port) || port < 1 || port > 65535)
      return page(req, res, 400, 'not a preview')
    const r = await resolve(req)
    if (r.ok && r.grant.envId.toLowerCase() === env.toLowerCase() && r.grant.port === port) {
      res.writeHead(302, { ...baseHeaders(req), location: '/' })
      return res.end()
    }
    if (bounce(req, res, { env, port }, '/')) return
    return page(req, res, 401, 'open this preview from the harness UI')
  }

  async function exchange(req: IncomingMessage, res: ServerResponse, url: URL) {
    const token = url.searchParams.get('token') ?? ''
    const r = deps.signer.checkToken(token)
    if (!r.ok) {
      const why = r.reason === 'expired' ? 'has expired' : r.reason === 'used' ? 'was already used' : 'is not valid'
      return page(req, res, 401, `this preview link ${why}: open the preview again from the harness UI`)
    }
    if (!hostMatches(req, r.grant)) return page(req, res, 403, 'this preview link is for another preview')
    if (!(await grantAllowed(r.grant)))
      return page(req, res, 403, r.grant.shareId ? 'this share has ended or was revoked' : 'you may not open previews')
    const t = await target(r.grant)
    if ('status' in t) return page(req, res, t.status, t.message)
    if (!deps.signer.redeemToken(token).ok) return page(req, res, 401, 'this preview link was already used')
    // The token never stays in the address bar: the app (or the page the viewer was bounced from) at a clean URL.
    const next = safeLocalPath(url.searchParams.get('next'))
    const location = r.grant.desktop
      ? `${desktopPath(r.grant.envId, r.grant.port)}${url.searchParams.get('thumbnail') === '1' ? '?thumbnail=1' : ''}`
      : next && !next.startsWith(RESERVED_PREFIX)
        ? next
        : '/'
    const cookies = [
      cookieHeader(req, r.grant),
      ...(deps.mode.kind === 'port' && !r.grant.desktop ? [whereCookie(req, r.grant)] : []),
    ]
    res.writeHead(302, { ...baseHeaders(req), location, 'set-cookie': cookies })
    res.end()
  }

  /**
   * A public share's key for a cookie of this preview only: rate limited per client, checked by the harness (the
   * share is public, approved, live, and the key is its own), then the app full-screen at `/`.
   */
  async function shareExchange(req: IncomingMessage, res: ServerResponse, url: URL) {
    const addr = clientOf(req)
    if (!shareTries.hit(addr)) {
      res.writeHead(429, { ...baseHeaders(req), 'content-type': 'text/plain; charset=utf-8', 'retry-after': '60' })
      return res.end('too many tries: wait a minute\n')
    }
    const id = url.searchParams.get('id') ?? ''
    const key = url.searchParams.get('key') ?? ''
    if (!deps.openPublicShare || !id || !key) return page(req, res, 404, 'not found')
    const opened = await deps.openPublicShare(id, key)
    if (!opened.ok) return page(req, res, opened.status, opened.message)
    const scope: PreviewScope = { envId: opened.envId, port: opened.port, contactId: `share:${id}`, shareId: id }
    if (!hostMatches(req, scope)) return page(req, res, 403, 'this share link is for another preview')
    const t = await target(scope)
    if ('status' in t) return page(req, res, t.status, t.message)
    res.writeHead(302, { ...baseHeaders(req), location: '/', 'set-cookie': cookieHeader(req, scope) })
    res.end()
  }

  /**
   * A person's own link (`/__mp_preview/s/<share>.<contact>.<key>`): rate limited per client, checked by the harness
   * (the person is still on the live share, the key is theirs), then a cookie for this preview, in their name, and the
   * app at `/`: the key never stays in the address bar.
   */
  async function personalExchange(req: IncomingMessage, res: ServerResponse, url: URL) {
    if (!shareTries.hit(clientOf(req))) {
      res.writeHead(429, { ...baseHeaders(req), 'content-type': 'text/plain; charset=utf-8', 'retry-after': '60' })
      return res.end('too many tries: wait a minute\n')
    }
    const m = /^([A-Za-z0-9_]{1,64})\.([A-Za-z0-9_]{1,64})\.([A-Za-z0-9_-]{16,64})$/.exec(
      url.pathname.slice(PERSONAL_LINK_PREFIX.length),
    )
    if (!m || !deps.openPersonalLink) return page(req, res, 404, 'this link is not valid')
    const [, shareId, contactId, key] = m as unknown as [string, string, string, string]
    const opened = await deps.openPersonalLink(shareId, contactId, key)
    if (!opened.ok) return page(req, res, opened.status, opened.message)
    const scope: PreviewScope = { envId: opened.envId, port: opened.port, contactId, shareId, link: true }
    if (!hostMatches(req, scope)) return page(req, res, 403, 'this link is for another preview')
    const t = await target(scope)
    if ('status' in t) return page(req, res, t.status, t.message)
    const cookies = [cookieHeader(req, scope), ...(deps.mode.kind === 'port' ? [whereCookie(req, scope)] : [])]
    res.writeHead(302, { ...baseHeaders(req), location: '/', 'set-cookie': cookies })
    res.end()
  }

  /** The viewer script, noVNC's modules, and each desktop's viewer page. */
  async function desktopAsset(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname === VIEWER_SCRIPT_PATH || url.pathname.startsWith(NOVNC_PREFIX)) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        page(req, res, 405, 'method not allowed')
        return true
      }
      const file =
        url.pathname === VIEWER_SCRIPT_PATH
          ? { body: Buffer.from(viewerScript()), type: 'text/javascript; charset=utf-8' }
          : await novncFile(url.pathname.slice(NOVNC_PREFIX.length))
      if (!file) {
        page(req, res, 404, 'not found')
        return true
      }
      // Public code, the same for every desktop.
      res.writeHead(200, { ...baseHeaders(req), 'content-type': file.type, 'cache-control': 'public, max-age=3600' })
      res.end(req.method === 'HEAD' ? undefined : file.body)
      return true
    }
    const d = parseDesktopPath(url.pathname)
    if (!d) return false
    if (d.rest !== '' || (req.method !== 'GET' && req.method !== 'HEAD')) {
      page(
        req,
        res,
        d.rest === DESKTOP_SOCKET ? 426 : 404,
        d.rest === DESKTOP_SOCKET ? 'a WebSocket is needed here' : 'not found',
      )
      return true
    }
    const r = await resolveDesktop(req, d.envId, d.port)
    if (!r.ok) {
      if (!(r.bounce && bounce(req, res, { env: d.envId, port: d.port }, `${url.pathname}${url.search}`)))
        page(req, res, r.status, r.message)
      return true
    }
    res.writeHead(200, {
      ...baseHeaders(req),
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': desktopPageCsp(hostOf(req), frameAncestors(deps.harnessOrigin(hostOf(req)))),
    })
    res.end(
      desktopPage({
        viewOnly: d.port === deps.desktopViewPort,
        thumbnail: url.searchParams.get('thumbnail') === '1',
        title: 'Desktop',
      }),
    )
    return true
  }

  /** Headers for the upstream request: harness credentials out, `Host` and same-origin headers rewritten. */
  function upstreamHeaders(req: IncomingMessage, port: number, upgrade: boolean): OutgoingHttpHeaders {
    const connectionListed = String(req.headers.connection ?? '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean)
    const out: OutgoingHttpHeaders = {}
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue
      if (STRIPPED_REQUEST.has(k) || HOP_BY_HOP.has(k) || connectionListed.includes(k) || k.startsWith('x-forwarded-')) continue
      out[k] = v
    }
    // The exposed port: what the app listens on in its container, whatever address reaches it.
    const inner = `localhost:${port}`
    out.host = inner
    const cookies = previewRequestCookies(req.headers.cookie)
    if (cookies) out.cookie = cookies
    const host = hostOf(req)
    const proto = deps.secure(req) ? 'https' : 'http'
    const self = `${proto}://${host}`
    // To the app it looks like it is served at localhost:<port>, as dev servers expect.
    if (typeof out.origin === 'string' && out.origin === self) out.origin = `http://${inner}`
    if (typeof out.referer === 'string' && out.referer.startsWith(`${self}/`))
      out.referer = `http://${inner}${out.referer.slice(self.length)}`
    out['x-forwarded-host'] = host
    out['x-forwarded-proto'] = proto
    if (upgrade) {
      out.connection = 'Upgrade'
      out.upgrade = String(req.headers.upgrade ?? 'websocket')
    }
    return out
  }

  /** A redirect to the app's own inner address becomes a path on the preview origin. */
  function rewriteLocation(loc: string, port: number, t: PreviewTarget): string {
    try {
      const u = new URL(loc)
      const inner = new Set([port, t.port].flatMap((p) => [`localhost:${p}`, `127.0.0.1:${p}`, `${t.host}:${p}`, `0.0.0.0:${p}`]))
      if ((u.protocol === 'http:' || u.protocol === 'https:') && inner.has(u.host)) return `${u.pathname}${u.search}${u.hash}`
    } catch {
      // relative: fine as is
    }
    return loc
  }

  function responseHeaders(req: IncomingMessage, up: IncomingMessage, port: number, t: PreviewTarget, refresh: string | null) {
    const connectionListed = String(up.headers.connection ?? '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
    const out: OutgoingHttpHeaders = {}
    for (const [k, v] of Object.entries(up.headers)) {
      if (v === undefined || HOP_BY_HOP.has(k) || connectionListed.includes(k)) continue
      if (k === 'set-cookie') {
        const kept = (Array.isArray(v) ? v : [v]).filter(allowedSetCookie)
        if (kept.length) out[k] = kept
        continue
      }
      out[k] = k === 'location' && typeof v === 'string' ? rewriteLocation(v, port, t) : v
    }
    if (refresh) out['set-cookie'] = [...((out['set-cookie'] as string[] | undefined) ?? []), refresh]
    // A policy of its own (comma-separated policies all apply): the app's CSP, if any, still holds.
    const own = up.headers['content-security-policy']
    const ours = frameAncestors(deps.harnessOrigin(hostOf(req)))
    out['content-security-policy'] = own ? `${own}, ${ours}` : ours
    return out
  }

  async function proxy(req: IncomingMessage, res: ServerResponse) {
    const r = await resolve(req)
    if (!r.ok) {
      if (r.bounce && bounce(req, res, whereOf(req), req.url ?? '/')) return
      return page(req, res, r.status, r.message)
    }
    deps.onUse?.(r.grant.envId, 0)
    const refresh = r.refresh ? cookieHeader(req, r.grant) : null
    const up = request({
      host: r.target.host,
      port: r.target.port,
      method: req.method,
      path: req.url ?? '/',
      headers: upstreamHeaders(req, r.grant.port, false),
      agent,
    })
    up.on('response', (ur) => {
      res.writeHead(ur.statusCode ?? 502, ur.statusMessage, responseHeaders(req, ur, r.grant.port, r.target, refresh))
      ur.pipe(res)
      ur.on('error', () => res.destroy())
    })
    up.on('error', (e) => {
      log.debug('preview upstream error', { envId: r.grant.envId, port: r.grant.port, err: errorMessage(e) })
      if (!res.headersSent) page(req, res, 502, 'the preview did not answer: is the app listening on 0.0.0.0?')
      else res.destroy()
    })
    res.on('close', () => {
      if (!res.writableFinished) up.destroy()
    })
    req.pipe(up)
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const other = deps.hosts?.find((h) => h.matches(hostOf(req)))
    if (other) return other.request(req, res)
    const url = new URL(req.url ?? '/', 'http://preview.invalid')
    // A service worker controls every page under its scope on its origin. In port mode one origin serves every
    // preview, desktop and artifact, so one app's worker would see (and could answer for) all of them, tokens and
    // keys in their URLs included. In domain mode each app has an origin of its own, so only the reserved paths refuse.
    if (req.headers['service-worker'] === 'script' && (deps.mode.kind === 'port' || url.pathname.startsWith(RESERVED_PREFIX)))
      return page(req, res, 403, 'service workers are not served on this origin')
    if (url.pathname === PREVIEW_AUTH_PATH) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return page(req, res, 405, 'method not allowed')
      return exchange(req, res, url)
    }
    if (url.pathname.startsWith(PERSONAL_LINK_PREFIX)) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return page(req, res, 405, 'method not allowed')
      return personalExchange(req, res, url)
    }
    if (url.pathname === PREVIEW_OPEN_PATH) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return page(req, res, 405, 'method not allowed')
      return openEntry(req, res, url)
    }
    if (url.pathname === PREVIEW_SHARE_PATH) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return page(req, res, 405, 'method not allowed')
      return shareExchange(req, res, url)
    }
    if (await desktopAsset(req, res, url)) return
    for (const h of deps.reserved ?? []) if (await h(req, res, url)) return
    if (url.pathname.startsWith(RESERVED_PREFIX)) return page(req, res, 404, 'not found')
    return proxy(req, res)
  }

  const refuseUpgrade = (socket: Duplex, status: number) => {
    socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ''}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  }

  /** WebSocket (and other) upgrades, e.g. a dev server's hot reload. */
  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const other = deps.hosts?.find((h) => h.matches(hostOf(req)))
    if (other) return other.upgrade(req, socket, head)
    socket.on('error', () => socket.destroy())
    tunnels.add(socket)
    socket.on('close', () => tunnels.delete(socket))
    const url = new URL(req.url ?? '/', 'http://preview.invalid')
    const desk = parseDesktopPath(url.pathname)
    if (url.pathname.startsWith(RESERVED_PREFIX) && desk?.rest !== DESKTOP_SOCKET) return refuseUpgrade(socket, 404)
    // Only the preview's own pages may open its sockets (the cookie is SameSite=None).
    const origin = req.headers.origin
    if (origin) {
      let o: string
      try {
        o = new URL(origin).host
      } catch {
        return refuseUpgrade(socket, 403)
      }
      if (o !== hostOf(req).toLowerCase()) return refuseUpgrade(socket, 403)
    }
    const r = desk ? await resolveDesktop(req, desk.envId, desk.port) : await resolve(req)
    if (!r.ok) return refuseUpgrade(socket, r.status)
    opened.set(socket, r.grant)
    socket.once('close', () => opened.delete(socket))
    if (deps.onUse) {
      const { envId } = r.grant
      deps.onUse(envId, 1)
      socket.once('close', () => deps.onUse?.(envId, -1))
    }
    // A desktop's socket is the bridge's own, at its root.
    const path = desk ? '/' : (req.url ?? '/')
    const upstream: Socket = connect({ host: r.target.host, port: r.target.port })
    tunnels.add(upstream)
    upstream.on('close', () => tunnels.delete(upstream))
    const fail = () => {
      upstream.destroy()
      socket.destroy()
    }
    upstream.on('error', () => {
      if (!socket.destroyed) refuseUpgrade(socket, 502)
      upstream.destroy()
    })
    socket.on('close', () => upstream.destroy())
    upstream.on('connect', () => {
      const headers = upstreamHeaders(req, r.grant.port, true)
      const lines = [`${req.method ?? 'GET'} ${path} HTTP/1.1`]
      for (const [k, v] of Object.entries(headers)) for (const one of Array.isArray(v) ? v : [v]) lines.push(`${k}: ${one}`)
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`)
      if (head.length) upstream.write(head)
      // The answer's head goes through the same Set-Cookie filter as normal responses.
      let buf = Buffer.alloc(0)
      const onData = (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk])
        const end = buf.indexOf('\r\n\r\n')
        if (end < 0) {
          if (buf.length > 64 * 1024) fail()
          return
        }
        upstream.off('data', onData)
        const [status, ...rest] = buf.subarray(0, end).toString('latin1').split('\r\n')
        const kept = rest.filter((l) => {
          const i = l.indexOf(':')
          const name = l.slice(0, i).trim().toLowerCase()
          return name !== 'set-cookie' || allowedSetCookie(l.slice(i + 1).trim())
        })
        socket.write(`${[status, ...kept].join('\r\n')}\r\n\r\n`)
        const tail = buf.subarray(end + 4)
        if (tail.length) socket.write(tail)
        upstream.pipe(socket)
        socket.pipe(upstream)
      }
      upstream.on('data', onData)
    })
  }

  /**
   * Open sockets keep going after the request that opened them: a revoked share, a person taken off it, or a viewer
   * who lost access would keep their hot reload or desktop. Their grants are checked again, and refused ones closed.
   */
  const recheck = async (only?: (g: PreviewScope) => boolean) => {
    for (const [socket, grant] of opened) {
      if (only && !only(grant)) continue
      const ok = grant.desktop ? await viewerMayPreview(grant.contactId) : await grantAllowed(grant)
      if (!ok) {
        opened.delete(socket)
        socket.destroy()
      }
    }
  }
  const sweep = setInterval(() => {
    recheck().catch((e) => log.warn('preview socket recheck failed', { err: errorMessage(e) }))
  }, ACCESS_CACHE_MS)
  sweep.unref?.()

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      log.error('preview request failed', { err: errorMessage(e) })
      if (!res.headersSent) page(req, res, 500, 'internal error')
      else res.destroy()
    })
  })
  server.on('upgrade', (req, socket, head) => {
    upgrade(req, socket, head).catch((e) => {
      log.error('preview upgrade failed', { err: errorMessage(e) })
      socket.destroy()
    })
  })
  return {
    server,
    forgetShare(shareId: string) {
      for (const k of shareCache.keys()) if (k.startsWith(`${shareId}\0`)) shareCache.delete(k)
      recheck((g) => g.shareId === shareId).catch((e) =>
        log.warn('preview socket recheck failed', { shareId, err: errorMessage(e) }),
      )
    },
    close() {
      clearInterval(sweep)
      opened.clear()
      agent.destroy()
      for (const t of tunnels) t.destroy()
      tunnels.clear()
    },
  }
}
