/**
 * Slack as a home (docs/spec.md, "Slack as a home"), through the composition root: the Home tab shows each person
 * only their own requests and what's shared with them; unfurls show a harness link only when everyone reading the
 * conversation may open it; the welcome goes out once per person; the slash command; the `slack_channel` audience;
 * and personal links refused outside 1:1 conversations. Slack is a `fetch` stub (nothing real is called).
 */
import { createHooks } from '@mp/core'
import { signSlackRequest } from '@mp/integration-slack'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { beforeToolCall } from '@mp/runner'
import { inAudience } from '../src/previews/share-routes.ts'
import { PREVIEW_SHARE_KIND, type PreviewShareRecord } from '../src/previews/shares.ts'
import { registerPersonalLinkPolicy } from '../src/integrations/personal-links.ts'
import { SLACK_WELCOME_KIND } from '../src/integrations/slack-home.ts'
import { type TestApp, testApp, until } from './helpers.ts'

const SLACK_API = 'https://slack.test/api'
const PUBLIC_URL = 'https://vegan.example.com'
const SIGNING = 'abcdef0123456789abcdef0123456789'

interface Conversation {
  is_im?: boolean
  is_mpim?: boolean
  is_private?: boolean
  is_ext_shared?: boolean
  user?: string
  members?: string[]
}

function fakeSlack() {
  const calls: { method: string; body: any }[] = []
  const conversations: Record<string, Conversation> = {
    C0PUBLIC01: { members: ['U0ANA00001', 'U0BO000001', 'UBOT'] },
    C0EXTERN01: { is_ext_shared: true, members: ['U0ANA00001', 'U0OUTSIDE1', 'UBOT'] },
    D0ANA00001: { is_im: true, user: 'U0ANA00001' },
    D0BO000001: { is_im: true, user: 'U0BO000001' },
  }
  const bots = new Set(['UBOT', 'U0OTHERBOT'])
  /** Methods that fail their next n calls. */
  const failures: Record<string, number> = {}
  let ts = 1_712_000_100
  const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } })
  const fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    const raw = typeof init.body === 'string' ? init.body : ''
    const type = new Headers(init.headers).get('content-type') ?? ''
    const body = type.includes('json') && raw ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw))
    if (url.pathname.startsWith('/hooks/')) {
      calls.push({ method: 'response_url', body })
      return new Response('ok')
    }
    const method = url.pathname.replace(/^\/api\//, '')
    calls.push({ method, body })
    if (failures[method]) {
      failures[method]--
      return json({ ok: false, error: 'fatal_error' })
    }
    switch (method) {
      case 'auth.test':
        return json({ ok: true, user_id: 'UBOT', bot_id: 'BBOT', team_id: 'T0TEST0001' })
      case 'conversations.info': {
        const c = conversations[body.channel]
        return c
          ? json({ ok: true, channel: { id: body.channel, name: 'general', ...c } })
          : json({ ok: false, error: 'channel_not_found' })
      }
      case 'conversations.members': {
        const c = conversations[body.channel]
        return c?.members ? json({ ok: true, members: c.members }) : json({ ok: false, error: 'not_in_channel' })
      }
      case 'users.info':
        return json({ ok: true, user: { id: body.user, real_name: body.user, is_bot: bots.has(body.user), profile: {} } })
      case 'conversations.open':
        return json({ ok: true, channel: { id: `D${String(body.users).slice(1)}` } })
      case 'chat.postMessage':
        return json({ ok: true, channel: body.channel, ts: `${ts++}.000100` })
      case 'views.publish':
      case 'chat.unfurl':
      case 'reactions.add':
        return json({ ok: true })
      default:
        return json({ ok: false, error: 'unknown_method' })
    }
  }) as typeof globalThis.fetch
  return { fetch, calls, conversations, failures, callsTo: (m: string) => calls.filter((c) => c.method === m) }
}

let t: TestApp
let slack: ReturnType<typeof fakeSlack>
let emp: string
let ana: string
let bo: string

