import type { ApiEntry, AssistantContent, EventEntryContent, ToolResultContent } from '@mp/api'

/**
 * Chat messages in a session's history: a Slack or Telegram message that reached the session (an event entry)
 * and one the employee posted (a successful post, reply, edit, upload or reaction tool call), read back out
 * of the history so the session page can show them as a conversation instead of raw text and JSON.
 *
 * The event text is the one the model read (`renderEvent` in @mp/router, after the integration's mapping and
 * the names filled in): `[source type subject; from …; time]` and then `Slack #general (…) Ana (slack U1): hi`.
 * Anything that doesn't parse stays the plain entry it was.
 */

export type ChatPlatform = 'slack' | 'telegram'

export interface ChatFile {
  name: string
  /** The platform's file id (incoming). */
  id?: string
  /** The path in the employee's files (an upload). */
  path?: string
}

export interface ChatShared {
  author?: string
  text: string
  link?: string
}

export interface ChatMessage {
  platform: ChatPlatform
  /** `in`: someone wrote it; `out`: the employee posted it. */
  direction: 'in' | 'out'
  kind: 'message' | 'reaction'
  /** Who wrote it (incoming). `id` is the platform's user id. */
  author?: { name?: string; id?: string }
  /** The conversation: its id (`C…`, `D…`, a Telegram chat id) and how it reads (`#billing`, `DM`). */
  channel: { id?: string; label: string; dm: boolean }
  /** Messages of one thread (or one DM conversation) share it: `slack:C1/1700000000.000100`, `slack:D1`. */
  threadKey: string
  /** Whether it was written inside a thread (a reply), not at the conversation's top level. */
  inThread: boolean
  /** Its own id: Slack's ts, Telegram's message id. */
  ts?: string
  /** The text, in its platform's markup. */
  text: string
  format: 'mrkdwn' | 'markdown' | 'plain'
  files: ChatFile[]
  shared: ChatShared[]
  edited?: boolean
  /** A reaction: the emoji (Slack's name, or Telegram's emoji) and the message it's on. */
  reaction?: { emoji: string; ts?: string }
  /** The text was cut for the model. */
  truncated?: boolean
  /** Event header facts (incoming): when it arrived (as the model read it) and who it's from in words. */
  at?: string
  from?: string
  trusted?: boolean
  expectedToAct?: boolean
  /** A link that opens it (an upload's permalink). */
  link?: string
}

// ── incoming: event entries ──

export interface EventHeader {
  source: string
  type: string
  /** `slack:C1/1700000000.000100`, `thread chn_…` or empty. */
  subject?: { system: string; id: string }
  from?: string
  at?: string
  /** The line itself, for the raw view. */
  line: string
  body: string
  truncated: boolean
}

const HEAD = /^\[(\S+) (\S+)( [^;\]\n]+)?((?:; [^;\]\n]*)*)\]\n?/
const TIME = /^\w{3} \d{4}-\d\d-\d\d \d\d:\d\d UTC$/
const TRUNCATED = /\n… \(truncated, \d+ more characters\)$/

/** Splits an event entry's text into its header (`[source type subject; from; time]`) and body. */
export function parseEventHeader(text: string): EventHeader | null {
  const m = HEAD.exec(text)
  if (!m) return null
  const subjectText = (m[3] ?? '').trim()
  const sm = /^(?:thread (\S+)|([\w-]+):(\S+))$/.exec(subjectText)
  const subject = sm ? (sm[1] ? { system: 'mp', id: sm[1] } : { system: sm[2]!, id: sm[3]! }) : undefined
  const parts = (m[4] ?? '')
    .split('; ')
    .map((p) => p.trim())
    .filter(Boolean)
  const at = parts.find((p) => TIME.test(p))
  const from = parts.find((p) => p.startsWith('from '))
  let body = text.slice(m[0].length)
  const truncated = TRUNCATED.test(body)
  if (truncated) body = body.replace(TRUNCATED, '')
  return {
    source: m[1]!,
    type: m[2]!,
    ...(subject ? { subject } : {}),
    ...(from ? { from } : {}),
    ...(at ? { at } : {}),
    line: m[0].trimEnd(),
    body,
    truncated,
  }
}

const isSlack = (source: string) => /(^|:)slack$/.test(source)
const isTelegram = (source: string) => /(^|:)telegram$/.test(source)

