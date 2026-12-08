import { fakeRuntime, type FakeRuntime } from '@mp/containers'
import { newId } from '@mp/core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { testApp, until, type TestApp } from './helpers.ts'
import { freePort, rawUpgrade } from './preview-helpers.ts'

/**
 * The web terminal (docs/spec.md "Web terminal"): who may open one, what is recorded, the idle
 * timeout, the per-environment cap, closing when the environment stops, and never from a preview origin.
 */

type T = TestApp & { port: number | null }

async function setup(env: Record<string, string> = {}) {
  const rt = fakeRuntime()
  const pp = await freePort()
  const t = (await testApp({ http: true, overrides: { containers: rt }, env: { PREVIEW_PORT: String(pp), ...env } })) as T
  const s = t.a.services
  const employeeId = (await s.directory.employees.byHandle('meatless'))!.id
  const ses = await s.sessions.create({ employeeId, title: 'Shell work' })
  const callId = newId('call')
  const r = await s.tools.execute(
    'env.up',
    { profile: 'default' },
    {
      employeeId,
      sessionId: ses.id,
      runId: 'run_test',
      callId,
      idempotencyKey: `run_test:0:${callId}`,
      secrets: {},
      signal: new AbortController().signal,
      logger: s.logger,
      clock: s.clock,
      emit: () => {},
    },
  )
  const envId = (r.output as any).envId as string
  return { t, rt, pp, sessionId: ses.id, envId }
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

/** A terminal socket with its messages, as the browser opens it. */
function open(t: T, envId: string, headers: Record<string, string>) {
  const ws = new WebSocket(`ws://127.0.0.1:${t.port}/api/environments/${envId}/terminal?cols=100&rows=30`, { headers } as never)
  const messages: any[] = []
  let closed = false
  ws.onmessage = (ev) => messages.push(JSON.parse(String(ev.data)))
  ws.onclose = () => {
    closed = true
  }
  const ready = new Promise<void>((resolve, reject) => {
    ws.onerror = () => reject(new Error('websocket refused'))
    ws.onopen = () => resolve()
  })
  return {
    ws,
    messages,
    ready,
    closed: () => closed,
    send: (m: unknown) => ws.send(JSON.stringify(m)),
    output: () =>
      messages
        .filter((m) => m.type === 'output')
        .map((m) => m.data)
        .join(''),
  }
}

const terminalsOf = async (t: T, sessionId: string) =>
  ((await t.a.services.sessions.get(sessionId))!.data.meta?.env as any)?.terminals ?? []

describe('web terminal', () => {
  let t: T
  let rt: FakeRuntime
  let envId: string
  let sessionId: string
  let pp: number
  beforeAll(async () => {
    ;({ t, rt, envId, sessionId, pp } = await setup({ ENV_TERMINAL_MAX_SESSIONS: '1' }))
  })
  afterAll(async () => {
    await t?.close()
  })

  it('gives an admin a shell on a TTY: input, output, resize; records who, when and how long', async () => {
    const admin = await t.admin()
    const term = open(t, envId, admin.headers)
    await term.ready
    await until(() => term.messages.find((m) => m.type === 'ready'), 'ready')
    expect(rt.terminals.at(-1)).toMatchObject({ envId, cols: 100, rows: 30 })
    // Opening counts as use of the environment: it isn't idle while someone is in it.
    await until(
      async () => (await t.req('GET', '/api/environments')).body.items.find((e: any) => e.envId === envId)?.busy,
      'busy',
    )
    term.send({ type: 'input', data: 'echo hi\r' })
    term.send({ type: 'resize', cols: 120, rows: 40 })
    await until(() => term.output().includes('echo hi'), 'echoed input')
    await until(() => rt.terminals.at(-1)!.resizes.length, 'resize')
    expect(rt.terminals.at(-1)!.resizes).toEqual([{ cols: 120, rows: 40 }])
    const opened = await until(async () => (await terminalsOf(t, sessionId))[0], 'audit record')
    expect(opened).toMatchObject({ by: admin.contactId, startedAt: expect.any(String) })
    expect(opened.endedAt).toBeUndefined()
    // The page tells admins about it.
    const view = (await t.req('GET', '/api/environments')).body.items.find((e: any) => e.envId === envId)
    expect(view.terminal).toMatchObject({ allowed: false, open: 1, max: 1 })

    // One at a time here (ENV_TERMINAL_MAX_SESSIONS=1): the next upgrade is refused.
    const second = await rawUpgrade(t.port!, `/api/environments/${envId}/terminal`, admin.headers)
    expect(second.status).toBe(429)

    term.send({ type: 'input', data: 'exit\n' })
    await until(() => term.closed(), 'closed')
    const rec = await until(async () => (await terminalsOf(t, sessionId)).find((x: any) => x.endedAt), 'end record')
    expect(rec).toMatchObject({ by: admin.contactId, reason: 'exited', durationMs: expect.any(Number) })
    // Nothing typed is recorded.
    expect(JSON.stringify(await terminalsOf(t, sessionId))).not.toContain('echo hi')
    expect(t.logs.some((l) => JSON.stringify(l).includes('echo hi'))).toBe(false)
  })

  it('refuses members (unless ENV_TERMINAL=requesters), viewers and anonymous callers', async () => {
    const member = await person(t, 'Bo', 'member')
    const viewer = await person(t, 'Cy', 'viewer')
    const path = `/api/environments/${envId}/terminal`
    expect((await rawUpgrade(t.port!, path, member.headers)).status).toBe(403)
    expect((await rawUpgrade(t.port!, path, viewer.headers)).status).toBe(403)
    expect((await rawUpgrade(t.port!, path, {})).status).toBe(401)
    const view = (await t.req('GET', '/api/environments', undefined, member.headers)).body.items.find(
      (e: any) => e.envId === envId,
    )
    expect(view.terminal).toMatchObject({ allowed: false, reason: 'only admins can open a terminal' })
    expect(view.terminal.recent).toBeUndefined()
  })

  it('is never reachable from a preview origin, nor cross-site', async () => {
    const admin = await t.admin()
    const path = `/api/environments/${envId}/terminal`
    const preview = await rawUpgrade(t.port!, path, { ...admin.headers, origin: `http://127.0.0.1:${pp}` })
    expect(preview.status).toBe(403)
    const onPreviewHost = await rawUpgrade(t.port!, path, { ...admin.headers, host: `127.0.0.1:${pp}` })
    expect(onPreviewHost.status).toBe(403)
    const cookie = await t.as((await t.admin()).contactId, { via: 'cookie' })
    const evil = await rawUpgrade(t.port!, path, { cookie: cookie.cookie!, origin: 'http://evil.example.com' })
    expect(evil.status).toBe(403)
    // The preview listener itself serves no terminal.
    expect((await rawUpgrade(pp, path, admin.headers)).status).not.toBe(101)
  })

  it('closes when the environment stops, and records why', async () => {
    const admin = await t.admin()
    const term = open(t, envId, admin.headers)
    await term.ready
    await until(() => term.messages.find((m) => m.type === 'ready'), 'ready')
    expect((await t.req('POST', `/api/environments/${envId}/stop`)).status).toBe(200)
    await until(() => term.closed(), 'closed on stop')
    expect(term.messages.find((m) => m.type === 'exit')?.reason).toBe('env stopped')
  })
})

describe('web terminal settings', () => {
  it('lets the requester in with ENV_TERMINAL=requesters, and closes after the idle timeout', async () => {
    // 0.002 minutes: about 120 ms without input.
    const { t, envId, sessionId } = await setup({ ENV_TERMINAL: 'requesters', ENV_TERMINAL_IDLE_MINUTES: '0.002' })
    try {
      const requester = await person(t, 'Ana', 'member')
      const other = await person(t, 'Bo', 'member')
      await t.a.services.records.link({ kind: 'session', id: sessionId }, { kind: 'contact', id: requester.id }, 'requested_by')
      expect((await rawUpgrade(t.port!, `/api/environments/${envId}/terminal`, other.headers)).status).toBe(403)
      const term = open(t, envId, requester.headers)
      await term.ready
      await until(() => term.closed(), 'closed when idle')
      expect(term.messages.find((m) => m.type === 'exit')?.reason).toMatch(/without input/)
      const rec = await until(async () => (await terminalsOf(t, sessionId)).find((x: any) => x.endedAt), 'record')
      expect(rec).toMatchObject({ by: requester.id, reason: 'idle' })
    } finally {
      await t.close()
    }
  })

  it('is off with ENV_TERMINAL=off, even for admins', async () => {
    const { t, envId } = await setup({ ENV_TERMINAL: 'off' })
    try {
      const admin = await t.admin()
      expect((await rawUpgrade(t.port!, `/api/environments/${envId}/terminal`, admin.headers)).status).toBe(403)
      const view = (await t.req('GET', '/api/environments')).body.items.find((e: any) => e.envId === envId)
      expect(view.terminal.reason).toContain('off')
    } finally {
      await t.close()
    }
  })
})
