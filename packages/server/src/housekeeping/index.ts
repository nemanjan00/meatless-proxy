import type * as Api from '@mp/api'
import { ConflictError, NotFoundError, errorMessage, isMpError, type Json } from '@mp/core'
import type { Employee } from '@mp/directory'
import { latestFiring, nextFirings } from '@mp/events'
import type { WorkerHandle } from '@mp/queue'
import { PROPOSAL_KIND, proposalSchema } from '@mp/stdlib'
import { type Context, Hono } from 'hono'
import { principalOf } from '../auth/guard.ts'
import { ASSISTANT_EMPLOYEE_ID } from '../assistant/constants.ts'
import { BadRequestError, jsonBody } from '../http/util.ts'
import type { Views } from '../http/views.ts'
import { defineCorrectionField } from '../knowledge/memories.ts'
import type { Services } from '../services.ts'
import { dream } from './dreaming.ts'
import { gatherSignals, missingTools, proposeTools, reportText, suggestionsFor, summarize } from './review.ts'
import {
  HOUSEKEEPING_RUN_KIND,
  type HousekeepingRunData,
  type HousekeepingRunRecord,
  type RunPatch,
  emptyStats,
  housekeepingRunSchema,
  runKey,
  runView,
} from './runs.ts'

/**
 * Housekeeping (docs/spec.md#housekeeping): per employee, dreaming (memory maintenance, src/housekeeping/
 * dreaming.ts) and the review (src/housekeeping/review.ts), each on its own cron schedule, or now from the
 * employee page.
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

export class Housekeeping {
  constructor(private s: Services) {
    if (!s.records.kinds.has(HOUSEKEEPING_RUN_KIND)) s.records.kinds.define(housekeepingRunSchema)
    if (!s.records.kinds.has(PROPOSAL_KIND)) s.records.kinds.define(proposalSchema)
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

  /** Employees housekeeping looks after: all but the dashboard assistant and sunset ones. */
  async employees(): Promise<Employee[]> {
    return (await this.s.directory.employees.list()).items.filter(
      (e) => e.id !== ASSISTANT_EMPLOYEE_ID && e.data.status !== 'sunset',
    )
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
      if (!sc.enabled) continue
      const slotAt = latestFiring({ cron: sc.cron, timezone }, now)
      if (!slotAt) continue
      const slot = slotAt.toISOString()
      for (const e of employees) {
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
    await this.s.directory.employees.require(employeeId)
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
      const employee = await this.s.directory.employees.require(r.data.employeeId)
      const patch = r.data.type === 'dreaming' ? await this.dream(employee, r, save) : await this.review(employee, r)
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

  private async dream(employee: Employee, r: HousekeepingRunRecord, save: (p: RunPatch) => Promise<void>) {
    const c = this.s.config
    const [previous] = (await this.runs(employee.id, { type: 'dreaming', state: 'done', limit: 2 })).filter((x) => x.id !== r.id)
    return dream(
      this.s,
      {
        model: this.s.model,
        modelName: c.DREAMING_MODEL ?? c.TASK_NAME_MODEL ?? c.ROUTER_MODEL,
        maxMemories: c.DREAMING_MAX_MEMORIES,
        maxTokens: c.DREAMING_MAX_TOKENS,
        batchSize: c.DREAMING_BATCH_SIZE,
      },
      employee,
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
    const signals = await gatherSignals(this.s, employee.id, new Date(from).toISOString(), new Date(until).toISOString())
    const missing = await missingTools(this.s, employee.id, signals)
    const suggestions = suggestionsFor(signals, missing)
    const proposalId = await proposeTools(this.s, employee, missing, r.id)
    const proposalIds = [...r.data.proposalIds]
    if (proposalId) {
      if (!proposalIds.includes(proposalId)) proposalIds.push(proposalId)
      const sg = suggestions.find((x) => x.kind === 'tool_access')
      if (sg) sg.proposalId = proposalId
    }
    const text = reportText(employee, signals, suggestions)
    const stats = { ...r.data.stats }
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

  /** A run as the API shows it, with whether each memory it archived still is. */
  async view(r: HousekeepingRunRecord): Promise<Api.HousekeepingRun> {
    const state = new Map<string, boolean | null>()
    for (const a of r.data.applied) {
      const m = await this.s.memory.get(a.memoryId)
      state.set(a.memoryId, m ? !!m.data.archived : null)
    }
    return runView(r, (id) => state.get(id) ?? null)
  }

  async overview(employeeId: string): Promise<Api.HousekeepingOverview> {
    await this.s.directory.employees.require(employeeId)
    const timezone = await this.timezone()
    const now = this.s.clock.now()
    const schedules = {} as Api.HousekeepingOverview['schedules']
    for (const type of TYPES) {
      const sc = this.schedule(type)
      const next = sc.enabled ? nextFirings({ cron: sc.cron, timezone }, now, now + 400 * DAY, 1)[0] : undefined
      schedules[type] = { enabled: sc.enabled, cron: sc.cron, timezone, nextAt: next ? next.toISOString() : null }
    }
    const runs = await Promise.all((await this.runs(employeeId)).map((r) => this.view(r)))
    return { employeeId, schedules, runs }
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
    for (const r of page.items) {
      if (seen.has(r.data.employeeId)) continue
      seen.add(r.data.employeeId)
      const sg = r.data.report?.suggestions ?? []
      if (!sg.length) continue
      const employee = await v.employeeSummary(r.data.employeeId)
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

  app.get('/api/housekeeping/runs/:id', async (c) => c.json(await hk.view(await hk.require(c.req.param('id')))))

  return app
}
