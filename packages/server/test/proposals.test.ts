import { newId, type Json } from '@mp/core'
import { HR_TOOLS, PROPOSAL_KIND, type ProposalData } from '@mp/stdlib'
import type { ToolContext } from '@mp/tools'
import { afterEach, describe, expect, it } from 'vitest'
import { Proposals, type ProposalHandler } from '../src/proposals/index.ts'
import { testApp, until, type TestApp } from './helpers.ts'

const apps: TestApp[] = []
afterEach(async () => {
  for (const t of apps.splice(0)) await t.close()
})

const goals = {
  name: 'Goal Coach',
  role: 'Goal coach',
  description: 'Helps people set goals, checks in weekly and summarises progress.',
  instructions: 'You help each person keep track of their own goals.',
  summary: 'A goal coach with a weekly check-in.',
  schedules: [{ instruction: 'Check in with each person who opted in', every: 'monday at 09:00' }],
}

/** An app with an HR employee (from the preset), a session of it, and Ana, a member, who asks it for things. */
async function setup() {
  const t = await testApp({ script: () => 'Noted, I will tell Ana.' })
  apps.push(t)
  const s = t.a.services
  const created = await t.req('POST', '/api/employees', { name: 'HR', preset: 'hr' })
  expect(created.status).toBe(201)
  const hr = await s.directory.employees.require(created.body.employee.id)
  const ana = await s.directory.contacts.create({ name: 'Ana Lima', kind: 'person', access: 'member' })
  const session = await s.sessions.create({
    employeeId: hr.id,
    title: 'Hiring: goal coach',
    toolset: s.tools.allowed(await s.toolListsFor(hr.id)).map((d) => d.name),
    entries: [{ kind: 'system', content: { text: 'You are HR.' } }],
  })
  /** Runs an HR tool as a run of that session asked by `requesterId` (default Ana), then ends the run. */
  const call = async (name: string, args: unknown, requesterId: string = ana.id) => {
    const run = await s.sessions.createRun({ sessionId: session.id, cause: { type: 'manual' }, requesterId })
    await s.sessions.transition(run.id, 'queued', 'running')
    const callId = newId('call')
    const ctx: ToolContext = {
      employeeId: hr.id,
      sessionId: session.id,
      runId: run.id,
      callId,
      idempotencyKey: `${run.id}:0:${callId}`,
      requesterId,
      secrets: {},
      signal: new AbortController().signal,
      logger: s.logger,
      clock: s.clock,
      emit: () => {},
    }
    try {
      return await s.tools.execute(name, args, ctx)
    } finally {
      await s.sessions.commit(run.id)
      await s.sessions.transition(run.id, 'running', 'completed', { result: { status: 'completed', output: 'ok' } })
    }
  }
  const propose = async (args: Record<string, unknown> = goals, requesterId?: string) => {
    const r = await call('employees.propose', args, requesterId)
    if (r.isError) throw new Error(JSON.stringify(r.output))
    return r.output as { id: string; held: { field: string }[] }
  }
  const proposal = async (id: string) => (await s.records.require<ProposalData>(PROPOSAL_KIND, id)).data
  const heard = (text: string) =>
    until(
      async () =>
        (await s.sessions.history(session.id)).some((e) => JSON.stringify(e.content).includes(JSON.stringify(text).slice(1, -1))),
      `the HR session to hear "${text}"`,
    )
  return { t, s, hr, ana, session, call, propose, proposal, heard }
}

describe('the HR preset and tools', () => {
  it('an employee made from the HR preset has the HR tools; others, on **, do not', async () => {
    const { s, hr } = await setup()
    expect(hr.data.toolAllow).toEqual(expect.arrayContaining(['employees.*', 'proposals.*']))
    const hrTools = s.tools.allowed(await s.toolListsFor(hr.id)).map((d) => d.name)
    for (const n of HR_TOOLS) expect(hrTools).toContain(n)
    expect(hrTools).not.toContain('git.push')
    const other = (await s.directory.employees.byHandle('meatless'))!
    expect(other.data.toolAllow).toContain('**')
    const otherTools = s.tools.allowed(await s.toolListsFor(other.id)).map((d) => d.name)
    for (const n of HR_TOOLS) expect(otherTools).not.toContain(n)
  })

  it('lists the presets for admins only', async () => {
    const { t, ana } = await setup()
    const r = await t.req('GET', '/api/employee-presets')
    expect(r.status).toBe(200)
    expect(r.body.map((p: { id: string }) => p.id)).toContain('hr')
    expect((await t.req('GET', '/api/employee-presets', undefined, { 'x-mp-contact': ana.id })).status).toBe(403)
    expect((await t.req('POST', '/api/employees', { name: 'X', preset: 'nope' })).status).toBe(400)
  })
})

