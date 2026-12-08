import type {
  AssistantChange,
  AssistantChangeStatus,
  AssistantItem,
  AssistantMessageBody,
  AssistantPageContext,
  AssistantSendResult,
  AssistantThread,
} from '@mp/api'
import { ConflictError, DeniedError, type Json, type KindSchema, NotFoundError, ValidationError, errorMessage } from '@mp/core'
import type { MpEvent } from '@mp/events'
import type { Session } from '@mp/sessions'
import type { Entry } from '@mp/store'
import type { StoredRecord } from '@mp/store'
import { type Access, accessOf } from '../auth/access.ts'
import { toJson } from '../http/views.ts'
import type { Services } from '../services.ts'
import { type AssistantApiCaller, resultMessage } from './api-calls.ts'
import {
  ASSISTANT_CHANGE_KIND,
  ASSISTANT_EMPLOYEE_ID,
  ASSISTANT_RETIRED_ROLE,
  ASSISTANT_ROLE,
  ASSISTANT_TOOLSET,
} from './constants.ts'
import { assistantPrompt, cleanPageContext, messageText } from './prompt.ts'

/** The longest message a person can send the assistant (characters). */
export const ASSISTANT_MAX_TEXT = 8000
/** A prepared change that nobody confirmed within this long can't be confirmed any more. */
export const ASSISTANT_CHANGE_TTL_MS = 30 * 60_000
/** Event source of a person's messages to their assistant, and of what happened to its changes. */
export const ASSISTANT_SOURCE = 'assistant'

export const assistantChangeSchema: KindSchema = {
  kind: ASSISTANT_CHANGE_KIND,
  prefix: 'asc',
  description:
    "A change the dashboard assistant prepared as a person, applied only when that person confirms it. Hidden from the records API: it's the person's own.",
  core: [
    { name: 'contactId', type: 'ref', ref: 'contact', required: true },
    { name: 'sessionId', type: 'ref', ref: 'session', required: true },
    { name: 'runId', type: 'string' },
    { name: 'method', type: 'enum', values: ['POST', 'PUT', 'PATCH', 'DELETE'], required: true },
    { name: 'path', type: 'string', required: true },
    { name: 'query', type: 'json' },
    { name: 'body', type: 'json' },
    { name: 'summary', type: 'text', required: true },
    { name: 'status', type: 'enum', values: ['pending', 'applied', 'failed', 'cancelled', 'expired'], required: true },
    { name: 'claimed', type: 'boolean', description: 'Set when a confirmation starts applying it, so it applies once.' },
    { name: 'createdAt', type: 'timestamp', required: true },
    { name: 'decidedAt', type: 'timestamp' },
    { name: 'result', type: 'json' },
  ],
}

type ChangeData = Omit<AssistantChange, 'id'> & {
  contactId: string
  sessionId: string
  runId?: string
  claimed?: boolean
} & Record<string, unknown>

/** The API shape of a change record. */
export function mapChange(r: StoredRecord<ChangeData>): AssistantChange {
  const d = r.data
  return {
    id: r.id,
    method: d.method,
    path: d.path,
    ...(d.query ? { query: d.query } : {}),
    ...(d.body !== undefined && d.body !== null ? { body: d.body } : {}),
    summary: d.summary,
    status: d.status,
    createdAt: d.createdAt,
    ...(d.decidedAt ? { decidedAt: d.decidedAt } : {}),
    ...(d.result ? { result: d.result } : {}),
  }
}

const toolName = (n: unknown) => (typeof n === 'string' ? n.replace(/__/g, '.') : '')

const serial = new Map<string, Promise<unknown>>()
/** Runs `fn` after any earlier call with the same key (in this process). */
function inTurn<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = serial.get(key) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  const tail = next.catch(() => {})
  serial.set(key, tail)
  void tail.then(() => {
    if (serial.get(key) === tail) serial.delete(key)
  })
  return next
}

/**
 * Each person's conversation with the dashboard assistant (docs/spec.md#the-dashboard-assistant): a
 * session of the assistant, private to them, that their messages are delivered to like a message on a
 * session's page. Also the changes it prepares, which wait for the person's confirmation.
 */
export class AssistantService {
  constructor(
    private s: Services,
    private api: AssistantApiCaller,
  ) {
    if (!s.records.kinds.has(assistantChangeSchema.kind)) s.records.kinds.define(assistantChangeSchema)
  }

  /** The person's access now, or null when they can't sign in. */
  async accessOf(contactId: string): Promise<Access | null> {
    return accessOf(await this.s.directory.contacts.get(contactId))
  }

