import { ApiRequestError, type AppDetail, type AppReleaseView, type AppsApi, type AppStatusView, type AppSummary } from '@mp/api'
import { CON, EMP, PRO, mockId } from './data.ts'
import { mockPageShot } from './thumbnails.ts'

/** What the apps mock borrows from the mock API. */
export interface MockAppsHelpers {
  delay<T>(v: T): Promise<T>
  me: { id: string; name: string }
  /** A contact's, employee's, project's or channel's name. */
  nameOf(kind: 'contact' | 'channel' | 'employee' | 'project', id: string): string | undefined
}

const MIN = 60_000
const HOUR = 60 * MIN
const DOMAIN = 'apps.example.com'

interface MockApp {
  detail: AppDetail
  logs: string
}

const sha = (n: number) => `${String(n).repeat(8)}a1b2c3d4e5f60718293a4b5c6d7e8f9`.slice(0, 40)

function release(
  n: number,
  status: AppReleaseView['status'],
  at: number,
  subject: string,
  extra: Partial<AppReleaseView> = {},
): AppReleaseView {
  return {
    id: mockId('apr', n),
    version: n,
    status,
    source: { repo: PRO.portal, ref: 'mp/support/lunch-poll' },
    commit: sha(n),
    commitSubject: subject,
    commitAuthor: 'Support Bot <support-bot@example.com>',
    files: 14 + n,
    size: 48_000 + n * 1200,
    image: 'node:22',
    start: 'npm ci && node server.js',
    port: 3000,
    createdBy: { kind: 'employee', id: EMP.support },
    createdAt: new Date(at).toISOString(),
    ...(status !== 'failed' ? { readyAt: new Date(at + 20_000).toISOString() } : {}),
    ...extra,
  }
}

