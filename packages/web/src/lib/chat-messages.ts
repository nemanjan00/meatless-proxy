import type { ApiEntry, AssistantContent, ChatAttachment, EventEntryContent, Message, ToolResultContent } from '@mp/api'

/**
 * Chat messages in a session's history: a Slack or Telegram message that reached the session (an event entry)
 * and one the employee posted (a successful post, reply, edit, upload or reaction tool call), read back out
 * of the history so the session page can show them as a conversation instead of raw text and JSON.
 *
 * The event text is the one the model read (`renderEvent` in @mp/router, after the integration's mapping and
 * the names filled in): `[source type subject; from …; time]` and then `Slack #general (…) Ana (slack U1): hi`.
 * Anything that doesn't parse stays the plain entry it was.
 *
 * Harness chat (source `chat`) is read the same way: its event text is `#channel: text` and image or file lines,
 * without the author, so the page loads the threads (`thread`) and matches each message to its record for who
 * wrote it, its attachments and reactions. A message another session sent (`sessions.message`, e.g. forwarded by
 * a router) and a question the dashboard assistant asked an employee (`assistant.ask_employee`) read as chat too.
 */

export type ChatPlatform = 'slack' | 'telegram' | 'whatsapp' | 'chat' | 'session'

export interface ChatFile {
  name: string
  /** The platform's file id (incoming). */
  id?: string
  /** The path in the employee's files (an upload). */
  path?: string
  /** A harness chat attachment's id (`att_…`): it can be shown. */
  attachmentId?: string
  image?: boolean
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
  /**
   * Who wrote it (incoming). `id` is the platform's user id (a contact, employee or session id in harness
   * chat, with `kind`); `agentFor`: a local agent's person; `handle`: an employee's chat handle.
   */
  author?: { name?: string; id?: string; kind?: 'person' | 'employee' | 'session'; handle?: string; agentFor?: string }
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
  /** Harness chat: the thread, the message's record (once loaded) and the reactions on it. */
  chat?: {
    threadId: string
    channelName?: string
    channelId?: string
    record?: Message
    attachments?: ChatAttachment[]
    reactions?: ChatReaction[]
  }
  /** A message from another session: forwarded by a router (`forwarded`) or sent to this one. */
  relay?: { from: string; forwarded: boolean }
  /** A question the dashboard assistant asked an employee, and its answer when it came. */
  ask?: { employee: { id?: string; name: string }; answer?: string }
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
const isWhatsApp = (source: string) => /(^|:)whatsapp$/.test(source)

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

const WHATSAPP_HEAD =
  /^WhatsApp DM \(message (\S+?)(, reply to message \S+?(?: by you)?(?:: "[\s\S]*?")?)?\) (.+?) \(whatsapp ([\w.]+)\)( edited)?: /
const WHATSAPP_FILE = / \[(\w+): ([^\]\n]*), whatsapp file ([^\]\n]+)\]/g

function whatsappFromEvent(h: EventHeader, c: EventEntryContent): ChatMessage | null {
  if (!/^message\.(direct|edited)$/.test(h.type)) return null
  const head = WHATSAPP_HEAD.exec(h.body)
  if (!head) return null
  const files: ChatFile[] = []
  const shared: ChatShared[] = []
  const text = h.body
    .slice(head[0].length)
    .replace(/ \[forwarded\]$/, () => {
      shared.push({ text: 'Forwarded' })
      return ''
    })
    .replace(WHATSAPP_FILE, (_all, _kind: string, name: string, id: string) => {
      files.push({ name: name.trim() || id, id })
      return ''
    })
  return {
    platform: 'whatsapp',
    direction: 'in',
    kind: 'message',
    author: { ...(head[3] !== 'someone' ? { name: head[3]! } : {}), id: head[4]! },
    channel: { id: head[4]!, label: 'DM', dm: true },
    threadKey: `whatsapp:${head[4]}`,
    inThread: !!head[2],
    ts: head[1]!,
    text,
    format: 'plain',
    files,
    shared,
    ...(head[5] ? { edited: true } : {}),
    ...(h.at ? { at: h.at } : {}),
    ...(h.from ? { from: h.from } : {}),
    trusted: c.trusted,
    expectedToAct: c.expectedToAct,
    ...(h.truncated ? { truncated: true } : {}),
  }
}

// ── harness chat and session messages ──

