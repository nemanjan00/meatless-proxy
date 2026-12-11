import { describe, expect, it } from 'vitest'
import { branchFor, ownsBranch } from '../src/tools/git.ts'
import { REPO, stack } from './helpers.ts'

const ana = { key: 'ana', data: { name: 'Ana' } }

describe('branch names per project', () => {
  it('branchFor: the project pattern wins, then the employee prefix, then the default', () => {
    expect(branchFor(ana, 'fix-login')).toBe('mp/ana/fix-login')
    expect(branchFor(ana, 'fix-login', { data: { branchPattern: 'mp-{employee}_{slug}' } })).toBe('mp-ana_fix-login')
    const prefixed = { ...ana, data: { ...ana.data, git: { branchPrefix: 'bots/ana/' } } }
    expect(branchFor(prefixed, 'x')).toBe('bots/ana/x')
    expect(branchFor(prefixed, 'x', { data: { branchPattern: 'ai_{employee}_{slug}' } })).toBe('ai_ana_x')
    // An invalid stored pattern is never used: the default keeps ownership provable.
    expect(branchFor(ana, 'x', { data: { branchPattern: 'mp/{slug}' } })).toBe('mp/ana/x')
    expect(branchFor(ana, 'eng-1-fix', { data: { branchPattern: 'feature/{employee}-{slug}' } })).toBe('feature/ana-eng-1-fix')
  })

  it('ownsBranch: own checkouts, then the pattern, never another employee', () => {
    const project = { data: { branchPattern: 'mp-{employee}_{slug}' } }
    expect(ownsBranch(ana, 'mp-ana_fix', { project })).toBe(true)
    expect(ownsBranch(ana, 'mp-bo_fix', { project })).toBe(false)
    expect(ownsBranch(ana, 'mp-ana-b_fix', { project })).toBe(false)
    // A checkout made before the pattern changed keeps its branch.
    expect(ownsBranch(ana, 'mp/ana/old-work', { project, checkouts: ['mp/ana/old-work'] })).toBe(true)
    expect(ownsBranch(ana, 'mp/ana/other', { project })).toBe(false)
    expect(ownsBranch(ana, 'mp/ana/other')).toBe(true)
    expect(ownsBranch(ana, 'mp/bo/other')).toBe(false)
  })

  it('checks out and pushes with the project pattern', async () => {
    const t = await stack()
    await t.directory.projects.update(t.project.id, { branchPattern: 'mp-{employee}_{slug}' })
    const w = await t.out('git.checkout', { projectId: t.project.id })
    expect(w.branch).toBe(`mp-billing-bot_${t.session.data.slug}`)
    await t.out('git.write_file', { path: 'a.txt', content: 'a' })
    await t.out('git.commit', { message: 'Add a' })
    expect(await t.out('git.push', {})).toMatchObject({ pushed: w.branch })
    expect(t.git.pushes).toEqual([expect.objectContaining({ url: REPO, branch: w.branch })])
  })

  it("never pushes protected branches or another employee's, whatever the pattern", async () => {
    const t = await stack()
    await t.directory.projects.update(t.project.id, { branchPattern: 'mp-{employee}_{slug}' })
    await t.out('git.checkout', { projectId: t.project.id })
    for (const b of ['main', 'master', 'release/2026', 'refs/heads/main'])
      await expect(t.call('git.push', { branch: b }), b).rejects.toThrow(/protected/)
    for (const b of ['mp-bo_fix', 'mp-billing-bot-2_fix', 'mp/billing-bot/fix', 'feature/x'])
      await expect(t.call('git.push', { branch: b }), b).rejects.toThrow(/not allowed/)
    await expect(t.call('git.push', { branch: 'mp-billing-bot_x:main' })).rejects.toThrow(/not a valid branch/)
    expect(t.git.pushes).toEqual([])
  })

  it("with a dash after the employee, pushes its own branches and never a longer-named employee's", async () => {
    const t = await stack()
    await t.directory.projects.update(t.project.id, { branchPattern: 'feature/{employee}-{slug}' })
    await t.directory.employees.create({ name: 'Billing Bot 2' })
    const w = await t.out('git.checkout', { projectId: t.project.id })
    expect(w.branch).toBe(`feature/billing-bot-${t.session.data.slug}`)
    await t.out('git.write_file', { path: 'a.txt', content: 'a' })
    await t.out('git.commit', { message: 'Add a' })
    expect(await t.out('git.push', {})).toMatchObject({ pushed: w.branch })
    // billing-bot-2's branch matches billing-bot's pattern too, but is the longer key's.
    await expect(t.call('git.push', { branch: 'feature/billing-bot-2-fix' })).rejects.toThrow(/not allowed/)
    await expect(t.call('git.push', { branch: 'feature/eng-12-fix' })).rejects.toThrow(/not allowed/)
  })

  it("never pushes the branch of another session that is working right now, and does once it's done", async () => {
    const t = await stack()
    const owner = await t.out('git.checkout', { projectId: t.project.id })
    await t.out('git.write_file', { path: 'a.txt', content: 'a' })
    await t.out('git.commit', { message: 'Add a' })
    await t.out('git.push', {})
    // A second session starts from the owner's branch and tries to push its own work there while the owner works.
    const other = await t.newSession('helper')
    const run = await t.startRun(other.id)
    const c = t.ctxFor(other.id, run.id)
    await t.out('git.checkout', { projectId: t.project.id, ref: owner.branch }, c)
    await t.out('git.write_file', { path: 'b.txt', content: 'b' }, c)
    await t.out('git.commit', { message: 'Add b' }, c)
    const refused = await t.call('git.push', { branch: owner.branch }, c)
    expect(refused.isError).toBe(true)
    expect(JSON.stringify(refused.output)).toMatch(/working right now/)
    expect(JSON.stringify(refused.output)).toContain(t.session.id)
    // Its own branch is fine, and so is the owner's once the owner's run has ended.
    expect((await t.call('git.push', {}, c)).isError).toBeFalsy()
    await t.sessions.transition(t.run.id, 'running', 'completed', { result: { status: 'completed', output: 'done' } })
    expect((await t.call('git.push', { branch: owner.branch }, c)).isError).toBeFalsy()
  })

  it('a pattern that names a protected branch still never pushes it', async () => {
    const t = await stack()
    // Stored straight in the record (the API refuses nothing here: the name is valid and owned).
    await t.directory.projects.update(t.project.id, { branchPattern: 'release/{employee}/{slug}' })
    await expect(t.call('git.checkout', { projectId: t.project.id }).then(() => t.call('git.push', {}))).rejects.toThrow(
      /protected/,
    )
    expect(t.git.pushes).toEqual([])
  })

  it('a checkout from before a pattern change still pushes its branch', async () => {
    const t = await stack()
    const w = await t.out('git.checkout', { projectId: t.project.id })
    expect(w.branch).toBe(`mp/billing-bot/${t.session.data.slug}`)
    await t.directory.projects.update(t.project.id, { branchPattern: 'mp-{employee}_{slug}' })
    await t.out('git.write_file', { path: 'a.txt', content: 'a' })
    await t.out('git.commit', { message: 'Add a' })
    expect(await t.out('git.push', {})).toMatchObject({ pushed: w.branch })
  })
})
