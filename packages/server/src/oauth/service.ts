import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type * as Api from '@mp/api'
import { DeniedError, NotFoundError, isMpError } from '@mp/core'
import type { ContactData } from '@mp/directory'
import type { StoredRecord } from '@mp/store'
import type { Services } from '../services.ts'
import { contactForToken, hashToken, tokenSignIn } from '../tokens.ts'
import { accessOf } from '../auth/access.ts'
import type { Principal } from '../auth/guard.ts'
import {
  type OAuthAuditData,
  type OAuthClientData,
  type OAuthCodeData,
  type OAuthGrantData,
  type OAuthRequestData,
  type OAuthResource,
  type OAuthTokenData,
  RESOURCE_PATHS,
  RESOURCE_SCOPES,
  defineOAuthKinds,
} from './schema.ts'

/**
 * vegan as its own OAuth 2.1 authorization server for its MCP servers (docs/spec.md "Signing in apps with OAuth"):
 * dynamic client registration (public clients), the authorization code flow with PKCE (S256), resource indicators
 * bound into every token, short-lived access tokens and rotating refresh tokens with reuse detection.
 */

/** An access token works this long. */
export const ACCESS_TOKEN_TTL_MS = 3600_000
/** A refresh token works this long; each refresh gives a new one (and the grant lives on). */
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 3600_000
/** An authorization code works once, within this long. */
export const CODE_TTL_MS = 60_000
/** An authorization request waits this long for the person to sign in and decide. */
export const REQUEST_TTL_MS = 10 * 60_000
/** At most this many registered apps; ones nobody approved for a day are pruned first. */
export const MAX_CLIENTS = 1000
/** Apps nobody approved are pruned after this long. */
export const UNUSED_CLIENT_TTL_MS = 24 * 3600_000
export const MAX_REDIRECT_URIS = 5
/** `lastUsedAt` of a grant is written at most this often. */
const TOUCH_MS = 60_000

/** Prefixes: an access token is told apart from an API token (`mpt_`) by its own. */
export const ACCESS_PREFIX = 'mpa_'
const REFRESH_PREFIX = 'mpr_'
const CODE_PREFIX = 'mpc_'
const REQUEST_PREFIX = 'mpq_'

/**
 * Custom URI schemes of native apps (RFC 8252 §7.1) besides reverse-domain ones (`com.example.app:`): editors whose
 * MCP sign-in comes back to the app itself, such as Cursor.
 */
const NATIVE_SCHEMES = new Set(['cursor', 'vscode', 'vscode-insiders', 'windsurf', 'zed'])
/** Schemes that are never a redirect: they run code, read files or leave the app's control. */
const REFUSED_SCHEMES = new Set(['javascript', 'data', 'file', 'vbscript', 'about', 'blob', 'filesystem', 'ftp', 'ws', 'wss'])
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

/** An OAuth protocol error: `error` and `error_description` go back to the app as they are. */
export class OAuthError extends Error {
  constructor(
    readonly error: string,
    readonly description: string,
    readonly status = 400,
  ) {
    super(description)
  }
}

type Deps = Pick<Services, 'records' | 'directory' | 'clock' | 'config' | 'logger'>

const iso = (ms: number) => new Date(ms).toISOString()
const random = (prefix: string) => `${prefix}${randomBytes(32).toString('base64url')}`

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/** The authorization server's issuer and the MCP servers' base: `PUBLIC_URL`'s origin, else the request's. */
export function issuerOf(config: Services['config'], requestUrl: string): string {
  return config.PUBLIC_URL ? new URL(config.PUBLIC_URL).origin : new URL(requestUrl).origin
}

/** The MCP server's address for a resource, e.g. `https://vegan.example.com/mcp`. */
export const resourceUrl = (base: string, resource: OAuthResource) => `${base}${RESOURCE_PATHS[resource]}`

/** Where an MCP client finds a resource's metadata (RFC 9728, the path after the well-known prefix). */
export const resourceMetadataUrl = (base: string, resource: OAuthResource) =>
  `${base}/.well-known/oauth-protected-resource${RESOURCE_PATHS[resource]}`

/**
 * The `WWW-Authenticate` of a 401 from `/mcp` or `/mcp/admin` (MCP authorization, RFC 9728 §5.1): where to find
 * how to sign in. `invalid` when a token came along and didn't check out.
 */
