import type { Message } from '@mp/chat'
import { ConflictError, DeniedError, type KindSchema, NotFoundError, ValidationError, errorMessage } from '@mp/core'
import type { BusMessage } from '@mp/core'
import type { Employee } from '@mp/directory'
import type { StoredRecord } from '@mp/store'
import { type Access, atLeast } from '../auth/access.ts'
import type { Services } from '../services.ts'
import { type AssistantApiCaller, resultMessage } from './api-calls.ts'
import { ASSISTANT_ASK_KIND, ASSISTANT_EMPLOYEE_ID } from './constants.ts'

/**
 * `assistant.ask_employee` (docs/spec.md#the-dashboard-assistant): the assistant asks an AI employee a question
 * for the person, in the person's own DM with that employee, the way the person would in harness chat (the API
 * called as them: `POST /api/chat/dms`, then a message tagging the employee, marked as asked via the assistant).
 * It waits a little for the answer; a reply that comes later (and every later reply in that thread, for a day)
 * is delivered to the conversation, which wakes it, like a change's confirmation.
 */

/** How long the tool waits for a reply by default, and at most (seconds). */
export const ASK_WAIT_DEFAULT_S = 60
export const ASK_WAIT_MAX_S = 120
/** Replies in the thread reach the conversation for this long after the question. */
export const ASK_FOLLOW_MS = 24 * 3600_000
/** The longest question (characters). */
export const ASK_MAX_QUESTION = 4000
/** The line under a question asked through the assistant: the employee and everyone in the thread see it. */
export const ASK_VIA_NOTE = '_(asked via the dashboard assistant)_'

export const assistantAskSchema: KindSchema = {
  kind: ASSISTANT_ASK_KIND,
  prefix: 'aqk',
  description:
    "A question the dashboard assistant asked an AI employee for a person, in the person's DM with it. Hidden from the records API: it's the person's own.",
  core: [
    { name: 'contactId', type: 'ref', ref: 'contact', required: true },
    { name: 'sessionId', type: 'ref', ref: 'session', required: true },
    { name: 'runId', type: 'string' },
    { name: 'employeeId', type: 'ref', ref: 'employee', required: true },
    { name: 'channelId', type: 'ref', ref: 'channel', required: true },
    { name: 'threadId', type: 'ref', ref: 'message', required: true },
    { name: 'messageId', type: 'ref', ref: 'message', required: true },
    { name: 'question', type: 'text', required: true },
    { name: 'status', type: 'enum', values: ['waiting', 'answered'], required: true },
    { name: 'seen', type: 'list', of: { type: 'string' }, description: 'Replies already given to the conversation.' },
    { name: 'createdAt', type: 'timestamp', required: true },
    { name: 'answeredAt', type: 'timestamp' },
  ],
}

export type AskData = {
  contactId: string
  sessionId: string
  runId?: string
  employeeId: string
  channelId: string
  threadId: string
  messageId: string
  question: string
  status: 'waiting' | 'answered'
  seen?: string[]
  createdAt: string
  answeredAt?: string
} & Record<string, unknown>

export type Ask = StoredRecord<AskData>

export interface AskInput {
  employee: string
  question: string
  newTopic?: boolean
  threadId?: string
  waitSeconds?: number
}

/** What the tool returns (the sidebar shows it as a card). */
export interface AskOutput {
  status: 'answered' | 'waiting'
  askId: string
  employee: { id: string; name: string; handle: string }
  question: string
  channelId: string
  threadId: string
  /** The thread in the web UI. */
  path: string
  answer?: string
  note: string
}

/** Where a reply in a thread is followed up: the conversation's own delivery (AssistantService.followUp). */
export type DeliverReply = (
  ask: Ask,
  reply: { messageId: string; text: string; employeeName: string; path: string },
) => Promise<void>

interface Waiter {
  askId: string
  done: boolean
  resolve(m: Message): void
}

const threadPath = (channelId: string, threadId: string) => `/chat/${channelId}/${threadId}`

export class AssistantAsks {
  /** Asks this process is waiting on in a tool call, by thread. */
  private waiters = new Map<string, Set<Waiter>>()
  private off: (() => void) | null = null
  private chain: Promise<void> = Promise.resolve()

  constructor(
    private s: Services,
    private api: AssistantApiCaller,
    private deliver: DeliverReply,
  ) {
    if (!s.records.kinds.has(assistantAskSchema.kind)) s.records.kinds.define(assistantAskSchema)
    this.off = s.bus.subscribe<{ channelId: string; threadId: string | null; messageId: string }>('chat.message', (m) => {
      if (!m.payload.threadId) return
      this.chain = this.chain
        .then(() => this.onMessage(m))
        .catch((err) => s.logger.warn('assistant: an employee reply was not passed on', { err: errorMessage(err) }))
    })
  }

