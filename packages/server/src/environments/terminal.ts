import type * as Api from '@mp/api'
import type { EnvInfo, TerminalProcess } from '@mp/containers'
import { DeniedError, LimitError, UnavailableError, errorMessage, isMpError, type Json } from '@mp/core'
import type { Session } from '@mp/sessions'
import type { Principal } from '../auth/guard.ts'
import type { Services } from '../services.ts'
import { ENV_USED_TOPIC, requestersOf, sessionEnvOf, type SessionEnvMeta } from './access.ts'

/** How many terminal records an environment keeps in its session's meta. */
export const MAX_TERMINAL_RECORDS = 20
/** A shell: bash when the image has it, else sh, as a login shell. */
export const TERMINAL_SHELL = ['sh', '-c', 'if command -v bash >/dev/null 2>&1; then exec bash -l; else exec sh -l; fi']
/** The most input one message may carry, and the longest output chunk sent at once. */
const MAX_INPUT = 64 * 1024
/** How often typing counts as use of the environment (for the idle stop). */
const USE_EVERY_MS = 30_000

/** What a terminal needs from the socket it's on. */
export interface TerminalSocket {
  send(text: string): void
  close(code?: number, reason?: string): void
}

interface OpenTerminal {
  id: number
  envId: string
  sessionId: string | null
  by: Principal
  startedAt: string
  socket: TerminalSocket
  proc: TerminalProcess | null
  idle: ReturnType<typeof setTimeout> | null
  lastUse: number
  ended: boolean
}

export interface TerminalOptions {
  who: 'admins' | 'requesters' | 'off'
  idleMs: number
  maxPerEnv: number
}

/**
 * Web terminals (docs/spec.md "Web terminal"): a shell on a pseudo-terminal in an environment's main
 * container, over the harness's own WebSocket. Admins only unless `ENV_TERMINAL=requesters`; at most
 * `maxPerEnv` per environment; closed after `idleMs` without input, when the environment stops, or
 * when the shell exits. Each session's start and end (who, when, how long, why it ended) is recorded
 * on the environment (its session's meta), logged and published as `env.terminal`. Keystrokes and
 * output are never recorded.
 */
export class TerminalSessions {
  private open = new Map<string, Set<OpenTerminal>>()
  private nextId = 1
  private offs: (() => void)[] = []

  constructor(
    private s: Services,
    private opts: TerminalOptions,
  ) {
    this.offs.push(
      s.bus.subscribe<{ envId?: string; op?: string }>('env.changed', (m) => {
        if (m.payload.op === 'down' && typeof m.payload.envId === 'string') this.closeEnv(m.payload.envId, 'env stopped')
      }),
    )
  }

  /** Terminals open to an environment now. */
  countOf(envId: string): number {
    return this.open.get(envId)?.size ?? 0
  }

  get max(): number {
    return this.opts.maxPerEnv
  }

  get idleMinutes(): number {
    return this.opts.idleMs / 60_000
  }

  /** Why `p` may not open a terminal to the session's environment, or null when they may. */
  async refusal(p: Principal, session: Session | null): Promise<string | null> {
    if (this.opts.who === 'off') return 'web terminals are off in this deployment (ENV_TERMINAL=off)'
    if (!this.s.containers?.terminal) return "the container runtime can't open terminals"
    if (p.access === 'admin') return null
    if (this.opts.who === 'requesters' && p.access === 'member' && session)
      if ((await requestersOf(this.s, session)).includes(p.contactId)) return null
    return this.opts.who === 'requesters'
      ? "only admins and the person the session's work is for can open a terminal"
      : 'only admins can open a terminal'
  }

  /** Checks before the upgrade: allowed, running, and room for another. Throws the error to answer with. */
  async check(p: Principal, hit: { info: EnvInfo; session: Session | null }): Promise<void> {
    const why = await this.refusal(p, hit.session)
    if (why) throw new DeniedError(why)
    if (hit.info.status !== 'running') throw new UnavailableError('the environment is not running')
    if (this.countOf(hit.info.id) >= this.opts.maxPerEnv)
      throw new LimitError(`${this.opts.maxPerEnv} terminals are already open to this environment`)
  }

