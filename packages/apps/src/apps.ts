import { createHash, randomBytes } from 'node:crypto'
import { request } from 'node:http'
import {
  type ContainerRuntime,
  type EnvSpec,
  type FileEntry,
  type PreviewTarget,
  invalidStart,
  launchStart,
  startLogs,
} from '@mp/containers'
import {
  ConflictError,
  DeniedError,
  type EventBus,
  LimitError,
  type Logger,
  NotFoundError,
  UnavailableError,
  ValidationError,
  type Clock,
  errorMessage,
  isMpError,
  newId,
  silentLogger,
  systemClock,
} from '@mp/core'
import type { FileStorage, FilesService } from '@mp/files'
import type { Records } from '@mp/records'
import type { Actor, Ref } from '@mp/store'
import { type AppViewer, type AppViewFacts, canManageApp, canViewApp, isPublicApp } from './access.ts'
import { invalidAppName } from './names.ts'
import {
  type App,
  type AppData,
  type AppLimits,
  type AppNetwork,
  type AppRelease,
  type AppReleaseData,
  type AppSharing,
  type AppSource,
  appReleaseSchema,
  appSchema,
} from './schema.ts'

/** Published on the bus whenever an app changes (status, release, sharing, settings): `{ appId, name, op }`. */
export const APP_CHANGED = 'app.changed'
/** The storage owner holding every release's snapshot: `/<app id>/<release id>/<path>`. Employee ids can't collide. */
export const APPS_OWNER = 'apps'
/** Where an app's code is in its container, and where its persistent disk is. */
export const APP_DIR = '/app'
export const APP_DATA_DIR = '/data'
/** The longest release log kept on the release. */
const LOG_CHARS = 20_000

/** A file of a source snapshot. */
export interface SnapshotFile {
  path: string
  bytes: Uint8Array
  mode?: number
}

export interface AppsConfig {
  /** `APPS_DOMAIN`: apps live at `<scheme>://<name>.<domain>/`. Without it they have no address. */
  domain?: string
  scheme: 'http' | 'https'
  /** `APPS_MAX_RUNNING`: the most apps running at once (the least recently used sleeps to make room). */
  maxRunning: number
  /** Defaults for a new app. */
  memoryMb: number
  cpus: number
  idleMinutes: number
  /** `APPS_PUBLIC`: whether an admin may make an app open to anyone. */
  publicApps: boolean
  /** This instance, for the wake claim. */
  instanceId: string
  /** How long a new container has to answer on its port. */
  healthTimeoutMs: number
  /** How often a starting container (or another instance's wake) is looked at. */
  pollMs: number
  /** A wake or deploy claim older than this is taken over (its instance died). */
  claimStaleMs: number
  /** Snapshot limits. */
  maxFiles: number
  maxBytes: number
  /** The image an app runs without an image, profile or Dockerfile. */
  defaultImage: string
}

export const DEFAULT_APPS_CONFIG: AppsConfig = {
  scheme: 'https',
  maxRunning: 10,
  memoryMb: 512,
  cpus: 1,
  idleMinutes: 30,
  publicApps: false,
  instanceId: 'local',
  healthTimeoutMs: 120_000,
  pollMs: 500,
  claimStaleMs: 10 * 60_000,
  maxFiles: 5000,
  maxBytes: 200 * 1024 * 1024,
  defaultImage: 'node:22',
}

export interface AppsDeps {
  records: Records
  /** Where release snapshots are kept (the files volume), under `APPS_OWNER`. */
  storage: FileStorage
  /** The employees' filesystems, where `{ files }` sources come from. */
  files?: FilesService
  /** Null: apps can't run here (their records and releases still work). */
  runtime: ContainerRuntime | null
  clock?: Clock
  bus?: EventBus
  logger?: Logger
  config?: Partial<AppsConfig>
  /** Reads a `{ repo }` source: the files at the resolved commit. Without it, only `{ files }` sources work. */
  readGit?(o: {
    employeeId: string
    repo: string
    ref?: string
    path?: string
  }): Promise<{ commit: string; files: SnapshotFile[] }>
  /**
   * The values of an app's secrets, resolved each time a container starts (the owner employee's allowed secrets).
   * Throws for a name that isn't allowed or set. Values are never stored.
   */
  secretValues?(names: string[], app: App): Promise<Record<string, string>>
  /** Whether something answers on a started container's port. Default: an HTTP GET. */
  probe?(target: PreviewTarget, path: string, strict: boolean): Promise<boolean>
  /** Waits (tests make it instant). Default `setTimeout`. */
  sleep?(ms: number): Promise<void>
}

export interface DeployInput {
  name: string
  /** The employee deploying: owns a new app; only it (or an admin) deploys an existing one. */
  employeeId: string
  /** An admin deploying from the API (may deploy any app). */
  admin?: boolean
  description?: string
  source?: AppSource
  image?: string
  profile?: string
  dockerfile?: string
  start?: string
  port?: number
  healthPath?: string
  env?: Record<string, string>
  secrets?: string[]
  idleMinutes?: number
  limits?: Partial<AppLimits>
  /** Decided by the caller (the employee's network setting). */
  network?: AppNetwork
  /** A new app's first audience: where it was asked. */
  sharing?: Partial<AppSharing>
  requesterId?: string
  sessionId?: string
  runId?: string
  /** The tool call deploying: the same call retried returns the release it made. */
  callKey?: string
  by: Ref
  actor?: Actor
}

export interface DeployResult {
  app: App
  release: AppRelease
  /** Whether the release serves now. False: it failed, and what ran before still runs. */
  ok: boolean
  /** False when a retried call found the release it had made. */
  created: boolean
}

export interface AppSettings {
  description?: string
  env?: Record<string, string>
  secrets?: string[]
  idleMinutes?: number
  alwaysOn?: boolean
  limits?: Partial<AppLimits>
}

export interface SharingChange {
  add?: Partial<AppSharing>
  remove?: Partial<AppSharing>
}

/** Who acts: an employee (with `admin` never set), or a person (an admin, or the person the app was made for). */
export interface AppActor {
  ref: Ref
  admin?: boolean
}

