import type { KindSchema } from '@mp/core'
import type { Ref, StoredRecord } from '@mp/store'

/**
 * What an app is doing: made but never deployed (`new`), its first release is being built (`deploying`), a container is starting for it (`starting`),
 * it serves (`running`), it was stopped for being idle or has never been asked for since a restart (`sleeping`), or
 * it has no release that works (`failed`).
 */
export type AppStatus = 'new' | 'deploying' | 'starting' | 'running' | 'sleeping' | 'failed'
export const APP_STATUSES: readonly AppStatus[] = ['new', 'deploying', 'starting', 'running', 'sleeping', 'failed']

/** What a release went through: built and checked (`ready`), serving (`current`), replaced (`previous`), or `failed`. */
export type ReleaseStatus = 'building' | 'ready' | 'failed' | 'current' | 'previous'
export const RELEASE_STATUSES: readonly ReleaseStatus[] = ['building', 'ready', 'failed', 'current', 'previous']

/**
 * Where an app's code comes from: a project's repository (the project id, or one of its repository URLs) at a ref (a
 * branch, tag or commit, resolved to a commit when deployed; default the default branch), optionally a directory of it;
 * or, for a throwaway one-off, a directory of the deploying employee's files.
 */
export type AppSource = { repo: string; ref?: string; path?: string } | { files: string }

/** The network an app's container gets, decided when it is deployed (the employee's setting, like environments). */
export type AppNetwork = { kind: 'none' } | { kind: 'proxy'; allow: string[] } | { kind: 'direct'; network: string }

/** Who besides the requester and admins may open an app: people, harness channels, Slack channels, everyone signed in. */
export interface AppSharing {
  contacts: string[]
  channels: string[]
  company: boolean
  /** Slack channels (`C…`, `G…`): their members now, checked when the app is opened. */
  slackChannels?: string[]
}

/**
 * Open to anyone, without signing in: only when the deployment allows it (`APPS_PUBLIC`), and only once an admin
 * approved it. Anyone who manages the app may ask.
 */
export interface AppPublic {
  requestedAt?: string
  requestedBy?: Ref
  approvedAt?: string
  approvedBy?: string
}

/**
 * What started a release on its own (deploy on push): an employee pushed the app's `deployBranch` to a repository the
 * harness hosts (`push`), a person merged into it on the project's page (`merge`), or the git host said it moved
 * (`webhook`, GitLab or GitHub).
 */
export interface ReleaseTrigger {
  kind: 'push' | 'merge' | 'webhook'
  branch: string
  /** Who: the employee that pushed, the person that merged. */
  by?: Ref
  /** The git host's user that pushed, as the host names them (a webhook). */
  actor?: string
  /** The event that said so (a webhook). */
  eventId?: string
}

/** A commit waiting to be deployed on push: the newest one wins, one deploy at a time. */
export interface QueuedDeploy {
  commit: string
  trigger: ReleaseTrigger
  at: string
}

/**
 * A secret config var of an app (Heroku-style): its value is in the secret store, scoped to the app, never here or in
 * any view. `set`: injected when a container starts. `pending`: an employee set it, and it waits for the app's owner
 * (or an admin) to allow it; until then it isn't injected.
 */
export interface AppConfigSecret {
  status: 'set' | 'pending'
  setBy: Ref
  setAt: string
  /** The value came from a key a person pasted into a message: its captured name. */
  from?: string
  /** Who allowed it: the owner or an admin, or the owner having sent the key themselves. */
  allowedBy?: Ref
  allowedAt?: string
}

export interface AppLimits {
  memoryMb: number
  cpus: number
}

