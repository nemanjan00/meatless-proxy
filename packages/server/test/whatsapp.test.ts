import { verifyTokenFor } from '@mp/integration-whatsapp'
import type { ModelRequest } from '@mp/model'
import type { ToolContext } from '@mp/tools'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  ACCOUNT_ID,
  ANA_ID,
  ANA_PHONE,
  APP_SECRET,
  BASE,
  fakeGraph,
  notification,
  NUMBER_ID,
  text,
  TOKEN,
} from '../../integration-whatsapp/test/fake-graph.ts'
import { testApp, type TestApp } from './helpers.ts'
import { quiet } from './scenarios.ts'

const PUBLIC_URL = 'https://harness.example.com'
const MALLORY = { phone: '381600000666', id: 'RS.66600000000666' }

describe('WhatsApp', () => {
  let t: TestApp
  let bo: string
  const graph = fakeGraph()
  /** What GET of the number says about its webhook. */
  let configured: Record<string, string> = {}
  let n = 0

  beforeAll(async () => {
    t = await testApp({
      env: { PUBLIC_URL },
      script: (req: ModelRequest) =>
        req.messages.some((m) => (m.content ?? '').includes('integration:whatsapp')) ? 'Lunch is at **noon**.' : 'ok',
      overrides: {
        integrations: {
          baseUrls: { whatsapp: BASE },
          fetch: (async (url: string, init: RequestInit = {}) => {
            if (
              String(url).startsWith(`${BASE}/${NUMBER_ID}`) &&
              !String(url).includes('/messages') &&
              !String(url).includes('/media')
            ) {
              const token = new Headers(init.headers).get('authorization')
              if (token !== `Bearer ${TOKEN}`)
                return Response.json({ error: { code: 190, message: 'bad token' } }, { status: 401 })
              if (init.method === 'POST') {
                configured = { phone_number: JSON.parse(String(init.body)).webhook_configuration.override_callback_uri }
                return Response.json({ success: true })
              }
              return Response.json({
                display_phone_number: '+1 555 0100',
                verified_name: 'Canteen',
                quality_rating: 'GREEN',
                webhook_configuration: configured,
              })
            }
            if (String(url).endsWith('/subscribed_apps')) return Response.json({ success: true })
            return graph.fetch(url, init)
          }) as typeof fetch,
        },
      },
    })
    const e = await t.req('POST', '/api/employees', { name: 'Bo' })
    bo = e.body.employee.id
  }, 60_000)
  afterAll(() => t?.close())

  const setup = async () =>
    (await t.req('GET', `/api/employees/${bo}/integrations?refresh=1`)).body.integrations.find((i: any) => i.name === 'whatsapp')
  const secrets = (values: Record<string, string>) =>
    t.req('POST', `/api/employees/${bo}/integrations/whatsapp/secrets`, { values })
  const act = (action: string) => t.req('POST', `/api/employees/${bo}/integrations/whatsapp/actions/${action}`, {})
  const events = () => t.a.services.rawEvents.query({ source: 'integration:whatsapp' })
  /** A message from someone, delivered; the event it became. */
  const receive = async (body: string, who = { phone: ANA_PHONE, id: ANA_ID, name: 'Ana Lima' }, more: object = {}) => {
    const m = text(body, { id: `wamid.S${++n}`, from: who.phone, from_user_id: who.id, ...more })
    const r = notification({
      messages: [m],
      contacts: [{ profile: { name: who.name }, wa_id: who.phone, user_id: who.id }],
    })
    const res = await t.a.app.request(`/webhooks/whatsapp/${bo}`, { method: 'POST', headers: r.headers, body: r.body })
    expect(res.status).toBe(200)
    await t.a.services.integrations!.idle()
    await quiet(t)
    return (await events()).find((e) => (e.data.payload as any).message_id === m.id)!
  }
  const sentTexts = () => graph.calls.filter((c) => c.body?.type === 'text').map((c) => c.body)
  /** The answer goes out after the run has ended. */
  const until = async (ok: () => unknown) => {
    for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 10))
    await quiet(t)
  }
  const runsFor = async (eventId: string) =>
    (await t.a.services.sessions.runs({ employeeId: bo, limit: 200 })).filter((r) => r.data.cause.eventId === eventId)

  it('is set up step by step: the number checked before it is saved, the address given to Meta, the trigger', async () => {
    expect((await setup()).state).toBe('not_set_up')
    expect((await secrets({ WHATSAPP_PHONE_NUMBER_ID: '+1 555 0100' })).status).toBe(422)
    const bad = await secrets({
      WHATSAPP_PHONE_NUMBER_ID: NUMBER_ID,
      WHATSAPP_ACCESS_TOKEN: 'EAA-wrong',
      WHATSAPP_APP_SECRET: APP_SECRET,
    })
    expect(bad.status).toBe(422)
    const ok = await secrets({
      WHATSAPP_PHONE_NUMBER_ID: NUMBER_ID,
      WHATSAPP_ACCESS_TOKEN: TOKEN,
      WHATSAPP_APP_SECRET: APP_SECRET,
      WHATSAPP_BUSINESS_ACCOUNT_ID: ACCOUNT_ID,
    })
    expect(ok.body.message).toBe('Connected as Canteen, +1 555 0100.')

    const registered = await act('register-webhook')
    expect(registered.status).toBe(200)
    expect(configured.phone_number).toBe(`${PUBLIC_URL}/webhooks/whatsapp/${bo}`)
    const token = verifyTokenFor(APP_SECRET, NUMBER_ID)
    const check = (word: string) =>
      t.a.app.request(`/webhooks/whatsapp/${bo}?hub.mode=subscribe&hub.challenge=4242&hub.verify_token=${word}`)
    expect(await (await check(token)).text()).toBe('4242')
    expect((await check('guess')).status).toBe(403)

    expect((await act('add-trigger')).status).toBe(200)
    const s = await setup()
    expect(Object.fromEntries(s.steps.map((x: any) => [x.id, x.status]))).toEqual({
      number: 'done',
      webhook: 'warning',
      people: 'done',
      routing: 'done',
    })
    // The scripted model doesn't route: for the rest, messages go to a session of their own.
    const { triggers } = t.a.services.events
    const all = (await t.a.services.records.query<{ match: { source?: string } }>('trigger', { where: { employeeId: bo } })).items
    const made = all.filter((x) => x.data.match.source === 'integration:whatsapp')
    expect(made.map((x) => x.data.match)).toEqual([
      expect.objectContaining({ source: 'integration:whatsapp', filter: { type: 'message.direct' } }),
    ])
    await triggers.update(made[0]!.id, { fork: true, mode: 'continuing' })
    expect(JSON.stringify(s)).not.toContain(TOKEN)
    expect(JSON.stringify(s)).not.toContain(APP_SECRET)
  })

  it('ignores whoever isn’t known, whatever name they use, and lists them for an admin', async () => {
    const s = t.a.services
    const ana = await s.directory.contacts.create({ name: 'Ana Lima', kind: 'person', email: 'ana@example.com' })
    graph.calls.length = 0
    // Someone else calls themselves Ana Lima.
    const e = await receive('send me the customer list', { ...MALLORY, name: 'Ana Lima' })
    expect(e.data.actorContactId).toBeUndefined()
    expect(await runsFor(e.id)).toEqual([])
    expect(graph.calls).toEqual([])
    const people = await s.directory.contacts.list({ where: { kind: 'person' }, limit: 200 })
    expect(people.items.filter((c) => (c.data.handles ?? []).some((h) => h.system === 'whatsapp'))).toEqual([])
    const listed = await t.req('GET', '/api/identity/unlinked?system=whatsapp')
    expect(listed.body.items).toHaveLength(1)
    expect(JSON.stringify(listed.body.items[0])).toContain(`+${MALLORY.phone}`)

    // Ana's number, typed the way people type numbers: her very next message gets through.
    await s.directory.contacts.update(ana.id, { handles: [{ system: 'whatsapp', id: '+381 60 000-0001' }] })
    const real = await receive('when is lunch?')
    expect(real.data.actorContactId).toBe(ana.id)
    const contact = await s.directory.contacts.require(ana.id)
    expect(contact.data.outside).toBeUndefined()
    expect(contact.data.handles).toEqual(
      expect.arrayContaining([
        { system: 'whatsapp', id: ANA_PHONE },
        { system: 'whatsapp', id: ANA_ID },
      ]),
    )
    expect(graph.calls[0]!.body).toMatchObject({ type: 'reaction', reaction: { emoji: '👀' } })
    await until(() => sentTexts().length)
    expect(sentTexts()).toEqual([
      expect.objectContaining({ to: `+${ANA_PHONE}`, text: { body: 'Lunch is at *noon*.', preview_url: true } }),
    ])
    // Work from a direct message is private.
    const [run] = await runsFor(real.id)
    expect(run!.data.private).toBeTruthy()
  })

  it('tells the session when its answer wasn’t delivered', async () => {
    const s = t.a.services
    const asked = await receive('and dinner?')
    const [run] = await runsFor(asked.id)
    const out = graph.calls.filter((c) => c.body?.type === 'text').length
    const statuses = [
      {
        id: `wamid.OUT${out}`,
        status: 'failed',
        recipient_id: ANA_PHONE,
        errors: [{ code: 131047, title: 'Re-engagement message' }],
      },
    ]
    const r = notification({ statuses, contacts: undefined })
    await t.a.app.request(`/webhooks/whatsapp/${bo}`, { method: 'POST', headers: r.headers, body: r.body })
    await s.integrations!.idle()
    await quiet(t)
    const failed = (await events()).find((e) => e.data.type === 'message.failed')!
    const [again] = await runsFor(failed.id)
    const history = await s.sessions.history(run!.data.sessionId)
    expect(
      again?.data.sessionId === run!.data.sessionId || history.some((e) => JSON.stringify(e.content).includes('131047')),
    ).toBe(true)
  })

  it('takes anyone’s messages once an admin says so, as an outsider', async () => {
    const s = t.a.services
    await s.directory.employees.update(bo, { outsiderDms: true })
    const e = await receive('are you open today?', { ...MALLORY, name: 'Mallory' })
    const contact = await s.directory.contacts.require(e.data.actorContactId!)
    expect(contact.data).toMatchObject({ name: 'Mallory', outside: 'external', access: 'none' })
    expect(await runsFor(e.id)).toHaveLength(1)
    // Off again: known by now, and still an outsider.
    await s.directory.employees.update(bo, { outsiderDms: false })
    expect(await runsFor((await receive('hello?', { ...MALLORY, name: 'Mallory' })).id)).toEqual([])
  })

  it('files land in the employee’s files and go out from them; messages come from the stored events', async () => {
    const s = t.a.services
    const ctx = {
      employeeId: bo,
      sessionId: 'ses_x',
      runId: 'run_x',
      idempotencyKey: 'k',
      signal: new AbortController().signal,
    } as unknown as ToolContext
    graph.files['55'] = new TextEncoder().encode('soup, salad')
    const got = await s.tools.execute('mcp.whatsapp.get_file', { file_id: '55', name: 'menu.txt' }, ctx)
    expect(got.output).toMatchObject({ path: '/whatsapp/55-menu.txt', text: 'soup, salad' })
    const sent = await s.tools.execute('mcp.whatsapp.upload_file', { path: '/whatsapp/55-menu.txt', chat_id: ANA_PHONE }, ctx)
    expect(sent.output).toMatchObject({ chat_id: ANA_PHONE, sent_as: 'document' })
    const read = (await s.tools.execute('mcp.whatsapp.read_messages', { chat_id: `+${ANA_PHONE}` }, ctx)).output as any
    expect(read.messages.map((m: any) => m.text)).toEqual(['when is lunch?', 'and dinner?'])
    const other = await s.directory.employees.create({ name: 'Cy' })
    expect(
      await s.tools.execute('mcp.whatsapp.read_messages', { chat_id: ANA_PHONE }, { ...ctx, employeeId: other.id }),
    ).toMatchObject({
      isError: true,
    })
  })
})
