import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.ts'
import { endpointKey, PUSH_SUBSCRIPTION_KIND, type PushSend, parseSubscription, VAPID_SECRET_SCOPE } from '../src/push/index.ts'
import type { Services } from '../src/services.ts'
import { testApp, type TestApp } from './helpers.ts'

/** What the fake push service got, and what it answers per endpoint (a status code to fail with). */
const sent: { endpoint: string; payload: any; urgency: string; publicKey: string }[] = []
const failWith = new Map<string, number>()
const send: PushSend = async (sub, payload, opts) => {
  const code = failWith.get(sub.endpoint)
  if (code) throw Object.assign(new Error(`push service said ${code}`), { statusCode: code })
  sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload), urgency: opts.urgency, publicKey: opts.vapid.publicKey })
}

let t: TestApp
let s: Services
let ana: string
let bob: string
let general: string

const P256DH = `B${'x'.repeat(86)}`
const AUTH = 'abcdefghijklmnopqrstuv'
const sub = (id: string, host = 'fcm.googleapis.com') => ({
  endpoint: `https://${host}/fcm/send/${id}`,
  keys: { p256dh: P256DH, auth: AUTH },
  device: 'Chrome on Android',
})

beforeAll(async () => {
  t = await testApp({ workers: false, overrides: { push: { send } } })
  s = t.a.services
  const person = async (name: string, handle: string) =>
    (await s.directory.contacts.create({ name, kind: 'person', handles: [{ system: 'mp', id: handle }] })).id
  ana = await person('Ana Example', 'ana')
  bob = await person('Bob Example', 'bob')
  general = (await s.chat.channelByName('general'))!.id
})
afterAll(async () => {
  await t.close()
})
beforeEach(() => {
  sent.length = 0
  failWith.clear()
})

const settle = async () => {
  for (let i = 0; i < 3; i++) {
    await s.bus.idle()
    await t.a.push.flush()
  }
}
const post = (who: string, channelId: string, text: string, threadId?: string) =>
  s.chat.post({ channelId, author: { kind: 'contact', id: who }, text, ...(threadId ? { threadId } : {}) })
const subscribe = async (who: string, body: unknown) => t.req('POST', '/api/me/push-subscriptions', body, await t.as(who))

describe('VAPID keys', () => {
  it('are generated on the first start and kept as tool-scoped secrets, the same on every call', async () => {
    const config = (await t.req('GET', '/api/me/push', undefined, await t.as(ana))).body
    expect(config.publicKey).toMatch(/^[A-Za-z0-9_-]{80,}$/)
    const stored = await s.secrets.resolve(['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY'], { tool: VAPID_SECRET_SCOPE.name })
    expect(stored.VAPID_PUBLIC_KEY).toBe(config.publicKey)
    expect(stored.VAPID_PRIVATE_KEY).toBeTruthy()
    // Nothing else resolves them: not an employee's tools, not an environment.
    expect(await s.secrets.resolve(['VAPID_PRIVATE_KEY'], { employeeId: 'emp_x', tool: 'env.up' })).toEqual({})
    expect((await t.a.push.keys()).publicKey).toBe(config.publicKey)
  })

  it('come from the environment when set (both or neither)', () => {
    expect(() => loadConfig({ VAPID_PUBLIC_KEY: 'abc' })).toThrow(/VAPID/)
    expect(() => loadConfig({ VAPID_SUBJECT: 'ops@example.com' })).toThrow(/VAPID_SUBJECT/)
    expect(
      loadConfig({ VAPID_PUBLIC_KEY: 'pub', VAPID_PRIVATE_KEY: 'priv', VAPID_SUBJECT: 'mailto:ops@example.com' }),
    ).toMatchObject({
      VAPID_PUBLIC_KEY: 'pub',
    })
  })
})

