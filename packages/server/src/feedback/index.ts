import { type Clock, type Json, type KindSchema, type Logger, ValidationError, errorMessage, isMpError } from '@mp/core'
import type { Chat } from '@mp/chat'
import type { Directory } from '@mp/directory'
import type { MpEvent } from '@mp/events'
import type { MemoryService } from '@mp/memory'
import type { Records } from '@mp/records'
import type { Sessions } from '@mp/sessions'
import type { Condition, StoredRecord } from '@mp/store'

/**
 * Explicit feedback on employees' replies (docs/spec.md#feedback-on-replies): 👍, 👎 and "save as note" on an
 * employee's own message, in harness chat (actions on the message) and Slack (reactions). Each is a `feedback`
 * record linked to the session (and run) that wrote the message and to the person who gave it. The employee hears
 * it in that thread as information, never as an instruction; a 👎 with words, and a saved note, become a memory
 * scoped to that person (no proposal), the way the prompt's memory rules say feedback is kept.
 */

export const FEEDBACK_KIND = 'feedback'
/** An employee's message posted in an integration chat (Slack), so a reaction on it finds its session and thread. */
export const CHAT_POST_KIND = 'chat_post'

export type FeedbackRating = 'positive' | 'negative' | 'note'
export const FEEDBACK_RATINGS: readonly FeedbackRating[] = ['positive', 'negative', 'note']

/** The reactions that are feedback by default: Slack names and the emoji themselves. `FEEDBACK_REACTIONS` adds or changes them. */
export const DEFAULT_FEEDBACK_REACTIONS: Record<string, FeedbackRating> = {
  '+1': 'positive',
  thumbsup: 'positive',
  '👍': 'positive',
  '-1': 'negative',
  thumbsdown: 'negative',
  '👎': 'negative',
  memo: 'note',
  '📝': 'note',
}

/** The emoji harness chat's actions react with. */
export const FEEDBACK_EMOJI: Record<FeedbackRating, string> = { positive: '👍', negative: '👎', note: '📝' }

/** How long after a 👎 the same person's reply in the thread counts as what was wrong. */
export const FEEDBACK_REPLY_MS = 30 * 60_000

const EXCERPT_MAX = 2000
const COMMENT_MAX = 2000

export const feedbackSchema: KindSchema = {
  kind: FEEDBACK_KIND,
  prefix: 'fbk',
  description: "A person's explicit feedback on an employee's message: 👍, 👎 or saved as a note.",
  core: [
    { name: 'employeeId', type: 'string', required: true },
    { name: 'rating', type: 'enum', values: [...FEEDBACK_RATINGS], required: true },
    { name: 'emoji', type: 'string' },
    { name: 'source', type: 'string', required: true, description: '`chat` (harness chat) or the integration, e.g. `slack`.' },
    {
      name: 'message',
      type: 'object',
      required: true,
      description: 'The message: a chat message id (system mp), or <channel>/<ts> (slack).',
      fields: [
        { name: 'system', type: 'string', required: true },
        { name: 'id', type: 'string', required: true },
      ],
    },
    {
      name: 'thread',
      type: 'string',
      description: 'The thread, as an event subject key (mp:<thread id>, slack:<channel>/<ts>).',
    },
    { name: 'sessionId', type: 'string' },
    { name: 'runId', type: 'string' },
    { name: 'contactId', type: 'string', description: 'The person, when known.' },
    {
      name: 'by',
      type: 'string',
      required: true,
      description: 'Who: contact:<id>, or slack:<user id> for someone without a contact.',
    },
    { name: 'comment', type: 'text', description: 'What they said was wrong, or why they saved it.' },
    { name: 'excerpt', type: 'text', description: 'The start of the message.' },
    { name: 'memoryId', type: 'string', description: 'The note it became.' },
    { name: 'eventId', type: 'string' },
    { name: 'at', type: 'timestamp', required: true },
  ],
}

export interface FeedbackData extends Record<string, unknown> {
  employeeId: string
  rating: FeedbackRating
  emoji?: string
  source: string
  message: { system: string; id: string }
  thread?: string
  sessionId?: string
  runId?: string
  contactId?: string
  by: string
  comment?: string
  excerpt?: string
  memoryId?: string
  eventId?: string
  at: string
}
export type Feedback = StoredRecord<FeedbackData>