export function wwwAuthenticate(config: Services['config'], requestUrl: string, resource: OAuthResource, invalid = false) {
  const base = issuerOf(config, requestUrl)
  return `Bearer resource_metadata="${resourceMetadataUrl(base, resource)}"${invalid ? ', error="invalid_token"' : ''}`
}

/**
 * The resource an RFC 8707 `resource` names: the MCP server at `/mcp` or `/mcp/admin` of this deployment (its
 * public origin or the one the request came to). Null for anything else.
 */
export function parseResource(value: string, origins: string[]): OAuthResource | null {
  let u: URL
  try {
    u = new URL(value)
  } catch {
    return null
  }
  if (u.search || u.hash || u.username || u.password || !origins.includes(u.origin)) return null
  const path = u.pathname.replace(/\/+$/, '')
  if (path === RESOURCE_PATHS.mcp) return 'mcp'
  if (path === RESOURCE_PATHS.admin) return 'admin'
  return null
}

/**
 * Whether an app may get answers at this address: https anywhere, http only on the loopback (a native app's local
 * listener, RFC 8252 §7.3), or a native app's own scheme (§7.1). Never a fragment or credentials. Returns why not.
 */
export function redirectUriProblem(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.length > 2000) return 'must be a URL of at most 2000 characters'
  let u: URL
  try {
    u = new URL(value)
  } catch {
    return 'is not a URL'
  }
  if (u.hash || value.includes('#')) return 'must not have a fragment'
  if (u.username || u.password) return 'must not carry credentials'
  const scheme = u.protocol.slice(0, -1).toLowerCase()
  if (scheme === 'https') return u.hostname ? null : 'needs a host'
  if (scheme === 'http')
    return LOOPBACK.has(u.hostname) ? null : 'http is only for the loopback (localhost, 127.0.0.1, [::1]): use https'
  if (REFUSED_SCHEMES.has(scheme)) return `the ${scheme}: scheme is refused`
  if (NATIVE_SCHEMES.has(scheme) || /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/.test(scheme)) return null
  return 'must be https, http on the loopback, or a native app scheme such as com.example.app:'
}

/** The host to show a person: where the code goes. */
export function redirectHost(uri: string): string {
  try {
    const u = new URL(uri)
    return u.host || `${u.protocol}//${u.pathname.split('/').filter(Boolean)[0] ?? ''}`
  } catch {
    return uri
  }
}

/** A name an app gave itself, made safe to show: one line, at most 80 characters. */
function cleanName(v: unknown): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what goes
  const name = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f​-‏‪-‮]/g, ' ').trim() : ''
  return name.slice(0, 80) || 'Unnamed app'
}

/** An audit record (and a log line): what happened to which app, for whom, by whom, from where. */
export async function audit(
  s: Deps,
  data: Pick<OAuthAuditData, 'event'> & Partial<Pick<OAuthAuditData, 'clientId' | 'contactId' | 'grantId' | 'by' | 'address'>>,
) {
  defineOAuthKinds(s.records)
  const record: OAuthAuditData = { ...data, at: s.clock.iso() }
  await s.records.create<OAuthAuditData>('oauth_audit', record).catch(() => {})
  s.logger.info(`oauth ${data.event}`, { ...data })
}

// ── Registration (RFC 7591) ───────────────────────────────────────────────

