import { createHash, randomBytes } from 'node:crypto'
import { UnavailableError, errorMessage } from '@mp/core'
import type { ContainerRuntime, Process } from '@mp/containers'
import { FRAME_MARK, NODE_DRIVER, PYTHON_DRIVER } from './drivers.ts'

export type Language = 'python' | 'node'
export const LANGUAGES: readonly Language[] = ['python', 'node']

/** What a kernel's driver answers for one cell. */
export interface CellFrame {
  id: number
  stdout: string
  stderr: string
  stdoutTotal: number
  stderrTotal: number
  result?: string
  resultTotal?: number
  error?: string
}

/**
 * One tool as code sees it (code mode): where it sits under `tools` and how to call it. Made by the caller (the
 * stdlib's code tools) from the tool's definition; the drivers only build objects from it.
 */
export interface ToolBinding {
  /** The tool's registered name (`fs.read`, `mcp.<server>.<tool>`): what a call names. */
  name: string
  /** Identifiers under `tools`, e.g. `['fs', 'read']`. */
  path: string[]
  /**
   * Other paths the same tool answers to, e.g. `['mcp', 'slack', 'search']` for an MCP tool bound at
   * `['slack', 'search']`, so code written from the tool's name (`mcp.slack.search`) works too.
   */
  aliases?: string[][]
  /** The first line of its description. */
  summary: string
  /** Its description, arguments and whether code may call it without `allowWrites`. */
  doc: string
  /** The Python signature, e.g. `tools.fs.read(*, path: str) -> Any`. */
  python: string
  /** The Node signature, e.g. `await tools.fs.read({ path: string })`. */
  node: string
  /** Arguments: the schema name, the Python keyword (absent when it can't be one), its Python type, required. */
  params: { name: string; py?: string; pytype?: string; required?: boolean }[]
  /** Changes things outside the employee's own files: callable only with `allowWrites`. */
  writes: boolean
  /**
   * Never callable from code, and why (e.g. `sessions.finish can't be called from code: call it directly`). The
   * binding is there so a call fails with that reason, not as a missing attribute; search, list and help leave it out.
   */
  refused?: string
}

/** How the harness answers a tool call from a cell. */
export type ToolReply = { ok: true; value: unknown } | { ok: false; error: string }

/** The tools a cell may call (code mode). */
export interface CellTools {
  bindings: ToolBinding[]
  /**
   * Runs one call. `signal` aborts when the cell ends (finished, timed out, cancelled, the kernel died). Calls of a
   * cell come one at a time.
   */
  call(name: string, args: unknown, signal: AbortSignal): Promise<ToolReply>
}

export type CellOutcome =
  | { kind: 'done'; frame: CellFrame; rawStdout: string; rawStderr: string }
  | { kind: 'timeout'; rawStdout: string; rawStderr: string }
  | { kind: 'died'; exitCode: number | null; rawStdout: string; rawStderr: string }
  | { kind: 'aborted'; rawStdout: string; rawStderr: string }

/** The command that starts a kernel's driver. */
export function kernelCommand(language: Language, token: string, maxChars: number): string[] {
  return language === 'python'
    ? ['python3', '-u', '-c', PYTHON_DRIVER, token, String(maxChars)]
    : ['node', '--expose-internals', '-e', NODE_DRIVER, token, String(maxChars)]
}

const READY_TIMEOUT_MS = 30_000
/** Raw output kept per stream while waiting for a frame. */
const RAW_CAP = 256 * 1024

/**
 * One long-lived interpreter in the sandbox container, driven over stdin/stdout. Cells run one at a
 * time (the caller serializes them); variables persist between them until the kernel ends.
 */
