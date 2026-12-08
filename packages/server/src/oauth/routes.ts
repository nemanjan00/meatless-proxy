import type * as Api from '@mp/api'
import { DeniedError } from '@mp/core'
import { type Context, Hono } from 'hono'
import type { Services } from '../services.ts'
import { clientAddress, principalOf } from '../auth/guard.ts'
import { RateLimiter } from '../auth/rate-limit.ts'
import { signInUrl } from '../auth/return-to.ts'
import { jsonBody } from '../http/util.ts'
import { RESOURCE_PATHS, RESOURCE_SCOPES, type OAuthResource } from './schema.ts'
import {
  OAuthError,
  decide,
  exchangeCode,
  grantFor,
  issuerOf,
  listConnectedApps,
  pruneExpired,
  refreshTokens,
  registerClient,
  resourceUrl,
  revokeGrant,
  revokeToken,
  startAuthorization,
  viewRequest,
} from './service.ts'

/** The web UI's consent screen: `/oauth/consent?request=<id>`. */
export const CONSENT_PATH = '/oauth/consent'

export interface OAuthRoutesOptions {
  /** Requests per client address per minute, per endpoint group (tests lower it). */
  limits?: Partial<Record<'metadata' | 'register' | 'authorize' | 'token' | 'revoke', number>>
}

const DEFAULT_LIMITS = { metadata: 120, register: 20, authorize: 30, token: 120, revoke: 60 }
/** Expired requests and codes are swept at most this often. */
const PRUNE_EVERY_MS = 10 * 60_000

/** CORS for the endpoints browser-based MCP clients call: no cookies are read there, so any origin may. */
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version',
  'access-control-max-age': '600',
}

const escapeHtml = (v: string) =>
  v.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!)

/**
 * vegan's OAuth authorization server for its MCP servers (docs/spec.md "Signing in apps with OAuth"):
 * - `GET /.well-known/oauth-protected-resource[/mcp|/mcp/admin]` (RFC 9728), `GET /.well-known/oauth-authorization-server` (RFC 8414)
 * - `POST /oauth/register` (RFC 7591), `GET /oauth/authorize`, `POST /oauth/token`, `POST /oauth/revoke` (RFC 7009)
 * - `GET /api/oauth/requests/:id`, `POST /api/oauth/requests/:id/approve|deny`: the consent screen's API (signed in)
 * - `GET /api/oauth/apps`, `DELETE /api/oauth/apps/:id`: connected apps (yours; everyone's for admins)
 */