  /**
   * Opens a shell for a socket that was just accepted. Returns the handlers for the socket's messages
   * and its close.
   */
  attach(
    p: Principal,
    hit: { info: EnvInfo; session: Session | null },
    socket: TerminalSocket,
    size: { cols: number; rows: number },
  ): { message(text: string): void; close(): void } {
    const t: OpenTerminal = {
      id: this.nextId++,
      envId: hit.info.id,
      sessionId: hit.session?.id ?? null,
      by: p,
      startedAt: this.s.clock.iso(),
      socket,
      proc: null,
      idle: null,
      lastUse: 0,
      ended: false,
    }
    const set = this.open.get(t.envId) ?? new Set()
    // Two upgrades raced past `check`: the later one is refused.
    if (set.size >= this.opts.maxPerEnv) {
      this.send(t, { type: 'exit', code: null, reason: `${this.opts.maxPerEnv} terminals are already open to this environment` })
      socket.close(4429, 'too many terminals')
      return { message: () => {}, close: () => {} }
    }
    set.add(t)
    this.open.set(t.envId, set)
    this.s.bus.publish(ENV_USED_TOPIC, { envId: t.envId, sockets: 1 })
    this.touch(t)
    const pending: string[] = []
    void this.start(t, hit, size, pending)
    return {
      message: (text) => {
        if (t.ended) return
        if (!t.proc) {
          if (pending.length < 100) pending.push(text)
          return
        }
        this.handle(t, text)
      },
      close: () => this.end(t, 'closed'),
    }
  }

  /** Closes every terminal of an environment. */
  closeEnv(envId: string, reason: string) {
    for (const t of [...(this.open.get(envId) ?? [])]) this.end(t, reason)
  }

  /** Closes every terminal (the server is stopping). */
  close() {
    for (const off of this.offs) off()
    this.offs = []
    for (const envId of [...this.open.keys()]) this.closeEnv(envId, 'server stopping')
  }

  private async start(
    t: OpenTerminal,
    hit: { info: EnvInfo; session: Session | null },
    size: { cols: number; rows: number },
    pending: string[],
  ) {
    const meta = sessionEnvOf(hit.session)
    const workdir = meta?.checkouts?.some((c) => c.path === '/workspace') ? '/workspace' : meta?.files ? '/files' : undefined
    try {
      const proc = await this.s.containers!.terminal!(t.envId, TERMINAL_SHELL, {
        cols: size.cols,
        rows: size.rows,
        ...(workdir ? { workdir } : {}),
        onOutput: (data) => this.send(t, { type: 'output', data }),
      })
      if (t.ended) {
        await proc.kill().catch(() => undefined)
        return
      }
      t.proc = proc
      void proc.exited.then((r) => this.end(t, 'exited', r.exitCode))
    } catch (e) {
      this.s.logger.warn('web terminal could not start', { envId: t.envId, err: errorMessage(e) })
      this.end(t, `could not start: ${errorMessage(e)}`)
      return
    }
    await this.record(t, 'opened')
    this.send(t, { type: 'ready', envId: t.envId, idleMinutes: this.idleMinutes })
    for (const text of pending.splice(0)) this.handle(t, text)
  }

  private handle(t: OpenTerminal, text: string) {
    let m: Api.TerminalClientMessage
    try {
      m = JSON.parse(text) as Api.TerminalClientMessage
    } catch {
      return
    }
    if (m?.type === 'input' && typeof m.data === 'string') {
      if (m.data.length > MAX_INPUT) return
      this.touch(t)
      t.proc?.write(m.data).catch(() => undefined)
    } else if (m?.type === 'resize') {
      t.proc?.resize(m.cols, m.rows).catch(() => undefined)
    }
  }

