import type * as Api from '@mp/api'
import type { Clock, EventBus, Hooks, Logger } from '@mp/core'
import { afterModelCall } from '@mp/runner'
import { SessionTopics, type RunStateChanged } from '@mp/sessions'

/**
 * What this process saw go wrong lately (docs/spec.md "Health and deploys"): errors it logged, runs that
 * failed or finished, and whether the model provider answered its last call. The deep health check
 * (`GET /api/health/deep`) and the error-rate alert (src/alerts.ts) read it. It is per process and kept
 * in memory for `KEEP_MS`: a restarted process starts at zero, which is what a deploy guard wants to see.
 */

/** How long samples are kept. */
export const HEALTH_KEEP_MS = 60 * 60_000
/** At most this many samples of each kind are kept (a log storm must not grow memory without bound). */
const MAX_SAMPLES = 50_000

const FINISHED = new Set(['completed', 'failed', 'cancelled'])

export interface ErrorWindow {
  logged: number
  runsFailed: number
  runsFinished: number
}

export class HealthMonitor {
  private readonly errors: number[] = []
  private readonly runs: { at: number; failed: boolean }[] = []
  private modelOkAt = 0
  private modelFailAt = 0
  readonly startedAt: number

  constructor(private readonly clock: Clock) {
    this.startedAt = clock.now()
  }

  private prune<T>(list: T[], at: (t: T) => number) {
    const cutoff = this.clock.now() - HEALTH_KEEP_MS
    let n = 0
    while (n < list.length && at(list[n]!) < cutoff) n++
    if (list.length - n > MAX_SAMPLES) n = list.length - MAX_SAMPLES
    if (n) list.splice(0, n)
  }

  /** An error was logged. */
  noteError() {
    this.errors.push(this.clock.now())
    if (this.errors.length > MAX_SAMPLES || this.errors.length % 256 === 0) this.prune(this.errors, (t) => t)
  }

  /** A run finished (completed, failed or cancelled). */
  noteRun(failed: boolean) {
    this.runs.push({ at: this.clock.now(), failed })
    if (this.runs.length > MAX_SAMPLES || this.runs.length % 256 === 0) this.prune(this.runs, (r) => r.at)
  }

  /** A model call answered (`ok`) or the provider was unavailable. */
  noteModel(ok: boolean) {
    if (ok) this.modelOkAt = this.clock.now()
    else this.modelFailAt = this.clock.now()
  }

  /** Seconds since this process started. */
  uptimeS(): number {
    return Math.round((this.clock.now() - this.startedAt) / 1000)
  }

  /** The model provider's state: null before any call, else whether its latest call answered. */
  model(): boolean | null {
    if (!this.modelOkAt && !this.modelFailAt) return null
    return this.modelOkAt >= this.modelFailAt
  }

  /** Counts over the last `ms`. */
  window(ms: number): ErrorWindow {
    const since = this.clock.now() - ms
    let runsFailed = 0
    let runsFinished = 0
    for (const r of this.runs)
      if (r.at >= since) {
        runsFinished++
        if (r.failed) runsFailed++
      }
    return { logged: this.errors.filter((t) => t >= since).length, runsFailed, runsFinished }
  }

  /** Follows finished runs (bus) and answered model calls (hook). Returns the unsubscribe. */
  wire(bus: EventBus, hooks: Hooks): () => void {
    const offBus = bus.subscribe<RunStateChanged>(SessionTopics.runState, (m) => {
      if (FINISHED.has(m.payload.to)) this.noteRun(m.payload.to === 'failed')
    })
    const offHook = hooks.on(afterModelCall, () => {
      this.noteModel(true)
      return undefined
    })
    return () => {
      offBus()
      offHook()
    }
  }
}

/** A logger that tells `onError` about every error it logs, children included. */
export function countingLogger(inner: Logger, onError: () => void): Logger {
  return {
    debug: (m, f) => inner.debug(m, f),
    info: (m, f) => inner.info(m, f),
    warn: (m, f) => inner.warn(m, f),
    error: (m, f) => {
      onError()
      inner.error(m, f)
    },
    child: (fields) => countingLogger(inner.child(fields), onError),
  }
}

export interface DeepHealthInput {
  version: string
  revision?: string | undefined
  checks: { database: boolean; queue: boolean; migrations: boolean }
  monitor: HealthMonitor
  windowMinutes: number
  /** More logged errors than this in the window is unhealthy. */
  maxErrors: number
  /** A larger share of failed runs than this is unhealthy, once `minRuns` finished in the window. */
  maxRunFailureRate: number
  minRuns: number
}

/** The deep health report: invariants, and the error rate against its thresholds. */
export function deepHealthReport(i: DeepHealthInput): Api.DeepHealth {
  const w = i.monitor.window(i.windowMinutes * 60_000)
  const runFailureRate = w.runsFinished ? w.runsFailed / w.runsFinished : 0
  const model = i.monitor.model()
  const problems: string[] = []
  if (!i.checks.database) problems.push('database unreachable')
  if (!i.checks.queue) problems.push('queue unreachable')
  if (!i.checks.migrations) problems.push('migrations pending')
  if (model === false) problems.push('model provider failing')
  if (w.logged > i.maxErrors) problems.push(`${w.logged} errors logged in ${i.windowMinutes} min (max ${i.maxErrors})`)
  if (w.runsFinished >= i.minRuns && runFailureRate > i.maxRunFailureRate)
    problems.push(`${w.runsFailed} of ${w.runsFinished} runs failed in ${i.windowMinutes} min`)
  return {
    ok: problems.length === 0,
    version: i.version,
    revision: i.revision ?? null,
    uptimeS: i.monitor.uptimeS(),
    checks: { ...i.checks, model },
    errors: {
      windowMinutes: i.windowMinutes,
      logged: w.logged,
      runsFailed: w.runsFailed,
      runsFinished: w.runsFinished,
      runFailureRate: Math.round(runFailureRate * 1000) / 1000,
    },
    problems,
  }
}