/** Registers a public client. Returns the RFC 7591 client information. */
export async function registerClient(s: Deps, body: Record<string, unknown>, address: string) {
  defineOAuthKinds(s.records)
  const uris = body.redirect_uris
  if (!Array.isArray(uris) || !uris.length || uris.length > MAX_REDIRECT_URIS)
    throw new OAuthError('invalid_redirect_uri', `redirect_uris: 1 to ${MAX_REDIRECT_URIS} URLs`)
  for (const u of uris) {
    const problem = redirectUriProblem(u)
    if (problem) throw new OAuthError('invalid_redirect_uri', `redirect_uri ${String(u).slice(0, 200)} ${problem}`)
  }
  const grants = body.grant_types
  if (grants !== undefined) {
    if (!Array.isArray(grants) || grants.some((g) => g !== 'authorization_code' && g !== 'refresh_token'))
      throw new OAuthError('invalid_client_metadata', 'grant_types: authorization_code and refresh_token only')
  }
  const types = body.response_types
  if (types !== undefined && (!Array.isArray(types) || types.some((t) => t !== 'code')))
    throw new OAuthError('invalid_client_metadata', 'response_types: code only')
  const clientUri =
    typeof body.client_uri === 'string' && redirectUriProblem(body.client_uri) === null ? body.client_uri : undefined
  await pruneClients(s)
  const count = (await s.records.query('oauth_client', { limit: 1 })).total
  if (count >= MAX_CLIENTS) throw new OAuthError('temporarily_unavailable', 'too many registered apps: try again later', 503)
  const now = s.clock.now()
  const rec = await s.records.create<OAuthClientData>('oauth_client', {
    name: cleanName(body.client_name),
    redirectUris: uris as string[],
    ...(clientUri ? { clientUri } : {}),
    createdAt: iso(now),
  })
  await audit(s, { event: 'registered', clientId: rec.id, address })
  // Public clients: whatever authentication the app asked for, it gets none (and PKCE); RFC 7591 §3.2.1 returns what was registered.
  return {
    client_id: rec.id,
    client_id_issued_at: Math.floor(now / 1000),
    client_name: rec.data.name,
    redirect_uris: rec.data.redirectUris,
    ...(clientUri ? { client_uri: clientUri } : {}),
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  }
}

/** Apps nobody approved within a day are deleted (registration is open, so they would pile up). */
async function pruneClients(s: Deps) {
  const before = iso(s.clock.now() - UNUSED_CLIENT_TTL_MS)
  const stale = await s.records.query<OAuthClientData>('oauth_client', {
    where: [
      { field: 'grantedAt', op: 'exists', value: false },
      { field: 'createdAt', op: 'lt', value: before },
    ],
    limit: 200,
  })
  for (const c of stale.items) await s.records.delete('oauth_client', c.id).catch(() => {})
}

async function clientOf(s: Deps, id: string): Promise<StoredRecord<OAuthClientData> | null> {
  defineOAuthKinds(s.records)
  if (!id || !/^ocl_[A-Za-z0-9_-]+$/.test(id)) return null
  return (await s.records.get<OAuthClientData>('oauth_client', id)) as StoredRecord<OAuthClientData> | null
}

// ── Authorization ─────────────────────────────────────────────────────────

/** What `/oauth/authorize` does next. */
export type AuthorizeOutcome =
  /** The client or its redirect URI can't be trusted: show the error, never redirect (no open redirects). */
  | { kind: 'page'; message: string }
  /** An error the app should hear about, at its (registered, exact) redirect URI. */
  | { kind: 'redirect'; url: string }
  /** Sign in and decide: the consent screen for this request. */
  | { kind: 'consent'; request: string }

/** An error response at the app's redirect URI (RFC 6749 §4.1.2.1, with `iss`, RFC 9207). */
function errorRedirect(redirectUri: string, base: string, error: string, description: string, state?: string) {
  const u = new URL(redirectUri)
  u.searchParams.set('error', error)
  u.searchParams.set('error_description', description)
  if (state) u.searchParams.set('state', state)
  u.searchParams.set('iss', base)
  return u.toString()
}

