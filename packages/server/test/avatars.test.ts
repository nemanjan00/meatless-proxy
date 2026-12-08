/**
 * People's profile pictures from Slack (docs/spec.md#identity-from-integrations): filled when an integration
 * user is matched or created, read again lazily when it's a week old, backfilled for everyone else, and an
 * admin's choice (hidden or set) stands. Slack's placeholder avatars never count as a picture.
 */
import type * as Api from '@mp/api'
import { createEventBus, ManualClock, memoryLogger } from '@mp/core'
import { createDirectory, type Directory } from '@mp/directory'
import type { ExternalUser, Integration } from '@mp/mcp'
import { createRecords, type Records } from '@mp/records'
import { memoryStore } from '@mp/store'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { defineAuthKinds } from '../src/auth/access.ts'
import {
  ADMIN_AVATAR_SOURCE,
  AVATAR_RETRY_MS,
  AVATAR_TTL_MS,
  allowedAvatarUrl,
  avatarStale,
  createAvatarSync,
} from '../src/integrations/avatars.ts'
import { createIdentityResolver, defineIdentityKinds } from '../src/integrations/identity.ts'
import { type IdentityLookup, slackIdentity } from '../src/integrations/identity-lookups.ts'
import type { IntegrationInstance } from '../src/integrations/instances.ts'
import type { IntegrationSpec } from '../src/integrations/specs.ts'
import { type TestApp, testApp } from './helpers.ts'

const PIC = 'https://avatars.slack-edge.com/2026-01-01/1_ana_192.png'
const PIC2 = 'https://avatars.slack-edge.com/2026-02-01/2_ana_192.png'
const DAY = 24 * 60 * 60_000

function fakeLookup() {
  const users = new Map<string, ExternalUser>()
  const calls: string[] = []
  let failNext = 0
  const lookup: IdentityLookup = {
    ...slackIdentity,
    async lookup(_integration, id) {
      calls.push(id)
      if (failNext > 0) {
        failNext--
        throw new Error('ratelimited')
      }
      return users.get(id) ?? null
    },
  }
  const user = (id: string, extra: Partial<ExternalUser> = {}): ExternalUser => ({ handle: { system: 'slack', id }, ...extra })
  return {
    lookup,
    users,
    calls,
    user,
    fail: (n = 1) => {
      failNext = n
    },
  }
}

const integration = { name: 'slack' } as Integration

function world() {
  const clock = new ManualClock(Date.UTC(2026, 8, 1))
  const bus = createEventBus()
  const store = memoryStore({ bus, clock })
  const records: Records = createRecords({ store, bus })
  const directory: Directory = createDirectory({ records })
  defineAuthKinds(records)
  defineIdentityKinds(records)
  const logger = memoryLogger([])
  const resolver = createIdentityResolver({ records, directory, clock, logger }, { timeoutMs: 1000 })
  const f = fakeLookup()
  const data = async (id: string) => (await directory.contacts.require(id)).data as Record<string, unknown>
  return { clock, records, directory, resolver, logger, f, data }
}

describe('avatarStale and allowedAvatarUrl', () => {
  it('a picture is read again after a week, never when an admin chose it or it is from another system', () => {
    const now = Date.UTC(2026, 8, 10)
    expect(avatarStale({}, 'slack', now)).toBe(true)
    expect(avatarStale({ avatarSource: 'slack', avatarFetchedAt: new Date(now - 6 * DAY).toISOString() }, 'slack', now)).toBe(
      false,
    )
    expect(avatarStale({ avatarSource: 'slack', avatarFetchedAt: new Date(now - 7 * DAY).toISOString() }, 'slack', now)).toBe(
      true,
    )
    expect(avatarStale({ avatarSource: ADMIN_AVATAR_SOURCE }, 'slack', now)).toBe(false)
    expect(avatarStale({ avatarSource: 'gitlab' }, 'slack', now)).toBe(false)
    expect(avatarStale({ avatarSource: 'slack', avatarFetchedAt: 'not a date' }, 'slack', now)).toBe(true)
  })

  it("only https links to Slack's image CDN are pictures the UI may show", () => {
    expect(allowedAvatarUrl(PIC)).toBe(true)
    expect(allowedAvatarUrl('https://ca.slack-edge.com/T0TEST-U0TEST0001-abc-192')).toBe(true)
    expect(allowedAvatarUrl('http://avatars.slack-edge.com/x.png')).toBe(false)
    expect(allowedAvatarUrl('https://secure.gravatar.com/avatar/0123.jpg')).toBe(false)
    expect(allowedAvatarUrl('https://slack-edge.com.example.com/x.png')).toBe(false)
    expect(allowedAvatarUrl('https://user:pw@avatars.slack-edge.com/x.png')).toBe(false)
    expect(allowedAvatarUrl('javascript:alert(1)')).toBe(false)
    expect(allowedAvatarUrl('')).toBe(false)
  })
})

