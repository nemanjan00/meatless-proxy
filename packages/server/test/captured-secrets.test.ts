/**
 * Keys pasted into messages (docs/spec.md "Keys pasted into messages"): a Slack DM with three provider keys,
 * end to end through the composition root. The keys become pending secrets of the sender for the employee,
 * and their values are nowhere: not in the event, the history, the model's requests, the logs, the records
 * or their revisions. The employee uses them by name in env.up; tool results that read them back are masked;
 * an admin or the sender keeps or deletes them.
 */
import { createHmac } from 'node:crypto'
import { fakeRuntime } from '@mp/containers'
import { type Json, newId } from '@mp/core'
import { type ModelRequest, reply } from '@mp/model'
import { afterToolCall } from '@mp/runner'
import { secretPlaceholder } from '@mp/secrets'
import { fakeChars, fakeKey } from '@mp/secrets/fake'
import type { ToolContext } from '@mp/tools'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CAPTURED_SECRET_KIND, capturedNote, stripKeys } from '../src/captured-secrets.ts'
import { type TestApp, testApp } from './helpers.ts'
import { quiet } from './scenarios.ts'

const SLACK_API = 'https://slack.test/api'
const SIGNING = 'slack-signing-secret-test'
const HEX = '0123456789abcdef'

const OPENAI = fakeKey('sk-proj-', 96, 101)
const ANTHROPIC = fakeKey('sk-ant-api03-', 90, 102)
const DEEPSEEK = fakeKey('sk-', 32, 103, HEX)
const KEYS = [OPENAI, ANTHROPIC, DEEPSEEK]
const DM_TEXT = `here are the keys for the eval job:\nOpenAI: ${OPENAI}\nAnthropic: \`${ANTHROPIC}\`\nDeepSeek ${DEEPSEEK}\nthanks!`

const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } })

/** Slack's Web API, enough for a DM, the reply, and a thread read that returns the original message. */
function fakeSlack() {
  const calls: { path: string; body: any }[] = []
  let ts = 1_700_000_100
  const fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    const raw = typeof init.body === 'string' ? init.body : ''
    const type = new Headers(init.headers).get('content-type') ?? ''
    const body = type.includes('json') && raw ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw))
    const name = url.pathname.replace(/^\/api\//, '')
    calls.push({ path: name, body })
    switch (name) {
      case 'auth.test':
        return json({ ok: true, user_id: 'UBOT', bot_id: 'BBOT', team_id: 'T0TEST0001' })
      case 'users.info':
        return json({ ok: true, user: { id: body.user, real_name: 'Ana', profile: { email: 'ana@example.com' } } })
      case 'conversations.info':
        return json({ ok: true, channel: { id: body.channel, name: 'general' } })
      case 'conversations.replies':
        return json({ ok: true, messages: [{ type: 'message', user: 'U0TEST0001', text: DM_TEXT, ts: '1700000000.000100' }] })
      case 'chat.postMessage':
        return json({ ok: true, channel: body.channel, ts: `${ts++}.000100` })
      default:
        return json({ ok: true, channel: body.channel, ts: body.ts })
    }
  }) as typeof globalThis.fetch
  return { fetch, calls }
}

function slackRequest(envelope: unknown) {
  const body = JSON.stringify(envelope)
  const ts = Math.floor(Date.now() / 1000)
  return {
    method: 'POST',
    body,
    headers: {
      'content-type': 'application/json',
      'x-slack-request-timestamp': String(ts),
      'x-slack-signature': `v0=${createHmac('sha256', SIGNING).update(`v0:${ts}:${body}`).digest('hex')}`,
    },
  }
}

const dm = (eventId: string, text: string, ts: string) => ({
  type: 'event_callback',
  event_id: eventId,
  api_app_id: 'A0TEST0001',
  team_id: 'T0TEST0001',
  authorizations: [{ user_id: 'UBOT', is_bot: true }],
  event: {
    type: 'message',
    channel: 'D0TEST0001',
    channel_type: 'im',
    user: 'U0TEST0001',
    text,
    ts,
    blocks: [{ type: 'rich_text', elements: [{ type: 'text', text }] }],
  },
})

const leaks = (x: unknown) => KEYS.filter((k) => JSON.stringify(x).includes(k)).length

