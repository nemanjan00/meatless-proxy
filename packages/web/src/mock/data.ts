import type {
  ApiEntry,
  ApiKindSchema,
  ApiLink,
  ApiRecord,
  ApiRevision,
  ChannelData,
  ChecklistData,
  ContactData,
  ControlState,
  DeliveryData,
  EmployeeData,
  EventData,
  FileContent,
  InboxItem,
  Json,
  LimitData,
  MemoryData,
  MessageData,
  NowItem,
  ProcedureRecordData,
  ProjectData,
  RunData,
  RunState,
  SecretInfo,
  CapturedSecretInfo,
  SessionData,
  SkillData,
  SubscriptionData,
  TriggerData,
  UsageData,
} from '@mp/api'
import { seedProcedures } from './procedures-data.ts'
import { seedKnowledge } from './knowledge-data.ts'
import { seedListSessions } from './session-list.ts'
import { PAYOUT_CHART } from './payout-chart.ts'
import { catalogProjects } from './project-catalog.ts'

/**
 * Fake data for the mock API: a small company (people named Ana, Bob, …,
 * example.com addresses), three AI employees with "Billing Bot" as the demo,
 * a session tree with forks and a loop, runs in every state, events from
 * Linear, Slack, chat, GitHub and Zendesk, triggers, subscriptions, chat
 * threads with tags, two weeks of usage, files and secrets (names only).
 *
 * Everything is derived from `now`, so the data always looks recent.
 */
export interface MockDb {
  now: () => number
  kinds: ApiKindSchema[]
  records: Map<string, Map<string, ApiRecord>>
  links: ApiLink[]
  revisions: Map<string, ApiRevision[]>
  entries: Map<string, ApiEntry>
  usage: UsageData[]
  files: Map<string, Map<string, FileContent>>
  secrets: SecretInfo[]
  /** Keys pasted into messages, saved as pending secrets (never values). */
  capturedSecrets: CapturedSecretInfo[]
  control: ControlState
  inbox: InboxItem[]
  /** What each live run is doing, for the Now page. */
  steps: Map<string, NowItem['step']>
  waits: Map<string, NonNullable<NowItem['waitingOn']>>
  recentTools: Map<string, NowItem['recentTools']>
  streaming: Map<string, { content: string; reasoning: string }>
  seq: number
}

// ─── ids and helpers ────────────────────────────────────────────────────────

const PAD = '0000000000000000000000'
/** A fake id in the harness format: prefix + 26 base32 characters. */
export function mockId(prefix: string, n: number | string): string {
  const s = String(n)
    .toUpperCase()
    .replace(/[^0-9A-HJKMNP-TV-Z]/g, '0')
  return `${prefix}_01JB${(PAD + s).slice(-22)}`
}

/** Deterministic PRNG (mulberry32). */
export function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function hashOf(content: unknown): string {
  const s = JSON.stringify(content)
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return (h >>> 0).toString(16).padStart(8, '0').repeat(8)
}

export const EMP = { billing: mockId('emp', 1), infra: mockId('emp', 2), support: mockId('emp', 3) }
/** Memories dreaming touched (mock/housekeeping.ts): one it archived as superseded, one over-broad rule it proposed to archive. */
export const MOCK_MEM = { superseded: mockId('mem', 'D1'), overbroad: mockId('mem', 'D2') }
export const CON = {
  ana: mockId('con', 1),
  bob: mockId('con', 2),
  chen: mockId('con', 3),
  dana: mockId('con', 4),
  eli: mockId('con', 5),
  billingBot: mockId('con', 11),
  infraBot: mockId('con', 12),
  supportBot: mockId('con', 13),
}
export const PRO = {
  payments: mockId('pro', 1),
  invoicing: mockId('pro', 2),
  platform: mockId('pro', 3),
  portal: mockId('pro', 4),
}
export const PRC = { refund: mockId('prc', 1), deploy: mockId('prc', 2), access: mockId('prc', 3) }
export const SES = {
  billingIntake: mockId('ses', 1),
  pay123: mockId('ses', 2),
  inv1001: mockId('ses', 3),
  inv1002: mockId('ses', 4),
  inv1003: mockId('ses', 5),
  pay123Reply: mockId('ses', 6),
  pay131: mockId('ses', 7),
  pay140: mockId('ses', 8),
  pay140Repro: mockId('ses', 9),
  /** A Slack DM and a #billing thread: the session page shows them as chat. */
  slackRefunds: mockId('ses', 13),
  /** Harness chat: a #billing thread, a DM and a message forwarded by the router, shown as chat. */
  chatRun: mockId('ses', 14),
  /** Many tool calls, an error, code, a chart and a follow-up an hour later: the history folds the work into steps. */
  payoutReport: mockId('ses', 15),
  refundCtx: mockId('ses', 10),
  refund123: mockId('ses', 11),
  billingRouter: mockId('ses', 12),
  infraIntake: mockId('ses', 20),
  inc42: mockId('ses', 21),
  deployCtx: mockId('ses', 22),
  deploy214: mockId('ses', 23),
  accessCtx: mockId('ses', 24),
  supportIntake: mockId('ses', 30),
  sup88: mockId('ses', 31),
  sup91: mockId('ses', 32),
}
export const RUN = {
  r1: mockId('run', 1),
  r2a: mockId('run', 2),
  r2e: mockId('run', 3),
  r2: mockId('run', 4),
  r3: mockId('run', 5),
  r4: mockId('run', 6),
  r5: mockId('run', 7),
  r6: mockId('run', 8),
  r7: mockId('run', 9),
  r8: mockId('run', 10),
  r9: mockId('run', 11),
  r11: mockId('run', 12),
  r12: mockId('run', 13),
  r20: mockId('run', 20),
  r21: mockId('run', 21),
  r22: mockId('run', 22),
  r23: mockId('run', 23),
  r30: mockId('run', 30),
  r31: mockId('run', 31),
  r32: mockId('run', 32),
  r1b: mockId('run', 40),
  r1c: mockId('run', 41),
}
export const CHN = {
  billing: mockId('chn', 1),
  deploys: mockId('chn', 2),
  access: mockId('chn', 3),
  inc42: mockId('chn', 4),
  dmAna: mockId('chn', 5),
}

// ─── schemas ────────────────────────────────────────────────────────────────

const KINDS: ApiKindSchema[] = [
  {
    kind: 'employee',
    prefix: 'emp',
    description: 'An AI employee: a workspace with its own identity, scope and tools.',
    titleField: 'name',
    core: [
      { name: 'name', type: 'string', required: true },
      { name: 'contactId', type: 'ref', ref: 'contact', description: 'Its own contact record' },
      { name: 'scope', type: 'json', description: 'The slice of the company it covers: { projects, teams, procedures }' },
      { name: 'personality', type: 'text', description: 'Quirks in plain words. Shapes tone only.' },
      { name: 'instructions', type: 'text', description: 'Standing instructions for every session.' },
      { name: 'watch', type: 'json', description: 'Channels it reads without being asked: [{ source, channel, when }].' },
      { name: 'model', type: 'string' },
      { name: 'tools', type: 'json', description: 'Allow and deny lists; the deny list wins' },
    ],
  },
  {
    kind: 'contact',
    prefix: 'con',
    description: 'A person or AI employee in the company directory.',
    titleField: 'name',
    core: [
      { name: 'name', type: 'string', required: true, description: 'Display name' },
      { name: 'handles', type: 'json', description: 'Identity in each connected system' },
      { name: 'role', type: 'string', description: 'Job title' },
      { name: 'team', type: 'string' },
      { name: 'manager', type: 'ref', ref: 'contact' },
      { name: 'permissions', type: 'text', description: 'What this person may ask for, in plain words' },
    ],
    extensions: [
      { name: 'email', type: 'string' },
      { name: 'timezone', type: 'enum', values: ['Europe/Berlin', 'Europe/London', 'America/New_York', 'Asia/Tokyo'] },
      { name: 'expertise', type: 'list', of: { type: 'string' }, description: 'Topics to ask them about' },
      { name: 'workingHours', type: 'string', description: 'e.g. 9–17' },
      { name: 'ai', type: 'boolean', description: 'An AI employee' },
    ],
  },
  {
    kind: 'project',
    prefix: 'pro',
    description: 'A company project: structured data plus documentation.',
    titleField: 'name',
    core: [
      { name: 'name', type: 'string', required: true },
      { name: 'aliases', type: 'list', of: { type: 'string' } },
      { name: 'description', type: 'text', required: true },
      { name: 'status', type: 'enum', values: ['active', 'maintenance', 'sunset'], required: true },
      { name: 'owner', type: 'ref', ref: 'contact' },
      { name: 'repositories', type: 'json' },
      { name: 'document', type: 'text' },
    ],
    extensions: [
      { name: 'tier', type: 'enum', values: ['tier-1', 'tier-2', 'tier-3'], description: 'Support tier' },
      { name: 'oncallRotation', type: 'string' },
      { name: 'launched', type: 'timestamp' },
    ],
  },
  {
    kind: 'procedure',
    prefix: 'prc',
    description: 'How something is done here: when it applies, who approves, and its steps.',
    titleField: 'name',
    core: [
      { name: 'name', type: 'string', required: true },
      { name: 'applies', type: 'string', required: true, description: 'When it applies, in plain words.' },
      { name: 'body', type: 'text', description: 'Steps and details, markdown.' },
      { name: 'ownerId', type: 'ref', ref: 'contact', description: "Who to ask when it's unclear or out of date." },
      {
        name: 'approvals',
        type: 'list',
        description: 'Who has to say yes: a contact or a role.',
        of: {
          type: 'object',
          fields: [
            { name: 'contactId', type: 'ref', ref: 'contact' },
            { name: 'role', type: 'string' },
            { name: 'step', type: 'string' },
          ],
        },
      },
      { name: 'contextSessionId', type: 'ref', ref: 'session', description: 'The procedure context.' },
      { name: 'projectIds', type: 'list', of: { type: 'ref', ref: 'project' }, description: 'Projects it applies to.' },
      { name: 'archived', type: 'boolean' },
    ],
    extensions: [{ name: 'reviewEveryDays', type: 'number' }],
  },
  {
    kind: 'skill',
    prefix: 'skl',
    description: 'A packaged playbook, loaded when a task calls for it.',
    titleField: 'name',
    core: [
      { name: 'name', type: 'string', required: true },
      { name: 'description', type: 'text', required: true },
      { name: 'scope', type: 'string', required: true, description: '`company` or a project id' },
      { name: 'body', type: 'text', required: true },
    ],
  },
  {
    kind: 'memory',
    prefix: 'mem',
    description: 'Something the employee learned, was told or decided.',
    titleField: 'summary',
    core: [
      { name: 'summary', type: 'string', required: true },
      { name: 'kind', type: 'enum', values: ['fact', 'preference', 'feedback', 'decision'], required: true },
      { name: 'content', type: 'text' },
      { name: 'verified', type: 'timestamp' },
      { name: 'scope', type: 'string' },
    ],
    extensions: [{ name: 'confidence', type: 'enum', values: ['low', 'medium', 'high'] }],
  },
  {
    kind: 'session',
    prefix: 'ses',
    titleField: 'title',
    core: [
      { name: 'title', type: 'string', required: true },
      { name: 'slug', type: 'string', required: true },
      { name: 'status', type: 'enum', values: ['active', 'waiting', 'done', 'abandoned'], required: true },
      { name: 'employeeId', type: 'ref', ref: 'employee' },
      { name: 'model', type: 'string' },
      { name: 'document', type: 'text' },
    ],
    extensions: [{ name: 'priority', type: 'enum', values: ['low', 'normal', 'high', 'urgent'] }],
  },
  {
    kind: 'limit',
    prefix: 'lim',
    core: [
      { name: 'target', type: 'json', required: true },
      { name: 'maxTokens', type: 'number' },
      { name: 'maxCostUsd', type: 'number' },
      { name: 'period', type: 'enum', values: ['run', 'session', 'tree', 'day', 'month'] },
      { name: 'maxDepth', type: 'number' },
      { name: 'maxFanOut', type: 'number' },
      { name: 'maxConcurrentSessions', type: 'number' },
      { name: 'maxSteps', type: 'number' },
      { name: 'maxWallMs', type: 'number' },
      { name: 'maxAiStreak', type: 'number' },
      { name: 'enabled', type: 'boolean' },
    ],
  },
]

// ─── builder ────────────────────────────────────────────────────────────────