/** Checks an authorization request and stores it for the consent screen. */
export async function startAuthorization(
  s: Deps,
  q: Record<string, string | undefined>,
  origins: { base: string; request: string },
): Promise<AuthorizeOutcome> {
  defineOAuthKinds(s.records)
  const client = await clientOf(s, q.client_id ?? '')
  if (!client) return { kind: 'page', message: 'This app is not registered here (unknown client_id). Add it again from the app.' }
  const redirectUri = q.redirect_uri ?? ''
  // Exact match only: a redirect URI that differs by a character is another address.
  if (!redirectUri || !client.data.redirectUris.includes(redirectUri))
    return { kind: 'page', message: "The app's redirect_uri is not one it registered. Nothing was sent to it." }
  const fail = (error: string, description: string) =>
    ({ kind: 'redirect', url: errorRedirect(redirectUri, origins.base, error, description, q.state) }) as const
  if (q.response_type !== 'code') return fail('unsupported_response_type', 'response_type must be code')
  if (!q.code_challenge) return fail('invalid_request', 'PKCE is required: send code_challenge with code_challenge_method=S256')
  if (q.code_challenge_method !== 'S256') return fail('invalid_request', 'code_challenge_method must be S256')
  if (!/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge)) return fail('invalid_request', 'code_challenge must be a base64url SHA-256')
  if (q.state !== undefined && q.state.length > 1000) return fail('invalid_request', 'state is too long')
  const scopes = (q.scope ?? '').split(/\s+/).filter(Boolean)
  let resource: OAuthResource
  if (q.resource) {
    const r = parseResource(q.resource, [origins.base, origins.request])
    if (!r)
      return fail(
        'invalid_target',
        `resource must be ${resourceUrl(origins.base, 'mcp')} or ${resourceUrl(origins.base, 'admin')}`,
      )
    resource = r
  } else resource = scopes.includes(RESOURCE_SCOPES.admin) ? 'admin' : 'mcp'
  if (resource === 'mcp' && scopes.includes(RESOURCE_SCOPES.admin))
    return fail('invalid_scope', `${RESOURCE_SCOPES.admin} is for the resource ${resourceUrl(origins.base, 'admin')}`)
  const token = random(REQUEST_PREFIX)
  const now = s.clock.now()
  await s.records.create<OAuthRequestData>(
    'oauth_request',
    {
      clientId: client.id,
      redirectUri,
      codeChallenge: q.code_challenge,
      resource,
      ...(q.state ? { state: q.state } : {}),
      csrf: randomBytes(24).toString('base64url'),
      createdAt: iso(now),
      expiresAt: iso(now + REQUEST_TTL_MS),
    },
    { key: hashToken(token) },
  )
  return { kind: 'consent', request: token }
}

/** A pending request, for this person only. The first person to open it owns it. 404 otherwise. */
async function requestFor(s: Deps, token: string, p: Principal): Promise<StoredRecord<OAuthRequestData>> {
  defineOAuthKinds(s.records)
  const rec = token.startsWith(REQUEST_PREFIX)
    ? ((await s.records.getByKey<OAuthRequestData>('oauth_request', hashToken(token))) as StoredRecord<OAuthRequestData> | null)
    : null
  if (!rec || rec.data.decidedAt || Date.parse(rec.data.expiresAt) <= s.clock.now())
    throw new NotFoundError('sign-in request (it expired or was already answered: start again from the app)', 'request')
  if (rec.data.contactId) {
    if (rec.data.contactId !== p.contactId) throw new NotFoundError('sign-in request', 'request')
    return rec
  }
  try {
    return (await s.records.update<OAuthRequestData>(
      'oauth_request',
      rec.id,
      { contactId: p.contactId },
      { expectedVersion: rec.version },
    )) as StoredRecord<OAuthRequestData>
  } catch (e) {
    if (isMpError(e, 'conflict')) return requestFor(s, token, p)
    throw e
  }
}

/** Why this person may not approve the request, if they may not. */
function refusalOf(p: Principal, resource: OAuthResource): string | undefined {
  if (p.access === 'guest') return "Guests can't connect apps: ask an admin for an access."
  if (resource === 'admin' && p.access !== 'admin')
    return `Only admins can connect apps to the admin MCP server: you are a ${p.access}.`
  return undefined
}

/** What the consent screen shows. */
export async function viewRequest(s: Deps, token: string, p: Principal, base: string): Promise<Api.OAuthConsentRequest> {
  const rec = await requestFor(s, token, p)
  const client = await clientOf(s, rec.data.clientId)
  if (!client) throw new NotFoundError('app', rec.data.clientId)
  const refusal = refusalOf(p, rec.data.resource)
  return {
    id: token,
    client: { id: client.id, name: client.data.name, ...(client.data.clientUri ? { uri: client.data.clientUri } : {}) },
    redirectUri: rec.data.redirectUri,
    redirectHost: redirectHost(rec.data.redirectUri),
    resource: rec.data.resource,
    resourceUrl: resourceUrl(base, rec.data.resource),
    expiresAt: rec.data.expiresAt,
    csrf: rec.data.csrf,
    ...(refusal ? { refusal } : {}),
  }
}

/**
 * The person's answer. Approving needs a web sign-in (not a token: a script can't approve an app for someone), the
 * request's CSRF value, and the access the resource needs. Returns where to send the browser.
 */
