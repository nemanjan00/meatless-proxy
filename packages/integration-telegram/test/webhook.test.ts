import { describe, expect, it } from 'vitest'
import {
  ConversationMap,
  createTelegramIntegration,
  mapTelegramUpdate,
  type TgMessage,
  type TgUpdate,
  verifyTelegramSecret,
} from '../src/index.ts'
import { BASE, BOT_ID, fakeTelegram, TOKEN } from './fake-telegram.ts'

const SECRET = 'webhook_secret-TEST'
const GROUP = { id: -1000000000001, type: 'supergroup', title: 'Ops' }
const ANA = { id: 1001, is_bot: false, first_name: 'Ana', last_name: 'Lima', username: 'ana' }
const BO = { id: 1002, is_bot: false, first_name: 'Bo' }
const BOT = { id: BOT_ID, is_bot: true, first_name: 'Meatless', username: 'meatless_bot' }
const self = { id: BOT_ID, username: 'meatless_bot' }

let updateId = 1
const msg = (m: Partial<TgMessage> & { text?: string }): TgUpdate => ({
  update_id: updateId++,
  message: { message_id: 10, chat: GROUP, from: ANA, date: 1_700_000_000, ...m } as TgMessage,
})
const map = (u: TgUpdate, conversations = new ConversationMap()) => mapTelegramUpdate(u, { self, conversations })

const request = (body: unknown, secret: string | null = SECRET, method = 'POST') => ({
  method,
  headers: { 'content-type': 'application/json', ...(secret !== null ? { 'x-telegram-bot-api-secret-token': secret } : {}) },
  body: typeof body === 'string' ? body : JSON.stringify(body),
  query: {},
})

describe('the webhook secret', () => {
  it('matches only the exact secret', () => {
    expect(verifyTelegramSecret(SECRET, SECRET)).toBe(true)
    expect(verifyTelegramSecret(`${SECRET}x`, SECRET)).toBe(false)
    expect(verifyTelegramSecret('', SECRET)).toBe(false)
    expect(verifyTelegramSecret(undefined, SECRET)).toBe(false)
    expect(verifyTelegramSecret(SECRET, '')).toBe(false)
  })

  it('rejects requests without it, with a wrong one, and other methods; maps the rest', async () => {
    const fake = fakeTelegram()
    const tg = createTelegramIntegration({
      secrets: { botToken: TOKEN, webhookSecret: SECRET },
      baseUrl: BASE,
      fetch: fake.fetch,
    })
    const update = msg({ chat: { id: ANA.id, type: 'private', first_name: 'Ana' }, text: 'hello' })
    expect((await tg.handleWebhook(request(update, null))).status).toBe(401)
    const wrong = await tg.handleWebhook(request(update, 'nope'))
    expect(wrong.status).toBe(401)
    expect(wrong.events).toEqual([])
    expect((await tg.handleWebhook(request(update, SECRET, 'GET'))).status).toBe(405)
    expect((await tg.handleWebhook(request('not json'))).status).toBe(400)
    expect((await tg.handleWebhook(request({ hello: 1 }))).status).toBe(400)
    const r = await tg.handleWebhook(request(update))
    expect(r.status).toBe(200)
    expect(r.events).toHaveLength(1)
    expect(r.events[0]).toMatchObject({
      source: 'integration:telegram',
      type: 'message.direct',
      dedupeKey: `telegram:${BOT_ID}:${update.update_id}`,
      actor: { system: 'telegram', id: '1001' },
      subject: { system: 'telegram', id: '1001/10' },
      payload: { chat_id: 1001, message_id: 10, dm: true, text: 'hello' },
    })
    expect(r.events[0]!.text).toBe('Telegram DM (message 10) Ana Lima (@ana, telegram 1001): hello')
  })

  it('still maps updates when getMe fails, by the bot id in the token', async () => {
    const fake = fakeTelegram()
    fake.inject('getMe', { status: 500, body: { ok: false } })
    const tg = createTelegramIntegration({
      secrets: { botToken: TOKEN, webhookSecret: SECRET },
      baseUrl: BASE,
      fetch: fake.fetch,
    })
    const reply = msg({ text: 'yes', reply_to_message: { message_id: 5, chat: GROUP, from: BOT, text: 'deploy?' } })
    const r = await tg.handleWebhook(request(reply))
    expect(r.events[0]!.type).toBe('message.mentioned')
  })
})

