import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { Json } from '@mp/core'
import type { IntegrationEvent } from '@mp/mcp'

export const WHATSAPP_SOURCE = 'integration:whatsapp'
export const WHATSAPP_SYSTEM = 'whatsapp'
/** Longest message text in an event's `text`; the full text is in the payload. */
const MAX_EVENT_TEXT = 4000
const MAX_QUOTE = 300

// ─── What Meta posts (the fields the harness reads) ───────────────────────────

export interface WaMedia {
  id?: string
  mime_type?: string
  caption?: string
  filename?: string
  voice?: boolean
}

export interface WaMessage {
  id: string
  /** The person's phone number. Missing when they hide it. */
  from?: string
  /** The person's id for this business. */
  from_user_id?: string
  group_id?: string
  timestamp?: string
  type: string
  text?: { body?: string }
  image?: WaMedia
  document?: WaMedia
  audio?: WaMedia
  video?: WaMedia
  sticker?: WaMedia
  reaction?: { message_id?: string; emoji?: string }
  button?: { text?: string }
  interactive?: { list_reply?: { title?: string; description?: string }; button_reply?: { title?: string } }
  location?: { latitude?: number; longitude?: number; name?: string; address?: string }
  contacts?: { name?: { formatted_name?: string }; phones?: { phone?: string }[] }[]
  unsupported?: { type?: string }
  edit?: { original_message_id?: string; message?: WaMessage }
  context?: { id?: string; from?: string; forwarded?: boolean; frequently_forwarded?: boolean }
}

export interface WaError {
  code?: number
  title?: string
  message?: string
  error_data?: { details?: string }
}

export interface WaValue {
  metadata?: { display_phone_number?: string; phone_number_id?: string }
  contacts?: { profile?: { name?: string; username?: string }; wa_id?: string; user_id?: string }[]
  messages?: WaMessage[]
  statuses?: { id?: string; status?: string; recipient_id?: string; recipient_user_id?: string; errors?: WaError[] }[]
  errors?: WaError[]
}

export interface WaNotification {
  object?: string
  entry?: { id?: string; changes?: { field?: string; value?: WaValue }[] }[]
}

// ─── The webhook's checks ─────────────────────────────────────────────────────

const same = (a: string, b: string) =>
  timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest())

/** Checks `X-Hub-Signature-256`: the raw body's HMAC with the app secret. */
export function verifySignature(header: string | undefined, body: string, appSecret: string): boolean {
  if (!appSecret || !header?.startsWith('sha256=')) return false
  return same(header.slice('sha256='.length), createHmac('sha256', appSecret).update(body, 'utf8').digest('hex'))
}

/**
 * The word Meta must repeat when it checks the webhook's address. Made from the app secret and the number, so there
 * is nothing more to store; it gives away neither.
 */
export const verifyTokenFor = (appSecret: string, phoneNumberId: string) =>
  createHmac('sha256', appSecret).update(`webhook:${phoneNumberId}`).digest('hex').slice(0, 40)

/** Whether Meta's `hub.verify_token` is the one for this number. */
export const verifiesToken = (given: string | undefined, appSecret: string, phoneNumberId: string) =>
  !!given && !!appSecret && same(given, verifyTokenFor(appSecret, phoneNumberId))

// ─── People ───────────────────────────────────────────────────────────────────

/** A person's id for one business, for people who may hide their number: `RS.1349…`. */
export const isUserId = (id: string) => /^[A-Z]{2}\.(?:ENT\.)?[A-Za-z0-9]{1,128}$/.test(id)
/** A phone number as WhatsApp ids have it, digits only; undefined for anything else. */
export const phoneOf = (v: string): string | undefined => {
  const digits = v.replace(/[\s().+-]/g, '')
  return /^\d{6,15}$/.test(digits) ? digits : undefined
}

export interface WaPerson {
  /** What the person is known by: their id for this business, or their number when Meta gives no id. */
  id: string
  /** Where to write to them: their number when it's known, else the id. */
  chat: string
  name?: string
  phone?: string
  username?: string
}

const oneLine = (s: string) => s.replace(/[\p{Cc}\s]+/gu, ' ').trim()
const clip = (s: string, max: number, rest = '') => (s.length > max ? `${s.slice(0, max)}…${rest}` : s)

/** Who wrote a message, with the name from the notification's contacts. */
export function personOf(m: WaMessage, v: WaValue): WaPerson | undefined {
  const phone = m.from ? phoneOf(m.from) : undefined
  const id = m.from_user_id ?? phone
  if (!id) return undefined
  const c = v.contacts?.find((x) => (m.from_user_id ? x.user_id === m.from_user_id : false) || (!!phone && x.wa_id === phone))
  const name = oneLine(c?.profile?.name ?? '')
  return {
    id,
    chat: phone ?? id,
    ...(name ? { name } : {}),
    ...(phone ? { phone } : {}),
    ...(c?.profile?.username ? { username: c.profile.username } : {}),
  }
}

