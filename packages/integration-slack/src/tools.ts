import { type Clock, errorMessage, isMpError, type Logger, MpError, systemClock } from '@mp/core'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import {
  ASK_FIELD_TYPES,
  type AskButton,
  type AskField,
  type AskFieldType,
  buildAskBlocks,
  MAX_FIELDS,
  parseBlocks,
  validateAsk,
} from './blocks.ts'
import { type SlackClient, type SlackResponse, slackErrorCode, slackErrorMessages } from './client.ts'
import { fileInfo } from './files.ts'
import { messageText, type SlackMessage, sharedOf } from './events.ts'
import { toSlackMrkdwn } from './mrkdwn.ts'

type Obj = Record<string, unknown>

const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined)
const num = (v: unknown) => (typeof v === 'number' ? v : undefined)
const compact = <T extends Obj>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== false))

/** A message as the model sees it. */
export function compactMessage(m: Obj) {
  const reactions = Array.isArray(m.reactions)
    ? (m.reactions as Obj[]).map((r) => ({ name: str(r.name), count: num(r.count) }))
    : undefined
  const files = Array.isArray(m.files)
    ? (m.files as Obj[]).filter((f) => str(f.id)).map((f) => compact({ id: str(f.id), name: str(f.name) }))
    : undefined
  // A forwarded or shared message lives in `attachments`: without it the model sees an empty message.
  const shared = sharedOf(m as SlackMessage)
  return compact({
    ts: str(m.ts),
    user: str(m.user),
    bot_id: str(m.bot_id),
    subtype: str(m.subtype),
    text: messageText(m as SlackMessage),
    shared: shared.length ? shared : undefined,
    thread_ts: str(m.thread_ts),
    reply_count: num(m.reply_count) || undefined,
    reactions: reactions?.length ? reactions : undefined,
    files: files?.length ? files : undefined,
    edited: m.edited ? true : undefined,
  })
}

/** A user as the model sees it. */
export function compactUser(u: Obj) {
  const profile = (u.profile ?? {}) as Obj
  return compact({
    id: str(u.id),
    name: str(u.name),
    real_name: str(u.real_name) ?? str(profile.real_name),
    display_name: str(profile.display_name),
    email: str(profile.email),
    title: str(profile.title),
    tz: str(u.tz),
    is_bot: u.is_bot === true || undefined,
    deleted: u.deleted === true || undefined,
  })
}

const compactChannel = (c: Obj) =>
  compact({
    id: str(c.id),
    name: str(c.name),
    is_private: c.is_private === true || undefined,
    is_member: c.is_member === true,
    topic: str((c.topic as Obj | undefined)?.value),
    purpose: str((c.purpose as Obj | undefined)?.value),
    members: num(c.num_members),
  })

const nextCursor = (r: SlackResponse) => str((r.response_metadata as Obj | undefined)?.next_cursor) ?? null

const ok = (value: unknown): CallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })

/** Friendlier messages for the Slack errors the model can act on. */
const HINTS: Record<string, string> = {
  not_in_channel: 'the app is not a member of this channel; ask someone to invite it (/invite @app)',
  channel_not_found: 'no such channel, or the app cannot see it; use list_channels for ids',
  thread_not_found: 'no such thread; thread_ts must be the ts of the thread root message',
  invalid_thread_ts: 'no such thread; thread_ts must be the ts of the thread root message',
  message_not_found: 'no such message in this channel',
  invalid_cursor:
    'cursor must be the next_cursor of the previous page of this same read (same channel or thread), as returned; leave it out to start from the first page',
  cant_update_message: 'only messages the app posted itself can be updated',
  users_not_found: 'no user with that email',
  user_not_found: 'no such user',
  is_archived: 'the channel is archived',
  msg_too_long: 'the text is too long; split it into several messages',
  invalid_name: 'unknown emoji name',
  invalid_blocks: 'Slack rejected the blocks: check each against the Block Kit reference (https://docs.slack.dev/block-kit/)',
  invalid_blocks_format: 'blocks must be a JSON array of block objects',
}

/** The hint for a Slack error code the model can act on, if there is one. */
export const slackErrorHint = (code: string | undefined): string | undefined => (code ? HINTS[code] : undefined)

