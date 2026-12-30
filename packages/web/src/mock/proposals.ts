import {
  type ApiRecord,
  ApiRequestError,
  type CreatedEmployee,
  type CreateEmployeeBody,
  type CreateSkillBody,
  type EmployeePresetInfo,
  type EmployeeSetup,
  type MemoryCleanupEdit,
  type MemoryCleanupPayload,
  type InstallSkillBody,
  type ProposalDetail,
  type ProposalsApi,
  type ProposalState,
  type ProposalSummary,
  type SkillDetail,
  type SkillLearnPayload,
} from '@mp/api'
import { CHN, CON, EMP, type MockDb, mockId, PRO } from './data.ts'
import { MOCK_HK_RUN } from './housekeeping.ts'
import { MOCK_MEM } from './data.ts'

/**
 * Proposals for the mock API (the server: packages/server/src/proposals): a pending new employee an HR
 * employee drafted for Ana, with items held for an admin, a pending change, and a rejected one.
 */

export interface MockProposalsHelpers {
  db: MockDb
  iso(): string
  delay<T>(v: T): Promise<T>
  get<T>(kind: string, id: string): ApiRecord<T> | undefined
  createEmployee(body: CreateEmployeeBody): Promise<CreatedEmployee>
  /** Who is signed in, as the server's guard sees it: members see only the proposals they asked for. */
  whoami?(): Promise<{ contactId: string; access: string }>
  /** Installs a public skill (`skill.install` approvals). */
  installSkill(body: InstallSkillBody): Promise<SkillDetail>
  /** Adds a skill (`skill.learn` approvals). */
  createSkill(body: CreateSkillBody): Promise<SkillDetail>
}

/** The HR employee that drafted them (no record of its own in the mock data). */
export const MOCK_HR = { id: mockId('emp', 'H1'), name: 'HR' }
export const PRP = {
  goals: mockId('prp', 1),
  billingChange: mockId('prp', 2),
  standup: mockId('prp', 3),
  lunchSkill: mockId('prp', 4),
  cleanup: mockId('prp', 5),
  learned: mockId('prp', 6),
}

/** The built-in presets, as the server lists them (packages/stdlib/src/employee-presets.ts). */
export const MOCK_PRESETS: EmployeePresetInfo[] = [
  {
    id: 'hr',
    label: 'HR',
    about: 'Sets up new employees, and changes to existing ones, through conversation. An admin approves every proposal.',
    name: 'HR',
    handle: 'hr',
    role: 'HR: sets up AI employees',
    description:
      'Interviews people who want a new AI employee, or a change to one, drafts the full setup, shows it back in plain language and proposes it for an admin to approve.',
    personality: 'Warm, curious and brief. Asks one thing at a time and repeats back what it heard.',
    instructions:
      'You are HR: you set up new AI employees, and changes to existing ones, for the people who ask. Interview them, draft the whole setup, show it back in plain language, then propose it. An admin approves.',
    toolAllow: ['chat.reply', 'chat.post', 'chat.read', 'memory.*', 'schedule.*', 'sessions.*', 'employees.*', 'proposals.*'],
    toolDeny: [],
  },
]

const ago = (db: MockDb, minutes: number) => new Date(db.now() - minutes * 60_000).toISOString()

