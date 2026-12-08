import type { AddressInfo } from 'node:net'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { DesktopToken, PreviewToken, SessionPreview } from '@mp/api'
import { DESKTOP_PORTS } from '@mp/containers'
import { DeniedError, NotFoundError, UnavailableError, errorMessage, type Json } from '@mp/core'
import type { Session } from '@mp/sessions'
import { Hono } from 'hono'
import { accessOf } from '../auth/access.ts'
import { principalOf, viewerOf } from '../auth/guard.ts'
import { ChatVisibility } from '../auth/visibility.ts'
import { ENV_USED_TOPIC, mayControlEnv } from '../environments/access.ts'
import { BadRequestError, jsonBody, requireString } from '../http/util.ts'
import type { Services } from '../services.ts'
import { previewMode, previewOrigin, previewsOff, refusePreviewOrigins, splitHost, type PreviewMode } from './origins.ts'
import { type HostHandler, PREVIEW_AUTH_PATH, clientAddressOf, createPreviewProxy, requestHost } from './proxy.ts'
import { type ShareRoutesOptions, shareChecks, shareRoutes } from './share-routes.ts'
import { PREVIEW_SHARE_TOPIC } from './shares.ts'
import { PreviewSigner } from './tokens.ts'

export {
  type HostHandler,
  PREVIEW_AUTH_PATH,
  PREVIEW_COOKIE,
  PREVIEW_SHARE_PATH,
  allowedSetCookie,
  frameAncestors,
  previewRequestCookies,
  requestHost,
} from './proxy.ts'
export * from './shares.ts'
export * from './desktop.ts'
export * from './origins.ts'
export * from './tokens.ts'

interface EnvMeta {
  id: string
  name?: string
  expose?: number[]
}
interface WorktreeMeta {
  key?: string
  path?: string
}

const envOf = (s: Session): EnvMeta | null => {
  const e = s.data.meta?.env as unknown as EnvMeta | undefined
  return e && typeof e === 'object' && typeof e.id === 'string' ? e : null
}
const exposedOf = (e: EnvMeta | null) => (Array.isArray(e?.expose) ? e.expose.filter((p) => Number.isInteger(p)) : [])
const worktreesOf = (s: Session): WorktreeMeta[] =>
  Array.isArray(s.data.meta?.worktrees) ? (s.data.meta.worktrees as unknown as WorktreeMeta[]) : []

export interface PreviewsOptions {
  /** The port the harness itself listens on (for the harness origin in port mode without `PUBLIC_URL`). */
  harnessPort: () => number | null
  /**
   * The ways to sign in offered to someone a preview bounced to the harness without a sign-in (after signing in they
   * come back to `next`). Default: the harness's own sign-in page. A new provider (e.g. Slack) adds its link here.
   */
  signInLinks?: ShareRoutesOptions['signInLinks']
}

export interface Previews {
  mode: PreviewMode
  signer: PreviewSigner
  /** Mount first on the harness app: refuses requests whose Host or Origin is a preview origin. */
  refuse: ReturnType<typeof refusePreviewOrigins>
  /** `POST /api/previews/token` and `GET /api/sessions/:id/preview`. */
  routes: Hono
  /** Whether previews can be served: a runtime with `previewTarget`, and a place to serve them. */
  enabled: boolean
  /**
   * Whether the listener can run at all (a preview port, or a domain with `PUBLIC_URL`), whatever the runtime: what
   * else it serves (artifacts) needs only this.
   */
  listenerAvailable: boolean
  /**
   * Adds a handler for paths under the listener's reserved `/__mp_preview/` prefix (artifacts, src/artifacts), before
   * `listen`. With one, the listener runs even while previews are off.
   */
  mount(handler: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>): void
  /** Adds a handler for whole hosts (apps, src/apps), before `listen`. With one, the listener runs even while previews are off. */
  mountHost(handler: HostHandler): void
  /** The harness origin allowed to frame what the listener serves, for a request to `host`. */
  harnessOrigin(host: string): string | null
  /** Whether a request to the listener came over https. */
  secure(req: IncomingMessage): boolean
  /** The host a request to the listener was made to (`x-forwarded-host` with TRUST_PROXY). */
  hostOf(req: IncomingMessage): string
  /** The client's address of a request to the listener (behind `TRUST_PROXY`, the right-most untrusted hop). */
  clientAddress(req: IncomingMessage): string
  /** Starts the preview listener (when enabled). Resolves with its port, or null. */
  listen(host: string, port?: number): Promise<number | null>
  /** The listener's bound port, when listening. */
  port(): number | null
  close(): Promise<void>
}