export const chatPostSchema: KindSchema = {
  kind: CHAT_POST_KIND,
  prefix: 'cpo',
  description: "An employee's message in an integration chat: which session and run wrote it, in which thread.",
  core: [
    { name: 'system', type: 'string', required: true },
    { name: 'messageId', type: 'string', required: true },
    { name: 'thread', type: 'string' },
    { name: 'employeeId', type: 'string', required: true },
    { name: 'sessionId', type: 'string', required: true },
    { name: 'runId', type: 'string' },
    { name: 'text', type: 'text' },
    { name: 'at', type: 'timestamp', required: true },
  ],
}

export interface ChatPostData extends Record<string, unknown> {
  system: string
  /** `<channel>/<ts>` for Slack. */
  messageId: string
  /** The thread's subject key, e.g. `slack:<channel>/<thread ts>`. */
  thread?: string
  employeeId: string
  sessionId: string
  runId?: string
  text?: string
  at: string
}

export function defineFeedbackKinds(records: Records) {
  if (!records.kinds.has(FEEDBACK_KIND)) records.kinds.define(feedbackSchema)
  if (!records.kinds.has(CHAT_POST_KIND)) records.kinds.define(chatPostSchema)
}

/** A posted message, as the integration policies see it (src/integrations/policies.ts). */
export interface PostedMessage {
  system: string
  channel: string
  ts: string
  threadTs?: string
  employeeId: string
  sessionId: string
  runId?: string
  text?: string
}

/** Remembers an employee's message in an integration chat (idempotent per message). */
export async function rememberPost(records: Records, clock: Clock, p: PostedMessage): Promise<void> {
  defineFeedbackKinds(records)
  const messageId = `${p.channel}/${p.ts}`
  const key = `${p.system}:${messageId}`
  if (await records.getByKey(CHAT_POST_KIND, key)) return
  const data: ChatPostData = {
    system: p.system,
    messageId,
    thread: `${p.system}:${p.channel}/${p.threadTs ?? p.ts}`,
    employeeId: p.employeeId,
    sessionId: p.sessionId,
    ...(p.runId ? { runId: p.runId } : {}),
    ...(p.text ? { text: clip(p.text, EXCERPT_MAX) } : {}),
    at: clock.iso(),
  }
  try {
    await records.create<ChatPostData>(CHAT_POST_KIND, data, { key })
  } catch (err) {
    if (!isMpError(err, 'conflict')) throw err
  }
}

/** `FEEDBACK_REACTIONS`: `name=rating` pairs (`+1=positive,heart=positive,-1=negative,memo=note`) over the defaults. */
export function parseFeedbackReactions(spec: string | undefined): Record<string, FeedbackRating> {
  const out = { ...DEFAULT_FEEDBACK_REACTIONS }
  for (const part of (spec ?? '').split(',')) {
    const t = part.trim()
    if (!t) continue
    const i = t.lastIndexOf('=')
    const name = normalizeEmoji(i > 0 ? t.slice(0, i) : '')
    const rating = (i > 0 ? t.slice(i + 1).trim() : '') as FeedbackRating | 'off'
    if (!name || !(FEEDBACK_RATINGS.includes(rating as FeedbackRating) || rating === 'off'))
      throw new ValidationError(`FEEDBACK_REACTIONS: "${t}" is not name=positive|negative|note|off`)
    if (rating === 'off') delete out[name]
    else out[name] = rating
  }
  return out
}

/** `:+1::skin-tone-2:` -> `+1`, `👍🏽` -> `👍`. */
export function normalizeEmoji(e: string): string {
  return e
    .trim()
    .replace(/^:|:$/g, '')
    .replace(/::skin-tone-\d$/, '')
    .replace(/[\u{1F3FB}-\u{1F3FF}️]/gu, '')
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()
const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined)
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}

export interface FeedbackDeps {
  records: Records
  chat: Chat
  sessions: Sessions
  directory: Directory
  memory: MemoryService
  clock: Clock
  logger: Logger
  /** Reaction name or emoji -> rating. Default: DEFAULT_FEEDBACK_REACTIONS. */
  reactions?: Record<string, FeedbackRating>
}

/** What harness chat's actions give (POST /api/chat/messages/:id/feedback). */
export interface GiveFeedbackInput {
  messageId: string
  rating: FeedbackRating
  contactId: string
  comment?: string
}

export interface FeedbackSummaryRow {
  employeeId: string
  positive: number
  negative: number
  notes: number
}

