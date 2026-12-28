import { type Json, LimitError } from '@mp/core'
import type { QueryLimits, QueryResult } from './types.ts'

/** Collects rows until a limit is reached. */
export class RowLimiter {
  readonly rows: Json[][] = []
  truncated = false
  private bytes = 0

  constructor(private readonly limits: Pick<QueryLimits, 'maxRows' | 'maxBytes'>) {}

  /** Adds a row. False when it didn't fit: stop reading. */
  add(row: Json[]): boolean {
    const size = Buffer.byteLength(JSON.stringify(row))
    if (this.rows.length >= this.limits.maxRows || this.bytes + size > this.limits.maxBytes) {
      this.truncated = true
      return false
    }
    this.bytes += size
    this.rows.push(row)
    return true
  }
}

/** A table from objects: a column for every top-level field, in the order they first appear. */
export function tableOf(objects: Record<string, Json>[], limits: Pick<QueryLimits, 'maxRows' | 'maxBytes'>): QueryResult {
  const names = [...new Set(objects.flatMap((o) => Object.keys(o)))]
  const limiter = new RowLimiter(limits)
  objects.every((o) => limiter.add(names.map((n) => (Object.hasOwn(o, n) ? o[n]! : null))))
  return { columns: names.map((name) => ({ name })), rows: limiter.rows, truncated: limiter.truncated }
}

export const timedOut = (ms: number) =>
  new LimitError(`the query took longer than ${Math.round(ms / 1000)} s and was stopped: narrow it or use an index`)

/** `promise`, or a `LimitError` after `ms`, or the signal's reason once it aborts. `stop` runs in both of those cases. */
export function within<T>(promise: Promise<T>, ms: number, signal?: AbortSignal, stop?: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const end = (err: unknown) => {
      done()
      stop?.()
      reject(err)
    }
    const onAbort = () => end(signal!.reason)
    const timer = setTimeout(() => end(timedOut(ms)), ms)
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    if (signal?.aborted) {
      promise.catch(() => {})
      return onAbort()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (v) => {
        done()
        resolve(v)
      },
      (e) => {
        done()
        reject(e)
      },
    )
  })
}
