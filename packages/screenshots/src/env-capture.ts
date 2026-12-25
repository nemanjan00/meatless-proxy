import { randomBytes } from 'node:crypto'
import type { ContainerRuntime, EnvInfo, EnvSpec, Process } from '@mp/containers'
import { LimitError, UnavailableError, ValidationError, errorMessage, silentLogger, type Logger } from '@mp/core'

/**
 * Captures of a UI change (docs/spec.md "Capturing a UI change", `env.capture`): a short-lived headless Chromium
 * container next to an environment follows a few steps on its app (open a path, click, type, press a key, wait,
 * scroll), takes PNG screenshots and records a WebM video, and sends the files back.
 *
 * Unlike thumbnails, the container is on the network of the environment it captures (`EnvSpec.joinEnv`), so the page
 * is `http://main:<port><path>`, served by the environment's own dev server, and **nothing else**: no egress proxy
 * settings, no internet, no harness services, no secrets, no mounts, no cookies of anyone. Inside it only `main`
 * resolves and requests to any other host are refused (`docker/screenshot/mp-capture.mjs`). Read-only root
 * filesystem, `/tmp` in memory, a non-root user, memory, CPU, process and time limits; removed after every capture,
 * whatever happened, and with the environment.
 */

/** Where the script lives in the image (docker/screenshot). */
export const CAPTURE_SCRIPT = '/usr/local/lib/mp-shot/mp-capture.mjs'

/**
 * The reason in what node wrote to stderr when it died: the error line of an uncaught error (`Error: write EPIPE`),
 * else the last line. Live, a capture ended with exit 1 twice and the model was told only that the browser "may have"
 * run out of memory.
 */
export function stderrReason(stderr: string): string {
  const lines = stderr
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  const error = lines.find((l) => /^\w*Error\b/.test(l))
  return (error ?? lines.at(-1) ?? '').slice(0, 300)
}
/** The label every capture container carries, so ones left by a crash can be found and removed. */
export const CAPTURE_LABEL = 'mp.capture'
/** The host the environment's main container has on its own network. */
export const CAPTURE_HOST = 'main'

/** One step of a capture. Selectors are CSS selectors or visible text (a button's, a link's, a field's label…). */
export type CaptureStep =
  | { goto: string }
  | { click: string }
  | { type: { into: string; text: string } }
  | { press: string }
  | { wait: number }
  | { waitFor: string }
  | { scroll: number }
  | { shot: string }

export const CAPTURE_STEP_KINDS = ['goto', 'click', 'type', 'press', 'wait', 'waitFor', 'scroll', 'shot'] as const

export interface CaptureLimits {
  /** Steps per capture. Default 30. */
  maxSteps: number
  /** One `wait` step at most. Default 5 s. */
  maxWaitMs: number
  /** Every step together (opening the page included). Default 60 s. */
  budgetMs: number
  /** One screenshot at most (bytes). Default 2 MB. */
  maxShotBytes: number
  /** The video at most (bytes). Default 20 MB. */
  maxVideoBytes: number
  /** Screenshots per capture at most. Default 40. */
  maxShots: number
  /** The video's frame rate when a capture doesn't ask: default 24. A capture may ask for 1–`maxFps`. */
  fps: number
  /** The highest frame rate a capture may ask for. Default 30. */
  maxFps: number
  /** Time to start the container (pulling its image the first time). Default 5 minutes. */
  startTimeoutMs: number
  /** Time to encode the video and send the files, after the steps. Default 60 s. */
  finishTimeoutMs: number
  memoryMb: number
  cpus: number
  pids: number
}

export const DEFAULT_CAPTURE_LIMITS: CaptureLimits = {
  maxSteps: 30,
  maxWaitMs: 5000,
  budgetMs: 60_000,
  maxShotBytes: 2 * 1024 * 1024,
  maxVideoBytes: 20 * 1024 * 1024,
  maxShots: 40,
  fps: 24,
  maxFps: 30,
  startTimeoutMs: 5 * 60_000,
  finishTimeoutMs: 60_000,
  memoryMb: 1536,
  cpus: 1,
  pids: 512,
}