export interface Apps {
  readonly config: AppsConfig
  deploy(input: DeployInput): Promise<DeployResult>
  get(id: string): Promise<App | null>
  require(id: string): Promise<App>
  /** An app by name (or id). */
  byName(name: string): Promise<App | null>
  list(q?: { ownerEmployeeId?: string; text?: string }): Promise<App[]>
  /** Newest first. */
  releases(appId: string): Promise<AppRelease[]>
  release(appId: string, version: number): Promise<AppRelease>
  /** Goes back to an earlier release that worked: a new container from its snapshot, then the switch. */
  rollback(appId: string, version: number, by: AppActor): Promise<DeployResult>
  /** A new container of the current release (a sleeping app just wakes). */
  restart(appId: string, by: AppActor): Promise<App>
  /** Stops it now: it wakes on the next request. */
  sleep(appId: string, reason?: string): Promise<App>
  /** Makes sure it runs (one start across instances), waiting at most `timeoutMs`. */
  wake(appId: string, opts?: { timeoutMs?: number }): Promise<App>
  /** Where the harness reaches it now, or null when it isn't running. */
  target(app: App): Promise<PreviewTarget | null>
  /** A request reached it: it isn't idle. Cheap (flushed to the record at most once a minute). */
  touch(appId: string): void
  /** When it was last asked for, as far as this instance knows. */
  lastRequest(app: App): string | undefined
  settings(appId: string, s: AppSettings, by: AppActor): Promise<App>
  share(appId: string, change: SharingChange, by: AppActor): Promise<App>
  setSharing(appId: string, next: AppSharing, by: AppActor): Promise<App>
  requestPublic(appId: string, by: AppActor): Promise<App>
  approvePublic(appId: string, adminContactId: string): Promise<App>
  revokePublic(appId: string, by: AppActor): Promise<App>
  /** The current container's output (masked), or a release's log. */
  logs(appId: string, o?: { version?: number; lines?: number }): Promise<{ text: string; live: boolean; version?: number }>
  delete(appId: string, by: AppActor): Promise<void>
  /**
   * One round of upkeep (where the workers run, every minute): containers that died (a host reboot) are marked
   * sleeping, idle apps sleep, always-on apps start, stuck claims and orphaned containers are cleaned up.
   */
  keep(): Promise<{ slept: string[]; started: string[]; reconciled: string[] }>
  canView(a: App, v: AppViewer, facts: AppViewFacts): Promise<boolean>
  canManage(a: App, v: Pick<AppViewer, 'contactId' | 'admin'>): boolean
  isPublic(a: App): boolean
  /** `https://<name>.<APPS_DOMAIN>/`, or null without a domain. */
  url(a: App | string): string | null
}

const uniq = (xs: string[]) => [...new Set(xs)]
const strs = (x: unknown) => (Array.isArray(x) ? uniq(x.filter((i): i is string => typeof i === 'string' && !!i)) : [])
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
/** Variables the harness sets: an app can't replace them. */
const RESERVED_ENV = new Set(['PORT', 'DATA_DIR', 'APP_URL', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'])
const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/
const releaseKey = (appId: string, n: number) => `${appId}:${n}`
const volumeOf = (appId: string) => `app-${appId.toLowerCase().replace(/[^a-z0-9_.-]/g, '')}`.slice(0, 63)
/** JSON-safe copy without undefined fields (records are replaced whole). */
const clean = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T

function sharingOf(s: Partial<AppSharing> | undefined): AppSharing {
  const slack = strs(s?.slackChannels)
  return {
    contacts: strs(s?.contacts),
    channels: strs(s?.channels),
    company: s?.company === true,
    ...(slack.length ? { slackChannels: slack } : {}),
  }
}

/** Problems with a source. */
function invalidSource(s: unknown): string | null {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return 'source is { repo, ref?, path? } or { files }'
  const o = s as Record<string, unknown>
  if ('files' in o) {
    if (typeof o.files !== 'string' || !o.files.trim()) return 'source.files is a directory of your files, e.g. /apps/todo'
    return null
  }
  if (typeof o.repo !== 'string' || !o.repo.trim()) return 'source.repo is a project id or a repository URL'
  if (o.ref !== undefined && (typeof o.ref !== 'string' || !o.ref.trim() || o.ref.startsWith('-')))
    return 'source.ref is a branch, tag or commit'
  if (o.path !== undefined && (typeof o.path !== 'string' || o.path.includes('..')))
    return 'source.path is a directory of the repository'
  return null
}

function checkEnv(env: unknown): Record<string, string> {
  if (env === undefined) return {}
  if (!env || typeof env !== 'object' || Array.isArray(env)) throw new ValidationError('env is an object of NAME: value')
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env as Record<string, unknown>)) {
    if (!ENV_KEY_RE.test(k)) throw new ValidationError(`bad variable name: ${k}`)
    if (RESERVED_ENV.has(k)) throw new ValidationError(`${k} is set by the harness`)
    if (v === null || typeof v === 'object') throw new ValidationError(`${k} must be a string`)
    out[k] = String(v)
  }
  if (Object.keys(out).length > 100) throw new ValidationError('at most 100 variables')
  return out
}

function checkSecrets(names: unknown): string[] {
  if (names === undefined) return []
  if (!Array.isArray(names) || names.some((n) => typeof n !== 'string' || !SECRET_NAME_RE.test(n)))
    throw new ValidationError('secrets is a list of secret names (e.g. ["STRIPE_KEY"])')
  if (names.some((n) => RESERVED_ENV.has(n as string))) throw new ValidationError('a secret name is set by the harness')
  return uniq(names as string[])
}

function checkPort(port: unknown): number {
  if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535 || [6080, 6081].includes(port as number))
    throw new ValidationError('port is the port the app listens on (1-65535)')
  return port as number
}

function checkIdle(m: unknown): number {
  if (!Number.isInteger(m) || (m as number) < 1 || (m as number) > 7 * 24 * 60)
    throw new ValidationError('idleMinutes is 1 to 10080')
  return m as number
}

function checkLimits(l: Partial<AppLimits> | undefined, base: AppLimits): AppLimits {
  const out = { ...base, ...(l ?? {}) }
  if (!Number.isInteger(out.memoryMb) || out.memoryMb < 64 || out.memoryMb > 16_384)
    throw new ValidationError('limits.memoryMb is 64 to 16384')
  if (!(typeof out.cpus === 'number' && out.cpus > 0 && out.cpus <= 16))
    throw new ValidationError('limits.cpus is more than 0, at most 16')
  return { memoryMb: out.memoryMb, cpus: out.cpus }
}

function checkHealthPath(p: unknown): string | undefined {
  if (p === undefined || p === '') return undefined
  if (typeof p !== 'string' || !p.startsWith('/') || p.startsWith('//') || p.length > 512 || /[\s\\]/.test(p))
    throw new ValidationError('healthPath is a path such as /health')
  return p
}

/** Replaces each secret value in a text with `[secret]`. */
export function maskSecrets(text: string, values: Record<string, string>): string {
  let out = text
  for (const v of Object.values(values).sort((a, b) => b.length - a.length))
    if (v.length >= 4) out = out.split(v).join('[secret]')
  return out
}

