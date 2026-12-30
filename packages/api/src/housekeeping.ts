// ─── Housekeeping: dreaming (memory maintenance) and the periodic review ────
//
// Served by packages/server/src/housekeeping (admins only). Dreaming reviews an employee's memories (and,
// in a run of their own, the shared ones) on a schedule: it applies what its apply mode allows on its own
// (reversibly, with Undo), and drafts a `memory.cleanup` proposal for anything else. The review gathers
// signals about the employee's work (paused and stuck runs, failing tools, missing access, usage) into a
// short report, and may draft an `employee.change` proposal. See docs/spec.md#housekeeping.

export type HousekeepingType = 'dreaming' | 'review'
export type HousekeepingRunState = 'queued' | 'running' | 'done' | 'failed'

/**
 * The owner id of shared memories (no employee) in housekeeping: their dreaming runs, overview and
 * `memory.cleanup` proposals use it where an employee id would be (`/api/employees/shared_memories/housekeeping`).
 */
export const SHARED_MEMORIES = 'shared_memories'
export const SHARED_MEMORIES_NAME = 'Shared memories'

/**
 * What dreaming changes on its own (`DREAMING_APPLY`, or per employee on its Housekeeping section):
 * `everything` applies every finding with a concrete edit, with no exceptions (only notes, which change nothing,
 * are left on the run), `all` applies every finding with a concrete edit (except memories a person corrected or confirmed, and
 * low-confidence calls), `safe` only sure duplicates and superseded facts (and a scheduled task's older
 * value), `none` proposes everything.
 */
export type DreamingApply = 'everything' | 'all' | 'safe' | 'none'
export const DREAMING_APPLY_MODES: readonly DreamingApply[] = ['everything', 'all', 'safe', 'none']

/**
 * Something dreaming did on its own: a memory archived as a duplicate (merged), as superseded or as an
 * over-broad rule or the losing side of a conflict, or rewritten (`update`, with what it said before).
 */
export interface HousekeepingAction {
  action: 'merge' | 'archive' | 'update'
  finding: 'duplicate' | 'superseded' | 'conflict' | 'overbroad'
  memoryId: string
  /** The memory it was merged into, or that supersedes it. */
  replacedBy?: string
  reason: string
  at: string
  /** The memory's summary when it was archived (an update: its new summary). */
  summary: string
  /** For `update`: what it said before, which Undo puts back. */
  previous?: { summary: string; content?: string }
  /** For `update`: the memory's version right after it, so Undo only reverts an unchanged memory. */
  version?: number
  /** When an admin undid it from the run. */
  undoneAt?: string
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
  /** Where people struggled with the employee (reviews before it was added don't have it). */
  struggles?: ReviewStruggles
}

/**
 * What the struggle report looks for (docs/spec.md#housekeeping): `no_reply`, a request no reply reached;
 * `slow_reply`, a first reply after `REVIEW_SLOW_REPLY_MINUTES`; `repeated`, a person asking again in the same
 * thread ("?", "any update?", the same request); `correction`, a person saying it was wrong or incomplete, or the
 * employee admitting it; `missing_access`, a missing-access error, with whose request hit it; `waiting`, a run a
 * person waits on that is paused or stuck.
 */
export type StruggleKind = 'no_reply' | 'slow_reply' | 'repeated' | 'correction' | 'missing_access' | 'waiting'

export const STRUGGLE_KINDS: readonly StruggleKind[] = [
  'no_reply',
  'slow_reply',
  'repeated',
  'correction',
  'missing_access',
  'waiting',
]

/** One place a person struggled with the employee. */
export interface ReviewStruggle {
  kind: StruggleKind
  /** What happened, in one line ("Ana waited 42 min for a first reply in #lunch"). */
  text: string
  /** What the person (or, for an admission, the employee) wrote, clipped. */
  quote?: string
  personId?: string
  personName?: string
  /** Where: `#lunch`, `DM`, a source. */
  where?: string
  sessionId?: string
  runId?: string
  at: string
}

