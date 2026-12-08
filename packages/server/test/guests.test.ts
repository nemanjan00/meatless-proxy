import { ROUTES, buildPath } from '@mp/api'
import { ManualClock } from '@mp/core'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { GUARD_RULES, compileRules, matchRule } from '../src/auth/guard.ts'
import { HANDOFF_PREFIX, safeNext, signInUrl } from '../src/auth/return-to.ts'
import { SESSION_ROTATE_MS, createAuthSession, createLoginLink } from '../src/auth/sessions.ts'
import { createMcpToken } from '../src/tokens.ts'
import { cookiesOf, testApp, type TestApp } from './helpers.ts'

/**
 * Guests (docs/spec.md "Guests"): people without an access who signed in with Slack. They get what was shared
 * with them and their own DMs' work, and every other route refuses them.
 */

/** The only API routes a guest may call: adding one here is a decision, not a side effect. */
const GUEST_ROUTES = [
  'me',
  'logout',
  'sharedWithMe',
  'getSession',
  'sessionHistory',
  'sessionRuns',
  'runHistory',
  'artifact',
  'openArtifact',
  'artifactRpc',
]

const compiled = compileRules(GUARD_RULES)

/** A guest's session cookie and CSRF header (signed in with Slack: see slack-signin.test.ts for the flow itself). */
async function guestHeaders(t: TestApp, contactId: string) {
  const id = await createAuthSession(t.a.services, contactId, 'slack', { guest: true })
  const csrf = 'csrf-test-token'
  return { cookie: `mp_session=${id}; mp_csrf=${csrf}`, 'x-mp-csrf': csrf }
}

