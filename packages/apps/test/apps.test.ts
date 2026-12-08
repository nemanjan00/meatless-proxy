import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type FakeRuntime, fakeRuntime } from '@mp/containers'
import {
  ConflictError,
  DeniedError,
  LimitError,
  ManualClock,
  NotFoundError,
  UnavailableError,
  ValidationError,
  createEventBus,
} from '@mp/core'
import { type FileStorage, type FilesService, createFiles, memoryStorage } from '@mp/files'
import { type Records, createRecords } from '@mp/records'
import { memoryStore } from '@mp/store'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import {
  APP_AUTO_DEPLOYED,
  APP_CONFIG_PENDING,
  APP_CHANGED,
  AUTO_DEPLOYER,
  type AutoDeployInput,
  type AutoDeployed,
  APP_LINK_ROLES,
  APPS_OWNER,
  type App,
  type AppActor,
  type Apps,
  type AppsConfig,
  BACKUP_SCRIPT,
  SQL_SCRIPT,
  type SnapshotFile,
  appNameOfHost,
  createApps,
  invalidAppName,
  maskSecrets,
} from '../src/index.ts'

const SECRET = 'sk-test-0123456789'
const enc = (t: string) => new TextEncoder().encode(t)

describe('apps', () => {
  let records: Records
  let storage: FileStorage
  let files: FilesService
  let rt: FakeRuntime
  let clock: ManualClock
  let apps: Apps
  let emp: string
  let other: string
  let ana: string
  let bo: string
  let project: string
  /** Ports nothing answers on (a release that never gets healthy). */
  let deadPorts: Set<number>
  let changes: string[]
  /** A project's repository: commits by branch, each a snapshot of files. */
  let repo: Map<string, { sha: string; subject: string; files: SnapshotFile[] }>
  const admin: AppActor = { ref: { kind: 'contact', id: 'con_admin' }, admin: true }
  const asEmp = (id: string): AppActor => ({ ref: { kind: 'employee', id } })
  const asPerson = (id: string): AppActor => ({ ref: { kind: 'contact', id } })

  const make = (o: Partial<AppsConfig> = {}) =>
    createApps({
      records,
      storage,
      files,
      runtime: rt,
      clock,
      bus,
      config: { domain: 'apps.example.com', healthTimeoutMs: 40, pollMs: 2, instanceId: 'one', ...o },
      probe: async (t) => {
        await gate
        return !deadPorts.has(t.port)
      },
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 2))),
      secretValues: async (names) => {
        for (const n of names) if (n !== 'API_KEY' || !allowKey) throw new DeniedError(`secret ${n} is not allowed`)
        return { API_KEY: SECRET }
      },
      readGit: async ({ repo: r, ref }) => {
        if (r !== project) throw new NotFoundError('project', r)
        const c = repo.get(ref ?? 'main') ?? [...repo.values()].find((x) => x.sha === ref)
        if (!c) throw new NotFoundError('ref', ref ?? 'main')
        return { commit: c.sha, subject: c.subject, author: 'Ana <ana@example.com>', files: c.files }
      },
      // One line of history: a commit is an ancestor of every later one. Unknown commits: can't tell.
      configSecrets: {
        set: async (appId, name, value, o) => void configStore.set(`${appId}:${o.pending ? 'pending' : 'set'}:${name}`, value),
        delete: async (appId, name, o) => void configStore.delete(`${appId}:${o.pending ? 'pending' : 'set'}:${name}`),
        values: async (appId, names, o) =>
          Object.fromEntries(
            names.flatMap((n) => {
              const v = configStore.get(`${appId}:${o?.pending ? 'pending' : 'set'}:${n}`)
              return v === undefined ? [] : [[n, v]]
            }),
          ),
      },
      isAncestor: async (_a, older, newer) => {
        const i = lineage.indexOf(older)
        const j = lineage.indexOf(newer)
        return i < 0 || j < 0 ? null : i <= j
      },
    })
  /** The secret store of apps' config vars: `<app>:<set|pending>:<name>` → value. */
  let configStore = new Map<string, string>()
  /** Whether API_KEY is allowed for the employee (an admin can take it away). */
  let allowKey = true
  /** Health checks wait for this (a deploy held in flight). */
  let gate: Promise<void> = Promise.resolve()
  /** The deploy branch's history, oldest first. */
  let lineage: string[] = []
  let bus: ReturnType<typeof createEventBus>

  const write = (path: string, text: string) => files.forEmployee(emp).write(path, text)
  const deploy = (name: string, extra: Record<string, unknown> = {}) =>
    apps.deploy({
      name,
      employeeId: emp,
      source: { files: '/apps/todo' },
      start: 'node server.js',
      port: 3000,
      ...extra,
    })
  const appEnvs = () => rt.envs().filter((e) => e.info.labels['mp.app'])
  const commit = (branch: string, sha: string, text: string) =>
    repo.set(branch, { sha, subject: `ship ${sha}`, files: [{ path: 'server.js', bytes: enc(text) }] })

  beforeEach(async () => {
    records = createRecords({ store: memoryStore() })
    records.kinds.define({ kind: 'contact', prefix: 'con', core: [{ name: 'name', type: 'string' }] })
    records.kinds.define({ kind: 'employee', prefix: 'emp', core: [{ name: 'contactId', type: 'ref' }] })
    records.kinds.define({ kind: 'project', prefix: 'prj', core: [{ name: 'name', type: 'string' }] })
    emp = (await records.create('employee', { contactId: 'con_emp' })).id
    other = (await records.create('employee', { contactId: 'con_other' })).id
    ana = (await records.create('contact', { name: 'Ana' })).id
    bo = (await records.create('contact', { name: 'Bo' })).id
    project = (await records.create('project', { name: 'lunch' })).id
    storage = memoryStorage()
    files = createFiles({ records, storage })
    clock = new ManualClock(Date.UTC(2026, 5, 1))
    rt = fakeRuntime({ clock })
    deadPorts = new Set()
    bus = createEventBus()
    changes = []
    repo = new Map()
    gate = Promise.resolve()
    lineage = []
    allowKey = true
    configStore = new Map()
    bus.subscribe(APP_CHANGED, (m) => void changes.push((m.payload as { op: string }).op))
    apps = make()
    await write('/apps/todo/server.js', 'console.log("v1")')
    await write('/apps/todo/public/index.html', '<h1>todo</h1>')
  })

  describe('deploying', () => {
    it('snapshots the files, starts a container and serves it at a stable address', async () => {
      const r = await deploy('todo', { env: { MODE: 'demo' }, secrets: ['API_KEY'], ownerContactId: ana })
      expect(r.ok).toBe(true)
      expect(r.app.data).toMatchObject({
        name: 'todo',
        status: 'running',
        version: 1,
        currentVersion: 1,
        idleMinutes: 30,
        alwaysOn: false,
        limits: { memoryMb: 512, cpus: 1 },
        ownerContactId: ana,
        maintainers: [emp],
        runAs: emp,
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
        DATABASE_URL: 'sqlite:///data/app.db',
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
      // Owner and maintainer are links too (records, not tables).
      const links = await records.links({ from: { kind: 'app', id: r.app.id } })
      expect(links.map((l) => [l.role, l.to.id]).sort()).toEqual(
        [
          [APP_LINK_ROLES.maintainer, emp],
          [APP_LINK_ROLES.owner, ana],
        ].sort(),
      )
    })

    it('SQLite on /data is the default, and an app may point DATA_DIR and DATABASE_URL elsewhere', async () => {
      await deploy('todo', { env: { DATABASE_URL: 'postgres://db.example.com/app', DATA_DIR: '/data/state' } })
      expect(appEnvs()[0]!.spec.env).toMatchObject({ DATABASE_URL: 'postgres://db.example.com/app', DATA_DIR: '/data/state' })
      await expect(deploy('todo', { env: { PORT: '1' } })).rejects.toBeInstanceOf(ValidationError)
    })

    it('deploys a project at a ref: a release is one commit, and rollback goes back to the previous commit', async () => {
      commit('main', 'a1'.repeat(20), 'v1')
      const v1 = await apps.deploy({
        name: 'lunch-poll',
        employeeId: emp,
        projectId: project,
        source: { repo: project, ref: 'main' },
        start: 'node server.js',
        deployBranch: 'main',
      })
      expect(v1.ok).toBe(true)
      expect(v1.app.data).toMatchObject({ projectId: project, deployBranch: 'main' })
      expect(v1.release.data).toMatchObject({ commit: 'a1'.repeat(20), commitSubject: `ship ${'a1'.repeat(20)}` })
      expect(v1.release.data.commitAuthor).toContain('Ana')
      commit('mp/ana/faster', 'b2'.repeat(20), 'v2')
      const v2 = await apps.deploy({ name: 'lunch-poll', employeeId: emp, ref: 'mp/ana/faster' })
      expect(v2.release.data.commit).toBe('b2'.repeat(20))
      expect(v2.app.data.source).toEqual({ repo: project, ref: 'mp/ana/faster' })
      expect(rt.readFile(v2.app.data.envId!, '/app/server.js')).toBe('v2')
      const back = await apps.rollback(v1.app.id, 1, asEmp(emp))
      expect(back.app.data.currentVersion).toBe(1)
      expect(rt.readFile(back.app.data.envId!, '/app/server.js')).toBe('v1')
      // A ref that isn't there is a failed release; the one serving goes on.
      const bad = await apps.deploy({ name: 'lunch-poll', employeeId: emp, ref: 'nope' })
      expect(bad.ok).toBe(false)
      expect(bad.app.data.currentVersion).toBe(1)
      const links = await records.links({ from: { kind: 'app', id: v1.app.id }, role: APP_LINK_ROLES.project })
      expect(links.map((l) => l.to.id)).toEqual([project])
    })

    it('apps.create makes an app with no release yet; the first deploy builds it', async () => {
      const a = await apps.create({ name: 'board', employeeId: emp, projectId: project, ownerContactId: ana })
      expect(a.data).toMatchObject({ status: 'new', version: 0, source: { repo: project }, maintainers: [emp] })
      await expect(apps.create({ name: 'board', employeeId: other })).rejects.toBeInstanceOf(ConflictError)
      await expect(apps.wake(a.id)).rejects.toBeInstanceOf(UnavailableError)
      commit('main', 'c3'.repeat(20), 'board')
      const r = await apps.deploy({ name: 'board', employeeId: emp, start: 'node server.js' })
      expect(r.ok).toBe(true)
      expect(r.app.data.status).toBe('running')
    })

    it('a deploy refused for its secrets changes nothing, and a stored name no longer allowed says how to drop it', async () => {
      const first = await deploy('todo')
      const before = await apps.require(first.app.id)
      await expect(deploy('todo', { secrets: ['API_KEY', 'NOPE'] })).rejects.toBeInstanceOf(DeniedError)
      const after = await apps.require(first.app.id)
      expect(after.data).toEqual(before.data)
      expect(await apps.releases(first.app.id)).toHaveLength(1)
      // The next deploy without secrets is not refused for the names of the one refused.
      expect((await deploy('todo')).ok).toBe(true)
      // A new app refused for its secrets isn't made at all.
      await expect(deploy('fresh-one', { secrets: ['NOPE'] })).rejects.toBeInstanceOf(DeniedError)
      expect(await apps.byName('fresh-one')).toBeNull()
      // Allowed then, not now: a deploy that omits secrets names them and says how to drop them.
      expect((await deploy('todo', { secrets: ['API_KEY'] })).ok).toBe(true)
      allowKey = false
      await expect(deploy('todo')).rejects.toThrow(/API_KEY.*secrets: \[\] for none/)
      const dropped = await deploy('todo', { secrets: [] })
      expect(dropped.ok).toBe(true)
      expect(dropped.app.data.secrets).toEqual([])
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
      const back = await apps.rollback(v1.app.id, 1, admin)
      expect(back.ok).toBe(true)
      expect(back.app.data.currentVersion).toBe(1)
      expect((await apps.release(v1.app.id, 2)).data.status).toBe('previous')
      expect(rt.readFile(back.app.data.envId!, '/app/server.js')).toBe('console.log("v1")')
      expect(appEnvs()).toHaveLength(1)
      await expect(apps.rollback(v1.app.id, 1, asEmp(emp))).rejects.toBeInstanceOf(ValidationError)
    })

    it('validates names; names are global', async () => {
      expect(invalidAppName('Todo')).toBeTruthy()
      expect(invalidAppName('a')).toBeTruthy()
      expect(invalidAppName('lunch--poll')).toBeTruthy()
      expect(invalidAppName('www')).toMatch(/reserved/)
      expect(invalidAppName('lunch-poll')).toBeNull()
      expect(appNameOfHost('Lunch-Poll.apps.example.com:443', 'apps.example.com')).toBe('lunch-poll')
      expect(appNameOfHost('a.b.apps.example.com', 'apps.example.com')).toBeNull()
      await expect(deploy('Bad Name')).rejects.toBeInstanceOf(ValidationError)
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

  describe('deploy on push', () => {
    const sha = (n: number) => n.toString(16).padStart(2, '0').repeat(20)
    /** A new commit on main (the deploy branch): in the repository and its history. */
    const push = (n: number, text = `v${n}`) => {
      commit('main', sha(n), text)
      repo.set(sha(n), repo.get('main')!)
      lineage.push(sha(n))
      return sha(n)
    }
    const byAna: AutoDeployInput['trigger'] = { kind: 'merge', branch: 'main', by: { kind: 'contact', id: 'con_ana' } }
    const tick = () => new Promise((r) => setTimeout(r, 2))
    let auto: AutoDeployed[]

    /** An app on the project, deployed once by hand, deploying on push from main. */
    const lunch = async () => {
      push(1)
      const r = await apps.deploy({
        name: 'lunch-poll',
        employeeId: emp,
        projectId: project,
        source: { repo: project, ref: 'main' },
        start: 'node server.js',
        deployBranch: 'main',
        ownerContactId: ana,
      })
      expect(r.ok).toBe(true)
      return r.app
    }
    const releases = async (id: string) =>
      (await apps.releases(id)).map((r) => [r.data.version, r.data.commit, r.data.status, r.data.trigger?.kind ?? 'hand'])

    beforeEach(() => {
      auto = []
      bus.subscribe<AutoDeployed>(APP_AUTO_DEPLOYED, (m) => void auto.push(m.payload))
    })

    it('deploys a new commit of the deploy branch through the release path, and records what started it', async () => {
      const app = await lunch()
      const c2 = push(2)
      const q = await apps.autoDeploy({ appId: app.id, commit: c2, trigger: byAna })
      expect(q.queued).toBe(true)
      const r = await q.done
      expect(r?.ok).toBe(true)
      expect(r!.release.data).toMatchObject({
        version: 2,
        status: 'current',
        commit: c2,
        trigger: byAna,
        createdBy: { kind: 'contact', id: 'con_ana' },
        source: { repo: project, ref: c2 },
      })
      const after = await apps.require(app.id)
      // The app keeps following its branch, and runs as the maintainer it ran as.
      expect(after.data).toMatchObject({ source: { repo: project, ref: 'main' }, runAs: emp, currentVersion: 2 })
      expect(after.data.deployQueued).toBeUndefined()
      expect(rt.readFile(after.data.envId!, '/app/server.js')).toBe('v2')
      expect(auto).toEqual([expect.objectContaining({ appId: app.id, commit: c2, ok: true, version: 2 })])
      // A webhook without a person in the directory: the release says it was deployed on push.
      const c3 = push(3)
      const hook = await apps.autoDeploy({
        appId: app.id,
        commit: c3,
        trigger: { kind: 'webhook', branch: 'main', actor: 'ana' },
      })
      expect((await hook.done)!.release.data.createdBy).toEqual(AUTO_DEPLOYER)
    })

    it('leaves out other branches, apps that never had a release, apps from files, and apps with it off', async () => {
      const app = await lunch()
      const c2 = push(2)
      expect(await apps.autoDeploy({ appId: app.id, commit: c2, trigger: { ...byAna, branch: 'dev' } })).toMatchObject({
        queued: false,
        reason: expect.stringContaining('from main, not dev'),
      })
      const fresh = await apps.create({ name: 'board', employeeId: emp, projectId: project, deployBranch: 'main' })
      expect((await apps.autoDeploy({ appId: fresh.id, commit: c2, trigger: byAna })).reason).toMatch(/never deployed/)
      const files = (await deploy('todo')).app
      await expect(apps.settings(files.id, { deployBranch: 'main' }, admin)).rejects.toBeInstanceOf(ValidationError)
      await apps.settings(app.id, { deployBranch: null }, asPerson(ana))
      expect((await apps.autoDeploy({ appId: app.id, commit: c2, trigger: byAna })).reason).toMatch(/off/)
      await expect(apps.settings(app.id, { deployBranch: '-x' }, admin)).rejects.toBeInstanceOf(ValidationError)
      await expect(apps.autoDeploy({ appId: app.id, commit: 'main', trigger: byAna })).rejects.toBeInstanceOf(ValidationError)
      expect(await releases(app.id)).toHaveLength(1)
    })

    it('deduplicates by commit and never goes back to an older commit than the release serving', async () => {
      const app = await lunch()
      expect((await apps.autoDeploy({ appId: app.id, commit: sha(1), trigger: byAna })).reason).toMatch(/already the release/)
      const c2 = push(2)
      const c3 = push(3)
      await (await apps.autoDeploy({ appId: app.id, commit: c3, trigger: byAna })).done
      // A webhook delivered late (c2 was pushed before c3): nothing to do.
      const late = await apps.autoDeploy({ appId: app.id, commit: c2, trigger: { ...byAna, kind: 'webhook' } })
      expect(late).toMatchObject({ queued: false, reason: expect.stringMatching(/older than the release serving/) })
      // The same push twice (a redelivered webhook) is one release.
      const c4 = push(4)
      const [a, b] = await Promise.all([
        apps.autoDeploy({ appId: app.id, commit: c4, trigger: byAna }),
        apps.autoDeploy({ appId: app.id, commit: c4.toUpperCase(), trigger: byAna }),
      ])
      await Promise.all([a.done, b.done])
      expect(await apps.autoDeploy({ appId: app.id, commit: c4, trigger: byAna })).toMatchObject({ queued: false })
      expect(await releases(app.id)).toEqual([
        [3, c4, 'current', 'merge'],
        [2, c3, 'previous', 'merge'],
        [1, sha(1), 'previous', 'hand'],
      ])
    })

    it('coalesces a burst: a newer push replaces the one waiting while a deploy builds, one deploy at a time', async () => {
      const app = await lunch()
      let open!: () => void
      gate = new Promise<void>((r) => {
        open = r
      })
      // A deploy by hand holds the slot.
      push(2)
      const manual = apps.deploy({ name: 'lunch-poll', employeeId: emp, ref: 'main' })
      for (let i = 0; i < 100 && !(await apps.require(app.id)).data.deploying; i++) await tick()
      expect((await apps.require(app.id)).data.deploying).toBeDefined()
      const c3 = push(3)
      const c4 = push(4)
      const q3 = await apps.autoDeploy({ appId: app.id, commit: c3, trigger: byAna })
      const q4 = await apps.autoDeploy({ appId: app.id, commit: c4, trigger: byAna })
      expect(q4.superseded).toBe(c3)
      // An older push arriving now doesn't replace the newer one waiting.
      expect((await apps.autoDeploy({ appId: app.id, commit: c3, trigger: byAna })).reason).toMatch(/newer commit/)
      expect((await apps.require(app.id)).data.deployQueued?.commit).toBe(c4)
      open()
      await manual
      await Promise.all([q3.done, q4.done])
      for (let i = 0; i < 100 && (await apps.require(app.id)).data.currentVersion !== 3; i++) await tick()
      expect(await releases(app.id)).toEqual([
        [3, c4, 'current', 'merge'],
        [2, sha(2), 'previous', 'hand'],
        [1, sha(1), 'previous', 'hand'],
      ])
    })

    it('keeps the old release serving when the new one fails, and says so', async () => {
      const app = await lunch()
      const c2 = push(2)
      deadPorts.add(3000)
      const r = await (await apps.autoDeploy({ appId: app.id, commit: c2, trigger: byAna })).done
      expect(r?.ok).toBe(false)
      const after = await apps.require(app.id)
      expect(after.data).toMatchObject({ currentVersion: 1, status: 'running' })
      expect(auto).toEqual([
        expect.objectContaining({ ok: false, commit: c2, version: 2, error: expect.stringContaining('0.0.0.0') }),
      ])
    })

    it('across instances: one deploy per commit, and the newest commit serves in the end', async () => {
      const app = await lunch()
      const two = make({ instanceId: 'two' })
      const c2 = push(2)
      const c3 = push(3)
      const rs = await Promise.all([
        apps.autoDeploy({ appId: app.id, commit: c2, trigger: byAna }),
        two.autoDeploy({ appId: app.id, commit: c2, trigger: byAna }),
        two.autoDeploy({ appId: app.id, commit: c3, trigger: byAna }),
        apps.autoDeploy({ appId: app.id, commit: c3, trigger: byAna }),
      ])
      await Promise.all(rs.map((r) => r.done))
      // Whatever ran where, the queue ends empty: the keeper picks up anything left.
      for (let i = 0; i < 100 && (await apps.require(app.id)).data.deployQueued; i++) {
        clock.advance(31_000)
        await two.keep()
        await tick()
      }
      const list = await releases(app.id)
      const commits = list.map((r) => r[1])
      expect(new Set(commits).size).toBe(commits.length)
      expect(list[0]).toEqual([expect.any(Number), c3, 'current', 'merge'])
      expect((await apps.require(app.id)).data.deploying).toBeUndefined()
    })

    it('the keeper deploys a queued commit an instance left behind (it died before deploying it)', async () => {
      const app = await lunch()
      const c2 = push(2)
      await records.update('app', app.id, { deployQueued: { commit: c2, trigger: byAna, at: clock.iso() } })
      await apps.keep()
      expect((await apps.require(app.id)).data.currentVersion).toBe(1)
      clock.advance(31_000)
      await apps.keep()
      for (let i = 0; i < 100 && (await apps.require(app.id)).data.currentVersion !== 2; i++) await tick()
      expect(await releases(app.id)).toEqual([
        [2, c2, 'current', 'merge'],
        [1, sha(1), 'previous', 'hand'],
      ])
    })

    it('turning it off or moving it to another branch drops what was waiting', async () => {
      const app = await lunch()
      await records.update('app', app.id, { deployQueued: { commit: push(2), trigger: byAna, at: clock.iso() } })
      const next = await apps.settings(app.id, { deployBranch: 'release' }, admin)
      expect(next.data).toMatchObject({ deployBranch: 'release' })
      expect(next.data.deployQueued).toBeUndefined()
      await expect(apps.settings(app.id, { deployBranch: 'main' }, asEmp(other))).rejects.toBeInstanceOf(DeniedError)
    })
  })

  describe('config vars', () => {
    const OPENAI = 'sk-test-config-0123456789'
    const envOf = (a: App) => rt.envs().find((e) => e.info.id === a.data.envId)!.spec.env ?? {}
    let pendings: { names: string[] }[]
    beforeEach(() => {
      pendings = []
      bus.subscribe<{ names: string[] }>(APP_CONFIG_PENDING, (m) => void pendings.push(m.payload))
    })

    it('the owner sets a secret var: kept in the secret store only, injected at start, masked in the logs', async () => {
      const { app } = await deploy('todo', { ownerContactId: ana })
      const r = await apps.setConfig(app.id, { secret: { OPENAI_API_KEY: OPENAI } }, asPerson(ana))
      expect(r).toMatchObject({ pending: [], restarted: true })
      expect(r.app.data.configSecrets).toEqual({
        OPENAI_API_KEY: {
          status: 'set',
          setBy: { kind: 'contact', id: ana },
          setAt: expect.any(String),
          allowedBy: { kind: 'contact', id: ana },
          allowedAt: expect.any(String),
        },
      })
      // The value is nowhere but the secret store, and in the container it started.
      expect(JSON.stringify([await apps.require(app.id), ...(await apps.releases(app.id))])).not.toContain(OPENAI)
      expect(envOf(r.app).OPENAI_API_KEY).toBe(OPENAI)
      rt.on((cmd) => cmd[3] === 'mp-start-logs', { stdout: `key ${OPENAI}\n` })
      expect((await apps.logs(app.id)).text).toBe('key [secret]\n')
      // Unset: the value goes, and the app starts again without it.
      const off = await apps.setConfig(app.id, { unset: ['OPENAI_API_KEY'] }, asPerson(ana))
      expect(off.restarted).toBe(true)
      expect(off.app.data.configSecrets).toBeUndefined()
      expect(envOf(off.app).OPENAI_API_KEY).toBeUndefined()
      expect([...configStore.keys()]).toEqual([])
    })

    it('a maintainer’s secret var waits for the owner to allow it, and isn’t injected until then', async () => {
      const { app } = await deploy('todo', { ownerContactId: ana })
      const envBefore = app.data.envId
      const r = await apps.setConfig(app.id, { secret: { STRIPE_KEY: 'sk-test-stripe-01' } }, asEmp(emp))
      expect(r).toMatchObject({ pending: ['STRIPE_KEY'], restarted: false })
      expect(r.app.data.configSecrets?.STRIPE_KEY?.status).toBe('pending')
      expect(r.app.data.envId).toBe(envBefore)
      expect(pendings).toEqual([expect.objectContaining({ names: ['STRIPE_KEY'] })])
      // A restart now still doesn't inject it.
      expect(envOf(await apps.restart(app.id, asEmp(emp))).STRIPE_KEY).toBeUndefined()
      // Only the owner and admins allow it; not the maintainer that set it, not another person.
      await expect(apps.allowConfig(app.id, 'STRIPE_KEY', asEmp(emp))).rejects.toBeInstanceOf(DeniedError)
      await expect(apps.allowConfig(app.id, 'STRIPE_KEY', asPerson(bo))).rejects.toBeInstanceOf(DeniedError)
      const allowed = await apps.allowConfig(app.id, 'STRIPE_KEY', asPerson(ana))
      expect(allowed.data.configSecrets?.STRIPE_KEY).toMatchObject({ status: 'set', allowedBy: { kind: 'contact', id: ana } })
      expect(envOf(allowed).STRIPE_KEY).toBe('sk-test-stripe-01')
      expect(configStore.has(`${app.id}:pending:STRIPE_KEY`)).toBe(false)
      // The caller vouching for it (the owner sent the key): set at once.
      const vouched = await apps.setConfig(app.id, { secret: { MAPS_KEY: 'k-test-maps' } }, asEmp(emp), {
        allowed: ['MAPS_KEY'],
        allowedBy: { kind: 'contact', id: ana },
        from: { MAPS_KEY: 'GOOGLE_API_KEY' },
      })
      expect(vouched.app.data.configSecrets?.MAPS_KEY).toMatchObject({
        status: 'set',
        from: 'GOOGLE_API_KEY',
        setBy: { kind: 'employee', id: emp },
        allowedBy: { kind: 'contact', id: ana },
      })
      expect(envOf(vouched.app).MAPS_KEY).toBe('k-test-maps')
    })

    it('plain vars one at a time, restarting a running app; only its maintainers, owner and admins', async () => {
      const { app } = await deploy('todo', { env: { MODE: 'demo', OLD: '1' }, ownerContactId: ana })
      const r = await apps.setConfig(app.id, { set: { MODE: 'live' }, unset: ['OLD'] }, asEmp(emp))
      expect(r.restarted).toBe(true)
      expect(r.app.data.env).toEqual({ MODE: 'live' })
      expect(envOf(r.app)).toMatchObject({ MODE: 'live' })
      expect(envOf(r.app).OLD).toBeUndefined()
      // A plain var replaces a secret one of the same name, and its value goes.
      await apps.setConfig(app.id, { secret: { TOKEN: 'tok-test-1' } }, admin)
      const plain = await apps.setConfig(app.id, { set: { TOKEN: 'public' } }, admin)
      expect(plain.app.data.configSecrets).toBeUndefined()
      expect([...configStore.keys()]).toEqual([])
      await expect(apps.setConfig(app.id, { set: { X: '1' } }, asEmp(other))).rejects.toBeInstanceOf(DeniedError)
      await expect(apps.setConfig(app.id, { secret: { Y: 'v' } }, asPerson(bo))).rejects.toBeInstanceOf(DeniedError)
      await expect(apps.setConfig(app.id, { secret: { PORT: '1' } }, admin)).rejects.toBeInstanceOf(ValidationError)
      await expect(apps.setConfig(app.id, { secret: { 'bad-name': '1' } }, admin)).rejects.toBeInstanceOf(ValidationError)
      await expect(apps.setConfig(app.id, { set: { A: '1' }, unset: ['A'] }, admin)).rejects.toBeInstanceOf(ValidationError)
      await expect(apps.setConfig(app.id, { secret: { A: '' } }, admin)).rejects.toBeInstanceOf(ValidationError)
      // A harness secret's name stays the harness secret's.
      await deploy('todo', { secrets: ['API_KEY'] })
      await expect(apps.setConfig(app.id, { secret: { API_KEY: 'x' } }, admin)).rejects.toThrow(/harness secret/)
      // A sleeping app isn't started for it.
      await apps.sleep(app.id)
      expect((await apps.setConfig(app.id, { set: { MODE: 'off' } }, admin)).restarted).toBe(false)
    })

    it('deleting the app deletes its secret vars', async () => {
      const { app } = await deploy('todo', { ownerContactId: ana })
      await apps.setConfig(app.id, { secret: { A_KEY: 'a-test' } }, admin)
      await apps.setConfig(app.id, { secret: { B_KEY: 'b-test' } }, asEmp(emp))
      expect(configStore.size).toBe(2)
      await apps.delete(app.id, admin)
      expect(configStore.size).toBe(0)
    })
  })

  describe('who may do what', () => {
    let app: App
    beforeEach(async () => {
      app = (await deploy('todo', { ownerContactId: ana })).app
    })

    it('owner and admins manage; maintainer employees operate; other employees and people do neither', async () => {
      const cases: [string, AppActor, { operate: boolean; manage: boolean }][] = [
        ['owner', asPerson(ana), { operate: true, manage: true }],
        ['admin', admin, { operate: true, manage: true }],
        ['maintainer employee', asEmp(emp), { operate: true, manage: false }],
        ['other employee', asEmp(other), { operate: false, manage: false }],
        ['member', asPerson(bo), { operate: false, manage: false }],
        ['guest', asPerson('con_guest'), { operate: false, manage: false }],
      ]
      for (const [who, by, want] of cases) {
        expect(apps.mayOperate(app, by), who).toBe(want.operate)
        const people = apps.setPeople(app.id, { maintainers: [emp] }, by)
        if (want.manage) await expect(people, who).resolves.toBeTruthy()
        else await expect(people, who).rejects.toBeInstanceOf(DeniedError)
        const restart = apps.restart(app.id, by)
        if (want.operate) await expect(restart, who).resolves.toBeTruthy()
        else await expect(restart, who).rejects.toBeInstanceOf(DeniedError)
        const del = apps.settings(app.id, { idleMinutes: 10 }, by)
        if (want.operate) await expect(del, who).resolves.toBeTruthy()
        else await expect(del, who).rejects.toBeInstanceOf(DeniedError)
      }
      // A non-maintainer employee can't deploy to it, and is told how to get in.
      await expect(apps.deploy({ name: 'todo', employeeId: other, source: { files: '/x' }, start: 'x' })).rejects.toThrow(
        /maintainers, its owner and admins deploy todo/,
      )
      // Deleting is for the owner and admins only.
      await expect(apps.delete(app.id, asEmp(emp))).rejects.toBeInstanceOf(DeniedError)
      // Only admins give it another owner, and always-on is theirs too.
      await expect(apps.setPeople(app.id, { ownerContactId: bo }, asPerson(ana))).rejects.toBeInstanceOf(DeniedError)
      await expect(apps.settings(app.id, { alwaysOn: true }, asPerson(ana))).rejects.toBeInstanceOf(DeniedError)
      const added = await apps.setPeople(app.id, { maintainers: [emp, other] }, asPerson(ana))
      expect(added.data.maintainers).toEqual([emp, other])
      expect(apps.mayOperate(added, asEmp(other))).toBe(true)
      const links = await records.links({ from: { kind: 'app', id: app.id }, role: APP_LINK_ROLES.maintainer })
      expect(links.map((l) => l.to.id).sort()).toEqual([emp, other].sort())
    })

    it('an employee that leaves is dropped from maintainers; the app stays and runs as another', async () => {
      await apps.setPeople(app.id, { maintainers: [emp, other] }, admin)
      const dropped = await apps.dropMaintainer(emp)
      expect(dropped.map((a) => a.id)).toEqual([app.id])
      const after = await apps.require(app.id)
      expect(after.data).toMatchObject({ maintainers: [other], runAs: other, status: 'running' })
      // The last one gone: no maintainers left (the UI warns), the app stays up.
      await apps.dropMaintainer(other)
      expect((await apps.require(app.id)).data.maintainers).toEqual([])
      expect((await apps.require(app.id)).data.status).toBe('running')
      expect(await records.links({ from: { kind: 'app', id: app.id }, role: APP_LINK_ROLES.maintainer })).toEqual([])
    })

    it('lists by owner, maintainer, project and status', async () => {
      await deploy('board', { ownerContactId: bo, projectId: project, source: { files: '/apps/todo' } })
      expect((await apps.list({ ownerContactId: ana })).map((a) => a.data.name)).toEqual(['todo'])
      expect((await apps.list({ projectId: project })).map((a) => a.data.name)).toEqual(['board'])
      expect((await apps.list({ maintainer: emp })).length).toBe(2)
      expect((await apps.list({ maintainer: other })).length).toBe(0)
      expect((await apps.list({ status: 'running' })).length).toBe(2)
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
      const r = await deploy('todo', { ownerContactId: ana })
      rt.writeFile(r.app.data.envId!, '/data/db.sqlite', 'rows')
      const v2 = await deploy('todo')
      expect(rt.readFile(v2.app.data.envId!, '/data/db.sqlite')).toBe('rows')
      expect(rt.volumes()).toHaveLength(1)
      await apps.delete(r.app.id, asPerson(ana))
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
      await apps.settings(b.app.id, { alwaysOn: true }, admin)
      await expect(apps.settings(a.app.id, { alwaysOn: true }, asEmp(emp))).rejects.toBeInstanceOf(DeniedError)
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
      await apps.settings(a.app.id, { alwaysOn: true }, admin)
      await apps.settings(c.app.id, { alwaysOn: true }, admin)
      await expect(apps.wake(b.app.id)).rejects.toBeInstanceOf(UnavailableError)
      expect((await apps.require(b.app.id)).data.statusReason).toMatch(/always on/)
      await expect(
        (async () => {
          const r = await deploy('delta')
          if (!r.ok) throw new LimitError(r.release.data.error ?? '')
        })(),
      ).rejects.toThrow(/at most 2 apps/)
    })
  })

  describe('its database', () => {
    it('apps.sql reads through a short-lived helper with the disk, and refuses writes before running anything', async () => {
      const r = await deploy('todo', { ownerContactId: ana })
      rt.on((cmd) => cmd[0] === 'python3' && cmd[2] === SQL_SCRIPT, {
        stdout: JSON.stringify({ columns: ['n'], rows: [[1], [2], [3]], truncated: false }),
      })
      const out = await apps.sql(r.app.id, { query: 'select n from t', maxRows: 2 }, asEmp(emp))
      // The caps hold even when the helper printed more.
      expect(out).toEqual({ columns: ['n'], rows: [[1], [2]], truncated: true })
      const helper = rt.created.find((s) => s.name.startsWith('apphelper-'))!
      expect(helper).toMatchObject({ image: 'python:3.12-alpine', persistentVolumes: [{ containerPath: '/data' }] })
      expect(helper.egress ?? helper.direct ?? helper.allowInternet).toBeUndefined()
      expect(rt.envs().filter((e) => e.info.name.startsWith('apphelper-'))).toEqual([]) // removed afterwards
      for (const q of [
        'delete from t',
        'insert into t values (1)',
        'update t set n = 1',
        'drop table t',
        'pragma writable_schema = on',
        'attach "x" as y',
      ])
        await expect(apps.sql(r.app.id, { query: q }, asEmp(emp)), q).rejects.toBeInstanceOf(DeniedError)
      await expect(apps.sql(r.app.id, { query: 'select 1', file: '../etc/passwd' }, asEmp(emp))).rejects.toBeInstanceOf(
        ValidationError,
      )
      await expect(apps.sql(r.app.id, { query: 'select 1' }, asEmp(other))).rejects.toBeInstanceOf(DeniedError)
      // It works while the app sleeps, too.
      await apps.sleep(r.app.id)
      expect((await apps.sql(r.app.id, { query: 'select n from t' }, asPerson(ana))).rows.length).toBe(3)
    })

    it('backs the disk up through a helper and copies it out', async () => {
      const r = await deploy('todo')
      rt.on(
        (cmd) => cmd[0] === 'python3' && cmd[2] === BACKUP_SCRIPT,
        (_call, env) => {
          env.files.set('/tmp/mp-backup', { type: 'dir', content: new Uint8Array(), mode: 0o755, uid: 0, gid: 0, mtimeMs: 1 })
          env.files.set('/tmp/mp-backup/app.db', {
            type: 'file',
            content: enc('SQLite'),
            mode: 0o644,
            uid: 0,
            gid: 0,
            mtimeMs: 1,
          })
          return { stdout: '[["app.db", "sqlite"]]' }
        },
      )
      const out = await apps.backup(r.app.id)
      expect(out.map((e) => e.path)).toEqual(['app.db'])
      expect(new TextDecoder().decode(out[0]!.content)).toBe('SQLite')
    })
  })

  describe('access', () => {
    const facts = {
      inChannel: async (ch: string, ids: string[]) => ch === 'chn_lunch' && ids.includes(bo),
      inSlackChannel: async (ch: string, ids: string[]) => ch === 'C0TEST0001' && ids.includes('con_slack'),
    }
    let app: App

    beforeEach(async () => {
      app = (await deploy('todo', { ownerContactId: ana, sharing: { slackChannels: ['C0TEST0001'] } })).app
    })

    it('opens for admins, the owner and whoever it is shared with, and nobody else', async () => {
      expect(await apps.canView(app, { contactId: 'con_x', admin: true }, facts)).toBe(true)
      expect(await apps.canView(app, { contactId: ana }, facts)).toBe(true)
      expect(await apps.canView(app, { contactId: 'con_slack' }, facts)).toBe(true)
      expect(await apps.canView(app, { contactId: bo }, facts)).toBe(false)
      const shared = await apps.share(app.id, { add: { channels: ['chn_lunch'] } }, asEmp(emp))
      expect(await apps.canView(shared, { contactId: bo }, facts)).toBe(true)
      const company = await apps.setSharing(app.id, { contacts: [], channels: [], company: true }, asPerson(ana))
      expect(await apps.canView(company, { contactId: 'con_guest' }, facts)).toBe(true)
      expect(apps.canManage(company, { contactId: ana })).toBe(true)
      expect(apps.canManage(company, { contactId: bo })).toBe(false)
      await expect(apps.share(app.id, { add: { company: true } }, asPerson(bo))).rejects.toBeInstanceOf(DeniedError)
    })

    it('is public only with APPS_PUBLIC and an admin approval', async () => {
      await expect(apps.requestPublic(app.id, asEmp(emp))).rejects.toBeInstanceOf(DeniedError)
      apps = make({ publicApps: true })
      const asked = await apps.requestPublic(app.id, asEmp(emp))
      expect(apps.isPublic(asked)).toBe(false)
      const approved = await apps.approvePublic(app.id, 'con_admin')
      expect(apps.isPublic(approved)).toBe(true)
      // Turning the flag off ends it.
      expect(make({ publicApps: false }).isPublic(approved)).toBe(false)
      const revoked = await apps.revokePublic(app.id, asPerson(ana))
      expect(apps.isPublic(revoked)).toBe(false)
    })
  })
})

/** The helpers' Python against a real SQLite file, when python3 is here (it runs in a python image in production). */
const python = (() => {
  try {
    execFileSync('python3', ['-c', 'import sqlite3'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

describe.skipIf(!python)('the SQL helper script (python3 + sqlite3)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mp-apps-sql-'))
  const db = join(dir, 'app.db')
  execFileSync('python3', [
    '-c',
    `import sqlite3; c = sqlite3.connect(${JSON.stringify(db)}); c.execute("pragma journal_mode=wal"); c.execute("create table t (n integer, s text)"); c.executemany("insert into t values (?, ?)", [(i, "x" * 50) for i in range(1000)]); c.commit()`,
  ])
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const run = (q: string, params: unknown[] = [], maxRows = 100, maxBytes = 256 * 1024, timeoutMs = 5000) =>
    JSON.parse(
      execFileSync(
        'python3',
        ['-c', SQL_SCRIPT, db, q, JSON.stringify(params), String(maxRows), String(maxBytes), String(timeoutMs)],
        {
          encoding: 'utf8',
        },
      ),
    )

  it('reads with params, capped by rows and bytes', () => {
    expect(run('select n from t where n < ? order by n', [3])).toEqual({
      columns: ['n'],
      rows: [[0], [1], [2]],
      truncated: false,
    })
    expect(run('select n from t', [], 10).rows).toHaveLength(10)
    expect(run('select n from t', [], 10).truncated).toBe(true)
    const small = run('select s from t', [], 1000, 1000)
    expect(small.truncated).toBe(true)
    expect(JSON.stringify(small.rows).length).toBeLessThanOrEqual(1100)
  })

  it('refuses every write, ATTACH and PRAGMA, whatever the statement', () => {
    for (const q of [
      'delete from t',
      'insert into t values (1, "a")',
      'update t set n = 0',
      'drop table t',
      'create table u (x)',
      `attach database ${JSON.stringify(join(dir, 'other.db'))} as o`,
      'pragma writable_schema = on',
      'select 1; delete from t',
    ])
      expect(run(q).error, q).toBeTruthy()
    expect(run('select count(*) from t').rows).toEqual([[1000]])
  })

  it('stops a query that runs too long', () => {
    const r = run('with recursive c(x) as (select 1 union all select x + 1 from c) select count(*) from c', [], 10, 1000, 200)
    expect(r.error).toMatch(/interrupt/i)
  })

  it('backs a database up consistently next to plain files', () => {
    expect(BACKUP_SCRIPT).toContain('s.backup(d)')
    expect(BACKUP_SCRIPT).toContain('"-wal", "-shm", "-journal"')
  })
})