describe('updates to events', () => {
  it('a group message that mentions the bot is message.mentioned, others are posted or replied', () => {
    const mention = map(msg({ text: 'hey @Meatless_Bot can you check?', entities: [{ type: 'mention', offset: 4, length: 13 }] }))
    expect(mention).toMatchObject({ type: 'message.mentioned', payload: { mentions_app: true, chat_title: 'Ops' } })
    expect(mention!.text).toBe(
      'Telegram group "Ops" (message 10) Ana Lima (@ana, telegram 1001): hey @Meatless_Bot can you check?',
    )
    expect(map(msg({ text: '/status@meatless_bot', entities: [{ type: 'bot_command', offset: 0, length: 20 }] }))!.type).toBe(
      'message.mentioned',
    )
    expect(map(msg({ text: 'hi you', entities: [{ type: 'text_mention', offset: 3, length: 3, user: BOT }] }))!.type).toBe(
      'message.mentioned',
    )
    const plain = map(msg({ text: 'lunch anyone?' }))
    expect(plain).toMatchObject({ type: 'message.posted', payload: { plainConversation: true, mentions_app: false } })
    const replied = map(
      msg({ message_id: 11, text: 'me', reply_to_message: { message_id: 10, chat: GROUP, from: BO, text: 'lunch?' } }),
    )
    expect(replied).toMatchObject({ type: 'message.replied', subject: { id: `${GROUP.id}/10` } })
    expect(replied!.text).toContain('reply to message 10 by Bo (telegram 1002): "lunch?"')
    expect(map(msg({ text: '@bo can you look?' }))!.payload).toMatchObject({ addressedToOthers: true })
  })

  it('a reply to the bot is said to it, and the quote says "you"', () => {
    const e = map(
      msg({ message_id: 12, text: 'thanks', reply_to_message: { message_id: 11, chat: GROUP, from: BOT, text: 'Done.' } }),
    )
    expect(e!.type).toBe('message.mentioned')
    expect(e!.text).toContain('reply to message 11 by you: "Done."')
    expect(e!.payload).toMatchObject({ reply_to: { message_id: 11, is_own: true } })
  })

  it('a reply chain stays one conversation: the subject is its first message', () => {
    const conversations = new ConversationMap()
    const root = map(msg({ message_id: 20, text: 'deploy?' }), conversations)
    expect(root!.subject).toEqual({ system: 'telegram', id: `${GROUP.id}/20` })
    const second = map(
      msg({ message_id: 21, from: BO, text: 'which?', reply_to_message: { message_id: 20, chat: GROUP, from: ANA } }),
      conversations,
    )
    expect(second!.subject!.id).toBe(`${GROUP.id}/20`)
    const third = map(
      msg({ message_id: 22, text: 'prod', reply_to_message: { message_id: 21, chat: GROUP, from: BO } }),
      conversations,
    )
    expect(third!.subject!.id).toBe(`${GROUP.id}/20`)
    // Unknown to the map (e.g. after a restart): the message it replies to.
    expect(
      map(msg({ message_id: 31, text: 'x', reply_to_message: { message_id: 30, chat: GROUP, from: BO } }))!.subject!.id,
    ).toBe(`${GROUP.id}/30`)
  })

  it('a forum topic is one conversation, named when Telegram says its name', () => {
    const forum = { ...GROUP, is_forum: true }
    const e = map(
      msg({
        message_id: 40,
        chat: forum,
        message_thread_id: 7,
        is_topic_message: true,
        text: 'release notes?',
        reply_to_message: { message_id: 7, chat: forum, forum_topic_created: { name: 'Releases' } },
      }),
    )
    expect(e).toMatchObject({
      type: 'message.posted',
      subject: { id: `${GROUP.id}/t7` },
      payload: { message_thread_id: 7, is_reply: false },
    })
    expect(e!.text).toContain('group "Ops", topic "Releases" (message 40)')
  })

  it('files are listed with their ids so get_file can fetch them; stickers are words', () => {
    const e = map(
      msg({
        caption: 'the report',
        document: {
          file_id: 'BQAC-doc',
          file_unique_id: 'AgAD1',
          file_name: 'q3.pdf',
          mime_type: 'application/pdf',
          file_size: 1234,
        },
      }),
    )
    expect(e!.text).toContain('the report [document: q3.pdf, telegram file BQAC-doc]')
    expect(e!.payload).toMatchObject({
      files: [{ kind: 'document', file_id: 'BQAC-doc', name: 'q3.pdf', mime: 'application/pdf' }],
    })
    const photo = map(
      msg({
        photo: [
          { file_id: 'small', file_size: 10 },
          { file_id: 'large', file_size: 9000 },
        ],
      }),
    )
    expect(photo!.text).toContain('[photo: photo-10.jpg, telegram file large]')
    expect(map(msg({ sticker: { file_id: 'S1', emoji: '👍' } }))!.payload).toMatchObject({ text: '[sticker 👍]' })
  })

  it('ignores the bot’s own messages, service messages, and removed reactions', () => {
    expect(map(msg({ from: BOT, text: 'my own' }))).toBeNull()
    expect(map(msg({ new_chat_members: [BO] } as unknown as Partial<TgMessage>))).toBeNull()
    const removed: TgUpdate = {
      update_id: updateId++,
      message_reaction: {
        chat: GROUP,
        message_id: 10,
        user: ANA,
        old_reaction: [{ type: 'emoji', emoji: '👍' }],
        new_reaction: [],
      },
    }
    expect(map(removed)).toBeNull()
    const own: TgUpdate = {
      update_id: updateId++,
      message_reaction: {
        chat: GROUP,
        message_id: 10,
        user: BOT,
        old_reaction: [],
        new_reaction: [{ type: 'emoji', emoji: '👀' }],
      },
    }
    expect(map(own)).toBeNull()
    expect(map({ update_id: updateId++ } as TgUpdate)).toBeNull()
  })

  it('a reaction added is reaction.added, on the message’s conversation, saying when it is on the bot’s message', () => {
    const conversations = new ConversationMap()
    conversations.remember(GROUP.id, 50, '48', true)
    const e = map(
      {
        update_id: updateId++,
        message_reaction: {
          chat: GROUP,
          message_id: 50,
          user: ANA,
          old_reaction: [],
          new_reaction: [{ type: 'emoji', emoji: '🎉' }],
        },
      },
      conversations,
    )
    expect(e).toMatchObject({
      type: 'reaction.added',
      subject: { id: `${GROUP.id}/48` },
      actor: { id: '1001' },
      payload: { reaction: '🎉', message_id: 50, item_is_own: true },
    })
    expect(e!.text).toContain('reacted 🎉 to message 50 (yours)')
  })

  it('edits are message.edited; channel posts have no actor', () => {
    const edited = mapTelegramUpdate(
      { update_id: updateId++, edited_message: { message_id: 10, chat: GROUP, from: ANA, text: 'fixed typo' } },
      { self, conversations: new ConversationMap() },
    )
    expect(edited).toMatchObject({ type: 'message.edited', payload: { text: 'fixed typo' } })
    const post = mapTelegramUpdate(
      {
        update_id: updateId++,
        channel_post: {
          message_id: 3,
          chat: { id: -1000000000002, type: 'channel', title: 'News' },
          sender_chat: { id: -1000000000002, type: 'channel', title: 'News' },
          text: 'v2 is out',
        },
      },
      { self, conversations: new ConversationMap() },
    )
    expect(post).toMatchObject({ type: 'message.posted' })
    expect(post!.actor).toBeUndefined()
    expect(post!.text).toBe('Telegram channel "News" (message 3) "News": v2 is out')
  })

  it('clips long texts in the event text, keeping the whole text in the payload', () => {
    const long = 'z'.repeat(5000)
    const e = map(msg({ chat: { id: ANA.id, type: 'private' }, text: long }))
    expect(e!.text.length).toBeLessThan(4200)
    expect(e!.text).toContain('1000 more characters')
    expect((e!.payload as { text: string }).text).toBe(long)
  })

  it('names forwarded messages', () => {
    const e = map(msg({ text: 'fyi', forward_origin: { type: 'user', sender_user: BO } }))
    expect(e!.text).toContain('[forwarded from Bo (telegram 1002)]')
  })
})

