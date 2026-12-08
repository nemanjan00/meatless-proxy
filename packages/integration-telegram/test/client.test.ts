import { isMpError } from '@mp/core'
import { describe, expect, it } from 'vitest'
import { botIdOf, createTelegramClient, telegramErrorCode, telegramErrorDescription } from '../src/index.ts'
import { BASE, fakeTelegram, TOKEN } from './fake-telegram.ts'

const setup = (attempts = 3) => {
  const fake = fakeTelegram()
  const waits: number[] = []
  const client = createTelegramClient({
    token: TOKEN,
    baseUrl: BASE,
    fetch: fake.fetch,
    retry: { attempts, baseDelayMs: 1 },
    sleep: async (ms) => {
      waits.push(ms)
    },
  })
  return { fake, client, waits }
}

describe('telegram client', () => {
  it('posts JSON to /bot<token>/<method> and returns the result', async () => {
    const { fake, client } = setup()
    const me = await client.call('getMe')
    expect(me.username).toBe('meatless_bot')
    expect(fake.calls[0]).toMatchObject({ method: 'getMe', token: TOKEN })
    expect(client.botId).toBe(123456)
  })

  it('reads the bot id from a token, and nothing from something else', () => {
    expect(botIdOf('123456:TEST')).toBe(123456)
    expect(botIdOf('nope')).toBeUndefined()
    expect(botIdOf('')).toBeUndefined()
  })

  it('throws Telegram’s description and code on ok: false, without retrying', async () => {
    const { fake, client } = setup()
    const err = await client.call('sendMessage', { chat_id: 404, text: 'hi' }, { write: true }).catch((e) => e)
    expect(isMpError(err, 'integration_request')).toBe(true)
    expect(telegramErrorCode(err)).toBe(400)
    expect(telegramErrorDescription(err)).toBe('Bad Request: chat not found')
    expect(fake.calls).toHaveLength(1)
  })

  it('waits out flood control (429 retry_after) and retries, for writes too', async () => {
    const { fake, client, waits } = setup()
    fake.inject('sendMessage', {
      status: 429,
      body: { ok: false, error_code: 429, description: 'Too Many Requests: retry after 2', parameters: { retry_after: 2 } },
    })
    const m = await client.call('sendMessage', { chat_id: 1, text: 'hi' }, { write: true })
    expect(m.message_id).toBeGreaterThan(0)
    expect(waits).toEqual([2000])
    expect(fake.calls.filter((c) => c.method === 'sendMessage')).toHaveLength(2)
  })

  it('gives up on a retry_after longer than the longest wait', async () => {
    const { fake, client } = setup()
    fake.inject('getMe', {
      status: 429,
      body: { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 600 } },
    })
    const err = await client.call('getMe').catch((e) => e)
    expect(isMpError(err, 'unavailable')).toBe(true)
  })

  it('retries 5xx and network errors on reads, but never on writes', async () => {
    const { fake, client } = setup()
    fake.inject('getMe', { status: 502, body: { ok: false } })
    fake.inject('getMe', { throws: new TypeError('fetch failed') })
    expect((await client.call('getMe')).id).toBe(123456)
    expect(fake.calls).toHaveLength(3)

    fake.reset()
    fake.inject('sendMessage', { status: 502, body: { ok: false } })
    const err = await client.call('sendMessage', { chat_id: 1, text: 'hi' }, { write: true }).catch((e) => e)
    expect(isMpError(err, 'unavailable')).toBe(true)
    expect(fake.calls).toHaveLength(1)
  })

  it('never puts the token in an error message', async () => {
    const { fake, client } = setup(1)
    fake.inject('getMe', { throws: new TypeError(`fetch failed for ${BASE}/bot${TOKEN}/getMe`) })
    const err = await client.call('getMe').catch((e) => e)
    expect(err.message).not.toContain(TOKEN)
    expect(err.message).toContain('[redacted]')
    fake.inject('getMe', { status: 400, body: { ok: false, error_code: 400, description: `bad token ${TOKEN}` } })
    const err2 = await client.call('getMe').catch((e) => e)
    expect(err2.message).not.toContain(TOKEN)
  })

  it('downloads files up to a limit, and refuses odd paths', async () => {
    const { fake, client } = setup()
    fake.files.F1 = { path: 'documents/file_1.txt', bytes: new TextEncoder().encode('hello') }
    expect(new TextDecoder().decode(await client.download('documents/file_1.txt'))).toBe('hello')
    await expect(client.download('documents/file_1.txt', { maxBytes: 3 })).rejects.toMatchObject({ code: 'limit' })
    await expect(client.download('../etc/passwd')).rejects.toMatchObject({ code: 'integration_request' })
    await expect(client.download('documents/missing.txt')).rejects.toMatchObject({ code: 'integration_request' })
  })
})
