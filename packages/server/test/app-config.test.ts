/**
 * Apps' config vars through the API and the employee's tool (src/apps/config.ts): secret values live only in the
 * secret store, scoped to the app; the owner sets them at once, an employee's wait for the owner, and a key someone
 * pasted into a message is used by name (the owner's own key needs no approval).
 */
import { fakeRuntime } from '@mp/containers'
import { newId } from '@mp/core'
import { fakeKey } from '@mp/secrets/fake'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { appConfigSecrets, wireAppConfig } from '../src/apps/config.ts'
import { type TestApp, testApp, until } from './helpers.ts'

describe('app config vars', () => {
  let t: TestApp & { port: number | null }
  let employeeId: string
  let sessionId: string
  let ana: { id: string; headers: Record<string, string> }
  let bo: { id: string; headers: Record<string, string> }
  let appId: string
  const OWNER_KEY = fakeKey('sk-proj-', 48, 311)
  const OTHER_KEY = fakeKey('sk-proj-', 48, 312)

  const person = async (name: string) => {
    const c = await t.a.services.directory.contacts.create({
      name,
      kind: 'person',
      access: 'member',
      email: `${name.toLowerCase()}@example.com`,
      handles: [{ system: 'mp', id: name.toLowerCase() }],
    })
    return { id: c.id, headers: await t.as(c.id, { access: 'member' }) }
  }
  const tool = async (name: string, args: unknown, requesterId: string) => {
    const s = t.a.services
    const callId = newId('call')
    return (await s.tools.execute(name, args, {
      employeeId,
      sessionId,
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
  /** A key someone pasted into a message to the employee: a pending secret of theirs, by name. */
  const paste = async (from: string, key: string) => {
    const r = await t.a.services.capturedSecrets.screen(`here is the key ${key}`, {
      employeeId,
      contactId: from,
      source: 'chat',
      shared: false,
    })
    return r.names[0]!
  }
  const values = (pending = false) =>
    appConfigSecrets(t.a.services.secrets).values(appId, ['OPENAI_API_KEY', 'STRIPE_KEY', 'MAPS_KEY'], { pending })

  beforeAll(async () => {
    t = await testApp({ overrides: { containers: fakeRuntime() } })
    const s = t.a.services
    employeeId = (await s.directory.employees.byHandle('meatless'))!.id
    sessionId = (await s.sessions.create({ employeeId, title: 'Poll' })).id
    ana = await person('Ana')
    bo = await person('Bo')
    appId = (await s.apps.create({ name: 'lunch-poll', employeeId, ownerContactId: ana.id })).id
  })
  afterAll(async () => {
    await t?.close()
  })

  it('the owner sets a secret var: stored for the app only, never shown back', async () => {
    const r = await t.req(
      'PUT',
      `/api/apps/${appId}/config`,
      { secret: { OPENAI_API_KEY: OWNER_KEY }, set: { MODE: 'live' } },
      ana.headers,
    )
    expect(r.status).toBe(200)
    expect(JSON.stringify(r.body)).not.toContain(OWNER_KEY)
    expect(r.body.env).toEqual({ MODE: 'live' })
    expect(r.body.configSecrets).toEqual([
      expect.objectContaining({ name: 'OPENAI_API_KEY', status: 'set', setBy: { kind: 'contact', id: ana.id, name: 'Ana' } }),
    ])
    expect(await values()).toEqual({ OPENAI_API_KEY: OWNER_KEY })
    // Not a company secret: not in the secrets list, and nothing else resolves it.
    const list = await t.req('GET', '/api/secrets')
    expect(JSON.stringify(list.body)).not.toContain('OPENAI_API_KEY')
    expect(await t.a.services.secrets.resolve(['OPENAI_API_KEY'], { employeeId })).toEqual({})
    const view = await t.req('GET', `/api/apps/${appId}`, undefined, ana.headers)
    expect(JSON.stringify(view.body)).not.toContain(OWNER_KEY)
    // Bo may not change it.
    const denied = await t.req('PUT', `/api/apps/${appId}/config`, { secret: { X_KEY: 'x' } }, bo.headers)
    expect([403, 404]).toContain(denied.status)
  })

  it("an employee's secret var waits for the owner, who is told, and allows it in one click", async () => {
    const s = t.a.services
    const posted: { key: string; text: string; tags?: string[] }[] = []
    const off = wireAppConfig(s, {
      post: async (key, data) => {
        posted.push({ key, ...data })
        return 'msg'
      },
    })
    try {
      const r = await tool('apps.config', { name: 'lunch-poll', secret: { STRIPE_KEY: 'rk-test-0001' } }, bo.id)
      expect(r.isError).toBeFalsy()
      expect(r.output).toMatchObject({ pending: ['STRIPE_KEY'], note: expect.stringContaining('Ana') })
      expect(await values()).toEqual({ OPENAI_API_KEY: OWNER_KEY })
      expect(await values(true)).toEqual({ STRIPE_KEY: 'rk-test-0001' })
      await until(() => posted.length > 0, 'the owner told')
      expect(posted[0]).toMatchObject({ tags: ['@ana'], text: expect.stringContaining('STRIPE_KEY') })
    } finally {
      off()
    }
    const no = await t.req('POST', `/api/apps/${appId}/config/allow`, { name: 'STRIPE_KEY' }, bo.headers)
    expect([403, 404]).toContain(no.status)
    const yes = await t.req('POST', `/api/apps/${appId}/config/allow`, { name: 'STRIPE_KEY' }, ana.headers)
    expect(yes.status).toBe(200)
    expect(yes.body.configSecrets.find((v: { name: string }) => v.name === 'STRIPE_KEY')).toMatchObject({
      status: 'set',
      allowedBy: { kind: 'contact', id: ana.id },
    })
    expect((await values()).STRIPE_KEY).toBe('rk-test-0001')
    expect(await values(true)).toEqual({})
  })

  it('a key pasted into a message is used by name: the owner’s own at once, anyone else’s after the owner allows it', async () => {
    const mine = await paste(ana.id, OWNER_KEY)
    const own = await tool('apps.config', { name: 'lunch-poll', secretFrom: { OPENAI_API_KEY: mine } }, ana.id)
    expect(own.isError).toBeFalsy()
    expect(own.output.pending).toBeUndefined()
    const app = (await t.a.services.apps.get(appId))!
    expect(app.data.configSecrets?.OPENAI_API_KEY).toMatchObject({
      status: 'set',
      from: mine,
      allowedBy: { kind: 'contact', id: ana.id },
    })
    // Bo's key, for Bo's request: it waits for Ana.
    const bos = await paste(bo.id, OTHER_KEY)
    const other = await tool('apps.config', { name: 'lunch-poll', secretFrom: { MAPS_KEY: bos } }, bo.id)
    expect(other.output).toMatchObject({ pending: ['MAPS_KEY'] })
    expect(await values(true)).toEqual({ MAPS_KEY: OTHER_KEY })
    // A name is the key of the person the work is for: working for Ana, the same name is hers, never Bo's.
    expect(bos).toBe(mine)
    const hers = await tool('apps.config', { name: 'lunch-poll', secretFrom: { SECOND_KEY: bos } }, ana.id)
    expect(hers.isError).toBeFalsy()
    expect(await appConfigSecrets(t.a.services.secrets).values(appId, ['SECOND_KEY'])).toEqual({ SECOND_KEY: OWNER_KEY })
    // A name nobody sent: refused, nothing set.
    const none = await tool('apps.config', { name: 'lunch-poll', secretFrom: { THIRD_KEY: 'NO_SUCH_KEY' } }, ana.id)
    expect(none.isError).toBe(true)
    expect((await t.a.services.apps.get(appId))!.data.configSecrets?.THIRD_KEY).toBeUndefined()
    // A captured key passed as a value is refused: it goes by name.
    const raw = await tool('apps.config', { name: 'lunch-poll', secret: { MAPS_KEY: OTHER_KEY } }, bo.id)
    expect(raw.isError).toBe(true)
    expect(JSON.stringify(raw.output)).toMatch(/use it by name/)
  })

  it('unset removes a secret var and its value', async () => {
    const r = await t.req('PUT', `/api/apps/${appId}/config`, { unset: ['STRIPE_KEY', 'MODE'] }, ana.headers)
    expect(r.status).toBe(200)
    expect(r.body.configSecrets.map((v: { name: string }) => v.name)).not.toContain('STRIPE_KEY')
    expect(r.body.env).toEqual({})
    expect((await values()).STRIPE_KEY).toBeUndefined()
  })
})
