import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeRuntime, isStartLaunch, isStartRevive, startCommandsOf, type FakeRuntime } from '@mp/containers'
import { newId } from '@mp/core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { isIdle, keepEnvironments } from '../src/environments/index.ts'
import { testApp, type TestApp } from './helpers.ts'

/**
 * Keeping an app running (docs/spec.md "Keeping an app running"): env.up `start` and `keepAlive`, the
 * keeper that brings them back, the idle stop's exemption, the cap, the admin switch, and the mounts
 * the Environment page lists.
 */

let t: TestApp
let rt: FakeRuntime
let employeeId: string

async function newSession(title: string) {
  const s = t.a.services
  const ses = await s.sessions.create({ employeeId, title })
  const tool = async (name: string, args: unknown, expectError = false) => {
    const callId = newId('call')
    const r = await s.tools.execute(name, args, {
      employeeId,
      sessionId: ses.id,
      runId: 'run_test',
      callId,
      idempotencyKey: `run_test:0:${callId}`,
      secrets: {},
      signal: new AbortController().signal,
      logger: s.logger,
      clock: s.clock,
      emit: () => {},
    })
    if (!!r.isError !== expectError) throw new Error(`${name}: ${JSON.stringify(r.output)}`)
    return r.output as any
  }
  return { id: ses.id, tool }
}

const launches = (envId: string) => rt.calls.filter((c) => c.envId === envId && isStartLaunch(c.cmd))
const metaEnv = async (sessionId: string) => (await t.a.services.sessions.get(sessionId))!.data.meta?.env as any
const view = async (envId: string, headers?: Record<string, string>) =>
  ((await t.req('GET', '/api/environments', undefined, headers)).body.items as any[]).find((e) => e.envId === envId)

async function person(name: string, access: 'viewer' | 'member' | 'admin') {
  const c = await t.a.services.directory.contacts.create({
    name,
    kind: 'person',
    access,
    email: `${name.toLowerCase()}@example.com`,
  })
  return { id: c.id, headers: await t.as(c.id, { access }) }
}

beforeAll(async () => {
  rt = fakeRuntime()
  t = await testApp({ workers: false, overrides: { containers: rt }, env: { ENV_KEEP_ALIVE_MAX: '2' } })
  employeeId = (await t.a.services.directory.employees.byHandle('meatless'))!.id
})
afterAll(async () => {
  await t?.close()
})