/** `Ana Novak (slack U0ANA)`, `U0ANA`, `B0BOT`, `someone`. */
function slackWho(who: string): { name?: string; id?: string } {
  const named = /^(.+?) \((?:slack )?([UWB][A-Z0-9]+)\)$/.exec(who)
  if (named) return { name: named[1]!, id: named[2]! }
  if (/^[UWB][A-Z0-9]+$/.test(who)) return { id: who }
  if (who === 'someone') return {}
  return { name: who }
}

const SLACK_FILE = / \[file: ([^\]\n]*), slack file (F[A-Z0-9]+)\]/g
const SLACK_SHARED = / \[shared message(?: from ([^\]\n]*?))?(?: \((https?:[^)\s]+)\))?: "([\s\S]*?)"\]/g

/** Takes the `[file: …]` and `[shared message …]` notes off a Slack body. */
function slackExtras(body: string): { text: string; files: ChatFile[]; shared: ChatShared[] } {
  const files: ChatFile[] = []
  const shared: ChatShared[] = []
  let text = body.replace(SLACK_SHARED, (_all, author: string | undefined, link: string | undefined, quoted: string) => {
    shared.push({ ...(author ? { author } : {}), text: quoted, ...(link ? { link } : {}) })
    return ''
  })
  text = text.replace(SLACK_FILE, (_all, name: string, id: string) => {
    files.push({ name: name.trim() || id, id })
    return ''
  })
  return { text, files, shared }
}

const SLACK_WHERE = /^Slack (DM|group DM [A-Z0-9]+|#\S+)/
const SLACK_THREAD_BARE = /^ \((?:message ts ([\d.]+), )?reply in thread ([\d.]+)\)/
const SLACK_THREAD_ROOT =
  /^ \((?:message ts ([\d.]+), )?reply in thread ([\d.]+), started by .+?: "[\s\S]*?"(?: \[file: [^\]]*\])*\)(?= )/

function slackFromEvent(h: EventHeader, c: EventEntryContent): ChatMessage | null {
  const where = SLACK_WHERE.exec(h.body)
  if (!where) return null
  let rest = h.body.slice(where[0].length)
  let ts: string | undefined
  let threadTs: string | undefined
  const thread = SLACK_THREAD_BARE.exec(rest) ?? SLACK_THREAD_ROOT.exec(rest)
  if (thread) {
    ts = thread[1]
    threadTs = thread[2]
    rest = rest.slice(thread[0].length)
  }
  const place = where[1]!
  const dm = place === 'DM'
  const [subjectChannel, subjectTs] = h.subject?.system === 'slack' ? h.subject.id.split('/') : []
  const channelId = subjectChannel || (/^group DM ([A-Z0-9]+)$/.exec(place)?.[1] ?? undefined)
  const label = dm ? 'DM' : place.startsWith('group DM') ? 'Group DM' : place
  const root = threadTs ?? subjectTs
  const base = {
    platform: 'slack' as const,
    direction: 'in' as const,
    channel: { ...(channelId ? { id: channelId } : {}), label, dm },
    threadKey: dm && !threadTs ? `slack:${channelId ?? 'dm'}` : `slack:${channelId ?? place}/${root ?? ''}`,
    inThread: !!threadTs,
    format: 'mrkdwn' as const,
    ...(h.at ? { at: h.at } : {}),
    ...(h.from ? { from: h.from } : {}),
    trusted: c.trusted,
    expectedToAct: c.expectedToAct,
    ...(h.truncated ? { truncated: true } : {}),
  }
  if (h.type === 'reaction.added') {
    const r = /^ (.+?) reacted :([^:\s]+): to message ([\d.]+)$/.exec(rest)
    if (!r) return null
    return {
      ...base,
      kind: 'reaction',
      author: slackWho(r[1]!),
      text: '',
      files: [],
      shared: [],
      reaction: { emoji: r[2]!, ts: r[3]! },
    }
  }
  if (!/^message\.(direct|mentioned|replied|posted|edited)$/.test(h.type) && h.type !== 'app_mention') return null
  const edited = h.type === 'message.edited'
  const said = (edited ? /^ (.+?) edited: ([\s\S]*)$/ : /^ (.+?): ([\s\S]*)$/).exec(rest)
  if (!said) return null
  const extras = slackExtras(said[2]!)
  return {
    ...base,
    kind: 'message',
    author: slackWho(said[1]!),
    ts: ts ?? (threadTs ? undefined : subjectTs),
    text: extras.text,
    files: extras.files,
    shared: extras.shared,
    ...(edited ? { edited: true } : {}),
  }
}

