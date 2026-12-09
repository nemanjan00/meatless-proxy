import { randomBytes } from 'node:crypto'
import type { ContainerRuntime, EnvInfo, EnvSpec, Process } from '@mp/containers'
import { LimitError, UnavailableError, ValidationError, errorMessage, silentLogger, type Logger } from '@mp/core'

/**
 * Screenshots of pages in a short-lived headless Chromium container (docs/spec.md "Page thumbnails").
 *
 * The container has **no network**: every request the page makes comes out of it over the process's stdout, and the
 * caller's `fetch` answers it (or refuses it) over stdin. So what a page can reach is exactly what the caller lets
 * through, typically its own origin only. The container also gets no secrets, no mounts, a read-only root
 * filesystem with `/tmp` in memory, a non-root user, memory, CPU and process limits, and a time limit; it is removed
 * after every capture, whatever happened.
 *
 * The image is `docker/screenshot` (Chromium and `mp-shot.mjs`, which speaks the protocol below).
 */

/** Where the script lives in the image. */
export const SCREENSHOT_SCRIPT = '/usr/local/lib/mp-shot/mp-shot.mjs'
/** The label every capture container carries, so ones left by a crash can be found and removed. */
export const SCREENSHOT_LABEL = 'mp.screenshot'

export interface ScreenshotLimits {
  /** The capture once its container runs: page load and screenshot. Default 20 s. */
  timeoutMs: number
  /** Starting the container (pulling its image the first time). Default 5 minutes. */
  startTimeoutMs: number
  memoryMb: number
  cpus: number
  pids: number
  /** The image's size at most (bytes). Default 150 KB. */
  maxBytes: number
  /** Bytes the page may load, all requests together. Default 40 MB. */
  maxPageBytes: number
  /** Requests the page may make. Default 400. */
  maxRequests: number
  /** Time to let the page settle after it is ready and two frames painted. Default 300 ms. */
  settleMs: number
}

export const DEFAULT_SCREENSHOT_LIMITS: ScreenshotLimits = {
  timeoutMs: 20_000,
  startTimeoutMs: 5 * 60_000,
  memoryMb: 1024,
  cpus: 1,
  pids: 512,
  maxBytes: 150 * 1024,
  maxPageBytes: 40 * 1024 * 1024,
  maxRequests: 400,
  settleMs: 300,
}

/** A request the page made, for the caller to answer. Headers as Chromium sent them. */
export interface PageRequest {
  url: string
  method: string
  headers: Record<string, string>
  /** `Document`, `Script`, `Image`, `Fetch`, … */
  resourceType?: string
  /** A POST's body, as text. */
  body?: string
}

export interface PageResponse {
  status: number
  headers: Record<string, string | string[]>
  body: Uint8Array
}

/** Answers a page's request, or null to refuse it (the page sees a blocked request). */
export type PageFetcher = (req: PageRequest) => Promise<PageResponse | null>

export interface CaptureInput {
  /** The page to open (any URL: nothing is resolved, every request goes to `fetch`). */
  url: string
  fetch: PageFetcher
  /** The viewport. Default 1280×800. */
  width?: number
  height?: number
  /** The image is the viewport scaled by this. Default 0.5 (640×400). */
  scale?: number
}

export interface Shot {
  bytes: Uint8Array
  mime: 'image/webp' | 'image/png'
  width: number
  height: number
  /** What the page looked like when it was shot, as the script saw it (for logs and tests). */
  page?: ShotPage
}

export interface ShotPage {
  /** Whether it said it would signal it was drawn (`data-kit`, `data-mp-wait`), and whether it did. */
  waited: boolean
  signalled: boolean
  /** Style sheets that loaded (one the page's CSP refused isn't counted). */
  styleSheets: number
  images: number
  /** Images that finished without a picture (refused, missing, not an image). */
  brokenImages: number
}

export interface Screenshotter {
  capture(input: CaptureInput): Promise<Shot>
  /**
   * Removes capture containers a crash left behind (with `createdBefore`, only those made before it: another
   * instance's running capture stays). Returns how many.
   */
  sweep(o?: { createdBefore?: number }): Promise<number>
  readonly limits: ScreenshotLimits
}

export interface ScreenshotterDeps {
  runtime: ContainerRuntime
  /** The image (docker/screenshot). */
  image: string
  limits?: Partial<ScreenshotLimits>
  logger?: Logger
}

/** Whether bytes are a WebP or PNG image (by their magic numbers), and which. */
export function imageType(b: Uint8Array): Shot['mime'] | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to))
  if (b.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp'
  if (b.length >= 8 && b[0] === 0x89 && ascii(1, 4) === 'PNG' && b[4] === 0x0d && b[5] === 0x0a) return 'image/png'
  return null
}

