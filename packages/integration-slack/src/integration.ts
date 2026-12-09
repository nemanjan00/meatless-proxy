import { type Clock, errorMessage, type Json, type Logger, silentLogger, systemClock } from '@mp/core'
import type { ExternalUser, Integration, IntegrationEvent, WebhookRequest, WebhookResult } from '@mp/mcp'
import { createSlackClient, DEFAULT_BASE_URL, type RetryOptions, slackErrorCode } from './client.ts'
import {
  type DownloadOptions,
  downloadSlackFile,
  type SlackDownload,
  type SlackUploadInput,
  type SlackUploadResult,
  uploadSlackFile,
} from './files.ts'
import {
  mapSlackEvent,
  type SelfIdentity,
  SLACK_MAX_TEXT,
  SLACK_SOURCE,
  SLACK_SYSTEM,
  type SlackEnvelope,
  type SlackMessage,
  subjectFor,
} from './events.ts'
import { type BlockActionsPayload, handleBlockActions, type SlackInteractionStore } from './interactions.ts'
import { verifySlackSignature } from './signature.ts'
import {
  buildHomeView,
  buildUnfurl,
  commandHelp,
  commandStatus,
  parseCommand,
  type SlackAudience,
  type SlackSurfaces,
} from './surfaces.ts'
import { createSlackMcpServer, searchCache } from './tools.ts'

export interface SlackSecrets {
  /** Bot User OAuth Token (`xoxb-…`). */
  botToken: string
  /** The app's Signing Secret, for verifying Events API requests. */
  signingSecret: string
}

export interface SlackIntegrationOptions {
  secrets: SlackSecrets
  fetch?: typeof fetch
  /** Web API base. Default `https://slack.com/api`. */
  baseUrl?: string
  clock?: Clock
  logger?: Logger
  retry?: RetryOptions
  /** Waits between retries (tests). */
  sleep?: (ms: number) => Promise<void>
  /** How long a channel name stays cached. Default 1 hour. */
  channelNameTtlMs?: number
  /**
   * The questions the harness asked with `ask`, so answers from Slack's interactivity can be
   * matched to them. Without it, interactive requests are acknowledged and ignored.
   */
  interactions?: SlackInteractionStore
  /**
   * The Home tab's content and link unfurls, from the harness (./surfaces.ts). Without it, `app_home_opened`
   * and `link_shared` are acknowledged and ignored, and the slash command only answers `help`.
   */
  surfaces?: SlackSurfaces
  /** The app's slash command (`/foxy`), for help texts. Default: the one in the request. */
  command?: string
  /** Least time between two Home tab publishes for one person. Default 10 s. */
  homeMinIntervalMs?: number
}

/** Most links of one message unfurled. */
const UNFURL_MAX_LINKS = 5
/** Most channel members listed for an unfurl's audience; a bigger channel's audience is "too many to list". */
const AUDIENCE_MAX_MEMBERS = 500
/** Most people whose Home tab state is remembered (when it was last published). */
const HOME_STATE_MAX = 5000
const DEFAULT_HOME_INTERVAL_MS = 10_000

/** Most channel names cached at once. */
const CHANNEL_CACHE_MAX = 1000
/** How long a failed channel lookup is remembered, so a broken lookup doesn't slow every event. */
const CHANNEL_MISS_TTL_MS = 60_000
/** Most thread roots cached at once, and for how long: a root can be edited, so not for long. */
const ROOT_CACHE_MAX = 1000
const ROOT_TTL_MS = 10 * 60_000

const json = (status: number, body: unknown, events: IntegrationEvent[] = []): WebhookResult => ({
  status,
  body: JSON.stringify(body),
  headers: { 'content-type': 'application/json' },
  events,
})

