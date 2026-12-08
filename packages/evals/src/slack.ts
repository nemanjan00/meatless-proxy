import { createHmac } from 'node:crypto'
import type { EvalContext } from './types.ts'

/**
 * A fake Slack workspace for the evals: the Web API methods the Slack integration calls, served from memory
 * through the `fetch` the app's integrations use, and signed Events API deliveries to the app's webhook. What
 * the bot does (posts, replies, reactions) is recorded, and its posts land in the channels like real ones, so
 * read_thread sees them. Every id and name here is made up.
 */

export const SLACK_API = 'https://slack.eval.test/api'
export const SLACK_BOT_USER = 'U0TESTBOT1'
export const SLACK_BOT_ID = 'B0TESTBOT1'
export const SLACK_TEAM = 'T0TEST0001'
export const SLACK_BOT_TOKEN = 'xoxb-eval-fake'
export const SLACK_SIGNING_SECRET = 'eval-slack-signing-secret'

export interface SlackMsg {
  ts: string
  text: string
  user?: string
  bot_id?: string
  thread_ts?: string
}

export interface SlackChannel {
  id: string
  name?: string
  im?: boolean
  /** The other member of a DM. */
  user?: string
  messages: SlackMsg[]
}

export interface SlackUser {
  id: string
  name: string
  email?: string
}

/** One Web API call the app made, with its parsed body and the token it carried. */
export interface SlackCall {
  method: string
  body: Record<string, any>
  token: string | null
}

