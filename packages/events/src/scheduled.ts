import { NotFoundError, ValidationError, isMpError, systemClock, type Clock, type Json, type KindSchema } from '@mp/core'
import type { Records } from '@mp/records'
import type { Actor, StoredRecord } from '@mp/store'
import type { IngestInput, Subject } from './events.ts'
import { internalSubject } from './events.ts'
import { DEFAULT_GRACE_SECONDS, checkSchedule, dueFiring, nextFirings } from './schedule.ts'
import { checkTimeZone, describeCron, formatLocal } from './when.ts'

/**
 * Scheduled tasks (docs/spec.md#scheduled-tasks): an instruction an employee carries out at a time
 * or on a schedule, for someone, reporting somewhere. Follow-ups are scheduled tasks too: a note a
 * session leaves for itself, delivered back into that session later.
 *
 * Firing works like schedule triggers: `due(now)` is read-only; the scheduler ingests one event per
 * task and slot with `scheduledTaskDedupeKey`, then calls `markFired`, which only moves forward, so
 * racing ticks, restarts and a second instance never fire twice.
 */

export const SCHEDULED_TASK_KIND = 'scheduled_task'
/** The event a firing ingests (source `schedule`). */
export const SCHEDULED_TASK_FIRED = 'scheduled_task.fired'
/** How late a missed recurring firing may still fire. */
export const TASK_GRACE_SECONDS = DEFAULT_GRACE_SECONDS
/** How late a missed one-off (a reminder, a follow-up) may still fire: longer, since it never comes again. */
export const ONCE_GRACE_SECONDS = 3600
/**
 * The most characters an instruction or note may have. Live, a daily brief handed over from a person had
 * instructions of over 4,000 characters (sources, sections, who gets what), and was refused at 4,000.
 */
export const MAX_INSTRUCTION = 16_000
/** The most characters a task's name may have: a few words for lists, not a description. */
export const MAX_TASK_NAME = 80
/**
 * A new recurring task that fires more often than this gets a fresh session per firing by default: a continuing
 * session re-reads every earlier run at every model call, and an hourly task's history grows fastest (live, an
 * hourly task pulling large query results cost about ten times as much per run as other work).
 */
export const FRESH_SESSION_BELOW_MS = 86_400_000
/** How much of the previous run's outcome a fresh firing carries (characters). */
export const PREVIOUS_OUTCOME_CHARS = 600
/** The most characters a model name may have. */
const MAX_MODEL_NAME = 200
/** How long a name made from the instruction is (characters), before an ellipsis. */
const FALLBACK_NAME_CHARS = 60

export type ScheduledTaskKind = 'task' | 'follow_up'
/** When: once at a time (ISO), or on a cron schedule read in the task's time zone. */
export type TaskWhen = { type: 'once'; at: string } | { type: 'cron'; cron: string }
/**
 * Where the task reports: a harness chat thread or channel, or an outside subject such as a Slack
 * thread (`slack:C123/1700000000.000100`) or channel (`slack:C123`). `label` is for people.
 */
export type ReportTarget =
  | { type: 'chat'; channelId: string; threadId?: string; label?: string }
  | { type: 'subject'; subject: Subject; label?: string }

/** How each firing runs: in the task's one session, which remembers earlier runs, or a fresh fork of it. */
export type TaskSessionMode = 'continue' | 'fresh'

export type TaskRunState = 'queued' | 'running' | 'suspended' | 'paused' | 'completed' | 'failed' | 'cancelled' | 'missed'

/** A firing and what became of it. */
export interface TaskRun {
  /** When it fired (or was missed), ISO. */
  at: string
  eventId?: string
  runId?: string
  sessionId?: string
  state: TaskRunState
  /** The start of the run's final output or error. */
  output?: string
  /** Run now, by a person or the employee. */
  manual?: boolean
}

