import { request as httpRequest } from 'node:http'
import { APP_CHANGED, type App } from '@mp/apps'
import { ARTIFACT_CHANGED } from '@mp/artifacts'
import { errorMessage } from '@mp/core'
import {
  type CaptureQueue,
  type PageFetcher,
  type PageRequest,
  type PageResponse,
  type Screenshotter,
  THUMBNAIL_CAPTURE_VERSION,
  type Thumbnail,
  type ThumbnailSubject,
  createCaptureQueue,
  createScreenshotter,
} from '@mp/screenshots'
import type { ArtifactServing } from '../artifacts/index.ts'
import { ARTIFACT_RPC_PATH } from '../artifacts/serve.ts'
import type { Previews } from '../previews/index.ts'
import type { Services } from '../services.ts'

/**
 * Page thumbnails (docs/spec.md "Page thumbnails"): a picture of an artifact's page after each new version, and of
 * an app's home page after each release (and after a wake when it has none), for the galleries.
 *
 * Each capture is a short-lived headless Chromium container with no network (`@mp/screenshots`); every request its
 * page makes is answered here, and only for the page's own origin:
 *
 * - **Artifacts** through the preview listener on this instance's loopback, under a thumbnail path
 *   (`/__mp_preview/artifacts/t/…`) scoped to that one version, valid while the capture runs, read-only (its
 *   runtime refuses writes, questions and presence). No person's cookie or session is ever involved. The CDNs in
 *   `ARTIFACT_CDNS` are fetched too (GET only), as a viewer's browser would.
 * - **Apps** at their container's internal address (no public hop), as an anonymous viewer: no `X-Vegan-User`, and
 *   `X-Vegan-Thumbnail: 1` to say what it is. GET and HEAD only; the app's idle timer doesn't move.
 *
 * Captures are queued (debounced per subject, `SCREENSHOT_CONCURRENCY` at a time) and idempotent per version across
 * instances (`Thumbnails.claim`). Without a container runtime that runs interactive processes, or with the
 * `thumbnails` feature off, nothing is captured and the galleries draw their placeholders.
 */

export interface ThumbnailService {
  /** Whether captures can run here (a container runtime). */
  readonly enabled: boolean
  /** Asks for a picture of an artifact's current version. */
  artifact(id: string): void
  /** Asks for a picture of an app's current release (`onlyIfMissing`: only when it has none). */
  app(id: string, onlyIfMissing?: boolean): void
  /**
   * Removes capture containers a crash left; with `backfill`, asks for pictures of artifacts and running apps that
   * have none (once, at start, where the workers run).
   */
  start(o?: { backfill?: boolean }): void
  /** Resolves once nothing is waiting or capturing (tests). */
  idle(): Promise<void>
  close(): void
}

export interface ThumbnailServiceOptions {
  /** Instead of the container one (tests). */
  screenshotter?: Screenshotter | null
  /** How long a subject waits for more changes before it is captured. Default 5 s. */
  debounceMs?: number
}

type Job = { onlyIfMissing: boolean }

/** How often artifacts and apps without a picture are looked for, where the workers run. */
const BACKFILL_EVERY_MS = 3600_000
/** A relayed response's body at most (a kit bundle is a few MB). */
const MAX_BODY = 15 * 1024 * 1024
/** One relayed request at most. */
const REQUEST_TIMEOUT_MS = 10_000
/** The request headers passed on from the page (no cookies: it has none, and the harness adds no credentials). */
const PASS_HEADERS = ['accept', 'origin', 'accept-language', 'user-agent', 'content-type', 'sec-fetch-dest', 'sec-fetch-mode']

/** An HTTP request to `host:port`, the whole body read (at most `MAX_BODY`). */
function httpFetch(
  target: { host: string; port: number },
  path: string,
  o: { method: string; headers: Record<string, string>; body?: string },
): Promise<PageResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: target.host, port: target.port, path, method: o.method, headers: o.headers, timeout: REQUEST_TIMEOUT_MS },
      (res) => {
        const chunks: Buffer[] = []
        let n = 0
        res.on('data', (c: Buffer) => {
          n += c.length
          if (n > MAX_BODY) {
            req.destroy(new Error('the response is too big'))
            return
          }
          chunks.push(c)
        })
        res.on('end', () => {
          const headers: Record<string, string | string[]> = {}
          for (const [k, v] of Object.entries(res.headers)) if (v !== undefined && k !== 'set-cookie') headers[k] = v
          resolve({ status: res.statusCode ?? 502, headers, body: new Uint8Array(Buffer.concat(chunks)) })
        })
        res.on('error', reject)
      },
    )
    req.on('timeout', () => req.destroy(new Error('timed out')))
    req.on('error', reject)
    req.end(o.body)
  })
}

/** The headers of a page's request to pass on, plus `extra`; the body comes back decoded (identity). */
function passHeaders(r: PageRequest, extra: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(r.headers)) if (PASS_HEADERS.includes(k.toLowerCase())) out[k.toLowerCase()] = v
  return { ...out, 'accept-encoding': 'identity', ...extra }
}