  close() {
    this.off?.()
  }

  /** Resolves once every chat message seen so far was handled (tests). */
  flush(): Promise<void> {
    return this.chain
  }

  /** An employee by id, @handle or name; never the assistant itself. */
  async findEmployee(ref: string): Promise<Employee | null> {
    const v = ref.trim().replace(/^@/, '')
    if (!v || v === ASSISTANT_EMPLOYEE_ID) return null
    if (v.startsWith('emp_')) return this.s.directory.employees.get(v)
    const byHandle = await this.s.directory.employees.byHandle(v.toLowerCase())
    if (byHandle) return byHandle
    const all = (await this.s.directory.employees.list({ limit: 500 })).items as Employee[]
    const want = v.toLowerCase()
    return all.find((e) => e.data.name.toLowerCase() === want || e.key?.toLowerCase() === want) ?? null
  }

  /** Whether a message was written by this employee (any of its sessions, or as itself). */
  private async byEmployee(m: Message, employeeId: string, contactId: string): Promise<boolean> {
    const a = m.data.author
    if (a.kind === 'session') return (await this.s.sessions.get(a.id))?.data.employeeId === employeeId
    return a.kind === 'contact' && a.id === contactId
  }

  /** Records that a reply was given to the conversation; false when another call already did. */
  private async claim(ask: Ask, messageId: string): Promise<Ask | null> {
    let cur: Ask | null = ask
    for (let i = 0; i < 5 && cur; i++) {
      if ((cur.data.seen ?? []).includes(messageId)) return null
      try {
        return await this.s.records.update<AskData>(
          ASSISTANT_ASK_KIND,
          cur.id,
          {
            seen: [...(cur.data.seen ?? []), messageId].slice(-200),
            status: 'answered',
            ...(cur.data.answeredAt ? {} : { answeredAt: this.s.clock.iso() }),
          },
          { expectedVersion: cur.version },
        )
      } catch (err) {
        if (!(err instanceof ConflictError)) throw err
        cur = await this.s.records.get<AskData>(ASSISTANT_ASK_KIND, ask.id)
      }
    }
    return null
  }

  /** A reply in a thread someone asked in through the assistant: to the waiting tool call, or to the conversation. */
  private async onMessage(m: BusMessage<{ channelId: string; threadId: string | null; messageId: string }>) {
    const { threadId, messageId } = m.payload
    if (!threadId) return
    const asks = await this.s.records.query<AskData>(ASSISTANT_ASK_KIND, { where: { threadId }, limit: 50 })
    if (!asks.items.length) return
    const msg = await this.s.chat.getMessage(messageId)
    if (!msg || msg.data.deleted) return
    const now = this.s.clock.now()
    for (const ask of asks.items) {
      if (now - Date.parse(ask.data.createdAt) > ASK_FOLLOW_MS) continue
      if (msg.data.createdAt < ask.data.createdAt || msg.id === ask.data.messageId) continue
      const emp = await this.s.directory.employees.get(ask.data.employeeId)
      if (!emp || !(await this.byEmployee(msg, emp.id, emp.data.contactId))) continue
      const claimed = await this.claim(ask, msg.id)
      if (!claimed) continue
      const waiter = [...(this.waiters.get(threadId) ?? [])].find((w) => w.askId === ask.id && !w.done)
      if (waiter) {
        waiter.done = true
        waiter.resolve(msg)
        continue
      }
      await this.deliver(claimed, {
        messageId: msg.id,
        text: msg.data.text,
        employeeName: emp.data.name,
        path: threadPath(ask.data.channelId, ask.data.threadId),
      })
    }
  }