/** `Ana Lima (whatsapp 381600000001)`: the id is what tools take as chat_id. */
const whoText = (p: WaPerson) => `${p.name ?? 'someone'} (whatsapp ${p.chat})`

// ─── Conversations ────────────────────────────────────────────────────────────

/** A message's id in a subject: WhatsApp's own are long and may hold a `/`. */
export const shortId = (messageId: string) => createHash('sha256').update(messageId).digest('hex').slice(0, 16)

/** A conversation's subject: `whatsapp:<chat>/<root>`. */
export const subjectFor = (chat: string, root: string) => ({ system: WHATSAPP_SYSTEM, id: `${chat}/${root}` })

/**
 * Where messages belong. WhatsApp has no threads: a reply names only the message it answers, without its words. The
 * messages seen and sent are remembered here (at most `max`), so a reply lands in its conversation and shows what it answers.
 */
export class ConversationMap {
  private readonly seen = new Map<string, { root: string; own: boolean; text: string }>()
  constructor(private readonly max = 10_000) {}

  get(messageId: string) {
    return this.seen.get(messageId)
  }

  remember(messageId: string, root: string, own: boolean, text: string): void {
    this.seen.delete(messageId)
    this.seen.set(messageId, { root, own, text: clip(oneLine(text), MAX_QUOTE) })
    if (this.seen.size > this.max) this.seen.delete(this.seen.keys().next().value as string)
  }
}

// ─── Events ───────────────────────────────────────────────────────────────────

export interface MessageFile {
  kind: string
  file_id: string
  name: string
  mime?: string
}

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/amr': 'amr',
  'video/mp4': 'mp4',
  'video/3gpp': '3gp',
}

const FILE_KINDS = ['image', 'document', 'audio', 'video'] as const

/** The file of a message: what get_file can fetch. */
function fileOf(m: WaMessage): MessageFile | undefined {
  for (const kind of FILE_KINDS) {
    const f = m[kind]
    if (m.type !== kind || !f?.id) continue
    const mime = (f.mime_type ?? '').split(';')[0]!.trim()
    const what = kind === 'audio' && f.voice ? 'voice' : kind
    const ext = EXTENSIONS[mime]
    const name = oneLine(f.filename ?? '') || `${what}-${shortId(m.id).slice(0, 8)}${ext ? `.${ext}` : ''}`
    return { kind: what, file_id: f.id, name, ...(mime ? { mime } : {}) }
  }
  return undefined
}

/** A message's words. */
function wordsOf(m: WaMessage): string {
  switch (m.type) {
    case 'text':
      return m.text?.body ?? ''
    case 'image':
    case 'document':
    case 'video':
      return m[m.type]?.caption ?? ''
    case 'sticker':
      return '[sticker]'
    case 'button':
      return m.button?.text ?? ''
    case 'interactive': {
      const r = m.interactive?.list_reply ?? m.interactive?.button_reply
      return r?.title ?? ''
    }
    case 'location': {
      const l = m.location
      const place = [l?.name, l?.address].filter(Boolean).join(', ')
      return `[location ${[place, `${l?.latitude}, ${l?.longitude}`].filter(Boolean).join(': ')}]`
    }
    case 'contacts':
      return (m.contacts ?? [])
        .map((c) => `[contact ${[c.name?.formatted_name, ...(c.phones ?? []).map((p) => p.phone)].filter(Boolean).join(', ')}]`)
        .join(' ')
    case 'unsupported':
      return `[a message WhatsApp doesn't pass on${m.unsupported?.type ? `: ${m.unsupported.type}` : ''}]`
    default:
      return ''
  }
}

const pick = (obj: Record<string, Json | undefined>): Json =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Json

export interface MapContext {
  /** The employee's own number: a notification for another one on the same app isn't its. */
  phoneNumberId: string
  conversations: ConversationMap
  /** Called with everyone who wrote. */
  onPerson?: (p: WaPerson) => void
  /** Called with what isn't an event but should be known: errors of the account, group messages left out. */
  onNote?: (what: string, details: Record<string, unknown>) => void
}

