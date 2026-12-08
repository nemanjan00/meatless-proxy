import { errorMessage, isMpError, type Json, type Logger } from '@mp/core'
import type { Events } from '@mp/events'
import type { FilesService } from '@mp/files'
import {
  failure,
  TELEGRAM_FILE_MAX_BYTES,
  TELEGRAM_SOURCE,
  TELEGRAM_UPLOAD_MAX_BYTES,
  type TelegramIntegration,
} from '@mp/integration-telegram'
import type { ToolContext, ToolHandler, ToolResult } from '@mp/tools'
import type { IntegrationInstance } from './instances.ts'
import { readFileToShare, safeFileName, saveDownloadedFile } from './slack-files.ts'

/** Where a Telegram file is saved in the employee's files. */
export const telegramFilePath = (id: string, name: string) => `/telegram/${safeFileName(id).slice(0, 40)}-${safeFileName(name)}`

const NOT_SET_UP = "Telegram isn't set up for this employee: set the TELEGRAM_BOT_TOKEN secret"

export interface TelegramToolDeps {
  instanceFor(employeeId: string): Promise<IntegrationInstance>
  logger: Logger
}

const optStr = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)
const optInt = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) ? v : undefined)
const chatOf = (v: unknown): number | string | undefined =>
  typeof v === 'number' && Number.isSafeInteger(v)
    ? v
    : typeof v === 'string' && /^(-?\d+|@\w{4,})$/.test(v.trim())
      ? v.trim()
      : undefined

