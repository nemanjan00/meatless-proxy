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
  type QueuedDeploy,
  type ReleaseTrigger,
  APP_LINK_ROLES,
  appReleaseSchema,
  appSchema,
} from './schema.ts'

/** Published on the bus whenever an app changes (status, release, sharing, settings): `{ appId, name, op }`. */
export const APP_CHANGED = 'app.changed'
/**
 * Published on the bus when a deploy on push ends (`AutoDeployed`): the release it made and whether it serves, or a
 * queued commit that was dropped (`skipped`). The server tells the owner of a failure and makes an event of it.
 */
export const APP_AUTO_DEPLOYED = 'app.auto_deployed'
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
  /** The image of the short-lived helpers that read an app's disk (`sql`, `backup`): it needs python3. */
  helperImage: string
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
  helperImage: 'python:3.12-alpine',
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
  }): Promise<{ commit: string; subject?: string; author?: string; files: SnapshotFile[] }>
  /**
   * The values of an app's secrets, resolved each time a container starts (its `runAs` employee's allowed secrets).
   * Throws for a name that isn't allowed or set. Values are never stored.
   */
  secretValues?(names: string[], app: App): Promise<Record<string, string>>
  /** Whether something answers on a started container's port. Default: an HTTP GET. */
  probe?(target: PreviewTarget, path: string, strict: boolean): Promise<boolean>
  /** Waits (tests make it instant). Default `setTimeout`. */
  sleep?(ms: number): Promise<void>
  /**
   * Whether `older` is `newer` or one of its ancestors in the app's repository (deploy on push never goes back to an
   * older commit). null when it can't tell (a commit it doesn't have): the commit is deployed then.
   */
  isAncestor?(app: App, older: string, newer: string): Promise<boolean | null>
  /**
   * Where the values of an app's secret config vars are (the secret store, scoped to the app; a pending one apart).
   * Without it, secret config vars can't be set.
   */
  configSecrets?: ConfigSecretStore
}

/** The values of apps' secret config vars: write-only from the outside, read only to start a container. */
export interface ConfigSecretStore {
  /** `by`: the person who set it (a contact id), or `system`. */
  set(appId: string, name: string, value: string, o: { pending: boolean; by: string }): Promise<void>
  delete(appId: string, name: string, o: { pending: boolean }): Promise<void>
  values(appId: string, names: string[], o?: { pending?: boolean }): Promise<Record<string, string>>
}

/** `Apps.setConfig`: plain variables set or unset, and secret config vars. */
export interface ConfigChange {
  set?: Record<string, string>
  unset?: string[]
  secret?: Record<string, string>
}

export interface ConfigResult {
  app: App
  /** Secret config vars waiting for the owner (or an admin) to allow them. */
  pending: string[]
  /** Whether the running app started again with the change. */
  restarted: boolean
}

/** Published on the bus when an employee set secret config vars that wait for the owner: `{ appId, name, names, by }`. */
export const APP_CONFIG_PENDING = 'app.config_pending'

/** Caps of an app's config. */
export const CONFIG_LIMITS = { vars: 100, valueBytes: 64 * 1024 }

/** A push to an app's deploy branch (`Apps.autoDeploy`). */
export interface AutoDeployInput {
  appId: string
  /** The branch's new commit (a full sha). */
  commit: string
  trigger: ReleaseTrigger
}

export interface AutoDeployResult {
  /** Whether the commit waits to be deployed now (or already did). False: it was not wanted, `reason` says why. */
  queued: boolean
  reason?: string
  /** The commit it replaced in the queue (a newer push supersedes one that hadn't started). */
  superseded?: string
  /** Ends when this instance's deploys of the queue are done: the last release, or null (another instance has it). */
  done: Promise<DeployResult | null>
}

/** The payload of `APP_AUTO_DEPLOYED`. */
export interface AutoDeployed {
  appId: string
  name: string
  commit: string
  trigger: ReleaseTrigger
  ok: boolean
  /** The release it made (none when it was dropped before building). */
  releaseId?: string
  version?: number
  error?: string
  /** Dropped without a release: why (an older commit than the one serving, the branch changed…). */
  skipped?: string
}

/** A new app, without a release yet (`apps.create`, or the first `deploy`). */
export interface CreateInput {
  name: string
  /** The employee building it: its first maintainer. */
  employeeId: string
  description?: string
  /** The person accountable for it (default: whoever asked). */
  ownerContactId?: string
  projectId?: string
  deployBranch?: string
  source?: AppSource
  /** A new app's first audience: where it was asked. */
  sharing?: Partial<AppSharing>
  sessionId?: string
  actor?: Actor
}

export interface DeployInput {
  name: string
  /** The employee deploying: the first maintainer of a new app; one of its maintainers for an existing one. */
  employeeId: string
  /** A person deploying from the API: an admin or the app's owner (`employeeId` is then the app's `runAs`). */
  person?: { contactId: string; admin?: boolean }
  description?: string
  source?: AppSource
  /** For a repository source: the branch, tag or commit to deploy now (the source keeps the rest). */
  ref?: string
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
  /** A new app's owner (default: none, admins manage it). */
  ownerContactId?: string
  projectId?: string
  deployBranch?: string
  sessionId?: string
  runId?: string
  /** The tool call deploying: the same call retried returns the release it made. */
  callKey?: string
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
  /** Deploy on push from this branch; null or '' turns it off. */
  deployBranch?: string | null
}

export interface SharingChange {
  add?: Partial<AppSharing>
  remove?: Partial<AppSharing>
}

/** Who acts: an employee (a maintainer operates it), or a person (an admin or the owner manages it). */
export interface AppActor {
  ref: Ref
  admin?: boolean
}

/** `apps.sql`: one read-only statement against an SQLite file on the app's disk. */
export interface SqlQuery {
  query: string
  params?: (string | number | boolean | null)[]
  /** A file on the disk, relative to /data. Default `app.db`. */
  file?: string
  maxRows?: number
}

export interface SqlResult {
  columns: string[]
  rows: (string | number | null)[][]
  truncated: boolean
}

/** Caps of `apps.sql`. */
export const SQL_LIMITS = { maxRows: 500, maxBytes: 256 * 1024, timeoutMs: 5000, maxQueryChars: 10_000, maxParams: 100 }

/**
 * The helper that runs one query (python3, in a short-lived container with the app's disk): opened read-only
 * (`mode=ro`, else `query_only`), an authorizer that allows only reading (no writes, ATTACH or PRAGMA), one statement,
 * a time limit, and caps on rows and bytes. Prints `{ columns, rows, truncated }` or `{ error }` as JSON.
 */
