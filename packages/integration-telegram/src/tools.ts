import { errorMessage, isMpError, type Logger, MpError } from '@mp/core'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { type TelegramClient, telegramErrorCode, telegramErrorDescription } from './client.ts'
import { isParseError, markdownToTelegramHtml, splitMessage, TELEGRAM_MAX_TEXT } from './format.ts'
import { type ConversationMap, subjectFor, type TgMessage, TELEGRAM_SYSTEM } from './updates.ts'

type Obj = Record<string, unknown>

const ok = (value: unknown): CallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })

/** Friendlier messages for the Telegram errors the model can act on, matched on Telegram's description. */
const HINTS: [RegExp, string][] = [
  [
    /chat not found/i,
    'no such chat, or the bot is not in it: chat ids come from events (chat_id); a person must message the bot first',
  ],
  [/bot was blocked by the user/i, 'the person blocked the bot: it cannot message them'],
  [/bot is not a member|bot was kicked/i, 'the bot is not a member of this chat: someone must add it'],
  [/not enough rights|have no rights/i, 'the bot lacks the rights for this in the chat: an admin must grant them'],
  [/message to edit not found|message can't be edited/i, 'only messages the bot sent itself, and not too old, can be edited'],
  [/message is not modified/i, 'the new text is the same as the old one'],
  [/message to react not found|message to reply not found|message not found/i, 'no such message in this chat'],
  [
    /REACTION_INVALID|reaction.*not allowed/i,
    'Telegram allows only some emoji as reactions, e.g. 👀 👍 👎 ❤ 🔥 🎉 🤔 👌 🙏 💯 ✍',
  ],
  [/message is too long/i, 'the text is too long: split it'],
  [/message thread not found/i, 'no such forum topic in this chat'],
]

/** The hint for a Telegram error the model can act on, if there is one. */
export const telegramErrorHint = (err: unknown): string | undefined => {
  const d = telegramErrorDescription(err)
  return d ? HINTS.find(([re]) => re.test(d))?.[1] : undefined
}

/** A tool failure: `{ error, message, hint?, retryable? }`. */
export const failure = (err: unknown) => {
  const code = telegramErrorCode(err)
  const hint = telegramErrorHint(err)
  return {
    error: code !== undefined ? `telegram_${code}` : isMpError(err) ? err.code : 'error',
    message: errorMessage(err),
    ...(hint ? { hint } : {}),
    ...(isMpError(err, 'unavailable') ? { retryable: true } : {}),
  }
}

const fail = (err: unknown): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(failure(err)) }],
  isError: true,
})

/** A chat id: a number (negative for groups, `-100…` for supergroups and channels) or a channel's `@username`. */
export const chatId = z
  .union([z.number().int(), z.string().regex(/^(-?\d+|@\w{4,})$/, 'a chat id such as -1000000000001, or @channelname')])
  .describe('Chat id from the event (chat_id), e.g. -1000000000001 for a group or a person’s id for a DM')
const messageId = z.number().int().positive()
const threadId = z
  .number()
  .int()
  .positive()
  .optional()
  .describe('Forum topic id (message_thread_id from the event), to post in that topic')
const format = z
  .enum(['markdown', 'plain'])
  .optional()
  .describe('markdown (default): **bold**, _italic_, `code`, [links](https://…), lists; plain: sent as written')

/** Emoji names models use, as the emoji Telegram takes. Telegram allows only its own set of reactions. */
const EMOJI_NAMES: Record<string, string> = {
  eyes: '👀',
  thumbsup: '👍',
  '+1': '👍',
  thumbsdown: '👎',
  '-1': '👎',
  heart: '❤',
  fire: '🔥',
  tada: '🎉',
  thinking: '🤔',
  thinking_face: '🤔',
  ok_hand: '👌',
  pray: '🙏',
  '100': '💯',
  white_check_mark: '👌',
  heavy_check_mark: '👌',
  writing_hand: '✍',
  clap: '👏',
  grin: '😁',
  handshake: '🤝',
}

/** An emoji, or one of a few names (`eyes`, `thumbsup`, …), as the emoji. */
export const reactionEmoji = (e: string) => EMOJI_NAMES[e.replace(/^:|:$/g, '').toLowerCase()] ?? e

export interface SendInput {
  chat_id: number | string
  text: string
  reply_to_message_id?: number | undefined
  message_thread_id?: number | undefined
  format?: 'markdown' | 'plain' | undefined
  disable_link_preview?: boolean | undefined
}

export interface ToolsDeps {
  client: TelegramClient
  conversations: ConversationMap
  logger: Logger
}

/** The conversation a message the bot sent belongs to, remembered so replies to it land there too. */
export function rememberSent(conversations: ConversationMap, m: TgMessage, replyTo: number | undefined): string {
  const root =
    m.is_topic_message && m.message_thread_id !== undefined
      ? `t${m.message_thread_id}`
      : replyTo !== undefined
        ? (conversations.rootOf(m.chat.id, replyTo) ?? String(replyTo))
        : String(m.message_id)
  conversations.remember(m.chat.id, m.message_id, root, true)
  return root
}

