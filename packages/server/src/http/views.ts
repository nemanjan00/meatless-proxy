/**
 * Maps domain records to the resource shapes of `@mp/api`. The API is the
 * contract the web UI codes against; the domain packages keep their own
 * shapes. `Views` memoises lookups (employee names, contacts, sessions)
 * for the lifetime of one request.
 */
import type * as Api from '@mp/api'
import { SHARED_MEMORIES, SHARED_MEMORIES_NAME } from '@mp/api'
import type { ChatTag, Message as DomainMessage, ChannelData as DomainChannelData } from '@mp/chat'
import type { Checklist as DomainChecklist } from '@mp/checklists'
import type { Json } from '@mp/core'
import type { Contact, Employee } from '@mp/directory'
import type { MpEvent, Subscription as DomainSubscription, Trigger as DomainTrigger } from '@mp/events'
import type { Run, RunState, Session } from '@mp/sessions'
import type { Actor, Ref, StoredRecord } from '@mp/store'
import type { UsageFilter as DomainUsageFilter, UsageTotals } from '@mp/usage'
import { ASSISTANT_NAME, assistantSummary, isAssistantEmployee } from '../assistant/constants.ts'
import type { Services } from '../services.ts'
import type { StoredRouting } from '../workers.ts'

export const emptyTotals = (): Api.TokenTotals => ({ input: 0, output: 0, cached: 0, reasoning: 0, total: 0, cost: 0, calls: 0 })

export function mapTotals(t: UsageTotals): Api.TokenTotals {
  return {
    input: t.promptTokens,
    output: t.completionTokens,
    cached: t.cachedTokens,
    reasoning: t.reasoningTokens,
    total: t.promptTokens + t.completionTokens,
    cost: t.costUsd,
    calls: t.calls,
  }
}

const ROUTING_RULE: Record<string, Api.RoutingRule> = {
  session_tag: 'session_tag',
  subscription: 'subscription',
  member: 'subscription',
  employee_tag: 'employee_tag',
  thread_participant: 'employee_tag',
  trigger: 'trigger',
  watch: 'watch',
  fallback: 'fallback',
}

export const routingRule = (reason: string): Api.RoutingRule => ROUTING_RULE[reason] ?? 'fallback'

export function routingOf(e: MpEvent): StoredRouting | undefined {
  const r = (e.data as { routing?: unknown }).routing
  return r && typeof r === 'object' ? (r as StoredRouting) : undefined
}

/**
 * Routed, but only a fallback router got it: nothing matched. An event with
 * no deliveries at all (e.g. a session's own message, which the router skips)
 * went nowhere and isn't unmatched.
 */
export function isUnmatched(e: MpEvent): boolean {
  const r = routingOf(e)
  return !!r && r.deliveries.length > 0 && r.deliveries.every((d) => d.reason === 'fallback')
}

export function mapEvent(e: MpEvent): Api.ApiEvent {
  const d = e.data
  const routing = routingOf(e)
  const matched = routing
    ? [...new Set(routing.deliveries.map((x) => routingRule(x.reason)).filter((r) => r !== 'fallback'))]
    : undefined
  const data: Api.EventData = {
    ...(d as Record<string, unknown>),
    source: d.source,
    type: d.type,
    dedupeKey: e.key ?? '',
    ...(d.subject ? { subject: { system: d.subject.system, ref: d.subject.id } } : {}),
    ...(d.actorContactId ? { actorId: d.actorContactId } : {}),
    payload: (d.payload ?? null) as Api.Json,
    receivedAt: d.receivedAt,
    routed: d.routed,
    ...(matched ? { matched } : {}),
    ...(routing ? { deliveries: routing.deliveries.length } : {}),
  }
  return { ...e, data }
}

export function mapSubscription(s: DomainSubscription): Api.Subscription {
  const d = s.data
  return {
    ...s,
    data: {
      ...(d as Record<string, unknown>),
      sessionId: d.sessionId,
      subject: { system: d.subject.system, ref: d.subject.id },
      primary: d.primary,
      active: d.active,
    },
  }
}