/** The default viewport, and the sizes one may be. */
export const DEFAULT_CAPTURE_VIEWPORT = { width: 1280, height: 800 } as const
const VIEWPORT_RANGE = { width: [320, 2560], height: [240, 1600] } as const
const KEY_RE =
  /^(?:(?:Control|Ctrl|Shift|Alt|Meta|Cmd)\+)*(?:Enter|Tab|Escape|Backspace|Delete|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|Space|[\x21-\x7e])$/
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
const CONTROL = /[\u0000-\u001f\u007f]/
/** Control characters a typed text can't have (newlines and tabs it can). */
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
const TYPED_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/

/** A path on the app: starts with one `/`, no backslash or control characters, at most 2048 characters. */
export function invalidAppPath(p: unknown): string | null {
  if (typeof p !== 'string' || !p.startsWith('/') || p.startsWith('//')) return 'must be a path on the app, starting with /'
  if (p.length > 2048) return 'is longer than 2048 characters'
  if (p.includes('\\') || CONTROL.test(p)) return 'has a backslash or control characters'
  return null
}

/** A screenshot's label as part of a file name: lowercase letters, digits and dashes, at most 40. */
export const shotLabel = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'shot'

/**
 * Checks and normalises a capture's steps: at most `maxSteps`, each an object with exactly one known kind and a value
 * of the right shape, waits within `maxWaitMs` and the budget. `ValidationError` lists every problem.
 */
export function parseCaptureSteps(
  v: unknown,
  limits: Pick<CaptureLimits, 'maxSteps' | 'maxWaitMs' | 'budgetMs'> = DEFAULT_CAPTURE_LIMITS,
): CaptureStep[] {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v)) throw new ValidationError('steps must be a list, e.g. [{ "click": "Save" }, { "shot": "saved" }]')
  const issues: string[] = []
  if (v.length > limits.maxSteps) issues.push(`at most ${limits.maxSteps} steps (got ${v.length})`)
  const out: CaptureStep[] = []
  for (const [i, raw] of v.slice(0, limits.maxSteps).entries()) {
    const step = parseStep(raw, limits.maxWaitMs)
    if (typeof step === 'string') issues.push(`step ${i + 1}: ${step}`)
    else out.push(step)
  }
  const waited = out.reduce((n, s) => n + ('wait' in s ? s.wait : 0), 0)
  if (waited > limits.budgetMs)
    issues.push(`the waits add up to ${waited} ms, more than the ${limits.budgetMs} ms a capture may take`)
  if (issues.length) throw new ValidationError('invalid capture steps', issues)
  return out
}

