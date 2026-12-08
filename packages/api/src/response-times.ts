// ─── Usage → Activity: response times ─────────────────────────────────────
//
// Served by packages/server/src/http/response-times.ts. Admins only. For runs a person's message started
// (docs/spec.md#response-times): how long until the first reply reached them and until the run finished, and
// which got no reply, from what the runs recorded (`run.data.response`), aggregated by the store.

import type { ActivityRange } from './activity.ts'

/** Nearest-rank percentiles of a set of durations, in seconds (null when there are none). */
export interface ResponsePercentiles {
  median: number | null
  p90: number | null
}

/** Response times of a group of runs a person asked for that have ended. */
export interface ResponseStats {
  /** Runs that ended and were for answering (`replied` + `unanswered`). */
  asked: number
  replied: number
  /** Ended without any reply reaching the person. */
  unanswered: number
  /** Time to the first reply, of the replied runs. */
  firstReply: ResponsePercentiles
  /** Time to the run's end, of all `asked` runs. */
  done: ResponsePercentiles
}

export interface ResponseEmployee extends ResponseStats {
  employeeId: string
  name: string
}

/** A channel (Slack channel, harness chat channel, Telegram chat), or a source without channels (GitLab, Linear…). */
export interface ResponseChannel extends ResponseStats {
  /** `<source>` or `<source>:<channel id>`. */
  key: string
  source: string
  /** `#lunch`, `DM`, or the source's name. */
  label: string
}

/** One run in the slowest and unanswered lists. */
export interface ResponseRun {
  runId: string
  sessionId: string
  sessionTitle: string
  employeeId: string
  employeeName: string
  personId: string
  personName: string
  source: string
  channelName: string | null
  askedAt: string
  firstReplyS: number | null
  doneS: number | null
  outcome: 'replied' | 'unanswered' | 'declined' | 'handed_off'
}

export interface ResponseTimes {
  range: ActivityRange
  since: string
  until: string
  totals: ResponseStats & {
    /** It decided no reply was needed (NO_REPLY). */
    declined: number
    /** It handed the request to another session, which answers it. */
    handedOff: number
  }
  /** Most asked first. */
  employees: ResponseEmployee[]
  channels: ResponseChannel[]
  /** The ten slowest to a first reply. */
  slowest: ResponseRun[]
  /** The latest ten that ended without a reply. */
  unanswered: ResponseRun[]
}

/** The routes of this section (merged into `ROUTES`). */
export const RESPONSE_TIME_ROUTES = {
  responseTimes: ['GET', '/api/usage/response-times'],
} as const

/** The client methods of this section (part of `ApiClient`). */
export interface ResponseTimesApi {
  /** `GET /api/usage/response-times?range=24h|7d|30d|90d` → time to first reply and to done, per employee and channel. Admins. */
  responseTimes(range?: ActivityRange): Promise<ResponseTimes>
}

type Call = <T>(
  route: keyof typeof RESPONSE_TIME_ROUTES,
  params?: Record<string, string>,
  query?: Record<string, string | number | boolean | undefined | null>,
  body?: unknown,
) => Promise<T>

/** The `ResponseTimesApi` half of `createApiClient`. */
export function responseTimesMethods(call: Call): ResponseTimesApi {
  return {
    responseTimes: (range) => call('responseTimes', undefined, range ? { range } : undefined),
  }
}