describe('identity', () => {
  it('names people from updates without an API call, and looks up others with getChat', async () => {
    const fake = fakeTelegram()
    const tg = createTelegramIntegration({
      secrets: { botToken: TOKEN, webhookSecret: SECRET },
      baseUrl: BASE,
      fetch: fake.fetch,
    })
    await tg.handleWebhook(request(msg({ text: 'hi' })))
    fake.reset()
    expect(await tg.resolveUser!('1001')).toEqual({
      handle: { system: 'telegram', id: '1001' },
      name: 'Ana Lima',
      displayName: '@ana',
      aliases: ['ana'],
    })
    expect(fake.calls).toEqual([])
    fake.chats['2002'] = { id: 2002, type: 'private', first_name: 'Cy', username: 'cy' }
    expect(await tg.resolveUser!('2002')).toMatchObject({ name: 'Cy', aliases: ['cy'] })
    expect(await tg.resolveUser!('3003')).toBeNull()
    expect(await tg.resolveUser!('not-a-number')).toBeNull()
  })

  it('bots are bots', async () => {
    const fake = fakeTelegram()
    const tg = createTelegramIntegration({
      secrets: { botToken: TOKEN, webhookSecret: SECRET },
      baseUrl: BASE,
      fetch: fake.fetch,
    })
    await tg.handleWebhook(request(msg({ from: { id: 777, is_bot: true, first_name: 'Other bot' }, text: 'beep' })))
    expect(await tg.resolveUser!('777')).toMatchObject({ bot: true })
  })
})