const fail = (err: unknown): CallToolResult => {
  const code = slackErrorCode(err)
  const body: Obj = { error: code ?? (isMpError(err) ? err.code : 'error'), message: errorMessage(err) }
  if (code && HINTS[code]) body.hint = HINTS[code]
  // Slack's own explanation, e.g. which block of invalid_blocks failed and why.
  const details = slackErrorMessages(err)
  if (details) body.slack_messages = details
  if (isMpError(err, 'unavailable')) body.retryable = true
  return { content: [{ type: 'text', text: JSON.stringify(body) }], isError: true }
}

const channel = z.string().min(1).describe('Channel id, e.g. C0123ABCD (a DM id from open_dm works too)')
const ts = z.string().min(1).describe('Message timestamp id, e.g. 1712345678.123456')
const limit = (max: number, def: number) =>
  z.number().int().min(1).max(max).optional().describe(`How many to return (default ${def}, max ${max})`)
/** list_channels: the most pages of conversations.list one call reads to find the app's channels. */
const LIST_PAGES = 10
const cursor = z.string().optional().describe('next_cursor from the previous page')
const userId = z.string().regex(/^[UW][A-Z0-9]+$/, 'a Slack user id, e.g. U0123ABCD')
/** search: how far back it reads by default and at most, and the most Slack calls one search makes. */
const SEARCH_HOURS = 24
const SEARCH_MAX_HOURS = 24 * 7
const SEARCH_CALLS = 200
/** search: how much further back it looks for threads that started earlier but got replies within since_hours. */
const SEARCH_THREAD_LOOKBACK_HOURS = 24 * 7
/** search: Slack calls one search has in flight at once (channels and threads are read in parallel). */
export const SEARCH_CONCURRENCY = 4
/** search: how long a channel's history and a thread's replies, once read, serve the next searches. */
export const SEARCH_CACHE_MS = 60_000
/** search: the most threads' replies kept. */
const SEARCH_CACHE_THREADS = 5000

/**
 * What searches read, kept for `SEARCH_CACHE_MS` so the next search (another word, another author: code mode makes
 * several in a row) doesn't read the same channels again. A channel's history is topped up with what was posted
 * since; a thread's replies are reused only while its root's latest_reply is unchanged.
 */
export interface SearchCache {
  /** Top-level messages of a channel from `oldest` on, newest first, read at `at`. */
  history: Map<string, { oldest: string; at: number; messages: Obj[] }>
  /** Replies of a thread (`<channel>:<root ts>`) from `oldest` on, read at `at` when the root's latest reply was `latest`. */
  replies: Map<string, { oldest: string; at: number; latest: string | undefined; messages: Obj[] }>
}

export const searchCache = (): SearchCache => ({ history: new Map(), replies: new Map() })

/** Runs at most `n` of the functions given to it at once. */
function limiter(n: number) {
  let active = 0
  const waiting: (() => void)[] = []
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= n) await new Promise<void>((resolve) => waiting.push(resolve))
    active++
    try {
      return await fn()
    } finally {
      active--
      waiting.shift()?.()
    }
  }
}
const emoji = z.string().min(1).describe('Emoji name without colons, e.g. eyes or white_check_mark')

const READ = { readOnlyHint: true, openWorldHint: true } as const
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const

/** Lowercased words of a query; a quoted "phrase" is one word. */
const queryWords = (q: string) =>
  [...q.toLowerCase().matchAll(/"([^"]+)"|(\S+)/g)].map((m) => (m[1] ?? m[2])!.trim()).filter((w) => w.length > 0)