describe('env.up start', () => {
  it('launches the start commands after the environment starts, records them, and says what persists', async () => {
    const s = await newSession('Todo app')
    const out = await s.tool('env.up', { profile: 'default', start: ['cd /files/todo-app && node server.js'], expose: [8080] })
    expect(launches(out.envId).map((c) => startCommandsOf(c.cmd))).toEqual([['cd /files/todo-app && node server.js']])
    expect(out.start.commands).toEqual(['cd /files/todo-app && node server.js'])
    expect(out.note).toContain('What survives')
    const env = await metaEnv(s.id)
    expect(env).toMatchObject({ start: ['cd /files/todo-app && node server.js'], startFor: expect.any(String) })
    expect(env.keepAlive).toBeUndefined()

    // The same start again on the running environment: nothing relaunched. Another one: replaced.
    await s.tool('env.up', { start: ['cd /files/todo-app && node server.js'] })
    expect(launches(out.envId)).toHaveLength(1)
    const changed = await s.tool('env.up', { start: ['cd /files/todo-app && PORT=8080 node server.js'] })
    expect(changed.note).toContain('start commands replaced')
    expect(launches(out.envId)).toHaveLength(2)
    expect((await metaEnv(s.id)).start).toEqual(['cd /files/todo-app && PORT=8080 node server.js'])

    // A restart makes a new environment and starts them there too, without being told again.
    const again = await s.tool('env.up', { restart: true, profile: 'default' })
    expect(again.envId).not.toBe(out.envId)
    expect(launches(again.envId).map((c) => startCommandsOf(c.cmd))).toEqual([['cd /files/todo-app && PORT=8080 node server.js']])
    // So does env.exec starting a stopped one by itself.
    rt.stop(again.envId)
    await rt.destroyEnv(again.envId)
    await s.tool('env.exec', { cmd: ['true'] })
    const third = (await metaEnv(s.id)).id
    expect(launches(third)).toHaveLength(1)
    // [] stops them.
    const none = await s.tool('env.up', { start: [] })
    expect(none.note).toContain('start commands stopped')
    expect((await metaEnv(s.id)).start).toBeUndefined()
  })

  it('refuses bad start commands before anything starts, and reports a launch that fails', async () => {
    const s = await newSession('Bad start')
    const r = await s.tool('env.up', { profile: 'default', start: 'node server.js' }, true)
    expect(r.error ?? JSON.stringify(r)).toMatch(/start/)
    expect(await metaEnv(s.id)).toBeUndefined()
    rt.on((cmd) => isStartLaunch(cmd) && startCommandsOf(cmd)[0] === 'broken', { exitCode: 1, stderr: 'mkdir: read-only' })
    const out = await s.tool('env.up', { profile: 'default', start: ['broken'] })
    expect(out.start.error).toContain('read-only')
    expect((await metaEnv(s.id)).start).toBeUndefined()
  })

  it('the same start again checks each command runs and starts the dead ones again; restartStart restarts only them', async () => {
    const s = await newSession('Revive')
    const cmds = ['python app.py', 'node worker.js']
    const out = await s.tool('env.up', { profile: 'default', start: cmds })
    const revives = () => rt.calls.filter((c) => c.envId === out.envId && isStartRevive(c.cmd))
    // All running: nothing started, no note about it.
    rt.on((cmd) => isStartRevive(cmd), { stdout: 'alive 0\nalive 1\n' })
    const same = await s.tool('env.up', {})
    expect(revives()).toHaveLength(1)
    expect(startCommandsOf(revives()[0]!.cmd)).toEqual(cmds)
    expect(same.existing).toBe(true)
    expect(same.start.relaunched).toBeUndefined()
    expect(same.note ?? '').not.toContain('not running')
    // A pkill -f took the first one's supervisor down: env.up says so and it is started again.
    rt.on((cmd) => isStartRevive(cmd), { stdout: 'started 0\nalive 1\n' })
    const revived = await s.tool('env.up', { start: cmds })
    expect(revived.start.relaunched).toEqual(['python app.py'])
    expect(revived.note).toContain('started again: python app.py')
    expect(launches(out.envId)).toHaveLength(1)
    // The check failing is reported, not hidden.
    rt.on((cmd) => isStartRevive(cmd), { exitCode: 1, stderr: 'sh: mkdir: permission denied' })
    expect((await s.tool('env.up', {})).start.error).toContain('could not be checked')
    // restartStart: the start commands only, stopped and started again; the environment stays.
    const restarted = await s.tool('env.up', { restartStart: true })
    expect(restarted.envId).toBe(out.envId)
    expect(restarted.note).toContain('start commands restarted')
    expect(launches(out.envId).map((c) => startCommandsOf(c.cmd))).toEqual([cmds, cmds])
    expect((await rt.getEnv(out.envId))?.status).toBe('running')
    await s.tool('env.up', { restartStart: 'yes' }, true)
    // With no start commands there is nothing to restart.
    await s.tool('env.up', { start: [] })
    expect((await s.tool('env.up', { restartStart: true })).note).toContain('no start commands to restart')
  })

  it('env.exec: a pkill -f that killed its own shell gets a hint; a plain sleep starts no environment', async () => {
    const s = await newSession('Pkill')
    const before = rt.created.length
    const slept = await s.tool('env.exec', { cmd: 'sleep 5' }, true)
    expect(slept.error).toContain('time.sleep')
    expect(rt.created.length).toBe(before)
    expect(await metaEnv(s.id)).toBeUndefined()
    await s.tool('env.up', { profile: 'default' })
    rt.on((cmd) => cmd.join(' ').includes('pkill -f'), { exitCode: 143 })
    const killed = await s.tool('env.exec', { cmd: 'pkill -f "python app.py"; python app.py &' }, true)
    expect(killed.exitCode).toBe(143)
    expect(killed.hint).toContain("pkill -f '^python")
    // With an environment running, a sleep runs there as asked.
    expect((await s.tool('env.exec', { cmd: 'sleep 1' })).exitCode).toBe(0)
  })

  it('env.logs includes the start commands output', async () => {
    const s = await newSession('Logs')
    await s.tool('env.up', { profile: 'default', start: ['node app.js'] })
    rt.on((cmd) => cmd[3] === 'mp-start-logs', { stdout: '── start: node app.js\nlistening on 8080\n' })
    const logs = await s.tool('env.logs', {})
    expect(logs.start).toEqual(['node app.js'])
    expect(logs.startLogs).toContain('listening on 8080')
  })
})