/** The worst few of each kind over the period, worst first, and how many there were in all. */
export interface ReviewStruggles {
  counts: Record<StruggleKind, number>
  items: ReviewStruggle[]
}

/** A change the review suggests. `proposalId`: it drafted an `employee.change` proposal for it. */
export interface ReviewSuggestion {
  kind: 'struggles' | 'tool_access' | 'access' | 'stuck' | 'finish_gate' | 'tool_errors' | 'usage' | 'learned'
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
    /** It stopped at its memory or token cap; the rest waits for the next run, which starts with it. */
    capped: boolean
    /** Dreaming, after the run: memories reviewed since they last changed, of all the owner's current ones. */
    coverage?: { reviewed: number; total: number }
  }
  /** Dreaming: what it was allowed to change on its own. */
  apply?: DreamingApply
  /** Dreaming: how admins decided the edits it proposed (approved, left out of an approval or rejected, pending). */
  decisions?: ApprovalCounts & { pending: number }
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
  /** Turned off in Settings → Features: no runs at all, scheduled or by hand. */
  featureOff?: boolean
}

/** Proposed memory edits admins decided: kept in an approval, or left out (dropped from it, or rejected). */
export interface ApprovalCounts {
  proposed: number
  approved: number
  leftOut: number
}

/** `GET /api/employees/:id/housekeeping` (`:id` may be `shared_memories`). */
export interface HousekeepingOverview {
  employeeId: string
  /** The employee's name, or "Shared memories". */
  name: string
  /** `shared_memories` has dreaming only. */
  types: HousekeepingType[]
  schedules: Record<HousekeepingType, HousekeepingSchedule>
  /** What dreaming changes on its own: the deployment default, this owner's override, and the result. */
  dreamingApply: {
    mode: DreamingApply
    default: DreamingApply
    override: DreamingApply | null
    /** `dreaming.autoApply` is turned off in Settings → Features: `mode` is `none` whatever the rest says. */
    featureOff?: boolean
  }
  /** Memories reviewed since they last changed, of all current ones (null before the first dreaming run). */
  coverage: { reviewed: number; total: number } | null
  /** Over the last 7 days of dreaming runs: proposed edits admins approved vs left out (a tuning signal). */
  approval: ApprovalCounts & { since: string }
  /** Latest runs first (at most 20). */
  runs: HousekeepingRun[]
}

/** The routes of this section (merged into `ROUTES`). */
export const HOUSEKEEPING_ROUTES = {
  housekeeping: ['GET', '/api/employees/:id/housekeeping'],
  runHousekeeping: ['POST', '/api/employees/:id/housekeeping/run'],
  setHousekeeping: ['PATCH', '/api/employees/:id/housekeeping'],
  housekeepingRun: ['GET', '/api/housekeeping/runs/:id'],
  undoHousekeepingAction: ['POST', '/api/housekeeping/runs/:id/undo'],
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
  /** `PATCH /api/employees/:id/housekeeping` body `{ dreamingApply }` (null: the deployment default) → the overview (admins). */
  setHousekeeping(employeeId: string, body: { dreamingApply: DreamingApply | null }): Promise<HousekeepingOverview>
  /** `GET /api/housekeeping/runs/:id` → one run (admins). */
  housekeepingRun(id: string): Promise<HousekeepingRun>
  /**
   * `POST /api/housekeeping/runs/:id/undo` body `{ memoryId }` → the run (admins): restores what the run archived,
   * or puts back what it rewrote (409 when the memory changed since).
   */
  undoHousekeepingAction(runId: string, memoryId: string): Promise<HousekeepingRun>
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
    setHousekeeping: (id, body) => call('setHousekeeping', { id }, undefined, body),
    housekeepingRun: (id) => call('housekeepingRun', { id }),
    undoHousekeepingAction: (id, memoryId) => call('undoHousekeepingAction', { id }, undefined, { memoryId }),
  }
}