/** Whether a request is an interactivity payload (form-encoded `payload=`) rather than an Events API envelope. */
const isInteractive = (req: WebhookRequest) =>
  (req.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded') || req.body.startsWith('payload=')

/** The Slack integration, with what the harness does beside the MCP tools. */
export interface SlackIntegration extends Integration {
  /**
   * Downloads a file shared in Slack (files.info, then its private URL with the bot token), for
   * the harness to save into the employee's files: the bytes never go through the model.
   */
  downloadFile(fileId: string, opts?: DownloadOptions): Promise<SlackDownload>
  /**
   * Shares a file in a channel or thread (Slack's external upload flow, scope `files:write`),
   * with bytes the harness read from the employee's files: they never go through the model.
   */
  uploadFile(input: SlackUploadInput, opts?: { maxBytes?: number; signal?: AbortSignal }): Promise<SlackUploadResult>
  /**
   * Where a message's conversation opens, for links in the UI: `https://app.slack.com/client/<team>/<channel>`, with
   * `/thread/<channel>-<ts>` for a thread (the workspace from auth.test). Throws when the workspace is unknown.
   */
  permalink(channel: string, ts: string): Promise<string>
  /** A channel's name without the `#` (`conversations.info`, cached), or undefined for DMs and failures. */
  channelName(channelId: string): Promise<string | undefined>
  /**
   * Publishes a person's Home tab (`views.publish`) from `surfaces.home`. Rate limited per person: on `open`
   * a tab published moments ago is left as it is; on `change` only a tab this instance published before is
   * refreshed, once the interval has passed (`deferred` until then). `skipped` without surfaces, for someone who
   * never opened the tab on `change`, or when there's nothing to show.
   */
  publishHome(slackUserId: string, opts?: { reason?: 'open' | 'change' }): Promise<'published' | 'deferred' | 'skipped'>
  /**
   * A conversation's members (`conversations.members`, paged), at most `max` (default 10 000): `complete` is
   * false when there were more. Null when the bot can't list them (not in the channel, no such channel).
   */
  channelMembers(channelId: string, opts?: { max?: number }): Promise<{ members: string[]; complete: boolean } | null>
  /** Sends a person a direct message from the app (`conversations.open`, then `chat.postMessage`). */
  directMessage(slackUserId: string, message: { text: string; blocks?: Json[] }): Promise<{ channel: string; ts: string }>
}

/**
 * The Slack integration: tools over the Web API as the app's bot, Events API
 * webhooks turned into events, and user lookup for contact matching.
 */
export function createSlackIntegration(opts: SlackIntegrationOptions): SlackIntegration {
  const clock = opts.clock ?? systemClock
  const logger = (opts.logger ?? silentLogger).child({ integration: 'slack' })
  const client = createSlackClient({
    token: opts.secrets.botToken,
    ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.retry ? { retry: opts.retry } : {}),
    ...(opts.sleep ? { sleep: opts.sleep } : {}),
    clock,
    logger,
  })
  // Lookups on the webhook path don't wait out rate limits: Slack wants an answer within 3 seconds.
  const quick = createSlackClient({
    token: opts.secrets.botToken,
    ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    retry: { attempts: 1 },
    clock,
    logger,
  })
  const ttl = opts.channelNameTtlMs ?? 60 * 60 * 1000
  // A Web API base other than Slack's (tests, a proxy) serves files and response URLs too.
  const apiHost = opts.baseUrl && opts.baseUrl !== DEFAULT_BASE_URL ? new URL(opts.baseUrl).host : undefined

  const names = new Map<string, { name: string | undefined; until: number }>()
  const pending = new Map<string, Promise<string | undefined>>()
  const channelName = (id: string): Promise<string | undefined> => {
    const hit = names.get(id)
    if (hit && hit.until > clock.now()) return Promise.resolve(hit.name)
    const inflight = pending.get(id)
    if (inflight) return inflight
    const p = (async () => {
      try {
        const r = await quick.call('conversations.info', { channel: id }, {})
        const ch = (r.channel ?? {}) as { name?: string }
        const name = typeof ch.name === 'string' && ch.name ? ch.name : undefined
        names.set(id, { name, until: clock.now() + ttl })
        return name
      } catch (err) {
        logger.debug('slack channel name lookup failed', { channel: id, err: errorMessage(err) })
        names.set(id, { name: undefined, until: clock.now() + CHANNEL_MISS_TTL_MS })
        return undefined
      } finally {
        pending.delete(id)
        if (names.size > CHANNEL_CACHE_MAX) names.delete(names.keys().next().value as string)
      }
    })()
    pending.set(id, p)
    return p
  }

  // A thread's first message, for a mention or DM in that thread. Misses (no access, no such thread) are cached too.
  const roots = new Map<string, { root: SlackMessage | undefined; until: number }>()
  const threadRoot = async (channel: string, threadTs: string): Promise<SlackMessage | undefined> => {
    const key = `${channel}/${threadTs}`
    const hit = roots.get(key)
    if (hit && hit.until > clock.now()) return hit.root
    let root: SlackMessage | undefined
    try {
      const r = await quick.call('conversations.replies', { channel, ts: threadTs, limit: 1, inclusive: true }, {})
      const first = ((r.messages ?? []) as SlackMessage[])[0]
      root = first?.ts === threadTs ? first : undefined
    } catch (err) {
      logger.debug('slack thread root lookup failed', { channel, threadTs, err: errorMessage(err) })
    }
    roots.set(key, { root, until: clock.now() + (root ? ROOT_TTL_MS : CHANNEL_MISS_TTL_MS) })
    if (roots.size > ROOT_CACHE_MAX) roots.delete(roots.keys().next().value as string)
    return root
  }

  // The app's own bot identity (auth.test), for ignoring its own messages. Looked up once, lazily.
  let authTest: Promise<{ userId?: string; botId?: string; teamId?: string }> | undefined
  const ownIdentity = () => {
    authTest ??= quick
      .call('auth.test', {}, {})
      .then((r) => ({
        ...(typeof r.user_id === 'string' ? { userId: r.user_id } : {}),
        ...(typeof r.bot_id === 'string' ? { botId: r.bot_id } : {}),
        ...(typeof r.team_id === 'string' ? { teamId: r.team_id } : {}),
      }))
      .catch((err) => {
        logger.warn('slack auth.test failed', { err: errorMessage(err) })
        authTest = undefined
        return {}
      })
    return authTest
  }

  const selfFor = async (env: SlackEnvelope): Promise<SelfIdentity> => {
    const userIds = new Set<string>()
    const botIds = new Set<string>()
    for (const a of env.authorizations ?? []) if (a.is_bot && a.user_id) userIds.add(a.user_id)
    // Without an app id to compare, a bot message can only be recognised as ours by the bot id.
    const ev = env.event
    const m = ev?.subtype === 'message_changed' ? ev.message : ev?.subtype === 'message_deleted' ? ev.previous_message : ev
    const needsAuth = userIds.size === 0 || (!!m?.bot_id && !m.app_id && !m.bot_profile?.app_id)
    if (needsAuth) {
      const me = await ownIdentity()
      if (me.userId) userIds.add(me.userId)
      if (me.botId) botIds.add(me.botId)
    }
    return { userIds, botIds, ...(env.api_app_id ? { appId: env.api_app_id } : {}) }
  }

  const handleWebhook = async (req: WebhookRequest): Promise<WebhookResult> => {
    if (req.method.toUpperCase() !== 'POST') return { ...json(405, { error: 'method_not_allowed' }), headers: { allow: 'POST' } }
    const check = verifySlackSignature({
      signingSecret: opts.secrets.signingSecret,
      signature: req.headers['x-slack-signature'],
      timestamp: req.headers['x-slack-request-timestamp'],
      body: req.body,
      nowMs: clock.now(),
    })
    if (!check.ok) {
      logger.warn('slack webhook rejected', { reason: check.reason })
      return json(401, { error: `invalid_signature: ${check.reason}` })
    }
    // Interactivity (buttons, inputs) comes form-encoded as `payload=<json>`, signed the same way:
    // https://docs.slack.dev/interactivity/handling-user-interaction/
    if (isInteractive(req)) {
      // Slash commands come form-encoded too, with `command` instead of `payload`.
      const form = new URLSearchParams(req.body)
      if (form.has('command') && !form.has('payload')) return slashCommand(form)
      return interactive(req.body)
    }
    let env: SlackEnvelope
    try {
      env = JSON.parse(req.body) as SlackEnvelope
      if (!env || typeof env !== 'object' || typeof env.type !== 'string') throw new Error('not an envelope')
    } catch {
      return json(400, { error: 'invalid_body' })
    }
    if (env.type === 'url_verification') {
      const challenge = (env as { challenge?: unknown }).challenge
      return {
        status: 200,
        body: typeof challenge === 'string' ? challenge : '',
        headers: { 'content-type': 'text/plain' },
        events: [],
      }
    }
    if (env.type === 'app_rate_limited') {
      logger.warn('slack is rate limiting event deliveries to this app', {
        minute: (env as { minute_rate_limited?: unknown }).minute_rate_limited,
      })
      return { status: 200, events: [] }
    }
    if (env.type !== 'event_callback') return { status: 200, events: [] }
    // The Home tab and unfurls aren't events for the router: they're answered here, after the 200.
    const inner = env.event as (SlackEnvelope['event'] & SurfaceEventFields) | undefined
    if (inner?.type === 'app_home_opened') return homeOpened(inner)
    if (inner?.type === 'link_shared') return linkShared(inner)
    const event = await mapSlackEvent(env, { self: await selfFor(env), channelName, threadRoot })
    logger.debug('slack event', {
      eventId: env.event_id,
      type: env.event?.type,
      subtype: env.event?.subtype,
      mapped: event?.type ?? null,
      retry: req.headers['x-slack-retry-num'],
    })
    return { status: 200, events: event ? [event] : [] }
  }

  /** Slack wants a 200 within 3 s, empty: the answer is handled after (`after`). */
  const interactive = (body: string): WebhookResult => {
    let payload: { type?: unknown }
    try {
      payload = JSON.parse(new URLSearchParams(body).get('payload') ?? '') as { type?: unknown }
      if (!payload || typeof payload !== 'object' || typeof payload.type !== 'string') throw new Error('no payload type')
    } catch {
      return json(400, { error: 'invalid_payload' })
    }
    logger.debug('slack interactive request', { type: payload.type })
    const store = opts.interactions
    if (payload.type !== 'block_actions' || !store) return { status: 200, body: '', events: [] }
    return {
      status: 200,
      body: '',
      events: [],
      after: () =>
        handleBlockActions(payload as BlockActionsPayload, {
          store,
          client,
          channelName,
          logger,
          now: () => new Date(clock.now()).toISOString(),
        }),
    }
  }

  // ── The Home tab (views.publish), unfurls (chat.unfurl) and the slash command ──
  const homeInterval = opts.homeMinIntervalMs ?? DEFAULT_HOME_INTERVAL_MS
  const homeState = new Map<string, { last: number; timer?: ReturnType<typeof setTimeout> }>()
  /** Where a Slack conversation opens, for links (the same address `permalink` gives). */
  const conversationLink = async () => {
    const { teamId } = await ownIdentity()
    return teamId
      ? (t: { channel: string; ts: string }) =>
          /^[A-Z0-9]+$/.test(t.channel) ? `https://app.slack.com/client/${teamId}/${t.channel}` : undefined
      : undefined
  }

  const publishHome: SlackIntegration['publishHome'] = async (user, o = {}) => {
    const home = opts.surfaces?.home
    if (!home) return 'skipped'
    const now = clock.now()
    const st = homeState.get(user)
    // A change refreshes only the tabs this instance published: someone who never opened it gets nothing.
    if (o.reason === 'change' && !st) return 'skipped'
    if (st && now - st.last < homeInterval) {
      // Opened again a moment later: what's there is current.
      if (o.reason !== 'change') return 'skipped'
      if (!st.timer) {
        st.timer = setTimeout(
          () => {
            st.timer = undefined
            st.last = 0
            void publishHome(user, { reason: 'change' }).catch((err) =>
              logger.warn('slack home tab not published', { user, err: errorMessage(err) }),
            )
          },
          Math.max(0, homeInterval - (now - st.last)),
        )
        st.timer.unref?.()
      }
      return 'deferred'
    }
    homeState.delete(user)
    homeState.set(user, { last: now })
    if (homeState.size > HOME_STATE_MAX) {
      const oldest = homeState.keys().next().value as string
      clearTimeout(homeState.get(oldest)?.timer)
      homeState.delete(oldest)
    }
    const data = await home(user)
    if (!data) return 'skipped'
    const link = await conversationLink()
    const view = buildHomeView(data, {
      ...(opts.command ? { command: opts.command } : {}),
      ...(link ? { link } : {}),
      now: new Date(clock.now()).toISOString(),
    })
    await client.call('views.publish', { user_id: user, view }, { write: true, json: true })
    return 'published'
  }

  const homeOpened = (ev: SurfaceEventFields & { user?: string }): WebhookResult => {
    if (ev.tab !== 'home' || !ev.user || !opts.surfaces?.home) return { status: 200, events: [] }
    const user = ev.user
    return {
      status: 200,
      events: [],
      after: async () => {
        await publishHome(user, { reason: 'open' })
        return []
      },
    }
  }

  const channelMembers: SlackIntegration['channelMembers'] = async (channel, o = {}) => {
    const max = o.max ?? 10_000
    const members: string[] = []
    let cursor: string | undefined
    try {
      do {
        const r = await client.call('conversations.members', { channel, limit: 200, ...(cursor ? { cursor } : {}) }, {})
        for (const m of (r.members ?? []) as unknown[]) if (typeof m === 'string') members.push(m)
        const next = (r.response_metadata as { next_cursor?: string } | undefined)?.next_cursor
        cursor = next || undefined
      } while (cursor && members.length < max)
    } catch (err) {
      logger.debug('slack channel members not listed', { channel, err: errorMessage(err) })
      return null
    }
    return { members: members.slice(0, max), complete: !cursor && members.length <= max }
  }

  /** Who reads a conversation: its kind, whether it's shared outside, and its members besides this app. */
  const audienceOf = async (channel: string): Promise<SlackAudience | null> => {
    let ch: {
      is_im?: boolean
      is_mpim?: boolean
      is_private?: boolean
      is_ext_shared?: boolean
      is_pending_ext_shared?: boolean
      user?: string
    }
    try {
      ch = ((await client.call('conversations.info', { channel }, {})).channel ?? {}) as typeof ch
    } catch (err) {
      logger.debug('slack conversation not readable for an unfurl', { channel, err: errorMessage(err) })
      return null
    }
    const external = !!(ch.is_ext_shared || ch.is_pending_ext_shared)
    if (ch.is_im) return { kind: 'dm', external, ...(ch.user ? { members: [ch.user] } : {}) }
    const me = await ownIdentity()
    const listed = await channelMembers(channel, { max: AUDIENCE_MAX_MEMBERS })
    const kind = ch.is_mpim ? 'group_dm' : ch.is_private ? 'private' : 'public'
    return {
      kind,
      external,
      ...(listed?.complete ? { members: listed.members.filter((m) => m !== me.userId) } : {}),
    }
  }

  const linkShared = (ev: SurfaceEventFields & { user?: string; channel?: string }): WebhookResult => {
    const unfurl = opts.surfaces?.unfurl
    const channel = ev.channel
    const ts = ev.message_ts
    // A link still in the composer has no conversation yet: it's unfurled once it's posted.
    if (!unfurl || !channel || !ts || channel === 'COMPOSER' || ev.source === 'composer' || !ev.user)
      return { status: 200, events: [] }
    const links = (ev.links ?? []).filter((l) => typeof l?.url === 'string').slice(0, UNFURL_MAX_LINKS)
    if (!links.length) return { status: 200, events: [] }
    const user = ev.user
    return {
      status: 200,
      events: [],
      after: async () => {
        const audience = await audienceOf(channel)
        if (!audience) return []
        const me = await ownIdentity()
        const poster = user === me.userId ? undefined : user
        const unfurls: Record<string, Json> = {}
        for (const l of links) {
          try {
            const card = await unfurl({ url: l.url!, ...(poster ? { poster } : {}), channel, audience })
            if (card) unfurls[l.url!] = buildUnfurl(card)
          } catch (err) {
            logger.warn('slack unfurl failed', { channel, err: errorMessage(err) })
          }
        }
        if (Object.keys(unfurls).length)
          await client.call('chat.unfurl', { channel, ts, unfurls: JSON.stringify(unfurls) }, { write: true })
        return []
      },
    }
  }

  const directMessage: SlackIntegration['directMessage'] = async (user, message) => {
    const open = await client.call('conversations.open', { users: user }, { write: true })
    const channel = (open.channel as { id?: string } | undefined)?.id
    if (!channel) throw new Error('slack: conversations.open gave no channel')
    const r = await client.call(
      'chat.postMessage',
      { channel, text: message.text, ...(message.blocks ? { blocks: message.blocks } : {}), unfurl_links: false },
      { write: true, json: true },
    )
    return { channel, ts: String(r.ts) }
  }

  /** Slack's response_url is on hooks.slack.com (or the test API's host): nowhere else gets a POST. */
  const respond = async (responseUrl: string | null, message: { text: string; blocks?: Json[] }) => {
    let url: URL
    try {
      url = new URL(responseUrl ?? '')
    } catch {
      logger.warn('slack slash command without a usable response_url')
      return
    }
    const ok = (url.protocol === 'https:' && url.hostname === 'hooks.slack.com') || (!!apiHost && url.host === apiHost)
    if (!ok) {
      logger.warn('slack response_url refused', { host: url.host })
      return
    }
    const res = await (opts.fetch ?? fetch)(url.toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ response_type: 'ephemeral', ...message }),
    })
    if (!res.ok) logger.warn('slack response_url answered an error', { status: res.status })
  }

  const slashCommand = (form: URLSearchParams): WebhookResult => {
    const user = form.get('user_id')
    if (!user) return json(400, { error: 'invalid_command' })
    const command = form.get('command') || opts.command || '/vegan'
    const cmd = parseCommand(form.get('text') ?? '')
    const responseUrl = form.get('response_url')
    logger.debug('slack slash command', { command, kind: cmd.kind })
    if (cmd.kind === 'ask') {
      const text = cmd.text
      const triggerId = form.get('trigger_id')
      const teamId = form.get('team_id')
      return {
        ...json(200, { response_type: 'ephemeral', text: "Got it: I'll answer in our DM." }),
        after: async () => {
          // The ask opens a DM: what they asked, posted by the app, is where the answer goes.
          const shown = text.length > SLACK_MAX_TEXT ? `${text.slice(0, SLACK_MAX_TEXT)}…` : text
          const dm = await directMessage(user, { text: `<@${user}> asked with ${command}:\n>${shown.replace(/\n/g, '\n>')}` })
          return [
            {
              source: SLACK_SOURCE,
              type: 'message.direct',
              dedupeKey: `slack:cmd:${triggerId || `${dm.channel}:${dm.ts}`}`,
              subject: subjectFor(dm.channel, dm.ts),
              actor: { system: SLACK_SYSTEM, id: user },
              text: `Slack DM ${user} (asked with ${command}): ${shown}`,
              payload: {
                ...(teamId ? { team_id: teamId } : {}),
                channel: dm.channel,
                channel_type: 'im',
                user,
                text,
                ts: dm.ts,
                via: 'slash_command',
                command,
              },
            },
          ]
        },
      }
    }
    return {
      status: 200,
      body: '',
      events: [],
      after: async () => {
        const data = opts.surfaces?.home ? await opts.surfaces.home(user) : null
        if (cmd.kind === 'help') await respond(responseUrl, commandHelp(data?.employee, command))
        else if (!data) await respond(responseUrl, { text: "Your requests aren't available right now: try again in a minute." })
        else await respond(responseUrl, commandStatus(data.requests, await conversationLink()))
        return []
      },
    }
  }

  const resolveUser = async (externalId: string): Promise<ExternalUser | null> => {
    try {
      const r = await client.call('users.info', { user: externalId }, {})
      const u = (r.user ?? {}) as {
        id?: string
        name?: string
        real_name?: string
        is_bot?: boolean
        is_restricted?: boolean
        is_ultra_restricted?: boolean
        is_stranger?: boolean
        profile?: SlackProfile
      }
      const id = u.id ?? externalId
      const name = u.real_name || u.profile?.real_name
      const display = u.profile?.display_name || undefined
      const email = u.profile?.email
      // Slackbot isn't flagged `is_bot`, but it's no person either.
      const bot = u.is_bot === true || id === 'USLACKBOT'
      // Guests (restricted, ultra-restricted) and people from another organisation (Slack Connect) aren't the company.
      const outside = u.is_stranger === true ? 'external' : u.is_restricted || u.is_ultra_restricted ? 'guest' : undefined
      const avatarUrl = bot ? undefined : slackAvatarUrl(u.profile)
      return {
        handle: { system: SLACK_SYSTEM, id },
        ...(email ? { email } : {}),
        ...(name ? { name } : {}),
        ...(display && display !== name ? { displayName: display } : {}),
        ...(bot ? { bot: true } : {}),
        ...(outside ? { outside } : {}),
        ...(avatarUrl ? { avatarUrl } : {}),
      }
    } catch (err) {
      if (slackErrorCode(err) === 'user_not_found') return null
      throw err
    }
  }

  const fileDeps = {
    client,
    token: opts.secrets.botToken,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(apiHost ? { allowHost: (host: string) => host === apiHost } : {}),
  }
  // The conversation in Slack's web client, app.slack.com/client/<team>/<channel>, with the thread open when there is
  // one (…/thread/<channel>-<ts>): it opens in the browser and the app alike. Slack's own permalinks (archives/…)
  // didn't open reliably. Without the thread, every thread of a DM linked to the same place.
  const permalink: SlackIntegration['permalink'] = async (channel, ts) => {
    const { teamId } = await ownIdentity()
    if (!teamId) throw new Error('slack: the workspace id is unknown (auth.test failed)')
    if (!/^[A-Z0-9]+$/.test(channel)) throw new Error(`slack: not a channel id: ${channel}`)
    const base = `https://app.slack.com/client/${teamId}/${channel}`
    return ts && /^\d+\.\d+$/.test(ts) ? `${base}/thread/${channel}-${ts}` : base
  }

  // What searches read, shared by every connection to this instance (one bot token).
  const search = searchCache()

  const downloadFile: SlackIntegration['downloadFile'] = (fileId, o) => downloadSlackFile(fileDeps, fileId, o)
  const uploadFile: SlackIntegration['uploadFile'] = (input, o) => uploadSlackFile(fileDeps, input, o)

  return {
    name: 'slack',
    createMcpServer: () => createSlackMcpServer(client, logger, clock, search),
    handleWebhook,
    resolveUser,
    downloadFile,
    uploadFile,
    permalink,
    channelName,
    publishHome,
    channelMembers,
    directMessage,
  }
}

