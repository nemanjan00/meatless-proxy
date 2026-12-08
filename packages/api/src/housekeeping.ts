// ─── Housekeeping: dreaming (memory maintenance) and the periodic review ────
//
// Served by packages/server/src/housekeeping (admins only). Dreaming reviews an employee's memories on a
// schedule: it merges duplicates and archives superseded facts on its own (restorable), and drafts a
// `memory.cleanup` proposal for anything else. The review gathers signals about the employee's work
// (paused and stuck runs, failing tools, missing access, usage) into a short report, and may draft an
// `employee.change` proposal. See docs/spec.md#housekeeping.

export type HousekeepingType = 'dreaming' | 'review'
export type HousekeepingRunState = 'queued' | 'running' | 'done' | 'failed'

/** Something dreaming did on its own: a memory archived as a duplicate (merged) or as superseded. */
export interface HousekeepingAction {
  action: 'merge' | 'archive'
  finding: 'duplicate' | 'superseded'
  memoryId: string
  /** The memory it was merged into, or that supersedes it. */
  replacedBy?: string
  reason: string
  at: string
  /** The memory's summary when it was archived. */
  summary: string
  /** Whether it is still archived (false once restored or remembered again; null when it is gone). */
  archived: boolean | null
}

/** A tool the employee called that failed, or that it doesn't have, with how often. */
export interface ReviewToolSignal {
  tool: string
  count: number
  /** One error message, clipped. */
  example: string
}

/** What the review found in the period, from the harness's own data. */
export interface ReviewSignals {
  since: string
  until: string
  runs: { total: number; completed: number; failed: number; paused: number }
  /** Runs paused right now (at most 10), with why. */
  pausedRuns: { runId: string; sessionId: string; reason: string; since: string }[]
  /** Runs working or queued for much longer than usual (at most 10). */
  stuckRuns: { runId: string; sessionId: string; state: string; since: string }[]
  /** How often a run tried to finish and the harness said it wasn't done yet, and runs paused for it. */
  finishBlocks: { count: number; paused: number; examples: string[] }
  /** Tools that failed most (not counting the two lists below). */
  toolErrors: ReviewToolSignal[]
  /** Calls of tools the employee doesn't have, or that don't exist. `registered`: the harness has the tool. */
  unknownTools: (ReviewToolSignal & { registered: boolean })[]
  /** Errors that mean missing access: not in a channel, 401, 403, a missing scope. */
  accessErrors: ReviewToolSignal[]
  /** Tokens and cost in the period, and in the period before it. */
  usage: { tokens: number; costUsd: number; previousTokens: number; previousCostUsd: number; changePercent: number | null }
}

/** A change the review suggests. `proposalId`: it drafted an `employee.change` proposal for it. */
export interface ReviewSuggestion {
  kind: 'tool_access' | 'access' | 'stuck' | 'finish_gate' | 'tool_errors' | 'usage'
  text: string
  proposalId?: string
}

export interface ReviewReport {
  signals: ReviewSignals
  suggestions: ReviewSuggestion[]
  /** A model-written summary (REVIEW_SUMMARY=model). */
  summary?: string
  /** The report as text: what the inbox item and the page show. */
  text: string
}

/** One dreaming or review run for an employee. */
export interface HousekeepingRun {
  id: string
  type: HousekeepingType
  employeeId: string
  trigger: 'schedule' | 'manual'
  /** The scheduled time it is for (a manual run: when it was asked for). */
  slot: string
  state: HousekeepingRunState
  createdAt: string
  startedAt?: string
  finishedAt?: string
  /** Who asked for a manual run. */
  requestedBy?: string
  stats: {
    /** Memories looked at (dreaming). */
    memories: number
    batches: number
    modelCalls: number
    tokens: number
    /** It stopped at its memory or token cap; the rest waits for the next run. */
    capped: boolean
  }
  /** What dreaming did on its own (restore a memory to undo one). */
  applied: HousekeepingAction[]
  /** Proposals it drafted (`memory.cleanup`, `employee.change`). */
  proposalIds: string[]
  /** The review's report. */
  report?: ReviewReport
  /** Why it was skipped (nothing changed since the last run). */
  note?: string
  error?: string
}

export interface HousekeepingSchedule {
  enabled: boolean
  cron: string
  timezone: string
  /** The next scheduled run; null when it is off. */
  nextAt: string | null
}

/** `GET /api/employees/:id/housekeeping`. */
export interface HousekeepingOverview {
  employeeId: string
  schedules: Record<HousekeepingType, HousekeepingSchedule>
  /** Latest runs first (at most 20). */
  runs: HousekeepingRun[]
}

/** The routes of this section (merged into `ROUTES`). */
export const HOUSEKEEPING_ROUTES = {
  housekeeping: ['GET', '/api/employees/:id/housekeeping'],
  runHousekeeping: ['POST', '/api/employees/:id/housekeeping/run'],
  housekeepingRun: ['GET', '/api/housekeeping/runs/:id'],
} as const

/** The client methods of this section (part of `ApiClient`). */
export interface HousekeepingApi {
  /** `GET /api/employees/:id/housekeeping` → its dreaming and review schedules and latest runs (admins). */
  housekeeping(employeeId: string): Promise<HousekeepingOverview>
  /**
   * `POST /api/employees/:id/housekeeping/run` body `{ type }` → 202 with the run, queued (admins). Asking again
   * while one of that type is queued or running returns that one.
   */
  runHousekeeping(employeeId: string, type: HousekeepingType): Promise<HousekeepingRun>
  /** `GET /api/housekeeping/runs/:id` → one run (admins). */
  housekeepingRun(id: string): Promise<HousekeepingRun>
}

type Call = <T>(
  route: keyof typeof HOUSEKEEPING_ROUTES,
  params?: Record<string, string>,
  query?: Record<string, string | number | boolean | undefined | null>,
  body?: unknown,
) => Promise<T>

/** The `HousekeepingApi` half of `createApiClient`. */
export function housekeepingMethods(call: Call): HousekeepingApi {
  return {
    housekeeping: (id) => call('housekeeping', { id }),
    runHousekeeping: (id, type) => call('runHousekeeping', { id }, undefined, { type }),
    housekeepingRun: (id) => call('housekeepingRun', { id }),
  }
}