/** One step, checked, or what is wrong with it. */
function parseStep(raw: unknown, maxWaitMs: number): CaptureStep | string {
  const text = (x: unknown, max: number) => typeof x === 'string' && x.trim() !== '' && x.length <= max && !CONTROL.test(x)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'must be an object like { "click": "Save" }'
  const keys = Object.keys(raw)
  const kind = keys[0]
  if (keys.length !== 1 || !(CAPTURE_STEP_KINDS as readonly string[]).includes(kind!))
    return `must have exactly one of ${CAPTURE_STEP_KINDS.join(', ')} (got ${keys.join(', ') || 'nothing'})`
  const val = (raw as Record<string, unknown>)[kind!]
  switch (kind) {
    case 'goto': {
      const bad = invalidAppPath(val)
      return bad ? `goto ${bad}` : { goto: val as string }
    }
    case 'click':
    case 'waitFor':
      if (!text(val, 500)) return `${kind} needs a CSS selector or visible text (at most 500 characters)`
      return { [kind]: (val as string).trim() } as CaptureStep
    case 'type': {
      const t = val as { into?: unknown; text?: unknown } | null
      if (!t || typeof t !== 'object' || !text(t.into, 500) || typeof t.text !== 'string' || t.text.length > 2000)
        return 'type needs { into: a selector, label or placeholder, text: at most 2000 characters }'
      if (TYPED_CONTROL.test(t.text)) return 'type text has control characters'
      return { type: { into: (t.into as string).trim(), text: t.text } }
    }
    case 'press':
      if (typeof val !== 'string' || !KEY_RE.test(val))
        return 'press needs a key: a character, Enter, Tab, Escape, Backspace, an arrow…, with Control+/Shift+/Alt+/Meta+'
      return { press: val }
    case 'wait':
      if (!Number.isInteger(val) || (val as number) < 0 || (val as number) > maxWaitMs)
        return `wait is milliseconds, 0 to ${maxWaitMs}`
      return { wait: val as number }
    case 'scroll':
      if (!Number.isInteger(val) || Math.abs(val as number) > 20_000)
        return 'scroll is pixels, -20000 to 20000 (negative scrolls up)'
      return { scroll: val as number }
    default:
      if (!text(val, 60)) return 'shot needs a label, e.g. "after-save"'
      return { shot: shotLabel(val as string) }
  }
}

/** Checks a viewport: integers within 320–2560 × 240–1600. Default 1280×800. */
export function parseViewport(v: unknown): { width: number; height: number } {
  if (v === undefined || v === null) return { ...DEFAULT_CAPTURE_VIEWPORT }
  const o = v as { width?: unknown; height?: unknown }
  const ok = (x: unknown, [min, max]: readonly [number, number]) =>
    Number.isInteger(x) && (x as number) >= min && (x as number) <= max
  if (!o || typeof o !== 'object' || !ok(o.width, VIEWPORT_RANGE.width) || !ok(o.height, VIEWPORT_RANGE.height))
    throw new ValidationError('viewport must be { width: 320–2560, height: 240–1600 }')
  return { width: o.width as number, height: o.height as number }
}

/** Checks a frame rate: an integer 1–`maxFps`; none gives the default. */
export function parseFps(v: unknown, limits: Pick<CaptureLimits, 'fps' | 'maxFps'> = DEFAULT_CAPTURE_LIMITS): number {
  if (v === undefined || v === null) return limits.fps
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > limits.maxFps)
    throw new ValidationError(`fps must be a whole number from 1 to ${limits.maxFps}`)
  return v
}

export interface EnvCaptureInput {
  /** The environment (its id): the capture joins its network. */
  envId: string
  /** The port its app listens on (on 0.0.0.0). */
  port: number
  /** Where to open. Default `/`. */
  path?: string
  steps?: CaptureStep[]
  /** `end` (default): one at the end, plus each `shot` step; `each`: one after every step. */
  screenshots?: 'end' | 'each'
  /** Record a video. Default true. */
  video?: boolean
  viewport?: { width: number; height: number }
  /** The video's frame rate, 1–30. Default 24: smooth enough for scrolling and animations; 10 keeps long ones small. */
  fps?: number
}

export interface CapturedShot {
  label: string
  /** The step it was taken at (0: opening the page). */
  step: number
  bytes: Uint8Array
  width: number
  height: number
  /** Taken when that step failed. */
  failed?: boolean
}

export interface CapturedVideo {
  bytes: Uint8Array
  mime: 'video/webm'
  width: number
  height: number
  durationMs: number
}

export interface CaptureStepResult {
  /** 0 is opening the page; then the steps, from 1. */
  index: number
  kind: string
  ok: boolean
  ms: number
  error?: string
}

export interface EnvCaptureResult {
  url: string
  viewport: { width: number; height: number }
  shots: CapturedShot[]
  video?: CapturedVideo
  steps: CaptureStepResult[]
  /** The step that failed, when one did: the capture stopped there (its screenshot is the last shot). */
  failed?: { index: number; kind: string; error: string }
  ms: number
  /** What the page or the capture said along the way: errors, refused hosts, a video left out. */
  notes: string[]
}