describe('keepAlive', () => {
  it('exempts the environment from the idle stop while its session is not abandoned', async () => {
    const s = await newSession('Kept')
    const out = await s.tool('env.up', { profile: 'default', keepAlive: true })
    const v = await view(out.envId)
    expect(v.keepAlive).toBe(true)
    const old = { ...v, lastActiveAt: new Date(Date.now() - 10 * 3600_000).toISOString(), busy: false }
    expect(isIdle(old, Date.now(), 60_000)).toBe(false)
    expect(isIdle({ ...old, keepAlive: false }, Date.now(), 60_000)).toBe(true)
    await t.a.services.records.update('session', s.id, { status: 'abandoned' })
    const after = await view(out.envId)
    expect(after.keepAlive).toBe(false)
    expect(after.keepAliveNote).toContain('abandoned')
  })

  it('caps kept-alive environments per employee (ENV_KEEP_ALIVE_MAX)', async () => {
    // Earlier tests' kept-alive environment is abandoned: it doesn't count.
    const a = await newSession('Cap A')
    const b = await newSession('Cap B')
    const c = await newSession('Cap C')
    await a.tool('env.up', { profile: 'default', keepAlive: true })
    await b.tool('env.up', { profile: 'default', keepAlive: true })
    const refused = await c.tool('env.up', { profile: 'default', keepAlive: true }, true)
    expect(JSON.stringify(refused)).toContain('the most allowed (2)')
    // Without keepAlive it starts.
    const ok = await c.tool('env.up', { profile: 'default' })
    expect(ok.keepAlive).toBeUndefined()
    // Turning it on later on the running one is capped too.
    expect(JSON.stringify(await c.tool('env.up', { keepAlive: true }, true))).toContain('the most allowed')
    await a.tool('env.down', {})
    expect((await c.tool('env.up', { keepAlive: true })).keepAlive).toBe(true)
    await b.tool('env.down', {})
    await c.tool('env.down', {})
  })

  it('admins turn it on and off; the requester only off; others are refused', async () => {
    const s = await newSession('Switch')
    const out = await s.tool('env.up', { profile: 'default', keepAlive: true })
    const member = await person('Bo', 'member')
    const requester = await person('Ana', 'member')
    const viewer = await person('Cy', 'viewer')
    await t.a.services.records.link({ kind: 'session', id: s.id }, { kind: 'contact', id: requester.id }, 'requested_by')
    const path = `/api/environments/${out.envId}/keep-alive`
    expect((await t.req('POST', path, { keepAlive: 'yes' })).status).toBe(422)
    expect((await t.req('POST', path, { keepAlive: false }, member.headers)).status).toBe(403)
    expect((await t.req('POST', path, { keepAlive: false }, viewer.headers)).status).toBeGreaterThanOrEqual(403)
    expect((await view(out.envId, requester.headers)).canKeepAlive).toBe(true)
    const off = await t.req('POST', path, { keepAlive: false }, requester.headers)
    expect(off.body).toEqual({ envId: out.envId, keepAlive: false })
    expect((await metaEnv(s.id)).keepAlive).toBeUndefined()
    expect((await t.a.services.sessions.get(s.id))!.data.meta?.envKeepAlive).toBe(false)
    expect((await t.req('POST', path, { keepAlive: true }, requester.headers)).status).toBe(403)
    expect((await t.req('POST', path, { keepAlive: true })).body).toEqual({ envId: out.envId, keepAlive: true })
    expect((await view(out.envId)).keepAlive).toBe(true)
    await s.tool('env.down', {})
  })
})

