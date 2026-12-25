import type { FakeRuntime } from '@mp/containers'
import { SCREENSHOT_SCRIPT } from './capture.ts'
import { CAPTURE_SCRIPT } from './env-capture.ts'

/** The smallest bytes that pass for a WebP image (its RIFF header), for tests. */
export const FAKE_WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c, 0x0d, 0x00, 0x00, 0x00, 0x2f,
  0x00, 0x00, 0x00, 0x10, 0x07, 0x10, 0x11, 0x11, 0x88, 0x88, 0xfe, 0x07, 0x00,
])

/** What a played capture saw: the page it was asked for, and every relayed request with its answer. */
export interface PlayedCapture {
  url: string
  width: number
  height: number
  scale: number
  requests: { url: string; method: string; status?: number; body?: string; headers?: [string, string][]; failed?: string }[]
}

export interface PlayOptions {
  /** Further requests the page makes after its own, relative to the page or absolute (`{ method }` for a POST…). */
  also?: (string | { url: string; method: string; body?: string; headers?: Record<string, string> })[]
  /**
   * How it ends: an image (`ok`, default), an error line (`error`), never (`hang`), an image bigger than `bytes`
   * (`big`), bytes that aren't an image (`garbage`), or the process exiting without a word (`exit`).
   */
  outcome?: 'ok' | 'error' | 'hang' | 'big' | 'garbage' | 'exit'
  /** For `big`: the image's size. */
  bytes?: number
}

/**
 * Plays `docker/screenshot/mp-shot.mjs` on a fake runtime: on `capture` it requests the page (and `also`) through
 * the relay, waits for every answer, then ends as `outcome` says. Returns the captures it played, newest last.
 * `opts` may be a function, read at each capture.
 */
export function playScreenshots(rt: FakeRuntime, opts: PlayOptions | (() => PlayOptions) = {}): PlayedCapture[] {
  const played: PlayedCapture[] = []
  rt.onSpawn(
    (cmd) => cmd.join(' ') === `node ${SCREENSHOT_SCRIPT}`,
    (host) => {
      // Options as they are when this capture starts (a function: tests change them between captures).
      const o = typeof opts === 'function' ? opts() : opts
      let buf = ''
      const waiting = new Map<number, PlayedCapture['requests'][number]>()
      let cap: PlayedCapture | null = null
      let finish: (() => void) | null = null
      const send = (m: unknown) => host.stdout(`${JSON.stringify(m)}\n`)
      const end = () => {
        if (!cap) return
        switch (o.outcome ?? 'ok') {
          case 'ok':
            send({ type: 'shot', mime: 'image/webp', data: Buffer.from(FAKE_WEBP).toString('base64'), width: 640, height: 400 })
            return host.exit(0)
          case 'error':
            send({ type: 'error', message: 'chromium crashed' })
            return host.exit(1)
          case 'big': {
            const big = new Uint8Array(o.bytes ?? 200 * 1024)
            big.set(FAKE_WEBP)
            send({ type: 'shot', mime: 'image/webp', data: Buffer.from(big).toString('base64'), width: 640, height: 400 })
            return host.exit(0)
          }
          case 'garbage':
            send({ type: 'shot', mime: 'image/webp', data: Buffer.from('<html>not an image</html>').toString('base64') })
            return host.exit(0)
          case 'exit':
            return host.exit(137)
          case 'hang':
            return
        }
      }
      host.onInput((text) => {
        buf += text
        for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
          const line = buf.slice(0, i)
          buf = buf.slice(i + 1)
          const m = JSON.parse(line) as Record<string, unknown>
          if (m.type === 'capture' && !cap) {
            cap = {
              url: String(m.url),
              width: Number(m.width),
              height: Number(m.height),
              scale: Number(m.scale),
              requests: [],
            }
            played.push(cap)
            const asks = [String(m.url), ...(o.also ?? [])].map((x) =>
              typeof x === 'string'
                ? { url: new URL(x, String(m.url)).href, method: 'GET' }
                : {
                    url: new URL(x.url, String(m.url)).href,
                    method: x.method,
                    ...(x.body ? { body: x.body } : {}),
                    headers: x.headers ?? {},
                  },
            )
            asks.forEach((a, n) => {
              const r = { url: a.url, method: a.method }
              cap!.requests.push(r)
              waiting.set(n + 1, r)
              send({ type: 'request', id: n + 1, headers: {}, ...a, resourceType: n ? 'Other' : 'Document' })
            })
            finish = end
          } else if ((m.type === 'response' || m.type === 'fail') && waiting.has(Number(m.id))) {
            const r = waiting.get(Number(m.id))!
            waiting.delete(Number(m.id))
            if (m.type === 'fail') r.failed = String(m.reason)
            else {
              r.status = Number(m.status)
              r.headers = m.headers as [string, string][]
              r.body = Buffer.from(String(m.body ?? ''), 'base64').toString('utf8')
            }
            if (!waiting.size) finish?.()
          }
        }
      })
    },
  )
  return played
}