beforeEach(async () => {
  slack = fakeSlack()
  t = await testApp({
    workers: false,
    env: { PUBLIC_URL },
    overrides: { integrations: { fetch: slack.fetch, baseUrls: { slack: SLACK_API } } },
  })
  const s = t.a.services
  emp = (await s.directory.employees.create({ name: 'Foxy', toolAllow: ['**'] })).id
  await s.directory.employees.update(emp, { askExamples: ['draft the release notes'] } as never)
  ana = (await s.directory.contacts.create({ name: 'Ana', kind: 'person', handles: [{ system: 'slack', id: 'U0ANA00001' }] })).id
  bo = (await s.directory.contacts.create({ name: 'Bo', kind: 'person', handles: [{ system: 'slack', id: 'U0BO000001' }] })).id
  await s.secrets.set('SLACK_BOT_TOKEN', 'xoxb-foxy', { type: 'employee', id: emp })
  await s.secrets.set('SLACK_SIGNING_SECRET', SIGNING, { type: 'employee', id: emp })
})

afterEach(async () => {
  await t.close()
})

const post = async (body: string, type: string, path = `/webhooks/slack/${emp}`, secret = SIGNING) => {
  const ts = String(Math.floor(Date.now() / 1000))
  const res = await t.a.app.request(path, {
    method: 'POST',
    headers: { 'content-type': type, 'x-slack-request-timestamp': ts, 'x-slack-signature': signSlackRequest(secret, ts, body) },
    body,
  })
  await t.a.services.integrations!.idle()
  return res
}
const event = (e: Record<string, unknown>) =>
  post(
    JSON.stringify({ type: 'event_callback', team_id: 'T0TEST0001', event_id: `Ev${Math.random()}`, event: e }),
    'application/json',
  )
const homeOf = (user: string) => JSON.stringify(slack.callsTo('views.publish').find((c) => c.body.user_id === user)?.body.view)

/** A request Ana made: a session with a run she asked for, started by her Slack message. */
async function anaRequest(title: string) {
  const s = t.a.services
  const { event: e } = await s.events.ingest({
    source: 'integration:slack',
    type: 'message.direct',
    dedupeKey: `test:${title}`,
    subject: { system: 'slack', id: 'D0ANA00001/1712000001.000100' },
    payload: { channel: 'D0ANA00001', channel_type: 'im', user: 'U0ANA00001', text: title },
    employeeId: emp,
    actorContactId: ana,
  })
  const session = await s.sessions.create({ employeeId: emp, title })
  await s.sessions.createRun({
    sessionId: session.id,
    cause: { type: 'event', eventId: e.id, source: 'slack' },
    requesterId: ana,
    input: [{ kind: 'user', content: { text: title } }],
  })
  return session
}

const publish = (title: string, requesterId?: string) =>
  t.a.services.artifacts.publish({ employeeId: emp, title, html: '<p>x</p>', ...(requesterId ? { requesterId } : {}) })

describe('the Home tab', () => {
  it("shows the person who opened it their own requests and what's shared with them, and nobody else's", async () => {
    await anaRequest('Release notes for 2.4')
    const { artifact } = await publish('Q3 report', ana)
    expect((await event({ type: 'app_home_opened', user: 'U0ANA00001', channel: 'D0ANA00001', tab: 'home' })).status).toBe(200)
    await until(() => slack.callsTo('views.publish').length === 1, 'the Home tab published')
    const home = homeOf('U0ANA00001')
    expect(home).toContain('Release notes for 2.4')
    expect(home).toContain('Working on it')
    expect(home).toContain('Q3 report')
    expect(home).toContain(`${PUBLIC_URL}/a/${artifact.id}`)
    expect(home).toContain('https://app.slack.com/client/T0TEST0001/D0ANA00001')
    expect(home).toContain('draft the release notes')

    await event({ type: 'app_home_opened', user: 'U0BO000001', channel: 'D0BO000001', tab: 'home' })
    await until(() => slack.callsTo('views.publish').length === 2, "Bo's Home tab published")
    const boHome = homeOf('U0BO000001')
    expect(boHome).not.toContain('Release notes')
    expect(boHome).not.toContain('Q3 report')
    expect(boHome).toContain('Nothing yet')
  })

  it('someone the harness does not know gets the how-to and nothing else', async () => {
    await anaRequest('Release notes for 2.4')
    await event({ type: 'app_home_opened', user: 'U0STRANGER', channel: 'D0STRANGER', tab: 'home' })
    await until(() => slack.callsTo('views.publish').length === 1, 'published')
    const home = homeOf('U0STRANGER')
    expect(home).toContain('How to ask')
    expect(home).not.toContain('Release notes')
    // Opening the Home tab creates no contact.
    expect(await t.a.services.directory.contacts.byHandle('slack', 'U0STRANGER')).toBeNull()
  })
})

