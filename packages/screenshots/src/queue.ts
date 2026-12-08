import { errorMessage, silentLogger, type Logger } from '@mp/core'

/**
 * A small in-process queue of captures: debounced per key (a subject published twice in a row is captured once, at
 * its newest version), a key never runs twice at once (a change while it runs is captured after), at most
 * `concurrency` captures at a time, and at most `maxPending` waiting (more are dropped: thumbnails are best effort,
 * and the next change or view asks again).
 */
export interface CaptureQueueOptions<J> {
  /** Does the work. Its errors are logged, never thrown. */
  run(key: string, job: J): Promise<void>
  /** Captures at a time. Default 1. */
  concurrency?: number
  /** How long a key waits for more changes before it runs. Default 5 s. */
  debounceMs?: number
  /** The most keys waiting (debouncing or ready). Default 200. */
  maxPending?: number
  /** Combines a waiting job with a newer one for the same key. Default: the newer one. */
  merge?(waiting: J, next: J): J
  logger?: Logger
}

export interface CaptureQueue<J> {
  /** Asks for a capture of `key`; a later `job` for the same key replaces an earlier one still waiting. */
  enqueue(key: string, job: J): boolean
  /** Keys waiting or running. */
  size(): number
  /** Resolves once nothing waits or runs (debounces included). */
  idle(): Promise<void>
  /** Stops: waiting keys are dropped, running ones finish. */
  close(): void
}

export function createCaptureQueue<J>(o: CaptureQueueOptions<J>): CaptureQueue<J> {
  const concurrency = Math.max(1, o.concurrency ?? 1)
  const debounceMs = Math.max(0, o.debounceMs ?? 5000)
  const maxPending = Math.max(1, o.maxPending ?? 200)
  const log = o.logger ?? silentLogger
  /** Waiting for its debounce: the newest job and its timer. */
  const waiting = new Map<string, { job: J; timer: ReturnType<typeof setTimeout> }>()
  /** Ready to run, in order. */
  const ready = new Map<string, J>()
  const running = new Set<string>()
  let idlers: (() => void)[] = []
  let closed = false

  const checkIdle = () => {
    if (waiting.size || ready.size || running.size) return
    const xs = idlers
    idlers = []
    for (const f of xs) f()
  }

  const pump = () => {
    if (closed) return
    for (const [key, job] of ready) {
      if (running.size >= concurrency) break
      if (running.has(key)) continue
      ready.delete(key)
      running.add(key)
      void o
        .run(key, job)
        .catch((e) => log.warn('capture failed', { key, err: errorMessage(e) }))
        .finally(() => {
          running.delete(key)
          pump()
          checkIdle()
        })
    }
    checkIdle()
  }

  return {
    enqueue(key, job) {
      if (closed) return false
      const w = waiting.get(key)
      const before = w?.job ?? ready.get(key)
      if (w) clearTimeout(w.timer)
      else if (!ready.has(key) && waiting.size + ready.size >= maxPending) {
        log.debug('capture queue full: dropped', { key })
        return false
      }
      // A newer job for a key already ready replaces it, after the debounce like any other.
      ready.delete(key)
      const next = before !== undefined && o.merge ? o.merge(before, job) : job
      const timer = setTimeout(() => {
        waiting.delete(key)
        if (closed) return checkIdle()
        ready.set(key, next)
        pump()
      }, debounceMs)
      ;(timer as { unref?: () => void }).unref?.()
      waiting.set(key, { job: next, timer })
      return true
    },
    size: () => waiting.size + ready.size + running.size,
    idle: () =>
      new Promise<void>((resolve) => {
        idlers.push(resolve)
        checkIdle()
      }),
    close() {
      closed = true
      for (const w of waiting.values()) clearTimeout(w.timer)
      waiting.clear()
      ready.clear()
      checkIdle()
    },
  }
}