/**
 * Sends a text, split into messages of at most 4096 characters, as HTML converted from Markdown (or plain).
 * A piece Telegram can't parse is sent again as plain text. The first piece replies to `reply_to_message_id`.
 */
export async function sendText(deps: ToolsDeps, a: SendInput) {
  const pieces = a.format === 'plain' ? splitMessage(a.text, TELEGRAM_MAX_TEXT) : splitMessage(a.text)
  const sent: TgMessage[] = []
  for (const [i, piece] of pieces.entries()) {
    const common = {
      chat_id: a.chat_id,
      message_thread_id: a.message_thread_id,
      ...(i === 0 && a.reply_to_message_id !== undefined
        ? { reply_parameters: { message_id: a.reply_to_message_id, allow_sending_without_reply: true } }
        : {}),
      ...(a.disable_link_preview ? { link_preview_options: { is_disabled: true } } : {}),
    }
    let m: TgMessage
    if (a.format === 'plain') m = await deps.client.call<TgMessage>('sendMessage', { ...common, text: piece }, { write: true })
    else
      try {
        m = await deps.client.call<TgMessage>(
          'sendMessage',
          { ...common, text: markdownToTelegramHtml(piece), parse_mode: 'HTML' },
          { write: true },
        )
      } catch (err) {
        if (!isParseError(telegramErrorDescription(err))) throw err
        deps.logger.debug('telegram: markup refused, sent as plain text', { err: errorMessage(err) })
        m = await deps.client.call<TgMessage>('sendMessage', { ...common, text: piece }, { write: true })
      }
    sent.push(m)
  }
  const first = sent[0]!
  const root = rememberSent(deps.conversations, first, a.reply_to_message_id)
  for (const m of sent.slice(1)) deps.conversations.remember(m.chat.id, m.message_id, root, true)
  return {
    chat_id: first.chat.id,
    message_id: first.message_id,
    ...(sent.length > 1 ? { message_ids: sent.map((m) => m.message_id) } : {}),
    ...(first.is_topic_message && first.message_thread_id !== undefined ? { message_thread_id: first.message_thread_id } : {}),
    subject: `${TELEGRAM_SYSTEM}:${subjectFor(first.chat.id, root).id}`,
  }
}

const compactChat = (c: Obj) =>
  Object.fromEntries(
    Object.entries({
      id: c.id,
      type: c.type,
      title: c.title,
      username: c.username,
      first_name: c.first_name,
      last_name: c.last_name,
      description: c.description,
      bio: c.bio,
      is_forum: c.is_forum === true ? true : undefined,
    }).filter(([, v]) => v !== undefined && v !== ''),
  )

const READ = { readOnlyHint: true, openWorldHint: true } as const
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const