export async function decide(
  s: Deps,
  token: string,
  p: Principal,
  csrf: unknown,
  approve: boolean,
  meta: { base: string; address: string },
): Promise<string> {
  const rec = await requestFor(s, token, p)
  if (typeof csrf !== 'string' || !safeEqual(csrf, rec.data.csrf))
    throw new DeniedError('this sign-in request was not opened here')
  if (p.via !== 'session') throw new DeniedError('apps are approved in the web UI, by a signed-in person')
  const refusal = approve ? refusalOf(p, rec.data.resource) : undefined
  if (refusal) throw new DeniedError(refusal)
  try {
    await s.records.update<OAuthRequestData>(
      'oauth_request',
      rec.id,
      { decidedAt: s.clock.iso() },
      { expectedVersion: rec.version },
    )
  } catch (e) {
    if (isMpError(e, 'conflict')) throw new NotFoundError('sign-in request (it was already answered)', 'request')
    throw e
  }
  const { clientId, redirectUri, state } = rec.data
  if (!approve) {
    await audit(s, { event: 'denied', clientId, contactId: p.contactId, address: meta.address })
    return errorRedirect(redirectUri, meta.base, 'access_denied', 'the person declined', state)
  }
  const code = random(CODE_PREFIX)
  const now = s.clock.now()
  await s.records.create<OAuthCodeData>(
    'oauth_code',
    {
      clientId,
      contactId: p.contactId,
      redirectUri,
      codeChallenge: rec.data.codeChallenge,
      resource: rec.data.resource,
      createdAt: iso(now),
      expiresAt: iso(now + CODE_TTL_MS),
    },
    { key: hashToken(code) },
  )
  await audit(s, { event: 'approved', clientId, contactId: p.contactId, address: meta.address })
  const u = new URL(redirectUri)
  u.searchParams.set('code', code)
  if (state) u.searchParams.set('state', state)
  u.searchParams.set('iss', meta.base)
  return u.toString()
}

// ── Tokens ────────────────────────────────────────────────────────────────

export interface TokenResponse {
  access_token: string
  token_type: 'Bearer'
  expires_in: number
  refresh_token: string
  scope: string
}

/** Whether the contact may still hold this grant: still here, with an access, and an admin for `/mcp/admin`. */
async function mayHold(s: Deps, contactId: string, resource: OAuthResource): Promise<boolean> {
  const access = accessOf((await s.directory.contacts.get(contactId)) as StoredRecord<ContactData> | null)
  return !!access && (resource !== 'admin' || access === 'admin')
}

async function issue(s: Deps, grant: StoredRecord<OAuthGrantData>): Promise<TokenResponse> {
  const now = s.clock.now()
  const access = random(ACCESS_PREFIX)
  const refresh = random(REFRESH_PREFIX)
  await s.records.create<OAuthTokenData>(
    'oauth_token',
    { grantId: grant.id, type: 'access', createdAt: iso(now), expiresAt: iso(now + ACCESS_TOKEN_TTL_MS) },
    { key: hashToken(access) },
  )
  await s.records.create<OAuthTokenData>(
    'oauth_token',
    { grantId: grant.id, type: 'refresh', createdAt: iso(now), expiresAt: iso(now + REFRESH_TOKEN_TTL_MS) },
    { key: hashToken(refresh) },
  )
  await s.records.update<OAuthGrantData>('oauth_grant', grant.id, { expiresAt: iso(now + REFRESH_TOKEN_TTL_MS) })
  return {
    access_token: access,
    token_type: 'Bearer',
    expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
    refresh_token: refresh,
    scope: RESOURCE_SCOPES[grant.data.resource],
  }
}

/** Revokes a grant: every token of it stops working at once (idempotent). */
export async function revokeGrant(s: Deps, id: string, by: string, address?: string): Promise<void> {
  defineOAuthKinds(s.records)
  const g = await s.records.get<OAuthGrantData>('oauth_grant', id)
  if (!g || g.data.revokedAt) return
  await s.records.update<OAuthGrantData>('oauth_grant', id, { revokedAt: s.clock.iso(), revokedBy: by })
  await audit(s, {
    event: 'revoked',
    clientId: g.data.clientId,
    contactId: g.data.contactId,
    grantId: id,
    by,
    ...(address ? { address } : {}),
  })
}

/** Every app a person connected (on deactivation). */
export async function revokeGrantsOf(s: Deps, contactId: string, by: string): Promise<void> {
  defineOAuthKinds(s.records)
  const page = await s.records.query<OAuthGrantData>('oauth_grant', { where: { contactId }, limit: 10_000 })
  for (const g of page.items) if (!g.data.revokedAt) await revokeGrant(s, g.id, by)
}

