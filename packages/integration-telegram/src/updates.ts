import { createHash, timingSafeEqual } from 'node:crypto'
import type { Json } from '@mp/core'
import type { IntegrationEvent } from '@mp/mcp'

export const TELEGRAM_SOURCE = 'integration:telegram'
export const TELEGRAM_SYSTEM = 'telegram'
/** Longest message text in an event's `text`; the full text is in the payload. */
export const TELEGRAM_MAX_EVENT_TEXT = 4000
/** Longest text of the message a reply quotes, in the event text. */
export const TELEGRAM_MAX_QUOTE = 500
/** The header Telegram sends the webhook's `secret_token` in. */
export const SECRET_HEADER = 'x-telegram-bot-api-secret-token'
/** What setWebhook's `secret_token` may be: 1-256 characters of `A-Z`, `a-z`, `0-9`, `_` and `-`. */
export const SECRET_TOKEN_RE = /^[A-Za-z0-9_-]{1,256}$/
/** The updates the harness asks for (setWebhook's `allowed_updates`). `message_reaction` must be asked for by name. */
export const ALLOWED_UPDATES = ['message', 'edited_message', 'channel_post', 'edited_channel_post', 'message_reaction']

// ─── Bot API shapes (the fields the harness reads) ─────────────────────────────

export interface TgUser {
  id: number
  is_bot?: boolean
  first_name?: string
  last_name?: string
  username?: string
}

export interface TgChat {
  id: number
  type: 'private' | 'group' | 'supergroup' | 'channel' | string
  title?: string
  username?: string
  first_name?: string
  last_name?: string
  is_forum?: boolean
}

export interface TgEntity {
  type: string
  offset: number
  length: number
  user?: TgUser
  url?: string
}

export interface TgFile {
  file_id: string
  file_unique_id?: string
  file_size?: number
  file_name?: string
  mime_type?: string
  title?: string
}

export interface TgMessage {
  message_id: number
  message_thread_id?: number
  is_topic_message?: boolean
  from?: TgUser
  sender_chat?: TgChat
  chat: TgChat
  date?: number
  edit_date?: number
  text?: string
  caption?: string
  entities?: TgEntity[]
  caption_entities?: TgEntity[]
  reply_to_message?: TgMessage
  quote?: { text?: string }
  forum_topic_created?: { name?: string }
  forward_origin?: { type?: string; sender_user?: TgUser; sender_user_name?: string; chat?: TgChat; sender_chat?: TgChat }
  photo?: TgFile[]
  document?: TgFile
  video?: TgFile
  audio?: TgFile
  voice?: TgFile
  video_note?: TgFile
  animation?: TgFile
  sticker?: TgFile & { emoji?: string }
  via_bot?: TgUser
}

export type TgReaction = { type: 'emoji'; emoji: string } | { type: 'custom_emoji'; custom_emoji_id: string } | { type: string }

export interface TgUpdate {
  update_id: number
  message?: TgMessage
  edited_message?: TgMessage
  channel_post?: TgMessage
  edited_channel_post?: TgMessage
  message_reaction?: {
    chat: TgChat
    message_id: number
    user?: TgUser
    actor_chat?: TgChat
    date?: number
    old_reaction?: TgReaction[]
    new_reaction?: TgReaction[]
  }
}

// ─── Webhook secret ────────────────────────────────────────────────────────────

/**
 * Constant-time check of the `X-Telegram-Bot-Api-Secret-Token` header against the webhook's
 * secret (setWebhook's `secret_token`). Both are hashed first, so their lengths don't leak.
 */
export function verifyTelegramSecret(header: string | undefined, secret: string): boolean {
  if (!secret || typeof header !== 'string' || !header) return false
  const a = createHash('sha256').update(header).digest()
  const b = createHash('sha256').update(secret).digest()
  return timingSafeEqual(a, b)
}

// ─── Conversations ─────────────────────────────────────────────────────────────