export function oauthRoutes(s: Services, opts: OAuthRoutesOptions = {}): Hono {
  const app = new Hono()
  const now = () => s.clock.now()
  const limits = { ...DEFAULT_LIMITS, ...opts.limits }
  const limiters = Object.fromEntries(Object.entries(limits).map(([k, n]) => [k, new RateLimiter(n, 60_000, now)])) as Record<
    keyof typeof DEFAULT_LIMITS,
    RateLimiter
  >
  let prunedAt = 0
  const address = (c: Context) => clientAddress(c, s.config.TRUST_PROXY)
  const origins = (c: Context) => ({ base: issuerOf(s.config, c.req.url), request: new URL(c.req.url).origin })

  /** An OAuth error body (RFC 6749 §5.2), never cached. */
  const oauthError = (c: Context, e: OAuthError) =>
    c.json({ error: e.error, error_description: e.description }, e.status as 400, { ...CORS, 'cache-control': 'no-store' })

  const limited = (c: Context, group: keyof typeof DEFAULT_LIMITS) => {
    const limiter = limiters[group]
    if (limiter.hit(address(c))) return null
    return c.json({ error: 'slow_down', error_description: 'too many requests, try again in a minute' }, 429, {
      ...CORS,
      'retry-after': String(limiter.retryAfter(address(c))),
    })
  }

  /** The token and revoke endpoints take form bodies (RFC 6749); JSON is accepted too. */
  const formBody = async (c: Context): Promise<Record<string, string | undefined>> => {
    const type = c.req.header('content-type') ?? ''
    const text = await c.req.text()
    if (text.length > 16_384) throw new OAuthError('invalid_request', 'the request body is too large')
    if (type.includes('application/json')) {
      try {
        const v = JSON.parse(text)
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object')
        return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typeof x === 'string' ? x : undefined]))
      } catch {
        throw new OAuthError('invalid_request', 'the body must be a JSON object or a form')
      }
    }
    return Object.fromEntries(new URLSearchParams(text))
  }

  // ── Metadata ─────────────────────────────────────────────────────────────

  const protectedResource = (c: Context, resource: OAuthResource) => {
    const hit = limited(c, 'metadata')
    if (hit) return hit
    const base = issuerOf(s.config, c.req.url)
    return c.json(
      {
        resource: resourceUrl(base, resource),
        authorization_servers: [base],
        scopes_supported: [RESOURCE_SCOPES[resource]],
        bearer_methods_supported: ['header'],
        resource_name: resource === 'admin' ? 'vegan (admin)' : 'vegan',
      },
      200,
      CORS,
    )
  }
  app.get('/.well-known/oauth-protected-resource', (c) => protectedResource(c, 'mcp'))
  app.get(`/.well-known/oauth-protected-resource${RESOURCE_PATHS.mcp}`, (c) => protectedResource(c, 'mcp'))
  app.get(`/.well-known/oauth-protected-resource${RESOURCE_PATHS.admin}`, (c) => protectedResource(c, 'admin'))

  app.get('/.well-known/oauth-authorization-server', (c) => {
    const hit = limited(c, 'metadata')
    if (hit) return hit
    const base = issuerOf(s.config, c.req.url)
    return c.json(
      {
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
        registration_endpoint: `${base}/oauth/register`,
        revocation_endpoint: `${base}/oauth/revoke`,
        scopes_supported: [RESOURCE_SCOPES.mcp, RESOURCE_SCOPES.admin],
        response_types_supported: ['code'],
        response_modes_supported: ['query'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        revocation_endpoint_auth_methods_supported: ['none'],
        authorization_response_iss_parameter_supported: true,
        service_documentation: `${base}/settings/agent`,
      },
      200,
      CORS,
    )
  })

  for (const path of ['/.well-known/*', '/oauth/register', '/oauth/token', '/oauth/revoke'])
    app.options(path, (c) => c.body(null, 204, CORS))

  // ── Registration ─────────────────────────────────────────────────────────

  app.post('/oauth/register', async (c) => {
    const hit = limited(c, 'register')
    if (hit) return hit
    try {
      let body: Record<string, unknown>
      try {
        body = await jsonBody(c)
      } catch {
        throw new OAuthError('invalid_client_metadata', 'the body must be a JSON object')
      }
      return c.json(await registerClient(s, body, address(c)), 201, { ...CORS, 'cache-control': 'no-store' })
    } catch (e) {
      if (e instanceof OAuthError) return oauthError(c, e)
      throw e
    }
  })

  // ── Authorization ────────────────────────────────────────────────────────

  app.get('/oauth/authorize', async (c) => {
    const hit = limited(c, 'authorize')
    if (hit) return hit
    if (now() - prunedAt > PRUNE_EVERY_MS) {
      prunedAt = now()
      void pruneExpired(s).catch(() => {})
    }
    const out = await startAuthorization(s, c.req.query(), origins(c))
    if (out.kind === 'redirect') return c.redirect(out.url, 302)
    if (out.kind === 'page')
      return c.html(
        `<!doctype html><meta charset="utf-8"><title>Can't connect this app</title><body style="font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1>Can't connect this app</h1><p>${escapeHtml(out.message)}</p></body>`,
        400,
      )
    // Signed in or not, the sign-in route sends the person on to the consent screen (signing them in first).
    return c.redirect(signInUrl(`${CONSENT_PATH}?request=${encodeURIComponent(out.request)}`), 302)
  })

  // ── Tokens ───────────────────────────────────────────────────────────────

  app.post('/oauth/token', async (c) => {
    const hit = limited(c, 'token')
    if (hit) return hit
    try {
      if (c.req.header('authorization')?.match(/^Basic /i))
        throw new OAuthError('invalid_client', 'public clients only: send client_id in the body, no secret', 401)
      const p = await formBody(c)
      const tokens =
        p.grant_type === 'authorization_code'
          ? await exchangeCode(s, p, origins(c), address(c))
          : p.grant_type === 'refresh_token'
            ? await refreshTokens(s, p, origins(c), address(c))
            : null
      if (!tokens) throw new OAuthError('unsupported_grant_type', 'grant_type must be authorization_code or refresh_token')
      return c.json(tokens, 200, { ...CORS, 'cache-control': 'no-store', pragma: 'no-cache' })
    } catch (e) {
      if (e instanceof OAuthError) return oauthError(c, e)
      throw e
    }
  })

  app.post('/oauth/revoke', async (c) => {
    const hit = limited(c, 'revoke')
    if (hit) return hit
    try {
      const p = await formBody(c)
      if (!p.token) throw new OAuthError('invalid_request', 'token is required')
      await revokeToken(s, p.token, p.client_id, address(c))
      return c.body(null, 200, CORS)
    } catch (e) {
      if (e instanceof OAuthError) return oauthError(c, e)
      throw e
    }
  })

  // ── The consent screen (signed in: the guard checks the sign-in and CSRF) ─

  app.get('/api/oauth/requests/:id', async (c) =>
    c.json(
      (await viewRequest(s, c.req.param('id'), principalOf(c), issuerOf(s.config, c.req.url))) satisfies Api.OAuthConsentRequest,
    ),
  )

  const answer = (approve: boolean) => async (c: Context) => {
    const body = await jsonBody<{ csrf?: unknown }>(c)
    const redirect = await decide(s, c.req.param('id') ?? '', principalOf(c), body.csrf, approve, {
      base: issuerOf(s.config, c.req.url),
      address: address(c),
    })
    return c.json({ redirect } satisfies Api.OAuthDecision)
  }
  app.post('/api/oauth/requests/:id/approve', answer(true))
  app.post('/api/oauth/requests/:id/deny', answer(false))

  // ── Connected apps ───────────────────────────────────────────────────────

  app.get('/api/oauth/apps', async (c) => {
    const p = principalOf(c)
    const all = c.req.query('all') === 'true'
    if (all && p.access !== 'admin') throw new DeniedError("only admins can list everyone's apps")
    return c.json((await listConnectedApps(s, all ? undefined : p.contactId)) satisfies Api.ConnectedApp[])
  })

  app.delete('/api/oauth/apps/:id', async (c) => {
    const p = principalOf(c)
    const g = await grantFor(s, c.req.param('id'), p)
    await revokeGrant(s, g.id, p.contactId, address(c))
    return c.body(null, 204)
  })

  return app
}