export interface ScheduledTaskData extends Record<string, unknown> {
  kind: ScheduledTaskKind
  /**
   * A few words for lists ("Daily engineering brief", "Recheck CI on !42"): given, or made from the
   * instruction. Tasks from before names existed get one by the server's upgrade step; until then
   * `taskName` makes one from the instruction.
   */
  name?: string
  instruction: string
  when: TaskWhen
  timezone: string
  graceSeconds: number
  employeeId: string
  /** The contact who asked for it: they, and admins, may change it. Its runs are theirs. */
  requesterId?: string
  /** Where firings run: the task's own session (tasks) or the session that left the note (follow-ups). */
  sessionId?: string
  sessionMode: TaskSessionMode
  report?: ReportTarget
  /**
   * The model its runs use, pinned for this task (a cheaper one for a simple recurring job). Unset: the
   * deployment's task default (`TASK_DEFAULT_MODEL`), else the session's usual model.
   */
  model?: string
  enabled: boolean
  /** A one-off that has fired (or was missed): it doesn't fire again. */
  done?: boolean
  /** The last slot handled, or when the schedule was set or resumed. Only moves forward. */
  lastScheduledAt: string
  fired: number
  lastFiredAt?: string
  lastRun?: TaskRun
}
export type ScheduledTask = StoredRecord<ScheduledTaskData>

export interface CreateScheduledTaskInput {
  kind?: ScheduledTaskKind
  /** A few words for lists. Default: made from the instruction (`fallbackTaskName`). */
  name?: string
  instruction: string
  when: TaskWhen
  /** IANA name. Default UTC. */
  timezone?: string
  graceSeconds?: number
  employeeId: string
  requesterId?: string
  sessionId?: string
  /**
   * Default: `fresh` for a recurring task that fires more often than daily (`defaultSessionMode`), else
   * `continue`. Follow-ups always continue their session.
   */
  sessionMode?: TaskSessionMode
  report?: ReportTarget
  /** Pins the model its runs use. */
  model?: string
  enabled?: boolean
}

export interface ScheduledTaskPatch {
  /** A new name (renaming it). */
  name?: string
  instruction?: string
  when?: TaskWhen
  timezone?: string
  graceSeconds?: number
  /** `null` removes it. */
  report?: ReportTarget | null
  sessionMode?: TaskSessionMode
  /** Pins a model; `null` unpins it. */
  model?: string | null
  enabled?: boolean
  /** Set by the harness once the task's session exists. */
  sessionId?: string
}

export interface DueTask {
  task: ScheduledTask
  /** The slot, ISO. */
  at: string
  /** A one-off whose time passed longer ago than its grace period: mark it missed, don't fire it. */
  missed?: boolean
}

export interface ScheduledTaskQuery {
  employeeId?: string
  kind?: ScheduledTaskKind
  sessionId?: string
  requesterId?: string
  enabled?: boolean
}

export interface ScheduledTasks {
  create(input: CreateScheduledTaskInput, actor?: Actor): Promise<ScheduledTask>
  get(id: string): Promise<ScheduledTask | null>
  require(id: string): Promise<ScheduledTask>
  /** Newest first. */
  list(q?: ScheduledTaskQuery): Promise<ScheduledTask[]>
  /**
   * Changes it. A new time or schedule starts from now (earlier slots don't fire) and re-arms a
   * one-off that already fired; resuming skips the slots that passed while it was paused. A one-off
   * whose time has passed can't be resumed without a new time.
   */
  update(id: string, patch: ScheduledTaskPatch, actor?: Actor): Promise<ScheduledTask>
  remove(id: string, actor?: Actor): Promise<void>
  /** Enabled tasks with a slot due at `now` (default: the clock), and one-offs missed beyond their grace. Read-only. */
  due(now?: number): Promise<DueTask[]>
  /** Records that the slot at `at` fired (event `eventId`). Forward only; a one-off is done. Safe under concurrency. */
  markFired(id: string, at: string, eventId?: string): Promise<ScheduledTask>
  /** A one-off that was missed: done, with a `missed` last run. */
  markMissed(id: string, at: string): Promise<ScheduledTask>
  /** Records a run now (not a slot): counts it; a one-off is done. */
  markRunNow(id: string, eventId: string): Promise<ScheduledTask>
  /** Updates the last run: a newer firing replaces it, the same firing (by `eventId`) is updated. */
  recordRun(id: string, run: TaskRun): Promise<ScheduledTask | null>
  /** When it fires next (ISO), or null: paused, done, or no further slot within a year. */
  nextRun(task: ScheduledTask | ScheduledTaskData, now?: number): string | null
}

