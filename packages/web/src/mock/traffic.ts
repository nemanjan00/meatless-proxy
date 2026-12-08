import type { ApiRecord, DeliveryData, EventData, Json, RoutingRule, SessionData, SubscriptionData, TriggerData } from '@mp/api'
import { EMP, type MockDb, mockId, rng, SES } from './data.ts'

/**
 * A month of busy, made-up traffic for the Triggers page in `dev:mock`: a few thousand events (mostly Slack
 * messages and reactions, some GitLab, Linear, chat, Zendesk, schedule and webhook ones) with what routing did to
 * each, two more triggers, and a few hundred subscriptions of Slack-thread sessions. Off in tests
 * (`createMockDataLayer({ traffic: true })` turns it on), so the small fixed data stays as tests expect it.
 */

const HOUR = 3_600_000
const DAYS = 30
/** Events on a busy weekday; nights and weekends are quieter. */
const PER_DAY = 190

export const TRAFFIC_TRIGGERS = { supportRequests: mockId('trg', 9), pipelines: mockId('trg', 10) }

type Outcome = { rule?: RoutingRule; trigger?: string; nowhere?: boolean; unmatched?: boolean }

interface Kind {
  source: string
  type: string
  weight: number
  outcomes: [number, Outcome][]
  subject(r: () => number, n: number): EventData['subject']
  text(r: () => number): string
}

const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!

const SLACK_CHANNELS = [
  { id: 'C0TEST0001', name: 'general' },
  { id: 'C0TEST0002', name: 'support-requests' },
  { id: 'C0TEST0003', name: 'billing' },
  { id: 'C0TEST0004', name: 'deploys' },
  { id: 'C0TEST0005', name: 'random' },
]
const SLACK_TEXT = [
  'lunch anyone?',
  'can someone look at the invoice export, it times out again',
  'deploying portal to staging in 5',
  'thanks, that fixed it',
  'who owns the refund flow these days?',
  'the dashboard is slow for me, anyone else?',
  'merged, rolling out now',
  'any update on the CSV export?',
  'customer says they were charged twice',
  'ok, I will take a look after standup',
  'is staging down?',
  'nice work on the release notes',
]
const EMOJI = ['eyes', 'white_check_mark', 'thumbsup', 'tada', 'pray', 'heart']
const PROJECTS = ['acme/payments-api', 'acme/invoicing', 'acme/portal', 'acme/infra']

const slackThread = (r: () => number, ch = pick(r, SLACK_CHANNELS)) => ({
  system: 'slack',
  ref: `${ch.id}/17000${String(Math.floor(r() * 99999)).padStart(5, '0')}.000100`,
  channelName: ch.name,
})