export class Kernel {
  readonly language: Language
  private proc!: Process
  private readonly token = randomBytes(8).toString('hex')
  private buf = ''
  private rawOut = ''
  private rawErr = ''
  private waiter: ((frame: Record<string, unknown>) => void) | null = null
  private dead = false
  private next = 1
  /** The running cell's tool capability: its id, its token, its tools; null between cells. */
  private cell: { id: number; token: string; tools: CellTools; abort: AbortController; queue: Promise<unknown> } | null = null
  /** The hash of the bindings this kernel's driver has, so unchanged ones aren't sent again. */
  private toolsHash: string | null = null
  exitCode: number | null = null
  pid: number | null = null
  version = ''

  private constructor(language: Language) {
    this.language = language
  }

  /** Starts a kernel and waits for its driver to be ready. */
  static async start(
    runtime: ContainerRuntime,
    envId: string,
    language: Language,
    opts: { workdir?: string; maxChars: number; readyTimeoutMs?: number },
  ): Promise<Kernel> {
    if (!runtime.spawn) throw new UnavailableError('this container runtime cannot run interactive processes')
    const k = new Kernel(language)
    const ready = new Promise<Record<string, unknown>>((resolve) => {
      k.waiter = resolve
    })
    k.proc = await runtime.spawn(envId, kernelCommand(language, k.token, opts.maxChars), {
      ...(opts.workdir ? { workdir: opts.workdir } : {}),
      onOutput: (c) => k.onOutput(c.stream, c.text),
    })
    void k.proc.exited.then((r) => {
      k.dead = true
      k.exitCode = r.exitCode
      k.waiter?.({ died: true })
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    const first = await Promise.race([
      ready,
      new Promise<Record<string, unknown>>((r) => {
        timer = setTimeout(() => r({ timeout: true }), opts.readyTimeoutMs ?? READY_TIMEOUT_MS)
      }),
    ])
    clearTimeout(timer)
    k.waiter = null
    if (!first.ready) {
      await k.kill()
      const why = first.timeout ? "didn't start in time" : `exited (code ${k.exitCode ?? 'unknown'})`
      throw new UnavailableError(`the ${language} kernel ${why}: ${(k.rawErr || k.rawOut).slice(-2000).trim()}`)
    }
    k.pid = typeof first.pid === 'number' ? first.pid : null
    k.version = String(first.version ?? '')
    k.rawOut = ''
    k.rawErr = ''
    return k
  }

  get alive(): boolean {
    return !this.dead
  }

  private onOutput(stream: 'stdout' | 'stderr', text: string) {
    if (stream === 'stderr') {
      if (this.rawErr.length < RAW_CAP) this.rawErr += text
      return
    }
    this.buf += text
    const mark = `${FRAME_MARK}${this.token}`
    for (;;) {
      const at = this.buf.indexOf(mark)
      if (at < 0) {
        // Keep what may be the start of a mark split across chunks; everything before it is raw output.
        const last = this.buf.lastIndexOf(FRAME_MARK)
        const partial = last >= 0 && mark.startsWith(this.buf.slice(last))
        const rawEnd = partial ? last : this.buf.length
        this.raw(this.buf.slice(0, rawEnd))
        this.buf = this.buf.slice(rawEnd)
        return
      }
      const nl = this.buf.indexOf('\n', at)
      if (nl < 0) {
        this.raw(this.buf.slice(0, at))
        this.buf = this.buf.slice(at)
        return
      }
      this.raw(this.buf.slice(0, at))
      const json = this.buf.slice(at + mark.length, nl)
      this.buf = this.buf.slice(nl + 1)
      let frame: Record<string, unknown>
      try {
        frame = JSON.parse(json) as Record<string, unknown>
      } catch (e) {
        this.raw(`[kernel frame unreadable: ${errorMessage(e)}]\n`)
        continue
      }
      if (frame.call !== undefined) this.onCall(frame)
      else this.waiter?.(frame)
    }
  }

  /**
   * A tool call from a cell. Only the running cell's token is honoured; anything else (a thread or timer that
   * outlived its cell, a forged frame) is answered with an error, so nothing waits forever.
   */
  private onCall(frame: Record<string, unknown>) {
    const k = frame.call
    const c = this.cell
    const answer = (r: ToolReply) =>
      this.proc
        .write(`${JSON.stringify({ reply: k, ...r })}\n`)
        .catch(() => undefined)
        .then(() => undefined)
    if (!c || frame.cell !== c.id || typeof frame.token !== 'string' || frame.token !== c.token) {
      void answer({ ok: false, error: 'this tool token is not valid: tool calls only work while the cell that makes them runs' })
      return
    }
    const name = typeof frame.tool === 'string' ? frame.tool : ''
    const next = c.queue.then(async () => {
      let r: ToolReply
      if (c.abort.signal.aborted) r = { ok: false, error: 'the cell has ended' }
      else
        try {
          r = await c.tools.call(name, frame.args ?? {}, c.abort.signal)
        } catch (e) {
          r = { ok: false, error: errorMessage(e) }
        }
      let line: string
      try {
        line = JSON.stringify({ reply: k, ...r })
      } catch (e) {
        line = JSON.stringify({ reply: k, ok: false, error: `the result can't be sent to code: ${errorMessage(e)}` })
      }
      await this.proc.write(`${line}\n`).catch(() => undefined)
    })
    c.queue = next.catch(() => undefined)
  }

  private raw(text: string) {
    if (text && this.rawOut.length < RAW_CAP) this.rawOut += text
  }

  /** Runs one cell. On timeout or abort the caller should kill the kernel: its state is unknown. */
  async run(code: string, timeoutMs: number, signal?: AbortSignal, tools?: CellTools): Promise<CellOutcome> {
    const raws = () => {
      const r = { rawStdout: this.rawOut, rawStderr: this.rawErr }
      this.rawOut = ''
      this.rawErr = ''
      return r
    }
    if (this.dead) return { kind: 'died', exitCode: this.exitCode, ...raws() }
    const id = this.next++
    let spec: Record<string, unknown> | undefined
    if (tools) {
      // A capability for this cell only: a fresh token, valid until the cell ends.
      const token = randomBytes(16).toString('hex')
      const hash = createHash('sha256').update(JSON.stringify(tools.bindings)).digest('hex').slice(0, 16)
      spec = { token, hash, ...(hash !== this.toolsHash ? { list: tools.bindings } : {}) }
      this.toolsHash = hash
      this.cell = { id, token, tools, abort: new AbortController(), queue: Promise.resolve() }
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    const outcome = await new Promise<Record<string, unknown>>((resolve) => {
      this.waiter = (f) => {
        if (f.died || f.id === id) resolve(f)
      }
      timer = setTimeout(() => resolve({ timeout: true }), timeoutMs)
      if (signal) {
        onAbort = () => resolve({ aborted: true })
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }
      this.proc.write(`${JSON.stringify({ id, code, ...(spec ? { tools: spec } : {}) })}\n`).catch(() => resolve({ died: true }))
    })
    clearTimeout(timer)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
    this.waiter = null
    // The token ends with the cell; a call still in progress is aborted.
    if (this.cell?.id === id) {
      this.cell.abort.abort()
      this.cell = null
    }
    // Raw output a subprocess wrote just before the frame may still be in flight on the other stream.
    if (outcome.id === id) await new Promise((r) => setTimeout(r, 10))
    if (outcome.timeout) return { kind: 'timeout', ...raws() }
    if (outcome.aborted) return { kind: 'aborted', ...raws() }
    if (outcome.died) {
      await this.proc.exited
      return { kind: 'died', exitCode: this.exitCode, ...raws() }
    }
    return { kind: 'done', frame: outcome as unknown as CellFrame, ...raws() }
  }

  /** Ends the kernel (and whatever it started). Idempotent. */
  async kill(): Promise<void> {
    if (!this.proc) return
    this.proc.end()
    await this.proc.kill()
    this.dead = true
  }
}