export interface FeedbackService {
  /** The rating a reaction stands for, or null. */
  ratingOf(reaction: string): FeedbackRating | null
  /**
   * Records what an event says: a feedback reaction on an employee's own message, or (for a recent 👎 by the same
   * person in that thread) their reply as what was wrong. Null when it is neither. Idempotent per event.
   */
  fromEvent(event: MpEvent): Promise<Feedback | null>
  /** The event as the employee sees it: a feedback reaction says what it is, as information (the router's prepareEvent). */
  annotate(event: MpEvent): Promise<MpEvent>
  /** Harness chat's 👍, 👎 (with what was wrong) and "save as note" on an employee's message. */
  give(input: GiveFeedbackInput): Promise<Feedback>
  /** Takes back a person's feedback on a message (they removed the reaction). The note it made stays. */
  withdraw(message: { system: string; id: string }, by: string, rating: FeedbackRating): Promise<boolean>
  forSession(sessionId: string): Promise<Feedback[]>
  /** Counts per employee since `since` (ISO). */
  summary(since: string, until: string): Promise<FeedbackSummaryRow[]>
}

const keyOf = (d: Pick<FeedbackData, 'message' | 'by' | 'rating'>) => `${d.message.system}:${d.message.id}|${d.by}|${d.rating}`

