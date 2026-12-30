import { errorMessage, isMpError, type Logger, MpError, ValidationError } from '@mp/core'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { type WhatsAppClient, whatsappErrorCode } from './client.ts'
import { markdownToWhatsApp, splitMessage, WHATSAPP_MAX_TEXT } from './format.ts'
import { type ConversationMap, isUserId, phoneOf, shortId, subjectFor, WHATSAPP_SYSTEM } from './updates.ts'

type Obj = Record<string, unknown>

const ok = (value: unknown): CallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })

/** What to do about the errors the model can act on, by Meta's code. */
const HINTS: Record<number, string> = {
  131047: 'the person last wrote more than 24 hours ago: only an approved template reaches them (list_templates, send_template)',
  131026: 'WhatsApp can’t reach this number: it may not be on WhatsApp',
  131030: 'the business number is a test number: an admin adds the recipient to its list in Meta’s dashboard',
  130403: 'the person blocked this number: don’t try again',
  131009: 'a value isn’t valid: message ids come from events, and reactions only go on messages of the last 30 days',
  131051: 'WhatsApp doesn’t take this kind of message',
  131053: 'WhatsApp doesn’t take this kind of file',
  132000: 'the template wants another number of parameters: see list_templates',
  132001: 'no approved template with this name and language: see list_templates',
  190: 'the access token is no longer valid: an admin renews it on this employee’s page',
}

/** A tool failure: `{ error, message, hint?, retryable? }`. */
export const failure = (err: unknown) => {
  const code = whatsappErrorCode(err)
  const hint = code !== undefined ? HINTS[code] : undefined
  return {
    error: code !== undefined ? `whatsapp_${code}` : isMpError(err) ? err.code : 'error',
    message: errorMessage(err),
    ...(hint ? { hint } : {}),
    ...(isMpError(err, 'unavailable') ? { retryable: true } : {}),
  }
}

export interface ToolsDeps {
  client: WhatsAppClient
  phoneNumberId: string
  /** The WhatsApp Business Account, whose templates are listed. */
  businessAccountId?: string | undefined
  conversations: ConversationMap
  logger: Logger
}

/** Who a message goes to, as the API takes it: a phone number, or the id of someone who hides theirs. */
export function recipient(chatId: string): { chat: string; to: Obj } {
  const id = chatId.trim()
  if (isUserId(id)) return { chat: id, to: { recipient: id } }
  const phone = phoneOf(id)
  if (!phone)
    throw new ValidationError(
      'chat_id is the chat_id from the event: a phone number with its country code, or an id such as RS.1349',
    )
  return { chat: phone, to: { to: `+${phone}` } }
}

export interface Sent {
  chat_id: string
  message_id: string
  subject: string
}

/** Sends one message of any type, and remembers which conversation it is in. */
export async function send(
  d: ToolsDeps,
  a: { chat_id: string; reply_to?: string | undefined; said: string; signal?: AbortSignal | undefined },
  message: { type: string } & Obj,
  root?: string,
): Promise<Sent & { root: string }> {
  const { chat, to } = recipient(a.chat_id)
  const res = await d.client.call<{ messages?: { id?: string }[] }>(`${d.phoneNumberId}/messages`, {
    method: 'POST',
    body: {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      ...to,
      ...(a.reply_to ? { context: { message_id: a.reply_to } } : {}),
      ...message,
    },
    ...(a.signal ? { signal: a.signal } : {}),
  })
  const id = res.messages?.[0]?.id
  if (!id) throw new MpError('integration_request', 'WhatsApp took the message without giving its id')
  const at = root ?? (a.reply_to ? (d.conversations.get(a.reply_to)?.root ?? shortId(a.reply_to)) : shortId(id))
  d.conversations.remember(id, at, true, a.said)
  return { chat_id: chat, message_id: id, subject: `${WHATSAPP_SYSTEM}:${subjectFor(chat, at).id}`, root: at }
}

