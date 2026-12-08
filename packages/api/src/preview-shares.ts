// ─── Shares of a port: ngrok-style links to an app running in an environment ─────
//
// Served by packages/server/src/previews/share-routes.ts (docs/spec.md "Sharing a port").

/** Who a share opens for. */
export type PreviewShareAudience = 'session' | 'people' | 'company' | 'public' | 'slack_channel'

/**
 * `pending`: a public share waiting for an admin's approval (or public shares are off). `ended`: its environment
 * stopped or was replaced.
 */
export type PreviewShareStatus = 'active' | 'pending' | 'expired' | 'revoked' | 'ended'

/** One opening of a share: `contact:<id>`, or `public` (a public share opened without signing in). */
export interface PreviewShareAccess {
  at: string
  by: string
}

/** A share of one port of a session's environment. */
export interface PreviewShare {
  id: string
  sessionId: string
  envId: string
  port: number
  employeeId: string
  audience: PreviewShareAudience
  /** `people`: the contacts it is for. */
  people?: string[]
  /** `slack_channel`: the Slack channel whose members it opens for (checked when opened). */
  slackChannel?: string
  status: PreviewShareStatus
  /** The link, `<PUBLIC_URL>/p/<id>`: whoever opens it signs in and is checked against the audience. */
  url: string
  /**
   * The app's own address on the preview origin (`https://<env>-<port>.<PREVIEW_DOMAIN>/`): anyone allowed opens it
   * (without a cookie the preview origin sends them to sign in and back). Not for public shares.
   */
  previewUrl?: string
  /**
   * `people` shares: each person's own link (no sign-in needed). `url` only for admins, whoever shared it and the
   * session's requesters; `revokedAt` once the person was taken off the share.
   */
  personal?: { contactId: string; name?: string; url?: string; revokedAt?: string }[]
  /**
   * A public share's link with its key (opens without signing in once approved). Only for admins, whoever shared it and
   * the session's requesters.
   */
  publicUrl?: string
  /** `employee:<id>` (env.share) or `contact:<id>`. */
  createdBy: string
  createdAt: string
  expiresAt: string
  approvedAt?: string
  approvedBy?: string
  revokedAt?: string
  revokedBy?: string
  endedAt?: string
  endedReason?: string
  accessCount: number
  lastAccessAt?: string
  /** The latest openings, oldest first. */
  accesses: PreviewShareAccess[]
}

/** `POST /api/sessions/:id/preview/shares`. */
export interface PreviewShareCreate {
  port: number
  /** Default `session`. `public` needs PREVIEW_PUBLIC_SHARES, and an admin's approval unless an admin shares it. */
  audience?: PreviewShareAudience
  people?: string[]
  /** For `slack_channel`: the Slack channel id. */
  slackChannel?: string
  /** A duration, e.g. `24 hours` (the default; 7 days for `people`) or `3 days` (at most 30 days). */
  expiresIn?: string
}

/** `GET /api/previews/shares` (admins). */
export interface PreviewShareList {
  /** Whether public shares are allowed in this deployment (PREVIEW_PUBLIC_SHARES). */
  publicShares: boolean
  shares: PreviewShare[]
}

/** The routes of this section (merged into `ROUTES`). */
export const PREVIEW_SHARE_ROUTES = {
  sessionShares: ['GET', '/api/sessions/:id/preview/shares'],
  createShare: ['POST', '/api/sessions/:id/preview/shares'],
  revokeShare: ['DELETE', '/api/previews/shares/:id'],
  revokeSharePerson: ['DELETE', '/api/previews/shares/:id/people/:contactId'],
  approveShare: ['POST', '/api/previews/shares/:id/approve'],
  allShares: ['GET', '/api/previews/shares'],
} as const

/** The client methods of this section (part of `ApiClient`). */
export interface PreviewSharesApi {
  /** `GET /api/sessions/:id/preview/shares` → the session's shares, newest first. */
  sessionShares(sessionId: string): Promise<PreviewShare[]>
  /** `POST /api/sessions/:id/preview/shares` → the new share. Members who may read the session. */
  createShare(sessionId: string, body: PreviewShareCreate): Promise<PreviewShare>
  /** `DELETE /api/previews/shares/:id` → the revoked share. Admins, whoever shared it, the session's requesters. */
  revokeShare(id: string): Promise<PreviewShare>
  /** `DELETE /api/previews/shares/:id/people/:contactId` → the share, that person's own link no longer working. */
  revokeSharePerson(id: string, contactId: string): Promise<PreviewShare>
  /** `POST /api/previews/shares/:id/approve` → the approved public share. Admins. */
  approveShare(id: string): Promise<PreviewShare>
  /** `GET /api/previews/shares` → every share, newest first. Admins. */
  allShares(): Promise<PreviewShareList>
}

type Call = <T>(
  route: keyof typeof PREVIEW_SHARE_ROUTES,
  params?: Record<string, string>,
  query?: Record<string, string | number | boolean | undefined | null>,
  body?: unknown,
) => Promise<T>

/** The `PreviewSharesApi` half of `createApiClient`. */
export function previewSharesMethods(call: Call): PreviewSharesApi {
  return {
    sessionShares: (sessionId) => call('sessionShares', { id: sessionId }),
    createShare: (sessionId, body) => call('createShare', { id: sessionId }, undefined, body),
    revokeShare: (id) => call('revokeShare', { id }),
    revokeSharePerson: (id, contactId) => call('revokeSharePerson', { id, contactId }),
    approveShare: (id) => call('approveShare', { id }),
    allShares: () => call('allShares'),
  }
}