  /** The person's current conversation, if they have one. */
  async current(contactId: string): Promise<Session | null> {
    const found = await this.s.records.query('session', {
      where: { employeeId: ASSISTANT_EMPLOYEE_ID, 'meta.role': ASSISTANT_ROLE, 'meta.assistantFor': contactId },
      orderBy: { field: 'createdAt', dir: 'desc' },
      limit: 1,
    })
    return (found.items[0] as Session | undefined) ?? null
  }

  /** The person's conversation, started when there is none (one at a time per person). */
  ensure(contactId: string): Promise<Session> {
    return inTurn(`assistant:${contactId}`, async () => {
      const have = await this.current(contactId)
      if (have) return have
      const contact = await this.s.directory.contacts.require(contactId)
      const actor = { type: 'contact' as const, id: contactId }
      const session = await this.s.sessions.create({
        employeeId: ASSISTANT_EMPLOYEE_ID,
        title: `Assistant: ${contact.data.name}`,
        slug: `assistant-${contactId.toLowerCase()}`,
        toolset: ASSISTANT_TOOLSET.filter((n) => this.s.tools.get(n)),
        document: `# Dashboard assistant\n\n${contact.data.name}'s conversation with the dashboard assistant in the web UI.\n`,
        entries: [{ kind: 'system', content: { text: assistantPrompt({ name: contact.data.name }) } }],
        meta: { role: ASSISTANT_ROLE, assistantFor: contactId, toolsetFixed: true },
        actor,
      })
      // Private to the person from the start (admins may read it, as any private work).
      const marked = await this.s.records.update('session', session.id, { private: { contacts: [contactId], channels: [] } })
      this.s.logger.info('assistant: conversation started', { contactId, sessionId: session.id })
      return marked as unknown as Session
    })
  }

  /** Retires the current conversation: the next message starts a new one. */
  async reset(contactId: string): Promise<void> {
    await inTurn(`assistant:${contactId}`, async () => {
      const cur = await this.current(contactId)
      if (!cur) return
      // A run still working finishes in the old conversation; the new one starts clean.
      await this.s.sessions.update(
        cur.id,
        { status: 'done', meta: { ...(cur.data.meta ?? {}), role: ASSISTANT_RETIRED_ROLE } },
        { type: 'contact', id: contactId },
      )
      for (const c of await this.pendingChanges(cur.id)) await this.decide(c, 'cancelled')
    })
  }

  /** Sends a person's message, with the page they're on, to their conversation. */
  async send(contactId: string, body: AssistantMessageBody): Promise<AssistantSendResult> {
    const text = typeof body?.text === 'string' ? body.text.trim() : ''
    if (!text) throw new ValidationError('text is required')
    if (text.length > ASSISTANT_MAX_TEXT) throw new ValidationError(`text is longer than ${ASSISTANT_MAX_TEXT} characters`)
    const access = await this.accessOf(contactId)
    if (!access) throw new DeniedError('you can not sign in')
    const page = cleanPageContext(body.page)
    const session = await this.ensure(contactId)
    return this.deliver(session, contactId, {
      type: 'message.posted',
      payload: toJson({ text, ...(page ? { page } : {}), sessionId: session.id }),
      text: messageText(text, page, access),
      expectedToAct: true,
    })
  }

  private async deliver(
    session: Session,
    contactId: string,
    e: { type: string; payload: Json; text: string; expectedToAct: boolean },
  ): Promise<AssistantSendResult> {
    const { event } = await this.s.rawEvents.ingest({
      source: ASSISTANT_SOURCE,
      type: e.type,
      subject: { system: 'mp', id: session.id },
      actorContactId: contactId,
      payload: e.payload,
      text: e.text,
      dedupeKey: `${ASSISTANT_SOURCE}:${session.id}:${this.s.clock.now()}:${Math.random().toString(36).slice(2)}`,
    })
    // The person's own: the run it starts, and the event, are private to them.
    const marked = (await this.s.records.update('event', event.id, {
      private: { contacts: [contactId], channels: [] },
    })) as unknown as MpEvent
    const delivery = {
      sessionId: session.id,
      reason: 'session_tag' as const,
      expectedToAct: e.expectedToAct,
      trusted: true,
      fork: false,
      priority: 10,
    }
    const outcome = await this.s.router.deliver(marked, delivery)
    await this.s.rawEvents.markRouted(event.id)
    await this.s.records.update('event', event.id, {
      routing: toJson({
        at: this.s.clock.iso(),
        deliveries: [{ ...delivery, outcome: { ...outcome } }],
        triggerIds: [],
        subscriptionIds: [],
      }),
    })
    if (outcome.type === 'skipped') throw new ConflictError(`not delivered: ${outcome.reason}`)
    return { sessionId: session.id, runId: outcome.runId, inbox: outcome.type === 'inbox' || outcome.type === 'woke' }
  }