  /** Input: the idle timer starts over, and the environment counts as used. */
  private touch(t: OpenTerminal) {
    if (t.idle) clearTimeout(t.idle)
    t.idle = setTimeout(() => this.end(t, 'idle'), this.opts.idleMs)
    t.idle.unref?.()
    const now = Date.now()
    if (now - t.lastUse >= USE_EVERY_MS) {
      t.lastUse = now
      this.s.bus.publish(ENV_USED_TOPIC, { envId: t.envId, sockets: 0 })
    }
  }

  private send(t: OpenTerminal, m: Api.TerminalServerMessage) {
    try {
      t.socket.send(JSON.stringify(m))
    } catch {}
  }

  private end(t: OpenTerminal, reason: string, code: number | null = null) {
    if (t.ended) return
    t.ended = true
    if (t.idle) clearTimeout(t.idle)
    const set = this.open.get(t.envId)
    set?.delete(t)
    if (set && !set.size) this.open.delete(t.envId)
    this.s.bus.publish(ENV_USED_TOPIC, { envId: t.envId, sockets: -1 })
    const why = reason === 'idle' ? `closed after ${this.idleMinutes} minutes without input` : reason
    this.send(t, { type: 'exit', code, reason: why })
    try {
      t.socket.close(1000, reason.slice(0, 100))
    } catch {}
    void t.proc?.kill().catch(() => undefined)
    void this.record(t, 'closed', reason)
  }

  /**
   * The audit record: `env.terminal` on the bus, a log line, and the session meta's `env.terminals`
   * (who, when, how long, why it ended). Never what was typed or shown.
   */
  private async record(t: OpenTerminal, op: 'opened' | 'closed', reason?: string) {
    const endedAt = op === 'closed' ? this.s.clock.iso() : undefined
    const durationMs = endedAt ? Date.parse(endedAt) - Date.parse(t.startedAt) : undefined
    const entry = {
      by: t.by.contactId,
      name: t.by.name,
      startedAt: t.startedAt,
      ...(endedAt ? { endedAt, durationMs, reason: reason ?? 'closed' } : {}),
    }
    this.s.bus.publish('env.terminal', {
      op,
      envId: t.envId,
      ...(t.sessionId ? { sessionId: t.sessionId } : {}),
      ...entry,
    } as unknown as Json)
    this.s.logger.info(`web terminal ${op}`, { envId: t.envId, sessionId: t.sessionId, ...entry })
    if (!t.sessionId) return
    try {
      await patchSessionEnv(this.s, t.sessionId, t.envId, (env) => {
        const list = Array.isArray(env.terminals) ? [...env.terminals] : []
        const i = list.findIndex((x) => x.by === entry.by && x.startedAt === entry.startedAt)
        if (i >= 0) list[i] = { ...list[i]!, ...entry }
        else list.push(entry)
        return { ...env, terminals: list.slice(-MAX_TERMINAL_RECORDS) }
      })
    } catch (e) {
      this.s.logger.warn('could not record a web terminal on its environment', { envId: t.envId, err: errorMessage(e) })
    }
  }
}

/**
 * Changes a session's `env` meta, when it still points at `envId`, retrying on version conflicts. Returns
 * false when the session no longer runs that environment.
 */
export async function patchSessionEnv(
  s: Services,
  sessionId: string,
  envId: string,
  fn: (env: SessionEnvMeta) => SessionEnvMeta,
  extra?: (meta: Record<string, Json>) => Record<string, Json>,
): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    const cur = await s.sessions.get(sessionId)
    const env = sessionEnvOf(cur)
    if (!cur || env?.id !== envId) return false
    const meta = { ...((cur.data.meta ?? {}) as Record<string, Json>), env: fn(env) as unknown as Json }
    try {
      await s.records.update('session', cur.id, { meta: extra ? extra(meta) : meta }, { expectedVersion: cur.version })
      return true
    } catch (e) {
      if (!isMpError(e, 'conflict') || attempt >= 10) throw e
    }
  }
}
