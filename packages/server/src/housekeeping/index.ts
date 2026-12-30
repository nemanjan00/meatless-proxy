import type * as Api from '@mp/api'
import { DREAMING_APPLY_MODES, SHARED_MEMORIES, SHARED_MEMORIES_NAME } from '@mp/api'
import { ConflictError, NotFoundError, errorMessage, isMpError, type Json } from '@mp/core'
import type { Employee } from '@mp/directory'
import { latestFiring, nextFirings } from '@mp/events'
import type { WorkerHandle } from '@mp/queue'
import type { MemoryData } from '@mp/memory'
import { MEMORY_CLEANUP, PROPOSAL_KIND, type ProposalData, proposalSchema } from '@mp/stdlib'
import { type Context, Hono } from 'hono'
import { principalOf } from '../auth/guard.ts'
import { ASSISTANT_EMPLOYEE_ID } from '../assistant/constants.ts'
import { BadRequestError, jsonBody } from '../http/util.ts'
import type { Views } from '../http/views.ts'
import { defineCorrectionField } from '../knowledge/memories.ts'
import type { Services } from '../services.ts'
import { type FeatureName, featureOffMessage } from '../features.ts'
import { type DreamOwner, coverageOf, dream, dreamingState, memoriesOf, patchDreamingState } from './dreaming.ts'
import { tryLearn } from './learning.ts'
import { gatherSignals, missingTools, proposeTools, reportText, suggestionsFor, summarize } from './review.ts'
import { strugglesLine } from './struggles.ts'
import {
  DREAMING_STATE_KIND,
  HOUSEKEEPING_RUN_KIND,
  type HousekeepingRunData,
  type HousekeepingRunRecord,
  type RunPatch,
  dreamingStateSchema,
  emptyStats,
  housekeepingRunSchema,
  runKey,
  runView,
} from './runs.ts'

/**
 * Housekeeping (docs/spec.md#housekeeping): per employee, dreaming (memory maintenance, src/housekeeping/
 * dreaming.ts) and the review (src/housekeeping/review.ts), each on its own cron schedule, or now from the
 * employee page. The shared memories (no employee) have their own dreaming run, owner `shared_memories`, shown
 * on the Memory page.
 *
 * A repeatable queue job (the tick) looks for due slots: for each employee and enabled type, the latest
 * firing of its cron at or before now. The run record's key is the type, employee and slot, so a slot is
 * claimed once across restarts, racing ticks and instances; the claim enqueues a job per run (job id = run
 * id). A run saves its progress as it goes; one whose worker died (its claim older than `STALE_CLAIM_MS`)
 * is enqueued again by the next tick and resumes where it stopped.
 */

export const HOUSEKEEPING_QUEUE = 'housekeeping'
export const HOUSEKEEPING_TICK_JOB = 'housekeeping-tick'
/** A run that claimed its work and hasn't saved progress for this long is resumed by the next tick. */
export const STALE_CLAIM_MS = 10 * 60_000
/** The longest period one review covers. */
const MAX_REVIEW_DAYS = 31
const DAY = 86_400_000
/** Review reports with suggestions show in admins' inboxes for this long. */
const INBOX_DAYS = 8

const TYPES: Api.HousekeepingType[] = ['dreaming', 'review']
/** The feature flag of each type (src/features.ts): while off, no runs at all. */
const FLAG: Record<Api.HousekeepingType, FeatureName> = { dreaming: 'dreaming', review: 'housekeeping.review' }

export class Housekeeping {
  constructor(private s: Services) {
    if (!s.records.kinds.has(HOUSEKEEPING_RUN_KIND)) s.records.kinds.define(housekeepingRunSchema)
    if (!s.records.kinds.has(PROPOSAL_KIND)) s.records.kinds.define(proposalSchema)
    if (!s.records.kinds.has(DREAMING_STATE_KIND)) s.records.kinds.define(dreamingStateSchema)
    defineCorrectionField(s.records)
  }

  private get log() {
    return this.s.logger.child({ component: 'housekeeping' })
  }

  async timezone(): Promise<string> {
    return this.s.config.HOUSEKEEPING_TIMEZONE ?? (await this.s.schedules?.defaultTimezone().catch(() => 'UTC')) ?? 'UTC'
  }

