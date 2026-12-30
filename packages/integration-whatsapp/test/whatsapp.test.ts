import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it } from 'vitest'
import { createWhatsAppIntegration, markdownToWhatsApp, sendAs, splitMessage, verifyTokenFor } from '../src/index.ts'
import { ACCOUNT_ID, ANA_ID, ANA_PHONE, APP_SECRET, BASE, fakeGraph, notification, NUMBER_ID, text, TOKEN } from './fake-graph.ts'

async function setup(o: { token?: string; account?: boolean } = {}) {
  const graph = fakeGraph()
  const waits: number[] = []
  const wa = createWhatsAppIntegration({
    secrets: {
      accessToken: o.token ?? TOKEN,
      appSecret: APP_SECRET,
      phoneNumberId: NUMBER_ID,
      ...(o.account === false ? {} : { businessAccountId: ACCOUNT_ID }),
    },
    baseUrl: BASE,
    fetch: graph.fetch,
    sleep: async (ms) => void waits.push(ms),
  })
  const client = new Client({ name: 'test', version: '0' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([wa.createMcpServer().connect(a), client.connect(b)])
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as any
    let out: any = r.content[0].text
    try {
      out = JSON.parse(out)
    } catch {}
    return { out, isError: r.isError === true }
  }
  const receive = async (...messages: object[]) => (await wa.handleWebhook(notification({ messages }))).events
  return { graph, waits, wa, call, receive }
}

describe('the webhook', () => {
  it('answers Meta’s check only with the right word', async () => {
    const { wa } = await setup()
    const check = (token: string, mode = 'subscribe') =>
      wa.handleWebhook({
        method: 'GET',
        headers: {},
        body: '',
        query: { 'hub.mode': mode, 'hub.verify_token': token, 'hub.challenge': '12345' },
      })
    expect(await check(verifyTokenFor(APP_SECRET, NUMBER_ID))).toMatchObject({ status: 200, body: '12345', events: [] })
    expect((await check('wrong')).status).toBe(403)
    expect((await check(verifyTokenFor(APP_SECRET, 'other'))).status).toBe(403)
    expect((await check(verifyTokenFor(APP_SECRET, NUMBER_ID), 'other')).status).toBe(403)
  })

  it('refuses a wrong or missing signature, a changed body and what isn’t a notification', async () => {
    const { wa } = await setup()
    const good = notification({ messages: [text('hi')] })
    expect((await wa.handleWebhook(good)).events).toHaveLength(1)
    for (const bad of [
      notification({ messages: [text('hi')] }, { secret: 'other' }),
      { ...good, headers: {} },
      { ...good, body: good.body.replace('hi', 'ho') },
    ])
      expect(await wa.handleWebhook(bad)).toMatchObject({ status: 401, events: [] })
    expect((await wa.handleWebhook({ ...good, method: 'PUT' })).status).toBe(405)
  })

  it('turns a message into an event, with who wrote it', async () => {
    const { wa, receive } = await setup()
    const [e] = await receive(text('lunch anyone?'))
    expect(e).toMatchObject({
      source: 'integration:whatsapp',
      type: 'message.direct',
      dedupeKey: `whatsapp:${NUMBER_ID}:wamid.IN1`,
      actor: { system: 'whatsapp', id: ANA_ID },
      text: `WhatsApp DM (message wamid.IN1) Ana Lima (whatsapp ${ANA_PHONE}): lunch anyone?`,
      payload: { chat_id: ANA_PHONE, message_id: 'wamid.IN1', text: 'lunch anyone?', dm: true, is_reply: false },
    })
    expect(e!.subject!.id).toMatch(new RegExp(`^${ANA_PHONE}/[0-9a-f]{16}$`))
    expect(await wa.resolveUser!(ANA_ID)).toMatchObject({ name: 'Ana Lima', aliases: [ANA_PHONE], stranger: true })
    expect(await wa.resolveUser!('RS.404')).toBeNull()
  })

  it('takes several messages at once, and leaves out other numbers, groups, deliveries and removed reactions', async () => {
    const { wa, receive } = await setup()
    expect(await receive(text('one'), text('two', { id: 'wamid.IN2' }))).toHaveLength(2)
    expect((await wa.handleWebhook(notification({ messages: [text('hi')] }, { numberId: '999' }))).events).toEqual([])
    expect(await receive(text('hi', { group_id: 'g1' }))).toEqual([])
    expect(await receive({ ...text(''), type: 'reaction', reaction: { message_id: 'wamid.IN1' } })).toEqual([])
    expect(await receive({ ...text(''), type: 'system' })).toEqual([])
    const statuses = [{ id: 'wamid.OUT1', status: 'delivered', recipient_id: ANA_PHONE }]
    expect((await wa.handleWebhook(notification({ statuses }))).events).toEqual([])
  })

  it('knows someone who hides their number by their id, and writes back to it', async () => {
    const { graph, call, wa } = await setup()
    const hidden = { ...text('hi'), from: undefined }
    const { events } = await wa.handleWebhook(
      notification({ messages: [hidden], contacts: [{ profile: { name: 'Ana', username: 'ana.l' }, user_id: ANA_ID }] }),
    )
    expect(events[0]!.payload).toMatchObject({ chat_id: ANA_ID, username: 'ana.l' })
    await call('send_message', { chat_id: ANA_ID, text: 'hello' })
    expect(graph.calls.at(-1)!.body).toMatchObject({ recipient: ANA_ID })
    expect(graph.calls.at(-1)!.body).not.toHaveProperty('to')
  })

  it('keeps a reply in its conversation, quoting what it answers', async () => {
    const { call, receive } = await setup()
    const [first] = await receive(text('where do we eat?'))
    const { out } = await call('reply', { chat_id: ANA_PHONE, message_id: 'wamid.IN1', text: 'The **noodle bar**?' })
    expect(out.subject).toBe(`whatsapp:${first!.subject!.id}`)
    const [answer] = await receive(text('no', { id: 'wamid.IN2', context: { id: out.message_id } }))
    expect(answer!.subject).toEqual(first!.subject)
    expect(answer!.text).toContain(`reply to message ${out.message_id} by you: "The *noodle bar*?"`)
    const [reaction] = await receive({ ...text(''), type: 'reaction', reaction: { message_id: out.message_id, emoji: '👍' } })
    expect(reaction).toMatchObject({
      type: 'reaction.added',
      subject: first!.subject,
      payload: { reaction: '👍', item_is_own: true },
    })
  })

  it('reads files, voice notes, buttons, places and what WhatsApp doesn’t pass on', async () => {
    const { receive } = await setup()
    const say = async (type: string, content: unknown) => (await receive({ ...text(''), type, [type]: content }))[0]
    const doc = await say('document', { id: '55', filename: 'menu.pdf', mime_type: 'application/pdf', caption: 'this one' })
    expect(doc!.text).toContain('this one [document: menu.pdf, whatsapp file 55]')
    const voice = await say('audio', { id: '56', mime_type: 'audio/ogg; codecs=opus', voice: true })
    expect((voice!.payload as any).files[0]).toMatchObject({ kind: 'voice', file_id: '56', mime: 'audio/ogg' })
    expect((await say('interactive', { type: 'button_reply', button_reply: { id: '1', title: 'Yes' } }))!.text).toMatch(/: Yes$/)
    expect((await say('location', { latitude: 1.5, longitude: 2, name: 'Noodle bar' }))!.text).toContain(
      '[location Noodle bar: 1.5, 2]',
    )
    expect((await say('unsupported', { type: 'poll_creation' }))!.text).toContain('poll_creation')
  })

  it('tells the employee when a message it sent wasn’t delivered', async () => {
    const { wa, call } = await setup()
    const { out } = await call('send_message', { chat_id: ANA_PHONE, text: 'lunch is ready' })
    const statuses = [
      {
        id: out.message_id,
        status: 'failed',
        recipient_id: ANA_PHONE,
        errors: [{ code: 131047, title: 'Re-engagement message' }],
      },
    ]
    const { events } = await wa.handleWebhook(notification({ statuses, contacts: undefined }))
    expect(events).toHaveLength(1)
    expect(`whatsapp:${events[0]!.subject!.id}`).toBe(out.subject)
    expect(events[0]).toMatchObject({ type: 'message.failed', text: expect.stringMatching(/lunch is ready.*131047.*template/) })
    expect(events[0]!.actor).toBeUndefined()
  })
})

describe('the tools', () => {
  it('sends to a number however it is written, and refuses what isn’t one', async () => {
    const { graph, call } = await setup()
    await call('send_message', { chat_id: '+381 60 000-0001', text: 'hi' })
    expect(graph.calls[0]).toMatchObject({ token: TOKEN, body: { to: `+${ANA_PHONE}`, type: 'text', text: { body: 'hi' } } })
    const bad = await call('send_message', { chat_id: 'Ana Lima', text: 'hi' })
    expect(bad).toMatchObject({ isError: true, out: { error: 'validation' } })
    expect(graph.calls).toHaveLength(1)
  })

  it('splits a long text into one conversation', async () => {
    const { graph, call } = await setup()
    const { out } = await call('send_message', { chat_id: ANA_PHONE, text: `${'word '.repeat(700)}\n${'more '.repeat(700)}` })
    expect(out.message_ids).toHaveLength(2)
    expect(graph.calls.every((c) => c.body.text.body.length <= 4096)).toBe(true)
  })

  it('waits out a rate limit, but never sends twice after a server error', async () => {
    const { graph, call, waits } = await setup()
    graph.queue.push({ status: 400, body: { error: { code: 130429, message: 'Rate limit hit' } } })
    expect((await call('send_message', { chat_id: ANA_PHONE, text: 'hi' })).isError).toBe(false)
    expect(waits).toHaveLength(1)
    graph.queue.push({ status: 500, body: {} })
    const before = graph.calls.length
    expect(await call('send_message', { chat_id: ANA_PHONE, text: 'hi' })).toMatchObject({
      isError: true,
      out: { retryable: true },
    })
    expect(graph.calls.length).toBe(before + 1)
  })

  it('says what to do about an error, without the token', async () => {
    const { graph, call } = await setup()
    graph.queue.push({ status: 400, body: { error: { code: 131047, message: `Re-engagement message ${TOKEN}` } } })
    const r = await call('send_message', { chat_id: ANA_PHONE, text: 'hi' })
    expect(r).toMatchObject({ isError: true, out: { error: 'whatsapp_131047', hint: expect.stringContaining('template') } })
    expect(JSON.stringify(r)).not.toContain(TOKEN)
  })

  it('reacts with an emoji, not a name', async () => {
    const { graph, call } = await setup()
    await call('react', { chat_id: ANA_PHONE, message_id: 'wamid.IN1' })
    expect(graph.calls[0]!.body).toMatchObject({ type: 'reaction', reaction: { message_id: 'wamid.IN1', emoji: '👀' } })
    expect((await call('react', { chat_id: ANA_PHONE, message_id: 'wamid.IN1', emoji: 'thumbsup' })).isError).toBe(true)
  })

  it('lists approved templates and fills one in, by position or by name', async () => {
    const { graph, call } = await setup()
    expect((await call('list_templates')).out.templates).toEqual([
      expect.objectContaining({ name: 'lunch_reminder', parameters: ['1', '2'], text: 'Hi {{1}}, lunch is at {{2}}.' }),
    ])
    const sendT = async (parameters: Record<string, string>) => {
      await call('send_template', { chat_id: ANA_PHONE, name: 'lunch_reminder', language: 'en', parameters })
      return graph.calls.at(-1)!.body.template.components[0].parameters
    }
    expect(await sendT({ 2: 'noon', 1: 'Ana' })).toEqual([
      { type: 'text', text: 'Ana' },
      { type: 'text', text: 'noon' },
    ])
    expect(await sendT({ first_name: 'Ana' })).toEqual([{ type: 'text', parameter_name: 'first_name', text: 'Ana' }])
    const without = await setup({ account: false })
    expect((await without.call('list_templates')).out.message).toMatch(/Business Account ID/)
  })

  it('downloads a file with the token, only from Meta, within the limit', async () => {
    const { graph, wa } = await setup()
    graph.files['55'] = new Uint8Array([1, 2, 3])
    expect(await wa.downloadFile('55', { name: 'menu.pdf' })).toMatchObject({ name: 'menu.pdf', size: 3 })
    await expect(wa.downloadFile('55', { maxBytes: 2 })).rejects.toThrow(/limit/)
    await expect(wa.downloadFile('../me')).rejects.toThrow(/file_id/)
    graph.queue.push({ status: 200, body: { url: 'https://files.test/steal', file_size: '3' } })
    await expect(wa.downloadFile('55')).rejects.toThrow(/unexpected host/)
    expect(graph.calls.some((c) => c.path.includes('steal'))).toBe(false)
  })

  it('sends files the way WhatsApp takes them', async () => {
    const { graph, wa } = await setup()
    const bytes = new Uint8Array([1])
    const sent = await wa.uploadFile({ bytes, filename: 'q3.csv', mime: 'text/csv', chat_id: ANA_PHONE, caption: 'Q3' })
    expect(sent.sent_as).toBe('document')
    expect(graph.calls[0]).toMatchObject({ path: `${NUMBER_ID}/media`, file: { name: 'q3.csv', type: 'text/plain' } })
    expect(graph.calls[1]!.body).toMatchObject({ type: 'document', document: { id: '700', filename: 'q3.csv', caption: 'Q3' } })
    await expect(wa.uploadFile({ bytes, filename: 'a.zip', mime: 'application/zip', chat_id: ANA_PHONE })).rejects.toThrow(
      /doesn’t take/,
    )
    expect(sendAs('image/png')).toMatchObject({ type: 'image' })
    expect(sendAs(undefined)).toBeNull()
  })
})

describe('text', () => {
  it('turns Markdown into WhatsApp’s marks', () => {
    expect(markdownToWhatsApp('# Plan\n\n**Bold** and *soft*, ~~gone~~, `a**b**`')).toBe(
      '*Plan*\n\n*Bold* and _soft_, ~gone~, `a**b**`',
    )
    expect(markdownToWhatsApp('* one\n* two')).toBe('- one\n- two')
    expect(markdownToWhatsApp('[the menu](https://example.com/a_b_c) or https://example.com/x_y_z')).toBe(
      'the menu (https://example.com/a_b_c) or https://example.com/x_y_z',
    )
    expect(markdownToWhatsApp('snake_case_name and 2 * 3 * 4')).toBe('snake_case_name and 2 * 3 * 4')
    expect(markdownToWhatsApp('```ts\nconst a = **1**\n```')).toBe('```const a = **1**```')
  })

  it('splits without losing anything, closing and opening code', () => {
    const lines = Array.from({ length: 50 }, (_, i) => `line ${i}`)
    const pieces = splitMessage(lines.join('\n'), 100)
    expect(pieces.join('\n').split('\n')).toEqual(lines)
    expect(pieces.every((p) => p.length <= 100)).toBe(true)
    const code = splitMessage(`\`\`\`\n${lines.join('\n')}\n\`\`\``, 100)
    expect(code.every((p) => p.length <= 100 && p.split('```').length === 3)).toBe(true)
    expect(splitMessage('x'.repeat(250), 100).join('')).toBe('x'.repeat(250))
  })
})
