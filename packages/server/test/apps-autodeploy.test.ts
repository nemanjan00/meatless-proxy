/**
 * Deploy on push (src/apps/autodeploy.ts): a merge on a harness-hosted project's page, an employee's push and a push the
 * git host reports each deploy the apps that deploy on push from that branch, through the same release path as
 * apps.deploy. Real git with local bare repositories, a fake container runtime.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { App, AutoDeployResult, Apps } from '@mp/apps'
import { fakeRuntime } from '@mp/containers'
import { newId, silentLogger } from '@mp/core'
import type { MpEvent } from '@mp/events'
import { gitCliCache, gitCliLocalRepos } from '@mp/git-cli'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { deployOnGitPush, deployOnPushEvent, reportAutoDeploy } from '../src/apps/autodeploy.ts'
import { FALLBACK_RULES } from '../src/integrations/fallback.ts'
import { mergeLocalBranch } from '../src/local-projects/index.ts'
import { type TestApp, testApp } from './helpers.ts'
import { upstreamApp } from './preview-helpers.ts'

const until = async (what: string, ok: () => Promise<boolean>) => {
  for (let i = 0; i < 500; i++) {
    if (await ok()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error(`timed out waiting for ${what}`)
}

describe('deploy on push, end to end', () => {
  let t: TestApp & { port: number | null }
  let up: Awaited<ReturnType<typeof upstreamApp>>
  let base: string
  let reposDir: string
  let gitEnv: Record<string, string>
  let employeeId: string
  let sessionId: string
  let projectId: string
  let slug: string
  let work: string
  let ana: string

  const git = (args: string[], cwd?: string) =>
    execFileSync('git', ['-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', ...args], {
      cwd,
      env: gitEnv,
      encoding: 'utf8',
    }).trim()
  const tool = async (name: string, args: unknown, requesterId?: string) => {
    const s = t.a.services
    const callId = newId('call')
    const r = await s.tools.execute(name, args, {
      employeeId,
      sessionId,
      runId: 'run_test',
      callId,
      idempotencyKey: `run_test:0:${callId}`,
      ...(requesterId ? { requesterId } : {}),
      secrets: {},
      signal: new AbortController().signal,
      logger: s.logger,
      clock: s.clock,
      emit: () => {},
    })
    if (r.isError) throw new Error(`${name}: ${JSON.stringify(r.output)}`)
    return r.output as any
  }
  /** A commit on the employee's branch, pushed to the harness-hosted repository. */
  const commitOnBranch = (text: string) => {
    writeFileSync(join(work, 'server.js'), text)
    git(['add', '-A'], work)
    git(['commit', '-q', '-m', `poll: ${text}`], work)
    git(['push', '-q', 'origin', 'HEAD:refs/heads/mp/meatless/poll'], work)
    return git(['rev-parse', 'HEAD'], work)
  }
  const app = async () => (await t.a.services.apps.byName('lunch-poll'))!
  const mainSha = () => git(['--git-dir', join(reposDir, `${slug}.git`), 'rev-parse', 'refs/heads/main'])
  const anaMerges = () =>
    mergeLocalBranch(t.a.services, projectId, 'mp/meatless/poll', {
      contactId: ana,
      name: 'Ana',
      email: 'ana@example.com',
      access: 'member',
      via: 'session',
    })

  beforeAll(async () => {
    base = mkdtempSync(join(tmpdir(), 'mp-autodeploy-'))
    reposDir = join(base, 'repos')
    gitEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: base,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    }
    up = await upstreamApp()
    t = await testApp({
      env: { APPS_DOMAIN: 'apps.test', PUBLIC_URL: 'http://mp.test', LOCAL_REPOS_DIR: reposDir },
      overrides: {
        containers: fakeRuntime({ previewTarget: () => ({ host: '127.0.0.1', port: up.port }) }),
        localRepos: gitCliLocalRepos({ root: reposDir, env: gitEnv }),
        git: gitCliCache({ root: join(base, 'cache'), env: gitEnv, localReposDir: reposDir }),
      },
    })
    const s = t.a.services
    employeeId = (await s.directory.employees.byHandle('meatless'))!.id
    sessionId = (await s.sessions.create({ employeeId, title: 'Lunch poll' })).id
    ana = (await s.directory.contacts.create({ name: 'Ana', kind: 'person', access: 'member', email: 'ana@example.com' })).id
    const created = await tool('apps.create', { name: 'lunch-poll' }, ana)
    projectId = created.projectId
    // A repository made for the app deploys on push from its default branch.
    expect(created.deployBranch).toBe('main')
    slug = (await s.directory.projects.require(projectId)).data.repositories![0]!.url.slice('local:'.length)
    work = mkdtempSync(join(base, 'work-'))
    git(['clone', '-q', join(reposDir, `${slug}.git`), work])
    git(['checkout', '-q', '-B', 'mp/meatless/poll'], work)
    const first = commitOnBranch('v1')
    expect(
      (await tool('apps.deploy', { name: 'lunch-poll', ref: 'mp/meatless/poll', start: 'node server.js' })).release.commit,
    ).toBe(first.slice(0, 12))
  })
  afterAll(async () => {
    await t?.close()
    await up?.close()
    rmSync(base, { recursive: true, force: true })
  })

  it("a person's merge into main deploys the merged commit, marked as deployed on push", async () => {
    commitOnBranch('v2')
    const merged = await anaMerges()
    await until('the release of the merge', async () => (await app()).data.currentVersion === 2)
    const [rel] = await t.a.services.apps.releases((await app()).id)
    expect(rel!.data).toMatchObject({
      version: 2,
      status: 'current',
      commit: merged.sha,
      trigger: { kind: 'merge', branch: 'main', by: { kind: 'contact', id: ana } },
      createdBy: { kind: 'contact', id: ana },
    })
    // The API says it was automatic.
    const r = await t.req('GET', '/api/apps/lunch-poll')
    const body = r.body as any
    expect(body.deployBranch).toBe('main')
    expect(body.releases[0].trigger).toEqual({ kind: 'merge', branch: 'main' })
  })

  it('an older commit of main never replaces the release serving, and the same commit deploys once', async () => {
    const serving = mainSha()
    const older = git(['--git-dir', join(reposDir, `${slug}.git`), 'rev-parse', 'refs/heads/main~1'])
    const late = await deployOnGitPush(t.a.services, { url: `local:${slug}`, branch: 'main', sha: older, employeeId, sessionId })
    expect(late.map((x) => [x.app, x.result.queued, x.result.reason])).toEqual([
      ['lunch-poll', false, 'that commit is older than the release serving'],
    ])
    const again = await deployOnGitPush(t.a.services, {
      url: `local:${slug}`,
      branch: 'main',
      sha: serving,
      employeeId,
      sessionId,
    })
    expect(again[0]!.result).toMatchObject({ queued: false, reason: expect.stringMatching(/already the release serving/) })
    expect((await app()).data.version).toBe(2)
  })

  it('employees still never push main: deploy on push there comes from people merging', async () => {
    await tool('git.checkout', { projectId })
    await expect(tool('git.push', { branch: 'main' })).rejects.toThrow(/protected/)
  })

  it('an app with deploy on push off only deploys when asked', async () => {
    const s = t.a.services
    const a = await app()
    await s.apps.settings(a.id, { deployBranch: null }, { ref: { kind: 'contact', id: ana }, admin: true })
    commitOnBranch('v3')
    await anaMerges()
    await new Promise((r) => setTimeout(r, 50))
    expect((await app()).data.version).toBe(2)
    expect((await app()).data.deployQueued).toBeUndefined()
  })
})