/** Builds the MCP server exposing the Telegram tools over `client`. */
export function createTelegramMcpServer(deps: ToolsDeps): McpServer {
  const { client, logger } = deps
  const server = new McpServer({ name: 'telegram', version: '0.0.0' })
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
        logger.warn('telegram tool failed', { tool: name, err: errorMessage(err) })
        return fail(err)
      }
    }) as never)
  }

  const text = z.string().min(1).describe('Message text: Markdown (converted for Telegram) unless format is plain')
  const linkPreview = z.boolean().optional().describe('true: no preview of the first link')

  tool(
    'send_message',
    'Send a message to a Telegram chat: a DM (the person’s chat_id) or a group the bot is in. Text is Markdown (**bold**, _italic_, `code`, ```blocks```, [text](https://…), - lists), converted for Telegram; format: plain sends it as written. Long texts are split into several messages. Pass reply_to_message_id to reply to a message, message_thread_id to post in a forum topic. A bot can only message people who have messaged it first. Returns { chat_id, message_id, subject }.',
    {
      chat_id: chatId,
      text,
      reply_to_message_id: messageId.optional().describe('A message in the chat to reply to'),
      message_thread_id: threadId,
      format,
      disable_link_preview: linkPreview,
    },
    WRITE,
    (a) => sendText(deps, a),
  )
  tool(
    'reply',
    'Reply to a message in a Telegram chat (it shows the message it answers). message_id is the message’s id from the event ("message 42"). Text as for send_message.',
    { chat_id: chatId, message_id: messageId.describe('The message to reply to'), text, message_thread_id: threadId, format },
    WRITE,
    (a) => sendText(deps, { ...a, reply_to_message_id: a.message_id }),
  )
  tool(
    'edit_message',
    'Edit the text of a message the bot sent (other people’s messages can’t be edited). Text as for send_message, at most 4096 characters.',
    { chat_id: chatId, message_id: messageId, text, format },
    WRITE,
    async (a) => {
      if (a.text.length > TELEGRAM_MAX_TEXT)
        throw new MpError('validation', `the text is ${a.text.length} characters; at most ${TELEGRAM_MAX_TEXT}`)
      const params = { chat_id: a.chat_id, message_id: a.message_id }
      try {
        if (a.format === 'plain') await client.call('editMessageText', { ...params, text: a.text }, { write: true })
        else
          await client
            .call('editMessageText', { ...params, text: markdownToTelegramHtml(a.text), parse_mode: 'HTML' }, { write: true })
            .catch(async (err) => {
              if (!isParseError(telegramErrorDescription(err))) throw err
              await client.call('editMessageText', { ...params, text: a.text }, { write: true })
            })
      } catch (err) {
        if (/message is not modified/i.test(telegramErrorDescription(err) ?? '')) return { ...params, unchanged: true }
        throw err
      }
      return params
    },
  )
  tool(
    'react',
    'React to a message with an emoji. Telegram allows only its own set of reaction emoji (👀 👍 👎 ❤ 🔥 🎉 🤔 👌 🙏 💯 ✍ and some more); names like eyes or thumbsup work too. A bot has one reaction per message: a new one replaces it.',
    {
      chat_id: chatId,
      message_id: messageId,
      emoji: z.string().min(1).optional().describe('The emoji (default 👀), or a name such as eyes, thumbsup, tada'),
    },
    WRITE,
    async (a) => {
      const emoji = reactionEmoji(a.emoji ?? '👀')
      await client.call(
        'setMessageReaction',
        { chat_id: a.chat_id, message_id: a.message_id, reaction: [{ type: 'emoji', emoji }] },
        { write: true },
      )
      return { ok: true, emoji }
    },
  )
  tool('unreact', 'Remove the bot’s reaction from a message.', { chat_id: chatId, message_id: messageId }, WRITE, async (a) => {
    await client.call('setMessageReaction', { chat_id: a.chat_id, message_id: a.message_id, reaction: [] }, { write: true })
    return { ok: true }
  })
  tool(
    'get_chat',
    'Look up a chat or a person by chat id: title or name, @username, type (private, group, supergroup, channel), description or bio, whether it has forum topics. A person is found only if they have messaged the bot.',
    { chat_id: chatId },
    READ,
    async (a) => compactChat((await client.call<Obj>('getChat', { chat_id: a.chat_id })) ?? {}),
  )
  tool(
    'read_messages',
    'Read recent messages of a Telegram chat, oldest first. Telegram bots cannot fetch chat history, so these are the messages the harness received through the bot’s webhook (in groups: only what the bot sees, all messages when its privacy mode is off, otherwise mentions, replies to it and commands), not the bot’s own messages and nothing from before it was set up. Pass message_thread_id for one forum topic.',
    {
      chat_id: chatId,
      message_thread_id: threadId,
      since_hours: z.number().min(0.1).max(168).optional().describe('How far back (default 24, max 168)'),
      limit: z.number().int().min(1).max(200).optional().describe('How many, the latest ones (default 50, max 200)'),
    },
    READ,
    // The harness reads them from its own stored events; this server has none.
    async () => {
      throw new MpError(
        'not_supported',
        'read_messages only works in the harness, which reads the stored events: the Bot API has no chat history',
      )
    },
  )
  tool(
    'get_file',
    'Save a file someone sent in Telegram into your own files, at /telegram/<id>-<name>. Events list files as [photo: name, telegram file <file_id>]. Returns { path, name, mime, size }, plus the text itself for small text files. Then use image.view { path } for images, fs.read, or code.run (/work/files/telegram/…). At most 20 MB (Telegram’s limit for bots).',
    {
      file_id: z.string().min(1).describe('The telegram file id from the event'),
      name: z.string().optional().describe('The file’s name from the event, kept for the saved file'),
    },
    READ,
    // Called directly (outside the harness), it only reads the file's metadata: the harness does the download.
    async (a) => {
      const f = (await client.call<Obj>('getFile', { file_id: a.file_id })) ?? {}
      return Object.fromEntries(
        Object.entries({ file_id: f.file_id, file_unique_id: f.file_unique_id, size: f.file_size }).filter(
          ([, v]) => v !== undefined,
        ),
      )
    },
  )
  tool(
    'upload_file',
    'The way to share an image or file in Telegram (never upload it to another file host and post a link). Sends a file from your filesystem: an image (shown inline, e.g. a chart code.run saved or an env.screenshot) or any other file (a report, a log). path is in your filesystem: /report.png, /work/files/report.png (as code.run sees it) or /shared/<owner>/… for files shared with you. caption is posted with it (at most 1024 characters). At most 50 MB (images 10 MB). Returns { chat_id, message_id, subject }. This is an answer in Telegram: no separate reply is needed.',
    {
      path: z.string().min(1).describe('The file in your filesystem, e.g. /report/revenue.png'),
      chat_id: chatId,
      reply_to_message_id: messageId.optional().describe('A message to reply to'),
      message_thread_id: threadId,
      caption: z.string().max(1024).optional().describe('Text posted with the file (plain text)'),
    },
    WRITE,
    // The harness does the upload, reading the file from the employee's own files. This server has no files to read.
    async () => {
      throw new MpError(
        'not_supported',
        "upload_file only works in the harness, which reads the file from the employee's files: this MCP server has no file store",
      )
    },
  )
  return server
}