const KINDS: Kind[] = [
  {
    source: 'mcp:slack',
    type: 'message.posted',
    weight: 52,
    outcomes: [
      [30, { rule: 'subscription' }],
      [8, { rule: 'trigger', trigger: TRAFFIC_TRIGGERS.supportRequests }],
      [4, { rule: 'employee_tag' }],
      [4, { unmatched: true }],
      [54, { nowhere: true }],
    ],
    subject: (r) => slackThread(r),
    text: (r) => pick(r, SLACK_TEXT),
  },
  {
    source: 'mcp:slack',
    type: 'reaction.added',
    weight: 24,
    outcomes: [
      [65, { rule: 'subscription' }],
      [35, { nowhere: true }],
    ],
    subject: (r) => slackThread(r),
    text: (r) => `:${pick(r, EMOJI)}:`,
  },
  {
    source: 'mcp:gitlab',
    type: 'pipeline.failed',
    weight: 4,
    outcomes: [
      [70, { rule: 'trigger', trigger: TRAFFIC_TRIGGERS.pipelines }],
      [30, { rule: 'subscription' }],
    ],
    subject: (r, n) => ({
      system: 'gitlab',
      ref: `${pick(r, PROJECTS)}@pipeline/${9000 + n}`,
      baseUrl: 'https://git.example.com',
    }),
    text: () => 'Pipeline failed on main',
  },
  {
    source: 'mcp:gitlab',
    type: 'merge_request.updated',
    weight: 5,
    outcomes: [
      [80, { rule: 'subscription' }],
      [5, { unmatched: true }],
      [15, { nowhere: true }],
    ],
    subject: (r, n) => ({ system: 'gitlab', ref: `${pick(r, PROJECTS)}!${400 + (n % 120)}`, baseUrl: 'https://git.example.com' }),
    text: (r) => pick(r, ['New commits pushed', 'Review requested', 'Approved', 'Comment added']),
  },
  {
    source: 'mcp:linear',
    type: 'task.assigned',
    weight: 3,
    outcomes: [
      [50, { rule: 'trigger', trigger: mockId('trg', 1) }],
      [40, { rule: 'trigger', trigger: mockId('trg', 4) }],
      [10, { unmatched: true }],
    ],
    subject: (r, n) => {
      const team = r() < 0.55 ? 'PAY' : 'INC'
      return {
        system: 'linear',
        ref: `${team}-${200 + (n % 300)}`,
        title: pick(r, ['Refund stuck', 'Disk alert', 'Export fails']),
      }
    },
    text: () => 'Assigned to an employee',
  },
  {
    source: 'mcp:linear',
    type: 'issue.updated',
    weight: 4,
    outcomes: [
      [70, { rule: 'subscription' }],
      [30, { nowhere: true }],
    ],
    subject: (_r, n) => ({ system: 'linear', ref: `PAY-${200 + (n % 300)}` }),
    text: (r) => pick(r, ['Status changed', 'Comment added', 'Priority raised']),
  },
  {
    source: 'chat',
    type: 'message.posted',
    weight: 4,
    outcomes: [
      [30, { rule: 'trigger', trigger: mockId('trg', 2) }],
      [15, { rule: 'trigger', trigger: mockId('trg', 5) }],
      [10, { rule: 'trigger', trigger: mockId('trg', 7) }],
      [10, { rule: 'session_tag' }],
      [35, { nowhere: true }],
    ],
    subject: (r) => ({ system: 'mp', ref: pick(r, ['#billing', '#deploys', '#access-requests', '#general']) }),
    text: (r) => pick(r, SLACK_TEXT),
  },
  {
    source: 'mcp:zendesk',
    type: 'ticket.created',
    weight: 2,
    outcomes: [[100, { rule: 'trigger', trigger: mockId('trg', 6) }]],
    subject: (_r, n) => ({ system: 'zendesk', ref: `SUP-${100 + n}` }),
    text: () => 'New ticket',
  },
  {
    source: 'webhook',
    type: 'build.finished',
    weight: 1,
    outcomes: [
      [50, { unmatched: true }],
      [50, { nowhere: true }],
    ],
    subject: (_r, n) => ({ system: 'ci', ref: `build-${n}` }),
    text: () => 'Build finished',
  },
]

/** The pattern of a week, from quiet (0) to busy (1), for an hour. */
function busyness(t: number): number {
  const d = new Date(t)
  const weekend = d.getUTCDay() === 0 || d.getUTCDay() === 6
  const h = d.getUTCHours()
  const day = h >= 8 && h < 19 ? 1 : h >= 6 && h < 22 ? 0.35 : 0.06
  return day * (weekend ? 0.2 : 1)
}

function weighted<T>(r: () => number, xs: [number, T][]): T {
  const total = xs.reduce((n, [w]) => n + w, 0)
  let x = r() * total
  for (const [w, v] of xs) {
    x -= w
    if (x <= 0) return v
  }
  return xs.at(-1)![1]
}

