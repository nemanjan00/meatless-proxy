// ─── Usage → Activity: who uses the employees, how much, for what ─────────────
//
// Served by packages/server/src/http/usage-activity.ts. Admins only. Counted from the runs started in
// the period (deliveries only noted into a session's history don't count), the events received and the
// usage ledger, each aggregated by the store in one query.

import type { UsageSeries } from './resources.ts'

export type ActivityRange = '24h' | '7d' | '30d' | '90d'

export const ACTIVITY_RANGES: readonly ActivityRange[] = ['24h', '7d', '30d', '90d']

/** What a group of runs adds up to. */
export interface ActivityCounts {
  /** Runs started in the period. */
  runs: number
  /** Distinct sessions those runs worked in. */
  sessions: number
  /** Model calls the runs made. */
  steps: number
  /** Time the runs spent working, in ms (waits, pauses and time in the queue don't count). */
  activeMs: number
  /** Tokens (input + output) of the model calls in the period, and what they cost. */
  tokens: number
  costUsd: number
  /** When the latest of the runs started. */
  lastActive: string | null
}

/** A person (contact) who asked for work. */
export interface ActivityPerson extends ActivityCounts {
  contactId: string
  name: string
  /** Events from them that reached the harness: messages, comments, issue changes… */
  events: number
  /** Distinct employees that worked for them. */
  employees: number
}

export interface ActivityEmployee extends ActivityCounts {
  employeeId: string
  name: string
  /** The dashboard assistant (`ASSISTANT_EMPLOYEE_ID`, "Assistant"): no employee page. */
  assistant?: true
  /** Distinct people the runs were for. */
  people: number
  /** Runs per source key (see `ActivitySource.key`). */
  bySource: Record<string, number>
}

/** A project, counted through the sessions linked to it (a session on two projects counts for both). */
export interface ActivityProject extends ActivityCounts {
  projectId: string
  name: string
  people: number
}

/**
 * Where work came from. `key` is an event source (`slack`, `chat`, `gitlab`, …) for runs an event started,
 * or `cause:<type>` for the others (`cause:fork` for subtasks, `cause:manual`, `cause:loop`, `cause:wake`;
 * `cause:event` for runs started by an event before runs recorded its source).
 */
export interface ActivitySource {
  key: string
  label: string
  runs: number
  sessions: number
  people: number
  /** Events received from this source (0 for `cause:` keys). */
  events: number
}

export interface UsageActivity {
  range: ActivityRange
  since: string
  until: string
  /** The bucket size of `series`: hours for 24 hours, else days (UTC). */
  interval: 'hour' | 'day'
  totals: ActivityCounts & {
    /** Distinct people who asked for work. */
    people: number
    /** Events received. */
    events: number
  }
  /** Most runs first. */
  people: ActivityPerson[]
  employees: ActivityEmployee[]
  projects: ActivityProject[]
  sources: ActivitySource[]
  /** Runs started per bucket, split by source key. */
  series: UsageSeries
  /** What a run costs, per person, employee and scheduled task, with outliers flagged. */
  runCosts?: ActivityRunCosts
}

/** Tokens and cost per run of a group of runs: the runs with usage in the period. */
export interface RunCostStats {
  runs: number
  tokens: number
  costUsd: number
  avgTokens: number
  /** 95th percentile (nearest rank). */
  p95Tokens: number
  avgCostUsd: number
  p95CostUsd: number
}

/** A group whose runs cost far more than the deployment's usual run, and what seems to make them so. */
export interface RunCostOutlier {
  /** Average tokens per run ÷ the deployment median. */
  times: number
  /** Short reasons, e.g. "Large context: about 180k tokens at each run's last model call". */
  hints: string[]
}

export interface ActivityRunCost extends RunCostStats {
  id: string
  name: string
  /** The dashboard assistant (employees only). */
  assistant?: true
  outlier?: RunCostOutlier
}

/** A scheduled task's runs: its own session and the sessions forked from it (fresh firings, subtasks). */
export interface ActivityTaskCost extends RunCostStats {
  taskId: string
  name: string
  employee: { id: string; name: string }
  /** In words, with the time zone. */
  schedule: string
  sessionMode: 'continue' | 'fresh'
  model: string | null
  enabled: boolean
  lastRun: { at: string; state: string } | null
  outlier?: RunCostOutlier
}

export interface ActivityRunCosts {
  /** Median tokens per run over every run with usage in the period. */
  medianTokens: number
  /** A group is an outlier when its average is over this many times the median. */
  outlierFactor: number
  /** Most cost first. */
  people: ActivityRunCost[]
  employees: ActivityRunCost[]
  tasks: ActivityTaskCost[]
}

/** The routes of this section (merged into `ROUTES`). */
export const ACTIVITY_ROUTES = {
  usageActivity: ['GET', '/api/usage/activity'],
} as const

/** The client methods of this section (part of `ApiClient`). */
export interface ActivityApi {
  /** `GET /api/usage/activity?range=24h|7d|30d|90d` → people, employees, projects and sources over the period. Admins. */
  usageActivity(range?: ActivityRange): Promise<UsageActivity>
}

type Call = <T>(
  route: keyof typeof ACTIVITY_ROUTES,
  params?: Record<string, string>,
  query?: Record<string, string | number | boolean | undefined | null>,
  body?: unknown,
) => Promise<T>

/** The `ActivityApi` half of `createApiClient`. */
export function activityMethods(call: Call): ActivityApi {
  return {
    usageActivity: (range) => call('usageActivity', undefined, range ? { range } : undefined),
  }
}
