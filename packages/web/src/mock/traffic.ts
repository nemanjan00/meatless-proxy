import type { ApiRecord, DeliveryData, EventData, Json, RoutingRule, SessionData, SubscriptionData, TriggerData } from '@mp/api'
import { CON, EMP, type MockDb, mockId, rng, SES } from './data.ts'

/**
 * A month of busy, made-up traffic for the Triggers and Events pages in `dev:mock`: several thousand events (mostly
 * Slack messages and reactions in threads, a few of them busy, some GitLab, Linear, chat, Telegram, Zendesk, schedule
 * and webhook ones) with who sent each and what routing did to it (stored on the event like the server stores it, and
 * a delivery record per session), two more triggers, and a few hundred subscriptions of Slack-thread sessions. Off in
 * tests (`createMockDataLayer({ traffic: true })` turns it on), so the small fixed data stays as tests expect it.
 */

const HOUR = 3_600_000
const DAYS = 30
/** Events on a busy weekday; nights and weekends are quieter. */
const PER_DAY = 240
/** Sessions that work in a Slack thread (`ses_T1`…), subscribed to threads. */
const THREAD_SESSIONS = 70

export const TRAFFIC_TRIGGERS = { supportRequests: mockId('trg', 9), pipelines: mockId('trg', 10) }

/** What routing did; `bot` and `own` say who sent it (an integration's bot user, an employee's own session). */
type Outcome = { rule?: RoutingRule; trigger?: string; nowhere?: boolean; unmatched?: boolean; bot?: boolean; own?: boolean }

type Subject = NonNullable<EventData['subject']>

interface Gen {
  r: () => number
  n: number
  /** A Slack thread people are talking in (see `threadPool`). */
  thread(): Subject
}

interface Kind {
  source: string
  type: string
  weight: number
  outcomes: [number, Outcome][]
  subject(g: Gen): Subject | undefined
  text(r: () => number, o: Outcome): string
  /** Who and where, beyond the text. */
  payload?(g: Gen, subject: Subject | undefined, o: Outcome): Record<string, Json>
}

const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!

function weighted<T>(r: () => number, xs: [number, T][]): T {
  const total = xs.reduce((n, [w]) => n + w, 0)
  let x = r() * total
  for (const [w, v] of xs) {
    x -= w
    if (x <= 0) return v
  }
  return xs.at(-1)![1]
}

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
const BOT_TEXT = [
  'Done: the export is fixed and deployed.',
  'Looking into it now.',
  'Here is what I found so far.',
  'Deployed to staging.',
]
const EMOJI = ['eyes', 'white_check_mark', 'thumbsup', 'tada', 'pray', 'heart']
const PROJECTS = ['acme/payments-api', 'acme/invoicing', 'acme/portal', 'acme/infra']

/** Made-up Slack people; most have a contact in the mock directory. */
const SLACK_USERS: { id: string; contact?: string }[] = [
  { id: 'U0TEST0001', contact: CON.ana },
  { id: 'U0TEST0002', contact: CON.bob },
  { id: 'U0TEST0003', contact: CON.chen },
  { id: 'U0TEST0004', contact: CON.dana },
  { id: 'U0TEST0005', contact: CON.eli },
  { id: 'U0TEST0006' },
]

const slackThread = (r: () => number, ch = pick(r, SLACK_CHANNELS)): Subject => ({
  system: 'slack',
  ref: `${ch.id}/17000${String(Math.floor(r() * 99999)).padStart(5, '0')}.000100`,
  channelName: ch.name,
})

/** How much a channel's recent threads get, newest first: the newest is the busy one. */
const RECENT = [24, 2, 1, 1, 1, 1]

/**
 * Threads people are talking in, per channel: a message starts a new thread now and then, else goes to one of the
 * channel's recent ones, most often the newest. Some threads get forty messages or more, most a handful.
 */
function threadPool(r: () => number): () => Subject {
  const live = new Map<string, Subject[]>()
  return () => {
    const ch = pick(r, SLACK_CHANNELS)
    const threads = live.get(ch.id) ?? []
    live.set(ch.id, threads)
    if (!threads.length || r() < 0.035) {
      threads.unshift(slackThread(r, ch))
      threads.length = Math.min(threads.length, RECENT.length)
      return threads[0]!
    }
    return weighted(
      r,
      threads.map((t, i) => [RECENT[i]!, t] as [number, Subject]),
    )
  }
}

