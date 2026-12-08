import { DeniedError } from '@mp/core'
import { describe, expect, it } from 'vitest'
import {
  BASIC_TOOLS,
  EMPLOYEE_PRESETS,
  HR_TOOLS,
  PROPOSAL_KIND,
  adminOnlyPattern,
  capEmployeeSetup,
  employeePreset,
  parseEmployeeSetup,
  type EmployeeSetup,
  type ProposalData,
} from '../src/index.ts'
import { stack } from './helpers.ts'

/** A made-up token in the shape of a Slack one, built at runtime so the secret scan doesn't flag the test. */
const FAKE_SLACK_TOKEN = ['xoxb', '000000000000', 'test'].join('-')

const errorOf = (r: { isError?: boolean; output: unknown }) => {
  expect(r.isError, JSON.stringify(r.output)).toBe(true)
  return (r.output as { error: string }).error
}

/** A stack with an HR employee (from the preset), its session and run, asked by Ana (a member). */
async function hrStack(access: string | null = 'member') {
  const t = await stack()
  if (access) await t.directory.contacts.update(t.ana.id, { access } as never)
  const preset = employeePreset('hr')!
  const hr = await t.directory.employees.create({ name: 'HR', toolAllow: preset.toolAllow, toolDeny: [] })
  const session = await t.sessions.create({
    employeeId: hr.id,
    title: 'Hiring',
    toolset: t.tools.allowed({ allow: preset.toolAllow, deny: [] }).map((d) => d.name),
    entries: [{ kind: 'system', content: { text: 'You are HR.' } }],
  })
  const run = await t.startRun(session.id, 'I want an agent that helps people keep track of their goals', t.ana.id)
  const hctx = (over: Parameters<typeof t.ctx>[0] = {}) =>
    t.ctx({ employeeId: hr.id, sessionId: session.id, runId: run.id, ...over })
  const call = (name: string, args: unknown, c = hctx()) => t.tools.execute(name, args, c)
  const out = async (name: string, args: unknown, c = hctx()): Promise<any> => {
    const r = await call(name, args, c)
    if (r.isError) throw new Error(`${name} failed: ${JSON.stringify(r.output)}`)
    return r.output
  }
  const proposals = async () =>
    (await t.records.query<ProposalData>(PROPOSAL_KIND, { limit: 100 })).items.map((p) => ({
      id: p.id,
      data: p.data,
      setup: p.data.payload as EmployeeSetup,
    }))
  return { ...t, hr, hrSession: session, hrRun: run, hctx, hcall: call, hout: out, proposals }
}

const goals = {
  name: 'Goal Coach',
  role: 'Goal coach',
  description: 'Helps people set goals, checks in weekly and summarises progress.',
  instructions: 'You help each person keep track of their own goals. Remember goals per person.',
  summary: 'A goal coach that checks in weekly with people who opt in.',
}

describe('HR tools are opt-in', () => {
  it('an employee on ** does not get them; the HR preset does', async () => {
    const t = await stack()
    const all = t.tools.allowed({ allow: ['**'], deny: [] }).map((d) => d.name)
    for (const n of HR_TOOLS) {
      expect(t.names).toContain(n)
      expect(all).not.toContain(n)
      expect(t.tools.isAllowed(n, { allow: ['**'], deny: [] })).toBe(false)
    }
    const hr = employeePreset('hr')!
    for (const n of HR_TOOLS) expect(t.tools.isAllowed(n, { allow: hr.toolAllow, deny: hr.toolDeny })).toBe(true)
    // The preset gives no code, environment or integration tools.
    expect(t.tools.isAllowed('git.push', { allow: hr.toolAllow, deny: [] })).toBe(false)
    expect(t.tools.isAllowed('env.up', { allow: hr.toolAllow, deny: [] })).toBe(false)
    expect(EMPLOYEE_PRESETS.map((p) => p.id)).toContain('hr')
  })
})