function seed(now: number, h: MockAppsHelpers): MockApp[] {
  const name = (kind: 'contact' | 'employee' | 'project', id: string, fallback: string) => h.nameOf(kind, id) ?? fallback
  const base = (n: string, status: AppStatusView, o: Partial<AppDetail> & { idleMinutes?: number } = {}): AppDetail => ({
    id: mockId('app', n),
    name: n,
    status,
    url: `https://${n}.${DOMAIN}/`,
    ownerContactId: CON.ana,
    ownerName: name('contact', CON.ana, 'Ana Novak'),
    maintainers: [{ id: EMP.support, name: name('employee', EMP.support, 'Support Bot') }],
    version: 0,
    alwaysOn: false,
    idleMinutes: 30,
    access: { level: 'shared', label: 'Ana Novak, #lunch' },
    createdAt: new Date(now - 6 * 24 * HOUR).toISOString(),
    updatedAt: new Date(now - 20 * MIN).toISOString(),
    source: { repo: PRO.portal, ref: 'main' },
    start: 'npm ci && node server.js',
    port: 3000,
    env: { NODE_ENV: 'production' },
    secrets: [],
    configSecrets: [],
    limits: { memoryMb: 512, cpus: 1 },
    network: { kind: 'proxy', allow: ['registry.npmjs.org'] },
    releases: [],
    sharing: { contacts: [], channels: [], company: false },
    public: { enabled: false },
    canManage: true,
    canAdmin: true,
    ...o,
  })
  return [
    {
      detail: base('lunch-poll', 'running', {
        description: 'Vote for where the team eats on Fridays.',
        projectId: PRO.portal,
        projectName: name('project', PRO.portal, 'Customer portal'),
        deployBranch: 'main',
        version: 4,
        currentVersion: 3,
        thumbnailUrl: mockPageShot({ title: 'Friday lunch', accent: '#5e6ad2', layout: 'app' }),
        lastRequestAt: new Date(now - 4 * MIN).toISOString(),
        startedAt: new Date(now - 2 * HOUR).toISOString(),
        envId: 'mp-app-lunch-poll-3-a1b2c3',
        secrets: ['SLACK_WEBHOOK_URL'],
        configSecrets: [
          {
            name: 'OPENAI_API_KEY',
            status: 'set',
            setBy: { kind: 'contact', id: CON.ana, name: name('contact', CON.ana, 'Ana Novak') },
            setAt: new Date(now - 3 * HOUR).toISOString(),
          },
          {
            name: 'MAPS_KEY',
            status: 'pending',
            setBy: { kind: 'employee', id: EMP.support, name: name('employee', EMP.support, 'Support Bot') },
            setAt: new Date(now - 25 * MIN).toISOString(),
          },
        ],
        access: { level: 'company', label: 'Everyone signed in' },
        sharing: { contacts: [], channels: [], company: true },
        releases: [
          release(4, 'failed', now - 30 * MIN, 'poll: closing time per office', {
            trigger: { kind: 'merge', branch: 'main' },
            createdBy: { kind: 'contact', id: CON.ana, name: name('contact', CON.ana, 'Ana Novak') },
            error: 'nothing answered on port 3000 within 120s: does it listen on 0.0.0.0:3000 (PORT)?',
          }),
          release(3, 'current', now - 2 * HOUR, 'poll: results chart'),
          release(2, 'previous', now - 26 * HOUR, 'poll: one vote per person'),
          release(1, 'previous', now - 5 * 24 * HOUR, 'poll: first version'),
        ],
      }),
      logs: `── start: cd /app && npm ci && node server.js
[mp-start] ${new Date(now - 2 * HOUR).toISOString()} starting: cd /app && npm ci && node server.js
added 61 packages in 3s
lunch-poll listening on 0.0.0.0:3000 (db /data/app.db, WAL)
GET / 200 4ms
POST /vote 201 7ms
GET /results 200 3ms
`,
    },
    {
      detail: base('standup-notes', 'sleeping', {
        description: 'Collects async standup notes and posts a digest.',
        version: 2,
        currentVersion: 2,
        thumbnailUrl: mockPageShot({ title: 'Standup digest', accent: '#4cb782', layout: 'page', dark: true }),
        statusReason: 'idle for 30 minutes',
        lastRequestAt: new Date(now - 9 * HOUR).toISOString(),
        maintainers: [
          { id: EMP.support, name: name('employee', EMP.support, 'Support Bot') },
          { id: EMP.infra, name: name('employee', EMP.infra, 'Infra Bot') },
        ],
        source: { files: '/apps/standup-notes' },
        image: 'python:3.12-slim',
        start: 'pip install -r requirements.txt && python app.py',
        port: 8000,
        healthPath: '/health',
        access: { level: 'shared', label: 'Ana Novak, a Slack channel' },
        sharing: { contacts: [], channels: [], slackChannels: [{ id: 'C0TEST0001' }], company: false },
        releases: [
          release(2, 'current', now - 3 * 24 * HOUR, 'files snapshot', {
            source: { files: '/apps/standup-notes' },
            commit: undefined,
            commitSubject: undefined,
            commitAuthor: undefined,
            image: 'python:3.12-slim',
            start: 'python app.py',
            port: 8000,
          }),
          release(1, 'previous', now - 4 * 24 * HOUR, 'files snapshot', {
            source: { files: '/apps/standup-notes' },
            commit: undefined,
            commitSubject: undefined,
            commitAuthor: undefined,
            image: 'python:3.12-slim',
            start: 'python app.py',
            port: 8000,
          }),
        ],
      }),
      logs: '',
    },
    {
      detail: base('expense-check', 'failed', {
        description: 'Checks receipts against the travel policy.',
        version: 1,
        statusReason: 'release 1 failed: the start command could not be launched',
        ownerContactId: CON.bob,
        ownerName: name('contact', CON.bob, 'Bob'),
        maintainers: [],
        access: { level: 'private', label: 'Bob and admins' },
        releases: [release(1, 'failed', now - 3 * HOUR, 'checks: first draft', { error: 'Error: Cannot find module "express"' })],
      }),
      logs: '',
    },
    {
      detail: base('onboarding-board', 'new', {
        description: 'A checklist board for new hires.',
        projectId: PRO.platform,
        projectName: name('project', PRO.platform, 'Platform'),
        access: { level: 'private', label: 'Ana Novak and admins' },
      }),
      logs: '',
    },
  ]
}

