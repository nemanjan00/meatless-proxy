import { errorMessage, isMpError, type Json, type Logger } from '@mp/core'
import type { Events } from '@mp/events'
import type { FilesService } from '@mp/files'
import {
  failure,
  recipient,
  WHATSAPP_FILE_MAX_BYTES,
  WHATSAPP_SOURCE,
  WHATSAPP_UPLOAD_MAX_BYTES,
  type WhatsAppIntegration,
} from '@mp/integration-whatsapp'
import type { ToolContext, ToolHandler, ToolResult } from '@mp/tools'
import type { IntegrationInstance } from './instances.ts'
import { readFileToShare, safeFileName, saveDownloadedFile } from './slack-files.ts'

/**
 * The WhatsApp tools the server does itself: files go between WhatsApp and the employee's own files without passing
 * through the model, and messages are read from the stored events (WhatsApp gives no history).
 */
export interface WhatsAppToolDeps {
  instanceFor(employeeId: string): Promise<IntegrationInstance>
  logger: Logger
}

const optStr = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)
const between = (v: unknown, min: number, max: number, def: number) =>
  Math.min(Math.max(typeof v === 'number' && Number.isFinite(v) ? v : def, min), max)

const handler =
  (
    d: WhatsAppToolDeps,
    name: string,
    run: (wa: WhatsAppIntegration, args: Record<string, unknown>, ctx: ToolContext) => Promise<Json>,
  ): ToolHandler =>
  async (args, ctx): Promise<ToolResult> => {
    const instance = await d.instanceFor(ctx.employeeId)
    if (!instance.hasToken)
      return { output: { error: "WhatsApp isn't set up for this employee: an admin sets it up on its page" }, isError: true }
    try {
      return { output: await run(instance.integration as WhatsAppIntegration, (args ?? {}) as Record<string, unknown>, ctx) }
    } catch (err) {
      d.logger.warn(`whatsapp ${name} failed`, { err: errorMessage(err) })
      if (!isMpError(err)) return { output: { error: 'error', message: errorMessage(err) }, isError: true }
      return { output: failure(err) as Json, isError: true }
    }
  }

export const whatsappFilePath = (id: string, name: string) => `/whatsapp/${safeFileName(id).slice(0, 40)}-${safeFileName(name)}`

export const whatsappGetFileHandler = (d: WhatsAppToolDeps & { files: FilesService }) =>
  handler(d, 'get_file', async (wa, a, ctx) => {
    const name = optStr(a.name)
    const file = await wa.downloadFile(optStr(a.file_id) ?? '', {
      maxBytes: WHATSAPP_FILE_MAX_BYTES,
      signal: ctx.signal,
      ...(name ? { name } : {}),
    })
    return saveDownloadedFile(d.files, ctx, whatsappFilePath(file.id, file.name), file.name, file.bytes)
  })

export const whatsappUploadFileHandler = (d: WhatsAppToolDeps & { files: FilesService }) =>
  handler(d, 'upload_file', async (wa, a, ctx) => {
    // Checked before the file is read and uploaded.
    const { chat } = recipient(optStr(a.chat_id) ?? '')
    const file = await readFileToShare(d.files, ctx.employeeId, optStr(a.path) ?? '', WHATSAPP_UPLOAD_MAX_BYTES)
    const reply = optStr(a.reply_to_message_id)
    const caption = optStr(a.caption)
    const sent = await wa.uploadFile(
      {
        bytes: file.bytes,
        filename: file.name,
        chat_id: chat,
        ...(file.mime ? { mime: file.mime } : {}),
        ...(reply ? { reply_to_message_id: reply } : {}),
        ...(caption ? { caption } : {}),
      },
      { signal: ctx.signal },
    )
    return { ...sent }
  })

export const whatsappReadMessagesHandler = (d: WhatsAppToolDeps & { events: Events; now(): number }) =>
  handler(d, 'read_messages', async (_wa, a, ctx) => {
    const { chat } = recipient(optStr(a.chat_id) ?? '')
    const since = new Date(d.now() - between(a.since_hours, 0.1, 168, 24) * 3600_000).toISOString()
    const byId = new Map<string, Record<string, Json>>()
    for (const e of await d.events.query({ source: WHATSAPP_SOURCE, since })) {
      const p = (e.data.payload ?? {}) as Record<string, Json>
      if (e.data.employeeId !== ctx.employeeId || p.chat_id !== chat) continue
      if (e.data.type !== 'message.direct' && e.data.type !== 'message.edited') continue
      const id = String(p.message_id)
      const edited = e.data.type === 'message.edited'
      const reply = (p.reply_to as { message_id?: string } | undefined)?.message_id
      const m = Object.fromEntries(
        Object.entries({
          message_id: id,
          date: typeof p.date === 'number' ? new Date(p.date * 1000).toISOString() : undefined,
          user_name: p.user_name,
          text: p.text,
          reply_to_message_id: reply,
          files: p.files,
          edited: edited || undefined,
        }).filter(([, v]) => v !== undefined),
      ) as Record<string, Json>
      byId.set(id, { ...byId.get(id), ...m })
    }
    const all = [...byId.values()]
    return {
      messages: all.slice(-Math.round(between(a.limit, 1, 200, 50))),
      total: all.length,
      note: 'Only what this number received: not your own messages, nor anything before it was set up.',
    }
  })