  /** The person's conversation as the sidebar shows it. */
  async thread(contactId: string): Promise<AssistantThread> {
    const session = await this.current(contactId)
    if (!session) return { sessionId: null, items: [], working: false }
    const active = await this.s.sessions.activeContinuingRun(session.id)
    const entries = active ? await this.s.sessions.runHistory(active.id) : await this.s.sessions.history(session.id)
    const items = await this.itemsOf(entries)
    // The changes it prepared, where they happened, with their current state.
    const changes = await this.s.records.query<ChangeData>(ASSISTANT_CHANGE_KIND, {
      where: { sessionId: session.id },
      orderBy: { field: 'createdAt', dir: 'asc' },
      limit: 200,
    })
    for (const r of changes.items) {
      const change = mapChange(await this.expireIfDue(r))
      items.push({ type: 'change', id: change.id, change, at: change.createdAt })
    }
    // Messages a working run hasn't taken yet (they wait in its inbox).
    if (active) {
      const seen = new Set(items.map((i) => i.id))
      for (const it of await this.s.sessions.inbox(session.id)) {
        if (it.data.consumed || it.data.source !== ASSISTANT_SOURCE || it.data.type !== 'message.posted') continue
        const ev = await this.s.records.get('event', it.data.eventId)
        const msg = ev && this.userMessage(ev.id, ev.data.payload, it.createdAt)
        if (msg && !seen.has(msg.id)) items.push(msg)
      }
    }
    items.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
    const working = !!active && ['queued', 'running'].includes(active.data.state)
    return { sessionId: session.id, items, working, ...(working ? { runId: active!.id } : {}) }
  }

  private userMessage(eventId: string, payload: unknown, at: string): AssistantItem | null {
    const p = payload as { text?: unknown; page?: unknown } | null
    if (typeof p?.text !== 'string') return null
    const page = cleanPageContext(p.page)
    return { type: 'message', id: eventId, role: 'user', text: p.text, at, ...(page ? { page } : {}) }
  }

  private async itemsOf(entries: Entry[]): Promise<AssistantItem[]> {
    const out: AssistantItem[] = []
    for (const e of entries) {
      const c = e.content as Record<string, any>
      if (e.kind === 'event' && c?.source === ASSISTANT_SOURCE && c.type === 'message.posted') {
        const ev = await this.s.records.get('event', c.eventId)
        const msg = ev && this.userMessage(ev.id, ev.data.payload, e.createdAt)
        if (msg) out.push(msg)
      } else if (e.kind === 'assistant' && typeof c?.text === 'string' && c.text.trim()) {
        out.push({ type: 'message', id: e.id, role: 'assistant', text: c.text.trim(), at: e.createdAt })
      } else if (e.kind === 'tool_result' && !c?.isError) {
        const name = toolName(c?.name)
        const o = (c?.output ?? {}) as Record<string, any>
        if (name === 'assistant.navigate' && typeof o.path === 'string')
          out.push({
            type: 'navigate',
            id: e.id,
            path: o.path,
            ...(typeof o.highlight === 'string' ? { highlight: o.highlight } : {}),
            at: e.createdAt,
          })
      }
    }
    return out
  }

  // ── Changes ────────────────────────────────────────────────────────────────

  /** Records a change the assistant prepared; the person confirms or cancels it in the sidebar. */
  async prepare(input: {
    contactId: string
    sessionId: string
    runId: string
    method: AssistantChange['method']
    path: string
    query?: Record<string, string>
    body?: Json
    summary: string
  }): Promise<AssistantChange> {
    const r = await this.s.records.create<ChangeData>(ASSISTANT_CHANGE_KIND, {
      contactId: input.contactId,
      sessionId: input.sessionId,
      runId: input.runId,
      method: input.method,
      path: input.path,
      ...(input.query && Object.keys(input.query).length ? { query: input.query } : {}),
      ...(input.body !== undefined ? { body: input.body } : {}),
      summary: input.summary,
      status: 'pending',
      createdAt: this.s.clock.iso(),
    })
    const change = mapChange(r)
    this.publish(input.contactId, input.sessionId, change)
    return change
  }

  private publish(contactId: string, sessionId: string, change: AssistantChange) {
    this.s.bus.publish('assistant.change', { contactId, sessionId, change })
  }

  private async pendingChanges(sessionId: string): Promise<StoredRecord<ChangeData>[]> {
    return (
      await this.s.records.query<ChangeData>(ASSISTANT_CHANGE_KIND, { where: { sessionId, status: 'pending' }, limit: 100 })
    ).items
  }