export function createMockDb(opts: { now?: number } = {}): MockDb {
  const fixedNow = opts.now
  const base = fixedNow ?? Date.now()
  const now = () => fixedNow ?? Date.now()
  const at = (minutesAgo: number) => new Date(base - minutesAgo * 60_000).toISOString()
  const db: MockDb = {
    now,
    kinds: KINDS,
    records: new Map(),
    links: [],
    revisions: new Map(),
    entries: new Map(),
    usage: [],
    files: new Map(),
    secrets: [],
    capturedSecrets: [],
    control: { paused: false },
    inbox: [],
    steps: new Map(),
    waits: new Map(),
    recentTools: new Map(),
    streaming: new Map(),
    seq: 1000,
  }

  const put = <T extends Record<string, unknown>>(
    kind: string,
    id: string,
    data: T,
    o: { key?: string; created?: number; updated?: number } = {},
  ) => {
    const createdAt = at(o.created ?? 60 * 24 * 20)
    const updatedAt = at(o.updated ?? o.created ?? 60 * 24 * 20)
    const rec: ApiRecord<T> = { kind, id, version: 1, key: o.key ?? null, data, createdAt, updatedAt }
    if (!db.records.has(kind)) db.records.set(kind, new Map())
    db.records.get(kind)!.set(id, rec as ApiRecord)
    db.revisions.set(id, [
      {
        kind,
        id,
        version: 1,
        op: 'create',
        data: data as Record<string, unknown>,
        actor: { type: 'system', id: 'seed' },
        at: createdAt,
      },
    ])
    return rec
  }
  const link = (from: [string, string], to: [string, string], role: string, data: Record<string, unknown> = {}) => {
    db.links.push({
      id: mockId('lnk', db.links.length + 1),
      from: { kind: from[0], id: from[1] },
      to: { kind: to[0], id: to[1] },
      role,
      data,
      createdAt: at(60 * 24 * 10),
    })
  }
  let entrySeq = 0
  const entry = (
    parent: string | null,
    kind: string,
    content: Json,
    minutesAgo: number,
    meta: Record<string, Json> = {},
  ): string => {
    const id = mockId('ent', ++entrySeq)
    db.entries.set(id, { id, parent, kind, content, hash: hashOf(content), meta, createdAt: at(minutesAgo) })
    return id
  }
  /** Appends a chain of entries; returns the ids. */
  const chain = (
    parent: string | null,
    minutesAgo: number,
    items: [string, Json, Record<string, Json>?][],
    stepMin = 1,
  ): string[] => {
    const ids: string[] = []
    let p = parent
    items.forEach(([kind, content, meta], i) => {
      p = entry(p, kind, content, minutesAgo - i * stepMin, meta ?? {})
      ids.push(p)
    })
    return ids
  }
  const tool = (id: string, name: string, args: Record<string, Json>) => ({ id, name, arguments: JSON.stringify(args) })

  // ── directory ──
  put<ContactData>('contact', CON.ana, {
    name: 'Ana Novak',
    role: 'Payments lead',
    team: 'Payments',
    manager: CON.dana,
    permissions: 'Can approve refunds of any size and changes to the payments project.',
    handles: [
      { system: 'slack', id: 'U0ANA' },
      { system: 'linear', id: 'ana' },
    ],
    email: 'ana@example.com',
    timezone: 'Europe/Berlin',
    expertise: ['refunds', 'Stripe', 'invoicing'],
    workingHours: '9–17',
  })
  put<ContactData>('contact', CON.bob, {
    name: 'Bob Smith',
    role: 'Site reliability engineer',
    team: 'Platform',
    manager: CON.dana,
    permissions: 'Can request deploys to staging and access to infrastructure dashboards.',
    handles: [{ system: 'slack', id: 'U0BOB' }],
    email: 'bob@example.com',
    timezone: 'Europe/London',
    expertise: ['Kubernetes', 'Postgres', 'on-call'],
  })
  put<ContactData>('contact', CON.chen, {
    name: 'Chen Li',
    role: 'Support engineer',
    team: 'Support',
    manager: CON.dana,
    email: 'chen@example.com',
    timezone: 'Asia/Tokyo',
    expertise: ['customer accounts', 'SSO'],
  })
  put<ContactData>('contact', CON.dana, {
    name: 'Dana Park',
    role: 'CTO',
    team: 'Leadership',
    permissions: 'Can approve anything, including production deploys and new employees.',
    email: 'dana@example.com',
    timezone: 'America/New_York',
  })
  put<ContactData>('contact', CON.eli, {
    name: 'Eli Brown',
    role: 'Finance analyst',
    team: 'Finance',
    email: 'eli@example.com',
    timezone: 'Europe/London',
  })
  put<ContactData>('contact', CON.billingBot, {
    name: 'Billing Bot',
    role: 'AI employee',
    team: 'Payments',
    ai: true,
    email: 'billing-bot@example.com',
  })
  put<ContactData>('contact', CON.infraBot, {
    name: 'Infra Bot',
    role: 'AI employee',
    team: 'Platform',
    ai: true,
    email: 'infra-bot@example.com',
  })
  put<ContactData>('contact', CON.supportBot, {
    name: 'Support Bot',
    role: 'AI employee',
    team: 'Support',
    ai: true,
    email: 'support-bot@example.com',
  })

  put<EmployeeData>(
    'employee',
    EMP.billing,
    {
      name: 'Billing Bot',
      contactId: CON.billingBot,
      personality: 'Dry humour, tidy commit messages, signs off with "— BB" in long messages. Never jokes during incidents.',
      model: 'kimi-k2-7-code',
      tools: {
        allow: ['sessions.*', 'chat.*', 'docs.*', 'memory.*', 'mcp.linear.*', 'mcp.stripe.list_*', 'billing.*'],
        deny: ['mcp.stripe.refund', 'containers.exec'],
      },
      routerSessionId: SES.billingRouter,
    },
    { key: 'billing-bot' },
  )
  put<EmployeeData>(
    'employee',
    EMP.infra,
    {
      name: 'Infra Bot',
      contactId: CON.infraBot,
      personality: 'Terse. Uses checklists for everything.',
      model: 'k3',
      envSecrets: ['NPM_TOKEN', 'STAGING_DB_URL'],
      tools: { allow: ['sessions.*', 'chat.*', 'containers.*', 'git.*', 'mcp.linear.*'], deny: ['git.push_protected'] },
    },
    { key: 'infra-bot' },
  )
  put<EmployeeData>(
    'employee',
    EMP.support,
    {
      name: 'Support Bot',
      contactId: CON.supportBot,
      personality: 'Warm and patient.',
      model: 'kimi-for-coding-highspeed',
      tools: { allow: ['sessions.*', 'chat.*', 'mcp.zendesk.*', 'docs.read'], deny: [] },
    },
    { key: 'support-bot' },
  )

  put<ProjectData>(
    'project',
    PRO.payments,
    {
      name: 'Payments API',
      aliases: ['payments', 'pay-api'],
      description: 'Charges, refunds and payment webhooks for every product.',
      status: 'active',
      owner: CON.ana,
      repositories: [{ url: 'https://git.example.com/acme/payments-api', defaultBranch: 'main' }],
      links: [
        { system: 'linear', ref: 'PAY' },
        { system: 'chat', ref: '#billing' },
      ],
      tier: 'tier-1',
      oncallRotation: 'payments-primary',
      document: `# Payments API

Owned by [[contact:${CON.ana}|Ana Novak]]. Billing questions are routed to Billing Bot first.

## Refunds

- Refunds up to **$250** can be issued after checking the charge history.
- Anything above needs approval from the owner, see [[procedure:${PRC.refund}|Refund approval]].

## Retry policy

Webhooks are retried with exponential backoff for 24 hours. See [[session:${SES.pay140}|PAY-140]] for the ongoing investigation.

## Runbooks

| Situation | First step |
|-----------|------------|
| Double charge | List charges for the invoice, compare idempotency keys |
| Webhook delay | Check the provider status page, then the queue depth |
`,
    },
    { created: 60 * 24 * 90, updated: 60 * 5 },
  )
  put<ProjectData>('project', PRO.invoicing, {
    name: 'Invoicing',
    description: 'Invoice generation, PDFs and the monthly billing run.',
    status: 'active',
    owner: CON.eli,
    tier: 'tier-2',
    document: `# Invoicing\n\nMonthly run on the 1st at 02:00 UTC. Rounding follows the currency's minor unit ([[session:${SES.pay131}|PAY-131]]).\n`,
  })
  put<ProjectData>('project', PRO.platform, {
    name: 'Infra Platform',
    aliases: ['platform', 'staging'],
    description: 'Kubernetes clusters, staging environments and deploy tooling.',
    status: 'active',
    owner: CON.bob,
    tier: 'tier-1',
    document: '# Infra Platform\n\nStaging lives in `staging-eu-1`. Deploys go through the production deploy procedure.\n',
  })
  put<ProjectData>('project', PRO.portal, {
    name: 'Support Portal',
    description: 'The customer-facing help centre and login flows.',
    status: 'maintenance',
    owner: CON.chen,
    tier: 'tier-3',
    document: '# Support Portal\n\nIn maintenance mode: bug fixes only.\n',
  })
  // Many more, in nested repository groups, for the Projects tree and its search.
  for (const p of catalogProjects((n) => mockId('pro', n)))
    put<ProjectData>('project', p.id, p.data, { created: p.updated + 60 * 24 * 30, updated: p.updated })

  // Procedures (their triggers, instances and context states: ./procedures-data.ts).
  put<ProcedureRecordData>('procedure', PRC.refund, {
    name: 'Refund approval',
    applies: 'A customer refund above $250, or any refund on a disputed charge.',
    ownerId: CON.ana,
    approvals: [{ contactId: CON.ana, step: 'before issuing the refund' }],
    contextSessionId: SES.refundCtx,
    projectIds: [PRO.payments],
    reviewEveryDays: 90,
    body: '## When to use\n\nA customer refund above $250, or any refund on a disputed charge.\n\n## Steps\n\n1. Confirm the charge and the amount against the billing system.\n2. Ask the owner for approval in the thread, with the evidence.\n3. Issue the refund only after an explicit "approved".\n4. Reply to the customer and link the ticket.\n\n## Done when\n\nThe refund is issued, the customer has the reply, and the ticket links to both.\n\n## Escalate if\n\nThe charge is disputed with the card network, or the amount is above $5,000.\n',
  })
  put<ProcedureRecordData>('procedure', PRC.deploy, {
    name: 'Production deploy',
    applies: 'Any change that has to reach production.',
    ownerId: CON.bob,
    approvals: [
      { contactId: CON.bob, step: 'before the deploy starts' },
      { contactId: CON.dana, step: 'for database migrations' },
    ],
    contextSessionId: SES.deployCtx,
    projectIds: [PRO.platform, PRO.payments],
    body: "## When to use\n\nAny change that has to reach production.\n\n## Steps\n\n1. Check that CI is green on the merge request.\n2. Get the service owner's approval in #deploys.\n3. Deploy inside the window: weekdays 10:00–16:00 UTC.\n4. Watch the error rate for 15 minutes and post the result.\n\n## Done when\n\nThe new version serves traffic and the error rate is flat.\n\n## Escalate if\n\nThe error rate rises above 1%: roll back first, then tell @bob.\n\nEmployees open merge requests; people or CI merge them.\n",
  })
  put<ProcedureRecordData>('procedure', PRC.access, {
    name: 'Access request',
    applies: 'Someone asks for access to a system, dashboard or repository.',
    ownerId: CON.dana,
    approvals: [{ contactId: CON.dana, step: 'before access is granted' }],
    contextSessionId: SES.accessCtx,
    body: '## When to use\n\nSomeone asks for access to a system, dashboard or repository.\n\n## Steps\n\n1. Check the requester against their contact and team.\n2. Find the owner of the system in the directory.\n3. Ask the owner in the thread, with who asked and why.\n4. Grant the smallest access that does the job, and say when it expires.\n\n## Done when\n\nThe requester confirms they can get in.\n\n## Escalate if\n\nThe request is for production data or admin rights: ask @dana.\n',
  })

  put<SkillData>('skill', mockId('skl', 1), {
    name: 'triage-customer-bug',
    description: 'Reproduce, scope and route a bug reported by a customer.',
    scope: 'company',
    body: '# Triage a customer bug\n\n1. Find the account and the exact error.\n2. Reproduce on staging.\n3. Link the ticket to the project and the owner.\n',
  })
  put<SkillData>('skill', mockId('skl', 2), {
    name: 'write-migration',
    description: 'Write a forward-only SQL migration with a rollback plan.',
    scope: PRO.payments,
    body: '# Write a migration\n\n- Forward-only, numbered.\n- Test against a copy of production data.\n',
  })
  put<SkillData>('skill', mockId('skl', 3), {
    name: 'cut-release',
    description: 'Cut a release branch, write notes and open the deploy PR.',
    scope: 'company',
    body: '# Cut a release\n\n1. Tag from `main`.\n2. Write release notes from merged PRs.\n3. Open the deploy PR and start the production deploy procedure.\n',
  })

  const memories: [string, string, string, string[]][] = [
    [
      'Ana approves refunds above $250; below that no approval is needed.',
      'fact',
      'Confirmed by Ana in #billing.',
      [CON.ana, PRO.payments],
    ],
    ['Bob prefers incident updates every 30 minutes, not per finding.', 'preference', '', [CON.bob]],
    [
      'Stripe idempotency keys are the invoice id plus attempt number.',
      'fact',
      'Seen in the payments-api code (`charges/create.ts`).',
      [PRO.payments],
    ],
    ['Do not post refund amounts in public channels.', 'feedback', 'Ana asked to keep amounts in threads or DMs.', [CON.ana]],
    ['Invoice rounding uses the currency minor unit, not two decimals.', 'decision', 'Decided in PAY-131.', [PRO.invoicing]],
  ]
  memories.forEach(([summary, kind, content, refs], i) => {
    const id = mockId('mem', i + 1)
    put<MemoryData>(
      'memory',
      id,
      { summary, kind, content, verified: at(60 * 24 * (i + 1)), scope: 'company', confidence: i % 2 ? 'medium' : 'high' },
      { created: 60 * 24 * (10 - i) },
    )
    for (const r of refs) link(['memory', id], [r.startsWith('con') ? 'contact' : 'project', r], 'about')
  })

  // links between contacts and projects
  link(['contact', CON.ana], ['project', PRO.payments], 'owner')
  link(['contact', CON.bob], ['project', PRO.payments], 'reviewer')
  link(['contact', CON.billingBot], ['project', PRO.payments], 'member')
  link(['contact', CON.eli], ['project', PRO.invoicing], 'owner')
  link(['contact', CON.billingBot], ['project', PRO.invoicing], 'member')
  link(['contact', CON.bob], ['project', PRO.platform], 'owner')
  link(['contact', CON.dana], ['project', PRO.platform], 'lead')
  link(['contact', CON.infraBot], ['project', PRO.platform], 'member')
  link(['contact', CON.chen], ['project', PRO.portal], 'owner')
  link(['procedure', PRC.refund], ['project', PRO.payments], 'applies_to')
  link(['procedure', PRC.deploy], ['project', PRO.platform], 'applies_to')
  link(['procedure', PRC.deploy], ['project', PRO.payments], 'applies_to')
  link(['project', PRO.invoicing], ['project', PRO.payments], 'depends_on')

  // ── sessions and entries ──
  const sys = (text: string): [string, Json] => ['system', { text }]
  const user = (text: string): [string, Json] => ['user', { text }]
  const say = (
    text: string | null,
    calls?: ReturnType<typeof tool>[],
    reasoning?: string,
    usage?: Json,
  ): [string, Json, Record<string, Json>] => [
    'assistant',
    { text, ...(reasoning ? { reasoning } : {}), ...(calls ? { toolCalls: calls } : {}) } as Json,
    usage ? { usage } : {},
  ]
  const result = (callId: string, name: string, output: Json, isError = false): [string, Json] => [
    'tool_result',
    { toolCallId: callId, name, output, ...(isError ? { isError } : {}) },
  ]
  const ev = (
    eventId: string,
    source: string,
    type: string,
    text: string,
    trusted = true,
    expectedToAct = true,
  ): [string, Json] => ['event', { eventId, source, type, text, trusted, expectedToAct }]
  const u = (input: number, output: number, cached: number) => ({ input, output, cached })

  const EVT = (n: number) => mockId('evt', n)

  // Billing intake context (root)
  const [bi1, bi2, bi3] = chain(null, 60 * 24 * 14, [
    sys(
      'You are Billing Bot, an AI employee at Example Corp. You handle payments and invoicing work. Follow the interaction rules.',
    ),
    sys('Loaded: Payments API overview, Invoicing overview, Refund approval procedure (summaries). Memories: 5.'),
    [
      'summary',
      {
        text: 'Learned during intake: refunds above $250 need Ana. PAY tickets with the refund label go to the refund procedure.',
        rewoundTo: '',
        replacesTip: '',
      },
    ],
  ]) as [string, string, string]
  // The first run in the intake context: handling PAY-123 (ephemeral)
  const r1Entries = chain(bi3, 95, [
    ev(
      EVT(1),
      'mcp:linear',
      'task.assigned',
      'Linear PAY-123 "Customer charged twice for INV-1002" assigned to Billing Bot by Ana Novak.',
    ),
    say(null, [tool('c1', 'mcp.linear.get_issue', { id: 'PAY-123' })], 'New task. Read it first.', u(18_200, 140, 16_900)),
    result('c1', 'mcp.linear.get_issue', {
      id: 'PAY-123',
      title: 'Customer charged twice for INV-1002',
      labels: ['refund', 'customer'],
      reporter: 'Ana Novak',
    }),
    say(
      null,
      [tool('c2', 'sessions.fork', { title: 'PAY-123: refund a double charge', slug: 'pay-123-refund' })],
      'A refund task: fork a session for it and subscribe it to the ticket.',
      u(18_900, 210, 18_200),
    ),
    result('c2', 'sessions.fork', { sessionId: SES.pay123, slug: 'pay-123-refund' }),
    say(
      'Forked @billing-bot#pay-123-refund for PAY-123 and subscribed it to the ticket and its thread.',
      undefined,
      undefined,
      u(19_300, 60, 18_900),
    ),
  ])
  const r1bEntries = chain(bi3, 60 * 26, [
    ev(EVT(2), 'mcp:linear', 'task.assigned', 'Linear PAY-131 "Invoice totals off by one cent" assigned to Billing Bot.'),
    say(
      null,
      [tool('c1', 'sessions.fork', { title: 'PAY-131: currency rounding in invoices' })],
      undefined,
      u(18_000, 120, 16_800),
    ),
    result('c1', 'sessions.fork', { sessionId: SES.pay131 }),
  ])
  const r1cEntries = chain(bi3, 60 * 8, [
    ev(EVT(3), 'mcp:linear', 'task.assigned', 'Linear PAY-140 "Webhook retries give up too early" assigned to Billing Bot.'),
    say(null, [tool('c1', 'sessions.fork', { title: 'PAY-140: webhook retries' })], undefined, u(18_100, 130, 16_900)),
    result('c1', 'sessions.fork', { sessionId: SES.pay140 }),
  ])

  // PAY-123 session: committed path with a rewound branch and an offloaded entry
  const [p10, p11, p12] = chain(bi3, 90, [
    ev(
      EVT(1),
      'mcp:linear',
      'task.assigned',
      'PAY-123: Customer charged twice for INV-1002. Reported by Ana Novak. Labels: refund, customer.',
    ),
    say(
      null,
      [tool('c1', 'mcp.linear.get_issue', { id: 'PAY-123' })],
      'Start with the ticket and the account.',
      u(19_800, 180, 18_900),
    ),
    result('c1', 'mcp.linear.get_issue', {
      id: 'PAY-123',
      title: 'Customer charged twice for INV-1002',
      account: 'acct_example_4412',
      description: 'Customer reports two charges of $412.00 on Sep 27.',
    }),
  ]) as [string, string, string]
  // rewound branch: tried the dashboard, not permitted
  const rewound = chain(p12, 86, [
    say(
      null,
      [tool('c2', 'browser.open', { url: 'https://dashboard.example.com/payments/acct_example_4412' })],
      'Maybe the provider dashboard shows both charges.',
      u(20_400, 150, 19_800),
    ),
    result('c2', 'browser.open', 'Denied: browser.open is not on the allow list for Billing Bot.', true),
    say(
      null,
      [tool('c3', 'mcp.stripe.refund', { charge: 'ch_example_2' })],
      'Try the refund tool directly.',
      u(20_900, 110, 20_400),
    ),
    result('c3', 'mcp.stripe.refund', 'Denied: mcp.stripe.refund is on the deny list.', true),
  ])
  const p13s = entry(
    p12,
    'summary',
    {
      text: 'Tried the provider dashboard (browser.open not allowed) and a direct refund (mcp.stripe.refund denied). Use billing.list_charges to read charges, and the refund procedure to issue the refund.',
      rewoundTo: p12,
      replacesTip: rewound.at(-1)!,
    },
    82,
  )
  const [p14] = chain(p13s, 81, [
    say(
      null,
      [tool('c4', 'billing.list_charges', { account: 'acct_example_4412', invoice: 'INV-1002' })],
      undefined,
      u(20_100, 90, 19_800),
    ),
  ])
  const chargesOutput = {
    charges: [
      { id: 'ch_example_1', amount: 41200, currency: 'usd', created: '2026-09-27T09:12:03Z', idempotencyKey: 'INV-1002-1' },
      { id: 'ch_example_2', amount: 41200, currency: 'usd', created: '2026-09-27T09:12:05Z', idempotencyKey: 'INV-1002-2' },
    ],
    related: ['INV-1001', 'INV-1002', 'INV-1003'],
    note: 'Full export: 214 rows (truncated)',
  }
  // offloaded original + its continuation (kept as a branch)
  const offOrig = entry(p14!, 'tool_result', { toolCallId: 'c4', name: 'billing.list_charges', output: chargesOutput }, 80)
  const loopCall = say(
    'Two charges of $412.00, two seconds apart, with different idempotency keys: a retry that created a new key. Checking the three invoices on the account in parallel.',
    [tool('c5', 'sessions.loop', { items: ['INV-1001', 'INV-1002', 'INV-1003'], titlePrefix: 'Check invoice' })],
    undefined,
    u(22_600, 260, 20_100),
  )
  const offCont = entry(offOrig, loopCall[0], loopCall[1], 79, loopCall[2])
  const pointer = entry(
    p14!,
    'pointer',
    {
      text: 'Charge export for INV-1002 (214 rows): two charges of $412.00, keys INV-1002-1 and INV-1002-2. See "Double charge" in the Payments API runbooks.',
      original: offOrig,
      doc: { id: PRO.payments, chapter: 'Runbooks' },
    },
    40,
  )
  const [p15b, p16] = chain(pointer, 39, [
    loopCall,
    result('c5', 'sessions.loop', { sessions: [SES.inv1001, SES.inv1002, SES.inv1003] }),
  ]) as [string, string]
  void offCont
  // ephemeral status-check run (not committed)
  const r2eEntries = chain(p16, 30, [
    ev(EVT(14), 'mcp:linear', 'comment.added', 'Ana Novak commented on PAY-123: "Customer confirmed they only ordered once."'),
    say(
      'Noted. The invoice checks are still running; I will reply on the ticket when they finish.',
      undefined,
      undefined,
      u(23_100, 70, 22_600),
    ),
  ])
  // the running continuing run
  const r2Entries = chain(p16, 12, [
    ev(EVT(6), 'run', 'run.completed', 'Check invoice INV-1001 finished: no duplicate charge.', true, false),
    say(
      null,
      [tool('c6', 'sessions.wait', { sessions: [SES.inv1002, SES.inv1003], mode: 'all', timeout: '30m' })],
      'Wait for the other two checks.',
      u(23_400, 120, 23_100),
    ),
    result('c6', 'sessions.wait', {
      results: [
        { session: SES.inv1002, state: 'running' },
        { session: SES.inv1003, state: 'failed', error: 'billing.get_invoice timed out' },
      ],
    }),
    say(
      null,
      [tool('c7', 'checklist.check', { item: 'itm_2', evidence: [offOrig] })],
      'INV-1003 failed on a timeout, not a finding. INV-1002 is the duplicate. Mark the first item with the charge export as evidence.',
      u(24_000, 180, 23_400),
    ),
    result('c7', 'checklist.check', { ok: true }),
  ])

  // loop children
  const loopChild = (item: string, minutesAgo: number, tail: [string, Json, Record<string, Json>?][]) =>
    chain(p15b, minutesAgo, [user(`Check invoice ${item} on account acct_example_4412 for duplicate charges.`), ...tail])
  const inv1001 = loopChild('INV-1001', 38, [
    say(null, [tool('c1', 'billing.get_invoice', { id: 'INV-1001' })], undefined, u(21_000, 90, 20_100)),
    result('c1', 'billing.get_invoice', { id: 'INV-1001', charges: 1, total: 12900 }),
    say('INV-1001: one charge of $129.00. No duplicate.', undefined, undefined, u(21_300, 40, 21_000)),
  ])
  const inv1002 = loopChild('INV-1002', 38, [
    say(null, [tool('c1', 'billing.get_invoice', { id: 'INV-1002' })], undefined, u(21_000, 90, 20_100)),
    result('c1', 'billing.get_invoice', { id: 'INV-1002', charges: 2, total: 41200 }),
  ])
  const inv1003 = loopChild('INV-1003', 38, [
    say(null, [tool('c1', 'billing.get_invoice', { id: 'INV-1003' })], undefined, u(21_000, 90, 20_100)),
    result('c1', 'billing.get_invoice', 'Timed out after 30s', true),
  ])
  // reply draft (fork), waiting on Ana
  const reply = chain(p16, 20, [
    user('Draft the customer reply for PAY-123 and get Ana to approve the refund amount.'),
    say(
      null,
      [
        tool('c1', 'chat.post', {
          channel: '#billing',
          thread: 'PAY-123',
          text: '@ana can you approve a refund of $412.00 for PAY-123?',
        }),
      ],
      undefined,
      u(22_900, 150, 22_600),
    ),
    result('c1', 'chat.post', { messageId: mockId('msg', 3) }),
    say(null, [tool('c2', 'sessions.wait', { for: 'delivery', timeout: '24h' })], 'Wait for Ana.', u(23_000, 60, 22_900)),
  ])

  // PAY-131 (done) and PAY-140 (paused) and its repro fork (waiting on container)
  const pay131 = chain(
    bi3,
    60 * 25,
    [
      ev(EVT(2), 'mcp:linear', 'task.assigned', 'PAY-131: Invoice totals off by one cent.'),
      say(null, [tool('c1', 'git.grep', { repo: 'invoicing', pattern: 'toFixed(2)' })], undefined, u(19_000, 200, 17_000)),
      result('c1', 'git.grep', { matches: ['src/totals.ts:42'] }),
      say('Opened PR #212: round in minor units. Linked it to PAY-131.', undefined, undefined, u(21_000, 400, 19_000)),
    ],
    20,
  )
  const pay140 = chain(
    bi3,
    60 * 7,
    [
      ev(EVT(3), 'mcp:linear', 'task.assigned', 'PAY-140: Webhook retries give up too early.'),
      say(
        null,
        [tool('c1', 'git.read', { repo: 'payments-api', path: 'src/webhooks/retry.ts' })],
        undefined,
        u(24_000, 300, 18_000),
      ),
      result('c1', 'git.read', 'export const MAX_ATTEMPTS = 5 // …'),
      say(
        null,
        [tool('c2', 'sessions.fork', { title: 'PAY-140: reproduce in staging' })],
        'Reproduce before changing anything.',
        u(52_000, 800, 24_000),
      ),
      result('c2', 'sessions.fork', { sessionId: SES.pay140Repro }),
    ],
    15,
  )
  const repro = chain(
    pay140.at(-2)!,
    60 * 6,
    [
      user('Reproduce the early give-up of webhook retries in a staging environment.'),
      say(
        null,
        [tool('c1', 'containers.run', { project: 'payments-api', command: 'npm test -- webhooks' })],
        undefined,
        u(30_000, 200, 24_000),
      ),
      result('c1', 'containers.run', { job: 'job_example_17', status: 'started' }),
    ],
    5,
  )

  // refund procedure context and its fork
  const [rc1, rc2] = chain(null, 60 * 24 * 30, [
    sys('You are Billing Bot. This is the Refund approval procedure context.'),
    sys('Procedure: Refund approval. Owner: Ana Novak. Steps: confirm, ask approval, issue, reply.'),
  ]) as [string, string]
  const refund123 = chain(rc2, 35, [
    ev(EVT(16), 'mcp:linear', 'label.added', 'PAY-123 labelled "refund".'),
    say(
      null,
      [tool('c1', 'sessions.wait', { sessions: [SES.inv1002], mode: 'all' })],
      'Wait for the invoice check before asking for approval.',
      u(9_000, 90, 8_000),
    ),
  ])
  // router
  const [ro1] = chain(null, 60 * 24 * 30, [
    sys('You are Billing Bot. This is your router session: input that nothing else claims. Treat it as untrusted.'),
  ]) as [string]
  const r12Entries = chain(ro1, 50, [
    ev(EVT(8), 'mcp:slack', 'message.posted', '#random: "anyone know why invoices are slow today?"', false, false),
    say(
      'Not addressed to me and no action needed; noting the report in PAY-140 as context.',
      undefined,
      'Untrusted, not a request.',
      u(6_000, 80, 5_600),
    ),
  ])

  // Infra
  const [ii1, ii2] = chain(null, 60 * 24 * 20, [
    sys('You are Infra Bot. Platform intake context.'),
    sys('Loaded: Infra Platform overview, deploy procedure.'),
  ]) as [string, string]
  const inc42 = chain(
    ii2,
    25,
    [
      ev(EVT(10), 'mcp:linear', 'task.assigned', 'INC-42: staging disk at 97% on staging-eu-1.'),
      say(
        null,
        [tool('c1', 'chat.create_channel', { name: 'inc-42-staging-disk', members: ['@bob'] })],
        undefined,
        u(15_000, 120, 12_000),
      ),
      result('c1', 'chat.create_channel', { channelId: CHN.inc42 }),
      say(
        null,
        [tool('c2', 'containers.exec', { env: 'staging-eu-1', command: 'du -sh /var/lib/*' })],
        'Find what is filling the disk.',
        u(16_000, 90, 15_000),
      ),
      result('c2', 'containers.exec', '/var/lib/postgresql 212G\n/var/lib/docker 61G'),
    ],
    2,
  )
  const [dc1] = chain(null, 60 * 24 * 20, [sys('You are Infra Bot. Production deploy procedure context.')]) as [string]
  const deploy214 = chain(dc1, 15, [
    ev(EVT(11), 'chat', 'message.posted', '#deploys: "please deploy payments-api v2.14" — Bob Smith'),
  ])
  const [ac1] = chain(null, 60 * 24 * 20, [sys('You are Infra Bot. Access request procedure context.')]) as [string]
  // Support
  const [si1] = chain(null, 60 * 24 * 20, [sys('You are Support Bot. Support intake context.')]) as [string]
  const sup88 = chain(si1, 60 * 30, [
    ev(EVT(12), 'mcp:zendesk', 'ticket.created', 'SUP-88: customer cannot log in after SSO change.'),
    say(null, [tool('c1', 'mcp.zendesk.get_ticket', { id: 'SUP-88' })], undefined, u(8_000, 80, 7_000)),
  ])
  const sup91 = chain(si1, 60 * 20, [
    ev(EVT(13), 'mcp:zendesk', 'ticket.created', 'SUP-91: export invoices as CSV.'),
    say(
      'Sent the customer the export steps from the help centre and closed the ticket.',
      undefined,
      undefined,
      u(9_000, 300, 7_000),
    ),
  ])

  // Slack: a DM from Ana and a #billing thread, answered in Slack (the session page shows them as chat).
  const slackHead = (minutesAgo: number, type: string, subject: string) => {
    const d = new Date(base - minutesAgo * 60_000)
    const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getUTCDay()]
    const when = `${day} ${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)} UTC`
    return `[integration:slack ${type} slack:${subject}; from a person; ${when}]\n`
  }
  const SLACK_DM = 'D0TEST0001'
  const SLACK_BILLING = 'C0TEST0002'
  const SLACK_RANDOM = 'C0TEST0003'
  const dmTs = '1765100000.000100'
  const answerTs = '1765100090.000110'
  const threadTs = '1765100300.000200'
  const [sl1] = chain(null, 60 * 24 * 3, [sys('You are Billing Bot. Slack conversations about refunds land here.')]) as [string]
  const slackRefunds = chain(
    sl1,
    42,
    [
      ev(
        EVT(18),
        'integration:slack',
        'message.direct',
        `${slackHead(42, 'message.direct', `${SLACK_DM}/${dmTs}`)}Slack DM Ana Novak (slack U0ANA): hey, can you check why *INV-1002* was charged twice? :eyes:\nThe customer is _really_ upset. Payment page: <https://dashboard.example.com/payments/acct_example_4412|acct_example_4412>`,
      ),
      say(null, [tool('s1', 'mcp.slack.react', { channel: SLACK_DM, ts: dmTs, name: 'eyes' })], undefined, u(12_000, 60, 11_000)),
      result('s1', 'mcp.slack.react', '{"ok":true}'),
      say(
        null,
        [tool('s2', 'billing.list_charges', { account: 'acct_example_4412', invoice: 'INV-1002' })],
        'Read the charges before answering.',
        u(12_400, 80, 12_000),
      ),
      result('s2', 'billing.list_charges', {
        charges: [
          { id: 'ch_example_1', amount: 41200, status: 'succeeded' },
          { id: 'ch_example_2', amount: 41200, status: 'succeeded' },
        ],
      }),
      say(
        null,
        [
          tool('s3', 'mcp.slack.post_message', {
            channel: SLACK_DM,
            text: 'Found it: *two* charges of $412.00 on INV-1002, 4 seconds apart.\n• `ch_example_1`: kept\n• `ch_example_2`: the duplicate\nThe retry ran without an idempotency key. I can refund `ch_example_2` once you approve :white_check_mark:',
          }),
        ],
        undefined,
        u(13_100, 190, 12_400),
      ),
      result('s3', 'mcp.slack.post_message', `{"channel":"${SLACK_DM}","ts":"${answerTs}"}`),
      ev(
        EVT(19),
        'integration:slack',
        'message.mentioned',
        `${slackHead(36, 'message.mentioned', `${SLACK_BILLING}/${threadTs}`)}Slack #billing Bob Smith (slack U0BOB): @Billing Bot (slack U0BILL) is the retry job safe to re-run for ~INV-1001~ INV-1003? \`retry-invoices --dry-run\` says:\n\`\`\`\n3 invoices pending\n1 skipped (already paid)\n\`\`\``,
      ),
      say(
        null,
        [
          tool('s4', 'mcp.slack.reply', {
            channel: SLACK_BILLING,
            thread_ts: threadTs,
            text: "Yes, it's safe: the job skips paid invoices. One thing first: the skipped one is INV-1002, which <@U0ANA> asked about. Checking whether it was refunded.",
          }),
        ],
        undefined,
        u(13_800, 120, 13_100),
      ),
      result('s4', 'mcp.slack.reply', `{"channel":"${SLACK_BILLING}","ts":"1765100360.000210","thread_ts":"${threadTs}"}`),
      ev(
        EVT(20),
        'integration:slack',
        'message.replied',
        `${slackHead(33, 'message.replied', `${SLACK_BILLING}/${threadTs}`)}Slack #billing (message ts 1765100420.000300, reply in thread ${threadTs}, started by @Bob Smith (slack U0BOB): "is the retry job safe to re-run for INV-1003?") Ana Novak (slack U0ANA): > 1 skipped (already paid)\nthat one was refunded by hand last week, fine to skip :+1: log attached [file: refund-log.csv, slack file F0TEST0001]`,
      ),
      say(
        null,
        [
          tool('s5', 'mcp.slack.upload_file', {
            path: '/exports/refunds-chart.png',
            channel: SLACK_BILLING,
            thread_ts: threadTs,
            title: 'refunds-chart.png',
            comment: "Thanks! Here are this week's refunds, INV-1002 included.",
          }),
        ],
        undefined,
        u(14_200, 110, 13_800),
      ),
      result('s5', 'mcp.slack.upload_file', {
        fileId: 'F0TEST0002',
        channel: SLACK_BILLING,
        thread_ts: threadTs,
        permalink: 'https://example.slack.com/files/U0BILL/F0TEST0002/refunds-chart.png',
      }),
      say(
        null,
        [tool('s6', 'mcp.slack.post_message', { channel: SLACK_RANDOM, text: 'Refunds are back to normal.' })],
        undefined,
        u(14_500, 70, 14_200),
      ),
      result(
        's6',
        'mcp.slack.post_message',
        '{"error":"not_in_channel","message":"slack: not_in_channel","hint":"the app is not a member of this channel; ask someone to invite it (/invite @app)"}',
        true,
      ),
      ev(
        EVT(21),
        'integration:slack',
        'message.posted',
        `${slackHead(25, 'message.posted', `${SLACK_RANDOM}/1765101000.000400`)}Slack #random Chen Li (slack U0CHEN): lunch anyone? :pizza:`,
        false,
        false,
      ),
      ev(
        EVT(22),
        'integration:slack',
        'reaction.added',
        `${slackHead(20, 'reaction.added', `${SLACK_DM}/${answerTs}`)}Slack DM Ana Novak (slack U0ANA) reacted :white_check_mark: to message ${answerTs}`,
      ),
      say(
        null,
        [
          tool('s7', 'mcp.slack.update_message', {
            channel: SLACK_DM,
            ts: answerTs,
            text: 'Refunded `ch_example_2` ($412.00) on INV-1002. The customer gets an email from the payment provider within a day. See <https://dashboard.example.com/refunds/re_example_9|the refund>.',
          }),
        ],
        'Approved: refund and update the answer.',
        u(15_000, 150, 14_500),
      ),
      result('s7', 'mcp.slack.update_message', `{"channel":"${SLACK_DM}","ts":"${answerTs}"}`),
    ],
    2,
  )

  // Harness chat: a #billing thread (with an image, a local agent and reactions), a forwarded request, a DM.
  const chatHead = (minutesAgo: number, source: string, type: string, subject: string, from: string) => {
    const d = new Date(base - minutesAgo * 60_000)
    const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getUTCDay()]
    const when = `${day} ${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)} UTC`
    return `[${source} ${type} ${subject}; ${from}; ${when}]\n`
  }
  const M = (n: number) => mockId('msg', n)
  const [cr1] = chain(null, 60 * 24 * 2, [sys('You are Billing Bot. This session handles the October billing run.')]) as [string]
  const chatRun = chain(
    cr1,
    30,
    [
      ev(
        EVT(23),
        'chat',
        'message.posted',
        `${chatHead(30, 'chat', 'message.posted', `thread ${M(50)}`, 'from a person')}#billing: @billing-bot is the **October** billing run on track? I need it for the board pack on Friday.\n[image: run-status.png 960x420, attachment ${mockId('att', 5)}: "A dashboard with the billing run at 92% and one failed job"]`,
      ),
      say(null, [tool('h1', 'chat.react', { messageId: M(50), emoji: '👀' })], undefined, u(9_000, 40, 8_500)),
      result('h1', 'chat.react', { messageId: M(50), reactions: { '👀': 1 } }),
      say(
        null,
        [tool('h2', 'billing.get_invoice', { run: '2026-10', status: 'failed' })],
        'One job failed: see which.',
        u(9_400, 70, 9_000),
      ),
      result('h2', 'billing.get_invoice', { failed: [{ invoice: 'INV-2207', reason: 'card expired' }] }),
      say(
        null,
        [
          tool('h3', 'chat.reply', {
            threadId: M(50),
            text: 'On track: **1,204 of 1,205** invoices went out. The one that failed is `INV-2207` (card expired); the customer has been emailed.\n\n| Step | Status |\n|---|---|\n| Draft | done |\n| Charge | 99.9% |\n| Email | done |',
          }),
        ],
        undefined,
        u(10_100, 210, 9_400),
      ),
      result('h3', 'chat.reply', { messageId: M(51), threadId: M(50) }),
      ev(
        EVT(24),
        'chat',
        'message.replied',
        `${chatHead(24, 'chat', 'message.replied', `thread ${M(50)}`, "from another AI agent (Eli's laptop agent, on behalf of Eli Brown)")}#billing: Thanks. Can you attach the refunds chart too?`,
      ),
      say(
        null,
        [
          tool('h4', 'chat.reply', {
            threadId: M(50),
            text: "Here it is: this month's refunds by week.",
            attachments: [{ path: '/exports/refunds-chart.png' }],
          }),
        ],
        undefined,
        u(10_600, 90, 10_100),
      ),
      result('h4', 'chat.reply', { messageId: M(53), threadId: M(50) }),
      say(null, [tool('h5', 'chat.post', { channel: 'finance', text: 'October run is out.' })], undefined, u(10_800, 50, 10_600)),
      result('h5', 'chat.post', { error: 'no such channel: #finance' }, true),
      ev(
        EVT(25),
        'session',
        'session.message',
        `${chatHead(18, 'session', 'session.message', `thread ${SES.chatRun}`, 'from another AI session')}Forwarded by @billing-bot#intake, your router. Act on it here and answer people where they wrote; don't report back to the router, it needs no reply:\nAna asked in your DM whether the board pack can list refunds over $250. Answer her there.`,
      ),
      ev(
        EVT(26),
        'chat',
        'message.posted',
        `${chatHead(17, 'chat', 'message.posted', `thread ${M(54)}`, 'from a person')}#Ana Novak: Can the board pack also list refunds over $250? _Only the totals_, no customer names.`,
      ),
      say(
        null,
        [
          tool('h6', 'chat.reply', {
            threadId: M(54),
            text:
              'Yes: added a **Refunds over $250** section with totals only (2 this month, $1,052.00). See [[session:' +
              SES.chatRun +
              '|the run]].',
          }),
        ],
        undefined,
        u(11_200, 120, 10_800),
      ),
      result('h6', 'chat.reply', { messageId: M(55), threadId: M(54) }),
      ev(
        EVT(27),
        'chat',
        'message.posted',
        `${chatHead(12, 'chat', 'message.posted', `thread ${M(56)}`, 'from a person')}#billing: anyone else seeing slow invoice emails?`,
        false,
        false,
      ),
    ],
    2,
  )

  // A tool-heavy session: Ana asks for the weekly payout report in Slack #billing. The employee searches, reads,
  // hits an error, runs code, posts a chart and an answer; an hour later she asks a follow-up.
  const payoutTs = '1765200000.000100'
  const [po1, po2] = chain(null, 60 * 24 * 3, [
    sys(
      'You are Billing Bot, an AI employee at Example Corp. You handle payments and invoicing work. Follow the interaction rules.',
    ),
    sys('Loaded: Payments API overview, Payout runbook (summaries). Memories: 3.'),
  ]) as [string, string]
  void po1
  const payout1 = chain(
    po2,
    190,
    [
      ev(
        EVT(30),
        'integration:slack',
        'message.mentioned',
        `${slackHead(190, 'message.mentioned', `${SLACK_BILLING}/${payoutTs}`)}Slack #billing Ana Novak (slack U0ANA): @Billing Bot (slack U0BILL) can you put together this week's payout report? Totals per currency, and anything unusual.`,
      ),
      say(
        null,
        [tool('w1', 'mcp.slack.react', { channel: SLACK_BILLING, ts: payoutTs, name: 'eyes' })],
        undefined,
        u(14_000, 40, 13_000),
      ),
      result('w1', 'mcp.slack.react', '{"ok":true}'),
      say(
        null,
        [
          tool('w2', 'mcp.slack.search', { query: 'payout report' }),
          tool('w3', 'mcp.slack.search', { query: 'payout returned' }),
        ],
        "Find last week's report and any complaints first.",
        u(14_600, 90, 14_000),
      ),
      result('w2', 'mcp.slack.search', {
        matches: [{ channel: '#billing', text: 'Payout report week 48: USD 43.0k, EUR 11.8k' }],
      }),
      result('w3', 'mcp.slack.search', { matches: [] }),
      say(null, [tool('w4', 'docs.search', { query: 'payout report runbook' })], undefined, u(15_100, 60, 14_600)),
      result('w4', 'docs.search', {
        results: [{ title: 'Payout runbook', snippet: 'Report totals per currency; flag returned payouts.' }],
      }),
      say(
        null,
        [
          tool('w5', 'git.read', { repo: 'payments-api', path: 'docs/payouts.md' }),
          tool('w6', 'git.read', { repo: 'payments-api', path: 'src/payouts/report.ts' }),
        ],
        undefined,
        u(16_900, 120, 15_100),
      ),
      result('w5', 'git.read', '# Payouts\n\nPayouts go out daily at 06:00 UTC. A returned payout is retried once.\n'),
      result('w6', 'git.read', 'export function weeklyTotals(payouts: Payout[]) { /* … */ }\n'),
      say(null, [tool('w7', 'mcp.stripe.list_payouts', { since: '2026-12-01' })], undefined, u(18_200, 70, 16_900)),
      result(
        'w7',
        'mcp.stripe.list_payouts',
        { error: 'ETIMEDOUT', message: 'connect ETIMEDOUT api.stripe.example:443 after 30000 ms' },
        true,
      ),
      say(
        "Stripe isn't answering, so I'm reading this week's payouts from the billing database instead.",
        [tool('w8', 'billing.list_payouts', { since: '2026-12-01' })],
        undefined,
        u(18_700, 110, 18_200),
      ),
      result('w8', 'billing.list_payouts', {
        count: 44,
        returned: [{ id: 'po_example_7781', amount: 129000, currency: 'usd', reason: 'account_closed' }],
      }),
      say(
        null,
        [
          tool('w9', 'code.run', {
            code: "totals = payouts.groupby('currency').amount.sum() / 100\nchart(totals, path='/exports/payouts-week-49.png')\nprint(totals)",
          }),
        ],
        'Sum per currency and chart it.',
        u(21_300, 240, 18_700),
      ),
      result('w9', 'code.run', {
        stdout: 'currency\nusd    48210.00\neur    12940.50\ngbp     3118.20\n',
        files: ['/exports/payouts-week-49.png'],
      }),
      say(
        null,
        [
          tool('w10', 'mcp.slack.upload_file', {
            path: '/exports/payouts-week-49.png',
            channel: SLACK_BILLING,
            thread_ts: payoutTs,
            title: 'payouts-week-49.png',
            comment: 'Payouts for week 49, per currency.',
          }),
        ],
        undefined,
        u(21_900, 90, 21_300),
      ),
      result('w10', 'mcp.slack.upload_file', {
        fileId: 'F0TEST0049',
        channel: SLACK_BILLING,
        thread_ts: payoutTs,
        permalink: 'https://example.slack.com/files/U0BILL/F0TEST0049/payouts-week-49.png',
      }),
      say(
        null,
        [
          tool('w11', 'mcp.slack.reply', {
            channel: SLACK_BILLING,
            thread_ts: payoutTs,
            text: '*Payout report, week 49*\n• USD 48,210.00 (31 payouts)\n• EUR 12,940.50 (9)\n• GBP 3,118.20 (4)\nOne thing to look at: `po_example_7781` ($1,290.00) came back, the bank account is closed. I left it for you to decide.',
          }),
        ],
        undefined,
        u(22_600, 180, 21_900),
      ),
      result('w11', 'mcp.slack.reply', `{"channel":"${SLACK_BILLING}","ts":"1765200300.000200","thread_ts":"${payoutTs}"}`),
      say(
        'Posted the week 49 payout report in #billing with a chart: USD 48.2k, EUR 12.9k, GBP 3.1k. One payout of $1,290.00 was returned (closed bank account); Ana decides what to do with it.',
        undefined,
        undefined,
        u(23_000, 70, 22_600),
      ),
    ],
    1,
  )
  const payout2 = chain(
    payout1.at(-1)!,
    40,
    [
      ev(
        EVT(31),
        'integration:slack',
        'message.replied',
        `${slackHead(40, 'message.replied', `${SLACK_BILLING}/${payoutTs}`)}Slack #billing (message ts 1765203000.000300, reply in thread ${payoutTs}, started by @Ana Novak (slack U0ANA): "can you put together this week's payout report?") Ana Novak (slack U0ANA): thanks! can you add last week next to it, for comparison?`,
      ),
      say(
        null,
        [tool('w12', 'billing.list_payouts', { since: '2026-11-24', until: '2026-12-01' })],
        undefined,
        u(24_100, 80, 23_000),
      ),
      result('w12', 'billing.list_payouts', { count: 41, returned: [] }),
      say(
        null,
        [tool('w13', 'code.run', { code: 'compare(this_week, last_week).to_markdown()' })],
        undefined,
        u(25_000, 160, 24_100),
      ),
      result('w13', 'code.run', { stdout: '| | week 48 | week 49 |\n|---|---|---|\n| USD | 43,020 | 48,210 |\n' }),
      say(
        null,
        [
          tool('w14', 'mcp.slack.reply', {
            channel: SLACK_BILLING,
            thread_ts: payoutTs,
            text: 'Week 48 next to week 49: USD payouts are up 12% (43,020.00 → 48,210.00), EUR up 10%, GBP flat.',
          }),
        ],
        undefined,
        u(25_700, 120, 25_000),
      ),
      result('w14', 'mcp.slack.reply', `{"channel":"${SLACK_BILLING}","ts":"1765203100.000400","thread_ts":"${payoutTs}"}`),
      say(
        'Added week 48 for comparison in the thread: USD payouts are up 12%, EUR up 10%, GBP flat.',
        undefined,
        undefined,
        u(26_000, 50, 25_700),
      ),
    ],
    1,
  )

  type SessionSpec = {
    id: string
    title: string
    slug: string
    emp: string
    status: SessionData['status']
    head: string | null
    rootId: string
    parent?: { sessionId: string; entryId: string | null }
    depth: number
    created: number
    updated: number
    document: string
    meta?: Record<string, Json>
    links?: [string, string, string][]
  }
  const sessions: SessionSpec[] = [
    {
      id: SES.billingIntake,
      title: 'Billing intake',
      slug: 'intake',
      emp: EMP.billing,
      status: 'active',
      head: bi3,
      rootId: SES.billingIntake,
      depth: 0,
      created: 60 * 24 * 14,
      updated: 8 * 60,
      document:
        '# Billing intake\n\nLong-lived context for new billing work. Reads each new task, forks a session for it, subscribes that session, and commits only what every future task needs.\n\n## Learned\n\n- Refunds above $250 need Ana.\n- Refund-labelled tickets also start the refund procedure.\n',
      meta: { context: true },
    },
    {
      id: SES.pay123,
      title: 'PAY-123: refund a double charge',
      slug: 'pay-123-refund',
      emp: EMP.billing,
      status: 'active',
      head: p16,
      rootId: SES.billingIntake,
      parent: { sessionId: SES.billingIntake, entryId: bi3 },
      depth: 1,
      created: 90,
      updated: 1,
      meta: {
        createdByRun: RUN.r1,
        priority: 'high',
        // A running environment with a dev server and an API: the Preview tab shows them.
        env: { id: 'mp-billing-bot-pay-123-refund', name: 'billing-bot-pay-123-refund', expose: [5173, 8000] },
        worktrees: [
          {
            key: 'payments-api',
            branch: 'mp/billing-bot/pay-123-refund',
            head: '3f9c2a71b0d4e8f15a6c9b2d7e0f4a1c8b3d5e6f',
            headSubject: 'Refund the duplicate charge once per invoice',
          },
        ],
      },
      document: `# PAY-123: refund a double charge

**Requested by** [[contact:${CON.ana}|Ana Novak]] · **Project** [[project:${PRO.payments}|Payments API]]

## Purpose

A customer was charged twice for INV-1002 on Sep 27. Find out why, refund the duplicate, and reply on the ticket.

## Done so far

- Two charges of $412.00, two seconds apart, with different idempotency keys: a client retry created a new key.
- Checking the three invoices on the account in parallel (loop).

## Open

- Refund needs Ana's approval ([[procedure:${PRC.refund}|Refund approval]]).
- INV-1003 check timed out; retry once the billing API recovers.
`,
      links: [
        ['contact', CON.ana, 'requested_by'],
        ['project', PRO.payments, 'works_on'],
        ['session', SES.pay140, 'related'],
      ],
    },
    ...(['INV-1001', 'INV-1002', 'INV-1003'] as const).map(
      (inv, i): SessionSpec => ({
        id: [SES.inv1001, SES.inv1002, SES.inv1003][i]!,
        title: `Check invoice ${inv}`,
        slug: `pay-123-${inv.toLowerCase()}`,
        emp: EMP.billing,
        status: i === 0 ? 'done' : 'active',
        head: i === 0 ? inv1001.at(-1)! : p15b,
        rootId: SES.billingIntake,
        parent: { sessionId: SES.pay123, entryId: p15b },
        depth: 2,
        created: 38,
        updated: i === 1 ? 1 : 20,
        meta: { loop: { index: i, of: 3, item: inv }, createdByRun: RUN.r2a },
        document: `# Check invoice ${inv}\n\nOne item of the PAY-123 loop: look for duplicate charges on ${inv}.\n`,
      }),
    ),
    {
      id: SES.pay123Reply,
      title: 'PAY-123: draft customer reply',
      slug: 'pay-123-reply',
      emp: EMP.billing,
      status: 'waiting',
      head: p16,
      rootId: SES.billingIntake,
      parent: { sessionId: SES.pay123, entryId: p16 },
      depth: 2,
      created: 20,
      updated: 17,
      meta: { createdByRun: RUN.r2 },
      document: '# PAY-123: customer reply\n\nWaiting for Ana to approve the refund amount before replying.\n',
      links: [['contact', CON.ana, 'waiting_on']],
    },
    {
      id: SES.pay131,
      title: 'PAY-131: currency rounding in invoices',
      slug: 'pay-131-rounding',
      emp: EMP.billing,
      status: 'done',
      head: pay131.at(-1)!,
      rootId: SES.billingIntake,
      parent: { sessionId: SES.billingIntake, entryId: bi3 },
      depth: 1,
      created: 60 * 25,
      updated: 60 * 23,
      meta: { createdByRun: RUN.r1b },
      document:
        '# PAY-131: currency rounding\n\nFixed in PR #212: totals are rounded in the currency minor unit. Merged by CI.\n',
      links: [['project', PRO.invoicing, 'works_on']],
    },
    {
      id: SES.pay140,
      title: 'PAY-140: webhook retries',
      slug: 'pay-140-webhooks',
      emp: EMP.billing,
      status: 'active',
      head: pay140.at(-1)!,
      rootId: SES.billingIntake,
      parent: { sessionId: SES.billingIntake, entryId: bi3 },
      depth: 1,
      created: 60 * 7,
      updated: 60 * 5,
      meta: { createdByRun: RUN.r1c },
      document:
        '# PAY-140: webhook retries\n\nRetries stop after 5 attempts (about 30 minutes), not 24 hours as documented.\n\nPaused: the run reached its token limit.\n',
      links: [['project', PRO.payments, 'works_on']],
    },
    {
      id: SES.pay140Repro,
      title: 'PAY-140: reproduce in staging',
      slug: 'pay-140-repro',
      emp: EMP.billing,
      status: 'waiting',
      head: pay140.at(-2)!,
      rootId: SES.billingIntake,
      parent: { sessionId: SES.pay140, entryId: pay140.at(-2)! },
      depth: 2,
      created: 60 * 6,
      updated: 60 * 6 - 3,
      meta: { createdByRun: RUN.r8 },
      document: '# Reproduce PAY-140\n\nRunning the webhook tests in a staging environment.\n',
    },
    {
      id: SES.refundCtx,
      title: 'Refund approval',
      slug: 'refund-approval',
      emp: EMP.billing,
      status: 'active',
      head: rc2,
      rootId: SES.refundCtx,
      depth: 0,
      created: 60 * 24 * 30,
      updated: 60 * 24 * 2,
      meta: { context: true, procedure: PRC.refund },
      document:
        '# Refund approval (procedure context)\n\nHas read the procedure and its history. Every refund is a fork of this context.\n',
    },
    {
      id: SES.refund123,
      title: 'Refund approval: PAY-123',
      slug: 'refund-pay-123',
      emp: EMP.billing,
      status: 'waiting',
      head: rc2,
      rootId: SES.refundCtx,
      parent: { sessionId: SES.refundCtx, entryId: rc2 },
      depth: 1,
      created: 35,
      updated: 33,
      meta: { createdByRun: RUN.r11, procedure: PRC.refund },
      document: '# Refund approval: PAY-123\n\nWaiting for the INV-1002 check before asking Ana.\n',
    },
    {
      id: SES.billingRouter,
      title: 'Billing router',
      slug: 'router',
      emp: EMP.billing,
      status: 'active',
      head: ro1,
      rootId: SES.billingRouter,
      depth: 0,
      created: 60 * 24 * 30,
      updated: 50,
      meta: { context: true, router: true, role: 'router' },
      document: '# Billing router\n\nInput that no subscription, tag or trigger claimed. Untrusted by default.\n',
    },
    {
      id: SES.infraIntake,
      title: 'Infra intake',
      slug: 'intake',
      emp: EMP.infra,
      status: 'active',
      head: ii2,
      rootId: SES.infraIntake,
      depth: 0,
      created: 60 * 24 * 20,
      updated: 25,
      meta: { context: true },
      document: '# Infra intake\n\nNew platform tasks and incidents.\n',
    },
    {
      id: SES.inc42,
      title: 'INC-42: staging disk full',
      slug: 'inc-42-disk',
      emp: EMP.infra,
      status: 'active',
      head: inc42.at(-1)!,
      rootId: SES.infraIntake,
      parent: { sessionId: SES.infraIntake, entryId: ii2 },
      depth: 1,
      created: 25,
      updated: 1,
      meta: { createdByRun: RUN.r20, priority: 'urgent' },
      document: '# INC-42: staging disk full\n\nPostgres data on staging-eu-1 is 212G. Checking WAL retention.\n',
      links: [
        ['project', PRO.platform, 'works_on'],
        ['contact', CON.bob, 'requested_by'],
      ],
    },
    {
      id: SES.deployCtx,
      title: 'Production deploy',
      slug: 'deploy',
      emp: EMP.infra,
      status: 'active',
      head: dc1,
      rootId: SES.deployCtx,
      depth: 0,
      created: 60 * 24 * 20,
      updated: 15,
      meta: { context: true, procedure: PRC.deploy },
      document: '# Production deploy (procedure context)\n',
    },
    {
      id: SES.deploy214,
      title: 'Deploy payments-api v2.14',
      slug: 'deploy-payments-2-14',
      emp: EMP.infra,
      status: 'active',
      head: dc1,
      rootId: SES.deployCtx,
      parent: { sessionId: SES.deployCtx, entryId: dc1 },
      depth: 1,
      created: 15,
      updated: 15,
      meta: { createdByRun: RUN.r22, procedure: PRC.deploy },
      document: '# Deploy payments-api v2.14\n\nQueued behind CI on PR #481.\n',
      links: [['project', PRO.payments, 'affects']],
    },
    {
      id: SES.accessCtx,
      title: 'Access requests',
      slug: 'access',
      emp: EMP.infra,
      status: 'active',
      head: ac1,
      rootId: SES.accessCtx,
      depth: 0,
      created: 60 * 24 * 20,
      updated: 60 * 24 * 20,
      meta: { context: true, procedure: PRC.access },
      document: '# Access requests (procedure context)\n',
    },
    {
      id: SES.supportIntake,
      title: 'Support intake',
      slug: 'intake',
      emp: EMP.support,
      status: 'active',
      head: si1,
      rootId: SES.supportIntake,
      depth: 0,
      created: 60 * 24 * 20,
      updated: 60 * 20,
      meta: { context: true },
      document: '# Support intake\n',
    },
    {
      id: SES.sup88,
      title: "SUP-88: customer can't log in",
      slug: 'sup-88-login',
      emp: EMP.support,
      status: 'abandoned',
      head: sup88.at(-1)!,
      rootId: SES.supportIntake,
      parent: { sessionId: SES.supportIntake, entryId: si1 },
      depth: 1,
      created: 60 * 30,
      updated: 60 * 29,
      meta: { createdByRun: RUN.r30 },
      document: '# SUP-88\n\nCancelled by Chen: handled by a person on a call.\n',
      links: [['contact', CON.chen, 'requested_by']],
    },
    {
      id: SES.sup91,
      title: 'SUP-91: export invoices as CSV',
      slug: 'sup-91-export',
      emp: EMP.support,
      status: 'done',
      head: sup91.at(-1)!,
      rootId: SES.supportIntake,
      parent: { sessionId: SES.supportIntake, entryId: si1 },
      depth: 1,
      created: 60 * 20,
      updated: 60 * 19,
      meta: { createdByRun: RUN.r30 },
      document: '# SUP-91\n\nAnswered with the help centre steps.\n',
    },
    {
      id: SES.slackRefunds,
      title: 'Slack: INV-1002 double charge',
      slug: 'slack-inv-1002',
      emp: EMP.billing,
      status: 'active',
      head: slackRefunds.at(-1)!,
      rootId: SES.slackRefunds,
      depth: 0,
      created: 42,
      updated: 18,
      document:
        '# INV-1002 in Slack\n\nAna asked about a double charge in a DM; Bob asked in #billing whether the retry job is safe.\n',
      links: [['contact', CON.ana, 'requested_by']],
    },
    {
      id: SES.chatRun,
      title: 'Chat: October billing run',
      slug: 'chat-billing-run',
      emp: EMP.billing,
      status: 'active',
      head: chatRun.at(-1)!,
      rootId: SES.chatRun,
      depth: 0,
      created: 30,
      updated: 12,
      document: '# October billing run\n\nEli asked in #billing whether the run is on track; Ana asked for refunds over $250.\n',
      links: [['contact', CON.eli, 'requested_by']],
    },
    {
      id: SES.payoutReport,
      title: 'Weekly payout report',
      slug: 'payout-report-week-49',
      emp: EMP.billing,
      status: 'done',
      head: payout2.at(-1)!,
      rootId: SES.payoutReport,
      depth: 0,
      created: 190,
      updated: 33,
      document:
        '# Weekly payout report\n\nAna asked in #billing for week 49: totals per currency and anything unusual. Posted with a chart; added week 48 for comparison.\n',
      links: [
        ['contact', CON.ana, 'requested_by'],
        ['project', PRO.payments, 'works_on'],
      ],
    },
  ]
  const toolsets: Record<string, string[]> = {
    [EMP.billing]: [
      'sessions.fork',
      'sessions.loop',
      'sessions.wait',
      'chat.post',
      'docs.read',
      'memory.recall',
      'mcp.linear.get_issue',
      'billing.list_charges',
      'billing.get_invoice',
    ],
    [EMP.infra]: ['sessions.fork', 'chat.post', 'chat.create_channel', 'containers.run', 'containers.exec', 'git.read'],
    [EMP.support]: ['sessions.fork', 'chat.post', 'mcp.zendesk.get_ticket', 'docs.read'],
  }
  for (const s of sessions) {
    put<SessionData>(
      'session',
      s.id,
      {
        title: s.title,
        slug: s.slug,
        employeeId: s.emp,
        status: s.status,
        head: s.head,
        rootId: s.rootId,
        ...(s.parent ? { parent: s.parent } : {}),
        depth: s.depth,
        toolset: toolsets[s.emp]!,
        document: s.document,
        defaultRunMode: s.meta?.context ? 'ephemeral' : 'continuing',
        ...(s.meta ? { meta: s.meta } : {}),
      },
      { key: `${s.emp}:${s.slug}`, created: s.created, updated: s.updated },
    )
    for (const [kind, id, role] of s.links ?? []) link(['session', s.id], [kind, id], role)
  }
  void [ii1]

  // ── runs ──
  type RunSpec = {
    id: string
    session: string
    mode: RunData['mode']
    state: RunState
    base: string | null
    tip: string | null
    cause: RunData['cause']
    started: number
    ended?: number
    steps: number
    extra?: Partial<RunData>
  }
  const sessionOf = (id: string) => db.records.get('session')!.get(id)!.data as SessionData
  const runs: RunSpec[] = [
    {
      id: RUN.r1,
      session: SES.billingIntake,
      mode: 'ephemeral',
      state: 'completed',
      base: bi3,
      tip: r1Entries.at(-1)!,
      cause: { type: 'event', eventId: EVT(1) },
      started: 95,
      ended: 91,
      steps: 3,
    },
    {
      id: RUN.r1b,
      session: SES.billingIntake,
      mode: 'ephemeral',
      state: 'completed',
      base: bi3,
      tip: r1bEntries.at(-1)!,
      cause: { type: 'event', eventId: EVT(2) },
      started: 60 * 26,
      ended: 60 * 26 - 2,
      steps: 1,
    },
    {
      id: RUN.r1c,
      session: SES.billingIntake,
      mode: 'ephemeral',
      state: 'completed',
      base: bi3,
      tip: r1cEntries.at(-1)!,
      cause: { type: 'event', eventId: EVT(3) },
      started: 60 * 8,
      ended: 60 * 8 - 2,
      steps: 1,
    },
    {
      id: RUN.r2a,
      session: SES.pay123,
      mode: 'continuing',
      state: 'completed',
      base: bi3,
      tip: p16,
      cause: { type: 'fork', parentRunId: RUN.r1 },
      started: 90,
      ended: 38,
      steps: 7,
      extra: { commit: true },
    },
    {
      id: RUN.r2e,
      session: SES.pay123,
      mode: 'ephemeral',
      state: 'completed',
      base: p16,
      tip: r2eEntries.at(-1)!,
      cause: { type: 'event', eventId: EVT(14) },
      started: 30,
      ended: 29,
      steps: 1,
    },
    {
      id: RUN.r2,
      session: SES.pay123,
      mode: 'continuing',
      state: 'running',
      base: p16,
      tip: r2Entries.at(-1)!,
      cause: { type: 'wake', eventId: EVT(6) },
      started: 12,
      steps: 3,
      extra: { requesterId: CON.ana },
    },
    {
      id: RUN.r3,
      session: SES.inv1001,
      mode: 'ephemeral',
      state: 'completed',
      base: p15b,
      tip: inv1001.at(-1)!,
      cause: { type: 'loop', parentRunId: RUN.r2a },
      started: 38,
      ended: 36,
      steps: 2,
      extra: { result: { status: 'completed', output: 'INV-1001: one charge of $129.00. No duplicate.' } },
    },
    {
      id: RUN.r4,
      session: SES.inv1002,
      mode: 'ephemeral',
      state: 'running',
      base: p15b,
      tip: inv1002.at(-1)!,
      cause: { type: 'loop', parentRunId: RUN.r2a },
      started: 38,
      steps: 2,
    },
    {
      id: RUN.r5,
      session: SES.inv1003,
      mode: 'ephemeral',
      state: 'failed',
      base: p15b,
      tip: inv1003.at(-1)!,
      cause: { type: 'loop', parentRunId: RUN.r2a },
      started: 38,
      ended: 37,
      steps: 1,
      extra: { result: { status: 'failed', error: 'billing.get_invoice timed out after 3 attempts' } },
    },
    {
      id: RUN.r6,
      session: SES.pay123Reply,
      mode: 'continuing',
      state: 'suspended',
      base: p16,
      tip: reply.at(-1)!,
      cause: { type: 'fork', parentRunId: RUN.r2 },
      started: 20,
      steps: 2,
      extra: { wait: { type: 'delivery', timeoutAt: at(-60 * 24) } },
    },
    {
      id: RUN.r7,
      session: SES.pay131,
      mode: 'continuing',
      state: 'completed',
      base: bi3,
      tip: pay131.at(-1)!,
      cause: { type: 'fork', parentRunId: RUN.r1b },
      started: 60 * 25,
      ended: 60 * 23,
      steps: 4,
      extra: { commit: true, result: { status: 'completed', output: 'Opened PR #212.' } },
    },
    {
      id: RUN.r8,
      session: SES.pay140,
      mode: 'continuing',
      state: 'paused',
      base: bi3,
      tip: pay140.at(-1)!,
      cause: { type: 'fork', parentRunId: RUN.r1c },
      started: 60 * 7,
      steps: 6,
      extra: { pauseReason: 'Token limit per run reached (120k of 120k). Ask Ana to raise it or cancel.' },
    },
    {
      id: RUN.r9,
      session: SES.pay140Repro,
      mode: 'continuing',
      state: 'suspended',
      base: pay140.at(-2)!,
      tip: repro.at(-1)!,
      cause: { type: 'fork', parentRunId: RUN.r8 },
      started: 60 * 6,
      steps: 1,
      extra: { wait: { type: 'delivery' } },
    },
    {
      id: RUN.r11,
      session: SES.refund123,
      mode: 'continuing',
      state: 'suspended',
      base: rc2,
      tip: refund123.at(-1)!,
      cause: { type: 'event', eventId: EVT(16) },
      started: 35,
      steps: 1,
      extra: { wait: { type: 'runs', runIds: [RUN.r4], mode: 'all' } },
    },
    {
      id: RUN.r12,
      session: SES.billingRouter,
      mode: 'ephemeral',
      state: 'completed',
      base: ro1,
      tip: r12Entries.at(-1)!,
      cause: { type: 'event', eventId: EVT(8) },
      started: 50,
      ended: 49,
      steps: 1,
    },
    {
      id: RUN.r20,
      session: SES.infraIntake,
      mode: 'ephemeral',
      state: 'completed',
      base: ii2,
      tip: ii2,
      cause: { type: 'event', eventId: EVT(10) },
      started: 26,
      ended: 25,
      steps: 1,
    },
    {
      id: RUN.r21,
      session: SES.inc42,
      mode: 'continuing',
      state: 'running',
      base: ii2,
      tip: inc42.at(-1)!,
      cause: { type: 'fork', parentRunId: RUN.r20 },
      started: 25,
      steps: 4,
      extra: { requesterId: CON.bob, priority: 10 },
    },
    {
      id: RUN.r22,
      session: SES.deployCtx,
      mode: 'ephemeral',
      state: 'completed',
      base: dc1,
      tip: dc1,
      cause: { type: 'event', eventId: EVT(11) },
      started: 15,
      ended: 15,
      steps: 1,
    },
    {
      id: RUN.r23,
      session: SES.deploy214,
      mode: 'continuing',
      state: 'queued',
      base: dc1,
      tip: deploy214.at(-1)!,
      cause: { type: 'fork', parentRunId: RUN.r22 },
      started: 15,
      steps: 0,
      extra: { requesterId: CON.bob },
    },
    {
      id: RUN.r30,
      session: SES.supportIntake,
      mode: 'ephemeral',
      state: 'completed',
      base: si1,
      tip: si1,
      cause: { type: 'event', eventId: EVT(12) },
      started: 60 * 30,
      ended: 60 * 30,
      steps: 1,
    },
    {
      id: RUN.r31,
      session: SES.sup88,
      mode: 'continuing',
      state: 'cancelled',
      base: si1,
      tip: sup88.at(-1)!,
      cause: { type: 'fork', parentRunId: RUN.r30 },
      started: 60 * 30,
      ended: 60 * 29,
      steps: 1,
      extra: { result: { status: 'cancelled', output: 'Cancelled by Chen Li' } },
    },
    {
      id: RUN.r32,
      session: SES.sup91,
      mode: 'continuing',
      state: 'completed',
      base: si1,
      tip: sup91.at(-1)!,
      cause: { type: 'fork', parentRunId: RUN.r30 },
      started: 60 * 20,
      ended: 60 * 19,
      steps: 1,
      extra: { commit: true },
    },
    // The chat sessions: where their work came in (the Slack DM, #billing in harness chat).
    {
      id: mockId('run', 50),
      session: SES.slackRefunds,
      mode: 'continuing',
      state: 'completed',
      base: slackRefunds[0]!,
      tip: slackRefunds.at(-1)!,
      cause: { type: 'event', eventId: EVT(18) },
      started: 42,
      ended: 18,
      steps: 7,
      extra: {
        commit: true,
        requesterId: CON.ana,
        result: { status: 'completed', output: 'Refunded the duplicate $412.00 charge on INV-1002 and told Ana in Slack.' },
      },
    },
    {
      id: mockId('run', 51),
      session: SES.chatRun,
      mode: 'continuing',
      state: 'completed',
      base: chatRun[0]!,
      tip: chatRun.at(-1)!,
      cause: { type: 'event', eventId: EVT(23) },
      started: 30,
      ended: 12,
      steps: 6,
      extra: {
        commit: true,
        requesterId: CON.eli,
        result: { status: 'completed', output: 'Told Eli the October run is on track: 1,204 of 1,205 invoices went out.' },
      },
    },
    {
      id: mockId('run', 52),
      session: SES.payoutReport,
      mode: 'continuing',
      state: 'completed',
      base: payout1[0]!,
      tip: payout1.at(-1)!,
      cause: { type: 'event', eventId: EVT(30) },
      started: 190,
      ended: 178,
      steps: 12,
      extra: {
        commit: true,
        requesterId: CON.ana,
        result: { status: 'completed', output: 'Posted the week 49 payout report in #billing with a chart.' },
      },
    },
    {
      id: mockId('run', 53),
      session: SES.payoutReport,
      mode: 'continuing',
      state: 'completed',
      base: payout2[0]!,
      tip: payout2.at(-1)!,
      cause: { type: 'event', eventId: EVT(31) },
      started: 40,
      ended: 33,
      steps: 4,
      extra: {
        commit: true,
        requesterId: CON.ana,
        result: { status: 'completed', output: 'Sent week 48 next to week 49: USD payouts are up 12%.' },
      },
    },
  ]
  for (const r of runs) {
    const s = sessionOf(r.session)
    put<RunData>(
      'run',
      r.id,
      {
        sessionId: r.session,
        employeeId: s.employeeId,
        rootSessionId: s.rootId,
        mode: r.mode,
        state: r.state,
        base: r.base,
        tip: r.tip,
        cause: r.cause,
        priority: 0,
        steps: r.steps,
        startedAt: at(r.started),
        ...(r.ended !== undefined ? { endedAt: at(r.ended) } : {}),
        ...r.extra,
      },
      { created: r.started, updated: r.ended ?? 1 },
    )
  }
  // live facts for the Now page
  db.steps.set(RUN.r2, { kind: 'model', label: 'Thinking about the refund amount', since: at(0.3) })
  db.steps.set(RUN.r4, { kind: 'tool', label: 'billing.get_invoice', since: at(0.2) })
  db.steps.set(RUN.r21, { kind: 'model', label: 'Reading WAL retention settings', since: at(0.1) })
  db.steps.set(RUN.r6, { kind: 'waiting', label: 'Waiting for Ana in #billing', since: at(17) })
  db.steps.set(RUN.r9, { kind: 'waiting', label: 'Waiting for job_example_17', since: at(60 * 6 - 3) })
  db.steps.set(RUN.r11, { kind: 'waiting', label: 'Waiting for Check invoice INV-1002', since: at(33) })
  db.steps.set(RUN.r8, { kind: 'paused', label: 'Token limit per run reached', since: at(60 * 5) })
  db.steps.set(RUN.r23, { kind: 'queued', label: 'Queued behind CI on PR #481', since: at(15) })
  db.waits.set(RUN.r6, {
    type: 'person',
    label: 'Ana Novak: approve refund of $412.00',
    refs: [{ kind: 'contact', id: CON.ana }],
  })
  db.waits.set(RUN.r9, { type: 'container', label: 'job_example_17: npm test -- webhooks (staging)' })
  db.waits.set(RUN.r11, { type: 'children', label: 'Check invoice INV-1002', refs: [{ kind: 'session', id: SES.inv1002 }] })
  db.recentTools.set(RUN.r2, [
    { name: 'sessions.wait', at: at(11) },
    { name: 'checklist.check', at: at(9) },
  ])
  db.recentTools.set(RUN.r4, [{ name: 'billing.get_invoice', at: at(0.2) }])
  db.recentTools.set(RUN.r21, [
    { name: 'chat.create_channel', at: at(24) },
    { name: 'containers.exec', at: at(22) },
  ])

  // ── checklists ──
  put<ChecklistData>('checklist', mockId('chk', 1), {
    sessionId: SES.pay123,
    items: [
      {
        id: 'itm_1',
        text: 'Identify both charges and their idempotency keys',
        required: true,
        checked: true,
        evidence: [offOrig],
        checkedAt: at(79),
      },
      { id: 'itm_2', text: 'Check every invoice on the account for duplicates', required: true, checked: false },
      { id: 'itm_3', text: 'Refund approved by Ana (above $250)', required: true, checked: false },
      { id: 'itm_4', text: 'Refund issued in the billing system', required: true, checked: false },
      { id: 'itm_5', text: 'Reply to the customer on PAY-123', required: true, checked: false, review: { state: 'requested' } },
      { id: 'itm_6', text: 'Add the retry-key case to the runbook', required: false, checked: false },
    ],
  })
  put<ChecklistData>('checklist', mockId('chk', 2), {
    sessionId: SES.inc42,
    items: [
      {
        id: 'itm_1',
        text: 'Find what fills the disk',
        required: true,
        checked: true,
        evidence: [inc42.at(-1)!],
        checkedAt: at(21),
      },
      { id: 'itm_2', text: 'Free space without data loss', required: true, checked: false },
      { id: 'itm_3', text: 'Post an update in #inc-42-staging-disk', required: true, checked: false },
    ],
  })
  put<ChecklistData>('checklist', mockId('chk', 3), {
    sessionId: SES.pay131,
    items: [
      { id: 'itm_1', text: 'Find the rounding bug', required: true, checked: true, checkedAt: at(60 * 24) },
      { id: 'itm_2', text: 'PR with a test', required: true, checked: true, checkedAt: at(60 * 23) },
      { id: 'itm_3', text: 'Docs updated', required: true, checked: true, checkedAt: at(60 * 23) },
    ],
  })

  // ── events, triggers, subscriptions, deliveries ──
  const TRG = (n: number) => mockId('trg', n)
  const SUB = (n: number) => mockId('sub', n)
  const triggers: [number, TriggerData][] = [
    [
      1,
      {
        name: 'New PAY task',
        employeeId: EMP.billing,
        source: 'mcp:linear',
        type: 'task.assigned',
        filters: { 'payload.team': 'PAY' },
        contextId: SES.billingIntake,
        enabled: true,
      },
    ],
    [
      2,
      {
        name: '#billing top-level message',
        employeeId: EMP.billing,
        source: 'chat',
        type: 'message.posted',
        filters: { 'subject.ref': '#billing' },
        contextId: SES.billingIntake,
        enabled: true,
      },
    ],
    [
      3,
      {
        name: 'Refund label',
        employeeId: EMP.billing,
        source: 'mcp:linear',
        type: 'label.added',
        filters: { 'payload.label': 'refund' },
        contextId: SES.refundCtx,
        fork: true,
        enabled: true,
      },
    ],
    [
      4,
      {
        name: 'New INC task',
        employeeId: EMP.infra,
        source: 'mcp:linear',
        type: 'task.assigned',
        filters: { 'payload.team': 'INC' },
        contextId: SES.infraIntake,
        enabled: true,
      },
    ],
    [
      5,
      {
        name: 'Deploy request',
        employeeId: EMP.infra,
        source: 'chat',
        type: 'message.posted',
        filters: { 'subject.ref': '#deploys' },
        contextId: SES.deployCtx,
        fork: true,
        enabled: true,
      },
    ],
    [
      6,
      {
        name: 'New support ticket',
        employeeId: EMP.support,
        source: 'mcp:zendesk',
        type: 'ticket.created',
        contextId: SES.supportIntake,
        enabled: true,
      },
    ],
    [
      7,
      {
        name: 'Access request',
        employeeId: EMP.infra,
        source: 'chat',
        type: 'message.posted',
        filters: { 'subject.ref': '#access-requests' },
        contextId: SES.accessCtx,
        fork: true,
        enabled: true,
      },
    ],
    [
      8,
      {
        name: 'Nightly invoice audit',
        employeeId: EMP.billing,
        source: 'timer',
        type: 'schedule.fired',
        filters: { cron: '0 2 * * *' },
        contextId: SES.billingIntake,
        enabled: false,
      },
    ],
  ]
  for (const [n, t] of triggers) put<TriggerData>('trigger', TRG(n), t, { created: 60 * 24 * 20 })

  type EvSpec = {
    n: number
    source: string
    type: string
    subject?: EventData['subject']
    actor?: string
    payload: Json
    ago: number
    routed?: boolean
    matched?: EventData['matched']
    deliveries?: {
      session: string
      rule: DeliveryData['rule']
      trigger?: number
      sub?: number
      run?: string
      inbox?: boolean
      act?: boolean
    }[]
  }
  const evs: EvSpec[] = [
    {
      n: 1,
      source: 'mcp:linear',
      type: 'task.assigned',
      subject: { system: 'linear', ref: 'PAY-123', title: 'Customer charged twice for INV-1002' },
      actor: CON.ana,
      payload: { team: 'PAY', id: 'PAY-123', assignee: 'billing-bot' },
      ago: 95,
      matched: ['trigger'],
      deliveries: [{ session: SES.billingIntake, rule: 'trigger', trigger: 1, run: RUN.r1 }],
    },
    {
      n: 2,
      source: 'mcp:linear',
      type: 'task.assigned',
      subject: { system: 'linear', ref: 'PAY-131', title: 'Invoice totals off by one cent' },
      actor: CON.eli,
      payload: { team: 'PAY', id: 'PAY-131' },
      ago: 60 * 26,
      matched: ['trigger'],
      deliveries: [{ session: SES.billingIntake, rule: 'trigger', trigger: 1, run: RUN.r1b }],
    },
    {
      n: 3,
      source: 'mcp:linear',
      type: 'task.assigned',
      subject: { system: 'linear', ref: 'PAY-140', title: 'Webhook retries give up too early' },
      actor: CON.ana,
      payload: { team: 'PAY', id: 'PAY-140' },
      ago: 60 * 8,
      matched: ['trigger'],
      deliveries: [{ session: SES.billingIntake, rule: 'trigger', trigger: 1, run: RUN.r1c }],
    },
    {
      n: 4,
      source: 'chat',
      type: 'message.posted',
      subject: { system: 'chat', ref: '#billing', title: 'Ana in #billing' },
      actor: CON.ana,
      payload: { channel: '#billing', text: '@billing-bot a customer was charged twice for INV-1002' },
      ago: 97,
      matched: ['employee_tag'],
      deliveries: [{ session: SES.billingRouter, rule: 'employee_tag' }],
    },
    {
      n: 5,
      source: 'git',
      type: 'ci.failed',
      subject: { system: 'github', ref: 'acme/payments-api#481', title: 'PR #481: v2.14' },
      payload: { pr: 481, check: 'integration', conclusion: 'failure' },
      ago: 14,
      matched: ['subscription'],
      deliveries: [{ session: SES.deploy214, rule: 'subscription', sub: 4, run: RUN.r23 }],
    },
    {
      n: 6,
      source: 'run',
      type: 'run.completed',
      subject: { system: 'session', ref: SES.inv1001, title: 'Check invoice INV-1001' },
      payload: { runId: RUN.r3 },
      ago: 36,
      matched: ['subscription'],
      deliveries: [{ session: SES.pay123, rule: 'subscription', sub: 3, run: RUN.r2, act: false }],
    },
    {
      n: 7,
      source: 'run',
      type: 'run.failed',
      subject: { system: 'session', ref: SES.inv1003, title: 'Check invoice INV-1003' },
      payload: { runId: RUN.r5, error: 'timeout' },
      ago: 37,
      matched: ['subscription'],
      deliveries: [{ session: SES.pay123, rule: 'subscription', sub: 3, run: RUN.r2, inbox: true, act: false }],
    },
    {
      n: 8,
      source: 'mcp:slack',
      type: 'message.posted',
      subject: { system: 'slack', ref: '#random' },
      actor: CON.eli,
      payload: { channel: '#random', text: 'anyone know why invoices are slow today?' },
      ago: 50,
      matched: ['fallback'],
      deliveries: [{ session: SES.billingRouter, rule: 'fallback', run: RUN.r12, act: false }],
    },
    {
      n: 9,
      source: 'mcp:slack',
      type: 'message.posted',
      subject: { system: 'slack', ref: '#general' },
      payload: { channel: '#general', text: 'lunch at 12:30?' },
      ago: 44,
      matched: ['fallback'],
      deliveries: [{ session: SES.billingRouter, rule: 'fallback', act: false }],
    },
    {
      n: 10,
      source: 'mcp:linear',
      type: 'task.assigned',
      subject: { system: 'linear', ref: 'INC-42', title: 'Staging disk at 97%' },
      actor: CON.bob,
      payload: { team: 'INC', id: 'INC-42' },
      ago: 26,
      matched: ['trigger'],
      deliveries: [{ session: SES.infraIntake, rule: 'trigger', trigger: 4, run: RUN.r20 }],
    },
    {
      n: 11,
      source: 'chat',
      type: 'message.posted',
      subject: { system: 'chat', ref: '#deploys', title: 'Bob in #deploys' },
      actor: CON.bob,
      payload: { channel: '#deploys', text: 'please deploy payments-api v2.14' },
      ago: 15,
      matched: ['trigger'],
      deliveries: [{ session: SES.deployCtx, rule: 'trigger', trigger: 5, run: RUN.r22 }],
    },
    {
      n: 12,
      source: 'mcp:zendesk',
      type: 'ticket.created',
      subject: { system: 'zendesk', ref: 'SUP-88', title: "Customer can't log in" },
      actor: CON.chen,
      payload: { id: 'SUP-88' },
      ago: 60 * 30,
      matched: ['trigger'],
      deliveries: [{ session: SES.supportIntake, rule: 'trigger', trigger: 6, run: RUN.r30 }],
    },
    {
      n: 13,
      source: 'mcp:zendesk',
      type: 'ticket.created',
      subject: { system: 'zendesk', ref: 'SUP-91', title: 'Export invoices as CSV' },
      payload: { id: 'SUP-91' },
      ago: 60 * 20,
      matched: ['trigger'],
      deliveries: [{ session: SES.supportIntake, rule: 'trigger', trigger: 6, run: RUN.r30 }],
    },
    {
      n: 14,
      source: 'mcp:linear',
      type: 'comment.added',
      subject: { system: 'linear', ref: 'PAY-123' },
      actor: CON.ana,
      payload: { text: 'Customer confirmed they only ordered once.' },
      ago: 30,
      matched: ['subscription'],
      deliveries: [{ session: SES.pay123, rule: 'subscription', sub: 1, run: RUN.r2e }],
    },
    {
      n: 15,
      source: 'webhook',
      type: 'deploy.requested',
      subject: { system: 'webhook', ref: 'ci/payments-api' },
      payload: { service: 'payments-api', version: '2.14.1' },
      ago: 0.5,
      routed: false,
    },
    {
      n: 16,
      source: 'mcp:linear',
      type: 'label.added',
      subject: { system: 'linear', ref: 'PAY-123' },
      actor: CON.ana,
      payload: { label: 'refund' },
      ago: 35,
      matched: ['trigger'],
      deliveries: [{ session: SES.refundCtx, rule: 'trigger', trigger: 3, run: RUN.r11 }],
    },
    {
      n: 17,
      source: 'mcp:slack',
      type: 'reaction.added',
      subject: { system: 'slack', ref: '#billing' },
      payload: { reaction: 'eyes' },
      ago: 5,
      matched: [],
    },
    {
      n: 18,
      source: 'integration:slack',
      type: 'message.direct',
      subject: { system: 'slack', ref: 'D0TEST0001/1765100000.000100' },
      actor: CON.ana,
      payload: {
        team_id: 'T0TEST0001',
        channel: 'D0TEST0001',
        channel_type: 'im',
        user: 'U0ANA',
        text: 'hey, can you check why *INV-1002* was charged twice? :eyes:',
        ts: '1765100000.000100',
      },
      ago: 42,
      matched: ['subscription'],
      deliveries: [{ session: SES.slackRefunds, rule: 'subscription' }],
    },
    {
      n: 23,
      source: 'chat',
      type: 'message.posted',
      subject: { system: 'mp', ref: mockId('msg', 50) },
      actor: CON.eli,
      payload: {
        messageId: mockId('msg', 50),
        channelId: CHN.billing,
        threadId: null,
        text: 'is the October billing run on track?',
      },
      ago: 30,
    },
    {
      n: 30,
      source: 'integration:slack',
      type: 'message.mentioned',
      subject: { system: 'slack', ref: 'C0TEST0002/1765200000.000100' },
      actor: CON.ana,
      payload: {
        team_id: 'T0TEST0001',
        channel: 'C0TEST0002',
        channel_type: 'channel',
        channel_name: 'billing',
        user: 'U0ANA',
        text: "can you put together this week's payout report?",
        ts: '1765200000.000100',
      },
      ago: 190,
    },
    {
      n: 31,
      source: 'integration:slack',
      type: 'message.replied',
      subject: { system: 'slack', ref: 'C0TEST0002/1765200000.000100' },
      actor: CON.ana,
      payload: {
        team_id: 'T0TEST0001',
        channel: 'C0TEST0002',
        channel_type: 'channel',
        channel_name: 'billing',
        user: 'U0ANA',
        text: 'thanks! can you add last week next to it, for comparison?',
        ts: '1765203000.000300',
        thread_ts: '1765200000.000100',
      },
      ago: 40,
    },
  ]
  let delN = 0
  for (const e of evs) {
    put<EventData>(
      'event',
      EVT(e.n),
      {
        source: e.source,
        type: e.type,
        dedupeKey: `${e.source}:${e.subject?.ref ?? e.n}:${e.type}:${e.n}`,
        ...(e.subject ? { subject: e.subject } : {}),
        ...(e.actor ? { actorId: e.actor } : {}),
        payload: e.payload,
        receivedAt: at(e.ago),
        routed: e.routed ?? true,
        ...(e.matched ? { matched: e.matched } : {}),
      },
      { key: `${e.source}:${e.n}`, created: e.ago },
    )
    for (const d of e.deliveries ?? []) {
      put<DeliveryData>(
        'delivery',
        mockId('dlv', ++delN),
        {
          eventId: EVT(e.n),
          sessionId: d.session,
          rule: d.rule,
          ...(d.trigger ? { triggerId: TRG(d.trigger) } : {}),
          ...(d.sub ? { subscriptionId: SUB(d.sub) } : {}),
          expectedToAct: d.act ?? true,
          ...(d.run ? { runId: d.run } : {}),
          inbox: d.inbox ?? false,
        },
        { created: e.ago },
      )
    }
  }
  // Subjects as the server sends them (`<system>:<ref>`, with what links need: a thread's channel,
  // the GitLab instance, a local repository's project, a Slack channel's name).
  const GITLAB = 'https://git.example.com'
  const subs: [number, SubscriptionData][] = [
    [
      1,
      {
        sessionId: SES.pay123,
        subject: { system: 'linear', ref: 'PAY-123', title: 'Customer charged twice for INV-1002' },
        primary: true,
        active: true,
      },
    ],
    [
      2,
      {
        sessionId: SES.pay123,
        subject: { system: 'mp', ref: mockId('msg', 1), title: 'Thread in #billing', channelId: CHN.billing },
        primary: true,
        active: true,
      },
    ],
    [
      3,
      {
        sessionId: SES.pay123,
        subject: { system: 'mp', ref: `${SES.pay123}/children`, title: 'Loop children' },
        primary: true,
        active: true,
      },
    ],
    [
      4,
      {
        sessionId: SES.deploy214,
        subject: { system: 'gitlab', ref: 'acme/payments-api!481', baseUrl: GITLAB },
        primary: true,
        active: true,
      },
    ],
    [
      5,
      {
        sessionId: SES.inc42,
        subject: { system: 'mp', ref: mockId('msg', 20), title: 'Thread in #inc-42-staging-disk', channelId: CHN.inc42 },
        primary: true,
        active: true,
      },
    ],
    [
      6,
      {
        sessionId: SES.pay123Reply,
        subject: { system: 'mp', ref: mockId('msg', 1), title: 'Thread in #billing', channelId: CHN.billing },
        primary: false,
        active: true,
      },
    ],
    [
      7,
      {
        sessionId: SES.pay140,
        subject: { system: 'linear', ref: 'PAY-140', title: 'Webhook retries give up too early' },
        primary: true,
        active: true,
      },
    ],
    [
      8,
      {
        sessionId: SES.pay131,
        subject: { system: 'gitlab', ref: 'acme/invoicing@pipeline/9001', baseUrl: GITLAB },
        primary: true,
        active: false,
      },
    ],
    [
      9,
      {
        sessionId: SES.inc42,
        subject: { system: 'slack', ref: 'C0TEST0001/1700000000.000100', channelName: 'general' },
        primary: false,
        active: true,
      },
    ],
    [
      10,
      {
        sessionId: SES.pay123,
        subject: { system: 'gitlab', ref: 'acme/payments-api@mp/refund-fix', baseUrl: GITLAB },
        primary: false,
        active: true,
      },
    ],
    [
      11,
      {
        sessionId: SES.deploy214,
        subject: { system: 'local-git', ref: 'portal/mp/fix-login', projectId: PRO.portal },
        primary: false,
        active: true,
      },
    ],
    [
      12,
      {
        sessionId: SES.pay140,
        subject: { system: 'zendesk', ref: 'SUP-88' },
        primary: false,
        active: true,
      },
    ],
  ]
  for (const [n, s] of subs) put<SubscriptionData>('subscription', SUB(n), s, { created: 90 })

  // ── chat ──
  const person = (id: string, name: string) => ({ type: 'person' as const, id, name })
  const bot = (id: string, name: string) => ({ type: 'employee' as const, id, name })
  const channelsData: [string, ChannelData, number][] = [
    [
      CHN.billing,
      {
        name: 'billing',
        topic: 'Billing questions, refunds and invoices',
        archived: false,
        contextId: SES.billingIntake,
        createdBy: { type: 'contact', id: CON.ana },
        members: [
          { type: 'employee', id: EMP.billing, label: 'Billing Bot' },
          { type: 'person', id: CON.ana, label: 'Ana Novak' },
          { type: 'person', id: CON.bob, label: 'Bob Smith' },
          { type: 'session', id: SES.pay123, label: '@billing-bot#pay-123-refund' },
        ],
      },
      60 * 24 * 60,
    ],
    [
      CHN.deploys,
      {
        name: 'deploys',
        topic: 'Deploy requests and status',
        archived: false,
        contextId: SES.deployCtx,
        createdBy: { type: 'contact', id: CON.bob },
        members: [
          { type: 'employee', id: EMP.infra, label: 'Infra Bot' },
          { type: 'person', id: CON.bob, label: 'Bob Smith' },
          { type: 'person', id: CON.dana, label: 'Dana Park' },
        ],
      },
      60 * 24 * 60,
    ],
    [
      CHN.access,
      {
        name: 'access-requests',
        topic: 'Ask for access to a system',
        archived: false,
        contextId: SES.accessCtx,
        createdBy: { type: 'contact', id: CON.dana },
        members: [{ type: 'employee', id: EMP.infra, label: 'Infra Bot' }],
      },
      60 * 24 * 60,
    ],
    [
      CHN.inc42,
      {
        name: 'inc-42-staging-disk',
        topic: 'INC-42: staging disk at 97%',
        archived: false,
        createdBy: { type: 'session', id: SES.inc42 },
        members: [
          { type: 'employee', id: EMP.infra, label: 'Infra Bot' },
          { type: 'session', id: SES.inc42, label: '@infra-bot#inc-42-disk' },
          { type: 'person', id: CON.bob, label: 'Bob Smith' },
        ],
      },
      24,
    ],
    [
      CHN.dmAna,
      {
        name: 'Ana Novak',
        dm: true,
        archived: false,
        createdBy: { type: 'contact', id: CON.ana },
        members: [
          { type: 'employee', id: EMP.billing, label: 'Billing Bot' },
          { type: 'person', id: CON.ana, label: 'Ana Novak' },
        ],
      },
      60 * 24 * 5,
    ],
  ]
  for (const [id, c, ago] of channelsData) put<ChannelData>('channel', id, c, { created: ago })
  const tagOf = (text: string): MessageData['tags'] => {
    const tags: MessageData['tags'] = []
    for (const m of text.matchAll(/@([a-z][a-z0-9-]*)(?:#([a-z0-9-]+))?/g)) {
      const name = m[1]!
      const empId = { 'billing-bot': EMP.billing, 'infra-bot': EMP.infra, 'support-bot': EMP.support }[name]
      const personId = { ana: CON.ana, bob: CON.bob, chen: CON.chen, dana: CON.dana }[name]
      if (empId && m[2]) {
        const s = sessions.find((x) => x.emp === empId && x.slug === m[2])
        tags.push({ type: 'session', id: s?.id ?? empId, text: m[0] })
      } else if (empId) tags.push({ type: 'employee', id: empId, text: m[0] })
      else if (personId) tags.push({ type: 'person', id: personId, text: m[0] })
    }
    return tags
  }
  const msg = (
    n: number,
    channelId: string,
    threadId: number | null,
    author: MessageData['author'],
    text: string,
    ago: number,
    extra: Partial<MessageData> = {},
  ) =>
    put<MessageData>(
      'message',
      mockId('msg', n),
      {
        channelId,
        threadId: threadId === null ? null : mockId('msg', threadId),
        author,
        text,
        tags: tagOf(text),
        mentions: [],
        ...extra,
      },
      { created: ago },
    )
  msg(
    1,
    CHN.billing,
    null,
    person(CON.ana, 'Ana Novak'),
    `@billing-bot a customer was charged twice for INV-1002 on Sep 27. Ticket is PAY-123, [[project:${PRO.payments}|Payments API]].`,
    97,
    { replyCount: 4, lastReplyAt: at(16), sessionId: SES.pay123 },
  )
  msg(
    2,
    CHN.billing,
    1,
    bot(EMP.billing, 'Billing Bot'),
    'On it. Tracking this in @billing-bot#pay-123-refund; I will check every invoice on the account.',
    89,
  )
  msg(
    3,
    CHN.billing,
    1,
    bot(EMP.billing, 'Billing Bot'),
    'Found it: two charges of $412.00, two seconds apart, with different idempotency keys. A client retry created a new key.\n\n@ana can you approve a refund of **$412.00**? It is above the $250 limit, so it needs you.',
    18,
  )
  msg(
    4,
    CHN.billing,
    1,
    person(CON.bob, 'Bob Smith'),
    'Same retry bug as PAY-140? The webhook worker also generates a fresh key per attempt.',
    17,
  )
  msg(
    5,
    CHN.billing,
    1,
    bot(EMP.billing, 'Billing Bot'),
    `Looks like it. Linked the two: [[session:${SES.pay140}|PAY-140: webhook retries]].`,
    16,
  )
  msg(
    6,
    CHN.billing,
    null,
    person(CON.bob, 'Bob Smith'),
    'Heads up: provider webhooks were delayed about 20 minutes this morning.',
    60 * 5,
    { replyCount: 1, lastReplyAt: at(60 * 5 - 2) },
  )
  msg(
    7,
    CHN.billing,
    6,
    bot(EMP.billing, 'Billing Bot'),
    'Noted in PAY-140 as context. No action needed on our side.',
    60 * 5 - 2,
  )
  msg(8, CHN.billing, null, person(CON.eli, 'Eli Brown'), 'Is the September billing run on track for Oct 1?', 60 * 3, {
    replyCount: 1,
    lastReplyAt: at(60 * 3 - 1),
  })
  msg(
    9,
    CHN.billing,
    8,
    bot(EMP.billing, 'Billing Bot'),
    'Yes. The rounding fix from PAY-131 is merged, and the dry run on staging matched to the cent.',
    60 * 3 - 1,
  )
  msg(10, CHN.deploys, null, person(CON.bob, 'Bob Smith'), '@infra-bot please deploy payments-api v2.14', 15, {
    replyCount: 2,
    lastReplyAt: at(13),
    sessionId: SES.deploy214,
  })
  msg(
    11,
    CHN.deploys,
    10,
    bot(EMP.infra, 'Infra Bot'),
    'Queued as @infra-bot#deploy-payments-2-14. CI on PR #481 is red (integration), waiting for it.',
    14,
  )
  msg(12, CHN.deploys, 10, person(CON.dana, 'Dana Park'), 'Approved once CI is green.', 13)
  msg(
    20,
    CHN.inc42,
    null,
    bot(EMP.infra, 'Infra Bot'),
    'Staging disk on staging-eu-1 is at 97%. Postgres data is 212G, Docker 61G. Looking at WAL retention next. @bob FYI',
    24,
    { replyCount: 1, lastReplyAt: at(20), sessionId: SES.inc42 },
  )
  msg(
    21,
    CHN.inc42,
    20,
    person(CON.bob, 'Bob Smith'),
    'Probably the replication slot from last week’s test. Do not drop anything without asking.',
    20,
  )
  msg(30, CHN.dmAna, null, person(CON.ana, 'Ana Novak'), 'Can you summarise refunds this month?', 60 * 26, { replyCount: 0 })
  msg(
    31,
    CHN.dmAna,
    null,
    bot(EMP.billing, 'Billing Bot'),
    'September so far: 14 refunds, $2,318.40 total, 2 above $250 (both approved by you). The largest was $640.00 for INV-0977.\n\n— BB',
    60 * 26 - 1,
  )
  msg(
    40,
    CHN.access,
    null,
    person(CON.chen, 'Chen Li'),
    '@infra-bot I need read access to the staging logs dashboard for SUP-88.',
    60 * 29,
    { replyCount: 1, lastReplyAt: at(60 * 28) },
  )
  msg(41, CHN.access, 40, bot(EMP.infra, 'Infra Bot'), 'Asked @dana for approval, per the access request procedure.', 60 * 28)
  // The October billing run (SES.chatRun): its history shows these as chat.
  const runSession = { type: 'session' as const, id: SES.chatRun, name: '@billing-bot#chat-billing-run' }
  msg(
    50,
    CHN.billing,
    null,
    person(CON.eli, 'Eli Brown'),
    '@billing-bot is the **October** billing run on track? I need it for the board pack on Friday.',
    30,
    {
      replyCount: 3,
      lastReplyAt: at(22),
      sessionId: SES.chatRun,
      reactions: { '👀': [{ kind: 'session', id: SES.chatRun }], '🙏': [{ kind: 'contact', id: CON.ana }] },
    },
  )
  msg(
    51,
    CHN.billing,
    50,
    runSession,
    'On track: **1,204 of 1,205** invoices went out. The one that failed is `INV-2207` (card expired); the customer has been emailed.\n\n| Step | Status |\n|---|---|\n| Draft | done |\n| Charge | 99.9% |\n| Email | done |',
    26,
    { reactions: { '✅': [{ kind: 'contact', id: CON.eli }] } },
  )
  msg(
    52,
    CHN.billing,
    50,
    { type: 'person', id: CON.eli, name: "Eli's laptop agent", agentFor: 'Eli Brown' },
    'Thanks. Can you attach the refunds chart too?',
    24,
  )
  msg(53, CHN.billing, 50, runSession, "Here it is: this month's refunds by week.", 22)
  msg(
    54,
    CHN.dmAna,
    null,
    person(CON.ana, 'Ana Novak'),
    'Can the board pack also list refunds over $250? _Only the totals_, no customer names.',
    17,
    {
      replyCount: 1,
      lastReplyAt: at(15),
    },
  )
  msg(
    55,
    CHN.dmAna,
    54,
    runSession,
    `Yes: added a **Refunds over $250** section with totals only (2 this month, $1,052.00). See [[session:${SES.chatRun}|the run]].`,
    15,
  )
  msg(56, CHN.billing, null, person(CON.bob, 'Bob Smith'), 'anyone else seeing slow invoice emails?', 12)

  // ── limits ──
  put<LimitData>('limit', mockId('lim', 1), {
    target: { type: 'employee', id: EMP.billing },
    maxTokens: 8_000_000,
    period: 'day',
    maxConcurrentSessions: 12,
  })
  put<LimitData>('limit', mockId('lim', 2), {
    target: { type: 'contact', id: CON.chen },
    maxTokens: 1_000_000,
    period: 'day',
  })
  put<LimitData>('limit', mockId('lim', 3), { target: { type: 'global' }, maxTokens: 30_000_000, period: 'day' })

  // ── usage: two weeks, hourly ──
  const rand = rng(42)
  const models: Record<string, string[]> = {
    [EMP.billing]: ['kimi-k2-7-code', 'kimi-k2-7-code', 'kimi-k2-7-code', 'k3'],
    [EMP.infra]: ['k3', 'k3', 'kimi-k2-7-code'],
    [EMP.support]: ['kimi-for-coding-highspeed', 'kimi-for-coding-highspeed', 'kimi-k2-7-code'],
  }
  const toolsBy: Record<string, string[]> = {
    [EMP.billing]: [
      'billing.list_charges',
      'mcp.linear.get_issue',
      'sessions.fork',
      'chat.post',
      'docs.read',
      'billing.get_invoice',
    ],
    [EMP.infra]: ['containers.exec', 'containers.run', 'git.read', 'chat.post'],
    [EMP.support]: ['mcp.zendesk.get_ticket', 'docs.read', 'chat.post'],
  }
  const price: Record<string, [number, number, number]> = {
    'kimi-k2-7-code': [0.6, 0.15, 2.5],
    k3: [1.2, 0.3, 5],
    'kimi-for-coding-highspeed': [0.3, 0.08, 1.2],
  }
  const runsBySession = new Map<string, string[]>()
  for (const r of runs) runsBySession.set(r.session, [...(runsBySession.get(r.session) ?? []), r.id])
  const sessionsBy: Record<string, SessionSpec[]> = {}
  for (const s of sessions) (sessionsBy[s.emp] ??= []).push(s)
  const projectOf: Record<string, string> = { [EMP.billing]: PRO.payments, [EMP.infra]: PRO.platform, [EMP.support]: PRO.portal }
  const requesterOf: Record<string, string> = { [EMP.billing]: CON.ana, [EMP.infra]: CON.bob, [EMP.support]: CON.chen }
  const scale: Record<string, number> = { [EMP.billing]: 1, [EMP.infra]: 0.7, [EMP.support]: 0.4 }
  const hours = 14 * 24
  for (let h = hours; h >= 0; h--) {
    const t = base - h * 3_600_000
    const hour = new Date(t).getUTCHours()
    const day = new Date(t).getUTCDay()
    const work = hour >= 7 && hour <= 18 ? 1 : 0.2
    const weekend = day === 0 || day === 6 ? 0.35 : 1
    for (const emp of [EMP.billing, EMP.infra, EMP.support]) {
      const calls = Math.round(rand() * 4 * work * weekend * scale[emp]! + (rand() < 0.3 ? 1 : 0))
      for (let c = 0; c < calls; c++) {
        // only sessions that existed at the time
        const list = sessionsBy[emp]!.filter((x) => base - x.created * 60_000 <= t)
        if (!list.length) continue
        const s = list[Math.floor(rand() * list.length)]!
        const model = models[emp]![Math.floor(rand() * models[emp]!.length)]!
        const input = Math.round(8_000 + rand() * 38_000)
        const cached = Math.round(input * (0.55 + rand() * 0.4))
        const output = Math.round(200 + rand() * 2_400)
        const reasoning = Math.round(output * (0.2 + rand() * 0.5))
        const [pi, pc, po] = price[model]!
        const cost = ((input - cached) * pi + cached * pc + output * po) / 1_000_000
        db.usage.push({
          runId: runsBySession.get(s.id)?.[0] ?? RUN.r1,
          sessionId: s.id,
          rootSessionId: s.rootId,
          employeeId: emp,
          projectId: projectOf[emp],
          requesterId: requesterOf[emp],
          ...(s.meta?.procedure ? { templateId: String(s.meta.procedure) } : {}),
          model,
          tool: toolsBy[emp]![Math.floor(rand() * toolsBy[emp]!.length)],
          input,
          output,
          cached,
          reasoning,
          cost,
          at: new Date(t - Math.floor(rand() * 3_600_000)).toISOString(),
        })
      }
    }
  }
  // make sure the live sessions have usage in the last hour
  for (const [sid, emp, n] of [
    [SES.pay123, EMP.billing, 8],
    [SES.inv1002, EMP.billing, 2],
    [SES.inc42, EMP.infra, 5],
    [SES.pay140, EMP.billing, 12],
  ] as const) {
    for (let i = 0; i < n; i++) {
      const input = 20_000 + i * 900
      db.usage.push({
        runId: runsBySession.get(sid)!.at(-1)!,
        sessionId: sid,
        rootSessionId: sessionOf(sid).rootId,
        employeeId: emp,
        projectId: projectOf[emp],
        requesterId: requesterOf[emp],
        model: emp === EMP.infra ? 'k3' : 'kimi-k2-7-code',
        tool: toolsBy[emp]![i % toolsBy[emp]!.length],
        input,
        output: 180 + i * 20,
        cached: input - 800,
        reasoning: 90,
        cost: ((800 * 0.6 + (input - 800) * 0.15 + (180 + i * 20) * 2.5) / 1_000_000) * (emp === EMP.infra ? 2 : 1),
        at: at(40 - i * 3),
      })
    }
  }
  db.usage.sort((a, b) => a.at.localeCompare(b.at))

  // ── files ──
  const file = (emp: string, path: string, content: string, ago: number) => {
    if (!db.files.has(emp)) db.files.set(emp, new Map())
    db.files.get(emp)!.set(path, { path, content, version: 1, updatedAt: at(ago) })
  }
  file(
    EMP.billing,
    '/notes/pay-123.md',
    '# PAY-123 notes\n\n- ch_example_1 and ch_example_2, 2s apart\n- keys INV-1002-1 / INV-1002-2\n- ask Ana before refunding\n',
    40,
  )
  file(
    EMP.billing,
    '/notes/retry-keys.md',
    '# Retry keys\n\nBoth the checkout client and the webhook worker create a new idempotency key per attempt. They should reuse the first one.\n',
    16,
  )
  file(
    EMP.billing,
    '/drafts/pay-123-reply.md',
    'Hi,\n\nThank you for your patience. We found a duplicate charge of $412.00 on INV-1002 and have refunded it. It will show on your statement within 5–10 business days.\n\nBest regards,\nBilling Bot (AI) at Example Corp\n',
    18,
  )
  file(
    EMP.billing,
    '/exports/refunds-2026-09.csv',
    'invoice,amount,approved_by\nINV-0977,640.00,ana@example.com\nINV-0981,58.20,\nINV-0990,120.00,\n',
    60 * 26,
  )
  file(
    EMP.billing,
    '/shared/infra-bot/staging-runbook.md',
    '# Staging runbook (shared by Infra Bot, read-only)\n\n- Environments live for 2 hours unless extended.\n',
    60 * 24,
  )
  // An image (shown inline, with a thumbnail in the list) and an SVG (shown as text: it can carry scripts).
  const chart =
    'iVBORw0KGgoAAAANSUhEUgAAAAwAAAAICAIAAABChommAAAAI0lEQVR42mPgFxAkiBjwyMVlXQIi0hXBhainCJPBgEeONEUAxWNCFUcS0jMAAAAASUVORK5CYII='
  db.files.get(EMP.billing)!.set('/exports/refunds-chart.png', {
    path: '/exports/refunds-chart.png',
    content: chart,
    encoding: 'base64',
    size: 92,
    version: 1,
    updatedAt: at(60 * 25),
  })
  db.files.get(EMP.billing)!.set('/exports/payouts-week-49.png', {
    path: '/exports/payouts-week-49.png',
    content: PAYOUT_CHART,
    encoding: 'base64',
    size: Math.floor((PAYOUT_CHART.length * 3) / 4),
    version: 1,
    updatedAt: at(180),
  })
  file(
    EMP.billing,
    '/exports/badge.svg',
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="7" fill="#5e6ad2"/></svg>\n',
    60 * 25,
  )
  // Files of many kinds, for the viewer: code, data, a log, a PDF and an archive.
  file(
    EMP.billing,
    '/scripts/retry-key.ts',
    `import { randomUUID } from 'node:crypto'

/** One idempotency key per request, reused by every retry of it. */
export function retryKey(invoice: string, attempt: number, first?: string): string {
  if (attempt > 1 && first) return first
  return \`\${invoice}-\${randomUUID()}\`
}

const MAX_ATTEMPTS = 3

export async function charge(invoice: string, amount: number): Promise<{ id: string; status: 'ok' | 'failed' }> {
  let key: string | undefined
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    key = retryKey(invoice, attempt, key)
    const res = await fetch('https://pay.example.com/charges', {
      method: 'POST',
      headers: { 'Idempotency-Key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ invoice, amount }),
    })
    if (res.ok) return { id: (await res.json()).id, status: 'ok' }
  }
  return { id: '', status: 'failed' }
}
`,
    30,
  )
  file(
    EMP.billing,
    '/scripts/reconcile.py',
    `#!/usr/bin/env python3
"""Matches refunds to charges and prints the ones without a match."""
import csv
import sys


def main(path: str) -> int:
    unmatched = 0
    with open(path, newline="") as f:
        for row in csv.DictReader(f):
            if not row["approved_by"]:
                print(f"{row['invoice']}: no approver ({row['amount']})")
                unmatched += 1
    return 1 if unmatched else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
`,
    32,
  )
  file(
    EMP.billing,
    '/exports/charges.json',
    JSON.stringify({
      generatedAt: '2026-11-30T09:00:00Z',
      currency: 'USD',
      total: 1230.7,
      charges: [
        { id: 'ch_example_1', invoice: 'INV-1002', amount: 412, refunded: true, tags: ['duplicate'] },
        { id: 'ch_example_2', invoice: 'INV-1002', amount: 412, refunded: false, tags: [] },
        {
          id: 'ch_example_3',
          invoice: 'INV-1007',
          amount: 95.5,
          refunded: false,
          tags: ['card'],
          meta: { retries: 2, last: null },
        },
      ],
    }),
    50,
  )
  file(
    EMP.billing,
    '/exports/payouts.tsv',
    'week\tpayouts\tfees\tnet\n2026-W44\t18,240.00\t312.10\t17,927.90\n2026-W45\t21,005.50\t355.80\t20,649.70\n2026-W46\t9,870.00\t170.25\t9,699.75\n2026-W47\t24,410.00\t401.00\t24,009.00\n',
    55,
  )
  file(
    EMP.billing,
    '/logs/webhook-worker.log',
    Array.from(
      { length: 40 },
      (_, i) =>
        `2026-11-30T09:${String(i).padStart(2, '0')}:12Z ${i % 9 === 4 ? 'WARN' : 'INFO'} webhook-worker ${i % 9 === 4 ? `retrying evt_example_${i} (attempt 2)` : `delivered evt_example_${i} in ${40 + ((i * 37) % 90)}ms`}`,
    ).join('\n'),
    70,
  )
  file(
    EMP.billing,
    '/notes/index.md',
    '# Notes\n\n- [PAY-123 notes](pay-123.md)\n- [Retry keys](./retry-keys.md)\n- The reconcile script: [reconcile.py](../scripts/reconcile.py)\n\n```ts\nconst key = retryKey(invoice, attempt, first)\n```\n',
    10,
  )
  const pdf =
    '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/MediaBox[0 0 300 144]/Parent 2 0 R/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj 4 0 obj<</Length 58>>stream\nBT /F1 18 Tf 30 80 Td (Refunds, September 2026) Tj ET\nendstream endobj 5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n'
  db.files.get(EMP.billing)!.set('/exports/refunds-2026-09.pdf', {
    path: '/exports/refunds-2026-09.pdf',
    content: btoa(pdf),
    encoding: 'base64',
    size: pdf.length,
    version: 1,
    updatedAt: at(60 * 25),
  })
  db.files.get(EMP.billing)!.set('/exports/statements.zip', {
    path: '/exports/statements.zip',
    content: btoa('PK\u0003\u0004\u0014\u0000\u0000\u0000\u0008\u0000'),
    encoding: 'base64',
    size: 48_213,
    version: 1,
    updatedAt: at(60 * 27),
  })
  // An export people needed briefly: under /tmp, so it expires.
  file(EMP.billing, '/tmp/open-invoices.csv', 'invoice,amount\nINV-1002,412.00\nINV-1007,95.50\n', 60 * 24 * 4)
  file(EMP.infra, '/notes/inc-42.md', '# INC-42\n\n- /var/lib/postgresql 212G\n- check replication slots\n', 20)
  file(
    EMP.infra,
    '/runbooks/staging-runbook.md',
    '# Staging runbook\n\n- Environments live for 2 hours unless extended.\n',
    60 * 24,
  )
  file(EMP.support, '/notes/sso.md', '# SSO notes\n\nCustomers on the old IdP need to re-link.\n', 60 * 30)

  // ── keys pasted into messages (names only) ──
  db.capturedSecrets = [
    {
      id: mockId('cps', 1),
      name: 'OPENAI_API_KEY',
      status: 'pending',
      employeeId: EMP.billing,
      employeeName: 'Billing',
      contactId: CON.ana,
      contactName: 'Ana',
      detected: 'openai',
      source: 'integration:slack',
      shared: false,
      createdAt: at(35),
    },
    {
      id: mockId('cps', 2),
      name: 'API_TOKEN',
      status: 'pending',
      employeeId: null,
      contactId: CON.bob,
      contactName: 'Bob',
      detected: 'generic',
      source: 'chat',
      shared: true,
      createdAt: at(60 * 5),
    },
  ]

  // ── secrets (names only) ──
  db.secrets = [
    {
      name: 'LINEAR_TOKEN',
      scope: { type: 'employee', id: EMP.billing },
      createdAt: at(60 * 24 * 30),
      updatedAt: at(60 * 24 * 30),
      lastUsedAt: at(12),
      uses: 412,
    },
    {
      name: 'LINEAR_TOKEN',
      scope: { type: 'employee', id: EMP.infra },
      createdAt: at(60 * 24 * 30),
      updatedAt: at(60 * 24 * 12),
      lastUsedAt: at(26),
      uses: 98,
    },
    {
      name: 'SLACK_BOT_TOKEN',
      scope: { type: 'global' },
      createdAt: at(60 * 24 * 60),
      updatedAt: at(60 * 24 * 60),
      lastUsedAt: at(44),
      uses: 1804,
    },
    {
      name: 'GITHUB_DEPLOY_KEY',
      scope: { type: 'project', id: PRO.payments },
      createdAt: at(60 * 24 * 40),
      updatedAt: at(60 * 24 * 40),
      lastUsedAt: at(60 * 23),
      uses: 37,
    },
    {
      name: 'STAGING_DB_URL',
      scope: { type: 'tool', id: 'containers.run' },
      createdAt: at(60 * 24 * 40),
      updatedAt: at(60 * 24 * 3),
      lastUsedAt: at(60 * 6),
      uses: 12,
    },
    {
      name: 'NPM_TOKEN',
      scope: { type: 'global' },
      createdAt: at(60 * 24 * 15),
      updatedAt: at(60 * 24 * 15),
      lastUsedAt: at(60 * 3),
      uses: 64,
    },
    {
      name: 'GITLAB_TOKEN',
      scope: { type: 'employee', id: EMP.infra },
      createdAt: at(60 * 24 * 50),
      updatedAt: at(60 * 24 * 50),
      lastUsedAt: at(9),
      uses: 2210,
    },
    {
      name: 'SLACK_SIGNING_SECRET',
      scope: { type: 'employee', id: EMP.billing },
      createdAt: at(60 * 24 * 60),
      updatedAt: at(60 * 24 * 60),
      lastUsedAt: at(3),
      uses: 5120,
    },
    {
      name: 'MCP_DOCS_TOKEN',
      scope: { type: 'global' },
      createdAt: at(60 * 24 * 9),
      updatedAt: at(60 * 24 * 9),
      lastUsedAt: at(60 * 2),
      uses: 41,
    },
    {
      name: 'SLACK_WEBHOOK_URL',
      scope: { type: 'global' },
      createdAt: at(60 * 24 * 6),
      updatedAt: at(60 * 24 * 6),
      lastUsedAt: at(30),
      uses: 88,
    },
    {
      name: 'ZENDESK_API_KEY',
      scope: { type: 'employee', id: EMP.support },
      createdAt: at(60 * 24 * 20),
      updatedAt: at(60 * 24 * 20),
      uses: 0,
    },
  ]

  // ── inbox ──
  db.inbox = [
    {
      id: 'inb_1',
      type: 'approval',
      title: 'Approve refund of $412.00 for PAY-123',
      detail: 'Billing Bot is waiting on you in #billing',
      at: at(18),
      read: false,
      sessionId: SES.pay123Reply,
      runId: RUN.r6,
      channelId: CHN.billing,
      threadId: mockId('msg', 1),
      employee: { id: EMP.billing, name: 'Billing Bot' },
    },
    {
      id: 'inb_2',
      type: 'paused_run',
      title: 'PAY-140: webhook retries paused',
      detail: 'Token limit per run reached (120k of 120k)',
      at: at(60 * 5),
      read: false,
      sessionId: SES.pay140,
      runId: RUN.r8,
      employee: { id: EMP.billing, name: 'Billing Bot' },
    },
    {
      id: 'inb_3',
      type: 'mention',
      title: 'Infra Bot mentioned you in #inc-42-staging-disk',
      detail: 'Staging disk on staging-eu-1 is at 97%…',
      at: at(24),
      read: false,
      sessionId: SES.inc42,
      channelId: CHN.inc42,
      threadId: mockId('msg', 20),
      employee: { id: EMP.infra, name: 'Infra Bot' },
    },
    {
      id: 'inb_4',
      type: 'review',
      title: 'Review requested: reply to the customer on PAY-123',
      detail: 'Checklist item needs a fresh-context review',
      at: at(9),
      read: true,
      sessionId: SES.pay123,
      employee: { id: EMP.billing, name: 'Billing Bot' },
    },
    {
      id: 'inb_5',
      type: 'limit',
      title: 'Billing Bot at 80% of its daily budget',
      detail: '$16.10 of $20.00 today',
      at: at(60 * 2),
      read: true,
      employee: { id: EMP.billing, name: 'Billing Bot' },
    },
    {
      id: 'inb_6',
      type: 'mention',
      title: 'Infra Bot asked Dana for approval in #access-requests',
      detail: 'Read access to the staging logs dashboard for Chen',
      at: at(60 * 28),
      read: true,
      channelId: CHN.access,
      threadId: mockId('msg', 40),
      employee: { id: EMP.infra, name: 'Infra Bot' },
    },
  ]

  void [bi1, bi2, rc1, p10, p11, ro1]
  seedProcedures(db, at)
  seedListSessions(db, at)
  seedKnowledge(db, at)
  return db
}

const PREVIEW_SUBJECTS = [
  'Show the refunded amount on the invoice page',
  'Disable the refund button while a refund is pending',
  'Explain partial refunds in the tooltip',
]

/**
 * Moves the demo environment's checkout to a new commit, as an employee committing would, and
 * returns what the server would announce as `preview.commit`. Null when the session has no preview.
 */
export function advancePreviewCommit(
  db: MockDb,
  sessionId: string,
): { sessionId: string; envId: string; sha: string; subject: string; repo: string } | null {
  const rec = db.records.get('session')?.get(sessionId)
  const meta = (rec?.data as { meta?: Record<string, Json> } | undefined)?.meta
  const env = meta?.env as { id?: string } | undefined
  const wt = (meta?.worktrees as { key: string }[] | undefined)?.[0]
  if (!rec || !meta || !env?.id || !wt) return null
  const n = ++db.seq
  const sha = Array.from({ length: 40 }, (_, i) => ((n * 7 + i * 13) % 16).toString(16)).join('')
  const subject = PREVIEW_SUBJECTS[n % PREVIEW_SUBJECTS.length]!
  const worktrees = [{ ...wt, head: sha, headSubject: subject }]
  rec.data = { ...rec.data, meta: { ...meta, worktrees } }
  return { sessionId, envId: env.id, sha, subject, repo: wt.key }
}