/** Where to reach this instance's own listener: its HOST, or loopback when it listens on every address. */
const loopbackOf = (host: string) => (!host || host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host)

export function createThumbnailService(
  s: Services,
  deps: { artifacts: ArtifactServing; previews: Previews },
  o: ThumbnailServiceOptions = {},
): ThumbnailService {
  const log = s.logger.child({ component: 'thumbnails' })
  const config = s.config
  const by = s.apps.config.instanceId
  const runtime = s.containers
  const shooter: Screenshotter | null =
    o.screenshotter !== undefined
      ? o.screenshotter
      : runtime?.spawn
        ? createScreenshotter({ runtime, image: config.SCREENSHOT_IMAGE, logger: log })
        : null
  const enabled = !!shooter
  const cdns = new Set(config.ARTIFACT_CDNS)

  /** A fetcher whose refused and failed requests are logged at debug, with their URL and status. */
  const traced =
    (about: Record<string, string>, f: PageFetcher): PageFetcher =>
    async (r) => {
      const url = r.url.slice(0, 300)
      try {
        const res = await f(r)
        if (!res) log.debug('thumbnail request refused', { ...about, method: r.method, url })
        else if (res.status >= 400) log.debug('thumbnail request failed', { ...about, method: r.method, url, status: res.status })
        return res
      } catch (e) {
        log.debug('thumbnail request failed', { ...about, method: r.method, url, err: errorMessage(e) })
        throw e
      }
    }

  // ── Artifacts ────────────────────────────────────────────────────────────

  async function captureArtifact(id: string) {
    const a = await s.artifacts.get(id)
    if (!a || !shooter) return
    const subject: ThumbnailSubject = { kind: 'artifact', id }
    const version = a.data.version
    if (!(await s.thumbnails.claim(subject, version, { by }))) return
    const page = await deps.artifacts.thumbnailPage(id, version).catch(() => null)
    const port = deps.previews.port()
    try {
      if (!page || !port) throw new Error('artifacts are not served here (the preview listener is off)')
      const target = { host: loopbackOf(config.HOST), port }
      const hostHeader = page.host ?? `${target.host}:${port}`
      // The page's own origin, as the listener names it in the page's CSP (see `thumbnailPage`): nothing is resolved
      // or connected to by this name, every request comes back here.
      const origin = `${page.scheme}://${hostHeader}`
      const base = page.base
      const fetchPage = traced({ artifactId: id }, async (r) => {
        const u = new URL(r.url)
        if (u.origin === origin) {
          if (!u.pathname.startsWith(base)) return null
          const rpc = u.pathname === `${base}${ARTIFACT_RPC_PATH}`
          if (rpc ? r.method !== 'POST' : r.method !== 'GET' && r.method !== 'HEAD') return null
          return httpFetch(target, `${u.pathname}${u.search}`, {
            method: r.method,
            headers: passHeaders(r, { host: hostHeader }),
            ...(rpc && r.body !== undefined ? { body: r.body } : {}),
          })
        }
        // The CDNs a page may load from (ARTIFACT_CDNS), as a viewer's browser would: GET only, no credentials.
        if (cdns.has(u.origin) && r.method === 'GET') {
          const res = await fetch(u, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), headers: passHeaders(r, {}) })
          const body = new Uint8Array(await res.arrayBuffer())
          if (body.length > MAX_BODY) return null
          const headers: Record<string, string> = {}
          res.headers.forEach((v, k) => {
            if (k !== 'set-cookie') headers[k] = v
          })
          return { status: res.status, headers, body }
        }
        return null
      })
      const shot = await shooter.capture({ url: `${origin}${page.path}`, fetch: fetchPage })
      await s.thumbnails.save(subject, version, shot)
      log.info('artifact thumbnail taken', {
        artifactId: id,
        version,
        bytes: shot.bytes.length,
        ...(shot.page ? { page: shot.page } : {}),
      })
    } catch (e) {
      log.warn('artifact thumbnail failed', { artifactId: id, version, err: errorMessage(e) })
      await s.thumbnails.fail(subject, version, errorMessage(e))
    } finally {
      page?.release()
    }
  }

  // ── Apps ─────────────────────────────────────────────────────────────────

  async function captureApp(id: string, onlyIfMissing: boolean) {
    const app = await s.apps.get(id)
    if (!app || !shooter) return
    const version = app.data.currentVersion
    if (app.data.status !== 'running' || !version) return
    const subject: ThumbnailSubject = { kind: 'app', id }
    if (!(await s.thumbnails.claim(subject, version, { by, onlyIfMissing }))) return
    try {
      const target = await s.apps.target(app)
      if (!target) throw new Error('the app is not running')
      const shot = await shooter.capture({ url: appUrl(app), fetch: traced({ appId: id }, appFetcher(app, target)) })
      await s.thumbnails.save(subject, version, shot)
      log.info('app thumbnail taken', { appId: id, version, bytes: shot.bytes.length, ...(shot.page ? { page: shot.page } : {}) })
    } catch (e) {
      log.warn('app thumbnail failed', { appId: id, version, err: errorMessage(e) })
      await s.thumbnails.fail(subject, version, errorMessage(e))
    }
  }

  /** The address the page believes it is at: its own (so its links resolve), or a stand-in without an apps domain. */
  const appUrl = (app: App) => s.apps.url(app) ?? `http://${app.data.name}.apps.invalid/`

  /** The app's own origin only, GET and HEAD only, straight to its container, as nobody in particular. */
  function appFetcher(app: App, target: { host: string; port: number }): PageFetcher {
    const home = new URL(appUrl(app))
    return async (r) => {
      const u = new URL(r.url)
      if (u.origin !== home.origin || (r.method !== 'GET' && r.method !== 'HEAD')) return null
      return httpFetch(target, `${u.pathname}${u.search}`, {
        method: r.method,
        headers: passHeaders(r, {
          host: home.host,
          'x-forwarded-host': home.host,
          'x-forwarded-proto': home.protocol.replace(':', ''),
          'x-vegan-thumbnail': '1',
        }),
      })
    }
  }

  // ── The queue ────────────────────────────────────────────────────────────

  const queue: CaptureQueue<Job> = createCaptureQueue<Job>({
    concurrency: config.SCREENSHOT_CONCURRENCY,
    debounceMs: o.debounceMs ?? 5000,
    // A release's capture isn't lost to a wake's "only if missing" that came after it.
    merge: (a, b) => ({ onlyIfMissing: a.onlyIfMissing && b.onlyIfMissing }),
    logger: log,
    async run(key, job) {
      if (!(await s.features.enabled('thumbnails'))) return
      const [kind, id] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)]
      if (kind === 'artifact') await captureArtifact(id)
      else if (kind === 'app') await captureApp(id, job.onlyIfMissing)
    },
  })

  const service: ThumbnailService = {
    enabled,
    artifact(id) {
      if (enabled) queue.enqueue(`artifact:${id}`, { onlyIfMissing: false })
    },
    app(id, onlyIfMissing = false) {
      if (enabled) queue.enqueue(`app:${id}`, { onlyIfMissing })
    },
    start(so = {}) {
      if (!shooter) {
        log.info('page thumbnails are off here: no container runtime (the galleries draw placeholders)')
        return
      }
      // Containers a crash left (older than any capture runs, so another instance's capture stays).
      void shooter
        .sweep({ createdBefore: s.clock.now() - 2 * shooter.limits.timeoutMs })
        .catch((e) => log.warn('could not sweep screenshot containers', { err: errorMessage(e) }))
      if (!so.backfill) return
      const run = () => void backfill().catch((e) => log.warn('thumbnail backfill failed', { err: errorMessage(e) }))
      run()
      backfillTimer ??= setInterval(run, BACKFILL_EVERY_MS)
      backfillTimer.unref?.()
    },
    idle: () => queue.idle(),
    close() {
      if (backfillTimer) clearInterval(backfillTimer)
      backfillTimer = null
      queue.close()
    },
  }
  let backfillTimer: ReturnType<typeof setInterval> | null = null

  /**
   * Artifacts and running apps whose current version has no picture: made before thumbnails or while they were off,
   * whose capture failed (tried again once `Thumbnails.claim` allows it), or whose picture an older capture took.
   */
  async function backfill() {
    if (!(await s.features.enabled('thumbnails'))) return
    const missing = (t: Thumbnail | undefined, version: number | undefined) =>
      !t ||
      (t.data.status === 'failed' && t.data.version === version && t.data.image?.version !== version) ||
      // Taken the old way (before the capture waited for the page to be drawn): once more.
      (t.data.status !== 'pending' && (t.data.capture ?? 1) < THUMBNAIL_CAPTURE_VERSION)
    const arts = await s.artifacts.list({ limit: 200 })
    const have = await s.thumbnails.many(
      'artifact',
      arts.map((a) => a.id),
    )
    for (const a of arts) if (missing(have.get(a.id), a.data.version)) service.artifact(a.id)
    const running = await s.apps.list({ status: 'running' })
    const haveApps = await s.thumbnails.many(
      'app',
      running.map((a) => a.id),
    )
    for (const a of running) {
      const t = haveApps.get(a.id)
      if (missing(t, a.data.currentVersion)) service.app(a.id, !t)
    }
  }

  // ── What asks for a capture, and what forgets one ────────────────────────
  s.bus.subscribe<{ artifactId: string; op: string }>(ARTIFACT_CHANGED, (m) => {
    const { artifactId, op } = m.payload
    if (op === 'created' || op === 'version') service.artifact(artifactId)
    else if (op === 'deleted')
      void s.thumbnails
        .drop({ kind: 'artifact', id: artifactId })
        .catch((e) => log.warn('could not remove a thumbnail', { err: errorMessage(e) }))
  })
  s.bus.subscribe<{ appId: string; op: string }>(APP_CHANGED, (m) => {
    const { appId, op } = m.payload
    if (op === 'release') service.app(appId)
    else if (op === 'wake') service.app(appId, true)
    else if (op === 'deleted')
      void s.thumbnails
        .drop({ kind: 'app', id: appId })
        .catch((e) => log.warn('could not remove a thumbnail', { err: errorMessage(e) }))
  })

  return service
}