  schedule(type: Api.HousekeepingType): { enabled: boolean; cron: string } {
    const c = this.s.config
    return type === 'dreaming'
      ? { enabled: c.DREAMING_ENABLED && c.DREAMING_CRON !== 'off', cron: c.DREAMING_CRON }
      : { enabled: c.REVIEW_ENABLED && c.REVIEW_CRON !== 'off', cron: c.REVIEW_CRON }
  }

  /** Whether a type's feature flag is on (Settings → Features). */
  featureOn(type: Api.HousekeepingType): Promise<boolean> {
    return this.s.features.enabled(FLAG[type])
  }

  /** Employees housekeeping looks after: all but the dashboard assistant and sunset ones. */
  async employees(): Promise<Employee[]> {
    return (await this.s.directory.employees.list()).items.filter(
      (e) => e.id !== ASSISTANT_EMPLOYEE_ID && e.data.status !== 'sunset',
    )
  }

  /** Whose memories dreaming looks after for an id: an employee, or the shared memories. */
  async owner(id: string): Promise<DreamOwner> {
    if (id === SHARED_MEMORIES) return { id, name: SHARED_MEMORIES_NAME, employee: null }
    const employee = await this.s.directory.employees.require(id)
    return { id, name: employee.data.name, employee }
  }

  /** What dreaming may change on its own for an owner: the admins' override, else `DREAMING_APPLY`. */
  async applyMode(ownerId: string): Promise<Api.HousekeepingOverview['dreamingApply']> {
    const override = (await dreamingState(this.s, ownerId))?.data.apply ?? null
    const def = this.s.config.DREAMING_APPLY
    // `dreaming.autoApply` off: dreaming only proposes, as with DREAMING_APPLY=none.
    if (!(await this.s.features.enabled('dreaming.autoApply'))) return { mode: 'none', default: def, override, featureOff: true }
    return { mode: override ?? def, default: def, override }
  }

  /** Sets (or, with null, clears) an owner's apply mode override. */
  async setApplyMode(ownerId: string, mode: Api.DreamingApply | null): Promise<void> {
    await this.owner(ownerId)
    await patchDreamingState(this.s, ownerId, () => ({ apply: mode ?? undefined }))
  }

  get(id: string) {
    return this.s.records.get<HousekeepingRunData>(HOUSEKEEPING_RUN_KIND, id)
  }

  async require(id: string): Promise<HousekeepingRunRecord> {
    const r = await this.get(id)
    if (!r) throw new NotFoundError('housekeeping run', id)
    return r
  }

  /** Runs of an employee, newest first. */
  async runs(employeeId: string, q: { type?: Api.HousekeepingType; state?: Api.HousekeepingRunState; limit?: number } = {}) {
    const page = await this.s.records.query<HousekeepingRunData>(HOUSEKEEPING_RUN_KIND, {
      where: { employeeId, ...(q.type ? { type: q.type } : {}), ...(q.state ? { state: q.state } : {}) },
      orderBy: { field: 'createdAt', dir: 'desc' },
      limit: q.limit ?? 20,
    })
    return page.items
  }

  private enqueue(runId: string) {
    return this.s.queue.add(HOUSEKEEPING_QUEUE, { runId }, { jobId: `hk-${runId}` })
  }

  /** Claims a run record for a slot; returns it when this call created it. */
  private async claimSlot(
    type: Api.HousekeepingType,
    employeeId: string,
    slot: string,
    trigger: 'schedule' | 'manual',
    requestedBy?: string,
  ): Promise<HousekeepingRunRecord | null> {
    const key = runKey(type, employeeId, slot)
    if (await this.s.records.getByKey(HOUSEKEEPING_RUN_KIND, key)) return null
    try {
      return await this.s.records.create<HousekeepingRunData>(
        HOUSEKEEPING_RUN_KIND,
        {
          type,
          employeeId,
          trigger,
          slot,
          state: 'queued',
          ...(requestedBy ? { requestedBy } : {}),
          stats: emptyStats(),
          applied: [],
          proposalIds: [],
        },
        { key, actor: { type: 'system', id: type === 'dreaming' ? 'dreaming' : 'housekeeping' } },
      )
    } catch (err) {
      // Another tick or instance claimed it first.
      if (isMpError(err, 'conflict')) return null
      throw err
    }
  }