const summaryOf = (d: AppDetail): AppSummary => {
  const {
    source: _s,
    image: _i,
    profile: _p,
    dockerfile: _d,
    start: _st,
    port: _po,
    healthPath: _h,
    env: _e,
    secrets: _se,
    limits: _l,
    network: _n,
    envId: _en,
    releases: _r,
    sharing: _sh,
    public: _pu,
    canManage: _c,
    canAdmin: _ca,
    ...rest
  } = d
  return rest
}

/** Apps in the mock API: a running app with a failed release, a sleeping one, a failed one with no maintainers, a new one. */
export function createMockAppsApi(h: MockAppsHelpers): AppsApi {
  const now = Date.now()
  const apps = seed(now, h)
  const find = (id: string) => {
    const a = apps.find((x) => x.detail.id === id || x.detail.name === id)
    if (!a) throw new ApiRequestError(404, 'not_found', `no app ${id}`)
    return a
  }
  const touch = (a: MockApp, patch: Partial<AppDetail>) => {
    a.detail = { ...a.detail, ...patch, updatedAt: new Date().toISOString() }
    return h.delay(structuredClone(a.detail))
  }
  return {
    listApps: (q = {}) =>
      h.delay(
        apps
          .map((a) => a.detail)
          .filter(
            (d) =>
              (!q.owner || d.ownerContactId === q.owner) &&
              (!q.maintainer || d.maintainers.some((m) => m.id === q.maintainer)) &&
              (!q.projectId || d.projectId === q.projectId) &&
              (!q.status || d.status === q.status) &&
              (!q.q || `${d.name} ${d.description ?? ''}`.toLowerCase().includes(q.q.toLowerCase())),
          )
          .map(summaryOf),
      ),
    app: (id) => h.delay(structuredClone(find(id).detail)),
    appLogs: async (id, q = {}) => {
      const a = find(id)
      if (q.version !== undefined) {
        const r = a.detail.releases.find((x) => x.version === q.version)
        return h.delay({
          text: r?.error ? `── failed: ${r.error}` : `release ${q.version} started cleanly`,
          live: false,
          version: q.version,
        })
      }
      return h.delay({
        text: a.logs,
        live: a.detail.status === 'running',
        ...(a.detail.currentVersion ? { version: a.detail.currentVersion } : {}),
      })
    },
    deployApp: async (id) => {
      const a = find(id)
      const n = a.detail.version + 1
      const r = release(n, 'current', Date.now(), 'redeploy from the dashboard')
      const releases = a.detail.releases.map((x) => (x.status === 'current' ? { ...x, status: 'previous' as const } : x))
      const app = await touch(a, { version: n, currentVersion: n, status: 'running', releases: [r, ...releases] })
      return { ok: true, release: r, app }
    },
    rollbackApp: async (id, version) => {
      const a = find(id)
      const releases = a.detail.releases.map((x) =>
        x.version === version
          ? { ...x, status: 'current' as const }
          : x.status === 'current'
            ? { ...x, status: 'previous' as const }
            : x,
      )
      const app = await touch(a, { currentVersion: version, status: 'running', releases })
      return { ok: true, release: releases.find((x) => x.version === version)!, app }
    },
    restartApp: (id) => touch(find(id), { status: 'running', startedAt: new Date().toISOString() }),
    sleepApp: (id) => touch(find(id), { status: 'sleeping', statusReason: 'put to sleep by hand' }),
    appSettings: (id, body) => {
      const a = find(id)
      return touch(a, {
        ...(body.env ? { env: body.env } : {}),
        ...(body.secrets ? { secrets: body.secrets } : {}),
        ...(body.idleMinutes !== undefined ? { idleMinutes: body.idleMinutes } : {}),
        ...(body.alwaysOn !== undefined ? { alwaysOn: body.alwaysOn } : {}),
        ...(body.limits ? { limits: { ...a.detail.limits, ...body.limits } } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.deployBranch !== undefined ? { deployBranch: body.deployBranch || undefined } : {}),
      })
    },
    appConfig: (id, body) => {
      const a = find(id)
      const env = { ...a.detail.env, ...(body.set ?? {}) }
      for (const k of body.unset ?? []) delete env[k]
      const at = new Date().toISOString()
      const kept = a.detail.configSecrets.filter((v) => !(body.unset ?? []).includes(v.name) && !(v.name in (body.secret ?? {})))
      const added = Object.keys(body.secret ?? {}).map((name) => ({
        name,
        status: 'set' as const,
        setBy: { kind: 'contact', id: CON.ana, name: h.nameOf('contact', CON.ana) ?? 'Ana Novak' },
        setAt: at,
      }))
      return touch(a, { env, configSecrets: [...kept, ...added].sort((x, y) => x.name.localeCompare(y.name)) })
    },
    allowAppConfig: (id, name) => {
      const a = find(id)
      const at = new Date().toISOString()
      return touch(a, {
        configSecrets: a.detail.configSecrets.map((v) =>
          v.name === name ? { ...v, status: 'set' as const, allowedBy: { kind: 'contact', id: CON.ana }, allowedAt: at } : v,
        ),
      })
    },
    shareApp: (id, body) =>
      touch(find(id), {
        sharing: {
          contacts: body.contacts.map((c) => ({ id: c, name: h.nameOf('contact', c) ?? c })),
          channels: body.channels.map((c) => ({ id: c, name: h.nameOf('channel', c) ?? c })),
          ...(body.slackChannels?.length ? { slackChannels: body.slackChannels.map((x) => ({ id: x })) } : {}),
          company: body.company,
        },
        access: body.company
          ? { level: 'company', label: 'Everyone signed in' }
          : body.contacts.length || body.channels.length
            ? { level: 'shared', label: `${body.contacts.length + body.channels.length} shared` }
            : { level: 'private', label: 'Owner and admins' },
      }),
    appPeople: (id, body) =>
      touch(find(id), {
        ...(body.maintainers
          ? { maintainers: body.maintainers.map((m) => ({ id: m, name: h.nameOf('employee', m) ?? m })) }
          : {}),
        ...(typeof body.ownerContactId === 'string'
          ? { ownerContactId: body.ownerContactId, ownerName: h.nameOf('contact', body.ownerContactId) ?? body.ownerContactId }
          : {}),
      }),
    appSql: async (id, body) => {
      find(id)
      if (!/^\s*(select|with|explain|values)\b/i.test(body.query))
        throw new ApiRequestError(403, 'denied', 'apps.sql only reads: one SELECT (or WITH ... SELECT)')
      return h.delay({
        columns: ['place', 'votes'],
        rows: [
          ['Noodle bar', 7],
          ['Taqueria', 5],
          ['Salad place', 2],
        ],
        truncated: false,
      })
    },
    appPublic: (id, action) =>
      touch(find(id), {
        public: {
          enabled: true,
          ...(action === 'revoke' ? {} : { requestedAt: new Date().toISOString() }),
          ...(action === 'approve' ? { approvedAt: new Date().toISOString() } : {}),
        },
        ...(action === 'approve' ? { access: { level: 'public', label: 'Anyone with the link' } } : {}),
      }),
    deleteApp: async (id) => {
      const i = apps.findIndex((x) => x.detail.id === id || x.detail.name === id)
      if (i < 0) throw new ApiRequestError(404, 'not_found', `no app ${id}`)
      apps.splice(i, 1)
      await h.delay(undefined)
    },
  }
}
