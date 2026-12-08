import { randomBytes } from 'node:crypto'
import { Agent, type IncomingMessage, type OutgoingHttpHeaders, STATUS_CODES, type ServerResponse, request } from 'node:http'
import { type Socket, connect } from 'node:net'
import type { Duplex } from 'node:stream'
import { APP_CHANGED, type App, type AppViewFacts, type Apps, appNameOfHost } from '@mp/apps'
import type { PreviewTarget } from '@mp/containers'
import { type EventBus, type Logger, errorMessage } from '@mp/core'
import type { ContactData, Directory } from '@mp/directory'
import type { StoredRecord } from '@mp/store'
import { accessOf, guestable } from '../auth/access.ts'
import { type HostHandler, allowedSetCookie, parseCookies, previewRequestCookies, safeLocalPath } from '../previews/proxy.ts'
import type { PreviewGrant, PreviewSigner } from '../previews/tokens.ts'

/** The app origin's own cookie: signed, httpOnly, host-only (one per app). */
export const APP_COOKIE = 'mp_app'
/** Reserved on every app origin: the token exchange and the status the "Starting…" page polls. Never proxied. */
export const APP_RESERVED_PREFIX = '/__mp_app/'
export const APP_AUTH_PATH = '/__mp_app/auth'
export const APP_STATUS_PATH = '/__mp_app/status'
/** The harness route an app origin bounces a viewer without a cookie to (src/apps/index.ts). */
export const HARNESS_APP_OPEN = '/apps/open'
/** How long a request for a sleeping app waits for it before a 503 (browsers get the "Starting…" page at once). */
export const WAKE_WAIT_MS = 20_000
/** How long a viewer's access is trusted before it is checked again (dropped at once when the app's sharing changes). */
const ACCESS_CACHE_MS = 30_000
/** How long an app looked up by name is trusted (dropped at once when it changes). */
const APP_CACHE_MS = 5_000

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
/** Request headers an app never gets from the browser: the harness's CSRF header, and ones the harness sets itself. */
const STRIPPED = (k: string) =>
  k === 'cookie' ||
  k === 'host' ||
  k === 'x-mp-csrf' ||
  k === 'forwarded' ||
  k.startsWith('x-forwarded-') ||
  k.startsWith('x-vegan-')

export interface AppFrontDeps {
  apps: Apps
  domain: string
  signer: PreviewSigner
  directory: Pick<Directory, 'contacts'>
  facts: AppViewFacts
  bus: EventBus
  logger: Logger
  now: () => number
  /** The harness's own origin (`PUBLIC_URL`), where viewers without a cookie are sent. */
  harnessOrigin: string | null
  secure(req: IncomingMessage): boolean
  hostOf(req: IncomingMessage): string
  /** How long a non-page request waits for a sleeping app. Default `WAKE_WAIT_MS`. */
  wakeWaitMs?: number
}

type Viewer = { contactId: string; name?: string } | { public: true }
type Access =
  | { ok: true; viewer: Viewer; refresh: PreviewGrant | null }
  | { ok: false; status: number; message: string; bounce: boolean }

const escapeHtml = (t: string) =>
  t.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!)

/** A page load the browser makes (not a frame's script, a fetch or a socket). */
const isNavigation = (req: IncomingMessage) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false
  const dest = req.headers['sec-fetch-dest']
  if (dest !== undefined) return dest === 'document'
  return String(req.headers.accept ?? '').includes('text/html')
}