export const scheduledTaskSchema: KindSchema = {
  kind: SCHEDULED_TASK_KIND,
  prefix: 'tsk',
  description:
    'An instruction an employee carries out at a time or on a schedule, for someone, reporting somewhere; or a follow-up a session left for itself.',
  titleField: 'name',
  core: [
    { name: 'kind', type: 'enum', values: ['task', 'follow_up'], required: true },
    { name: 'name', type: 'string', description: 'A few words for lists, e.g. "Daily engineering brief".' },
    { name: 'instruction', type: 'string', required: true, description: 'What to do (for a follow-up: the note).' },
    { name: 'when', type: 'json', required: true, description: '`{type:"once", at}` or `{type:"cron", cron}`.' },
    { name: 'timezone', type: 'string', required: true, description: 'IANA name the schedule is read in.' },
    { name: 'graceSeconds', type: 'number', required: true, description: 'How late a missed slot may still fire.' },
    { name: 'employeeId', type: 'ref', ref: 'employee', required: true },
    { name: 'requesterId', type: 'ref', ref: 'contact', description: 'Who asked for it.' },
    { name: 'sessionId', type: 'ref', ref: 'session', description: 'Where its firings run.' },
    { name: 'sessionMode', type: 'enum', values: ['continue', 'fresh'], required: true },
    { name: 'report', type: 'json', description: 'Where it reports: a chat thread or channel, or a subject.' },
    { name: 'model', type: 'string', description: 'The model its runs use, pinned for this task.' },
    { name: 'enabled', type: 'boolean', required: true },
    { name: 'done', type: 'boolean' },
    { name: 'lastScheduledAt', type: 'timestamp', required: true },
    { name: 'fired', type: 'number', required: true },
    { name: 'lastFiredAt', type: 'timestamp' },
    { name: 'lastRun', type: 'json', description: 'The last firing: `{ at, eventId?, runId?, sessionId?, state, output? }`.' },
  ],
}

/** The dedupe key of a slot: once per task and time, across restarts and instances. */
export function scheduledTaskDedupeKey(taskId: string, at: string | Date): string {
  return `scheduled_task:${taskId}:${new Date(at).toISOString()}`
}

/** The task a `scheduled_task.fired` event is for, if it is one. */
export function scheduledTaskId(event: { source: string; type: string; payload?: Json }): string | undefined {
  if (event.source !== 'schedule' || event.type !== SCHEDULED_TASK_FIRED) return undefined
  const id = (event.payload as { taskId?: unknown } | undefined)?.taskId
  return typeof id === 'string' && id ? id : undefined
}

/** Validates a `when`. A one-off's time is an ISO time. */
export function checkWhen(input: unknown): TaskWhen {
  const w = input as TaskWhen
  if (!w || typeof w !== 'object') throw new ValidationError('when must be {type:"once", at} or {type:"cron", cron}')
  if (w.type === 'once') {
    const ms = typeof w.at === 'string' ? Date.parse(w.at) : Number.NaN
    if (Number.isNaN(ms)) throw new ValidationError('when.at must be an ISO time')
    return { type: 'once', at: new Date(ms).toISOString() }
  }
  if (w.type === 'cron') return { type: 'cron', cron: checkSchedule({ cron: w.cron }).cron }
  throw new ValidationError('when must be {type:"once", at} or {type:"cron", cron}')
}

/** Validates a report target. */
export function checkReport(input: unknown): ReportTarget {
  const r = input as ReportTarget
  const label = (v: unknown) => (typeof v === 'string' && v.trim() ? { label: v.trim().slice(0, 200) } : {})
  if (r && typeof r === 'object') {
    if (r.type === 'chat' && typeof r.channelId === 'string' && r.channelId)
      return {
        type: 'chat',
        channelId: r.channelId,
        ...(typeof r.threadId === 'string' && r.threadId ? { threadId: r.threadId } : {}),
        ...label(r.label),
      }
    if (
      r.type === 'subject' &&
      r.subject &&
      typeof r.subject.system === 'string' &&
      typeof r.subject.id === 'string' &&
      r.subject.system &&
      r.subject.id
    )
      return { type: 'subject', subject: { system: r.subject.system, id: r.subject.id }, ...label(r.label) }
  }
  throw new ValidationError('report must be {type:"chat", channelId, threadId?} or {type:"subject", subject:{system, id}}')
}

