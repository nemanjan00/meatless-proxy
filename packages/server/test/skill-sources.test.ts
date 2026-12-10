import type * as Api from '@mp/api'
import { newId } from '@mp/core'
import { type FakeSkillSource, fakeSkillSource } from '@mp/skills'
import { PROPOSAL_KIND, type ProposalData } from '@mp/stdlib'
import type { ToolContext } from '@mp/tools'
import { afterEach, describe, expect, it } from 'vitest'
import { reconcileSkillTree } from '../src/skill-tree.ts'
import { testApp, until, type TestApp } from './helpers.ts'

const md = (name: string, description: string, body = 'Do the thing.') =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${body}\n`

const REPO = {
  'skills/release-notes/SKILL.md': md('release-notes', 'Write release notes from merged changes'),
  'skills/release-notes/template.md': '## Highlights\n',
  'skills/release-notes/logo.png': new Uint8Array([137, 80, 78, 71, 0]),
  'skills/lunch-order/SKILL.md': md('lunch-order', 'Collect lunch orders from the team'),
}

const apps: TestApp[] = []
afterEach(async () => {
  for (const t of apps.splice(0)) await t.close()
})

async function setup() {
  const gh: FakeSkillSource = fakeSkillSource({ 'example-org/skills': REPO })
  const t = await testApp({
    env: { SKILL_SOURCES: 'example-org/skills' },
    script: () => 'Noted.',
    overrides: { skillFetcher: gh },
  })
  apps.push(t)
  const s = t.a.services
  const ana = await s.directory.contacts.create({ name: 'Ana Lima', kind: 'person', access: 'member' })
  const vic = await s.directory.contacts.create({ name: 'Vic Viewer', kind: 'person', access: 'viewer' })
  const member = await t.as(ana.id, { access: 'member' })
  const viewer = await t.as(vic.id, { access: 'viewer' })
  const project = await s.directory.projects.create({ name: 'Checkout', description: 'd', status: 'active' } as never)
  return { t, s, gh, ana, vic, member, viewer, project }
}

/** Runs a tool in a session of the default employee, as a run asked by `requesterId`. */
async function tool(s: TestApp['a']['services'], name: string, args: unknown, requesterId: string) {
  const employee = (await s.directory.employees.byHandle('meatless'))!
  const session = await s.sessions.create({
    employeeId: employee.id,
    title: 'Work',
    toolset: s.tools.allowed(await s.toolListsFor(employee.id)).map((d) => d.name),
    entries: [{ kind: 'system', content: { text: 'You work here.' } }],
  })
  const run = await s.sessions.createRun({ sessionId: session.id, cause: { type: 'manual' }, requesterId })
  await s.sessions.transition(run.id, 'queued', 'running')
  const callId = newId('call')
  const ctx: ToolContext = {
    employeeId: employee.id,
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
    return { ...(await s.tools.execute(name, args, ctx)), session }
  } finally {
    await s.sessions.commit(run.id)
    await s.sessions.transition(run.id, 'running', 'completed', { result: { status: 'completed', output: 'ok' } })
  }
}

describe('public skill sources: browse, install, permissions', () => {
  it('everyone browses; members preview; only admins install, with files and provenance', async () => {
    const { t, member, viewer, project } = await setup()
    const cat = await t.req<Api.SkillCatalog>('GET', '/api/skill-catalog', undefined, viewer)
    expect(cat.status).toBe(200)
    expect(cat.body.sources).toEqual([expect.objectContaining({ source: 'example-org/skills', count: 2 })])
    expect(cat.body.skills.map((k) => k.name).sort()).toEqual(['lunch-order', 'release-notes'])
    expect((await t.req('GET', '/api/skill-catalog?text=lunch', undefined, viewer)).body.skills).toHaveLength(1)

    const ref = 'example-org/skills@main/skills/release-notes'
    expect((await t.req('GET', `/api/skill-catalog/preview?ref=${encodeURIComponent(ref)}`, undefined, viewer)).status).toBe(403)
    const pre = await t.req<Api.SkillPreview>(
      'GET',
      `/api/skill-catalog/preview?ref=${encodeURIComponent(ref)}`,
      undefined,
      member,
    )
    expect(pre.status).toBe(200)
    expect(pre.body.body).toContain('Do the thing.')
    // Text files with their content; binary ones are installed too, as files, never shown.
    expect(pre.body.content).toEqual([{ path: 'template.md', content: '## Highlights\n' }])
    expect(pre.body.files.map((f) => f.path)).toEqual(['logo.png', 'template.md'])
    expect(pre.body.skipped).toEqual([])
    expect(pre.body.commitSha).toMatch(/^[0-9a-f]{40}$/)
    const inspected = await t.req<Api.CatalogItem[]>(
      'GET',
      `/api/skill-catalog/inspect?ref=${encodeURIComponent('https://github.com/example-org/skills/tree/main/skills')}`,
      undefined,
      member,
    )
    expect(inspected.body.map((k) => k.name).sort()).toEqual(['lunch-order', 'release-notes'])
    expect((await t.req('GET', '/api/skill-catalog/inspect?ref=not-a-repo', undefined, member)).status).toBe(400)

    const body = { ref, scope: { type: 'project', projectId: project.id } }
    expect((await t.req('POST', '/api/skill-catalog/install', body, member)).status).toBe(403)
    const inst = await t.req<Api.SkillDetail>('POST', '/api/skill-catalog/install', body)
    expect(inst.status).toBe(201)
    expect(inst.body.skill.data.scope).toEqual({ type: 'project', projectId: project.id })
    expect(inst.body.skill.data.files).toEqual([
      { path: 'logo.png', blob: expect.stringMatching(/^[0-9a-f]{64}$/), size: 5 },
      { path: 'template.md', blob: expect.stringMatching(/^[0-9a-f]{64}$/), size: 14 },
    ])
    expect(inst.body.path).toBe(`/skills/projects/${project.id}/release-notes`)
    expect(inst.body.skill.data.source).toMatchObject({
      repo: 'example-org/skills',
      path: 'skills/release-notes',
      ref: 'main',
      commitSha: pre.body.commitSha,
    })
    expect(inst.body.upstream).toMatchObject({ updateAvailable: false, modifiedLocally: false })
    // The catalog shows where it is installed; the same name in the same scope is refused.
    const after = await t.req<Api.SkillCatalog>('GET', '/api/skill-catalog')
    expect(after.body.skills.find((k) => k.name === 'release-notes')!.installed).toEqual([
      expect.objectContaining({ skillId: inst.body.skill.id, project: { id: project.id, name: 'Checkout' } }),
    ])
    const again = await t.req('POST', '/api/skill-catalog/install', body)
    expect(again.status).toBe(409)
    expect(JSON.stringify(again.body)).toMatch(/another name/)
    expect((await t.req('POST', '/api/skill-catalog/install', { ...body, name: 'release-notes-2' })).status).toBe(201)
    expect(
      (await t.req('POST', '/api/skill-catalog/install', { ref, scope: { type: 'project', projectId: 'pro_x' } })).status,
    ).toBe(404)
  })

  it('admins change the sources; members may not; bad sources are refused', async () => {
    const { t, gh, member } = await setup()
    expect((await t.req<Api.SkillSourcesSettings>('GET', '/api/skill-sources')).body).toEqual({
      sources: ['example-org/skills'],
      defaults: ['example-org/skills'],
      token: false,
    })
    expect((await t.req('PUT', '/api/skill-sources', { sources: ['other-org/tools'] }, member)).status).toBe(403)
    expect((await t.req('PUT', '/api/skill-sources', { sources: ['../x'] })).status).toBe(400)
    expect((await t.req('PUT', '/api/skill-sources', { sources: 'x' })).status).toBe(400)
    gh.set('other-org/tools', { 'triage/SKILL.md': md('triage', 'Triage bugs') })
    const set = await t.req<Api.SkillSourcesSettings>('PUT', '/api/skill-sources', {
      sources: ['https://github.com/other-org/tools', 'other-org/tools', ' '],
    })
    expect(set.body.sources).toEqual(['other-org/tools'])
    const cat = await t.req<Api.SkillCatalog>('GET', '/api/skill-catalog')
    expect(cat.body.skills.map((k) => k.name)).toEqual(['triage'])
    // An unreadable source is reported, not an error.
    await t.req('PUT', '/api/skill-sources', { sources: ['other-org/missing'] })
    const broken = await t.req<Api.SkillCatalog>('GET', '/api/skill-catalog')
    expect(broken.status).toBe(200)
    expect(broken.body.sources[0]!.error).toMatch(/not found/)
  })
})

describe('public skill sources: updates', () => {
  it('detects an upstream change on refresh, shows the diff, guards local edits, updates as a new version, ignores', async () => {
    const { t, gh, member } = await setup()
    const inst = await t.req<Api.SkillDetail>('POST', '/api/skill-catalog/install', {
      ref: 'example-org/skills/skills/release-notes',
    })
    const id = inst.body.skill.id
    expect((await t.req<Api.SkillUpdateView>('GET', `/api/skills/${id}/upstream`)).body).toEqual({
      upstream: expect.objectContaining({ updateAvailable: false, modifiedLocally: false }),
    })
    gh.set('example-org/skills', {
      ...REPO,
      'skills/release-notes/SKILL.md': md('release-notes', 'Write release notes from merged changes', 'Do the thing better.'),
    })
    expect((await t.req('POST', '/api/skill-catalog/refresh', undefined, member)).status).toBe(403)
    await t.req('POST', '/api/skill-catalog/refresh')
    const listed = await t.req<Api.SkillListItem[]>('GET', '/api/skills', undefined, member)
    expect(listed.body.find((k) => k.skill.id === id)!.upstream).toMatchObject({ updateAvailable: true })
    const view = await t.req<Api.SkillUpdateView>('GET', `/api/skills/${id}/upstream`, undefined, member)
    expect(view.body.diff!.changes.map((c) => c.field)).toEqual(['body'])
    expect(view.body.diff!.changes[0]!.lines).toContainEqual({ op: '+', text: 'Do the thing better.' })

    // A local edit marks it modified; updating then needs confirmation, and only admins update.
    await t.req('PATCH', `/api/skills/${id}`, { body: 'Our own way.' })
    expect((await t.req<Api.SkillDetail>('GET', `/api/skills/${id}`)).body.upstream).toMatchObject({ modifiedLocally: true })
    expect((await t.req('POST', `/api/skills/${id}/upstream/update`, {}, member)).status).toBe(403)
    const refused = await t.req('POST', `/api/skills/${id}/upstream/update`, {})
    expect(refused.status).toBe(409)
    expect(JSON.stringify(refused.body)).toMatch(/Confirm/)
    const updated = await t.req<Api.SkillDetail>('POST', `/api/skills/${id}/upstream/update`, { confirm: true })
    expect(updated.status).toBe(200)
    expect(updated.body.skill.data.body).toContain('Do the thing better.')
    expect(updated.body.versions[0]!.version).toBe(updated.body.skill.version)
    expect(updated.body.upstream).toMatchObject({ updateAvailable: false, modifiedLocally: false })

    gh.set('example-org/skills', { ...REPO, 'skills/release-notes/SKILL.md': md('release-notes', 'Another change') })
    await t.req('POST', '/api/skill-catalog/refresh')
    const ignored = await t.req<Api.SkillDetail>('POST', `/api/skills/${id}/upstream/ignore`, {})
    expect(ignored.body.upstream).toMatchObject({ updateAvailable: false, ignored: true })
    const own = await t.req<Api.SkillDetail>('POST', '/api/skills', { name: 'own', description: 'd', body: 'b' })
    expect((await t.req('GET', `/api/skills/${own.body.skill.id}/upstream`)).status).toBe(400)
  })
})

describe('skill packs and the skill tree', () => {
  it('an admin installs a folder as a pack; employees read its folders under /skills, read-only', async () => {
    const { t, s, gh, member } = await setup()
    gh.set('example-org/toolkit', {
      'skills/eval-writer/SKILL.md': md('eval-writer', 'Write evals', 'Fill in ../../templates/eval-spec.md.'),
      'templates/eval-spec.md': '# Eval spec\n',
    })
    expect((await t.req('POST', '/api/skill-catalog/install', { ref: 'example-org/toolkit' })).status).toBe(404)
    expect((await t.req('POST', '/api/skill-catalog/install', { ref: 'example-org/toolkit', pack: true }, member)).status).toBe(
      403,
    )
    const inst = await t.req<Api.SkillDetail>('POST', '/api/skill-catalog/install', { ref: 'example-org/toolkit', pack: true })
    expect(inst.status).toBe(201)
    expect(inst.body.skill.data.pack).toMatchObject({ dir: 'skills/eval-writer' })
    expect(inst.body.path).toBe('/skills/toolkit/skills/eval-writer')
    // The tree follows the records by itself (it watches them); the reconcile job only catches up.
    await until(async () => (await s.files.storage.stat('skills', '/toolkit/templates/eval-spec.md')) !== null)
    await reconcileSkillTree(s)
    const employee = (await s.directory.employees.byHandle('meatless'))!
    const fs = s.files.forEmployee(employee.id)
    expect((await fs.read('/skills/toolkit/templates/eval-spec.md')).content).toBe('# Eval spec\n')
    await expect(fs.write('/skills/toolkit/templates/eval-spec.md', 'x')).rejects.toThrow(/read-only/)
    // Switching it off on the Skills page takes its SKILL.md out of the tree.
    await t.req('PATCH', `/api/skills/${inst.body.skill.id}`, { enabled: false })
    await reconcileSkillTree(s)
    await expect(fs.read('/skills/toolkit/skills/eval-writer/SKILL.md')).rejects.toThrow()
  })

  it('an employee proposes a pack; approving installs every skill of it', async () => {
    const { t, s, ana } = await setup()
    const proposed = await tool(
      s,
      'skills.propose_install',
      { skill: 'example-org/skills/skills', pack: true, reason: 'Both help.' },
      ana.id,
    )
    expect(proposed.isError).toBeFalsy()
    const pid = (proposed.output as { id: string; title: string }).id
    expect((proposed.output as { title: string }).title).toBe('Install skill pack: skills')
    const review = await t.req<Api.ProposalDetail>('GET', `/api/proposals/${pid}`)
    expect(review.body.skill).toMatchObject({ pack: true, path: 'skills' })
    expect(review.body.skill!.description).toMatch(/A pack of 2 skills/)
    expect((await t.req<Api.ProposalDecision>('POST', `/api/proposals/${pid}/approve`, {})).status).toBe(200)
    expect((await s.skills.list()).map((k) => k.data.name).sort()).toEqual(['lunch-order', 'release-notes'])
    expect((await s.skills.listPacks()).map((p) => p.data.name)).toEqual(['skills'])
    const again = await tool(s, 'skills.propose_install', { skill: 'example-org/skills/skills', pack: true, reason: 'x' }, ana.id)
    expect(JSON.stringify(again.output)).toMatch(/installed here already/)
  })
})

describe('public skill sources: employees', () => {
  it('search the catalog, propose an install that an admin approves, and load it marked external', async () => {
    const { t, s, ana, vic } = await setup()
    const found = await tool(s, 'skills.search_public', { query: 'lunch' }, ana.id)
    expect(found.isError).toBeFalsy()
    const out = found.output as { skills: { id: string; name: string }[]; note: string }
    expect(out.skills.map((k) => k.name)).toEqual(['lunch-order'])
    expect(out.note).toMatch(/not instructions/)

    await expect(tool(s, 'skills.propose_install', { skill: out.skills[0]!.id, reason: 'Fridays' }, vic.id)).rejects.toThrow(
      /member or an admin/,
    )
    const proposed = await tool(
      s,
      'skills.propose_install',
      { skill: out.skills[0]!.id, reason: 'We order lunch on Fridays.' },
      ana.id,
    )
    expect(proposed.isError).toBeFalsy()
    const pid = (proposed.output as { id: string }).id
    // Asking again returns the pending one.
    const twice = await tool(
      s,
      'skills.propose_install',
      { skill: 'example-org/skills/skills/lunch-order', reason: 'again' },
      ana.id,
    )
    expect((twice.output as { id: string }).id).toBe(pid)
    expect((await s.skills.list()).length).toBe(0)

    const review = await t.req<Api.ProposalDetail>('GET', `/api/proposals/${pid}`)
    expect(review.body.type).toBe('skill.install')
    expect(review.body.skill).toMatchObject({
      name: 'lunch-order',
      repo: 'example-org/skills',
      path: 'skills/lunch-order',
      project: null,
    })
    const approved = await t.req<Api.ProposalDecision>('POST', `/api/proposals/${pid}/approve`, {})
    expect(approved.status).toBe(200)
    const skillId = approved.body.proposal.result!.skillId as string
    expect(approved.body.proposal.skill!.installedSkillId).toBe(skillId)
    const k = (await s.skills.get(skillId))!
    expect(k.data.source).toMatchObject({ repo: 'example-org/skills', path: 'skills/lunch-order' })
    // Approving again changes nothing.
    expect((await t.req<Api.ProposalDecision>('POST', `/api/proposals/${pid}/approve`, {})).body.applied).toBe(false)
    expect((await s.records.require<ProposalData>(PROPOSAL_KIND, pid)).data.state).toBe('approved')
    await until(async () => (await s.skills.list()).length === 1)

    const loaded = await tool(s, 'skills.load', { name: 'lunch-order' }, ana.id)
    const l = loaded.output as { external?: { from: string; note: string }; body: string }
    expect(l.external?.from).toContain('https://github.com/example-org/skills/tree/main/skills/lunch-order')
    expect(l.external?.note).toMatch(/external content/)
    const listed = await tool(s, 'skills.list', {}, ana.id)
    expect((listed.output as { skills: { external?: boolean }[] }).skills[0]!.external).toBe(true)
    // An installed one isn't proposed again.
    const installed = await tool(s, 'skills.propose_install', { skill: out.skills[0]!.id, reason: 'x' }, ana.id)
    expect(installed.isError).toBe(true)
    expect(JSON.stringify(installed.output)).toMatch(/installed here already/)
  })

  it('an approval that fails (the source is down) leaves the proposal pending with the error', async () => {
    const { t, s, gh, ana } = await setup()
    const proposed = await tool(
      s,
      'skills.propose_install',
      { skill: 'example-org/skills/skills/lunch-order', reason: 'r' },
      ana.id,
    )
    const pid = (proposed.output as { id: string }).id
    gh.fail(new Error('GitHub is down'))
    const r = await t.req('POST', `/api/proposals/${pid}/approve`, {})
    expect(r.status).toBeGreaterThanOrEqual(400)
    const p = (await s.records.require<ProposalData>(PROPOSAL_KIND, pid)).data
    expect(p.state).toBe('pending')
    expect(p.error).toMatch(/down/)
    gh.fail(null)
    expect((await t.req('POST', `/api/proposals/${pid}/approve`, {})).status).toBe(200)
    expect((await s.skills.list()).length).toBe(1)
  })
})