describe('the keeper: after a host reboot or a harness restart', () => {
  it('starts a stopped kept-alive environment again and relaunches its start commands; leaves others alone', async () => {
    const kept = await newSession('Kept app')
    const k = await kept.tool('env.up', { profile: 'default', keepAlive: true, start: ['node server.js'] })
    const plain = await newSession('Plain app')
    const p = await plain.tool('env.up', { profile: 'default', start: ['node other.js'] })
    // Nothing to do while they run as launched (a harness restart: the supervisors are still there).
    const before = rt.calls.length
    let r = await keepEnvironments(t.a.services)
    expect(r).toEqual({ started: [], launched: [] })
    expect(rt.calls.length).toBe(before)

    // The host rebooted: both containers stopped.
    rt.stop(k.envId)
    rt.stop(p.envId)
    await new Promise((res) => setTimeout(res, 5))
    r = await keepEnvironments(t.a.services)
    expect(r.started).toEqual([k.envId])
    expect(r.launched).toEqual([k.envId])
    expect((await rt.getEnv(k.envId))!.status).toBe('running')
    expect((await rt.getEnv(p.envId))!.status).toBe('stopped')
    expect(launches(k.envId)).toHaveLength(2)
    expect((await metaEnv(kept.id)).startFor).toBe((await rt.getEnv(k.envId))!.startedAt)
    // And not again on the next round.
    expect(await keepEnvironments(t.a.services)).toEqual({ started: [], launched: [] })

    // A running environment whose container restarted (Docker restarted it): its start commands are launched again.
    await rt.startEnv(p.envId)
    r = await keepEnvironments(t.a.services)
    expect(r).toEqual({ started: [], launched: [p.envId] })
    await kept.tool('env.down', {})
    await plain.tool('env.down', {})
  })

  it('removes a kept-alive environment whose containers can never start again, and tells its session once', async () => {
    const kept = await newSession('Broken app')
    const k = await kept.tool('env.up', { profile: 'default', keepAlive: true, start: ['node server.js'] })
    rt.stop(k.envId)
    const start = rt.startEnv!.bind(rt)
    rt.startEnv = async () => {
      throw new Error('docker: container /x-preview: (HTTP code 500) server error - RWLayer of container abc is unexpectedly nil')
    }
    try {
      const r = await keepEnvironments(t.a.services)
      expect(r.removed).toEqual([k.envId])
      expect(await rt.getEnv(k.envId)).toBeNull()
      const notes = JSON.stringify(await t.a.services.sessions.history(kept.id))
      expect(notes).toContain('could not start again')
      // Nothing left to retry on the next round.
      expect((await keepEnvironments(t.a.services)).removed).toBeUndefined()
    } finally {
      rt.startEnv = start
    }
  })

  it('keeps retrying (and leaves the environment) when starting fails for another reason', async () => {
    const kept = await newSession('Flaky app')
    const k = await kept.tool('env.up', { profile: 'default', keepAlive: true })
    rt.stop(k.envId)
    const start = rt.startEnv!.bind(rt)
    rt.startEnv = async () => {
      throw new Error('docker: daemon is busy')
    }
    try {
      const r = await keepEnvironments(t.a.services)
      expect(r.removed).toBeUndefined()
      expect(await rt.getEnv(k.envId)).not.toBeNull()
    } finally {
      rt.startEnv = start
    }
    await kept.tool('env.down', {})
  })

  it('runs when the server starts with workers', async () => {
    const rt2 = fakeRuntime()
    const t2 = await testApp({ workers: false, overrides: { containers: rt2 } })
    try {
      const s = t2.a.services
      const emp = (await s.directory.employees.byHandle('meatless'))!.id
      const env = await rt2.createEnv({ name: 'boot', image: 'x', labels: { 'mp.employee': emp } })
      const ses = await s.sessions.create({ employeeId: emp, title: 'Boot' })
      await rt2.destroyEnv(env.id)
      const env2 = await rt2.createEnv({ name: 'boot2', image: 'x', labels: { 'mp.employee': emp, 'mp.session': ses.id } })
      await s.records.update('session', ses.id, {
        meta: { env: { id: env2.id, name: 'boot2', keepAlive: true, start: ['node a.js'], startFor: 'earlier' } },
      })
      rt2.stop(env2.id)
      await t2.a.keeper.tick()
      expect((await rt2.getEnv(env2.id))!.status).toBe('running')
      expect(rt2.calls.some((c) => isStartLaunch(c.cmd))).toBe(true)
    } finally {
      await t2.close()
    }
  })
})

