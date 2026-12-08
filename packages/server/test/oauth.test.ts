import { createHash, randomBytes } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mayOpenShared } from '../src/auth/shared.ts'
import { createAuthSession } from '../src/auth/sessions.ts'
import { verifyAccessToken } from '../src/oauth/index.ts'
import { redirectUriProblem } from '../src/oauth/service.ts'
import { createMcpToken } from '../src/tokens.ts'
import { adminOf, signIn, testApp, type TestApp } from './helpers.ts'

/**
 * vegan as an OAuth authorization server for its MCP servers (docs/spec.md "Signing in apps with OAuth"): an app
 * registers, the person signs in and approves it, the app gets tokens bound to /mcp or /mcp/admin.
 */

const REDIRECT = 'https://app.example.com/oauth/callback'

let t: TestApp & { port: number | null }
let base: string
let anaId: string
let ana: Record<string, string>
let adminId: string
let admin: Record<string, string>

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

const http = (path: string, init: RequestInit = {}) => fetch(`${base}${path}`, { redirect: 'manual', ...init })
const json = async (path: string, init: RequestInit = {}) => {
  const res = await http(path, init)
  const text = await res.text()
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : undefined }
}
const form = (path: string, body: Record<string, string>) =>
  json(path, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
  })

async function register(body: Record<string, unknown> = {}) {
  return json('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Test App', redirect_uris: [REDIRECT], ...body }),
  })
}

/** `GET /oauth/authorize`: where it sends the browser. */
async function authorize(params: Record<string, string>, headers: Record<string, string> = {}) {
  const res = await http(`/oauth/authorize?${new URLSearchParams(params)}`, { headers })
  return { status: res.status, location: res.headers.get('location'), text: await res.text() }
}

/** The consent request id the authorize redirect leads to (through /auth/signin, signed in already). */
async function requestId(location: string, headers: Record<string, string>) {
  expect(location.startsWith('/auth/signin?next=')).toBe(true)
  const res = await http(location, { headers })
  const to = res.headers.get('location') ?? ''
  expect(to.startsWith('/oauth/consent?request=')).toBe(true)
  return new URL(to, base).searchParams.get('request')!
}

interface Flow {
  clientId: string
  verifier: string
  code: string
}

/** Register → authorize → sign in → consent → code. */
async function approve(
  who: Record<string, string>,
  opts: { resource?: string; clientId?: string; state?: string } = {},
): Promise<Flow> {
  const clientId = opts.clientId ?? (await register()).body.client_id
  const { verifier, challenge } = pkce()
  const a = await authorize({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: opts.state ?? 'st-1',
    resource: opts.resource ?? `${base}/mcp`,
  })
  expect(a.status).toBe(302)
  const id = await requestId(a.location!, who)
  const view = await json(`/api/oauth/requests/${id}`, { headers: who })
  expect(view.status).toBe(200)
  const ok = await json(`/api/oauth/requests/${id}/approve`, {
    method: 'POST',
    headers: { ...who, 'content-type': 'application/json' },
    body: JSON.stringify({ csrf: view.body.csrf }),
  })
  expect(ok.status).toBe(200)
  const back = new URL(ok.body.redirect)
  expect(`${back.origin}${back.pathname}`).toBe(REDIRECT)
  expect(back.searchParams.get('state')).toBe(opts.state ?? 'st-1')
  expect(back.searchParams.get('iss')).toBe(base)
  return { clientId, verifier, code: back.searchParams.get('code')! }
}

const exchange = (f: Flow, extra: Record<string, string> = {}) =>
  form('/oauth/token', {
    grant_type: 'authorization_code',
    code: f.code,
    client_id: f.clientId,
    redirect_uri: REDIRECT,
    code_verifier: f.verifier,
    ...extra,
  })

const initialize = (path: string, token: string | null) =>
  http(path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'x', version: '0' } },
    }),
  })

beforeAll(async () => {
  t = await testApp({ http: true, workers: false, overrides: { oauth: { limits: { register: 1000, token: 1000 } } } })
  base = `http://127.0.0.1:${t.port}`
  const s = t.a.services
  anaId = (await s.directory.contacts.create({ name: 'Ana Example', kind: 'person', access: 'member' })).id
  ana = await signIn(t.a, anaId, { via: 'cookie' })
  adminId = await adminOf(t.a)
  admin = await signIn(t.a, adminId, { via: 'cookie', access: 'admin' })
})
afterAll(async () => {
  await t.close()
})