describe('unfurls', () => {
  const shared = (channel: string, url: string, user = 'U0ANA00001') =>
    event({ type: 'link_shared', channel, user, message_ts: '1712000003.000100', links: [{ domain: 'vegan.example.com', url }] })

  it('never shows a private artifact in a channel others read; does in the DM of the person it is for', async () => {
    const { artifact } = await publish('Salary review', ana)
    const url = `${PUBLIC_URL}/a/${artifact.id}`
    await shared('C0PUBLIC01', url)
    expect(slack.callsTo('chat.unfurl')).toHaveLength(0)
    await shared('D0ANA00001', url)
    await until(() => slack.callsTo('chat.unfurl').length === 1, 'unfurled')
    expect(JSON.stringify(slack.callsTo('chat.unfurl')[0]!.body)).toContain('Salary review')
    // Bo can't see it: his own DM doesn't get it either.
    await shared('D0BO000001', url, 'U0BO000001')
    expect(slack.callsTo('chat.unfurl')).toHaveLength(1)
  })

  it('shows what is shared with everyone reading: the company (not outside), or this very channel', async () => {
    const { artifact } = await publish('Roadmap', ana)
    const url = `${PUBLIC_URL}/a/${artifact.id}`
    await t.a.services.artifacts.share(artifact.id, { add: { company: true } }, { kind: 'employee', id: emp })
    await shared('C0PUBLIC01', url)
    await until(() => slack.callsTo('chat.unfurl').length === 1, 'unfurled')
    expect(JSON.stringify(slack.callsTo('chat.unfurl')[0]!.body)).toContain('Everyone at the company')
    // A Slack Connect channel has people from outside: a company share isn't for them.
    await shared('C0EXTERN01', url)
    expect(slack.callsTo('chat.unfurl')).toHaveLength(1)

    const { artifact: channelOnly } = await publish('Sprint board', ana)
    await t.a.services.artifacts.share(channelOnly.id, { add: { slackChannels: ['C0PUBLIC01'] } }, { kind: 'employee', id: emp })
    await shared('C0PUBLIC01', `${PUBLIC_URL}/a/${channelOnly.id}`)
    await until(() => slack.callsTo('chat.unfurl').length === 2, 'unfurled')
    expect(JSON.stringify(slack.callsTo('chat.unfurl')[1]!.body)).toContain('Members of this channel')
  })

  it('shows a link shared with each member by name; leaves other hosts and unknown ids alone', async () => {
    const { artifact } = await publish('Plan', ana)
    await t.a.services.artifacts.share(artifact.id, { add: { contacts: [bo] } }, { kind: 'employee', id: emp })
    await shared('C0PUBLIC01', `${PUBLIC_URL}/a/${artifact.id}`)
    await until(() => slack.callsTo('chat.unfurl').length === 1, 'unfurled')
    await shared('C0PUBLIC01', `https://elsewhere.example.com/a/${artifact.id}`)
    await shared('C0PUBLIC01', `${PUBLIC_URL}/a/art_nope`)
    expect(slack.callsTo('chat.unfurl')).toHaveLength(1)
  })
})

