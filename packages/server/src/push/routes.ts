import type { PushConfig } from '@mp/api'
import { Hono } from 'hono'
import { principalOf } from '../auth/guard.ts'
import { BadRequestError, jsonBody } from '../http/util.ts'
import { type PushService, parseSubscription } from './index.ts'

/**
 * `GET /api/me/push` (the VAPID public key), `POST/DELETE /api/me/push-subscriptions` (this browser on or off)
 * and `POST /api/me/push-subscriptions/test`: always the signed-in person's own devices.
 */
export function pushRoutes(push: PushService): Hono {
  const app = new Hono()
  app.get('/api/me/push', async (c) => {
    const me = principalOf(c).contactId
    const [keys, devices] = await Promise.all([push.keys(), push.ofPerson(me)])
    return c.json({ publicKey: keys.publicKey, devices: devices.length } satisfies PushConfig)
  })
  app.post('/api/me/push-subscriptions', async (c) => {
    await push.subscribe(principalOf(c).contactId, parseSubscription(await jsonBody(c)))
    return c.json({ ok: true as const }, 201)
  })
  app.delete('/api/me/push-subscriptions', async (c) => {
    const { endpoint } = await jsonBody<{ endpoint?: unknown }>(c)
    if (typeof endpoint !== 'string' || !endpoint) throw new BadRequestError('endpoint is required')
    await push.unsubscribe(principalOf(c).contactId, endpoint)
    return c.json({ ok: true as const })
  })
  app.post('/api/me/push-subscriptions/test', async (c) => {
    const { endpoint } = await jsonBody<{ endpoint?: unknown }>(c)
    if (endpoint !== undefined && typeof endpoint !== 'string') throw new BadRequestError('endpoint must be a string')
    return c.json({ sent: await push.test(principalOf(c).contactId, endpoint) })
  })
  return app
}
