// ─── Schedules: scheduled tasks and follow-ups ─────────────────────────────────────
//
// Served by packages/server/src/schedules (docs/spec.md#scheduled-tasks). Everyone signed in sees them
// (a task of a private, DM session only its members); creating one is for members; running, pausing,
// editing and deleting one is for admins and the person who asked for it (`canManage`).

import type { EmployeeSummary } from './resources.ts'

/** A task the employee carries out, or a follow-up a session left for itself. */
export type ScheduleKind = 'task' | 'follow_up'

/** When it fires, as stored: once at an ISO time, or on a cron schedule in `timezone`. */
export type ScheduleWhen = { type: 'once'; at: string } | { type: 'cron'; cron: string }

/** When, as a person gives it: exactly one of these. */
export interface ScheduleWhenInput {
  /** Once: ISO with an offset, or a wall-clock time in the time zone (`2026-10-02 16:00`, `friday 16:00`). */
  at?: string
  /** Once, after a delay: `2 hours`. */
  in?: string
  /** Recurring, in words: `weekday at 09:00`, `monday, thursday at 9am`, `month on the 1st at 09:00`. */
  every?: string
  /** Recurring, as a 5-field cron expression. */
  cron?: string
}

/** The state of a task's last firing (`missed`: its time passed while the harness was down). */
export type ScheduleRunState = 'queued' | 'running' | 'suspended' | 'paused' | 'completed' | 'failed' | 'cancelled' | 'missed'

export interface ScheduleLastRun {
  at: string
  state: ScheduleRunState
  runId?: string
  sessionId?: string
  /** The start of the run's final answer or error. */
  output?: string
  /** Run now, not on schedule. */
  manual?: boolean
}

export interface ScheduleReportTarget {
  /** e.g. `thread in #finance`, `#finance`, `slack:C123/1700.1`. */
  label: string
  channelId?: string
  threadId?: string
  subject?: { system: string; ref: string }
}

export interface ScheduledTask {
  id: string
  kind: ScheduleKind
  /** A few words for lists ("Daily engineering brief"): given, or made from the instruction. */
  name: string
  /** The instruction; for a follow-up, its note. */
  instruction: string
  when: ScheduleWhen
  timezone: string
  /** In words, with the time zone: `every weekday 09:00 Europe/Belgrade`, `once, Fri 2026-10-02 16:00 Europe/Belgrade`. */
  description: string
  enabled: boolean
  /** A one-off that already ran (or was missed). */
  done: boolean
  nextRunAt: string | null
  employee: EmployeeSummary
  requester: { id: string; name: string } | null
  /** Where its runs happen: the task's own session, or the session a follow-up wakes. */
  session: { id: string; title: string; slug: string } | null
  /**
   * `continue`: every run in the same session, which remembers the earlier ones; `fresh`: a new fork of it each
   * time, told only how the previous run ended. New tasks that fire more often than daily default to `fresh`.
   */
  sessionMode: 'continue' | 'fresh'
  /** The model the task pins for its runs, or null. */
  model: string | null
  /** What an unpinned task runs on: its employee's model, else `TASK_DEFAULT_MODEL`, or null: the usual model. */
  defaultModel: string | null
  report: ScheduleReportTarget | null
  lastRun: ScheduleLastRun | null
  fired: number
  createdAt: string
  /** Whether the viewer may run, pause, edit and delete it: admins, and the person who asked. */
  canManage: boolean
}

export interface ScheduleQuery {
  employeeId?: string
  kind?: ScheduleKind
  /** Only those that run in this session (its follow-ups, or the task it belongs to). */
  sessionId?: string
}

/** `POST /api/schedules`. */
export interface ScheduleCreateBody {
  employeeId: string
  /** A few words for lists, at most 80 characters. Default: made from the instruction. */
  name?: string
  instruction: string
  when: ScheduleWhenInput
  /** IANA name. Default: the company time zone. */
  timezone?: string
  /** Where it reports: a harness chat thread or channel. Default: nowhere (the result is kept on the task). */
  report?: { threadId?: string; channelId?: string }
  /** Default: `fresh` when it fires more often than daily, else `continue`. */
  sessionMode?: 'continue' | 'fresh'
  /** Pins the model its runs use. */
  model?: string
}

/** `PATCH /api/schedules/:id`. */
export interface SchedulePatchBody {
  /** Renames it. */
  name?: string
  instruction?: string
  when?: ScheduleWhenInput
  timezone?: string
  enabled?: boolean
  sessionMode?: 'continue' | 'fresh'
  /** Pins a model; `null` unpins it. */
  model?: string | null
  /** `null` removes it. */
  report?: { threadId?: string; channelId?: string } | null
}

/** `GET /api/schedules/preview`: what a schedule means, and when it would fire. */
export interface SchedulePreview {
  when: ScheduleWhen
  timezone: string
  description: string
  /** The next firings (ISO), at most five; one for a one-off. */
  next: string[]
}