const withTelegram =
  (
    deps: TelegramToolDeps,
    run: (tg: TelegramIntegration, args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>,
  ) =>
  async (args: unknown, ctx: ToolContext): Promise<ToolResult> => {
    const instance = await deps.instanceFor(ctx.employeeId)
    if (!instance.hasToken) return { output: { error: NOT_SET_UP }, isError: true }
    return run(instance.integration as TelegramIntegration, (args ?? {}) as Record<string, unknown>, ctx)
  }

/**
 * `mcp.telegram.get_file`, done by the server: the integration downloads the file (getFile, at most 20 MB, the
 * Bot API's limit) and it's written into the calling employee's own files, so the bytes never pass through the model.
 */
export function telegramGetFileHandler(deps: TelegramToolDeps & { files: FilesService }): ToolHandler {
  return withTelegram(deps, async (tg, a, ctx): Promise<ToolResult> => {
    const fileId = optStr(a.file_id)
    if (!fileId) return { output: { error: 'file_id is required: the telegram file id from the event' }, isError: true }
    const name = optStr(a.name)
    try {
      const file = await tg.downloadFile(fileId, {
        maxBytes: TELEGRAM_FILE_MAX_BYTES,
        signal: ctx.signal,
        ...(name ? { name } : {}),
      })
      const path = telegramFilePath(file.uniqueId ?? file.id, file.name)
      return { output: await saveDownloadedFile(deps.files, ctx, path, file.name, file.bytes) }
    } catch (err) {
      deps.logger.warn('telegram get_file failed', { err: errorMessage(err) })
      return { output: failure(err) as Json, isError: true }
    }
  })
}

/**
 * `mcp.telegram.upload_file`, done by the server: the file is read from the calling employee's files (its own,
 * or shared with it for reading), and the integration sends it (a photo for images, else a document), so the
 * bytes never pass through the model.
 */
export function telegramUploadFileHandler(deps: TelegramToolDeps & { files: FilesService }): ToolHandler {
  return withTelegram(deps, async (tg, a, ctx): Promise<ToolResult> => {
    const rawPath = optStr(a.path)
    const chat = chatOf(a.chat_id)
    if (!rawPath) return { output: { error: 'path is required, e.g. /report/revenue.png' }, isError: true }
    if (chat === undefined) return { output: { error: 'chat_id is required: the chat id from the event' }, isError: true }
    try {
      const file = await readFileToShare(deps.files, ctx.employeeId, rawPath, TELEGRAM_UPLOAD_MAX_BYTES)
      const reply = optInt(a.reply_to_message_id)
      const thread = optInt(a.message_thread_id)
      const caption = optStr(a.caption)
      const r = await tg.uploadFile(
        {
          bytes: file.bytes,
          filename: file.name,
          chat_id: chat,
          ...(file.mime ? { mime: file.mime } : {}),
          ...(reply !== undefined ? { reply_to_message_id: reply } : {}),
          ...(thread !== undefined ? { message_thread_id: thread } : {}),
          ...(caption ? { caption } : {}),
        },
        { signal: ctx.signal },
      )
      return { output: { ...r } }
    } catch (err) {
      deps.logger.warn('telegram upload_file failed', { path: rawPath, err: errorMessage(err) })
      return { output: failure(err) as Json, isError: true }
    }
  })
}

/** read_messages: how far back by default and at most, and how many by default and at most. */
const READ_HOURS = 24
const READ_MAX_HOURS = 168
const READ_LIMIT = 50
const READ_MAX = 200

/**
 * `mcp.telegram.read_messages`, done by the server: bots can't read a chat's history through the Bot API, so
 * the messages are the employee's own stored Telegram events of that chat (what its webhook received).
 */
export function telegramReadMessagesHandler(deps: TelegramToolDeps & { events: Events; now(): number }): ToolHandler {
  return withTelegram(deps, async (_tg, a, ctx): Promise<ToolResult> => {
    const chat = chatOf(a.chat_id)
    if (chat === undefined) return { output: { error: 'chat_id is required: the chat id from the event' }, isError: true }
    const thread = optInt(a.message_thread_id)
    const hours = Math.min(Math.max(typeof a.since_hours === 'number' ? a.since_hours : READ_HOURS, 0.1), READ_MAX_HOURS)
    const limit = Math.min(Math.max(optInt(a.limit) ?? READ_LIMIT, 1), READ_MAX)
    try {
      const since = new Date(deps.now() - hours * 3600_000).toISOString()
      const found = (await deps.events.query({ source: TELEGRAM_SOURCE, since }))
        .filter((e) => !e.data.employeeId || e.data.employeeId === ctx.employeeId)
        .filter((e) => e.data.type.startsWith('message.'))
        .map((e) => ({ type: e.data.type, p: (e.data.payload ?? {}) as Record<string, any> }))
        .filter(({ p }) => String(p.chat_id) === String(chat) && (thread === undefined || p.message_thread_id === thread))
      // An edit replaces the text it had: one entry per message, latest text.
      const byId = new Map<number, Record<string, Json>>()
      for (const { type, p } of found) {
        const prev = byId.get(p.message_id)
        const m: Record<string, Json> = Object.fromEntries(
          Object.entries({
            message_id: p.message_id,
            date: typeof p.date === 'number' ? new Date(p.date * 1000).toISOString() : undefined,
            user_id: p.user_id,
            user_name: p.user_name ?? p.sender_chat,
            username: p.username,
            text: p.text,
            reply_to_message_id: p.reply_to?.message_id,
            message_thread_id: p.message_thread_id,
            files: p.files,
            edited: type === 'message.edited' || prev?.edited ? true : undefined,
          }).filter(([, v]) => v !== undefined),
        ) as Record<string, Json>
        byId.set(p.message_id, prev ? { ...prev, ...m, date: prev.date ?? m.date ?? null } : m)
      }
      const all = [...byId.values()]
      return {
        output: {
          messages: all.slice(-limit),
          total: all.length,
          note: 'Only what the bot received through its webhook: not its own messages, nor anything before it was set up.',
        },
      }
    } catch (err) {
      deps.logger.warn('telegram read_messages failed', { err: errorMessage(err) })
      return { output: { error: isMpError(err) ? err.code : 'error', message: errorMessage(err) }, isError: true }
    }
  })
}
