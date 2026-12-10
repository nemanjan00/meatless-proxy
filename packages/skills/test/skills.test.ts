import { ConflictError, NotFoundError, ValidationError } from '@mp/core'
import { createRecords, type Records } from '@mp/records'
import { memoryStore } from '@mp/store'
import { beforeEach, describe, expect, it } from 'vitest'
import { createSkills, type SkillsService } from '../src/index.ts'

let records: Records
let skills: SkillsService
let p1: string
let p2: string

beforeEach(async () => {
  records = createRecords({ store: memoryStore() })
  records.kinds.define({ kind: 'project', prefix: 'pro', core: [{ name: 'name', type: 'string' }] })
  skills = createSkills({ records })
  p1 = (await records.create('project', { name: 'Checkout' })).id
  p2 = (await records.create('project', { name: 'Search' })).id
})

const base = { description: 'd', body: 'b' }

describe('skills', () => {
  it('creates company skills by default and validates', async () => {
    const s = await skills.create({ name: 'Cut a release', description: 'Release steps', body: '# Steps' })
    expect(s.id).toMatch(/^skl_/)
    expect(s.data.scope).toEqual({ type: 'company' })
    await expect(skills.create({ name: 'x', description: 'd' } as any)).rejects.toThrow(/body is required/)
    await expect(skills.create({ name: 'x', ...base, scope: { type: 'project' } })).rejects.toThrow(/projectId/)
    await expect(skills.create({ name: 'x', ...base, scope: { type: 'company', projectId: p1 } })).rejects.toThrow(
      ValidationError,
    )
    await expect(
      skills.create({
        name: 'x',
        ...base,
        files: [
          { path: 'a', content: '1' },
          { path: 'a', content: '2' },
        ],
      }),
    ).rejects.toThrow(/unique/)
  })

  it('refuses duplicate names in the same scope only', async () => {
    await skills.create({ name: 'Release', ...base })
    await expect(skills.create({ name: ' release ', ...base })).rejects.toThrow(ConflictError)
    await skills.create({ name: 'Release', ...base, scope: { type: 'project', projectId: p1 } })
    await expect(skills.create({ name: 'Release', ...base, scope: { type: 'project', projectId: p1 } })).rejects.toThrow(
      ConflictError,
    )
    await skills.create({ name: 'Release', ...base, scope: { type: 'project', projectId: p2 } })
    expect((await skills.list()).length).toBe(3)
    expect((await skills.list({ scope: { type: 'company' } })).length).toBe(1)
    expect((await skills.list({ scope: { type: 'project', projectId: p2 } })).length).toBe(1)
  })

  it('offers company skills plus the session projects, project skills overriding by name', async () => {
    const release = await skills.create({ name: 'Release', description: 'company release', body: 'company' })
    const triage = await skills.create({ name: 'Triage', description: 'bugs', body: 'triage' })
    const p1Release = await skills.create({
      name: 'release',
      description: 'checkout release',
      body: 'p1',
      scope: { type: 'project', projectId: p1 },
    })
    const p2Release = await skills.create({
      name: 'Release',
      description: 'search release',
      body: 'p2',
      scope: { type: 'project', projectId: p2 },
    })
    const p2Only = await skills.create({
      name: 'Reindex',
      description: 'reindex',
      body: 'r',
      scope: { type: 'project', projectId: p2 },
    })

    expect((await skills.available()).map((s) => s.id)).toEqual([release.id, triage.id])
    const inP1 = await skills.available({ projectIds: [p1] })
    expect(inP1.map((s) => s.id)).toEqual([p1Release.id, triage.id])
    expect(inP1[0]).toEqual({
      id: p1Release.id,
      name: 'release',
      description: 'checkout release',
      version: 1,
      scope: { type: 'project', projectId: p1 },
      overrides: release.id,
    })
    // Two projects: the first listed wins.
    const both = await skills.available({ projectIds: [p2, p1] })
    expect(both.map((s) => s.id)).toEqual([p2Only.id, p2Release.id, triage.id])

    expect((await skills.load('Release')).body).toBe('company')
    expect((await skills.load('RELEASE', { projectIds: [p1] })).body).toBe('p1')
    expect((await skills.load('release', { projectIds: [p2, p1] })).body).toBe('p2')
    await expect(skills.load('Reindex', { projectIds: [p1] })).rejects.toThrow(NotFoundError)
    await expect(skills.load('nope')).rejects.toThrow(NotFoundError)
    // By id, only when available here.
    expect((await skills.load(p2Only.id, { projectIds: [p2] })).skill.id).toBe(p2Only.id)
    await expect(skills.load(p2Only.id)).rejects.toThrow(NotFoundError)
  })

  it('loads the current version with files, and keeps history', async () => {
    const s = await skills.create({ name: 'Migrate', ...base, files: [{ path: 'scripts/check.sh', content: 'echo ok' }] })
    await skills.update(s.id, { body: 'v2' })
    const loaded = await skills.load('migrate')
    expect(loaded).toMatchObject({ body: 'v2', version: 2, files: [{ path: 'scripts/check.sh', content: 'echo ok' }] })
    expect((await records.revisions('skill', s.id)).map((r) => (r.data as any)?.body)).toEqual(['b', 'v2'])
    expect((await skills.load('Triage').catch((e) => e)) instanceof NotFoundError).toBe(true)
  })

  it('renames and rescopes, keeping names unique', async () => {
    const a = await skills.create({ name: 'A', ...base })
    await skills.create({ name: 'B', ...base })
    await expect(skills.update(a.id, { name: 'b' })).rejects.toThrow(ConflictError)
    const moved = await skills.update(a.id, { scope: { type: 'project', projectId: p1 } })
    expect(moved.data.scope.projectId).toBe(p1)
    expect((await skills.available()).map((s) => s.name)).toEqual(['B'])
    await skills.create({ name: 'A', ...base })
    await expect(skills.update(a.id, { scope: { type: 'project' } })).rejects.toThrow(ValidationError)
    await expect(skills.update(a.id, { body: 'x' }, { expectedVersion: 1 })).rejects.toThrow(ConflictError)
    await expect(skills.update('skl_missing', { body: 'x' })).rejects.toThrow(NotFoundError)
  })

  it('removes a skill', async () => {
    const s = await skills.create({ name: 'Gone', ...base })
    await skills.remove(s.id)
    expect(await skills.get(s.id)).toBeNull()
    expect(await skills.available()).toEqual([])
  })

  it('switched-off skills are neither listed nor loaded, and do not override', async () => {
    const company = await skills.create({ name: 'Deploy', ...base, whenToUse: 'Before any production change.' })
    const project = await skills.create({ name: 'Deploy', ...base, body: 'project', scope: { type: 'project', projectId: p1 } })
    expect((await skills.available()).map((s) => s.whenToUse)).toEqual(['Before any production change.'])
    await skills.update(project.id, { enabled: false })
    // The company skill is back for the project's work.
    expect((await skills.load('Deploy', { projectIds: [p1] })).skill.id).toBe(company.id)
    expect((await skills.available({ projectIds: [p1] }))[0]).not.toHaveProperty('overrides')
    await skills.update(company.id, { enabled: false })
    expect(await skills.available({ projectIds: [p1] })).toEqual([])
    await expect(skills.load(company.id)).rejects.toThrow(NotFoundError)
    // Still there for the web UI, and switched back on.
    expect((await skills.list()).map((s) => s.data.enabled)).toEqual([false, false])
    await skills.update(company.id, { enabled: true })
    expect((await skills.available()).map((s) => s.name)).toEqual(['Deploy'])
    await expect(skills.create({ name: 'Bad', ...base, enabled: 'yes' } as any)).rejects.toThrow(ValidationError)
  })

  it('supports extension fields', async () => {
    records.kinds.extend('skill', [{ name: 'tags', type: 'list', of: { type: 'string' } }])
    await expect(skills.create({ name: 'T', ...base, tags: 'x' } as any)).rejects.toThrow(ValidationError)
    expect((await skills.create({ name: 'T', ...base, tags: ['x'] } as any)).data.tags).toEqual(['x'])
  })
})

