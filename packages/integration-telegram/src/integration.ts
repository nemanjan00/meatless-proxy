import { type Clock, errorMessage, LimitError, type Logger, silentLogger, ValidationError } from '@mp/core'
import type { ExternalUser, Integration, WebhookRequest, WebhookResult } from '@mp/mcp'
import {
  createTelegramClient,
  type RetryOptions,
  TELEGRAM_FILE_MAX_BYTES,
  TELEGRAM_PHOTO_MAX_BYTES,
  TELEGRAM_UPLOAD_MAX_BYTES,
  type TelegramClient,
  telegramErrorDescription,
} from './client.ts'
import { createTelegramMcpServer, rememberSent } from './tools.ts'
import {
  type BotIdentity,
  ConversationMap,
  mapTelegramUpdate,
  nameOf,
  SECRET_HEADER,
  subjectFor,
  TELEGRAM_SYSTEM,
  type TgMessage,
  type TgUpdate,
  type TgUser,
  usersOf,
  verifyTelegramSecret,
} from './updates.ts'

export interface TelegramSecrets {
  /** The bot token from BotFather (`123456:ABC…`). */
  botToken: string
  /** The webhook's `secret_token`: Telegram sends it in `X-Telegram-Bot-Api-Secret-Token` with every update. */
  webhookSecret: string
}

export interface TelegramIntegrationOptions {
  secrets: TelegramSecrets
  fetch?: typeof fetch
  /** Bot API base. Default `https://api.telegram.org`. */
  baseUrl?: string
  /** Not read yet: kept so every integration takes the same options. */
  clock?: Clock
  logger?: Logger
  retry?: RetryOptions
  /** Waits between retries (tests). */
  sleep?: (ms: number) => Promise<void>
}

export interface TelegramDownload {
  /** The file id it was fetched by. */
  id: string
  /** Telegram's stable id of the file (the same for every bot), for a file name. */
  uniqueId?: string
  name: string
  size: number
  bytes: Uint8Array
}

export interface TelegramUploadInput {
  bytes: Uint8Array
  filename: string
  chat_id: number | string
  /** The file's type: images (png, jpeg, webp, at most 10 MB) are sent as photos, everything else as documents. */
  mime?: string
  reply_to_message_id?: number
  message_thread_id?: number
  caption?: string
}

export interface TelegramUploadResult {
  chat_id: number
  message_id: number
  subject: string
  /** `photo` or `document`: how it was sent. */
  sent_as: string
}

/** The Telegram integration, with what the harness does beside the MCP tools. */
export interface TelegramIntegration extends Integration {
  readonly client: TelegramClient
  /** Who the bot is (getMe, looked up once). Throws when Telegram refuses the token. */
  me(): Promise<TgUser & { can_read_all_group_messages?: boolean; can_join_groups?: boolean }>
  /** Downloads a file sent to the bot (getFile, then the file), for the harness to save into the employee's files. */
  downloadFile(fileId: string, opts?: { maxBytes?: number; signal?: AbortSignal; name?: string }): Promise<TelegramDownload>
  /** Sends a file the harness read from the employee's files: the bytes never go through the model. */
  uploadFile(input: TelegramUploadInput, opts?: { signal?: AbortSignal }): Promise<TelegramUploadResult>
}

const PHOTO_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp'])
/** Most users remembered from updates, for naming them without an API call. */
const USERS_MAX = 5000

const json = (status: number, body: unknown): WebhookResult => ({
  status,
  body: JSON.stringify(body),
  headers: { 'content-type': 'application/json' },
  events: [],
})

/**
 * The Telegram integration: tools over the Bot API as the employee's bot, webhook updates
 * (verified by their secret token) turned into events, and user lookup for contacts.
 */
