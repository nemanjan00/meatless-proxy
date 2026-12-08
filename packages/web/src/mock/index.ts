import type { Access, ApiClient } from '@mp/api'
import type { DataLayer } from '@/lib/api.tsx'
import type { MockDb } from './data.ts'
import { createMockApi } from './api.ts'
import { CON, createMockDb } from './data.ts'
import { createMockLive, type MockLive, startSimulation } from './live.ts'
import { createMockNotifier, type MockNotifier } from './notifications.ts'
import { seedMockTraffic } from './traffic.ts'

export { createMockApi } from './api.ts'
export { CHN, CON, createMockDb, EMP, mockId, PRC, PRO, RUN, SES } from './data.ts'
export { createMockLive, startSimulation } from './live.ts'
export { createMockNotifier, type MockNotifier } from './notifications.ts'

/**
 * The whole mock data layer: fake data, the mock API over it, and a live
 * source. With `traffic`, a month of busy made-up events and subscriptions too. With `simulate`, running sessions stream output and events arrive, and a new inbox
 * item (a mention, reply, DM, paused run or alert) comes in every so often. `notifier` sends one
 * on demand (tests call it; in dev:mock it is `window.mpMock.notifier` too). `access` signs Ana in as a member or
 * viewer instead of an admin (dev:mock reads it from `?as=member` or `?as=viewer`).
 */
export function createMockDataLayer(
  opts: { simulate?: boolean; latencyMs?: number; now?: number; traffic?: boolean; access?: Access } = {},
): DataLayer & { api: ApiClient & { db: MockDb }; live: MockLive; notifier: MockNotifier; stop(): void } {
  const db = createMockDb(opts.now !== undefined ? { now: opts.now } : {})
  // A month of busy traffic (events, triggers, subscriptions) for the Triggers page; off in tests by default.
  if (opts.traffic) seedMockTraffic(db)
  const live = createMockLive(db.now)
  const api = createMockApi(db, {
    latencyMs: opts.latencyMs ?? 0,
    emit: live.emit,
    ...(opts.access ? { me: { id: CON.ana, name: 'Ana Novak', access: opts.access } } : {}),
  })
  const notifier = createMockNotifier(db, live.emit)
  const stopSim = opts.simulate ? startSimulation(db, live) : () => {}
  if (opts.simulate) {
    notifier.start()
    ;(globalThis as { mpMock?: unknown }).mpMock = { notifier }
  }
  const stop = () => {
    stopSim()
    notifier.stop()
  }
  return { api, live, mock: true, notifier, stop }
}
