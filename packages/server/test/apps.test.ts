/**
 * Apps (src/apps, docs/spec.md "Apps"): an employee makes one (a project with a repository the harness hosts), pushes a
 * branch and deploys it; the stable address serves whoever it is shared with (and nobody else), on its own origin; a
 * sleeping app shows a "Starting…" page or makes API calls wait; maintainers, owners and admins; employees leaving;
 * backups; previews' own /data. Real git in temp dirs, the fake container runtime pointed at a stub HTTP server.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BACKUP_SCRIPT } from '@mp/apps'
import { type FakeRuntime, fakeRuntime } from '@mp/containers'
import { newId } from '@mp/core'
import { gitCliCache, gitCliLocalRepos } from '@mp/git-cli'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { APP_COOKIE } from '../src/apps/front.ts'
import { backupApps } from '../src/apps/backup.ts'
import { dropLeavingMaintainer } from '../src/apps/maintainers.ts'
import { createAuthSession } from '../src/auth/sessions.ts'
import { type TestApp, testApp } from './helpers.ts'
import { freePort, rawRequest, setCookieOf, upstreamApp } from './preview-helpers.ts'

const HARNESS = 'http://mp.test'
const APPS = 'apps.test'
const HOST = `lunch-poll.${APPS}`

describe('apps', () => {
  let t: TestApp & { port: number | null }
  let rt: FakeRuntime
  let up: Awaited<ReturnType<typeof upstreamApp>>
  let pp: number
  let base: string
  let reposDir: string
  let gitEnv: Record<string, string>
  let employeeId: string
  let ana: { id: string; headers: Record<string, string> }
  let bo: { id: string; headers: Record<string, string> }
  let vic: { id: string; headers: Record<string, string> }
  let gia: { id: string; headers: Record<string, string> }
  let sessionId: string
  let projectId: string
  let slug: string
  const shas: string[] = []

  const git = (args: string[], cwd?: string) =>
    execFileSync('git', ['-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', ...args], {
      cwd,
      env: gitEnv,
      encoding: 'utf8',
    }).trim()

  /** Calls a stdlib tool as an employee's run, for the person it works for. */
  const call = async (name: string, args: unknown, as = employeeId, requesterId?: string) => {
    const s = t.a.services
    const callId = newId('call')
    return s.tools.execute(name, args, {
      employeeId: as,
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
  }
  const tool = async (name: string, args: unknown, requesterId?: string) => {
    const r = await call(name, args, employeeId, requesterId)
    if (r.isError) throw new Error(`${name}: ${JSON.stringify(r.output)}`)
    return r.output as any
  }
  const person = async (name: string, access: 'viewer' | 'member') => {
    const c = await t.a.services.directory.contacts.create({
      name,
      kind: 'person',
      access,
      email: `${name.toLowerCase()}@example.com`,
    })
    return { id: c.id, headers: await t.as(c.id, { access }) }
  }
  /** Pushes a commit to a branch of the app's repository, as someone working on it would. */
  const push = (branch: string, text: string) => {
    const work = mkdtempSync(join(base, 'work-'))
    git(['clone', '-q', join(reposDir, `${slug}.git`), work])
    try {
      git(['checkout', '-q', '-B', branch, `origin/${branch}`], work)
    } catch {
      git(['checkout', '-q', '-B', branch], work)
    }
    writeFileSync(join(work, 'server.js'), text)
    git(['add', '-A'], work)
    git(['commit', '-q', '-m', `poll: ${text}`], work)
    git(['push', '-q', '-f', 'origin', `HEAD:refs/heads/${branch}`], work)
    const sha = git(['rev-parse', 'HEAD'], work)
    rmSync(work, { recursive: true, force: true })
    return sha
  }
  const open = async (url: string, headers: Record<string, string> = {}) => {
    const res = await t.a.app.request(url, { headers })
    return { status: res.status, location: res.headers.get('location') ?? '', body: await res.text() }
  }
  /** Signs someone into the app: the harness's bounce, then the token exchanged on the app's origin. Returns the cookie. */
  const enter = async (headers: Record<string, string>, path = '/') => {
    const r = await open(`${HARNESS}/apps/open?app=lunch-poll&path=${encodeURIComponent(path)}`, headers)
    expect(r.status, r.body).toBe(302)
    const u = new URL(r.location)
    expect(u.host).toBe(HOST)
    const ex = await rawRequest(pp, `${u.pathname}${u.search}`, { host: HOST })
    expect(ex.status, ex.body).toBe(302)
    expect(ex.headers.location).toBe(path)
    const line = setCookieOf(ex.headers, APP_COOKIE)!
    expect(line).toMatch(/HttpOnly/)
    expect(line).not.toMatch(/Domain=/i)
    // Used once only.
    expect((await rawRequest(pp, `${u.pathname}${u.search}`, { host: HOST })).status).toBe(401)
    return line.split(';')[0]!
  }
  const appReq = (cookie: string, path = '/echo', extra: Record<string, string> = {}) =>
    rawRequest(pp, path, { host: HOST, cookie, 'sec-fetch-dest': 'empty', ...extra })

  beforeAll(async () => {
    base = mkdtempSync(join(tmpdir(), 'mp-apps-'))
    reposDir = join(base, 'repos')
    gitEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: base,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    }
    up = await upstreamApp()
    rt = fakeRuntime({ previewTarget: () => ({ host: '127.0.0.1', port: up.port }) })
    pp = await freePort()
    t = await testApp({
      http: true,
      env: {
        PREVIEW_PORT: String(pp),
        PREVIEW_DOMAIN: 'preview.test',
        APPS_DOMAIN: APPS,
        APPS_PUBLIC: 'true',
        PUBLIC_URL: HARNESS,
        LOCAL_REPOS_DIR: reposDir,
        ENV_IDLE_STOP_MINUTES: '0',
      },
      overrides: {
        containers: rt,
        localRepos: gitCliLocalRepos({ root: reposDir, env: gitEnv }),
        git: gitCliCache({ root: join(base, 'cache'), env: gitEnv, localReposDir: reposDir }),
      },
    })
    const s = t.a.services
    employeeId = (await s.directory.employees.byHandle('meatless'))!.id
    sessionId = (await s.sessions.create({ employeeId, title: 'Lunch poll' })).id
    ana = await person('Ana', 'member')
    bo = await person('Bo', 'member')
    vic = await person('Vic', 'viewer')
    const giaId = (await s.directory.contacts.create({ name: 'Gia', kind: 'person', access: 'none' } as never)).id
    const sid = await createAuthSession(s, giaId, 'slack', { guest: true })
    gia = { id: giaId, headers: { cookie: `mp_session=${sid}; mp_csrf=csrf-test`, 'x-mp-csrf': 'csrf-test' } }
  })
  afterAll(async () => {
    await t?.close()
    await up?.close()
    rmSync(base, { recursive: true, force: true })
  })

  it('apps.create makes a project the harness hosts; a pushed branch deploys as a release of one commit', async () => {
    const made = await tool('apps.create', { name: 'lunch-poll', description: 'Vote for lunch' }, ana.id)
    expect(made).toMatchObject({ name: 'lunch-poll', status: 'new', owner: ana.id, maintainers: [employeeId] })
    projectId = made.projectId
    expect(made.repository).toMatch(/^local:/)
    slug = made.repository.slice('local:'.length)
    shas.push(push('mp/meatless/poll', 'console.log("v1")'))
    const r = await tool('apps.deploy', { name: 'lunch-poll', ref: 'mp/meatless/poll', start: 'node server.js', port: 8080 })
    expect(r).toMatchObject({ status: 'running', serving: 1, url: `http://${HOST}/`, projectId })
    expect(r.release).toMatchObject({ version: 1, commit: shas[0]!.slice(0, 12), subject: 'poll: console.log("v1")' })
    const app = (await t.a.services.apps.byName('lunch-poll'))!
    expect(rt.readFile(app.data.envId!, '/app/server.js')).toBe('console.log("v1")')
    expect(rt.envs().find((e) => e.info.id === app.data.envId)!.spec.env).toMatchObject({
      DATABASE_URL: 'sqlite:///data/app.db',
      PORT: '8080',
      APP_URL: `http://${HOST}/`,
    })
    // A second commit, then back to the first.
    shas.push(push('mp/meatless/poll', 'console.log("v2")'))
    const v2 = await tool('apps.deploy', { name: 'lunch-poll' })
    expect(v2.release.commit).toBe(shas[1]!.slice(0, 12))
    const back = await tool('apps.rollback', { name: 'lunch-poll', version: 1 })
    expect(back.serving).toBe(1)
    const now = (await t.a.services.apps.byName('lunch-poll'))!
    expect(rt.readFile(now.data.envId!, '/app/server.js')).toBe('console.log("v1")')
    // The project page lists it; the API shows the commits.
    const list = await t.req('GET', `/api/apps?projectId=${projectId}`)
    expect(list.body.map((a: any) => a.name)).toEqual(['lunch-poll'])
    const detail = await t.req('GET', '/api/apps/lunch-poll')
    expect(detail.body.releases.map((x: any) => [x.version, x.commit, x.status])).toEqual([
      [2, shas[1], 'previous'],
      [1, shas[0], 'current'],
    ])
    expect(detail.body.maintainers).toEqual([{ id: employeeId, name: expect.any(String) }])
  })

  it('the address serves whoever it is shared with, on its own origin, and nobody else', async () => {
    // A page load without a cookie goes to the harness; anything else is refused.
    const nav = await rawRequest(pp, '/page?x=1', { host: HOST, 'sec-fetch-dest': 'document' })
    expect(nav.status).toBe(302)
    expect(nav.headers.location).toBe(`${HARNESS}/apps/open?app=lunch-poll&path=%2Fpage%3Fx%3D1`)
    expect((await rawRequest(pp, '/api/x', { host: HOST, 'sec-fetch-dest': 'empty' })).status).toBe(401)
    // Not signed in: sign in (Google, one click), then back.
    const anon = await open(`${HARNESS}/apps/open?app=lunch-poll&path=%2F`)
    expect(anon.status).toBe(302)
    expect(anon.location).toMatch(/^\/auth\/signin\?next=%2Fapps%2Fopen.*provider=google/)
    // The owner gets in; the app sees who is looking, and none of the harness's cookies.
    const cookie = await enter(ana.headers, '/page?x=1')
    const r = await appReq(`${cookie}; theme=dark; mp_session=stolen`)
    expect(r.status, r.body).toBe(200)
    const seen = up.seen.at(-1)!
    expect(seen.headers['x-vegan-user']).toBe(ana.id)
    expect(seen.headers.cookie).toBe('theme=dark')
    expect(seen.headers.host).toBe(HOST)
    // Someone it isn't shared with: no, and a forged header changes nothing.
    expect((await open(`${HARNESS}/apps/open?app=lunch-poll&path=%2F`, bo.headers)).status).toBe(403)
    expect((await open(`${HARNESS}/apps/open?app=lunch-poll&path=%2F`, gia.headers)).status).toBe(403)
    await appReq('', '/echo', { 'x-vegan-user': bo.id })
    // Shared with the company: members, viewers and guests signed in with Slack.
    const shared = await t.req('PUT', '/api/apps/lunch-poll/sharing', { company: true }, ana.headers)
    expect(shared.status, JSON.stringify(shared.body)).toBe(200)
    for (const who of [bo, vic, gia]) {
      const c = await enter(who.headers)
      expect((await appReq(c)).status).toBe(200)
      expect(up.seen.at(-1)!.headers['x-vegan-user']).toBe(who.id)
    }
    // Back to private: their cookies stop working at once (the cache forgets on change).
    await t.req('PUT', '/api/apps/lunch-poll/sharing', { company: false }, ana.headers)
    const boCookie = await (async () => {
      await t.req('PUT', '/api/apps/lunch-poll/sharing', { contacts: [bo.id] }, ana.headers)
      return enter(bo.headers)
    })()
    await t.req('PUT', '/api/apps/lunch-poll/sharing', { contacts: [] }, ana.headers)
    expect((await appReq(boCookie)).status).toBe(403)
    // Bo can't change it either.
    expect((await t.req('PUT', '/api/apps/lunch-poll/sharing', { company: true }, bo.headers)).status).toBe(404)
  })

  it('public only with an admin approval; the harness never answers on an app origin', async () => {
    const asked = await tool('apps.share', { name: 'lunch-poll', with: 'public' })
    expect(asked.sharedWith.public).toBe('requested')
    expect((await rawRequest(pp, '/echo', { host: HOST, 'sec-fetch-dest': 'empty' })).status).toBe(401)
    const ok = await t.req('POST', '/api/apps/lunch-poll/public', { action: 'approve' })
    expect(ok.status).toBe(200)
    const anon = await rawRequest(pp, '/echo', { host: HOST, 'sec-fetch-dest': 'empty' })
    expect(anon.status).toBe(200)
    expect(up.seen.at(-1)!.headers['x-vegan-user']).toBeUndefined()
    await t.req('POST', '/api/apps/lunch-poll/public', { action: 'revoke' })
    expect((await rawRequest(pp, '/echo', { host: HOST, 'sec-fetch-dest': 'empty' })).status).toBe(401)
    // The harness refuses its API on, and from, an app origin.
    expect((await t.a.app.request('/api/me', { headers: { ...ana.headers, host: HOST } })).status).toBe(403)
    expect((await t.a.app.request('/api/me', { headers: { ...ana.headers, origin: `http://${HOST}` } })).status).toBe(403)
  })

  it('a sleeping app: pages get "Starting…", other requests wait for it, a failed start is 503', async () => {
    const cookie = await enter(ana.headers)
    const slept = await t.req('POST', '/api/apps/lunch-poll/sleep', {}, ana.headers)
    expect(slept.body.status).toBe('sleeping')
    const page = await rawRequest(pp, '/', { host: HOST, cookie, 'sec-fetch-dest': 'document' })
    expect(page.status).toBe(503)
    expect(page.headers['retry-after']).toBe('5')
    expect(page.body).toContain('Starting lunch-poll')
    expect(page.headers['content-security-policy']).toMatch(/script-src 'nonce-/)
    let status = ''
    for (let i = 0; i < 100 && status !== 'running'; i++) {
      status = JSON.parse((await appReq(cookie, '/__mp_app/status')).body).status
      if (status !== 'running') await new Promise((r) => setTimeout(r, 20))
    }
    expect(status).toBe('running')
    // An API call to a sleeping app waits for it, then is served.
    await t.req('POST', '/api/apps/lunch-poll/sleep', {}, ana.headers)
    const api = await appReq(cookie, '/echo')
    expect(api.status).toBe(200)
    expect((await t.a.services.apps.byName('lunch-poll'))!.data.status).toBe('running')
    // A start that fails: 503 with Retry-After, not a hang.
    await t.req('POST', '/api/apps/lunch-poll/sleep', {}, ana.headers)
    rt.failNextCreate(new Error('no capacity'))
    const failed = await appReq(cookie, '/echo')
    expect(failed.status).toBe(503)
    expect(failed.headers['retry-after']).toBe('5')
  })

  it('only maintainers deploy; the owner and admins manage it; previews get their own /data', async () => {
    const s = t.a.services
    const other = await s.directory.employees.create({ name: 'Billing Bot' })
    const refused = await call('apps.deploy', { name: 'lunch-poll', ref: 'main' }, other.id)
    expect(refused.isError).toBe(true)
    expect(JSON.stringify(refused.output)).toMatch(/not an app you maintain: ask Ana to add you as a maintainer/)
    expect((await call('apps.sql', { name: 'lunch-poll', query: 'select 1' }, other.id)).isError).toBe(true)
    // Members who aren't its owner can't change who maintains it; its owner can.
    expect((await t.req('PUT', '/api/apps/lunch-poll/people', { maintainers: [other.id] }, bo.headers)).status).toBe(404)
    const added = await t.req('PUT', '/api/apps/lunch-poll/people', { maintainers: [employeeId, other.id] }, ana.headers)
    expect(added.status).toBe(200)
    expect(added.body.maintainers.map((m: any) => m.id)).toEqual([employeeId, other.id])
    expect((await t.req('PUT', '/api/apps/lunch-poll/people', { ownerContactId: bo.id }, ana.headers)).status).toBe(403)
    // A development environment's /data is its own throwaway volume, never the app's disk.
    await tool('env.up', { image: 'node:22' })
    const env = rt.created.at(-1)!
    expect(env.volumes).toContain('/data')
    expect(env.persistentVolumes).toBeUndefined()
    expect(env.env).toMatchObject({ DATA_DIR: '/data', DATABASE_URL: 'sqlite:///data/app.db' })
  })

  it('an employee that leaves comes off the apps it maintained, and the owner hears of it', async () => {
    const s = t.a.services
    const other =
      (await s.directory.employees.byHandle('billing-bot')) ??
      (await s.directory.employees.list()).items.find((e) => e.data.name === 'Billing Bot')!
    const post = vi.fn(async () => 'msg_1')
    const before = (await s.apps.byName('lunch-poll'))!.data.status
    const dropped = await dropLeavingMaintainer(s, { post }, other.id)
    expect(dropped.map((a) => a.data.name)).toEqual(['lunch-poll'])
    expect((await s.apps.byName('lunch-poll'))!.data.maintainers).toEqual([employeeId])
    expect(post).toHaveBeenCalledWith(
      expect.stringContaining('app.maintainer-left'),
      expect.objectContaining({
        condition: 'app.maintainers',
        text: expect.stringContaining('lunch-poll'),
        tags: [expect.any(String)],
      }),
      null,
    )
    // The last one: the app stays up, with a warning that nobody can deploy it.
    await dropLeavingMaintainer(s, { post }, employeeId)
    const app = (await s.apps.byName('lunch-poll'))!
    expect(app.data.maintainers).toEqual([])
    expect(app.data.status).toBe(before)
    expect((post.mock.calls.at(-1) as unknown as [string, { text: string }])[1].text).toMatch(/no maintainers now/)
    await t.req('PUT', '/api/apps/lunch-poll/people', { maintainers: [employeeId] }, ana.headers)
  })

  it("backs every app's disk up, SQLite through the online backup", async () => {
    rt.on(
      (cmd) => cmd[0] === 'python3' && cmd[2] === BACKUP_SCRIPT,
      (_call, env) => {
        const f = (content: string) => ({
          type: 'file' as const,
          content: new TextEncoder().encode(content),
          mode: 0o644,
          uid: 0,
          gid: 0,
          mtimeMs: 1,
        })
        env.files.set('/tmp/mp-backup', { type: 'dir', content: new Uint8Array(), mode: 0o755, uid: 0, gid: 0, mtimeMs: 1 })
        env.files.set('/tmp/mp-backup/app.db', f('SQLite format 3\0rows'))
        env.files.set('/tmp/mp-backup/uploads', {
          type: 'dir',
          content: new Uint8Array(),
          mode: 0o755,
          uid: 0,
          gid: 0,
          mtimeMs: 1,
        })
        env.files.set('/tmp/mp-backup/uploads/a.txt', f('hello'))
        return { stdout: '[]' }
      },
    )
    const dest = join(base, 'backups')
    const r = await backupApps(t.a.services, dest)
    expect(r).toEqual([{ app: 'lunch-poll', files: 2, bytes: 25, sqlite: 1 }])
    expect(readFileSync(join(dest, 'lunch-poll', 'uploads', 'a.txt'), 'utf8')).toBe('hello')
    expect(JSON.parse(readFileSync(join(dest, 'lunch-poll', 'manifest.json'), 'utf8'))).toMatchObject({
      app: 'lunch-poll',
      sqlite: 1,
    })
    expect(existsSync(join(dest, 'lunch-poll', 'app.db'))).toBe(true)
    // The helper containers are gone.
    expect(rt.envs().filter((e) => e.info.name.startsWith('apphelper-'))).toEqual([])
  })
})
