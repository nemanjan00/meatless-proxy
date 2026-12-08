/**
 * projects.import_files against real git (src/local-projects startDefaultBranch): a prototype in the employee's files
 * becomes the first commit of a new harness-hosted project's main; later imports are branches waiting for review.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newId } from '@mp/core'
import { gitCliCache, gitCliLocalRepos } from '@mp/git-cli'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type TestApp, testApp } from './helpers.ts'

describe('importing files into a harness-hosted project', () => {
  let t: TestApp & { port: number | null }
  let base: string
  let employeeId: string
  let sessionId: string

  const tool = async (name: string, args: unknown) => {
    const s = t.a.services
    const callId = newId('call')
    const r = await s.tools.execute(name, args, {
      employeeId,
      sessionId,
      runId: 'run_test',
      callId,
      idempotencyKey: `run_test:0:${callId}`,
      secrets: {},
      signal: new AbortController().signal,
      logger: s.logger,
      clock: s.clock,
      emit: () => {},
    })
    if (r.isError) throw new Error(`${name}: ${JSON.stringify(r.output)}`)
    return r.output as any
  }

  beforeAll(async () => {
    base = mkdtempSync(join(tmpdir(), 'mp-import-'))
    const reposDir = join(base, 'repos')
    const env = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: base,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    }
    t = await testApp({
      env: { LOCAL_REPOS_DIR: reposDir, WORKTREES_DIR: join(base, 'worktrees') },
      overrides: {
        localRepos: gitCliLocalRepos({ root: reposDir, env }),
        git: gitCliCache({ root: join(base, 'cache'), env, localReposDir: reposDir }),
      },
    })
    const s = t.a.services
    employeeId = (await s.directory.employees.byHandle('meatless'))!.id
    sessionId = (await s.sessions.create({ employeeId, title: 'Poll' })).id
    const fs = s.files.forEmployee(employeeId)
    await fs.write('/apps/poll/server.js', 'console.log("poll")')
    await fs.write('/apps/poll/package.json', '{"name":"poll"}')
    await fs.write('/apps/poll/node_modules/x/index.js', 'x')
    await fs.write('/apps/poll/app.db', 'SQLite format 3')
  })
  afterAll(async () => {
    await t?.close()
    rmSync(base, { recursive: true, force: true })
  })

  it('the first import is main’s first commit; the next one is a branch for review', async () => {
    const s = t.a.services
    const { projectId } = await tool('projects.create_local', { name: 'Poll' })
    const slug = (await s.directory.projects.require(projectId)).data.repositories![0]!.url.slice('local:'.length)
    const first = await tool('projects.import_files', { projectId, from: '/apps/poll' })
    expect(first).toMatchObject({ branch: 'main', files: 2, skippedCount: 2 })
    const tree = await s.localRepos.tree(slug)
    expect(tree.entries.map((e) => e.name).sort()).toEqual(['package.json', 'server.js'])
    // The import branch was merged into main and removed: nothing waits for review.
    expect(await s.localRepos.branches(slug)).toEqual([])
    const second = await tool('projects.import_files', { projectId, from: '/apps/poll', to: 'copy' })
    expect(second.branch).toMatch(/^mp\/meatless\/import-poll-/)
    expect((await s.localRepos.tree(slug)).entries.map((e) => e.name)).not.toContain('copy')
    const waiting = await s.localRepos.branches(slug)
    expect(waiting.map((b) => [b.name, b.ahead])).toEqual([[second.branch, 1]])
    // The employee still can't push main itself.
    await tool('git.checkout', { projectId })
    await expect(tool('git.push', { branch: 'main' })).rejects.toThrow(/protected/)
  })
})
