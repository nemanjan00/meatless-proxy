/** Apps (docs/spec.md "Apps"): what the Apps page shows. */

export type AppStatusView = 'new' | 'deploying' | 'starting' | 'running' | 'sleeping' | 'failed'
export type AppReleaseStatusView = 'building' | 'ready' | 'failed' | 'current' | 'previous'

/** Where an app's code comes from. */
export type AppSourceView = { repo: string; ref?: string; path?: string } | { files: string }

/** Who may open an app, in a few words for lists. */
export interface AppAccessSummary {
  level: 'private' | 'shared' | 'company' | 'public'
  label: string
}

/** An app as the list shows it. */
export interface AppSummary {
  id: string
  name: string
  description?: string
  status: AppStatusView
  statusReason?: string
  /** `https://<name>.<APPS_DOMAIN>/`, or null when the deployment has no apps domain. */
  url: string | null
  /** The person accountable for it. */
  ownerContactId?: string
  ownerName?: string
  /** The employees that deploy and operate it. None: nobody can deploy it until its owner adds one (the UI warns). */
  maintainers: { id: string; name: string }[]
  /** The project whose repository is its code. */
  projectId?: string
  projectName?: string
  /** The branch a push to deploys (deploy on push). Unset: it deploys only when asked. */
  deployBranch?: string
  /** A commit of `deployBranch` waiting to be deployed on push. */
  deployQueued?: { commit: string; at: string }
  /** The release serving it. */
  currentVersion?: number
  version: number
  lastRequestAt?: string
  startedAt?: string
  alwaysOn: boolean
  idleMinutes: number
  access: AppAccessSummary
  /**
   * A picture of its home page (WebP, 640×400) taken after a release, served by the harness to whoever may open it:
   * `/api/apps/:id/thumbnail` with the release it shows. Missing while none was taken: the UI draws a placeholder.
   */
  thumbnailUrl?: string
  createdAt: string
  updatedAt: string
}

export interface AppReleaseView {
  id: string
  version: number
  status: AppReleaseStatusView
  source: AppSourceView
  commit?: string
  commitSubject?: string
  commitAuthor?: string
  snapshot?: string
  files?: number
  size?: number
  image?: string
  dockerfile?: string
  start: string
  port: number
  healthPath?: string
  error?: string
  rollbackOf?: number
  /** Deployed on push ("auto"): what started it. */
  trigger?: { kind: 'push' | 'merge' | 'webhook'; branch: string; actor?: string }
  createdBy: { kind: string; id: string; name?: string }
  createdAt: string
  readyAt?: string
}

/** One app with its releases and settings. */
export interface AppDetail extends AppSummary {
  source: AppSourceView
  image?: string
  profile?: string
  dockerfile?: string
  start: string
  port: number
  healthPath?: string
  /** Variables (secrets are names only, never values). */
  env: Record<string, string>
  secrets: string[]
  /** Its own secret config vars (names, who set them, whether allowed; never values). */
  configSecrets: AppConfigSecretView[]
  limits: { memoryMb: number; cpus: number }
  network: { kind: 'none' } | { kind: 'proxy'; allow: string[] } | { kind: 'direct'; network: string }
  envId?: string
  releases: AppReleaseView[]
  sharing: {
    contacts: { id: string; name: string }[]
    channels: { id: string; name: string }[]
    slackChannels?: { id: string }[]
    company: boolean
  }
  public: { enabled: boolean; requestedAt?: string; approvedAt?: string }
  /** Whether the viewer manages it: settings, sharing, maintainers, releases, deleting (admins and its owner). */
  canManage: boolean
  /** Whether the viewer may approve a public app and set always-on (admins). */
  canAdmin: boolean
}

export interface AppLogs {
  text: string
  /** True: the running container's output now; false: a release's log. */
  live: boolean
  version?: number
}

/** `PUT /api/apps/:id/people`: who owns it (admins only) and who maintains it. */
export interface AppPeopleInput {
  ownerContactId?: string | null
  maintainers?: string[]
}

/** `POST /api/apps/:id/sql`: one read-only query against its SQLite database. */
export interface AppSqlResult {
  columns: string[]
  rows: (string | number | null)[][]
  truncated: boolean
}

/** A secret config var: its name and who set it, never its value. */
export interface AppConfigSecretView {
  name: string
  /** `pending`: an employee set it; not used until the owner or an admin allows it. */
  status: 'set' | 'pending'
  setBy: { kind: string; id: string; name?: string }
  setAt: string
  /** It came from a key a person pasted into a message (its captured name). */
  from?: string
  allowedBy?: { kind: string; id: string; name?: string }
  allowedAt?: string
}

/** `PUT /api/apps/:id/config`: plain vars set or unset, secret vars set (values never come back). */
export interface AppConfigInput {
  set?: Record<string, string>
  unset?: string[]
  secret?: Record<string, string>
}

/** `PUT /api/apps/:id/settings`. */
export interface AppSettingsInput {
  description?: string
  env?: Record<string, string>
  secrets?: string[]
  idleMinutes?: number
  alwaysOn?: boolean
  limits?: { memoryMb?: number; cpus?: number }
  /** Deploy on push from this branch; null or '' turns it off. */
  deployBranch?: string | null
}