export function mapChecklist(c: DomainChecklist): Api.Checklist {
  return {
    ...c,
    data: {
      sessionId: c.data.sessionId,
      items: c.data.items.map((i) => ({
        id: i.id,
        text: i.text,
        required: i.required,
        checked: i.checked,
        evidence: i.evidence,
        ...(i.checkedAt ? { checkedAt: i.checkedAt } : {}),
        ...(i.needsReview && i.review !== 'none'
          ? {
              review: {
                state: i.review,
                ...(i.reviewerSessionId ? { reviewerSessionId: i.reviewerSessionId } : {}),
                ...(i.reviewNotes ? { note: i.reviewNotes } : {}),
              },
            }
          : {}),
      })),
    },
  }
}

export const checklistCounts = (c: DomainChecklist | null) => {
  if (!c?.data.items.length) return undefined
  const done = c.data.items.filter((i) => i.checked && (!i.needsReview || i.review === 'passed')).length
  return { done, total: c.data.items.length }
}

export function apiActor(a: { kind?: string; type?: string; id: string }): Api.ApiActor {
  const t = a.kind ?? a.type
  return { type: t === 'contact' ? 'contact' : t === 'session' ? 'session' : 'system', id: a.id }
}

/** Converts the API usage filter to the usage service's. */
export function usageFilter(q: Record<string, string | undefined>): DomainUsageFilter {
  const f: DomainUsageFilter = {}
  const keys = [
    'runId',
    'employeeId',
    'sessionId',
    'rootSessionId',
    'projectId',
    'requesterId',
    'templateId',
    'model',
    'since',
    'until',
  ] as const
  for (const k of keys) if (q[k]) f[k] = q[k]
  return f
}

/** A session's place for a viewer: a harness chat channel they may not see keeps its system, not its name. */
export function shownPlace(where: { place: Api.SessionPlace; channelId?: string }, hidden?: Set<string>): Api.SessionPlace {
  if (!where.channelId || !hidden?.has(where.channelId)) return where.place
  const { channel: _hidden, ...rest } = where.place
  return rest
}

/** Per-request memoised lookups and the mappings that need them. */
export class Views {
  private emp = new Map<string, Promise<Employee | null>>()
  private empByContact = new Map<string, Promise<Employee | null>>()
  private con = new Map<string, Promise<Contact | null>>()
  private ses = new Map<string, Promise<Session | null>>()

  constructor(readonly s: Services) {}

  employee(id: string) {
    if (!this.emp.has(id)) this.emp.set(id, this.s.directory.employees.get(id))
    return this.emp.get(id)!
  }
  employeeOfContact(contactId: string) {
    if (!this.empByContact.has(contactId)) this.empByContact.set(contactId, this.s.directory.employees.byContact(contactId))
    return this.empByContact.get(contactId)!
  }
  contact(id: string) {
    if (!this.con.has(id)) this.con.set(id, this.s.directory.contacts.get(id))
    return this.con.get(id)!
  }
  session(id: string) {
    if (!this.ses.has(id)) this.ses.set(id, this.s.sessions.get(id))
    return this.ses.get(id)!
  }

  /** An employee's id and name; the dashboard assistant (no employee record) as "Assistant". */
  async employeeSummary(id: string): Promise<Api.EmployeeSummary> {
    if (isAssistantEmployee(id)) return assistantSummary()
    // Dreaming's proposals and runs for the shared memories (src/housekeeping).
    if (id === SHARED_MEMORIES) return { id, name: SHARED_MEMORIES_NAME }
    const e = await this.employee(id)
    return { id, name: e?.data.name ?? id }
  }

  /** An employee's display name, or undefined for an unknown id; the assistant is "Assistant". */
  async employeeName(id: string): Promise<string | undefined> {
    if (isAssistantEmployee(id)) return ASSISTANT_NAME
    return (await this.employee(id))?.data.name
  }

  async tokens(filter: DomainUsageFilter): Promise<Api.TokenTotals> {
    return mapTotals(await this.s.usage.totals(filter))
  }

  /** Runs of a session, oldest first. */
  runsOf(sessionId: string): Promise<Run[]> {
    return this.s.sessions.runs({ sessionId })
  }

  async latestRunState(sessionId: string): Promise<RunState | null> {
    const runs = await this.runsOf(sessionId)
    return runs.at(-1)?.data.state ?? null
  }