describe('deploy on push: which apps a push is for', () => {
  const SHA = 'ab'.repeat(20)
  const project = (url: string) => ({ id: 'prj_1', data: { name: 'Lunch', repositories: [{ url }] } })
  const fakeApp = (o: Partial<App['data']> = {}) =>
    ({ id: 'app_1', data: { name: 'lunch-poll', deployBranch: 'main', source: { repo: 'prj_1' }, ...o } }) as unknown as App
  const services = (url: string, apps: App[] = [fakeApp()]) => {
    const calls: unknown[] = []
    const s = {
      logger: silentLogger,
      directory: { projects: { get: async (id: string) => (id === 'prj_1' ? project(url) : null) } },
      apps: {
        list: async () => apps,
        autoDeploy: async (input: unknown) => {
          calls.push(input)
          return { queued: true, done: Promise.resolve(null) } as AutoDeployResult
        },
      } as unknown as Apps,
    }
    return { s: s as never, calls }
  }
  const push = (source: string, payload: Record<string, unknown>) =>
    ({ id: 'evt_1', data: { source, type: 'push', payload, routed: false, receivedAt: '' } }) as unknown as MpEvent

  it('a GitLab push to the deploy branch of the app’s repository', async () => {
    const { s, calls } = services('git@gitlab.example.com:acme/lunch.git')
    await deployOnPushEvent(s, push('integration:gitlab', { project: 'acme/lunch', branch: 'main', after: SHA, actor: 'ana' }))
    expect(calls).toEqual([
      { appId: 'app_1', commit: SHA, trigger: { kind: 'webhook', branch: 'main', actor: 'ana', eventId: 'evt_1' } },
    ])
  })

  it('a GitHub push, by repository', async () => {
    const { s, calls } = services('https://github.com/acme/lunch.git')
    await deployOnPushEvent(s, push('integration:github', { repo: 'acme/lunch', branch: 'main', after: SHA }))
    expect(calls).toHaveLength(1)
  })

  it('nothing for another branch, a deleted branch, another repository, the other host or no commit', async () => {
    const { s, calls } = services('git@gitlab.example.com:acme/lunch.git')
    await deployOnPushEvent(s, push('integration:gitlab', { project: 'acme/lunch', branch: 'dev', after: SHA }))
    await deployOnPushEvent(s, push('integration:gitlab', { project: 'acme/lunch', branch: 'main', after: SHA, deleted: true }))
    await deployOnPushEvent(s, push('integration:gitlab', { project: 'acme/other', branch: 'main', after: SHA }))
    await deployOnPushEvent(s, push('integration:github', { repo: 'acme/lunch', branch: 'main', after: SHA }))
    await deployOnPushEvent(s, push('integration:gitlab', { project: 'acme/lunch', branch: 'main', after: '0000' }))
    await deployOnPushEvent(s, push('integration:linear', { project: 'acme/lunch', branch: 'main', after: SHA }))
    expect(calls).toEqual([])
    // An app deploying from files, or with it off, is never asked.
    const off = services('git@gitlab.example.com:acme/lunch.git', [
      fakeApp({ deployBranch: undefined }),
      fakeApp({ source: { files: '/apps/x' } }),
    ])
    await deployOnPushEvent(off.s, push('integration:gitlab', { project: 'acme/lunch', branch: 'main', after: SHA }))
    expect(off.calls).toEqual([])
  })

  it("an employee's push to a harness-hosted repository", async () => {
    const { s, calls } = services('local:lunch')
    await deployOnGitPush(s, { url: 'local:lunch', branch: 'main', sha: SHA, employeeId: 'emp_1', sessionId: 'ses_1' })
    await deployOnGitPush(s, { url: 'local:other', branch: 'main', sha: SHA, employeeId: 'emp_1', sessionId: 'ses_1' })
    expect(calls).toEqual([
      { appId: 'app_1', commit: SHA, trigger: { kind: 'push', branch: 'main', by: { kind: 'employee', id: 'emp_1' } } },
    ])
  })
})