/** sha256 of a snapshot: its sorted paths with their contents' hashes. */
export function snapshotHash(files: SnapshotFile[]): string {
  const h = createHash('sha256')
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)))
    h.update(`${f.path}\0${createHash('sha256').update(f.bytes).digest('hex')}\n`)
  return h.digest('hex')
}

/** An HTTP GET of `path` on the target: any answer below 500 (or 2xx-3xx with `strict`, a health path) means it serves. */
export function httpProbe(target: PreviewTarget, path: string, strict: boolean): Promise<boolean> {
  return new Promise((resolve) => {
    const req = request(
      {
        host: target.host,
        port: target.port,
        path,
        method: 'GET',
        timeout: 3000,
        headers: { 'user-agent': 'vegan-apps-health' },
      },
      (res) => {
        res.resume()
        const s = res.statusCode ?? 0
        resolve(strict ? s >= 200 && s < 400 : s > 0 && s < 500)
      },
    )
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve(false))
    req.end()
  })
}

const relPath = (p: string) => p.replace(/^\/+/, '')

/**
 * Apps (docs/spec.md "Apps"): small server apps an employee deploys, Heroku-like. Each runs in its own container
 * through the container runtime, with its code from a release snapshot at `/app`, a persistent disk at `/data` that
 * survives sleeps and releases, its secrets as environment variables, and a stable address served by the harness's
 * preview listener. It sleeps after `idleMinutes` without requests and wakes on the next one.
 */
