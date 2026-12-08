import { errorMessage } from '@mp/core'
import type { Services } from '../services.ts'

/** How often the keeper looks, after its first look at start. */
export const APP_KEEPER_INTERVAL_MS = 60_000

/**
 * Keeps apps tidy where the workers run (docs/spec.md "Apps"): at start and every minute, `Apps.keep` puts idle apps to
 * sleep, marks apps whose container died (a host reboot) as sleeping, so nothing starts until someone asks, starts
 * always-on apps, and clears stuck claims and orphaned containers. Rounds never overlap.
 */
export class AppKeeper {
  private timer: ReturnType<typeof setInterval> | null = null
  private running: Promise<unknown> | null = null

  constructor(
    private s: Pick<Services, 'apps' | 'containers' | 'logger'>,
    private intervalMs = APP_KEEPER_INTERVAL_MS,
  ) {}

  start() {
    if (this.timer || !this.s.containers) return
    void this.tick()
    this.timer = setInterval(() => void this.tick(), this.intervalMs)
    this.timer.unref?.()
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** One round. */
  tick(): Promise<unknown> {
    this.running ??= this.s.apps
      .keep()
      .then((r) => {
        if (r.slept.length || r.started.length || r.reconciled.length) this.s.logger.info('apps kept', r)
      })
      .catch((err) => this.s.logger.warn('app keeper failed', { err: errorMessage(err) }))
      .finally(() => {
        this.running = null
      })
    return this.running
  }
}