const slackPayload = (g: Gen, subject: Subject | undefined, o: Outcome): Record<string, Json> => {
  const [channel, ts] = (subject?.ref ?? '').split('/')
  const where = { channel: channel ?? '', channel_name: subject?.channelName ?? '', thread_ts: ts ?? '' }
  if (o.bot) return { ...where, bot_id: 'B0TEST0001' }
  const u = pick(g.r, SLACK_USERS)
  return { ...where, user: u.id, ...(o.nowhere ? { plainConversation: true } : {}) }
}

const KINDS: Kind[] = [
  {
    source: 'mcp:slack',
    type: 'message.posted',
    weight: 50,
    outcomes: [
      [30, { rule: 'subscription' }],
      [8, { rule: 'trigger', trigger: TRAFFIC_TRIGGERS.supportRequests }],
      [4, { rule: 'employee_tag' }],
      [4, { unmatched: true }],
      // Employees' own replies (the bot user) and people talking among themselves.
      [14, { nowhere: true, bot: true }],
      [40, { nowhere: true }],
    ],
    subject: (g) => g.thread(),
    text: (r, o) => pick(r, o.bot ? BOT_TEXT : SLACK_TEXT),
    payload: slackPayload,
  },
  {
    source: 'mcp:slack',
    type: 'reaction.added',
    weight: 24,
    outcomes: [
      [65, { rule: 'subscription' }],
      [35, { nowhere: true }],
    ],
    subject: (g) => g.thread(),
    text: () => '',
    payload: (g, subject, o) => ({ ...slackPayload(g, subject, o), reaction: pick(g.r, EMOJI) }),
  },
  {
    source: 'mcp:gitlab',
    type: 'pipeline.failed',
    weight: 4,
    outcomes: [
      [70, { rule: 'trigger', trigger: TRAFFIC_TRIGGERS.pipelines }],
      [30, { rule: 'subscription' }],
    ],
    subject: (g) => ({
      system: 'gitlab',
      ref: `${pick(g.r, PROJECTS)}@pipeline/${9000 + g.n}`,
      baseUrl: 'https://git.example.com',
    }),
    text: () => 'Pipeline failed on main',
    payload: () => ({ ref: 'main', status: 'failed' }),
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
    subject: (g) => ({
      system: 'gitlab',
      ref: `${pick(g.r, PROJECTS)}!${400 + (g.n % 40)}`,
      baseUrl: 'https://git.example.com',
    }),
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
    subject: (g) => {
      const team = g.r() < 0.55 ? 'PAY' : 'INC'
      return {
        system: 'linear',
        ref: `${team}-${200 + (g.n % 300)}`,
        title: pick(g.r, ['Refund stuck', 'Disk alert', 'Export fails']),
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
    subject: (g) => ({ system: 'linear', ref: `PAY-${200 + (g.n % 60)}` }),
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
      [35, { nowhere: true, own: true }],
    ],
    subject: (g) => ({ system: 'mp', ref: pick(g.r, ['#billing', '#deploys', '#access-requests', '#general']) }),
    text: (r) => pick(r, SLACK_TEXT),
    payload: (g, _s, o) =>
      o.own
        ? { author: { kind: 'session', id: mockId('ses', `T${1 + Math.floor(g.r() * THREAD_SESSIONS)}`) } }
        : { author: { kind: 'contact', id: pick(g.r, [CON.ana, CON.bob, CON.chen]) } },
  },
  {
    source: 'mcp:telegram',
    type: 'message.direct',
    weight: 1,
    outcomes: [
      [70, { rule: 'employee_tag' }],
      [30, { unmatched: true }],
    ],
    subject: (g) => ({ system: 'telegram', ref: `chat-${100 + (g.n % 7)}` }),
    text: (r) => pick(r, ['hi, is the portal down?', 'can you resend my invoice?', 'thanks!']),
  },
  {
    source: 'schedule',
    type: 'schedule.fired',
    weight: 1,
    outcomes: [[100, { rule: 'session_tag' }]],
    subject: () => undefined,
    text: () => 'Daily standup summary is due',
  },
  {
    source: 'mcp:zendesk',
    type: 'ticket.created',
    weight: 2,
    outcomes: [[100, { rule: 'trigger', trigger: mockId('trg', 6) }]],
    subject: (g) => ({ system: 'zendesk', ref: `SUP-${100 + g.n}` }),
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
    subject: (g) => ({ system: 'ci', ref: `build-${g.n}` }),
    text: () => 'Build finished',
    payload: () => ({ status: 'passed', api_token: 'sk-test-not-a-real-token' }),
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

  const contexts = new Map([...(db.records.get('trigger')?.values() ?? [])].map((t) => [t.id, t.data as TriggerData] as const))
  // The session following a subject: the first time one is followed, a thread session takes it on.
  const following = new Map<string, string>()
  const follower = (subject: Subject | undefined) => {
    const k = subject ? `${subject.system}:${subject.ref}` : ''
    if (!following.has(k)) following.set(k, mockId('ses', `T${1 + Math.floor(r() * THREAD_SESSIONS)}`))
    return following.get(k)!
  }
  const TAGGED = [SES.billingIntake, SES.infraIntake, SES.supportIntake]
  const thread = threadPool(r)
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
      const g: Gen = { r, n, thread }
      const subject = kind.subject(g)
      const text = kind.text(r, outcome)
      const extra = kind.payload?.(g, subject, outcome) ?? {}
      const slackUser = SLACK_USERS.find((u) => u.id === extra.user)
      const author = extra.author as { kind?: string; id?: string } | undefined
      const actorId = slackUser?.contact ?? (author?.kind === 'contact' ? author.id : undefined)
      // The newest few aren't routed yet.
      const pending = now - t < 90_000
      const matched: RoutingRule[] = pending ? [] : outcome.rule ? [outcome.rule] : outcome.unmatched ? ['fallback'] : []
      const trigger = outcome.trigger ? contexts.get(outcome.trigger) : undefined
      const sessionId = outcome.trigger
        ? (trigger?.contextId ?? SES.billingIntake)
        : outcome.unmatched
          ? SES.billingRouter
          : outcome.rule === 'subscription'
            ? follower(subject)
            : pick(r, TAGGED)
      const reason = outcome.unmatched ? 'fallback' : (outcome.rule ?? '')
      const runId = outcome.trigger && r() < 0.6 ? mockId('run', `T${n}`) : undefined
      const delivered = !pending && !outcome.nowhere
      const outcomeType = runId ? 'started' : outcome.rule === 'subscription' ? pick(r, ['inbox', 'woke', 'started']) : 'started'
      put<EventData>(
        'event',
        id,
        {
          source: kind.source,
          type: kind.type,
          dedupeKey: `${kind.source}:traffic:${n}`,
          ...(subject ? { subject } : {}),
          ...(actorId ? { actorId } : {}),
          payload: { ...(text ? { text } : {}), ...extra } as Json,
          receivedAt: iso(t),
          routed: !pending,
          ...(pending ? {} : { matched, deliveries: delivered ? 1 : 0 }),
          ...(pending
            ? {}
            : {
                routing: {
                  at: iso(t + 1500),
                  deliveries: delivered
                    ? [
                        {
                          sessionId,
                          reason,
                          expectedToAct: true,
                          trusted: false,
                          fork: trigger?.fork === true,
                          ...(outcome.trigger ? { triggerId: outcome.trigger } : {}),
                          outcome: { type: outcomeType, sessionId, ...(runId ? { runId } : {}) },
                        },
                      ]
                    : [],
                  triggerIds: delivered && outcome.trigger ? [outcome.trigger] : [],
                  subscriptionIds: [],
                },
              }),
        },
        t,
        `${kind.source}:traffic:${n}`,
      )
      if (delivered) {
        put<DeliveryData>(
          'delivery',
          mockId('dlv', `T${++deliveries}`),
          {
            eventId: id,
            sessionId,
            rule: outcome.unmatched ? 'fallback' : outcome.rule!,
            reason,
            ...(outcome.trigger ? { triggerId: outcome.trigger } : {}),
            expectedToAct: true,
            ...(runId ? { runId } : {}),
            inbox: outcomeType === 'inbox' || outcomeType === 'woke',
            outcome: outcomeType,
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
  for (let s = 1; s <= THREAD_SESSIONS; s++) {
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