/** Adds the traffic to a mock database. Deterministic for a given `db.now()`. */
export function seedMockTraffic(db: MockDb): void {
  const r = rng(4242)
  const now = db.now()
  const iso = (t: number) => new Date(t).toISOString()
  const put = <T extends Record<string, unknown>>(kind: string, id: string, data: T, at: number, key: string | null = null) => {
    if (!db.records.has(kind)) db.records.set(kind, new Map())
    const rec: ApiRecord<T> = { kind, id, version: 1, key, data, createdAt: iso(at), updatedAt: iso(at) }
    db.records.get(kind)!.set(id, rec as ApiRecord)
  }

  put<TriggerData>(
    'trigger',
    TRAFFIC_TRIGGERS.supportRequests,
    {
      name: 'Slack #support-requests',
      employeeId: EMP.support,
      source: 'mcp:slack',
      type: 'message.posted',
      filters: { 'payload.channel': 'C0TEST0002', 'payload.thread': null },
      contextId: SES.supportIntake,
      fork: true,
      enabled: true,
    },
    now - 40 * 24 * HOUR,
  )
  put<TriggerData>(
    'trigger',
    TRAFFIC_TRIGGERS.pipelines,
    {
      name: 'Failed pipeline on main',
      employeeId: EMP.infra,
      source: 'mcp:gitlab',
      type: 'pipeline.failed',
      filters: { 'payload.ref': 'main' },
      contextId: SES.infraIntake,
      enabled: true,
    },
    now - 35 * 24 * HOUR,
  )

  const contexts = new Map(
    [...(db.records.get('trigger')?.values() ?? [])].map((t) => [t.id, (t.data as TriggerData).contextId] as const),
  )
  const kinds: [number, Kind][] = KINDS.map((k) => [k.weight, k])
  let n = 0
  let deliveries = 0
  const start = now - DAYS * 24 * HOUR
  for (let hour = start; hour < now; hour += HOUR) {
    const expected = (PER_DAY / 11) * busyness(hour) * (0.6 + r() * 0.8)
    const count = Math.floor(expected) + (r() < expected % 1 ? 1 : 0)
    for (let i = 0; i < count; i++) {
      const t = Math.min(now - 1000, hour + Math.floor(r() * HOUR))
      const kind = weighted(r, kinds)
      const outcome = weighted(r, kind.outcomes)
      const id = mockId('evt', `T${++n}`)
      const subject = kind.subject(r, n)
      // The newest few aren't routed yet.
      const pending = now - t < 90_000
      const matched: RoutingRule[] = pending ? [] : outcome.rule ? [outcome.rule] : outcome.unmatched ? ['fallback'] : []
      put<EventData>(
        'event',
        id,
        {
          source: kind.source,
          type: kind.type,
          dedupeKey: `${kind.source}:traffic:${n}`,
          ...(subject ? { subject } : {}),
          payload: { text: kind.text(r) } as Json,
          receivedAt: iso(t),
          routed: !pending,
          ...(pending ? {} : { matched, deliveries: outcome.nowhere ? 0 : 1 }),
        },
        t,
        `${kind.source}:traffic:${n}`,
      )
      if (!pending && outcome.trigger) {
        put<DeliveryData>(
          'delivery',
          mockId('dlv', `T${++deliveries}`),
          {
            eventId: id,
            sessionId: contexts.get(outcome.trigger) ?? SES.billingIntake,
            rule: 'trigger',
            triggerId: outcome.trigger,
            expectedToAct: true,
            inbox: false,
          },
          t,
        )
      }
    }
  }

  // Sessions that work in a Slack thread (and sometimes a Linear issue or a merge request too), subscribed to them.
  const employees = [EMP.billing, EMP.infra, EMP.support]
  const topics = [
    'Invoice export times out',
    'Double charge',
    'Staging disk full',
    'Refund question',
    'CSV export',
    'Slow dashboard',
  ]
  let subs = 0
  for (let s = 1; s <= 70; s++) {
    const id = mockId('ses', `T${s}`)
    const created = now - Math.floor(r() * DAYS * 24 * HOUR)
    const ended = now - created > 7 * 24 * HOUR && r() < 0.7
    const employeeId = pick(r, employees)
    put<SessionData>(
      'session',
      id,
      {
        title: `${pick(r, topics)} (thread ${s})`,
        slug: `thread-${s}`,
        employeeId,
        status: ended ? 'done' : 'active',
        head: null,
        rootId: id,
        depth: 0,
        toolset: [],
        document: '',
      },
      created,
      `${employeeId}:thread-${s}`,
    )
    const many = r() < 0.15 ? 20 + Math.floor(r() * 30) : 1 + Math.floor(r() * 8)
    const ch = pick(r, SLACK_CHANNELS)
    for (let k = 0; k < many; k++) {
      const subject =
        k === 0 || r() < 0.85
          ? slackThread(r, ch)
          : r() < 0.5
            ? { system: 'linear', ref: `PAY-${200 + Math.floor(r() * 300)}` }
            : { system: 'gitlab', ref: `${pick(r, PROJECTS)}!${400 + Math.floor(r() * 120)}`, baseUrl: 'https://git.example.com' }
      put<SubscriptionData>(
        'subscription',
        mockId('sub', `T${++subs}`),
        { sessionId: id, subject, primary: k === 0, active: !ended && r() > 0.1 },
        created + k * 60_000,
      )
    }
  }
}