/**
 * Where messages belong. Telegram has no threads: a reply names only the message it answers, so the
 * first message of a reply chain is remembered here (for the messages the harness saw or sent). A
 * forum topic is one conversation. Kept in memory, at most `max` messages.
 */
export class ConversationMap {
  private readonly roots = new Map<string, { root: string; own: boolean }>()
  constructor(private readonly max = 10_000) {}

  /** The conversation a message is in (`<message id>` of the chain's first message, or `t<topic id>`), when known. */
  rootOf(chatId: number | string, messageId: number): string | undefined {
    return this.roots.get(`${chatId}:${messageId}`)?.root
  }

  /** Whether the bot sent the message itself, when known. */
  isOwn(chatId: number | string, messageId: number): boolean | undefined {
    return this.roots.get(`${chatId}:${messageId}`)?.own
  }

  remember(chatId: number | string, messageId: number, root: string, own = false): void {
    const key = `${chatId}:${messageId}`
    this.roots.delete(key)
    this.roots.set(key, { root, own })
    if (this.roots.size > this.max) this.roots.delete(this.roots.keys().next().value as string)
  }
}

/** A conversation's subject: `telegram:<chat id>/<root>`. */
export const subjectFor = (chatId: number | string, root: string) => ({ system: TELEGRAM_SYSTEM, id: `${chatId}/${root}` })

/** Whether a message is a real reply: in a forum topic, every message "replies" to the topic's first message. */
export const replyOf = (m: TgMessage): TgMessage | undefined => {
  const r = m.reply_to_message
  if (!r) return undefined
  if (m.is_topic_message && m.message_thread_id !== undefined && r.message_id === m.message_thread_id) return undefined
  return r
}

/**
 * The conversation a message belongs to: its forum topic (`t<topic id>`), or the first message of its
 * reply chain as far as the map knows it (the message it replies to otherwise), or itself.
 */
export function rootFor(m: TgMessage, map: ConversationMap): string {
  if (m.is_topic_message && m.message_thread_id !== undefined) return `t${m.message_thread_id}`
  const reply = replyOf(m)
  if (reply) return map.rootOf(m.chat.id, reply.message_id) ?? String(reply.message_id)
  return map.rootOf(m.chat.id, m.message_id) ?? String(m.message_id)
}

// ─── Rendering ─────────────────────────────────────────────────────────────────

const oneLine = (s: string) => s.replace(/[\p{Cc}\s]+/gu, ' ').trim()
const clip = (s: string, max: number, rest: string) =>
  s.length > max ? `${s.slice(0, max)}… [${s.length - max} more characters${rest}]` : s

/** A person's name as Telegram shows it: first and last name. */
export const nameOf = (u: TgUser | undefined): string | undefined => {
  const n = oneLine([u?.first_name, u?.last_name].filter(Boolean).join(' '))
  return n || undefined
}

/** How the model reads who wrote something: `Ana Lima (@ana, telegram 1234)`, the id being the handle to tag or match. */
export const whoText = (u: TgUser | undefined, chat?: TgChat): string => {
  if (!u) return chat?.title ? `"${oneLine(chat.title)}"` : 'someone'
  const name = nameOf(u) ?? (u.username ? `@${u.username}` : 'someone')
  const extra = [u.username && name !== `@${u.username}` ? `@${u.username}` : undefined, `telegram ${u.id}`]
  return `${name} (${extra.filter(Boolean).join(', ')})${u.is_bot ? ' [bot]' : ''}`
}

const where = (m: TgMessage, topicName?: string) => {
  const c = m.chat
  if (c.type === 'private') return 'DM'
  const title = c.title ? `"${oneLine(c.title)}"` : String(c.id)
  if (c.type === 'channel') return `channel ${title}`
  const topic =
    m.is_topic_message && m.message_thread_id !== undefined
      ? `, topic ${topicName ? `"${oneLine(topicName)}"` : m.message_thread_id}`
      : ''
  return `group ${title}${topic}`
}

