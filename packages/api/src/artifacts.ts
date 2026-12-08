/** What an artifact is: an HTML page, a Markdown document rendered to a page, or a file (a CSV shown as a table). */
export type ArtifactKind = 'html' | 'markdown' | 'file'

/** Who can see an artifact, in short, for lists. */
export interface ArtifactAccessSummary {
  /** `private` (the requester and admins), `shared` (people or channels), `company` (everyone signed in), `public`. */
  level: 'private' | 'shared' | 'company' | 'public'
  people: number
  channels: number
  /** e.g. "Ana and admins", "2 people, #design", "Everyone", "Anyone with the link". */
  label: string
}

/** An artifact as lists show it (docs/spec.md#artifacts). */
export interface ArtifactSummary {
  id: string
  title: string
  description?: string
  kind: ArtifactKind
  ownerEmployeeId: string
  ownerName: string
  /** The current version. */
  version: number
  entry: string
  size: number
  files: number
  sessionId?: string
  requesterId?: string
  requesterName?: string
  createdAt: string
  updatedAt: string
  access: ArtifactAccessSummary
  /** The link people open: `<PUBLIC_URL>/a/<id>`. */
  link: string
}

export interface ArtifactFileItem {
  path: string
  size: number
  mime: string
  sha256: string
}

export interface ArtifactVersionItem {
  version: number
  title: string
  entry: string
  size: number
  files: ArtifactFileItem[]
  sessionId?: string
  runId?: string
  source?: string
  createdAt: string
}

export interface ArtifactSharingItem {
  action: 'share' | 'unshare' | 'company' | 'uncompany' | 'public_requested' | 'public_approved' | 'public_revoked'
  target?: { kind: string; id: string; name?: string }
  by: { kind: string; id: string; name?: string }
  at: string
}

export interface ArtifactDetail extends ArtifactSummary {
  versions: ArtifactVersionItem[]
  sharing: {
    contacts: { id: string; name: string }[]
    channels: { id: string; name: string }[]
    company: boolean
    /** Slack channels: their members now (shared by the employee, e.g. `artifacts.share` with `slack_channel:C…`). */
    slackChannels?: { id: string }[]
  }
  public: {
    /** The deployment allows public links (`ARTIFACTS_PUBLIC_LINKS`). */
    enabled: boolean
    requestedAt?: string
    approvedAt?: string
    /** The public URL, while it's public (admins and the requester see it). */
    url?: string
  }
  history: ArtifactSharingItem[]
  /** You may change who sees it (admins and the requester). */
  canManage: boolean
  /** You may approve a public link (admins, with public links on). */
  canApprovePublic: boolean
  /** Artifacts are served on the preview origin; false when it isn't running (they can't be opened). */
  viewable: boolean
}

/** A short-lived link to open a version on the artifact origin. */
export interface ArtifactOpen {
  url: string
  origin: string
  expiresAt: string
  /** The `sandbox` to frame it with (never `allow-same-origin`). */
  sandbox: string
}

export interface ArtifactListQuery {
  employeeId?: string
  sessionId?: string
  q?: string
}

export interface ArtifactSharingInput {
  contacts: string[]
  channels: string[]
  company: boolean
}

/** The routes of this section (merged into `ROUTES`). */
export const ARTIFACTS_ROUTES = {
  listArtifacts: ['GET', '/api/artifacts'],
  artifact: ['GET', '/api/artifacts/:id'],
  openArtifact: ['POST', '/api/artifacts/:id/open'],
  shareArtifact: ['PUT', '/api/artifacts/:id/sharing'],
  artifactPublic: ['POST', '/api/artifacts/:id/public'],
  deleteArtifact: ['DELETE', '/api/artifacts/:id'],
} as const

/** The client methods of this section (part of `ApiClient`). */
export interface ArtifactsApi {
  /** `GET /api/artifacts?employeeId&sessionId&q` → the artifacts you may see, newest first. */
  listArtifacts(q?: ArtifactListQuery): Promise<ArtifactSummary[]>
  /** `GET /api/artifacts/:id` → an artifact with its versions, sharing and history (404 when you may not see it). */
  artifact(id: string): Promise<ArtifactDetail>
  /** `POST /api/artifacts/:id/open` body `{ version?, download? }` → a link to it on the artifact origin, for you. */
  openArtifact(id: string, body?: { version?: number; download?: boolean }): Promise<ArtifactOpen>
  /** `PUT /api/artifacts/:id/sharing` → who sees it besides the requester and admins. Admins and the requester. */
  shareArtifact(id: string, body: ArtifactSharingInput): Promise<ArtifactDetail>
  /**
   * `POST /api/artifacts/:id/public` body `{ action }`: `request` a public link (the requester), `approve` it (admins),
   * `revoke` it (admins and the requester).
   */
  artifactPublic(id: string, action: 'request' | 'approve' | 'revoke'): Promise<ArtifactDetail>
  /** `DELETE /api/artifacts/:id` → deletes it with every version. Admins. */
  deleteArtifact(id: string): Promise<void>
}

type Call = <T>(
  route: keyof typeof ARTIFACTS_ROUTES,
  params?: Record<string, string>,
  query?: Record<string, string | number | boolean | undefined | null>,
  body?: unknown,
) => Promise<T>

/** The `ArtifactsApi` half of `createApiClient`. */
export function artifactsMethods(call: Call): ArtifactsApi {
  return {
    listArtifacts: (q = {}) => call('listArtifacts', undefined, { ...q }),
    artifact: (id) => call('artifact', { id }),
    openArtifact: (id, body = {}) => call('openArtifact', { id }, undefined, body),
    shareArtifact: (id, body) => call('shareArtifact', { id }, undefined, body),
    artifactPublic: (id, action) => call('artifactPublic', { id }, undefined, { action }),
    deleteArtifact: (id) => call('deleteArtifact', { id }),
  }
}

/** The artifact id in a link to one (`…/a/art_…`), or null. */
export function artifactIdOfLink(href: string): string | null {
  const m = /(?:^|\/)a\/(art_[0-9A-Za-z]+)(?:[/?#]|$)/.exec(href)
  return m ? m[1]! : null
}

/** Every artifact link in a text, in order, without repeats. */
export function artifactLinksIn(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/(?:https?:\/\/[^\s<>()]+)?\/a\/(art_[0-9A-Za-z]+)\b/g)) if (!out.includes(m[1]!)) out.push(m[1]!)
  return out
}