  /**
   * One tick: claims every due slot (and enqueues its run), and enqueues again runs whose worker went away.
   * Returns the run ids it enqueued.
   */
  async tick(now = this.s.clock.now()): Promise<string[]> {
    const out: string[] = []
    const timezone = await this.timezone()
    const employees = await this.employees()
    for (const type of TYPES) {
      const sc = this.schedule(type)
      if (!sc.enabled || !(await this.featureOn(type))) continue
      const slotAt = latestFiring({ cron: sc.cron, timezone }, now)
      if (!slotAt) continue
      const slot = slotAt.toISOString()
      // The shared memories have a dreaming run of their own.
      const owners = [
        ...employees.map((e) => ({ id: e.id, createdAt: e.createdAt })),
        ...(type === 'dreaming' ? [{ id: SHARED_MEMORIES, createdAt: '' }] : []),
      ]
      for (const e of owners) {
        // An employee hired after the slot waits for the next one.
        if (e.createdAt > slot) continue
        try {
          const r = await this.claimSlot(type, e.id, slot, 'schedule')
          if (r) {
            await this.enqueue(r.id)
            out.push(r.id)
          }
        } catch (err) {
          this.log.error('could not start a housekeeping run', { type, employeeId: e.id, err: errorMessage(err) })
        }
      }
    }
    // Runs left behind: queued ones whose job was lost, running ones whose worker died.
    for (const state of ['queued', 'running'] as const) {
      const page = await this.s.records.query<HousekeepingRunData>(HOUSEKEEPING_RUN_KIND, { where: { state }, limit: 200 })
      for (const r of page.items) {
        const at = Date.parse(r.data.claimedAt ?? r.updatedAt)
        if (now - at < STALE_CLAIM_MS || out.includes(r.id)) continue
        await this.enqueue(r.id).catch(() => {})
        out.push(r.id)
      }
    }
    return out
  }

  /** Starts a run now (admins). A run of that type already queued or working is returned instead. */
  async runNow(
    employeeId: string,
    type: Api.HousekeepingType,
    by: string,
  ): Promise<{ run: HousekeepingRunRecord; created: boolean }> {
    if (employeeId === SHARED_MEMORIES && type !== 'dreaming') throw new BadRequestError('the shared memories only have dreaming')
    await this.s.features.require(FLAG[type])
    await this.owner(employeeId)
    for (const state of ['queued', 'running'] as const) {
      const [busy] = await this.runs(employeeId, { type, state, limit: 1 })
      if (busy) return { run: busy, created: false }
    }
    const slot = `manual:${this.s.clock.iso()}`
    const r = await this.claimSlot(type, employeeId, slot, 'manual', by)
    if (!r) throw new ConflictError('a run was just started: reload')
    await this.enqueue(r.id)
    return { run: r, created: true }
  }

