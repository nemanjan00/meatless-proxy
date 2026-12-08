import { describe, expect, it } from 'vitest'
import { DEFAULT_TOOLSET, IMPORT_LIMITS, ROUTER_EXCLUDED_TOOLS } from '../src/index.ts'
import { globMatch } from '@mp/core'
import { REPO, stack } from './helpers.ts'

/** projects.import_files: a folder of the employee's own files into a project repository, as one commit. */
describe('projects.import_files', () => {
  const prototype = async (t: Awaited<ReturnType<typeof stack>>) => {
    const fs = t.files.forEmployee(t.employee.id)
    await fs.write('/apps/poll/server.js', 'console.log("poll")')
    await fs.write('/apps/poll/public/index.html', '<h1>poll</h1>')
    await fs.write('/apps/poll/logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]).toString('base64'), {
      encoding: 'base64',
    })
    await fs.write('/apps/poll/node_modules/left-pad/index.js', 'module.exports = 1')
    await fs.write('/apps/poll/.venv/bin/python', '#!')
    await fs.write('/apps/poll/__pycache__/x.pyc', 'x')
    await fs.write('/apps/poll/app.db', 'SQLite format 3')
    await fs.write('/apps/poll/data/votes.json', '[]')
    await fs.write('/apps/poll/.env', 'API_KEY=sk-test')
    await fs.write('/apps/poll/.gitignore', 'logs/\n*.log\n')
    await fs.write('/apps/poll/logs/today.txt', 'x')
    await fs.write('/apps/poll/debug.log', 'x')
  }
  const changesOf = (t: Awaited<ReturnType<typeof stack>>, url: string, sha: string) =>
    t.git.remote(url).commits.get(sha)?.changes ?? {}

  it('commits onto a new branch of its own in an existing project, leaving out what never belongs in a repository', async () => {
    const t = await stack()
    await prototype(t)
    const r = await t.out('projects.import_files', { projectId: t.project.id, from: '/apps/poll', to: 'poll' })
    expect(r).toMatchObject({ project: t.project.data.name, files: 4, to: 'poll' })
    expect(r.branch).toMatch(/^mp\/billing-bot\/import-poll-[0-9a-f]{4}$/)
    expect(r.next).toMatch(/merge request into main/)
    // Pushed, onto its own branch; main untouched.
    expect(t.git.pushes).toEqual([expect.objectContaining({ url: REPO, branch: r.branch, sha: r.commit })])
    expect(t.git.remote(REPO).branches.get('main')).not.toBe(r.commit)
    expect(Object.keys(changesOf(t, REPO, r.commit)).sort()).toEqual([
      'poll/.gitignore',
      'poll/logo.png',
      'poll/public/index.html',
      'poll/server.js',
    ])
    // Binary files go in as bytes.
    expect(changesOf(t, REPO, r.commit)['poll/logo.png']).toBe(
      `base64:${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]).toString('base64')}`,
    )
    expect(r.skippedCount).toBe(8)
    expect(r.skipped.join('\n')).toMatch(/node_modules: dependencies/)
    expect(r.skipped.join('\n')).toMatch(/\.env: an environment file/)
    expect(r.skipped.join('\n')).toMatch(/app\.db: a database/)
    expect(r.skipped.join('\n')).toMatch(/data: a data directory/)
    expect(r.skipped.join('\n')).toMatch(/logs: in \.gitignore/)
    expect(r.skipped.join('\n')).toMatch(/debug\.log: in \.gitignore/)
    // No checkout is left behind.
    expect(t.git.worktrees()).toHaveLength(0)
  })

  it('never onto a protected branch, nor someone else’s', async () => {
    const t = await stack()
    await prototype(t)
    for (const branch of ['main', 'master', 'release/1.0'])
      await expect(
        t.call('projects.import_files', { projectId: t.project.id, from: '/apps/poll', branch }),
        branch,
      ).rejects.toThrow(/protected/)
    await expect(
      t.call('projects.import_files', { projectId: t.project.id, from: '/apps/poll', branch: 'mp/other-bot/x' }),
    ).rejects.toThrow(/isn't one of your branches/)
    expect(t.git.pushes).toEqual([])
  })

  it('only the employee’s own files, and only inside the repository', async () => {
    const t = await stack()
    await prototype(t)
    for (const from of ['/shared/emp_other/x', '/apps/../shared/emp_other', '../etc'])
      await expect(t.call('projects.import_files', { projectId: t.project.id, from }), from).rejects.toThrow(
        /own files|inside your files/,
      )
    for (const to of ['../outside', '.git/hooks'])
      await expect(t.call('projects.import_files', { projectId: t.project.id, from: '/apps/poll', to }), to).rejects.toThrow(
        /inside the repository|off limits/,
      )
    const missing = await t.call('projects.import_files', { projectId: t.project.id, from: '/nothing/here' })
    expect(missing.isError).toBe(true)
    expect(t.git.pushes).toEqual([])
  })

  it('caps what one import copies: big files are left out, too many files or bytes are refused', async () => {
    const t = await stack()
    const fs = t.files.forEmployee(t.employee.id)
    await fs.write('/big/ok.txt', 'ok')
    await fs.write('/big/huge.bin', Buffer.alloc(IMPORT_LIMITS.maxFileBytes + 1).toString('base64'), { encoding: 'base64' })
    const r = await t.out('projects.import_files', { projectId: t.project.id, from: '/big' })
    expect(r).toMatchObject({ files: 1, skippedCount: 1 })
    expect(r.skipped[0]).toMatch(/huge\.bin: over 10 MB/)
    const saved = IMPORT_LIMITS.maxFiles
    IMPORT_LIMITS.maxFiles = 2
    try {
      for (const n of [1, 2, 3]) await fs.write(`/many/${n}.txt`, String(n))
      await expect(t.call('projects.import_files', { projectId: t.project.id, from: '/many' })).rejects.toThrow(/at most 2 files/)
    } finally {
      IMPORT_LIMITS.maxFiles = saved
    }
    expect(t.git.pushes).toHaveLength(1)
  })

  it('into a new harness-hosted project: its empty main starts with the import, by a fast-forward the harness makes', async () => {
    const t = await stack()
    await prototype(t)
    const started: { slug: string; branch: string }[] = []
    let mainFiles = 0
    t.deps.localProjects!.tree = async (_slug, o) => ({
      path: o?.path ?? '',
      ref: o?.ref ?? 'main',
      entries: Array(mainFiles).fill({ name: 'x', type: 'file' }),
    })
    t.deps.localProjects!.startDefaultBranch = async (slug, branch) => {
      started.push({ slug, branch })
      mainFiles = 4
      return { sha: 'abc' }
    }
    const { projectId } = await t.out('projects.create_local', { name: 'Poll' })
    const r = await t.out('projects.import_files', { projectId, from: '/apps/poll' })
    expect(r).toMatchObject({ branch: 'main', files: 4, next: expect.stringContaining('first commit of main') })
    // The employee pushed only its own branch; the harness moved main.
    expect(t.git.pushes).toEqual([expect.objectContaining({ url: 'local:poll', branch: started[0]!.branch })])
    expect(started[0]!.branch).toMatch(/^mp\/billing-bot\/import-poll-/)
    // Once main has files, an import is a branch waiting for review like any other.
    const again = await t.out('projects.import_files', { projectId, from: '/apps/poll', to: 'v2' })
    expect(again.branch).toMatch(/^mp\/billing-bot\/import-poll-/)
    expect(again.next).toMatch(/web UI/)
    expect(started).toHaveLength(1)
    const subs = await t.events.subscriptions.forSession(t.session.id)
    expect(subs.map((s) => s.data.subject.id)).toEqual([`poll/${again.branch}`])
  })

  it('is in the default toolset, not the router, and once per call', async () => {
    expect(DEFAULT_TOOLSET).toContain('projects.import_files')
    expect(ROUTER_EXCLUDED_TOOLS.some((p) => globMatch(p, 'projects.import_files'))).toBe(true)
    const t = await stack()
    await prototype(t)
    const c = t.ctx()
    const a = await t.out('projects.import_files', { projectId: t.project.id, from: '/apps/poll' }, c)
    const b = await t.out('projects.import_files', { projectId: t.project.id, from: '/apps/poll' }, c)
    expect(b.commit).toBe(a.commit)
    expect(t.git.pushes).toHaveLength(1)
  })
})