/** The smallest bytes that pass for a PNG (its signature and an IHDR start), for tests. */
export const FAKE_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
/** The smallest bytes that pass for a WebM (the EBML header's id), for tests. */
export const FAKE_WEBM = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01])

/** What a played env capture was asked for. */
export interface PlayedEnvCapture {
  envId: string
  job: Record<string, unknown>
}

export interface PlayCaptureOptions {
  /**
   * How it ends: every step passes (`ok`, default), step `failAt` fails (with its screenshot), an error line
   * (`error`), never (`hang`), or the process exits without a word (`exit`).
   */
  outcome?: 'ok' | 'error' | 'hang' | 'exit' | 'crash'
  /** The step (0: opening the page) that fails. */
  failAt?: number
  /** The video's size in bytes (default: tiny). */
  videoBytes?: number
  /** Each screenshot's size in bytes (default: tiny). */
  shotBytes?: number
  /** Log lines the page says. */
  logs?: string[]
}

/**
 * Plays `docker/screenshot/mp-capture.mjs` on a fake runtime: on `capture` it reports each step (opening the page is
 * step 0), sends a screenshot per `shot` step (and after each step with `screenshots: 'each'`, and one at the end
 * with `end`), a video when asked, then `done`. Returns the captures it played, newest last.
 */
export function playEnvCaptures(rt: FakeRuntime, opts: PlayCaptureOptions | (() => PlayCaptureOptions) = {}): PlayedEnvCapture[] {
  const played: PlayedEnvCapture[] = []
  rt.onSpawn(
    (cmd) => cmd.join(' ') === `node ${CAPTURE_SCRIPT}`,
    (host) => {
      const o = typeof opts === 'function' ? opts() : opts
      let buf = ''
      let seq = 0
      const send = (m: unknown) => host.stdout(`${JSON.stringify(m)}\n`)
      const file = (bytes: Uint8Array, meta: Record<string, unknown>) => {
        const id = ++seq
        for (let at = 0; at < bytes.length; at += 64 * 1024)
          send({ type: 'chunk', id, data: Buffer.from(bytes.subarray(at, at + 64 * 1024)).toString('base64') })
        send({ type: 'file', id, bytes: bytes.length, ...meta })
      }
      const sized = (base: Uint8Array, n?: number) => {
        if (!n || n <= base.length) return base
        const b = new Uint8Array(n)
        b.set(base)
        return b
      }
      const shot = (label: string, step: number) =>
        file(sized(FAKE_PNG, o.shotBytes), {
          kind: 'shot',
          name: label,
          label,
          mime: 'image/png',
          step,
          width: 1280,
          height: 800,
        })
      host.onInput((text) => {
        buf += text
        const i = buf.indexOf('\n')
        if (i < 0) return
        const job = JSON.parse(buf.slice(0, i)) as Record<string, unknown>
        buf = ''
        if (job.type !== 'capture') return
        played.push({ envId: host.call.envId, job })
        const outcome = o.outcome ?? 'ok'
        if (outcome === 'hang') return
        if (outcome === 'exit') return host.exit(137)
        if (outcome === 'crash') {
          // Node dying of an uncaught error: its stack on stderr, exit 1, nothing on stdout.
          host.stderr(
            "node:events:497\n      throw er; // Unhandled 'error' event\n      ^\n\nError: write EPIPE\n    at afterWriteDispatched (node:internal/stream_base_commons:161:15)\n",
          )
          return host.exit(1)
        }
        if (outcome === 'error') {
          send({ type: 'error', message: 'chromium crashed' })
          return host.exit(1)
        }
        for (const line of o.logs ?? []) send({ type: 'log', text: line })
        const steps = [{ goto: job.url }, ...((job.steps as Record<string, unknown>[]) ?? [])]
        let failed: { index: number; kind: string; error: string } | undefined
        for (const [index, s] of steps.entries()) {
          const kind = index === 0 ? 'open' : Object.keys(s)[0]!
          if (o.failAt === index) {
            const error = `nothing to click matches ${JSON.stringify(Object.values(s)[0])}`
            send({ type: 'step', index, kind, ok: false, ms: 5000, error })
            shot(`failed-${kind}${index ? `-${index}` : ''}`, index)
            failed = { index, kind, error }
            break
          }
          send({ type: 'step', index, kind, ok: true, ms: 100 })
          if (kind === 'shot') shot(String(s.shot), index)
          else if (job.screenshots === 'each') shot(index === 0 ? 'open' : `${kind}-${index}`, index)
        }
        const last = steps.at(-1)!
        if (!failed && job.screenshots !== 'each' && !(steps.length > 1 && 'shot' in last)) shot('end', steps.length - 1)
        if (job.video)
          file(sized(FAKE_WEBM, o.videoBytes), {
            kind: 'video',
            name: 'demo',
            mime: 'video/webm',
            width: 1280,
            height: 800,
            durationMs: 4200,
          })
        send({ type: 'done', ms: 4100, ...(failed ? { failed } : {}) })
        host.exit(0)
      })
    },
  )
  return played
}
