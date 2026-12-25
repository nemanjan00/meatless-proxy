import { ManualClock, newId } from '@mp/core'
import { solidPng } from '@mp/files'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ARTIFACT_SANDBOX, ArtifactSigner, artifactCsp } from '../src/artifacts/index.ts'
import { testApp, type TestApp } from './helpers.ts'
import { freePort, rawRequest } from './preview-helpers.ts'

type T = TestApp & { port: number | null }

/** A person with this access, and their bearer headers. */
async function person(t: T, name: string, access: 'viewer' | 'member' | 'admin') {
  const c = await t.a.services.directory.contacts.create({
    name,
    kind: 'person',
    access,
    email: `${name.toLowerCase()}@example.com`,
  })
  return { id: c.id, headers: await t.as(c.id, { access }) }
}

/** A session of the bootstrap employee working for `requesterId`, and a way to call stdlib tools as its run. */
async function work(t: T, requesterId?: string, handle = 'meatless') {
  const s = t.a.services
  const employee = (await s.directory.employees.byHandle(handle))!
  const ses = await s.sessions.create({ employeeId: employee.id, title: 'Reports' })
  const tool = async (name: string, args: unknown) => {
    const callId = newId('call')
    const r = await s.tools.execute(name, args, {
      employeeId: employee.id,
      sessionId: ses.id,
      runId: 'run_test',
      callId,
      idempotencyKey: `run_test:0:${callId}`,
      ...(requesterId ? { requesterId } : {}),
      secrets: {},
      signal: new AbortController().signal,
      logger: s.logger,
      clock: s.clock,
      emit: () => {},
    })
    return r as { output: any; isError?: boolean }
  }
  return { employee, session: ses, tool }
}