/** Sends a text, converted from Markdown and split where it's too long; only the first piece is a reply. */
export async function sendText(d: ToolsDeps, a: { chat_id: string; text: string; reply_to?: string | undefined }) {
  const sent: (Sent & { root: string })[] = []
  for (const piece of splitMessage(a.text)) {
    const body = markdownToWhatsApp(piece).slice(0, WHATSAPP_MAX_TEXT)
    sent.push(
      await send(
        d,
        { chat_id: a.chat_id, said: body, ...(sent.length ? {} : { reply_to: a.reply_to }) },
        { type: 'text', text: { body, preview_url: true } },
        sent[0]?.root,
      ),
    )
  }
  const { root: _root, ...first } = sent[0]!
  return { ...first, ...(sent.length > 1 ? { message_ids: sent.map((s) => s.message_id) } : {}) }
}

interface Template {
  name?: string
  language?: string
  status?: string
  category?: string
  parameter_format?: string
  components?: { type?: string; text?: string; format?: string }[]
}

/** The `{{1}}` or `{{first_name}}` of a template's text, in order. */
const placeholders = (text: string) => [...new Set([...text.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]!))]

const READ = { readOnlyHint: true, openWorldHint: true } as const
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const

const chatId = z.string().min(5).describe('chat_id from the event: the person’s phone number with country code, or their id')
const messageId = z.string().min(5).describe('The message’s id from the event ("message wamid.…"), whole')

