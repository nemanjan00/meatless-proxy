import { type FakeRuntime, fakeRuntime } from '@mp/containers'
import { ConflictError, DeniedError, LimitError, ManualClock, UnavailableError, ValidationError, createEventBus } from '@mp/core'
import { type FileStorage, type FilesService, createFiles, memoryStorage } from '@mp/files'
import { type Records, createRecords } from '@mp/records'
import { memoryStore } from '@mp/store'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  APP_CHANGED,
  APPS_OWNER,
  type App,
  type Apps,
  type AppsConfig,
  appNameOfHost,
  createApps,
  invalidAppName,
  maskSecrets,
} from '../src/index.ts'

const SECRET = 'sk-test-0123456789'

describe('apps', () => {
  let records: Records
  let storage: FileStorage
  let files: FilesService
  let rt: FakeRuntime
  let clock: ManualClock
  let apps: Apps
  let emp: string
  let other: string
  /** Ports nothing answers on (a release that never gets healthy). */
  let deadPorts: Set<number>
  let changes: string[]
  const ana = 'con_ana'
  const bo = 'con_bo'

  const make = (o: Partial<AppsConfig> = {}) =>
    createApps({
      records,
      storage,
      files,
      runtime: rt,
      clock,
      bus,
      config: { domain: 'apps.example.com', healthTimeoutMs: 40, pollMs: 2, instanceId: 'one', ...o },
      probe: async (t) => !deadPorts.has(t.port),
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 2))),
      secretValues: async (names) => {
        for (const n of names) if (n !== 'API_KEY') throw new DeniedError(`secret ${n} is not allowed`)
        return { API_KEY: SECRET }
      },
    })
  let bus: ReturnType<typeof createEventBus>

  const write = (path: string, text: string) => files.forEmployee(emp).write(path, text)
  const deploy = (name: string, extra: Record<string, unknown> = {}) =>
    apps.deploy({
      name,
      employeeId: emp,
      source: { files: '/apps/todo' },
      start: 'node server.js',
      port: 3000,
      by: { kind: 'employee', id: emp },
      ...extra,
    })
  const appEnvs = () => rt.envs().filter((e) => e.info.labels['mp.app'])

  beforeEach(async () => {
    records = createRecords({ store: memoryStore() })
    records.kinds.define({ kind: 'contact', prefix: 'con', core: [{ name: 'name', type: 'string' }] })
    records.kinds.define({ kind: 'employee', prefix: 'emp', core: [{ name: 'contactId', type: 'ref' }] })
    emp = (await records.create('employee', { contactId: 'con_emp' })).id
    other = (await records.create('employee', { contactId: 'con_other' })).id
    storage = memoryStorage()
    files = createFiles({ records, storage })
    clock = new ManualClock(Date.UTC(2026, 5, 1))
    rt = fakeRuntime({ clock })
    deadPorts = new Set()
    bus = createEventBus()
    changes = []
    bus.subscribe(APP_CHANGED, (m) => void changes.push((m.payload as { op: string }).op))
    apps = make()
    await write('/apps/todo/server.js', 'console.log("v1")')
    await write('/apps/todo/public/index.html', '<h1>todo</h1>')
  })

  describe('deploying', () => {
    it('snapshots the files, starts a container and serves it at a stable address', async () => {
      const r = await deploy('todo', { env: { MODE: 'demo' }, secrets: ['API_KEY'], requesterId: ana })
      expect(r.ok).toBe(true)
      expect(r.app.data).toMatchObject({
        name: 'todo',
        status: 'running',
        version: 1,
        currentVersion: 1,
        idleMinutes: 30,
        alwaysOn: false,
        limits: { memoryMb: 512, cpus: 1 },
        requesterId: ana,
        sharing: { contacts: [], channels: [], company: false },
      })
      expect(r.release.data).toMatchObject({ version: 1, status: 'current', files: 2, start: 'node server.js', port: 3000 })
      expect(r.release.data.snapshot).toMatch(/^[0-9a-f]{64}$/)
      expect(apps.url(r.app)).toBe('https://todo.apps.example.com/')
      const [env] = appEnvs()
      expect(env!.info.id).toBe(r.app.data.envId)
      expect(env!.spec).toMatchObject({
        image: 'node:22',
        workdir: '/app',
        expose: [3000],
        limits: { memoryMb: 512, cpus: 1 },
        persistentVolumes: [{ containerPath: '/data' }],
        labels: { 'mp.app': r.app.id, 'mp.release': r.release.id },
      })
      expect(env!.spec.env).toMatchObject({
        MODE: 'demo',
        PORT: '3000',
        DATA_DIR: '/data',
        APP_URL: 'https://todo.apps.example.com/',
      })
      // The code is at /app, and the start command runs there under the supervisor.
      expect(rt.readFile(env!.info.id, '/app/server.js')).toBe('console.log("v1")')
      expect(rt.readFile(env!.info.id, '/app/public/index.html')).toBe('<h1>todo</h1>')
      expect(rt.calls.some((c) => c.cmd.includes('cd /app && node server.js'))).toBe(true)
      // Later changes to the employee's files don't change the release.
      await write('/apps/todo/server.js', 'console.log("changed")')
      const snap = await storage.read(APPS_OWNER, `/${r.app.id}/${r.release.id}/server.js`)
      expect(new TextDecoder().decode(snap)).toBe('console.log("v1")')
      expect(changes).toContain('release')
    })

    it('keeps secrets out of records and logs: names only, values masked', async () => {
      rt.on((cmd) => cmd[3] === 'mp-start-logs', { stdout: `── start: node server.js\nkey is ${SECRET}\n` })
      const r = await deploy('todo', { secrets: ['API_KEY'] })
      const env = appEnvs()[0]!
      expect(env.spec.env?.API_KEY).toBe(SECRET) // injected when it starts
      const stored = JSON.stringify([await apps.require(r.app.id), ...(await apps.releases(r.app.id))])
      expect(stored).not.toContain(SECRET)
      expect(stored).toContain('API_KEY')
      expect(r.release.data.log).toContain('key is [secret]')
      expect((await apps.logs(r.app.id)).text).toContain('key is [secret]')
      expect((await apps.logs(r.app.id)).text).not.toContain(SECRET)
      // A secret that isn't allowed is refused before anything is built.
      await expect(deploy('other-app', { secrets: ['NOPE'] })).rejects.toBeInstanceOf(DeniedError)
      expect(appEnvs()).toHaveLength(1)
      expect(maskSecrets('a sk-test-0123456789 b', { X: SECRET })).toBe('a [secret] b')
    })

    it('keeps the old release running when a new one fails, with its log', async () => {
      const v1 = await deploy('todo')
      rt.on((cmd) => cmd[3] === 'mp-start-logs', { stdout: 'Error: Cannot find module express\n' })
      deadPorts.add(4000)
      await write('/apps/todo/server.js', 'broken')
      const v2 = await deploy('todo', { port: 4000 })
      expect(v2.ok).toBe(false)
      expect(v2.release.data.status).toBe('failed')
      expect(v2.release.data.error).toMatch(/nothing answered on port 4000/)
      expect(v2.release.data.log).toContain('Cannot find module express')
      expect(v2.app.data).toMatchObject({ status: 'running', currentVersion: 1, envId: v1.app.data.envId, version: 2 })
      expect(appEnvs().map((e) => e.info.id)).toEqual([v1.app.data.envId])
      expect((await apps.release(v1.app.id, 1)).data.status).toBe('current')
      expect(v2.app.data.deploying).toBeUndefined()
      // The next deploy goes ahead.
      const v3 = await deploy('todo', { port: 3000 })
      expect(v3.ok).toBe(true)
      expect(v3.app.data.currentVersion).toBe(3)
      expect((await apps.release(v1.app.id, 1)).data.status).toBe('previous')
    })

    it('a first release that fails leaves the app failed, and a bad source is a failed release', async () => {
      deadPorts.add(3000)
      const r = await deploy('todo')
      expect(r.ok).toBe(false)
      expect(r.app.data.status).toBe('failed')
      expect(appEnvs()).toHaveLength(0)
      const missing = await deploy('todo', { source: { files: '/apps/none' } })
      expect(missing.ok).toBe(false)
      expect(missing.release.data.error).toMatch(/no files/)
      await expect(apps.wake(r.app.id)).rejects.toBeInstanceOf(UnavailableError)
    })

    it('rolls back to an earlier release that worked', async () => {
      const v1 = await deploy('todo')
      await write('/apps/todo/server.js', 'console.log("v2")')
      const v2 = await deploy('todo')
      expect(v2.app.data.currentVersion).toBe(2)
      const back = await apps.rollback(v1.app.id, 1, { ref: { kind: 'contact', id: 'con_admin' }, admin: true })
      expect(back.ok).toBe(true)
      expect(back.app.data.currentVersion).toBe(1)
      expect((await apps.release(v1.app.id, 2)).data.status).toBe('previous')
      expect(rt.readFile(back.app.data.envId!, '/app/server.js')).toBe('console.log("v1")')
      expect(appEnvs()).toHaveLength(1)
      await expect(apps.rollback(v1.app.id, 1, { ref: { kind: 'employee', id: emp } })).rejects.toBeInstanceOf(ValidationError)
      await expect(apps.rollback(v1.app.id, 2, { ref: { kind: 'contact', id: bo } })).rejects.toBeInstanceOf(DeniedError)
    })

    it("validates names, and never deploys over another employee's app", async () => {
      expect(invalidAppName('Todo')).toBeTruthy()
      expect(invalidAppName('a')).toBeTruthy()
      expect(invalidAppName('lunch--poll')).toBeTruthy()
      expect(invalidAppName('www')).toMatch(/reserved/)
      expect(invalidAppName('lunch-poll')).toBeNull()
      expect(appNameOfHost('Lunch-Poll.apps.example.com:443', 'apps.example.com')).toBe('lunch-poll')
      expect(appNameOfHost('a.b.apps.example.com', 'apps.example.com')).toBeNull()
      await expect(deploy('Bad Name')).rejects.toBeInstanceOf(ValidationError)
      await deploy('todo')
      await expect(
        apps.deploy({
          name: 'todo',
          employeeId: other,
          source: { files: '/x' },
          start: 'x',
          by: { kind: 'employee', id: other },
        }),
      ).rejects.toBeInstanceOf(DeniedError)
      await expect(deploy('todo', { env: { PORT: '1' } })).rejects.toBeInstanceOf(ValidationError)
    })

    it('a retried call returns the release it made, and one deploy runs at a time', async () => {
      const a = await deploy('todo', { callKey: 'call-1' })
      const b = await deploy('todo', { callKey: 'call-1' })
      expect(b.created).toBe(false)
      expect(b.release.id).toBe(a.release.id)
      const [x, y] = await Promise.allSettled([deploy('todo'), deploy('todo')])
      const rejected = [x, y].filter((s) => s.status === 'rejected') as PromiseRejectedResult[]
      expect(rejected.length).toBeLessThanOrEqual(1)
      for (const r of rejected) expect(r.reason).toBeInstanceOf(ConflictError)
    })
  })

  describe('sleeping and waking', () => {
    it('sleeps after idleMinutes without requests, keeps its disk, and wakes on the next one', async () => {
      const r = await deploy('todo', { idleMinutes: 5 })
      const firstEnv = r.app.data.envId!
      rt.writeFile(firstEnv, '/data/todos.json', '["milk"]')
      clock.advance(4 * 60_000)
      apps.touch(r.app.id)
      clock.advance(3 * 60_000)
      expect((await apps.keep()).slept).toEqual([]) // asked for 3 minutes ago
      clock.advance(3 * 60_000)
      expect((await apps.keep()).slept).toEqual([r.app.id])
      const slept = await apps.require(r.app.id)
      expect(slept.data).toMatchObject({ status: 'sleeping' })
      expect(slept.data.envId).toBeUndefined()
      expect(appEnvs()).toHaveLength(0)
      expect(await apps.target(slept)).toBeNull()
      const woke = await apps.wake(r.app.id)
      expect(woke.data.status).toBe('running')
      expect(woke.data.envId).not.toBe(firstEnv)
      expect(rt.readFile(woke.data.envId!, '/data/todos.json')).toBe('["milk"]')
      expect(await apps.target(woke)).toEqual({ host: '127.0.0.1', port: 3000 })
    })

    it('the persistent disk survives a new release, and goes with the app', async () => {
      const r = await deploy('todo')
      rt.writeFile(r.app.data.envId!, '/data/db.sqlite', 'rows')
      const v2 = await deploy('todo')
      expect(rt.readFile(v2.app.data.envId!, '/data/db.sqlite')).toBe('rows')
      expect(rt.volumes()).toHaveLength(1)
      await expect(apps.delete(r.app.id, { ref: { kind: 'employee', id: other } })).rejects.toBeInstanceOf(DeniedError)
      await apps.delete(r.app.id, { ref: { kind: 'employee', id: emp } })
      expect(rt.volumes()).toEqual([])
      expect(appEnvs()).toHaveLength(0)
      expect(await apps.byName('todo')).toBeNull()
      expect(await storage.walk(APPS_OWNER)).toEqual([])
    })

    it('concurrent wakes start one container, across instances', async () => {
      const r = await deploy('todo')
      await apps.sleep(r.app.id)
      const two = make({ instanceId: 'two' })
      const before = rt.created.length
      const woke = await Promise.all([apps.wake(r.app.id), apps.wake(r.app.id), two.wake(r.app.id), two.wake(r.app.id)])
      expect(rt.created.length - before).toBe(1)
      expect(new Set(woke.map((a) => a.data.envId)).size).toBe(1)
      expect(appEnvs()).toHaveLength(1)
    })

    it('after a host restart nothing starts until asked for, except always-on apps', async () => {
      const a = await deploy('todo')
      const b = await deploy('board')
      await apps.settings(b.app.id, { alwaysOn: true }, { ref: { kind: 'contact', id: 'con_admin' }, admin: true })
      await expect(apps.settings(a.app.id, { alwaysOn: true }, { ref: { kind: 'employee', id: emp } })).rejects.toBeInstanceOf(
        DeniedError,
      )
      // The host restarted: both containers stopped.
      rt.stop(a.app.data.envId!)
      rt.stop((await apps.require(b.app.id)).data.envId!)
      const kept = await apps.keep()
      expect(kept.reconciled).toEqual(expect.arrayContaining([a.app.id, b.app.id]))
      expect(kept.started).toEqual([b.app.id])
      expect((await apps.require(a.app.id)).data.status).toBe('sleeping')
      expect((await apps.require(b.app.id)).data.status).toBe('running')
      // Always-on apps never sleep for being idle.
      clock.advance(24 * 3600_000)
      expect((await apps.keep()).slept).toEqual([])
    })

    it('puts the least recently used app to sleep when too many run, never an always-on one', async () => {
      apps = make({ maxRunning: 2 })
      const a = await deploy('alpha')
      clock.advance(60_000)
      const b = await deploy('bravo')
      clock.advance(60_000)
      apps.touch(a.app.id)
      const c = await deploy('charlie')
      expect(c.ok).toBe(true)
      expect((await apps.require(b.app.id)).data.status).toBe('sleeping')
      expect((await apps.require(a.app.id)).data.status).toBe('running')
      const admin = { ref: { kind: 'contact', id: 'con_admin' }, admin: true }
      await apps.settings(a.app.id, { alwaysOn: true }, admin)
      await apps.settings(c.app.id, { alwaysOn: true }, admin)
      await expect(apps.wake(b.app.id)).rejects.toBeInstanceOf(UnavailableError)
      expect((await apps.require(b.app.id)).data.statusReason).toMatch(/always on/)
      // The limit error itself, from a deploy.
      await expect(
        (async () => {
          const r = await deploy('delta')
          if (!r.ok) throw new LimitError(r.release.data.error ?? '')
        })(),
      ).rejects.toThrow(/at most 2 apps/)
    })
  })

  describe('access', () => {
    const facts = {
      inChannel: async (ch: string, ids: string[]) => ch === 'chn_lunch' && ids.includes(bo),
      inSlackChannel: async (ch: string, ids: string[]) => ch === 'C0TEST0001' && ids.includes('con_slack'),
    }
    let app: App

    beforeEach(async () => {
      app = (await deploy('todo', { requesterId: ana, sharing: { slackChannels: ['C0TEST0001'] } })).app
    })

    it('opens for admins, the requester and whoever it is shared with, and nobody else', async () => {
      expect(await apps.canView(app, { contactId: 'con_x', admin: true }, facts)).toBe(true)
      expect(await apps.canView(app, { contactId: ana }, facts)).toBe(true)
      expect(await apps.canView(app, { contactId: 'con_slack' }, facts)).toBe(true)
      expect(await apps.canView(app, { contactId: bo }, facts)).toBe(false)
      const shared = await apps.share(app.id, { add: { channels: ['chn_lunch'] } }, { ref: { kind: 'employee', id: emp } })
      expect(await apps.canView(shared, { contactId: bo }, facts)).toBe(true)
      const company = await apps.setSharing(
        app.id,
        { contacts: [], channels: [], company: true },
        { ref: { kind: 'contact', id: ana } },
      )
      expect(await apps.canView(company, { contactId: 'con_guest' }, facts)).toBe(true)
      expect(apps.canManage(company, { contactId: ana })).toBe(true)
      expect(apps.canManage(company, { contactId: bo })).toBe(false)
      await expect(apps.share(app.id, { add: { company: true } }, { ref: { kind: 'contact', id: bo } })).rejects.toBeInstanceOf(
        DeniedError,
      )
    })

    it('is public only with APPS_PUBLIC and an admin approval', async () => {
      await expect(apps.requestPublic(app.id, { ref: { kind: 'employee', id: emp } })).rejects.toBeInstanceOf(DeniedError)
      apps = make({ publicApps: true })
      const asked = await apps.requestPublic(app.id, { ref: { kind: 'employee', id: emp } })
      expect(apps.isPublic(asked)).toBe(false)
      const approved = await apps.approvePublic(app.id, 'con_admin')
      expect(apps.isPublic(approved)).toBe(true)
      // Turning the flag off ends it.
      expect(make({ publicApps: false }).isPublic(approved)).toBe(false)
      const revoked = await apps.revokePublic(app.id, { ref: { kind: 'contact', id: ana } })
      expect(apps.isPublic(revoked)).toBe(false)
    })
  })
})
