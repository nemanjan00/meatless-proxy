import { errorMessage, type Logger } from '@mp/core'

/** Errors that mean the database isn't reachable yet, not that something is wrong with it or the query. */
const NOT_YET = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', '57P03'])

export interface WaitForDatabaseOptions {
  /** How long to keep trying, in ms. Default 60 s. */
  timeoutMs?: number
  /** Pause between tries, in ms. Default 2 s. */
  intervalMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

/**
 * Waits until the database answers `select 1`. Live, a deploy restarted the database at the same moment as the app:
 * the new app task looked up the database host while it was down ('getaddrinfo ENOTFOUND postgres'), exited, and the
 * update was rolled back. A database that is starting, restarting or not resolvable yet is waited for; any other error
 * (a wrong password, a missing database) fails at once.
 */
export async function waitForDatabase(
  pool: { query(sql: string): Promise<unknown> },
  logger: Logger,
  o: WaitForDatabaseOptions = {},
): Promise<void> {
  const timeoutMs = o.timeoutMs ?? 60_000
  const intervalMs = o.intervalMs ?? 2_000
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const now = o.now ?? Date.now
  const until = now() + timeoutMs
  for (let attempt = 1; ; attempt++) {
    try {
      await pool.query('select 1')
      if (attempt > 1) logger.info('database reachable', { attempts: attempt })
      return
    } catch (e) {
      const code = (e as { code?: unknown }).code
      if (typeof code !== 'string' || !NOT_YET.has(code) || now() + intervalMs > until) throw e
      if (attempt === 1) logger.warn('database not reachable yet; waiting', { code, err: errorMessage(e) })
      await sleep(intervalMs)
    }
  }
}