export interface FakeSlack {
  /** Replaces `fetch` for the app's integrations (Slack's API here; anything else is a 404). */
  fetch: typeof globalThis.fetch
  calls: SlackCall[]
  users: Map<string, SlackUser>
  channels: Map<string, SlackChannel>
  addUser(u: SlackUser): void
  addChannel(c: Omit<SlackChannel, 'messages'>): SlackChannel
  /** A new message ts, later than every one before. */
  nextTs(): string
  /** Messages the bot posted (chat.postMessage), oldest first, with the channel they went to. */
  botPosts(): (SlackMsg & { channel: string })[]
  /** Reactions the bot added (reactions.add): channel, message ts, emoji. */
  reactions(): { channel: string; ts: string; name: string }[]
  /** Every message ts a person (not the bot) wrote. */
  personTs(): Set<string>
  /** A thread: its root and replies, oldest first. */
  thread(channel: string, rootTs: string): SlackMsg[]
  /** Makes a Web API method answer after `ms`, like a busy workspace (e.g. conversations.history for search). */
  delay(method: string, ms: number): void
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

export function fakeSlack(): FakeSlack {
  const calls: SlackCall[] = []
  const users = new Map<string, SlackUser>()
  const channels = new Map<string, SlackChannel>()
  const reactions: { channel: string; ts: string; name: string }[] = []
  const delays = new Map<string, number>()
  const start = Math.floor(Date.now() / 1000)
  let seq = 0
  const nextTs = () => {
    seq++
    return `${start + seq}.${String(seq).padStart(6, '0')}`
  }
  const userView = (u: SlackUser) => ({
    id: u.id,
    name: u.name.toLowerCase().replace(/\s+/g, '.'),
    real_name: u.name,
    is_bot: false,
    deleted: false,
    tz: 'Europe/Belgrade',
    profile: { real_name: u.name, display_name: u.name.split(' ')[0], ...(u.email ? { email: u.email } : {}) },
  })
  const channelView = (c: SlackChannel) => ({
    id: c.id,
    ...(c.name ? { name: c.name } : {}),
    is_im: !!c.im,
    is_channel: !c.im,
    is_private: false,
    is_member: true,
    ...(c.user ? { user: c.user } : {}),
  })
  const view = (c: SlackChannel, m: SlackMsg) => {
    const replies = c.messages.filter((r) => r.thread_ts === m.ts && r.ts !== m.ts)
    return {
      type: 'message',
      ts: m.ts,
      text: m.text,
      ...(m.user ? { user: m.user } : {}),
      ...(m.bot_id ? { bot_id: m.bot_id } : {}),
      ...(m.thread_ts ? { thread_ts: m.thread_ts } : {}),
      ...(replies.length ? { reply_count: replies.length, latest_reply: replies.at(-1)!.ts } : {}),
    }
  }

  const api = (method: string, body: Record<string, any>): Response => {
    const channel = typeof body.channel === 'string' ? channels.get(body.channel) : undefined
    switch (method) {
      case 'auth.test':
        return json({
          ok: true,
          user_id: SLACK_BOT_USER,
          user: 'meatless',
          bot_id: SLACK_BOT_ID,
          team_id: SLACK_TEAM,
          team: 'Example Co',
          url: 'https://example-co.slack.com/',
        })
      case 'users.info': {
        const u = users.get(body.user)
        return u ? json({ ok: true, user: userView(u) }) : json({ ok: false, error: 'user_not_found' })
      }
      case 'users.lookupByEmail': {
        const u = [...users.values()].find((x) => x.email === body.email)
        return u ? json({ ok: true, user: userView(u) }) : json({ ok: false, error: 'users_not_found' })
      }
      case 'conversations.info':
        return channel ? json({ ok: true, channel: channelView(channel) }) : json({ ok: false, error: 'channel_not_found' })
      case 'conversations.list':
        return json({
          ok: true,
          channels: [...channels.values()].filter((c) => !c.im).map(channelView),
          response_metadata: { next_cursor: '' },
        })
      case 'conversations.open': {
        const user = String(body.users ?? '').split(',')[0]
        if (!user || !users.has(user)) return json({ ok: false, error: 'user_not_found' })
        let dm = [...channels.values()].find((c) => c.im && c.user === user)
        if (!dm) {
          dm = { id: `D0${user.slice(2)}`, im: true, user, messages: [] }
          channels.set(dm.id, dm)
        }
        return json({ ok: true, channel: { id: dm.id } })
      }
      case 'conversations.history': {
        if (!channel) return json({ ok: false, error: 'channel_not_found' })
        const top = channel.messages.filter((m) => !m.thread_ts || m.thread_ts === m.ts)
        return json({
          ok: true,
          messages: [...top].reverse().map((m) => view(channel, m)),
          has_more: false,
          response_metadata: { next_cursor: '' },
        })
      }
      case 'conversations.replies': {
        if (!channel) return json({ ok: false, error: 'channel_not_found' })
        const root = channel.messages.find((m) => m.ts === body.ts)
        if (!root) return json({ ok: false, error: 'thread_not_found' })
        const replies = channel.messages.filter((m) => m.thread_ts === root.ts && m.ts !== root.ts)
        return json({
          ok: true,
          messages: [root, ...replies].map((m) => view(channel, m)),
          has_more: false,
          response_metadata: { next_cursor: '' },
        })
      }
      case 'chat.postMessage': {
        if (!channel) return json({ ok: false, error: 'channel_not_found' })
        const m: SlackMsg = {
          ts: nextTs(),
          text: String(body.text ?? ''),
          user: SLACK_BOT_USER,
          bot_id: SLACK_BOT_ID,
          ...(body.thread_ts ? { thread_ts: String(body.thread_ts) } : {}),
        }
        channel.messages.push(m)
        return json({ ok: true, channel: channel.id, ts: m.ts, message: view(channel, m) })
      }
      case 'chat.update': {
        const m = channel?.messages.find((x) => x.ts === body.ts)
        if (!m) return json({ ok: false, error: 'message_not_found' })
        m.text = String(body.text ?? m.text)
        return json({ ok: true, channel: body.channel, ts: body.ts })
      }
      case 'reactions.add': {
        if (!channel?.messages.some((m) => m.ts === body.timestamp)) return json({ ok: false, error: 'message_not_found' })
        if (reactions.some((r) => r.channel === body.channel && r.ts === body.timestamp && r.name === body.name))
          return json({ ok: false, error: 'already_reacted' })
        reactions.push({ channel: body.channel, ts: body.timestamp, name: body.name })
        return json({ ok: true })
      }
      case 'reactions.remove': {
        const i = reactions.findIndex((r) => r.channel === body.channel && r.ts === body.timestamp && r.name === body.name)
        if (i < 0) return json({ ok: false, error: 'no_reaction' })
        reactions.splice(i, 1)
        return json({ ok: true })
      }
      case 'chat.getPermalink':
        return json({
          ok: true,
          channel: body.channel,
          permalink: `https://example-co.slack.com/archives/${body.channel}/p${String(body.message_ts).replace('.', '')}`,
        })
      case 'chat.postEphemeral':
        return json({ ok: true, message_ts: nextTs() })
      default:
        return json({ ok: false, error: 'unknown_method' })
    }
  }

  const fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    if (url.origin !== new URL(SLACK_API).origin || !url.pathname.startsWith('/api/'))
      return json({ ok: false, error: 'not_found' }, 404)
    const headers = new Headers(init.headers)
    const raw = typeof init.body === 'string' ? init.body : ''
    let body: Record<string, any> = {}
    if ((headers.get('content-type') ?? '').includes('json')) body = raw ? JSON.parse(raw) : {}
    else body = Object.fromEntries(new URLSearchParams(raw || url.search))
    const method = url.pathname.slice('/api/'.length)
    calls.push({ method, body, token: headers.get('authorization') })
    const wait = delays.get(method)
    if (wait) await new Promise((r) => setTimeout(r, wait))
    return api(method, body)
  }) as typeof globalThis.fetch

  return {
    fetch,
    calls,
    users,
    channels,
    addUser: (u) => void users.set(u.id, u),
    addChannel(c) {
      const ch = { ...c, messages: [] }
      channels.set(c.id, ch)
      return ch
    },
    nextTs,
    botPosts: () =>
      [...channels.values()].flatMap((c) =>
        c.messages.filter((m) => m.user === SLACK_BOT_USER).map((m) => ({ ...m, channel: c.id })),
      ),
    reactions: () => [...reactions],
    personTs: () =>
      new Set([...channels.values()].flatMap((c) => c.messages.filter((m) => m.user !== SLACK_BOT_USER).map((m) => m.ts))),
    delay: (method, ms) => void delays.set(method, ms),
    thread: (channel, rootTs) => (channels.get(channel)?.messages ?? []).filter((m) => m.ts === rootTs || m.thread_ts === rootTs),
  }
}