describe('the welcome', () => {
  const dm = (user: string, text: string) =>
    event({ type: 'message', channel_type: 'im', channel: `D${user.slice(1)}`, user, text, ts: `${Date.now() / 1000}` })

  it('goes out once per person, the first time they write', async () => {
    await dm('U0ANA00001', 'hi Foxy')
    await until(async () => (await t.a.services.records.query(SLACK_WELCOME_KIND, {})).items.length === 1, 'welcomed')
    await dm('U0ANA00001', 'one more thing')
    await t.a.services.integrations!.idle()
    const welcomes = slack.callsTo('chat.postMessage').filter((c) => JSON.stringify(c.body).includes('AI employee'))
    expect(welcomes).toHaveLength(1)
    expect(welcomes[0]!.body.channel).toBe('D0ANA00001')
    expect(JSON.stringify(welcomes[0]!.body)).toContain('draft the release notes')
    expect(JSON.stringify(welcomes[0]!.body)).toContain('/foxy')
  })

  it('is not sent to someone who asked it for work before the welcome existed', async () => {
    const s = t.a.services
    const session = await s.sessions.create({ employeeId: emp, title: 'Earlier work' })
    await s.sessions.createRun({ sessionId: session.id, cause: { type: 'manual' }, requesterId: bo, input: [] })
    await new Promise((r) => setTimeout(r, 5))
    await dm('U0BO000001', 'hi again')
    await until(async () => (await s.records.query(SLACK_WELCOME_KIND, {})).items.length === 1, 'remembered')
    expect((await s.records.query<{ via: string }>(SLACK_WELCOME_KIND, {})).items[0]!.data.via).toBe('known')
    expect(slack.callsTo('conversations.open')).toHaveLength(0)
  })

  it('is off when the employee says so, and is never sent to someone unknown', async () => {
    await t.a.services.directory.employees.update(emp, { slackWelcome: false } as never)
    await dm('U0ANA00001', 'hi')
    await dm('U0BOT0X001', 'beep')
    await t.a.services.integrations!.idle()
    expect(slack.callsTo('conversations.open')).toHaveLength(0)
    expect((await t.a.services.records.query(SLACK_WELCOME_KIND, {})).items).toHaveLength(0)
  })

  it('uses the custom text, and is tried again when Slack refused it', async () => {
    await t.a.services.directory.employees.update(emp, { slackWelcomeText: 'Hey! I look after releases.' } as never)
    slack.failures['conversations.open'] = 1
    await dm('U0ANA00001', 'hi')
    await t.a.services.integrations!.idle()
    expect((await t.a.services.records.query(SLACK_WELCOME_KIND, {})).items).toHaveLength(0)
    await dm('U0ANA00001', 'hello?')
    await until(async () => (await t.a.services.records.query(SLACK_WELCOME_KIND, {})).items.length === 1, 'welcomed')
    const welcome = slack.callsTo('chat.postMessage').find((c) => JSON.stringify(c.body).includes('I look after releases'))
    expect(welcome).toBeTruthy()
    expect(JSON.stringify(welcome!.body)).toContain('How to ask')
  })
})