  /**
   * Works on a run: claims it (compare-and-swap), runs it from where it stopped and finishes it. A run that
   * is done, or that another worker holds with a fresh claim, is left alone.
   */
  async execute(runId: string): Promise<HousekeepingRunRecord | null> {
    let r = await this.get(runId)
    if (!r || r.data.state === 'done' || r.data.state === 'failed') return r
    const now = this.s.clock.now()
    if (r.data.state === 'running' && now - Date.parse(r.data.claimedAt ?? r.updatedAt) < STALE_CLAIM_MS) return r
    try {
      r = await this.s.records.update<HousekeepingRunData>(
        HOUSEKEEPING_RUN_KIND,
        r.id,
        { state: 'running', claimedAt: this.s.clock.iso(), startedAt: r.data.startedAt ?? this.s.clock.iso() },
        { expectedVersion: r.version },
      )
    } catch (err) {
      if (isMpError(err, 'conflict')) return this.get(runId)
      throw err
    }
    let cur = r
    /** Saves progress; throws a conflict when another worker took the run over meanwhile. */
    const save = async (patch: RunPatch) => {
      cur = await this.s.records.update<HousekeepingRunData>(
        HOUSEKEEPING_RUN_KIND,
        cur.id,
        { ...patch, claimedAt: this.s.clock.iso() } as Partial<HousekeepingRunData>,
        { expectedVersion: cur.version },
      )
    }
    try {
      // Turned off since it was queued: it ends without doing anything, and says why.
      if (!(await this.featureOn(r.data.type))) {
        await save({ state: 'done', finishedAt: this.s.clock.iso(), note: `Skipped: ${featureOffMessage(FLAG[r.data.type])}.` })
        return this.get(runId)
      }
      const owner = await this.owner(r.data.employeeId)
      const patch =
        r.data.type === 'dreaming'
          ? await this.dream(owner, r, save)
          : owner.employee
            ? await this.review(owner.employee, r)
            : { note: 'The shared memories have no review.' }
      await save({ ...patch, state: 'done', finishedAt: this.s.clock.iso() })
      this.log.info('housekeeping run done', {
        runId,
        type: r.data.type,
        employeeId: r.data.employeeId,
        applied: cur.data.applied.length,
        proposals: cur.data.proposalIds.length,
      })
    } catch (err) {
      if (isMpError(err, 'conflict')) {
        this.log.warn('another worker took over a housekeeping run', { runId })
        return this.get(runId)
      }
      this.log.error('housekeeping run failed', { runId, err: errorMessage(err) })
      await save({ state: 'failed', finishedAt: this.s.clock.iso(), error: errorMessage(err).slice(0, 1000) }).catch(() => {})
    }
    return this.get(runId)
  }

  private async dream(owner: DreamOwner, r: HousekeepingRunRecord, save: (p: RunPatch) => Promise<void>) {
    const c = this.s.config
    const [previous] = (await this.runs(owner.id, { type: 'dreaming', state: 'done', limit: 2 })).filter((x) => x.id !== r.id)
    const shared = !owner.employee
    return dream(
      this.s,
      {
        // A resumed run keeps the mode it started with, unless auto-apply was turned off meanwhile.
        apply: (await this.s.features.enabled('dreaming.autoApply'))
          ? (r.data.apply ?? (await this.applyMode(owner.id)).mode)
          : 'none',
        model: this.s.model,
        modelName: c.DREAMING_MODEL ?? c.TASK_NAME_MODEL ?? c.ROUTER_MODEL,
        maxMemories: (shared ? c.DREAMING_SHARED_MAX_MEMORIES : undefined) ?? c.DREAMING_MAX_MEMORIES,
        maxTokens: (shared ? c.DREAMING_SHARED_MAX_TOKENS : undefined) ?? c.DREAMING_MAX_TOKENS,
        batchSize: c.DREAMING_BATCH_SIZE,
      },
      owner,
      r,
      previous ?? null,
      save,
    )
  }

  private async review(employee: Employee, r: HousekeepingRunRecord): Promise<RunPatch> {
    const c = this.s.config
    const until = this.s.clock.now()
    const [previous] = (await this.runs(employee.id, { type: 'review', state: 'done', limit: 2 })).filter((x) => x.id !== r.id)
    const prevUntil = previous?.data.report?.signals.until
    const from = Math.max(prevUntil ? Date.parse(prevUntil) + 1 : until - 7 * DAY, until - MAX_REVIEW_DAYS * DAY)
    const signals = await gatherSignals(this.s, employee.id, new Date(from).toISOString(), new Date(until).toISOString(), {
      slowReplyMinutes: c.REVIEW_SLOW_REPLY_MINUTES,
    })
    const missing = await missingTools(this.s, employee.id, signals)
    const suggestions = suggestionsFor(signals, missing)
    const proposalId = await proposeTools(this.s, employee, missing, r.id)
    const proposalIds = [...r.data.proposalIds]
    if (proposalId) {
      if (!proposalIds.includes(proposalId)) proposalIds.push(proposalId)
      const sg = suggestions.find((x) => x.kind === 'tool_access')
      if (sg) sg.proposalId = proposalId
    }
    const stats = { ...r.data.stats }
    if (await this.s.features.enabled('housekeeping.learning')) {
      const l = await tryLearn(this.s, {
        employee,
        runId: r.id,
        since: signals.since,
        until: signals.until,
        modelName: c.REVIEW_LEARN_MODEL,
      })
      stats.modelCalls += l.modelCalls
      stats.tokens += l.tokens
      for (const p of l.proposals) {
        if (!proposalIds.includes(p.id)) proposalIds.push(p.id)
        suggestions.push({ kind: 'learned', text: `${p.data.title}: ${p.data.summary ?? ''}`, proposalId: p.id })
      }
    }
    const text = reportText(employee, signals, suggestions)
    let summary: string | undefined
    if (c.REVIEW_SUMMARY === 'model') {
      const s = await summarize(this.s, this.s.model, c.DREAMING_MODEL ?? c.TASK_NAME_MODEL ?? c.ROUTER_MODEL, employee, text)
      if (s) {
        summary = s.text
        stats.modelCalls++
        stats.tokens += s.tokens
      }
    }
    const report: Api.ReviewReport = { signals, suggestions, text, ...(summary ? { summary } : {}) }
    return { report, proposalIds, stats }
  }