function seed(db: MockDb): ProposalDetail[] {
  const base = {
    requester: { id: CON.ana, name: 'Ana Novak' },
    requesterAccess: 'member' as const,
    proposedBy: { employee: MOCK_HR, sessionId: mockId('ses', 'H1') },
    names: {
      [PRO.payments]: 'Payments',
      [PRO.platform]: 'Platform',
      [CHN.billing]: '#billing',
      [CHN.deploys]: '#deploys',
    },
  }
  return [
    {
      ...base,
      id: PRP.goals,
      type: 'employee.new',
      state: 'pending',
      title: 'New employee: Goal Coach',
      summary:
        'A goal coach for anyone who wants one: it keeps each person’s goals in its own notes, checks in every Monday with people who opted in, and answers “how am I doing” with a short summary. No code tools.',
      createdAt: ago(db, 42),
      updatedAt: ago(db, 42),
      payload: {
        name: 'Goal Coach',
        handle: 'goal-coach',
        role: 'Goal coach',
        description: 'Helps people set goals, checks in weekly with those who opt in, and summarises progress on request.',
        personality: 'Encouraging and brief. Celebrates small wins.',
        instructions:
          'You help each person keep track of their own goals. Remember each person’s goals and check-ins as memories about them, visible to them only. Every Monday, DM each person who opted in and ask how their goals went. When someone asks “how am I doing”, summarise their goals and the last check-ins in a few lines.',
        toolAllow: ['chat.reply', 'chat.post', 'chat.read', 'memory.*', 'schedule.*', 'sessions.*', 'time.*'],
        toolDeny: [],
        projects: [PRO.payments],
        channels: [CHN.billing],
        schedules: [
          {
            instruction: 'DM each person who opted in to weekly check-ins and ask how their goals went this week.',
            every: 'monday at 09:00',
            timezone: 'Europe/Belgrade',
          },
        ],
        integrations: ['slack'],
      },
      held: [
        {
          field: 'toolAllow',
          value: ['mcp.slack.*'],
          reason: 'only an admin grants code, environments, automation, integrations, the HR tools and wildcards',
        },
        {
          field: 'projects',
          value: [PRO.platform],
          reason: "the requester doesn't work on these projects; an admin may add them",
        },
        { field: 'limits', value: { maxCostUsdPerDay: 2 }, reason: 'only an admin sets limits' },
      ],
      heldCount: 3,
    },
    {
      ...base,
      id: PRP.billingChange,
      type: 'employee.change',
      state: 'pending',
      title: 'Change to Billing Bot',
      summary: 'Billing Bot also answers questions about refunds, and posts a Friday summary in #billing.',
      createdAt: ago(db, 180),
      updatedAt: ago(db, 180),
      target: { kind: 'employee', id: EMP.billing, name: 'Billing Bot' },
      payload: {
        instructions: 'Answer refund questions too, and follow the refund procedure.',
        schedules: [
          {
            instruction: 'Post a summary of the week’s billing questions in #billing.',
            every: 'friday at 16:00',
            channel: 'billing',
          },
        ],
      },
      current: { instructions: 'Handle billing bugs and invoice questions.', toolAllow: ['**'], toolDeny: [] },
      held: [],
      heldCount: 0,
    },
    {
      ...base,
      requester: { id: CON.bob, name: 'Bob Smith' },
      id: PRP.standup,
      type: 'employee.new',
      state: 'rejected',
      title: 'New employee: Standup Bot',
      summary: 'Collects standup notes every morning.',
      createdAt: ago(db, 60 * 26),
      updatedAt: ago(db, 60 * 25),
      payload: { name: 'Standup Bot', role: 'Standups', toolAllow: ['chat.*'] },
      held: [],
      heldCount: 0,
      note: 'Teams run their own standups; let’s not add a bot for it.',
      decidedBy: { id: CON.ana, name: 'Ana Novak' },
      decidedAt: ago(db, 60 * 25),
    },
    {
      ...base,
      proposedBy: { employee: { id: EMP.billing, name: 'Billing Bot' }, sessionId: mockId('ses', 'H2') },
      id: PRP.lunchSkill,
      type: 'skill.install',
      state: 'pending',
      title: 'Install skill: lunch-order',
      summary: 'Ana asked for help with the Friday lunch order; this public skill covers it.',
      createdAt: ago(db, 90),
      updatedAt: ago(db, 90),
      payload: {},
      skill: {
        id: 'example-org/agent-skills@main/lunch-order',
        repo: 'example-org/agent-skills',
        path: 'lunch-order',
        ref: 'main',
        url: 'https://github.com/example-org/agent-skills/tree/main/lunch-order',
        name: 'lunch-order',
        description: 'Collect lunch orders in a thread and send one list to the place.',
        project: null,
        reason: 'We order lunch together on Fridays and someone always collects it by hand.',
      },
      held: [],
      heldCount: 0,
    },
    // What the weekly review learned from Support Bot's corrections.
    {
      id: PRP.learned,
      type: 'skill.learn',
      state: 'pending',
      title: 'New skill: suggest-a-place',
      summary: 'It named a lunch place that was closed that day. This adds a check of the opening hours.',
      createdAt: ago(db, 10 * 60),
      updatedAt: ago(db, 10 * 60),
      requester: { id: CON.supportBot, name: 'Support Bot' },
      requesterAccess: 'admin',
      proposedBy: { employee: { id: EMP.support, name: 'Support Bot' }, sessionId: '', system: 'housekeeping' },
      payload: learnedPayload as unknown as EmployeeSetup,
      skillLearn: { project: null },
      held: [],
      heldCount: 0,
      names: {},
    },
    // Dreaming's cleanup for Support Bot: an over-broad rule it won't archive without an admin.
    {
      id: PRP.cleanup,
      type: 'memory.cleanup',
      state: 'pending',
      title: 'Memory cleanup for Support Bot: 1 change',
      summary:
        'Dreaming reviewed Support Bot’s memories and found 1 thing it won’t change without an admin: rules that limit what it does, conflicts and calls it isn’t sure of. Keep the edits you agree with and approve.',
      createdAt: ago(db, 9 * 60),
      updatedAt: ago(db, 9 * 60),
      requester: { id: CON.supportBot, name: 'Support Bot' },
      requesterAccess: 'admin',
      proposedBy: { employee: { id: EMP.support, name: 'Support Bot' }, sessionId: '', system: 'dreaming' },
      target: { kind: 'employee', id: EMP.support, name: 'Support Bot' },
      payload: { employeeId: EMP.support, runId: MOCK_HK_RUN.dreaming, edits: [cleanupEdit] } as unknown as EmployeeSetup,
      memoryCleanup: {
        edits: [cleanupEdit],
        memories: {
          [MOCK_MEM.overbroad]: {
            summary: 'Never answer billing questions in #support.',
            content: 'Someone said “billing has its own channel” once in a thread.',
            kind: 'feedback',
            archived: false,
            updatedAt: ago(db, 5 * 24 * 60),
          },
        },
      },
      held: [],
      heldCount: 0,
      names: {},
    },
  ]
}