describe('metadata', () => {
  it('describes /mcp and /mcp/admin as protected resources, and vegan as their authorization server', async () => {
    const mcp = await json('/.well-known/oauth-protected-resource/mcp')
    expect(mcp.status).toBe(200)
    expect(mcp.body).toMatchObject({ resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: ['mcp'] })
    expect(mcp.headers.get('access-control-allow-origin')).toBe('*')
    expect((await json('/.well-known/oauth-protected-resource')).body.resource).toBe(`${base}/mcp`)
    const adm = await json('/.well-known/oauth-protected-resource/mcp/admin')
    expect(adm.body).toMatchObject({ resource: `${base}/mcp/admin`, scopes_supported: ['mcp:admin'] })
    const as = await json('/.well-known/oauth-authorization-server')
    expect(as.body).toMatchObject({
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      revocation_endpoint: `${base}/oauth/revoke`,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
    })
    expect((await http('/oauth/token', { method: 'OPTIONS' })).status).toBe(204)
  })

  it('answers 401 from /mcp and /mcp/admin with where to sign in', async () => {
    const none = await initialize('/mcp', null)
    expect(none.status).toBe(401)
    expect(none.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
    )
    const bad = await initialize('/mcp', 'mpa_nope')
    expect(bad.headers.get('www-authenticate')).toContain('error="invalid_token"')
    const adm = await initialize('/mcp/admin', null)
    expect(adm.status).toBe(401)
    expect(adm.headers.get('www-authenticate')).toContain('/.well-known/oauth-protected-resource/mcp/admin')
  })
})

