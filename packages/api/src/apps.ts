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
  /** The branch a push to deploys (deploy-on-push). */
  deployBranch?: string
  /** The release serving it. */
  currentVersion?: number
  version: number
  lastRequestAt?: string
  startedAt?: string
  alwaysOn: boolean
  idleMinutes: number
  access: AppAccessSummary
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

/** `PUT /api/apps/:id/settings`. */
export interface AppSettingsInput {
  description?: string
  env?: Record<string, string>
  secrets?: string[]
  idleMinutes?: number
  alwaysOn?: boolean
  limits?: { memoryMb?: number; cpus?: number }
}