/** `Ana Lima (@ana, telegram 1234)`, `Ana Lima (telegram 1234) [bot]`, `"Team chat"`, `someone`. */
function telegramWho(who: string): { name?: string; id?: string } {
  const m = /^(.+?) \((?:@[\w]+, )?telegram (-?\d+)\)(?: \[bot\])?$/.exec(who)
  if (m) return { name: m[1]!, id: m[2]! }
  if (who === 'someone') return {}
  return { name: who.replace(/^"|"$/g, '') }
}

const TELEGRAM_HEAD =
  /^Telegram (DM|channel "[^"\n]*"|group (?:"[^"\n]*"|-?\d+)(?:, topic (?:"[^"\n]*"|\d+))?) \(message (\d+)(, reply to message \d+ by .+?(?:: "[\s\S]*?")?)?\) /
const TELEGRAM_FILE = / \[(\w+): ([^\]\n]*), telegram file ([^\]\n]+)\]/g

function telegramFromEvent(h: EventHeader, c: EventEntryContent): ChatMessage | null {
  if (!/^message\.(direct|mentioned|replied|posted|edited)$/.test(h.type)) return null
  const head = TELEGRAM_HEAD.exec(h.body)
  if (!head) return null
  const edited = h.type === 'message.edited'
  const said = (edited ? /^(.+?) edited: ([\s\S]*)$/ : /^(.+?): ([\s\S]*)$/).exec(h.body.slice(head[0].length))
  if (!said) return null
  const place = head[1]!
  const dm = place === 'DM'
  const [chat, root] = h.subject?.system === 'telegram' ? h.subject.id.split('/') : []
  const files: ChatFile[] = []
  const shared: ChatShared[] = []
  const text = said[2]!
    .replace(/ \[forwarded from ([^\]\n]+)\]$/, (_all, from: string) => {
      shared.push({ text: `Forwarded from ${from}` })
      return ''
    })
    .replace(TELEGRAM_FILE, (_all, _kind: string, name: string, id: string) => {
      files.push({ name: name.trim() || id, id })
      return ''
    })
  return {
    platform: 'telegram',
    direction: 'in',
    kind: 'message',
    author: telegramWho(said[1]!),
    channel: { ...(chat ? { id: chat } : {}), label: dm ? 'DM' : place.replace(/^(channel|group) /, '').replace(/"/g, ''), dm },
    threadKey: dm ? `telegram:${chat ?? 'dm'}` : `telegram:${chat ?? place}/${root ?? ''}`,
    inThread: !!head[3],
    ts: head[2]!,
    text,
    format: 'plain',
    files,
    shared,
    ...(edited ? { edited: true } : {}),
    ...(h.at ? { at: h.at } : {}),
    ...(h.from ? { from: h.from } : {}),
    trusted: c.trusted,
    expectedToAct: c.expectedToAct,
    ...(h.truncated ? { truncated: true } : {}),
  }
}

/** The chat message an event entry carries, or null when it isn't one (or its text doesn't parse). */
export function chatMessageFromEvent(content: EventEntryContent): ChatMessage | null {
  if (typeof content?.text !== 'string') return null
  const slack = isSlack(content.source)
  const telegram = isTelegram(content.source)
  if (!slack && !telegram) return null
  const h = parseEventHeader(content.text)
  if (!h) return null
  return slack ? slackFromEvent(h, content) : telegramFromEvent(h, content)
}

// ── outgoing: tool calls ──

const TOOL = /^mcp\.(slack|telegram)\.(\w+)$/

const str = (v: unknown) => (typeof v === 'string' && v ? v : typeof v === 'number' ? String(v) : undefined)

/** A tool result's output as an object: MCP results arrive as JSON text. */
export function outputObject(output: unknown): Record<string, unknown> {
  let v = output
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v)
    } catch {
      return {}
    }
  }
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1) || path

/** Whether a call posts to chat (the tools `chatMessageFromCall` turns into messages). */
export const isChatTool = (name: string) => {
  const m = TOOL.exec(name)
  if (!m) return false
  return m[1] === 'slack' ? SLACK_POSTING.has(m[2]!) : TELEGRAM_POSTING.has(m[2]!)
}
const SLACK_POSTING = new Set(['post_message', 'reply', 'post_blocks', 'update_message', 'upload_file', 'react'])
const TELEGRAM_POSTING = new Set(['send_message', 'reply', 'edit_message', 'upload_file', 'react'])

