import type { Json } from '@mp/core'
import type { Subject } from '@mp/events'

/** One tool call an integration policy makes for the employee. */
export interface PolicyCall {
  tool: string
  args: Record<string, unknown>
}

/**
 * How a chat integration (Slack, Telegram) takes part in conversations, for the policies that are the
 * same everywhere (./policies.ts): the instant 👀, answering where a request was asked, and following the
 * conversation a session posted in. Everything system-specific about them is here.
 */
export interface ChatPolicy {
  /** The subject system of its conversations, e.g. `slack`. */
  system: string
  /** The 👀 on the message an event is about, or null when the event names no message. */
  ack(payload: Record<string, unknown>): PolicyCall | null
  /** Posting a run's final answer where the event's message was written, or null when it can't be placed. */
  answer(subject: Subject, payload: Record<string, unknown>, text: string): PolicyCall | null
  /** Tools (their short names) that post in a conversation: the conversation, and the DM it is in, from the tool's output. */
  posted: Record<string, (output: Record<string, unknown>) => { subject: Subject | null; dm: Subject | null }>
  /**
   * The whole DM a new top-level direct message belongs to, from its event (`message.direct`): the session that
   * last posted in that DM hears it (services.ts, DM_FOLLOW_MS). Null for anything else.
   */
  dmOfEvent(type: string, payload: Record<string, unknown>): Subject | null
}

const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined)

// ── Slack ───────────────────────────────────────────────────────────────────

/** A Slack DM channel (`D…`), as opposed to a channel or a group DM. */
export const isSlackDm = (channel: unknown): channel is string => typeof channel === 'string' && /^D[A-Z0-9]+$/.test(channel)

/** The subject of a whole Slack DM (not one thread in it): the session that last posted there follows it. */
export const slackDmSubject = (channel: string): Subject => ({ system: 'slack', id: channel })

const slackPosted = (o: Record<string, unknown>) => {
  const channel = str(o.channel)
  const root = str(o.thread_ts) ?? str(o.ts)
  return {
    subject: channel && root ? { system: 'slack', id: `${channel}/${root}` } : null,
    dm: isSlackDm(channel) ? slackDmSubject(channel) : null,
  }
}

export const slackChat: ChatPolicy = {
  system: 'slack',
  ack: (p) =>
    typeof p.channel === 'string' && typeof p.ts === 'string'
      ? { tool: 'react', args: { channel: p.channel, ts: p.ts, name: 'eyes' } }
      : null,
  answer(subject, p, text) {
    const [channel, threadTs] = subject.id.split('/')
    if (!channel || !threadTs) return null
    // In a DM, a message written at the top level is answered there: a thread under each message hides the answer.
    if (isSlackDm(channel) && p.is_reply !== true) return { tool: 'post_message', args: { channel, text } }
    return { tool: 'reply', args: { channel, thread_ts: threadTs, text } }
  },
  posted: { post_message: slackPosted, reply: slackPosted },
  dmOfEvent: (type, p) =>
    type === 'message.direct' && isSlackDm(p.channel) && p.is_reply !== true ? slackDmSubject(p.channel) : null,
}

// ── Telegram ────────────────────────────────────────────────────────────────

/** A Telegram private chat: its id is the person's user id, a positive number (groups and channels are negative). */
export const isTelegramDm = (chatId: unknown): chatId is number =>
  typeof chatId === 'number' && Number.isSafeInteger(chatId) && chatId > 0

/** The subject of a whole Telegram DM. */
export const telegramDmSubject = (chatId: number): Subject => ({ system: 'telegram', id: String(chatId) })

const telegramPosted = (o: Record<string, unknown>) => {
  const s = str(o.subject)
  const id = s?.startsWith('telegram:') ? s.slice('telegram:'.length) : undefined
  return {
    subject: id ? { system: 'telegram', id } : null,
    dm: isTelegramDm(o.chat_id) ? telegramDmSubject(o.chat_id) : null,
  }
}

export const telegramChat: ChatPolicy = {
  system: 'telegram',
  ack: (p) =>
    (typeof p.chat_id === 'number' || typeof p.chat_id === 'string') && typeof p.message_id === 'number'
      ? { tool: 'react', args: { chat_id: p.chat_id, message_id: p.message_id, emoji: '👀' } }
      : null,
  answer(_subject, p, text) {
    const chat = p.chat_id
    if (typeof chat !== 'number' && typeof chat !== 'string') return null
    // A DM's top-level message is answered at the top level, like Slack's; anything else as a reply to it.
    if ((p.dm === true && p.is_reply !== true) || typeof p.message_id !== 'number')
      return { tool: 'send_message', args: { chat_id: chat, text } }
    return {
      tool: 'reply',
      args: {
        chat_id: chat,
        message_id: p.message_id,
        text,
        ...(typeof p.message_thread_id === 'number' ? { message_thread_id: p.message_thread_id } : {}),
      },
    }
  },
  posted: { send_message: telegramPosted, reply: telegramPosted, upload_file: telegramPosted },
  dmOfEvent: (type, p) =>
    type === 'message.direct' && p.dm === true && p.is_reply !== true && isTelegramDm(p.chat_id)
      ? telegramDmSubject(p.chat_id)
      : null,
}

// ── WhatsApp ────────────────────────────────────────────────────────────────

const whatsappPosted = (o: Record<string, unknown>) => {
  const s = str(o.subject)
  const id = s?.startsWith('whatsapp:') ? s.slice('whatsapp:'.length) : undefined
  const chat = str(o.chat_id)
  return {
    subject: id ? { system: 'whatsapp', id } : null,
    // Every chat is one-to-one.
    dm: chat ? { system: 'whatsapp', id: chat } : null,
  }
}

export const whatsappChat: ChatPolicy = {
  system: 'whatsapp',
  ack: (p) =>
    str(p.chat_id) && str(p.message_id)
      ? { tool: 'react', args: { chat_id: p.chat_id, message_id: p.message_id, emoji: '👀' } }
      : null,
  answer(_subject, p, text) {
    const chat_id = str(p.chat_id)
    if (!chat_id) return null
    const message_id = str(p.message_id)
    return p.is_reply === true && message_id
      ? { tool: 'reply', args: { chat_id, message_id, text } }
      : { tool: 'send_message', args: { chat_id, text } }
  },
  posted: { send_message: whatsappPosted, reply: whatsappPosted, send_template: whatsappPosted, upload_file: whatsappPosted },
  dmOfEvent: (type, p) =>
    type === 'message.direct' && p.is_reply !== true && str(p.chat_id) ? { system: 'whatsapp', id: str(p.chat_id)! } : null,
}

/** An output or payload as a plain object (`{}` for anything else). */
export const objectOf = (v: Json | undefined): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