/** `grant_type=authorization_code`: a code, once, with its PKCE verifier, by the client it was for. */
export async function exchangeCode(
  s: Deps,
  p: Record<string, string | undefined>,
  origins: { base: string; request: string },
  address: string,
): Promise<TokenResponse> {
  defineOAuthKinds(s.records)
  const code = p.code ?? ''
  const rec = code.startsWith(CODE_PREFIX)
    ? ((await s.records.getByKey<OAuthCodeData>('oauth_code', hashToken(code))) as StoredRecord<OAuthCodeData> | null)
    : null
  if (!rec) throw new OAuthError('invalid_grant', 'unknown authorization code')
  if (rec.data.usedAt) {
    // A replayed code: whoever has it shouldn't, so what it gave is taken back too (RFC 6749 §4.1.2).
    if (rec.data.grantId) await revokeGrant(s, rec.data.grantId, 'reuse', address)
    await audit(s, { event: 'code_reuse', clientId: rec.data.clientId, contactId: rec.data.contactId, address })
    throw new OAuthError('invalid_grant', 'the authorization code was already used')
  }
  if (Date.parse(rec.data.expiresAt) <= s.clock.now()) throw new OAuthError('invalid_grant', 'the authorization code expired')
  if (!p.client_id || p.client_id !== rec.data.clientId)
    throw new OAuthError('invalid_grant', 'the code was issued to another client')
  if (!p.redirect_uri || p.redirect_uri !== rec.data.redirectUri)
    throw new OAuthError('invalid_grant', 'redirect_uri does not match')
  const verifier = p.code_verifier ?? ''
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) throw new OAuthError('invalid_grant', 'code_verifier is missing or malformed')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  if (!safeEqual(challenge, rec.data.codeChallenge)) throw new OAuthError('invalid_grant', 'code_verifier does not match')
  if (p.resource && parseResource(p.resource, [origins.base, origins.request]) !== rec.data.resource)
    throw new OAuthError('invalid_target', 'resource does not match the authorization')
  let used: StoredRecord<OAuthCodeData>
  try {
    used = (await s.records.update<OAuthCodeData>(
      'oauth_code',
      rec.id,
      { usedAt: s.clock.iso() },
      { expectedVersion: rec.version },
    )) as StoredRecord<OAuthCodeData>
  } catch (e) {
    if (isMpError(e, 'conflict')) throw new OAuthError('invalid_grant', 'the authorization code was already used')
    throw e
  }
  if (!(await mayHold(s, rec.data.contactId, rec.data.resource)))
    throw new OAuthError('invalid_grant', 'the person may no longer sign in')
  const now = s.clock.now()
  const grant = (await s.records.create<OAuthGrantData>('oauth_grant', {
    clientId: rec.data.clientId,
    contactId: rec.data.contactId,
    resource: rec.data.resource,
    createdAt: iso(now),
    expiresAt: iso(now + REFRESH_TOKEN_TTL_MS),
  })) as StoredRecord<OAuthGrantData>
  await s.records.update<OAuthCodeData>('oauth_code', used.id, { grantId: grant.id })
  const client = await clientOf(s, rec.data.clientId)
  if (client && !client.data.grantedAt)
    await s.records.update<OAuthClientData>('oauth_client', client.id, { grantedAt: iso(now) })
  return issue(s, grant)
}

/**
 * `grant_type=refresh_token`: a new access and refresh token for an unused refresh token. A refresh token used a
 * second time means it leaked: the whole grant is revoked (OAuth 2.1 §4.3.1).
 */