  /**
   * A row of the sessions list; `origin` comes from `sessionOrigins` (session-list.ts). `hidden`: harness chat
   * channels the viewer may not see, whose names stay out of the row's place.
   */
  async sessionListItem(
    session: Session,
    origin: Api.SessionStartedFrom = 'manual',
    hidden?: Set<string>,
  ): Promise<Api.SessionListItem> {
    const [employee, runs, tokens, children, checklist, links] = await Promise.all([
      this.employeeSummary(session.data.employeeId),
      this.runsOf(session.id),
      this.tokens({ sessionId: session.id }),
      this.s.records.store.records.count('session', { 'parent.sessionId': session.id }),
      this.s.records.getByKey<DomainChecklist['data']>('checklist', session.id),
      this.s.records.links({ from: { kind: 'session', id: session.id } }),
    ])
    const counts = checklistCounts(checklist as DomainChecklist | null)
    const last = runs.at(-1)
    const requesterId =
      links.find((l) => l.role === 'requested_by' && l.to.kind === 'contact')?.to.id ??
      runs.find((r) => r.data.requesterId)?.data.requesterId
    const projectLinks = links.filter((l) => l.to.kind === 'project' && l.role !== 'mentions')
    const projectId = (projectLinks.find((l) => l.role === 'works_on') ?? projectLinks[0])?.to.id
    const [requester, project, outcome, where] = await Promise.all([
      requesterId ? this.contact(requesterId) : null,
      projectId ? this.s.records.get<{ name?: string }>('project', projectId) : null,
      this.outcome(session),
      this.place(session, runs),
    ])
    const place = where && shownPlace(where, hidden)
    return {
      session: session as Api.Session,
      employee,
      runState: last?.data.state ?? null,
      tokens,
      children,
      ...(counts ? { checklist: counts } : {}),
      lastActivityAt: last && last.updatedAt > session.updatedAt ? last.updatedAt : session.updatedAt,
      startedFrom: origin,
      ...(requester ? { requester: { id: requester.id, name: requester.data.name } } : {}),
      ...(project ? { project: { id: project.id, name: project.data.name ?? project.id } } : {}),
      ...(outcome ? { outcome } : {}),
      ...(place ? { place } : {}),
    }
  }

  /** The person a session is for: its `requested_by` link, else the first run's requester that has one. */
  async requester(session: Session, runs?: Run[]): Promise<{ id: string; name: string } | undefined> {
    const [links, all] = await Promise.all([
      this.s.records.links({ from: { kind: 'session', id: session.id }, to: { kind: 'contact' }, role: 'requested_by' }),
      runs ?? this.runsOf(session.id),
    ])
    const id = links[0]?.to.id ?? all.find((r) => r.data.requesterId)?.data.requesterId
    const c = id ? await this.contact(id) : null
    return c ? { id: c.id, name: c.data.name } : undefined
  }

  /**
   * Where a session's work came in: the event that started its first run, or, when another run (an intake's,
   * another session's) started it, that run's event. A harness chat channel comes with its id (`channelId`), so a
   * caller can leave out the name of a channel the viewer may not see. Null for a session with nothing to say.
   */
  async place(session: Session, runs?: Run[]): Promise<{ place: Api.SessionPlace; channelId?: string } | null> {
    if (session.data.meta?.redacted === true) return null
    try {
      const first = (runs ?? (await this.runsOf(session.id)))[0]
      let cause = first?.data.cause
      if (cause && cause.type !== 'event' && cause.parentRunId) {
        const parent = await this.s.records.get<Run['data']>('run', cause.parentRunId)
        cause = parent?.data.cause
      }
      if (cause?.type !== 'event' || !cause.eventId) return null
      const ev = await this.s.records.get<MpEvent['data']>('event', cause.eventId)
      if (!ev) return null
      const system = ev.data.source
        .replace(/^(mcp|integration|integrations)[:.]/, '')
        .split(':')[0]!
        .toLowerCase()
      const p = (ev.data.payload ?? {}) as Record<string, Json>
      const str = (v: Json | undefined) => (typeof v === 'string' && v ? v : undefined)
      if (system === 'slack') {
        const dm = p.channel_type === 'im' || p.channel_type === 'mpim'
        const channel = dm ? undefined : str(p.channel_name)
        return { place: { system, ...(channel ? { channel } : {}), ...(dm ? { dm } : {}) } }
      }
      if (system === 'telegram') {
        const dm = p.dm === true || p.chat_type === 'private'
        const channel = dm ? undefined : str(p.chat_title)
        return { place: { system, ...(channel ? { channel } : {}), ...(dm ? { dm } : {}) } }
      }
      if (system === 'chat') {
        const channelId = str(p.channelId)
        const ch = channelId ? await this.s.records.get<DomainChannelData>('channel', channelId) : null
        if (!ch) return { place: { system } }
        return {
          place: { system, ...(ch.data.dm ? { dm: true } : { channel: ch.data.name }) },
          channelId: ch.id,
        }
      }
      return { place: { system } }
    } catch {
      return null
    }
  }

