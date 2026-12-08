/**
 * Apps signed in with OAuth (docs/spec.md "Signing in apps with OAuth"): an MCP client such as Claude.ai, ChatGPT,
 * Cursor or Claude Code registers itself, sends the person here to sign in and approve it, and gets a token for
 * `/mcp` (or `/mcp/admin`, admins only) that acts as them.
 */

/** Which MCP server a token is for: `/mcp` or `/mcp/admin`. */
export type OAuthResource = 'mcp' | 'admin'

/** `GET /api/oauth/requests/:id`: what the consent screen shows. */
export interface OAuthConsentRequest {
  id: string
  client: { id: string; name: string; uri?: string }
  /** Where the app gets the answer: the host is what to trust, not the name the app gave itself. */
  redirectUri: string
  redirectHost: string
  resource: OAuthResource
  /** The MCP server's address, e.g. `https://vegan.example.com/mcp`. */
  resourceUrl: string
  expiresAt: string
  /** Echoed back on approve and deny. */
  csrf: string
  /** Set when the person may not approve it (e.g. `/mcp/admin` for someone who isn't an admin): only deny. */
  refusal?: string
}

/** Approving or denying: where the browser goes next (the app's redirect URI, with a code or an error). */
export interface OAuthDecision {
  redirect: string
}

/** An app someone signed in with OAuth (a grant): Settings → Connected apps. */
export interface ConnectedApp {
  id: string
  clientId: string
  clientName: string
  redirectHost: string
  resource: OAuthResource
  contactId: string
  contactName?: string
  createdAt: string
  lastUsedAt?: string
}

/** The routes of this section (merged into `ROUTES`). */
export const OAUTH_ROUTES = {
  oauthRequest: ['GET', '/api/oauth/requests/:id'],
  approveOAuthRequest: ['POST', '/api/oauth/requests/:id/approve'],
  denyOAuthRequest: ['POST', '/api/oauth/requests/:id/deny'],
  connectedApps: ['GET', '/api/oauth/apps'],
  revokeConnectedApp: ['DELETE', '/api/oauth/apps/:id'],
} as const

/** The client methods of this section (part of `ApiClient`). */
export interface OAuthApi {
  /** `GET /api/oauth/requests/:id` → an app's pending sign-in, for the consent screen. Only for the person who opened it. */
  oauthRequest(id: string): Promise<OAuthConsentRequest>
  /** `POST /api/oauth/requests/:id/approve` body `{ csrf }` → where to send the browser (with a one-time code). */
  approveOAuthRequest(id: string, csrf: string): Promise<OAuthDecision>
  /** `POST /api/oauth/requests/:id/deny` body `{ csrf }` → where to send the browser (with `error=access_denied`). */
  denyOAuthRequest(id: string, csrf: string): Promise<OAuthDecision>
  /** `GET /api/oauth/apps?all=` → apps you signed in with OAuth; every person's with `all` (admins). */
  connectedApps(query?: { all?: boolean }): Promise<ConnectedApp[]>
  /** `DELETE /api/oauth/apps/:id` → 204. Its tokens stop working at once. Others' apps: admins. */
  revokeConnectedApp(id: string): Promise<void>
}

type Call = <T>(
  route: keyof typeof OAUTH_ROUTES,
  params?: Record<string, string>,
  query?: Record<string, string | number | boolean | undefined | null>,
  body?: unknown,
) => Promise<T>

/** The `OAuthApi` half of `createApiClient`. */
export function oauthMethods(call: Call): OAuthApi {
  return {
    oauthRequest: (id) => call('oauthRequest', { id }),
    approveOAuthRequest: (id, csrf) => call('approveOAuthRequest', { id }, undefined, { csrf }),
    denyOAuthRequest: (id, csrf) => call('denyOAuthRequest', { id }, undefined, { csrf }),
    connectedApps: (q = {}) => call('connectedApps', undefined, q.all ? { all: true } : undefined),
    revokeConnectedApp: (id) => call('revokeConnectedApp', { id }),
  }
}
