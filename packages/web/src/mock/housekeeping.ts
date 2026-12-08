import {
  type ApiRecord,
  ApiRequestError,
  type DreamingApply,
  type HousekeepingApi,
  type HousekeepingRun,
  type HousekeepingType,
  type ReviewSignals,
  SHARED_MEMORIES,
  SHARED_MEMORIES_NAME,
} from '@mp/api'
import { CON, EMP, type MockDb, mockId, RUN, SES } from './data.ts'
import { MOCK_MEM } from './data.ts'

/**
 * Housekeeping for the mock API (the server: packages/server/src/housekeeping): last night's dreaming runs
 * (Infra Bot: one superseded memory archived on its own; Support Bot: an over-broad rule left for an admin as
 * the pending `memory.cleanup` proposal, mock/proposals.ts) and this week's review of Billing Bot.
 */

export const MOCK_HK_RUN = {
  dreaming: mockId('hkr', 1),
  infraDreaming: mockId('hkr', 2),
  review: mockId('hkr', 3),
  shared: mockId('hkr', 4),
}
/** The pending cleanup proposal (mock/proposals.ts `PRP.cleanup`). */
const CLEANUP_PROPOSAL = mockId('prp', 4)

export interface MockHousekeepingHelpers {
  db: MockDb
  iso(): string
  delay<T>(v: T): Promise<T>
  get<T>(kind: string, id: string): ApiRecord<T> | undefined
}

const HOUR = 3_600_000