/** `[image: chart.png 800x600, attachment att_…: "…"]`, `[file: notes.txt 1.2 KB text/plain, attachment att_…]`. */
const CHAT_ATTACHMENT = /^\[(image|file): (.*?), attachment (att_[0-9A-Za-z]+)(?:\]|: )/
const CHAT_CLIPPED = /… \[\d+ more characters: chat\.read for the rest\]$/

/** Who an event is from, in the header's words (`from a person`, `from AI employee Bo`, …). */
function chatWho(from: string | undefined): ChatMessage['author'] {
  if (!from) return {}
  if (from === 'from a person') return { kind: 'person' }
  if (from === 'from another AI session') return { kind: 'session' }
  const emp = /^from AI employee (.+)$/.exec(from)
  if (emp) return { kind: 'employee', name: emp[1]! }
  const agent = /^from another AI agent \((.+?)(?:, on behalf of (.+))?\)$/.exec(from)
  if (agent) return { kind: 'person', name: agent[1]!, ...(agent[2] ? { agentFor: agent[2] } : {}) }
  return {}
}

/** A DM channel's name: the harness names them `dm-…`. */
const isDmName = (name: string | undefined) => !!name && /^dm-/.test(name)

function harnessChatFromEvent(h: EventHeader, c: EventEntryContent): ChatMessage | null {
  const threadId = h.subject?.system === 'mp' ? h.subject.id : undefined
  if (!threadId) return null
  const edited = h.type === 'message.edited'
  if (!edited && !/^message\.(posted|replied|direct|mentioned)$/.test(h.type)) return null
  let body = h.body
  let channelName: string | undefined
  if (edited) {
    if (!body.startsWith('message.edited: ')) return null
    body = body.slice('message.edited: '.length)
  } else {
    const line = /^#([^\n:]+): ?/.exec(body)
    if (!line) return null
    channelName = line[1]!
    body = body.slice(line[0].length)
  }
  // Attachment lines come last, one per file.
  const lines = body.split('\n')
  const files: ChatFile[] = []
  while (lines.length) {
    const a = CHAT_ATTACHMENT.exec(lines.at(-1)!)
    if (!a) break
    lines.pop()
    const image = a[1] === 'image'
    const name = image ? a[2]!.replace(/ \d+x\d+$/, '') : a[2]!.replace(/ [\d.]+ \w+ \S+$/, '')
    files.unshift({ name, attachmentId: a[3]!, image })
  }
  let text = lines.join('\n')
  const clipped = CHAT_CLIPPED.test(text)
  if (clipped) text = text.replace(CHAT_CLIPPED, '…')
  const top = h.type !== 'message.replied' && !edited
  const dm = isDmName(channelName)
  return {
    platform: 'chat',
    direction: 'in',
    kind: 'message',
    author: chatWho(h.from),
    channel: { label: dm ? 'DM' : channelName ? `#${channelName}` : 'Chat', dm },
    threadKey: `chat:${threadId}`,
    inThread: h.type === 'message.replied',
    // A top-level message is its own thread's root: the thread id is its id.
    ...(top ? { ts: threadId } : {}),
    text,
    format: 'markdown',
    files,
    shared: [],
    ...(edited ? { edited: true } : {}),
    ...(h.at ? { at: h.at } : {}),
    ...(h.from ? { from: h.from } : {}),
    trusted: c.trusted,
    expectedToAct: c.expectedToAct,
    ...(clipped || h.truncated ? { truncated: true } : {}),
    chat: { threadId, ...(channelName ? { channelName } : {}) },
  }
}

