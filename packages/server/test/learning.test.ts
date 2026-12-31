import type * as Api from '@mp/api'
import type { ModelRequest } from '@mp/model'
import { PROPOSAL_KIND, type ProposalData, SKILL_LEARN } from '@mp/stdlib'
import { afterEach, describe, expect, it } from 'vitest'
import { Housekeeping } from '../src/housekeeping/index.ts'
import { testApp, type TestApp } from './helpers.ts'

const apps: TestApp[] = []
afterEach(async () => {
  for (const t of apps.splice(0)) await t.close()
})

const isLearning = (req: ModelRequest) => (req.messages[0]?.content ?? '').startsWith("You turn an AI employee's week")
const BODY = '## Before you name a place\n\n1. Look up its opening hours for that day.\n2. Say which day you checked.'

type Lesson = Record<string, unknown>
const lesson = (more: Lesson = {}): Lesson => ({
  op: 'create',
  name: 'suggest-a-place',
  description: 'Suggesting somewhere to eat.',
  whenToUse: 'Someone asks where to eat.',
  body: BODY,
  scope: { type: 'company' },
  evidence: ['c1'],
  reason: 'It named a place that was closed that day. This adds a check of the opening hours.',
  ...more,
})

/** An app whose model answers learning calls with `lessons`, an employee (Bo), and a person (Ana). */
async function setup(env: Record<string, string> = {}) {
  let lessons: Lesson[] | string = []
  const t = await testApp({
    workers: false,
    env,
    script: (req) => (!isLearning(req) ? 'ok' : typeof lessons === 'string' ? lessons : JSON.stringify({ lessons })),
  })
  apps.push(t)
  const s = t.a.services
  const hk = new Housekeeping(s)
  const bo = await s.directory.employees.create({ name: 'Bo' })
  const ana = await s.directory.contacts.create({ name: 'Ana', kind: 'person', status: 'active' })
  /** Work in which Bo admits a mistake; `private`: it came from a direct message. */
  const correction = async (text: string, o: { private?: boolean; projectId?: string } = {}) => {
    const session = await s.sessions.create({
      employeeId: bo.id,
      title: 'Lunch',
      toolset: [],
      entries: [],
      ...(o.projectId ? { links: [{ ref: { kind: 'project', id: o.projectId }, role: 'works_on' }] } : {}),
    } as Parameters<typeof s.sessions.create>[0])
    const run = await s.sessions.createRun({ sessionId: session.id, cause: { type: 'manual' }, requesterId: ana.id })
    if (o.private) await s.records.update('run', run.id, { private: { contacts: [ana.id], channels: [] } })
    const meta = { employeeId: bo.id, sessionId: session.id, runId: run.id }
    await s.store.entries.append({ parent: null, kind: 'user', content: { text: `${text} is closed on Mondays` }, meta })
    await s.store.entries.append({
      parent: null,
      kind: 'assistant',
      content: { text: `You're right, I should have checked ${text}.`, toolCalls: [] },
      meta,
    })
    return session
  }
  const review = async () => {
    await new Promise((r) => setTimeout(r, 2))
    const admin = await t.admin()
    const done = (await hk.execute((await hk.runNow(bo.id, 'review', admin.contactId)).run.id))!
    // What comes next is in the next period, also when it is written at once.
    await new Promise((r) => setTimeout(r, 2))
    return done
  }
  const calls = () => t.model.calls.filter((c) => isLearning(c as unknown as ModelRequest)) as unknown as ModelRequest[]
  const drafts = async () => (await s.records.query<ProposalData>(PROPOSAL_KIND, { where: { type: SKILL_LEARN } })).items
  const approve = (id: string, body: unknown = {}) =>
    t.req<Api.ProposalDecision & { error?: { message: string } }>('POST', `/api/proposals/${id}/approve`, body)
  return { t, s, hk, bo, ana, correction, review, calls, drafts, approve, answer: (l: Lesson[] | string) => (lessons = l) }
}