  /** What a session did and waits for (the stdlib's sessionOutcome), or null without the stdlib or on a failure. */
  async outcome(session: Session): Promise<Api.SessionOutcome | null> {
    // A private session shown redacted (an admin outside the DM): nothing it holds, so no outcome either.
    if (!this.s.sessionOutcome || session.data.meta?.redacted === true) return null
    try {
      const o = await this.s.sessionOutcome(session)
      return Object.keys(o).length ? o : null
    } catch {
      return null
    }
  }

  async sessionLabel(session: Session): Promise<string> {
    if (isAssistantEmployee(session.data.employeeId)) return `@assistant#${session.data.slug}`
    const e = await this.employee(session.data.employeeId)
    return `@${e?.key ?? e?.data.name ?? 'employee'}#${session.data.slug}`
  }

  /** Whether a session is its employee's router context (an internal detail: it speaks as the employee). */
  isRouter(session: Session): boolean {
    return session.data.meta?.role === 'router'
  }

  async author(a: { kind: string; id: string }): Promise<Api.MessageData['author']> {
    if (a.kind === 'session') {
      const s = await this.session(a.id)
      if (s && this.isRouter(s)) {
        const e = await this.employee(s.data.employeeId)
        if (e) return { type: 'employee', id: e.id, name: e.data.name, ...(e.key ? { handle: e.key } : {}) }
      }
      return { type: 'session', id: a.id, name: s ? await this.sessionLabel(s) : a.id }
    }
    const c = await this.contact(a.id)
    if (c?.data.kind === 'ai') {
      const e = await this.employeeOfContact(c.id)
      if (e) return { type: 'employee', id: e.id, name: e.data.name, ...(e.key ? { handle: e.key } : {}) }
    }
    if (c?.data.kind === 'agent') {
      const sponsor = typeof c.data.sponsor === 'string' ? await this.contact(c.data.sponsor) : null
      return { type: 'person', id: a.id, name: c.data.name, ...(sponsor ? { agentFor: sponsor.data.name } : {}) }
    }
    return { type: 'person', id: a.id, name: c?.data.name ?? a.id }
  }

  mapTags(tags: ChatTag[]): Api.ChatTag[] {
    const out: Api.ChatTag[] = []
    for (const t of tags) {
      if (t.type === 'employee') out.push({ type: 'employee', id: t.employeeId, text: t.raw })
      else if (t.type === 'session') out.push({ type: 'session', id: t.sessionId, text: t.raw })
      else if (t.type === 'person') out.push({ type: 'person', id: t.contactId, text: t.raw })
    }
    return out
  }

  /** The session handling a thread: the primary subscriber, else the first. */
  async threadSession(rootId: string): Promise<string | undefined> {
    const subs = await this.s.events.subscriptions.forSubject({ system: 'mp', id: rootId })
    return (subs.find((x) => x.data.primary) ?? subs[0])?.data.sessionId
  }

  async message(m: DomainMessage, opts: { summary?: boolean } = {}): Promise<Api.Message> {
    const d = m.data
    const data: Api.MessageData = {
      channelId: d.channelId,
      threadId: d.threadId ?? null,
      author: await this.author(d.author),
      text: d.text,
      tags: this.mapTags(d.tags ?? []),
      mentions: d.mentions ?? [],
      createdAt: d.createdAt,
      ...(d.editedAt ? { editedAt: d.editedAt } : {}),
      ...(d.deleted ? { deleted: true } : {}),
      ...(d.reactions && Object.keys(d.reactions).length ? { reactions: d.reactions } : {}),
      ...(d.attachments?.length && !d.deleted ? { attachments: d.attachments } : {}),
    }
    if (!d.threadId && opts.summary !== false) {
      const replies = await this.s.records.query<DomainMessage['data']>('message', {
        where: { threadId: m.id },
        orderBy: { field: 'createdAt', dir: 'desc' },
        limit: 1,
      })
      data.replyCount = replies.total
      if (replies.items[0]) data.lastReplyAt = replies.items[0].data.createdAt
      const sessionId = await this.threadSession(m.id)
      if (sessionId) data.sessionId = sessionId
    }
    return { ...m, data }
  }