describe('subscriptions', () => {
  it('need a sign-in, and a real push service endpoint with both keys', async () => {
    expect((await t.req('POST', '/api/me/push-subscriptions', sub('a1'), { authorization: '' })).status).toBe(401)
    expect((await t.req('GET', '/api/me/push', undefined, { authorization: '' })).status).toBe(401)
    for (const bad of [
      { ...sub('x'), endpoint: 'http://fcm.googleapis.com/fcm/send/x' },
      sub('x', '127.0.0.1'),
      sub('x', 'fcm.googleapis.com.example.com'),
      { ...sub('x'), keys: { p256dh: P256DH } },
      { ...sub('x'), keys: { p256dh: 'short', auth: AUTH } },
      {},
    ])
      expect((await subscribe(ana, bad)).status, JSON.stringify(bad)).toBe(400)
    for (const host of [
      'fcm.googleapis.com',
      'updates.push.services.mozilla.com',
      'web.push.apple.com',
      'wns2-par02p.notify.windows.com',
    ])
      expect(() => parseSubscription(sub('ok', host))).not.toThrow()
  })

  it('are saved per person and device, and the same browser again replaces its record', async () => {
    expect((await subscribe(ana, sub('ana-phone'))).status).toBe(201)
    expect((await subscribe(ana, sub('ana-phone'))).status).toBe(201)
    expect((await subscribe(ana, sub('ana-laptop'))).status).toBe(201)
    expect((await t.req('GET', '/api/me/push', undefined, await t.as(ana))).body.devices).toBe(2)
    expect((await t.req('GET', '/api/me/push', undefined, await t.as(bob))).body.devices).toBe(0)
    // Hidden from the generic records API: it holds the browser's push keys.
    expect((await t.req('GET', `/api/records/${PUSH_SUBSCRIPTION_KIND}`)).status).toBeGreaterThanOrEqual(400)
  })

  it('are deleted by their own person only', async () => {
    await subscribe(ana, sub('ana-tablet'))
    const endpoint = sub('ana-tablet').endpoint
    expect((await t.req('DELETE', '/api/me/push-subscriptions', { endpoint }, await t.as(bob))).status).toBe(200)
    expect(await s.records.getByKey(PUSH_SUBSCRIPTION_KIND, endpointKey(endpoint))).not.toBeNull()
    expect((await t.req('DELETE', '/api/me/push-subscriptions', {}, await t.as(ana))).status).toBe(400)
    expect((await t.req('DELETE', '/api/me/push-subscriptions', { endpoint }, await t.as(ana))).status).toBe(200)
    expect(await s.records.getByKey(PUSH_SUBSCRIPTION_KIND, endpointKey(endpoint))).toBeNull()
  })

  it('move to whoever signs in on that browser and turns push on', async () => {
    await subscribe(ana, sub('shared-browser'))
    await subscribe(bob, sub('shared-browser'))
    const rec = await s.records.getByKey<{ contactId: string }>(
      PUSH_SUBSCRIPTION_KIND,
      endpointKey(sub('shared-browser').endpoint),
    )
    expect(rec?.data.contactId).toBe(bob)
    await t.req('DELETE', '/api/me/push-subscriptions', { endpoint: sub('shared-browser').endpoint }, await t.as(bob))
  })

  it('send a test to the chosen device, and are pruned when the push service says they are gone', async () => {
    const res = await t.req('POST', '/api/me/push-subscriptions/test', { endpoint: sub('ana-phone').endpoint }, await t.as(ana))
    expect(res.body).toEqual({ sent: 1 })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      endpoint: sub('ana-phone').endpoint,
      payload: { title: 'vegan', url: '/settings/notifications' },
    })

    await subscribe(ana, sub('ana-old'))
    failWith.set(sub('ana-old').endpoint, 410)
    failWith.set(sub('ana-laptop').endpoint, 500)
    expect((await t.req('POST', '/api/me/push-subscriptions/test', {}, await t.as(ana))).body).toEqual({ sent: 1 })
    expect(await s.records.getByKey(PUSH_SUBSCRIPTION_KIND, endpointKey(sub('ana-old').endpoint))).toBeNull()
    // A failure that isn't "gone" (a 500) keeps the subscription for next time.
    expect(await s.records.getByKey(PUSH_SUBSCRIPTION_KIND, endpointKey(sub('ana-laptop').endpoint))).not.toBeNull()
    failWith.set(sub('ana-laptop').endpoint, 404)
    await t.req('POST', '/api/me/push-subscriptions/test', {}, await t.as(ana))
    expect(await s.records.getByKey(PUSH_SUBSCRIPTION_KIND, endpointKey(sub('ana-laptop').endpoint))).toBeNull()
  })
})

describe('the sender', () => {
  it('pushes what the inbox notifies about, to the person it is for, once', async () => {
    const m = await post(bob, general, 'Hey @ana, can you look at this?')
    await settle()
    expect(sent.map((x) => x.endpoint)).toEqual([sub('ana-phone').endpoint])
    expect(sent[0]!.payload).toEqual({
      title: 'Bob Example · #general',
      body: 'Hey @ana, can you look at this?',
      url: `/chat/${general}/${m.id}`,
      tag: `mention:${m.id}`,
    })
    expect(sent[0]!.urgency).toBe('high')
    // Her own messages, and messages that aren't for her, push nothing.
    sent.length = 0
    await post(ana, general, 'I tag myself, @ana')
    await post(bob, general, 'lunch anyone?')
    await settle()
    expect(sent).toEqual([])
  })

  it('respects muted channels and hides DM text when asked', async () => {
    await t.req('PUT', '/api/me/notifications', { mutedChannels: [general] }, await t.as(ana))
    await post(bob, general, 'Muted @ana')
    await settle()
    expect(sent).toEqual([])
    await t.req('PUT', '/api/me/notifications', { mutedChannels: [], hideDmText: true }, await t.as(ana))

    const dm = await s.chat.openDm(
      [
        { kind: 'contact', id: ana },
        { kind: 'contact', id: bob },
      ],
      { kind: 'contact', id: bob },
    )
    await post(bob, dm.id, 'the secret plan')
    await settle()
    expect(sent).toHaveLength(1)
    expect(sent[0]!.payload).toMatchObject({ title: 'Bob Example · DM', body: 'New direct message' })
    expect(JSON.stringify(sent)).not.toContain('secret plan')
    await t.req('PUT', '/api/me/notifications', { hideDmText: false }, await t.as(ana))
  })

  it('sends nothing to someone who can no longer sign in', async () => {
    await s.directory.contacts.update(ana, { status: 'left' })
    await post(bob, general, 'Still there @ana?')
    await settle()
    expect(sent).toEqual([])
    await s.directory.contacts.update(ana, { status: 'active' })
  })
})
