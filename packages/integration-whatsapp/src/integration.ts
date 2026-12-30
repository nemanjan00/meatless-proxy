import { type Clock, LimitError, type Logger, silentLogger, ValidationError } from '@mp/core'
import type { ExternalUser, Integration, WebhookRequest, WebhookResult } from '@mp/mcp'
import {
  createWhatsAppClient,
  type RetryOptions,
  WHATSAPP_FILE_MAX_BYTES,
  WHATSAPP_UPLOAD_MAX_BYTES,
  type WhatsAppClient,
} from './client.ts'
import { createWhatsAppMcpServer, type Sent, send, type ToolsDeps } from './tools.ts'
import {
  ConversationMap,
  mapNotification,
  verifiesToken,
  verifySignature,
  type WaNotification,
  type WaPerson,
  WHATSAPP_SYSTEM,
} from './updates.ts'

export interface WhatsAppSecrets {
  /** The system user's access token. */
  accessToken: string
  /** The Meta app's secret: signs every notification. */
  appSecret: string
  /** The number's id (not the number itself). */
  phoneNumberId: string
  /** The WhatsApp Business Account's id, for its templates. */
  businessAccountId?: string
}

export interface WhatsAppIntegrationOptions {
  secrets: WhatsAppSecrets
  fetch?: typeof fetch
  /** The Graph API with its version. */
  baseUrl?: string
  /** Not read yet: kept so every integration takes the same options. */
  clock?: Clock
  logger?: Logger
  retry?: RetryOptions
  sleep?: (ms: number) => Promise<void>
}

export interface WhatsAppUploadInput {
  bytes: Uint8Array
  filename: string
  chat_id: string
  mime?: string
  reply_to_message_id?: string
  caption?: string
}

export interface WhatsAppIntegration extends Integration {
  readonly client: WhatsAppClient
  /** Downloads a file someone sent, for the harness to save into the employee's files. */
  downloadFile(
    fileId: string,
    opts?: { maxBytes?: number; signal?: AbortSignal; name?: string },
  ): Promise<{ id: string; name: string; size: number; bytes: Uint8Array }>
  /** Sends a file the harness read from the employee's files: the bytes never go through the model. */
  uploadFile(input: WhatsAppUploadInput, opts?: { signal?: AbortSignal }): Promise<Sent & { sent_as: string }>
}

const MB = 1024 * 1024
/** Most people remembered from messages, for naming them. */
const PEOPLE_MAX = 5000

const OFFICE = [
  'application/pdf',
  'application/msword',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
]

/** How WhatsApp takes a file: the message type, the type to upload it as, and the most it may be. Null: it doesn't. */
export function sendAs(
  mime: string | undefined,
): { type: 'image' | 'video' | 'audio' | 'document'; mime: string; max: number } | null {
  const m = (mime ?? '').split(';')[0]!.trim().toLowerCase()
  if (m === 'image/png' || m === 'image/jpeg') return { type: 'image', mime: m, max: 5 * MB }
  if (m === 'video/mp4' || m === 'video/3gpp') return { type: 'video', mime: m, max: 16 * MB }
  if (['audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/amr'].includes(m)) return { type: 'audio', mime: m, max: 16 * MB }
  if (OFFICE.includes(m)) return { type: 'document', mime: m, max: WHATSAPP_UPLOAD_MAX_BYTES }
  // Any text (a CSV, a log, Markdown) goes as plain text, under its own name.
  if (m.startsWith('text/') || m === 'application/json')
    return { type: 'document', mime: 'text/plain', max: WHATSAPP_UPLOAD_MAX_BYTES }
  return null
}

const json = (status: number, body: unknown): WebhookResult => ({
  status,
  body: JSON.stringify(body),
  headers: { 'content-type': 'application/json' },
  events: [],
})

/**
 * The WhatsApp integration over Meta's Cloud API: tools as the employee's own business number, signed notifications
 * turned into events, and who wrote. One-to-one chats only.
 */