describe('proposals', () => {
  it('a proposal creates nothing, shows to admins (list, detail, inbox), and never through the records API', async () => {
    const { t, s, ana, propose } = await setup()
    const before = (await s.directory.employees.list({ limit: 100 })).items.length
    const p = await propose()
    expect((await s.directory.employees.list({ limit: 100 })).items.length).toBe(before)
    const list = await t.req('GET', '/api/proposals?state=pending')
    expect(list.status).toBe(200)
    expect(list.body.items).toEqual([
      expect.objectContaining({ id: p.id, type: 'employee.new', state: 'pending', requester: { id: ana.id, name: 'Ana Lima' } }),
    ])
    const detail = await t.req('GET', `/api/proposals/${p.id}`)
    expect(detail.body.payload).toMatchObject({ name: 'Goal Coach', schedules: goals.schedules })
    expect(detail.body.proposedBy.employee.name).toBe('HR')
    const inbox = await t.req('GET', '/api/inbox')
    expect(inbox.body.items ?? inbox.body).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'approval', proposalId: p.id, title: 'Approve: New employee: Goal Coach' }),
      ]),
    )
    const asAna = { 'x-mp-contact': ana.id }
    expect((await t.req('POST', `/api/proposals/${p.id}/approve`, {}, asAna)).status).toBe(403)
    expect((await t.req('GET', `/api/records/${PROPOSAL_KIND}/${p.id}`, undefined, asAna)).status).toBe(404)
    expect((await t.req('PATCH', `/api/records/${PROPOSAL_KIND}/${p.id}`, { data: { state: 'approved' } })).status).toBe(404)
    const ana_inbox = await t.req('GET', '/api/inbox', undefined, asAna)
    expect(JSON.stringify(ana_inbox.body)).not.toContain(p.id)
  })

  it('a member reads only the proposals they asked for, read-only; a viewer reads none', async () => {
    const { t, s, ana, propose } = await setup()
    const bo = await s.directory.contacts.create({ name: 'Bo Reyes', kind: 'person', access: 'member' })
    const vic = await s.directory.contacts.create({ name: 'Vic Example', kind: 'person', access: 'viewer' })
    const anas = await propose()
    const bos = await propose({ ...goals, name: 'Lunch Planner', summary: 'Plans lunch.' }, bo.id)
    // An approval that failed leaves an error for the admins, not for the member.
    await s.records.update<ProposalData>(PROPOSAL_KIND, anas.id, { error: 'provisioning failed: internal detail' })
    const asAna = { 'x-mp-contact': ana.id }

    const list = await t.req('GET', '/api/proposals', undefined, asAna)
    expect(list.status).toBe(200)
    expect(list.body.items.map((p: { id: string }) => p.id)).toEqual([anas.id])
    expect((await t.req('GET', '/api/proposals?state=pending', undefined, asAna)).body.items).toHaveLength(1)
    expect((await t.req('GET', '/api/proposals?state=rejected', undefined, asAna)).body.items).toEqual([])
    // `mine=0` changes nothing for a member.
    expect((await t.req('GET', '/api/proposals?mine=0', undefined, asAna)).body.items).toHaveLength(1)

    const detail = await t.req('GET', `/api/proposals/${anas.id}`, undefined, asAna)
    expect(detail.status).toBe(200)
    expect(detail.body).toMatchObject({ id: anas.id, state: 'pending', held: expect.any(Array) })
    expect(detail.body.error).toBeUndefined()
    expect((await t.req('GET', `/api/proposals/${anas.id}`)).body.error).toContain('provisioning failed')
    // Someone else's: not found, as if it didn't exist.
    expect((await t.req('GET', `/api/proposals/${bos.id}`, undefined, asAna)).status).toBe(404)
    // Read-only: no deciding.
    expect((await t.req('POST', `/api/proposals/${anas.id}/approve`, {}, asAna)).status).toBe(403)
    expect((await t.req('POST', `/api/proposals/${anas.id}/reject`, { note: 'no' }, asAna)).status).toBe(403)
    expect((await s.records.require<ProposalData>(PROPOSAL_KIND, anas.id)).data.state).toBe('pending')

    // The decision note shows once an admin rejects it.
    await t.req('POST', `/api/proposals/${anas.id}/reject`, { note: 'We have one already.' })
    expect((await t.req('GET', `/api/proposals/${anas.id}`, undefined, asAna)).body).toMatchObject({
      state: 'rejected',
      note: 'We have one already.',
      decidedBy: { name: expect.any(String) },
    })

    // Viewers: nothing.
    const asVic = { 'x-mp-contact': vic.id }
    expect((await t.req('GET', '/api/proposals', undefined, asVic)).status).toBe(403)
    expect((await t.req('GET', `/api/proposals/${anas.id}`, undefined, asVic)).status).toBe(403)

    // Admins see every proposal, and only theirs with `mine`.
    expect((await t.req('GET', '/api/proposals')).body.items).toHaveLength(2)
    expect((await t.req('GET', '/api/proposals?mine=1')).body.items).toEqual([])
  })

  it('approving twice at once provisions exactly once, and the proposing session hears it', async () => {
    const { t, s, propose, proposal, heard } = await setup()
    const p = await propose()
    const [a, b] = await Promise.all([
      t.req('POST', `/api/proposals/${p.id}/approve`, {}),
      t.req('POST', `/api/proposals/${p.id}/approve`, {}),
    ])
    expect([a.status, b.status]).toEqual([200, 200])
    expect([a.body.applied, b.body.applied].sort()).toEqual([false, true])
    const again = await t.req('POST', `/api/proposals/${p.id}/approve`, {})
    expect(again.body.applied).toBe(false)
    const d = await proposal(p.id)
    expect(d.state).toBe('approved')
    const employeeId = d.result!.employeeId as string
    const coaches = (await s.directory.employees.list({ limit: 100 })).items.filter((e) => e.data.name === 'Goal Coach')
    expect(coaches.map((e) => e.id)).toEqual([employeeId])
    const coach = coaches[0]!
    expect(coach.data.proposalId).toBe(p.id)
    expect(coach.data.routerSessionId).toBe(d.result!.routerSessionId)
    expect(coach.data.toolAllow).not.toContain('**')
    expect(await s.sessions.bySlug(employeeId, 'router')).toBeTruthy()
    expect(await s.chat.channelByName('requests-goal-coach')).toBeTruthy()
    const tasks = await s.scheduledTasks.list({ employeeId })
    expect(tasks.map((x) => x.data.instruction)).toEqual(['Check in with each person who opted in'])
    expect(d.result!.scheduleIds).toEqual([tasks[0]!.id])
    // The admin's approval is attributed to them; the proposal keeps who asked and who drafted it.
    expect(d.decidedBy).toBe((await t.admin()).contactId)
    await heard('approved your proposal "New employee: Goal Coach"')
    // No longer in the admin's inbox.
    expect(JSON.stringify((await t.req('GET', '/api/inbox')).body)).not.toContain(`proposal:${p.id}`)
  })

  it('rejecting tells the proposer why; a rejected proposal cannot be approved', async () => {
    const { t, s, propose, proposal, heard } = await setup()
    const p = await propose()
    expect((await t.req('POST', `/api/proposals/${p.id}/reject`, {})).status).toBe(400)
    const r = await t.req('POST', `/api/proposals/${p.id}/reject`, { note: 'We have a goals tracker already.' })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ state: 'rejected', note: 'We have a goals tracker already.' })
    await heard('rejected your proposal "New employee: Goal Coach": We have a goals tracker already.')
    expect((await t.req('POST', `/api/proposals/${p.id}/approve`, {})).status).toBe(409)
    expect((await proposal(p.id)).state).toBe('rejected')
    expect(await s.directory.employees.byHandle('goal-coach')).toBeNull()
  })

  it('an admin edits before approving: adds held items; a bad edit changes nothing', async () => {
    const { t, s, propose, proposal } = await setup()
    const p = await propose({ ...goals, toolAllow: ['chat.reply', 'memory.*', 'git.**'], model: 'big-model' })
    expect(p.held.map((h) => h.field).sort()).toEqual(['model', 'toolAllow'])
    const bad = await t.req('POST', `/api/proposals/${p.id}/approve`, {
      payload: { ...goals, summary: undefined, slackToken: 'x' },
    })
    expect(bad.status).toBe(422)
    expect((await proposal(p.id)).state).toBe('pending')
    const { summary: _s, ...fields } = goals
    const ok = await t.req('POST', `/api/proposals/${p.id}/approve`, {
      payload: { ...fields, toolAllow: ['chat.reply', 'memory.*', 'git.**'], model: 'big-model' },
    })
    expect(ok.status).toBe(200)
    const e = await s.directory.employees.require(ok.body.proposal.result.employeeId)
    expect(e.data).toMatchObject({ model: 'big-model', toolAllow: ['chat.reply', 'memory.*', 'git.**'] })
  })

  it('a taken handle is refused at approval and the proposal stays pending', async () => {
    const { t, s, propose, proposal } = await setup()
    const p = await propose()
    await t.req('POST', '/api/employees', { name: 'Goal Coach' })
    const r = await t.req('POST', `/api/proposals/${p.id}/approve`, {})
    expect(r.status).toBe(409)
    expect((await proposal(p.id)).state).toBe('pending')
    expect((await s.directory.employees.list({ limit: 100 })).items.filter((e) => e.data.name === 'Goal Coach')).toHaveLength(1)
  })

  it('a change: applied to the employee, never to the proposer itself', async () => {
    const { t, s, hr, call, propose, proposal } = await setup()
    const p = await propose()
    const created = (await t.req('POST', `/api/proposals/${p.id}/approve`, {})).body.proposal.result.employeeId as string
    const change = await call('employees.propose_change', {
      employee: created,
      instructions: 'Also send a monthly summary.',
      summary: 'A monthly summary too.',
    })
    expect(change.isError).toBeFalsy()
    const id = (change.output as { id: string }).id
    const r = await t.req('POST', `/api/proposals/${id}/approve`, {})
    expect(r.status).toBe(200)
    expect((await s.directory.employees.require(created)).data.instructions).toBe('Also send a monthly summary.')
    expect((await proposal(id)).result).toMatchObject({ applied: ['instructions'] })
    // A change aimed at the proposer itself (however it got there) is refused at approval.
    const forged = await s.records.create<ProposalData>(PROPOSAL_KIND, {
      ...(await proposal(id)),
      state: 'pending',
      target: { kind: 'employee', id: hr.id },
      payload: { toolAllow: ['**'] },
      result: undefined as unknown as Record<string, Json>,
    })
    expect((await t.req('POST', `/api/proposals/${forged.id}/approve`, {})).status).toBe(403)
    expect((await s.directory.employees.require(hr.id)).data.toolAllow).not.toContain('**')
  })
})