/** The made-up workspace the Slack scenarios use: the company's people, two channels and Ana's DM. */
export const SLACK = {
  ana: 'U0TEST0001',
  ben: 'U0TEST0002',
  cara: 'U0TEST0003',
  payments: 'C0TEST0001',
  random: 'C0TEST0002',
  anaDm: 'D0TEST0001',
} as const

/**
 * Connects the bootstrap employee to the fake workspace the way Settings does: its bot token and signing secret,
 * its Slack handle, and the recommended trigger (mentions and DMs to the router context, as deployed). The
 * company's people (seedCompany first) get Slack handles. `watch` lists channels the employee watches.
 */
export async function connectSlack(ctx: EvalContext, opts: { watch?: { channel: string; when?: string }[] } = {}) {
  const s = ctx.services
  const slack = ctx.slack
  const employee = await s.directory.employees.byHandle('meatless')
  if (!employee) throw new Error('the default employee is missing (bootstrap did not run)')
  const emp = { type: 'employee' as const, id: employee.id }
  await s.secrets.set('SLACK_BOT_TOKEN', SLACK_BOT_TOKEN, emp)
  await s.secrets.set('SLACK_SIGNING_SECRET', SLACK_SIGNING_SECRET, emp)
  const bot = await s.directory.contacts.require(employee.data.contactId)
  await s.directory.contacts.update(bot.id, {
    handles: [...(bot.data.handles ?? []).filter((h) => h.system !== 'slack'), { system: 'slack', id: SLACK_BOT_USER }],
  })
  await s.events.triggers.create({
    name: 'Slack: mentions and DMs',
    employeeId: employee.id,
    match: { source: 'integration:slack', filter: { type: { $in: ['message.mentioned', 'message.direct'] } } },
    target: { type: 'router' },
    fork: false,
    mode: 'ephemeral',
  })
  // The scenarios judge the employee's own answers: the welcome (a fixed how-to, tested in the server) would be
  // one more post in every first DM.
  await s.directory.employees.update(employee.id, {
    slackWelcome: false,
    ...(opts.watch?.length
      ? { watch: opts.watch.map((w) => ({ source: 'slack', channel: w.channel, ...(w.when ? { when: w.when } : {}) })) }
      : {}),
  })

  const people: [string, string][] = [
    ['ana', SLACK.ana],
    ['ben', SLACK.ben],
    ['cara', SLACK.cara],
  ]
  for (const [key, id] of people) {
    const c = ctx.state[key]
    if (!c) continue
    slack.addUser({ id, name: c.data.name, email: c.data.email })
    const fresh = await s.directory.contacts.require(c.id)
    await s.directory.contacts.update(c.id, {
      handles: [...(fresh.data.handles ?? []).filter((h) => h.system !== 'slack'), { system: 'slack', id }],
    })
  }
  slack.addChannel({ id: SLACK.payments, name: 'payments' })
  slack.addChannel({ id: SLACK.random, name: 'random' })
  slack.addChannel({ id: SLACK.anaDm, im: true, user: SLACK.ana })
  ctx.state.employee = employee
}

