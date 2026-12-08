import { DESKTOP_PORTS, fakeRuntime, type FakeRuntime } from '@mp/containers'
import { ManualClock, newId } from '@mp/core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PREVIEW_COOKIE } from '../src/previews/index.ts'
import { safeLocalPath } from '../src/previews/proxy.ts'
import {
  PREVIEW_SHARE_KIND,
  SHARE_DEFAULT_TTL_MS,
  SHARE_MAX_TTL_MS,
  SHARE_PEOPLE_TTL_MS,
  shareTtlMs,
} from '../src/previews/shares.ts'
import { testApp, type TestApp } from './helpers.ts'
import { freePort, rawRequest, rawUpgrade, setCookieOf, upstreamApp } from './preview-helpers.ts'

type T = TestApp & { port: number | null }

const HARNESS = 'http://mp.test'
const DOMAIN = 'preview.test'

/** A session of the bootstrap employee, and a way to call stdlib tools as its run. */
async function session(t: T) {
  const s = t.a.services
  const employee = (await s.directory.employees.byHandle('meatless'))!
  const ses = await s.sessions.create({ employeeId: employee.id, title: 'Demo app' })
  const call = async (name: string, args: unknown) => {
    const callId = newId('call')
    return s.tools.execute(name, args, {
      employeeId: employee.id,
      sessionId: ses.id,
      runId: 'run_test',
      callId,
      idempotencyKey: `run_test:0:${callId}`,
      secrets: {},
      signal: new AbortController().signal,
      logger: s.logger,
      clock: s.clock,
      emit: () => {},
    })
  }
  const tool = async (name: string, args: unknown) => {
    const r = await call(name, args)
    if (r.isError) throw new Error(`${name}: ${JSON.stringify(r.output)}`)
    return r.output as any
  }
  return { session: ses, tool, call, employee }
}

async function person(t: T, name: string, access: 'viewer' | 'member' | 'admin') {
  const c = await t.a.services.directory.contacts.create({
    name,
    kind: 'person',
    access,
    email: `${name.toLowerCase()}@example.com`,
  })
  return { id: c.id, headers: await t.as(c.id, { access }) }
}

/** Opens a link on the harness as whoever `headers` say (none: anonymous). */
async function open(t: T, url: string, headers: Record<string, string> = {}) {
  const res = await t.a.app.request(url, { headers })
  return {
    status: res.status,
    location: res.headers.get('location') ?? '',
    setCookie: res.headers.getSetCookie(),
    body: await res.text(),
  }
}