describe('guests', () => {
  let t: TestApp
  let guestId: string
  let guest: Record<string, string>
  let otherId: string
  let employeeId: string
  let own: string
  let ownRun: string
  let others: string
  let company: string
  let companyRun: string

  beforeAll(async () => {
    t = await testApp({ workers: false })
    const s = t.a.services
    guestId = (await s.directory.contacts.create({ name: 'Gia Example', kind: 'person', access: 'none' } as never)).id
    otherId = (await s.directory.contacts.create({ name: 'Bo Example', kind: 'person', access: 'member' })).id
    guest = await guestHeaders(t, guestId)
    employeeId = (await s.directory.employees.byHandle('meatless'))!.id
    // Work from the guest's own DM with an employee (private to them), someone else's, and the company's.
    const mk = async (title: string, contacts: string[] | null) => {
      const x = await s.sessions.create({ employeeId, title, document: `about ${title}` })
      if (contacts) await s.records.update('session', x.id, { private: { contacts, channels: [] } })
      const run = await s.sessions.createRun({
        sessionId: x.id,
        cause: { type: 'manual' },
        input: [{ kind: 'user', content: { text: `lunch anyone? (${title})` } }],
      } as never)
      return { id: x.id, run: run.id }
    }
    const a = await mk('Gia asks about the office', [guestId])
    own = a.id
    ownRun = a.run
    others = (await mk('Bo asks about pay', [otherId])).id
    const c = await mk('Company roadmap', null)
    company = c.id
    companyRun = c.run
  })
  afterAll(() => t.close())

  it('lists exactly the guest routes in the guard table', () => {
    const guestRules = GUARD_RULES.filter((r) => r.need === 'guest').map((r) => `${r.method} ${r.path}`)
    const expected = GUEST_ROUTES.map((name) => {
      const [method, path] = ROUTES[name as keyof typeof ROUTES]
      return `${method} ${path}`
    })
    expect(guestRules.sort()).toEqual(expected.sort())
  })

  it('refuses a guest every API route except the guest ones, and the WebSocket', async () => {
    const allowed: string[] = []
    for (const [name, [method, path]] of Object.entries(ROUTES)) {
      if (name === 'logout') continue // tested below: it ends the sign-in
      const url = buildPath(path, {
        kind: 'project',
        id: 'x_00000000000000000000000000',
        employeeId,
        name: 'slack',
        action: 'add-trigger',
        contactId: guestId,
        triggerId: 'trg_00000000000000000000000000',
        projectId: '1',
        suggestionId: 'csg_00000000000000000000000000',
      })
      const hit = matchRule(compiled, method, url.split('?')[0]!)
      const need = hit ? (typeof hit.rule.need === 'function' ? hit.rule.need(hit.params) : hit.rule.need) : 'public'
      if (need === 'public') continue
      const res = await t.a.app.request(url, {
        method,
        headers: { 'content-type': 'application/json', ...guest },
        ...(method === 'GET' || method === 'DELETE' ? {} : { body: '{}' }),
      })
      if (GUEST_ROUTES.includes(name)) {
        // Allowed through the guard: the made-up ids are simply not there (404), or it's theirs (200).
        expect([200, 404], `${name} ${method} ${path}`).toContain(res.status)
        allowed.push(name)
      } else expect(res.status, `${name} ${method} ${path}`).toBe(403)
    }
    expect(allowed.sort()).toEqual(GUEST_ROUTES.filter((n) => n !== 'logout').sort())
    expect((await t.req('GET', '/ws', undefined, guest)).status).toBe(403)
    // Routes the client doesn't list are closed too.
    for (const path of ['/api/records/session', '/api/sessions/x/tree', '/api/kinds', '/api/something-new'])
      expect((await t.req('GET', path, undefined, guest)).status, path).toBe(403)
  })

  it('reads their own DM’s work, and nothing else', async () => {
    const me = await t.req('GET', '/api/me', undefined, guest)
    expect(me.body).toMatchObject({ contactId: guestId, access: 'guest', via: 'session' })

    const detail = await t.req('GET', `/api/sessions/${own}`, undefined, guest)
    expect(detail.status).toBe(200)
    expect(detail.body.session.id).toBe(own)
    expect(detail.body.links).toEqual([])
    expect(detail.body.threads).toEqual([])
    expect((await t.req('GET', `/api/sessions/${own}/history`, undefined, guest)).status).toBe(200)
    const runs = await t.req('GET', `/api/sessions/${own}/runs`, undefined, guest)
    expect(runs.status).toBe(200)
    expect(runs.body.map((r: { id: string }) => r.id)).toContain(ownRun)
    expect((await t.req('GET', `/api/runs/${ownRun}/history`, undefined, guest)).status).toBe(200)

    // Someone else's DM, and the company's sessions (which every viewer reads): 404, so nothing leaks.
    for (const id of [others, company]) {
      for (const path of [`/api/sessions/${id}`, `/api/sessions/${id}/history`, `/api/sessions/${id}/runs`]) {
        const r = await t.req('GET', path, undefined, guest)
        expect(r.status, path).toBe(404)
        expect(JSON.stringify(r.body)).not.toContain('about')
      }
    }
    expect((await t.req('GET', `/api/runs/${companyRun}/history`, undefined, guest)).status).toBe(404)
    expect((await t.req('GET', '/api/runs/run_nope/history', undefined, guest)).status).toBe(404)
    // Steering their own work is not reading it.
    expect((await t.req('POST', `/api/sessions/${own}/message`, { text: 'hi' }, guest)).status).toBe(403)
    expect((await t.req('POST', `/api/runs/${ownRun}/cancel`, {}, guest)).status).toBe(403)
  })

  it('lists what was shared with them', async () => {
    const shared = await t.req('GET', '/api/shared', undefined, guest)
    expect(shared.status).toBe(200)
    expect(shared.body.sessions.map((x: { id: string }) => x.id)).toEqual([own])
    expect(shared.body.sessions[0]).toMatchObject({ title: 'Gia asks about the office', employeeName: expect.any(String) })
  })

  it('a viewer still reads company sessions as before (guest rules change nothing for them)', async () => {
    const viewer = (await t.a.services.directory.contacts.create({ name: 'Vi Example', kind: 'person', access: 'viewer' })).id
    const h = await t.as(viewer)
    expect((await t.req('GET', `/api/sessions/${company}`, undefined, h)).status).toBe(200)
    expect((await t.req('GET', `/api/sessions/${company}/history`, undefined, h)).status).toBe(200)
    expect((await t.req('GET', `/api/runs/${companyRun}/history`, undefined, h)).status).toBe(200)
    expect((await t.req('GET', `/api/sessions/${others}`, undefined, h)).status).toBe(404)
    expect((await t.req('GET', `/api/sessions/${own}`, undefined, h)).status).toBe(404)
  })

  it('gets no sign-in link, API token or MCP access', async () => {
    await expect(createLoginLink(t.a.services, guestId)).rejects.toThrow(/can't sign in yet/)
    const { token } = await createMcpToken(t.a.services, guestId, 'test')
    expect((await t.req('GET', '/api/me', undefined, { authorization: `Bearer ${token}` })).status).toBe(401)
    // A guest session only for someone who may be one.
    const member = (await t.a.services.directory.contacts.create({ name: 'Mo Example', kind: 'person', access: 'member' })).id
    const asGuest = await guestHeaders(t, member)
    // Someone with an access who signs in "as a guest" reads with their access.
    expect((await t.req('GET', '/api/me', undefined, asGuest)).body.access).toBe('member')
  })

  it('becomes a viewer when an admin gives them an access, and is signed out when deactivated', async () => {
    const s = t.a.services
    const id = (await s.directory.contacts.create({ name: 'Pia Example', kind: 'person', access: 'none' } as never)).id
    const h = await guestHeaders(t, id)
    expect((await t.req('GET', '/api/kinds', undefined, h)).status).toBe(403)
    const admin = await t.admin()
    expect((await t.req('PATCH', `/api/people/${id}`, { access: 'viewer' }, admin.headers)).status).toBe(200)
    expect((await t.req('GET', '/api/me', undefined, h)).body.access).toBe('viewer')
    expect((await t.req('GET', '/api/kinds', undefined, h)).status).toBe(200)
    await s.directory.contacts.update(id, { access: 'none' } as never)
    expect((await t.req('GET', '/api/me', undefined, h)).body.access).toBe('guest')
    expect((await t.req('POST', `/api/people/${id}/deactivate`, {}, admin.headers)).status).toBe(200)
    expect((await t.req('GET', '/api/me', undefined, h)).status).toBe(401)
  })

  it("signs out someone whose access is taken away while they're signed in with a link", async () => {
    const s = t.a.services
    const id = (await s.directory.contacts.create({ name: 'Lu Example', kind: 'person', access: 'viewer' })).id
    const link = await createLoginLink(s, id)
    const res = await t.a.app.request(`/auth/login?token=${link.token}`)
    const c = cookiesOf(res)
    const h = { cookie: `mp_session=${c.mp_session}` }
    expect((await t.req('GET', '/api/me', undefined, h)).status).toBe(200)
    await s.directory.contacts.update(id, { access: 'none' } as never)
    // Not a guest: only a guest sign-in (Slack) makes one.
    expect((await t.req('GET', '/api/me', undefined, h)).status).toBe(401)
  })

  it('can sign out', async () => {
    const h = await guestHeaders(t, guestId)
    expect((await t.req('POST', '/api/auth/logout', {}, h)).status).toBe(204)
    expect((await t.req('GET', '/api/me', undefined, h)).status).toBe(401)
  })
})

describe('a guest sign-in when it rotates', () => {
  const apps: TestApp[] = []
  afterEach(async () => {
    for (const a of apps.splice(0)) await a.close()
  })

  it('stays a guest sign-in', async () => {
    const clock = new ManualClock(Date.UTC(2026, 8, 29, 9))
    const t = await testApp({ workers: false, overrides: { clock } })
    apps.push(t)
    const id = (await t.a.services.directory.contacts.create({ name: 'Ro Example', kind: 'person', access: 'none' } as never)).id
    const first = await createAuthSession(t.a.services, id, 'slack', { guest: true })
    clock.advance(SESSION_ROTATE_MS + 1000)
    const res = await t.a.app.request('/api/me', { headers: { cookie: `mp_session=${first}` } })
    expect(res.status).toBe(200)
    const rotated = cookiesOf(res).mp_session!
    expect(rotated).toMatch(/^mps_/)
    expect(rotated).not.toBe(first)
    const again = await t.req('GET', '/api/me', undefined, { cookie: `mp_session=${rotated}` })
    expect(again.body.access).toBe('guest')
    const recs = await t.a.services.records.query('auth_session', { where: { contactId: id } })
    expect(recs.items.every((r) => r.data.guest === true)).toBe(true)
  })
})

describe('a guest and artifacts', () => {
  it('opens and answers an artifact shared with them, as themselves; nothing else', async () => {
    const t = await testApp({ workers: false })
    try {
      const s = t.a.services
      const guestId = (await s.directory.contacts.create({ name: 'Gia Example', kind: 'person', access: 'none' } as never)).id
      const guest = await guestHeaders(t, guestId)
      const employeeId = (await s.directory.employees.byHandle('meatless'))!.id
      const form = {
        fields: [{ name: 'name', type: 'text', required: true }],
      }
      const shared = await s.artifacts.publish({ employeeId, title: 'Sign-up', type: 'form', content: form })
      const other = await s.artifacts.publish({ employeeId, title: 'Not yours', type: 'form', content: form })
      await s.artifacts.share(shared.artifact.id, { add: { contacts: [guestId] } }, { kind: 'employee', id: employeeId })
      expect((await t.req('GET', `/api/artifacts/${shared.artifact.id}`, undefined, guest)).status).toBe(200)
      expect((await t.req('GET', `/api/artifacts/${other.artifact.id}`, undefined, guest)).status).toBe(404)
      const ok = await t.req(
        'POST',
        `/api/artifacts/${shared.artifact.id}/rpc`,
        { op: 'db.set', args: { collection: 'submissions', value: { name: 'Gia' } } },
        guest,
      )
      expect(ok.status).toBe(200)
      expect(ok.body.result).toMatchObject({ id: guestId, createdBy: { id: guestId, name: 'Gia Example' } })
      const no = await t.req(
        'POST',
        `/api/artifacts/${other.artifact.id}/rpc`,
        { op: 'db.set', args: { collection: 'submissions', value: { name: 'Gia' } } },
        guest,
      )
      expect(no.status).toBe(404)
      // The gallery and every answer stay for people with an access.
      expect((await t.req('GET', '/api/artifacts', undefined, guest)).status).toBe(403)
      expect((await t.req('GET', `/api/artifacts/${shared.artifact.id}/collections/submissions`, undefined, guest)).status).toBe(
        403,
      )
    } finally {
      await t.close()
    }
  })
})

describe('return-to addresses', () => {
  it('allows local pages and the hand-off routes only', () => {
    const ok = ['/', '/chat/chn_1', '/sessions/ses_1?run=r#e1', `${HANDOFF_PREFIX}preview?t=abc`, '/auth/handoff/artifact']
    for (const p of ok) expect(safeNext(p), p).toBe(p)
    const bad = [
      undefined,
      '',
      'chat',
      'https://evil.example.com/',
      '//evil.example.com',
      '/\\evil.example.com',
      '/%2F%2Fevil.example.com',
      '/%5cevil.example.com',
      '/login',
      '/login?next=/x',
      '/LOGIN',
      '/auth/login?token=x',
      '/auth/slack/start',
      '/auth/oidc/callback',
      '/auth/handoff/../login',
      '/auth/handoff/%2e%2e/slack/start',
      '/chat\r\nset-cookie: x=1',
      '/chat x',
      `/${'a'.repeat(3000)}`,
      'javascript:alert(1)',
    ]
    for (const p of bad) expect(safeNext(p), String(p)).toBe('/')
  })

  it('accepts an absolute URL on the harness’s own origin only', () => {
    const pub = 'https://mp.example.com'
    expect(safeNext('https://mp.example.com/sessions/ses_1?x=1', pub)).toBe('/sessions/ses_1?x=1')
    expect(safeNext('https://mp.example.com/auth/handoff/preview?t=1', pub)).toBe('/auth/handoff/preview?t=1')
    for (const p of [
      'https://mp.example.com.evil.example/',
      'http://mp.example.com/sessions',
      'https://user:pw@mp.example.com/sessions',
      'https://preview.mp.example.com/',
      'https://mp.example.com/auth/slack/start',
    ])
      expect(safeNext(p, pub), p).toBe('/')
    expect(safeNext('https://mp.example.com/sessions')).toBe('/')
  })

  it('builds the sign-in address other features send people to', () => {
    expect(signInUrl('/auth/handoff/preview?t=1')).toBe('/auth/signin?next=%2Fauth%2Fhandoff%2Fpreview%3Ft%3D1')
    expect(signInUrl('/sessions/ses_1', { provider: 'slack', publicUrl: 'https://mp.example.com/' })).toBe(
      'https://mp.example.com/auth/signin?next=%2Fsessions%2Fses_1&provider=slack',
    )
    expect(signInUrl('https://evil.example.com')).toBe('/auth/signin?next=%2F')
  })
})