export function createWhatsAppIntegration(opts: WhatsAppIntegrationOptions): WhatsAppIntegration {
  const { accessToken, appSecret, phoneNumberId, businessAccountId } = opts.secrets
  if (!phoneNumberId) throw new ValidationError('the WhatsApp integration needs a phone number id')
  const logger = (opts.logger ?? silentLogger).child({ integration: 'whatsapp' })
  const client = createWhatsAppClient({
    token: accessToken,
    logger,
    ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.retry ? { retry: opts.retry } : {}),
    ...(opts.sleep ? { sleep: opts.sleep } : {}),
  })
  const conversations = new ConversationMap()
  const tools: ToolsDeps = { client, phoneNumberId, businessAccountId, conversations, logger }
  const people = new Map<string, WaPerson>()

  const handleWebhook = async (req: WebhookRequest): Promise<WebhookResult> => {
    const method = req.method.toUpperCase()
    if (method === 'GET') {
      // Meta checks the address once, when it is set.
      if (req.query['hub.mode'] !== 'subscribe' || !verifiesToken(req.query['hub.verify_token'], appSecret, phoneNumberId))
        return json(403, { error: 'invalid_verify_token' })
      return { status: 200, body: req.query['hub.challenge'] ?? '', headers: { 'content-type': 'text/plain' }, events: [] }
    }
    if (method !== 'POST') return json(405, { error: 'method_not_allowed' })
    if (!verifySignature(req.headers['x-hub-signature-256'], req.body, appSecret)) {
      logger.warn('whatsapp webhook rejected: bad signature')
      return json(401, { error: 'invalid_signature' })
    }
    let n: WaNotification
    try {
      n = JSON.parse(req.body) as WaNotification
      if (!n || typeof n !== 'object' || (n.entry !== undefined && !Array.isArray(n.entry))) throw new Error('not a notification')
    } catch {
      return json(400, { error: 'invalid_body' })
    }
    const events = mapNotification(n, {
      phoneNumberId,
      conversations,
      onPerson(p) {
        people.delete(p.id)
        people.set(p.id, p)
        if (people.size > PEOPLE_MAX) people.delete(people.keys().next().value as string)
      },
      onNote: (what, details) => logger.warn(what, details),
    })
    return { ...json(200, { ok: true }), events }
  }

  const resolveUser = async (id: string): Promise<ExternalUser | null> => {
    // Meta has no lookup of people: what their own message said is all there is.
    const p = people.get(id)
    if (!p) return null
    return {
      handle: { system: WHATSAPP_SYSTEM, id },
      ...(p.name ? { name: p.name } : {}),
      ...(p.phone ? { displayName: `+${p.phone}` } : p.username ? { displayName: `@${p.username}` } : {}),
      aliases: [p.phone, p.username].filter((x): x is string => !!x),
      stranger: true,
    }
  }

  return {
    name: 'whatsapp',
    client,
    createMcpServer: () => createWhatsAppMcpServer(tools),
    handleWebhook,
    resolveUser,

    async downloadFile(fileId, o = {}) {
      if (!/^\d+$/.test(fileId)) throw new ValidationError('file_id is the whatsapp file id from the event')
      const max = Math.min(o.maxBytes ?? WHATSAPP_FILE_MAX_BYTES, WHATSAPP_FILE_MAX_BYTES)
      const signal = o.signal ? { signal: o.signal } : {}
      const f = await client.call<{ url?: string; file_size?: number | string }>(fileId, {
        query: { phone_number_id: phoneNumberId },
        ...signal,
      })
      if (Number(f.file_size) > max) throw new LimitError(`the file is ${f.file_size} bytes; the limit is ${max}`)
      const bytes = await client.download(f.url ?? '', { maxBytes: max, ...signal })
      return { id: fileId, name: o.name?.trim() || 'file', size: bytes.byteLength, bytes }
    },

    async uploadFile(input, o = {}) {
      const as = sendAs(input.mime)
      if (!as)
        throw new ValidationError(
          `WhatsApp doesn’t take ${input.filename} (${input.mime ?? 'unknown type'}): send a png or jpeg, mp4, mp3, pdf, Office file or text, or share it as an artifact`,
        )
      if (!input.bytes.byteLength) throw new ValidationError(`${input.filename} is empty`)
      if (input.bytes.byteLength > as.max)
        throw new LimitError(
          `${input.filename} is ${input.bytes.byteLength} bytes; WhatsApp takes ${as.type}s of at most ${as.max / MB} MB`,
        )
      const form = new FormData()
      form.set('messaging_product', 'whatsapp')
      form.set('type', as.mime)
      form.set('file', new Blob([input.bytes as Uint8Array<ArrayBuffer>], { type: as.mime }), input.filename)
      const signal = o.signal ? { signal: o.signal } : {}
      const media = await client.call<{ id?: string }>(`${phoneNumberId}/media`, { method: 'POST', form, ...signal })
      const { root: _root, ...sent } = await send(
        tools,
        {
          chat_id: input.chat_id,
          reply_to: input.reply_to_message_id,
          said: `[${as.type}: ${input.filename}] ${input.caption ?? ''}`,
          ...signal,
        },
        {
          type: as.type,
          [as.type]: {
            id: media.id,
            ...(input.caption && as.type !== 'audio' ? { caption: input.caption.slice(0, 1024) } : {}),
            ...(as.type === 'document' ? { filename: input.filename } : {}),
          },
        },
      )
      return { ...sent, sent_as: as.type }
    },
  }
}