describe('learning from work', () => {
  it('drafts a skill from a correction; nobody has it until an admin approves, then everyone does', async () => {
    const { t, s, bo, correction, review, calls, drafts, approve, answer } = await setup()
    const session = await correction('The noodle bar')
    answer([lesson()])
    const done = await review()
    // The model sees the conversation, marked as data.
    expect(calls()[0]!.messages[1]!.content).toContain('<week untrusted="true">')
    expect(calls()[0]!.messages[1]!.content).toContain('The noodle bar is closed on Mondays')
    const [p] = await drafts()
    expect(done.data.proposalIds).toEqual([p!.id])
    expect(done.data.report!.suggestions).toContainEqual(expect.objectContaining({ kind: 'learned', proposalId: p!.id }))
    expect(p!.data).toMatchObject({
      title: 'New skill: suggest-a-place',
      proposedBy: { system: 'housekeeping', employeeId: bo.id },
    })
    expect((p!.data.payload as unknown as Api.SkillLearnPayload).evidence).toEqual([
      expect.objectContaining({ sessionId: session.id, text: 'it said it had been wrong' }),
    ])
    expect(await s.skills.available()).toEqual([])

    const body = `${BODY}\n3. Offer a second place.`
    const ok = await approve(p!.id, { payload: { ...p!.data.payload, body, employeeId: 'emp_other' } })
    expect(ok.status).toBe(200)
    const k = await s.skills.load('suggest-a-place')
    expect(k.body).toBe(body)
    expect(k.skill.data.learned).toMatchObject({ employeeId: bo.id, proposalId: p!.id })
    expect(ok.body.proposal.skillLearn).toMatchObject({ project: null, skillId: k.skill.id })
    const again = await approve(p!.id)
    expect(again.body.applied).toBe(false)
    expect(await s.skills.list()).toHaveLength(1)
    expect((await t.req('GET', `/api/proposals/${p!.id}`)).status).toBe(200)
  })

  it('leaves out what came from a direct message, and asks nothing when nothing else is left', async () => {
    const { s, bo, correction, review, calls, drafts, answer } = await setup()
    await correction('The secret bistro', { private: true })
    const dm = await s.sessions.create({ employeeId: bo.id, title: 'DM', toolset: [], entries: [] })
    await s.records.update('session', dm.id, { private: { contacts: [], channels: [] } })
    await s.memory.remember({ summary: 'Ana hates coriander', kind: 'feedback', employeeId: bo.id, source: { sessionId: dm.id } })
    answer([lesson()])
    await review()
    expect(calls()).toHaveLength(0)
    await correction('The noodle bar')
    await review()
    const seen = calls()[0]!.messages[1]!.content!
    expect(seen).toContain('noodle bar')
    expect(seen).not.toMatch(/secret bistro|coriander/)
    expect(await drafts()).toHaveLength(1)
  })

  it('learns from saved feedback and failing tools, not from personal notes, facts or archived memories', async () => {
    const { s, bo, ana, review, calls } = await setup()
    const remember = (summary: string, more: object) => s.memory.remember({ summary, employeeId: bo.id, ...more })
    await remember('Always say which day a place was checked', { kind: 'feedback' })
    await remember('The office is on the third floor', { kind: 'fact' })
    await remember('Ana likes short answers', { kind: 'preference', scope: { type: 'contact', id: ana.id } })
    const old = await remember('Book tables by phone', { kind: 'decision' })
    await s.memory.archive(old.memory.id, { reason: 'old', by: 'dreaming' }, {})
    for (let i = 0; i < 3; i++)
      await s.store.entries.append({
        parent: null,
        kind: 'tool_result',
        content: { toolCallId: 'c', name: 'web.fetch', output: { error: 'give a full address' }, isError: true },
        meta: { employeeId: bo.id },
      })
    await review()
    const seen = calls()[0]!.messages[1]!.content!
    expect(seen).toContain('Always say which day')
    expect(seen).toContain('give a full address')
    expect(seen).not.toMatch(/third floor|short answers|by phone/)
  })

  it('changes a skill the company wrote; one changed since the draft is not overwritten', async () => {
    const { t, s, correction, review, drafts, approve, answer } = await setup()
    const make = (name: string) => s.skills.create({ name, description: 'Suggesting a place.', body: 'Name one place.' })
    const [a, b] = [await make('places-a'), await make('places-b')]
    await correction('The noodle bar')
    answer([a, b].map((k) => lesson({ op: 'update', skillId: k.id, name: 'renamed' })))
    await review()
    const ps = await drafts()
    const of = (id: string) => ps.find((p) => p.data.target?.id === id)!
    expect(of(a.id).data.title).toBe('Improve the skill places-a')
    expect((await approve(of(a.id).id)).status).toBe(200)
    expect((await s.skills.get(a.id))!.data).toMatchObject({ name: 'places-a', body: BODY })

    await s.skills.update(b.id, { body: 'Name two places.' })
    const view = await t.req<Api.ProposalDetail>('GET', `/api/proposals/${of(b.id).id}`)
    expect(view.body.skillLearn!.current).toMatchObject({ body: 'Name two places.', changed: true })
    expect((await approve(of(b.id).id)).status).toBe(409)
    expect((await s.skills.get(b.id))!.data.body).toBe('Name two places.')
  })

  it('refuses installed skills, unknown ones, projects and evidence it was not given, and secrets', async () => {
    const { s, correction, review, drafts, calls, answer } = await setup()
    const ext = await s.skills.create({
      name: 'installed',
      description: 'x',
      body: 'x',
      source: { repo: 'example/skills' } as never,
    })
    const other = await s.directory.projects.create({ name: 'Other' })
    await correction('The noodle bar')
    answer([
      lesson({ op: 'update', skillId: ext.id }),
      lesson({ op: 'update', skillId: 'skl_nope' }),
      lesson({ name: 'a-project', scope: { type: 'project', projectId: other.id } }),
      lesson({ name: 'no-evidence', evidence: ['c9'] }),
      lesson({ name: 'a-secret', body: 'Use glpat-abcdefghijkl123 to log in.' }),
      lesson({ name: 'Bad Name!' }),
      lesson({ name: 'installed' }),
    ])
    await review()
    expect(calls()).toHaveLength(1)
    expect(await drafts()).toEqual([])
  })

  it('drafts a project skill for the project the work was in', async () => {
    const { s, correction, review, drafts, approve, answer } = await setup()
    const project = await s.directory.projects.create({ name: 'Canteen' })
    await correction('The noodle bar', { projectId: project.id })
    answer([lesson({ scope: { type: 'project', projectId: project.id } })])
    await review()
    const [p] = await drafts()
    const r = await approve(p!.id)
    expect(r.body.proposal.skillLearn!.project).toEqual({ id: project.id, name: 'Canteen' })
    expect(await s.skills.available()).toEqual([])
    expect(await s.skills.available({ projectIds: [project.id] })).toHaveLength(1)
  })

  it('does not draft a rejected or waiting lesson again, and tells the model about them', async () => {
    const { t, correction, review, calls, drafts, answer } = await setup()
    await correction('The noodle bar')
    answer([lesson(), lesson({ name: 'second' }), lesson({ name: 'third' }), lesson({ name: 'fourth' })])
    await review()
    // At most three a week.
    expect(await drafts()).toHaveLength(3)
    const first = (await drafts()).find((p) => p.data.title.endsWith('suggest-a-place'))!
    expect((await t.req('POST', `/api/proposals/${first.id}/reject`, { note: 'we know the places' })).status).toBe(200)
    await correction('The salad bar')
    answer([lesson(), lesson({ name: 'second' })])
    await review()
    expect(await drafts()).toHaveLength(3)
    expect(calls()[1]!.messages[1]!.content).toContain('we know the places')
  })

  it('a resumed review keeps its drafts; a bad answer or the flag off leaves the report as it was', async () => {
    const { t, s, hk, correction, review, calls, drafts, answer } = await setup()
    await correction('The noodle bar')
    answer([lesson()])
    const done = await review()
    await s.records.update('housekeeping_run', done.id, { state: 'queued', proposalIds: [] })
    const resumed = (await hk.execute(done.id))!
    await new Promise((r) => setTimeout(r, 2))
    expect(resumed.data.proposalIds).toEqual(done.data.proposalIds)
    expect(calls()).toHaveLength(1)

    await correction('The salad bar')
    answer('sorry, no JSON')
    expect((await review()).data).toMatchObject({ state: 'done', proposalIds: [] })
    expect(calls()).toHaveLength(2)

    expect((await t.req('PUT', '/api/features/housekeeping.learning', { enabled: false })).status).toBe(200)
    await correction('The soup bar')
    expect((await review()).data.state).toBe('done')
    expect(calls()).toHaveLength(2)
    expect(await drafts()).toHaveLength(1)
  })
})
