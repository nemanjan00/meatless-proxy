/**
 * Moving a harness-hosted repository to GitLab or GitHub (src/local-projects/promote.ts): a person's action with the
 * deployment's token; the history and branches arrive, the project's URL switches, an app built from it still deploys,
 * and no employee can do it. Fake GitLab and GitHub APIs, real git with local bare repositories.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeRuntime } from '@mp/containers'
import { DeniedError, newId, ValidationError } from '@mp/core'
import { gitCliCache, gitCliLocalRepos } from '@mp/git-cli'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { REPOSITORY_MOVE_KIND, promoteLocalProject } from '../src/local-projects/index.ts'
import { type TestApp, testApp } from './helpers.ts'
import { upstreamApp } from './preview-helpers.ts'

describe('moving an app’s repository to a git host', () => {
  let t: TestApp & { port: number | null }
  let up: Awaited<ReturnType<typeof upstreamApp>>
  let base: string
  let reposDir: string
  let gitEnv: Record<string, string>
  let employeeId: string
  let sessionId: string
  let ana: { id: string; headers: Record<string, string> }
  let bo: { id: string; headers: Record<string, string> }
  let projectId: string
  let slug: string
  let sha: string
  let n = 0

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
  const person = async (name: string) => {
    const c = await t.a.services.directory.contacts.create({
      name,
      kind: 'person',
      access: 'member',
      email: `${name.toLowerCase()}@example.com`,
    })
    return { id: c.id, headers: await t.as(c.id, { access: 'member' }) }
  }

  /** A fake GitLab: the namespace, and a new project that is a local bare repository. */
  const fakeGitlab = (calls: { url: string; init: RequestInit }[]) =>
    (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input)
      calls.push({ url, init })
      if (url.includes('/api/v4/namespaces/')) return Response.json({ id: 7, full_path: 'acme/tools' })
      if (url.endsWith('/api/v4/projects') && init.method === 'POST') {
        const remote = join(base, `gitlab-${++n}.git`)
        mkdirSync(remote)
        git(['init', '--quiet', '--bare', '-b', 'main', remote])
        return Response.json(
          {
            ssh_url_to_repo: `file://${remote}`,
            http_url_to_repo: `file://${remote}`,
            web_url: 'https://gitlab.example.com/acme/tools/lunch-poll',
          },
          { status: 201 },
        )
      }
      return Response.json({ message: 'not found' }, { status: 404 })
    }) as typeof fetch

  beforeAll(async () => {
    base = mkdtempSync(join(tmpdir(), 'mp-promote-'))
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
    ana = await person('Ana')
    bo = await person('Bo')
    projectId = (await tool('apps.create', { name: 'lunch-poll' }, ana.id)).projectId
    slug = (await s.directory.projects.require(projectId)).data.repositories![0]!.url.slice('local:'.length)
    const work = mkdtempSync(join(base, 'work-'))
    git(['clone', '-q', join(reposDir, `${slug}.git`), work])
    git(['checkout', '-q', '-B', 'mp/meatless/poll'], work)
    writeFileSync(join(work, 'server.js'), 'console.log("poll")')
    git(['add', '-A'], work)
    git(['commit', '-q', '-m', 'poll: first'], work)
    git(['tag', 'v1'], work)
    git(['push', '-q', 'origin', 'HEAD:refs/heads/mp/meatless/poll', 'refs/tags/v1'], work)
    sha = git(['rev-parse', 'HEAD'], work)
    expect(
      (await tool('apps.deploy', { name: 'lunch-poll', ref: 'mp/meatless/poll', start: 'node server.js' })).release.commit,
    ).toBe(sha.slice(0, 12))
  })
  afterAll(async () => {
    await t?.close()
    await up?.close()
    rmSync(base, { recursive: true, force: true })
  })

  it('needs the deployment token, and says which one and which scope', async () => {
    await expect(
      promoteLocalProject(
        t.a.services,
        projectId,
        { host: 'gitlab', namespace: 'acme/tools', visibility: 'private' },
        { contactId: ana.id, access: 'member' },
        { fetch: fakeGitlab([]) },
      ),
    ).rejects.toThrow(/GITLAB_REPOS_TOKEN .*api scope/)
  })

  it('is for people who own it: never an employee, nor another member', async () => {
    await t.a.services.secrets.set('GITLAB_REPOS_TOKEN', 'glpat-test-0000', { type: 'global' })
    await expect(
      promoteLocalProject(
        t.a.services,
        projectId,
        { host: 'gitlab', namespace: 'acme/tools', visibility: 'private' },
        { contactId: bo.id, access: 'member' },
        { fetch: fakeGitlab([]) },
      ),
    ).rejects.toBeInstanceOf(DeniedError)
    const r = await t.req(
      'POST',
      `/api/projects/${projectId}/local/promote`,
      { host: 'gitlab', namespace: 'acme/tools', visibility: 'private' },
      bo.headers,
    )
    expect(r.status).toBe(403)
    // No tool moves a repository: employees can only suggest it to the owner.
    expect(
      t.a.services.tools
        .list()
        .map((x) => x.name)
        .filter((x) => /promote|move_repo|attach_remote/.test(x)),
    ).toEqual([])
  })

  it('creates the repository, pushes every branch and tag, switches the project, and the app still deploys', async () => {
    const calls: { url: string; init: RequestInit }[] = []
    const out = await promoteLocalProject(
      t.a.services,
      projectId,
      { host: 'gitlab', namespace: 'acme/tools', visibility: 'internal' },
      { contactId: ana.id, access: 'member' },
      { fetch: fakeGitlab(calls) },
    )
    expect(out.branches).toEqual(expect.arrayContaining(['main', 'mp/meatless/poll']))
    expect(out.previousUrl).toBe(`local:${slug}`)
    const remote = out.url.slice('file://'.length)
    expect(git(['--git-dir', remote, 'rev-parse', 'refs/heads/mp/meatless/poll'])).toBe(sha)
    expect(git(['--git-dir', remote, 'rev-parse', 'refs/tags/v1^{commit}'])).toBe(sha)
    // The token went in the API's header, and nowhere it's kept.
    expect((calls[0]!.init.headers as Record<string, string>)['private-token']).toBe('glpat-test-0000')
    expect(JSON.parse(String(calls[1]!.init.body))).toMatchObject({ namespace_id: 7, visibility: 'internal', name: slug })
    const project = await t.a.services.directory.projects.require(projectId)
    expect(project.data.repositories![0]).toMatchObject({ url: out.url, httpUrl: out.httpUrl, previousUrl: `local:${slug}` })
    expect(JSON.stringify(project.data)).not.toContain('glpat-test')
    const moves = await t.a.services.records.query(REPOSITORY_MOVE_KIND, { where: { projectId } })
    expect(moves.items.map((m: any) => [m.data.host, m.data.by])).toEqual([['gitlab', ana.id]])
    // Its releases are unchanged, and the next deploy fetches the same commit from the new host.
    const app = (await t.a.services.apps.byName('lunch-poll'))!
    expect(app.data.deployBranch ?? null).toBe(null)
    const again = await tool('apps.deploy', { name: 'lunch-poll', ref: 'mp/meatless/poll' })
    expect(again.release.commit).toBe(sha.slice(0, 12))
    // Nothing left to move.
    await expect(
      promoteLocalProject(
        t.a.services,
        projectId,
        { host: 'gitlab', namespace: 'acme/tools', visibility: 'private' },
        { contactId: ana.id, access: 'admin' },
        { fetch: fakeGitlab([]) },
      ),
    ).rejects.toBeInstanceOf(ValidationError)
  })

  it('GitHub: a token without the scope gets an exact answer', async () => {
    const other = await tool('apps.create', { name: 'board-app' }, ana.id)
    await t.a.services.secrets.set('GITHUB_REPOS_TOKEN', 'ghp-test-0000', { type: 'global' })
    const github = (async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/user')) return Response.json({ login: 'ana-example' })
      return Response.json({ message: 'Resource not accessible by personal access token' }, { status: 403 })
    }) as typeof fetch
    await expect(
      promoteLocalProject(
        t.a.services,
        other.projectId,
        { host: 'github', namespace: 'acme', visibility: 'private' },
        { contactId: ana.id, access: 'member' },
        { fetch: github },
      ),
    ).rejects.toThrow(/repo scope/)
  })
})