  /** Asks `input.employee` the question as the person, and waits a little for the answer. */
  async ask(
    person: { contactId: string; access: Access },
    where: { sessionId: string; runId: string; signal?: AbortSignal },
    input: AskInput,
  ): Promise<AskOutput> {
    if (!atLeast(person.access, 'member'))
      throw new DeniedError(`asking an employee is posting in chat, which needs member access; this person is a ${person.access}`)
    const question = input.question.trim()
    if (!question) throw new ValidationError('question is required')
    if (question.length > ASK_MAX_QUESTION) throw new ValidationError(`question is longer than ${ASK_MAX_QUESTION} characters`)
    const emp = await this.findEmployee(input.employee)
    if (!emp) throw new NotFoundError('employee', input.employee)
    const handle = emp.key ?? ''

    // The person's own DM with the employee, as the web UI opens it: their access, the DM's routing.
    const dm = await this.api.call(person.contactId, {
      method: 'POST',
      path: '/api/chat/dms',
      body: { members: [{ kind: 'employee', id: emp.id }] },
    })
    const channelId = (dm.body as { id?: unknown } | null)?.id
    if (dm.status >= 400 || typeof channelId !== 'string')
      throw new DeniedError(`could not open a DM with ${emp.data.name}: ${resultMessage(dm)}`)

    let threadId: string | undefined
    if (input.threadId) {
      const root = await this.s.chat.getMessage(input.threadId)
      if (!root || root.data.channelId !== channelId)
        throw new ValidationError(`thread ${input.threadId} is not in the person's DM with ${emp.data.name}`)
      threadId = root.data.threadId ?? root.id
    } else if (!input.newTopic) {
      const last = await this.s.records.query<AskData>(ASSISTANT_ASK_KIND, {
        where: { sessionId: where.sessionId, employeeId: emp.id, channelId },
        orderBy: { field: 'createdAt', dir: 'desc' },
        limit: 1,
      })
      threadId = last.items[0]?.data.threadId
    }

    const text = `${handle ? `@${handle} ` : ''}${question}\n\n${ASK_VIA_NOTE}`
    const posted = await this.api.call(person.contactId, {
      method: 'POST',
      path: `/api/chat/channels/${channelId}/messages`,
      body: { text, ...(threadId ? { threadId } : {}) },
    })
    const messageId = (posted.body as { id?: unknown } | null)?.id
    if (posted.status >= 400 || typeof messageId !== 'string')
      throw new DeniedError(`could not post in the DM with ${emp.data.name}: ${resultMessage(posted)}`)
    const msg = await this.s.chat.getMessage(messageId)
    const root = threadId ?? messageId

    // Listen before the record exists, so a reply racing it isn't missed.
    let resolve!: (m: Message) => void
    const replied = new Promise<Message>((r) => {
      resolve = r
    })
    const ask = await this.s.records.create<AskData>(ASSISTANT_ASK_KIND, {
      contactId: person.contactId,
      sessionId: where.sessionId,
      runId: where.runId,
      employeeId: emp.id,
      channelId,
      threadId: root,
      messageId,
      question,
      status: 'waiting',
      seen: [],
      createdAt: msg?.data.createdAt ?? this.s.clock.iso(),
    })
    const waiter: Waiter = { askId: ask.id, done: false, resolve }
    const base: Omit<AskOutput, 'status' | 'note'> = {
      askId: ask.id,
      employee: { id: emp.id, name: emp.data.name, handle },
      question,
      channelId,
      threadId: root,
      path: threadPath(channelId, root),
    }
    const waitS = Math.min(ASK_WAIT_MAX_S, Math.max(0, Number(input.waitSeconds ?? ASK_WAIT_DEFAULT_S) || 0))
    this.s.logger.info('assistant: asked an employee', { contactId: person.contactId, employeeId: emp.id, askId: ask.id })
    let answer: Message | null = null
    const set = this.waiters.get(root) ?? new Set<Waiter>()
    set.add(waiter)
    this.waiters.set(root, set)
    // A reply that came before the record existed (the listener found no ask for the thread then).
    for (const m of await this.s.chat.thread(root)) {
      if (m.id === messageId || m.data.deleted || m.data.createdAt < ask.data.createdAt) continue
      if (!(await this.byEmployee(m, emp.id, emp.data.contactId))) continue
      if (await this.claim(ask, m.id)) {
        answer = m
        break
      }
    }
    if (answer || waitS <= 0) {
      waiter.done = true
      set.delete(waiter)
      if (!set.size) this.waiters.delete(root)
    } else {
      let timer: ReturnType<typeof setTimeout> | undefined
      const stop = new Promise<null>((r) => {
        timer = setTimeout(() => r(null), waitS * 1000)
        where.signal?.addEventListener('abort', () => r(null), { once: true })
      })
      try {
        answer = await Promise.race([replied, stop])
      } finally {
        if (timer) clearTimeout(timer)
        waiter.done = true
        set.delete(waiter)
        if (!set.size) this.waiters.delete(root)
      }
    }
    if (answer)
      return {
        ...base,
        status: 'answered',
        answer: answer.data.text,
        note: `${emp.data.name} replied. Tell the person in short what it said, with the link to the thread. Later replies in that thread come to you here.`,
      }
    return {
      ...base,
      status: 'waiting',
      note: `${emp.data.name} has not replied ${waitS ? `within ${waitS}s` : 'yet'} (it may still be working). Its reply comes to you here when it arrives: tell the person you asked, link the thread, and that you will pass the answer on. Don't ask again meanwhile.`,
    }
  }
}