/**
 * The message a successful posting call made, or null: not a posting tool, still running, failed (it stays a
 * tool call with its error), or arguments that don't read.
 */
export function chatMessageFromCall(call: { name: string; arguments: string }, result?: ApiEntry): ChatMessage | null {
  const m = TOOL.exec(call.name)
  if (!m || !isChatTool(call.name)) return null
  if (!result) return null
  if (result.kind === 'tool_result' && (result.content as unknown as ToolResultContent).isError) return null
  if (result.kind !== 'tool_result' && result.kind !== 'pointer') return null
  const args = outputObject(call.arguments)
  const out = result.kind === 'tool_result' ? outputObject((result.content as unknown as ToolResultContent).output) : {}
  return m[1] === 'slack' ? slackFromCall(m[2]!, args, out) : telegramFromCall(m[2]!, args, out)
}

function slackFromCall(tool: string, a: Record<string, unknown>, out: Record<string, unknown>): ChatMessage | null {
  const channel = str(a.channel) ?? str(out.channel)
  if (!channel) return null
  const dm = channel.startsWith('D')
  const threadTs = str(a.thread_ts)
  const ts = tool === 'update_message' || tool === 'react' ? str(a.ts) : str(out.ts)
  const base = {
    platform: 'slack' as const,
    direction: 'out' as const,
    channel: { id: channel, label: dm ? 'DM' : `#${channel}`, dm },
    threadKey: threadTs ? `slack:${channel}/${threadTs}` : dm ? `slack:${channel}` : `slack:${channel}/${ts ?? ''}`,
    inThread: !!threadTs,
    format: 'mrkdwn' as const,
    shared: [],
    ...(ts ? { ts } : {}),
  }
  switch (tool) {
    case 'post_message':
    case 'reply':
    case 'post_blocks':
    case 'update_message': {
      const text = str(a.text)
      if (!text) return null
      return { ...base, kind: 'message', text, files: [], ...(tool === 'update_message' ? { edited: true } : {}) }
    }
    case 'upload_file': {
      const path = str(a.path)
      if (!path) return null
      const link = str(out.permalink)
      return {
        ...base,
        kind: 'message',
        text: str(a.comment) ?? '',
        files: [{ name: str(a.title) ?? baseName(path), path, ...(str(out.fileId) ? { id: str(out.fileId)! } : {}) }],
        ...(link && /^https:\/\//.test(link) ? { link } : {}),
      }
    }
    case 'react': {
      const emoji = str(a.name)
      if (!emoji) return null
      return {
        ...base,
        kind: 'reaction',
        text: '',
        files: [],
        reaction: { emoji: emoji.replace(/^:|:$/g, ''), ...(ts ? { ts } : {}) },
      }
    }
    default:
      return null
  }
}

function telegramFromCall(tool: string, a: Record<string, unknown>, out: Record<string, unknown>): ChatMessage | null {
  const chat = str(a.chat_id) ?? str(out.chat_id)
  if (!chat) return null
  // Private chats have positive ids; groups and channels negative ones.
  const dm = /^\d+$/.test(chat)
  const subject = str(out.subject)?.replace(/^telegram:/, '')
  const ts = tool === 'edit_message' || tool === 'react' ? str(a.message_id) : str(out.message_id)
  const inThread = !!(str(a.reply_to_message_id) ?? (tool === 'reply' ? str(a.message_id) : undefined))
  const base = {
    platform: 'telegram' as const,
    direction: 'out' as const,
    channel: { id: chat, label: dm ? 'DM' : chat, dm },
    threadKey: dm ? `telegram:${chat}` : `telegram:${subject ?? chat}`,
    inThread,
    format: 'markdown' as const,
    shared: [],
    ...(ts ? { ts } : {}),
  }
  switch (tool) {
    case 'send_message':
    case 'reply':
    case 'edit_message': {
      const text = str(a.text)
      if (!text) return null
      return { ...base, kind: 'message', text, files: [], ...(tool === 'edit_message' ? { edited: true } : {}) }
    }
    case 'upload_file': {
      const path = str(a.path)
      if (!path) return null
      return { ...base, kind: 'message', text: str(a.caption) ?? '', files: [{ name: baseName(path), path }] }
    }
    case 'react': {
      const emoji = str(a.emoji)
      if (!emoji) return null
      return { ...base, kind: 'reaction', text: '', files: [], reaction: { emoji, ...(ts ? { ts } : {}) } }
    }
    default:
      return null
  }
}

// ── the conversation across a history ──

export interface ChatReaction {
  emoji: string
  /** Who reacted: the employee (`out`) or a person (their name). */
  by: string
  direction: 'in' | 'out'
}

export interface ChatPlan {
  /** Messages by event entry id or tool call id. */
  messages: Map<string, ChatMessage>
  /** Whether the message continues the one before it in the history (same thread): it's drawn as part of it. */
  continues: Set<string>
  /** Reactions on a message, by `<threadKey's platform>:<channel>/<ts>`. */
  reactions: Map<string, ChatReaction[]>
  /** Names seen in the history by platform user id (`slack:U1` → `Ana Novak`), for mentions. */
  names: Map<string, string>
  /** Channel labels by id (`C1` → `#billing`), from the incoming messages. */
  channels: Map<string, string>
  /** Thread keys that have replies in a thread: their first message is a thread's root. */
  threaded: Set<string>
}

/** The key reactions are kept under for a message. */
export const messageKey = (m: Pick<ChatMessage, 'platform' | 'channel'>, ts: string) =>
  `${m.platform}:${m.channel.id ?? ''}/${ts}`

/**
 * Reads the chat messages out of a history (items as the timeline pairs them: an entry, and for an assistant
 * entry the results of its calls), in order: which entries and calls are messages, which continue the thread
 * of the message before them, the reactions on each message, and the names and channel names seen.
 */
export function planChat(items: { entry: ApiEntry; results?: Map<string, ApiEntry> }[]): ChatPlan {
  const plan: ChatPlan = {
    messages: new Map(),
    continues: new Set(),
    reactions: new Map(),
    names: new Map(),
    channels: new Map(),
    threaded: new Set(),
  }
  const ordered: [string, ChatMessage][] = []
  for (const it of items) {
    const e = it.entry
    if (e.kind === 'event') {
      const m = chatMessageFromEvent(e.content as unknown as EventEntryContent)
      if (m) ordered.push([e.id, m])
    } else if (e.kind === 'assistant') {
      for (const call of (e.content as unknown as AssistantContent).toolCalls ?? []) {
        const m = chatMessageFromCall(call, it.results?.get(call.id))
        if (m) ordered.push([call.id, m])
      }
    }
  }
  // Channel names and people's names, from what came in.
  for (const [, m] of ordered) {
    if (m.direction === 'in' && m.channel.id && !m.channel.dm && !/^#[A-Z0-9]+$/.test(m.channel.label))
      plan.channels.set(m.channel.id, m.channel.label)
    if (m.author?.id && m.author.name) plan.names.set(`${m.platform}:${m.author.id}`, m.author.name)
    for (const [, name, id] of m.text.matchAll(/@([^@()\n<>]{1,60}?) \(slack ([UW][A-Z0-9]+)\)/g))
      plan.names.set(`slack:${id}`, name!)
  }
  // Where each message sits, by its ts: an edit or a reaction joins the thread of the message it's on.
  const threadOfTs = new Map<string, string>()
  let prevKey: string | undefined
  for (const [id, m] of ordered) {
    if (m.direction === 'out' && m.channel.id && !m.channel.dm && plan.channels.has(m.channel.id))
      m.channel = { ...m.channel, label: plan.channels.get(m.channel.id)! }
    const target = m.reaction?.ts ?? m.ts
    const known = (m.edited || m.kind === 'reaction') && target ? threadOfTs.get(messageKey(m, target)) : undefined
    if (known) m.threadKey = known
    if (m.kind === 'reaction' && m.reaction?.ts) {
      const key = messageKey(m, m.reaction.ts)
      const by = m.direction === 'out' ? 'you' : (m.author?.name ?? m.author?.id ?? 'someone')
      plan.reactions.set(key, [...(plan.reactions.get(key) ?? []), { emoji: m.reaction.emoji, by, direction: m.direction }])
    }
    if (m.ts && !m.edited && m.kind === 'message') threadOfTs.set(messageKey(m, m.ts), m.threadKey)
    if (m.inThread) plan.threaded.add(m.threadKey)
    if (prevKey === m.threadKey) plan.continues.add(id)
    prevKey = m.threadKey
    plan.messages.set(id, m)
  }
  return plan
}