/** Builds the MCP server exposing the WhatsApp tools over the client. */
export function createWhatsAppMcpServer(d: ToolsDeps): McpServer {
  const server = new McpServer({ name: 'whatsapp', version: '0.0.0' })
  const tool = <S extends z.ZodRawShape>(
    name: string,
    description: string,
    inputSchema: S,
    annotations: Obj,
    run: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>,
  ) => {
    // The SDK's generic callback typing doesn't survive this wrapper, hence the casts.
    server.registerTool(name, { description, inputSchema, annotations }, (async (args: unknown) => {
      try {
        return ok(await run(args as z.infer<z.ZodObject<S>>))
      } catch (err) {
        d.logger.warn('whatsapp tool failed', { tool: name, err: errorMessage(err) })
        return { ...ok(failure(err)), isError: true }
      }
    }) as never)
  }
  const inHarness = (name: string) => async () => {
    throw new MpError('not_supported', `${name} only works in the harness`)
  }
  const text = z.string().min(1).describe('Markdown, converted for WhatsApp. Short: people read it on a phone')

  tool(
    'send_message',
    'Send a WhatsApp message to a person. Works only within 24 hours of their last message to this number: later, only an approved template reaches them (send_template). Long texts become several messages. WhatsApp may take a message and fail to deliver it: you then get a message.failed event. Returns { chat_id, message_id, subject }.',
    { chat_id: chatId, text },
    WRITE,
    (a) => sendText(d, a),
  )
  tool(
    'reply',
    'Answer a WhatsApp message (it shows the message it answers). Text as for send_message; the same 24 hours apply.',
    { chat_id: chatId, message_id: messageId, text },
    WRITE,
    (a) => sendText(d, { chat_id: a.chat_id, text: a.text, reply_to: a.message_id }),
  )
  tool(
    'react',
    'React to a person’s WhatsApp message with an emoji (one per message: a new one replaces it).',
    { chat_id: chatId, message_id: messageId, emoji: z.string().min(1).optional().describe('The emoji itself, default 👀') },
    WRITE,
    async (a) => {
      const emoji = a.emoji ?? '👀'
      if (!/\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(emoji))
        throw new ValidationError('emoji is the emoji itself, e.g. 👍')
      await d.client.call(`${d.phoneNumberId}/messages`, {
        method: 'POST',
        body: {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          ...recipient(a.chat_id).to,
          type: 'reaction',
          reaction: { message_id: a.message_id, emoji },
        },
      })
      return { ok: true, emoji }
    },
  )
  tool(
    'list_templates',
    'The approved message templates of this WhatsApp account, with their text and parameters: the only messages that reach someone who hasn’t written in the last 24 hours. Admins write templates in Meta’s dashboard.',
    {},
    READ,
    async () => {
      if (!d.businessAccountId)
        throw new MpError(
          'not_supported',
          'templates need the WhatsApp Business Account ID: an admin adds it on this employee’s page',
        )
      const res = await d.client.call<{ data?: Template[] }>(`${d.businessAccountId}/message_templates`, {
        query: { fields: 'name,language,status,category,parameter_format,components', limit: '200' },
      })
      const templates = (res.data ?? [])
        .filter((t) => t.status === 'APPROVED')
        .map((t) => {
          const body = t.components?.find((c) => c.type?.toUpperCase() === 'BODY')?.text ?? ''
          const header = t.components?.find((c) => c.type?.toUpperCase() === 'HEADER')
          return {
            name: t.name,
            language: t.language,
            category: t.category,
            text: body,
            parameters: placeholders(body),
            // Only text in the body can be filled in here.
            ...(header && (header.format !== 'TEXT' || placeholders(header.text ?? '').length)
              ? { unsupported: 'its header needs a value' }
              : {}),
          }
        })
      return { templates }
    },
  )
  tool(
    'send_template',
    'Send an approved template to a person, also one who hasn’t written in the last 24 hours. Only when someone you work for asked for it, or the person agreed to hear from this number. name, language and parameters are those of list_templates.',
    {
      chat_id: chatId,
      name: z.string().min(1),
      language: z.string().min(2).describe('e.g. en_US'),
      parameters: z
        .record(z.string(), z.string())
        .optional()
        .describe('A value per parameter of its text, by name: { "1": "Ana" } or { "first_name": "Ana" }'),
    },
    WRITE,
    async (a) => {
      const named = Object.entries(a.parameters ?? {})
      const positional = named.every(([k]) => /^\d+$/.test(k))
      if (positional) named.sort(([x], [y]) => Number(x) - Number(y))
      const parameters = named.map(([k, v]) => ({ type: 'text', ...(positional ? {} : { parameter_name: k }), text: v }))
      const { root: _root, ...sent } = await send(
        d,
        { chat_id: a.chat_id, said: `[template ${a.name}]` },
        {
          type: 'template',
          template: {
            name: a.name,
            language: { code: a.language },
            ...(parameters.length ? { components: [{ type: 'body', parameters }] } : {}),
          },
        },
      )
      return sent
    },
  )
  tool(
    'read_messages',
    'Read recent WhatsApp messages from a person, oldest first: those the harness received. WhatsApp gives no history, so not your own messages and nothing from before it was set up.',
    {
      chat_id: chatId,
      since_hours: z.number().min(0.1).max(168).optional().describe('How far back (default 24, max 168)'),
      limit: z.number().int().min(1).max(200).optional().describe('How many, the latest ones (default 50, max 200)'),
    },
    READ,
    inHarness('read_messages'),
  )
  tool(
    'get_file',
    'Save a file someone sent on WhatsApp into your own files, at /whatsapp/<id>-<name>. Events list files as [image: name, whatsapp file <file_id>]; they can be fetched for 7 days. Returns { path, name, mime, size }, plus the text itself for small text files. At most 50 MB.',
    { file_id: z.string().min(1), name: z.string().optional().describe('The file’s name from the event') },
    READ,
    inHarness('get_file'),
  )
  tool(
    'upload_file',
    'Send a file from your filesystem on WhatsApp: an image (png, jpeg, at most 5 MB, shown inline), video (mp4) or audio (at most 16 MB), or a document (pdf, Office files, text; at most 100 MB). path is in your filesystem: /report.pdf, or /work/files/report.pdf as code.run sees it. The same 24 hours as send_message apply. This is an answer on WhatsApp: no separate reply is needed.',
    {
      path: z.string().min(1),
      chat_id: chatId,
      reply_to_message_id: messageId.optional(),
      caption: z.string().max(1024).optional().describe('Text shown with the file (plain text; not with audio)'),
    },
    WRITE,
    inHarness('upload_file'),
  )
  return server
}