/** Validates a name given by a person or the model: one line, not empty, at most `MAX_TASK_NAME` characters. */
export function checkTaskName(v: unknown): string {
  if (typeof v !== 'string' || !v.trim()) throw new ValidationError('name must not be empty')
  const name = v.replace(/\s+/g, ' ').trim()
  if (name.length > MAX_TASK_NAME) throw new ValidationError(`name must be at most ${MAX_TASK_NAME} characters: a few words`)
  return name
}

/** Clips text to `max` characters at a word boundary, with an ellipsis when it was cut. */
function clipWords(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space >= max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.\-–—]+$/, '')}…`
}

/**
 * A model's answer to "name this task", made into a name: the first line, without quotes, markdown, a
 * `Name:` label or a final period, clipped to `MAX_TASK_NAME`. Empty when nothing usable is left.
 */
export function cleanTaskName(raw: string): string {
  const first = raw.split('\n').find((l) => l.trim()) ?? ''
  const name = first
    .replace(/^\s*(?:[#>*-]+\s*)+/, '')
    .replace(/^(?:task\s+)?(?:name|title)\s*:\s*/i, '')
    .replace(/[*_`]/g, '')
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.+$/, '')
    .trim()
  return clipWords(name, MAX_TASK_NAME)
}

/**
 * A name made from the instruction without a model: its first line, without markdown, clipped at a word
 * boundary. Used when no name was given and the model can't make one (or isn't there).
 */