export interface AppData extends Record<string, unknown> {
  /** The app's name: a DNS label, unique, its address `https://<name>.<APPS_DOMAIN>`. */
  name: string
  /** One sentence: what it is for. */
  description?: string
  /**
   * The person accountable for it (by default whoever asked for it): may always open it, and manages it with admins
   * (settings, sharing, maintainers, deleting it).
   */
  ownerContactId?: string
  /** The employees that deploy and operate it (by default the one that built it). */
  maintainers: string[]
  /** The project whose repository is its code base (the app shows on the project's page). */
  projectId?: string
  /** The branch a push to deploys (deploy on push). Unset: deploys only when asked. */
  deployBranch?: string
  /** A commit of `deployBranch` waiting to be deployed (a newer push replaces it). */
  deployQueued?: QueuedDeploy
  /** The employee whose network setting and allowed secrets its containers get: the maintainer that deployed it last. */
  runAs: string
  sessionId?: string
  source: AppSource
  /** The image it runs (a profile resolved to its image when deployed), unless `dockerfile` builds one. */
  image?: string
  profile?: string
  /** A Dockerfile in the source to build the image from. */
  dockerfile?: string
  /** The command that serves it, run in `/app` under the start supervisor. */
  start: string
  /** The port it listens on (also `PORT` in its environment). */
  port: number
  /** A path that answers when it is ready. Default: any answer on `/`. */
  healthPath?: string
  /** Environment variables (not secrets: those are `secrets`, by name). */
  env: Record<string, string>
  /** Secret names, set as environment variables when it starts. Values are never stored here. */
  secrets: string[]
  /** Its own secret config vars, by name (values in the secret store, scoped to the app). */
  configSecrets?: Record<string, AppConfigSecret>
  limits: AppLimits
  /** Minutes without a request before it sleeps. */
  idleMinutes: number
  /** Never sleeps, and is started again after a restart of the host. Admins only. */
  alwaysOn: boolean
  network: AppNetwork
  sharing: AppSharing
  public?: AppPublic
  status: AppStatus
  /** Why it is `failed`, or why it went to sleep. */
  statusReason?: string
  /** The newest release's number. */
  version: number
  currentReleaseId?: string
  currentVersion?: number
  /** The environment (container) serving it now. */
  envId?: string
  /** When that container started. */
  startedAt?: string
  lastRequestAt?: string
  /** A start in progress, claimed by one instance (compare-and-swap), so a wake starts one container. */
  waking?: { by: string; at: string }
  /** A release in progress: one at a time. */
  deploying?: { releaseId: string; by: string; at: string }
  createdAt: string
  updatedAt: string
}
export type App = StoredRecord<AppData>

export interface AppReleaseData extends Record<string, unknown> {
  appId: string
  version: number
  status: ReleaseStatus
  source: AppSource
  /** The commit a repository source resolved to, its subject and author. */
  commit?: string
  commitSubject?: string
  commitAuthor?: string
  /** sha256 of the snapshot's paths and contents. */
  snapshot?: string
  files?: number
  size?: number
  image?: string
  dockerfile?: string
  start: string
  port: number
  healthPath?: string
  /** What it printed while it started (masked), and why it failed. */
  log?: string
  error?: string
  /** A rollback: the release it went back to. */
  rollbackOf?: number
  /** Deployed on its own, on a push to the app's deploy branch: what started it. */
  trigger?: ReleaseTrigger
  createdBy: Ref
  sessionId?: string
  runId?: string
  callKey?: string
  createdAt: string
  readyAt?: string
  finishedAt?: string
}
export type AppRelease = StoredRecord<AppReleaseData>

const refFields = [
  { name: 'kind', type: 'string' as const, required: true },
  { name: 'id', type: 'string' as const, required: true },
]