describe('registration', () => {
  it('registers public clients only, with safe redirect URIs', async () => {
    const r = await register({ token_endpoint_auth_method: 'client_secret_post', client_name: 'Evil‮App\nName' })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ token_endpoint_auth_method: 'none', redirect_uris: [REDIRECT], response_types: ['code'] })
    expect(r.body.client_secret).toBeUndefined()
    expect(r.body.client_name).toBe('Evil App Name')
    for (const bad of [
      'http://app.example.com/cb',
      'javascript:alert(1)',
      'https://app.example.com/cb#frag',
      'https://user:pw@app.example.com/cb',
      'data:text/html,hi',
      'not a url',
    ]) {
      const res = await register({ redirect_uris: [bad] })
      expect(res.status, bad).toBe(400)
      expect(res.body.error).toBe('invalid_redirect_uri')
    }
    expect((await register({ redirect_uris: [] })).status).toBe(400)
    expect((await register({ grant_types: ['client_credentials'] })).body.error).toBe('invalid_client_metadata')
    // Native apps: the loopback over http (Claude Code), and an editor's own scheme (Cursor).
    expect(redirectUriProblem('http://localhost:33418/callback')).toBeNull()
    expect(redirectUriProblem('http://127.0.0.1:5000/cb')).toBeNull()
    expect(redirectUriProblem('cursor://anysphere.cursor-retrieval/oauth/callback')).toBeNull()
    expect(redirectUriProblem('com.example.app:/cb')).toBeNull()
    expect(redirectUriProblem('https://claude.ai/api/mcp/auth_callback')).toBeNull()
    expect(redirectUriProblem('myapp://cb')).not.toBeNull()
  })

  it('is rate limited per address', async () => {
    const limited = await testApp({ http: true, workers: false, overrides: { oauth: { limits: { register: 2 } } } })
    try {
      const reg = () =>
        fetch(`http://127.0.0.1:${limited.port}/oauth/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ redirect_uris: [REDIRECT] }),
        })
      expect((await reg()).status).toBe(201)
      expect((await reg()).status).toBe(201)
      const third = await reg()
      expect(third.status).toBe(429)
      expect(third.headers.get('retry-after')).toBeTruthy()
    } finally {
      await limited.close()
    }
  })
})

describe('the whole flow', () => {
  it('register → authorize → consent → token → /mcp → refresh → revoke', async () => {
    const f = await approve(ana)
    const tok = await exchange(f)
    expect(tok.status).toBe(200)
    expect(tok.headers.get('cache-control')).toBe('no-store')
    expect(tok.body).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'mcp' })
    expect(tok.body.access_token.startsWith('mpa_')).toBe(true)

    // The MCP server reads as Ana.
    const client = new Client({ name: 'oauth-test', version: '0.0.0' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${tok.body.access_token}` } },
      }),
    )
    expect((await client.listTools()).tools.length).toBeGreaterThan(3)
    await client.close()

    // Tokens are stored hashed: neither appears in any record.
    const stored = JSON.stringify((await t.a.services.records.query('oauth_token', { limit: 1000 })).items)
    expect(stored).not.toContain(tok.body.access_token)
    expect(stored).not.toContain(tok.body.refresh_token)

    // It's an app Ana connected, with its last use.
    const apps = await json('/api/oauth/apps', { headers: ana })
    const mine = apps.body.find((x: any) => x.clientId === f.clientId)
    expect(mine).toMatchObject({ clientName: 'Test App', redirectHost: 'app.example.com', resource: 'mcp', contactId: anaId })
    expect(mine.lastUsedAt).toBeTruthy()

    // Refresh: a new pair; the old access token still works until it expires.
    const r1 = await form('/oauth/token', {
      grant_type: 'refresh_token',
      refresh_token: tok.body.refresh_token,
      client_id: f.clientId,
    })
    expect(r1.status).toBe(200)
    expect(r1.body.refresh_token).not.toBe(tok.body.refresh_token)
    expect((await initialize('/mcp', r1.body.access_token)).status).toBe(200)

    // Another client can't use the refresh token.
    const other = (await register()).body.client_id
    const wrong = await form('/oauth/token', {
      grant_type: 'refresh_token',
      refresh_token: r1.body.refresh_token,
      client_id: other,
    })
    expect(wrong.body.error).toBe('invalid_grant')

    // The app revokes its refresh token: the app is disconnected, every token of it stops working.
    const rv = await form('/oauth/revoke', { token: r1.body.refresh_token, client_id: f.clientId })
    expect(rv.status).toBe(200)
    expect((await initialize('/mcp', r1.body.access_token)).status).toBe(401)
    expect((await json('/api/oauth/apps', { headers: ana })).body.some((x: any) => x.clientId === f.clientId)).toBe(false)
    const audit = (await t.a.services.records.query('oauth_audit', { where: { clientId: f.clientId }, limit: 50 })).items
    expect(audit.map((x: any) => x.data.event).sort()).toEqual(['approved', 'registered', 'revoked'])
  })

  it('works with the MCP SDK’s own OAuth client (as Claude Code uses it): discovery, registration, PKCE, resource', async () => {
    const saved: Record<string, any> = {}
    let redirectedTo: URL | null = null
    const provider: OAuthClientProvider = {
      get redirectUrl() {
        return 'http://localhost:33418/callback'
      },
      get clientMetadata() {
        return { client_name: 'Claude Code (test)', redirect_uris: ['http://localhost:33418/callback'] }
      },
      clientInformation: () => saved.client,
      saveClientInformation: (c) => {
        saved.client = c
      },
      tokens: () => saved.tokens,
      saveTokens: (x) => {
        saved.tokens = x
      },
      redirectToAuthorization: (u) => {
        redirectedTo = u
      },
      saveCodeVerifier: (v) => {
        saved.verifier = v
      },
      codeVerifier: () => saved.verifier,
    }
    const url = new URL(`${base}/mcp`)
    const first = new StreamableHTTPClientTransport(url, { authProvider: provider })
    await expect(new Client({ name: 'cc', version: '0' }).connect(first)).rejects.toThrow()
    expect(redirectedTo).not.toBeNull()
    const auth = redirectedTo! as URL
    expect(auth.searchParams.get('resource')).toBe(`${base}/mcp`)
    expect(auth.searchParams.get('code_challenge_method')).toBe('S256')
    // The person's part, in the browser.
    const a = await http(`${auth.pathname}${auth.search}`)
    const id = await requestId(a.headers.get('location')!, ana)
    const view = await json(`/api/oauth/requests/${id}`, { headers: ana })
    expect(view.body).toMatchObject({ client: { name: 'Claude Code (test)' }, redirectHost: 'localhost:33418', resource: 'mcp' })
    const ok = await json(`/api/oauth/requests/${id}/approve`, {
      method: 'POST',
      headers: { ...ana, 'content-type': 'application/json' },
      body: JSON.stringify({ csrf: view.body.csrf }),
    })
    const code = new URL(ok.body.redirect).searchParams.get('code')!
    await first.finishAuth(code)
    expect(saved.tokens.access_token).toMatch(/^mpa_/)
    const client = new Client({ name: 'cc', version: '0' })
    await client.connect(new StreamableHTTPClientTransport(url, { authProvider: provider }))
    expect((await client.listTools()).tools.length).toBeGreaterThan(3)
    await client.close()
  })
})