export interface AppListQuery {
  owner?: string
  maintainer?: string
  projectId?: string
  status?: AppStatusView
  q?: string
}

/** The routes of this section (merged into `ROUTES`). */
export const APPS_ROUTES = {
  listApps: ['GET', '/api/apps'],
  app: ['GET', '/api/apps/:id'],
  appLogs: ['GET', '/api/apps/:id/logs'],
  deployApp: ['POST', '/api/apps/:id/deploy'],
  rollbackApp: ['POST', '/api/apps/:id/rollback'],
  restartApp: ['POST', '/api/apps/:id/restart'],
  sleepApp: ['POST', '/api/apps/:id/sleep'],
  appSettings: ['PUT', '/api/apps/:id/settings'],
  appConfig: ['PUT', '/api/apps/:id/config'],
  allowAppConfig: ['POST', '/api/apps/:id/config/allow'],
  shareApp: ['PUT', '/api/apps/:id/sharing'],
  appPeople: ['PUT', '/api/apps/:id/people'],
  appSql: ['POST', '/api/apps/:id/sql'],
  appPublic: ['POST', '/api/apps/:id/public'],
  deleteApp: ['DELETE', '/api/apps/:id'],
} as const

/** The client methods of this section (part of `ApiClient`). */
export interface AppsApi {
  /** `GET /api/apps?owner&maintainer&projectId&status&q` → the apps you may open, recently changed first. */
  listApps(q?: AppListQuery): Promise<AppSummary[]>
  /** `GET /api/apps/:id` (id or name) → one app with its releases and settings (404 when you may not open it). */
  app(id: string): Promise<AppDetail>
  /** `GET /api/apps/:id/logs?version&lines` → the running container's output, or a release's log. Owner and admins. */
  appLogs(id: string, q?: { version?: number; lines?: number }): Promise<AppLogs>
  /** `POST /api/apps/:id/deploy` body `{ ref? }` → a new release of its source (again, or at `ref`). Owner and admins. */
  deployApp(id: string, body?: { ref?: string }): Promise<{ ok: boolean; release: AppReleaseView; app: AppDetail }>
  /** `POST /api/apps/:id/rollback` body `{ version }` → back to an earlier release that worked. Owner and admins. */
  rollbackApp(id: string, version: number): Promise<{ ok: boolean; release: AppReleaseView; app: AppDetail }>
  restartApp(id: string): Promise<AppDetail>
  /** `POST /api/apps/:id/sleep` → stops it now; it wakes on the next request. */
  sleepApp(id: string): Promise<AppDetail>
  appSettings(id: string, body: AppSettingsInput): Promise<AppDetail>
  /**
   * `PUT /api/apps/:id/config` body `{ set?, unset?, secret? }` → config vars changed (secret ones set at once: owner
   * and admins). A running app starts again with them.
   */
  appConfig(id: string, body: AppConfigInput): Promise<AppDetail>
  /** `POST /api/apps/:id/config/allow` body `{ name }` → a secret config var an employee set is allowed (owner and admins). */
  allowAppConfig(id: string, name: string): Promise<AppDetail>
  shareApp(
    id: string,
    body: { contacts: string[]; channels: string[]; slackChannels?: string[]; company: boolean },
  ): Promise<AppDetail>
  appPeople(id: string, body: AppPeopleInput): Promise<AppDetail>
  appSql(id: string, body: { query: string; params?: (string | number | null)[]; file?: string }): Promise<AppSqlResult>
  appPublic(id: string, action: 'request' | 'approve' | 'revoke'): Promise<AppDetail>
  /** `DELETE /api/apps/:id` → deletes it, its releases and its disk. Owner and admins. */
  deleteApp(id: string): Promise<void>
}

type Call = <T>(
  route: keyof typeof APPS_ROUTES,
  params?: Record<string, string>,
  query?: Record<string, string | number | boolean | undefined | null>,
  body?: unknown,
) => Promise<T>

/** The `AppsApi` part of `createApiClient`. */
export function appsMethods(call: Call): AppsApi {
  return {
    listApps: (q = {}) => call('listApps', undefined, { ...q }),
    app: (id) => call('app', { id }),
    appLogs: (id, q = {}) => call('appLogs', { id }, { ...q }),
    deployApp: (id, body = {}) => call('deployApp', { id }, undefined, body),
    rollbackApp: (id, version) => call('rollbackApp', { id }, undefined, { version }),
    restartApp: (id) => call('restartApp', { id }, undefined, {}),
    sleepApp: (id) => call('sleepApp', { id }, undefined, {}),
    appSettings: (id, body) => call('appSettings', { id }, undefined, body),
    appConfig: (id, body) => call('appConfig', { id }, undefined, body),
    allowAppConfig: (id, name) => call('allowAppConfig', { id }, undefined, { name }),
    shareApp: (id, body) => call('shareApp', { id }, undefined, body),
    appPeople: (id, body) => call('appPeople', { id }, undefined, body),
    appSql: (id, body) => call('appSql', { id }, undefined, body),
    appPublic: (id, action) => call('appPublic', { id }, undefined, { action }),
    deleteApp: (id) => call('deleteApp', { id }),
  }
}
