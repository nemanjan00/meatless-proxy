import { launchStart } from '@mp/containers'
import { errorMessage } from '@mp/core'
import { LABEL_SANDBOX } from '@mp/sandbox'
import type { Services } from '../services.ts'
import { sessionEnvOf } from './access.ts'
import { patchSessionEnv } from './terminal.ts'

/** How often the keeper looks, after its first look at start. */
export const KEEPER_INTERVAL_MS = 60_000

/**
 * Keeps apps running (docs/spec.md "Keeping an app running"). At start, and every minute where the
 * workers run:
 * - a kept-alive environment (env.up `keepAlive`, its session not abandoned) that is stopped, e.g. after
 *   a host reboot or a Docker restart, is started again with what it was created with;
 * - a running environment with start commands whose main container started since they were last
 *   launched (`startFor`) gets them launched again: they died with the container.
 * Environments of sessions that moved on, and stopped ones that aren't kept alive, are left alone.
 * Returns what it did.
 */
export async function keepEnvironments(s: Services): Promise<{ started: string[]; launched: string[] }> {
  const rt = s.containers
  const out = { started: [] as string[], launched: [] as string[] }
  if (!rt) return out
  for (const listed of await rt.listEnvs()) {
    if (listed.labels[LABEL_SANDBOX]) continue
    const sid = listed.labels['mp.session']
    if (!sid) continue
    try {
      const session = await s.sessions.get(sid)
      const meta = sessionEnvOf(session)
      if (!session || meta?.id !== listed.id) continue
      const start = Array.isArray(meta.start) ? meta.start.filter((c): c is string => typeof c === 'string') : []
      const keep = meta.keepAlive === true && session.data.status !== 'abandoned'
      if (!keep && !start.length) continue
      let info = (await rt.getEnv(listed.id)) ?? listed
      if (info.status !== 'running') {
        if (!keep || !rt.startEnv) continue
        info = await rt.startEnv(info.id)
        out.started.push(info.id)
        s.logger.info('kept-alive environment started again', { envId: info.id, sessionId: sid })
        s.bus.publish('env.changed', { sessionId: sid, envId: info.id, op: 'up' })
      }
      const bootedAt = info.startedAt ?? info.createdAt
      if (!start.length || meta.startFor === bootedAt) continue
      const r = await launchStart(rt, info.id, start)
      if (r.exitCode !== 0) {
        s.logger.warn('start commands could not be launched again', { envId: info.id, stderr: r.stderr.slice(-300) })
        continue
      }
      await patchSessionEnv(s, sid, info.id, (env) => ({ ...env, startFor: bootedAt }))
      out.launched.push(info.id)
      s.logger.info('start commands launched again', { envId: info.id, sessionId: sid, commands: start.length })
    } catch (err) {
      s.logger.warn('could not keep an environment running', { envId: listed.id, err: errorMessage(err) })
    }
  }
  return out
}

/** Runs `keepEnvironments` at start and every `KEEPER_INTERVAL_MS`. Rounds never overlap. */
export class EnvironmentKeeper {
  private timer: ReturnType<typeof setInterval> | null = null
  private running: Promise<unknown> | null = null

  constructor(
    private s: Services,
    private intervalMs = KEEPER_INTERVAL_MS,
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
    this.running ??= keepEnvironments(this.s)
      .catch((err) => this.s.logger.warn('environment keeper failed', { err: errorMessage(err) }))
      .finally(() => {
        this.running = null
      })
    return this.running
  }
}