/** Headers a relayed response never carries to the page: hop-by-hop ones, and encodings the body no longer has. */
const DROP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-encoding',
  'content-length',
  'upgrade',
  'proxy-authenticate',
  'trailer',
  'te',
])

interface Request {
  type: 'request'
  id: number
  url: string
  method: string
  headers: Record<string, string>
  resourceType?: string
  body?: string
}
type Outgoing =
  | { type: 'log'; text: string }
  | Request
  | { type: 'shot'; mime: string; data: string; width: number; height: number; page?: ShotPage }
  | { type: 'error'; message: string }

export function createScreenshotter(deps: ScreenshotterDeps): Screenshotter {
  const { runtime } = deps
  const limits: ScreenshotLimits = { ...DEFAULT_SCREENSHOT_LIMITS, ...deps.limits }
  const log = deps.logger ?? silentLogger
  if (!runtime.spawn) throw new UnavailableError('screenshots need a container runtime that can run interactive processes')

  async function capture(input: CaptureInput): Promise<Shot> {
    let u: URL
    try {
      u = new URL(input.url)
    } catch {
      throw new ValidationError(`not a URL: ${input.url}`)
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new ValidationError('screenshots are of http(s) pages')
    const width = input.width ?? 1280
    const height = input.height ?? 800
    const scale = input.scale ?? 0.5
    const spec: EnvSpec = {
      name: `shot-${randomBytes(6).toString('hex')}`,
      image: deps.image,
      // A backstop: the container ends by itself even when nobody removes it.
      command: ['sleep', String(Math.ceil(limits.timeoutMs / 1000) + 30)],
      limits: { cpus: limits.cpus, memoryMb: limits.memoryMb, pids: limits.pids },
      user: '1000:1000',
      readOnlyRootfs: true,
      tmpfs: { '/tmp': { sizeMb: 256 } },
      labels: { [SCREENSHOT_LABEL]: '1' },
      // No `egress`, `allowInternet` or `direct`: no network beyond its own empty private one.
    }
    const started = performance.now()
    let proc: Process | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    const created = runtime.createEnv(spec)
    /** The container once its start settled (null: it failed), undefined until then. */
    let createdEnv: EnvInfo | null | undefined
    created.then(
      (e) => {
        createdEnv = e
      },
      () => {
        createdEnv = null
      },
    )
    const within = <T>(p: Promise<T>, ms: number, what: string) =>
      Promise.race([
        p,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new LimitError(`${what} took longer than ${ms} ms`)), ms)
        }),
      ]).finally(() => clearTimeout(timer))
    try {
      // The start has a time of its own (the first one pulls the image); the capture's starts once it runs.
      const env = await within(created, limits.startTimeoutMs, 'starting the screenshot container')
      const work = relay(env.id, input.url, input.fetch, { width, height, scale }, (p) => {
        proc = p
      })
      work.catch(() => undefined)
      const shot = await within(work, limits.timeoutMs, 'the screenshot')
      log.debug('screenshot taken', {
        url: u.origin,
        bytes: shot.bytes.length,
        ms: Math.round(performance.now() - started),
        ...(shot.page ? { page: shot.page } : {}),
      })
      return shot
    } finally {
      clearTimeout(timer)
      // Whatever happened, the container goes; one whose start outlived its time goes once it exists.
      const remove = async (env: EnvInfo) => {
        await (proc as Process | null)?.kill().catch(() => undefined)
        await runtime
          .destroyEnv(env.id)
          .catch((e) => log.warn('could not remove a screenshot container', { err: errorMessage(e) }))
      }
      if (createdEnv === undefined) void created.then(remove, () => undefined)
      else if (createdEnv) await remove(createdEnv)
    }
  }

  async function relay(
    envId: string,
    url: string,
    fetchPage: PageFetcher,
    view: { width: number; height: number; scale: number },
    onProcess: (p: Process) => void,
  ): Promise<Shot> {
    let pageBytes = 0
    let requests = 0
    let buffered = ''
    let settle!: (v: Shot) => void
    let reject!: (e: Error) => void
    const done = new Promise<Shot>((res, rej) => {
      settle = res
      reject = rej
    })
    let ended = false
    const finish = (e: Error | null, shot?: Shot) => {
      if (ended) return
      ended = true
      if (e) reject(e)
      else settle(shot!)
    }
    // Answers go back in the order they are ready; a write after the process ended is dropped.
    const reply = (p: Process, msg: unknown) => p.write(`${JSON.stringify(msg)}\n`).catch(() => undefined)

    const answer = async (p: Process, r: Request) => {
      if (++requests > limits.maxRequests) return reply(p, { type: 'fail', id: r.id, reason: 'too many requests' })
      let res: PageResponse | null = null
      try {
        res = await fetchPage({
          url: r.url,
          method: r.method,
          headers: r.headers ?? {},
          ...(r.resourceType ? { resourceType: r.resourceType } : {}),
          ...(typeof r.body === 'string' ? { body: r.body } : {}),
        })
      } catch (e) {
        log.debug('screenshot request failed', { err: errorMessage(e) })
      }
      if (!res) return reply(p, { type: 'fail', id: r.id, reason: 'blocked' })
      pageBytes += res.body.length
      if (pageBytes > limits.maxPageBytes) return reply(p, { type: 'fail', id: r.id, reason: 'too much' })
      const headers: [string, string][] = []
      for (const [k, v] of Object.entries(res.headers)) {
        if (DROP_HEADERS.has(k.toLowerCase())) continue
        for (const one of Array.isArray(v) ? v : [v]) headers.push([k, String(one)])
      }
      return reply(p, {
        type: 'response',
        id: r.id,
        status: res.status,
        headers,
        body: Buffer.from(res.body.buffer, res.body.byteOffset, res.body.byteLength).toString('base64'),
      })
    }

    const onLine = (p: Process, line: string) => {
      let msg: Outgoing
      try {
        msg = JSON.parse(line) as Outgoing
      } catch {
        return
      }
      if (msg.type === 'request' && Number.isInteger(msg.id) && typeof msg.url === 'string') void answer(p, msg)
      else if (msg.type === 'log') log.debug('screenshot page said', { text: String(msg.text).slice(0, 500) })
      else if (msg.type === 'error') finish(new UnavailableError(`the screenshot failed: ${String(msg.message).slice(0, 300)}`))
      else if (msg.type === 'shot') {
        const bytes = new Uint8Array(Buffer.from(String(msg.data ?? ''), 'base64'))
        const mime = imageType(bytes)
        if (!mime) return finish(new ValidationError('the screenshot is not an image'))
        if (bytes.length > limits.maxBytes)
          return finish(new LimitError(`the screenshot is ${bytes.length} bytes, more than ${limits.maxBytes}`))
        const p = msg.page
        const page: ShotPage | null =
          p && typeof p === 'object'
            ? {
                waited: p.waited === true,
                signalled: p.signalled === true,
                styleSheets: Number(p.styleSheets) || 0,
                images: Number(p.images) || 0,
                brokenImages: Number(p.brokenImages) || 0,
              }
            : null
        finish(null, {
          bytes,
          mime,
          width: Math.round(view.width * view.scale),
          height: Math.round(view.height * view.scale),
          ...(page ? { page } : {}),
        })
      }
    }

    let proc: Process | null = null
    proc = await runtime.spawn!(envId, ['node', SCREENSHOT_SCRIPT], {
      onOutput: ({ stream, text }) => {
        if (stream !== 'stdout') return
        buffered += text
        // A line is at most the image and its framing; anything longer is not the script talking.
        if (buffered.length > limits.maxBytes * 2 + 64 * 1024) {
          buffered = ''
          return finish(new LimitError('the screenshot process wrote too much'))
        }
        for (let i = buffered.indexOf('\n'); i >= 0; i = buffered.indexOf('\n')) {
          const line = buffered.slice(0, i)
          buffered = buffered.slice(i + 1)
          if (proc) onLine(proc, line)
        }
      },
    })
    onProcess(proc)
    // Output can trail the exit a little: give the last line a moment before calling it a failure.
    void proc.exited.then(({ exitCode }) =>
      setTimeout(() => finish(new UnavailableError(`the screenshot process ended (exit ${exitCode ?? 'killed'})`)), 200),
    )
    await proc.write(
      `${JSON.stringify({
        type: 'capture',
        url,
        width: view.width,
        height: view.height,
        scale: view.scale,
        maxBytes: limits.maxBytes,
        settleMs: limits.settleMs,
        timeoutMs: Math.max(5000, limits.timeoutMs - 3000),
      })}\n`,
    )
    return done
  }

  return {
    limits,
    capture,
    async sweep(o = {}) {
      let n = 0
      for (const e of await runtime.listEnvs({ [SCREENSHOT_LABEL]: '1' })) {
        if (o.createdBefore !== undefined && !(Date.parse(e.createdAt) < o.createdBefore)) continue
        await runtime.destroyEnv(e.id).catch(() => undefined)
        n++
      }
      return n
    },
  }
}