  /**
   * How admins decided the edits a dreaming run proposed: an approval keeps the edits it was approved with (the
   * rest are left out), a rejection leaves them all out, an undecided one is pending.
   */
  async decisions(r: HousekeepingRunRecord): Promise<NonNullable<Api.HousekeepingRun['decisions']> | undefined> {
    if (r.data.type !== 'dreaming' || !r.data.proposalIds.length) return undefined
    const out = { proposed: 0, approved: 0, leftOut: 0, pending: 0 }
    for (const id of r.data.proposalIds) {
      const p = await this.s.records.get<ProposalData>(PROPOSAL_KIND, id)
      if (!p || p.data.type !== MEMORY_CLEANUP) continue
      const proposed = Array.isArray(r.data.edits) ? r.data.edits.length : 0
      out.proposed += proposed
      if (p.data.state === 'approved') {
        const kept = Math.min(proposed, ((p.data.payload as unknown as Api.MemoryCleanupPayload).edits ?? []).length)
        out.approved += kept
        out.leftOut += proposed - kept
      } else if (p.data.state === 'rejected') out.leftOut += proposed
      else out.pending += proposed
    }
    return out
  }

  /** A run as the API shows it, with whether each memory it archived still is, and the admins' decisions. */
  async view(r: HousekeepingRunRecord): Promise<Api.HousekeepingRun> {
    const state = new Map<string, boolean | null>()
    for (const a of r.data.applied) {
      const m = await this.s.memory.get(a.memoryId)
      state.set(a.memoryId, m ? !!m.data.archived : null)
    }
    const decisions = await this.decisions(r)
    return { ...runView(r, (id) => state.get(id) ?? null), ...(decisions ? { decisions } : {}) }
  }

  async overview(employeeId: string): Promise<Api.HousekeepingOverview> {
    const owner = await this.owner(employeeId)
    const types: Api.HousekeepingType[] = owner.employee ? TYPES : ['dreaming']
    const timezone = await this.timezone()
    const now = this.s.clock.now()
    const schedules = {} as Api.HousekeepingOverview['schedules']
    for (const type of TYPES) {
      const sc = this.schedule(type)
      const featureOff = !(await this.featureOn(type))
      const enabled = sc.enabled && !featureOff
      const next = enabled ? nextFirings({ cron: sc.cron, timezone }, now, now + 400 * DAY, 1)[0] : undefined
      schedules[type] = {
        enabled,
        cron: sc.cron,
        timezone,
        nextAt: next ? next.toISOString() : null,
        ...(featureOff ? { featureOff: true } : {}),
      }
    }
    const records = await this.runs(employeeId)
    const runs = await Promise.all(records.map((r) => this.view(r)))
    const state = await dreamingState(this.s, employeeId)
    const coverage = state ? coverageOf(state.data, await memoriesOf(this.s, employeeId)) : null
    // The weekly tuning signal: of what dreaming proposed in the last 7 days, what admins kept.
    const since = new Date(now - 7 * DAY).toISOString()
    const approval = { since, proposed: 0, approved: 0, leftOut: 0 }
    for (const r of runs)
      if (r.type === 'dreaming' && r.createdAt >= since && r.decisions) {
        approval.approved += r.decisions.approved
        approval.leftOut += r.decisions.leftOut
        approval.proposed += r.decisions.approved + r.decisions.leftOut
      }
    return {
      employeeId,
      name: owner.name,
      types,
      schedules,
      dreamingApply: await this.applyMode(employeeId),
      coverage,
      approval,
      runs,
    }
  }

