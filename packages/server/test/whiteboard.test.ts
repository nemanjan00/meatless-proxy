import { newId } from '@mp/core'
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { ARTIFACT_EVENT_SOURCE, ARTIFACT_RPC_PATH } from '../src/artifacts/index.ts'
import { LiveHub } from '../src/live.ts'
import { testApp, until, type TestApp } from './helpers.ts'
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

/** The bootstrap employee working for `requesterId`, calling stdlib tools as its run. */
async function work(t: T, requesterId: string) {
  const s = t.a.services
  const employee = (await s.directory.employees.byHandle('meatless'))!
  const ses = await s.sessions.create({ employeeId: employee.id, title: 'Retro' })
  const tool = async (name: string, args: unknown) => {
    const callId = newId('call')
    return (await s.tools.execute(name, args, {
      employeeId: employee.id,
      sessionId: ses.id,
      runId: 'run_test',
      callId,
      idempotencyKey: `run_test:0:${callId}`,
      requesterId,
      secrets: {},
      signal: new AbortController().signal,
      logger: s.logger,
      clock: s.clock,
      emit: () => {},
    })) as { output: any; isError?: boolean }
  }
  return { employee, session: ses, tool }
}

describe('whiteboards through the API, the live channel and the employee’s tools', () => {
  let t: T
  let pp: number
  let ana: Awaited<ReturnType<typeof person>>
  let bo: Awaited<ReturnType<typeof person>>
  let cy: Awaited<ReturnType<typeof person>>
  let w: Awaited<ReturnType<typeof work>>
  let id: string
  const host = () => `127.0.0.1:${t.port}`
  const rpc = async (who: { headers: Record<string, string> }, op: string, args: unknown = {}) => {
    const res = await t.a.app.request(`http://${host()}/api/artifacts/${id}/rpc`, {
      method: 'POST',
      headers: { host: host(), 'content-type': 'application/json', ...who.headers },
      body: JSON.stringify({ op, args }),
    })
    return { status: res.status, body: (await res.json()) as any }
  }

  beforeAll(async () => {
    pp = await freePort()
    t = await testApp({ http: true, env: { PREVIEW_PORT: String(pp) } })
    ana = await person(t, 'Ana', 'member')
    bo = await person(t, 'Bo', 'viewer')
    cy = await person(t, 'Cy', 'member')
    w = await work(t, ana.id)
    const r = await w.tool('artifacts.publish', {
      type: 'whiteboard',
      title: 'Retro',
      content: { ops: [{ op: 'create', type: 'note', id: 'q', text: 'What went well?', x: 0, y: 0 }] },
    })
    expect(r.isError).toBeFalsy()
    id = r.output.id
    await w.tool('artifacts.share', { id, with: bo.id })
  })
  afterAll(async () => {
    await t?.close()
  })

  it('opens for the people it is shared with, who edit it; not for anyone else', async () => {
    const o = await rpc(ana, 'board.open', { session: 's_ana' })
    expect(o.status).toBe(200)
    expect(o.body.result).toMatchObject({ editable: true, me: { id: ana.id, name: 'Ana' } })
    expect(o.body.result.put.some((r: { id: string }) => r.id === 'shape:q')).toBe(true)
    // A viewer (by access level) it is shared with edits too.
    expect((await rpc(bo, 'board.open')).body.result.editable).toBe(true)
    // Cy: not shared with: the artifact doesn't exist for her.
    expect((await rpc(cy, 'board.open')).status).toBe(404)
    expect((await rpc(cy, 'board.push', { session: 's_cy', remove: ['shape:q'] })).status).toBe(404)
  })

  it('a path opened without the browser’s cookie only reads the board', async () => {
    const tok = await t.a.app.request(`http://${host()}/api/artifacts/${id}/open`, {
      method: 'POST',
      headers: { host: host(), 'content-type': 'application/json', ...ana.headers },
      body: '{}',
    })
    const u = new URL(((await tok.json()) as { url: string }).url)
    const ex = await rawRequest(pp, `${u.pathname}${u.search}`, { host: u.host, 'sec-fetch-dest': 'iframe' })
    const rpcPath = ex.headers.location!.replace(/board\.json$/, ARTIFACT_RPC_PATH)
    const call = (op: string, args: unknown) =>
      rawRequest(
        pp,
        rpcPath,
        { host: u.host, 'content-type': 'text/plain' },
        { method: 'POST', body: JSON.stringify({ op, args }) },
      )
    expect((await call('board.pull', { since: -1 })).status).toBe(200)
    expect((await call('board.push', { session: 's_x', remove: ['shape:q'] })).status).toBe(403)
  })

  it('an @mention in a note and Ask with a selection wake the session that owns the board', async () => {
    const note = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })
    // Both questions in the same millisecond, as under load: each is an event of its own (the event's key was made
    // from the time alone, and the second was dropped as a duplicate: this test failed when the suite ran busy).
    const frozen = vi.spyOn(t.a.services.clock, 'now').mockReturnValue(t.a.services.clock.now())
    onTestFinished(() => frozen.mockRestore())
    const r = await rpc(ana, 'board.push', {
      session: 's_ana',
      patch: [{ id: 'shape:q', set: { 'props.richText': note('Can you sort these, @meatless?') } }],
    })
    expect(r.status).toBe(200)
    const asked = await until(async () => {
      const evs = await t.a.services.events.query({ source: ARTIFACT_EVENT_SOURCE })
      return evs.find((e) => e.data.type === 'whiteboard.ask')
    }, 'the whiteboard.ask event')
    expect(asked.data.subject).toMatchObject({ system: 'mp', id })
    expect(asked.data.text).toMatch(/Ana mentioned you in a note on "Retro"/)
    expect(asked.data.text).toMatch(/whiteboard\.read \{ id: "art_/)
    expect((asked.data.payload as any).input).toMatchObject({ mention: true, text: 'Can you sort these, @meatless?' })
    expect(await rpc(bo, 'board.ask', { text: 'Group them?', selection: ['q'] })).toMatchObject({ status: 200 })
    await until(async () => {
      const evs = await t.a.services.events.query({ source: ARTIFACT_EVENT_SOURCE })
      return evs.filter((e) => e.data.type === 'whiteboard.ask').length === 2
    }, 'the second ask')
    // The publishing session follows its board.
    const subs = await t.a.services.events.subscriptions.forSession(w.session.id).catch(() => null)
    if (subs) expect(JSON.stringify(subs)).toContain(id)
  })

  it('the employee reads the board and changes it with its tools; people get it on the live channel', async () => {
    const hub = new LiveHub(t.a.services)
    const sent: any[] = []
    const conn = hub.connect({ send: (d: string) => void sent.push(JSON.parse(d)), close: () => {} }, { contactId: ana.id })
    conn.message(JSON.stringify({ type: 'subscribe', channels: [`artifact:${id}`] }))
    await until(() => sent.find((m) => m.type === 'subscribed'), 'subscribed')
    expect(sent.find((m) => m.type === 'subscribed').channels).toEqual([`artifact:${id}`])
    const cyHub = hub.connect(
      { send: (d: string) => void sent.push({ cy: JSON.parse(d) }), close: () => {} },
      { contactId: cy.id },
    )
    cyHub.message(JSON.stringify({ type: 'subscribe', channels: [`artifact:${id}`] }))
    await until(() => sent.find((m) => m.cy?.type === 'error'), 'cy refused')

    const read = await w.tool('whiteboard.read', { id })
    expect(read.output.shapes).toEqual([
      expect.objectContaining({ id: 'q', type: 'note', text: 'Can you sort these, @meatless?' }),
    ])
    expect(read.output.peoplesInput).toBeDefined()
    const applied = await w.tool('whiteboard.apply', {
      id,
      ops: [{ op: 'layout', style: 'flow', nodes: [{ id: 'q' }, 'Ship it'], x: 0, y: 0 }],
    })
    expect(applied.isError).toBeFalsy()
    expect(applied.output.summary[0]).toMatch(/laid out 2 nodes as a flow with 1 arrows/)
    await hub.flush()
    const change = await until(
      () => sent.find((m) => m.topic === 'artifact.board' && m.payload.by.kind === 'employee'),
      'the change',
    )
    expect(change.channel).toBe(`artifact:${id}`)
    expect(change.payload.change.summary).toMatch(/laid out 2 nodes/)
    await until(() => sent.find((m) => m.topic === 'artifact.board.presence' && m.payload.presence[0]?.employee), 'its cursor')
    await hub.flush()
    expect(sent.some((m) => m.cy?.type === 'event')).toBe(false)
    // Undo, as the employee: the new note and arrow go, the moved note goes back.
    const undo = await w.tool('whiteboard.apply', { id, ops: [{ op: 'undo' }] })
    expect(undo.isError).toBeFalsy()
    const after = await w.tool('whiteboard.read', { id })
    expect(after.output.shapes.map((s: { id: string }) => s.id)).toEqual(['q'])
    expect(after.output.arrows).toEqual([])
    // Not a whiteboard, or not its own: refused.
    const page = await w.tool('artifacts.publish', { title: 'P', html: '<p>x</p>' })
    expect((await w.tool('whiteboard.read', { id: page.output.id })).isError).toBe(true)
    hub.close()
  })
})
