import { describe, expect, it } from 'vitest'
import { createTelegramIntegration } from '../src/index.ts'

/**
 * Opt-in: `MP_LIVE_TELEGRAM=1 TELEGRAM_BOT_TOKEN=… npx vitest run packages/integration-telegram/test/live.test.ts`.
 * Two harmless reads (getMe, getWebhookInfo): nothing is sent and the webhook isn't changed.
 */
const live = process.env.MP_LIVE_TELEGRAM === '1' && !!process.env.TELEGRAM_BOT_TOKEN

describe.skipIf(!live)('telegram live smoke test', () => {
  it('reads who the bot is and its webhook', { timeout: 30_000 }, async () => {
    const tg = createTelegramIntegration({
      secrets: { botToken: process.env.TELEGRAM_BOT_TOKEN ?? '', webhookSecret: 'unused' },
      retry: { attempts: 1 },
    })
    const me = await tg.me()
    expect(me.is_bot).toBe(true)
    expect(typeof me.username).toBe('string')
    const info = await tg.client.call<{ url?: string; pending_update_count?: number }>('getWebhookInfo')
    expect(typeof info.pending_update_count).toBe('number')
  })
})