describe('pictures through the identity resolver', () => {
  let w: ReturnType<typeof world>
  beforeEach(() => {
    w = world()
  })

  it('a new contact from Slack gets their picture, with its source and when it was read', async () => {
    w.f.users.set('U0TEST0001', w.f.user('U0TEST0001', { name: 'Ana Example', avatarUrl: PIC }))
    const r = await w.resolver.resolve(integration, w.f.lookup, { system: 'slack', id: 'U0TEST0001' })
    expect(await w.data(r!.contactId!)).toMatchObject({
      avatarUrl: PIC,
      avatarSource: 'slack',
      avatarFetchedAt: w.clock.iso(),
    })
  })

  it("a user with Slack's placeholder gets no picture, but the read is remembered for a week", async () => {
    w.f.users.set('U0TEST0002', w.f.user('U0TEST0002', { name: 'Bo Example' }))
    const r = await w.resolver.resolve(integration, w.f.lookup, { system: 'slack', id: 'U0TEST0002' })
    const d = await w.data(r!.contactId!)
    expect(d).not.toHaveProperty('avatarUrl')
    expect(d).toMatchObject({ avatarSource: 'slack', avatarFetchedAt: w.clock.iso() })
    // A link to another host (not one the UI may load) is no picture either.
    w.f.users.set('U0TEST0003', w.f.user('U0TEST0003', { name: 'Cy Example', avatarUrl: 'https://tracker.example.com/p.png' }))
    const r3 = await w.resolver.resolve(integration, w.f.lookup, { system: 'slack', id: 'U0TEST0003' })
    expect(await w.data(r3!.contactId!)).not.toHaveProperty('avatarUrl')
  })

  it('an email match fills the picture of the contact it matched, unless an admin chose one', async () => {
    const ana = await w.directory.contacts.create({ name: 'Ana Example', email: 'ana@example.com' })
    const bo = await w.directory.contacts.create({ name: 'Bo Example', email: 'bo@example.com', avatarSource: 'admin' })
    w.f.users.set('U0TEST0001', w.f.user('U0TEST0001', { email: 'ana@example.com', name: 'Ana', avatarUrl: PIC }))
    w.f.users.set('U0TEST0002', w.f.user('U0TEST0002', { email: 'bo@example.com', name: 'Bo', avatarUrl: PIC2 }))
    await w.resolver.resolve(integration, w.f.lookup, { system: 'slack', id: 'U0TEST0001' })
    await w.resolver.resolve(integration, w.f.lookup, { system: 'slack', id: 'U0TEST0002' })
    expect(await w.data(ana.id)).toMatchObject({ avatarUrl: PIC, avatarSource: 'slack' })
    const b = await w.data(bo.id)
    expect(b).not.toHaveProperty('avatarUrl')
    expect(b.avatarSource).toBe('admin')
    expect(b.handles).toEqual([{ system: 'slack', id: 'U0TEST0002' }])
  })

  it('a system without pictures (GitLab) leaves the picture alone', async () => {
    const gitlab = { ...w.f.lookup, system: 'gitlab', avatars: false, mentions: undefined, render: undefined }
    w.f.users.set('ana', { handle: { system: 'gitlab', id: 'ana' }, name: 'Ana Example' })
    const r = await w.resolver.resolve({ name: 'gitlab' } as Integration, gitlab, { system: 'gitlab', id: 'ana' })
    expect(await w.data(r!.contactId!)).not.toHaveProperty('avatarSource')
  })

  it('a known contact whose picture is a week old is read again in the background, at most once an hour', async () => {
    const ana = await w.directory.contacts.create({
      name: 'Ana Example',
      handles: [{ system: 'slack', id: 'U0TEST0001' }],
      avatarUrl: PIC,
      avatarSource: 'slack',
      avatarFetchedAt: w.clock.iso(),
    })
    w.f.users.set('U0TEST0001', w.f.user('U0TEST0001', { name: 'Ana Example', avatarUrl: PIC2 }))
    const resolve = async () => {
      const r = await w.resolver.resolve(integration, w.f.lookup, { system: 'slack', id: 'U0TEST0001' })
      await w.resolver.idle()
      return r
    }
    // Fresh: the event doesn't ask Slack.
    expect((await resolve())?.contactId).toBe(ana.id)
    expect(w.f.calls).toEqual([])
    // A week later: asked once, the new picture is stored.
    w.clock.advance(AVATAR_TTL_MS)
    await resolve()
    expect(w.f.calls).toEqual(['U0TEST0001'])
    expect(await w.data(ana.id)).toMatchObject({ avatarUrl: PIC2, avatarFetchedAt: w.clock.iso() })
    await resolve()
    expect(w.f.calls).toHaveLength(1)

    // A failed read isn't tried on every event: after an hour.
    w.clock.advance(AVATAR_TTL_MS)
    w.f.fail(1)
    await resolve()
    await resolve()
    expect(w.f.calls).toHaveLength(2)
    expect((await w.data(ana.id)).avatarUrl).toBe(PIC2)
    w.clock.advance(AVATAR_RETRY_MS)
    // They went back to Slack's placeholder: the picture goes.
    w.f.users.set('U0TEST0001', w.f.user('U0TEST0001', { name: 'Ana Example' }))
    await resolve()
    expect(w.f.calls).toHaveLength(3)
    expect(await w.data(ana.id)).not.toHaveProperty('avatarUrl')
  })

  it("an admin's picture is never read again", async () => {
    const ana = await w.directory.contacts.create({
      name: 'Ana Example',
      handles: [{ system: 'slack', id: 'U0TEST0001' }],
      avatarSource: 'admin',
    })
    w.f.users.set('U0TEST0001', w.f.user('U0TEST0001', { avatarUrl: PIC }))
    await w.resolver.resolve(integration, w.f.lookup, { system: 'slack', id: 'U0TEST0001' })
    await w.resolver.idle()
    expect(w.f.calls).toEqual([])
    expect(await w.data(ana.id)).not.toHaveProperty('avatarUrl')
  })
})