let eventSeq = 0

/**
 * A person writes in the fake workspace: the message is stored, and Slack's `message` event for it is delivered,
 * signed, to the employee's webhook. Returns the message's ts. `threadTs` makes it a reply in that thread.
 */
export async function slackSay(
  ctx: EvalContext,
  m: { user: string; channel: string; text: string; threadTs?: string },
): Promise<string> {
  const channel = ctx.slack.channels.get(m.channel)
  if (!channel) throw new Error(`no fake Slack channel ${m.channel}`)
  const ts = ctx.slack.nextTs()
  channel.messages.push({ ts, text: m.text, user: m.user, ...(m.threadTs ? { thread_ts: m.threadTs } : {}) })
  const envelope = {
    type: 'event_callback',
    event_id: `Ev0EVAL${String(++eventSeq).padStart(6, '0')}`,
    api_app_id: 'A0TESTAPP1',
    team_id: SLACK_TEAM,
    event_time: Math.floor(Date.now() / 1000),
    authorizations: [{ user_id: SLACK_BOT_USER, is_bot: true, team_id: SLACK_TEAM }],
    event: {
      type: 'message',
      channel: m.channel,
      channel_type: channel.im ? 'im' : 'channel',
      user: m.user,
      text: m.text,
      ts,
      event_ts: ts,
      ...(m.threadTs ? { thread_ts: m.threadTs } : {}),
    },
  }
  const body = JSON.stringify(envelope)
  const now = Math.floor(Date.now() / 1000)
  const signature = `v0=${createHmac('sha256', SLACK_SIGNING_SECRET).update(`v0:${now}:${body}`).digest('hex')}`
  const res = await ctx.app.app.request('/webhooks/slack/meatless', {
    method: 'POST',
    body,
    headers: {
      'content-type': 'application/json',
      'x-slack-request-timestamp': String(now),
      'x-slack-signature': signature,
    },
  })
  if (res.status !== 200) throw new Error(`the Slack webhook answered ${res.status}: ${(await res.text()).slice(0, 200)}`)
  await ctx.services.integrations?.idle()
  return ts
}