export const appSchema: KindSchema = {
  kind: 'app',
  prefix: 'app',
  description:
    'A small server app an employee deployed: its own container, a stable address, releases, a persistent disk; it sleeps when idle.',
  titleField: 'name',
  core: [
    { name: 'name', type: 'string', required: true },
    { name: 'description', type: 'text' },
    { name: 'ownerContactId', type: 'ref', ref: 'contact' },
    { name: 'maintainers', type: 'json', required: true, description: 'employee ids' },
    { name: 'projectId', type: 'ref', ref: 'project' },
    { name: 'deployBranch', type: 'string' },
    { name: 'deployQueued', type: 'json', description: '{ commit, trigger, at }: a commit waiting to be deployed on push' },
    { name: 'runAs', type: 'ref', ref: 'employee', required: true },
    { name: 'sessionId', type: 'ref', ref: 'session' },
    { name: 'source', type: 'json', required: true, description: '{ repo, ref?, path? } or { files }' },
    { name: 'image', type: 'string' },
    { name: 'profile', type: 'string' },
    { name: 'dockerfile', type: 'string' },
    { name: 'start', type: 'string', required: true },
    { name: 'port', type: 'number', required: true },
    { name: 'healthPath', type: 'string' },
    { name: 'env', type: 'json', required: true },
    { name: 'secrets', type: 'json', required: true, description: 'secret names only' },
    {
      name: 'configSecrets',
      type: 'json',
      description: 'secret config vars by name: { status, setBy, setAt, from?, allowedBy?, allowedAt? }, never values',
    },
    { name: 'limits', type: 'json', required: true, description: '{ memoryMb, cpus }' },
    { name: 'idleMinutes', type: 'number', required: true },
    { name: 'alwaysOn', type: 'boolean', required: true },
    { name: 'network', type: 'json', required: true },
    { name: 'sharing', type: 'json', required: true, description: '{ contacts, channels, company, slackChannels? }' },
    { name: 'public', type: 'json' },
    { name: 'status', type: 'enum', values: [...APP_STATUSES], required: true },
    { name: 'statusReason', type: 'string' },
    { name: 'version', type: 'number', required: true },
    { name: 'currentReleaseId', type: 'ref', ref: 'app_release' },
    { name: 'currentVersion', type: 'number' },
    { name: 'envId', type: 'string' },
    { name: 'startedAt', type: 'timestamp' },
    { name: 'lastRequestAt', type: 'timestamp' },
    { name: 'waking', type: 'json' },
    { name: 'deploying', type: 'json' },
    { name: 'createdAt', type: 'timestamp', required: true },
    { name: 'updatedAt', type: 'timestamp', required: true },
  ],
}

export const appReleaseSchema: KindSchema = {
  kind: 'app_release',
  prefix: 'apr',
  description: 'One release of an app: a snapshot of its source (on the files volume), how it starts, and what it printed.',
  core: [
    { name: 'appId', type: 'ref', ref: 'app', required: true },
    { name: 'version', type: 'number', required: true },
    { name: 'status', type: 'enum', values: [...RELEASE_STATUSES], required: true },
    { name: 'source', type: 'json', required: true },
    { name: 'commit', type: 'string' },
    { name: 'commitSubject', type: 'string' },
    { name: 'commitAuthor', type: 'string' },
    { name: 'snapshot', type: 'string' },
    { name: 'files', type: 'number' },
    { name: 'size', type: 'number' },
    { name: 'image', type: 'string' },
    { name: 'dockerfile', type: 'string' },
    { name: 'start', type: 'string', required: true },
    { name: 'port', type: 'number', required: true },
    { name: 'healthPath', type: 'string' },
    { name: 'log', type: 'text' },
    { name: 'error', type: 'text' },
    { name: 'rollbackOf', type: 'number' },
    { name: 'trigger', type: 'json', description: 'deploy on push: { kind, branch, by?, actor?, eventId? }' },
    { name: 'createdBy', type: 'object', fields: refFields, required: true },
    { name: 'sessionId', type: 'ref', ref: 'session' },
    { name: 'runId', type: 'ref', ref: 'run' },
    { name: 'callKey', type: 'string' },
    { name: 'createdAt', type: 'timestamp', required: true },
    { name: 'readyAt', type: 'timestamp' },
    { name: 'finishedAt', type: 'timestamp' },
  ],
}

/** Link roles: an app to its owner (a contact), its maintainers (employees) and its project. */
export const APP_LINK_ROLES = { owner: 'app_owner', maintainer: 'app_maintainer', project: 'app_project' } as const

/** The record kinds of this package (hidden from the generic records API: they have their own). */
export const APP_RECORD_KINDS = ['app', 'app_release'] as const
