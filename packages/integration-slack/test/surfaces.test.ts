import { ManualClock } from '@mp/core'
import type { WebhookRequest } from '@mp/mcp'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  buildHomeView,
  createSlackIntegration,
  parseCommand,
  type SlackHomeData,
  type SlackIntegration,
  type SlackSurfaces,
  type SlackUnfurlRequest,
  signSlackRequest,
  welcomeMessage,
} from '../src/index.ts'
import { BOT_USER, type FakeSlack, startFakeSlack, TOKEN } from './fake-slack.ts'

const SECRET = 'signing-secret-test'
let slack: FakeSlack
let clock: ManualClock
let homeCalls: string[]
let unfurlCalls: SlackUnfurlRequest[]
let integration: SlackIntegration

const homeOf = (user: string): SlackHomeData => ({
  employee: { name: 'Foxy', role: 'Release manager', description: 'Ships releases.', examples: ['draft the release notes'] },
  person: { name: user === 'U1' ? 'Ana' : 'Bo' },
  requests:
    user === 'U1'
      ? [
          {
            title: 'Release notes for 2.4',
            status: 'working',
            at: '2026-09-29T11:00:00.000Z',
            thread: { channel: 'C1', ts: '1712000002.000100' },
          },
          { title: 'Fix the flaky test', status: 'waiting_on_you', at: '2026-09-29T10:00:00.000Z', detail: 'your answer' },
        ]
      : [],
  shared: user === 'U1' ? [{ kind: 'artifact', title: 'Q3 report', url: 'https://vegan.example.com/a/art_1' }] : [],
  proposals: [],
})

const surfaces: SlackSurfaces = {
  async home(user) {
    homeCalls.push(user)
    return homeOf(user)
  },
  async unfurl(req) {
    unfurlCalls.push(req)
    if (!req.url.startsWith('https://vegan.example.com/a/')) return null
    // Private to Ana: only where everyone reading is Ana.
    if (req.url.endsWith('/private') && !(req.audience.members?.length === 1 && req.audience.members[0] === 'U1')) return null
    return { title: 'Q3 report', kind: 'Artifact', owner: 'Foxy', access: 'Everyone at the company', url: req.url }
  },
}

beforeEach(async () => {
  slack = await startFakeSlack()
  clock = new ManualClock(Date.UTC(2026, 8, 29, 12))
  homeCalls = []
  unfurlCalls = []
  integration = createSlackIntegration({
    secrets: { botToken: TOKEN, signingSecret: SECRET },
    baseUrl: slack.url,
    clock,
    sleep: async () => {},
    surfaces,
    command: '/foxy',
  })
})
afterEach(async () => {
  await slack.close()
})

const signed = (body: string, contentType: string, opts: { secret?: string } = {}): WebhookRequest => {
  const ts = String(Math.floor(clock.now() / 1000))
  return {
    method: 'POST',
    headers: {
      'content-type': contentType,
      'x-slack-request-timestamp': ts,
      'x-slack-signature': signSlackRequest(opts.secret ?? SECRET, ts, body),
    },
    body,
    query: {},
  }
}
const eventReq = (event: Record<string, unknown>, opts: { secret?: string } = {}) =>
  signed(
    JSON.stringify({ type: 'event_callback', team_id: 'T1', api_app_id: 'AAPP', event_id: `Ev${Math.random()}`, event }),
    'application/json',
    opts,
  )
const commandReq = (fields: Record<string, string>, opts: { secret?: string } = {}) =>
  signed(
    new URLSearchParams({
      command: '/foxy',
      user_id: 'U1',
      team_id: 'T1',
      channel_id: 'C1',
      trigger_id: 'trig-1',
      response_url: slack.responseUrl,
      ...fields,
    }).toString(),
    'application/x-www-form-urlencoded',
    opts,
  )