  async member(ref: Ref): Promise<Api.ChatMember> {
    if (ref.kind === 'session') {
      const s = await this.session(ref.id)
      if (s && this.isRouter(s)) {
        const e = await this.employee(s.data.employeeId)
        if (e) return { type: 'employee', id: e.id, label: e.data.name }
      }
      return { type: 'session', id: ref.id, label: s ? await this.sessionLabel(s) : ref.id }
    }
    if (ref.kind === 'employee') {
      const e = await this.employee(ref.id)
      return { type: 'employee', id: ref.id, label: e?.data.name ?? ref.id }
    }
    const c = await this.contact(ref.id)
    if (c?.data.kind === 'ai') {
      const e = await this.employeeOfContact(c.id)
      if (e) return { type: 'employee', id: e.id, label: e.data.name }
    }
    if (c?.data.kind === 'agent') {
      const sponsor = typeof c.data.sponsor === 'string' ? await this.contact(c.data.sponsor) : null
      return {
        type: 'person',
        id: ref.id,
        label: c.data.name,
        online: c.data.online === true,
        ...(sponsor ? { agentFor: sponsor.data.name } : {}),
      }
    }
    return { type: 'person', id: ref.id, label: c?.data.name ?? ref.id }
  }

  async channel(ch: StoredRecord<DomainChannelData>): Promise<Api.Channel> {
    const members = await this.s.chat.members(ch.id)
    const d = ch.data
    return {
      ...ch,
      data: {
        ...(d as Record<string, unknown>),
        name: d.name,
        ...(d.topic ? { topic: d.topic } : {}),
        dm: (d as { dm?: boolean }).dm === true,
        archived: d.archived,
        ...(d.contextSessionId ? { contextId: d.contextSessionId } : {}),
        createdBy: apiActor(d.createdBy),
        members: await Promise.all(members.map((m) => this.member(m))),
      },
    }
  }

  async triggerContext(t: DomainTrigger): Promise<string | null> {
    const target = t.data.target
    if (target.type === 'session') return target.sessionId
    if (target.type === 'procedure')
      return (await this.s.directory.procedures.get(target.procedureId))?.data.contextSessionId ?? null
    return this.s.routerSessionFor(t.data.employeeId)
  }

  async trigger(t: DomainTrigger): Promise<Api.Trigger> {
    const d = t.data
    const contextId = await this.triggerContext(t)
    return {
      ...t,
      data: {
        ...(d as Record<string, unknown>),
        name: d.name,
        employeeId: d.employeeId,
        source: d.match.source ?? '*',
        type: d.match.type ?? '*',
        ...(d.match.where ? { filters: d.match.where as Record<string, Api.Json> } : {}),
        contextId: contextId ?? '',
        fork: d.fork || d.target.type === 'procedure',
        mode: d.mode,
        enabled: d.enabled,
      },
    }
  }

  /** Synthesised delivery records of an event, from its stored routing. */
  deliveries(e: MpEvent): Api.Delivery[] {
    const routing = routingOf(e)
    if (!routing) return []
    return routing.deliveries.map((d, i) => ({
      kind: 'delivery',
      id: `${e.id}.${i}`,
      version: 1,
      key: null,
      createdAt: routing.at,
      updatedAt: routing.at,
      data: {
        eventId: e.id,
        sessionId: d.outcome.sessionId ?? d.sessionId,
        rule: routingRule(d.reason),
        ...(d.triggerId ? { triggerId: d.triggerId } : {}),
        ...(d.subscriptionId ? { subscriptionId: d.subscriptionId } : {}),
        expectedToAct: d.expectedToAct,
        ...(d.outcome.runId ? { runId: d.outcome.runId } : {}),
        inbox: d.outcome.type === 'inbox' || d.outcome.type === 'woke',
        reason: d.reason,
        outcome: d.outcome.type,
        ...(d.outcome.reason ? { skipped: d.outcome.reason } : {}),
      },
    }))
  }
}

export const toJson = <T>(v: T): Json => v as unknown as Json

export const actorOf = (contactId: string): Actor => ({ type: 'contact', id: contactId })