describe('refusals', () => {
  it('requires PKCE with S256, and the right verifier', async () => {
    const clientId = (await register()).body.client_id
    const base = { response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, state: 's' }
    const none = await authorize(base)
    expect(new URL(none.location!).searchParams.get('error')).toBe('invalid_request')
    expect(new URL(none.location!).searchParams.get('state')).toBe('s')
    const plain = await authorize({ ...base, code_challenge: 'x'.repeat(43), code_challenge_method: 'plain' })
    expect(new URL(plain.location!).searchParams.get('error_description')).toContain('S256')
    const f = await approve(ana, { clientId })
    const wrong = await exchange({ ...f, verifier: pkce().verifier })
    expect(wrong.status).toBe(400)
    expect(wrong.body.error).toBe('invalid_grant')
    // The failed attempt didn't use the code up… but a missing verifier doesn't pass either.
    expect((await exchange({ ...f, verifier: '' })).body.error).toBe('invalid_grant')
    expect((await exchange(f)).status).toBe(200)
  })

  it('never redirects to an unregistered redirect_uri or for an unknown client', async () => {
    const clientId = (await register()).body.client_id
    const { challenge } = pkce()
    for (const redirect_uri of ['https://evil.example.com/cb', `${REDIRECT}/x`, `${REDIRECT}?a=1`, '']) {
      const r = await authorize({
        response_type: 'code',
        client_id: clientId,
        redirect_uri,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      })
      expect(r.status).toBe(400)
      expect(r.location).toBeNull()
      expect(r.text).toContain('redirect_uri')
    }
    const unknown = await authorize({ response_type: 'code', client_id: 'ocl_nope', redirect_uri: REDIRECT })
    expect(unknown.status).toBe(400)
    expect(unknown.location).toBeNull()
    // And the token endpoint wants the same redirect_uri as the authorization.
    const f = await approve(ana, { clientId })
    expect((await exchange(f, { redirect_uri: `${REDIRECT}/other` })).body.error).toBe('invalid_grant')
  })

  it('uses a code once: a replayed code revokes what it gave', async () => {
    const f = await approve(ana)
    const tok = await exchange(f)
    expect(tok.status).toBe(200)
    const again = await exchange(f)
    expect(again.body.error).toBe('invalid_grant')
    expect((await initialize('/mcp', tok.body.access_token)).status).toBe(401)
    const audit = (await t.a.services.records.query('oauth_audit', { where: { clientId: f.clientId }, limit: 50 })).items
    expect(audit.map((x: any) => x.data.event)).toContain('code_reuse')
  })

  it('detects a reused refresh token and revokes the whole family', async () => {
    const f = await approve(ana)
    const tok = (await exchange(f)).body
    const r1 = (
      await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: tok.refresh_token, client_id: f.clientId })
    ).body
    expect(r1.access_token).toBeTruthy()
    // The old refresh token again: someone else has it.
    const reuse = await form('/oauth/token', {
      grant_type: 'refresh_token',
      refresh_token: tok.refresh_token,
      client_id: f.clientId,
    })
    expect(reuse.body.error).toBe('invalid_grant')
    // Every token of the family is dead, the newest included.
    expect((await initialize('/mcp', r1.access_token)).status).toBe(401)
    const next = await form('/oauth/token', {
      grant_type: 'refresh_token',
      refresh_token: r1.refresh_token,
      client_id: f.clientId,
    })
    expect(next.body.error).toBe('invalid_grant')
    const audit = (await t.a.services.records.query('oauth_audit', { where: { clientId: f.clientId }, limit: 50 })).items
    expect(audit.map((x: any) => x.data.event)).toContain('refresh_reuse')
  })

  it('binds the token to its resource: /mcp and /mcp/admin don’t take each other’s tokens', async () => {
    // Ana's /mcp token doesn't open /mcp/admin, even after she becomes an admin.
    const mcp = (await exchange(await approve(ana))).body
    expect((await initialize('/mcp/admin', mcp.access_token)).status).toBe(401)
    // An admin's /mcp/admin token works there and not on /mcp, and never on the API.
    const f = await approve(admin, { resource: `${base}/mcp/admin` })
    const adm = await exchange(f)
    expect(adm.body.scope).toBe('mcp:admin')
    expect((await initialize('/mcp/admin', adm.body.access_token)).status).toBe(200)
    expect((await initialize('/mcp', adm.body.access_token)).status).toBe(401)
    expect((await json('/api/me', { headers: { authorization: `Bearer ${adm.body.access_token}` } })).status).toBe(401)
    expect(await verifyAccessToken(t.a.services, adm.body.access_token, 'mcp')).toBeNull()
    // The admin MCP server calls the API as the admin, in-process.
    const client = new Client({ name: 'admin', version: '0' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp/admin`), {
        requestInit: { headers: { authorization: `Bearer ${adm.body.access_token}` } },
      }),
    )
    const me = await client.callTool({ name: 'api_request', arguments: { method: 'GET', path: '/api/me' } })
    expect((me.content as any)[0].text).toContain(adminId)
    await client.close()
    // A resource that isn't one of ours, or a token request naming the other one.
    const clientId = (await register()).body.client_id
    const bad = await authorize({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: pkce().challenge,
      code_challenge_method: 'S256',
      resource: 'https://other.example.com/mcp',
    })
    expect(new URL(bad.location!).searchParams.get('error')).toBe('invalid_target')
    const g = await approve(ana, { clientId })
    expect((await exchange(g, { resource: `${base}/mcp/admin` })).body.error).toBe('invalid_target')
  })

  it('refuses the admin scope to members, and consent by anyone but a signed-in person with the request’s CSRF value', async () => {
    const clientId = (await register()).body.client_id
    const { challenge } = pkce()
    const a = await authorize({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: `${base}/mcp/admin`,
    })
    const id = await requestId(a.location!, ana)
    const view = await json(`/api/oauth/requests/${id}`, { headers: ana })
    expect(view.body.refusal).toContain('Only admins')
    const post = (path: string, headers: Record<string, string>, csrf: string) =>
      json(path, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ csrf }) })
    expect((await post(`/api/oauth/requests/${id}/approve`, ana, view.body.csrf)).status).toBe(403)
    // Someone else can't see or answer Ana's request.
    expect((await json(`/api/oauth/requests/${id}`, { headers: admin })).status).toBe(404)
    // Wrong CSRF value; a bearer token instead of a web sign-in.
    expect((await post(`/api/oauth/requests/${id}/deny`, ana, 'nope')).status).toBe(403)
    const token = { authorization: `Bearer ${(await createMcpToken(t.a.services, anaId, 'script')).token}` }
    expect((await post(`/api/oauth/requests/${id}/deny`, token, view.body.csrf)).status).toBe(403)
    // Cross-site: a session cookie without the CSRF header and from another origin.
    const { 'x-mp-csrf': _drop, ...cookieOnly } = ana
    expect(
      (await post(`/api/oauth/requests/${id}/deny`, { ...cookieOnly, origin: 'https://evil.example.com' }, view.body.csrf))
        .status,
    ).toBe(403)
    // Denying sends access_denied back, once.
    const deny = await post(`/api/oauth/requests/${id}/deny`, ana, view.body.csrf)
    expect(new URL(deny.body.redirect).searchParams.get('error')).toBe('access_denied')
    expect((await post(`/api/oauth/requests/${id}/approve`, ana, view.body.csrf)).status).toBe(404)
  })

  it('refuses guests: they get no MCP access, like no API tokens', async () => {
    const s = t.a.services
    const guestId = (await s.directory.contacts.create({ name: 'Gia Example', kind: 'person', access: 'none' } as never)).id
    const cookie = `mp_session=${await createAuthSession(s, guestId, 'slack', { guest: true })}; mp_csrf=c`
    const guest = { cookie, 'x-mp-csrf': 'c' }
    const clientId = (await register()).body.client_id
    const a = await authorize({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: pkce().challenge,
      code_challenge_method: 'S256',
    })
    const id = await requestId(a.location!, guest)
    expect((await json(`/api/oauth/requests/${id}`, { headers: guest })).status).toBe(403)
    expect((await json(`/api/oauth/requests/${id}/approve`, { method: 'POST', headers: guest, body: '{}' })).status).toBe(403)
    expect((await json('/api/oauth/apps', { headers: guest })).status).toBe(403)
  })

  it('stops working when the person may no longer sign in, and admins see and revoke everyone’s apps', async () => {
    const s = t.a.services
    const boId = (await s.directory.contacts.create({ name: 'Bo Example', kind: 'person', access: 'member' })).id
    const bo = await signIn(t.a, boId, { via: 'cookie' })
    const f = await approve(bo)
    const tok = (await exchange(f)).body
    // Ana can't see or revoke Bo's app; an admin can.
    const all = await json('/api/oauth/apps?all=true', { headers: admin })
    const app = all.body.find((x: any) => x.clientId === f.clientId)
    expect(app.contactName).toBe('Bo Example')
    expect((await json('/api/oauth/apps?all=true', { headers: ana })).status).toBe(403)
    expect((await json(`/api/oauth/apps/${app.id}`, { method: 'DELETE', headers: ana })).status).toBe(404)
    // Deactivating Bo stops it at once.
    expect((await t.req('POST', `/api/people/${boId}/deactivate`, {})).status).toBe(200)
    expect((await initialize('/mcp', tok.access_token)).status).toBe(401)
    const r = await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: tok.refresh_token, client_id: f.clientId })
    expect(r.body.error).toBe('invalid_grant')
    // An admin revoking an app takes it away.
    const g = await approve(ana)
    const anaTok = (await exchange(g)).body
    const anaApp = (await json('/api/oauth/apps', { headers: ana })).body.find((x: any) => x.clientId === g.clientId)
    expect((await json(`/api/oauth/apps/${anaApp.id}`, { method: 'DELETE', headers: admin })).status).toBe(204)
    expect((await initialize('/mcp', anaTok.access_token)).status).toBe(401)
  })

  it('is refused on, and from, a preview origin', async () => {
    const p = await testApp({
      workers: false,
      env: { PREVIEW_DOMAIN: 'preview.example.com', PUBLIC_URL: 'https://mp.example.com' },
    })
    try {
      const onPreview = await p.a.app.request('/oauth/authorize?client_id=x', {
        headers: { host: 'env1-3000.preview.example.com' },
      })
      expect(onPreview.status).toBe(403)
      const fromPreview = await p.a.app.request('/oauth/token', {
        method: 'POST',
        headers: { host: 'mp.example.com', origin: 'https://env1-3000.preview.example.com' },
        body: 'grant_type=refresh_token',
      })
      expect(fromPreview.status).toBe(403)
      const meta = await p.a.app.request('/.well-known/oauth-protected-resource/mcp', { headers: { host: 'mp.example.com' } })
      expect((await meta.json()).resource).toBe('https://mp.example.com/mcp')
    } finally {
      await p.close()
    }
  })
})

describe('shares (the guest hook)', () => {
  it('opens a share for the company, the people named, channel members and Slack channel members', async () => {
    const s = t.a.services
    const guest = { contactId: 'con_guest', access: 'guest' as const }
    expect(await mayOpenShared(s, guest, { company: true })).toBe(true)
    expect(await mayOpenShared(s, guest, { contacts: ['con_guest'] })).toBe(true)
    expect(await mayOpenShared(s, guest, { contacts: ['con_other'] })).toBe(false)
    expect(await mayOpenShared(s, guest, { slackChannels: ['C0TEST0001'] })).toBe(false)
    const member = async (contactId: string, ch: string) => contactId === 'con_guest' && ch === 'C0TEST0001'
    expect(await mayOpenShared(s, guest, { slackChannels: ['C0TEST0001'] }, { slackChannelMember: member })).toBe(true)
    expect(await mayOpenShared(s, guest, { slackChannels: ['C0TEST0002'] }, { slackChannelMember: member })).toBe(false)
    expect(await mayOpenShared(s, { contactId: 'con_admin', access: 'admin' }, {})).toBe(true)
  })
})