/** The one edit of the mock cleanup proposal. */
const learnedPayload: SkillLearnPayload = {
  employeeId: EMP.support,
  runId: MOCK_HK_RUN.review,
  op: 'create',
  name: 'suggest-a-place',
  description: 'Suggesting somewhere to eat.',
  whenToUse: 'Someone asks where to eat.',
  body: '## Before you name a place\n\n1. Look up its opening hours for that day.\n2. Say which day you checked.',
  scope: { type: 'company' },
  reason: 'It named a lunch place that was closed that day. This adds a check of the opening hours.',
  evidence: [
    {
      text: 'said it was wrong or incomplete',
      quote: 'That place is closed on Mondays.',
      where: '#lunch',
      at: '2026-01-05T11:00:00.000Z',
    },
  ],
}

const cleanupEdit: MemoryCleanupEdit = {
  op: 'archive',
  memoryId: MOCK_MEM.overbroad,
  finding: 'overbroad',
  reason:
    'reads as a standing rule to stay silent or drop part of the role; feedback is kept as what was said, where and by whom, and only standing instructions set the role',
  confidence: 'medium',
}

const fail = (status: number, code: 'not_found' | 'validation' | 'conflict' | 'denied', message: string) =>
  Promise.reject(new ApiRequestError(status, code, message))

const summaryOf = (p: ProposalDetail): ProposalSummary => {
  const {
    payload: _p,
    held,
    note: _n,
    decidedBy: _d,
    decidedAt: _a,
    result: _r,
    error: _e,
    names: _x,
    current: _c,
    memoryCleanup: _m,
    skill: _s,
    ...rest
  } = p
  return { ...rest, heldCount: held.length }
}

