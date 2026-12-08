import type * as Api from '@mp/api'
import { NotFoundError } from '@mp/core'
import { Hono, type MiddlewareHandler } from 'hono'
import { principalOf } from '../auth/guard.ts'
import { type FeatureName, isFeatureName } from '../features.ts'
import { deepHealthReport } from '../health.ts'
import type { Services } from '../services.ts'
import { BadRequestError, jsonBody } from './util.ts'
import { actorOf } from './views.ts'

/**
 * Settings → Features (src/features.ts) and the deep health check (src/health.ts):
 *
 * - `GET /api/features`: every flag with its state, for everyone signed in (the web UI hides what is off).
 * - `PUT /api/features/:name` body `{ enabled: boolean | null }`: admins; null goes back to the default.
 * - `GET /api/health/deep`: public, like /readyz: the invariants and the error rate, 503 when not ok. It says
 *   how many errors, never which (no messages, ids or names), so it is safe to leave open for a deploy guard.
 */
export function featureRoutes(s: Services, deps: { version: string; migrationsReady: () => Promise<boolean> }): Hono {
  const app = new Hono()

  app.get('/api/features', async (c) => c.json((await s.features.list()) satisfies Api.FeatureView[]))

  app.put('/api/features/:name', async (c) => {
    const name = c.req.param('name')
    if (!isFeatureName(name)) throw new NotFoundError('feature', name)
    const body = await jsonBody<{ enabled?: unknown }>(c)
    if (body.enabled !== null && typeof body.enabled !== 'boolean')
      throw new BadRequestError('enabled must be true, false or null')
    const view = await s.features.set(name, body.enabled, actorOf(principalOf(c).contactId))
    s.logger.info('feature flag changed', { feature: name, enabled: body.enabled, by: principalOf(c).contactId })
    return c.json(view satisfies Api.FeatureView)
  })

  app.get('/api/health/deep', async (c) => {
    const cfg = s.config
    const [database, queue, migrations] = await Promise.all([
      s.store.records
        .count('setting')
        .then(() => true)
        .catch(() => false),
      s.queue
        .counts('runs')
        .then(() => true)
        .catch(() => false),
      deps.migrationsReady().catch(() => false),
    ])
    const report = deepHealthReport({
      version: deps.version,
      revision: cfg.GIT_SHA,
      checks: { database, queue, migrations },
      monitor: s.health,
      windowMinutes: cfg.HEALTH_WINDOW_MINUTES,
      maxErrors: cfg.HEALTH_MAX_ERRORS,
      maxRunFailureRate: cfg.HEALTH_MAX_RUN_FAILURE_RATE,
      minRuns: cfg.HEALTH_MIN_RUNS,
    })
    c.header('cache-control', 'no-store')
    return c.json(report satisfies Api.DeepHealth, report.ok ? 200 : 503)
  })

  return app
}

/** Refuses a route while its feature is off: 403 with "… is turned off (Settings → Features)". */
export const requireFeature =
  (s: Services, name: FeatureName): MiddlewareHandler =>
  async (_c, next) => {
    await s.features.require(name)
    await next()
  }