  /** The person's own change (anyone else's is a 404: it isn't theirs to see). */
  private async mine(contactId: string, id: string): Promise<StoredRecord<ChangeData>> {
    const r = await this.s.records.get<ChangeData>(ASSISTANT_CHANGE_KIND, id)
    if (!r || r.data.contactId !== contactId) throw new NotFoundError('assistant change', id)
    return r
  }

  private async expireIfDue(r: StoredRecord<ChangeData>): Promise<StoredRecord<ChangeData>> {
    if (r.data.status !== 'pending' || r.data.claimed) return r
    if (this.s.clock.now() - Date.parse(r.data.createdAt) < ASSISTANT_CHANGE_TTL_MS) return r
    try {
      return await this.s.records.update<ChangeData>(
        ASSISTANT_CHANGE_KIND,
        r.id,
        { status: 'expired', decidedAt: this.s.clock.iso() },
        { expectedVersion: r.version },
      )
    } catch (err) {
      if (err instanceof ConflictError) return (await this.s.records.get<ChangeData>(ASSISTANT_CHANGE_KIND, r.id)) ?? r
      throw err
    }
  }

  private async decide(
    r: StoredRecord<ChangeData>,
    status: AssistantChangeStatus,
    result?: AssistantChange['result'],
  ): Promise<StoredRecord<ChangeData>> {
    const done = await this.s.records.update<ChangeData>(ASSISTANT_CHANGE_KIND, r.id, {
      status,
      decidedAt: this.s.clock.iso(),
      ...(result ? { result } : {}),
    })
    this.publish(r.data.contactId, r.data.sessionId, mapChange(done))
    return done
  }

  /** Takes a pending change for deciding, once: a second confirmation (or a cancel racing it) is a 409. */
  private async claim(contactId: string, id: string): Promise<StoredRecord<ChangeData>> {
    const r = await this.expireIfDue(await this.mine(contactId, id))
    if (r.data.status !== 'pending' || r.data.claimed) throw new ConflictError(`this change is already ${r.data.status}`)
    try {
      return await this.s.records.update<ChangeData>(
        ASSISTANT_CHANGE_KIND,
        r.id,
        { claimed: true },
        { expectedVersion: r.version },
      )
    } catch (err) {
      if (err instanceof ConflictError) throw new ConflictError('this change is already being decided')
      throw err
    }
  }

  /** Applies a pending change as the person, and tells the assistant how it went. */
  async confirm(contactId: string, id: string): Promise<AssistantChange> {
    const r = await this.claim(contactId, id)
    let status: AssistantChangeStatus = 'failed'
    let result: AssistantChange['result']
    let detail: Json = null
    try {
      const res = await this.api.call(contactId, {
        method: r.data.method,
        path: r.data.path,
        ...(r.data.query ? { query: r.data.query } : {}),
        ...(r.data.body !== undefined ? { body: r.data.body } : {}),
      })
      status = res.status < 400 ? 'applied' : 'failed'
      result = { status: res.status, message: resultMessage(res) }
      detail = res.body
    } catch (err) {
      result = { status: 0, message: errorMessage(err) }
    }
    const done = await this.decide(r, status, result)
    const text = [
      `The person ${status === 'applied' ? 'confirmed' : 'confirmed, but the API refused'} the change "${r.data.summary}": ${r.data.method} ${r.data.path} → ${result?.status ? `HTTP ${result.status}` : 'not sent'} ${result?.message ?? ''}.`,
      detail !== null ? `Answer: ${clip(JSON.stringify(detail), 2000)}` : '',
      'Tell them in one short line how it went, or go on with the next step of what they asked.',
    ]
      .filter(Boolean)
      .join('\n')
    await this.followUp(r.data.sessionId, contactId, 'change.confirmed', done.id, text, true)
    return mapChange(done)
  }

  /** Drops a pending change, and lets the assistant know (without a reply). */
  async cancel(contactId: string, id: string): Promise<AssistantChange> {
    const r = await this.claim(contactId, id)
    const done = await this.decide(r, 'cancelled')
    await this.followUp(
      r.data.sessionId,
      contactId,
      'change.cancelled',
      done.id,
      `The person cancelled the change "${r.data.summary}" (${r.data.method} ${r.data.path}): nothing was changed.`,
      false,
    )
    return mapChange(done)
  }

  private async followUp(sessionId: string, contactId: string, type: string, changeId: string, text: string, act: boolean) {
    const session = await this.s.sessions.get(sessionId)
    if (!session || session.data.meta?.role !== ASSISTANT_ROLE) return
    try {
      await this.deliver(session, contactId, { type, payload: { changeId }, text, expectedToAct: act })
    } catch (err) {
      this.s.logger.warn('assistant: could not tell the conversation about a change', { changeId, err: errorMessage(err) })
    }
  }
}

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s
}

export type { AssistantPageContext }