describe('the approval mechanism', () => {
  it('a failure mid-way goes back to pending with the error; approving again resumes from what was saved', async () => {
    const { s, ana, hr, session } = await setup()
    let calls = 0
    const handler: ProposalHandler = {
      check: async (payload) => payload as Record<string, Json>,
      async apply(p, _actor, save) {
        calls++
        const done = (p.data.result?.steps as number | undefined) ?? 0
        if (done < 1) await save({ steps: 1 })
        if (calls === 1) throw new Error('the network went away')
        return { steps: 2, resumedFrom: done }
      },
      done: async () => 'done.',
    }
    const proposals = new Proposals(s, { 'test.thing': handler })
    const p = await s.records.create<ProposalData>(PROPOSAL_KIND, {
      type: 'test.thing',
      state: 'pending',
      title: 'A thing',
      payload: {},
      held: [],
      proposedBy: { employeeId: hr.id, sessionId: session.id },
      requesterId: ana.id,
      requesterAccess: 'member',
    })
    const admin = (await s.directory.contacts.create({ name: 'Bo', kind: 'person', access: 'admin' })).id
    await expect(proposals.approve(p.id, admin)).rejects.toThrow(/network went away/)
    const failed = await proposals.require(p.id)
    expect(failed.data).toMatchObject({ state: 'pending', error: 'the network went away', result: { steps: 1 } })
    const r = await proposals.approve(p.id, admin)
    expect(r.applied).toBe(true)
    expect(r.proposal.data).toMatchObject({ state: 'approved', result: { steps: 2, resumedFrom: 1 } })
    expect(r.proposal.data.error).toBeUndefined()
    // Rejecting an approved proposal is refused; approving it again changes nothing.
    await expect(proposals.reject(p.id, admin, 'no')).rejects.toThrow(/approved/)
    expect((await proposals.approve(p.id, admin)).applied).toBe(false)
    expect(calls).toBe(2)
  })

  it('an unknown type cannot be approved', async () => {
    const { s, ana, hr, session } = await setup()
    const proposals = new Proposals(s)
    const p = await s.records.create<ProposalData>(PROPOSAL_KIND, {
      type: 'settings.change',
      state: 'pending',
      title: 'x',
      payload: {},
      held: [],
      proposedBy: { employeeId: hr.id, sessionId: session.id },
      requesterId: ana.id,
      requesterAccess: 'member',
    })
    await expect(proposals.approve(p.id, ana.id)).rejects.toThrow(/no handler/)
    expect((await proposals.require(p.id)).data.state).toBe('pending')
  })
})