export const PORT_MODE_WARNING =
  'PREVIEW_DOMAIN is unset and more than one person can sign in: every preview, desktop and artifact shares one origin, ' +
  'so one preview could read the others a viewer can open. Set PREVIEW_DOMAIN (wildcard DNS and certificate, docs/setup.md)'

/**
 * Whether more than one person can use previews and artifacts (docs/spec.md "Live previews"): two people with an
 * access, or Sign in with Slack (guests open what's shared with them). Port mode is for one person only.
 */
export async function portModeShared(s: Pick<Services, 'config' | 'directory'>): Promise<boolean> {
  if (s.config.SLACK_SIGNIN_CLIENT_ID) return true
  let people = 0
  for (let offset = 0; ; offset += 500) {
    const page = await s.directory.contacts.list({ where: { kind: 'person' }, limit: 500, offset })
    for (const c of page.items) if (accessOf(c) && ++people > 1) return true
    if (page.items.length < 500) return false
  }
}

/**
 * Live previews (docs/spec.md "Live previews"): tokens for signed-in viewers, the preview listener
 * that proxies an environment's exposed ports on an origin of its own, and a tracker that tells the
 * UI when the commit an environment runs changes (the `preview.commit` live event).
 */
export function createPreviews(s: Services, opts: PreviewsOptions): Previews {
  const config = s.config
  const mode = previewMode(config)
  const signer = new PreviewSigner({
    ...(config.SECRETS_KEY ? { secretsKey: config.SECRETS_KEY } : {}),
    now: () => s.clock.now(),
  })
  const log = s.logger.child({ component: 'previews' })
  const runtime = s.containers
  let server: Server | null = null
  let proxyClose: (() => void) | null = null
  let forgetShare: ((id: string) => void) | null = null
  let boundPort: number | null = null

  const reasonOff = previewsOff(config, !!runtime?.previewTarget)
  const enabled = reasonOff === null
  const listenerAvailable = mode.kind === 'port' ? !!mode.port : !!config.PUBLIC_URL
  const mounted: ((req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>)[] = []
  const hosts: HostHandler[] = []

  /** The harness origin allowed to frame previews. */
  const harnessOrigin = (previewHost: string): string | null => {
    if (config.PUBLIC_URL) return new URL(config.PUBLIC_URL).origin
    if (mode.kind === 'domain') return null
    const port = opts.harnessPort() ?? config.PORT
    return `http://${splitHost(previewHost).name}:${port}`
  }

  const secure = (req: IncomingMessage) => {
    if (config.COOKIE_SECURE === 'true') return true
    if (config.COOKIE_SECURE === 'false') return false
    if (mode.kind === 'domain') return mode.scheme === 'https'
    if (config.PUBLIC_URL) return config.PUBLIC_URL.startsWith('https:')
    return !!config.TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https'
  }

  // ── Routes on the harness ────────────────────────────────────────────────
  const routes = new Hono()
  const visibility = new ChatVisibility(s)

  /** The session running an environment, when the viewer may read it (else 404, like the session itself). */
  const readableEnv = async (viewer: ReturnType<typeof principalOf>, envId: string) => {
    if (!enabled) throw new UnavailableError(`live previews are off: ${reasonOff}`)
    const info = await runtime!.getEnv(envId)
    if (!info) throw new NotFoundError('environment', envId)
    const sessionId = info.labels['mp.session']
    const session = sessionId ? await s.sessions.get(sessionId) : null
    const env = session ? envOf(session) : null
    if (!session || env?.id !== envId || !(await visibility.canReadSession(viewerOf(viewer), session)))
      throw new NotFoundError('environment', envId)
    return { info, session, env }
  }

  type Req = { req: { header(n: string): string | undefined; url: string } }
  const originOf = (c: Req, scope: { envId: string; port: number }) =>
    previewOrigin(config, scope, c.req.header('host') ?? new URL(c.req.url).host, boundPort ?? config.PREVIEW_PORT)
  const mint = (c: Req, scope: Parameters<PreviewSigner['token']>[0]) => {
    const { token, expiresAt } = signer.token(scope)
    const origin = originOf(c, scope)
    return {
      token,
      expiresAt: new Date(expiresAt).toISOString(),
      origin,
      url: `${origin}${PREVIEW_AUTH_PATH}?token=${encodeURIComponent(token)}`,
    }
  }

  routes.get('/api/sessions/:id/preview', async (c) => {
    const session = await s.sessions.require(c.req.param('id'))
    const env = envOf(session)
    if (!env)
      return c.json({ sessionId: session.id, envId: null, status: 'none', ports: [], commit: null } satisfies SessionPreview)
    const info = runtime ? await runtime.getEnv(env.id).catch(() => null) : null
    const status: SessionPreview['status'] = info ? info.status : 'missing'
    return c.json({
      sessionId: session.id,
      envId: env.id,
      status,
      ports: info ? exposedOf(env) : [],
      commit: info ? await commitOf(session) : null,
    } satisfies SessionPreview)
  })

  routes.post('/api/previews/token', async (c) => {
    const me = principalOf(c)
    const body = await jsonBody<{ envId?: unknown; port?: unknown }>(c)
    const envId = requireString(body.envId, 'envId')
    const port = Number(body.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new BadRequestError('port must be a port number')
    // The environment must exist, belong to a session the viewer may read, and that session must
    // still run it with this port.
    const { env } = await readableEnv(me, envId)
    if (!exposedOf(env).includes(port)) throw new NotFoundError('exposed port', `${envId}:${port}`)
    const t = mint(c, { envId, port, contactId: me.contactId })
    log.info('preview token issued', { envId, port, contactId: me.contactId })
    return c.json({ envId, port, ...t } satisfies PreviewToken)
  })

  // A desktop viewer: view-only for whoever may read the session, control for admins and the
  // session's requester. Each is its own port (the view-only VNC server refuses input).
  routes.post('/api/environments/:id/desktop', async (c) => {
    const me = principalOf(c)
    const body = await jsonBody<{ control?: unknown; thumbnail?: unknown }>(c)
    const envId = c.req.param('id')
    const { info, session } = await readableEnv(me, envId)
    if (!info.desktop) throw new NotFoundError('desktop', envId)
    const control = body.control === true && !body.thumbnail
    if (control && !(await mayControlEnv(s, me, session)))
      throw new DeniedError("only admins and the person the session's work is for can take control of its desktop")
    const port = control ? DESKTOP_PORTS.control : DESKTOP_PORTS.view
    const t = mint(c, { envId, port, contactId: me.contactId, desktop: true })
    log.info('desktop token issued', { envId, control, contactId: me.contactId })
    return c.json({
      envId,
      port,
      control,
      ...t,
      url: `${t.url}${body.thumbnail === true ? '&thumbnail=1' : ''}`,
    } satisfies DesktopToken)
  })

  // Shares of a port: `/p/<id>` links, checked against their audience (src/previews/share-routes.ts).
  routes.route(
    '/',
    shareRoutes(s, { enabled, reasonOff, mint, originOf, ...(opts.signInLinks ? { signInLinks: opts.signInLinks } : {}) }),
  )
  const checks = shareChecks(s)

  // ── The commit an environment runs ───────────────────────────────────────
  /** The newest commit of the session's first checkout. */
  async function commitOf(session: Session): Promise<SessionPreview['commit']> {
    const w = worktreesOf(session).find((x) => typeof x.path === 'string')
    if (!w?.path) return null
    try {
      const [head] = await s.git.log(w.path, 1)
      return head ? { sha: head.sha, subject: head.subject, ...(w.key ? { repo: w.key } : {}) } : null
    } catch {
      return null
    }
  }

  const lastCommit = new Map<string, string>()
  const checkCommit = async (sessionId: string) => {
    const session = await s.sessions.get(sessionId)
    const env = session ? envOf(session) : null
    if (!session || !env || !exposedOf(env).length) return
    const commit = await commitOf(session)
    if (!commit || lastCommit.get(sessionId) === commit.sha) return
    lastCommit.set(sessionId, commit.sha)
    s.bus.publish('preview.commit', { sessionId, envId: env.id, ...commit } as unknown as Json)
  }
  const watch = (sessionId: unknown) => {
    if (typeof sessionId !== 'string') return
    checkCommit(sessionId).catch((e) => log.debug('preview commit check failed', { sessionId, err: errorMessage(e) }))
  }
  // Commits come from git tools, and from the commit-on-stop policy when a run ends.
  const offs = [
    s.bus.subscribe<{ sessionId?: string; name?: string; isError?: boolean }>('tool.result', (m) => {
      if (!m.payload.isError && /^git\.(commit|checkout)$/.test(m.payload.name ?? '')) watch(m.payload.sessionId)
    }),
    s.bus.subscribe<{ sessionId?: string; to?: string }>('run.state', (m) => {
      if (['completed', 'failed', 'cancelled', 'suspended'].includes(m.payload.to ?? '')) watch(m.payload.sessionId)
    }),
    // A revoked, approved or ended share: the listener asks again on the next request, instead of trusting its cache.
    s.bus.subscribe<{ shareId?: string }>(PREVIEW_SHARE_TOPIC, (m) => {
      if (typeof m.payload.shareId === 'string') forgetShare?.(m.payload.shareId)
    }),
    // Shares die with their environment (they are also checked on every use).
    s.bus.subscribe<{ envId?: string; op?: string }>('env.changed', (m) => {
      if (m.payload.op !== 'down' || typeof m.payload.envId !== 'string') return
      s.previewShares
        .endForEnv(m.payload.envId, 'environment stopped')
        .catch((e) => log.warn('could not end the shares of an environment', { envId: m.payload.envId, err: errorMessage(e) }))
    }),
  ]

  return {
    mode,
    signer,
    refuse: refusePreviewOrigins(config),
    routes,
    enabled,
    listenerAvailable,
    mount: (h) => void mounted.push(h),
    mountHost: (h) => void hosts.push(h),
    harnessOrigin,
    secure,
    hostOf: (req) => requestHost(req, !!config.TRUST_PROXY),
    clientAddress: (req) => clientAddressOf(req, config.TRUST_PROXY),
    port: () => boundPort,
    async listen(host, port) {
      if (!enabled && runtime) log.warn('live previews are off', { reason: reasonOff })
      if (!enabled && !((mounted.length || hosts.length) && listenerAvailable)) return null
      const p = createPreviewProxy({
        mode,
        signer,
        containers: enabled ? runtime! : null,
        reserved: mounted,
        hosts,
        directory: s.directory,
        logger: log,
        now: () => s.clock.now(),
        harnessOrigin,
        secure,
        trustProxy: config.TRUST_PROXY,
        desktopViewPort: DESKTOP_PORTS.view,
        // The Environments monitor counts it as use (src/environments): a viewed environment isn't idle.
        onUse: (envId, sockets) => s.bus.publish(ENV_USED_TOPIC, { envId, sockets }),
        // Grants that came through a share, and public shares' keys (src/previews/share-routes.ts).
        shareAllows: checks.shareAllows,
        openPublicShare: checks.openPublicShare,
        openPersonalLink: checks.openPersonalLink,
      })
      server = p.server
      proxyClose = p.close
      forgetShare = p.forgetShare
      await new Promise<void>((resolve, reject) => {
        p.server.once('error', reject)
        p.server.listen(port ?? config.PREVIEW_PORT, host, () => resolve())
      })
      boundPort = (p.server.address() as AddressInfo).port
      log.info('preview listener', { host, port: boundPort, mode: mode.kind })
      if (mode.kind !== 'domain')
        void portModeShared(s)
          .then((shared) => {
            if (shared) log.warn(PORT_MODE_WARNING, { previewPort: boundPort })
          })
          .catch((e) => log.debug('preview mode check failed', { error: errorMessage(e) }))
      return boundPort
    },
    async close() {
      for (const off of offs) off()
      proxyClose?.()
      if (server) {
        const srv = server
        await new Promise<void>((resolve) => {
          srv.close(() => resolve())
          srv.closeAllConnections()
        })
      }
      server = null
    },
  }
}