describe('employees.propose', () => {
  it('creates a pending proposal, links it, subscribes the session to its decision, and creates no employee', async () => {
    const t = await hrStack()
    const before = (await t.directory.employees.list({ limit: 100 })).items.length
    const c = t.hctx({ callId: 'call_same' })
    const out = await t.hout(
      'employees.propose',
      { ...goals, schedules: [{ instruction: 'Check in with each person who opted in', every: 'monday at 09:00' }] },
      c,
    )
    expect(out).toMatchObject({ type: 'employee.new', state: 'pending', title: 'New employee: Goal Coach', held: [] })
    // A retry of the same call doesn't propose twice.
    expect((await t.hout('employees.propose', goals, c)).id).toBe(out.id)
    const [p, ...rest] = await t.proposals()
    expect(rest).toEqual([])
    expect(p!.data).toMatchObject({
      state: 'pending',
      requesterId: t.ana.id,
      requesterAccess: 'member',
      proposedBy: { employeeId: t.hr.id, sessionId: t.hrSession.id, runId: t.hrRun.id },
    })
    // Without tool lists it gets the basic set, written out.
    expect(p!.setup.toolAllow).toEqual([...BASIC_TOOLS])
    expect((await t.directory.employees.list({ limit: 100 })).items.length).toBe(before)
    const subs = await t.events.subscriptions.forSubject({ system: 'mp', id: p!.id })
    expect(subs.map((s) => s.data.sessionId)).toEqual([t.hrSession.id])
    const links = await t.records.links({ from: { kind: PROPOSAL_KIND, id: p!.id } })
    expect(links.map((l) => [l.role, l.to.id])).toEqual(
      expect.arrayContaining([
        ['requested_by', t.ana.id],
        ['created_by', t.hrSession.id],
      ]),
    )
  })

  it('holds what a member may not grant, and grants it all for an admin', async () => {
    const t = await hrStack('member')
    const ops = await t.directory.projects.create({ name: 'Ops' })
    const args = {
      ...goals,
      model: 'big-model',
      // chat.* reaches chat.delete, which only an admin grants.
      toolAllow: ['chat.reply', 'memory.*', 'chat.*', 'git.**', '**', 'mcp.slack.*', 'employees.*'],
      projects: [t.project.id, ops.id],
      limits: { maxTokensPerDay: 100000 },
      watch: [{ source: 'slack', channel: 'C0TEST0001', when: 'when someone mentions goals' }],
    }
    const out = await t.hout('employees.propose', args)
    const fields = out.held.map((h: { field: string }) => h.field).sort()
    expect(fields).toEqual(['limits', 'model', 'projects', 'toolAllow', 'watch'])
    expect(out.held.find((h: { field: string }) => h.field === 'toolAllow').value).toEqual([
      'chat.*',
      'git.**',
      '**',
      'mcp.slack.*',
      'employees.*',
    ])
    expect(out.held.find((h: { field: string }) => h.field === 'projects').value).toEqual([ops.id])
    const [p] = await t.proposals()
    // Nothing held is in the setup the proposal grants.
    expect(p!.setup).toMatchObject({ toolAllow: ['chat.reply', 'memory.*'], projects: [t.project.id] })
    expect(p!.setup.model).toBeUndefined()
    expect(p!.setup.limits).toBeUndefined()
    expect(p!.setup.watch).toBeUndefined()

    const a = await hrStack('admin')
    await a.directory.projects.create({ name: 'Ops' })
    const admin = await a.hout('employees.propose', { ...args, projects: [a.project.id] })
    expect(admin.held).toEqual([])
    const [ap] = await a.proposals()
    expect(ap!.setup).toMatchObject({ model: 'big-model', toolAllow: args.toolAllow, limits: { maxTokensPerDay: 100000 } })
  })

  it('refuses requesters who may not ask: none, a viewer, an AI, someone deactivated', async () => {
    const viewer = await hrStack(null)
    await expect(viewer.hcall('employees.propose', goals)).rejects.toThrow(DeniedError)
    await expect(viewer.hcall('employees.propose', goals, viewer.hctx({ requesterId: undefined }))).rejects.toThrow(
      /needs a person who asked/,
    )
    const ai = await viewer.directory.contacts.create({ name: 'Other Bot', kind: 'ai' })
    await expect(viewer.hcall('employees.propose', goals, viewer.hctx({ requesterId: ai.id }))).rejects.toThrow(/not an AI/)
    const gone = await hrStack('admin')
    await gone.directory.contacts.update(gone.ana.id, { deactivatedAt: '2026-09-01T00:00:00Z' } as never)
    await expect(gone.hcall('employees.propose', goals)).rejects.toThrow(DeniedError)
    expect(await viewer.proposals()).toEqual([])
  })

  it('never takes secrets, refuses bad schedules, unknown projects and channels, and a taken handle', async () => {
    const t = await hrStack('admin')
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ slackToken: 'abc' }, /never sets secrets or tokens/],
      [{ envSecrets: ['X'] }, /never sets secrets or tokens/],
      [{ instructions: `Use ${FAKE_SLACK_TOKEN} to post` }, /looks like it contains a secret/],
      [{ schedules: [{ instruction: 'x', every: 'blue moon' }] }, /schedules\[0\]/],
      [{ schedules: [{ instruction: 'x' }] }, /exactly one of every, cron or at/],
      [{ projects: ['pro_nope'] }, /project pro_nope not found/],
      [{ channels: ['nowhere'] }, /channel nowhere not found/],
      [{ handle: 'billing-bot' }, /@billing-bot is taken/],
      [{ toolAllow: ['bad tool!'] }, /not valid tool names/],
    ]
    for (const [extra, re] of cases)
      expect(errorOf(await t.hcall('employees.propose', { ...goals, ...extra })), JSON.stringify(extra)).toMatch(re)
    expect(await t.proposals()).toEqual([])
  })
})

