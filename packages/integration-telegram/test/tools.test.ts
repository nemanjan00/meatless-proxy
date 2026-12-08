import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, describe, expect, it } from 'vitest'
import { createTelegramIntegration, type TelegramIntegration } from '../src/index.ts'
import { BASE, BOT_ID, type FakeTelegram, fakeTelegram, TOKEN } from './fake-telegram.ts'

const GROUP = -1000000000001
let close: (() => Promise<void>) | undefined
afterEach(async () => {
  await close?.()
  close = undefined
})

async function connect(): Promise<{
  fake: FakeTelegram
  tg: TelegramIntegration
  call: (name: string, args: Record<string, unknown>) => Promise<any>
}> {
  const fake = fakeTelegram()
  const tg = createTelegramIntegration({
    secrets: { botToken: TOKEN, webhookSecret: 'webhook_secret-TEST' },
    baseUrl: BASE,
    fetch: fake.fetch,
    retry: { attempts: 1 },
  })
  const server = tg.createMcpServer() as unknown as { connect(t: unknown): Promise<void>; close(): Promise<void> }
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  const client = new Client({ name: 'test', version: '0.0.0' })
  await client.connect(a)
  close = async () => {
    await client.close()
    await server.close()
  }
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
    const text = r.content[0]!.text
    const out = text.startsWith('{') ? JSON.parse(text) : { message: text }
    return r.isError ? { isError: true, ...out } : out
  }
  return { fake, tg, call }
}