function seed(db: MockDb): HousekeepingRun[] {
  const at = (h: number) => new Date(db.now() - h * HOUR).toISOString()
  const slot = (h: number) => new Date(Math.floor((db.now() - h * HOUR) / HOUR) * HOUR).toISOString()
  const stats = (memories: number, calls: number, tokens: number) => ({
    memories,
    batches: calls,
    modelCalls: calls,
    tokens,
    capped: false,
  })
  const signals: ReviewSignals = {
    since: at(7 * 24 + 2),
    until: at(2),
    runs: { total: 46, completed: 41, failed: 2, paused: 3 },
    pausedRuns: [
      {
        runId: RUN.r1,
        sessionId: SES.billingIntake,
        reason: 'could not finish: the checklist has open items',
        since: at(20),
      },
    ],
    stuckRuns: [],
    finishBlocks: { count: 4, paused: 1, examples: ['the checklist has open items'] },
    toolErrors: [{ tool: 'web.fetch', count: 5, example: 'timeout after 30s' }],
    unknownTools: [
      { tool: 'chat.react', count: 3, example: 'tool chat.react is not available in this session', registered: true },
    ],
    accessErrors: [{ tool: 'mcp.slack.post_message', count: 2, example: 'slack: not_in_channel' }],
    usage: { tokens: 1_240_000, costUsd: 8.4, previousTokens: 610_000, previousCostUsd: 4.1, changePercent: 103 },
    struggles: {
      counts: { no_reply: 2, slow_reply: 3, repeated: 1, correction: 2, missing_access: 1, waiting: 1 },
      items: [
        {
          kind: 'no_reply',
          text: 'no reply reached them',
          quote: 'Can you resend invoice 1002 to the customer?',
          personId: CON.chen,
          personName: 'Chen Li',
          where: '#billing',
          sessionId: SES.inv1002,
          at: at(30),
        },
        {
          kind: 'slow_reply',
          text: 'first reply after 52 min',
          quote: 'Why did the refund for order 123 fail?',
          personId: CON.ana,
          personName: 'Ana Novak',
          where: '#billing',
          sessionId: SES.pay123,
          at: at(50),
        },
        {
          kind: 'repeated',
          text: 'asked again after 14 min without a reply',
          quote: 'any update?',
          personId: CON.ana,
          personName: 'Ana Novak',
          where: '#billing',
          sessionId: SES.pay123,
          at: at(49),
        },
        {
          kind: 'correction',
          text: 'said it was wrong or incomplete',
          quote: 'That total is wrong, the discount is missing.',
          personId: CON.eli,
          personName: 'Eli Brown',
          where: 'DM',
          sessionId: SES.inv1001,
          at: at(70),
        },
        {
          kind: 'correction',
          text: 'it said it had been wrong',
          quote: "You're right, I missed the discount line. The total is 1,240.",
          personId: CON.eli,
          personName: 'Eli Brown',
          sessionId: SES.inv1001,
          at: at(70),
        },
        {
          kind: 'missing_access',
          text: 'mcp.slack.post_message failed 2 times for missing access',
          quote: 'slack: not_in_channel',
          personId: CON.ana,
          personName: 'Ana Novak',
          sessionId: SES.pay131,
          at: at(90),
        },
        {
          kind: 'waiting',
          text: 'paused for 20 h, no reply yet',
          personId: CON.bob,
          personName: 'Bob Smith',
          sessionId: SES.billingIntake,
          at: at(20),
        },
      ],
    },
  }
  return [
    {
      id: MOCK_HK_RUN.infraDreaming,
      type: 'dreaming',
      employeeId: EMP.infra,
      trigger: 'schedule',
      slot: slot(9),
      state: 'done',
      createdAt: at(9),
      startedAt: at(9),
      finishedAt: at(9),
      stats: { ...stats(14, 2, 9800), coverage: { reviewed: 14, total: 14 } },
      apply: 'all',
      applied: [
        {
          action: 'archive',
          finding: 'superseded',
          memoryId: MOCK_MEM.superseded,
          replacedBy: mockId('mem', 12),
          reason: 'Superseded by a newer memory: Gus owns the Helm charts now, not Bob.',
          at: at(9),
          summary: 'Bob owns the Helm charts.',
          archived: true,
        },
      ],
      proposalIds: [],
    },
    {
      id: MOCK_HK_RUN.dreaming,
      type: 'dreaming',
      employeeId: EMP.support,
      trigger: 'schedule',
      slot: slot(9),
      state: 'done',
      createdAt: at(9),
      startedAt: at(9),
      finishedAt: at(9),
      stats: { ...stats(9, 1, 5200), capped: true, coverage: { reviewed: 9, total: 21 } },
      apply: 'safe',
      applied: [],
      proposalIds: [CLEANUP_PROPOSAL],
      decisions: { proposed: 1, approved: 0, leftOut: 0, pending: 1 },
    },
    {
      id: MOCK_HK_RUN.shared,
      type: 'dreaming',
      employeeId: SHARED_MEMORIES,
      trigger: 'schedule',
      slot: slot(9),
      state: 'done',
      createdAt: at(9),
      startedAt: at(9),
      finishedAt: at(9),
      stats: { ...stats(6, 1, 3100), coverage: { reviewed: 6, total: 6 } },
      apply: 'all',
      applied: [
        {
          action: 'update',
          finding: 'conflict',
          memoryId: mockId('mem', 13),
          reason: 'Conflicts with another memory: rewritten. The office hours changed in spring.',
          at: at(9),
          summary: 'The office closes at 7 (it closed at 6 until spring).',
          previous: { summary: 'The office closes at 6.' },
          version: 3,
          archived: false,
        },
      ],
      proposalIds: [],
    },
    {
      id: MOCK_HK_RUN.review,
      type: 'review',
      employeeId: EMP.billing,
      trigger: 'schedule',
      slot: slot(2),
      state: 'done',
      createdAt: at(2),
      startedAt: at(2),
      finishedAt: at(2),
      stats: stats(0, 0, 0),
      applied: [],
      proposalIds: [],
      report: {
        signals,
        suggestions: [
          {
            kind: 'struggles',
            text: 'People struggled: 2 requests got no reply, 3 slow first replies, 1 person asked again, 2 corrections, 1 missing-access error, 1 person waits on a paused or stuck run. Read the worst ones below, and fix its instructions or access where they show why.',
          },
          {
            kind: 'tool_access',
            text: "It kept reaching for chat.react, which it isn't allowed: give it the tool, or say in its instructions what to use instead.",
          },
          {
            kind: 'access',
            text: "Missing access: mcp.slack.post_message ×2 (slack: not_in_channel). Invite it to the channel, or check the integration's token and scopes.",
          },
          { kind: 'stuck', text: '1 paused and 0 stuck runs: resume or cancel them.' },
          {
            kind: 'finish_gate',
            text: 'The finish gate stopped it 4 times and paused 1 run: its instructions may ask for steps it can’t finish.',
          },
          { kind: 'usage', text: 'Usage rose 103%: 1.2M tokens against 610k the period before.' },
        ],
        text: 'Billing Bot: 46 runs (41 completed, 2 failed, 3 paused), 1.2M tokens ($8.40).',
      },
    },
  ]
}

const fail = (status: number, code: 'not_found' | 'validation', message: string) =>
  Promise.reject(new ApiRequestError(status, code, message))