export interface EnvCapturer {
  capture(input: EnvCaptureInput): Promise<EnvCaptureResult>
  /** Removes capture containers a crash left behind (with `createdBefore`, only older ones). Returns how many. */
  sweep(o?: { createdBefore?: number }): Promise<number>
  readonly limits: CaptureLimits
}

export interface EnvCapturerDeps {
  runtime: ContainerRuntime
  /** The image (docker/screenshot): Chromium, ffmpeg and `mp-capture.mjs`. */
  image: string
  limits?: Partial<CaptureLimits>
  logger?: Logger
}

/** The capture container's spec: on the environment's network only, nothing else. */
export function captureSpec(image: string, envId: string, limits: CaptureLimits): EnvSpec {
  return {
    name: `capture-${randomBytes(6).toString('hex')}`,
    image,
    // A backstop: the container ends by itself even when nobody removes it.
    command: ['sleep', String(Math.ceil((limits.budgetMs + limits.finishTimeoutMs) / 1000) + 60)],
    limits: { cpus: limits.cpus, memoryMb: limits.memoryMb, pids: limits.pids },
    user: '1000:1000',
    readOnlyRootfs: true,
    tmpfs: { '/tmp': { sizeMb: 768 } },
    labels: { [CAPTURE_LABEL]: '1' },
    // The environment's own network, and nothing more: no `egress`, `allowInternet` or `direct`.
    joinEnv: envId,
  }
}

type Outgoing =
  | { type: 'log'; text: string }
  | { type: 'step'; index: number; kind: string; ok: boolean; ms: number; error?: string }
  | { type: 'chunk'; id: number; data: string }
  | {
      type: 'file'
      id: number
      kind: 'shot' | 'video'
      name: string
      mime: string
      bytes: number
      label?: string
      step?: number
      width?: number
      height?: number
      durationMs?: number
    }
  | { type: 'done'; ms: number; failed?: { index: number; kind: string; error: string } }
  | { type: 'error'; message: string }