export const SQL_SCRIPT = `import sqlite3, json, sys, time, os
db, q, params = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])
max_rows, max_bytes, timeout_ms = int(sys.argv[4]), int(sys.argv[5]), int(sys.argv[6])
if not os.path.isfile(db):
    print(json.dumps({"error": "there is no database at " + db})); sys.exit(0)
try:
    con = sqlite3.connect("file:" + db + "?mode=ro", uri=True, timeout=timeout_ms / 1000)
    con.execute("select count(*) from sqlite_master").fetchone()
except sqlite3.Error:
    con = sqlite3.connect(db, timeout=timeout_ms / 1000)
con.execute("PRAGMA query_only = ON")
ok = {sqlite3.SQLITE_SELECT, sqlite3.SQLITE_READ, sqlite3.SQLITE_FUNCTION, getattr(sqlite3, "SQLITE_RECURSIVE", 33)}
con.set_authorizer(lambda action, a, b, d, s: sqlite3.SQLITE_OK if action in ok else sqlite3.SQLITE_DENY)
deadline = time.monotonic() + timeout_ms / 1000
con.set_progress_handler(lambda: 1 if time.monotonic() > deadline else 0, 1000)
def cell(x):
    if x is None or isinstance(x, (int, float, str)): return x
    if isinstance(x, (bytes, bytearray)): return "<%d bytes>" % len(x)
    return str(x)
try:
    cur = con.execute(q, params)
    cols = [c[0] for c in (cur.description or [])]
    rows, size, cut = [], 0, False
    for r in cur:
        row = [cell(x) for x in r]
        size += len(json.dumps(row))
        if len(rows) >= max_rows or size > max_bytes:
            cut = True
            break
        rows.append(row)
    print(json.dumps({"columns": cols, "rows": rows, "truncated": cut}))
except Exception as e:
    print(json.dumps({"error": str(e)}))
`

/** Where the backup helper puts its copy in the helper container. */
const BACKUP_DIR = '/tmp/mp-backup'

/**
 * The backup helper (python3, with the app's disk at /data): each SQLite database through SQLite's online backup (a
 * consistent copy even while the app writes; its -wal and -shm files are left out), every other regular file as it is.
 * Prints the list of what it copied.
 */
export const BACKUP_SCRIPT = `import sqlite3, os, shutil, json
src, out = "/data", "${BACKUP_DIR}"
shutil.rmtree(out, ignore_errors=True)
os.makedirs(out)
done = []
for root, dirs, files in os.walk(src):
    for f in sorted(files):
        p = os.path.join(root, f)
        rel = os.path.relpath(p, src)
        if os.path.islink(p) or not os.path.isfile(p) or rel.endswith(("-wal", "-shm", "-journal")):
            continue
        dst = os.path.join(out, rel)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        with open(p, "rb") as fh:
            head = fh.read(16)
        if head == b"SQLite format 3\\x00":
            s = sqlite3.connect(p, timeout=30)
            d = sqlite3.connect(dst)
            s.backup(d)
            d.close()
            s.close()
            done.append([rel, "sqlite"])
        else:
            shutil.copy2(p, dst)
            done.append([rel, "file"])
print(json.dumps(done))
`