describe('channel skills', () => {
  const slack = 'slack:C0TEST0001'
  const other = 'slack:C0TEST0002'

  it('validates the place: slack, telegram or harness chat, in their formats', async () => {
    for (const place of [slack, 'telegram:-1001234567890', 'chat:chn_test1'])
      expect((await skills.create({ name: `ok-${place}`, ...base, scope: { type: 'channel', place } })).data.scope).toEqual({
        type: 'channel',
        place,
      })
    for (const place of [undefined, '', 'C0TEST0001', 'slack:', 'slack:c0lower', 'telegram:abc', 'discord:123', 'chat:a/b'])
      await expect(skills.create({ name: 'bad', ...base, scope: { type: 'channel', place } as any })).rejects.toThrow(
        ValidationError,
      )
    await expect(
      skills.create({ name: 'bad', ...base, scope: { type: 'channel', place: slack, projectId: p1 } }),
    ).rejects.toThrow(/projectId/)
    await expect(skills.create({ name: 'bad', ...base, scope: { type: 'company', place: slack } as any })).rejects.toThrow(
      /place/,
    )
  })

  it('applies always only in a channel, and moving one out of the channel drops it', async () => {
    await expect(skills.create({ name: 'x', ...base, apply: 'always' })).rejects.toThrow(/only a channel skill/)
    await expect(skills.create({ name: 'x', ...base, apply: 'sometimes' as any })).rejects.toThrow(ValidationError)
    const k = await skills.create({ name: 'x', ...base, scope: { type: 'channel', place: slack }, apply: 'always' })
    expect(k.data.apply).toBe('always')
    const moved = await skills.update(k.id, { scope: { type: 'company' } })
    expect(moved.data.scope).toEqual({ type: 'company' })
    expect(moved.data.apply).toBeUndefined()
    await expect(skills.update(k.id, { apply: 'always' })).rejects.toThrow(/only a channel skill/)
  })

  it('keeps names unique per channel, and lists one channel', async () => {
    await skills.create({ name: 'Triage', ...base, scope: { type: 'channel', place: slack } })
    await expect(skills.create({ name: 'triage', ...base, scope: { type: 'channel', place: slack } })).rejects.toThrow(
      ConflictError,
    )
    await skills.create({ name: 'Triage', ...base, scope: { type: 'channel', place: other } })
    await skills.create({ name: 'Triage', ...base })
    expect((await skills.list({ scope: { type: 'channel', place: slack } })).map((k) => k.data.scope.place)).toEqual([slack])
    expect(await skills.list({ scope: { type: 'channel' } })).toHaveLength(2)
  })

  it('offers a channel skill only where the session works, over project and company skills of the same name', async () => {
    const company = await skills.create({ name: 'triage', description: 'company', body: 'c' })
    const project = await skills.create({
      name: 'triage',
      description: 'project',
      body: 'p',
      scope: { type: 'project', projectId: p1 },
    })
    const channel = await skills.create({
      name: 'Triage',
      description: 'channel',
      body: 'ch',
      scope: { type: 'channel', place: slack },
      apply: 'always',
    })
    await skills.create({ name: 'standup', ...base, scope: { type: 'channel', place: other } })

    // Not in the channel: never seen.
    expect((await skills.available({ projectIds: [p1] })).map((s) => s.description)).toEqual(['project'])
    expect((await skills.available({ places: [other] })).map((s) => s.name)).toEqual(['standup', 'triage'])
    await expect(skills.load(channel.id, { projectIds: [p1] })).rejects.toThrow(NotFoundError)

    // In the channel (with the project too): the channel's wins and says what it replaced.
    const here = await skills.available({ projectIds: [p1], places: [slack] })
    expect(here).toEqual([
      expect.objectContaining({
        id: channel.id,
        apply: 'always',
        overrides: project.id,
        scope: { type: 'channel', place: slack },
      }),
    ])
    expect((await skills.available({ places: [slack] }))[0]).toMatchObject({ id: channel.id, overrides: company.id })
    expect((await skills.load('triage', { projectIds: [p1], places: [slack] })).body).toBe('ch')
    // Between places, the first listed wins.
    await skills.create({ name: 'triage', description: 'other', body: 'o', scope: { type: 'channel', place: other } })
    expect((await skills.load('triage', { places: [other, slack] })).body).toBe('o')
    // Switched off: it doesn't override.
    await skills.update(channel.id, { enabled: false })
    expect((await skills.load('triage', { projectIds: [p1], places: [slack] })).body).toBe('p')
  })
})