export function fallbackTaskName(instruction: string): string {
  const first =
    instruction
      .split('\n')
      .map((l) =>
        l
          .replace(/^\s*(?:[#>*-]+\s*)+/, '')
          .replace(/[*_`]/g, '')
          .trim(),
      )
      .find(Boolean) ?? ''
  const name = clipWords(first.replace(/\s+/g, ' '), FALLBACK_NAME_CHARS)
  return name ? name.charAt(0).toUpperCase() + name.slice(1) : 'Scheduled task'
}

/** The task's name: its own, or one made from the instruction (a task from before names existed). */
export const taskName = (d: Pick<ScheduledTaskData, 'name' | 'instruction'>): string =>
  d.name?.trim() || fallbackTaskName(d.instruction)

const checkInstruction = (v: unknown, what = 'instruction'): string => {
  if (typeof v !== 'string' || !v.trim()) throw new ValidationError(`${what} is required`)
  if (v.length > MAX_INSTRUCTION) throw new ValidationError(`${what} must be at most ${MAX_INSTRUCTION} characters`)
  return v.trim()
}

const checkGrace = (v: unknown): number => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 7 * 86_400)
    throw new ValidationError('graceSeconds must be a number from 0 to 604800 (a week)')
  return Math.round(v)
}

const checkMode = (v: unknown): TaskSessionMode => {
  if (v !== 'continue' && v !== 'fresh') throw new ValidationError('sessionMode must be continue or fresh')
  return v
}

/** Validates a model name: one word (no spaces), at most 200 characters. */
export function checkModelName(v: unknown): string {
  if (typeof v !== 'string' || !v.trim()) throw new ValidationError('model must be a model name')
  const name = v.trim()
  if (name.length > MAX_MODEL_NAME || /\s/.test(name))
    throw new ValidationError(`model must be one name without spaces, at most ${MAX_MODEL_NAME} characters`)
  return name
}

/**
 * The session mode a new task gets when none is given: `fresh` for a recurring task that fires more often than
 * `FRESH_SESSION_BELOW_MS` (the shortest gap among its next firings), `continue` for daily or rarer tasks and
 * one-offs, whose runs are few and gain from remembering the earlier ones.
 */
export function defaultSessionMode(when: TaskWhen, timezone: string, now: number): TaskSessionMode {
  if (when.type !== 'cron') return 'continue'
  try {
    const next = nextFirings({ cron: when.cron, timezone }, now, now + 8 * 86_400_000, 12).map((d) => d.getTime())
    for (let i = 1; i < next.length; i++) if (next[i]! - next[i - 1]! < FRESH_SESSION_BELOW_MS) return 'fresh'
  } catch {
    // An unreadable schedule never fires: nothing to choose.
  }
  return 'continue'
}

/** When a task fires next (ISO), or null. */
export function nextTaskRun(d: ScheduledTaskData, now: number): string | null {
  if (!d.enabled || d.done) return null
  if (d.when.type === 'once') return Date.parse(d.when.at) > Date.parse(d.lastScheduledAt) ? d.when.at : null
  const from = Math.max(now, Date.parse(d.lastScheduledAt))
  try {
    const [next] = nextFirings({ cron: d.when.cron, timezone: d.timezone }, from, from + 366 * 86_400_000, 1)
    return next ? next.toISOString() : null
  } catch {
    return null
  }
}

/** The most occurrences `taskOccurrences` lists for one task in a range. */
export const MAX_TASK_OCCURRENCES = 2000

/**
 * The times a task is still to fire in `[from, to)` (epoch ms), oldest first, at most `limit`, for a
 * calendar. A recurring task is expanded from its cron in its time zone with the scheduler's own math
 * (`nextFirings`: a wall-clock time skipped by a daylight-saving change fires at the first valid moment
 * after it, one that happens twice fires once), from after `now` and the last slot it handled. A paused
 * task lists the slots it would fire at if resumed now (the caller shows them as paused); a finished
 * one-off lists nothing, and a pending one-off its time even if that is a moment ago (still in its grace).
 */
export function taskOccurrences(
  d: Pick<ScheduledTaskData, 'when' | 'timezone' | 'done' | 'enabled' | 'lastScheduledAt'>,
  from: number,
  to: number,
  now: number,
  limit = MAX_TASK_OCCURRENCES,
): { at: string[]; truncated: boolean } {
  const none = { at: [], truncated: false }
  if (d.done || !(to > from)) return none
  if (d.when.type === 'once') {
    const at = Date.parse(d.when.at)
    return at >= from && at < to ? { at: [new Date(at).toISOString()], truncated: false } : none
  }
  const handled = d.enabled ? Date.parse(d.lastScheduledAt) || 0 : 0
  // `nextFirings` starts after `start`: one millisecond before `from` makes `from` itself count.
  const start = Math.max(from - 1, now, handled)
  try {
    const firings = nextFirings({ cron: d.when.cron, timezone: d.timezone }, start, to - 1, limit + 1)
    return { at: firings.slice(0, limit).map((x) => x.toISOString()), truncated: firings.length > limit }
  } catch {
    return none // stored without validation: it never fires
  }
}

/**
 * The schedule in words, with its time zone: `every weekday 09:00 Europe/Belgrade`, or
 * `once, Fri 2026-10-02 16:00 Europe/Belgrade`.
 */
export function describeWhen(when: TaskWhen, timezone: string): string {
  if (when.type === 'once') return `once, ${formatLocal(Date.parse(when.at), timezone)} ${timezone}`
  return `${describeCron(when.cron)} ${timezone}`
}

/** How the run should report, for its instruction. */
export function reportHint(report: ReportTarget | undefined): string {
  if (!report) return 'Nobody asked for a report anywhere: do the work; your final answer is kept as the result.'
  if (report.type === 'chat') {
    if (report.threadId)
      return `Report in the harness chat thread ${report.threadId}${report.label ? ` (${report.label})` : ''} with chat.reply. If you end without posting, your final answer is posted there for you.`
    return `Report in the harness chat channel ${report.label ?? report.channelId} with chat.post (channel ${report.channelId}). If you end without posting, your final answer is posted there for you.`
  }
  const { system, id } = report.subject
  if (system === 'slack') {
    const [channel, ts] = id.split('/')
    return ts
      ? `Report in Slack: channel ${channel}, thread ${ts} (mcp.slack.reply).`
      : `Report in Slack channel ${channel} (mcp.slack.post_message).`
  }
  return `Report on ${system}:${id}${report.label ? ` (${report.label})` : ''}, with that system's tools.`
}

/**
 * What a fresh firing carries from the run before it, instead of the whole history: when it ran, how it
 * ended, the start of its final answer, and the session to read more in. Nothing when there was no run.
 */
export function previousOutcome(last: TaskRun | undefined, timezone: string): string[] {
  if (!last || last.state === 'queued') return []
  const when = Date.parse(last.at)
  const at = Number.isNaN(when) ? last.at : `${formatLocal(when, timezone)} ${timezone}`
  const out = last.output?.replace(/\s+/g, ' ').trim()
  return [
    '',
    `Previous run (${at}, ${last.state})${out ? `: ${clipWords(out, PREVIOUS_OUTCOME_CHARS)}` : '.'}`,
    `This run starts fresh, without the earlier runs' history${last.sessionId ? `; read more of the previous one in session ${last.sessionId} if you need it` : ''}.`,
  ]
}

/**
 * The event a firing ingests. The instruction comes first (a fresh fork is titled after it), then
 * what the task is, who asked, and where to report.
 */
export function scheduledTaskEvent(
  task: ScheduledTask,
  at: string,
  opts: { dedupeKey?: string; manual?: boolean; requesterName?: string; byName?: string } = {},
): IngestInput {
  const d = task.data
  const when = describeWhen(d.when, d.timezone)
  const firedAt = `${formatLocal(Date.parse(at), d.timezone)} ${d.timezone}`
  const who = opts.requesterName ?? (d.requesterId ? `contact ${d.requesterId}` : undefined)
  const previous = d.kind === 'task' && d.sessionMode === 'fresh' ? previousOutcome(d.lastRun, d.timezone) : []
  const lines =
    d.kind === 'follow_up'
      ? [
          `Follow-up you left for yourself (${task.id}, set ${formatLocal(Date.parse(task.createdAt), d.timezone)} ${d.timezone} for ${firedAt}):`,
          d.instruction,
          '',
          'First check whether it is still needed: an answer may have arrived, or the work moved on, since you left it. If nothing is needed, end without doing anything.',
        ]
      : [
          d.instruction,
          '',
          `(Scheduled task ${task.id} "${taskName(d)}", ${when}${who ? `, asked for by ${who}` : ''}. ${opts.manual ? `Run now${opts.byName ? ` by ${opts.byName}` : ''}` : `This firing: ${firedAt}`}.)`,
          reportHint(d.report),
          ...previous,
        ]
  return {
    source: 'schedule',
    type: SCHEDULED_TASK_FIRED,
    dedupeKey: opts.dedupeKey ?? scheduledTaskDedupeKey(task.id, at),
    employeeId: d.employeeId,
    ...(d.requesterId ? { actorContactId: d.requesterId } : {}),
    subject: internalSubject(task.id),
    payload: {
      taskId: task.id,
      kind: d.kind,
      name: taskName(d),
      at,
      instruction: d.instruction,
      when: d.when as unknown as Json,
      timezone: d.timezone,
      ...(opts.manual ? { manual: true } : {}),
      ...(d.report ? { report: d.report as unknown as Json } : {}),
      ...(d.requesterId ? { requesterId: d.requesterId } : {}),
    },
    text: lines.join('\n'),
  }
}

export interface ScheduledTasksOptions {
  records: Records
  clock?: Clock
}

const MAX_CAS_RETRIES = 50

export function createScheduledTasks(opts: ScheduledTasksOptions): ScheduledTasks {
  const { records } = opts
  const clock = opts.clock ?? systemClock
  if (!records.kinds.has(SCHEDULED_TASK_KIND)) records.kinds.define(scheduledTaskSchema)

  const cas = async (id: string, fn: (t: ScheduledTask) => Partial<ScheduledTaskData> | null): Promise<ScheduledTask> => {
    for (let i = 0; ; i++) {
      const current = await records.require<ScheduledTaskData>(SCHEDULED_TASK_KIND, id)
      const patch = fn(current)
      if (!patch) return current
      try {
        return await records.update<ScheduledTaskData>(SCHEDULED_TASK_KIND, id, patch, { expectedVersion: current.version })
      } catch (e) {
        if (!isMpError(e, 'conflict') || i >= MAX_CAS_RETRIES) throw e
      }
    }
  }

  const checkFuture = (when: TaskWhen) => {
    if (when.type === 'once' && Date.parse(when.at) <= clock.now())
      throw new ValidationError(`the time ${when.at} has already passed: give a time in the future`)
  }

  const service: ScheduledTasks = {
    async create(input, actor) {
      if (!input || typeof input !== 'object') throw new ValidationError('a scheduled task needs an instruction and a time')
      const kind = input.kind ?? 'task'
      if (kind !== 'task' && kind !== 'follow_up') throw new ValidationError('kind must be task or follow_up')
      if (typeof input.employeeId !== 'string' || !input.employeeId) throw new ValidationError('employeeId is required')
      const instruction = checkInstruction(input.instruction, kind === 'follow_up' ? 'note' : 'instruction')
      const when = checkWhen(input.when)
      checkFuture(when)
      if (kind === 'follow_up' && when.type !== 'once')
        throw new ValidationError('a follow-up happens once: give a time, not a schedule')
      if (kind === 'follow_up' && !input.sessionId) throw new ValidationError('a follow-up needs the session it wakes')
      const timezone = input.timezone === undefined ? 'UTC' : checkTimeZone(input.timezone)
      const graceSeconds =
        input.graceSeconds === undefined
          ? when.type === 'once'
            ? ONCE_GRACE_SECONDS
            : TASK_GRACE_SECONDS
          : checkGrace(input.graceSeconds)
      const data: ScheduledTaskData = {
        kind,
        name: input.name === undefined ? fallbackTaskName(instruction) : checkTaskName(input.name),
        instruction,
        when,
        timezone,
        graceSeconds,
        employeeId: input.employeeId,
        ...(input.requesterId ? { requesterId: input.requesterId } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        sessionMode:
          kind === 'follow_up'
            ? 'continue'
            : input.sessionMode === undefined
              ? defaultSessionMode(when, timezone, clock.now())
              : checkMode(input.sessionMode),
        ...(input.report !== undefined ? { report: checkReport(input.report) } : {}),
        ...(input.model !== undefined && kind === 'task' ? { model: checkModelName(input.model) } : {}),
        enabled: input.enabled ?? true,
        lastScheduledAt: clock.iso(),
        fired: 0,
      }
      return records.create<ScheduledTaskData>(SCHEDULED_TASK_KIND, data, actor ? { actor } : {})
    },
    get: (id) => records.get<ScheduledTaskData>(SCHEDULED_TASK_KIND, id),
    async require(id) {
      const t = await records.get<ScheduledTaskData>(SCHEDULED_TASK_KIND, id)
      if (!t) throw new NotFoundError('scheduled task', id)
      return t
    },
    async list(q = {}) {
      const where: Record<string, Json> = {}
      for (const k of ['employeeId', 'kind', 'sessionId', 'requesterId', 'enabled'] as const)
        if (q[k] !== undefined) where[k] = q[k] as Json
      return (
        await records.query<ScheduledTaskData>(SCHEDULED_TASK_KIND, { where, orderBy: { field: 'createdAt', dir: 'desc' } })
      ).items
    },
    async update(id, patch, actor) {
      if (!patch || typeof patch !== 'object') throw new ValidationError('nothing to change')
      const current = await service.require(id)
      const d = current.data
      const p: Partial<ScheduledTaskData> = {}
      if (patch.name !== undefined) p.name = checkTaskName(patch.name)
      if (patch.instruction !== undefined)
        p.instruction = checkInstruction(patch.instruction, d.kind === 'follow_up' ? 'note' : 'instruction')
      if (patch.timezone !== undefined) p.timezone = checkTimeZone(patch.timezone)
      if (patch.graceSeconds !== undefined) p.graceSeconds = checkGrace(patch.graceSeconds)
      if (patch.sessionMode !== undefined && d.kind === 'task') p.sessionMode = checkMode(patch.sessionMode)
      if (patch.model === null) {
        if (d.model !== undefined) p.model = undefined
      } else if (patch.model !== undefined) {
        if (d.kind !== 'task') throw new ValidationError("a follow-up runs in its session: it can't pin a model")
        const model = checkModelName(patch.model)
        if (model !== d.model) p.model = model
      }
      if (patch.report === null) p.report = undefined
      else if (patch.report !== undefined) p.report = checkReport(patch.report)
      if (patch.sessionId !== undefined) p.sessionId = patch.sessionId
      const now = clock.iso()
      if (patch.when !== undefined) {
        const when = checkWhen(patch.when)
        if (d.kind === 'follow_up' && when.type !== 'once') throw new ValidationError('a follow-up happens once: give a time')
        checkFuture(when)
        if (JSON.stringify(when) !== JSON.stringify(d.when) || d.done) {
          p.when = when
          p.lastScheduledAt = now
          p.done = undefined
          if (d.done && patch.enabled === undefined) p.enabled = true
          if (patch.graceSeconds === undefined && when.type !== d.when.type)
            p.graceSeconds = when.type === 'once' ? ONCE_GRACE_SECONDS : TASK_GRACE_SECONDS
        }
      }
      if (patch.enabled !== undefined) {
        if (typeof patch.enabled !== 'boolean') throw new ValidationError('enabled must be true or false')
        p.enabled = patch.enabled
        if (patch.enabled && !d.enabled) {
          const when = p.when ?? d.when
          if ((p.done ?? d.done) && !p.when)
            throw new ValidationError('this one-off already ran: give it a new time to run again')
          if (when.type === 'once' && !p.when && Date.parse(when.at) <= clock.now())
            throw new ValidationError('its time has passed while it was paused: give it a new time')
          // Slots that passed while it was paused don't fire now.
          if (when.type === 'cron') p.lastScheduledAt = now
        }
      }
      if (!Object.keys(p).length) return current
      return records.update<ScheduledTaskData>(SCHEDULED_TASK_KIND, id, p, actor ? { actor } : {})
    },
    remove: (id, actor) => records.delete(SCHEDULED_TASK_KIND, id, actor ? { actor } : {}),
    async due(now = clock.now()) {
      const out: DueTask[] = []
      for (const t of await service.list({ enabled: true })) {
        const d = t.data
        if (d.done) continue
        const graceMs = (d.graceSeconds ?? TASK_GRACE_SECONDS) * 1000
        if (d.when.type === 'once') {
          const at = Date.parse(d.when.at)
          if (Number.isNaN(at) || at > now || at <= Date.parse(d.lastScheduledAt)) continue
          out.push({ task: t, at: new Date(at).toISOString(), ...(now - at > graceMs ? { missed: true } : {}) })
          continue
        }
        let at: Date | null
        try {
          at = dueFiring({ cron: d.when.cron, timezone: d.timezone, graceSeconds: d.graceSeconds }, d.lastScheduledAt, now)
        } catch {
          continue // stored without validation: never due
        }
        if (at) out.push({ task: t, at: at.toISOString() })
      }
      return out
    },
    async markFired(id, at, eventId) {
      const ms = Date.parse(at)
      if (Number.isNaN(ms)) throw new ValidationError('at must be an ISO timestamp')
      const iso = new Date(ms).toISOString()
      return cas(id, (t) => {
        if (Date.parse(t.data.lastScheduledAt) >= ms) return null
        const once = t.data.when.type === 'once'
        return {
          lastScheduledAt: iso,
          fired: (t.data.fired ?? 0) + 1,
          lastFiredAt: clock.iso(),
          ...(once ? { done: true, enabled: false } : {}),
          ...(eventId && (!t.data.lastRun || t.data.lastRun.eventId !== eventId)
            ? { lastRun: { at: iso, eventId, state: 'queued' as const } }
            : {}),
        }
      })
    },
    async markMissed(id, at) {
      const ms = Date.parse(at)
      if (Number.isNaN(ms)) throw new ValidationError('at must be an ISO timestamp')
      return cas(id, (t) =>
        Date.parse(t.data.lastScheduledAt) >= ms
          ? null
          : {
              lastScheduledAt: new Date(ms).toISOString(),
              done: true,
              enabled: false,
              lastRun: { at: new Date(ms).toISOString(), state: 'missed' },
            },
      )
    },
    async markRunNow(id, eventId) {
      return cas(id, (t) => {
        if (t.data.lastRun?.eventId === eventId) return null
        return {
          fired: (t.data.fired ?? 0) + 1,
          lastFiredAt: clock.iso(),
          lastRun: { at: clock.iso(), eventId, state: 'queued', manual: true },
          ...(t.data.when.type === 'once' ? { done: true, enabled: false, lastScheduledAt: clock.iso() } : {}),
        }
      })
    },
    async recordRun(id, run) {
      if (!(await service.get(id))) return null
      return cas(id, (t) => {
        const last = t.data.lastRun
        const same = !!last && !!run.eventId && last.eventId === run.eventId
        if (last && !same && Date.parse(run.at) < Date.parse(last.at)) return null
        const next: TaskRun = { ...(same ? last : {}), ...run, ...(same && last?.manual ? { manual: true } : {}) }
        if (JSON.stringify(next) === JSON.stringify(last)) return null
        return { lastRun: next }
      })
    },
    nextRun(task, now = clock.now()) {
      const d = 'version' in task && 'data' in task ? (task as ScheduledTask).data : (task as ScheduledTaskData)
      return nextTaskRun(d, now)
    },
  }
  return service
}