export async function refreshTokens(
  s: Deps,
  p: Record<string, string | undefined>,
  origins: { base: string; request: string },
  address: string,
): Promise<TokenResponse> {
  defineOAuthKinds(s.records)
  const token = p.refresh_token ?? ''
  const rec = token.startsWith(REFRESH_PREFIX)
    ? ((await s.records.getByKey<OAuthTokenData>('oauth_token', hashToken(token))) as StoredRecord<OAuthTokenData> | null)
    : null
  if (rec?.data.type !== 'refresh') throw new OAuthError('invalid_grant', 'unknown refresh token')
  const grant = (await s.records.get<OAuthGrantData>('oauth_grant', rec.data.grantId)) as StoredRecord<OAuthGrantData> | null
  if (!grant || grant.data.revokedAt) throw new OAuthError('invalid_grant', 'the app was disconnected: sign in again')
  if (!p.client_id || p.client_id !== grant.data.clientId)
    throw new OAuthError('invalid_grant', 'the token was issued to another client')
  const reuse = async () => {
    await revokeGrant(s, grant.id, 'reuse', address)
    await audit(s, {
      event: 'refresh_reuse',
      clientId: grant.data.clientId,
      contactId: grant.data.contactId,
      grantId: grant.id,
      address,
    })
    return new OAuthError('invalid_grant', 'the refresh token was already used: the app was disconnected, sign in again')
  }
  if (rec.data.usedAt || rec.data.revokedAt) throw await reuse()
  if (Date.parse(rec.data.expiresAt) <= s.clock.now())
    throw new OAuthError('invalid_grant', 'the refresh token expired: sign in again')
  if (p.resource && parseResource(p.resource, [origins.base, origins.request]) !== grant.data.resource)
    throw new OAuthError('invalid_target', 'resource does not match the authorization')
  try {
    await s.records.update<OAuthTokenData>('oauth_token', rec.id, { usedAt: s.clock.iso() }, { expectedVersion: rec.version })
  } catch (e) {
    if (isMpError(e, 'conflict')) throw await reuse()
    throw e
  }
  if (!(await mayHold(s, grant.data.contactId, grant.data.resource))) {
    await revokeGrant(s, grant.id, 'access', address)
    throw new OAuthError('invalid_grant', 'the person may no longer sign in')
  }
  await pruneTokens(s, grant.id)
  return issue(s, grant)
}

/** A grant's expired tokens go (a used refresh token stays until it expires: replaying it is how a leak shows). */
async function pruneTokens(s: Deps, grantId: string) {
  const page = await s.records.query<OAuthTokenData>('oauth_token', {
    where: [
      { field: 'grantId', op: 'eq', value: grantId },
      { field: 'expiresAt', op: 'lt', value: s.clock.iso() },
    ],
    limit: 500,
  })
  for (const t of page.items) await s.records.delete('oauth_token', t.id).catch(() => {})
}

/** Expired requests and codes go, now and then (they are worthless once expired). */
export async function pruneExpired(s: Deps) {
  defineOAuthKinds(s.records)
  const before = iso(s.clock.now() - 3600_000)
  for (const kind of ['oauth_request', 'oauth_code']) {
    const page = await s.records.query(kind, { where: [{ field: 'expiresAt', op: 'lt', value: before }], limit: 500 })
    for (const r of page.items) await s.records.delete(kind, r.id).catch(() => {})
  }
}

/**
 * RFC 7009: the app revokes a token. A refresh token disconnects the app (the grant); an access token stops working.
 * Unknown tokens and other apps' tokens are ignored (the answer is the same).
 */
export async function revokeToken(s: Deps, token: string, clientId: string | undefined, address: string): Promise<void> {
  defineOAuthKinds(s.records)
  if (!token.startsWith(ACCESS_PREFIX) && !token.startsWith(REFRESH_PREFIX)) return
  const rec = (await s.records.getByKey<OAuthTokenData>('oauth_token', hashToken(token))) as StoredRecord<OAuthTokenData> | null
  if (!rec) return
  const grant = await s.records.get<OAuthGrantData>('oauth_grant', rec.data.grantId)
  if (!grant || grant.data.clientId !== clientId) return
  if (rec.data.type === 'refresh') await revokeGrant(s, grant.id, 'client', address)
  else if (!rec.data.revokedAt) await s.records.update<OAuthTokenData>('oauth_token', rec.id, { revokedAt: s.clock.iso() })
}

/**
 * The person behind an OAuth access token on one MCP server: the token must be for that resource (a token for `/mcp`
 * doesn't open `/mcp/admin`, nor the other way round), unexpired, of a grant still in force, and its person may still
 * sign in. Null otherwise.
 */