/** The small "Starting <name>…" page: it polls the app's status and reloads once it serves. */
export function startingPage(name: string, nonce: string): string {
  const n = escapeHtml(name)
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Starting ${n}…</title><style nonce="${nonce}">
:root{color-scheme:light dark;--bg:#fafaf9;--fg:#1c1917;--mut:#78716c;--acc:#16a34a}
@media (prefers-color-scheme:dark){:root{--bg:#0c0a09;--fg:#f5f5f4;--mut:#a8a29e}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,sans-serif}
main{text-align:center;padding:24px 16px;max-width:28rem;box-sizing:border-box}h1,p{overflow-wrap:anywhere}.dot{width:12px;height:12px;border-radius:50%;background:var(--acc);margin:0 auto 16px;animation:p 1.2s ease-in-out infinite}
@keyframes p{0%,100%{opacity:.25;transform:scale(.8)}50%{opacity:1;transform:scale(1.1)}}h1{font-size:20px;margin:0 0 6px}p{color:var(--mut);margin:0}
</style></head><body><main><div class="dot" aria-hidden="true"></div><h1>Starting ${n}…</h1><p id="s">It was asleep. This takes a few seconds.</p></main><script nonce="${nonce}">
(function(){var t=0;function poll(){fetch('${APP_STATUS_PATH}',{credentials:'same-origin',cache:'no-store'}).then(function(r){return r.json()}).then(function(j){if(j.status==='running'){location.reload();return}if(j.status==='failed'){document.getElementById('s').textContent='It did not start: '+(j.reason||'ask the employee who made it.');return}if(++t<120)setTimeout(poll,1000)}).catch(function(){if(++t<120)setTimeout(poll,2000)})}setTimeout(poll,800)})();
</script></body></html>`
}

/**
 * The apps origin on the preview listener (docs/spec.md "Apps"): `<name>.<APPS_DOMAIN>`, never the harness's origin.
 *
 * - `GET /__mp_app/auth?token=&next=` exchanges a token from the harness (`/apps/open`) for the app's own cookie.
 * - Everything else is proxied to the app's container (WebSockets too), with the harness's cookies stripped, once the
 *   viewer may open it: a public app, or a valid cookie whose viewer it is (still) shared with. A page load without a
 *   cookie goes to the harness, which signs them in and sends them back.
 * - A sleeping app wakes: page loads get a "Starting…" page that polls `/__mp_app/status`; other requests wait up to
 *   20 s, then 503 with Retry-After.
 */
export function createAppFront(deps: AppFrontDeps): HostHandler & { close(): void } {
  const { apps, domain, signer, logger: log } = deps
  const agent = new Agent({ keepAlive: true, maxSockets: 64 })
  const tunnels = new Set<Duplex>()
  const byName = new Map<string, { at: number; app: App | null }>()
  const access = new Map<string, { at: number; ok: boolean; name?: string }>()
  const wakeWait = deps.wakeWaitMs ?? WAKE_WAIT_MS
  const off = deps.bus.subscribe<{ appId?: string; name?: string }>(APP_CHANGED, (m) => {
    if (m.payload.name) byName.delete(m.payload.name)
    for (const k of access.keys()) if (k.startsWith(`${m.payload.appId}:`)) access.delete(k)
  })

  const lookup = async (name: string) => {
    const hit = byName.get(name)
    if (hit && deps.now() - hit.at < APP_CACHE_MS) return hit.app
    const app = await apps.byName(name)
    if (byName.size > 5000) byName.clear()
    byName.set(name, { at: deps.now(), app })
    return app
  }

  const base = (_req: IncomingMessage): OutgoingHttpHeaders => ({
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
    // Nobody frames an app's own pages from another origin (the app's own policy still applies to what it serves).
    'content-security-policy': "frame-ancestors 'self'",
  })
  const text = (req: IncomingMessage, res: ServerResponse, status: number, message: string, extra: OutgoingHttpHeaders = {}) => {
    res.writeHead(status, { ...base(req), 'content-type': 'text/plain; charset=utf-8', ...extra })
    res.end(`${message}\n`)
  }

  const cookieHeader = (req: IncomingMessage, grant: { envId: string; contactId: string }) =>
    [
      `${APP_COOKIE}=${encodeURIComponent(signer.cookie({ envId: grant.envId, port: 0, contactId: grant.contactId }))}`,
      'Path=/',
      'HttpOnly',
      `Max-Age=${Math.floor(signer.cookieTtlMs / 1000)}`,
      deps.secure(req) ? 'SameSite=Lax; Secure' : 'SameSite=Lax',
    ].join('; ')

  /** Whether this person may open the app now (cached briefly; forgotten when the app's sharing changes). */
  const viewerMay = async (app: App, contactId: string) => {
    const k = `${app.id}:${contactId}`
    const hit = access.get(k)
    if (hit && deps.now() - hit.at < ACCESS_CACHE_MS) return hit
    const contact = (await deps.directory.contacts.get(contactId).catch(() => null)) as StoredRecord<ContactData> | null
    // Guests (signed in with Slack, no access of their own) open what's shared with them too.
    const level = accessOf(contact) ?? (guestable(contact) ? 'guest' : null)
    const ok = !!level && (await apps.canView(app, { contactId, admin: level === 'admin' }, deps.facts))
    const v = { at: deps.now(), ok, ...(contact?.data.name ? { name: contact.data.name } : {}) }
    if (access.size > 10_000) access.clear()
    access.set(k, v)
    return v
  }

  async function check(req: IncomingMessage, app: App): Promise<Access> {
    if (apps.isPublic(app)) return { ok: true, viewer: { public: true }, refresh: null }
    const cookie = parseCookies(req.headers.cookie).find((c) => c.name === APP_COOKIE)
    const r = cookie ? signer.checkCookie(decodeURIComponent(cookie.value)) : null
    if (!r?.ok || r.grant.envId !== app.id)
      return { ok: false, status: 401, message: `sign in to open ${app.data.name}`, bounce: true }
    const may = await viewerMay(app, r.grant.contactId)
    if (!may.ok) return { ok: false, status: 403, message: `${app.data.name} is not shared with you`, bounce: false }
    return {
      ok: true,
      viewer: { contactId: r.grant.contactId, ...(may.name ? { name: may.name } : {}) },
      refresh: signer.dueForRefresh(r.grant) ? r.grant : null,
    }
  }

  /** To the harness, which signs the viewer in (if needed), checks the app is shared with them, and sends them back. */
  const bounce = (req: IncomingMessage, res: ServerResponse, app: App, path: string) => {
    const safe = safeLocalPath(path) ?? '/'
    if (!deps.harnessOrigin) return text(req, res, 401, `open ${app.data.name} from the harness`)
    const q = new URLSearchParams({ app: app.data.name, path: safe })
    res.writeHead(302, { ...base(req), location: `${deps.harnessOrigin}${HARNESS_APP_OPEN}?${q}` })
    res.end()
  }

  async function exchange(req: IncomingMessage, res: ServerResponse, app: App, url: URL) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return text(req, res, 405, 'method not allowed')
    const token = url.searchParams.get('token') ?? ''
    const r = signer.checkToken(token)
    if (!r.ok)
      return text(req, res, 401, `this link ${r.reason === 'expired' ? 'has expired' : 'is not valid'}: open the app again`)
    if (r.grant.envId !== app.id) return text(req, res, 403, 'this link is for another app')
    if (!(await viewerMay(app, r.grant.contactId)).ok) return text(req, res, 403, `${app.data.name} is not shared with you`)
    if (!signer.redeemToken(token).ok) return text(req, res, 401, 'this link was already used: open the app again')
    const next = safeLocalPath(url.searchParams.get('next'))
    res.writeHead(302, {
      ...base(req),
      location: next && !next.startsWith(APP_RESERVED_PREFIX) ? next : '/',
      'set-cookie': cookieHeader(req, r.grant),
    })
    res.end()
  }

  /** The app running now (woken when needed, waiting at most `ms`), or null. */
  async function running(app: App, ms: number): Promise<{ app: App; target: PreviewTarget } | null> {
    const t = await apps.target(app).catch(() => null)
    if (t) return { app, target: t }
    let timer: ReturnType<typeof setTimeout> | undefined
    const woke = await Promise.race([
      apps.wake(app.id).catch((e) => {
        log.info('app did not wake', { app: app.data.name, err: errorMessage(e) })
        return null
      }),
      new Promise<null>((r) => {
        timer = setTimeout(() => r(null), ms)
      }),
    ])
    clearTimeout(timer)
    if (!woke) return null
    const target = await apps.target(woke).catch(() => null)
    return target ? { app: woke, target } : null
  }

  const upstreamHeaders = (req: IncomingMessage, viewer: Viewer, upgrade: boolean): OutgoingHttpHeaders => {
    const listed = String(req.headers.connection ?? '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
    const out: OutgoingHttpHeaders = {}
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || STRIPPED(k) || HOP_BY_HOP.has(k) || listed.includes(k)) continue
      out[k] = v
    }
    const host = deps.hostOf(req)
    out.host = host
    const cookies = previewRequestCookies(req.headers.cookie)
    if (cookies) out.cookie = cookies
    out['x-forwarded-host'] = host
    out['x-forwarded-proto'] = deps.secure(req) ? 'https' : 'http'
    // Who is looking, as the harness knows them: the app may use it (never trusted from the browser: stripped above).
    if ('contactId' in viewer) {
      out['x-vegan-user'] = viewer.contactId
      if (viewer.name) out['x-vegan-user-name'] = encodeURIComponent(viewer.name)
    }
    if (upgrade) {
      out.connection = 'Upgrade'
      out.upgrade = String(req.headers.upgrade ?? 'websocket')
    }
    return out
  }

  function proxy(req: IncomingMessage, res: ServerResponse, app: App, target: PreviewTarget, a: Extract<Access, { ok: true }>) {
    const refresh = a.refresh ? cookieHeader(req, a.refresh) : null
    const up = request({
      host: target.host,
      port: target.port,
      method: req.method,
      path: req.url ?? '/',
      headers: upstreamHeaders(req, a.viewer, false),
      agent,
    })
    up.on('response', (ur) => {
      const listed = String(ur.headers.connection ?? '')
        .split(',')
        .map((h) => h.trim().toLowerCase())
      const out: OutgoingHttpHeaders = {}
      for (const [k, v] of Object.entries(ur.headers)) {
        if (v === undefined || HOP_BY_HOP.has(k) || listed.includes(k)) continue
        if (k === 'set-cookie') {
          const kept = (Array.isArray(v) ? v : [v]).filter(allowedSetCookie)
          if (kept.length) out[k] = kept
          continue
        }
        out[k] = v
      }
      if (refresh) out['set-cookie'] = [...((out['set-cookie'] as string[] | undefined) ?? []), refresh]
      res.writeHead(ur.statusCode ?? 502, ur.statusMessage, out)
      ur.pipe(res)
      ur.on('error', () => res.destroy())
    })
    up.on('error', (e) => {
      log.debug('app upstream error', { app: app.data.name, err: errorMessage(e) })
      if (!res.headersSent) text(req, res, 502, `${app.data.name} did not answer`)
      else res.destroy()
    })
    res.on('close', () => {
      if (!res.writableFinished) up.destroy()
    })
    req.pipe(up)
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://app.invalid')
    const name = appNameOfHost(deps.hostOf(req), domain)
    const app = name ? await lookup(name) : null
    if (!app) return text(req, res, 404, name ? `there is no app called ${name}` : 'not an app')
    if (url.pathname === APP_AUTH_PATH) return exchange(req, res, app, url)
    const a = await check(req, app)
    if (!a.ok) {
      if (a.bounce && isNavigation(req) && !url.pathname.startsWith(APP_RESERVED_PREFIX))
        return bounce(req, res, app, `${url.pathname}${url.search}`)
      return text(req, res, a.status, a.message)
    }
    if (url.pathname === APP_STATUS_PATH) {
      const cur = (await apps.get(app.id)) ?? app
      res.writeHead(200, { ...base(req), 'content-type': 'application/json' })
      return res.end(
        JSON.stringify({ status: cur.data.status, ...(cur.data.status === 'failed' ? { reason: cur.data.statusReason } : {}) }),
      )
    }
    if (url.pathname.startsWith(APP_RESERVED_PREFIX)) return text(req, res, 404, 'not found')
    apps.touch(app.id)
    const now = await apps.target(app).catch(() => null)
    if (now) return proxy(req, res, app, now, a)
    if (isNavigation(req)) {
      // Asleep: wake it in the background and show a page that reloads once it serves.
      void apps.wake(app.id).catch((e) => log.info('app did not wake', { app: app.data.name, err: errorMessage(e) }))
      const nonce = randomBytes(12).toString('base64')
      res.writeHead(503, {
        ...base(req),
        'content-type': 'text/html; charset=utf-8',
        'retry-after': '5',
        'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'self'`,
        ...(a.refresh ? { 'set-cookie': cookieHeader(req, a.refresh) } : {}),
      })
      return res.end(req.method === 'HEAD' ? undefined : startingPage(app.data.name, nonce))
    }
    const r = await running(app, wakeWait)
    if (!r) return text(req, res, 503, `${app.data.name} is starting: try again in a few seconds`, { 'retry-after': '5' })
    return proxy(req, res, r.app, r.target, a)
  }

  const refuse = (socket: Duplex, status: number) =>
    socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ''}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)

  async function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    socket.on('error', () => socket.destroy())
    tunnels.add(socket)
    socket.on('close', () => tunnels.delete(socket))
    const url = new URL(req.url ?? '/', 'http://app.invalid')
    if (url.pathname.startsWith(APP_RESERVED_PREFIX)) return refuse(socket, 404)
    const host = deps.hostOf(req)
    // Only the app's own pages open its sockets.
    const origin = req.headers.origin
    if (origin) {
      try {
        if (new URL(origin).host !== host.toLowerCase()) return refuse(socket, 403)
      } catch {
        return refuse(socket, 403)
      }
    }
    const name = appNameOfHost(host, domain)
    const app = name ? await lookup(name) : null
    if (!app) return refuse(socket, 404)
    const a = await check(req, app)
    if (!a.ok) return refuse(socket, a.status)
    apps.touch(app.id)
    const r = await running(app, wakeWait)
    if (!r) return refuse(socket, 503)
    const upstream: Socket = connect({ host: r.target.host, port: r.target.port })
    tunnels.add(upstream)
    upstream.on('close', () => tunnels.delete(upstream))
    upstream.on('error', () => {
      if (!socket.destroyed) refuse(socket, 502)
      upstream.destroy()
    })
    socket.on('close', () => upstream.destroy())
    upstream.on('connect', () => {
      const lines = [`${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/1.1`]
      for (const [k, v] of Object.entries(upstreamHeaders(req, a.viewer, true)))
        for (const one of Array.isArray(v) ? v : [v]) lines.push(`${k}: ${one}`)
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`)
      if (head.length) upstream.write(head)
      let buf = Buffer.alloc(0)
      const onData = (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk])
        const end = buf.indexOf('\r\n\r\n')
        if (end < 0) {
          if (buf.length > 64 * 1024) {
            upstream.destroy()
            socket.destroy()
          }
          return
        }
        upstream.off('data', onData)
        const [status, ...rest] = buf.subarray(0, end).toString('latin1').split('\r\n')
        const kept = rest.filter((l) => {
          const i = l.indexOf(':')
          return l.slice(0, i).trim().toLowerCase() !== 'set-cookie' || allowedSetCookie(l.slice(i + 1).trim())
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

  return {
    matches: (host) => appNameOfHost(host, domain) !== null || host.toLowerCase().split(':')[0] === domain,
    request: async (req, res) => {
      await handleRequest(req, res).catch((e) => {
        log.error('app request failed', { err: errorMessage(e) })
        if (!res.headersSent) text(req, res, 500, 'internal error')
        else res.destroy()
      })
    },
    upgrade: async (req, socket, head) => {
      await handleUpgrade(req, socket, head).catch((e) => {
        log.error('app upgrade failed', { err: errorMessage(e) })
        socket.destroy()
      })
    },
    close() {
      off()
      agent.destroy()
      for (const t of tunnels) t.destroy()
      tunnels.clear()
    },
  }
}