describe('telegram tools', () => {
  it('lists the tools', async () => {
    const { tg } = await connect()
    const server = tg.createMcpServer() as unknown as { connect(t: unknown): Promise<void>; close(): Promise<void> }
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(b)
    const client = new Client({ name: 'list', version: '0.0.0' })
    await client.connect(a)
    const names = (await client.listTools()).tools.map((t) => t.name).sort()
    await client.close()
    await server.close()
    expect(names).toEqual([
      'edit_message',
      'get_chat',
      'get_file',
      'react',
      'read_messages',
      'reply',
      'send_message',
      'unreact',
      'upload_file',
    ])
  })

  it('send_message converts Markdown to HTML and says which conversation it started', async () => {
    const { fake, call } = await connect()
    const r = await call('send_message', { chat_id: GROUP, text: '**Done**: see `a_b`' })
    expect(r).toMatchObject({ chat_id: GROUP, message_id: 100, subject: `telegram:${GROUP}/100` })
    expect(fake.calls[0]).toMatchObject({
      method: 'sendMessage',
      body: { chat_id: GROUP, parse_mode: 'HTML', text: '<b>Done</b>: see <code>a_b</code>' },
    })
    await call('send_message', { chat_id: GROUP, text: 'as is *', format: 'plain', disable_link_preview: true })
    expect(fake.calls[1]!.body).toEqual({ chat_id: GROUP, text: 'as is *', link_preview_options: { is_disabled: true } })
  })

  it('reply replies to the message, and stays in the conversation the message is in', async () => {
    const { fake, call } = await connect()
    const first = await call('send_message', { chat_id: GROUP, text: 'question' })
    const r = await call('reply', { chat_id: GROUP, message_id: first.message_id, text: 'follow-up' })
    expect(fake.calls[1]!.body.reply_parameters).toEqual({ message_id: first.message_id, allow_sending_without_reply: true })
    expect(r.subject).toBe(first.subject)
    const topic = await call('reply', { chat_id: GROUP, message_id: 5, message_thread_id: 7, text: 'in the topic' })
    expect(topic).toMatchObject({ message_thread_id: 7, subject: `telegram:${GROUP}/t7` })
  })

  it('a long text goes out as several messages; markup Telegram refuses goes again as plain text', async () => {
    const { fake, call } = await connect()
    const text = Array.from({ length: 200 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n')
    const r = await call('send_message', { chat_id: 42, text, reply_to_message_id: 9 })
    expect(r.message_ids.length).toBeGreaterThan(1)
    const sends = fake.calls.filter((c) => c.method === 'sendMessage')
    expect(sends.every((c) => String(c.body.text).length <= 4096)).toBe(true)
    // Only the first piece is a reply.
    expect(sends[0]!.body.reply_parameters).toBeDefined()
    expect(sends[1]!.body.reply_parameters).toBeUndefined()

    fake.reset()
    fake.inject('sendMessage', {
      status: 400,
      body: { ok: false, error_code: 400, description: "Bad Request: can't parse entities: x" },
    })
    const again = await call('send_message', { chat_id: 42, text: 'odd **markup' })
    expect(again.isError).toBeUndefined()
    expect(fake.calls.map((c) => c.body.parse_mode)).toEqual(['HTML', undefined])
    expect(fake.calls[1]!.body.text).toBe('odd **markup')
  })

  it('failures say what to do', async () => {
    const { call } = await connect()
    const r = await call('send_message', { chat_id: 404, text: 'hi' })
    expect(r).toMatchObject({ isError: true, error: 'telegram_400' })
    expect(r.hint).toMatch(/must message the bot first/)
    const bad = await call('react', { chat_id: GROUP, message_id: 3, emoji: '🦜' })
    expect(bad.hint).toMatch(/only some emoji/)
    const invalid = await call('send_message', { chat_id: 'not a chat', text: 'hi' })
    expect(invalid.isError).toBe(true)
  })

  it('react takes emoji or names; unreact clears it', async () => {
    const { fake, call } = await connect()
    expect(await call('react', { chat_id: GROUP, message_id: 3, emoji: 'eyes' })).toEqual({ ok: true, emoji: '👀' })
    expect(await call('react', { chat_id: GROUP, message_id: 3 })).toEqual({ ok: true, emoji: '👀' })
    expect(await call('unreact', { chat_id: GROUP, message_id: 3 })).toEqual({ ok: true })
    expect(fake.calls.map((c) => c.body.reaction)).toEqual([
      [{ type: 'emoji', emoji: '👀' }],
      [{ type: 'emoji', emoji: '👀' }],
      [],
    ])
  })

  it('edit_message edits, and an unchanged text is not an error', async () => {
    const { fake, call } = await connect()
    expect(await call('edit_message', { chat_id: GROUP, message_id: 3, text: 'new _text_' })).toEqual({
      chat_id: GROUP,
      message_id: 3,
    })
    expect(fake.calls[0]!.body).toMatchObject({ text: 'new <i>text</i>', parse_mode: 'HTML' })
    fake.inject('editMessageText', {
      status: 400,
      body: { ok: false, error_code: 400, description: 'Bad Request: message is not modified' },
    })
    expect(await call('edit_message', { chat_id: GROUP, message_id: 3, text: 'same' })).toMatchObject({ unchanged: true })
  })

  it('get_chat is compact; get_file and read_messages say what they can outside the harness', async () => {
    const { fake, call } = await connect()
    fake.chats[String(GROUP)] = { id: GROUP, type: 'supergroup', title: 'Ops', is_forum: true, photo: { big: 'x' } }
    expect(await call('get_chat', { chat_id: GROUP })).toEqual({ id: GROUP, type: 'supergroup', title: 'Ops', is_forum: true })
    fake.files.F1 = { path: 'photos/file_1.jpg', bytes: new Uint8Array([1, 2, 3]) }
    expect(await call('get_file', { file_id: 'F1' })).toEqual({ file_id: 'F1', file_unique_id: 'UF1', size: 3 })
    expect(await call('read_messages', { chat_id: GROUP })).toMatchObject({ isError: true, error: 'not_supported' })
    expect(await call('upload_file', { chat_id: GROUP, path: '/a.png' })).toMatchObject({ isError: true, error: 'not_supported' })
  })
})

describe('files through the integration', () => {
  it('downloads by file id, at most the limit', async () => {
    const { fake, tg } = await connect()
    fake.files.F1 = { path: 'documents/file_1.pdf', bytes: new Uint8Array(10) }
    const d = await tg.downloadFile('F1', { name: 'q3.pdf' })
    expect(d).toMatchObject({ id: 'F1', uniqueId: 'UF1', name: 'q3.pdf', size: 10 })
    expect((await tg.downloadFile('F1')).name).toBe('file_1.pdf')
    await expect(tg.downloadFile('F1', { maxBytes: 5 })).rejects.toMatchObject({ code: 'limit' })
    await expect(tg.downloadFile('missing')).rejects.toMatchObject({ code: 'integration_request' })
    // The token went only to Telegram.
    expect(fake.calls.every((c) => c.token === TOKEN)).toBe(true)
  })

  it('uploads images as photos and anything else as documents, refusing empty and huge files first', async () => {
    const { fake, tg } = await connect()
    const png = await tg.uploadFile({
      bytes: new Uint8Array(100),
      filename: 'chart.png',
      mime: 'image/png',
      chat_id: GROUP,
      reply_to_message_id: 9,
      caption: 'Q3',
    })
    expect(png).toMatchObject({ chat_id: GROUP, sent_as: 'photo', subject: `telegram:${GROUP}/9` })
    expect(fake.calls[0]).toMatchObject({
      method: 'sendPhoto',
      body: { chat_id: String(GROUP), caption: 'Q3', reply_parameters: { message_id: 9, allow_sending_without_reply: true } },
      files: { photo: { name: 'chart.png', type: 'image/png', size: 100 } },
    })
    const doc = await tg.uploadFile({ bytes: new Uint8Array(5), filename: 'log.txt', mime: 'text/plain', chat_id: BOT_ID })
    expect(doc.sent_as).toBe('document')
    expect(fake.calls[1]!.files).toMatchObject({ document: { name: 'log.txt' } })
    fake.reset()
    await expect(tg.uploadFile({ bytes: new Uint8Array(0), filename: 'empty.txt', chat_id: 1 })).rejects.toMatchObject({
      code: 'validation',
    })
    await expect(
      tg.uploadFile({ bytes: new Uint8Array(51 * 1024 * 1024), filename: 'big.bin', chat_id: 1 }),
    ).rejects.toMatchObject({ code: 'limit' })
    expect(fake.calls).toEqual([])
  })
})