export function createTelegramIntegration(opts: TelegramIntegrationOptions): TelegramIntegration {
  if (!opts.secrets?.botToken) throw new ValidationError('the Telegram integration needs a bot token')
  const logger = (opts.logger ?? silentLogger).child({ integration: 'telegram' })
  const base = {
    token: opts.secrets.botToken,
    ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    logger,
  }
  const client = createTelegramClient({
    ...base,
    ...(opts.retry ? { retry: opts.retry } : {}),
    ...(opts.sleep ? { sleep: opts.sleep } : {}),
  })
  // Lookups on the webhook path don't wait out rate limits: Telegram resends updates the webhook is slow to answer.
  const quick = createTelegramClient({ ...base, retry: { attempts: 1 } })
  const conversations = new ConversationMap()

  // The bot's username (getMe), looked up once, lazily; failures are tried again on the next update.
  let meCall: Promise<TgUser & Record<string, unknown>> | undefined
  const me: TelegramIntegration['me'] = () => {
    meCall ??= quick.call<TgUser & Record<string, unknown>>('getMe').catch((err) => {
      meCall = undefined
      throw err
    })
    return meCall
  }
  const self = async (): Promise<BotIdentity> => {
    try {
      const u = await me()
      return { id: u.id, username: u.username }
    } catch (err) {
      logger.warn('telegram getMe failed: mentions by @username are not recognised', { err: errorMessage(err) })
      return { id: client.botId }
    }
  }

  // People named in updates, so their names need no API call (bots can only look up people who messaged them).
  const users = new Map<number, TgUser>()
  const noteUsers = (update: TgUpdate) => {
    for (const u of usersOf(update)) {
      users.delete(u.id)
      users.set(u.id, u)
      if (users.size > USERS_MAX) users.delete(users.keys().next().value as number)
    }
  }

  const handleWebhook = async (req: WebhookRequest): Promise<WebhookResult> => {
    if (req.method.toUpperCase() !== 'POST') return { ...json(405, { error: 'method_not_allowed' }), headers: { allow: 'POST' } }
    if (!verifyTelegramSecret(req.headers[SECRET_HEADER], opts.secrets.webhookSecret)) {
      logger.warn('telegram webhook rejected: bad secret token')
      return json(401, { error: 'invalid_secret_token' })
    }
    let update: TgUpdate
    try {
      update = JSON.parse(req.body) as TgUpdate
      if (!update || typeof update !== 'object' || typeof update.update_id !== 'number') throw new Error('not an update')
    } catch {
      return json(400, { error: 'invalid_body' })
    }
    noteUsers(update)
    const event = mapTelegramUpdate(update, { self: await self(), conversations })
    logger.debug('telegram update', { updateId: update.update_id, mapped: event?.type ?? null })
    return { ...json(200, { ok: true }), events: event ? [event] : [] }
  }

  const resolveUser = async (externalId: string): Promise<ExternalUser | null> => {
    const id = Number(externalId)
    if (!Number.isSafeInteger(id)) return null
    let u: TgUser | undefined = users.get(id)
    if (!u) {
      // Only people who messaged the bot can be looked up (their private chat with it).
      try {
        const chat = await quick.call<{ id: number; type?: string; first_name?: string; last_name?: string; username?: string }>(
          'getChat',
          { chat_id: id },
        )
        if (chat?.type !== 'private') return null
        u = {
          id,
          ...(chat.first_name ? { first_name: chat.first_name } : {}),
          ...(chat.last_name ? { last_name: chat.last_name } : {}),
          ...(chat.username ? { username: chat.username } : {}),
        }
      } catch (err) {
        if (/chat not found|user not found/i.test(telegramErrorDescription(err) ?? '')) return null
        throw err
      }
    }
    const name = nameOf(u)
    return {
      handle: { system: TELEGRAM_SYSTEM, id: String(id) },
      ...(name ? { name } : {}),
      ...(u.username ? { displayName: `@${u.username}`, aliases: [u.username] } : {}),
      ...(u.is_bot ? { bot: true } : {}),
    }
  }

  const downloadFile: TelegramIntegration['downloadFile'] = async (fileId, o = {}) => {
    const max = Math.min(o.maxBytes ?? TELEGRAM_FILE_MAX_BYTES, TELEGRAM_FILE_MAX_BYTES)
    const f = await client.call<{ file_id?: string; file_unique_id?: string; file_size?: number; file_path?: string }>(
      'getFile',
      { file_id: fileId },
      o.signal ? { signal: o.signal } : {},
    )
    if (f.file_size !== undefined && f.file_size > max)
      throw new LimitError(`the file is ${f.file_size} bytes; the limit is ${max}`)
    if (!f.file_path) throw new LimitError('Telegram gives bots no download for this file (larger than 20 MB)')
    const bytes = await client.download(f.file_path, { maxBytes: max, ...(o.signal ? { signal: o.signal } : {}) })
    return {
      id: fileId,
      ...(f.file_unique_id ? { uniqueId: f.file_unique_id } : {}),
      name: o.name?.trim() || f.file_path.split('/').pop() || 'file',
      size: bytes.byteLength,
      bytes,
    }
  }

  const uploadFile: TelegramIntegration['uploadFile'] = async (input, o = {}) => {
    if (!input.bytes.byteLength) throw new ValidationError(`${input.filename} is empty`)
    if (input.bytes.byteLength > TELEGRAM_UPLOAD_MAX_BYTES)
      throw new LimitError(`${input.filename} is ${input.bytes.byteLength} bytes; the limit is ${TELEGRAM_UPLOAD_MAX_BYTES}`)
    const photo = !!input.mime && PHOTO_TYPES.has(input.mime) && input.bytes.byteLength <= TELEGRAM_PHOTO_MAX_BYTES
    const field = photo ? 'photo' : 'document'
    const form = new FormData()
    form.set('chat_id', String(input.chat_id))
    if (input.caption) form.set('caption', input.caption.slice(0, 1024))
    if (input.message_thread_id !== undefined) form.set('message_thread_id', String(input.message_thread_id))
    if (input.reply_to_message_id !== undefined)
      form.set('reply_parameters', JSON.stringify({ message_id: input.reply_to_message_id, allow_sending_without_reply: true }))
    form.set(
      field,
      new Blob([input.bytes as Uint8Array<ArrayBuffer>], { type: input.mime ?? 'application/octet-stream' }),
      input.filename,
    )
    const m = await client.call<TgMessage>(
      photo ? 'sendPhoto' : 'sendDocument',
      {},
      { write: true, form, ...(o.signal ? { signal: o.signal } : {}) },
    )
    const root = rememberSent(conversations, m, input.reply_to_message_id)
    return {
      chat_id: m.chat.id,
      message_id: m.message_id,
      subject: `${TELEGRAM_SYSTEM}:${subjectFor(m.chat.id, root).id}`,
      sent_as: field,
    }
  }

  return {
    name: 'telegram',
    client,
    me,
    createMcpServer: () => createTelegramMcpServer({ client, conversations, logger }),
    handleWebhook,
    resolveUser,
    downloadFile,
    uploadFile,
  }
}