function messageEvent(m: WaMessage, v: WaValue, ctx: MapContext): IntegrationEvent | null {
  if (m.group_id) {
    ctx.onNote?.('whatsapp group message left out: only one-to-one chats are supported', {})
    return null
  }
  const who = personOf(m, v)
  if (!who || !m.id) return null
  ctx.onPerson?.(who)
  const conv = ctx.conversations
  const base = (type: string, root: string, text: string, payload: Record<string, Json | undefined>): IntegrationEvent => ({
    source: WHATSAPP_SOURCE,
    type,
    dedupeKey: `whatsapp:${ctx.phoneNumberId}:${m.id}`,
    subject: subjectFor(who.chat, root),
    actor: { system: WHATSAPP_SYSTEM, id: who.id },
    text,
    payload: pick({
      chat_id: who.chat,
      user_id: who.id,
      user_name: who.name,
      phone: who.phone,
      username: who.username,
      date: Number(m.timestamp) || undefined,
      dm: true,
      ...payload,
    }),
  })

  if (m.type === 'reaction') {
    const on = m.reaction?.message_id
    // Without an emoji, one was taken away.
    if (!on || !m.reaction?.emoji) return null
    const known = conv.get(on)
    return base(
      'reaction.added',
      known?.root ?? shortId(on),
      `WhatsApp DM ${whoText(who)} reacted ${m.reaction.emoji} to message ${on}${known?.own ? ' (yours)' : ''}`,
      { message_id: on, reaction: m.reaction.emoji, item_is_own: known?.own },
    )
  }

  const edited = m.type === 'edit' ? m.edit : undefined
  const said = edited?.message ? { ...edited.message, id: edited.original_message_id ?? m.id } : m
  const words = wordsOf(said)
  const file = fileOf(said)
  // A changed number, a deleted message and the like: nothing anyone said.
  if (!words && !file) return null
  const replyId = said.context?.id
  const reply = replyId ? conv.get(replyId) : undefined
  const root = (edited ? conv.get(said.id)?.root : undefined) ?? reply?.root ?? shortId(replyId ?? said.id)
  conv.remember(said.id, root, false, words || `[${file!.kind}: ${file!.name}]`)
  const replyLabel = replyId
    ? `, reply to message ${replyId}${reply?.own ? ' by you' : ''}${reply?.text ? `: "${reply.text}"` : ''}`
    : ''
  const forwarded = said.context?.forwarded || said.context?.frequently_forwarded
  const fileText = file ? ` [${file.kind}: ${file.name.replace(/[\]\n]/g, ' ')}, whatsapp file ${file.file_id}]` : ''
  return base(
    edited ? 'message.edited' : 'message.direct',
    root,
    `WhatsApp DM (message ${said.id}${replyLabel}) ${whoText(who)}${edited ? ' edited' : ''}: ${clip(words, MAX_EVENT_TEXT, ' [clipped: read_messages for the rest]')}${fileText}${forwarded ? ' [forwarded]' : ''}`,
    {
      message_id: said.id,
      root,
      text: words,
      is_reply: !!replyId,
      reply_to: replyId ? pick({ message_id: replyId, text: reply?.text || undefined, is_own: reply?.own }) : undefined,
      files: file ? [file as unknown as Json] : undefined,
      forwarded: forwarded ? true : undefined,
    },
  )
}

/** Why a message didn't arrive, for the model. */
export const errorText = (e: WaError | undefined) =>
  e ? [e.title ?? e.message, e.error_data?.details].filter((x, i, all) => x && all.indexOf(x) === i).join(': ') : ''

/**
 * One notification's events: messages, reactions, and messages of the employee's own that WhatsApp could not deliver
 * (it accepts a message first and says so later). Sent, delivered and read are left out.
 */
export function mapNotification(n: WaNotification, ctx: MapContext): IntegrationEvent[] {
  const out: IntegrationEvent[] = []
  for (const entry of n.entry ?? [])
    for (const change of entry.changes ?? []) {
      const v = change.value
      if (change.field !== 'messages' || !v || v.metadata?.phone_number_id !== ctx.phoneNumberId) continue
      for (const e of v.errors ?? []) ctx.onNote?.('whatsapp reported an error', { code: e.code, error: errorText(e) })
      for (const m of v.messages ?? []) {
        const event = messageEvent(m, v, ctx)
        if (event) out.push(event)
      }
      for (const s of v.statuses ?? []) {
        if (s.status !== 'failed' || !s.id) continue
        const error = s.errors?.[0]
        const known = ctx.conversations.get(s.id)
        const chat = (s.recipient_id ? phoneOf(s.recipient_id) : undefined) ?? s.recipient_user_id
        ctx.onNote?.('whatsapp message not delivered', { code: error?.code, error: errorText(error) })
        if (!chat) continue
        out.push({
          source: WHATSAPP_SOURCE,
          type: 'message.failed',
          dedupeKey: `whatsapp:${ctx.phoneNumberId}:${s.id}:failed`,
          subject: subjectFor(chat, known?.root ?? shortId(s.id)),
          text: `WhatsApp did not deliver your message ${s.id} to ${chat}${known?.text ? ` ("${known.text}")` : ''}: ${errorText(error) || 'no reason given'}${error?.code ? ` (${error.code})` : ''}${error?.code === 131047 ? '. The person last wrote more than 24 hours ago: only an approved template reaches them (send_template)' : ''}`,
          payload: pick({ chat_id: chat, message_id: s.id, code: error?.code, error: errorText(error) || undefined, dm: true }),
        })
      }
    }
  return out
}
