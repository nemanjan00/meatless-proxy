import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.ts'
import { sealCookie } from '../src/auth/oidc.ts'
import { SlackSignIn } from '../src/auth/slack.ts'
import { cookiesOf, testApp, type TestApp } from './helpers.ts'

/**
 * Sign in with Slack against a stand-in for Slack's OpenID provider: discovery, JWKS, authorize and token
 * (client_secret_post, PKCE checked, Slack's `ok` envelope and its team and user claims).
 */

const TEAM = 'T0TEST0001'
const CLIENT_ID = '1111.2222'

interface FakeSlack {
  issuer: string
  /** What the next token request answers with. */
  next: {
    userId: string
    team?: string | null
    email?: string
    emailVerified?: boolean
    tamper?: 'sig' | 'nonce' | 'aud'
  }
  codes: Map<string, { challenge: string; nonce: string; redirect: string }>
  authorizeParams: URLSearchParams[]
  tokenRequests: URLSearchParams[]
  close(): Promise<void>
}

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
const jwt = (claims: Record<string, unknown>, key: KeyObject) => {
  const data = `${b64({ alg: 'RS256', kid: 'slack1', typ: 'JWT' })}.${b64(claims)}`
  return `${data}.${sign('sha256', Buffer.from(data), key).toString('base64url')}`
}