describe('employees.propose_change', () => {
  it('proposes a change to another employee, never to itself, and never a rename', async () => {
    const t = await hrStack('member')
    const self = errorOf(
      await t.hcall('employees.propose_change', { employee: t.hr.id, instructions: 'More power', summary: 'x' }),
    )
    expect(self).toMatch(/can't propose changes to yourself/)
    const byHandle = errorOf(await t.hcall('employees.propose_change', { employee: '@hr', instructions: 'x', summary: 'x' }))
    expect(byHandle).toMatch(/yourself/)
    expect(errorOf(await t.hcall('employees.propose_change', { employee: t.employee.id, name: 'New', summary: 'x' }))).toMatch(
      /cannot rename/,
    )
    const out = await t.hout('employees.propose_change', {
      employee: '@billing-bot',
      instructions: 'Also answer questions about refunds.',
      summary: 'Refund questions too.',
    })
    expect(out).toMatchObject({
      type: 'employee.change',
      state: 'pending',
      target: { kind: 'employee', id: t.employee.id },
      title: 'Change to Billing Bot',
    })
    expect(await t.proposals()).toHaveLength(1)
  })

  it('holds lifting a denied tool for a member', async () => {
    const t = await hrStack('member')
    await t.directory.employees.update(t.employee.id, { toolDeny: ['web.fetch'] })
    const out = await t.hout('employees.propose_change', {
      employee: t.employee.id,
      toolDeny: [],
      summary: 'Let it read the web',
    })
    expect(out.held).toEqual([expect.objectContaining({ field: 'toolDeny', value: ['web.fetch'] })])
    const [p] = await t.proposals()
    expect(p!.setup.toolDeny).toEqual(['web.fetch'])
  })
})

describe('employees.get and employees.list', () => {
  it('show an employee without secrets, keys or router internals', async () => {
    const t = await hrStack()
    await t.directory.employees.update(t.employee.id, {
      instructions: 'Fix obvious bugs.',
      envSecrets: ['STAGING_DB_URL'],
      sshPublicKey: 'ssh-ed25519 AAAAtest',
      routerSessionId: t.session.id,
      taskSystem: { tool: 'mcp.linear.create_issue' },
    } as never)
    const got = await t.hout('employees.get', { employee: '@billing-bot' })
    expect(got).toMatchObject({ id: t.employee.id, name: 'Billing Bot', instructions: 'Fix obvious bugs.', toolAllow: ['**'] })
    const text = JSON.stringify(got)
    for (const leak of ['STAGING_DB_URL', 'ssh-ed25519', 'envSecrets', 'routerSessionId', 'taskSystem'])
      expect(text).not.toContain(leak)
    const list = await t.hout('employees.list', {})
    expect(list.employees.map((e: { name: string }) => e.name)).toEqual(expect.arrayContaining(['Billing Bot', 'HR']))
    expect(JSON.stringify(list)).not.toContain('ssh-ed25519')
  })
})

describe('proposals.status', () => {
  it("shows this employee's proposals only", async () => {
    const t = await hrStack('admin')
    const out = await t.hout('employees.propose', goals)
    expect((await t.hout('proposals.status', {})).proposals.map((p: { id: string }) => p.id)).toEqual([out.id])
    expect(await t.hout('proposals.status', { id: out.id })).toMatchObject({ id: out.id, state: 'pending' })
    // Another employee sees nothing of it.
    const other = t.ctx()
    expect(errorOf(await t.tools.execute('proposals.status', { id: out.id }, other))).toMatch(/not found/)
  })
})

describe('the ceiling', () => {
  it('admin-only patterns: wildcards, admin namespaces, and patterns that reach an admin-only tool', () => {
    const names = ['chat.post', 'chat.delete', 'git.push', 'memory.recall']
    expect(adminOnlyPattern('**', names)).toBe(true)
    expect(adminOnlyPattern('*.post', names)).toBe(true)
    expect(adminOnlyPattern('git.push', names)).toBe(true)
    expect(adminOnlyPattern('env.future_tool', names)).toBe(true)
    expect(adminOnlyPattern('chat.*', names)).toBe(true)
    expect(adminOnlyPattern('chat.post', names)).toBe(false)
    expect(adminOnlyPattern('memory.*', names)).toBe(false)
  })

  it('keeps an existing grant on a change, and holds a new one', () => {
    const grantor = { access: 'member' as const, projectIds: new Set<string>(), channelIds: new Set(['chn_1']) }
    const r = capEmployeeSetup(
      parseEmployeeSetup({ toolAllow: ['git.**', 'env.*'], channels: ['chn_1', 'chn_2'] }, 'change'),
      grantor,
      {
        toolNames: [],
        current: { toolAllow: ['git.**'], toolDeny: [] },
      },
    )
    expect(r.setup).toEqual({ toolAllow: ['git.**'], channels: ['chn_1'] })
    expect(r.held.map((h) => [h.field, h.value])).toEqual([
      ['toolAllow', ['env.*']],
      ['channels', ['chn_2']],
    ])
  })
})