  /**
   * Undoes one thing a dreaming run did on its own, as `by`: restores a memory it archived, or puts back what it
   * rewrote (only while nobody changed the memory since). The run remembers it was undone.
   */
  async undo(runId: string, memoryId: string, by: string): Promise<HousekeepingRunRecord> {
    const r = await this.require(runId)
    const i = r.data.applied.findIndex((a) => a.memoryId === memoryId)
    if (i < 0) throw new NotFoundError('dreaming change', memoryId)
    const a = r.data.applied[i]!
    const m = await this.s.memory.get(memoryId)
    if (!m) throw new NotFoundError('memory', memoryId)
    const actor = { type: 'contact' as const, id: by }
    const at = this.s.clock.iso()
    const correction = (note: string) => ({ correction: { note, contactId: by, at } }) as Partial<MemoryData>
    if (a.action === 'update') {
      if (a.undoneAt) return r
      if (m.version !== a.version)
        throw new ConflictError('the memory changed since dreaming rewrote it: edit it on the Memory page instead')
      await this.s.memory.update(
        memoryId,
        {
          summary: a.previous?.summary ?? m.data.summary,
          content: a.previous?.content,
          ...correction(`Undid dreaming's rewrite (${a.reason})`.slice(0, 1000)),
        },
        { actor, expectedVersion: m.version },
      )
    } else if (m.data.archived)
      await this.s.memory.restore(memoryId, {
        actor,
        patch: correction(`Restored: undid dreaming (${a.reason})`.slice(0, 1000)),
      })
    for (let attempt = 0; attempt < 5; attempt++) {
      const cur = await this.require(runId)
      const applied = cur.data.applied.map((x) => (x.memoryId === memoryId && !x.undoneAt ? { ...x, undoneAt: at } : x))
      try {
        return await this.s.records.update<HousekeepingRunData>(
          HOUSEKEEPING_RUN_KIND,
          cur.id,
          { applied },
          { expectedVersion: cur.version },
        )
      } catch (err) {
        if (!isMpError(err, 'conflict')) throw err
      }
    }
    return this.require(runId)
  }

  /** Admins' inbox: each employee's latest review that suggests something, for a week. */
  async inboxItems(v: Views): Promise<Omit<Api.InboxItem, 'read'>[]> {
    const since = new Date(this.s.clock.now() - INBOX_DAYS * DAY).toISOString()
    const page = await this.s.records.query<HousekeepingRunData>(HOUSEKEEPING_RUN_KIND, {
      where: [
        { field: 'type', op: 'eq', value: 'review' },
        { field: 'state', op: 'eq', value: 'done' },
        { field: 'finishedAt', op: 'gte', value: since },
      ],
      orderBy: { field: 'createdAt', dir: 'desc' },
      limit: 200,
    })
    const seen = new Set<string>()
    const out: Omit<Api.InboxItem, 'read'>[] = []
    // What dreaming changed on its own: each owner's latest run that changed something, for a week.
    const dreams = await this.s.records.query<HousekeepingRunData>(HOUSEKEEPING_RUN_KIND, {
      where: [
        { field: 'type', op: 'eq', value: 'dreaming' },
        { field: 'state', op: 'eq', value: 'done' },
        { field: 'finishedAt', op: 'gte', value: since },
      ],
      orderBy: { field: 'createdAt', dir: 'desc' },
      limit: 200,
    })
    const dreamt = new Set<string>()
    for (const r of dreams.items) {
      if (dreamt.has(r.data.employeeId) || !r.data.applied.length) continue
      dreamt.add(r.data.employeeId)
      const employee =
        r.data.employeeId === SHARED_MEMORIES
          ? { id: SHARED_MEMORIES, name: SHARED_MEMORIES_NAME }
          : await v.employeeSummary(r.data.employeeId)
      const n = r.data.applied.length
      out.push({
        id: `housekeeping:${r.id}`,
        type: 'housekeeping',
        title: `Dreaming: ${employee.name}`,
        detail: `Dreaming changed ${n} memor${n === 1 ? 'y' : 'ies'} for ${employee.name}: undo any on the run.`,
        at: r.data.finishedAt ?? r.updatedAt,
        employee,
        housekeepingRunId: r.id,
      })
    }
    for (const r of page.items) {
      if (seen.has(r.data.employeeId)) continue
      seen.add(r.data.employeeId)
      const sg = (r.data.report?.suggestions ?? []).filter((x) => x.kind !== 'struggles')
      const struggled = strugglesLine(r.data.report?.signals.struggles)
      if (!sg.length && !struggled) continue
      const employee = await v.employeeSummary(r.data.employeeId)
      // Where people struggled with it: an item of its own, so it isn't one suggestion among many.
      if (struggled)
        out.push({
          id: `housekeeping:${r.id}:struggles`,
          type: 'housekeeping',
          title: `Struggles: ${employee.name}`,
          detail: `${struggled}.`.slice(0, 200),
          at: r.data.finishedAt ?? r.updatedAt,
          employee,
          housekeepingRunId: r.id,
        })
      if (!sg.length) continue
      out.push({
        id: `housekeeping:${r.id}`,
        type: 'housekeeping',
        title: `Review: ${employee.name}`,
        detail: sg[0]!.text.slice(0, 200) + (sg.length > 1 ? ` (+${sg.length - 1} more)` : ''),
        at: r.data.finishedAt ?? r.updatedAt,
        employee,
        housekeepingRunId: r.id,
      })
    }
    return out
  }
}