describe('App Home tab', () => {
  it('publishes the home view of the person who opened it, with only their data', async () => {
    const res = await integration.handleWebhook(eventReq({ type: 'app_home_opened', user: 'U1', channel: 'D1', tab: 'home' }))
    expect(res.status).toBe(200)
    expect(res.events).toEqual([])
    await res.after?.()
    expect(homeCalls).toEqual(['U1'])
    const view = JSON.stringify(slack.views.get('U1'))
    expect(view).toContain('Release notes for 2.4')
    expect(view).toContain('Waiting on you')
    expect(view).toContain('Q3 report')
    expect(view).toContain('https://app.slack.com/client/T1/C1')
    expect(slack.views.has('U2')).toBe(false)

    const bo = await integration.handleWebhook(eventReq({ type: 'app_home_opened', user: 'U2', channel: 'D2', tab: 'home' }))
    await bo.after?.()
    const boView = JSON.stringify(slack.views.get('U2'))
    expect(boView).not.toContain('Release notes')
    expect(boView).not.toContain('Q3 report')
    expect(boView).toContain('Nothing yet')
  })

  it('ignores the Messages tab, and a tab opened again a moment later', async () => {
    const messages = await integration.handleWebhook(
      eventReq({ type: 'app_home_opened', user: 'U1', channel: 'D1', tab: 'messages' }),
    )
    expect(messages.after).toBeUndefined()
    const first = await integration.handleWebhook(eventReq({ type: 'app_home_opened', user: 'U1', channel: 'D1', tab: 'home' }))
    await first.after?.()
    const again = await integration.handleWebhook(eventReq({ type: 'app_home_opened', user: 'U1', channel: 'D1', tab: 'home' }))
    await again.after?.()
    expect(slack.callsTo('views.publish')).toHaveLength(1)
    clock.advance(11_000)
    const later = await integration.handleWebhook(eventReq({ type: 'app_home_opened', user: 'U1', channel: 'D1', tab: 'home' }))
    await later.after?.()
    expect(slack.callsTo('views.publish')).toHaveLength(2)
  })

  it('defers a refresh after a change within the interval, and refuses unsigned opens', async () => {
    // Never opened: a change publishes nothing.
    expect(await integration.publishHome('U1', { reason: 'change' })).toBe('skipped')
    expect(await integration.publishHome('U1', { reason: 'open' })).toBe('published')
    expect(await integration.publishHome('U1', { reason: 'change' })).toBe('deferred')
    expect(await integration.publishHome('U1', { reason: 'change' })).toBe('deferred')
    expect(slack.callsTo('views.publish')).toHaveLength(1)
    const bad = await integration.handleWebhook(
      eventReq({ type: 'app_home_opened', user: 'U1', channel: 'D1', tab: 'home' }, { secret: 'wrong' }),
    )
    expect(bad.status).toBe(401)
    expect(bad.after).toBeUndefined()
  })

  it('escapes what people wrote and stays within Slack limits', () => {
    const data = homeOf('U1')
    data.requests = Array.from({ length: 40 }, (_, i) => ({
      title: `<!channel> & ${i}`,
      status: 'done' as const,
      at: '2026-09-29T10:00:00.000Z',
    }))
    const view = buildHomeView(data) as { blocks: unknown[] }
    const text = JSON.stringify(view)
    expect(text).not.toContain('<!channel>')
    expect(text).toContain('&lt;!channel&gt; &amp; 0')
    expect(view.blocks.length).toBeLessThanOrEqual(100)
  })
})

describe('link unfurls', () => {
  const linkShared = (channel: string, url: string, user = 'U1') =>
    eventReq({
      type: 'link_shared',
      channel,
      user,
      message_ts: '1712000003.000100',
      links: [{ domain: 'vegan.example.com', url }],
    })

  it('unfurls with the conversation members as the audience', async () => {
    const res = await integration.handleWebhook(linkShared('C1', 'https://vegan.example.com/a/art_1'))
    expect(res.events).toEqual([])
    await res.after?.()
    expect(unfurlCalls[0]).toMatchObject({
      url: 'https://vegan.example.com/a/art_1',
      poster: 'U1',
      channel: 'C1',
      audience: { kind: 'public', external: false, members: ['U1', 'U2'] },
    })
    expect(slack.unfurls).toHaveLength(1)
    expect(JSON.stringify(slack.unfurls[0]!.unfurls)).toContain('Q3 report')
  })

  it("doesn't unfurl a private link in a channel others read, but does in the poster's DM", async () => {
    const pub = await integration.handleWebhook(linkShared('C1', 'https://vegan.example.com/a/private'))
    await pub.after?.()
    expect(slack.unfurls).toHaveLength(0)
    slack.channels.set('D1', { id: 'D1', is_im: true, is_member: true, user: 'U1', messages: [] })
    const dm = await integration.handleWebhook(linkShared('D1', 'https://vegan.example.com/a/private'))
    await dm.after?.()
    expect(unfurlCalls.at(-1)?.audience).toEqual({ kind: 'dm', external: false, members: ['U1'] })
    expect(slack.unfurls).toHaveLength(1)
  })

  it('marks Slack Connect channels as external and big channels as unlisted', async () => {
    slack.channels.set('C9', {
      id: 'C9',
      name: 'partners',
      is_member: true,
      is_ext_shared: true,
      members: Array.from({ length: 700 }, (_, i) => `U${1000 + i}`),
      messages: [],
    })
    const res = await integration.handleWebhook(linkShared('C9', 'https://vegan.example.com/a/art_1'))
    await res.after?.()
    expect(unfurlCalls[0]!.audience).toEqual({ kind: 'public', external: true })
  })

  it("treats the app's own post as having no poster, and skips the composer", async () => {
    const own = await integration.handleWebhook(linkShared('C1', 'https://vegan.example.com/a/art_1', BOT_USER))
    await own.after?.()
    expect(unfurlCalls[0]!.poster).toBeUndefined()
    const composer = await integration.handleWebhook(
      eventReq({
        type: 'link_shared',
        channel: 'COMPOSER',
        user: 'U1',
        message_ts: 'x',
        source: 'composer',
        links: [{ url: 'https://vegan.example.com/a/art_1' }],
      }),
    )
    expect(composer.after).toBeUndefined()
  })

  it('leaves links alone when the conversation is unreadable', async () => {
    const res = await integration.handleWebhook(linkShared('C404', 'https://vegan.example.com/a/art_1'))
    await res.after?.()
    expect(unfurlCalls).toHaveLength(0)
    expect(slack.unfurls).toHaveLength(0)
  })
})