export function createEnvCapturer(deps: EnvCapturerDeps): EnvCapturer {
  const { runtime } = deps
  const limits: CaptureLimits = { ...DEFAULT_CAPTURE_LIMITS, ...deps.limits }
  const log = deps.logger ?? silentLogger
  if (!runtime.spawn) throw new UnavailableError('captures need a container runtime that can run interactive processes')

  async function capture(input: EnvCaptureInput): Promise<EnvCaptureResult> {
    if (!input.envId) throw new ValidationError('envId is required')
    if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) throw new ValidationError('port must be 1–65535')
    const path = input.path ?? '/'
    const badPath = invalidAppPath(path)
    if (badPath) throw new ValidationError(`path ${badPath}`)
    const steps = parseCaptureSteps(input.steps ?? [], limits)
    const viewport = parseViewport(input.viewport)
    const fps = parseFps(input.fps, limits)
    if (!(await runtime.features?.())?.joinEnv)
      throw new UnavailableError("this container runtime can't join an environment's network")
    const url = `http://${CAPTURE_HOST}:${input.port}${path}`
    const spec = captureSpec(deps.image, input.envId, limits)
    const started = performance.now()
    let proc: Process | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    const created = runtime.createEnv(spec)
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
          timer = setTimeout(() => reject(new LimitError(`${what} took longer than ${Math.round(ms / 1000)} s`)), ms)
        }),
      ]).finally(() => clearTimeout(timer))
    try {
      const env = await within(created, limits.startTimeoutMs, 'starting the capture container')
      const work = run(
        env.id,
        { url, steps, viewport, fps, screenshots: input.screenshots ?? 'end', video: input.video !== false },
        (p) => {
          proc = p
        },
      )
      work.catch(() => undefined)
      const result = await within(work, limits.budgetMs + limits.finishTimeoutMs, 'the capture')
      log.debug('capture taken', {
        env: input.envId,
        port: input.port,
        shots: result.shots.length,
        video: result.video?.bytes.length ?? 0,
        failed: result.failed?.index,
        ms: Math.round(performance.now() - started),
      })
      return { ...result, url, viewport }
    } finally {
      clearTimeout(timer)
      const remove = async (env: EnvInfo) => {
        await (proc as Process | null)?.kill().catch(() => undefined)
        await runtime.destroyEnv(env.id).catch((e) => log.warn('could not remove a capture container', { err: errorMessage(e) }))
      }
      if (createdEnv === undefined) void created.then(remove, () => undefined)
      else if (createdEnv) await remove(createdEnv)
    }
  }

  async function run(
    envId: string,
    job: {
      url: string
      steps: CaptureStep[]
      viewport: { width: number; height: number }
      fps: number
      screenshots: 'end' | 'each'
      video: boolean
    },
    onProcess: (p: Process) => void,
  ): Promise<Omit<EnvCaptureResult, 'url' | 'viewport'>> {
    /** Everything the files may add up to: the shots and the video, with room for base64. */
    const maxTotal = limits.maxShots * limits.maxShotBytes + limits.maxVideoBytes
    let received = 0
    let buffered = ''
    const chunks = new Map<number, Buffer[]>()
    const shots: CapturedShot[] = []
    const stepResults: CaptureStepResult[] = []
    const notes: string[] = []
    let video: CapturedVideo | undefined
    let settle!: (v: Omit<EnvCaptureResult, 'url' | 'viewport'>) => void
    let reject!: (e: Error) => void
    const done = new Promise<Omit<EnvCaptureResult, 'url' | 'viewport'>>((res, rej) => {
      settle = res
      reject = rej
    })
    let ended = false
    const finish = (e: Error | null, failed?: EnvCaptureResult['failed'], ms = 0) => {
      if (ended) return
      ended = true
      if (e) return reject(e)
      settle({ shots, ...(video ? { video } : {}), steps: stepResults, ...(failed ? { failed } : {}), ms, notes })
    }

    const onLine = (line: string) => {
      let msg: Outgoing
      try {
        msg = JSON.parse(line) as Outgoing
      } catch {
        return
      }
      switch (msg.type) {
        case 'log':
          if (notes.length < 30) notes.push(String(msg.text).slice(0, 300))
          return
        case 'step':
          stepResults.push({
            index: Number(msg.index),
            kind: String(msg.kind),
            ok: msg.ok === true,
            ms: Number(msg.ms) || 0,
            ...(msg.error ? { error: String(msg.error).slice(0, 300) } : {}),
          })
          return
        case 'chunk': {
          const b = Buffer.from(String(msg.data ?? ''), 'base64')
          received += b.length
          if (received > maxTotal) return finish(new LimitError(`the capture sent more than ${maxTotal} bytes`))
          chunks.set(msg.id, [...(chunks.get(msg.id) ?? []), b])
          return
        }
        case 'file': {
          const bytes = new Uint8Array(Buffer.concat(chunks.get(msg.id) ?? []))
          chunks.delete(msg.id)
          if (bytes.length !== msg.bytes) return finish(new UnavailableError('a capture file arrived incomplete'))
          if (msg.kind === 'shot') {
            if (!isPng(bytes)) return finish(new ValidationError('a capture screenshot is not a PNG'))
            if (bytes.length > limits.maxShotBytes) {
              notes.push(`screenshot ${msg.label} left out: ${bytes.length} bytes, more than ${limits.maxShotBytes}`)
              return
            }
            if (shots.length >= limits.maxShots) {
              if (shots.length === limits.maxShots) notes.push(`only the first ${limits.maxShots} screenshots are kept`)
              return
            }
            const label = shotLabel(String(msg.label ?? msg.name ?? 'shot'))
            shots.push({
              label,
              step: Number(msg.step) || 0,
              bytes,
              width: Number(msg.width) || job.viewport.width,
              height: Number(msg.height) || job.viewport.height,
              ...(label.startsWith('failed-') ? { failed: true } : {}),
            })
          } else if (msg.kind === 'video') {
            if (!isWebm(bytes)) return finish(new ValidationError('the capture video is not a WebM'))
            if (bytes.length > limits.maxVideoBytes) {
              notes.push(`the video left out: ${bytes.length} bytes, more than ${limits.maxVideoBytes}`)
              return
            }
            video = {
              bytes,
              mime: 'video/webm',
              width: Number(msg.width) || job.viewport.width,
              height: Number(msg.height) || job.viewport.height,
              durationMs: Number(msg.durationMs) || 0,
            }
          }
          return
        }
        case 'done':
          return finish(
            null,
            msg.failed
              ? { index: Number(msg.failed.index), kind: String(msg.failed.kind), error: String(msg.failed.error).slice(0, 300) }
              : undefined,
            Number(msg.ms) || 0,
          )
        case 'error':
          return finish(new UnavailableError(`the capture failed: ${String(msg.message).slice(0, 300)}`))
      }
    }

    // What node said when it died: an uncaught error's stack, or the reason it gave.
    let stderr = ''
    let proc: Process | null = null
    proc = await runtime.spawn!(envId, ['node', CAPTURE_SCRIPT], {
      onOutput: ({ stream, text }) => {
        if (stream !== 'stdout') {
          stderr = (stderr + text).slice(-2000)
          return
        }
        buffered += text
        // A line is at most a chunk (192 KB, as base64) and its framing; anything longer is not the script talking.
        if (buffered.length > 1024 * 1024) {
          buffered = ''
          return finish(new LimitError('the capture process wrote too much in one line'))
        }
        for (let i = buffered.indexOf('\n'); i >= 0; i = buffered.indexOf('\n')) {
          const line = buffered.slice(0, i)
          buffered = buffered.slice(i + 1)
          onLine(line)
        }
      },
    })
    onProcess(proc)
    // Ended without saying done: a failed capture, not the harness being down. As UnavailableError it retried the
    // whole run, and the call came back as "the harness restarted during this call" three times in a row.
    void proc.exited.then(({ exitCode }) =>
      setTimeout(() => {
        const ran = stepResults.length ? `after step ${stepResults.length} of ${job.steps.length}` : 'before the first step'
        const last = notes.length ? `; the page's last log: ${notes[notes.length - 1]}` : ''
        const said = stderrReason(stderr)
        const why = said ? `: ${said}` : ': the browser may have crashed or run out of memory'
        finish(
          new ValidationError(
            `the capture stopped without finishing (exit ${exitCode ?? 'killed'}) ${ran}${why}${last}. Try fewer or shorter steps, or record with Playwright in the environment.`,
          ),
        )
      }, 200),
    )
    await proc.write(
      `${JSON.stringify({
        type: 'capture',
        url: job.url,
        host: CAPTURE_HOST,
        steps: job.steps,
        width: job.viewport.width,
        height: job.viewport.height,
        screenshots: job.screenshots,
        video: job.video,
        fps: job.fps,
        budgetMs: limits.budgetMs,
        maxShotBytes: limits.maxShotBytes,
        maxVideoBytes: limits.maxVideoBytes,
      })}\n`,
    )
    return done
  }

  return {
    limits,
    capture,
    async sweep(o = {}) {
      let n = 0
      for (const e of await runtime.listEnvs({ [CAPTURE_LABEL]: '1' })) {
        if (o.createdBefore !== undefined && !(Date.parse(e.createdAt) < o.createdBefore)) continue
        await runtime.destroyEnv(e.id).catch(() => undefined)
        n++
      }
      return n
    },
  }
}

/** PNG magic. */
export const isPng = (b: Uint8Array) => b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
/** WebM (Matroska/EBML) magic. */
export const isWebm = (b: Uint8Array) => b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3