export function createMockProposalsApi(h: MockProposalsHelpers): ProposalsApi {
  const items = new Map(seed(h.db).map((p) => [p.id, p]))
  // The pending ones wait in the admin's inbox.
  for (const p of items.values())
    if (p.state === 'pending')
      h.db.inbox.push({
        id: `proposal:${p.id}`,
        type: 'approval',
        title: `Approve: ${p.title}`,
        detail: p.proposedBy.system
          ? `Dreaming drafted it for ${p.proposedBy.employee.name}`
          : `${p.requester.name} asked ${p.proposedBy.employee.name}${p.held.length ? `; ${p.held.length} items held for you` : ''}`,
        at: p.createdAt,
        read: false,
        employee: p.proposedBy.employee,
        proposalId: p.id,
      })
  const require = (id: string) => items.get(id)
  const decided = (p: ProposalDetail) => {
    h.db.inbox = h.db.inbox.filter((i) => i.id !== `proposal:${p.id}`)
  }

  return {
    async proposals(q: { state?: ProposalState; mine?: boolean } = {}) {
      const who = await h.whoami?.()
      const mine = !!who && (who.access !== 'admin' || q.mine)
      if (who && who.access === 'viewer') return fail(403, 'denied', 'members and admins only')
      return h.delay({
        items: [...items.values()]
          .filter((p) => !q.state || p.state === q.state)
          .filter((p) => !mine || p.requester.id === who!.contactId)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .map(summaryOf),
      })
    },
    async proposal(id) {
      const p = require(id)
      const who = await h.whoami?.()
      if (!p || (who && who.access !== 'admin' && p.requester.id !== who.contactId))
        return fail(404, 'not_found', `proposal ${id} not found`)
      if (who && who.access !== 'admin') {
        const { error: _e, ...rest } = structuredClone(p)
        return h.delay(rest)
      }
      return h.delay(structuredClone(p))
    },
    async approveProposal(id, body = {}) {
      const p = require(id)
      if (!p) return fail(404, 'not_found', `proposal ${id} not found`)
      if (p.state === 'approved') return h.delay({ proposal: structuredClone(p), applied: false })
      if (p.state === 'rejected') return fail(409, 'conflict', 'this proposal was rejected')
      if (p.type === 'memory.cleanup') {
        const c = (body.payload ?? p.payload) as unknown as MemoryCleanupPayload
        if (!c.edits?.length) return fail(422, 'validation', 'there are no edits left to apply')
        for (const e of c.edits) {
          const m = h.get<Record<string, unknown>>('memory', e.memoryId)
          if (m && e.op === 'archive')
            m.data.archived = {
              at: h.iso(),
              reason: e.reason,
              by: CON.ana,
              ...(e.replacedBy ? { replacedBy: e.replacedBy } : {}),
            }
          if (p.memoryCleanup?.memories[e.memoryId]) p.memoryCleanup.memories[e.memoryId]!.archived = e.op === 'archive'
        }
        p.payload = c as unknown as EmployeeSetup
        p.result = { done: c.edits.length, applied: c.edits.map((e) => e.memoryId), skipped: [] }
        p.state = 'approved'
        p.decidedBy = { id: CON.ana, name: 'Ana Novak' }
        p.decidedAt = h.iso()
        p.updatedAt = p.decidedAt
        decided(p)
        return h.delay({ proposal: structuredClone(p), applied: true })
      }
      if (p.type === 'skill.learn') {
        const l = (body.payload ?? p.payload) as unknown as SkillLearnPayload
        const { skill } = await h.createSkill({
          name: l.name,
          description: l.description,
          ...(l.whenToUse ? { whenToUse: l.whenToUse } : {}),
          body: l.body,
          scope: l.scope,
        })
        p.payload = l as unknown as EmployeeSetup
        p.result = { skillId: skill.id }
        p.skillLearn = { project: null, skillId: skill.id }
        p.state = 'approved'
        p.decidedBy = { id: CON.ana, name: 'Ana Novak' }
        p.decidedAt = h.iso()
        p.updatedAt = p.decidedAt
        decided(p)
        return h.delay({ proposal: structuredClone(p), applied: true })
      }
      const payload = (body.payload ?? p.payload) as EmployeeSetup
      if (p.type === 'skill.install' && p.skill) {
        const d = await h.installSkill({
          ref: p.skill.id,
          ...(p.skill.project ? { scope: { type: 'project', projectId: p.skill.project.id } } : {}),
        })
        p.result = { skillId: d.skill.id }
        p.skill.installedSkillId = d.skill.id
      } else if (p.type === 'employee.new') {
        if (!payload.name?.trim()) return fail(422, 'validation', 'name is required')
        const r = await h.createEmployee({
          name: payload.name,
          ...(payload.handle ? { handle: payload.handle } : {}),
          ...(payload.role ? { role: payload.role } : {}),
          ...(payload.description ? { description: payload.description } : {}),
          ...(payload.personality ? { personality: payload.personality } : {}),
          ...(payload.instructions ? { instructions: payload.instructions } : {}),
          ...(payload.model ? { model: payload.model } : {}),
        })
        p.result = { employeeId: r.employee.id, routerSessionId: r.routerSessionId, scheduleIds: [] }
      } else {
        const e = p.target ? h.get<Record<string, unknown>>('employee', p.target.id) : undefined
        if (e) {
          if (payload.instructions !== undefined) e.data.instructions = payload.instructions
          if (payload.personality !== undefined) e.data.personality = payload.personality
        }
        p.result = { employeeId: p.target?.id ?? '', applied: Object.keys(payload) }
      }
      p.payload = payload
      p.state = 'approved'
      p.decidedBy = { id: CON.ana, name: 'Ana Novak' }
      p.decidedAt = h.iso()
      p.updatedAt = p.decidedAt
      if (body.note) p.note = body.note
      decided(p)
      return h.delay({ proposal: structuredClone(p), applied: true })
    },
    async rejectProposal(id, note) {
      const p = require(id)
      if (!p) return fail(404, 'not_found', `proposal ${id} not found`)
      if (!note?.trim()) return fail(422, 'validation', 'note is required')
      if (p.state === 'rejected') return h.delay(structuredClone(p))
      if (p.state !== 'pending') return fail(409, 'conflict', `this proposal is ${p.state}`)
      Object.assign(p, {
        state: 'rejected',
        note: note.trim(),
        decidedBy: { id: CON.ana, name: 'Ana Novak' },
        decidedAt: h.iso(),
        updatedAt: h.iso(),
      })
      decided(p)
      return h.delay(structuredClone(p))
    },
    employeePresets: () => h.delay(structuredClone(MOCK_PRESETS)),
  }
}