async function startFakeSlack(): Promise<FakeSlack> {
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwks = { keys: [{ ...(key.publicKey.export({ format: 'jwk' }) as object), kid: 'slack1', alg: 'RS256' }] }
  const f: FakeSlack = {
    issuer: '',
    next: { userId: 'U0TEST0001' },
    codes: new Map(),
    authorizeParams: [],
    tokenRequests: [],
    close: async () => {},
  }
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', f.issuer)
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === '/.well-known/openid-configuration')
      return json(200, {
        issuer: f.issuer,
        authorization_endpoint: `${f.issuer}/openid/connect/authorize`,
        token_endpoint: `${f.issuer}/api/openid.connect.token`,
        userinfo_endpoint: `${f.issuer}/api/openid.connect.userInfo`,
        jwks_uri: `${f.issuer}/openid/connect/keys`,
        token_endpoint_auth_methods_supported: ['client_secret_post'],
      })
    if (url.pathname === '/openid/connect/keys') return json(200, jwks)
    if (url.pathname === '/openid/connect/authorize') {
      f.authorizeParams.push(url.searchParams)
      const code = `code_${f.codes.size + f.tokenRequests.length + 1}_${Math.random().toString(36).slice(2)}`
      f.codes.set(code, {
        challenge: url.searchParams.get('code_challenge')!,
        nonce: url.searchParams.get('nonce')!,
        redirect: url.searchParams.get('redirect_uri')!,
      })
      res.writeHead(302, {
        location: `${url.searchParams.get('redirect_uri')}?code=${code}&state=${url.searchParams.get('state')}`,
      })
      return res.end()
    }
    if (url.pathname === '/api/openid.connect.token' && req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      const form = new URLSearchParams(body)
      f.tokenRequests.push(form)
      const pending = f.codes.get(form.get('code') ?? '')
      const challenge = createHash('sha256')
        .update(form.get('code_verifier') ?? '')
        .digest('base64url')
      // Slack answers errors with HTTP 200 and ok: false.
      if (form.get('client_id') !== CLIENT_ID || form.get('client_secret') !== 'sk-test-slack')
        return json(200, { ok: false, error: 'invalid_client' })
      if (!pending || pending.challenge !== challenge || pending.redirect !== form.get('redirect_uri'))
        return json(200, { ok: false, error: 'invalid_code' })
      f.codes.delete(form.get('code')!)
      const n = f.next
      const now = Math.floor(Date.now() / 1000)
      const claims: Record<string, unknown> = {
        iss: f.issuer,
        aud: n.tamper === 'aud' ? 'someone-else' : CLIENT_ID,
        sub: n.userId,
        iat: now,
        exp: now + 300,
        nonce: n.tamper === 'nonce' ? 'wrong' : pending.nonce,
        'https://slack.com/user_id': n.userId,
        ...(n.team === null ? {} : { 'https://slack.com/team_id': n.team ?? TEAM }),
        ...(n.email ? { email: n.email, email_verified: n.emailVerified ?? true } : {}),
        name: 'Someone Example',
      }
      return json(200, {
        ok: true,
        access_token: 'xoxp-test',
        token_type: 'Bearer',
        id_token: jwt(claims, n.tamper === 'sig' ? other.privateKey : key.privateKey),
      })
    }
    json(404, { ok: false, error: 'not_found' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  f.issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  f.close = () => new Promise((resolve) => server.close(() => resolve()))
  return f
}

let slack: FakeSlack
let t: TestApp
const env = () => ({
  PUBLIC_URL: 'http://mp.local',
  SLACK_SIGNIN_CLIENT_ID: CLIENT_ID,
  SLACK_SIGNIN_CLIENT_SECRET: 'sk-test-slack',
  SLACK_SIGNIN_TEAM_ID: TEAM,
  SLACK_SIGNIN_ISSUER: slack.issuer,
})

beforeAll(async () => {
  slack = await startFakeSlack()
  t = await testApp({ workers: false, env: env() })
})
afterAll(async () => {
  await t.close()
  await slack.close()
})

let n = 0
/** A person (or AI) contact with a Slack user id handle, an email, an access. */
async function contact(o: {
  slackId?: string
  email?: string
  access?: string
  kind?: 'person' | 'ai'
  extra?: Record<string, unknown>
}): Promise<string> {
  n++
  return (
    await t.a.services.directory.contacts.create({
      name: `Person ${n} Example`,
      kind: o.kind ?? 'person',
      ...(o.slackId ? { handles: [{ system: 'slack', id: o.slackId }] } : {}),
      ...(o.email ? { email: o.email } : {}),
      ...(o.access ? { access: o.access } : {}),
      ...o.extra,
    } as never)
  ).id
}

/** Runs the whole flow: start at the harness, "sign in" at Slack, come back to the callback. */
async function flow(next = '/chat', app: TestApp = t) {
  const start = await app.a.app.request(`/auth/slack/start?next=${encodeURIComponent(next)}`)
  expect(start.status).toBe(302)
  const authorize = new URL(start.headers.get('location')!)
  const startCookie = start.headers.getSetCookie().find((c) => c.startsWith('mp_slack='))!
  const state = cookiesOf(start).mp_slack!
  const atSlack = await fetch(authorize, { redirect: 'manual' })
  const back = new URL(atSlack.headers.get('location')!)
  const callback = await app.a.app.request(`/auth/slack/callback${back.search}`, { headers: { cookie: `mp_slack=${state}` } })
  return { authorize, startCookie, callback, cookies: cookiesOf(callback), setCookie: callback.headers.getSetCookie() }
}
const meWith = (cookies: Record<string, string>) =>
  t.req('GET', '/api/me', undefined, { cookie: `mp_session=${cookies.mp_session}` })

describe('Sign in with Slack', () => {
  it('is offered on the login page', async () => {
    expect((await t.req('GET', '/api/auth/config', undefined, { authorization: '' })).body).toEqual({ oidc: false, slack: true })
  })

  it('uses the code flow with PKCE, a nonce and the workspace, and signs the contact with that Slack user id in', async () => {
    const id = await contact({ slackId: 'U0TEST0001', access: 'member' })
    slack.next = { userId: 'U0TEST0001', email: 'someone-else@example.com' }
    const { authorize, startCookie, callback, cookies, setCookie } = await flow('/chat/chn_1')
    expect(authorize.origin).toBe(slack.issuer)
    expect(Object.fromEntries(authorize.searchParams)).toMatchObject({
      response_type: 'code',
      client_id: CLIENT_ID,
      scope: 'openid email profile',
      team: TEAM,
      redirect_uri: 'http://mp.local/auth/slack/callback',
      code_challenge_method: 'S256',
    })
    expect(authorize.searchParams.get('nonce')).toBeTruthy()
    expect(authorize.searchParams.get('state')).toBeTruthy()
    // The pending sign-in rides in a short-lived httpOnly cookie for the callback only.
    expect(startCookie).toMatch(/HttpOnly/)
    expect(startCookie).toMatch(/SameSite=Lax/)
    expect(startCookie).toMatch(/Path=\/auth\/slack/)
    expect(startCookie).toMatch(/Max-Age=600/)
    expect(callback.status).toBe(303)
    expect(callback.headers.get('location')).toBe('/chat/chn_1')
    // A normal harness session: httpOnly, Lax, the whole site; the pending cookie is cleared.
    const session = setCookie.find((c) => c.startsWith('mp_session='))!
    expect(session).toMatch(/HttpOnly/)
    expect(session).toMatch(/SameSite=Lax/)
    expect(session).toMatch(/Path=\//)
    expect(session).not.toMatch(/Secure/)
    expect(setCookie.find((c) => c.startsWith('mp_slack='))).toMatch(/Max-Age=0/)
    expect((await meWith(cookies)).body).toMatchObject({ contactId: id, access: 'member', via: 'session' })
    // The secret goes in the form (Slack's client_secret_post), with the PKCE verifier.
    const form = slack.tokenRequests.at(-1)!
    expect(form.get('client_secret')).toBe('sk-test-slack')
    expect(form.get('code_verifier')).toBeTruthy()
    const rec = (await t.a.services.records.query('auth_session', { where: { contactId: id } })).items[0]!
    expect(rec.data).toMatchObject({ via: 'slack' })
    expect(rec.data.guest).toBeUndefined()
  })

  it('sets Secure on the cookies when PUBLIC_URL is https', async () => {
    const secure = await testApp({ workers: false, env: { ...env(), PUBLIC_URL: 'https://mp.example.com' } })
    try {
      await secure.a.services.directory.contacts.create({
        name: 'Sec Example',
        kind: 'person',
        access: 'viewer',
        handles: [{ system: 'slack', id: 'U0TEST0S01' }],
      })
      slack.next = { userId: 'U0TEST0S01' }
      const { authorize, startCookie, setCookie } = await flow('/', secure)
      expect(authorize.searchParams.get('redirect_uri')).toBe('https://mp.example.com/auth/slack/callback')
      expect(startCookie).toMatch(/Secure/)
      expect(setCookie.find((c) => c.startsWith('mp_session='))).toMatch(/Secure/)
    } finally {
      await secure.close()
    }
  })

  it('falls back to the verified email, and refuses an unverified one', async () => {
    const id = await contact({ email: 'Bo@Example.com', access: 'viewer' })
    slack.next = { userId: 'U0TEST0B01', email: 'bo@example.com' }
    const ok = await flow('/')
    expect(ok.callback.headers.get('location')).toBe('/')
    expect((await meWith(ok.cookies)).body).toMatchObject({ contactId: id, access: 'viewer' })

    slack.next = { userId: 'U0TEST0B01', email: 'bo@example.com', emailVerified: false }
    const unverified = await flow('/')
    expect(unverified.callback.headers.get('location')).toBe('/login?error=unknown_user')
    expect(unverified.cookies.mp_session).toBeUndefined()
  })

  it("doesn't match by email a contact that already has another Slack user id", async () => {
    await contact({ slackId: 'U0TEST0C01', email: 'cy@example.com', access: 'admin' })
    slack.next = { userId: 'U0TEST0C99', email: 'cy@example.com' }
    const { callback, cookies } = await flow('/')
    expect(callback.headers.get('location')).toBe('/login?error=unknown_user')
    expect(cookies.mp_session).toBeUndefined()
  })

  it('refuses an unknown Slack user, and creates nobody', async () => {
    const before = await t.a.services.store.records.count('contact')
    slack.next = { userId: 'U0TEST0X01', email: 'stranger@example.com' }
    const { callback, cookies } = await flow('/')
    expect(callback.headers.get('location')).toBe('/login?error=unknown_user')
    expect(cookies.mp_session).toBeUndefined()
    expect(await t.a.services.store.records.count('contact')).toBe(before)
  })

  it('signs in someone with access none as a guest, and only them', async () => {
    const guest = await contact({ slackId: 'U0TEST0G01', access: 'none' })
    slack.next = { userId: 'U0TEST0G01' }
    const { callback, cookies } = await flow('/sessions/ses_1')
    expect(callback.headers.get('location')).toBe('/sessions/ses_1')
    expect((await meWith(cookies)).body).toMatchObject({ contactId: guest, access: 'guest' })
    const rec = (await t.a.services.records.query('auth_session', { where: { contactId: guest } })).items[0]!
    expect(rec.data).toMatchObject({ via: 'slack', guest: true })

    // Deactivated people, people who left and people from outside the company (Slack guests) don't get in.
    const gone = await contact({ slackId: 'U0TEST0G02', access: 'none', extra: { deactivatedAt: new Date().toISOString() } })
    const left = await contact({ slackId: 'U0TEST0G03', access: 'member', extra: { status: 'left' } })
    const outsider = await contact({ slackId: 'U0TEST0G04', access: 'none', extra: { outside: 'guest' } })
    for (const [userId, contactId] of [
      ['U0TEST0G02', gone],
      ['U0TEST0G03', left],
      ['U0TEST0G04', outsider],
    ] as const) {
      slack.next = { userId }
      const r = await flow('/')
      expect(r.callback.headers.get('location'), contactId).toBe('/login?error=no_access')
      expect(r.cookies.mp_session).toBeUndefined()
    }
    // An AI employee's Slack user is nobody's sign-in.
    await contact({ slackId: 'U0TEST0A01', kind: 'ai' })
    slack.next = { userId: 'U0TEST0A01' }
    expect((await flow('/')).callback.headers.get('location')).toBe('/login?error=unknown_user')
  })

  it('refuses another workspace, or a token without one', async () => {
    await contact({ slackId: 'U0TEST0W01', access: 'admin' })
    const before = await t.a.services.store.records.count('auth_session')
    for (const team of ['T0OTHER001', null]) {
      slack.next = { userId: 'U0TEST0W01', team }
      const { callback, cookies } = await flow('/')
      expect(callback.headers.get('location'), String(team)).toBe('/login?error=slack_workspace')
      expect(cookies.mp_session).toBeUndefined()
    }
    expect(await t.a.services.store.records.count('auth_session')).toBe(before)
  })

  it('refuses bad signatures, audiences and nonces', async () => {
    await contact({ slackId: 'U0TEST0T01', access: 'member' })
    for (const tamper of ['sig', 'aud', 'nonce'] as const) {
      slack.next = { userId: 'U0TEST0T01', tamper }
      const { callback, cookies } = await flow('/')
      expect(callback.headers.get('location'), tamper).toBe('/login?error=slack_failed')
      expect(cookies.mp_session).toBeUndefined()
    }
  })

  it('refuses a callback without the state cookie, with a forged one, or with another sign-in’s state', async () => {
    await contact({ slackId: 'U0TEST0S02', access: 'member' })
    slack.next = { userId: 'U0TEST0S02' }
    const startA = await t.a.app.request('/auth/slack/start')
    const startB = await t.a.app.request('/auth/slack/start')
    const backB = new URL((await fetch(startB.headers.get('location')!, { redirect: 'manual' })).headers.get('location')!)
    // No cookie.
    const none = await t.a.app.request(`/auth/slack/callback${backB.search}`)
    expect(none.headers.get('location')).toBe('/login?error=slack_failed')
    // A cookie signed with another key.
    const forged = sealCookie(
      { state: backB.searchParams.get('state'), nonce: 'n', verifier: 'v', next: '/', exp: 9e15 },
      'not-the-key',
    )
    const f = await t.a.app.request(`/auth/slack/callback${backB.search}`, { headers: { cookie: `mp_slack=${forged}` } })
    expect(f.headers.get('location')).toBe('/login?error=slack_failed')
    // B's code and state with A's cookie (a login CSRF): the state doesn't match.
    const crossed = await t.a.app.request(`/auth/slack/callback${backB.search}`, {
      headers: { cookie: `mp_slack=${cookiesOf(startA).mp_slack}` },
    })
    expect(crossed.headers.get('location')).toBe('/login?error=slack_failed')
    expect(cookiesOf(crossed).mp_session).toBeUndefined()
  })

  it("won't exchange a code without its own PKCE verifier", async () => {
    const client = SlackSignIn.fromConfig(loadConfig(env()))!
    slack.next = { userId: 'U0TEST0P01' }
    const a = await client.start('/')
    const b = await client.start('/')
    await fetch(a.url, { redirect: 'manual' })
    const backB = new URL((await fetch(b.url, { redirect: 'manual' })).headers.get('location')!)
    // B's code presented with A's state and verifier: Slack refuses the exchange.
    await expect(client.finish({ code: backB.searchParams.get('code')!, state: a.pending.state }, a.pending)).rejects.toThrow(
      /token exchange failed: invalid_code/,
    )
    // The right one works.
    await expect(
      client.finish({ code: backB.searchParams.get('code')!, state: b.pending.state }, b.pending),
    ).resolves.toMatchObject({ userId: 'U0TEST0P01', teamId: TEAM })
  })

  it('refuses a provider error', async () => {
    const start = await t.a.app.request('/auth/slack/start')
    const cookie = `mp_slack=${cookiesOf(start).mp_slack}`
    const state = new URL(start.headers.get('location')!).searchParams.get('state')
    const denied = await t.a.app.request(`/auth/slack/callback?error=access_denied&state=${state}`, { headers: { cookie } })
    expect(denied.headers.get('location')).toBe('/login?error=slack_failed')
  })

  it('goes back only to a safe place', async () => {
    await contact({ slackId: 'U0TEST0N01', access: 'member' })
    slack.next = { userId: 'U0TEST0N01' }
    for (const [next, want] of [
      ['/auth/handoff/preview?t=abc', '/auth/handoff/preview?t=abc'],
      ['http://mp.local/sessions/ses_1', '/sessions/ses_1'],
      ['https://evil.example.com/', '/'],
      ['//evil.example.com', '/'],
      ['/\\evil.example.com', '/'],
      ['/auth/slack/start', '/'],
      ['/login?next=/x', '/'],
    ] as const) {
      const { callback } = await flow(next)
      expect(callback.headers.get('location'), next).toBe(want)
    }
  })

  it('is off without configuration, and the configuration is all or nothing', async () => {
    const off = await testApp({ workers: false })
    try {
      expect((await off.a.app.request('/auth/slack/start')).headers.get('location')).toBe('/login?error=slack_off')
      expect((await off.a.app.request('/auth/slack/callback?code=x&state=y')).headers.get('location')).toBe(
        '/login?error=slack_off',
      )
      expect((await off.req('GET', '/api/auth/config', undefined, { authorization: '' })).body).toEqual({ oidc: false })
    } finally {
      await off.close()
    }
    expect(() => loadConfig({ SLACK_SIGNIN_CLIENT_ID: CLIENT_ID })).toThrow(/Sign in with Slack: set all of/)
    expect(() =>
      loadConfig({ SLACK_SIGNIN_CLIENT_ID: CLIENT_ID, SLACK_SIGNIN_CLIENT_SECRET: 'sk-test', SLACK_SIGNIN_TEAM_ID: TEAM }),
    ).toThrow(/needs PUBLIC_URL/)
    expect(() => loadConfig({ ...env(), SLACK_SIGNIN_TEAM_ID: 'not-a-team' })).toThrow(/Slack team id/)
  })
})

describe('/auth/signin', () => {
  it('sends someone without a sign-in to sign in, and someone signed in straight on', async () => {
    const go = async (q: string, headers: Record<string, string> = {}) =>
      (await t.a.app.request(`/auth/signin?${q}`, { headers })).headers.get('location')
    // Slack is the only provider here (no OIDC): one click, straight to Slack; `provider=login` shows the page.
    expect(await go('next=%2Fauth%2Fhandoff%2Fpreview%3Ft%3D1')).toBe(
      '/auth/slack/start?next=%2Fauth%2Fhandoff%2Fpreview%3Ft%3D1',
    )
    expect(await go('provider=login&next=%2Fauth%2Fhandoff%2Fpreview%3Ft%3D1')).toBe(
      '/login?next=%2Fauth%2Fhandoff%2Fpreview%3Ft%3D1',
    )
    expect(await go('provider=slack&next=%2Fsessions%2Fses_1')).toBe('/auth/slack/start?next=%2Fsessions%2Fses_1')
    expect(await go('provider=login&next=https%3A%2F%2Fevil.example.com')).toBe('/login?next=%2F')
    expect(await go('next=https%3A%2F%2Fevil.example.com')).toBe('/auth/slack/start?next=%2F')
    const id = await contact({ slackId: 'U0TEST0I01', access: 'viewer' })
    slack.next = { userId: 'U0TEST0I01' }
    const { cookies } = await flow('/')
    const cookie = `mp_session=${cookies.mp_session}`
    expect(await go('next=%2Fauth%2Fhandoff%2Fartifact%3Fa%3D1', { cookie })).toBe('/auth/handoff/artifact?a=1')
    expect(await go('next=%2F%2Fevil.example.com', { cookie })).toBe('/')
    expect(await go('next=%2Fsessions', { cookie: 'mp_session=mps_nope' })).toBe('/auth/slack/start?next=%2Fsessions')
    expect(id).toBeTruthy()
  })

  it('with another provider too, goes straight to Slack only when asked to or when the link came from Slack', async () => {
    const both = await testApp({
      workers: false,
      env: {
        ...env(),
        OIDC_ISSUER: 'https://idp.example.com',
        OIDC_CLIENT_ID: 'oidc-test',
        OIDC_CLIENT_SECRET: 'sk-test-oidc',
        OIDC_REDIRECT_URL: 'http://mp.local/auth/oidc/callback',
      },
    })
    try {
      const go = async (q: string, headers: Record<string, string> = {}) =>
        (await both.a.app.request(`/auth/signin?${q}`, { headers })).headers.get('location')
      expect(await go('next=%2Fsessions')).toBe('/login?next=%2Fsessions')
      expect(await go('provider=slack&next=%2Fsessions')).toBe('/auth/slack/start?next=%2Fsessions')
      expect(await go('next=%2Fsessions', { referer: 'https://acme-test.slack.com/' })).toBe('/auth/slack/start?next=%2Fsessions')
      expect(await go('next=%2Fsessions', { referer: 'https://slack.com.evil.example/' })).toBe('/login?next=%2Fsessions')
    } finally {
      await both.close()
    }
  })
})
