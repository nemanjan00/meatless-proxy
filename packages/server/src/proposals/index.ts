import type * as Api from '@mp/api'
import { ConflictError, DeniedError, NotFoundError, ValidationError, errorMessage, isMpError, type Json } from '@mp/core'
import type { Employee } from '@mp/directory'
import {
  BASIC_TOOLS,
  EMPLOYEE_CHANGE,
  EMPLOYEE_NEW,
  EMPLOYEE_PRESETS,
  MEMORY_CLEANUP,
  PROPOSAL_APPROVED,
  PROPOSAL_EVENT_SOURCE,
  PROPOSAL_KIND,
  PROPOSAL_REJECTED,
  SKILL_INSTALL,
  SKILL_LEARN,
  parseEmployeeSetup,
  proposalSchema,
  type EmployeeSetup,
  type ProposalData,
} from '@mp/stdlib'
import type { Actor, StoredRecord } from '@mp/store'
import { type Context, Hono } from 'hono'
import { principalOf } from '../auth/guard.ts'
import { BadRequestError, jsonBody, requireString } from '../http/util.ts'
import { actorOf, type Views } from '../http/views.ts'
import { cleanupView, memoryCleanupHandler } from '../housekeeping/cleanup.ts'
import { skillLearnHandler, skillLearnView } from '../housekeeping/learning.ts'
import { createEmployee, provisionEmployee } from '../provision.ts'
import type { Services } from '../services.ts'
import { skillProposalHandlers, skillProposalView } from './skills.ts'

/**
 * Proposals (docs/spec.md#proposals): changes an employee drafted for a person, e.g. a new employee
 * (`employee.new`), a change to one (`employee.change`), a public skill to install (`skill.install`), or a method the review learned (`skill.learn`). The stdlib's tools create them; admins
 * review, edit, approve or reject them here. Approving runs the type's handler once (a double click,
 * a retry or a second admin changes nothing), and the proposing session hears the decision as an
 * event on the proposal's subject.
 */

export type Proposal = StoredRecord<ProposalData>

/** What a proposal type does on approval. */
export interface ProposalHandler {
  /** Checks a payload (as proposed, or as the admin edited it) before approval; returns it normalized. */
  check(payload: unknown, proposal: Proposal): Promise<Record<string, Json>>
  /**
   * Applies it. Called once per approval; after a crash mid-way, again with the result so far (`proposal.data.result`),
   * so it must pick up where it stopped. `save` stores progress.
   */
  apply(proposal: Proposal, actor: Actor, save: (result: Record<string, Json>) => Promise<void>): Promise<Record<string, Json>>
  /** One line for the proposer on what approving it did. */
  done(proposal: Proposal): Promise<string>
}

/** An approval that claimed a proposal and hasn't finished after this long is resumed by the next approval. */
const STALE_CLAIM_MS = 5 * 60_000

const locks = new Map<string, Promise<unknown>>()
/** Runs `fn` after any earlier call with the same key (in this process). */
function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  const tail = next.catch(() => {})
  locks.set(key, tail)
  void tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key)
  })
  return next
}

const whenOf = (sc: { every?: string; cron?: string; at?: string }) => ({
  ...(sc.every ? { every: sc.every } : {}),
  ...(sc.cron ? { cron: sc.cron } : {}),
  ...(sc.at ? { at: sc.at } : {}),
})