/** Fields of `app_home_opened` and `link_shared` events beyond a message's. */
interface SurfaceEventFields {
  type?: string
  tab?: string
  message_ts?: string
  source?: string
  links?: { url?: string; domain?: string }[]
}

interface SlackProfile {
  email?: string
  real_name?: string
  display_name?: string
  image_72?: string
  image_192?: string
  is_custom_image?: boolean
}

/** Hosts Slack serves profile pictures from (`avatars.slack-edge.com`, `ca.slack-edge.com` on Enterprise Grid). */
const SLACK_AVATAR_HOST = /(^|\.)slack-edge\.com$/

/**
 * The picture a user chose in their Slack profile (`image_192`, else `image_72`): an https URL on Slack's
 * image CDN. Slack's default, generated avatars (`is_custom_image` false, or a Gravatar URL falling back to
 * one) aren't anybody's picture, so they're left out, and the UI shows initials instead.
 */
export function slackAvatarUrl(profile: SlackProfile | undefined): string | undefined {
  if (!profile || profile.is_custom_image === false) return undefined
  for (const raw of [profile.image_192, profile.image_72]) {
    if (typeof raw !== 'string' || !raw) continue
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      continue
    }
    if (url.protocol === 'https:' && SLACK_AVATAR_HOST.test(url.hostname)) return url.toString()
  }
  return undefined
}