describe('artifacts through the API and the artifact origin (port mode)', () => {
  let t: T
  let pp: number
  let ana: { id: string; headers: Record<string, string> }
  let bo: { id: string; headers: Record<string, string> }
  let cy: { id: string; headers: Record<string, string> }
  let vic: { id: string; headers: Record<string, string> }
  let w: Awaited<ReturnType<typeof work>>
  const harnessHost = () => `127.0.0.1:${t.port}`
  const previewHost = () => `127.0.0.1:${pp}`

  const api = async (headers: Record<string, string>, method: string, path: string, body?: unknown) => {
    const res = await t.a.app.request(`http://${harnessHost()}${path}`, {
      method,
      headers: { host: harnessHost(), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const text = await res.text()
    return { status: res.status, body: text ? (JSON.parse(text) as any) : undefined, headers: res.headers }
  }
  /** Opens an artifact as `headers` the way the UI does: a token, exchanged on the artifact origin for a path. */
  const open = async (headers: Record<string, string>, id: string, body: unknown = {}) => {
    const tok = await api(headers, 'POST', `/api/artifacts/${id}/open`, body)
    expect(tok.status).toBe(200)
    const u = new URL(tok.body.url)
    const res = await rawRequest(pp, `${u.pathname}${u.search}`, { host: u.host, 'sec-fetch-dest': 'iframe' })
    return { tok: tok.body, res }
  }
  /** A request from the harness's frame (`Sec-Fetch-Dest: iframe`, the default) or of the kind given. */
  const get = (path: string, headers: Record<string, string> = {}) =>
    rawRequest(pp, path, { host: previewHost(), 'sec-fetch-dest': 'iframe', ...headers })

  beforeAll(async () => {
    pp = await freePort()
    // No container runtime: previews are off, the listener still serves artifacts.
    t = await testApp({ http: true, env: { PREVIEW_PORT: String(pp), ARTIFACT_CDNS: 'https://cdn.example.com' } })
    ana = await person(t, 'Ana', 'member')
    bo = await person(t, 'Bo', 'member')
    cy = await person(t, 'Cy', 'member')
    vic = await person(t, 'Vic', 'viewer')
    w = await work(t, ana.id)
  })
  afterAll(async () => {
    await t?.close()
  })

  it('runs the listener for artifacts while live previews are off', () => {
    expect(t.a.previews.enabled).toBe(false)
    expect(t.a.previews.port()).toBe(pp)
    expect(t.a.artifacts.viewable).toBe(true)
  })

  let reportId: string

  it('an employee publishes a page with its files, and gets a link; the session lists it', async () => {
    const s = t.a.services
    await s.files.write(
      w.employee.id,
      '/reports/q3/index.html',
      '<h1>Q3</h1><img src="img/chart.png"><script src="app.js"></script>',
    )
    await s.files.write(w.employee.id, '/reports/q3/app.js', 'document.title = "Q3"')
    await s.files.write(w.employee.id, '/charts/chart.png', Buffer.from(solidPng(4, 4, [0, 128, 255, 255])).toString('base64'), {
      encoding: 'base64',
    })
    const r = await w.tool('artifacts.publish', {
      title: 'Q3 report',
      path: '/work/files/reports/q3',
      files: [{ path: '/charts/chart.png', as: 'img/chart.png' }],
    })
    expect(r.isError).toBeFalsy()
    reportId = r.output.id
    expect(r.output).toMatchObject({ kind: 'html', version: 1, url: `/a/${reportId}` })
    expect(r.output.files).toEqual(['app.js', 'img/chart.png', 'index.html'])
    expect(r.output.note).toContain('Only the person you work for')
    // The session that made it shows it, and lists it.
    const ses = await s.sessions.get(w.session.id)
    expect(JSON.stringify(ses!.data.meta?.produced)).toContain(reportId)
    const bySession = await api(ana.headers, 'GET', `/api/artifacts?sessionId=${w.session.id}`)
    expect(bySession.body.map((a: any) => a.id)).toEqual([reportId])
  })

  it('is private to the requester and admins: others get 404, in lists too', async () => {
    const mine = await api(ana.headers, 'GET', `/api/artifacts/${reportId}`)
    expect(mine.status).toBe(200)
    expect(mine.body).toMatchObject({
      title: 'Q3 report',
      ownerName: expect.any(String),
      requesterName: 'Ana',
      canManage: true,
      viewable: true,
      access: { level: 'private', label: 'Ana and admins' },
      public: { enabled: false },
    })
    expect(mine.body.versions[0].files.map((f: any) => f.path)).toEqual(['app.js', 'img/chart.png', 'index.html'])
    expect((await t.req('GET', `/api/artifacts/${reportId}`)).status).toBe(200) // the admin
    expect((await api(bo.headers, 'GET', `/api/artifacts/${reportId}`)).status).toBe(404)
    expect((await api(bo.headers, 'POST', `/api/artifacts/${reportId}/open`, {})).status).toBe(404)
    expect((await api(bo.headers, 'GET', '/api/artifacts')).body.map((a: any) => a.id)).not.toContain(reportId)
    expect((await api({}, 'GET', '/api/artifacts')).status).toBe(401)
    // Not through the generic records API either.
    expect((await t.req('GET', `/api/records/artifact/${reportId}`)).status).toBe(404)
    expect((await t.req('GET', '/api/records/artifact_version')).status).toBe(404)
  })

  it('opens on the artifact origin with a strict CSP, never a cookie, and files resolve relative to the page', async () => {
    const { tok, res } = await open(ana.headers, reportId)
    expect(tok.origin).toBe(`http://${previewHost()}`)
    expect(tok.sandbox).toBe(ARTIFACT_SANDBOX)
    expect(tok.sandbox).not.toContain('allow-same-origin')
    expect(tok.url).toMatch(new RegExp(`^http://${previewHost()}/__mp_preview/artifacts/open\\?token=mpa_`))
    expect(res.status).toBe(302)
    expect(res.headers['set-cookie']).toBeUndefined()
    const loc = res.headers.location!
    expect(loc).toMatch(/^\/__mp_preview\/artifacts\/v\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\/index\.html$/)

    const page = await get(loc, { cookie: 'mp_session=whatever; mp_csrf=x' })
    expect(page.status).toBe(200)
    expect(page.body).toContain('<h1>Q3</h1>')
    expect(page.headers['content-type']).toBe('text/html; charset=utf-8')
    expect(page.headers['set-cookie']).toBeUndefined()
    expect(page.headers['x-content-type-options']).toBe('nosniff')
    expect(page.headers['referrer-policy']).toBe('no-referrer')
    const csp = page.headers['content-security-policy'] as string
    const base = `http://${previewHost()}${loc.replace(/index\.html$/, '')}`
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain(`connect-src ${base};`)
    expect(csp).toContain(`script-src ${base} 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' https://cdn.example.com`)
    expect(csp).toContain(`frame-ancestors http://${harnessHost()}`)
    expect(csp).toContain(`sandbox ${ARTIFACT_SANDBOX}`)
    expect(csp).not.toContain('allow-same-origin')
    expect(csp).toContain("form-action 'none'")

    const js = await get(loc.replace('index.html', 'app.js'))
    expect(js.status).toBe(200)
    expect(js.headers['content-type']).toBe('text/javascript; charset=utf-8')
    expect(js.headers['access-control-allow-origin']).toBe('*')
    const img = await get(loc.replace('index.html', 'img/chart.png'))
    expect(img.status).toBe(200)
    expect(img.headers['content-type']).toBe('image/png')
    expect((await get(loc.replace('index.html', 'nope.js'))).status).toBe(404)
    expect((await get(loc.replace('index.html', '..%2F..%2Fetc%2Fpasswd'))).status).toBe(400)
    // A path without a file goes to the page.
    const root = await get(loc.replace('index.html', ''))
    expect(root.status).toBe(302)
    expect(root.headers.location).toBe(loc)
  })

  it('a token works once, only on the artifact origin; a forged or foreign path is refused', async () => {
    const tok = await api(ana.headers, 'POST', `/api/artifacts/${reportId}/open`, {})
    const u = new URL(tok.body.url)
    expect((await rawRequest(pp, `${u.pathname}${u.search}`, { host: u.host, 'sec-fetch-dest': 'iframe' })).status).toBe(302)
    const again = await rawRequest(pp, `${u.pathname}${u.search}`, { host: u.host, 'sec-fetch-dest': 'iframe' })
    expect(again.status).toBe(401)
    expect(again.body).toContain('already used')
    expect((await get('/__mp_preview/artifacts/open?token=mpa_nope.nope')).status).toBe(401)
    expect((await get('/__mp_preview/artifacts/v/abc.def/index.html')).status).toBe(401)
    expect((await get('/__mp_preview/artifacts/open?token=x', {})).headers['set-cookie']).toBeUndefined()
    // Not a method that changes anything.
    expect((await rawRequest(pp, '/__mp_preview/artifacts/open', { host: previewHost() }, { method: 'POST' })).status).toBe(405)
  })

  it('binds a tab to its browser: a copied link goes back to the harness, the hand-off sets the cookie', async () => {
    const harness = (path: string, headers: Record<string, string> = {}) =>
      t.a.app.request(`http://${harnessHost()}${path}`, { headers: { host: harnessHost(), ...headers } })
    const own = `/__mp_preview/artifacts/s/${reportId}`
    const { res } = await open(ana.headers, reportId)
    const loc = res.headers.location!
    // The frame's path, copied and opened as a page in a browser without the cookie: back to the harness's hand-off.
    const copied = await get(loc, { 'sec-fetch-dest': 'document' })
    expect(copied.status).toBe(302)
    expect(copied.headers.location).toMatch(new RegExp(`^http://${harnessHost()}/a/${reportId}\\?open=1&v=\\d+$`))
    expect(copied.headers['referrer-policy']).toBe('no-referrer')
    // No fetch metadata at all counts as a page.
    expect((await rawRequest(pp, loc, { host: previewHost() })).status).toBe(302)
    // The page's files, requested from the frame, need the path only.
    expect((await get(loc.replace('index.html', 'app.js'), { 'sec-fetch-dest': 'script' })).status).toBe(200)
    // The artifact's own link without the cookie: the hand-off too.
    const bare = await get(own, { 'sec-fetch-dest': 'document' })
    expect(bare.status).toBe(302)
    expect(bare.headers.location).toBe(`http://${harnessHost()}/a/${reportId}?open=1`)

    // The hand-off: signed in and allowed, a token for this browser, exchanged for the cookie; the tab lands on the
    // artifact's own link.
    const hand = await harness(`/a/${reportId}?open=1`, ana.headers)
    expect(hand.status).toBe(302)
    const u = new URL(hand.headers.get('location')!)
    expect(u.pathname).toBe('/__mp_preview/artifacts/open')
    const ex = await rawRequest(pp, `${u.pathname}${u.search}`, { host: u.host, 'sec-fetch-dest': 'document' })
    expect(ex.status).toBe(302)
    expect(ex.headers.location).toBe(own)
    const set = [ex.headers['set-cookie']].flat() as string[]
    // Over plain http only the Lax cookie (a SameSite=None twin needs https).
    expect(set).toHaveLength(1)
    expect(set[0]).toMatch(new RegExp(`^mpa_${reportId}=[^;]+; Path=/; Max-Age=28800; HttpOnly; SameSite=Lax$`))
    const jar = set.map((c) => c.split(';')[0]).join('; ')

    // The artifact alone: a host page framing it (no harness), the cookie renewed.
    const host = await get(own, { 'sec-fetch-dest': 'document', cookie: jar })
    expect(host.status).toBe(200)
    expect(host.headers['referrer-policy']).toBe('no-referrer')
    expect(host.headers['content-security-policy']).toContain("frame-ancestors 'none'")
    expect(host.headers['content-security-policy']).toContain(`script-src http://${previewHost()}${own}/_mp/host.js`)
    expect([host.headers['set-cookie']].flat()[0]).toMatch(new RegExp(`^mpa_${reportId}=`))
    const src = /<iframe[^>]* src="([^"]+)"/.exec(host.body)![1]!.replaceAll('&amp;', '&')
    expect(host.body).toContain('sandbox="allow-scripts')
    expect(host.body).not.toContain('allow-same-origin')
    const framed = await get(src, { 'sec-fetch-dest': 'iframe' })
    expect(framed.status).toBe(200)
    expect(framed.body).toContain('<h1>Q3</h1>')
    expect(framed.headers['content-security-policy']).toContain(`frame-ancestors http://${harnessHost()} http://${previewHost()}`)
    const hostJs = await get(`${own}/_mp/host.js`, { 'sec-fetch-dest': 'script' })
    expect(hostJs.status).toBe(200)
    expect(hostJs.headers['content-type']).toBe('text/javascript; charset=utf-8')
    const fresh = await get(`${own}/_mp/frame`, { 'sec-fetch-dest': 'empty', cookie: jar })
    expect(JSON.parse(fresh.body)).toMatchObject({ src: expect.stringMatching(/^\/__mp_preview\/artifacts\/v\//) })
    expect((await get(`${own}/_mp/frame`, { 'sec-fetch-dest': 'empty' })).status).toBe(403)
    // The bound frame path opened as a page goes to the artifact's own link (with the cookie) or the hand-off.
    expect((await get(src, { 'sec-fetch-dest': 'document', cookie: jar })).headers.location).toBe(own)
    expect((await get(src, { 'sec-fetch-dest': 'document' })).headers.location).toMatch(/\/a\/art_\w+\?open=1/)
    // Another browser with only the URL, or a forged cookie: back to the harness.
    expect((await get(own, { 'sec-fetch-dest': 'document', cookie: jar.replace(/=.{8}/, '=AAAAAAAA') })).status).toBe(302)

    // An expired frame path: its files are refused; as a page, a bound tab goes to the artifact's own link.
    const signer = t.a.artifacts.signer as unknown as { pathTtlMs: number }
    const ttl = signer.pathTtlMs
    signer.pathTtlMs = -1000
    const expired = `/__mp_preview/artifacts/v/${t.a.artifacts.signer.path({ artifactId: reportId, version: 1, contactId: ana.id })}/index.html`
    signer.pathTtlMs = ttl
    expect((await get(expired, { 'sec-fetch-dest': 'script' })).status).toBe(401)
    expect((await get(expired, { 'sec-fetch-dest': 'document', cookie: jar })).headers.location).toBe(own)
    expect((await get(expired, { 'sec-fetch-dest': 'document' })).headers.location).toMatch(/\/a\/art_\w+\?open=1&v=1/)

    // Not signed in: the hand-off signs in first and comes back; someone it isn't shared with gets 404.
    const anon = await harness(`/a/${reportId}?open=1`)
    expect(anon.headers.get('location')).toBe(`/auth/signin?next=${encodeURIComponent(`/a/${reportId}?open=1`)}`)
    expect((await harness(`/a/${reportId}?open=1`, cy.headers)).status).toBe(404)
    // The API gives both links: its own and the dashboard's.
    const d = (await api(ana.headers, 'GET', `/api/artifacts/${reportId}`)).body
    expect(d.url).toBe(`http://${previewHost()}${own}`)
    expect(d.link).toMatch(new RegExp(`/a/${reportId}$`))
  })

  it('the harness never serves artifacts, and refuses the artifact origin', async () => {
    const { res } = await open(ana.headers, reportId)
    const onHarness = await t.a.app.request(`http://${harnessHost()}${res.headers.location}`, {
      headers: { host: harnessHost(), ...ana.headers },
    })
    expect(onHarness.status).toBe(404)
    expect(await onHarness.text()).not.toContain('<h1>Q3</h1>')
    // The harness answers nothing on the artifact (preview) origin, nor to it.
    const asPreview = await t.a.app.request(`http://${previewHost()}/api/artifacts`, {
      headers: { host: previewHost(), ...ana.headers },
    })
    expect(asPreview.status).toBe(403)
    const fromPreview = await t.a.app.request(`http://${harnessHost()}/api/artifacts`, {
      headers: { host: harnessHost(), origin: `http://${previewHost()}`, ...ana.headers },
    })
    expect(fromPreview.status).toBe(403)
  })

  it('shares with a person, a channel’s members and the company; access follows at once', async () => {
    const { res } = await open(ana.headers, reportId)
    const loc = res.headers.location!
    // Bo can't use Ana's path: it's hers, and checked against her access.
    expect((await api(bo.headers, 'GET', `/api/artifacts/${reportId}`)).status).toBe(404)
    // Bo may not change who sees it; Ana may.
    expect(
      (await api(bo.headers, 'PUT', `/api/artifacts/${reportId}/sharing`, { contacts: [bo.id], channels: [], company: false }))
        .status,
    ).toBe(404)
    const shared = await api(ana.headers, 'PUT', `/api/artifacts/${reportId}/sharing`, {
      contacts: [bo.id],
      channels: [],
      company: false,
    })
    expect(shared.status).toBe(200)
    expect(shared.body.sharing.contacts).toEqual([{ id: bo.id, name: 'Bo' }])
    expect(shared.body.access).toMatchObject({ level: 'shared', label: 'Ana, 1 person' })
    expect((await api(bo.headers, 'GET', `/api/artifacts/${reportId}`)).body.canManage).toBe(false)
    const boOpen = await open(bo.headers, reportId)
    expect(boOpen.res.status).toBe(302)
    const boLoc = boOpen.res.headers.location!
    expect((await get(boLoc)).status).toBe(200)
    expect(
      (await api(bo.headers, 'PUT', `/api/artifacts/${reportId}/sharing`, { contacts: [], channels: [], company: true })).status,
    ).toBe(403)

    // A channel: its members, now.
    const s = t.a.services
    const ch = await s.chat.createChannel({ name: 'quarterly', createdBy: { kind: 'contact', id: ana.id } })
    await s.chat.addMember(ch.id, { kind: 'contact', id: cy.id })
    expect((await api(cy.headers, 'GET', `/api/artifacts/${reportId}`)).status).toBe(404)
    const byEmployee = await w.tool('artifacts.share', { id: reportId, with: ['#quarterly'] })
    expect(byEmployee.isError).toBeFalsy()
    expect(byEmployee.output.sharedWith.channels).toEqual([ch.id])
    expect((await api(cy.headers, 'GET', `/api/artifacts/${reportId}`)).status).toBe(200)
    const cyLoc = (await open(cy.headers, reportId)).res.headers.location!
    expect((await get(cyLoc)).status).toBe(200)
    await s.chat.removeMember(ch.id, { kind: 'contact', id: cy.id })
    expect((await api(cy.headers, 'GET', `/api/artifacts/${reportId}`)).status).toBe(404)

    // Unsharing Bo closes his open path too (the origin's cache is dropped on the change).
    await api(ana.headers, 'PUT', `/api/artifacts/${reportId}/sharing`, { contacts: [], channels: [ch.id], company: false })
    expect((await get(boLoc)).status).toBe(404)
    // Ana's own path still works.
    expect((await get(loc)).status).toBe(200)

    // The company: everyone signed in, viewers too.
    expect((await api(vic.headers, 'GET', `/api/artifacts/${reportId}`)).status).toBe(404)
    await w.tool('artifacts.share', { id: reportId, with: 'company' })
    expect((await api(vic.headers, 'GET', `/api/artifacts/${reportId}`)).body.access.level).toBe('company')
    expect((await open(vic.headers, reportId)).res.status).toBe(302)
    await w.tool('artifacts.share', { id: reportId, with: 'company', unshare: true })
    expect((await api(vic.headers, 'GET', `/api/artifacts/${reportId}`)).status).toBe(404)

    const history = (await api(ana.headers, 'GET', `/api/artifacts/${reportId}`)).body.history
    expect(history.map((h: any) => [h.action, h.target?.name ?? null, h.by.name])).toEqual([
      ['share', 'Bo', 'Ana'],
      ['share', '#quarterly', expect.any(String)],
      ['unshare', 'Bo', 'Ana'],
      ['company', null, expect.any(String)],
      ['uncompany', null, expect.any(String)],
    ])
  })

  it('the employee refuses what it cannot share with, and others’ artifacts', async () => {
    expect((await w.tool('artifacts.share', { id: reportId, with: '#no-such-channel' })).isError).toBe(true)
    expect((await w.tool('artifacts.share', { id: reportId, with: 'public' })).output.error).toMatch(/public links are off/)
    expect((await w.tool('artifacts.share', { id: 'art_nope', with: 'company' })).isError).toBe(true)
    // A DM the employee isn't in.
    const dm = await t.a.services.chat.openDm(
      [
        { kind: 'contact', id: ana.id },
        { kind: 'contact', id: bo.id },
      ],
      { kind: 'contact', id: ana.id },
    )
    expect((await w.tool('artifacts.share', { id: reportId, with: dm.id })).isError).toBe(true)
  })

  it('new versions keep the link; old versions open on request', async () => {
    const s = t.a.services
    await s.files.write(w.employee.id, '/reports/q3/index.html', '<h1>Q3 v2</h1>')
    const v2 = await w.tool('artifacts.publish', { id: reportId, path: '/reports/q3' })
    expect(v2.output).toMatchObject({ id: reportId, version: 2 })
    const cur = await open(ana.headers, reportId)
    expect((await get(cur.res.headers.location!)).body).toContain('Q3 v2')
    const old = await open(ana.headers, reportId, { version: 1 })
    expect((await get(old.res.headers.location!)).body).toContain('<h1>Q3</h1>')
    expect((await api(ana.headers, 'POST', `/api/artifacts/${reportId}/open`, { version: 9 })).status).toBe(404)
    expect((await api(ana.headers, 'POST', `/api/artifacts/${reportId}/open`, { version: 'x' })).status).toBe(400)
    const got = await w.tool('artifacts.get', { id: reportId, version: 1 })
    expect(got.output.content).toContain('<h1>Q3</h1>')
    expect(got.output.versions.map((v: any) => v.version)).toEqual([2, 1])
  })

  it('lets another employee read an artifact shared where it can see it, never change it', async () => {
    const s = t.a.services
    const bot = await s.directory.employees.create({ name: 'Billing Bot', toolAllow: ['**'] })
    const other = await work(t, undefined, bot.key ?? 'billing-bot')
    const id = (await w.tool('artifacts.publish', { title: 'Retention notes', markdown: '# Retention' })).output.id
    // Private to its owner and requester: another employee can't see it.
    const hidden = await other.tool('artifacts.get', { id })
    expect(hidden.isError).toBe(true)
    expect(hidden.output.error).toMatch(/not found/)

    await w.tool('artifacts.share', { id, with: 'company' })
    const got = await other.tool('artifacts.get', { id })
    expect(got.isError).toBeFalsy()
    expect(got.output).toMatchObject({ id, yours: false, owner: w.employee.data.name })
    expect(got.output.content).toBeTruthy()
    expect(got.output).not.toHaveProperty('sharedWith')
    expect(got.output).not.toHaveProperty('publicUrl')
    // Reading isn't owning.
    expect((await other.tool('artifacts.publish', { id, title: 'Mine now', markdown: '# x' })).isError).toBe(true)
    expect((await other.tool('artifacts.share', { id, with: 'company', unshare: true })).isError).toBe(true)
    // The owner still sees all of it.
    expect((await w.tool('artifacts.get', { id })).output).toHaveProperty('sharedWith')
  })

  it('renders Markdown and CSV as kit pages that run only the kit; downloads are attachments', async () => {
    const md = await w.tool('artifacts.publish', {
      title: 'Notes',
      markdown: '# Notes\n\n<script>x()</script>\n\n| a |\n|---|\n| 1 |',
    })
    const page = await get((await open(ana.headers, md.output.id)).res.headers.location!)
    expect(page.body).toContain('Notes')
    expect(page.body).toContain('<table')
    expect(page.body).not.toContain('<script>x()')
    expect(page.body).toContain('&lt;script&gt;')
    // Every script tag is the kit's, or inert data.
    for (const tag of page.body.match(/<script[^>]*>/g) ?? [])
      expect(tag).toMatch(/src="(?:\.\.\/)*_kit\/|type="application\/json"/)
    const csp = page.headers['content-security-policy'] as string
    const base = `http://127.0.0.1:${pp}${(await open(ana.headers, md.output.id)).res.headers.location!.replace(/index\.md$/, '')}`
    expect(csp).toMatch(/script-src \S+\/_kit\/ 'wasm-unsafe-eval';/)
    expect(csp).not.toContain("'unsafe-inline' 'unsafe-eval'")
    expect(base).toContain('/__mp_preview/artifacts/v/')

    await t.a.services.files.write(w.employee.id, '/exports/people.csv', 'name,team\nAna,Design\n<b>Bo</b>,Ops\n')
    const csv = await w.tool('artifacts.publish', { title: 'People', path: '/exports/people.csv' })
    expect(csv.output.kind).toBe('file')
    const loc = (await open(ana.headers, csv.output.id)).res.headers.location!
    const table = await get(loc)
    expect(table.body).toContain('name')
    expect(table.body).toContain('&lt;b&gt;Bo&lt;/b&gt;')
    expect(table.body).not.toContain('<b>Bo</b>')
    const dl = await get(`${loc}?download=1`)
    expect(dl.headers['content-disposition']).toBe('attachment; filename="people.csv"')
    expect(dl.body).toBe('name,team\nAna,Design\n<b>Bo</b>,Ops\n')

    // Downloading a page: never rendered.
    const html = await open(ana.headers, reportId, { download: true })
    const file = await get(html.res.headers.location!)
    expect(html.res.headers.location).toMatch(/\?download=1$/)
    expect(file.headers['content-type']).toBe('application/octet-stream')
    expect(file.headers['content-disposition']).toBe('attachment; filename="index.html"')

    // Downloading a sheet: a CSV of it, formulas moved down one row for the header, not its sheet.json.
    await t.a.services.files.write(w.employee.id, '/exports/budget.csv', 'team,budget,spent,left\nDesign,"1,200",800,=B1-C1\n')
    const sheet = await w.tool('artifacts.publish', { title: 'Q3 budget', type: 'sheet', path: '/exports/budget.csv' })
    expect(sheet.output.kind).toBe('sheet')
    const sheetDl = await open(ana.headers, sheet.output.id, { download: true })
    const got = await get(sheetDl.res.headers.location!)
    expect(got.headers['content-type']).toBe('text/csv; charset=utf-8')
    expect(got.headers['content-disposition']).toBe('attachment; filename="Q3 budget.csv"')
    expect(got.body).toBe('\ufeffteam,budget,spent,left\r\nDesign,"1,200",800,=B2-C2')
  })

  it('public links stay off unless the deployment allows them', async () => {
    expect((await api(ana.headers, 'POST', `/api/artifacts/${reportId}/public`, { action: 'create' })).status).toBe(403)
    expect((await api(ana.headers, 'POST', `/api/artifacts/${reportId}/public`, { action: 'request' })).status).toBe(403)
    expect((await t.req('POST', `/api/artifacts/${reportId}/public`, { action: 'approve' })).status).toBe(403)
    expect((await api(ana.headers, 'GET', `/api/artifacts/${reportId}`)).body.public).toMatchObject({ enabled: false })
    expect((await w.tool('artifacts.share', { id: reportId, with: 'public' })).isError).toBe(true)
    // Anonymous visitors of the link sign in first (the deployment's one-click way), then come back to it.
    const r = await t.a.app.request(`http://${harnessHost()}/a/${reportId}`, { headers: { host: harnessHost() } })
    expect(r.status).toBe(302)
    expect(r.headers.get('location')).toMatch(/^\/auth\/signin\?next=%2Fa%2Fart_\w+$/)
  })

  it('deleting is for admins', async () => {
    const tmp = await w.tool('artifacts.publish', { title: 'Scratch', html: 'x' })
    expect((await api(ana.headers, 'DELETE', `/api/artifacts/${tmp.output.id}`)).status).toBe(403)
    expect((await t.req('DELETE', `/api/artifacts/${tmp.output.id}`)).status).toBe(204)
    expect((await api(ana.headers, 'GET', `/api/artifacts/${tmp.output.id}`)).status).toBe(404)
  })
})

describe('public artifact links', () => {
  let t: T
  let pp: number
  beforeAll(async () => {
    pp = await freePort()
    t = await testApp({ http: true, env: { PREVIEW_PORT: String(pp), ARTIFACTS_PUBLIC_LINKS: 'true' } })
  })
  afterAll(async () => {
    await t?.close()
  })

  it('whoever may share it makes the public link; anyone opens it, views are counted; revoking closes it', async () => {
    const ana = await person(t, 'Ana', 'member')
    const host = `127.0.0.1:${t.port}`
    const w = await work(t, ana.id)
    const pub = await w.tool('artifacts.publish', { title: 'Launch notes', markdown: '# Launch' })
    const id = pub.output.id
    const asAna = (method: string, path: string, body?: unknown) => t.req(method, path, body, { ...ana.headers, host })
    // The employee makes it public at once: an unguessable link is the key.
    const shared = await w.tool('artifacts.share', { id, with: 'public' })
    expect(shared.output.note).toMatch(/Anyone with the public link can view it/)
    let d = (await asAna('GET', `/api/artifacts/${id}`)).body
    expect(d.public.url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${pp}/__mp_preview/artifacts/p/[A-Za-z0-9_-]{32}/$`))
    expect(d.access.level).toBe('public')
    expect(d.public).toMatchObject({ enabled: true, approval: false, approvedAt: expect.any(String), views: 0 })
    const url = new URL(d.public.url)
    expect(url.host).toBe(`127.0.0.1:${pp}`)
    const got = await rawRequest(pp, url.pathname, { host: url.host })
    expect(got.status).toBe(302)
    const page = await rawRequest(pp, got.headers.location!, { host: url.host, 'sec-fetch-dest': 'document' })
    expect(page.status).toBe(200)
    expect(page.body).toContain('<h1>Launch</h1>')
    expect(page.headers['set-cookie']).toBeUndefined()
    expect(page.headers['referrer-policy']).toBe('no-referrer')
    await rawRequest(pp, got.headers.location!, { host: url.host, 'sec-fetch-dest': 'document' })
    // Its files don't count as views.
    await rawRequest(pp, `${url.pathname}_kit/kit.css`, { host: url.host, 'sec-fetch-dest': 'style' })
    d = (await asAna('GET', `/api/artifacts/${id}`)).body
    expect(d.public.views).toBe(2)

    // The harness link sends someone not signed in to the public page; signed-in people get the UI.
    const anon = await t.a.app.request(`http://${host}/a/${id}`, { headers: { host } })
    expect(anon.status).toBe(302)
    expect(anon.headers.get('location')).toBe(d.public.url)

    expect((await asAna('POST', `/api/artifacts/${id}/public`, { action: 'revoke' })).status).toBe(200)
    expect((await rawRequest(pp, got.headers.location!, { host: url.host })).status).toBe(404)
    // No longer public: someone not signed in is sent to sign in, and comes back to it.
    const signin = await t.a.app.request(`http://${host}/a/${id}`, { headers: { host } })
    expect(signin.status).toBe(302)
    expect(signin.headers.get('location')).toBe(`/auth/signin?next=%2Fa%2F${id}`)
    // The person it was made for makes it again from the share dialog: a new secret, the old link stays dead.
    const again = (await asAna('POST', `/api/artifacts/${id}/public`, { action: 'create' })).body
    expect(again.public.url).not.toBe(d.public.url)
    // Someone it's only shared with can't.
    const bo = await person(t, 'Bo', 'member')
    await asAna('PUT', `/api/artifacts/${id}/sharing`, { contacts: [bo.id], channels: [], company: false })
    expect((await t.req('POST', `/api/artifacts/${id}/public`, { action: 'create' }, { ...bo.headers, host })).status).toBe(403)
    const actions = (await asAna('GET', `/api/artifacts/${id}`)).body.history.map((h: any) => h.action)
    expect(actions).toEqual(['public_approved', 'public_revoked', 'public_approved', 'share'])
  })
})

describe('public links that need an approval (ARTIFACTS_PUBLIC_APPROVAL)', () => {
  it('a member asks, an admin approves; an admin makes one at once', async () => {
    const pp = await freePort()
    const t = await testApp({
      http: true,
      env: { PREVIEW_PORT: String(pp), ARTIFACTS_PUBLIC_LINKS: 'true', ARTIFACTS_PUBLIC_APPROVAL: 'true' },
    })
    try {
      const host = `127.0.0.1:${t.port}`
      const ana = await person(t, 'Ana', 'member')
      const w = await work(t, ana.id)
      const id = (await w.tool('artifacts.publish', { title: 'Notes', markdown: '# N' })).output.id
      expect((await w.tool('artifacts.share', { id, with: 'public' })).output.note).toMatch(/admin has to approve/)
      const asked = (await t.req('POST', `/api/artifacts/${id}/public`, { action: 'create' }, { ...ana.headers, host })).body
      expect(asked.public).toMatchObject({ approval: true, requestedAt: expect.any(String) })
      expect(asked.public.url).toBeUndefined()
      const admin = { ...(await t.admin()).headers, host }
      const ok = (await t.req('POST', `/api/artifacts/${id}/public`, { action: 'approve' }, admin)).body
      expect(ok.public.url).toMatch(/\/p\/[A-Za-z0-9_-]{32}\/$/)
      const other = (await w.tool('artifacts.publish', { title: 'More', markdown: '# M' })).output.id
      expect((await t.req('POST', `/api/artifacts/${other}/public`, { action: 'create' }, admin)).body.public.url).toBeDefined()
    } finally {
      await t.close()
    }
  })
})

describe('artifacts in domain mode', () => {
  it('are served at artifacts.<PREVIEW_DOMAIN> only', async () => {
    const pp = await freePort()
    const t = await testApp({
      http: true,
      env: {
        PREVIEW_PORT: String(pp),
        PREVIEW_DOMAIN: 'preview.test',
        PUBLIC_URL: 'http://mp.test',
        ARTIFACTS_PUBLIC_LINKS: 'true',
      },
    })
    try {
      const ana = await person(t, 'Ana', 'member')
      const w = await work(t, ana.id)
      const r = await w.tool('artifacts.publish', { title: 'Page', html: '<p>hi</p>' })
      // Its own link on the artifacts host, and the dashboard's.
      expect(r.output.url).toBe(`http://artifacts.preview.test/${r.output.id}`)
      expect(r.output.dashboardUrl).toBe(`http://mp.test/a/${r.output.id}`)
      const tok = (await t.req('POST', `/api/artifacts/${r.output.id}/open`, {}, { ...ana.headers, host: 'mp.test' })).body
      expect(tok.origin).toBe('http://artifacts.preview.test')
      const u = new URL(tok.url)
      // On a preview's host, the artifact routes don't exist.
      expect((await rawRequest(pp, `${u.pathname}${u.search}`, { host: 'env1-5173.preview.test' })).status).toBe(404)
      const ok = await rawRequest(pp, `${u.pathname}${u.search}`, { host: 'artifacts.preview.test', 'sec-fetch-dest': 'iframe' })
      expect(ok.status).toBe(302)
      const page = await rawRequest(pp, ok.headers.location!, { host: 'artifacts.preview.test', 'sec-fetch-dest': 'iframe' })
      expect(page.status).toBe(200)
      expect(page.headers['content-security-policy']).toContain('frame-ancestors http://mp.test')
      // Its own link at the artifacts host's root: through the hand-off without the cookie.
      const own = await rawRequest(pp, `/${r.output.id}`, { host: 'artifacts.preview.test', 'sec-fetch-dest': 'document' })
      expect(own.status).toBe(302)
      expect(own.headers.location).toBe(`http://mp.test/a/${r.output.id}?open=1`)
      expect((await rawRequest(pp, '/whatever', { host: 'artifacts.preview.test' })).status).toBe(404)
      // A public link at /p/<secret>/, no sign-in.
      const made = (
        await t.req('POST', `/api/artifacts/${r.output.id}/public`, { action: 'create' }, { ...ana.headers, host: 'mp.test' })
      ).body
      const pu = new URL(made.public.url)
      expect(pu.origin).toBe('http://artifacts.preview.test')
      expect(pu.pathname).toMatch(/^\/p\/[A-Za-z0-9_-]{32}\/$/)
      const entry = await rawRequest(pp, pu.pathname, { host: 'artifacts.preview.test' })
      expect(entry.headers.location).toBe(`${pu.pathname}index.html`)
      const pp2 = await rawRequest(pp, entry.headers.location!, { host: 'artifacts.preview.test', 'sec-fetch-dest': 'document' })
      expect(pp2.status).toBe(200)
      expect(pp2.body).toContain('<p>hi</p>')
      expect(pp2.headers['content-security-policy']).toContain(`script-src http://artifacts.preview.test${pu.pathname} `)
      // The harness refuses the artifacts host like any preview host.
      expect(
        (await t.a.app.request('http://artifacts.preview.test/api/me', { headers: { host: 'artifacts.preview.test' } })).status,
      ).toBe(403)
    } finally {
      await t.close()
    }
  })
})

describe('artifact tokens and paths', () => {
  it('tokens expire, work once, and are not paths (separate keys)', () => {
    const clock = new ManualClock()
    const signer = new ArtifactSigner({ secretsKey: 'sk-test', now: () => clock.now() })
    const scope = { artifactId: 'art_1', version: 2, contactId: 'con_1' }
    const { token } = signer.token(scope)
    expect(signer.checkToken(token)).toMatchObject({ ok: true, grant: scope })
    clock.advance(5 * 60_000)
    expect(signer.checkToken(token)).toEqual({ ok: false, reason: 'expired' })

    const fresh = signer.token({ ...scope, download: true }).token
    expect(signer.redeemToken(fresh)).toMatchObject({ ok: true, grant: { download: true } })
    expect(signer.redeemToken(fresh)).toEqual({ ok: false, reason: 'used' })

    const path = signer.path(scope)
    expect(signer.checkPath(path)).toMatchObject({ ok: true, grant: scope })
    // A token's body can't pass as a path, nor a path as a token.
    expect(signer.checkPath(signer.token(scope).token.slice(4)).ok).toBe(false)
    expect(signer.checkToken(`mpa_${path}`).ok).toBe(false)
    // Tampering breaks the signature.
    const [body, mac] = path.split('.')
    const forged = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(body!, 'base64url').toString()), a: 'art_2' }),
    ).toString('base64url')
    expect(signer.checkPath(`${forged}.${mac}`)).toEqual({ ok: false, reason: 'signature' })
    clock.advance(4 * 3600_000)
    expect(signer.checkPath(path)).toEqual({ ok: false, reason: 'expired' })
    // Another deployment's key: nothing checks out.
    const other = new ArtifactSigner({ secretsKey: 'sk-other', now: () => clock.now() })
    expect(other.checkPath(signer.path(scope)).ok).toBe(false)
  })

  it('the CSP allows only the version’s own path and the configured CDNs', () => {
    const base = 'https://artifacts.preview.example.com/__mp_preview/artifacts/v/abc.def/'
    const html = artifactCsp({ base, cdns: ['https://cdn.example.com'], frameAncestor: 'https://mp.example.com', page: 'html' })
    expect(html).toContain(`connect-src ${base};`)
    expect(html).not.toMatch(/connect-src[^;]*cdn/)
    expect(html).toContain('frame-ancestors https://mp.example.com')
    const stat = artifactCsp({ base, cdns: ['https://cdn.example.com'], frameAncestor: null, page: 'static' })
    expect(stat).not.toContain('script-src')
    expect(stat).not.toContain('cdn.example.com')
    expect(stat).toContain("frame-ancestors 'none'")
  })
})