const RELAY =
  /^(Forwarded by|Message from) (@[\w.-]+#[\w.-]+)(?:, your router\.[^\n]*| \(reply with sessions\.message to [^)\n]*\):?)\n([\s\S]*)$/

/** A message another session sent this one (`sessions.message`), e.g. a router handing work on. */
function relayFromEvent(h: EventHeader, c: EventEntryContent): ChatMessage | null {
  if (h.type !== 'session.message') return null
  const m = RELAY.exec(h.body)
  if (!m) return null
  const forwarded = m[1] === 'Forwarded by'
  return {
    platform: 'session',
    direction: 'in',
    kind: 'message',
    author: { name: m[2]!, kind: 'session' },
    channel: { label: forwarded ? 'Forwarded' : 'Session message', dm: false },
    threadKey: `session:${m[2]}`,
    inThread: false,
    text: m[3]!,
    format: 'markdown',
    files: [],
    shared: [],
    ...(h.at ? { at: h.at } : {}),
    trusted: c.trusted,
    expectedToAct: c.expectedToAct,
    ...(h.truncated ? { truncated: true } : {}),
    relay: { from: m[2]!, forwarded },
  }
}

/** The chat message an event entry carries, or null when it isn't one (or its text doesn't parse). */
export function chatMessageFromEvent(content: EventEntryContent): ChatMessage | null {
  if (typeof content?.text !== 'string') return null
  const slack = isSlack(content.source)
  const telegram = isTelegram(content.source)
  const whatsapp = isWhatsApp(content.source)
  const harness = content.source === 'chat'
  const session = content.source === 'session'
  if (!slack && !telegram && !whatsapp && !harness && !session) return null
  const h = parseEventHeader(content.text)
  if (!h) return null
  if (harness) return harnessChatFromEvent(h, content)
  if (session) return relayFromEvent(h, content)
  if (whatsapp) return whatsappFromEvent(h, content)
  return slack ? slackFromEvent(h, content) : telegramFromEvent(h, content)
}

// ── outgoing: tool calls ──

const TOOL = /^mcp\.(slack|telegram|whatsapp)\.(\w+)$/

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

/**
 * A tool's harness name from the name the model called it by: models call tools by their provider names, where the
 * dots are `__` (`mcp__slack__post_message` → `mcp.slack.post_message`, `git__read_file` → `git.read_file`). An MCP
 * tool's own name may hold `__` too (`mcp__acme-crm__db__query` → `mcp.acme-crm.db__query`): only the server's is a dot.
 */
export function harnessToolName(name: string): string {
  if (name.includes('.') || !name.includes('__')) return name
  const parts = name.split('__')
  if (parts[0] === 'mcp' && parts.length >= 3) return `mcp.${parts[1]}.${parts.slice(2).join('__')}`
  return `${parts[0]}.${parts.slice(1).join('__')}`
}

/** Whether a call posts to chat (the tools `chatMessageFromCall` turns into messages). */
export const isChatTool = (raw: string) => {
  const m = TOOL.exec(harnessToolName(raw))
  if (!m) return false
  return POSTING[m[1]!]!.has(m[2]!)
}
const SLACK_POSTING = new Set(['post_message', 'reply', 'post_blocks', 'update_message', 'upload_file', 'react'])
const TELEGRAM_POSTING = new Set(['send_message', 'reply', 'edit_message', 'upload_file', 'react'])
const POSTING: Record<string, ReadonlySet<string>> = {
  slack: SLACK_POSTING,
  telegram: TELEGRAM_POSTING,
  whatsapp: new Set(['send_message', 'reply', 'upload_file', 'react']),
}

/**
 * The message a successful posting call made, or null: not a posting tool, still running, failed (it stays a
 * tool call with its error), or arguments that don't read.
 */
export function chatMessageFromCall(call: { name: string; arguments: string }, result?: ApiEntry): ChatMessage | null {
  const name = harnessToolName(call.name)
  const m = TOOL.exec(name)
  const harness = HARNESS_TOOL.exec(name)
  if (!harness && (!m || !isChatTool(name))) return null
  if (!result) return null
  if (result.kind === 'tool_result' && (result.content as unknown as ToolResultContent).isError) return null
  if (result.kind !== 'tool_result' && result.kind !== 'pointer') return null
  const args = outputObject(call.arguments)
  const out = result.kind === 'tool_result' ? outputObject((result.content as unknown as ToolResultContent).output) : {}
  if (harness) return harnessFromCall(harness[1]!, args, out)
  if (m![1] === 'slack') return slackFromCall(m![2]!, args, out)
  return telegramFromCall(m![2]!, args, out, m![1] as 'telegram' | 'whatsapp')
}

/** Harness chat's posting tools (@mp/stdlib tools/chat.ts) and the dashboard assistant's question to an employee. */
const HARNESS_TOOL = /^(chat\.post|chat\.reply|chat\.invite|chat\.edit|chat\.react|assistant\.ask_employee)$/

const pathsOf = (v: unknown): ChatFile[] =>
  (Array.isArray(v) ? v : [])
    .map((f) => (typeof f === 'string' ? f : str((f as { path?: unknown } | null)?.path)))
    .filter((p): p is string => !!p)
    .map((path) => ({ name: baseName(path), path }))

function harnessFromCall(tool: string, a: Record<string, unknown>, out: Record<string, unknown>): ChatMessage | null {
  // A repeat that wasn't posted again.
  if (out.duplicate === true) return null
  if (tool === 'assistant.ask_employee') {
    const question = str(out.question) ?? str(a.question)
    const threadId = str(out.threadId)
    const emp = (out.employee ?? {}) as { id?: unknown; name?: unknown }
    if (!question || !threadId) return null
    const path = str(out.path)
    return {
      platform: 'chat',
      direction: 'out',
      kind: 'message',
      channel: { ...(str(out.channelId) ? { id: str(out.channelId)! } : {}), label: 'DM', dm: true },
      threadKey: `chat:${threadId}`,
      inThread: false,
      text: question,
      format: 'markdown',
      files: [],
      shared: [],
      ...(path?.startsWith('/chat/') ? { link: path } : {}),
      chat: { threadId, ...(str(out.channelId) ? { channelId: str(out.channelId)! } : {}) },
      ask: {
        employee: { ...(str(emp.id) ? { id: str(emp.id)! } : {}), name: str(emp.name) ?? str(a.employee) ?? 'an employee' },
        ...(str(out.answer) ? { answer: str(out.answer)! } : {}),
      },
    }
  }
  const channelName = (str(a.channel) ?? str(out.channel))?.replace(/^#/, '')
  const dm = isDmName(channelName)
  const threadId = str(out.threadId) ?? (tool === 'chat.reply' || tool === 'chat.invite' ? str(a.threadId) : undefined)
  const messageId = tool === 'chat.edit' || tool === 'chat.react' ? str(a.messageId) : str(out.messageId)
  const base = {
    platform: 'chat' as const,
    direction: 'out' as const,
    channel: { label: dm ? 'DM' : channelName ? `#${channelName}` : 'Chat', dm },
    threadKey: threadId ? `chat:${threadId}` : `chat:msg:${messageId ?? ''}`,
    inThread: tool === 'chat.reply' || tool === 'chat.invite' || (tool === 'chat.post' && !!str(a.threadId)),
    format: 'markdown' as const,
    shared: [],
    ...(messageId ? { ts: messageId } : {}),
    ...(threadId ? { chat: { threadId, ...(channelName ? { channelName } : {}) } } : {}),
  }
  switch (tool) {
    case 'chat.post':
    case 'chat.reply':
    case 'chat.invite': {
      const files = pathsOf(a.attachments)
      const invited = Array.isArray(out.invited) ? out.invited.filter((x): x is string => typeof x === 'string') : []
      const text = [invited.join(' '), str(a.text) ?? ''].filter(Boolean).join(' ')
      if (!text && !files.length) return null
      return { ...base, kind: 'message', text, files }
    }
    case 'chat.edit': {
      const text = str(a.text)
      if (!text) return null
      return { ...base, kind: 'message', text, files: [], edited: true }
    }
    case 'chat.react': {
      const emoji = str(a.emoji)
      if (!emoji || !messageId) return null
      return { ...base, kind: 'reaction', text: '', files: [], reaction: { emoji, ts: messageId } }
    }
    default:
      return null
  }
}

/** The harness chat threads a history is about: from its chat events and its chat calls' results. */
export function chatThreadIds(entries: ApiEntry[]): string[] {
  const ids = new Set<string>()
  for (const e of entries) {
    if (e.kind === 'event') {
      const c = e.content as unknown as EventEntryContent
      if (c?.source !== 'chat' || typeof c.text !== 'string') continue
      const h = parseEventHeader(c.text)
      if (h?.subject?.system === 'mp' && /^msg_/.test(h.subject.id)) ids.add(h.subject.id)
    } else if (e.kind === 'tool_result') {
      const c = e.content as unknown as ToolResultContent
      if (!HARNESS_TOOL.test(c.name) || c.isError) continue
      const t = str(outputObject(c.output).threadId)
      if (t) ids.add(t)
    }
  }
  return [...ids]
}

/** What the page loaded about harness chat: threads (root first, then replies) and channels by id. */
export interface ChatRecords {
  threads?: ReadonlyMap<string, Message[]>
  channels?: ReadonlyMap<string, { name: string; dm: boolean }>
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim()

/** Matches the harness chat messages to their records: who wrote them, attachments, reactions, the channel. */
function matchChatRecords(ordered: [string, ChatMessage][], recs: ChatRecords): void {
  const used = new Set<string>()
  const names = new Map<string, string>()
  for (const list of recs.threads?.values() ?? []) for (const r of list) names.set(r.data.author.id, r.data.author.name)
  for (const [, m] of ordered) {
    if (m.platform !== 'chat' || !m.chat) continue
    const list = recs.threads?.get(m.chat.threadId)
    let rec: Message | undefined
    if (list) {
      if (m.ts) rec = list.find((r) => r.id === m.ts)
      else if (m.direction === 'in') {
        const text = norm(m.text.replace(/…$/, ''))
        rec = list.find(
          (r) =>
            !used.has(r.id) &&
            (m.inThread ? r.data.threadId : !r.data.threadId) &&
            (norm(r.data.text) === text || (!!text && norm(r.data.text).startsWith(text))),
        )
      }
    }
    const root = list?.[0]
    const channelId = rec?.data.channelId ?? root?.data.channelId ?? m.chat.channelId
    const channel = channelId ? recs.channels?.get(channelId) : undefined
    if (channelId) {
      m.chat.channelId = channelId
      m.channel = { ...m.channel, id: channelId }
    }
    if (channel) m.channel = { ...m.channel, label: channel.dm ? 'DM' : `#${channel.name}`, dm: channel.dm }
    if (!rec) continue
    used.add(rec.id)
    m.chat.record = rec
    if (m.kind === 'message') m.ts = rec.id
    if (m.direction === 'in') {
      const a = rec.data.author
      m.author = {
        name: a.name,
        id: a.id,
        kind: a.type,
        ...(a.handle ? { handle: a.handle } : {}),
        ...(a.agentFor ? { agentFor: a.agentFor } : {}),
      }
      // The event text was cut for the model; the record has all of it.
      if (m.truncated) {
        m.text = rec.data.text
        m.truncated = false
      }
    }
    if (rec.data.attachments?.length) m.chat.attachments = rec.data.attachments
    const reactions = Object.entries(rec.data.reactions ?? {}).flatMap(([emoji, refs]) =>
      refs.map((r) => ({
        emoji,
        by: names.get(r.id) ?? (r.kind === 'contact' ? 'someone' : 'an employee'),
        direction: (r.kind === 'contact' ? 'in' : 'out') as 'in' | 'out',
      })),
    )
    if (reactions.length) m.chat.reactions = reactions
  }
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

/** A Telegram or WhatsApp call: their tools take the same arguments. */
function telegramFromCall(
  tool: string,
  a: Record<string, unknown>,
  out: Record<string, unknown>,
  platform: 'telegram' | 'whatsapp',
): ChatMessage | null {
  const chat = str(a.chat_id) ?? str(out.chat_id)
  if (!chat) return null
  // On Telegram, private chats have positive ids; groups and channels negative ones. WhatsApp's are all private.
  const dm = platform === 'whatsapp' || /^\d+$/.test(chat)
  const subject = str(out.subject)?.replace(/^(telegram|whatsapp):/, '')
  const ts = tool === 'edit_message' || tool === 'react' ? str(a.message_id) : str(out.message_id)
  const inThread = !!(str(a.reply_to_message_id) ?? (tool === 'reply' ? str(a.message_id) : undefined))
  const base = {
    platform,
    direction: 'out' as const,
    channel: { id: chat, label: dm ? 'DM' : chat, dm },
    threadKey: dm ? `${platform}:${chat}` : `${platform}:${subject ?? chat}`,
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
  // Harness chat message ids are unique on their own.
  m.platform === 'chat' ? `chat:/${ts}` : `${m.platform}:${m.channel.id ?? ''}/${ts}`

/**
 * Reads the chat messages out of a history (items as the timeline pairs them: an entry, and for an assistant
 * entry the results of its calls), in order: which entries and calls are messages, which continue the thread
 * of the message before them, the reactions on each message, and the names and channel names seen.
 */
export function planChat(items: { entry: ApiEntry; results?: Map<string, ApiEntry> }[], records: ChatRecords = {}): ChatPlan {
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
  matchChatRecords(ordered, records)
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
    if (m.platform === 'chat' && m.chat && known) m.chat.threadId = known.slice('chat:'.length)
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
