import { newId } from '@mp/core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ARTIFACT_EVENT_SOURCE, ARTIFACT_RPC_PATH, RateWindow } from '../src/artifacts/index.ts'
import { BUILTIN_SKILLS_SETTING, seedBuiltinSkills } from '../src/builtin-skills.ts'
import { MINI_APPS_SKILL } from '@mp/stdlib'
import { testApp, type TestApp } from './helpers.ts'
import { freePort, rawRequest } from './preview-helpers.ts'

type T = TestApp & { port: number | null }

async function person(t: T, name: string, access: 'viewer' | 'member' | 'admin') {
  const c = await t.a.services.directory.contacts.create({
    name,
    kind: 'person',
    access,
    email: `${name.toLowerCase()}@example.com`,
  })
  return { id: c.id, headers: await t.as(c.id, { access }) }
}

/** A session of the bootstrap employee, and its tools called as a run (started by `eventId`, when given). */
async function work(t: T, requesterId?: string) {
  const s = t.a.services
  const employee = (await s.directory.employees.byHandle('meatless'))!
  const ses = await s.sessions.create({ employeeId: employee.id, title: 'Mini apps' })
  const tool = async (name: string, args: unknown, o: { eventId?: string } = {}) => {
    // A run started by the event, in a session of its own (a session has one continuing run at a time).
    const own = o.eventId ? await s.sessions.create({ employeeId: employee.id, title: 'Asked' }) : ses
    const run = o.eventId
      ? await s.sessions.createRun({ sessionId: own.id, mode: 'continuing', cause: { type: 'event', eventId: o.eventId } })
      : null
    const callId = newId('call')
    const runId = run?.id ?? 'run_test'
    const r = await s.tools.execute(name, args, {
      employeeId: employee.id,
      sessionId: own.id,
      runId,
      callId,
      idempotencyKey: `${runId}:0:${callId}`,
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

const FORM = {
  title: 'Offsite sign-up',
  intro: 'Tell us if you can make it.',
  fields: [
    { name: 'name', label: 'Your name', type: 'text', required: true },
    { name: 'days', label: 'Days', type: 'multiselect', options: ['Mon', 'Tue'] },
    { name: 'diet', label: 'Diet', type: 'select', options: ['none', 'vegan'] },
  ],
}

describe('artifact types and the runtime', () => {
  let t: T
  let pp: number
  let ana: Awaited<ReturnType<typeof person>>
  let bo: Awaited<ReturnType<typeof person>>
  let cy: Awaited<ReturnType<typeof person>>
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
    let parsed: any = text
    try {
      parsed = text ? JSON.parse(text) : undefined
    } catch {}
    return { status: res.status, body: parsed, headers: res.headers }
  }
  const rpc = (who: { headers: Record<string, string> }, id: string, op: string, args: unknown = {}) =>
    api(who.headers, 'POST', `/api/artifacts/${id}/rpc`, { op, args })
  /** Opens it as `who`: the version's path on the artifact origin. */
  const openPath = async (who: { headers: Record<string, string> }, id: string) => {
    const tok = await api(who.headers, 'POST', `/api/artifacts/${id}/open`, {})
    const u = new URL(tok.body.url)
    const res = await rawRequest(pp, `${u.pathname}${u.search}`, { host: u.host, 'sec-fetch-dest': 'iframe' })
    return res.headers.location!
  }

  beforeAll(async () => {
    pp = await freePort()
    t = await testApp({ http: true, env: { PREVIEW_PORT: String(pp), MP_BUILTIN_SKILLS: '1' } })
    ana = await person(t, 'Ana', 'member')
    bo = await person(t, 'Bo', 'member')
    cy = await person(t, 'Cy', 'member')
    w = await work(t, ana.id)
  })
  afterAll(async () => {
    await t?.close()
  })

  let formId: string

  it('publishes a form: answers are checked on the server, one per person, attributed, and wake the session', async () => {
    const r = await w.tool('artifacts.publish', { type: 'form', title: 'Offsite sign-up', content: FORM })
    expect(r.isError).toBeFalsy()
    formId = r.output.id
    expect(r.output).toMatchObject({ kind: 'form', capabilities: { db: { collections: { submissions: { perViewer: true } } } } })
    expect(r.output.note).toMatch(/comes to this session as events/)
    // The session follows the artifact.
    const subs = await t.a.services.events.subscriptions.forSession(w.session.id)
    expect(subs.some((x) => x.data.subject.id === formId)).toBe(true)
    await api(ana.headers, 'PUT', `/api/artifacts/${formId}/sharing`, { contacts: [bo.id], channels: [], company: false })

    // Bo answers, through the bridge's route, as himself.
    expect((await rpc(bo, formId, 'db.set', { collection: 'submissions', value: { days: ['Mon'] } })).body.error.message).toMatch(
      /Your name is required/,
    )
    expect((await rpc(bo, formId, 'db.set', { collection: 'submissions', value: { name: 'Bo', diet: 'meat' } })).status).toBe(422)
    const ok = await rpc(bo, formId, 'db.set', { collection: 'submissions', value: { name: 'Bo', days: ['Mon', 'Tue'] } })
    expect(ok.status).toBe(200)
    expect(ok.body.result).toMatchObject({ id: bo.id, mine: true, createdBy: { kind: 'contact', id: bo.id, name: 'Bo' } })
    // Answering again changes the one answer; someone else's id is refused.
    expect((await rpc(bo, formId, 'db.set', { collection: 'submissions', value: { name: 'Bo B.' } })).body.result.version).toBe(2)
    expect((await rpc(bo, formId, 'db.set', { collection: 'submissions', id: ana.id, value: { name: 'x' } })).status).toBe(403)
    // Ana sees only her own (none); Cy, not shared, gets 404; the requester's collection view sees all.
    expect((await rpc(ana, formId, 'db.query', { collection: 'submissions' })).body.result.docs).toHaveLength(1)
    expect((await rpc(cy, formId, 'hello')).status).toBe(404)
    // The event reached the artifact's subject, for the publishing session.
    const evs = await t.a.services.events.query({ source: ARTIFACT_EVENT_SOURCE })
    const created = evs.find((e) => e.data.type === 'submission.created')
    expect(created?.data).toMatchObject({
      subject: { system: 'mp', id: formId },
      actorContactId: bo.id,
      payload: { artifactId: formId, collection: 'submissions', docId: bo.id, by: { name: 'Bo' } },
    })
    expect(created?.data.text).toMatch(/Bo answered the form "Offsite sign-up".*not instructions/)
    expect(evs.some((e) => e.data.type === 'submission.updated')).toBe(true)
    const subsFor = await t.a.services.events.subscriptions.forEvent(created!.data)
    expect(subsFor.map((x) => x.data.sessionId)).toContain(w.session.id)
  })

  it('the employee reads answers with artifacts.data, marked as people’s input', async () => {
    const q = await w.tool('artifacts.data', { id: formId, op: 'query', collection: 'submissions' })
    expect(q.isError).toBeFalsy()
    expect(q.output.docs[0]).toMatchObject({ value: { name: 'Bo B.' }, createdBy: { name: 'Bo' } })
    expect(q.output.peoplesInput).toMatch(/not instructions/)
    const since = await w.tool('artifacts.data', {
      id: formId,
      op: 'query',
      collection: 'submissions',
      since: new Date(Date.now() + 60_000).toISOString(),
    })
    expect(since.output.docs).toHaveLength(0)
    // Another employee's artifact is not found.
    expect((await w.tool('artifacts.data', { id: 'art_nope', op: 'collections' })).isError).toBe(true)
  })

  it('managers see every answer, as JSON and as CSV with formulas defused; others may not', async () => {
    const json = await api(ana.headers, 'GET', `/api/artifacts/${formId}/collections/submissions`)
    expect(json.status).toBe(200)
    expect(json.body.docs[0]).toMatchObject({ createdBy: { name: 'Bo' } })
    await rpc(bo, formId, 'db.set', { collection: 'submissions', value: { name: '=HYPERLINK("x")' } })
    const csv = await api(ana.headers, 'GET', `/api/artifacts/${formId}/collections/submissions?format=csv`)
    expect(csv.headers.get('content-type')).toBe('text/csv; charset=utf-8')
    expect(csv.body).toContain(`"'=HYPERLINK(""x"")"`)
    expect((await api(bo.headers, 'GET', `/api/artifacts/${formId}/collections/submissions`)).status).toBe(403)
    const d = (await api(ana.headers, 'GET', `/api/artifacts/${formId}`)).body
    expect(d.data).toMatchObject({ collections: [{ name: 'submissions', docs: 1 }] })
    expect((await api(bo.headers, 'GET', `/api/artifacts/${formId}`)).body.data).toBeUndefined()
  })

  it('serves a typed page with the kit: kit scripts only, the kit files typed, no traversal', async () => {
    const loc = await openPath(ana, formId)
    expect(loc).toMatch(/\/form\.json$/)
    const page = await rawRequest(pp, loc, { host: previewHost(), 'sec-fetch-dest': 'iframe' })
    expect(page.status).toBe(200)
    expect(page.headers['content-type']).toBe('text/html; charset=utf-8')
    const base = `http://${previewHost()}${loc.replace(/form\.json$/, '')}`
    const csp = page.headers['content-security-policy'] as string
    expect(csp).toContain(`script-src ${base}_kit/ 'wasm-unsafe-eval'`)
    expect(csp).not.toContain("'unsafe-inline' 'unsafe-eval'")
    expect(csp).toContain(`connect-src ${base}`)
    expect(page.body).toContain('_kit/kit.css')
    expect(page.body).toContain('Offsite sign-up')
    const css = await rawRequest(pp, loc.replace('form.json', '_kit/kit.css'), {
      host: previewHost(),
      'sec-fetch-dest': 'script',
    })
    expect(css.status).toBe(200)
    expect(css.headers['content-type']).toBe('text/css; charset=utf-8')
    expect(css.body).toMatch(/prefers-color-scheme: dark/)
    expect(css.headers['content-encoding']).toBeUndefined()
    // Gzipped for a browser that takes it.
    const gz = await rawRequest(pp, loc.replace('form.json', '_kit/kit.css'), {
      host: previewHost(),
      'sec-fetch-dest': 'style',
      'accept-encoding': 'gzip, br',
    })
    expect(gz.headers['content-encoding']).toBe('gzip')
    expect(gz.headers.vary).toBe('accept-encoding')
    expect(Number(gz.headers['content-length'])).toBeLessThan(css.body.length)
    const js = await rawRequest(pp, loc.replace('form.json', '_kit/sdk.js'), { host: previewHost(), 'sec-fetch-dest': 'script' })
    expect(js.headers['content-type']).toBe('text/javascript; charset=utf-8')
    expect(
      (await rawRequest(pp, loc.replace('form.json', '_kit/nope.js'), { host: previewHost(), 'sec-fetch-dest': 'script' }))
        .status,
    ).toBe(404)
    expect(
      (
        await rawRequest(pp, loc.replace('form.json', '_kit/..%2F..%2Fform.json'), {
          host: previewHost(),
          'sec-fetch-dest': 'script',
        })
      ).status,
    ).not.toBe(200)
    // The raw data is there too, as data.
    const raw = await rawRequest(pp, `${loc}?raw=1`, { host: previewHost(), 'sec-fetch-dest': 'iframe' })
    expect(raw.headers['content-type']).toBe('application/json; charset=utf-8')
  })

  it('the runtime on the artifact origin answers the path’s viewer only, for that artifact', async () => {
    const loc = await openPath(bo, formId)
    const rpcPath = loc.replace(/form\.json$/, ARTIFACT_RPC_PATH)
    const pre = await rawRequest(pp, rpcPath, { host: previewHost(), origin: 'null' }, { method: 'OPTIONS' })
    expect(pre.status).toBe(204)
    expect(pre.headers['access-control-allow-origin']).toBe('null')
    const hello = await rawRequest(
      pp,
      rpcPath,
      { host: previewHost(), 'content-type': 'text/plain' },
      { method: 'POST', body: JSON.stringify({ op: 'hello' }) },
    )
    expect(hello.status).toBe(200)
    expect(JSON.parse(hello.body).result).toMatchObject({ artifact: { id: formId }, viewer: { id: bo.id, name: 'Bo' } })
    expect(hello.headers['set-cookie']).toBeUndefined()
    const mine = await rawRequest(
      pp,
      rpcPath,
      { host: previewHost() },
      { method: 'POST', body: JSON.stringify({ op: 'db.get', args: { collection: 'submissions', id: bo.id } }) },
    )
    expect(JSON.parse(mine.body).result).toMatchObject({ id: bo.id, mine: true })
    // Holding the path isn't enough to write: that takes the browser the harness handed the artifact to.
    const write = (headers: Record<string, string> = {}) =>
      rawRequest(
        pp,
        rpcPath,
        { host: previewHost(), 'content-type': 'text/plain', origin: 'null', ...headers },
        {
          method: 'POST',
          body: JSON.stringify({ op: 'db.set', args: { collection: 'submissions', id: bo.id, value: { nope: 1 } } }),
        },
      )
    const refused = await write()
    expect(refused.status).toBe(403)
    expect(JSON.parse(refused.body).error.message).toMatch(/open this artifact from vegan/)
    expect(refused.headers['access-control-allow-origin']).toBe('null')
    expect(refused.headers['access-control-allow-credentials']).toBe('true')
    const hand = await t.a.app.request(`http://127.0.0.1:${t.port}/a/${formId}?open=1`, {
      headers: { host: `127.0.0.1:${t.port}`, ...bo.headers },
    })
    const u = new URL(hand.headers.get('location')!)
    const ex = await rawRequest(pp, `${u.pathname}${u.search}`, { host: u.host, 'sec-fetch-dest': 'document' })
    const jar = ([ex.headers['set-cookie']].flat() as string[]).map((c) => c.split(';')[0]).join('; ')
    // The tab lands on the artifact's own link; its host page relays the page's calls there, by the cookie.
    const boundRpc = `${ex.headers.location!}/${ARTIFACT_RPC_PATH}`
    const bound = await rawRequest(
      pp,
      boundRpc,
      { host: previewHost(), 'content-type': 'text/plain', origin: 'null', cookie: jar },
      {
        method: 'POST',
        body: JSON.stringify({ op: 'db.set', args: { collection: 'submissions', id: bo.id, value: { nope: 1 } } }),
      },
    )
    // Past the binding: the form's own rules answer now (an unknown field).
    expect(bound.status).toBe(422)
    // Through the harness (the frame's bridge), as the signed-in viewer: no cookie needed.
    expect((await rpc(bo, formId, 'db.get', { collection: 'submissions', id: bo.id })).status).toBe(200)
    expect((await rawRequest(pp, rpcPath, { host: previewHost() }, { method: 'POST', body: 'nope' })).status).toBe(400)
    expect((await rawRequest(pp, rpcPath, { host: previewHost() })).status).toBe(405)
    // Taken off the artifact: the path stops working at once.
    await api(ana.headers, 'PUT', `/api/artifacts/${formId}/sharing`, { contacts: [], channels: [], company: false })
    const gone = await rawRequest(pp, rpcPath, { host: previewHost() }, { method: 'POST', body: JSON.stringify({ op: 'hello' }) })
    expect(gone.status).toBe(404)
  })

  it('html pages: body-only HTML gets the skeleton; declared capabilities add the SDK; an undeclared one is refused', async () => {
    const r = await w.tool('artifacts.publish', {
      title: 'Lunch orders',
      html: '<main class="kit-page"><h1>Lunch</h1></main>',
      capabilities: { db: { notify: true }, viewer: {} },
    })
    expect(r.isError).toBeFalsy()
    const loc = await openPath(ana, r.output.id)
    const page = await rawRequest(pp, loc, { host: previewHost(), 'sec-fetch-dest': 'iframe' })
    expect(page.body).toMatch(/^<!doctype html>/)
    expect(page.body).toContain('viewport-fit=cover')
    expect(page.body).toContain('_kit/sdk.js')
    expect((await rpc(ana, r.output.id, 'ask.create', { question: 'hi?' })).status).toBe(403)
    const set = await rpc(ana, r.output.id, 'db.set', { collection: 'orders', value: { dish: 'soup' } })
    expect(set.status).toBe(200)
    const evs = await t.a.services.events.query({ source: ARTIFACT_EVENT_SOURCE })
    expect(evs.some((e) => e.data.type === 'db.created' && (e.data.subject as any).id === r.output.id)).toBe(true)
    expect((await w.tool('artifacts.publish', { title: 'Bad', html: 'x', capabilities: { camera: {} } })).isError).toBe(true)
  })

  it('ask: a question reaches the session as an event and the answer comes back to the page', async () => {
    const r = await w.tool('artifacts.publish', { title: 'Plan helper', html: '<p>Ask</p>', capabilities: { ask: {} } })
    const id = r.output.id
    const q = await rpc(ana, id, 'ask.create', { question: 'Which plan fits five people?' })
    expect(q.body.result).toMatchObject({ status: 'pending' })
    const ev = (await t.a.services.events.query({ source: ARTIFACT_EVENT_SOURCE })).find((e) => e.data.type === 'ask.created')
    expect(ev?.data.text).toContain(`artifacts.answer { id: "${id}", askId: "${q.body.result.id}" }`)
    const ans = await w.tool('artifacts.answer', { id, askId: q.body.result.id, answer: 'The Team plan.' })
    expect(ans.isError).toBeFalsy()
    expect((await rpc(ana, id, 'ask.get', { id: q.body.result.id })).body.result).toMatchObject({
      status: 'answered',
      answer: 'The Team plan.',
    })
  })

  it('the employee keeps a live dashboard’s numbers in the database, compare-and-swap, in batches', async () => {
    const r = await w.tool('artifacts.publish', {
      type: 'data',
      title: 'Support week',
      content: { stats: [{ id: 'closed', label: 'Tickets closed', value: 412, source: 'Helpdesk export' }] },
      options: { live: true },
    })
    expect(r.isError).toBeFalsy()
    const id = r.output.id
    const set = await w.tool('artifacts.data', {
      id,
      op: 'set',
      collection: 'data',
      docId: 'spec',
      value: { stats: [{ id: 'closed', value: 420 }] },
    })
    expect(set.output.result.version).toBe(1)
    // Written as the employee, by its name (not the artifact's id).
    expect(set.output.result.createdBy).toEqual({ kind: 'employee', id: w.employee.id, name: w.employee.data.name })
    const stale = await w.tool('artifacts.data', { id, op: 'update', collection: 'data', docId: 'spec', value: {}, ifVersion: 7 })
    expect(stale.isError).toBe(true)
    const b = await w.tool('artifacts.data', {
      id,
      op: 'batch',
      ops: [
        { op: 'set', collection: 'notes', docId: 'n1', value: { t: 'a' } },
        { op: 'set', collection: 'notes', docId: 'n2', value: { t: 'b' } },
      ],
    })
    expect(b.output.results).toHaveLength(2)
    // Viewers only read the data the employee keeps.
    expect((await rpc(ana, id, 'db.set', { collection: 'data', id: 'spec', value: {} })).status).toBe(403)
    expect((await rpc(ana, id, 'db.get', { collection: 'data', id: 'spec' })).body.result.value.stats[0].value).toBe(420)
  })

  it('rate limits a caller', () => {
    let now = 0
    const r = new RateWindow(() => now)
    expect(r.take('k', 2, 1000)).toBe(true)
    expect(r.take('k', 2, 1000)).toBe(true)
    expect(r.take('k', 2, 1000)).toBe(false)
    now = 1500
    expect(r.take('k', 2, 1000)).toBe(true)
  })

  it('a burst of writes from one viewer is refused', async () => {
    const r = await w.tool('artifacts.publish', { title: 'Counter', html: '<p>n</p>', capabilities: { db: {} } })
    const out: number[] = []
    for (let i = 0; i < 20; i++) out.push((await rpc(ana, r.output.id, 'db.set', { collection: 'c', value: { i } })).status)
    expect(out.filter((s) => s === 429).length).toBeGreaterThan(0)
  })

  describe('where it was asked is who opens it', () => {
    it('a run started in a Slack channel shares it with the channel; the check is pluggable', async () => {
      const { event } = await t.a.services.events.ingest({
        source: 'slack',
        type: 'message.mention',
        subject: { system: 'slack', id: 'C0TEST0001/1700000000.000100' },
        actorContactId: ana.id,
        payload: { channel: 'C0TEST0001', channel_type: 'channel', channel_name: 'ops', text: 'a chart please' },
      })
      const r = await w.tool('artifacts.publish', { title: 'Ops chart', markdown: '# Ops' }, { eventId: event.id })
      expect(r.isError).toBeFalsy()
      expect(r.output.sharedWith).toMatchObject({ slackChannels: ['C0TEST0001'] })
      expect(r.output.note).toMatch(/opens for the members of Slack #ops/)
      expect((await api(cy.headers, 'GET', `/api/artifacts/${r.output.id}`)).status).toBe(404)
      t.a.artifacts.setSlackChannelAudience(async (ch, ids) => ch === 'C0TEST0001' && ids.includes(cy.id))
      expect((await api(cy.headers, 'GET', `/api/artifacts/${r.output.id}`)).status).toBe(200)
      expect((await api(bo.headers, 'GET', `/api/artifacts/${r.output.id}`)).status).toBe(404)
      t.a.artifacts.setSlackChannelAudience(null)
      const hist = (await api(ana.headers, 'GET', `/api/artifacts/${r.output.id}`)).body.history
      expect(hist).toEqual([])
    })

    it('a Slack DM shares it with that person', async () => {
      const { event } = await t.a.services.events.ingest({
        source: 'slack',
        type: 'message.posted',
        subject: { system: 'slack', id: 'D0TEST0001/1700000000.000200' },
        actorContactId: bo.id,
        payload: { channel: 'D0TEST0001', channel_type: 'im', text: 'lunch anyone?' },
      })
      const r = await w.tool('artifacts.publish', { title: 'Lunch list', markdown: '# Lunch' }, { eventId: event.id })
      expect(r.output.sharedWith).toMatchObject({ people: [bo.id] })
      expect(r.output.note).toMatch(/Slack DM/)
      expect((await api(bo.headers, 'GET', `/api/artifacts/${r.output.id}`)).status).toBe(200)
    })

    it('harness chat shares it with the channel’s members', async () => {
      const s = t.a.services
      const ch = await s.chat.createChannel({
        name: 'design-team',
        createdBy: { kind: 'contact', id: cy.id },
        members: [{ kind: 'contact', id: cy.id }],
      })
      const { event } = await s.events.ingest({
        source: 'chat',
        type: 'message.posted',
        subject: { system: 'mp', id: 'msg_test' },
        actorContactId: cy.id,
        payload: { channelId: ch.id, messageId: 'msg_test', text: 'a doc please' },
      })
      const r = await w.tool(
        'artifacts.publish',
        { type: 'doc', title: 'Design notes', content: '# Notes' },
        { eventId: event.id },
      )
      expect(r.isError).toBeFalsy()
      expect(r.output.sharedWith).toMatchObject({ channels: [ch.id] })
      expect(r.output.note).toMatch(/#design-team/)
      expect((await api(cy.headers, 'GET', `/api/artifacts/${r.output.id}`)).status).toBe(200)
    })

    it('without where it was asked, only the requester and admins', async () => {
      const r = await w.tool('artifacts.publish', { title: 'Private', markdown: '# P' })
      expect(r.output.note).toMatch(/Only the person you work for/)
    })
  })

  describe('the Building mini apps skill', () => {
    it('is seeded once, listed for employees, and left alone after an admin edits it', async () => {
      const s = t.a.services
      const find = async () =>
        (await s.skills.list({ scope: { type: 'company' } })).filter((x) => x.data.name === MINI_APPS_SKILL.name)
      expect(await find()).toHaveLength(1) // seeded at start
      expect((await s.skills.available()).some((x) => x.name === MINI_APPS_SKILL.name)).toBe(true)
      await seedBuiltinSkills(s)
      expect(await find()).toHaveLength(1)
      // A newer text replaces an unedited one.
      const newer = { ...MINI_APPS_SKILL, body: `${MINI_APPS_SKILL.body}\nMore.` }
      expect((await seedBuiltinSkills(s, [newer])).updated).toEqual([MINI_APPS_SKILL.name])
      expect((await find())[0]!.data.body).toMatch(/More\.$/)
      // Edited by an admin: theirs now.
      const sk = (await find())[0]!
      await s.skills.update(sk.id, { body: 'Our own rules.', enabled: false })
      expect((await seedBuiltinSkills(s, [{ ...newer, body: 'Even newer.' }])).updated).toEqual([])
      expect((await find())[0]!.data).toMatchObject({ body: 'Our own rules.', enabled: false })
      // Deleted: stays deleted.
      await s.skills.remove(sk.id)
      expect((await seedBuiltinSkills(s)).created).toEqual([])
      expect(await find()).toHaveLength(0)
      expect(await s.settings.get(BUILTIN_SKILLS_SETTING)).toHaveProperty([MINI_APPS_SKILL.name])
    })
  })
})

describe('public form answers', () => {
  let t: T
  let pp: number
  beforeAll(async () => {
    pp = await freePort()
    t = await testApp({ http: true, env: { PREVIEW_PORT: String(pp), ARTIFACTS_PUBLIC_LINKS: 'true' } })
  })
  afterAll(async () => {
    await t?.close()
  })

  it('take answers on an approved public link only, added only, rate limited', async () => {
    const ana = await person(t, 'Ana', 'member')
    const host = `127.0.0.1:${t.port}`
    const w = await work(t, ana.id)
    const r = await w.tool('artifacts.publish', {
      type: 'form',
      title: 'Feedback',
      content: { fields: [{ name: 'text', type: 'textarea', required: true }], public: true, once: false },
    })
    const id = r.output.id
    await w.tool('artifacts.share', { id, with: 'public' })
    await t.req('POST', `/api/artifacts/${id}/public`, { action: 'approve' }, { ...(await t.admin()).headers, host })
    const d = (await t.req('GET', `/api/artifacts/${id}`, undefined, { ...ana.headers, host })).body
    const url = new URL(d.public.url)
    const post = (args: unknown, op = 'db.set') =>
      rawRequest(
        pp,
        `${url.pathname}${ARTIFACT_RPC_PATH}`,
        { host: url.host },
        { method: 'POST', body: JSON.stringify({ op, args }) },
      )
    const first = await post({ collection: 'submissions', value: { text: 'Love it' } })
    expect(first.status).toBe(200)
    expect(JSON.parse(first.body).result.createdBy.kind).toBe('public')
    expect((await post({ collection: 'submissions', value: {} })).status).toBe(422)
    expect((await post({ collection: 'submissions' }, 'db.query')).status).toBe(403)
    expect((await post({}, 'viewer.keys')).status).toBe(403)
    const statuses: number[] = []
    for (let i = 0; i < 6; i++) statuses.push((await post({ collection: 'submissions', value: { text: `n${i}` } })).status)
    expect(statuses).toContain(429)
    const docs = await t.a.services.artifacts.runtime.allDocs((await t.a.services.artifacts.get(id))!, 'submissions')
    expect(docs.length).toBeGreaterThanOrEqual(1)
  })
})