export async function verifyAccessToken(
  s: Pick<Services, 'records' | 'directory' | 'clock'>,
  token: string,
  resource: OAuthResource,
): Promise<{ contactId: string; grantId: string } | null> {
  defineOAuthKinds(s.records)
  if (!token.startsWith(ACCESS_PREFIX)) return null
  const rec = (await s.records.getByKey<OAuthTokenData>('oauth_token', hashToken(token))) as StoredRecord<OAuthTokenData> | null
  const now = s.clock.now()
  if (rec?.data.type !== 'access' || rec.data.revokedAt || Date.parse(rec.data.expiresAt) <= now) return null
  const grant = (await s.records.get<OAuthGrantData>('oauth_grant', rec.data.grantId)) as StoredRecord<OAuthGrantData> | null
  if (!grant || grant.data.revokedAt || grant.data.resource !== resource) return null
  if (!accessOf((await s.directory.contacts.get(grant.data.contactId)) as StoredRecord<ContactData> | null)) return null
  if (!grant.data.lastUsedAt || now - Date.parse(grant.data.lastUsedAt) >= TOUCH_MS)
    await s.records
      .update<OAuthGrantData>('oauth_grant', grant.id, { lastUsedAt: iso(now) }, { expectedVersion: grant.version })
      .catch(() => {})
  return { contactId: grant.data.contactId, grantId: grant.id }
}

// ── Connected apps ────────────────────────────────────────────────────────

/** The apps in force (not revoked, not expired), newest first: one person's, or everyone's. */
export async function listConnectedApps(s: Deps, contactId?: string): Promise<Api.ConnectedApp[]> {
  defineOAuthKinds(s.records)
  const page = await s.records.query<OAuthGrantData>('oauth_grant', {
    where: [
      { field: 'revokedAt', op: 'exists', value: false },
      { field: 'expiresAt', op: 'gt', value: s.clock.iso() },
      ...(contactId ? [{ field: 'contactId', op: 'eq' as const, value: contactId }] : []),
    ],
    orderBy: { field: 'createdAt', dir: 'desc' },
    limit: 500,
  })
  const clients = new Map<string, StoredRecord<OAuthClientData> | null>()
  const names = new Map<string, string | undefined>()
  const out: Api.ConnectedApp[] = []
  for (const g of page.items as StoredRecord<OAuthGrantData>[]) {
    if (!clients.has(g.data.clientId)) clients.set(g.data.clientId, await clientOf(s, g.data.clientId))
    if (!names.has(g.data.contactId)) names.set(g.data.contactId, (await s.directory.contacts.get(g.data.contactId))?.data.name)
    const client = clients.get(g.data.clientId)
    const contactName = names.get(g.data.contactId)
    out.push({
      id: g.id,
      clientId: g.data.clientId,
      clientName: client?.data.name ?? 'Removed app',
      redirectHost: client ? redirectHost(client.data.redirectUris[0] ?? '') : '',
      resource: g.data.resource,
      contactId: g.data.contactId,
      ...(contactName ? { contactName } : {}),
      createdAt: g.data.createdAt,
      ...(g.data.lastUsedAt ? { lastUsedAt: g.data.lastUsedAt } : {}),
    })
  }
  return out
}

/** A grant, for the person it belongs to or an admin. 404 for anyone else. */
export async function grantFor(s: Deps, id: string, p: Principal): Promise<StoredRecord<OAuthGrantData>> {
  defineOAuthKinds(s.records)
  const g = (await s.records.get<OAuthGrantData>('oauth_grant', id)) as StoredRecord<OAuthGrantData> | null
  if (!g || (g.data.contactId !== p.contactId && p.access !== 'admin')) throw new NotFoundError('connected app', id)
  return g
}

/**
 * The person behind a bearer token on `/mcp` or `/mcp/admin`: an OAuth access token for that resource, or an API
 * token (which works on both). Null when it doesn't check out.
 */
/**
 * The person a bearer token signs in, and the sign-in itself: the OAuth grant (it outlives its rotating access
 * tokens) or the API token's record. Stable across reconnects and restarts.
 */
export async function signInForBearer(
  s: Pick<Services, 'records' | 'directory' | 'clock'>,
  token: string,
  resource: OAuthResource,
): Promise<{ contactId: string; signIn: string } | null> {
  if (token.startsWith(ACCESS_PREFIX)) {
    const v = await verifyAccessToken(s, token, resource)
    return v ? { contactId: v.contactId, signIn: v.grantId } : null
  }
  return tokenSignIn(s.records, token)
}

export async function contactForBearer(
  s: Pick<Services, 'records' | 'directory' | 'clock'>,
  token: string,
  resource: OAuthResource,
): Promise<string | null> {
  if (token.startsWith(ACCESS_PREFIX)) return (await verifyAccessToken(s, token, resource))?.contactId ?? null
  return contactForToken(s.records, token)
}