export interface Apps {
  readonly config: AppsConfig
  create(input: CreateInput): Promise<App>
  deploy(input: DeployInput): Promise<DeployResult>
  /**
   * Deploy on push: a new commit of the app's `deployBranch`. Queued on the app (a newer push replaces a commit that
   * hasn't started), deduplicated by commit, never older than the release serving, one deploy at a time across
   * instances. The deploy is the same release path as `deploy`; it runs in the background (`done`).
   */
  autoDeploy(input: AutoDeployInput): Promise<AutoDeployResult>
  get(id: string): Promise<App | null>
  require(id: string): Promise<App>
  /** An app by name (or id). */
  byName(name: string): Promise<App | null>
  list(q?: { ownerContactId?: string; maintainer?: string; projectId?: string; status?: string; text?: string }): Promise<App[]>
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
  /**
   * Config vars (Heroku-style), a few at a time: plain variables set or unset, secret ones set (values in the secret
   * store, never in a record or a view). Its owner and admins set secret ones at once; a maintainer's wait for the
   * owner to allow them (`allowConfig`), unless `o.allowed` names them (the caller vouches: the owner sent the key).
   * A running app starts again with what changed.
   */
  setConfig(
    appId: string,
    change: ConfigChange,
    by: AppActor,
    o?: { allowed?: string[]; allowedBy?: Ref; from?: Record<string, string> },
  ): Promise<ConfigResult>
  /** The owner or an admin allows a pending secret config var: it is injected from the next start (now, if running). */
  allowConfig(appId: string, name: string, by: AppActor): Promise<App>
  share(appId: string, change: SharingChange, by: AppActor): Promise<App>
  setSharing(appId: string, next: AppSharing, by: AppActor): Promise<App>
  requestPublic(appId: string, by: AppActor): Promise<App>
  approvePublic(appId: string, adminContactId: string): Promise<App>
  revokePublic(appId: string, by: AppActor): Promise<App>
  /** The current container's output (masked), or a release's log. */
  logs(appId: string, o?: { version?: number; lines?: number }): Promise<{ text: string; live: boolean; version?: number }>
  delete(appId: string, by: AppActor): Promise<void>
  /** Changes who owns and maintains it (admins and the owner). */
  setPeople(appId: string, p: { ownerContactId?: string | null; maintainers?: string[] }, by: AppActor): Promise<App>
  /** An employee left: off every app's maintainers. Returns the apps it was on (their owners should hear of it). */
  dropMaintainer(employeeId: string): Promise<App[]>
  /** Runs one read-only query against an app's SQLite database on its disk (works while it sleeps). */
  sql(appId: string, q: SqlQuery, by: AppActor): Promise<SqlResult>
  /** A consistent copy of an app's disk: SQLite databases through the online backup, other files as they are. */
  backup(appId: string): Promise<FileEntry[]>
  /** Whether this actor operates the app (deploy, rollback, restart, logs, settings, sql): admins, the owner, maintainers. */
  mayOperate(a: App, by: AppActor): boolean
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
const RESERVED_ENV = new Set(['PORT', 'APP_URL', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'])
/** Where an app keeps its state by default: SQLite on its disk (overridable with env). */
export const DEFAULT_DATABASE_URL = 'sqlite:///data/app.db'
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

/** A queued commit being deployed: its claim on the deploy slot. */
type AutoJob = QueuedDeploy & { releaseId: string }

/** Who made a release deployed on push when nobody in the directory did (a webhook from the git host). */
export const AUTO_DEPLOYER: Ref = { kind: 'system', id: 'deploy-on-push' }

/** A branch name for `deployBranch` (the same characters as a ref the API takes). */
export const DEPLOY_BRANCH_RE = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/

/** What a release snapshots: on push, the app's repository at the queued commit (its branch stays the app's source). */
const releaseSource = (source: AppSource, auto?: AutoJob): AppSource =>
  auto && 'repo' in source ? { ...source, ref: auto.commit } : source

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

  /** The values of an app's allowed secret config vars (a pending one is never injected). */
  async function configValues(a: App): Promise<Record<string, string>> {
    const names = Object.entries(a.data.configSecrets ?? {})
      .filter(([, v]) => v.status === 'set')
      .map(([k]) => k)
    if (!names.length || !deps.configSecrets) return {}
    const values = await deps.configSecrets.values(a.id, names)
    const missing = names.filter((n) => values[n] === undefined)
    if (missing.length) log.warn('app config vars without a value', { appId: a.id, names: missing })
    return values
  }

  const configNameOk = (k: string) => ENV_KEY_RE.test(k) && !RESERVED_ENV.has(k)

  const needRuntime = () => {
    if (!rt) throw new UnavailableError('apps need a container runtime, and this deployment has none')
    if (!rt.copyIn || !rt.previewTarget)
      throw new UnavailableError('the container runtime cannot run apps (no file copies or previews)')
    return rt
  }

  /** Admins and the owner manage an app; its maintainer employees operate it; nobody else does either. */
  const isManager = (a: App, by: AppActor) =>
    !!by.admin || (by.ref.kind === 'contact' && !!a.data.ownerContactId && a.data.ownerContactId === by.ref.id)
  const isMaintainer = (a: App, by: AppActor) => by.ref.kind === 'employee' && a.data.maintainers.includes(by.ref.id)
  const mayOperate = (a: App, by: AppActor) => isManager(a, by) || isMaintainer(a, by)
  const notOperator = (a: App, what: string) =>
    new DeniedError(
      `only its maintainers, its owner and admins ${what} ${a.data.name}${a.data.maintainers.length ? '' : ' (it has no maintainers: its owner adds one)'}`,
    )

  /** The owner, maintainer and project links of an app, made to match its fields (records, not tables). */
  async function syncLinks(a: App) {
    const from = { kind: 'app', id: a.id }
    const want = [
      ...(a.data.ownerContactId ? [{ kind: 'contact', id: a.data.ownerContactId, role: APP_LINK_ROLES.owner }] : []),
      ...a.data.maintainers.map((id) => ({ kind: 'employee', id, role: APP_LINK_ROLES.maintainer })),
      ...(a.data.projectId ? [{ kind: 'project', id: a.data.projectId, role: APP_LINK_ROLES.project }] : []),
    ]
    const roles = Object.values(APP_LINK_ROLES)
    const have = await records.links({ from, role: roles })
    for (const l of have)
      if (!want.some((w) => w.role === l.role && w.id === l.to.id))
        await records.unlink(from, l.to, l.role).catch((e) => log.warn('could not unlink', { appId: a.id, err: errorMessage(e) }))
    for (const w of want)
      if (!have.some((l) => l.role === w.role && l.to.id === w.id))
        await records
          .link(from, { kind: w.kind, id: w.id }, w.role)
          .catch((e) => log.warn('could not link an app', { appId: a.id, to: w.id, err: errorMessage(e) }))
  }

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

  async function snapshot(app: Pick<AppData, 'runAs'>, source: AppSource) {
    if ('files' in source) return { files: await readFilesSource(app.runAs, source.files) }
    if (!deps.readGit) throw new UnavailableError('repository sources are not available here: deploy from your files')
    const r = await deps.readGit({
      employeeId: app.runAs,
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
    // The harness secrets it names, then its own secret config vars (allowed ones only): set as variables, masked in logs.
    const secretValues = {
      ...(app.data.secrets.length && deps.secretValues ? await deps.secretValues(app.data.secrets, app) : {}),
      ...(await configValues(app)),
    }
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
        // SQLite on its disk by default: both overridable by its own variables.
        DATA_DIR: APP_DATA_DIR,
        DATABASE_URL: DEFAULT_DATABASE_URL,
        ...app.data.env,
        ...secretValues,
        PORT: String(rel.data.port),
        ...(url ? { APP_URL: url } : {}),
      },
      limits: { memoryMb: app.data.limits.memoryMb, cpus: app.data.limits.cpus, pids: 1024 },
      expose: [rel.data.port],
      persistentVolumes: [{ name: volumeOf(app.id), containerPath: APP_DATA_DIR }],
      ...networkSpec(app.data.network),
      labels: { 'mp.app': app.id, 'mp.release': rel.id, 'mp.employee': app.data.runAs },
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
  async function activate(appId: string, rel: AppRelease, opts: { deployClaim?: string; auto?: boolean }): Promise<DeployResult> {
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
      if (!opts.auto) kickQueued(app)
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
    if (!opts.auto) kickQueued(app)
    return { app, release, ok, created: true }
  }

  // ── Deploy on push ───────────────────────────────────────────────────────

  /** Drains in progress on this instance, and apps whose queue changed while one ran (it looks again). */
  const draining = new Map<string, Promise<DeployResult | null>>()
  const again = new Set<string>()

  /** A deploy just ended that wasn't the queue's own: the queue goes on (a push came in while it ran). */
  const kickQueued = (a: App) => {
    if (a.data.deployQueued) void drain(a.id)
  }

  const commitOf = async (releaseId: string | undefined) =>
    releaseId ? (await records.get<AppReleaseData>('app_release', releaseId))?.data.commit : undefined

  /** Why a commit of the deploy branch isn't deployed after all, or null. */
  async function unwanted(a: App, commit: string, trigger: ReleaseTrigger): Promise<string | null> {
    if (!a.data.deployBranch) return 'deploy on push is off for this app'
    if (a.data.deployBranch !== trigger.branch) return `it deploys on push from ${a.data.deployBranch}, not ${trigger.branch}`
    if (!('repo' in a.data.source)) return 'it deploys from files, not a repository'
    const current = await commitOf(a.data.currentReleaseId)
    if (current === commit) return 'that commit is already the release serving'
    if (current && deps.isAncestor && (await deps.isAncestor(a, commit, current).catch(() => null)) === true)
      return 'that commit is older than the release serving'
    return null
  }

  const autoDeployed = (p: AutoDeployed) => deps.bus?.publish(APP_AUTO_DEPLOYED, p)

  /** Deploys what the app's queue holds, until it is empty or another deploy has the slot (it drains after). */
  function drain(appId: string): Promise<DeployResult | null> {
    const inflight = draining.get(appId)
    if (inflight) {
      again.add(appId)
      return inflight
    }
    const p = (async () => {
      let last: DeployResult | null = null
      for (let round = 0; round < 50; round++) {
        again.delete(appId)
        const r = await deployQueued(appId)
        if (r === 'retry') continue
        if (r && r !== 'idle') last = r
        if (r === 'idle' && !again.has(appId)) break
      }
      return last
    })()
      .catch((e) => {
        log.warn('deploy on push failed', { appId, err: errorMessage(e) })
        return null
      })
      .finally(() => draining.delete(appId))
    draining.set(appId, p)
    return p
  }

  /** One queued commit: takes it (compare-and-swap with the deploy slot) and deploys it. */
  async function deployQueued(appId: string): Promise<DeployResult | 'idle' | 'retry'> {
    const a = await records.get<AppData>('app', appId)
    const q = a?.data.deployQueued
    if (!a || !q) return 'idle'
    if (a.data.deploying && !stale(a.data.deploying.at)) return 'idle'
    const why = await unwanted(a, q.commit, q.trigger)
    if (why) {
      let dropped = false
      await put(appId, (d) => {
        if (d.deployQueued?.commit !== q.commit) return null
        delete d.deployQueued
        dropped = true
        return d
      })
      if (dropped) {
        log.info('queued deploy dropped', { appId, commit: q.commit, why })
        autoDeployed({ appId, name: a.data.name, commit: q.commit, trigger: q.trigger, ok: false, skipped: why })
      }
      return 'retry'
    }
    const releaseId = newId('apr', clock.now())
    let taken: QueuedDeploy | undefined
    await put(appId, (d) => {
      taken = undefined
      if ((d.deploying && !stale(d.deploying.at)) || !d.deployQueued) return null
      taken = d.deployQueued
      delete d.deployQueued
      d.deploying = { releaseId, by: config.instanceId, at: clock.iso() }
      return d
    })
    if (!taken) return 'retry'
    const job = taken
    log.info('deploying on push', { appId, commit: job.commit, trigger: job.trigger.kind })
    let r: DeployResult
    try {
      r = await deployWith({ name: a.data.name, employeeId: a.data.runAs }, { releaseId, ...job })
    } catch (e) {
      log.warn('deploy on push failed', { appId, commit: job.commit, err: errorMessage(e) })
      autoDeployed({ appId, name: a.data.name, commit: job.commit, trigger: job.trigger, ok: false, error: errorMessage(e) })
      return 'retry'
    }
    autoDeployed({
      appId,
      name: a.data.name,
      commit: job.commit,
      trigger: job.trigger,
      ok: r.ok,
      releaseId: r.release.id,
      version: r.release.data.version,
      ...(r.ok ? {} : { error: r.release.data.error ?? 'the release failed' }),
    })
    return r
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

  /**
   * A short-lived helper container with the app's disk at /data (no network, small limits), for `sql` and `backup`:
   * it works whether the app runs or sleeps (a named volume can be mounted twice). Always removed afterwards.
   */
  async function withHelper<T>(app: App, fn: (runtime: ContainerRuntime, envId: string) => Promise<T>): Promise<T> {
    const runtime = needRuntime()
    const info = await runtime.createEnv({
      name: `apphelper-${app.data.name}-${randomBytes(3).toString('hex')}`,
      image: config.helperImage,
      limits: { memoryMb: 256, cpus: 0.5, pids: 64 },
      persistentVolumes: [{ name: volumeOf(app.id), containerPath: APP_DATA_DIR }],
      labels: { 'mp.app-helper': app.id },
    })
    try {
      return await fn(runtime, info.id)
    } finally {
      await destroy(info.id)
    }
  }

  /**
   * The secrets a deploy will start with, checked as the employee it will run as: the ones given, else the ones the
   * app has. A stored name that isn't allowed (any more) is refused with how to drop it, not silently kept or removed.
   */
  async function checkSecretsFor(existing: App | null, input: DeployInput, given: string[] | undefined) {
    const names = given ?? existing?.data.secrets ?? []
    if (!names.length || !deps.secretValues) return
    const runAs = input.person && existing ? existing.data.runAs : input.employeeId
    const probe = {
      ...(existing ?? { id: `new:${input.name}`, version: 0 }),
      data: { ...(existing?.data ?? { name: input.name }), runAs, secrets: names },
    } as App
    try {
      await deps.secretValues(names, probe)
    } catch (e) {
      if (given !== undefined || !existing) throw e
      const why = `${errorMessage(e)}. ${existing.data.name} has them from an earlier deploy: deploy with the secrets still allowed (secrets: [] for none) to drop them`
      throw isMpError(e, 'denied') ? new DeniedError(why) : new ValidationError(why)
    }
  }

  /** A release (`deploy`), or one taken from the deploy-on-push queue (`auto`: the slot is claimed already). */
  async function deployWith(input: DeployInput, auto?: AutoJob): Promise<DeployResult> {
    const again = await findByCallKey(input.callKey)
    if (again) return again
    if (auto) return deployCommit(input, auto)
    const by: AppActor = input.person
      ? { ref: { kind: 'contact', id: input.person.contactId }, ...(input.person.admin ? { admin: true } : {}) }
      : { ref: { kind: 'employee', id: input.employeeId } }
    const existing = await records.getByKey<AppData>('app', String(input.name))
    if (existing && !mayOperate(existing, by)) throw notOperator(existing, 'deploy')
    if (!existing && input.person) throw new NotFoundError('app', input.name)
    if (input.source !== undefined) {
      const bad = invalidSource(input.source)
      if (bad) throw new ValidationError(bad)
    }
    if (input.deployBranch !== undefined && !DEPLOY_BRANCH_RE.test(input.deployBranch))
      throw new ValidationError('deployBranch is a branch name')
    const env = input.env !== undefined ? checkEnv(input.env) : undefined
    const secrets = input.secrets !== undefined ? checkSecrets(input.secrets) : undefined
    const port = input.port !== undefined ? checkPort(input.port) : undefined
    const healthPath = input.healthPath !== undefined ? checkHealthPath(input.healthPath) : undefined
    const idleMinutes = input.idleMinutes !== undefined ? checkIdle(input.idleMinutes) : undefined
    const limits =
      input.limits !== undefined
        ? checkLimits(input.limits, existing?.data.limits ?? { memoryMb: config.memoryMb, cpus: config.cpus })
        : undefined
    if (input.start !== undefined) {
      const bad = invalidStart([input.start])
      if (bad.length) throw new ValidationError(bad[0]!.replace('each start command', 'start'))
    }
    if (
      input.dockerfile !== undefined &&
      (typeof input.dockerfile !== 'string' || input.dockerfile.includes('..') || input.dockerfile.startsWith('/'))
    )
      throw new ValidationError('dockerfile is a path in the source, e.g. Dockerfile')
    // Secrets that can't be had are refused before anything is written: a refused deploy changes nothing.
    await checkSecretsFor(existing, input, secrets)
    let app: App
    if (!existing) {
      if (!input.source && !input.projectId)
        throw new ValidationError(
          'a new app needs a source: a project ({ repo: <project id>, ref }) or { files: "/apps/<name>" }',
        )
      if (!input.start) throw new ValidationError('a new app needs start: the command that serves it, e.g. "node server.js"')
      try {
        app = await service.create({
          name: input.name,
          employeeId: input.employeeId,
          ...(input.description ? { description: input.description } : {}),
          ...(input.ownerContactId ? { ownerContactId: input.ownerContactId } : {}),
          ...(input.projectId ? { projectId: input.projectId } : {}),
          ...(input.deployBranch ? { deployBranch: input.deployBranch } : {}),
          ...(input.source ? { source: input.source } : {}),
          ...(input.sharing ? { sharing: input.sharing } : {}),
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          ...(input.actor ? { actor: input.actor } : {}),
        })
      } catch (e) {
        // Made at the same moment: deploy to it (or be refused) as an existing app.
        if (isMpError(e, 'conflict') && (await records.getByKey<AppData>('app', input.name))) return service.deploy(input)
        throw e
      }
    } else app = existing
    // The release's settings: what was given, else what the app has.
    const releaseId = newId('apr', clock.now())
    await claimDeploy(app.id, releaseId)
    return build(app, input, releaseId, by, {
      ...(env ? { env } : {}),
      ...(secrets ? { secrets } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(input.healthPath !== undefined ? { healthPath: healthPath ?? '' } : {}),
      ...(idleMinutes !== undefined ? { idleMinutes } : {}),
      ...(limits ? { limits } : {}),
    })
  }

  /** The deploy-on-push path: the app as it is, at the queued commit (its slot is claimed already). */
  async function deployCommit(input: DeployInput, auto: AutoJob): Promise<DeployResult> {
    const app = await requireApp(input.name)
    return build(app, input, auto.releaseId, { ref: { kind: 'employee', id: app.data.runAs } }, {}, auto)
  }

  /** What was checked before the slot was claimed. */
  interface Checked {
    env?: Record<string, string>
    secrets?: string[]
    port?: number
    /** '': no health path any more. */
    healthPath?: string
    idleMinutes?: number
    limits?: AppLimits
  }

  /** Makes the release (the slot is claimed with `releaseId`): its settings, snapshot, container and switch. */
  async function build(
    first: App,
    input: DeployInput,
    releaseId: string,
    by: AppActor,
    c: Checked,
    auto?: AutoJob,
  ): Promise<DeployResult> {
    let app = first
    const now = clock.iso()
    const { env, secrets, port, idleMinutes, limits } = c
    const healthPath = c.healthPath || undefined
    let rel: AppRelease
    try {
      app = await put(
        app.id,
        (d) => {
          if (input.source) d.source = input.source
          else if (input.ref !== undefined && 'repo' in d.source) d.source = { ...d.source, ref: input.ref }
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
          if (c.healthPath !== undefined) {
            if (healthPath) d.healthPath = healthPath
            else delete d.healthPath
          }
          if (env) d.env = env
          if (secrets) d.secrets = secrets
          if (idleMinutes !== undefined) d.idleMinutes = idleMinutes
          if (limits) d.limits = limits
          if (input.network) d.network = input.network
          if (input.description) d.description = input.description.slice(0, 500)
          if (input.deployBranch !== undefined) d.deployBranch = input.deployBranch
          // An employee deploying: its network and secrets are what the app runs with from now on.
          if (!input.person && !auto) d.runAs = input.employeeId
          d.version += 1
          if (d.status === 'new') d.status = 'deploying'
          return d
        },
        input.actor,
      )
      // On push nothing checked them before (a deploy by hand did, before writing anything): fail before building.
      if (auto && app.data.secrets.length && deps.secretValues) await deps.secretValues(app.data.secrets, app)
      rel = await records.create<AppReleaseData>(
        'app_release',
        clean({
          appId: app.id,
          version: app.data.version,
          status: 'building',
          source: releaseSource(app.data.source, auto),
          ...(app.data.image ? { image: app.data.image } : {}),
          ...(app.data.dockerfile ? { dockerfile: app.data.dockerfile } : {}),
          start: app.data.start,
          port: app.data.port,
          ...(app.data.healthPath ? { healthPath: app.data.healthPath } : {}),
          createdBy: auto
            ? (auto.trigger.by ?? AUTO_DEPLOYER)
            : input.person
              ? by.ref
              : { kind: 'employee', id: input.employeeId },
          ...(auto ? { trigger: auto.trigger } : {}),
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
      const snap = await snapshot(app.data, releaseSource(app.data.source, auto))
      await storeSnapshot(app.id, rel.id, snap.files)
      rel = await setRelease(rel.id, {
        ...('commit' in snap && snap.commit ? { commit: snap.commit } : {}),
        ...('subject' in snap && snap.subject ? { commitSubject: String(snap.subject).slice(0, 300) } : {}),
        ...('author' in snap && snap.author ? { commitAuthor: String(snap.author).slice(0, 200) } : {}),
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
      if (!auto) kickQueued(after)
      return { app: after, release: failed, ok: false, created: true }
    }
    return activate(app.id, rel, { deployClaim: releaseId, ...(auto ? { auto: true } : {}) })
  }

  const service: Apps = {
    config,

    async create(input) {
      const nameProblem = invalidAppName(input.name)
      if (nameProblem) throw new ValidationError(nameProblem)
      if (input.source !== undefined) {
        const bad = invalidSource(input.source)
        if (bad) throw new ValidationError(bad)
      }
      if (input.deployBranch !== undefined && !DEPLOY_BRANCH_RE.test(input.deployBranch))
        throw new ValidationError('deployBranch is a branch name')
      const now = clock.iso()
      const source: AppSource = input.source ?? (input.projectId ? { repo: input.projectId } : { files: `/apps/${input.name}` })
      const data: AppData = {
        name: input.name,
        ...(input.description ? { description: input.description.slice(0, 500) } : {}),
        ...(input.ownerContactId ? { ownerContactId: input.ownerContactId } : {}),
        maintainers: [input.employeeId],
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(input.deployBranch ? { deployBranch: input.deployBranch } : {}),
        runAs: input.employeeId,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        source,
        start: 'npm start',
        port: 3000,
        env: {},
        secrets: [],
        limits: { memoryMb: config.memoryMb, cpus: config.cpus },
        idleMinutes: config.idleMinutes,
        alwaysOn: false,
        network: { kind: 'none' },
        sharing: sharingOf(input.sharing),
        status: 'new',
        version: 0,
        createdAt: now,
        updatedAt: now,
      }
      let app: App
      try {
        app = await records.create<AppData>('app', clean(data), {
          key: input.name,
          ...(input.actor ? { actor: input.actor } : {}),
        })
      } catch (e) {
        if (isMpError(e, 'conflict')) throw new ConflictError(`there is already an app called ${input.name}: pick another name`)
        throw e
      }
      await syncLinks(app)
      changed(app, 'created')
      log.info('app created', { appId: app.id, name: app.data.name })
      return app
    },

    deploy: (input) => deployWith(input),

    async autoDeploy({ appId, commit, trigger }) {
      const none = (reason: string): AutoDeployResult => ({ queued: false, reason, done: Promise.resolve(null) })
      if (typeof commit !== 'string' || !/^[0-9a-f]{7,64}$/i.test(commit)) throw new ValidationError('commit is a commit sha')
      const sha = commit.toLowerCase()
      const a = await requireApp(appId)
      if (!a.data.version) return none('it was never deployed: its first release is deployed by hand')
      const why = await unwanted(a, sha, trigger)
      if (why) return none(why)
      const q = a.data.deployQueued
      if (q?.commit === sha) return { queued: true, reason: 'already waiting to be deployed', done: drain(a.id) }
      if (a.data.deploying && !stale(a.data.deploying.at) && (await commitOf(a.data.deploying.releaseId)) === sha)
        return none('that commit is being deployed now')
      if (q && deps.isAncestor && (await deps.isAncestor(a, sha, q.commit).catch(() => null)) === true)
        return none('a newer commit is already waiting to be deployed')
      let superseded: string | undefined
      let wanted = true
      await put(a.id, (d) => {
        superseded = undefined
        wanted = d.deployBranch === trigger.branch
        if (!wanted || d.deployQueued?.commit === sha) return null
        superseded = d.deployQueued?.commit
        d.deployQueued = { commit: sha, trigger: clean(trigger), at: clock.iso() }
        return d
      })
      if (!wanted) return none('deploy on push was turned off meanwhile')
      log.info('deploy on push queued', {
        appId: a.id,
        commit: sha,
        trigger: trigger.kind,
        ...(superseded ? { superseded } : {}),
      })
      return { queued: true, ...(superseded ? { superseded } : {}), done: drain(a.id) }
    },

    get: async (id) => (await records.get<AppData>('app', id)) ?? null,
    require: requireApp,
    byName: async (name) => (await records.getByKey<AppData>('app', name)) ?? (await records.get<AppData>('app', name)),

    async list(q = {}) {
      const where: Record<string, string> = {}
      if (q.ownerContactId) where.ownerContactId = q.ownerContactId
      if (q.projectId) where.projectId = q.projectId
      if (q.status) where.status = q.status
      const page = await records.query<AppData>('app', {
        ...(Object.keys(where).length ? { where } : {}),
        ...(q.text ? { text: q.text } : {}),
        orderBy: { field: 'updatedAt', dir: 'desc' },
        limit: 1000,
      })
      return q.maintainer ? page.items.filter((a) => a.data.maintainers.includes(q.maintainer!)) : page.items
    },

    async releases(appId) {
      const page = await records.query<AppReleaseData>('app_release', {
        where: { appId },
        limit: 1000,
      })
      // Newest first by release number (a record's own `version` is its revision, not the release).
      return page.items.sort((a, b) => b.data.version - a.data.version)
    },

    async release(appId, version) {
      const r = await records.getByKey<AppReleaseData>('app_release', releaseKey(appId, version))
      if (!r) throw new NotFoundError('release', `${appId} v${version}`)
      return r
    },

    async rollback(appId, version, by) {
      const app = await requireApp(appId)
      if (!mayOperate(app, by)) throw notOperator(app, 'roll back')
      const rel = await service.release(app.id, version)
      if (rel.id === app.data.currentReleaseId) throw new ValidationError(`release ${version} is already the one serving`)
      if (rel.data.status !== 'previous' && rel.data.status !== 'ready')
        throw new ValidationError(`release ${version} never worked (${rel.data.status}): roll back to one that did`)
      await claimDeploy(app.id, rel.id)
      return activate(app.id, rel, { deployClaim: rel.id })
    },

    async restart(appId, by) {
      const app = await requireApp(appId)
      if (!mayOperate(app, by)) throw notOperator(app, 'restart')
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
      if (!mayOperate(app, by)) throw notOperator(app, 'change')
      if (s.alwaysOn !== undefined && !by.admin) throw new DeniedError('only admins keep an app always on')
      const env = s.env !== undefined ? checkEnv(s.env) : undefined
      const secrets = s.secrets !== undefined ? checkSecrets(s.secrets) : undefined
      const idle = s.idleMinutes !== undefined ? checkIdle(s.idleMinutes) : undefined
      const limits = s.limits !== undefined ? checkLimits(s.limits, app.data.limits) : undefined
      const branch = s.deployBranch === null ? '' : s.deployBranch
      if (branch !== undefined) {
        if (typeof branch !== 'string' || (branch !== '' && !DEPLOY_BRANCH_RE.test(branch)))
          throw new ValidationError('deployBranch is a branch name, or empty to turn deploy on push off')
        if (branch && !('repo' in app.data.source))
          throw new ValidationError('deploy on push needs a repository source: this app deploys from files')
      }
      if (secrets?.length && deps.secretValues) await deps.secretValues(secrets, app)
      const next = await put(appId, (d) => {
        if (env) d.env = env
        if (secrets) d.secrets = secrets
        if (idle !== undefined) d.idleMinutes = idle
        if (limits) d.limits = limits
        if (s.alwaysOn !== undefined) d.alwaysOn = s.alwaysOn === true
        if (s.description !== undefined) d.description = String(s.description).slice(0, 500)
        if (branch === '') {
          delete d.deployBranch
          delete d.deployQueued
        } else if (branch !== undefined) {
          if (d.deployBranch !== branch) delete d.deployQueued
          d.deployBranch = branch
        }
        return d
      })
      changed(next, 'settings')
      // What a container starts with: a running app starts again with it.
      const restartNeeded = !!(env || secrets || limits) && next.data.status === 'running'
      if (restartNeeded) return service.restart(next.id, by)
      return next
    },

    async setConfig(appId, change, by, o = {}) {
      const app = await requireApp(appId)
      if (!mayOperate(app, by)) throw notOperator(app, 'change the config of')
      if (!change || typeof change !== 'object') throw new ValidationError('config is { set?, unset?, secret? }')
      const set = change.set !== undefined ? checkEnv(change.set) : {}
      if (change.unset !== undefined && (!Array.isArray(change.unset) || change.unset.some((k) => typeof k !== 'string')))
        throw new ValidationError('unset is a list of variable names')
      const unset = uniq(change.unset ?? [])
      const secret: Record<string, string> = {}
      if (change.secret !== undefined) {
        if (!change.secret || typeof change.secret !== 'object' || Array.isArray(change.secret))
          throw new ValidationError('secret is an object of NAME: value')
        for (const [k, v] of Object.entries(change.secret)) {
          if (!configNameOk(k))
            throw new ValidationError(`bad variable name: ${k}${RESERVED_ENV.has(k) ? ' (set by the harness)' : ''}`)
          if (typeof v !== 'string' || !v) throw new ValidationError(`${k} needs a value`)
          if (Buffer.byteLength(v) > CONFIG_LIMITS.valueBytes) throw new ValidationError(`${k} is longer than 64 KB`)
          secret[k] = v
        }
      }
      const secretNames = Object.keys(secret)
      const both = Object.keys(set).filter((k) => k in secret || unset.includes(k))
      if (both.length || secretNames.some((k) => unset.includes(k)))
        throw new ValidationError(
          `a variable is set or unset once per call: ${[...both, ...secretNames.filter((k) => unset.includes(k))].join(', ')}`,
        )
      const harness = [...Object.keys(set), ...secretNames].filter((k) => app.data.secrets.includes(k))
      if (harness.length)
        throw new ValidationError(
          `${harness.join(', ')} ${harness.length === 1 ? 'is a harness secret' : 'are harness secrets'} of this app: set them under another name, or drop them from secrets`,
        )
      if (unset.some((k) => typeof k !== 'string' || !ENV_KEY_RE.test(k))) throw new ValidationError('unset names variables')
      if (secretNames.length && !deps.configSecrets) throw new UnavailableError('secret config vars are not available here')
      const had = app.data.configSecrets ?? {}
      const names = new Set([...Object.keys(app.data.env), ...Object.keys(had), ...Object.keys(set), ...secretNames])
      for (const k of unset) names.delete(k)
      if (names.size > CONFIG_LIMITS.vars) throw new ValidationError(`an app has at most ${CONFIG_LIMITS.vars} config vars`)
      // Owners and admins set secret ones at once; a maintainer's wait for them, unless the caller vouches for them.
      const direct = isManager(app, by)
      const pendingOf = (k: string) => !direct && !(o.allowed ?? []).includes(k)
      const who = by.ref.kind === 'contact' ? by.ref.id : 'system'
      // Values first (a record never points at a value that isn't there), then the record.
      for (const k of secretNames) {
        await deps.configSecrets!.set(app.id, k, secret[k]!, { pending: pendingOf(k), by: who })
        if (!pendingOf(k)) await deps.configSecrets!.delete(app.id, k, { pending: true })
      }
      // A variable replaced by one of the other kind, or unset, takes its value with it.
      for (const k of [...unset, ...Object.keys(set)])
        if (had[k] && deps.configSecrets) {
          await deps.configSecrets.delete(app.id, k, { pending: false })
          await deps.configSecrets.delete(app.id, k, { pending: true })
        }
      const now = clock.iso()
      const next = await put(appId, (d) => {
        const vars = { ...(d.configSecrets ?? {}) }
        for (const [k, v] of Object.entries(set)) {
          d.env[k] = v
          delete vars[k]
        }
        for (const k of unset) {
          delete d.env[k]
          delete vars[k]
        }
        for (const k of secretNames) {
          delete d.env[k]
          const pending = pendingOf(k)
          vars[k] = {
            status: pending ? 'pending' : 'set',
            setBy: by.ref,
            setAt: now,
            ...(o.from?.[k] ? { from: o.from[k] } : {}),
            ...(!pending ? { allowedBy: direct ? by.ref : (o.allowedBy ?? by.ref), allowedAt: now } : {}),
          }
        }
        if (Object.keys(vars).length) d.configSecrets = vars
        else delete d.configSecrets
        return d
      })
      changed(next, 'config')
      const pending = secretNames.filter(pendingOf)
      if (pending.length) {
        deps.bus?.publish(APP_CONFIG_PENDING, { appId: next.id, name: next.data.name, names: pending, by: by.ref })
        log.info('app config vars wait to be allowed', { appId: next.id, names: pending })
      }
      // What a container starts with changed: a running app starts again with it.
      const injected =
        Object.keys(set).length > 0 ||
        unset.some((k) => k in app.data.env || had[k]?.status === 'set') ||
        secretNames.some((k) => !pendingOf(k))
      if (injected && next.data.status === 'running') return { app: await service.restart(next.id, by), pending, restarted: true }
      return { app: next, pending, restarted: false }
    },

    async allowConfig(appId, name, by) {
      const app = await requireApp(appId)
      if (!isManager(app, by)) throw new DeniedError(`only its owner and admins allow config vars of ${app.data.name}`)
      const v = app.data.configSecrets?.[name]
      if (!v) throw new NotFoundError('config var', name)
      if (v.status !== 'pending') return app
      if (!deps.configSecrets) throw new UnavailableError('secret config vars are not available here')
      const value = (await deps.configSecrets.values(app.id, [name], { pending: true }))[name]
      if (value === undefined) throw new NotFoundError('value of config var', name)
      await deps.configSecrets.set(app.id, name, value, { pending: false, by: by.ref.kind === 'contact' ? by.ref.id : 'system' })
      await deps.configSecrets.delete(app.id, name, { pending: true })
      const now = clock.iso()
      const next = await put(appId, (d) => {
        const cur = d.configSecrets?.[name]
        if (cur?.status !== 'pending') return null
        d.configSecrets![name] = { ...cur, status: 'set', allowedBy: by.ref, allowedAt: now }
        return d
      })
      changed(next, 'config')
      log.info('app config var allowed', { appId: next.id, name })
      return next.data.status === 'running' ? service.restart(next.id, by) : next
    },

    async share(appId, change, by) {
      const app = await requireApp(appId)
      if (!mayOperate(app, by)) throw notOperator(app, 'share')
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
      if (!mayOperate(app, by)) throw notOperator(app, 'share')
      const out = await put(appId, (d) => ({ ...d, sharing: sharingOf(next) }))
      changed(out, 'sharing')
      return out
    },

    async requestPublic(appId, by) {
      if (!config.publicApps)
        throw new DeniedError('public apps are off in this deployment (APPS_PUBLIC): share with people, a channel or the company')
      const app = await requireApp(appId)
      if (!mayOperate(app, by)) throw notOperator(app, 'ask that for')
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
      if (!mayOperate(app, by)) throw notOperator(app, 'change')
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
        const values = {
          ...(app.data.secrets.length && deps.secretValues
            ? await deps.secretValues(app.data.secrets, app).catch(() => ({}))
            : {}),
          ...(await configValues(app).catch(() => ({}))),
        }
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
      if (!isManager(app, by)) throw new DeniedError(`only its owner and admins delete ${app.data.name}`)
      if (rt) {
        for (const e of await rt.listEnvs({ 'mp.app': app.id })) await destroy(e.id)
        if (app.data.envId) await destroy(app.data.envId)
        await rt
          .removeVolume?.(volumeOf(app.id))
          .catch((e) => log.warn('could not remove an app disk', { appId, err: errorMessage(e) }))
      }
      await storage.delete(APPS_OWNER, `/${app.id}`, { recursive: true }).catch(() => undefined)
      // Its secret config vars go with it.
      for (const k of Object.keys(app.data.configSecrets ?? {}))
        for (const pending of [false, true])
          await deps.configSecrets
            ?.delete(app.id, k, { pending })
            .catch((e) => log.warn('could not delete an app config var', { appId, err: errorMessage(e) }))
      for (const r of await service.releases(app.id)) await records.delete('app_release', r.id)
      await records.delete('app', app.id, {
        cascade: true,
        ...(by.ref.kind === 'contact' ? { actor: { type: 'contact', id: by.ref.id } } : {}),
      })
      seen.delete(app.id)
      changed(app, 'deleted')
      log.info('app deleted', { appId: app.id, name: app.data.name })
    },

    async setPeople(appId, p, by) {
      const app = await requireApp(appId)
      if (!isManager(app, by)) throw new DeniedError(`only its owner and admins change who owns and maintains ${app.data.name}`)
      if (p.ownerContactId !== undefined && p.ownerContactId !== app.data.ownerContactId && !by.admin)
        throw new DeniedError('only admins give an app another owner')
      if (
        p.maintainers !== undefined &&
        (!Array.isArray(p.maintainers) || p.maintainers.some((m) => typeof m !== 'string' || !m))
      )
        throw new ValidationError('maintainers is a list of employee ids')
      const next = await put(appId, (d) => {
        if (p.ownerContactId === null) delete d.ownerContactId
        else if (p.ownerContactId !== undefined) d.ownerContactId = p.ownerContactId
        if (p.maintainers) {
          d.maintainers = uniq(p.maintainers)
          // The app runs as one of its maintainers: the first one left, when the one it ran as is gone.
          if (d.maintainers.length && !d.maintainers.includes(d.runAs)) d.runAs = d.maintainers[0]!
        }
        return d
      })
      await syncLinks(next)
      changed(next, 'people')
      return next
    },

    async dropMaintainer(employeeId) {
      const out: App[] = []
      for (const a of await service.list({ maintainer: employeeId })) {
        const next = await put(a.id, (d) => {
          d.maintainers = d.maintainers.filter((m) => m !== employeeId)
          if (d.runAs === employeeId && d.maintainers.length) d.runAs = d.maintainers[0]!
          return d
        })
        await syncLinks(next)
        changed(next, 'people')
        out.push(next)
      }
      if (out.length) log.info('employee dropped from app maintainers', { employeeId, apps: out.map((a) => a.data.name) })
      return out
    },

    async sql(appId, q, by) {
      const app = await requireApp(appId)
      if (!mayOperate(app, by)) throw notOperator(app, 'query')
      const query = typeof q.query === 'string' ? q.query.trim().replace(/;\s*$/, '') : ''
      if (!query) throw new ValidationError('query is one SELECT statement')
      if (query.length > SQL_LIMITS.maxQueryChars)
        throw new ValidationError(`a query is at most ${SQL_LIMITS.maxQueryChars} characters`)
      // Read-only, checked here and again by SQLite (read-only connection, query_only, an authorizer that only reads).
      if (!/^(select|with|explain|values)\b/i.test(query))
        throw new DeniedError('apps.sql only reads: one SELECT (or WITH ... SELECT)')
      const params = q.params ?? []
      if (
        !Array.isArray(params) ||
        params.length > SQL_LIMITS.maxParams ||
        params.some((x) => x !== null && typeof x === 'object')
      )
        throw new ValidationError(`params is a list of at most ${SQL_LIMITS.maxParams} strings, numbers, booleans or nulls`)
      const file = (q.file ?? 'app.db').replace(/^\/data\//, '').replace(/^\/+/, '')
      if (!file || file.split('/').some((x) => x === '..' || x === '') || file.length > 200)
        throw new ValidationError('file is a path on the app disk, e.g. app.db')
      const maxRows = Math.max(1, Math.min(SQL_LIMITS.maxRows, Math.floor(q.maxRows ?? 100)))
      const out = await withHelper(app, async (runtime, envId) => {
        const r = await runtime.exec(
          envId,
          [
            'python3',
            '-c',
            SQL_SCRIPT,
            `${APP_DATA_DIR}/${file}`,
            query,
            JSON.stringify(params),
            String(maxRows),
            String(SQL_LIMITS.maxBytes),
            String(SQL_LIMITS.timeoutMs),
          ],
          { timeoutMs: SQL_LIMITS.timeoutMs + 20_000 },
        )
        if (r.timedOut) throw new UnavailableError('the query took too long')
        return r
      })
      let parsed: { columns?: unknown; rows?: unknown; truncated?: unknown; error?: unknown }
      try {
        parsed = JSON.parse(out.stdout.trim().split('\n').pop() ?? '')
      } catch {
        throw new UnavailableError(`the query helper failed: ${(out.stderr || out.stdout).slice(-300)}`)
      }
      if (typeof parsed.error === 'string') throw new ValidationError(parsed.error.slice(0, 500))
      const columns = Array.isArray(parsed.columns) ? parsed.columns.map(String) : []
      const rows = (Array.isArray(parsed.rows) ? parsed.rows : []) as SqlResult['rows']
      // The caps hold here too, whatever the helper printed.
      let bytes = 0
      const kept: SqlResult['rows'] = []
      for (const row of rows) {
        bytes += JSON.stringify(row).length
        if (kept.length >= maxRows || bytes > SQL_LIMITS.maxBytes) break
        kept.push(row)
      }
      return { columns, rows: kept, truncated: parsed.truncated === true || kept.length < rows.length }
    },

    async backup(appId) {
      const app = await requireApp(appId)
      return withHelper(app, async (runtime, envId) => {
        const r = await runtime.exec(envId, ['python3', '-c', BACKUP_SCRIPT], { timeoutMs: 30 * 60_000 })
        if (r.exitCode !== 0)
          throw new UnavailableError(`the backup of ${app.data.name} failed: ${(r.stderr || r.stdout).slice(-500)}`)
        if (!runtime.copyOut) throw new UnavailableError('the container runtime cannot copy files out')
        const base = BACKUP_DIR.split('/').pop()!
        return (await runtime.copyOut(envId, BACKUP_DIR))
          .filter((e) => e.path !== base)
          .map((e) => ({ ...e, path: e.path.slice(base.length + 1) }))
      })
    },

    mayOperate,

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
          // A queued push nobody is deploying (the instance that queued it died, or a deploy ended elsewhere).
          if (
            fresh.data.deployQueued &&
            !(fresh.data.deploying && !stale(fresh.data.deploying.at)) &&
            clock.now() - Date.parse(fresh.data.deployQueued.at) > 30_000
          )
            void drain(fresh.id)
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
          // A helper (sql, backup) that outlived its call by an hour: its instance died.
          if (e.labels['mp.app-helper'] && Date.parse(e.createdAt) < now - 3600_000) {
            await destroy(e.id)
            continue
          }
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