describe('slash command', () => {
  it('refuses a bad signature', async () => {
    const res = await integration.handleWebhook(commandReq({ text: 'status' }, { secret: 'wrong' }))
    expect(res.status).toBe(401)
    expect(res.after).toBeUndefined()
  })

  it('answers help and status through the response URL, ephemerally', async () => {
    const help = await integration.handleWebhook(commandReq({ text: '' }))
    expect(help.status).toBe(200)
    expect(help.body).toBe('')
    await help.after?.()
    expect(slack.responses[0]!.body.response_type).toBe('ephemeral')
    expect(JSON.stringify(slack.responses[0]!.body)).toContain('/foxy')

    const status = await integration.handleWebhook(commandReq({ text: 'status' }))
    await status.after?.()
    const body = JSON.stringify(slack.responses[1]!.body)
    expect(body).toContain('2 open requests')
    expect(body).toContain('Release notes for 2.4')
  })

  it('never posts to a response URL outside Slack', async () => {
    const res = await integration.handleWebhook(commandReq({ text: 'help', response_url: 'https://attacker.example.com/x' }))
    await res.after?.()
    expect(slack.responses).toHaveLength(0)
  })

  it('turns free text into a DM and a direct message event', async () => {
    const res = await integration.handleWebhook(commandReq({ text: 'draft the release notes' }))
    expect(res.status).toBe(200)
    expect(JSON.parse(res.body ?? '{}')).toMatchObject({ response_type: 'ephemeral' })
    const events = (await res.after?.()) ?? []
    expect(events).toHaveLength(1)
    const e = events[0]!
    expect(e).toMatchObject({
      type: 'message.direct',
      dedupeKey: 'slack:cmd:trig-1',
      actor: { system: 'slack', id: 'U1' },
      payload: { channel: 'DU1', channel_type: 'im', user: 'U1', text: 'draft the release notes', via: 'slash_command' },
    })
    const dm = slack.channels.get('DU1')!
    expect(dm.messages[0]!.text).toContain('draft the release notes')
    expect(e.subject).toEqual({ system: 'slack', id: `DU1/${dm.messages[0]!.ts}` })
  })

  it('parses commands', () => {
    expect(parseCommand('')).toEqual({ kind: 'help' })
    expect(parseCommand(' HELP ')).toEqual({ kind: 'help' })
    expect(parseCommand('status')).toEqual({ kind: 'status' })
    expect(parseCommand('status of the deploy please')).toEqual({ kind: 'ask', text: 'status of the deploy please' })
  })
})

describe('welcome', () => {
  it('says it is an AI, how to ask and where results show up; custom text replaces the opening', () => {
    const w = JSON.stringify(welcomeMessage({ name: 'Foxy', role: 'Release manager' }, { command: '/foxy' }))
    expect(w).toContain('AI employee')
    expect(w).toContain('/foxy')
    expect(w).toContain('Home')
    const custom = JSON.stringify(welcomeMessage({ name: 'Foxy' }, { custom: 'Hey <team>, I ship releases.' }))
    expect(custom).toContain('Hey &lt;team&gt;, I ship releases.')
    expect(custom).toContain('How to ask')
  })

  it('sends a direct message', async () => {
    const r = await integration.directMessage('U2', welcomeMessage({ name: 'Foxy' }))
    expect(r.channel).toBe('DU2')
    expect(slack.channels.get('DU2')!.messages[0]!.blocks?.length).toBeGreaterThan(0)
  })
})