export function createApps(deps: AppsDeps): Apps {
  const { records, storage } = deps
  const rt = deps.runtime
  const clock = deps.clock ?? systemClock
  const log = deps.logger ?? silentLogger
  const config: AppsConfig = { ...DEFAULT_APPS_CONFIG, ...deps.config }
  const sleepFor = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const probe = deps.probe ?? httpProbe
  for (const k of [appSchema, appReleaseSchema]) if (!records.kinds.has(k.kind)) records.kinds.define(k)

  const changed = (a: App, op: string) => deps.bus?.publish(APP_CHANGED, { appId: a.id, name: a.data.name, op })
  /** Wakes in progress on this instance, so concurrent requests share one. */
  const waking = new Map<string, Promise<App>>()
  /** Requests seen here, and when each app's was last written to its record. */
  const seen = new Map<string, number>()
  const flushed = new Map<string, number>()

  const requireApp = async (id: string) => {
    const a = (await records.get<AppData>('app', id)) ?? (await records.getByKey<AppData>('app', id))
    if (!a) throw new NotFoundError('app', id)
    return a
  }

  /** Replaces the app's data with `fn`'s (compare-and-swap, retried on conflicts). `fn` returning null changes nothing. */
  async function put(id: string, fn: (d: AppData) => AppData | null, actor?: Actor): Promise<App> {
    for (let attempt = 0; ; attempt++) {
      const cur = await requireApp(id)
      const next = fn(structuredClone(cur.data))
      if (!next) return cur
      try {
        return await records.update<AppData>('app', cur.id, clean({ ...next, updatedAt: clock.iso() }), {
          replace: true,
          expectedVersion: cur.version,
          ...(actor ? { actor } : {}),
        })
      } catch (e) {
        if (!isMpError(e, 'conflict') || attempt >= 8) throw e
      }
    }
  }

  /** One compare-and-swap of the app as read: null when someone changed it first. */
  async function claim(cur: App, fn: (d: AppData) => AppData): Promise<App | null> {
    try {
      return await records.update<AppData>('app', cur.id, clean({ ...fn(structuredClone(cur.data)), updatedAt: clock.iso() }), {
        replace: true,
        expectedVersion: cur.version,
      })
    } catch (e) {
      if (isMpError(e, 'conflict')) return null
      throw e
    }
  }

  const setRelease = (id: string, patch: Partial<AppReleaseData>) =>
    records.update<AppReleaseData>('app_release', id, clean(patch) as Partial<AppReleaseData>)

  const stale = (at: string | undefined) => !at || clock.now() - Date.parse(at) > config.claimStaleMs

  const needRuntime = () => {
    if (!rt) throw new UnavailableError('apps need a container runtime, and this deployment has none')
    if (!rt.copyIn || !rt.previewTarget)
      throw new UnavailableError('the container runtime cannot run apps (no file copies or previews)')
    return rt
  }

  const isManager = (a: App, by: AppActor) =>
    !!by.admin || (by.ref.kind === 'contact' && !!a.data.requesterId && a.data.requesterId === by.ref.id)
  const isOwnerOrAdmin = (a: App, by: AppActor) =>
    !!by.admin || (by.ref.kind === 'employee' && by.ref.id === a.data.ownerEmployeeId)
  const mayOperate = (a: App, by: AppActor) => isManager(a, by) || isOwnerOrAdmin(a, by)

  // ── Snapshots ────────────────────────────────────────────────────────────

  async function readFilesSource(employeeId: string, dir: string): Promise<SnapshotFile[]> {
    if (!deps.files) throw new UnavailableError('employee files are not available here')
    const fs = deps.files.forEmployee(employeeId)
    const root = dir.startsWith('/') ? dir : `/${dir}`
    const out: SnapshotFile[] = []
    let bytes = 0
    const visit = async (d: string, prefix: string) => {
      for (const e of await fs.list(d)) {
        const rel = prefix ? `${prefix}/${e.name}` : e.name
        if (e.type === 'dir') {
          await visit(e.path, rel)
          continue
        }
        if (out.length >= config.maxFiles) throw new LimitError(`an app has at most ${config.maxFiles} files`)
        const f = await fs.read(e.path)
        const b = f.encoding === 'base64' ? new Uint8Array(Buffer.from(f.content, 'base64')) : new TextEncoder().encode(f.content)
        bytes += b.length
        if (bytes > config.maxBytes)
          throw new LimitError(`an app's files are at most ${Math.round(config.maxBytes / 1048576)} MB`)
        out.push({ path: rel, bytes: b })
      }
    }
    try {
      await visit(root, '')
    } catch (e) {
      if (isMpError(e, 'validation') && /directory/i.test(errorMessage(e)))
        throw new ValidationError(`source.files must be a directory: ${root}`)
      throw e
    }
    if (!out.length) throw new ValidationError(`there are no files in ${root}`)
    return out
  }

  async function snapshot(app: Pick<AppData, 'ownerEmployeeId'>, source: AppSource) {
    if ('files' in source) return { files: await readFilesSource(app.ownerEmployeeId, source.files) }
    if (!deps.readGit) throw new UnavailableError('repository sources are not available here: deploy from your files')
    const r = await deps.readGit({
      employeeId: app.ownerEmployeeId,
      repo: source.repo,
      ...(source.ref ? { ref: source.ref } : {}),
      ...(source.path ? { path: source.path } : {}),
    })
    if (r.files.length > config.maxFiles) throw new LimitError(`an app has at most ${config.maxFiles} files`)
    if (r.files.reduce((n, f) => n + f.bytes.length, 0) > config.maxBytes)
      throw new LimitError(`an app's files are at most ${Math.round(config.maxBytes / 1048576)} MB`)
    if (!r.files.length) throw new ValidationError('the repository has no files there')
    return r
  }

  const snapshotDir = (appId: string, releaseId: string) => `/${appId}/${releaseId}`

  async function storeSnapshot(appId: string, releaseId: string, files: SnapshotFile[]) {
    for (const f of files) await storage.write(APPS_OWNER, `${snapshotDir(appId, releaseId)}/${relPath(f.path)}`, f.bytes)
  }

  async function readSnapshot(appId: string, releaseId: string): Promise<FileEntry[]> {
    const dir = snapshotDir(appId, releaseId)
    const out: FileEntry[] = []
    const dirs = new Set<string>()
    for (const st of await storage.walk(APPS_OWNER, dir)) {
      const rel = relPath(st.path.slice(dir.length))
      const parts = rel.split('/')
      for (let i = 1; i < parts.length; i++) dirs.add(`app/${parts.slice(0, i).join('/')}`)
      out.push({ path: `app/${rel}`, type: 'file', content: await storage.read(APPS_OWNER, st.path), mode: 0o644 })
    }
    return [
      { path: 'app', type: 'dir', mode: 0o755 },
      ...[...dirs].sort().map((p) => ({ path: p, type: 'dir' as const, mode: 0o755 })),
      ...out,
    ]
  }

  // ── Containers ───────────────────────────────────────────────────────────

  const networkSpec = (n: AppNetwork): Pick<EnvSpec, 'egress' | 'direct'> =>
    n.kind === 'proxy' ? { egress: { allow: [...n.allow] } } : n.kind === 'direct' ? { direct: { network: n.network } } : {}

  /**
   * Starts a container for a release and waits until it answers on its port (or the health path). Resolves with its
   * environment and what it printed; on failure the container is gone and the error says why.
   */
  async function startContainer(
    app: App,
    rel: AppRelease,
  ): Promise<{ ok: true; envId: string; log: string } | { ok: false; error: string; log: string }> {
    const runtime = needRuntime()
    const secretValues = app.data.secrets.length && deps.secretValues ? await deps.secretValues(app.data.secrets, app) : {}
    const url = service.url(app)
    let build: EnvSpec['build'] | undefined
    if (rel.data.dockerfile) {
      const root = storage.localPath ? await storage.localPath(APPS_OWNER) : null
      if (!root) throw new UnavailableError('Dockerfile builds need the files volume on disk here: give an image or a profile')
      build = { context: `${root}${snapshotDir(app.id, rel.id)}`, dockerfile: rel.data.dockerfile }
    }
    const spec: EnvSpec = {
      name: `app-${app.data.name}-${rel.data.version}-${randomBytes(3).toString('hex')}`,
      ...(build ? { build } : { image: rel.data.image ?? config.defaultImage }),
      ...(build ? {} : { workdir: APP_DIR }),
      env: {
        ...app.data.env,
        ...secretValues,
        PORT: String(rel.data.port),
        DATA_DIR: APP_DATA_DIR,
        ...(url ? { APP_URL: url } : {}),
      },
      limits: { memoryMb: app.data.limits.memoryMb, cpus: app.data.limits.cpus, pids: 1024 },
      expose: [rel.data.port],
      persistentVolumes: [{ name: volumeOf(app.id), containerPath: APP_DATA_DIR }],
      ...networkSpec(app.data.network),
      labels: { 'mp.app': app.id, 'mp.release': rel.id, 'mp.employee': app.data.ownerEmployeeId },
    }
    const info = await runtime.createEnv(spec)
    const logs = async () => maskSecrets(await startLogs(runtime, info.id, 200).catch(() => ''), secretValues).slice(-LOG_CHARS)
    const fail = async (error: string) => {
      const text = await logs()
      await runtime
        .destroyEnv(info.id)
        .catch((e) => log.warn('could not remove a failed app container', { err: errorMessage(e) }))
      return { ok: false as const, error: maskSecrets(error, secretValues), log: text }
    }
    try {
      if (!build) await runtime.copyIn!(info.id, '/', await readSnapshot(app.id, rel.id))
      const cmd = build ? rel.data.start : `cd ${APP_DIR} && ${rel.data.start}`
      const r = await launchStart(runtime, info.id, [cmd])
      if (r.exitCode !== 0) return await fail(`the start command could not be launched: ${(r.stderr || r.stdout).slice(-500)}`)
      const strict = !!rel.data.healthPath
      const path = rel.data.healthPath ?? '/'
      const tries = Math.max(1, Math.ceil(config.healthTimeoutMs / config.pollMs))
      for (let i = 0; i < tries; i++) {
        const now = await runtime.getEnv(info.id)
        if (now?.status !== 'running') return await fail('the container stopped while starting')
        const t = await runtime.previewTarget!(info.id, rel.data.port).catch(() => null)
        if (t && (await probe(t, path, strict).catch(() => false))) return { ok: true, envId: info.id, log: await logs() }
        await sleepFor(config.pollMs)
      }
      return await fail(
        `nothing answered ${strict ? `${path} with a success` : `on port ${rel.data.port}`} within ${Math.round(config.healthTimeoutMs / 1000)}s: does it listen on 0.0.0.0:${rel.data.port} (PORT)?`,
      )
    } catch (e) {
      return await fail(errorMessage(e))
    }
  }

  const destroy = async (envId: string | undefined) => {
    if (envId && rt)
      await rt.destroyEnv(envId).catch((e) => log.warn('could not remove an app container', { envId, err: errorMessage(e) }))
  }

  /** Apps with a container now. */
  async function runningApps(): Promise<App[]> {
    const page = await records.query<AppData>('app', { limit: 10_000 })
    return page.items.filter((a) => !!a.data.envId && (a.data.status === 'running' || a.data.status === 'starting'))
  }

  /** Puts least recently used apps to sleep until one more fits under `maxRunning` (never always-on ones). */
  async function makeRoom(exceptId: string) {
    const running = (await runningApps()).filter((a) => a.id !== exceptId)
    let over = running.length - config.maxRunning + 1
    if (over <= 0) return
    const candidates = running
      .filter((a) => !a.data.alwaysOn && a.data.status === 'running')
      .sort((a, b) =>
        (service.lastRequest(a) ?? a.data.startedAt ?? '').localeCompare(service.lastRequest(b) ?? b.data.startedAt ?? ''),
      )
    for (const a of candidates) {
      if (over <= 0) break
      await service.sleep(a.id, `made room: at most ${config.maxRunning} apps run at once`)
      over--
    }
    if (over > 0) throw new LimitError(`at most ${config.maxRunning} apps run at once, and the running ones are always on`)
  }

  /**
   * Makes `rel` the app's serving release: a new container, its health, then the switch (the old container stops).
   * On failure what ran before keeps running and the release is failed with its log.
   */
  async function activate(appId: string, rel: AppRelease, opts: { deployClaim?: string }): Promise<DeployResult> {
    let ok = false
    let started: Awaited<ReturnType<typeof startContainer>> | null = null
    try {
      await makeRoom(appId)
      started = await startContainer(await requireApp(appId), rel)
      ok = started.ok
    } catch (e) {
      started = { ok: false, error: errorMessage(e), log: '' }
    }
    const now = clock.iso()
    if (!started.ok) {
      const failed = await setRelease(rel.id, { status: 'failed', error: started.error, log: started.log, finishedAt: now })
      const app = await put(appId, (d) => {
        if (opts.deployClaim && d.deploying?.releaseId !== opts.deployClaim) return null
        delete d.deploying
        if (!d.currentReleaseId) {
          d.status = 'failed'
          d.statusReason = `release ${rel.data.version} failed: ${started.ok ? '' : started.error}`.slice(0, 500)
        }
        return d
      })
      changed(app, 'release_failed')
      log.info('app release failed', { appId, version: rel.data.version })
      return { app, release: failed, ok: false, created: true }
    }
    const envId = started.envId
    let old: { envId?: string; releaseId?: string } = {}
    const app = await put(appId, (d) => {
      old = { ...(d.envId ? { envId: d.envId } : {}), ...(d.currentReleaseId ? { releaseId: d.currentReleaseId } : {}) }
      delete d.deploying
      delete d.waking
      delete d.statusReason
      d.status = 'running'
      d.envId = envId
      d.startedAt = now
      d.currentReleaseId = rel.id
      d.currentVersion = rel.data.version
      d.lastRequestAt = d.lastRequestAt ?? now
      return d
    })
    if (old.releaseId && old.releaseId !== rel.id) await setRelease(old.releaseId, { status: 'previous' })
    const release = await setRelease(rel.id, { status: 'current', log: started.log, readyAt: now, finishedAt: now })
    if (old.envId && old.envId !== envId) await destroy(old.envId)
    changed(app, 'release')
    log.info('app release serving', { appId, version: rel.data.version })
    return { app, release, ok, created: true }
  }

  async function findByCallKey(key: string | undefined): Promise<DeployResult | null> {
    if (!key) return null
    const page = await records.query<AppReleaseData>('app_release', { where: { callKey: key }, limit: 1 })
    const rel = page.items[0]
    if (!rel) return null
    const app = await requireApp(rel.data.appId)
    return {
      app,
      release: rel,
      ok: rel.data.status === 'current' || rel.data.status === 'ready' || rel.data.status === 'previous',
      created: false,
    }
  }

  /** Claims the app's deploy slot (one release at a time), or says who has it. */
  async function claimDeploy(appId: string, releaseId: string): Promise<void> {
    await put(appId, (d) => {
      if (d.deploying && !stale(d.deploying.at))
        throw new ConflictError(`release ${d.version} of ${d.name} is still being deployed: wait for it, then try again`)
      d.deploying = { releaseId, by: config.instanceId, at: clock.iso() }
      return d
    })
  }

  const service: Apps = {
    config,

    async deploy(input) {
      const again = await findByCallKey(input.callKey)
      if (again) return again
      const nameProblem = invalidAppName(input.name)
      const existing = await records.getByKey<AppData>('app', String(input.name))
      if (!existing && nameProblem) throw new ValidationError(nameProblem)
      if (existing && !(input.admin || existing.data.ownerEmployeeId === input.employeeId))
        throw new DeniedError(`${input.name} is another employee's app: pick another name`)
      if (input.source !== undefined) {
        const bad = invalidSource(input.source)
        if (bad) throw new ValidationError(bad)
      }
      const env = input.env !== undefined ? checkEnv(input.env) : undefined
      const secrets = input.secrets !== undefined ? checkSecrets(input.secrets) : undefined
      const port = input.port !== undefined ? checkPort(input.port) : undefined
      const healthPath = input.healthPath !== undefined ? checkHealthPath(input.healthPath) : undefined
      const idleMinutes = input.idleMinutes !== undefined ? checkIdle(input.idleMinutes) : undefined
      if (input.start !== undefined) {
        const bad = invalidStart([input.start])
        if (bad.length) throw new ValidationError(bad[0]!.replace('each start command', 'start'))
      }
      if (
        input.dockerfile !== undefined &&
        (typeof input.dockerfile !== 'string' || input.dockerfile.includes('..') || input.dockerfile.startsWith('/'))
      )
        throw new ValidationError('dockerfile is a path in the source, e.g. Dockerfile')
      const now = clock.iso()
      let app: App
      if (!existing) {
        if (!input.source) throw new ValidationError('a new app needs a source: { files: "/apps/<name>" } or { repo, ref }')
        if (!input.start) throw new ValidationError('a new app needs start: the command that serves it, e.g. "node server.js"')
        const data: AppData = {
          name: input.name,
          ...(input.description ? { description: input.description.slice(0, 500) } : {}),
          ownerEmployeeId: input.employeeId,
          ...(input.requesterId ? { requesterId: input.requesterId } : {}),
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          source: input.source,
          ...(input.image ? { image: input.image } : {}),
          ...(input.profile ? { profile: input.profile } : {}),
          ...(input.dockerfile ? { dockerfile: input.dockerfile } : {}),
          start: input.start,
          port: port ?? 3000,
          ...(healthPath ? { healthPath } : {}),
          env: env ?? {},
          secrets: secrets ?? [],
          limits: checkLimits(input.limits, { memoryMb: config.memoryMb, cpus: config.cpus }),
          idleMinutes: idleMinutes ?? config.idleMinutes,
          alwaysOn: false,
          network: input.network ?? { kind: 'none' },
          sharing: sharingOf(input.sharing),
          status: 'deploying',
          version: 0,
          createdAt: now,
          updatedAt: now,
        }
        try {
          app = await records.create<AppData>('app', clean(data), {
            key: input.name,
            ...(input.actor ? { actor: input.actor } : {}),
          })
        } catch (e) {
          if (!isMpError(e, 'conflict')) throw e
          return service.deploy(input) // made at the same moment: deploy to it (or be refused) as an existing app
        }
        changed(app, 'created')
      } else {
        app = existing
      }
      // The release's settings: what was given, else what the app has.
      const releaseId = newId('apr', clock.now())
      await claimDeploy(app.id, releaseId)
      let rel: AppRelease
      try {
        app = await put(
          app.id,
          (d) => {
            if (existing) {
              if (input.source) d.source = input.source
              if (input.image !== undefined) {
                d.image = input.image
                delete d.dockerfile
              }
              if (input.profile !== undefined) d.profile = input.profile
              if (input.dockerfile !== undefined) {
                d.dockerfile = input.dockerfile
                delete d.image
              }
              if (input.start) d.start = input.start
              if (port !== undefined) d.port = port
              if (input.healthPath !== undefined) {
                if (healthPath) d.healthPath = healthPath
                else delete d.healthPath
              }
              if (env) d.env = env
              if (secrets) d.secrets = secrets
              if (idleMinutes !== undefined) d.idleMinutes = idleMinutes
              if (input.limits) d.limits = checkLimits(input.limits, d.limits)
              if (input.network) d.network = input.network
              if (input.description) d.description = input.description.slice(0, 500)
            }
            d.version += 1
            return d
          },
          input.actor,
        )
        // Secrets that can't be had fail here, before anything is built.
        if (app.data.secrets.length && deps.secretValues) await deps.secretValues(app.data.secrets, app)
        rel = await records.create<AppReleaseData>(
          'app_release',
          clean({
            appId: app.id,
            version: app.data.version,
            status: 'building',
            source: app.data.source,
            ...(app.data.image ? { image: app.data.image } : {}),
            ...(app.data.dockerfile ? { dockerfile: app.data.dockerfile } : {}),
            start: app.data.start,
            port: app.data.port,
            ...(app.data.healthPath ? { healthPath: app.data.healthPath } : {}),
            createdBy: input.by,
            ...(input.sessionId ? { sessionId: input.sessionId } : {}),
            ...(input.runId ? { runId: input.runId } : {}),
            ...(input.callKey ? { callKey: input.callKey } : {}),
            createdAt: now,
          } satisfies AppReleaseData),
          { id: releaseId, key: releaseKey(app.id, app.data.version), ...(input.actor ? { actor: input.actor } : {}) },
        )
      } catch (e) {
        await put(app.id, (d) => {
          if (d.deploying?.releaseId !== releaseId) return null
          delete d.deploying
          if (!d.currentReleaseId) {
            d.status = 'failed'
            d.statusReason = errorMessage(e).slice(0, 500)
          }
          return d
        }).catch(() => undefined)
        throw e
      }
      try {
        const snap = await snapshot(app.data, app.data.source)
        await storeSnapshot(app.id, rel.id, snap.files)
        rel = await setRelease(rel.id, {
          ...('commit' in snap && snap.commit ? { commit: snap.commit } : {}),
          snapshot: snapshotHash(snap.files),
          files: snap.files.length,
          size: snap.files.reduce((n, f) => n + f.bytes.length, 0),
        })
      } catch (e) {
        const failed = await setRelease(rel.id, { status: 'failed', error: errorMessage(e), finishedAt: clock.iso() })
        const after = await put(app.id, (d) => {
          if (d.deploying?.releaseId !== releaseId) return null
          delete d.deploying
          if (!d.currentReleaseId) {
            d.status = 'failed'
            d.statusReason = `release ${failed.data.version} failed: ${errorMessage(e)}`.slice(0, 500)
          }
          return d
        })
        changed(after, 'release_failed')
        return { app: after, release: failed, ok: false, created: true }
      }
      return activate(app.id, rel, { deployClaim: releaseId })
    },

    get: async (id) => (await records.get<AppData>('app', id)) ?? null,
    require: requireApp,
    byName: async (name) => (await records.getByKey<AppData>('app', name)) ?? (await records.get<AppData>('app', name)),

    async list(q = {}) {
      const page = await records.query<AppData>('app', {
        ...(q.ownerEmployeeId ? { where: { ownerEmployeeId: q.ownerEmployeeId } } : {}),
        ...(q.text ? { text: q.text } : {}),
        orderBy: { field: 'updatedAt', dir: 'desc' },
        limit: 1000,
      })
      return page.items
    },

    async releases(appId) {
      const page = await records.query<AppReleaseData>('app_release', {
        where: { appId },
        orderBy: { field: 'version', dir: 'desc' },
        limit: 1000,
      })
      return page.items
    },

    async release(appId, version) {
      const r = await records.getByKey<AppReleaseData>('app_release', releaseKey(appId, version))
      if (!r) throw new NotFoundError('release', `${appId} v${version}`)
      return r
    },

    async rollback(appId, version, by) {
      const app = await requireApp(appId)
      if (!mayOperate(app, by)) throw new DeniedError('only admins, the person it was made for and its employee roll an app back')
      const rel = await service.release(app.id, version)
      if (rel.id === app.data.currentReleaseId) throw new ValidationError(`release ${version} is already the one serving`)
      if (rel.data.status !== 'previous' && rel.data.status !== 'ready')
        throw new ValidationError(`release ${version} never worked (${rel.data.status}): roll back to one that did`)
      await claimDeploy(app.id, rel.id)
      return activate(app.id, rel, { deployClaim: rel.id })
    },

    async restart(appId, by) {
      const app = await requireApp(appId)
      if (!mayOperate(app, by)) throw new DeniedError('only admins, the person it was made for and its employee restart an app')
      if (!app.data.currentReleaseId) throw new ValidationError(`${app.data.name} has no release that works: deploy one`)
      if (app.data.status !== 'running') return service.wake(app.id)
      const rel = await records.require<AppReleaseData>('app_release', app.data.currentReleaseId)
      await claimDeploy(app.id, rel.id)
      const r = await activate(app.id, rel, { deployClaim: rel.id })
      if (!r.ok) throw new UnavailableError(`${app.data.name} did not start again: ${r.release.data.error ?? 'unknown'}`)
      return r.app
    },

    async sleep(appId, reason = 'idle') {
      let envId: string | undefined
      const app = await put(appId, (d) => {
        if (!d.envId && d.status === 'sleeping') return null
        envId = d.envId
        delete d.envId
        delete d.waking
        if (d.currentReleaseId) d.status = 'sleeping'
        d.statusReason = reason
        return d
      })
      await destroy(envId)
      if (envId) {
        changed(app, 'sleep')
        log.info('app sleeping', { appId: app.id, reason })
      }
      return app
    },

    wake(appId, opts = {}) {
      const inflight = waking.get(appId)
      if (inflight) return inflight
      const p = wakeOnce(appId, opts.timeoutMs).finally(() => waking.delete(appId))
      waking.set(appId, p)
      return p
    },

    async target(app) {
      if (!rt?.previewTarget || !app.data.envId || app.data.status !== 'running') return null
      try {
        return await rt.previewTarget(app.data.envId, app.data.port)
      } catch (e) {
        if (isMpError(e, 'not_found')) return null
        throw e
      }
    },

    touch(appId) {
      const now = clock.now()
      seen.set(appId, now)
      if (now - (flushed.get(appId) ?? 0) < 60_000) return
      flushed.set(appId, now)
      put(appId, (d) => ({ ...d, lastRequestAt: new Date(now).toISOString() })).catch((e) =>
        log.debug('could not record an app request', { appId, err: errorMessage(e) }),
      )
    },

    lastRequest(app) {
      const mine = seen.get(app.id)
      const rec = app.data.lastRequestAt
      if (mine === undefined) return rec
      const iso = new Date(mine).toISOString()
      return !rec || iso > rec ? iso : rec
    },

    async settings(appId, s, by) {
      const app = await requireApp(appId)
      if (!mayOperate(app, by)) throw new DeniedError('only admins, the person it was made for and its employee change an app')
      if (s.alwaysOn !== undefined && !by.admin) throw new DeniedError('only admins keep an app always on')
      const env = s.env !== undefined ? checkEnv(s.env) : undefined
      const secrets = s.secrets !== undefined ? checkSecrets(s.secrets) : undefined
      const idle = s.idleMinutes !== undefined ? checkIdle(s.idleMinutes) : undefined
      const limits = s.limits !== undefined ? checkLimits(s.limits, app.data.limits) : undefined
      if (secrets?.length && deps.secretValues) await deps.secretValues(secrets, app)
      const next = await put(appId, (d) => {
        if (env) d.env = env
        if (secrets) d.secrets = secrets
        if (idle !== undefined) d.idleMinutes = idle
        if (limits) d.limits = limits
        if (s.alwaysOn !== undefined) d.alwaysOn = s.alwaysOn === true
        if (s.description !== undefined) d.description = String(s.description).slice(0, 500)
        return d
      })
      changed(next, 'settings')
      // What a container starts with: a running app starts again with it.
      const restartNeeded = !!(env || secrets || limits) && next.data.status === 'running'
      if (restartNeeded) return service.restart(next.id, by)
      return next
    },

    async share(appId, change, by) {
      const app = await requireApp(appId)
      if (!mayOperate(app, by)) throw new DeniedError('only admins, the person it was made for and its employee share an app')
      const next = await put(appId, (d) => {
        const add = sharingOf(change.add)
        const rm = sharingOf(change.remove)
        const s = d.sharing
        s.contacts = uniq([...s.contacts, ...add.contacts]).filter((x) => !rm.contacts.includes(x))
        s.channels = uniq([...s.channels, ...add.channels]).filter((x) => !rm.channels.includes(x))
        const slack = uniq([...(s.slackChannels ?? []), ...(add.slackChannels ?? [])]).filter(
          (x) => !(rm.slackChannels ?? []).includes(x),
        )
        if (slack.length) s.slackChannels = slack
        else delete s.slackChannels
        if (add.company) s.company = true
        if (change.remove?.company) s.company = false
        return d
      })
      changed(next, 'sharing')
      return next
    },

    async setSharing(appId, next, by) {
      const app = await requireApp(appId)
      if (!mayOperate(app, by)) throw new DeniedError('only admins, the person it was made for and its employee share an app')
      const out = await put(appId, (d) => ({ ...d, sharing: sharingOf(next) }))
      changed(out, 'sharing')
      return out
    },

    async requestPublic(appId, by) {
      if (!config.publicApps)
        throw new DeniedError('public apps are off in this deployment (APPS_PUBLIC): share with people, a channel or the company')
      const app = await requireApp(appId)
      if (!mayOperate(app, by)) throw new DeniedError('only admins, the person it was made for and its employee ask for that')
      const out = await put(appId, (d) => {
        d.public = { ...(d.public ?? {}), requestedAt: clock.iso(), requestedBy: by.ref }
        if (by.admin && by.ref.kind === 'contact') {
          d.public.approvedAt = clock.iso()
          d.public.approvedBy = by.ref.id
        }
        return d
      })
      changed(out, 'public')
      return out
    },

    async approvePublic(appId, adminContactId) {
      if (!config.publicApps) throw new DeniedError('public apps are off in this deployment (APPS_PUBLIC)')
      const out = await put(appId, (d) => {
        d.public = { ...(d.public ?? {}), approvedAt: clock.iso(), approvedBy: adminContactId }
        return d
      })
      changed(out, 'public')
      return out
    },

    async revokePublic(appId, by) {
      const app = await requireApp(appId)
      if (!mayOperate(app, by)) throw new DeniedError('only admins, the person it was made for and its employee change that')
      const out = await put(appId, (d) => {
        delete d.public
        return d
      })
      changed(out, 'public')
      return out
    },

    async logs(appId, o = {}) {
      const app = await requireApp(appId)
      const lines = Math.max(1, Math.min(2000, o.lines ?? 200))
      if (o.version === undefined && app.data.envId && app.data.status === 'running' && rt) {
        const values =
          app.data.secrets.length && deps.secretValues ? await deps.secretValues(app.data.secrets, app).catch(() => ({})) : {}
        const text = maskSecrets(await startLogs(rt, app.data.envId, lines).catch(() => ''), values)
        return { text, live: true, ...(app.data.currentVersion ? { version: app.data.currentVersion } : {}) }
      }
      const version = o.version ?? app.data.currentVersion ?? app.data.version
      if (!version) return { text: '', live: false }
      const rel = await service.release(app.id, version)
      const text = [rel.data.log ?? '', rel.data.error ? `── failed: ${rel.data.error}` : ''].filter(Boolean).join('\n')
      return { text, live: false, version }
    },

    async delete(appId, by) {
      const app = await requireApp(appId)
      if (!isOwnerOrAdmin(app, by)) throw new DeniedError('only admins and the employee that deployed it delete an app')
      if (rt) {
        for (const e of await rt.listEnvs({ 'mp.app': app.id })) await destroy(e.id)
        if (app.data.envId) await destroy(app.data.envId)
        await rt
          .removeVolume?.(volumeOf(app.id))
          .catch((e) => log.warn('could not remove an app disk', { appId, err: errorMessage(e) }))
      }
      await storage.delete(APPS_OWNER, `/${app.id}`, { recursive: true }).catch(() => undefined)
      for (const r of await service.releases(app.id)) await records.delete('app_release', r.id)
      await records.delete('app', app.id, by.ref.kind === 'contact' ? { actor: { type: 'contact', id: by.ref.id } } : {})
      seen.delete(app.id)
      changed(app, 'deleted')
      log.info('app deleted', { appId: app.id, name: app.data.name })
    },

    async keep() {
      const out = { slept: [] as string[], started: [] as string[], reconciled: [] as string[] }
      const page = await records.query<AppData>('app', { limit: 10_000 })
      const now = clock.now()
      for (const a of page.items) {
        try {
          // A container that died (a host reboot, a Docker restart) isn't started again: the app sleeps until asked for.
          if (a.data.envId && rt) {
            const env = await rt.getEnv(a.data.envId).catch(() => null)
            if (env?.status !== 'running') {
              await service.sleep(a.id, 'its container stopped (a restart of the host?): it starts on the next request')
              out.reconciled.push(a.id)
            }
          }
          if (a.data.waking && stale(a.data.waking.at)) {
            await put(a.id, (d) => {
              if (!d.waking || !stale(d.waking.at)) return null
              delete d.waking
              if (d.status === 'starting') d.status = d.envId ? 'running' : 'sleeping'
              return d
            })
            out.reconciled.push(a.id)
          }
          if (a.data.deploying && stale(a.data.deploying.at)) {
            const rid = a.data.deploying.releaseId
            await put(a.id, (d) => {
              if (d.deploying?.releaseId !== rid) return null
              delete d.deploying
              if (!d.currentReleaseId) d.status = 'failed'
              return d
            })
            const r = await records.get<AppReleaseData>('app_release', rid)
            if (r?.data.status === 'building')
              await setRelease(rid, { status: 'failed', error: 'the deploy was interrupted', finishedAt: clock.iso() })
            out.reconciled.push(a.id)
          }
          const fresh = await requireApp(a.id)
          if (fresh.data.alwaysOn) {
            if (fresh.data.currentReleaseId && fresh.data.status !== 'running' && !fresh.data.deploying) {
              await service.wake(fresh.id)
              out.started.push(fresh.id)
            }
            continue
          }
          if (fresh.data.status === 'running' && fresh.data.envId) {
            const last = Date.parse(service.lastRequest(fresh) ?? fresh.data.startedAt ?? fresh.data.updatedAt)
            if (now - last >= fresh.data.idleMinutes * 60_000) {
              await service.sleep(fresh.id, `idle for ${fresh.data.idleMinutes} minutes`)
              out.slept.push(fresh.id)
            }
          }
        } catch (e) {
          log.warn('app upkeep failed', { appId: a.id, err: errorMessage(e) })
        }
      }
      // Containers no app runs any more (a deploy that died between starting one and switching to it).
      if (rt) {
        const byId = new Map(page.items.map((a) => [a.id, a]))
        for (const e of await rt.listEnvs().catch(() => [])) {
          const appId = e.labels['mp.app']
          if (!appId) continue
          const a = byId.get(appId)
          const rid = e.labels['mp.release']
          const deployingIt = a?.data.deploying && !stale(a.data.deploying.at)
          if (a && (a.data.envId === e.id || deployingIt || (a.data.waking && !stale(a.data.waking.at)))) continue
          if (Date.parse(e.createdAt) > now - 5 * 60_000) continue
          await destroy(e.id)
          out.reconciled.push(`${appId}:${rid ?? e.id}`)
        }
      }
      return out
    },

    canView: (a, v, facts) => canViewApp(a, v, facts),
    canManage: canManageApp,
    isPublic: (a) => isPublicApp(a, config.publicApps),
    url(a) {
      if (!config.domain) return null
      const name = typeof a === 'string' ? a : a.data.name
      return `${config.scheme}://${name}.${config.domain}/`
    },
  }

  /**
   * One wake: the app's container when it runs, else a new one of its current release. Across instances one claims the
   * start (compare-and-swap on `waking`); the others wait for it on the record.
   */
  async function wakeOnce(appId: string, timeoutMs = config.healthTimeoutMs + 30_000): Promise<App> {
    const runtime = needRuntime()
    const deadline = Math.ceil(timeoutMs / config.pollMs)
    for (let i = 0; ; i++) {
      const app = await requireApp(appId)
      if (!app.data.currentReleaseId)
        throw new UnavailableError(
          `${app.data.name} has no release that works yet${app.data.deploying ? ': it is being deployed' : ''}`,
        )
      // It just failed to start: say so at once instead of trying again for every request.
      if (app.data.status === 'failed' && clock.now() - Date.parse(app.data.updatedAt) < 30_000)
        throw new UnavailableError(`${app.data.name} ${app.data.statusReason ?? 'failed'}`)
      if (app.data.envId && app.data.status === 'running') {
        const env = await runtime.getEnv(app.data.envId).catch(() => null)
        if (env?.status === 'running') return app
        await service.sleep(app.id, 'its container stopped')
        continue
      }
      // Another instance (or a deploy) is starting it: wait for that.
      if ((app.data.waking && !stale(app.data.waking.at)) || (app.data.deploying && !stale(app.data.deploying.at))) {
        if (i >= deadline) throw new UnavailableError(`${app.data.name} is still starting`)
        await sleepFor(config.pollMs)
        continue
      }
      const claimed = await claim(app, (d) => {
        d.waking = { by: config.instanceId, at: clock.iso() }
        d.status = 'starting'
        delete d.statusReason
        return d
      })
      if (!claimed) continue
      changed(claimed, 'starting')
      const rel = await records.require<AppReleaseData>('app_release', claimed.data.currentReleaseId!)
      let started: Awaited<ReturnType<typeof startContainer>>
      try {
        await makeRoom(appId)
        started = await startContainer(claimed, rel)
      } catch (e) {
        started = { ok: false, error: errorMessage(e), log: '' }
      }
      if (!started.ok) {
        const failedWith = started.error
        const out = await put(appId, (d) => {
          delete d.waking
          d.status = 'failed'
          d.statusReason = `it did not start: ${failedWith}`.slice(0, 500)
          return d
        })
        changed(out, 'wake_failed')
        throw new UnavailableError(`${app.data.name} did not start: ${failedWith}`)
      }
      const envId = started.envId
      const out = await put(appId, (d) => {
        delete d.waking
        delete d.statusReason
        d.status = 'running'
        d.envId = envId
        d.startedAt = clock.iso()
        return d
      })
      changed(out, 'wake')
      log.info('app woke', { appId, version: rel.data.version })
      return out
    }
  }

  return service
}