describe('the slash command', () => {
  it('status lists your requests only, through the response URL', async () => {
    await anaRequest('Release notes for 2.4')
    const form = (user: string) =>
      new URLSearchParams({
        command: '/foxy',
        user_id: user,
        text: 'status',
        response_url: 'https://slack.test/hooks/1',
      }).toString()
    const res = await post(form('U0ANA00001'), 'application/x-www-form-urlencoded', `/webhooks/slack/${emp}/command`)
    expect(res.status).toBe(200)
    await until(() => slack.callsTo('response_url').length === 1, 'answered')
    expect(JSON.stringify(slack.callsTo('response_url')[0]!.body)).toContain('Release notes for 2.4')
    await post(form('U0BO000001'), 'application/x-www-form-urlencoded', `/webhooks/slack/${emp}/command`)
    await until(() => slack.callsTo('response_url').length === 2, 'answered')
    expect(JSON.stringify(slack.callsTo('response_url')[1]!.body)).not.toContain('Release notes')
  })

  it('refuses a request with a bad signature', async () => {
    const body = new URLSearchParams({ command: '/foxy', user_id: 'U0ANA00001', text: 'status' }).toString()
    const res = await post(body, 'application/x-www-form-urlencoded', `/webhooks/slack/${emp}/command`, 'wrong-secret-000000')
    expect(res.status).toBe(401)
    expect(slack.callsTo('response_url')).toHaveLength(0)
  })

  it('a free-text ask starts a DM and becomes a direct message event from that person', async () => {
    const body = new URLSearchParams({
      command: '/foxy',
      user_id: 'U0ANA00001',
      text: 'draft the release notes',
      trigger_id: 'trig-1',
    }).toString()
    const res = await post(body, 'application/x-www-form-urlencoded', `/webhooks/slack/${emp}/command`)
    expect(res.status).toBe(200)
    const e = await until(async () => {
      const page = await t.a.services.records.query<{ type: string; actorContactId?: string; employeeId?: string }>('event', {
        where: [{ field: 'type', op: 'eq', value: 'message.direct' }],
      })
      return page.items[0]
    }, 'the event')
    expect(e.data).toMatchObject({ actorContactId: ana, employeeId: emp })
    expect(slack.callsTo('chat.postMessage')[0]!.body.text).toContain('draft the release notes')
  })
})

describe('the slack_channel audience', () => {
  const share = (channel: string) =>
    t.a.services.records.create(PREVIEW_SHARE_KIND, {
      sessionId: 'ses_x',
      envId: 'env_x',
      port: 8080,
      employeeId: emp,
      audience: 'slack_channel',
      slackChannel: channel,
      createdBy: `employee:${emp}`,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      accessCount: 0,
    }) as Promise<PreviewShareRecord>

  it('opens for members of the channel now, not for others; the member list is cached', async () => {
    const cy = (await t.a.services.directory.contacts.create({ name: 'Cy', kind: 'person' })).id
    const r = await share('C0PUBLIC01')
    expect(await inAudience(t.a.services, r, { contactId: ana, admin: false })).toBe(true)
    expect(await inAudience(t.a.services, r, { contactId: bo, admin: false })).toBe(true)
    expect(await inAudience(t.a.services, r, { contactId: cy, admin: false })).toBe(false)
    expect(slack.callsTo('conversations.members')).toHaveLength(1)
    // A channel the bot can't list opens for nobody.
    const unknown = await share('C0NOTMEMBR')
    expect(await inAudience(t.a.services, unknown, { contactId: ana, admin: false })).toBe(false)
  })
})

describe('personal links', () => {
  // The policy alone (the composition root registers it with Slack, see createIntegrations).
  const hooks = createHooks()
  registerPersonalLinkPolicy(hooks)
  const decide = (tool: string, args: Record<string, unknown>) =>
    hooks.decide(beforeToolCall, { tool: { name: tool }, args } as never)
  const link = 'https://env1-8080.preview.example.com/__mp_preview/s/psh_1.con_1.k3y'

  it('are refused in a channel or group DM, and allowed in a DM', async () => {
    const denied = await decide('mcp.slack.post_message', { channel: 'C0PUBLIC01', text: `Open it: ${link}` })
    expect(denied?.deny).toMatch(/personal link/)
    expect(await decide('mcp.slack.reply', { channel: 'G0GROUP001', thread_ts: '1.2', text: link })).toMatchObject({
      deny: expect.any(String),
    })
    expect(
      await decide('mcp.slack.post_blocks', { channel: 'C0PUBLIC01', blocks: [{ type: 'section', text: link }] }),
    ).toBeTruthy()
    expect(await decide('mcp.slack.post_message', { channel: 'D0ANA00001', text: link })).toBeUndefined()
    expect(await decide('mcp.slack.post_message', { channel: 'U0ANA00001', text: link })).toBeUndefined()
    // Plain links anywhere.
    expect(
      await decide('mcp.slack.post_message', { channel: 'C0PUBLIC01', text: 'https://env1-8080.preview.example.com/' }),
    ).toBeUndefined()
  })
})