describe('mounts on the Environment page', () => {
  it('lists checkouts, /files with a link to browse it, shared files, and secret names without values', async () => {
    const s = t.a.services
    const filesDir = t.config.FILES_DIR
    // Another employee shares a folder with this one.
    const other = await s.directory.employees.create({ name: 'Bo' })
    const ownerId = other.id
    const me = await s.directory.employees.require(employeeId)
    if (ownerId) {
      mkdirSync(join(filesDir, ownerId, 'reports'), { recursive: true })
      writeFileSync(join(filesDir, ownerId, 'reports', 'q3.csv'), 'a,b\n')
      await s.files.share(ownerId, '/reports', me.data.contactId!, 'read')
    }
    await s.secrets.set('NPM_TOKEN', 'npm-secret-value-123', { type: 'global' })
    await s.directory.employees.update(employeeId, { envSecrets: ['NPM_TOKEN'] })
    const ses = await newSession('Mounts')
    const out = await ses.tool('env.up', { profile: 'default', secrets: ['NPM_TOKEN'] })
    const res = await t.req('GET', '/api/environments')
    expect(JSON.stringify(res.body)).not.toContain('npm-secret-value-123')
    const v = (res.body.items as any[]).find((e) => e.envId === out.envId)
    expect(v.secretNames).toEqual(['NPM_TOKEN'])
    const files = v.mounts.find((m: any) => m.target === '/files')
    expect(files).toMatchObject({ kind: 'files', mode: 'rw', persists: true, browse: `/files/${employeeId}/` })
    if (ownerId) {
      const shared = v.mounts.find((m: any) => m.kind === 'shared')
      expect(shared).toMatchObject({ target: `/shared/${ownerId}/reports`, mode: 'ro', owner: { id: ownerId } })
      expect(shared.browse).toBe(`/files/${ownerId}/reports/`)
      // The container really gets it, read-only, from the owner's directory.
      const spec = rt.envs().find((e) => e.info.id === out.envId)!.spec
      expect(spec.mounts).toContainEqual({
        hostPath: join(filesDir, ownerId, 'reports'),
        containerPath: `/shared/${ownerId}/reports`,
        readOnly: true,
      })
    }
    expect(v.terminal).toMatchObject({ allowed: true, open: 0, max: 2, idleMinutes: 15 })
    await ses.tool('env.down', {})
  })
})