describe('previews for anyone allowed: the bounce, shares and personal links (own domain per preview)', () => {
  let t: T
  let rt: FakeRuntime
  let up: Awaited<ReturnType<typeof upstreamApp>>
  let pp: number
  let envId: string
  let s: Awaited<ReturnType<typeof session>>
  let mira: Awaited<ReturnType<typeof person>>
  let bo: Awaited<ReturnType<typeof person>>
  let vic: Awaited<ReturnType<typeof person>>
  let nia: { id: string }
  const clock = new ManualClock(Date.now())
  const label = () => `${envId.toLowerCase()}-5173.${DOMAIN}`
  const realUrl = () => `http://${label()}/`
  const shareLink = (id: string) => `${HARNESS}/p/${id}`

  /** Exchanges a redirect to the preview origin there; returns the cookie to send, and where it went. */
  const enter = async (location: string, expectTo = '/') => {
    const u = new URL(location)
    expect(u.host).toBe(label())
    const res = await rawRequest(pp, `${u.pathname}${u.search}`, { host: u.host })
    expect(res.status, res.body).toBe(302)
    expect(res.headers.location).toBe(expectTo)
    // The token or key never stays in the address bar.
    expect(res.headers.location).not.toMatch(/token|key|mpp_/)
    const line = setCookieOf(res.headers, PREVIEW_COOKIE)!
    expect(line).not.toMatch(/Domain=/i)
    // Nothing of the harness's is ever set on a preview origin.
    expect((res.headers['set-cookie'] ?? []).some((c) => /^mp_(session|csrf)=/.test(c))).toBe(false)
    return line.split(';')[0]!
  }
  const app = (cookie: string, host = label(), path = '/echo') => rawRequest(pp, path, { host, cookie })
  /** A request the bounce doesn't apply to (a script's): refused outright when the cookie no longer lets it in. */
  const fetchOf = (cookie: string) => rawRequest(pp, '/echo', { host: label(), cookie, 'sec-fetch-dest': 'script' })
  /** Revokes every share of the session, for tests that need none. */
  const clearShares = async () => {
    for (const r of await t.a.services.previewShares.forSession(s.session.id))
      await t.a.services.previewShares.revoke(r.id, 'contact:test')
  }
  const record = async (id: string) => (await t.a.services.records.get<any>(PREVIEW_SHARE_KIND, id))!
  /** A page load on the preview origin without a cookie: where it bounces to. */
  const bounceOf = async (path: string, headers: Record<string, string> = {}) =>
    rawRequest(pp, path, { host: label(), 'sec-fetch-dest': 'document', ...headers })

  beforeAll(async () => {
    up = await upstreamApp()
    rt = fakeRuntime()
    pp = await freePort()
    t = await testApp({
      http: true,
      env: {
        PREVIEW_PORT: String(pp),
        PREVIEW_DOMAIN: DOMAIN,
        PUBLIC_URL: HARNESS,
        PREVIEW_PUBLIC_SHARES: 'true',
        ENV_IDLE_STOP_MINUTES: '0',
      },
      overrides: { containers: rt, clock },
    })
    mira = await person(t, 'Mira', 'member')
    bo = await person(t, 'Bo', 'member')
    vic = await person(t, 'Vic', 'viewer')
    // Most people have no sign-in at all.
    nia = await t.a.services.directory.contacts.create({ name: 'Nia', kind: 'person', access: 'none', email: 'nia@example.com' })
    s = await session(t)
    envId = (await s.tool('env.up', { image: 'node:22', expose: [5173], desktop: true })).envId
    rt.servePreview(envId, 5173, { host: '127.0.0.1', port: up.port })
  })
  afterAll(async () => {
    await t?.close()
    await up?.close()
  })

  describe('links the model gets', () => {
    it("env.preview's url is the app's own address; dashboardUrl the absolute Preview tab", async () => {
      expect(await s.tool('env.preview', {})).toMatchObject({
        url: realUrl(),
        dashboardUrl: `${HARNESS}/sessions/${s.session.id}?tab=preview&port=5173`,
      })
    })

    it('env.share (session, company) returns the real address too; the share is recorded', async () => {
      const sh = await s.tool('env.share', { audience: 'session' })
      expect(sh).toMatchObject({ url: realUrl(), audience: 'session', status: 'active', port: 5173 })
      const r = await record(sh.shareId)
      expect(r.data).toMatchObject({ createdBy: expect.stringMatching(/^employee:/), envId, port: 5173, accessCount: 0 })
      expect(Date.parse(r.data.expiresAt) - Date.parse(r.data.createdAt)).toBe(SHARE_DEFAULT_TTL_MS)
    })
  })

  describe('the bounce: a clean preview URL works for anyone allowed', () => {
    it('without a cookie, a page load goes to the harness, and comes back to the same path with a fresh cookie', async () => {
      const b = await bounceOf('/dash?tab=2')
      expect(b.status).toBe(302)
      const to = new URL(b.headers.location!)
      expect(`${to.origin}${to.pathname}`).toBe(`${HARNESS}/previews/open`)
      expect(to.searchParams.get('port')).toBe('5173')
      expect(to.searchParams.get('path')).toBe('/dash?tab=2')
      const h = await open(t, b.headers.location!, mira.headers)
      expect(h.status).toBe(302)
      expect(h.setCookie).toEqual([])
      expect(h.location.startsWith(`http://${label()}/__mp_preview/auth?token=mpp_`)).toBe(true)
      const cookie = await enter(h.location, '/dash?tab=2')
      expect((await app(cookie)).status).toBe(200)
    })

    it('an expired cookie bounces too; a frame, a script, a POST gets a plain 401 instead', async () => {
      expect((await bounceOf('/', { cookie: `${PREVIEW_COOKIE}=bogus.value` })).status).toBe(302)
      expect((await rawRequest(pp, '/', { host: label() })).status).toBe(302)
      for (const dest of ['iframe', 'script', 'image']) expect((await bounceOf('/', { 'sec-fetch-dest': dest })).status).toBe(401)
      expect((await rawRequest(pp, '/form', { host: label() }, { method: 'POST', body: 'x' })).status).toBe(401)
    })

    it('not signed in: a page that says whom to ask for a link, and how to sign in, never a dead end', async () => {
      const b = await bounceOf('/')
      const h = await open(t, b.headers.location!)
      expect(h.status).toBe(401)
      expect(h.body).toContain(`Ask ${s.employee.data.name} in Slack for your link`)
      expect(h.body).toMatch(/href="\/login\?next=%2Fpreviews%2Fopen/)
    })

    it("signed in but not allowed: no access (someone who can't read a private session)", async () => {
      await t.a.services.records.update('session', s.session.id, { private: { contacts: [mira.id], channels: [] } })
      try {
        const b = await bounceOf('/')
        const h = await open(t, b.headers.location!, bo.headers)
        expect(h.status).toBe(403)
        expect(h.location).toBe('')
        expect((await open(t, b.headers.location!, mira.headers)).status).toBe(302)
      } finally {
        await t.a.services.records.update('session', s.session.id, { private: null })
      }
    })

    it('a viewer gets in only through a live share whose audience has them (and it is recorded)', async () => {
      await clearShares()
      const b = await bounceOf('/')
      expect((await open(t, b.headers.location!, vic.headers)).status).toBe(403)
      const sh = await s.tool('env.share', { audience: 'company' })
      const h = await open(t, b.headers.location!, vic.headers)
      expect(h.status).toBe(302)
      expect((await app(await enter(h.location))).status).toBe(200)
      expect((await record(sh.shareId)).data.accesses.at(-1)).toMatchObject({ by: `contact:${vic.id}`, via: 'signed-in' })
      await s.tool('env.unshare', { shareId: sh.shareId })
    })

    it('refuses open redirects: only this preview, only a path on it', async () => {
      const base = `${HARNESS}/previews/open?env=${encodeURIComponent(envId)}&port=5173&path=`
      for (const bad of ['//evil.example.com/x', 'https://evil.example.com/', '/\\evil.example.com', 'x', '/a\r\nb'])
        expect((await open(t, base + encodeURIComponent(bad), mira.headers)).status, bad).toBe(400)
      expect((await open(t, `${HARNESS}/previews/open?env=evil.example.com&port=5173&path=%2F`, mira.headers)).status).toBe(404)
      // Whatever came in, the token goes to this preview's own origin.
      const ok = await open(t, `${base}${encodeURIComponent('/a')}`, mira.headers)
      expect(new URL(ok.location).host).toBe(label())
      // And the preview origin itself never redirects off its origin after the exchange.
      const tok = await t.req('POST', '/api/previews/token', { envId, port: 5173 }, mira.headers)
      const u = new URL(tok.body.url)
      const res = await rawRequest(pp, `${u.pathname}${u.search}&next=${encodeURIComponent('//evil.example.com')}`, {
        host: u.host,
      })
      expect(res.headers.location).toBe('/')
      expect(safeLocalPath('/ok?x=1')).toBe('/ok?x=1')
      expect(safeLocalPath('/\\x')).toBeNull()
    })

    it("a desktop's page bounces too, and comes back as that desktop's viewer", async () => {
      const page = `/__mp_preview/desktop/${encodeURIComponent(envId)}/${DESKTOP_PORTS.view}/`
      const b = await bounceOf(page)
      expect(b.status).toBe(302)
      expect(new URL(b.headers.location!).searchParams.get('path')).toBe(page)
      const h = await open(t, b.headers.location!, mira.headers)
      expect(h.status).toBe(302)
      const u = new URL(h.location)
      const res = await rawRequest(pp, `${u.pathname}${u.search}`, { host: u.host })
      expect(res.status).toBe(302)
      expect(res.headers.location).toBe(page)
      // A member who may not take control asking for the control desktop gets the view-only one.
      const ctl = `/__mp_preview/desktop/${encodeURIComponent(envId)}/${DESKTOP_PORTS.control}/`
      const hc = await open(t, (await bounceOf(ctl)).headers.location!, mira.headers)
      const uc = new URL(hc.location)
      expect((await rawRequest(pp, `${uc.pathname}${uc.search}`, { host: uc.host })).headers.location).toBe(page)
    })
  })

  describe('/p/<id> on the harness', () => {
    it('without a sign-in: whom to ask; signed in and in the audience: the app', async () => {
      const sh = await s.tool('env.share', { audience: 'session' })
      const anon = await open(t, shareLink(sh.shareId))
      expect(anon.status).toBe(401)
      expect(anon.body).toMatch(/in Slack for your link/)
      expect((await open(t, `${HARNESS}/p/psh_nope`)).status).toBe(404)
      const r = await open(t, shareLink(sh.shareId), mira.headers)
      expect(r.status).toBe(302)
      expect(r.setCookie).toEqual([])
      const cookie = await enter(r.location)
      const res = await app(cookie)
      expect(res.status).toBe(200)
      expect(JSON.stringify(JSON.parse(res.body).headers)).not.toContain('mp_session')
      const rec = await record(sh.shareId)
      expect(rec.data.accesses.at(-1)).toMatchObject({ by: `contact:${mira.id}`, via: 'signed-in' })
    })

    it('people: only the people listed; company: everyone signed in', async () => {
      const ppl = await s.tool('env.share', { audience: 'people', people: [mira.id] })
      expect((await open(t, shareLink(ppl.shareId), bo.headers)).status).toBe(403)
      expect((await open(t, shareLink(ppl.shareId), mira.headers)).status).toBe(302)
      const co = await s.tool('env.share', { audience: 'company' })
      expect((await open(t, shareLink(co.shareId), vic.headers)).status).toBe(302)
      expect((await s.call('env.share', { audience: 'people', people: [] })).isError).toBe(true)
      expect((await s.call('env.share', { audience: 'people', people: ['con_nope'] })).isError).toBe(true)
    })

    it('expires: the link and the cookie it gave stop working', async () => {
      const sh = await s.tool('env.share', { audience: 'company', expiresIn: '1 hour' })
      const cookie = await enter((await open(t, shareLink(sh.shareId), vic.headers)).location)
      expect((await app(cookie)).status).toBe(200)
      clock.advance(61 * 60_000)
      const r = await open(t, shareLink(sh.shareId), vic.headers)
      expect(r.status).toBe(410)
      expect(r.body).toMatch(/expired/)
      expect((await app(cookie)).status).not.toBe(200)
      expect((await s.call('env.share', { expiresIn: '31 days' })).isError).toBe(true)
    })

    it('revoke: whoever may manage it revokes, and the link and its cookie stop at once', async () => {
      await clearShares()
      const sh = await s.tool('env.share', { audience: 'company' })
      const cookie = await enter((await open(t, shareLink(sh.shareId), vic.headers)).location)
      expect((await app(cookie)).status).toBe(200)
      expect((await t.req('DELETE', `/api/previews/shares/${sh.shareId}`, undefined, bo.headers)).status).toBe(403)
      const rv = await t.req('DELETE', `/api/previews/shares/${sh.shareId}`)
      expect(rv.status).toBe(200)
      expect(rv.body).toMatchObject({ status: 'revoked', revokedBy: expect.stringMatching(/^contact:/) })
      expect((await fetchOf(cookie)).status).toBe(403)
      // A page load bounces to the harness, which doesn't let the viewer in any more either.
      const b = await app(cookie)
      expect(b.status).toBe(302)
      expect((await open(t, b.headers.location!, vic.headers)).status).toBe(403)
      expect((await open(t, shareLink(sh.shareId), vic.headers)).status).toBe(410)
    })

    it('revoke closes the sockets the share opened, too', async () => {
      await clearShares()
      const sh = await s.tool('env.share', { audience: 'company' })
      const cookie = await enter((await open(t, shareLink(sh.shareId), vic.headers)).location)
      const ws = await rawUpgrade(pp, '/hmr', { host: label(), origin: `http://${label()}`, cookie })
      expect(ws.status).toBe(101)
      const closed = new Promise<void>((r) => ws.socket!.once('close', () => r()))
      ws.socket!.resume()
      expect((await t.req('DELETE', `/api/previews/shares/${sh.shareId}`)).status).toBe(200)
      await expect(
        Promise.race([closed.then(() => 'closed'), new Promise((r) => setTimeout(() => r('open'), 2000))]),
      ).resolves.toBe('closed')
    })
  })

  describe('personal links (people shares): no sign-in needed', () => {
    it('each person gets their own link; it works for someone with no sign-in at all, and the key leaves the URL', async () => {
      const sh = await s.tool('env.share', { people: [nia.id, mira.id] })
      expect(sh.audience).toBe('people')
      expect(sh.url).toBeUndefined()
      const r = await record(sh.shareId)
      expect(Date.parse(r.data.expiresAt) - Date.parse(r.data.createdAt)).toBe(SHARE_PEOPLE_TTL_MS)
      const link = sh.links.find((l: any) => l.contactId === nia.id)
      expect(link).toMatchObject({ name: 'Nia', url: expect.stringMatching(new RegExp(`^http://${label()}/__mp_preview/s/`)) })
      expect(sh.links.find((l: any) => l.contactId === mira.id).url).not.toBe(link.url)
      const cookie = await enter(link.url)
      expect((await app(cookie)).status).toBe(200)
      const rec = await record(sh.shareId)
      expect(rec.data.accesses.at(-1)).toMatchObject({ by: `contact:${nia.id}`, via: 'link' })
    })

    it('is bound to its preview and its person: on another preview host, or tampered, it opens nothing', async () => {
      const sh = await s.tool('env.share', { people: [nia.id] })
      const u = new URL(sh.links[0].url)
      expect((await rawRequest(pp, u.pathname, { host: `mp-other-5173.${DOMAIN}` })).status).toBe(403)
      expect((await rawRequest(pp, `${u.pathname.slice(0, -4)}AAAA`, { host: label() })).status).toBe(404)
      expect((await rawRequest(pp, u.pathname.replace(nia.id, mira.id), { host: label() })).status).toBe(404)
    })

    it('a forwarded link works for whoever has it (until it expires or the person is taken off), in their name', async () => {
      const sh = await s.tool('env.share', { people: [nia.id] })
      // Another browser, with nothing of Nia's: the link alone is enough (the documented trade-off).
      const cookie = await enter(sh.links[0].url)
      expect((await app(cookie)).status).toBe(200)
      expect((await record(sh.shareId)).data.accesses.every((a: any) => a.by === `contact:${nia.id}`)).toBe(true)
    })

    it('taking one person off stops their link and cookie at once; the others keep theirs', async () => {
      const sh = await s.tool('env.share', { people: [nia.id, mira.id] })
      const niaLink = sh.links.find((l: any) => l.contactId === nia.id).url
      const miraLink = sh.links.find((l: any) => l.contactId === mira.id).url
      const cookie = await enter(niaLink)
      const off = await t.req('DELETE', `/api/previews/shares/${sh.shareId}/people/${nia.id}`)
      expect(off.status).toBe(200)
      expect(off.body.personal.find((p: any) => p.contactId === nia.id)).toMatchObject({
        name: 'Nia',
        revokedAt: expect.any(String),
      })
      expect((await fetchOf(cookie)).status).toBe(403)
      const u = new URL(niaLink)
      expect((await rawRequest(pp, u.pathname, { host: u.host })).status).toBe(404)
      expect((await app(await enter(miraLink))).status).toBe(200)
      // Only managers see the links in the list.
      const asViewer = await t.req('GET', `/api/sessions/${s.session.id}/preview/shares`, undefined, vic.headers)
      expect(asViewer.body.find((x: any) => x.id === sh.shareId).personal.every((p: any) => !p.url)).toBe(true)
    })

    it('expires: the link opens nothing once the share is over', async () => {
      const sh = await s.tool('env.share', { people: [nia.id], expiresIn: '1 hour' })
      const cookie = await enter(sh.links[0].url)
      clock.advance(61 * 60_000)
      const u = new URL(sh.links[0].url)
      expect((await rawRequest(pp, u.pathname, { host: u.host })).status).toBe(410)
      expect((await app(cookie)).status).not.toBe(200)
    })

    it('someone who left the company is refused, even with their own link', async () => {
      const lee = await t.a.services.directory.contacts.create({ name: 'Lee', kind: 'person', access: 'none' })
      const sh = await s.tool('env.share', { people: [lee.id] })
      const cookie = await enter(sh.links[0].url)
      await t.a.services.records.update('contact', lee.id, { status: 'left' })
      clock.advance(10_000)
      expect((await fetchOf(cookie)).status).toBe(403)
      const u = new URL(sh.links[0].url)
      expect((await rawRequest(pp, u.pathname, { host: u.host })).status).toBe(404)
    })
  })

  describe('public shares', () => {
    it('wait for an admin: unapproved, the key opens nothing', async () => {
      const sh = await s.tool('env.share', { audience: 'public' })
      expect(sh.status).toBe('pending')
      const listed = await t.req('GET', '/api/previews/shares')
      const key = new URL(listed.body.shares.find((x: any) => x.id === sh.shareId).publicUrl).searchParams.get('key')!
      const r = await open(t, `${HARNESS}/p/${sh.shareId}?key=${key}`)
      expect(r.status).toBe(410)
      expect(r.body).toMatch(/approve/)
      const direct = await rawRequest(pp, `/__mp_preview/share?id=${sh.shareId}&key=${key}`, { host: label() })
      expect(direct.status).toBe(410)
      expect(setCookieOf(direct.headers, PREVIEW_COOKIE)).toBeUndefined()
      expect((await t.req('POST', `/api/previews/shares/${sh.shareId}/approve`, {}, mira.headers)).status).toBe(403)
    })

    it('approved: open without signing in, with a cookie for that preview only; a wrong key opens nothing', async () => {
      const sh = await s.tool('env.share', { audience: 'public' })
      const ok = await t.req('POST', `/api/previews/shares/${sh.shareId}/approve`, {})
      expect(ok.status).toBe(200)
      expect(ok.body.status).toBe('active')
      const link = ok.body.publicUrl as string
      expect(link.startsWith(`${HARNESS}/p/${sh.shareId}?key=`)).toBe(true)
      const st = await s.tool('env.status', {})
      expect(st.shares.find((x: any) => x.shareId === sh.shareId).url).toBe(link)

      const r = await open(t, link)
      expect(r.status).toBe(302)
      expect(new URL(r.location).pathname).toBe('/__mp_preview/share')
      expect(r.setCookie).toEqual([])
      const cookie = await enter(r.location)
      expect((await app(cookie)).status).toBe(200)
      expect((await app(cookie, `mp-other-5173.${DOMAIN}`)).status).toBe(403)
      expect((await record(sh.shareId)).data.accesses.at(-1)).toMatchObject({ by: 'public', via: 'key' })

      expect((await open(t, link.replace(/key=.*/, 'key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'))).status).toBe(404)
      expect((await rawRequest(pp, `/__mp_preview/share?id=${sh.shareId}&key=nope`, { host: label() })).status).toBe(404)

      await t.req('DELETE', `/api/previews/shares/${sh.shareId}`)
      expect((await app(cookie)).status).not.toBe(200)
      expect((await open(t, link)).status).toBe(410)
    })

    it('an admin shares publicly at once from the UI; a member’s public share waits', async () => {
      const byAdmin = await t.req('POST', `/api/sessions/${s.session.id}/preview/shares`, { port: 5173, audience: 'public' })
      expect(byAdmin.status).toBe(201)
      expect(byAdmin.body.status).toBe('active')
      const byMember = await t.req(
        'POST',
        `/api/sessions/${s.session.id}/preview/shares`,
        { port: 5173, audience: 'public', expiresIn: '2 hours' },
        mira.headers,
      )
      expect(byMember.status).toBe(201)
      expect(byMember.body.status).toBe('pending')
      expect((await t.req('POST', `/api/sessions/${s.session.id}/preview/shares`, { port: 5173 }, vic.headers)).status).toBe(403)
      expect((await t.req('POST', `/api/sessions/${s.session.id}/preview/shares`, { port: 22 })).status).toBe(422)
      const all = await t.req('GET', '/api/previews/shares')
      expect(all.body.publicShares).toBe(true)
      expect((await t.req('GET', '/api/previews/shares', undefined, mira.headers)).status).toBe(403)
      // The generic records API doesn't show shares (their salts) at all.
      expect((await t.req('GET', `/api/records/${PREVIEW_SHARE_KIND}`)).status).toBeGreaterThanOrEqual(400)
    })

    it('rate limits key and link tries on the preview origin', async () => {
      let last = 0
      for (let i = 0; i < 31; i++) last = (await rawRequest(pp, '/__mp_preview/share?id=psh_x&key=y', { host: label() })).status
      expect(last).toBe(429)
      expect((await rawRequest(pp, '/__mp_preview/s/psh_x.con_y.zzzzzzzzzzzzzzzzzzzz', { host: label() })).status).toBe(429)
      clock.advance(61_000)
    })
  })

  it('the harness never answers on a preview origin, /p/ and /previews/open included', async () => {
    const sh = await s.tool('env.share', { audience: 'company' })
    expect((await t.a.app.request(`http://${label()}/p/${sh.shareId}`, { headers: mira.headers })).status).toBe(403)
    expect(
      (await t.a.app.request(`http://${label()}/previews/open?env=${envId}&port=5173`, { headers: mira.headers })).status,
    ).toBe(403)
  })

  it('shares die with their environment', async () => {
    const sh = await s.tool('env.share', { audience: 'company' })
    const ppl = await s.tool('env.share', { people: [nia.id] })
    const cookie = await enter((await open(t, shareLink(sh.shareId), vic.headers)).location)
    expect((await app(cookie)).status).toBe(200)
    await s.tool('env.down', {})
    await t.settle()
    expect((await record(sh.shareId)).data.endedAt).toBeTruthy()
    expect((await record(ppl.shareId)).data.endedAt).toBeTruthy()
    expect((await open(t, shareLink(sh.shareId), vic.headers)).status).toBe(410)
    expect((await app(cookie)).status).not.toBe(200)
    const u = new URL(ppl.links[0].url)
    expect((await rawRequest(pp, u.pathname, { host: u.host })).status).not.toBe(302)
    expect((await s.call('env.share', {})).isError).toBe(true)
  })
})

describe('port mode (one preview origin), public shares off (the default)', () => {
  let t: T
  let s: Awaited<ReturnType<typeof session>>
  let up: Awaited<ReturnType<typeof upstreamApp>>
  let pp: number
  let envId: string
  let mira: Awaited<ReturnType<typeof person>>

  beforeAll(async () => {
    up = await upstreamApp()
    pp = await freePort()
    const rt = fakeRuntime()
    t = await testApp({
      http: true,
      env: { PREVIEW_PORT: String(pp), PUBLIC_URL: HARNESS, ENV_IDLE_STOP_MINUTES: '0' },
      overrides: { containers: rt },
    })
    mira = await person(t, 'Mira', 'member')
    s = await session(t)
    envId = (await s.tool('env.up', { image: 'node:22', expose: [8080] })).envId
    rt.servePreview(envId, 8080, { host: '127.0.0.1', port: up.port })
  })
  afterAll(async () => {
    await t?.close()
    await up?.close()
  })

  it("the preview's address is the origin's entry point for it; opened without a cookie it bounces, then remembers", async () => {
    const p = await s.tool('env.preview', {})
    const u = new URL(p.url)
    expect(u.origin).toBe(`http://mp.test:${pp}`)
    expect(u.pathname).toBe('/__mp_preview/open')
    const host = `mp.test:${pp}`
    const b = await rawRequest(pp, `${u.pathname}${u.search}`, { host })
    expect(b.status).toBe(302)
    const h = await open(t, b.headers.location!, mira.headers)
    expect(h.status).toBe(302)
    const tu = new URL(h.location)
    const ex = await rawRequest(pp, `${tu.pathname}${tu.search}`, { host })
    expect(ex.headers.location).toBe('/')
    const cookies = (ex.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]!).join('; ')
    expect(cookies).toMatch(/mp_preview_where=/)
    expect((await rawRequest(pp, '/echo', { host, cookie: cookies })).status).toBe(200)
    // With the cookie, the entry point goes straight to the app.
    expect((await rawRequest(pp, `${u.pathname}${u.search}`, { host, cookie: cookies })).headers.location).toBe('/')
    // Its preview cookie gone (expired), the remembered preview still bounces a page load.
    const where = cookies.split('; ').find((c) => c.startsWith('mp_preview_where='))!
    const again = await rawRequest(pp, '/page', { host, cookie: where })
    expect(again.status).toBe(302)
    expect(new URL(again.headers.location!).searchParams.get('path')).toBe('/page')
    // The app never sees either cookie.
    const seen = JSON.parse((await rawRequest(pp, '/echo', { host, cookie: cookies })).body)
    expect(seen.headers.cookie).toBeUndefined()
  })

  it('env.share and the API refuse public shares, even for admins', async () => {
    const r = await s.call('env.share', { audience: 'public' })
    expect(r.isError).toBe(true)
    expect(JSON.stringify(r.output)).toMatch(/public shares are off/)
    expect((await t.req('POST', `/api/sessions/${s.session.id}/preview/shares`, { port: 8080, audience: 'public' })).status).toBe(
      403,
    )
    expect((await t.req('GET', '/api/previews/shares')).body.publicShares).toBe(false)
  })

  it('a public share made while they were on, even approved, opens nothing once they are off', async () => {
    const shares = t.a.services.previewShares
    const rec = await t.a.services.records.create(PREVIEW_SHARE_KIND, {
      ...(await shares.create({ sessionId: s.session.id, port: 8080, by: { kind: 'employee', id: 'emp_x' } })).data,
      audience: 'public',
      keySalt: 'salt',
      approvedAt: new Date().toISOString(),
      approvedBy: 'contact:con_x',
    })
    const key = shares.keyOf(rec as never)!
    const r = await open(t, `${HARNESS}/p/${rec.id}?key=${key}`)
    expect(r.status).toBe(410)
    expect(r.body).toMatch(/public shares are off/i)
    expect((await t.req('POST', `/api/previews/shares/${rec.id}/approve`, {})).status).toBe(403)
  })
})

describe('share lifetimes', () => {
  it('default 24 hours (7 days for people), durations or seconds, at least a minute and at most 30 days', () => {
    expect(shareTtlMs(undefined)).toBe(SHARE_DEFAULT_TTL_MS)
    expect(shareTtlMs(undefined, SHARE_PEOPLE_TTL_MS)).toBe(7 * 24 * 3600_000)
    expect(shareTtlMs('2 hours')).toBe(2 * 3600_000)
    expect(shareTtlMs(90)).toBe(90_000)
    expect(shareTtlMs('30 days')).toBe(SHARE_MAX_TTL_MS)
    expect(() => shareTtlMs('31 days')).toThrow(/30 days/)
    expect(() => shareTtlMs(10)).toThrow(/minute/)
    expect(() => shareTtlMs(-1)).toThrow()
    expect(() => shareTtlMs('soon')).toThrow()
  })
})