describe('deploy on push: how it went', () => {
  let t: TestApp & { port: number | null }
  beforeAll(async () => {
    t = await testApp({ overrides: { containers: fakeRuntime() } })
  })
  afterAll(async () => {
    await t?.close()
  })

  it('a failure tags the owner in an alert and is an event the maintainer gets; a success is an event only', async () => {
    const s = t.a.services
    const employeeId = (await s.directory.employees.byHandle('meatless'))!.id
    const owner = await s.directory.contacts.create({
      name: 'Ana',
      kind: 'person',
      access: 'member',
      handles: [{ system: 'mp', id: 'ana' }],
    })
    const a = await s.apps.create({ name: 'tally', employeeId, ownerContactId: owner.id })
    const posted: { key: string; text: string; tags?: string[] }[] = []
    const alerts = {
      post: async (key: string, data: { text: string; tags?: string[] }) => {
        posted.push({ key, ...data })
        return 'msg'
      },
    }
    const trigger = { kind: 'merge' as const, branch: 'main' }
    await reportAutoDeploy(s, alerts as never, {
      appId: a.id,
      name: 'tally',
      commit: 'cd'.repeat(20),
      trigger,
      ok: true,
      version: 2,
      releaseId: 'apr_2',
    })
    await reportAutoDeploy(s, alerts as never, {
      appId: a.id,
      name: 'tally',
      commit: 'ef'.repeat(20),
      trigger,
      ok: false,
      version: 3,
      releaseId: 'apr_3',
      error: 'nothing answered on port 3000',
    })
    await reportAutoDeploy(s, alerts as never, {
      appId: a.id,
      name: 'tally',
      commit: '01'.repeat(20),
      trigger,
      ok: false,
      skipped: 'older',
    })
    expect(posted).toEqual([
      expect.objectContaining({
        key: `app.deploy-failed:${a.id}:${'ef'.repeat(20)}`,
        tags: ['@ana'],
        text: expect.stringContaining('keeps serving'),
      }),
    ])
    const events = await s.rawEvents.query({ source: 'apps' })
    const mine = events.filter((e) => e.data.subject?.id === 'tally')
    expect(mine.map((e) => [e.data.type, e.data.subject, e.data.employeeId])).toEqual([
      ['app.deployed', { system: 'app', id: 'tally' }, employeeId],
      ['app.deploy_failed', { system: 'app', id: 'tally' }, employeeId],
    ])
    // Only a failure is worth a router run of the maintainer when no session follows the app.
    const rule = FALLBACK_RULES.apps!
    expect(await rule(mine[0]!, {} as never)).toBe(false)
    expect(await rule(mine[1]!, {} as never)).toBe(true)
  })
})