/** `GET /api/schedules/occurrences`: a range of the calendar. */
export interface ScheduleOccurrencesQuery {
  /** ISO, inclusive. */
  from: string
  /** ISO, exclusive. At most `MAX_OCCURRENCE_RANGE_DAYS` after `from`. */
  to: string
  employeeId?: string
  /** Only this task (its detail: next occurrences and recent runs). */
  taskId?: string
}

/** The longest range `GET /api/schedules/occurrences` takes, in days (a month view is six weeks). */
export const MAX_OCCURRENCE_RANGE_DAYS = 62

/** What became of a firing, for a calendar: finished, failed, skipped (cancelled, missed, nobody took it), or going. */
export type ScheduleRunOutcome = 'done' | 'failed' | 'skipped' | 'running'

/** The outcome of a run state. */
export function runOutcome(state: ScheduleRunState): ScheduleRunOutcome {
  if (state === 'completed') return 'done'
  if (state === 'failed') return 'failed'
  if (state === 'cancelled' || state === 'missed') return 'skipped'
  return 'running'
}

/** A firing in the range and what became of it. */
export interface ScheduleRunMark {
  /** The slot it fired for (a run now: when it was asked for), ISO. */
  at: string
  state: ScheduleRunState
  outcome: ScheduleRunOutcome
  runId?: string
  sessionId?: string
  /** Run now, not on schedule. */
  manual?: boolean
}

/** One task's times in the range. */
export interface ScheduleTaskOccurrences {
  taskId: string
  /** When it is still to fire (ISO, oldest first): from its cron in its time zone, or a one-off's time. */
  occurrences: string[]
  /** More occurrences than the cap: only the first ones are listed. */
  truncated: boolean
  /** Its firings in the range, oldest first. */
  runs: ScheduleRunMark[]
}

export interface ScheduleOccurrences {
  from: string
  to: string
  /** Every visible task with an occurrence or a run in the range. */
  items: ScheduleTaskOccurrences[]
}

/** The routes of this section (merged into `ROUTES`). */
export const SCHEDULE_ROUTES = {
  schedules: ['GET', '/api/schedules'],
  createSchedule: ['POST', '/api/schedules'],
  previewSchedule: ['GET', '/api/schedules/preview'],
  scheduleOccurrences: ['GET', '/api/schedules/occurrences'],
  updateSchedule: ['PATCH', '/api/schedules/:id'],
  deleteSchedule: ['DELETE', '/api/schedules/:id'],
  runSchedule: ['POST', '/api/schedules/:id/run'],
} as const

/** The client methods of this section (part of `ApiClient`). */
export interface SchedulesApi {
  /** `GET /api/schedules?employeeId=&kind=&sessionId=` → scheduled tasks and follow-ups, next to fire first, then the finished ones. */
  schedules(query?: ScheduleQuery): Promise<{ items: ScheduledTask[] }>
  /** `POST /api/schedules` → a new task, with its own session; the caller is who asked (members). */
  createSchedule(body: ScheduleCreateBody): Promise<ScheduledTask>
  /** `GET /api/schedules/preview?at=|in=|every=|cron=&timezone=` → the schedule in words and its next firings (400 when it's invalid). */
  previewSchedule(when: ScheduleWhenInput & { timezone?: string }): Promise<SchedulePreview>
  /**
   * `GET /api/schedules/occurrences?from=&to=&employeeId=&taskId=` → for a calendar: when each task is still to
   * fire in the range (capped per task), and its firings there with their outcome. 400 for a bad or too long range.
   */
  scheduleOccurrences(query: ScheduleOccurrencesQuery): Promise<ScheduleOccurrences>
  /** `PATCH /api/schedules/:id` → changes it: name, instruction, when, time zone, report, pause (`enabled: false`) and resume. */
  updateSchedule(id: string, patch: SchedulePatchBody): Promise<ScheduledTask>
  /** `DELETE /api/schedules/:id` → deletes it (a task's session is marked done). 204. */
  deleteSchedule(id: string): Promise<void>
  /** `POST /api/schedules/:id/run` → runs it now, outside its schedule. Not for follow-ups. */
  runSchedule(id: string): Promise<{ task: ScheduledTask; eventId: string }>
}

type Call = <T>(
  route: keyof typeof SCHEDULE_ROUTES,
  params?: Record<string, string>,
  query?: Record<string, string | number | boolean | undefined | null>,
  body?: unknown,
) => Promise<T>

/** The `SchedulesApi` half of `createApiClient`. */
export function schedulesMethods(call: Call): SchedulesApi {
  return {
    schedules: (q = {}) => call('schedules', undefined, { ...q }),
    createSchedule: (body) => call('createSchedule', undefined, undefined, body),
    previewSchedule: (w) => call('previewSchedule', undefined, { ...w }),
    scheduleOccurrences: (q) => call('scheduleOccurrences', undefined, { ...q }),
    updateSchedule: (id, patch) => call('updateSchedule', { id }, undefined, patch),
    deleteSchedule: (id) => call('deleteSchedule', { id }),
    runSchedule: (id) => call('runSchedule', { id }, undefined, {}),
  }
}