export interface MessageFile {
  kind: string
  file_id: string
  file_unique_id?: string
  name: string
  mime?: string
  size?: number
}

/** The files of a message, largest photo size only: what get_file can fetch. */
export function filesOf(m: TgMessage): MessageFile[] {
  const out: MessageFile[] = []
  const add = (kind: string, f: TgFile | undefined, name: string) => {
    if (!f?.file_id) return
    out.push({
      kind,
      file_id: f.file_id,
      ...(f.file_unique_id ? { file_unique_id: f.file_unique_id } : {}),
      name: oneLine(f.file_name ?? name) || name,
      ...(f.mime_type ? { mime: f.mime_type } : {}),
      ...(f.file_size !== undefined ? { size: f.file_size } : {}),
    })
  }
  const photo = m.photo?.length ? [...m.photo].sort((a, b) => (b.file_size ?? 0) - (a.file_size ?? 0))[0] : undefined
  add('photo', photo, `photo-${m.message_id}.jpg`)
  add('document', m.document, `document-${m.message_id}`)
  add('video', m.video, `video-${m.message_id}.mp4`)
  add('animation', m.animation, `animation-${m.message_id}.mp4`)
  add('audio', m.audio, m.audio?.title ? `${m.audio.title}.mp3` : `audio-${m.message_id}.mp3`)
  add('voice', m.voice, `voice-${m.message_id}.ogg`)
  add('video_note', m.video_note, `video-note-${m.message_id}.mp4`)
  return out
}

/** Files in an event's text, as `[photo: name, telegram file <file_id>]`, so the model knows to call get_file. */
export const filesText = (files: MessageFile[]) =>
  files.map((f) => ` [${f.kind}: ${f.name.replace(/[\]\n]/g, ' ')}, telegram file ${f.file_id}]`).join('')

/** A message's words: its text or caption, a sticker's emoji. */
export const messageText = (m: TgMessage): string =>
  m.text ?? m.caption ?? (m.sticker ? `[sticker ${m.sticker.emoji ?? ''}]`.replace(' ]', ']') : '')

const forwardedText = (m: TgMessage): string | undefined => {
  const o = m.forward_origin
  if (!o) return undefined
  if (o.sender_user) return whoText(o.sender_user)
  if (o.sender_user_name) return oneLine(o.sender_user_name)
  const chat = o.chat ?? o.sender_chat
  return chat?.title ? `"${oneLine(chat.title)}"` : 'someone'
}

/** Who "we" are: the bot's user id (from its token) and username (from getMe), for mentions and our own messages. */
export interface BotIdentity {
  id?: number | undefined
  username?: string | undefined
}

/** Whether a message is said to the bot: an @mention, a text mention, a /command@bot, or a reply to the bot. */
export function mentionsBot(m: TgMessage, self: BotIdentity): boolean {
  const text = m.text ?? m.caption ?? ''
  const entities = m.entities ?? m.caption_entities ?? []
  const name = self.username?.toLowerCase()
  for (const e of entities) {
    const part = text.slice(e.offset, e.offset + e.length).toLowerCase()
    if (e.type === 'mention' && name && part === `@${name}`) return true
    if (e.type === 'text_mention' && self.id !== undefined && e.user?.id === self.id) return true
    if (e.type === 'bot_command' && name && part.endsWith(`@${name}`)) return true
  }
  if (name && new RegExp(`(^|[^\\w@])@${name}(?!\\w)`, 'i').test(text)) return true
  const reply = replyOf(m)
  return self.id !== undefined && reply?.from?.id === self.id
}