export function createMockHousekeepingApi(h: MockHousekeepingHelpers): HousekeepingApi {
  const runs = seed(h.db)
  const review = runs.find((r) => r.id === MOCK_HK_RUN.review)!
  // The review that suggests changes waits in the admin's inbox.
  h.db.inbox.push({
    id: `housekeeping:${MOCK_HK_RUN.review}`,
    type: 'housekeeping',
    title: 'Review: Billing Bot',
    detail: `${review.report!.suggestions[1]!.text} (+4 more)`,
    at: review.finishedAt!,
    read: false,
    employee: { id: EMP.billing, name: 'Billing Bot' },
    housekeepingRunId: MOCK_HK_RUN.review,
  })
  h.db.inbox.push({
    id: `housekeeping:${MOCK_HK_RUN.review}:struggles`,
    type: 'housekeeping',
    title: 'Struggles: Billing Bot',
    detail: '2 requests got no reply, 3 slow first replies, 1 person asked again, 2 corrections.',
    at: review.finishedAt!,
    read: false,
    employee: { id: EMP.billing, name: 'Billing Bot' },
    housekeepingRunId: MOCK_HK_RUN.review,
  })
  /** Whether each archived memory still is (a restore on the Memory page undoes it). */
  const view = (r: HousekeepingRun): HousekeepingRun => ({
    ...structuredClone(r),
    applied: r.applied.map((a) => {
      const m = h.get<{ archived?: unknown }>('memory', a.memoryId)
      return { ...a, archived: a.action === 'update' ? false : m ? !!m.data.archived : null }
    }),
  })
  const overrides = new Map<string, DreamingApply>()
  const overview = (employeeId: string) => {
    const mine = runs.filter((r) => r.employeeId === employeeId).map(view)
    const override = overrides.get(employeeId) ?? null
    const latest = mine.find((r) => r.type === 'dreaming' && r.stats.coverage)
    return {
      employeeId,
      name:
        employeeId === SHARED_MEMORIES
          ? SHARED_MEMORIES_NAME
          : (h.get<{ name: string }>('employee', employeeId)?.data.name ?? employeeId),
      types: (employeeId === SHARED_MEMORIES ? ['dreaming'] : ['dreaming', 'review']) as HousekeepingType[],
      schedules: { dreaming: schedule('0 3 * * *', 15), review: schedule('0 4 * * 1', 112) },
      dreamingApply: { mode: override ?? ('all' as const), default: 'all' as const, override },
      coverage: latest?.stats.coverage ?? null,
      approval: { since: new Date(h.db.now() - 7 * 24 * HOUR).toISOString(), proposed: 8, approved: 6, leftOut: 2 },
      runs: mine,
    }
  }
  const schedule = (cron: string, nextHours: number) => ({
    enabled: true,
    cron,
    timezone: 'Europe/Belgrade',
    nextAt: new Date(h.db.now() + nextHours * HOUR).toISOString(),
  })
  return {
    housekeeping: (employeeId) => h.delay(overview(employeeId)),
    setHousekeeping(employeeId, body) {
      if (body.dreamingApply === null) overrides.delete(employeeId)
      else overrides.set(employeeId, body.dreamingApply)
      return h.delay(overview(employeeId))
    },
    undoHousekeepingAction(runId, memoryId) {
      const r = runs.find((x) => x.id === runId)
      const a = r?.applied.find((x) => x.memoryId === memoryId)
      if (!r || !a) return fail(404, 'not_found', 'not found')
      a.undoneAt = h.iso()
      const m = h.get<{ archived?: unknown }>('memory', memoryId)
      if (m) delete m.data.archived
      return h.delay(view(r))
    },
    async runHousekeeping(employeeId, type: HousekeepingType) {
      if (type !== 'dreaming' && type !== 'review') return fail(422, 'validation', 'type must be dreaming or review')
      if (employeeId === SHARED_MEMORIES && type !== 'dreaming')
        return fail(422, 'validation', 'the shared memories only have dreaming')
      const busy = runs.find(
        (r) => r.employeeId === employeeId && r.type === type && (r.state === 'queued' || r.state === 'running'),
      )
      if (busy) return h.delay(view(busy))
      const now = h.iso()
      const run: HousekeepingRun = {
        id: mockId('hkr', 100 + runs.length),
        type,
        employeeId,
        trigger: 'manual',
        slot: `manual:${now}`,
        state: 'queued',
        createdAt: now,
        requestedBy: CON.ana,
        stats: { memories: 0, batches: 0, modelCalls: 0, tokens: 0, capped: false },
        applied: [],
        proposalIds: [],
      }
      runs.unshift(run)
      // It finishes a moment later, with nothing to change.
      setTimeout(() => {
        Object.assign(run, {
          state: 'done',
          startedAt: now,
          finishedAt: h.iso(),
          ...(type === 'dreaming' ? { note: 'No memory changed since the last run: nothing to review.' } : {}),
        })
      }, 1500)
      return h.delay(view(run))
    },
    async housekeepingRun(id) {
      const r = runs.find((x) => x.id === id)
      return r ? h.delay(view(r)) : fail(404, 'not_found', `housekeeping run ${id} not found`)
    },
  }
}