describe('keys pasted into a Slack DM', () => {
  let t: TestApp
  let employeeId: string
  let ana: string
  const slack = fakeSlack()
  const rt = fakeRuntime()

  beforeAll(async () => {
    t = await testApp({
      script: (_req: ModelRequest) => reply('Got it, thanks.'),
      overrides: { containers: rt, integrations: { fetch: slack.fetch, baseUrls: { slack: SLACK_API } } },
    })
    const s = t.a.services
    employeeId = (await s.directory.employees.byHandle('meatless'))!.id
    ana = (await s.directory.contacts.create({ name: 'Ana', kind: 'person', handles: [{ system: 'slack', id: 'U0TEST0001' }] }))
      .id
    await s.secrets.set('SLACK_BOT_TOKEN', 'xoxb-test', { type: 'employee', id: employeeId })
    await s.secrets.set('SLACK_SIGNING_SECRET', SIGNING, { type: 'employee', id: employeeId })
    await s.events.triggers.create({
      name: 'Slack: DMs',
      employeeId,
      match: { source: 'integration:slack', type: 'message.direct' },
      target: { type: 'router' },
      fork: true,
      mode: 'continuing',
    })
    const res = await t.a.app.request('/webhooks/slack/meatless', slackRequest(dm('Ev0TEST01', DM_TEXT, '1700000000.000100')))
    expect(res.status).toBe(200)
    await s.integrations!.idle()
    await quiet(t)
  }, 30_000)

  afterAll(async () => {
    await t?.close()
  })

  const toolCtx = (requesterId?: string, sessionId = 'ses_test'): ToolContext => {
    const callId = newId('call')
    return {
      employeeId,
      sessionId,
      runId: 'run_test',
      callId,
      idempotencyKey: `run_test:0:${callId}`,
      ...(requesterId ? { requesterId } : {}),
      secrets: {},
      signal: new AbortController().signal,
      logger: t.a.services.logger,
      clock: t.a.services.clock,
      emit: () => {},
    }
  }

  it('with "Catch keys pasted in chat" off, a message passes as written; on again, it is screened', async () => {
    const s = t.a.services
    const key = fakeKey('sk-proj-', 48, 77)
    expect((await t.req('PUT', '/api/features/secrets.capture', { enabled: false })).status).toBe(200)
    try {
      const res = await t.a.app.request(
        '/webhooks/slack/meatless',
        slackRequest(dm('Ev0TEST0OFF', `new key ${key}`, '1700000000.000900')),
      )
      expect(res.status).toBe(200)
      await s.integrations!.idle()
      const events = await s.rawEvents.query({ source: 'integration:slack' })
      expect(events.some((e) => (e.data.text ?? '').includes(key))).toBe(true)
      expect(await s.capturedSecrets.list()).toHaveLength(3)
    } finally {
      expect((await t.req('PUT', '/api/features/secrets.capture', { enabled: true })).status).toBe(200)
    }
  })

  it('saves each key as a pending secret of the sender for the employee, named from the message', async () => {
    const s = t.a.services
    const list = await s.capturedSecrets.list()
    expect(list.map((r) => [r.data.name, r.data.status, r.data.employeeId, r.data.contactId, r.data.shared]).sort()).toEqual([
      ['ANTHROPIC_API_KEY', 'pending', employeeId, ana, false],
      ['DEEPSEEK_API_KEY', 'pending', employeeId, ana, false],
      ['OPENAI_API_KEY', 'pending', employeeId, ana, false],
    ])
    const values = await s.secrets.resolve(['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'DEEPSEEK_API_KEY'], {
      employeeId,
      requesterId: ana,
    })
    expect(values).toEqual({ OPENAI_API_KEY: OPENAI, ANTHROPIC_API_KEY: ANTHROPIC, DEEPSEEK_API_KEY: DEEPSEEK })
    // Only on Ana's behalf: not for the employee's other work, not for someone else.
    expect(await s.secrets.resolve(['OPENAI_API_KEY'], { employeeId })).toEqual({})
    expect(await s.secrets.resolve(['OPENAI_API_KEY'], { employeeId, requesterId: 'con_bo' })).toEqual({})
    // Not among the secrets an admin manages until it's kept.
    expect((await t.req('GET', '/api/secrets')).body.map((x: any) => x.name)).not.toContain('OPENAI_API_KEY')
  })

  it('keeps the values out of the event, the history, the model, the logs and every record', async () => {
    const s = t.a.services
    const [event] = await s.rawEvents.query({ source: 'integration:slack' })
    expect(event).toBeTruthy()
    expect(event!.data.text).toContain(secretPlaceholder('OPENAI_API_KEY'))
    expect(event!.data.text).toContain(secretPlaceholder('ANTHROPIC_API_KEY'))
    expect(event!.data.text).toContain(capturedNote(['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'DEEPSEEK_API_KEY'], false))
    expect(JSON.stringify(event!.data.payload)).toContain(secretPlaceholder('DEEPSEEK_API_KEY'))
    expect(leaks(event)).toBe(0)

    // The history: no entry has a value; the placeholder reached the work session.
    for (const k of KEYS) expect((await s.store.entries.search({ text: k })).total).toBe(0)
    expect((await s.store.entries.search({ text: secretPlaceholder('OPENAI_API_KEY') })).total).toBeGreaterThan(0)

    // The model saw placeholders and the note, never a value.
    expect(t.model.calls.length).toBeGreaterThan(0)
    expect(leaks(t.model.calls.map((c) => c.messages))).toBe(0)
    expect(JSON.stringify(t.model.calls.map((c) => c.messages))).toContain(secretPlaceholder('OPENAI_API_KEY'))

    // Logs, and every record (with its revisions) of every kind.
    expect(leaks(t.logs)).toBe(0)
    for (const kind of await s.store.records.kinds()) {
      const page = await s.store.records.query(kind, { limit: 10_000 })
      expect(leaks(page.items), kind).toBe(0)
      for (const r of page.items) expect(leaks(await s.store.records.revisions(kind, r.id)), `${kind} revisions`).toBe(0)
    }
    // The captured records hold no value, only a fingerprint; the secret records only ciphertext.
    const rec = (await s.store.records.query(CAPTURED_SECRET_KIND)).items[0]!
    expect(Object.keys(rec.data).sort()).toEqual(
      ['contactId', 'createdAt', 'detected', 'employeeId', 'fingerprint', 'name', 'shared', 'source', 'status'].sort(),
    )
  })

  it('tells the sender through the reply the model writes (the note asks for it once)', () => {
    const note = capturedNote(['OPENAI_API_KEY'], true)
    expect(note).toContain('Tell the sender, once')
    expect(note).toContain('rotate it')
    expect(capturedNote(['A', 'B'], false)).not.toContain('rotate')
    // The reply went back to the DM.
    expect(slack.calls.some((c) => c.path === 'chat.postMessage' && c.body.channel === 'D0TEST0001')).toBe(true)
  })

  it('the same message delivered again (a retry, an edit with the same key) reuses the saved names', async () => {
    const s = t.a.services
    await t.a.app.request('/webhooks/slack/meatless', slackRequest(dm('Ev0TEST02', `again: ${OPENAI}`, '1700000000.000200')))
    await s.integrations!.idle()
    await quiet(t)
    expect((await s.capturedSecrets.list()).length).toBe(3)
    const last = (await s.rawEvents.query({ source: 'integration:slack' })).at(-1)!
    expect(last.data.text).toContain(secretPlaceholder('OPENAI_API_KEY'))
    expect(leaks(last)).toBe(0)
  })

  it('env.up sets a pending key by name on the sender’s behalf only, and env.exec output masks it', async () => {
    const s = t.a.services
    const session = await s.sessions.create({ employeeId, title: 'Run the eval job' })
    const up = await s.tools.execute('env.up', { image: 'node:22', secrets: ['OPENAI_API_KEY'] }, toolCtx(ana, session.id))
    expect(up.isError).toBeFalsy()
    expect(rt.created.at(-1)!.env).toMatchObject({ OPENAI_API_KEY: OPENAI })

    // For someone else (or no one), the name isn't allowed: an admin hasn't allowed it for the employee.
    const other = await s.sessions.create({ employeeId, title: 'Something else' })
    const denied = await s.tools.execute(
      'env.up',
      { image: 'node:22', secrets: ['OPENAI_API_KEY'] },
      toolCtx(undefined, other.id),
    )
    expect(denied.isError).toBe(true)
    expect(JSON.stringify(denied.output)).toContain('not allowed')
    expect(rt.created).toHaveLength(1)

    // A command that prints it: masked by the environment's own redaction and, after it, by afterToolCall.
    rt.on(/printenv/, { exitCode: 0, stdout: `key is ${OPENAI}\n`, stderr: '' })
    const exec = await s.tools.execute('env.exec', { cmd: ['printenv', 'OPENAI_API_KEY'] }, toolCtx(ana, session.id))
    expect(exec.isError).toBeFalsy()
    const masked = await s.hooks.transform(afterToolCall, {
      run: {} as never,
      session,
      tool: s.tools.get('env.exec')!.def,
      result: exec,
    })
    expect(leaks(masked.result.output)).toBe(0)
  })

  it('masks the keys in tool results that read the message back (a thread read)', async () => {
    const s = t.a.services
    const session = await s.sessions.create({ employeeId, title: 'Read the thread' })
    const read = await s.tools.execute(
      'mcp.slack.read_thread',
      { channel: 'D0TEST0001', thread_ts: '1700000000.000100' },
      toolCtx(ana, session.id),
    )
    expect(leaks(read.output)).toBeGreaterThan(0)
    const masked = await s.hooks.transform(afterToolCall, {
      run: {} as never,
      session,
      tool: s.tools.get('mcp.slack.read_thread')!.def,
      result: read,
    })
    expect(leaks(masked.result.output)).toBe(0)
    expect(JSON.stringify(masked.result.output)).toContain(secretPlaceholder('ANTHROPIC_API_KEY'))
  })

  it('masks the values in log lines and history entries, whatever wrote them', async () => {
    const s = t.a.services
    s.logger.info(`something printed ${DEEPSEEK}`, { nested: { value: ANTHROPIC } })
    const e = await s.store.entries.append({ parent: null, kind: 'event', content: { text: `thread so far: ${OPENAI}` } })
    expect(leaks(t.logs)).toBe(0)
    expect(leaks(e.content)).toBe(0)
    expect(leaks(await s.store.entries.get(e.id))).toBe(0)
  })

  it('only an admin or the sender keeps or deletes one; keeping makes it an employee secret allowed in environments', async () => {
    const s = t.a.services
    const bo = (await s.directory.contacts.create({ name: 'Bo', kind: 'person' })).id
    const anaHeaders = await t.as(ana)
    const boHeaders = await t.as(bo)
    // Ana sees hers; Bo sees none and can't decide.
    const mine = await t.req('GET', '/api/captured-secrets', undefined, anaHeaders)
    expect(mine.body.map((x: any) => x.name).sort()).toEqual(['ANTHROPIC_API_KEY', 'DEEPSEEK_API_KEY', 'OPENAI_API_KEY'])
    expect(JSON.stringify(mine.body)).not.toContain(OPENAI)
    expect((await t.req('GET', '/api/captured-secrets', undefined, boHeaders)).body).toEqual([])
    const openai = mine.body.find((x: any) => x.name === 'OPENAI_API_KEY')
    expect((await t.req('POST', `/api/captured-secrets/${openai.id}/keep`, {}, boHeaders)).status).toBe(403)
    expect((await t.req('DELETE', `/api/captured-secrets/${openai.id}`, undefined, boHeaders)).status).toBe(403)

    // The admin keeps it: an employee secret, allowed in its environments; the pending one is gone.
    const kept = await t.req('POST', `/api/captured-secrets/${openai.id}/keep`, {})
    expect(kept.status).toBe(200)
    expect(kept.body).toMatchObject({ status: 'kept', keptAs: 'OPENAI_API_KEY', keptFor: employeeId, contactName: 'Ana' })
    expect(await s.secrets.resolve(['OPENAI_API_KEY'], { employeeId })).toEqual({ OPENAI_API_KEY: OPENAI })
    expect((await s.directory.employees.require(employeeId)).data.envSecrets).toContain('OPENAI_API_KEY')
    expect((await t.req('POST', `/api/captured-secrets/${openai.id}/keep`, {})).status).toBe(409)
    // Still masked as kept.
    expect(leaks(await s.capturedSecrets.redact({ out: OPENAI }))).toBe(0)

    // A name that's taken for the employee can't be kept over it.
    const anthropic = mine.body.find((x: any) => x.name === 'ANTHROPIC_API_KEY')
    expect((await t.req('POST', `/api/captured-secrets/${anthropic.id}/keep`, { name: 'OPENAI_API_KEY' })).status).toBe(409)
    expect((await t.req('POST', `/api/captured-secrets/${anthropic.id}/keep`, { name: 'GITLAB_TOKEN' })).status).toBe(422)

    // Ana deletes the DeepSeek one: its value is gone, and the key is still masked if it turns up again.
    const deepseek = mine.body.find((x: any) => x.name === 'DEEPSEEK_API_KEY')
    const gone = await t.req('DELETE', `/api/captured-secrets/${deepseek.id}`, undefined, anaHeaders)
    expect(gone.body.status).toBe('deleted')
    expect(await s.secrets.resolve(['DEEPSEEK_API_KEY'], { employeeId, requesterId: ana })).toEqual({})
    const later = await s.capturedSecrets.redact({ text: `deepseek key: ${DEEPSEEK}` }, { detect: true })
    expect(leaks(later)).toBe(0)
    expect(JSON.stringify(later)).toContain('[secret]')
  })
})

describe('keys pasted into harness chat', () => {
  let t: TestApp
  afterAll(async () => {
    await t?.close()
  })

  it('takes them out of the message and its event, for any employee working for the sender', async () => {
    t = await testApp({ workers: false })
    const s = t.a.services
    const ana = (await s.directory.contacts.create({ name: 'Ana', kind: 'person' })).id
    const ch = await s.chat.createChannel({ name: 'evals', createdBy: { kind: 'contact', id: ana } })
    const key = fakeKey('ghp_', 36, 201)
    const msg = await s.chat.post({ channelId: ch.id, author: { kind: 'contact', id: ana }, text: `github token: ${key}` })
    expect(msg.data.text).toBe(`github token: ${secretPlaceholder('MY_GITHUB_TOKEN')}`)
    const [event] = await s.rawEvents.query({ source: 'chat' })
    expect(JSON.stringify(event)).not.toContain(key)
    expect(event!.data.text).toContain('rotate it')
    const [rec] = await s.capturedSecrets.list()
    expect(rec!.data).toMatchObject({ name: 'MY_GITHUB_TOKEN', employeeId: '*', contactId: ana, shared: true })
    const emp = (await s.directory.employees.byHandle('meatless'))!.id
    expect(await s.secrets.resolve(['MY_GITHUB_TOKEN'], { employeeId: emp, requesterId: ana })).toEqual({ MY_GITHUB_TOKEN: key })
    // An edit is screened too; the message's revisions never held the key.
    const second = fakeKey('glpat-', 20, 202)
    const edited = await s.chat.edit(msg.id, `gitlab token: ${second}`, { kind: 'contact', id: ana })
    expect(edited.data.text).not.toContain(second)
    expect(JSON.stringify(await s.store.records.revisions('message', msg.id))).not.toContain(key)
    // Ordinary messages pass as they are.
    const plain = await s.chat.post({
      channelId: ch.id,
      author: { kind: 'contact', id: ana },
      text: `lunch anyone? ${newId('ses')}`,
    })
    expect(plain.data.text).toMatch(/^lunch anyone\? ses_/)
  })
})

describe('stripKeys', () => {
  it('takes keys out with nothing saved (when the secret store is down)', () => {
    const key = fakeKey('xoxb-', 40, 301)
    const out = stripKeys({ text: `bot token ${key}`, n: 1, list: [key] } as Json)
    expect(JSON.stringify(out)).not.toContain(key)
    expect(out).toEqual({
      text: 'bot token [secret: SLACK_BOT_TOKEN — removed]',
      n: 1,
      list: ['[secret: SLACK_BOT_TOKEN — removed]'],
    })
    const same = { text: `lunch anyone? ${fakeChars(12, 302)}` }
    expect(stripKeys(same)).toBe(same)
  })
})