/** The employee handlers: `employee.new` creates and provisions one; `employee.change` changes one. */
export function employeeHandlers(s: Services): Record<string, ProposalHandler> {
  const channelId = async (ref: string) => {
    const ch = (await s.chat.getChannel(ref)) ?? (await s.chat.channelByName(ref.replace(/^#/, '')))
    if (!ch || ch.data.dm || ch.data.archived) throw new ValidationError(`channel ${ref} not found`)
    return ch.id
  }

  /** Checks what a setup names: projects, channels (as ids), schedules. */
  const checkRefs = async (setup: EmployeeSetup) => {
    for (const p of setup.projects ?? [])
      if (!(await s.directory.projects.get(p))) throw new ValidationError(`project ${p} not found`)
    if (setup.channels) setup.channels = [...new Set(await Promise.all(setup.channels.map(channelId)))]
    for (const [i, sc] of (setup.schedules ?? []).entries()) {
      if (!s.schedules) break
      const tz = sc.timezone ?? (await s.schedules.defaultTimezone())
      try {
        s.schedules.resolveWhen(whenOf(sc), tz)
      } catch (e) {
        throw new ValidationError(`schedules[${i}]: ${errorMessage(e)}`)
      }
      if (sc.channel) await channelId(sc.channel)
    }
  }

  /** Creates the schedules not created yet (`done` of them were), saving each id as it goes. */
  const addSchedules = async (
    employeeId: string,
    setup: EmployeeSetup,
    p: Proposal,
    actor: Actor,
    result: Record<string, Json>,
    save: (r: Record<string, Json>) => Promise<void>,
  ) => {
    const ids = [...((p.data.result?.scheduleIds as string[] | undefined) ?? [])]
    if (!s.schedules) return ids
    for (const sc of (setup.schedules ?? []).slice(ids.length)) {
      const timezone = sc.timezone ?? (await s.schedules.defaultTimezone())
      const t = await s.schedules.create(
        {
          employeeId,
          instruction: sc.instruction,
          when: s.schedules.resolveWhen(whenOf(sc), timezone),
          timezone,
          requesterId: p.data.requesterId,
          ...(sc.channel ? { report: { type: 'chat' as const, channelId: await channelId(sc.channel) } } : {}),
        },
        actor,
      )
      ids.push(t.id)
      await save({ ...result, scheduleIds: ids })
    }
    return ids
  }

  const setLimits = async (employeeId: string, setup: EmployeeSetup, actor: Actor) => {
    if (!setup.limits) return undefined
    const l = await s.usage.limits.set(
      {
        target: { type: 'employee', id: employeeId },
        period: 'day',
        ...(setup.limits.maxTokensPerDay ? { maxTokens: setup.limits.maxTokensPerDay } : {}),
        ...(setup.limits.maxCostUsdPerDay ? { maxCostUsd: setup.limits.maxCostUsdPerDay } : {}),
      },
      { actor },
    )
    return l.id
  }

  const integrationsLine = (setup: EmployeeSetup) =>
    setup.integrations?.length ? ` Integrations an admin still has to connect: ${setup.integrations.join(', ')}.` : ''

  return {
    [EMPLOYEE_NEW]: {
      async check(payload, p) {
        const setup = parseEmployeeSetup(payload, 'new')
        if (!setup.toolAllow) setup.toolAllow = [...BASIC_TOOLS]
        await checkRefs(setup)
        const taken = await s.directory.employees.byHandle(setup.handle ?? setup.name!)
        if (taken && taken.data.proposalId !== p.id) throw new ConflictError(`@${setup.handle ?? setup.name} is taken`)
        return setup as Record<string, Json>
      },
      async apply(p, actor, save) {
        const setup = p.data.payload as EmployeeSetup
        let result: Record<string, Json> = { ...(p.data.result ?? {}) }
        // A resumed approval finds the employee it created (it carries the proposal's id).
        const found = await s.directory.employees.byHandle(setup.handle ?? setup.name!)
        let employee: Employee
        let routerSessionId: string
        if (found && found.data.proposalId === p.id) {
          employee = found
          for (const pr of setup.projects ?? [])
            await s.directory.projects.addMember(pr, employee.data.contactId, 'member', {}, { actor })
          routerSessionId = (
            await provisionEmployee(s, employee.id, actor, setup.channels?.length ? { channels: setup.channels } : {})
          ).routerSessionId
        } else {
          const r = await createEmployee(
            s,
            {
              name: setup.name!,
              ...(setup.handle ? { handle: setup.handle } : {}),
              ...(setup.role ? { role: setup.role } : {}),
              ...(setup.description ? { description: setup.description } : {}),
              ...(setup.personality ? { personality: setup.personality } : {}),
              ...(setup.instructions ? { instructions: setup.instructions } : {}),
              ...(setup.model ? { model: setup.model } : {}),
              ...(setup.projects?.length ? { projects: setup.projects } : {}),
              ...(setup.channels?.length ? { channels: setup.channels } : {}),
              toolAllow: setup.toolAllow ?? [...BASIC_TOOLS],
              ...(setup.toolDeny ? { toolDeny: setup.toolDeny } : {}),
              ...(setup.watch?.length ? { watch: setup.watch } : {}),
              proposalId: p.id,
            },
            actor,
          )
          employee = r.employee
          routerSessionId = r.routerSessionId
        }
        result = { ...result, employeeId: employee.id, routerSessionId }
        await save(result)
        const scheduleIds = await addSchedules(employee.id, setup, p, actor, result, save)
        const limitId = await setLimits(employee.id, setup, actor)
        return { ...result, scheduleIds, ...(limitId ? { limitId } : {}) }
      },
      async done(p) {
        const setup = p.data.payload as EmployeeSetup
        const id = p.data.result?.employeeId as string | undefined
        const e = id ? await s.directory.employees.get(id) : null
        return `${e?.data.name ?? setup.name} (@${e?.key ?? setup.handle}, ${id}) is set up, with its own #requests-${e?.key ?? setup.handle} channel.${integrationsLine(setup)}`
      },
    },

    [EMPLOYEE_CHANGE]: {
      async check(payload, p) {
        const target = p.data.target?.kind === 'employee' ? await s.directory.employees.get(p.data.target.id) : null
        if (!target) throw new NotFoundError('employee', p.data.target?.id ?? '?')
        // The proposer never changes itself, whatever the payload says (the tools refuse it too). The harness's own
        // proposals about an employee (the housekeeping review) are not the employee's: no tool can draft one.
        if (target.id === p.data.proposedBy.employeeId && !p.data.proposedBy.system)
          throw new DeniedError("an employee can't propose changes to itself")
        const setup = parseEmployeeSetup(payload, 'change')
        if (!Object.keys(setup).length) throw new ValidationError('the change is empty')
        await checkRefs(setup)
        return setup as Record<string, Json>
      },
      async apply(p, actor, save) {
        const setup = p.data.payload as EmployeeSetup
        const e = await s.directory.employees.require(p.data.target!.id)
        const applied: string[] = []
        const patch: Record<string, unknown> = {}
        for (const k of ['personality', 'instructions', 'model', 'toolAllow', 'toolDeny', 'watch'] as const)
          if (setup[k] !== undefined) {
            patch[k] = setup[k]
            applied.push(k)
          }
        if (Object.keys(patch).length) await s.directory.employees.update(e.id, patch, { actor })
        const contactPatch = {
          ...(setup.role !== undefined ? { role: setup.role } : {}),
          ...(setup.description !== undefined ? { bio: setup.description } : {}),
        }
        if (Object.keys(contactPatch).length) {
          await s.directory.contacts.update(e.data.contactId, contactPatch, { actor })
          applied.push(...Object.keys(contactPatch).map((k) => (k === 'bio' ? 'description' : k)))
        }
        for (const pr of setup.projects ?? []) await s.directory.projects.addMember(pr, e.data.contactId, 'member', {}, { actor })
        for (const ch of setup.channels ?? [])
          if (!(await s.chat.members(ch)).some((m) => m.kind === 'employee' && m.id === e.id))
            await s.chat.addMember(ch, { kind: 'employee', id: e.id }, actor)
        if (setup.projects?.length) applied.push('projects')
        if (setup.channels?.length) applied.push('channels')
        const result: Record<string, Json> = { employeeId: e.id, applied }
        await save(result)
        const scheduleIds = await addSchedules(e.id, setup, p, actor, result, save)
        const limitId = await setLimits(e.id, setup, actor)
        if (scheduleIds.length) applied.push('schedules')
        if (limitId) applied.push('limits')
        return { ...result, applied, scheduleIds, ...(limitId ? { limitId } : {}) }
      },
      async done(p) {
        const applied = (p.data.result?.applied as string[] | undefined) ?? []
        const e = await s.directory.employees.get(p.data.target!.id)
        return `${e?.data.name ?? p.data.target!.id} now has the change (${applied.join(', ') || 'nothing new'}).${integrationsLine(p.data.payload as EmployeeSetup)}`
      },
    },
  }
}

/** Proposals: listing, reviewing, approving and rejecting them, and telling the proposer. */
export class Proposals {
  private handlers: Record<string, ProposalHandler>

  constructor(
    private s: Services,
    handlers?: Record<string, ProposalHandler>,
  ) {
    if (!s.records.kinds.has(PROPOSAL_KIND)) s.records.kinds.define(proposalSchema)
    this.handlers = handlers ?? {
      ...employeeHandlers(s),
      ...skillProposalHandlers(s),
      [MEMORY_CLEANUP]: memoryCleanupHandler(s),
      [SKILL_LEARN]: skillLearnHandler(s),
    }
  }

  get(id: string) {
    return this.s.records.get<ProposalData>(PROPOSAL_KIND, id)
  }

  async require(id: string): Promise<Proposal> {
    const p = await this.get(id)
    if (!p) throw new NotFoundError('proposal', id)
    return p
  }

  /** Proposals, newest first (at most 200); `requesterId`: only those that person asked for. */
  async list(q: { state?: Api.ProposalState; requesterId?: string } = {}): Promise<Proposal[]> {
    const where = {
      ...(q.state ? { state: q.state } : {}),
      ...(q.requesterId ? { requesterId: q.requesterId } : {}),
    }
    const page = await this.s.records.query<ProposalData>(PROPOSAL_KIND, {
      ...(Object.keys(where).length ? { where } : {}),
      orderBy: { field: 'createdAt', dir: 'desc' },
      limit: 200,
    })
    return page.items
  }

  private handler(type: string): ProposalHandler {
    const h = this.handlers[type]
    if (!h) throw new ValidationError(`no handler for proposals of type ${type}`)
    return h
  }

  private async write(p: Proposal, data: ProposalData): Promise<Proposal> {
    return this.s.records.update<ProposalData>(PROPOSAL_KIND, p.id, data, { replace: true, expectedVersion: p.version })
  }

  /**
   * Approves a proposal as `by` (an admin), with the payload as they edited it, and applies it once:
   * approving an approved proposal (a double click, another admin) returns it unchanged, `applied: false`.
   * A failure puts it back to pending with the error.
   */
  approve(
    id: string,
    by: string,
    body: { payload?: unknown; note?: string } = {},
  ): Promise<{ proposal: Proposal; applied: boolean }> {
    return serial(`proposal:${id}`, async () => {
      let p = await this.require(id)
      if (p.data.state === 'approved') return { proposal: p, applied: false }
      if (p.data.state === 'rejected') throw new ConflictError('this proposal was rejected')
      const resuming = p.data.state === 'approving'
      if (resuming && this.s.clock.now() - Date.parse(p.data.claimedAt ?? p.updatedAt) < STALE_CLAIM_MS)
        return { proposal: p, applied: false }
      const handler = this.handler(p.data.type)
      // A resumed approval keeps the payload it claimed with.
      const payload = resuming ? p.data.payload : await handler.check(body.payload ?? p.data.payload, p)
      const { error: _e, ...rest } = p.data
      try {
        p = await this.write(p, {
          ...rest,
          state: 'approving',
          payload,
          claimedAt: this.s.clock.iso(),
          decidedBy: by,
          ...(body.note?.trim() ? { note: body.note.trim() } : {}),
        })
      } catch (e) {
        // Someone else claimed it first: theirs applies it.
        if (isMpError(e, 'conflict')) return { proposal: await this.require(id), applied: false }
        throw e
      }
      const actor = actorOf(by)
      let result: Record<string, Json>
      try {
        result = await handler.apply(p, actor, async (r) => {
          p = await this.write(p, { ...p.data, result: r })
        })
      } catch (e) {
        const cur = await this.require(id)
        const { claimedAt: _c, ...back } = cur.data
        await this.write(cur, { ...back, state: 'pending', error: errorMessage(e) })
        this.s.logger.warn('proposal approval failed', { proposalId: id, err: errorMessage(e) })
        throw e
      }
      const { claimedAt: _c, ...done } = p.data
      p = await this.write(p, { ...done, state: 'approved', decidedAt: this.s.clock.iso(), result })
      this.s.logger.info('proposal approved', { proposalId: id, type: p.data.type, by })
      await this.tellProposer(p, by, `approved. ${await handler.done(p)}`)
      return { proposal: p, applied: true }
    })
  }

  /** Rejects a pending proposal with a note the proposer hears. Rejecting a rejected one returns it. */
  reject(id: string, by: string, note: string): Promise<Proposal> {
    return serial(`proposal:${id}`, async () => {
      const p = await this.require(id)
      if (p.data.state === 'rejected') return p
      if (p.data.state !== 'pending') throw new ConflictError(`this proposal is ${p.data.state}`)
      const { error: _e, ...rest } = p.data
      const r = await this.write(p, {
        ...rest,
        state: 'rejected',
        note: note.trim(),
        decidedBy: by,
        decidedAt: this.s.clock.iso(),
      })
      this.s.logger.info('proposal rejected', { proposalId: id, by })
      await this.tellProposer(r, by, `rejected: ${note.trim()}`)
      return r
    })
  }

  /** The decision, as an event on the proposal's subject: the proposing session is subscribed, and wakes. */
  private async tellProposer(p: Proposal, by: string, what: string) {
    // The harness drafted it (dreaming, the review): no session waits to hear.
    if (p.data.proposedBy.system) return
    const admin = await this.s.directory.contacts.get(by)
    const requester = await this.s.directory.contacts.get(p.data.requesterId)
    const approved = p.data.state === 'approved'
    const notAdded = approved ? p.data.held.filter((h) => !(h.field in p.data.payload)) : []
    const text = [
      `${admin?.data.name ?? 'An admin'} ${what.replace(/^(\w+)/, `$1 your proposal "${p.data.title}"`)}`,
      notAdded.length ? `Held items the admin didn't add: ${notAdded.map((h) => h.field).join(', ')}.` : '',
      approved
        ? `Tell ${requester?.data.name ?? 'the person who asked'} it's ready and what's next.`
        : `Tell ${requester?.data.name ?? 'the person who asked'}, with the reason, and offer to revise it.`,
    ]
      .filter(Boolean)
      .join(' ')
    await this.s.events.ingest({
      source: PROPOSAL_EVENT_SOURCE,
      type: approved ? PROPOSAL_APPROVED : PROPOSAL_REJECTED,
      subject: { system: 'mp', id: p.id },
      employeeId: p.data.proposedBy.employeeId,
      actorContactId: by,
      dedupeKey: `proposal:${p.id}:${p.data.state}`,
      payload: {
        proposalId: p.id,
        state: p.data.state,
        title: p.data.title,
        ...(p.data.note ? { note: p.data.note } : {}),
        ...(p.data.result ? { result: p.data.result } : {}),
      },
      text,
    })
  }

  /** A proposal as the list shows it. */
  async summary(p: Proposal, v: Views): Promise<Api.ProposalSummary> {
    const requester = await this.s.directory.contacts.get(p.data.requesterId)
    let target: Api.ProposalSummary['target']
    if (p.data.target) {
      const e = p.data.target.kind === 'employee' ? await this.s.directory.employees.get(p.data.target.id) : null
      const k = p.data.target.kind === 'skill' ? await this.s.skills.get(p.data.target.id) : null
      target = { ...p.data.target, name: e?.data.name ?? k?.data.name ?? p.data.target.id }
    }
    return {
      id: p.id,
      type: p.data.type,
      state: p.data.state,
      title: p.data.title,
      ...(p.data.summary ? { summary: p.data.summary } : {}),
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      requester: { id: p.data.requesterId, name: requester?.data.name ?? p.data.requesterId },
      requesterAccess: p.data.requesterAccess,
      proposedBy: {
        employee: await v.employeeSummary(p.data.proposedBy.employeeId),
        sessionId: p.data.proposedBy.sessionId,
        ...(p.data.proposedBy.system ? { system: p.data.proposedBy.system } : {}),
      },
      ...(target ? { target } : {}),
      heldCount: p.data.held.length,
    }
  }

  /** Everything the review page shows: the payload, held items, names for the ids, and the target's current values. */
  async detail(p: Proposal, v: Views): Promise<Api.ProposalDetail> {
    const payload = p.data.payload as Api.EmployeeSetup
    const ids = new Set<string>([...(payload.projects ?? []), ...(payload.channels ?? [])])
    for (const h of p.data.held)
      if ((h.field === 'projects' || h.field === 'channels') && Array.isArray(h.value))
        for (const x of h.value) if (typeof x === 'string') ids.add(x)
    const names: Record<string, string> = {}
    for (const id of ids) {
      const pr = id.startsWith('pro_') ? await this.s.directory.projects.get(id) : null
      if (pr) names[id] = pr.data.name
      else {
        const ch = await this.s.chat.getChannel(id).catch(() => null)
        if (ch) names[id] = `#${ch.data.name}`
      }
    }
    let current: Api.EmployeeSetup | undefined
    if (p.data.type === EMPLOYEE_CHANGE && p.data.target) {
      const e = await this.s.directory.employees.get(p.data.target.id)
      if (e) {
        const c = await this.s.directory.contacts.get(e.data.contactId)
        current = {
          ...(e.data.personality ? { personality: e.data.personality } : {}),
          ...(e.data.instructions ? { instructions: e.data.instructions } : {}),
          ...(e.data.model ? { model: e.data.model } : {}),
          toolAllow: e.data.toolAllow ?? [],
          toolDeny: e.data.toolDeny ?? [],
          ...(c?.data.role ? { role: c.data.role } : {}),
          ...(c?.data.bio ? { description: c.data.bio } : {}),
          ...(e.data.watch?.length ? { watch: e.data.watch } : {}),
        }
      }
    }
    const decider = p.data.decidedBy ? await this.s.directory.contacts.get(p.data.decidedBy) : null
    return {
      ...(await this.summary(p, v)),
      payload,
      held: p.data.held as Api.ProposalHeldItem[],
      ...(p.data.note ? { note: p.data.note } : {}),
      ...(p.data.decidedBy ? { decidedBy: { id: p.data.decidedBy, name: decider?.data.name ?? p.data.decidedBy } } : {}),
      ...(p.data.decidedAt ? { decidedAt: p.data.decidedAt } : {}),
      ...(p.data.result ? { result: p.data.result } : {}),
      ...(p.data.error ? { error: p.data.error } : {}),
      names,
      ...(current ? { current } : {}),
      ...(p.data.type === MEMORY_CLEANUP ? { memoryCleanup: await cleanupView(this.s, p.data.payload) } : {}),
      ...(p.data.type === SKILL_INSTALL ? { skill: await skillProposalView(this.s, p) } : {}),
      ...(p.data.type === SKILL_LEARN ? { skillLearn: await skillLearnView(this.s, p) } : {}),
    }
  }

  /** The inbox item a pending proposal is for an admin (`approval`), or null. */
  async inboxItem(p: Proposal, v: Views): Promise<Omit<Api.InboxItem, 'read'> | null> {
    if (p.data.state !== 'pending') return null
    const requester = await this.s.directory.contacts.get(p.data.requesterId)
    const employee = await v.employeeSummary(p.data.proposedBy.employeeId)
    const held = p.data.held.length
    const system = p.data.proposedBy.system
    return {
      id: `proposal:${p.id}`,
      type: 'approval',
      title: `Approve: ${p.data.title}`,
      detail: system
        ? `${system === 'dreaming' ? 'Dreaming' : 'The housekeeping review'} drafted it for ${employee.name}`
        : `${requester?.data.name ?? 'Someone'} asked ${employee.name}${held ? `; ${held} item${held === 1 ? '' : 's'} held for you` : ''}`,
      at: p.createdAt,
      employee,
      proposalId: p.id,
    }
  }

  /** Pending proposals as inbox items, for admins. */
  async inboxItems(v: Views): Promise<Omit<Api.InboxItem, 'read'>[]> {
    const out: Omit<Api.InboxItem, 'read'>[] = []
    for (const p of (await this.list({ state: 'pending' })).slice(0, 100)) {
      const i = await this.inboxItem(p, v)
      if (i) out.push(i)
    }
    return out
  }
}

/**
 * The proposals API (see `GUARD_RULES`): admins review and decide every proposal; a member reads the ones
 * they asked for (`GET`, read-only); viewers get nothing. Someone else's proposal is a 404 to a member.
 */
export function proposalRoutes(proposals: Proposals, views: () => Views): Hono {
  const app = new Hono()
  const me = (c: Context) => principalOf(c).contactId
  const isAdmin = (c: Context) => principalOf(c).access === 'admin'
  const STATES = new Set(['pending', 'approving', 'approved', 'rejected'])

  /** A proposal as a member who asked for it sees it: no approval error (that is the admin's to fix). */
  const forViewer = (c: Context, d: Api.ProposalDetail): Api.ProposalDetail => {
    if (isAdmin(c)) return d
    const { error: _e, ...rest } = d
    return rest
  }

  app.get('/api/proposals', async (c) => {
    const state = c.req.query('state')
    if (state && !STATES.has(state)) throw new BadRequestError('state must be pending, approving, approved or rejected')
    // Members only ever see their own; an admin asks for theirs with `mine`.
    const mine = !isAdmin(c) || ['1', 'true'].includes(c.req.query('mine') ?? '')
    const v = views()
    const items = await proposals.list({
      ...(state ? { state: state as Api.ProposalState } : {}),
      ...(mine ? { requesterId: me(c) } : {}),
    })
    return c.json({ items: await Promise.all(items.map((p) => proposals.summary(p, v))) })
  })

  app.get('/api/proposals/:id', async (c) => {
    const p = await proposals.require(c.req.param('id'))
    if (!isAdmin(c) && p.data.requesterId !== me(c)) throw new NotFoundError('proposal', p.id)
    return c.json(forViewer(c, await proposals.detail(p, views())))
  })

  app.post('/api/proposals/:id/approve', async (c) => {
    const body = await jsonBody<{ payload?: unknown; note?: unknown }>(c)
    if (body.payload !== undefined && (typeof body.payload !== 'object' || body.payload === null || Array.isArray(body.payload)))
      throw new BadRequestError('payload must be an object')
    if (body.note !== undefined && typeof body.note !== 'string') throw new BadRequestError('note must be a string')
    const r = await proposals.approve(c.req.param('id'), me(c), {
      ...(body.payload !== undefined ? { payload: body.payload } : {}),
      ...(typeof body.note === 'string' ? { note: body.note } : {}),
    })
    return c.json({ proposal: await proposals.detail(r.proposal, views()), applied: r.applied } satisfies Api.ProposalDecision)
  })

  app.post('/api/proposals/:id/reject', async (c) => {
    const body = await jsonBody<{ note?: unknown }>(c)
    const note = requireString(body.note, 'note')
    return c.json(await proposals.detail(await proposals.reject(c.req.param('id'), me(c), note), views()))
  })

  app.get('/api/employee-presets', (c) => c.json(EMPLOYEE_PRESETS.map((p) => ({ ...p })) satisfies Api.EmployeePresetInfo[]))

  return app
}