describe('backfill', () => {
  let w: ReturnType<typeof world>
  const spec = { name: 'slack' } as IntegrationSpec
  let tokens: boolean
  const sync = () =>
    createAvatarSync({
      directory: w.directory,
      clock: w.clock,
      logger: w.logger,
      specs: { slack: spec },
      lookupOf: () => w.f.lookup,
      instanceFor: async () => ({ hasToken: tokens, integration }) as IntegrationInstance,
    })
  const slackHandle = (id: string) => [{ system: 'slack', id }]
  beforeEach(() => {
    w = world()
    tokens = true
  })

  it('reads the pictures that are missing or a week old, and leaves the rest alone', async () => {
    const stale = await w.directory.contacts.create({ name: 'Ana', handles: slackHandle('U0TEST0001') })
    const fresh = await w.directory.contacts.create({
      name: 'Bo',
      handles: slackHandle('U0TEST0002'),
      avatarSource: 'slack',
      avatarFetchedAt: w.clock.iso(),
    })
    const admin = await w.directory.contacts.create({ name: 'Cy', handles: slackHandle('U0TEST0003'), avatarSource: 'admin' })
    await w.directory.contacts.create({ name: 'Di', handles: [{ system: 'gitlab', id: 'di' }] })
    await w.directory.contacts.create({ name: 'Ed', handles: slackHandle('U0TEST0005'), status: 'left' })
    const gone = await w.directory.contacts.create({ name: 'Flo', handles: slackHandle('U0TEST0006') })
    await w.directory.contacts.create({ name: 'Bot', kind: 'ai', handles: slackHandle('U0TEST0007') })
    for (const id of ['U0TEST0001', 'U0TEST0002', 'U0TEST0003']) w.f.users.set(id, w.f.user(id, { name: id, avatarUrl: PIC }))

    const r = await sync().backfill({ pauseMs: 0 })
    expect(r).toEqual({ checked: 2, updated: 1 })
    expect(w.f.calls.sort()).toEqual(['U0TEST0001', 'U0TEST0006'])
    expect(await w.data(stale.id)).toMatchObject({ avatarUrl: PIC, avatarSource: 'slack' })
    expect(await w.data(fresh.id)).not.toHaveProperty('avatarUrl')
    expect(await w.data(admin.id)).not.toHaveProperty('avatarUrl')
    // Unknown to Slack: nothing to show, asked again next week rather than every round.
    expect(await w.data(gone.id)).toMatchObject({ avatarSource: 'slack', avatarFetchedAt: w.clock.iso() })

    // The next round has nothing to do; a week later the stale ones are read again.
    expect(await sync().backfill({ pauseMs: 0 })).toEqual({ checked: 0, updated: 0 })
    w.clock.advance(AVATAR_TTL_MS)
    w.f.users.set('U0TEST0001', w.f.user('U0TEST0001', { avatarUrl: PIC2 }))
    expect(await sync().backfill({ pauseMs: 0 })).toEqual({ checked: 3, updated: 2 })
    expect((await w.data(stale.id)).avatarUrl).toBe(PIC2)
    expect((await w.data(fresh.id)).avatarUrl).toBe(PIC)
  })

  it('pauses between lookups so the API is never hammered', async () => {
    for (const id of ['U0TEST0001', 'U0TEST0002', 'U0TEST0003'])
      await w.directory.contacts.create({ name: id, handles: slackHandle(id) })
    const started = Date.now()
    await sync().backfill({ pauseMs: 30 })
    expect(w.f.calls).toHaveLength(3)
    expect(Date.now() - started).toBeGreaterThanOrEqual(55)
  })

  it('stops after a few failures in a row, and when aborted; without a token it asks nobody', async () => {
    for (let i = 0; i < 8; i++) await w.directory.contacts.create({ name: `P${i}`, handles: slackHandle(`U0TEST000${i}`) })
    w.f.fail(100)
    expect(await sync().backfill({ pauseMs: 0 })).toEqual({ checked: 5, updated: 0 })
    // The failures left the pictures stale: the next round tries again.
    w.f.fail(0)
    const ctrl = new AbortController()
    ctrl.abort()
    expect(await sync().backfill({ pauseMs: 0, signal: ctrl.signal })).toEqual({ checked: 0, updated: 0 })
    tokens = false
    w.f.calls.length = 0
    expect(await sync().backfill({ pauseMs: 0 })).toEqual({ checked: 0, updated: 0 })
    expect(w.f.calls).toEqual([])
  })

  it('refresh reads one contact now, whatever its age', async () => {
    const ana = await w.directory.contacts.create({
      name: 'Ana',
      handles: slackHandle('U0TEST0001'),
      avatarSource: 'slack',
      avatarFetchedAt: w.clock.iso(),
    })
    w.f.users.set('U0TEST0001', w.f.user('U0TEST0001', { avatarUrl: PIC }))
    // Fresh, so the backfill skips it; an explicit refresh doesn't.
    expect(await sync().backfill({ pauseMs: 0 })).toEqual({ checked: 0, updated: 0 })
    expect(await sync().refresh(ana.id)).toBe(true)
    expect((await w.data(ana.id)).avatarUrl).toBe(PIC)
    // Read again, unchanged.
    expect(await sync().refresh(ana.id)).toBe(false)
    expect(w.f.calls).toEqual(['U0TEST0001', 'U0TEST0001'])
    // An admin's choice stands even then.
    await w.directory.contacts.update(ana.id, { avatarSource: 'admin', avatarUrl: undefined })
    expect(await sync().refresh(ana.id)).toBe(false)
    expect(await w.data(ana.id)).not.toHaveProperty('avatarUrl')
    expect(await sync().refresh('con_missing0000')).toBe(false)
  })
})