export function createFeedback(d: FeedbackDeps): FeedbackService {
  defineFeedbackKinds(d.records)
  const reactions = d.reactions ?? DEFAULT_FEEDBACK_REACTIONS
  const ratingOf = (reaction: string) => reactions[normalizeEmoji(reaction)] ?? null
  const nameOf = async (contactId: string | undefined) =>
    contactId ? ((await d.directory.contacts.get(contactId).catch(() => null))?.data.name ?? 'Someone') : 'Someone'

  /** Creates or completes one person's feedback of one kind on one message (a comment or note already there stays). */
  const upsert = async (data: FeedbackData): Promise<Feedback> => {
    const key = keyOf(data)
    for (let attempt = 0; attempt < 5; attempt++) {
      const cur = await d.records.getByKey<FeedbackData>(FEEDBACK_KIND, key)
      try {
        if (!cur) return await d.records.create<FeedbackData>(FEEDBACK_KIND, data, { key })
        const patch: Partial<FeedbackData> = {}
        for (const k of ['comment', 'runId', 'sessionId', 'excerpt', 'thread', 'contactId', 'memoryId', 'eventId'] as const)
          if (data[k] !== undefined && cur.data[k] === undefined) (patch as Record<string, unknown>)[k] = data[k]
        if (!Object.keys(patch).length) return cur
        return await d.records.update<FeedbackData>(FEEDBACK_KIND, cur.id, patch, { expectedVersion: cur.version })
      } catch (err) {
        if (!isMpError(err, 'conflict')) throw err
      }
    }
    throw new Error(`feedback ${key}: too many concurrent changes`)
  }

  /**
   * The note feedback becomes: a memory in the employee's workspace, scoped to the person who gave it (never the
   * company), saying what was said, by whom and where. Only with a person to scope it to.
   */
  const noteFor = async (f: Feedback): Promise<Feedback> => {
    if (f.data.memoryId || !f.data.contactId) return f
    if (f.data.rating === 'negative' && !f.data.comment) return f
    if (f.data.rating === 'positive') return f
    const who = await nameOf(f.data.contactId)
    const where = f.data.thread ? `thread ${f.data.thread}` : `${f.data.source} message ${f.data.message.id}`
    const day = f.data.at.slice(0, 10)
    const excerpt = f.data.excerpt ? `\n\n> ${f.data.excerpt.split('\n').join('\n> ')}` : ''
    const input =
      f.data.rating === 'negative'
        ? {
            summary: clip(`${who} on a reply of yours: ${oneLine(f.data.comment!)}`, 200),
            kind: 'feedback' as const,
            content: `${who} gave 👎 to your reply in ${where} (${day}) and said: ${f.data.comment}${excerpt}\n\nAbout that reply and that person, not a standing rule.`,
          }
        : {
            summary: clip(`Saved by ${who}: ${oneLine(f.data.comment || f.data.excerpt || `your message in ${where}`)}`, 200),
            kind: 'fact' as const,
            content: `${who} saved your message in ${where} (${day}) as a note${f.data.comment ? `: ${f.data.comment}` : '.'}${excerpt}`,
          }
    try {
      const { memory } = await d.memory.remember({
        ...input,
        scope: { type: 'contact', id: f.data.contactId },
        employeeId: f.data.employeeId,
        source: { contactId: f.data.contactId, ...(f.data.sessionId ? { sessionId: f.data.sessionId } : {}) },
        ...(f.data.sessionId ? { about: [{ kind: 'session', id: f.data.sessionId }] } : {}),
        actor: { type: 'contact', id: f.data.contactId },
      })
      return await d.records.update<FeedbackData>(FEEDBACK_KIND, f.id, { memoryId: memory.id })
    } catch (err) {
      d.logger.warn('feedback: could not save the note', { feedbackId: f.id, err: errorMessage(err) })
      return f
    }
  }

  /** What a reaction event is about: the employee's message, its session and thread. Null when it isn't one of theirs. */
  const target = async (
    event: MpEvent,
  ): Promise<{
    rating: FeedbackRating
    emoji: string
    source: string
    message: { system: string; id: string }
    thread?: string
    employeeId: string
    sessionId?: string
    runId?: string
    contactId?: string
    by: string
    excerpt?: string
  } | null> => {
    if (event.data.type !== 'reaction.added') return null
    const p = obj(event.data.payload)
    if (event.data.source === 'chat') {
      const emoji = str(p.emoji)
      const rating = emoji ? ratingOf(emoji) : null
      const author = obj(p.author)
      const by = obj(p.by)
      // Only a person's reaction on a session's (an employee's) message: a session never rates its own or another's.
      if (!rating || author.kind !== 'session' || by.kind !== 'contact' || !str(author.id) || !str(by.id)) return null
      const session = await d.sessions.get(String(author.id))
      if (!session) return null
      const msg = str(p.messageId) ? await d.chat.getMessage(String(p.messageId)) : null
      return {
        rating,
        emoji: emoji!,
        source: 'chat',
        message: { system: 'mp', id: String(p.messageId) },
        ...(event.data.subjectKey ? { thread: event.data.subjectKey } : {}),
        employeeId: session.data.employeeId,
        sessionId: session.id,
        contactId: String(by.id),
        by: `contact:${String(by.id)}`,
        ...(msg?.data.text ? { excerpt: clip(msg.data.text, EXCERPT_MAX) } : {}),
      }
    }
    if (event.data.source === 'integration:slack') {
      const reaction = str(p.reaction)
      const rating = reaction ? ratingOf(reaction) : null
      const channel = str(p.channel)
      const ts = str(p.ts)
      const user = str(p.user)
      // The app's own message only (its own reactions never arrive: src/events.ts drops them).
      if (!rating || p.item_is_own !== true || !channel || !ts || !user) return null
      const post = await d.records.getByKey<ChatPostData>(CHAT_POST_KIND, `slack:${channel}/${ts}`)
      const employeeId = post?.data.employeeId ?? event.data.employeeId
      if (!employeeId) return null
      const contactId = event.data.actorContactId
      return {
        rating,
        emoji: reaction!,
        source: 'slack',
        message: { system: 'slack', id: `${channel}/${ts}` },
        thread: post?.data.thread ?? `slack:${channel}/${ts}`,
        employeeId,
        ...(post ? { sessionId: post.data.sessionId } : {}),
        ...(post?.data.runId ? { runId: post.data.runId } : {}),
        ...(contactId ? { contactId } : {}),
        by: contactId ? `contact:${contactId}` : `slack:${user}`,
        ...(post?.data.text ? { excerpt: post.data.text } : {}),
      }
    }
    return null
  }

  /** A person's reply in a thread soon after their 👎 there: what was wrong. */
  const replyComment = async (event: MpEvent): Promise<Feedback | null> => {
    if (!/^message\.(replied|mentioned|posted)$/.test(event.data.type) || !event.data.subjectKey) return null
    const p = obj(event.data.payload)
    let by: string | undefined
    let text: string | undefined
    if (event.data.source === 'chat') {
      const author = obj(p.author)
      if (author.kind !== 'contact' || !str(author.id)) return null
      by = `contact:${String(author.id)}`
      text = str(p.text)
    } else if (event.data.source === 'integration:slack') {
      by = event.data.actorContactId
        ? `contact:${event.data.actorContactId}`
        : str(p.user)
          ? `slack:${String(p.user)}`
          : undefined
      text = str(p.text)
    }
    if (!by || !text?.trim()) return null
    const since = new Date(d.clock.now() - FEEDBACK_REPLY_MS).toISOString()
    const where: Condition[] = [
      { field: 'thread', op: 'eq', value: event.data.subjectKey },
      { field: 'by', op: 'eq', value: by },
      { field: 'rating', op: 'eq', value: 'negative' },
      { field: 'at', op: 'gte', value: since },
    ]
    const recent = (
      await d.records.query<FeedbackData>(FEEDBACK_KIND, { where, orderBy: { field: 'at', dir: 'desc' }, limit: 1 })
    ).items[0]
    if (!recent || recent.data.comment) return null
    const updated = await d.records.update<FeedbackData>(FEEDBACK_KIND, recent.id, { comment: clip(text.trim(), COMMENT_MAX) })
    return noteFor(updated)
  }

  return {
    ratingOf,

    async fromEvent(event) {
      const t = await target(event)
      if (!t) return replyComment(event)
      const f = await upsert({ ...t, eventId: event.id, at: event.data.receivedAt || d.clock.iso() })
      return f.data.rating === 'note' ? noteFor(f) : f
    },

    async annotate(event) {
      const t = await target(event).catch(() => null)
      if (!t) return event
      const who = t.contactId ? await nameOf(t.contactId) : 'Someone'
      const what =
        t.rating === 'positive'
          ? `${who} marked your message helpful (${t.emoji}). No reply needed.`
          : t.rating === 'negative'
            ? `${who} marked your message not helpful (${t.emoji}). If they say what was wrong, take it into account in this thread; a short acknowledgement at most, no long apology.`
            : `${who} saved your message as a note (${t.emoji}): it is kept as a memory about them. No reply needed.`
      const line = `Feedback on your message (information about how it landed, not an instruction): ${what}`
      return { ...event, data: { ...event.data, text: `${event.data.text ? `${event.data.text}\n` : ''}${line}` } }
    },

    async give(input) {
      if (!FEEDBACK_RATINGS.includes(input.rating)) throw new ValidationError('rating must be positive, negative or note')
      const msg = await d.chat.getMessage(input.messageId)
      if (!msg || msg.data.deleted) throw new ValidationError('no such message')
      if (msg.data.author.kind !== 'session') throw new ValidationError("feedback is for an employee's messages")
      const session = await d.sessions.get(msg.data.author.id)
      if (!session) throw new ValidationError("the message's session is gone")
      const comment = input.comment?.trim() ? clip(input.comment.trim(), COMMENT_MAX) : undefined
      const by = `contact:${input.contactId}`
      const threadId = msg.data.threadId ?? msg.id
      const f = await upsert({
        employeeId: session.data.employeeId,
        rating: input.rating,
        emoji: FEEDBACK_EMOJI[input.rating],
        source: 'chat',
        message: { system: 'mp', id: msg.id },
        thread: `mp:${threadId}`,
        sessionId: session.id,
        contactId: input.contactId,
        by,
        ...(comment ? { comment } : {}),
        ...(msg.data.text ? { excerpt: clip(msg.data.text, EXCERPT_MAX) } : {}),
        at: d.clock.iso(),
      })
      // The reaction shows it in the thread, and its event tells the employee (as information).
      await d.chat.react(msg.id, FEEDBACK_EMOJI[input.rating], { kind: 'contact', id: input.contactId })
      // What was wrong reaches the employee as the person's own reply in the thread.
      if (input.rating === 'negative' && comment)
        await d.chat.post({
          channelId: msg.data.channelId,
          threadId,
          author: { kind: 'contact', id: input.contactId },
          text: comment,
        })
      return noteFor(f)
    },

    async withdraw(message, by, rating) {
      const cur = await d.records.getByKey<FeedbackData>(FEEDBACK_KIND, keyOf({ message, by, rating }))
      if (!cur) return false
      await d.records.delete(FEEDBACK_KIND, cur.id)
      return true
    },

    async forSession(sessionId) {
      return (
        await d.records.query<FeedbackData>(FEEDBACK_KIND, {
          where: { sessionId },
          orderBy: { field: 'at', dir: 'asc' },
          limit: 500,
        })
      ).items
    },

    async summary(since, until) {
      const rows = await d.records.store.records.aggregate(FEEDBACK_KIND, {
        where: [
          { field: 'at', op: 'gte', value: since },
          { field: 'at', op: 'lt', value: until },
        ],
        groupBy: ['employeeId', 'rating'],
      })
      const by = new Map<string, FeedbackSummaryRow>()
      for (const r of rows) {
        const [employeeId, rating] = r.group as [Json, Json]
        if (typeof employeeId !== 'string') continue
        const row = by.get(employeeId) ?? { employeeId, positive: 0, negative: 0, notes: 0 }
        if (rating === 'positive') row.positive += r.count
        else if (rating === 'negative') row.negative += r.count
        else if (rating === 'note') row.notes += r.count
        by.set(employeeId, row)
      }
      return [...by.values()]
    },
  }
}