/** Starts the tick (a repeatable job) and the run worker. */
export function startHousekeeping(s: Services, hk = new Housekeeping(s), opts: { everyMs?: number } = {}): WorkerHandle {
  const log = s.logger.child({ component: 'housekeeping' })
  const handle = s.queue.process<{ runId?: string }>(
    HOUSEKEEPING_QUEUE,
    async (job) => {
      if (job.data?.runId) await hk.execute(job.data.runId)
      else await hk.tick()
    },
    { concurrency: 1 },
  )
  s.queue
    .add(HOUSEKEEPING_QUEUE, {} as Json, {
      jobId: HOUSEKEEPING_TICK_JOB,
      repeatEveryMs: opts.everyMs ?? s.config.HOUSEKEEPING_TICK_MINUTES * 60_000,
    })
    .catch((err) => log.error('could not start housekeeping', { err: errorMessage(err) }))
  return handle
}

/** The housekeeping API (admins, see `GUARD_RULES`). */
export function housekeepingRoutes(hk: Housekeeping): Hono {
  const app = new Hono()
  const me = (c: Context) => principalOf(c).contactId

  app.get('/api/employees/:id/housekeeping', async (c) => c.json(await hk.overview(c.req.param('id'))))

  app.post('/api/employees/:id/housekeeping/run', async (c) => {
    const body = await jsonBody<{ type?: unknown }>(c)
    if (body.type !== 'dreaming' && body.type !== 'review') throw new BadRequestError('type must be dreaming or review')
    const { run } = await hk.runNow(c.req.param('id'), body.type, me(c))
    return c.json(await hk.view(run), 202)
  })

  app.patch('/api/employees/:id/housekeeping', async (c) => {
    const body = await jsonBody<{ dreamingApply?: unknown }>(c)
    const mode = body.dreamingApply
    if (mode !== null && !DREAMING_APPLY_MODES.includes(mode as Api.DreamingApply))
      throw new BadRequestError('dreamingApply must be all, safe, none or null')
    await hk.setApplyMode(c.req.param('id'), mode as Api.DreamingApply | null)
    return c.json(await hk.overview(c.req.param('id')))
  })

  app.get('/api/housekeeping/runs/:id', async (c) => c.json(await hk.view(await hk.require(c.req.param('id')))))

  app.post('/api/housekeeping/runs/:id/undo', async (c) => {
    const body = await jsonBody<{ memoryId?: unknown }>(c)
    if (typeof body.memoryId !== 'string' || !body.memoryId) throw new BadRequestError('memoryId is required')
    return c.json(await hk.view(await hk.undo(c.req.param('id'), body.memoryId, me(c))))
  })

  return app
}