// ─── The API: GET /api/people/avatars and an admin's choice ─────────────────

const SLACK_API = 'https://slack.test/api'

describe('people API: pictures', () => {
  let t: TestApp
  let slackUsers: Record<string, Record<string, unknown>>
  let ana: string
  let bo: string
  let mia: string

  beforeAll(async () => {
    slackUsers = {}
    const fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      const name = url.pathname.replace(/^\/api\//, '')
      const raw = typeof init.body === 'string' ? init.body : ''
      const body = raw.startsWith('{') ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw))
      const json = (v: unknown) =>
        new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } })
      if (name === 'users.info') {
        const u = slackUsers[body.user]
        return json(u ? { ok: true, user: u } : { ok: false, error: 'user_not_found' })
      }
      return json({ ok: true })
    }) as typeof globalThis.fetch
    t = await testApp({ workers: false, overrides: { integrations: { fetch, baseUrls: { slack: SLACK_API } } } })
    const s = t.a.services
    await s.secrets.set('SLACK_BOT_TOKEN', 'xoxb-test', { type: 'global' })
    ana = (
      await s.directory.contacts.create({
        name: 'Ana Example',
        handles: [{ system: 'slack', id: 'U0TEST0001' }],
        avatarUrl: PIC,
        avatarSource: 'slack',
        avatarFetchedAt: s.clock.iso(),
      } as never)
    ).id
    bo = (await s.directory.contacts.create({ name: 'Bo Example' })).id
    mia = (await s.directory.contacts.create({ name: 'Mia Example', access: 'member' })).id
    slackUsers.U0TEST0001 = { id: 'U0TEST0001', real_name: 'Ana Example', profile: { is_custom_image: true, image_192: PIC2 } }
  }, 30_000)
  afterAll(async () => {
    await t?.close()
  })

  it('lists the pictures by contact id, only those who have one, to anyone signed in', async () => {
    const viewer = await t.as(bo, { access: 'viewer' })
    const r = await t.req<Api.PersonAvatars>('GET', '/api/people/avatars', undefined, viewer)
    expect(r.status).toBe(200)
    expect(r.body[ana]).toBe(PIC)
    expect(r.body).not.toHaveProperty(bo)
    expect((await t.req<Api.PersonDetail>('GET', `/api/people/${ana}`)).body.contact.data.avatarUrl).toBe(PIC)
  })

  it('an admin hides, sets and restores a picture; members may not; bad links are refused', async () => {
    const member = await t.as(mia, { access: 'member' })
    expect((await t.req('PATCH', `/api/people/${ana}`, { avatarUrl: null }, member)).status).toBe(403)
    expect((await t.req('PATCH', `/api/people/${ana}`, { avatarUrl: 'https://tracker.example.com/p.png' })).status).toBe(400)
    expect((await t.req('PATCH', `/api/people/${ana}`, { avatarSync: false })).status).toBe(400)
    expect((await t.req('PATCH', `/api/people/${ana}`, { avatarSync: true, avatarUrl: null })).status).toBe(400)

    const hidden = await t.req<Api.PersonDetail>('PATCH', `/api/people/${ana}`, { avatarUrl: null })
    expect(hidden.status).toBe(200)
    expect(hidden.body.contact.data).not.toHaveProperty('avatarUrl')
    expect(hidden.body.contact.data.avatarSource).toBe('admin')
    // Hidden stays hidden: the integration doesn't bring it back.
    expect(await t.a.services.integrations!.avatars.backfill({ pauseMs: 0 })).toEqual({ checked: 0, updated: 0 })
    expect((await t.req<Api.PersonAvatars>('GET', '/api/people/avatars')).body).not.toHaveProperty(ana)

    const set = await t.req<Api.PersonDetail>('PATCH', `/api/people/${ana}`, { avatarUrl: ` ${PIC} ` })
    expect(set.body.contact.data).toMatchObject({ avatarUrl: PIC, avatarSource: 'admin' })

    // Back to Slack's: read again right away.
    const synced = await t.req<Api.PersonDetail>('PATCH', `/api/people/${ana}`, { avatarSync: true })
    expect(synced.status).toBe(200)
    expect(synced.body.contact.data).toMatchObject({ avatarUrl: PIC2, avatarSource: 'slack' })
  })
})