/** Opens with @mentions of others and not the bot: said to someone else ("@bo can you…"). */
const addressedToOthers = (m: TgMessage, self: BotIdentity) => {
  const lead = /^\s*((?:@\w+[\s,:]*)+)/.exec(m.text ?? m.caption ?? '')?.[1]
  if (!lead) return false
  const names = [...lead.matchAll(/@(\w+)/g)].map((x) => x[1]!.toLowerCase())
  return !names.includes(self.username?.toLowerCase() ?? '\u0000')
}

const pick = (obj: Record<string, Json | undefined>): Json =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Json

export interface MapContext {
  self: BotIdentity
  conversations: ConversationMap
}

/** A forum topic's name, when the message's "reply" is the topic's first message. */
const topicNameOf = (m: TgMessage) =>
  m.is_topic_message && m.reply_to_message?.message_id === m.message_thread_id
    ? m.reply_to_message?.forum_topic_created?.name
    : undefined

/**
 * Maps one update to an integration event, or null when it isn't one the harness routes (the bot's
 * own messages, service messages, reactions taken away, unknown update types). The event's dedupe key
 * is `telegram:<bot id>:<update_id>`: Telegram delivers an update again until the webhook answers 2xx.
 */
export function mapTelegramUpdate(update: TgUpdate, ctx: MapContext): IntegrationEvent | null {
  const self = ctx.self
  const dedupeKey = `telegram:${self.id ?? 'bot'}:${update.update_id}`
  const base = (
    type: string,
    subject: { system: string; id: string },
    actor: TgUser | undefined,
    text: string,
    payload: Json,
  ) => ({
    source: TELEGRAM_SOURCE,
    type,
    dedupeKey,
    subject,
    ...(actor && !actor.is_bot ? { actor: { system: TELEGRAM_SYSTEM, id: String(actor.id) } } : {}),
    text,
    payload,
  })

  const message = update.message ?? update.channel_post
  const edited = update.edited_message ?? update.edited_channel_post
  const m = message ?? edited
  if (m?.chat && typeof m.message_id === 'number') {
    if (self.id !== undefined && m.from?.id === self.id) return null
    const words = messageText(m)
    const files = filesOf(m)
    // Joins, pins, topic changes and the like: nothing anyone said.
    if (!words && !files.length) return null
    const chatId = m.chat.id
    const root = rootFor(m, ctx.conversations)
    ctx.conversations.remember(chatId, m.message_id, root)
    const reply = replyOf(m)
    if (reply)
      ctx.conversations.remember(chatId, reply.message_id, root, ctx.conversations.isOwn(chatId, reply.message_id) ?? false)
    const dm = m.chat.type === 'private'
    const channel = m.chat.type === 'channel'
    const mentioned = !dm && !channel && mentionsBot(m, self)
    const replyIsOwn = !!reply && self.id !== undefined && reply.from?.id === self.id
    const topicName = topicNameOf(m)
    const forwarded = forwardedText(m)

    const replyLabel = reply
      ? (() => {
          const who = replyIsOwn ? 'you' : whoText(reply.from, reply.sender_chat)
          const quoted = oneLine(m.quote?.text ?? messageText(reply))
          const q = quoted.length > TELEGRAM_MAX_QUOTE ? `${quoted.slice(0, TELEGRAM_MAX_QUOTE)}…` : quoted
          return `, reply to message ${reply.message_id} by ${who}${q ? `: "${q}"` : ''}`
        })()
      : ''
    const head = `Telegram ${where(m, topicName)} (message ${m.message_id}${replyLabel})`
    const body = clip(words, TELEGRAM_MAX_EVENT_TEXT, ': read_messages for the rest')
    const fwd = forwarded ? ` [forwarded from ${forwarded}]` : ''
    const who = whoText(m.from, m.sender_chat)

    const payload = pick({
      chat_id: chatId,
      chat_type: m.chat.type,
      chat_title: m.chat.title,
      message_id: m.message_id,
      message_thread_id: m.is_topic_message ? m.message_thread_id : undefined,
      topic_name: topicName,
      root: root,
      user_id: m.from?.id,
      username: m.from?.username,
      user_name: nameOf(m.from),
      is_bot: m.from?.is_bot ? true : undefined,
      sender_chat: m.sender_chat?.title,
      text: words,
      date: m.date,
      is_reply: !!reply,
      reply_to: reply
        ? pick({
            message_id: reply.message_id,
            user_id: reply.from?.id,
            user_name: nameOf(reply.from),
            text: clip(messageText(reply), TELEGRAM_MAX_QUOTE, ''),
            is_own: replyIsOwn ? true : undefined,
          })
        : undefined,
      mentions_app: dm ? undefined : mentioned,
      dm: dm ? true : undefined,
      addressedToOthers: !dm && !mentioned && addressedToOthers(m, self) ? true : undefined,
      // A group message that isn't said to the bot is people talking (the bot's conversations reach it by subscription).
      plainConversation: !dm && !mentioned ? true : undefined,
      files: files.length ? (files as unknown as Json) : undefined,
      forwarded_from: forwarded,
    })

    if (edited)
      return base(
        'message.edited',
        subjectFor(chatId, root),
        m.from,
        `${head} ${who} edited: ${body}${filesText(files)}`,
        payload,
      )
    const type = dm ? 'message.direct' : mentioned ? 'message.mentioned' : reply ? 'message.replied' : 'message.posted'
    return base(type, subjectFor(chatId, root), m.from, `${head} ${who}: ${body}${filesText(files)}${fwd}`, payload)
  }

  const r = update.message_reaction
  if (r?.chat && typeof r.message_id === 'number') {
    if (self.id !== undefined && r.user?.id === self.id) return null
    const key = (x: TgReaction) =>
      x.type === 'emoji'
        ? (x as { emoji: string }).emoji
        : x.type === 'custom_emoji'
          ? `custom:${(x as { custom_emoji_id: string }).custom_emoji_id}`
          : x.type
    const old = new Set((r.old_reaction ?? []).map(key))
    const added = (r.new_reaction ?? []).map(key).filter((k) => !old.has(k))
    if (!added.length) return null
    const root = ctx.conversations.rootOf(r.chat.id, r.message_id) ?? String(r.message_id)
    const own = ctx.conversations.isOwn(r.chat.id, r.message_id)
    const place =
      r.chat.type === 'private'
        ? 'DM'
        : `${r.chat.type === 'channel' ? 'channel' : 'group'} ${r.chat.title ? `"${oneLine(r.chat.title)}"` : r.chat.id}`
    return base(
      'reaction.added',
      subjectFor(r.chat.id, root),
      r.user,
      `Telegram ${place} ${whoText(r.user, r.actor_chat)} reacted ${added.join(' ')} to message ${r.message_id}${own ? ' (yours)' : ''}`,
      pick({
        chat_id: r.chat.id,
        chat_type: r.chat.type,
        chat_title: r.chat.title,
        message_id: r.message_id,
        user_id: r.user?.id,
        user_name: nameOf(r.user),
        reaction: added[0],
        reactions: added,
        item_is_own: own,
        dm: r.chat.type === 'private' ? true : undefined,
      }),
    )
  }
  return null
}

/** The users an update names (authors, the replied-to author, text mentions), for identity lookups without an API call. */
export function usersOf(update: TgUpdate): TgUser[] {
  const out: TgUser[] = []
  const m = update.message ?? update.channel_post ?? update.edited_message ?? update.edited_channel_post
  if (m?.from) out.push(m.from)
  if (m?.reply_to_message?.from) out.push(m.reply_to_message.from)
  if (m?.forward_origin?.sender_user) out.push(m.forward_origin.sender_user)
  for (const e of [...(m?.entities ?? []), ...(m?.caption_entities ?? [])]) if (e.user) out.push(e.user)
  if (update.message_reaction?.user) out.push(update.message_reaction.user)
  return out.filter((u) => typeof u.id === 'number')
}