/** Builds the MCP server exposing the Slack tools over `client`. */
export function createSlackMcpServer(
  client: SlackClient,
  logger: Logger,
  clock: Clock = systemClock,
  cache: SearchCache = searchCache(),
): McpServer {
  const server = new McpServer({ name: 'slack', version: '0.0.0' })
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
        // An error the model can act on (it gets a hint) is a refused call, not a fault: the runner logs it as a failed
        // call already. Live, reading a channel the app wasn't in logged a warning.
        const code = slackErrorCode(err)
        if (code && HINTS[code]) logger.debug('slack refused the call', { tool: name, code })
        else logger.warn('slack tool failed', { tool: name, err: errorMessage(err) })
        return fail(err)
      }
    }) as never)
  }

  // Slack's own link previews: left to Slack unless asked (https://docs.slack.dev/messaging/unfurling-links-in-messages).
  const unfurl = {
    unfurl_links: z.boolean().optional().describe('false: no previews of links to pages (GitLab, Sentry, Slack messages, …)'),
    unfurl_media: z.boolean().optional().describe('false: no previews of links to images and videos'),
  }
  type Unfurl = { unfurl_links?: boolean | undefined; unfurl_media?: boolean | undefined }
  const unfurlParams = (a: Unfurl) => ({ unfurl_links: a.unfurl_links, unfurl_media: a.unfurl_media })

  const post = async (args: { channel: string; text: string; thread_ts?: string | undefined } & Unfurl) => {
    const r = await client.call(
      'chat.postMessage',
      { channel: args.channel, text: toSlackMrkdwn(args.text), thread_ts: args.thread_ts, mrkdwn: true, ...unfurlParams(args) },
      { write: true, json: true },
    )
    return compact({ channel: str(r.channel), ts: str(r.ts), thread_ts: args.thread_ts })
  }

  tool(
    'post_message',
    'Post a message in a Slack channel or DM. Text is Slack mrkdwn (*bold*, _italic_, `code`, <@U123> mentions, <https://x|links>); common Markdown (**bold**, [text](url), - lists, # headings) is converted. To tag someone, write <@U123> with their Slack user id, the one shown after their name in messages ("Ana (slack U123)"): a plain "@Ana" or "@Ana (slack U123)" tags nobody. Several people can share a name, so take the id from the message they wrote or were mentioned in, or look them up with directory.find_contact (handles slack:U…); never guess it. Pass thread_ts to post inside a thread. Pass unfurl_links: false and unfurl_media: false for no link previews. Returns the new message ts.',
    {
      channel,
      text: z.string().min(1).describe('Message text (mrkdwn)'),
      thread_ts: ts.optional().describe('Thread root ts, to reply in a thread'),
      ...unfurl,
    },
    WRITE,
    post,
  )
  tool(
    'reply',
    'Reply in a Slack thread. thread_ts is the ts of the thread root message (the subject of a Slack event is slack:<channel>/<thread_ts>). Text as for post_message: mrkdwn, mention people as <@U123>; unfurl_links and unfurl_media as for post_message.',
    { channel, thread_ts: ts.describe('Thread root ts'), text: z.string().min(1).describe('Reply text (mrkdwn)'), ...unfurl },
    WRITE,
    post,
  )
  tool(
    'read_channel',
    'Read recent messages of a channel, newest first. Messages with reply_count have a thread: read it with read_thread.',
    {
      channel,
      limit: limit(200, 20),
      cursor,
      oldest: ts.optional().describe('Only messages after this ts'),
      latest: ts.optional().describe('Only messages before this ts'),
    },
    READ,
    async (a) => {
      const r = await client.call('conversations.history', {
        channel: a.channel,
        limit: a.limit ?? 20,
        cursor: a.cursor,
        oldest: a.oldest,
        latest: a.latest,
      })
      return { messages: ((r.messages as Obj[]) ?? []).map(compactMessage), next_cursor: nextCursor(r) }
    },
  )
  tool(
    'read_thread',
    'Read a thread: the root message first, then replies in order.',
    { channel, thread_ts: ts.describe('Thread root ts'), limit: limit(200, 50), cursor },
    READ,
    async (a) => {
      const r = await client.call('conversations.replies', {
        channel: a.channel,
        ts: a.thread_ts,
        limit: a.limit ?? 50,
        cursor: a.cursor,
      })
      return { messages: ((r.messages as Obj[]) ?? []).map(compactMessage), next_cursor: nextCursor(r) }
    },
  )
  tool(
    'react',
    'Add an emoji reaction to a message, e.g. eyes to show you are on it.',
    { channel, ts, name: emoji },
    WRITE,
    async (a) => {
      const name = a.name.replace(/^:|:$/g, '')
      try {
        await client.call('reactions.add', { channel: a.channel, timestamp: a.ts, name }, { write: true, json: true })
        return { ok: true }
      } catch (err) {
        if (slackErrorCode(err) === 'already_reacted') return { ok: true, already: true }
        throw err
      }
    },
  )
  tool('unreact', 'Remove an emoji reaction the app added to a message.', { channel, ts, name: emoji }, WRITE, async (a) => {
    const name = a.name.replace(/^:|:$/g, '')
    try {
      await client.call('reactions.remove', { channel: a.channel, timestamp: a.ts, name }, { write: true, json: true })
      return { ok: true }
    } catch (err) {
      if (slackErrorCode(err) === 'no_reaction') return { ok: true, already: true }
      throw err
    }
  })
  tool(
    'lookup_user',
    'Look up a Slack user by id (U…) or by email. Returns name, real name, email, title and time zone.',
    { user: z.string().optional().describe('User id, e.g. U0123ABCD'), email: z.string().optional().describe('Email address') },
    READ,
    async (a) => {
      if (!a.user === !a.email) throw new Error('pass exactly one of user or email')
      const r = a.user
        ? await client.call('users.info', { user: a.user })
        : await client.call('users.lookupByEmail', { email: a.email })
      return compactUser((r.user ?? {}) as Obj)
    },
  )
  tool(
    'open_dm',
    'Open (or find) a direct message with one user, or a group DM with up to 8 users. Returns the channel id to use with post_message.',
    {
      user: z.string().optional().describe('User id for a 1:1 DM'),
      users: z.array(z.string().min(1)).min(1).max(8).optional().describe('User ids for a group DM'),
    },
    WRITE,
    async (a) => {
      const users = [...(a.user ? [a.user] : []), ...(a.users ?? [])]
      if (!users.length) throw new Error('pass user or users')
      const r = await client.call(
        'conversations.open',
        { users: [...new Set(users)].join(','), return_im: true },
        { write: true, json: true },
      )
      return { channel: str((r.channel as Obj | undefined)?.id) }
    },
  )
  tool(
    'list_channels',
    'List public and private channels, with ids. By default only channels the app is a member of (it can read and post only there). A page may be short; keep paging while next_cursor is set.',
    {
      member_only: z.boolean().optional().describe('Only channels the app is in (default true)'),
      limit: limit(1000, 200),
      cursor,
    },
    READ,
    async (a) => {
      const memberOnly = a.member_only ?? true
      const want = a.limit ?? 200
      const channels: ReturnType<typeof compactChannel>[] = []
      // Filtering to the app's channels can leave a page empty with more to come, which reads as "in no
      // channels": keep reading pages (up to LIST_PAGES) until some match or the list ends.
      let next: string | null | undefined = a.cursor
      for (let page = 0; page < LIST_PAGES; page++) {
        const r = await client.call('conversations.list', {
          types: 'public_channel,private_channel',
          exclude_archived: true,
          limit: want,
          cursor: next ?? undefined,
        })
        for (const c of (r.channels as Obj[]) ?? []) if (!memberOnly || c.is_member === true) channels.push(compactChannel(c))
        next = nextCursor(r)
        if (!next || channels.length >= want) break
      }
      return { channels, next_cursor: next }
    },
  )
  tool(
    'search',
    `Search recent messages in the channels the app is in (not DMs), thread replies included: by words, author and who is mentioned. Reads the last since_hours (default ${SEARCH_HOURS}, max ${SEARCH_MAX_HOURS}) of each channel, and the replies posted in that time to threads started up to a week before it. Give at least one of query, from, mentions. Returns matches newest first, each with channel, channel_name, ts and thread_ts (read_thread for the conversation); truncated: true means it stopped early. Searching every channel for a week takes a while: when you know where or when, pass channels (ids from list_channels) and a small since_hours. Several searches in a row reuse what the first one read (for a minute), so try other words freely.`,
    {
      query: z.string().optional().describe('Words that must all appear, any case; "quoted phrase" for an exact phrase'),
      from: userId.optional().describe('Only messages by this Slack user id (U…)'),
      mentions: userId.optional().describe('Only messages that tag this Slack user id (<@U…>)'),
      channels: z.array(z.string().min(1)).optional().describe('Only these channel ids (default: every channel the app is in)'),
      since_hours: z.number().min(0.1).max(SEARCH_MAX_HOURS).optional().describe(`How far back (default ${SEARCH_HOURS})`),
      limit: limit(200, 50),
    },
    READ,
    async (a) => {
      const words = queryWords(a.query ?? '')
      if (!words.length && !a.from && !a.mentions) throw new MpError('validation', 'give query, from or mentions')
      const want = a.limit ?? 50
      const since = clock.now() - (a.since_hours ?? SEARCH_HOURS) * 3600_000
      const oldest = (since / 1000).toFixed(6)
      // Roots are read further back: a thread started earlier can have replies within the window.
      const rootsOldest = ((since - SEARCH_THREAD_LOOKBACK_HOURS * 3600_000) / 1000).toFixed(6)
      let calls = 0
      let truncated = false
      const limit = limiter(SEARCH_CONCURRENCY)
      const slack = (method: string, params: Obj) =>
        limit(async () => {
          if (calls >= SEARCH_CALLS) {
            truncated = true
            return null
          }
          calls++
          return client.call(method, params)
        })
      const now = clock.now()
      for (const [k, v] of cache.history) if (now - v.at >= SEARCH_CACHE_MS) cache.history.delete(k)
      for (const [k, v] of cache.replies) if (now - v.at >= SEARCH_CACHE_MS) cache.replies.delete(k)

      /** Pages of conversations.history from `from` on (exclusive), newest first; null when the budget ran out. */
      const historySince = async (channel: string, from: string): Promise<Obj[] | null> => {
        const out: Obj[] = []
        let next: string | null | undefined
        do {
          const r = await slack('conversations.history', { channel, oldest: from, limit: 200, cursor: next ?? undefined })
          if (!r) return null
          out.push(...((r.messages as Obj[]) ?? []))
          next = nextCursor(r)
        } while (next)
        return out
      }
      /** A channel's top-level messages since `from`: from the cache (topped up with newer ones) or read whole. */
      const rootsOf = async (channel: string, from: string): Promise<Obj[]> => {
        const hit = cache.history.get(channel)
        if (hit && hit.oldest <= from) {
          const newest = hit.messages.reduce((t, m) => (str(m.ts) && str(m.ts)! > t ? str(m.ts)! : t), hit.oldest)
          const fresh = await historySince(channel, newest)
          if (fresh) {
            const seen = new Set(hit.messages.map((m) => m.ts))
            hit.messages = [...fresh.filter((m) => !seen.has(m.ts)), ...hit.messages]
          }
          return hit.messages.filter((m) => str(m.ts) !== undefined && str(m.ts)! > from)
        }
        const roots = await historySince(channel, from)
        if (!roots) return []
        cache.history.set(channel, { oldest: from, at: now, messages: roots })
        return roots
      }
      /** A thread's replies since `from` (the root left out), from the cache while its latest reply is the same. */
      const repliesOf = async (channel: string, root: Obj, from: string): Promise<Obj[] | null> => {
        const key = `${channel}:${str(root.ts)}`
        const latest = str(root.latest_reply)
        const hit = cache.replies.get(key)
        if (hit && hit.oldest <= from && hit.latest === latest) return hit.messages
        const r = await slack('conversations.replies', { channel, ts: root.ts, oldest: from, limit: 1000 })
        if (!r) return null
        const messages = ((r.messages as Obj[]) ?? []).filter((m) => m.ts !== root.ts)
        if (cache.replies.size >= SEARCH_CACHE_THREADS) cache.replies.delete(cache.replies.keys().next().value!)
        cache.replies.set(key, { oldest: from, at: now, latest, messages })
        return messages
      }

      // The channels to read: the given ones, or every channel the app is in.
      const channels: { id: string; name?: string | undefined }[] = (a.channels ?? []).map((id) => ({ id }))
      if (!channels.length) {
        let next: string | null | undefined
        do {
          const r = await slack('conversations.list', {
            types: 'public_channel,private_channel',
            exclude_archived: true,
            limit: 1000,
            cursor: next ?? undefined,
          })
          if (!r) break
          for (const c of (r.channels as Obj[]) ?? [])
            if (c.is_member === true && str(c.id)) channels.push({ id: str(c.id)!, name: str(c.name) })
          next = nextCursor(r)
        } while (next)
      }

      const matches = (m: Obj) => {
        const text = typeof m.text === 'string' ? m.text : ''
        const lower = text.toLowerCase()
        if (a.from && m.user !== a.from) return false
        if (a.mentions && !new RegExp(`<@${a.mentions}(\\|[^>]*)?>`).test(text)) return false
        return words.every((w) => lower.includes(w))
      }
      // Channels (and their threads) are read in parallel, SEARCH_CONCURRENCY calls at a time; the results are put
      // together in channel order, so they're the same as reading one channel after another.
      const perChannel = await Promise.all(
        channels.map(async (ch) => {
          const found: Obj[] = []
          try {
            const roots = await rootsOf(ch.id, rootsOldest)
            // A thread with no reply in the window has nothing to find (without latest_reply, read it anyway).
            const threads = roots.filter((root) => {
              if (!num(root.reply_count) || !str(root.ts)) return false
              const latest = str(root.latest_reply)
              return !(latest ? latest < oldest : str(root.ts)! < oldest)
            })
            const replies = await Promise.all(threads.map((root) => repliesOf(ch.id, root, oldest)))
            const all = [...roots, ...replies.flatMap((r) => r ?? [])]
            for (const m of all)
              if (str(m.ts)! >= oldest && matches(m)) found.push({ channel: ch.id, channel_name: ch.name, ...compactMessage(m) })
            return { found }
          } catch (err) {
            // One channel the app can't read doesn't spoil the search.
            return { found, skipped: { channel: ch.id, error: slackErrorCode(err) ?? errorMessage(err) } }
          }
        }),
      )
      const found = perChannel.flatMap((c) => c.found)
      const skipped = perChannel.flatMap((c) => (c.skipped ? [c.skipped] : []))
      found.sort((x, y) => (String(x.ts) < String(y.ts) ? 1 : -1))
      return compact({
        messages: found.slice(0, want).map((m) => compact(m)),
        total: found.length,
        channels_searched: channels.length,
        skipped: skipped.length ? skipped : undefined,
        truncated: truncated || found.length > want,
      })
    },
  )
  tool(
    'ask',
    'Ask a question with inputs in Slack: a message with a form (text, multiline, select, multiselect, checkboxes, radio, date, number) and buttons (default one "Submit"). Use it when you need structured answers or a choice (e.g. an approval with Approve / Reject buttons). The first person to press a button answers: the message turns read-only, and the answer comes back to this session as an interaction.answered event with { values: { fieldId: value }, button, answeredBy }. To wait for it in this run, call sessions.wait with delivery: true (and a timeoutSeconds); otherwise end your turn and the answer starts your next run here. Returns { channel, ts, interactionId }.',
    {
      channel,
      thread_ts: ts.optional().describe('Thread root ts, to ask inside a thread'),
      text: z.string().min(1).describe('The question (mrkdwn), also the notification fallback. At most 3000 characters.'),
      fields: z
        .array(
          z.object({
            id: z.string().describe('Key of the value in the answer: letters, digits, _ or -'),
            label: z.string().describe('Shown above the input'),
            type: z.enum(ASK_FIELD_TYPES as [AskFieldType, ...AskFieldType[]]),
            options: z
              .array(z.object({ value: z.string(), label: z.string() }))
              .optional()
              .describe(
                'For select, multiselect (at most 100), checkboxes and radio (at most 10). Labels at most 75 characters.',
              ),
            optional: z.boolean().optional().describe('May be left empty (default: required)'),
            placeholder: z.string().optional().describe('Hint inside the input, at most 150 characters'),
            initial: z
              .union([z.string(), z.number(), z.array(z.string())])
              .optional()
              .describe('Pre-filled value: text, an option value, option values, YYYY-MM-DD, or a number'),
          }),
        )
        .min(1)
        .describe(`The inputs, at most ${MAX_FIELDS}`),
      buttons: z
        .array(
          z.object({
            id: z.string().describe('Reported as `button` in the answer'),
            label: z.string(),
            style: z.enum(['primary', 'danger']).optional(),
          }),
        )
        .optional()
        .describe('Default: one "Submit" button. At most 25.'),
      allow_multiple: z
        .boolean()
        .optional()
        .describe('Collect an answer from everyone who submits (the form stays), instead of the first one only'),
    },
    WRITE,
    async (a) => {
      const spec = validateAsk({ text: a.text, fields: a.fields as AskField[], buttons: a.buttons as AskButton[] | undefined })
      const r = await client.call(
        'chat.postMessage',
        { channel: a.channel, text: spec.text, blocks: buildAskBlocks(spec), thread_ts: a.thread_ts, mrkdwn: true },
        { write: true, json: true },
      )
      const posted = str(r.ts)
      const at = str(r.channel) ?? a.channel
      // `ask` is what the harness stores the interaction from (it adds `interactionId` and drops this part).
      return compact({
        channel: at,
        ts: posted,
        thread_ts: a.thread_ts,
        ask: {
          text: spec.text,
          fields: spec.fields,
          buttons: spec.buttons,
          ...(a.allow_multiple ? { allowMultiple: true } : {}),
        },
      })
    },
  )
  tool(
    'post_blocks',
    'Post a message built from Slack Block Kit blocks (https://docs.slack.dev/block-kit/): an array of 1 to 50 block objects, e.g. sections, dividers, context, images. text is the notification fallback. Buttons posted this way are not tracked: for questions, use ask. Pass unfurl_links: false and unfurl_media: false for no link previews. Returns the new message ts.',
    {
      channel,
      thread_ts: ts.optional().describe('Thread root ts, to post inside a thread'),
      text: z.string().min(1).describe('Fallback text for notifications and screen readers (mrkdwn)'),
      blocks: z
        .union([z.array(z.record(z.string(), z.unknown())), z.string()])
        .describe('The blocks, as a JSON array (or its JSON text)'),
      ...unfurl,
    },
    WRITE,
    async (a) => {
      const blocks = parseBlocks(a.blocks)
      const r = await client.call(
        'chat.postMessage',
        { channel: a.channel, text: a.text, blocks, thread_ts: a.thread_ts, mrkdwn: true, ...unfurlParams(a) },
        { write: true, json: true },
      )
      return compact({ channel: str(r.channel), ts: str(r.ts), thread_ts: a.thread_ts })
    },
  )
  tool(
    'get_file',
    'Save a file someone shared in Slack into your own files, at /slack/<file id>-<name>. Slack events and messages list files as [file: name, slack file F…]. Returns { path, name, mime, size }, plus the text itself for small text files. Then use image.view { path } for images, fs.read, or code.run (/work/files/slack/…). At most 25 MB.',
    { file_id: z.string().min(1).describe('The Slack file id, e.g. F0123ABCD') },
    READ,
    // Called directly (outside the harness), it only reads the file's metadata: the harness does the download.
    async (a) => {
      const { url: _url, ...info } = await fileInfo(client, a.file_id)
      return info
    },
  )
  tool(
    'upload_file',
    'The way to share an image or file in Slack (never upload it to another file host and post a link). Shares a file from your filesystem: an image (shown inline, e.g. a chart code.run saved or an env.screenshot) or any other file (a report, a log). path is in your filesystem: /report.png, /work/files/report.png (as code.run sees it) or /shared/<owner>/… for files shared with you. Pass thread_ts to post inside a thread; comment is posted with the file as its message. At most 25 MB. Returns { fileId, channel, thread_ts, permalink }. This is an answer in Slack: no separate reply is needed.',
    {
      path: z.string().min(1).describe('The file in your filesystem, e.g. /report/revenue.png'),
      channel,
      thread_ts: ts.optional().describe('Thread root ts, to share inside a thread'),
      title: z.string().optional().describe('Title shown on the file (default: its name)'),
      comment: z.string().optional().describe('Message posted with the file (mrkdwn)'),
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
  tool(
    'update_message',
    "Edit a message the app posted earlier (other people's messages can't be edited).",
    { channel, ts, text: z.string().min(1).describe('New text (mrkdwn)') },
    WRITE,
    async (a) => {
      const r = await client.call(
        'chat.update',
        { channel: a.channel, ts: a.ts, text: toSlackMrkdwn(a.text) },
        { write: true, json: true },
      )
      return { channel: str(r.channel), ts: str(r.ts) }
    },
  )
  return server
}
