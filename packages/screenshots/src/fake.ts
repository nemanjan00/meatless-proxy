import type { FakeRuntime } from '@mp/containers'
import { SCREENSHOT_SCRIPT } from './capture.ts'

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
