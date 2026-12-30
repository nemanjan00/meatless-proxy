/**
 * The first-party integrations through the composition root: per-employee
 * instances and secrets, tools, webhooks in, actor mapping, and the
 * integration policies. The Slack, Linear, GitLab, GitHub and Telegram APIs are faked with a
 * `fetch` stub that records every call (and the token it carried).
 */
import { createHmac } from 'node:crypto'
import { type Json, MpError, silentLogger, systemClock } from '@mp/core'
import { encodeContent, solidPng } from '@mp/files'
import { callTools, type ModelRequest, reply, type ScriptResult } from '@mp/model'
import { CRASH_NOTICE, REFUSAL_NOTICE } from '@mp/stdlib'
import type { ToolContext } from '@mp/tools'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createRateLimiter } from '../src/http/webhooks.ts'
import { slackChat, telegramChat } from '../src/integrations/chat.ts'
import { closingReason, mergeRequestSubject, needsExternalReply, pullRequestSubject } from '../src/integrations/index.ts'
import { dmFollowSubject } from '../src/integrations/policies.ts'
import { type TestApp, testApp, until } from './helpers.ts'
import { type Backend, memoryBackend, quiet, realBackend } from './scenarios.ts'

// ─── Fake APIs ────────────────────────────────────────────────────────────────

interface ApiCall {
  system: 'slack' | 'linear' | 'gitlab' | 'github' | 'telegram'
  method: string
  path: string
  /** The credential the call carried: Slack's bearer token, Linear's key, GitLab's PRIVATE-TOKEN, GitHub's bearer token. */
  token: string | null
  body: any
}

const SLACK_API = 'https://slack.test/api'
const LINEAR_API = 'https://linear.test/graphql'
const GITLAB_URL = 'https://gitlab.test'
const GITHUB_URL = 'https://github.test'
const TELEGRAM_API = 'https://telegram.test'
/** Meatless's Telegram bot: its token (the bot id before the colon) and a group it's in. */
const TG_TOKEN = '777001:TESTmeatless'
const TG_BOT_ID = 777001
const TG_GROUP = -1000000000001

function fakeApis() {
  const calls: ApiCall[] = []
  const json = (value: unknown, status = 200) =>
    new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
  const slackUsers: Record<string, { id: string; real_name: string; profile: { email?: string } }> = {}
  const gitlabUsers: Record<string, { id: number; username: string; name: string; public_email?: string }> = {}
  const githubUsers: Record<string, { id: number; login: string; name: string; email?: string }> = {}
  const slackFiles: Record<string, { name: string; mimetype: string; bytes: Uint8Array }> = {}
  /** Files shared with upload_file, by id: getUploadURLExternal, the POSTed bytes, completeUploadExternal. */
  const slackUploads: Record<string, { filename: string; length: number; bytes?: Uint8Array; complete?: any }> = {}
  /** How the fake app is set up: without files:write, or handing out an upload URL elsewhere. */
  const slackApp: { noFilesWrite?: boolean; uploadUrl?: string } = {}
  let ts = 1_700_000_100
  let uploadId = 1
  /** Files Telegram serves, by file id; and the next message id it hands out. */
  const telegramFiles: Record<string, { path: string; bytes: Uint8Array }> = {}
  let tgMessage = 500

  const fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    const headers = new Headers(init.headers)
    const raw = typeof init.body === 'string' ? init.body : ''
    const type = headers.get('content-type') ?? ''
    const body = type.includes('json') && raw ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw))
    const method = (init.method ?? 'GET').toUpperCase()

    if (url.origin === new URL(SLACK_API).origin && url.pathname.startsWith('/upload/v1/')) {
      calls.push({ system: 'slack', method, path: url.pathname, token: headers.get('authorization'), body: null })
      const u = slackUploads[url.pathname.split('/').pop()!]
      if (!u) return new Response('not found', { status: 404 })
      u.bytes = new Uint8Array(init.body as Uint8Array)
      return new Response(`OK - ${u.bytes.byteLength}`, { status: 200 })
    }
    if (url.origin !== new URL(SLACK_API).origin && url.pathname.startsWith('/upload/')) {
      calls.push({ system: 'slack', method, path: url.href, token: headers.get('authorization'), body: null })
      return new Response('OK', { status: 200 })
    }
    if (url.origin === new URL(SLACK_API).origin && url.pathname.startsWith('/files-pri/')) {
      calls.push({ system: 'slack', method, path: url.pathname, token: headers.get('authorization'), body: null })
      const f = slackFiles[url.pathname.split('/')[2]!.replace('T1-', '')]
      if (!f) return new Response('not found', { status: 404 })
      return new Response(Buffer.from(f.bytes), { status: 200, headers: { 'content-type': f.mimetype } })
    }
    if (url.origin === new URL(SLACK_API).origin) {
      const name = url.pathname.replace(/^\/api\//, '')
      calls.push({ system: 'slack', method, path: name, token: headers.get('authorization'), body })
      switch (name) {
        case 'auth.test':
          return json({ ok: true, user_id: 'UBOT', bot_id: 'BBOT', team_id: 'T0TEST0001' })
        case 'conversations.info':
          return json({ ok: true, channel: { id: body.channel, name: 'general' } })
        case 'users.info': {
          const u = slackUsers[body.user]
          return u ? json({ ok: true, user: u }) : json({ ok: false, error: 'user_not_found' })
        }
        case 'chat.postMessage':
          return json({ ok: true, channel: body.channel, ts: `${ts++}.000100` })
        case 'reactions.add':
        case 'chat.update':
          return json({ ok: true, channel: body.channel, ts: body.ts })
        case 'files.info': {
          const f = slackFiles[body.file]
          if (!f) return json({ ok: false, error: 'file_not_found' })
          const download = `${new URL(SLACK_API).origin}/files-pri/T1-${body.file}/download/${encodeURIComponent(f.name)}`
          return json({
            ok: true,
            file: {
              id: body.file,
              name: f.name,
              mimetype: f.mimetype,
              size: f.bytes.byteLength,
              mode: 'hosted',
              url_private_download: download,
            },
          })
        }
        case 'chat.getPermalink':
          if (body.channel === 'C404') return json({ ok: false, error: 'channel_not_found' })
          return json({
            ok: true,
            channel: body.channel,
            permalink: `https://example.slack.com/archives/${body.channel}/p${String(body.message_ts).replace('.', '')}`,
          })
        case 'chat.postEphemeral':
          return json({ ok: true, message_ts: `${ts++}.000200` })
        case 'files.getUploadURLExternal': {
          if (slackApp.noFilesWrite) return json({ ok: false, error: 'missing_scope', needed: 'files:write' })
          const id = `FUP${uploadId++}`
          slackUploads[id] = { filename: body.filename, length: Number(body.length) }
          return json({ ok: true, upload_url: slackApp.uploadUrl ?? `${new URL(SLACK_API).origin}/upload/v1/${id}`, file_id: id })
        }
        case 'files.completeUploadExternal': {
          const [f] = body.files as { id: string; title: string }[]
          const u = slackUploads[f!.id]
          if (!u?.bytes) return json({ ok: false, error: 'file_not_found' })
          u.complete = body
          return json({
            ok: true,
            files: [{ id: f!.id, title: f!.title, permalink: `https://example.slack.com/files/UBOT/${f!.id}` }],
          })
        }
        default:
          return json({ ok: false, error: 'unknown_method' })
      }
    }
    if (url.origin === TELEGRAM_API) {
      const file = /^\/file\/bot([^/]+)\/(.+)$/.exec(url.pathname)
      if (file) {
        calls.push({ system: 'telegram', method, path: 'download', token: file[1]!, body: { path: file[2] } })
        const f = Object.values(telegramFiles).find((x) => x.path === file[2])
        return f ? new Response(Buffer.from(f.bytes), { status: 200 }) : new Response('Not Found', { status: 404 })
      }
      const [, token, name] = /^\/bot([^/]+)\/(\w+)$/.exec(url.pathname) ?? []
      let tgBody: Record<string, any> = body
      if (init.body instanceof FormData) {
        tgBody = {}
        for (const [k, v] of init.body.entries()) tgBody[k] = typeof v === 'string' ? v : { file: (v as File).name, size: v.size }
      }
      calls.push({ system: 'telegram', method, path: name ?? url.pathname, token: token ?? null, body: tgBody })
      const ok = (result: unknown) => json({ ok: true, result })
      const chat = (id: unknown) =>
        Number(id) > 0
          ? { id: Number(id), type: 'private', first_name: 'Ana' }
          : { id: Number(id), type: 'supergroup', title: 'Ops' }
      switch (name) {
        case 'getMe':
          return ok({ id: TG_BOT_ID, is_bot: true, first_name: 'Meatless', username: 'meatless_bot' })
        case 'sendMessage':
        case 'sendPhoto':
        case 'sendDocument':
          return ok({
            message_id: tgMessage++,
            chat: chat(tgBody.chat_id),
            from: { id: TG_BOT_ID, is_bot: true, first_name: 'Meatless' },
            text: tgBody.text,
          })
        case 'setMessageReaction':
          return ok(true)
        case 'getFile': {
          const f = telegramFiles[tgBody.file_id]
          return f
            ? ok({
                file_id: tgBody.file_id,
                file_unique_id: `U${tgBody.file_id}`,
                file_size: f.bytes.byteLength,
                file_path: f.path,
              })
            : json({ ok: false, error_code: 400, description: 'Bad Request: invalid file_id' }, 400)
        }
        default:
          return json({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }, 400)
      }
    }
    if (url.origin === new URL(LINEAR_API).origin) {
      calls.push({ system: 'linear', method, path: url.pathname, token: headers.get('authorization'), body })
      const q = String(body.query ?? '')
      if (q.includes('viewer'))
        return json({
          data: {
            viewer: {
              id: 'lin-user',
              name: 'Bot',
              displayName: 'bot',
              email: 'bot@example.com',
              admin: false,
              organization: { id: 'org', name: 'Acme', urlKey: 'acme' },
            },
          },
        })
      if (q.includes('user(id')) return json({ data: { user: null } })
      return json({ data: {} })
    }
    if (url.origin === GITLAB_URL) {
      const path = url.pathname.replace(/^\/api\/v4/, '')
      calls.push({ system: 'gitlab', method, path, token: headers.get('private-token'), body })
      if (method === 'GET' && path === '/users') {
        const u = gitlabUsers[url.searchParams.get('username') ?? '']
        return json(u ? [{ id: u.id, username: u.username }] : [])
      }
      const byId = /^\/users\/(\d+)$/.exec(path)
      if (method === 'GET' && byId) {
        const u = Object.values(gitlabUsers).find((x) => String(x.id) === byId[1])
        return u ? json(u) : json({ message: '404 Not found' }, 404)
      }
      const mr = /^\/projects\/([^/]+)\/merge_requests$/.exec(path)
      if (method === 'POST' && mr) {
        const project = decodeURIComponent(mr[1]!)
        return json(
          {
            iid: 7,
            project_id: 42,
            title: body.title,
            state: 'opened',
            source_branch: body.source_branch,
            target_branch: body.target_branch,
            web_url: `${GITLAB_URL}/${project}/-/merge_requests/7`,
          },
          201,
        )
      }
      return json({ message: '404 Not found' }, 404)
    }
    if (url.origin === GITHUB_URL) {
      const path = url.pathname.replace(/^\/api\/v3/, '')
      calls.push({ system: 'github', method, path, token: headers.get('authorization'), body })
      const user = /^\/users\/([^/]+)$/.exec(path)
      if (method === 'GET' && user) {
        const u = githubUsers[user[1]!]
        return u ? json({ ...u, type: 'User' }) : json({ message: 'Not Found' }, 404)
      }
      const pulls = /^\/repos\/([^/]+\/[^/]+)\/pulls$/.exec(path)
      if (method === 'POST' && pulls)
        return json(
          {
            number: 7,
            title: body.title,
            state: 'open',
            head: { ref: body.head },
            base: { ref: body.base, repo: { full_name: pulls[1] } },
            html_url: `${GITHUB_URL}/${pulls[1]}/pull/7`,
          },
          201,
        )
      return json({ message: 'Not Found' }, 404)
    }
    throw new Error(`unexpected fetch ${url.href}`)
  }) as typeof globalThis.fetch

  return {
    fetch,
    calls,
    slackUsers,
    gitlabUsers,
    githubUsers,
    slackFiles,
    slackUploads,
    slackApp,
    telegramFiles,
    reset: () => calls.splice(0),
  }
}

// ─── Webhook helpers ─────────────────────────────────────────────────────────

const SLACK_SECRET_A = 'slack-signing-secret-a'
const LINEAR_SECRET = 'linear-webhook-secret'
const GITLAB_SECRET = 'gitlab-webhook-secret'
const GITHUB_SECRET = 'github-webhook-secret'
const TELEGRAM_SECRET = 'telegram-webhook-secret'

/** A Telegram update as the Bot API posts it to the webhook, with its secret token. */
function telegramRequest(update: unknown, secret = TELEGRAM_SECRET) {
  return {
    body: JSON.stringify(update),
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
  }
}

const TG_ANA = { id: 1001, is_bot: false, first_name: 'Ana', username: 'ana_tg' }
let tgUpdate = 9000
const tgMessage = (text: string, o: { chat?: Record<string, unknown>; message_id?: number; reply_to?: number } = {}) => ({
  update_id: tgUpdate++,
  message: {
    message_id: o.message_id ?? 10,
    date: 1_700_000_000,
    chat: o.chat ?? { id: TG_GROUP, type: 'supergroup', title: 'Ops' },
    from: TG_ANA,
    text,
    ...(o.reply_to !== undefined
      ? {
          reply_to_message: {
            message_id: o.reply_to,
            chat: o.chat ?? { id: TG_GROUP, type: 'supergroup' },
            from: TG_ANA,
            text: 'earlier',
          },
        }
      : {}),
  },
})

function slackRequest(secret: string, envelope: unknown, badSignature = false) {
  const body = JSON.stringify(envelope)
  const ts = Math.floor(Date.now() / 1000)
  const sig = `v0=${createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`
  return {
    body,
    headers: {
      'content-type': 'application/json',
      'x-slack-request-timestamp': String(ts),
      'x-slack-signature': badSignature ? `v0=${'0'.repeat(64)}` : sig,
    },
  }
}

/** An interactivity request: form-encoded `payload=`, signed like the Events API. */
function slackForm(secret: string, payload: unknown) {
  const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`
  const ts = Math.floor(Date.now() / 1000)
  return {
    body,
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-slack-request-timestamp': String(ts),
      'x-slack-signature': `v0=${createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`,
    },
  }
}

const mention = (eventId: string, user: string, text: string, ts: string) => ({
  type: 'event_callback',
  event_id: eventId,
  api_app_id: 'AAPP',
  team_id: 'T1',
  authorizations: [{ user_id: 'UBOT', is_bot: true }],
  event: { type: 'app_mention', channel: 'C1', user, text, ts },
})

function linearRequest(payload: Record<string, unknown>, delivery: string) {
  const body = JSON.stringify({ ...payload, webhookTimestamp: Date.now() })
  return {
    body,
    headers: {
      'content-type': 'application/json',
      'linear-delivery': delivery,
      'linear-signature': createHmac('sha256', LINEAR_SECRET).update(body).digest('hex'),
    },
  }
}

function gitlabRequest(payload: unknown, uuid: string, token = GITLAB_SECRET) {
  return {
    body: JSON.stringify(payload),
    headers: {
      'content-type': 'application/json',
      'x-gitlab-token': token,
      'x-gitlab-event-uuid': uuid,
      'x-gitlab-event': 'Hook',
    },
  }
}

function githubRequest(event: string, payload: unknown, delivery: string, secret = GITHUB_SECRET) {
  const body = JSON.stringify(payload)
  return {
    body,
    headers: {
      'content-type': 'application/json',
      'x-github-event': event,
      'x-github-delivery': delivery,
      'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
    },
  }
}

const githubIssue = (number: number, login: string) => ({
  action: 'opened',
  sender: { login },
  repository: { id: 1, full_name: 'acme/app' },
  issue: { number, title: 'Rounding bug', state: 'open', body: 'Totals are off', assignees: [{ login: 'bot' }] },
})

const githubMerge = (number: number) => ({
  action: 'closed',
  sender: { login: 'maintainer' },
  repository: { id: 1, full_name: 'acme/app' },
  pull_request: {
    number,
    title: 'Fix rounding',
    state: 'closed',
    merged: true,
    head: { ref: 'mp/rounding' },
    base: { ref: 'main' },
  },
})

const gitlabIssue = (iid: number, username: string) => ({
  object_kind: 'issue',
  user: { username },
  project: { path_with_namespace: 'acme/app' },
  object_attributes: { iid, title: 'Rounding bug', action: 'open', state: 'opened', description: 'Totals are off' },
  assignees: [{ username: 'bot' }],
})

const gitlabMerge = (iid: number) => ({
  object_kind: 'merge_request',
  user: { username: 'maintainer' },
  project: { path_with_namespace: 'acme/app' },
  object_attributes: { iid, title: 'Fix rounding', action: 'merge', state: 'merged' },
})

// ─── Script helpers ──────────────────────────────────────────────────────────

type Msg = ModelRequest['messages'][number]
const lastMsg = (req: ModelRequest): Msg => req.messages.at(-1)!
const lastUser = (req: ModelRequest) => [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? ''
const lastToolName = (req: ModelRequest): string | undefined => {
  const last = lastMsg(req)
  if (last.role !== 'tool') return undefined
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const call = req.messages[i]!.tool_calls?.find((c) => c.id === last.tool_call_id)
    if (call) return call.function.name.replace(/__/g, '.')
  }
  return undefined
}

const ASK_ARGS = {
  channel: 'C1',
  thread_ts: '1700000050.000100',
  text: 'Which environment?',
  fields: [
    {
      id: 'env',
      label: 'Environment',
      type: 'select',
      options: [
        { value: 'prod', label: 'Production' },
        { value: 'stg', label: 'Staging' },
      ],
    },
    { id: 'note', label: 'Note', type: 'text', optional: true },
  ],
}

/** The scripted employee: acts on each integration's event with that integration's tools. */
const script = async (req: ModelRequest): Promise<ScriptResult> => {
  const tool = lastToolName(req)
  if (tool === 'mcp.slack.reply' && lastUser(req).includes('please crash')) throw new Error('invalid input syntax for type json')
  // Asks with a form, then waits in the same run for the answer.
  if (tool === 'mcp.slack.ask') return callTools([{ name: 'sessions.wait', args: { delivery: true } }])
  if (!tool && lastUser(req).includes('interaction.answered')) return reply('Deploying to Production.')
  if (!tool && lastUser(req).includes('please ask')) return callTools([{ name: 'mcp.slack.ask', args: ASK_ARGS }])
  if (tool === 'mcp.slack.react') return reply('Hello Ana, looking into it.')
  if (tool === 'mcp.linear.viewer') return reply('Took PAY-1.')
  if (tool === 'mcp.gitlab.create_merge_request') return reply('Opened the MR.')
  if (tool === 'mcp.github.create_pull_request') return reply('Opened the PR.')
  if (tool === 'mcp.slack.upload_file' || tool === 'mcp.telegram.upload_file') return reply('Here is the chart.')
  if (tool) return reply('done')
  const text = lastUser(req)
  if (text.includes('merge request merged') || text.includes('pull request merged') || text.includes('moved to Done'))
    return reply('NO_REPLY')
  // Says "on it" in the thread, then the harness fails mid-work (live: a write the database refused).
  if (text.includes('integration:slack') && text.includes('please crash'))
    return callTools([{ name: 'mcp.slack.reply', args: { channel: 'C1', thread_ts: '1700000030.000100', text: 'On it.' } }])
  // The model's safety filter declines the request (live: a refusal event in the stream).
  if (text.includes('integration:slack') && text.includes('please refuse'))
    throw new MpError('model_refusal', 'model stream error: claude refusal (test)')
  if (text.includes('integration:slack') && text.includes('please react'))
    return callTools([{ name: 'mcp.slack.react', args: { channel: 'C1', ts: '1700000000.000100', name: 'eyes' } }])
  // A router that ends with its decision and no answer (live: "Logged." was posted in Slack).
  if (text.includes('integration:slack') && text.includes('just log it')) return reply('Logged.')
  // Shares a chart in the thread and ends with a text that must not be posted as well.
  if (text.includes('integration:slack') && text.includes('please share the chart'))
    return callTools([
      { name: 'mcp.slack.upload_file', args: { path: '/charts/q3.png', channel: 'C1', thread_ts: '1700000003.000100' } },
    ])
  if (text.includes('integration:slack')) return reply('NO_REPLY')
  if (text.includes('integration:telegram') && text.includes('share the chart'))
    return callTools([
      { name: 'mcp.telegram.upload_file', args: { path: '/charts/q3.png', chat_id: TG_GROUP, reply_to_message_id: 12 } },
    ])
  if (text.includes('integration:telegram') && text.includes('hello')) return reply('Hi Ana, **on it**.')
  if (text.includes('integration:telegram')) return reply('NO_REPLY')
  if (text.includes('integration:linear')) return callTools([{ name: 'mcp.linear.viewer', args: {} }])
  if (text.includes('integration:github'))
    return callTools([
      {
        name: 'mcp.github.create_pull_request',
        args: { repo: 'acme/app', head_branch: 'mp/rounding', base_branch: 'main', title: 'Fix rounding' },
      },
    ])
  if (text.includes('integration:gitlab'))
    return callTools([
      {
        name: 'mcp.gitlab.create_merge_request',
        args: { project: 'acme/app', source_branch: 'mp/rounding', target_branch: 'main', title: 'Fix rounding' },
      },
    ])
  return reply('NO_REPLY')
}

const toolCtx = (employeeId: string): ToolContext => ({
  employeeId,
  sessionId: 'ses_test',
  runId: 'run_test',
  callId: 'call_test',
  idempotencyKey: 'run_test:1:call_test',
  secrets: {},
  signal: new AbortController().signal,
  logger: silentLogger,
  clock: systemClock,
  emit() {},
})

// ─── Suite ───────────────────────────────────────────────────────────────────

function integrationSuite(backend: Backend) {
  let t: TestApp
  let cleanup: () => Promise<void>
  const api = fakeApis()
  let meatless: string
  let kai: string
  let ana: string

  const post = async (path: string, r: { body: string; headers: Record<string, string> }) => {
    const res = await t.a.app.request(path, { method: 'POST', body: r.body, headers: r.headers })
    await t.a.services.integrations!.idle()
    return { status: res.status, text: await res.text() }
  }
  const settle = async () => {
    await t.a.services.integrations!.idle()
    await quiet(t)
  }

  beforeAll(async () => {
    const b = await backend.make()
    cleanup = b.cleanup
    t = await testApp({
      script,
      env: b.env,
      overrides: {
        integrations: {
          fetch: api.fetch,
          baseUrls: { slack: SLACK_API, linear: LINEAR_API, gitlab: GITLAB_URL, github: GITHUB_URL, telegram: TELEGRAM_API },
        },
      },
    })
    const s = t.a.services
    meatless = (await s.directory.employees.byHandle('meatless'))!.id
    kai = (await s.directory.employees.create({ name: 'Kai', toolAllow: ['**'] })).id
    // Ana's Telegram handle is her username, as an admin would type it: her numeric id is learned from her first message.
    ana = (
      await s.directory.contacts.create({
        name: 'Ana',
        kind: 'person',
        handles: [
          { system: 'slack', id: 'U_ANA' },
          { system: 'telegram', id: 'ana_tg' },
        ],
      })
    ).id
    const emp = (id: string) => ({ type: 'employee' as const, id })
    await s.secrets.set('SLACK_BOT_TOKEN', 'xoxb-meatless', emp(meatless))
    await s.secrets.set('SLACK_SIGNING_SECRET', SLACK_SECRET_A, emp(meatless))
    await s.secrets.set('LINEAR_API_KEY', 'lin_api_meatless', emp(meatless))
    await s.secrets.set('LINEAR_WEBHOOK_SECRET', LINEAR_SECRET, emp(meatless))
    // GitLab: tokens per employee, the webhook secret deployment-wide (a group hook).
    await s.secrets.set('GITLAB_TOKEN', 'glpat-meatless', emp(meatless))
    await s.secrets.set('GITLAB_TOKEN', 'glpat-kai', emp(kai))
    await s.secrets.set('GITLAB_WEBHOOK_SECRET', GITLAB_SECRET, { type: 'global' })
    // GitHub: Meatless's token, the webhook secret deployment-wide (an organization hook).
    await s.secrets.set('GITHUB_TOKEN', 'ghp-meatless', emp(meatless))
    await s.secrets.set('GITHUB_WEBHOOK_SECRET', GITHUB_SECRET, { type: 'global' })
    // Telegram: Meatless's own bot.
    await s.secrets.set('TELEGRAM_BOT_TOKEN', TG_TOKEN, emp(meatless))
    await s.secrets.set('TELEGRAM_WEBHOOK_SECRET', TELEGRAM_SECRET, emp(meatless))

    await s.events.triggers.create({
      name: 'Slack: mentions and DMs',
      employeeId: meatless,
      match: { source: 'integration:slack', filter: { type: { $in: ['message.mentioned', 'message.direct'] } } },
      target: { type: 'router' },
      fork: true,
      mode: 'continuing',
    })
    await s.events.triggers.create({
      name: 'Telegram: mentions and DMs',
      employeeId: meatless,
      match: { source: 'integration:telegram', filter: { type: { $in: ['message.mentioned', 'message.direct'] } } },
      target: { type: 'router' },
      fork: true,
      mode: 'continuing',
    })
    await s.events.triggers.create({
      name: 'Linear: assigned to Meatless',
      employeeId: meatless,
      match: { source: 'integration:linear', type: 'issue.assigned', where: { 'payload.assignee.id': 'lin-meatless' } },
      target: { type: 'router' },
      fork: true,
      mode: 'continuing',
    })
    await s.events.triggers.create({
      name: 'GitHub: new issues',
      employeeId: meatless,
      match: { source: 'integration:github', type: 'issue.opened' },
      target: { type: 'router' },
      fork: true,
      mode: 'continuing',
    })
    await s.events.triggers.create({
      name: 'GitLab: new issues',
      employeeId: meatless,
      match: { source: 'integration:gitlab', type: 'issue.opened' },
      target: { type: 'router' },
      fork: true,
      mode: 'continuing',
    })
  }, 30_000)

  afterAll(async () => {
    await t?.close().catch(() => {})
    await cleanup?.().catch(() => {})
  })

  it('registers every integration tool once, with the effect classes of the tables', () => {
    const s = t.a.services
    const names = s.integrations!.toolNames
    expect(names).toContain('mcp.slack.reply')
    expect(names).toContain('mcp.linear.create_issue')
    expect(names).toContain('mcp.gitlab.create_merge_request')
    expect(names.filter((n) => n === 'mcp.slack.reply')).toHaveLength(1)
    const effect = (n: string) => s.tools.get(n)!.def.effect
    expect(effect('mcp.slack.read_thread')).toBe('read')
    expect(effect('mcp.slack.post_message')).toBe('non_idempotent')
    expect(effect('mcp.slack.react')).toBe('idempotent')
    expect(effect('mcp.linear.update_issue')).toBe('idempotent')
    expect(effect('mcp.linear.comment')).toBe('non_idempotent')
    expect(effect('mcp.gitlab.update_merge_request')).toBe('idempotent')
    expect(effect('mcp.gitlab.create_merge_request')).toBe('non_idempotent')
    expect(effect('mcp.gitlab.pipeline_status')).toBe('read')
    // Nothing that merges.
    expect(names.some((n) => /merge_merge|approve|accept/.test(n))).toBe(false)
    // The bootstrap employee allows everything, so its router context has them.
    expect(s.tools.isAllowed('mcp.slack.reply', { allow: ['**'], deny: [] })).toBe(true)
  })

  it("offers an integration's tools only to employees with its token", async () => {
    const s = t.a.services
    const deny = async (id: string) => [...(await s.toolListsFor(id)).deny, ...(await s.integrations!.hiddenToolsFor(id))]
    // Meatless has every token but a WhatsApp number; Kai only GitLab's.
    expect((await deny(meatless)).filter((p) => p.startsWith('mcp.'))).toEqual(['mcp.whatsapp.*'])
    expect(await deny(kai)).toEqual(
      expect.arrayContaining(['mcp.slack.*', 'mcp.linear.*', 'mcp.github.*', 'mcp.telegram.*', 'mcp.whatsapp.*']),
    )
    expect(await deny(kai)).not.toContain('mcp.gitlab.*')
    const lists = { ...(await s.toolListsFor(kai)), deny: await deny(kai) }
    expect(s.tools.isAllowed('mcp.slack.post_message', lists)).toBe(false)
    expect(s.tools.isAllowed('mcp.gitlab.get_project', lists)).toBe(true)
  })

  it('slack end to end: a signed mention is routed to the router, the tool acts with the right bot, and the answer goes back out', async () => {
    const s = t.a.services
    api.reset()
    const r = await post(
      '/webhooks/slack/meatless',
      slackRequest(SLACK_SECRET_A, mention('Ev1', 'U_ANA', '<@UBOT> please react', '1700000000.000100')),
    )
    expect(r.status).toBe(200)
    await settle()

    const [event] = await s.rawEvents.query({ source: 'integration:slack' })
    expect(event!.data).toMatchObject({
      type: 'message.mentioned',
      employeeId: meatless,
      actorContactId: ana,
      subject: { system: 'slack', id: 'C1/1700000000.000100' },
    })
    expect(event!.data.text).toContain('please react')
    // Routed through the trigger to a fork of the router context.
    const runs = await s.sessions.runs({ state: ['completed'] })
    const run = runs.find((x) => x.data.cause.eventId === event!.id)!
    expect(run).toBeTruthy()
    const session = await s.sessions.require(run.data.sessionId)
    expect(session.data.parent?.sessionId).toBe(await s.routerSessionFor(meatless))

    // The instant "on it": the bot reacted :eyes: as soon as the mention set work going.
    // (the scripted model then reacts too: two reactions, the harness's first).
    const reactions = api.calls.filter((c) => c.path === 'reactions.add')
    expect(reactions).toHaveLength(2)
    expect(reactions[0]!.body).toMatchObject({ name: 'eyes' })
    const react = reactions.at(-1)!
    expect(react.token).toBe('Bearer xoxb-meatless')
    expect(react.body).toMatchObject({ channel: 'C1', timestamp: '1700000000.000100', name: 'eyes' })
    // The final text went back to the thread, as the same bot.
    const posted = await until(() => api.calls.find((c) => c.path === 'chat.postMessage'), 'the reply')
    expect(posted.token).toBe('Bearer xoxb-meatless')
    expect(posted.body).toMatchObject({ channel: 'C1', thread_ts: '1700000000.000100', text: 'Hello Ana, looking into it.' })
    // And the session follows the thread from now on.
    const subs = await s.events.subscriptions.forSubject({ system: 'slack', id: 'C1/1700000000.000100' })
    expect(subs.map((x) => x.data.sessionId)).toEqual([session.id])
  })

  it('a run that crashes mid-work tells the person in their thread, even after its "on it"', async () => {
    api.reset()
    await post(
      '/webhooks/slack/meatless',
      slackRequest(SLACK_SECRET_A, mention('EvCrash1', 'U_ANA', '<@UBOT> please crash', '1700000030.000100')),
    )
    await settle()
    const posts = () => api.calls.filter((c) => c.path === 'chat.postMessage').map((c) => c.body as Record<string, unknown>)
    const notice = await until(() => posts().find((b) => b.text === CRASH_NOTICE), 'the crash notice')
    expect(notice).toMatchObject({ channel: 'C1', thread_ts: '1700000030.000100' })
    expect(posts().map((b) => b.text)).toEqual(['On it.', CRASH_NOTICE])
    const [failed] = await t.a.services.sessions.runs({ state: ['failed'] })
    expect(failed!.data.result).toMatchObject({ crashed: true, error: 'invalid input syntax for type json' })
  })

  it('a run the model refuses tells the person so in their thread, not to just ask again', async () => {
    api.reset()
    await post(
      '/webhooks/slack/meatless',
      slackRequest(SLACK_SECRET_A, mention('EvRefuse1', 'U_ANA', '<@UBOT> please refuse', '1700000031.000100')),
    )
    await settle()
    const posts = () => api.calls.filter((c) => c.path === 'chat.postMessage').map((c) => c.body as Record<string, unknown>)
    const notice = await until(() => posts().find((b) => b.text === REFUSAL_NOTICE), 'the refusal notice')
    expect(notice).toMatchObject({ channel: 'C1', thread_ts: '1700000031.000100' })
    expect(posts().map((b) => b.text)).toEqual([REFUSAL_NOTICE])
  })

  it('no 👀 for an employee that turned it off, nor for a watched channel message it only reads', async () => {
    const s = t.a.services
    const reactions = () => api.calls.filter((c) => c.path === 'reactions.add').length
    /** The stored event for a Slack message, by its ts. */
    const eventFor = async (ts: string) =>
      (await s.rawEvents.query({ source: 'integration:slack' })).find(
        (e) => (e.data.payload as { ts?: string } | undefined)?.ts === ts,
      )
    try {
      await s.directory.employees.update(meatless, { ackReaction: false })
      api.reset()
      await post(
        '/webhooks/slack/meatless',
        slackRequest(SLACK_SECRET_A, mention('EvAck1', 'U_ANA', '<@UBOT> hello', '1700000020.000100')),
      )
      await settle()
      expect(await eventFor('1700000020.000100')).toBeTruthy()
      expect(reactions()).toBe(0)

      // On again, watching C1: a plain message there makes the router decide, which isn't "on it".
      await s.directory.employees.update(meatless, { ackReaction: true, watch: [{ source: 'slack', channel: 'C1' }] })
      api.reset()
      const plain = {
        type: 'event_callback',
        event_id: 'EvAck2',
        api_app_id: 'AAPP',
        team_id: 'T1',
        authorizations: [{ user_id: 'UBOT', is_bot: true }],
        event: {
          type: 'message',
          channel: 'C1',
          channel_type: 'channel',
          user: 'U_ANA',
          text: 'checkout is slow today',
          ts: '1700000021.000100',
        },
      }
      await post('/webhooks/slack/meatless', slackRequest(SLACK_SECRET_A, plain))
      await settle()
      const event = await eventFor('1700000021.000100')
      const runs = await s.sessions.runs({ sessionId: (await s.routerSessionFor(meatless))! })
      expect(runs.some((r) => r.data.cause.eventId === event!.id && r.data.cause.note === 'watch')).toBe(true)
      expect(reactions()).toBe(0)
    } finally {
      await s.directory.employees.update(meatless, { ackReaction: true, watch: [] })
    }
  })

  it('slack: a router run ending with its decision posts nothing back', async () => {
    const s = t.a.services
    api.reset()
    // As deployed: the Slack trigger runs in the router context itself (this suite forks it otherwise).
    const trigger = (await s.events.triggers.list()).find((x) => x.data.name === 'Slack: mentions and DMs')!
    await s.events.triggers.update(trigger.id, { fork: false, mode: 'ephemeral' })
    try {
      const r = await post(
        '/webhooks/slack/meatless',
        slackRequest(SLACK_SECRET_A, mention('EvLog', 'U_ANA', 'just log it', '1700000001.000200')),
      )
      expect(r.status).toBe(200)
      await settle()
      const routerId = (await s.directory.employees.require(meatless)).data.routerSessionId!
      expect((await s.sessions.require(routerId)).data.meta?.role).toBe('router')
      const runs = await s.sessions.runs({ sessionId: routerId })
      expect(runs.some((x) => x.data.result?.output === 'Logged.')).toBe(true)
      expect(api.calls.filter((c) => c.path === 'chat.postMessage')).toEqual([])
    } finally {
      await s.events.triggers.update(trigger.id, { fork: true, mode: 'continuing' })
    }
  })

  it('slack: a NO_REPLY answer posts nothing back', async () => {
    api.reset()
    const r = await post(
      '/webhooks/slack/meatless',
      slackRequest(SLACK_SECRET_A, mention('Ev2', 'U_ANA', 'thanks!', '1700000001.000100')),
    )
    expect(r.status).toBe(200)
    await settle()
    expect(api.calls.filter((c) => c.path === 'chat.postMessage')).toEqual([])
  })

  it('slack ask: a question with inputs, answered in Slack, wakes the session that asked', async () => {
    const s = t.a.services
    api.reset()
    const root = ASK_ARGS.thread_ts
    const r = await post(
      '/webhooks/slack/meatless',
      slackRequest(SLACK_SECRET_A, mention('Ev-ask', 'U_ANA', '<@UBOT> please ask', root)),
    )
    expect(r.status).toBe(200)
    await settle()

    // Posted with blocks; the model got an interaction id, not the question back.
    const posted = api.calls.find((c) => c.path === 'chat.postMessage' && c.body.blocks)!
    expect(posted.body.blocks.map((b: any) => b.type)).toEqual(['section', 'input', 'input', 'actions'])
    const [itr] = (await s.records.query<any>('interaction', { where: { channel: 'C1' } })).items
    expect(itr!.data).toMatchObject({
      employeeId: meatless,
      channel: 'C1',
      ts: expect.any(String),
      threadTs: root,
      status: 'open',
    })
    const waiting = await until(async () => {
      const [run] = await s.sessions.runs({ state: ['suspended'] })
      return run?.data.wait?.type === 'delivery' ? run : undefined
    }, 'the run waiting for the answer')
    expect(itr!.data.sessionId).toBe(waiting.data.sessionId)
    const history = await s.sessions.runHistory(waiting.id)
    const askResult = history.find((e) => e.kind === 'tool_result' && (e.content as any).name === 'mcp.slack.ask')!
    expect((askResult.content as any).output).toMatchObject({
      interactionId: itr!.id,
      ts: itr!.data.ts,
      subject: `slack:C1/${root}`,
    })
    expect((askResult.content as any).output.ask).toBeUndefined()
    // The session follows the thread.
    const subs = await s.events.subscriptions.forSubject({ system: 'slack', id: `C1/${root}` })
    expect(subs.map((x) => x.data.sessionId)).toContain(waiting.data.sessionId)

    // Ana picks Production and presses Submit.
    const click = (user: string) => ({
      type: 'block_actions',
      api_app_id: 'AAPP',
      user: { id: user },
      container: { type: 'message', message_ts: itr!.data.ts, channel_id: 'C1', is_ephemeral: false },
      channel: { id: 'C1', name: 'general' },
      message: { ts: itr!.data.ts, thread_ts: root },
      state: {
        values: {
          'mp_field:env': { env: { type: 'static_select', selected_option: { value: 'prod' } } },
          'mp_field:note': { note: { type: 'plain_text_input', value: 'ship it' } },
        },
      },
      actions: [{ action_id: 'mp_button:submit', block_id: 'mp_actions', type: 'button', value: 'submit', action_ts: '1.2' }],
    })
    const answer = await post('/webhooks/slack/meatless/interactive', slackForm(SLACK_SECRET_A, click('U_ANA')))
    expect(answer).toEqual({ status: 200, text: '' })
    await settle()

    const update = api.calls.find((c) => c.path === 'chat.update')!
    expect(update.token).toBe('Bearer xoxb-meatless')
    expect(update.body).toMatchObject({ channel: 'C1', ts: itr!.data.ts })
    expect(JSON.stringify(update.body.blocks)).toContain('Answered by <@U_ANA>')
    const [event] = await s.rawEvents.query({ source: 'integration:slack', type: 'interaction.answered' })
    expect(event!.data).toMatchObject({
      employeeId: meatless,
      actorContactId: ana,
      subject: { system: 'slack', id: `C1/${root}` },
      payload: { interactionId: itr!.id, values: { env: 'prod', note: 'ship it' }, button: 'submit', answeredBy: 'U_ANA' },
    })
    const stored = (await s.records.get<any>('interaction', itr!.id))!.data
    expect(stored).toMatchObject({ status: 'answered', answeredBy: 'U_ANA', answeredByContactId: ana, eventId: event!.id })
    // The waiting run woke with the answer, and finished.
    const done = await until(async () => {
      const run = await s.sessions.getRun(waiting.id)
      return run?.data.state === 'completed' ? run : undefined
    }, 'the woken run')
    expect(done.data.result?.output).toBe('Deploying to Production.')
    const after = await s.sessions.runHistory(waiting.id)
    const delivered = after.find((e) => e.kind === 'event' && (e.content as any).type === 'interaction.answered')!
    expect((delivered.content as any).expectedToAct).toBe(true)
    expect((delivered.content as any).text).toContain('Environment: Production [prod]')

    // A second click changes nothing; a click on another message and a bad signature neither.
    api.reset()
    expect((await post('/webhooks/slack/meatless/interactive', slackForm(SLACK_SECRET_A, click('U_ANA')))).status).toBe(200)
    const other = { ...click('U_ANA'), container: { type: 'message', message_ts: '1699999999.000100', channel_id: 'C1' } }
    expect((await post('/webhooks/slack/meatless/interactive', slackForm(SLACK_SECRET_A, other))).status).toBe(200)
    expect((await post('/webhooks/slack/meatless/interactive', slackForm('not-the-secret', click('U_ANA')))).status).toBe(401)
    await settle()
    expect(api.calls.filter((c) => c.path === 'chat.update')).toEqual([])
    expect(await s.rawEvents.query({ source: 'integration:slack', type: 'interaction.answered' })).toHaveLength(1)
  })

  it('slack get_file: the server downloads the file into the employee’s files; the model gets the path', async () => {
    const s = t.a.services
    api.reset()
    api.slackFiles.F9 = { name: 'q3 report.csv', mimetype: 'text/csv', bytes: new TextEncoder().encode('a,b\n1,2\n') }
    api.slackFiles.F10 = { name: 'shot.png', mimetype: 'image/png', bytes: solidPng(2, 2, [255, 0, 0, 255]) }
    const r = await s.tools.execute('mcp.slack.get_file', { file_id: 'F9' }, toolCtx(meatless))
    expect(r.isError).toBeFalsy()
    expect(r.output).toEqual({
      path: '/slack/F9-q3_report.csv',
      name: 'q3 report.csv',
      mime: 'text/csv',
      size: 8,
      text: 'a,b\n1,2\n',
    })
    const saved = await s.files.read(meatless, '/slack/F9-q3_report.csv')
    expect(saved.content).toBe('a,b\n1,2\n')
    const download = api.calls.find((c) => c.path.startsWith('/files-pri/'))!
    expect(download.token).toBe('Bearer xoxb-meatless')

    const img = await s.tools.execute('mcp.slack.get_file', { file_id: 'F10' }, toolCtx(meatless))
    expect(img.output).toMatchObject({ path: '/slack/F10-shot.png', mime: 'image/png' })
    expect((img.output as any).text).toBeUndefined()
    expect((await s.files.read(meatless, '/slack/F10-shot.png')).encoding).toBe('base64')

    const missing = await s.tools.execute('mcp.slack.get_file', { file_id: 'F404' }, toolCtx(meatless))
    expect(missing).toMatchObject({ isError: true, output: { error: 'not_found' } })
    // Kai has no Slack token.
    const none = await s.tools.execute('mcp.slack.get_file', { file_id: 'F9' }, toolCtx(kai))
    expect(none.isError).toBe(true)
  })

  it('slack upload_file: the server reads the file from the employee’s files and uploads it into the thread', async () => {
    const s = t.a.services
    api.reset()
    const root = '1700000002.000100'
    const png = solidPng(2, 2, [0, 128, 255, 255])
    const img = encodeContent(png)
    await s.files.write(meatless, '/report/revenue.png', img.content, { encoding: img.encoding })
    await s.files.write(meatless, '/notes.txt', 'total: 42\n')

    const r = await s.tools.execute(
      'mcp.slack.upload_file',
      { path: '/report/revenue.png', channel: 'C1', thread_ts: root, title: 'Revenue', comment: 'Q3 revenue' },
      toolCtx(meatless),
    )
    expect(r.isError).toBeFalsy()
    const fileId = (r.output as any).fileId as string
    expect(r.output).toEqual({ fileId, channel: 'C1', thread_ts: root, permalink: expect.stringContaining(fileId) })
    const up = api.slackUploads[fileId]!
    expect(up).toMatchObject({ filename: 'revenue.png', length: png.byteLength })
    expect(up.bytes).toEqual(png)
    expect(up.complete).toEqual({
      files: [{ id: fileId, title: 'Revenue' }],
      channel_id: 'C1',
      thread_ts: root,
      initial_comment: 'Q3 revenue',
    })
    // The bytes went to Slack's upload URL with this employee's bot token, and only there.
    const post = api.calls.find((c) => c.path.startsWith('/upload/v1/'))!
    expect(post.token).toBe('Bearer xoxb-meatless')

    // A text file, by the path code.run sees.
    const txt = await s.tools.execute(
      'mcp.slack.upload_file',
      { path: '/work/files/notes.txt', channel: 'C1', thread_ts: root },
      toolCtx(meatless),
    )
    expect(txt.isError).toBeFalsy()
    const txtUp = api.slackUploads[(txt.output as any).fileId]!
    expect(new TextDecoder().decode(txtUp.bytes)).toBe('total: 42\n')
    expect(txtUp.complete).toMatchObject({ files: [{ title: 'notes.txt' }], thread_ts: root })

    // And by the path an environment sees (/files/notes.txt is /notes.txt), unless /files/notes.txt itself exists.
    const inEnv = await s.tools.execute('mcp.slack.upload_file', { path: '/files/notes.txt', channel: 'C1' }, toolCtx(meatless))
    expect(new TextDecoder().decode(api.slackUploads[(inEnv.output as any).fileId]!.bytes)).toBe('total: 42\n')
    await s.files.write(meatless, '/files/notes.txt', 'literal\n')
    const literal = await s.tools.execute('mcp.slack.upload_file', { path: '/files/notes.txt', channel: 'C1' }, toolCtx(meatless))
    expect(new TextDecoder().decode(api.slackUploads[(literal.output as any).fileId]!.bytes)).toBe('literal\n')

    const missing = await s.tools.execute('mcp.slack.upload_file', { path: '/nope.png', channel: 'C1' }, toolCtx(meatless))
    expect(missing).toMatchObject({ isError: true, output: { error: 'not_found' } })
    const noChannel = await s.tools.execute('mcp.slack.upload_file', { path: '/notes.txt' }, toolCtx(meatless))
    expect(noChannel).toMatchObject({ isError: true, output: { error: expect.stringContaining('channel is required') } })
    // Kai has no Slack token.
    const none = await s.tools.execute('mcp.slack.upload_file', { path: '/notes.txt', channel: 'C1' }, toolCtx(kai))
    expect(none.isError).toBe(true)
  })

  it('slack upload_file: files shared with the employee for reading work, others are refused', async () => {
    const s = t.a.services
    const meatlessContact = (await s.files.contactOf(meatless))!
    await s.files.write(kai, '/public/plan.md', '# Plan\n')
    await s.files.write(kai, '/private/salaries.csv', 'a,b\n')
    await s.files.share(kai, '/public', meatlessContact, 'read')
    const ok = await s.tools.execute(
      'mcp.slack.upload_file',
      { path: `/shared/${kai}/public/plan.md`, channel: 'C1' },
      toolCtx(meatless),
    )
    expect(ok.isError).toBeFalsy()
    expect(new TextDecoder().decode(api.slackUploads[(ok.output as any).fileId]!.bytes)).toBe('# Plan\n')
    api.reset()
    for (const path of [`/shared/${kai}/private/salaries.csv`, `/work/shared/${kai}/private/salaries.csv`]) {
      const denied = await s.tools.execute('mcp.slack.upload_file', { path, channel: 'C1' }, toolCtx(meatless))
      expect(denied).toMatchObject({ isError: true, output: { error: 'denied' } })
    }
    expect(api.calls.filter((c) => c.path === 'files.getUploadURLExternal')).toEqual([])
  })

  it('slack upload_file: too large, a missing files:write scope, and an upload URL off Slack fail clearly', async () => {
    const s = t.a.services
    api.reset()
    const big = encodeContent(new Uint8Array(25 * 1024 * 1024 + 1))
    await s.files.write(meatless, '/big.bin', big.content, { encoding: big.encoding })
    const tooBig = await s.tools.execute('mcp.slack.upload_file', { path: '/big.bin', channel: 'C1' }, toolCtx(meatless))
    expect(tooBig).toMatchObject({ isError: true, output: { error: 'limit' } })
    expect(api.calls).toEqual([])
    await s.files.delete(meatless, '/big.bin')

    await s.files.write(meatless, '/small.txt', 'hi\n')
    api.slackApp.noFilesWrite = true
    try {
      const scope = await s.tools.execute('mcp.slack.upload_file', { path: '/small.txt', channel: 'C1' }, toolCtx(meatless))
      expect(scope).toMatchObject({
        isError: true,
        output: { error: 'denied', message: expect.stringContaining('add files:write and reinstall the app') },
      })
    } finally {
      delete api.slackApp.noFilesWrite
    }

    api.slackApp.uploadUrl = 'https://uploads.evil.example.com/upload/x'
    try {
      const off = await s.tools.execute('mcp.slack.upload_file', { path: '/small.txt', channel: 'C1' }, toolCtx(meatless))
      expect(off).toMatchObject({ isError: true, output: { error: 'denied', message: expect.stringContaining('not Slack') } })
      expect(api.calls.some((c) => c.path.includes('evil.example.com'))).toBe(false)
      expect(api.calls.some((c) => c.path === 'files.completeUploadExternal')).toBe(false)
    } finally {
      delete api.slackApp.uploadUrl
    }
  })

  it('slack: a run that answered with upload_file does not also post its final text', async () => {
    const s = t.a.services
    const png = encodeContent(solidPng(2, 2, [255, 255, 0, 255]))
    await s.files.write(meatless, '/charts/q3.png', png.content, { encoding: png.encoding })
    api.reset()
    const root = '1700000003.000100'
    const r = await post(
      '/webhooks/slack/meatless',
      slackRequest(SLACK_SECRET_A, mention('EvUpload', 'U_ANA', '<@UBOT> please share the chart', root)),
    )
    expect(r.status).toBe(200)
    await settle()
    const runs = await s.sessions.runs({ state: ['completed'] })
    expect(runs.some((x) => x.data.result?.output === 'Here is the chart.')).toBe(true)
    const done = api.calls.find((c) => c.path === 'files.completeUploadExternal')
    expect(done?.body).toMatchObject({ channel_id: 'C1', thread_ts: root })
    expect(api.calls.filter((c) => c.path === 'chat.postMessage')).toEqual([])
  })

  it('slack: two employees’ apps in one thread each get their own delivery of the same message', async () => {
    const s = t.a.services
    const vee = (await s.directory.employees.create({ name: 'Vee', toolAllow: ['**'] })).id
    const secretB = 'slack-signing-vee-000'
    await s.secrets.set('SLACK_BOT_TOKEN', 'xoxb-vee', { type: 'employee', id: vee })
    await s.secrets.set('SLACK_SIGNING_SECRET', secretB, { type: 'employee', id: vee })
    // The same message (channel and ts), one delivery per app, with different event ids.
    const ts = '1700000009.000100'
    const message = (eventId: string) => ({
      ...mention(eventId, 'U_ANA', 'which one of you is faster?', ts),
      event: {
        type: 'message',
        channel: 'C1',
        user: 'U_ANA',
        text: 'which one of you is faster?',
        ts,
        thread_ts: '1700000000.000001',
      },
    })
    expect((await post('/webhooks/slack/meatless', slackRequest(SLACK_SECRET_A, message('EvTwoA')))).status).toBe(200)
    expect((await post(`/webhooks/slack/${vee}`, slackRequest(secretB, message('EvTwoB')))).status).toBe(200)
    // A redelivery to one app is still a duplicate.
    expect((await post(`/webhooks/slack/${vee}`, slackRequest(secretB, message('EvTwoB')))).status).toBe(200)
    await settle()
    const events = (await s.events.query({ source: 'integration:slack' })).filter(
      (e) => (e.data.payload as { ts?: string } | undefined)?.ts === ts,
    )
    expect(events.map((e) => e.data.employeeId).sort()).toEqual([meatless, vee].sort())
  })

  it('slack links: the conversation in Slack’s web client, in the bot’s workspace; the channel without a bot', async () => {
    const s = t.a.services
    api.reset()
    const session = await s.sessions.create({ employeeId: meatless, title: 'Permalinks', entries: [] })
    await s.events.subscriptions.subscribe(session.id, { system: 'slack', id: 'C1/1700000009.000100' }, { primary: true })
    await s.events.subscriptions.subscribe(session.id, { system: 'slack', id: 'C404/1700000009.000200' }, { primary: true })
    const link = (subject: string, of: string) =>
      t.req('GET', `/api/subjects/permalink?subject=${encodeURIComponent(subject)}&${of}`)

    const r = await link('slack:C1/1700000009.000100', `sessionId=${session.id}`)
    expect(r.status).toBe(200)
    // The thread in Slack's web client, in the bot's workspace.
    expect(r.body).toEqual({ url: 'https://app.slack.com/client/T0TEST0001/C1/thread/C1-1700000009.000100', permalink: true })
    expect((await link('slack:C404/1700000009.000200', `sessionId=${session.id}`)).body).toEqual({
      url: 'https://app.slack.com/client/T0TEST0001/C404/thread/C404-1700000009.000200',
      permalink: true,
    })
    expect(JSON.stringify(r.body)).not.toContain('xoxb')
    // An employee without a bot token: the same.
    const other = await s.sessions.create({ employeeId: kai, title: 'No Slack', entries: [] })
    await s.events.subscriptions.subscribe(other.id, { system: 'slack', id: 'C1/1700000009.000100' }, { primary: true })
    expect((await link('slack:C1/1700000009.000100', `sessionId=${other.id}`)).body).toEqual({
      url: 'https://slack.com/app_redirect?channel=C1',
      permalink: false,
    })

    // Only a subject of the session, or of the event.
    expect((await link('slack:C2/1700000009.000100', `sessionId=${session.id}`)).status).toBe(404)
    expect((await link('slack:C1/1700000009.000100', 'sessionId=ses_nope')).status).toBe(404)
    const { event } = await s.rawEvents.ingest({
      source: 'integration:slack',
      type: 'message.posted',
      subject: { system: 'slack', id: 'C1/1700000009.000300' },
      employeeId: meatless,
      text: 'lunch anyone?',
    })
    expect((await link('slack:C1/1700000009.000300', `eventId=${event.id}`)).body.permalink).toBe(true)
    expect((await link('slack:C1/1700000009.000100', `eventId=${event.id}`)).status).toBe(404)
    // Not a Slack thread, or nothing to check it against.
    expect((await link('gitlab:acme/app!4', `sessionId=${session.id}`)).status).toBe(400)
    expect((await t.req('GET', '/api/subjects/permalink?subject=slack:C1/1700000009.000100')).status).toBe(400)

    // Subscriptions name their Slack channel.
    const subs = await t.req('GET', `/api/subscriptions?sessionId=${session.id}`)
    const c1 = subs.body.find((x: any) => x.data.subject.ref === 'C1/1700000009.000100')
    expect(c1.data.subject.channelName).toBe('general')
  })

  it('telegram end to end: a DM reaches the router, gets 👀 at once, and the answer goes back to the DM as the employee’s bot', async () => {
    const s = t.a.services
    api.reset()
    const r = await post(
      '/webhooks/telegram/meatless',
      telegramRequest(tgMessage('hello there', { chat: { id: 1001, type: 'private' } })),
    )
    expect(r.status).toBe(200)
    await settle()
    const event = (await s.rawEvents.query({ source: 'integration:telegram' })).at(-1)!
    expect(event.data).toMatchObject({
      type: 'message.direct',
      employeeId: meatless,
      actorContactId: ana,
      subject: { system: 'telegram', id: '1001/10' },
      payload: { chat_id: 1001, message_id: 10, dm: true },
    })
    // Matched by her username (an alias), and her numeric id is now on the contact.
    const contact = await s.directory.contacts.require(ana)
    expect(contact.data.handles).toEqual(expect.arrayContaining([{ system: 'telegram', id: '1001' }]))
    const calls = api.calls.filter((c) => c.system === 'telegram')
    expect(calls.every((c) => c.token === TG_TOKEN)).toBe(true)
    const react = calls.find((c) => c.path === 'setMessageReaction')
    expect(react?.body).toEqual({ chat_id: 1001, message_id: 10, reaction: [{ type: 'emoji', emoji: '👀' }] })
    // The final text, at the DM's top level (not as a reply), converted from Markdown.
    const sent = await until(() => api.calls.find((c) => c.path === 'sendMessage'), 'the answer')
    expect(sent.body).toEqual({ chat_id: 1001, text: 'Hi Ana, <b>on it</b>.', parse_mode: 'HTML' })
    expect(api.calls.indexOf(react!)).toBeLessThan(api.calls.indexOf(sent))
    // The session follows the DM, so the person's next message there reaches it.
    const run = (await s.sessions.runs({ state: ['completed'] })).find((x) => x.data.cause.eventId === event.id)!
    const dmSubs = await s.events.subscriptions.forSubject({ system: 'telegram', id: '1001' })
    expect(dmSubs.map((x) => x.data.sessionId)).toEqual([run.data.sessionId])
  })

  it('telegram: a mention in a group is answered as a reply in that conversation; plain group chatter starts nothing', async () => {
    const s = t.a.services
    api.reset()
    await post('/webhooks/telegram/meatless', telegramRequest(tgMessage('lunch anyone?', { message_id: 30 })))
    await settle()
    expect(api.calls.filter((c) => c.system === 'telegram' && c.path !== 'getMe')).toEqual([])

    await post('/webhooks/telegram/meatless', telegramRequest(tgMessage('@meatless_bot hello team', { message_id: 11 })))
    await settle()
    const sent = await until(() => api.calls.find((c) => c.path === 'sendMessage'), 'the reply')
    expect(sent.body).toMatchObject({
      chat_id: TG_GROUP,
      parse_mode: 'HTML',
      reply_parameters: { message_id: 11, allow_sending_without_reply: true },
    })
    const event = (await s.rawEvents.query({ source: 'integration:telegram', type: 'message.mentioned' })).at(-1)!
    const run = (await s.sessions.runs({ state: ['completed'] })).find((x) => x.data.cause.eventId === event.id)!
    const subs = await s.events.subscriptions.forSubject({ system: 'telegram', id: `${TG_GROUP}/11` })
    expect(subs.map((x) => x.data.sessionId)).toContain(run.data.sessionId)
  })

  it('telegram upload_file: the server sends the file from the employee’s files, and the final text isn’t posted too', async () => {
    const s = t.a.services
    const png = encodeContent(solidPng(2, 2, [255, 0, 255, 255]))
    await s.files.write(meatless, '/charts/q3.png', png.content, { encoding: png.encoding })
    api.reset()
    await post('/webhooks/telegram/meatless', telegramRequest(tgMessage('@meatless_bot share the chart', { message_id: 12 })))
    await settle()
    const photo = await until(() => api.calls.find((c) => c.path === 'sendPhoto'), 'the photo')
    expect(photo.body).toMatchObject({
      chat_id: String(TG_GROUP),
      photo: { file: 'q3.png' },
    })
    expect(JSON.parse(photo.body.reply_parameters)).toEqual({ message_id: 12, allow_sending_without_reply: true })
    expect(api.calls.filter((c) => c.path === 'sendMessage')).toEqual([])
  })

  it('telegram get_file and read_messages: files land in the employee’s files, messages come from the stored events', async () => {
    const s = t.a.services
    api.reset()
    api.telegramFiles.BQ1 = { path: 'documents/file_1.csv', bytes: new TextEncoder().encode('a,b\n1,2\n') }
    const got = await s.tools.execute('mcp.telegram.get_file', { file_id: 'BQ1', name: 'q3 report.csv' }, toolCtx(meatless))
    expect(got.output).toEqual({
      path: '/telegram/UBQ1-q3_report.csv',
      name: 'q3 report.csv',
      mime: 'text/csv',
      size: 8,
      text: 'a,b\n1,2\n',
    })
    expect((await s.files.read(meatless, '/telegram/UBQ1-q3_report.csv')).content).toBe('a,b\n1,2\n')
    const missing = await s.tools.execute('mcp.telegram.get_file', { file_id: 'nope' }, toolCtx(meatless))
    expect(missing).toMatchObject({ isError: true, output: { error: 'telegram_400' } })

    const read = await s.tools.execute('mcp.telegram.read_messages', { chat_id: TG_GROUP }, toolCtx(meatless))
    const messages = (read.output as any).messages as { message_id: number; text: string }[]
    expect(messages.map((m) => m.text)).toEqual(expect.arrayContaining(['lunch anyone?', '@meatless_bot hello team']))
    // Kai has no Telegram bot: its calls say how to set it up, and it can't read Meatless's chats.
    const none = await s.tools.execute('mcp.telegram.read_messages', { chat_id: TG_GROUP }, toolCtx(kai))
    expect(none).toMatchObject({
      isError: true,
      output: { error: "Telegram isn't set up for this employee: set the TELEGRAM_BOT_TOKEN secret" },
    })
  })

  it('telegram webhooks: a wrong or missing secret token is 401 and nothing is stored; a resent update is stored once', async () => {
    const s = t.a.services
    const before = (await s.rawEvents.query({ source: 'integration:telegram' })).length
    const dm = { chat: { id: 1001, type: 'private' } }
    expect((await post('/webhooks/telegram/meatless', telegramRequest(tgMessage('hi', dm), 'wrong'))).status).toBe(401)
    const missing = await post('/webhooks/telegram/meatless', {
      body: JSON.stringify(tgMessage('hi', dm)),
      headers: { 'content-type': 'application/json' },
    })
    expect(missing.status).toBe(401)
    expect((await post(`/webhooks/telegram/${kai}`, telegramRequest(tgMessage('hi')))).status).toBe(404)
    expect((await s.rawEvents.query({ source: 'integration:telegram' })).length).toBe(before)
    // Telegram resends an update it isn't sure arrived: the same update_id is stored once.
    const again = tgMessage('once only', { message_id: 77 })
    await post('/webhooks/telegram/meatless', telegramRequest(again))
    await post('/webhooks/telegram/meatless', telegramRequest(again))
    await settle()
    const stored = (await s.rawEvents.query({ source: 'integration:telegram' })).filter(
      (e) => (e.data.payload as any)?.message_id === 77,
    )
    expect(stored).toHaveLength(1)
  })

  it('a push to a GitLab repository subscribes the session to its branch; a local one does not', async () => {
    const s = t.a.services
    const { afterToolCall } = await import('@mp/runner')
    const session = await s.sessions.create({ employeeId: meatless, title: 'Branch work', entries: [] })
    // The hook only reads the run for logging: a stand-in, so no real run is left queued for later tests.
    const run = { id: 'run_test_push', data: { employeeId: meatless, sessionId: session.id } } as any
    const push = (output: Record<string, unknown>) =>
      s.hooks.transform(afterToolCall, { run, session, tool: { name: 'git.push' } as any, result: { output } as any })
    await push({ key: 'gitlab.com/acme/app', url: 'git@gitlab.com:acme/app.git', pushed: 'mp/meatless/fix' })
    await push({ key: 'harness/notes', url: 'local:notes', pushed: 'mp/meatless/notes' })
    const subs = await s.events.subscriptions.forSession(session.id)
    expect(subs.map((x) => `${x.data.subject.system}:${x.data.subject.id}`)).toEqual(['gitlab:acme/app@mp/meatless/fix'])
  })

  it("a Slack reply is remembered with its session, run and thread, so reactions on it are feedback; a failed one isn't", async () => {
    const s = t.a.services
    const { afterToolCall } = await import('@mp/runner')
    const session = await s.sessions.create({ employeeId: meatless, title: 'Slack reply', entries: [] })
    const run = { id: 'run_test_reply', data: { employeeId: meatless, sessionId: session.id } } as any
    const reply = (output: Record<string, unknown>, isError = false) =>
      s.hooks.transform(afterToolCall, {
        run,
        session,
        tool: { name: 'mcp.slack.reply' } as any,
        result: { output, ...(isError ? { isError } : {}) } as any,
        args: { channel: 'C0TEST0001', thread_ts: '1700000000.000100', text: 'On it.' },
      })
    await reply({ channel: 'C0TEST0001', ts: '1700000000.000900', thread_ts: '1700000000.000100' })
    await reply({ error: 'channel_not_found' }, true)
    const post = await s.records.getByKey<any>('chat_post', 'slack:C0TEST0001/1700000000.000900')
    expect(post?.data).toMatchObject({
      sessionId: session.id,
      runId: 'run_test_reply',
      employeeId: meatless,
      thread: 'slack:C0TEST0001/1700000000.000100',
      text: 'On it.',
    })
    expect((await s.records.query('chat_post', { where: { sessionId: session.id } })).items).toHaveLength(1)
  })

  it('a push to a GitHub repository subscribes the session to its branch on GitHub, not GitLab', async () => {
    const s = t.a.services
    const { afterToolCall } = await import('@mp/runner')
    const session = await s.sessions.create({ employeeId: meatless, title: 'GitHub branch work', entries: [] })
    const run = { id: 'run_test_push_gh', data: { employeeId: meatless, sessionId: session.id } } as any
    const push = (output: Record<string, unknown>) =>
      s.hooks.transform(afterToolCall, { run, session, tool: { name: 'git.push' } as any, result: { output } as any })
    await push({ key: 'github.com/acme/widgets', url: 'git@github.com:acme/widgets.git', pushed: 'mp/meatless/fix' })
    // The deployment's own GitHub (GITHUB_BASE_URL) counts too.
    await push({ key: 'github.test/acme/app', url: 'https://github.test/acme/app.git', pushed: 'mp/meatless/two' })
    const subs = await s.events.subscriptions.forSession(session.id)
    expect(subs.map((x) => `${x.data.subject.system}:${x.data.subject.id}`).sort()).toEqual([
      'github:acme/app@mp/meatless/two',
      'github:acme/widgets@mp/meatless/fix',
    ])
  })

  it('reads GitLab project paths from repository URLs', async () => {
    const { gitlabProjectPath } = await import('../src/integrations/policies.ts')
    expect(gitlabProjectPath('git@gitlab.com:acme/platform/app.git')).toBe('acme/platform/app')
    expect(gitlabProjectPath('https://gitlab.com/acme/app.git')).toBe('acme/app')
    expect(gitlabProjectPath('ssh://git@gitlab.example.com/acme/app.git')).toBe('acme/app')
    expect(gitlabProjectPath('local:notes')).toBeNull()
  })

  it('a bad signature gets 401 and nothing is ingested', async () => {
    const s = t.a.services
    const before = (await s.rawEvents.query({ source: 'integration:slack' })).length
    const bad = await post(
      '/webhooks/slack/meatless',
      slackRequest(SLACK_SECRET_A, mention('Ev-bad', 'U_ANA', 'hi', '1700000002.000100'), true),
    )
    expect(bad.status).toBe(401)
    // Signed with another employee's (or no) secret: also refused.
    const wrong = await post('/webhooks/slack/meatless', slackRequest('not-the-secret', mention('Ev-bad2', 'U_ANA', 'hi', '1.2')))
    expect(wrong.status).toBe(401)
    const gl = await post('/webhooks/gitlab', gitlabRequest(gitlabIssue(99, 'mallory'), 'uuid-bad', 'wrong-token'))
    expect(gl.status).toBe(401)
    expect((await s.rawEvents.query({ source: 'integration:slack' })).length).toBe(before)
    expect((await s.rawEvents.query({ source: 'integration:gitlab' })).some((e) => (e.data.payload as any)?.iid === 99)).toBe(
      false,
    )
  })

  it('webhook URLs: unknown integrations and employees are 404, and so is a URL whose secret is not set', async () => {
    const r1 = await post('/webhooks/jira', { body: '{}', headers: {} })
    expect(r1.status).toBe(404)
    const r2 = await post('/webhooks/slack/nobody', slackRequest(SLACK_SECRET_A, mention('Ev3', 'U_ANA', 'hi', '1.3')))
    expect(r2.status).toBe(404)
    // Slack has no deployment-wide signing secret, and Kai has none of its own.
    const r3 = await post('/webhooks/slack', slackRequest(SLACK_SECRET_A, mention('Ev4', 'U_ANA', 'hi', '1.4')))
    expect(r3.status).toBe(404)
    expect(r3.text).toContain('SLACK_SIGNING_SECRET')
    const r4 = await post(`/webhooks/slack/${kai}`, slackRequest(SLACK_SECRET_A, mention('Ev5', 'U_ANA', 'hi', '1.5')))
    expect(r4.status).toBe(404)
  })

  it('slack url_verification is answered with the challenge', async () => {
    const res = await t.a.app.request('/webhooks/slack/meatless', {
      method: 'POST',
      ...slackRequest(SLACK_SECRET_A, { type: 'url_verification', challenge: 'abc123' }),
    })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('abc123')
  })

  it('bodies over 1 MB are refused', async () => {
    const res = await t.a.app.request('/webhooks/slack/meatless', { method: 'POST', body: 'x'.repeat(1024 * 1024 + 1) })
    expect(res.status).toBe(413)
  })

  it('linear end to end: an assignment to the employee starts work, and the tool uses its own API key', async () => {
    const s = t.a.services
    api.reset()
    const r = await post(
      `/webhooks/linear/${meatless}`,
      linearRequest(
        {
          type: 'Issue',
          action: 'create',
          actor: { id: 'lin-ana', name: 'Ana' },
          data: {
            id: 'issue-1',
            identifier: 'PAY-1',
            title: 'Refunds fail',
            state: { name: 'Todo', type: 'unstarted' },
            assignee: { id: 'lin-meatless', name: 'Meatless', email: 'meatless@example.com' },
          },
        },
        'delivery-1',
      ),
    )
    expect(r.status).toBe(200)
    await settle()
    const events = await s.rawEvents.query({ source: 'integration:linear' })
    expect(events.map((e) => e.data.type).sort()).toEqual(['issue.assigned', 'issue.created'])
    expect(events.every((e) => e.data.employeeId === meatless)).toBe(true)
    const viewer = api.calls.find((c) => c.system === 'linear' && String(c.body.query).includes('viewer'))!
    expect(viewer.token).toBe('lin_api_meatless')
  })

  it('linear: an issue moved to a completed state ends the subscriptions to it', async () => {
    const s = t.a.services
    const session = await s.sessions.create({ employeeId: meatless, title: 'PAY-1 work', toolset: [] })
    await s.events.subscriptions.subscribe(session.id, { system: 'linear', id: 'PAY-1' }, { primary: true })
    const r = await post(
      `/webhooks/linear/${meatless}`,
      linearRequest(
        {
          type: 'Issue',
          action: 'update',
          actor: { id: 'lin-ana', name: 'Ana' },
          updatedFrom: { stateId: 'st-todo' },
          data: {
            id: 'issue-1',
            identifier: 'PAY-1',
            title: 'Refunds fail',
            stateId: 'st-done',
            state: { name: 'Done', type: 'completed' },
          },
        },
        'delivery-2',
      ),
    )
    expect(r.status).toBe(200)
    await settle()
    await until(async () => (await s.events.subscriptions.forSubject({ system: 'linear', id: 'PAY-1' })).length === 0, 'ended')
    const ended = await s.events.subscriptions.forSession(session.id)
    expect(ended).toEqual([])
  })

  it('gitlab end to end: a deployment-wide hook, the employee’s own token, and the MR subscription after create_merge_request', async () => {
    const s = t.a.services
    api.reset()
    api.gitlabUsers.bob = { id: 5, username: 'bob', name: 'Bob', public_email: 'bob@example.com' }
    const bob = await s.directory.contacts.create({ name: 'Bob', kind: 'person', email: 'bob@example.com' })

    const r = await post('/webhooks/gitlab', gitlabRequest(gitlabIssue(3, 'bob'), 'uuid-issue-3'))
    expect(r.status).toBe(200)
    await settle()

    const event = (await s.rawEvents.query({ source: 'integration:gitlab', type: 'issue.opened' })).at(-1)!
    expect(event.data.employeeId).toBeUndefined()
    // No handle matched, so the user was looked up and matched by email, and the handle recorded.
    expect(event.data.actorContactId).toBe(bob.id)
    expect((await s.directory.contacts.require(bob.id)).data.handles).toContainEqual({ system: 'gitlab', id: 'bob' })
    expect(await s.directory.contacts.byHandle('gitlab', 'bob')).toMatchObject({ id: bob.id })

    const create = api.calls.find((c) => c.method === 'POST' && c.path.endsWith('/merge_requests'))!
    expect(create.token).toBe('glpat-meatless')
    expect(create.body).toMatchObject({ source_branch: 'mp/rounding', target_branch: 'main', title: 'Fix rounding' })

    const run = (await s.sessions.runs({ state: ['completed'] })).find((x) => x.data.cause.eventId === event.id)!
    const subs = await s.events.subscriptions.forSubject({ system: 'gitlab', id: 'acme/app!7' })
    expect(subs.map((x) => [x.data.sessionId, x.data.primary])).toEqual([[run.data.sessionId, true]])

    // The MR is merged: the event is delivered to the session, then its subscriptions end.
    api.reset()
    const merged = await post('/webhooks/gitlab', gitlabRequest(gitlabMerge(7), 'uuid-merge-7'))
    expect(merged.status).toBe(200)
    await settle()
    const mergedEvent = (await s.rawEvents.query({ source: 'integration:gitlab', type: 'merge_request.merged' })).at(-1)!
    const delivered = (await s.sessions.runs({ sessionId: run.data.sessionId })).some(
      (x) => x.data.cause.eventId === mergedEvent.id,
    )
    expect(delivered).toBe(true)
    await until(
      async () => (await s.events.subscriptions.forSubject({ system: 'gitlab', id: 'acme/app!7' })).length === 0,
      'ended',
    )
  })

  it('github end to end: a signed issue reaches the router, the PR is opened with the employee’s token and followed until merged', async () => {
    const s = t.a.services
    api.reset()
    api.githubUsers.cleo = { id: 15, login: 'cleo', name: 'Cleo', email: 'cleo@example.com' }
    const cleo = await s.directory.contacts.create({ name: 'Cleo', kind: 'person', email: 'cleo@example.com' })

    const bad = await post('/webhooks/github', githubRequest('issues', githubIssue(98, 'cleo'), 'gh-bad', 'wrong-secret'))
    expect(bad.status).toBe(401)
    const r = await post('/webhooks/github', githubRequest('issues', githubIssue(3, 'cleo'), 'gh-issue-3'))
    expect(r.status).toBe(200)
    await settle()

    const event = (await s.rawEvents.query({ source: 'integration:github', type: 'issue.opened' })).at(-1)!
    expect(event.data.subject).toEqual({ system: 'github', id: 'acme/app#3' })
    expect(event.data.actorContactId).toBe(cleo.id)
    expect((await s.directory.contacts.require(cleo.id)).data.handles).toContainEqual({ system: 'github', id: 'cleo' })
    expect((await s.rawEvents.query({ source: 'integration:github' })).some((e) => (e.data.payload as any)?.number === 98)).toBe(
      false,
    )

    const create = api.calls.find((c) => c.system === 'github' && c.method === 'POST' && c.path.endsWith('/pulls'))!
    expect(create.token).toBe('Bearer ghp-meatless')
    expect(create.body).toMatchObject({ head: 'mp/rounding', base: 'main', title: 'Fix rounding' })

    const run = (await s.sessions.runs({ state: ['completed'] })).find((x) => x.data.cause.eventId === event.id)!
    const subs = await s.events.subscriptions.forSubject({ system: 'github', id: 'acme/app#7' })
    expect(subs.map((x) => [x.data.sessionId, x.data.primary])).toEqual([[run.data.sessionId, true]])

    api.reset()
    const merged = await post('/webhooks/github', githubRequest('pull_request', githubMerge(7), 'gh-merge-7'))
    expect(merged.status).toBe(200)
    await settle()
    const mergedEvent = (await s.rawEvents.query({ source: 'integration:github', type: 'pull_request.merged' })).at(-1)!
    expect((await s.sessions.runs({ sessionId: run.data.sessionId })).some((x) => x.data.cause.eventId === mergedEvent.id)).toBe(
      true,
    )
    await until(
      async () => (await s.events.subscriptions.forSubject({ system: 'github', id: 'acme/app#7' })).length === 0,
      'ended',
    )
  })

  it('github: an employee without a GitHub token can’t find or load its tools; one with a token can', async () => {
    const s = t.a.services
    const find = async (employeeId: string) => {
      const session = await s.sessions.create({
        employeeId,
        title: 'find github tools',
        toolset: [
          ...new Set([...s.tools.allowed(await s.toolListsFor(employeeId)).map((x) => x.name), 'tools.find', 'tools.load']),
        ],
        entries: [],
      })
      const r = await s.tools.execute('tools.find', { query: 'mcp.github.*' }, { ...toolCtx(employeeId), sessionId: session.id })
      return (((r.output as any).tools ?? []) as { name: string }[]).map((x) => x.name).filter((n) => n.startsWith('mcp.github.'))
    }
    expect(await find(kai)).toEqual([])
    expect(await find(meatless)).toContain('mcp.github.create_pull_request')
  })

  it('github: Kai has no GitHub token, so its calls say how to set it up', async () => {
    const s = t.a.services
    api.reset()
    const r = await s.tools.execute('mcp.github.current_user', {}, toolCtx(kai))
    expect(r.isError).toBe(true)
    expect((r.output as any).error).toBe("GitHub isn't set up for this employee: set the GITHUB_TOKEN secret")
    expect(api.calls).toEqual([])
  })

  it('actors: an unknown user with no matching email maps to nobody, and no contact is created', async () => {
    const s = t.a.services
    const count = (await s.directory.contacts.list({ limit: 500 })).items.length
    const r = await post('/webhooks/gitlab', gitlabRequest(gitlabIssue(4, 'stranger'), 'uuid-issue-4'))
    expect(r.status).toBe(200)
    await settle()
    const event = (await s.rawEvents.query({ source: 'integration:gitlab', type: 'issue.opened' })).find(
      (e) => (e.data.payload as any)?.iid === 4,
    )!
    expect(event.data.actorContactId).toBeUndefined()
    expect((await s.directory.contacts.list({ limit: 500 })).items.length).toBe(count)
  })

  it('two employees with different tokens: each call uses its own', async () => {
    const s = t.a.services
    api.reset()
    const args = { project: 'acme/app', source_branch: 'mp/x', target_branch: 'main', title: 'X' }
    const a = await s.tools.execute('mcp.gitlab.create_merge_request', args, toolCtx(meatless))
    const b = await s.tools.execute('mcp.gitlab.create_merge_request', args, toolCtx(kai))
    expect(a.isError).toBeFalsy()
    expect(b.isError).toBeFalsy()
    expect((a.output as any).web_url).toBe(`${GITLAB_URL}/acme/app/-/merge_requests/7`)
    expect(api.calls.map((c) => c.token)).toEqual(['glpat-meatless', 'glpat-kai'])
  })

  it('a missing secret gives a clear error', async () => {
    const s = t.a.services
    api.reset()
    const r = await s.tools.execute('mcp.slack.post_message', { channel: 'C1', text: 'hi' }, toolCtx(kai))
    expect(r.isError).toBe(true)
    expect(r.output).toEqual({ error: "Slack isn't set up for this employee: set the SLACK_BOT_TOKEN secret" })
    const l = await s.tools.execute('mcp.linear.viewer', {}, toolCtx(kai))
    expect((l.output as any).error).toBe("Linear isn't set up for this employee: set the LINEAR_API_KEY secret")
    expect(api.calls).toEqual([])
  })

  it('a deployment-wide secret is the fallback, and a changed secret takes effect at once', async () => {
    const s = t.a.services
    api.reset()
    await s.secrets.set('SLACK_BOT_TOKEN', 'xoxb-global', { type: 'global' })
    await s.bus.idle()
    await s.tools.execute('mcp.slack.post_message', { channel: 'C1', text: 'one' }, toolCtx(kai))
    await s.secrets.set('SLACK_BOT_TOKEN', 'xoxb-kai', { type: 'employee', id: kai })
    await s.bus.idle()
    await s.tools.execute('mcp.slack.post_message', { channel: 'C1', text: 'two' }, toolCtx(kai))
    // Meatless keeps its own.
    await s.tools.execute('mcp.slack.post_message', { channel: 'C1', text: 'three' }, toolCtx(meatless))
    expect(api.calls.map((c) => [c.body.text, c.token])).toEqual([
      ['one', 'Bearer xoxb-global'],
      ['two', 'Bearer xoxb-kai'],
      ['three', 'Bearer xoxb-meatless'],
    ])
    await s.secrets.delete('SLACK_BOT_TOKEN', { type: 'global' })
    await s.secrets.delete('SLACK_BOT_TOKEN', { type: 'employee', id: kai })
    await s.bus.idle()
  })

  it("the employee's tool deny list still applies", async () => {
    const s = t.a.services
    await s.directory.employees.update(kai, { toolDeny: ['mcp.slack.*'] })
    const lists = await until(async () => {
      const l = await s.toolListsFor(kai)
      return l.deny.length ? l : null
    })
    expect(s.tools.isAllowed('mcp.slack.post_message', lists)).toBe(false)
    expect(s.tools.isAllowed('mcp.gitlab.get_project', lists)).toBe(true)
  })
}

describe('integrations (memory)', () => integrationSuite(memoryBackend))

const DATABASE_URL = process.env.DATABASE_URL
const REDIS_URL = process.env.REDIS_URL
describe.skipIf(!DATABASE_URL || !REDIS_URL)('integrations (postgres+bullmq)', () =>
  integrationSuite(realBackend(DATABASE_URL!, REDIS_URL!)),
)

// ─── Units ───────────────────────────────────────────────────────────────────

describe('integration helpers', () => {
  it('chat policies: where Slack and Telegram answers go, the 👀, and which DMs a session follows', () => {
    const tgDm = { chat_id: 1001, message_id: 10, dm: true, is_reply: false }
    expect(telegramChat.answer({ system: 'telegram', id: '1001/10' }, tgDm, 'hi')).toEqual({
      tool: 'send_message',
      args: { chat_id: 1001, text: 'hi' },
    })
    const tgTopic = { chat_id: -1000000000001, message_id: 40, message_thread_id: 7 }
    expect(telegramChat.answer({ system: 'telegram', id: '-1000000000001/t7' }, tgTopic, 'hi')).toEqual({
      tool: 'reply',
      args: { chat_id: -1000000000001, message_id: 40, message_thread_id: 7, text: 'hi' },
    })
    expect(telegramChat.answer({ system: 'telegram', id: 'x' }, {}, 'hi')).toBeNull()
    expect(telegramChat.ack(tgDm)).toEqual({ tool: 'react', args: { chat_id: 1001, message_id: 10, emoji: '👀' } })
    expect(telegramChat.ack({ chat_id: 1001 })).toBeNull()
    expect(telegramChat.posted.send_message!({ chat_id: 1001, subject: 'telegram:1001/12' })).toEqual({
      subject: { system: 'telegram', id: '1001/12' },
      dm: { system: 'telegram', id: '1001' },
    })
    expect(telegramChat.posted.reply!({ chat_id: -5, subject: 'slack:C1/1' })).toEqual({ subject: null, dm: null })
    expect(slackChat.answer({ system: 'slack', id: 'D1/1.2' }, {}, 'hi')).toEqual({
      tool: 'post_message',
      args: { channel: 'D1', text: 'hi' },
    })
    expect(slackChat.answer({ system: 'slack', id: 'C1/1.2' }, {}, 'hi')).toEqual({
      tool: 'reply',
      args: { channel: 'C1', thread_ts: '1.2', text: 'hi' },
    })
    const ev = (source: string, payload: Json, type = 'message.direct') => ({ source, type, payload })
    expect(dmFollowSubject(ev('integration:telegram', tgDm))).toEqual({ system: 'telegram', id: '1001' })
    expect(dmFollowSubject(ev('integration:telegram', { ...tgDm, is_reply: true }))).toBeNull()
    expect(dmFollowSubject(ev('integration:telegram', { chat_id: -5, dm: true }))).toBeNull()
    expect(dmFollowSubject(ev('integration:slack', { channel: 'D1' }))).toEqual({ system: 'slack', id: 'D1' })
    expect(dmFollowSubject(ev('integration:slack', { channel: 'D1' }, 'message.posted'))).toBeNull()
    expect(dmFollowSubject(ev('integration:gitlab', { channel: 'D1' }))).toBeNull()
  })

  it('closingReason: merged and closed MRs, removed and finished Linear issues', () => {
    const subject = { system: 'x', id: '1' }
    const ev = (source: string, type: string, payload: Json = {}) => ({ source, type, payload, subject })
    expect(closingReason(ev('integration:gitlab', 'merge_request.merged'))).toBe('merge request merged')
    expect(closingReason(ev('integration:gitlab', 'merge_request.closed'))).toBe('merge request closed')
    expect(closingReason(ev('integration:gitlab', 'merge_request.updated'))).toBeNull()
    expect(closingReason(ev('integration:linear', 'issue.removed'))).toBe('issue removed')
    expect(closingReason(ev('integration:linear', 'issue.state_changed', { stateType: 'canceled' }))).toBe('issue canceled')
    expect(closingReason(ev('integration:linear', 'issue.state_changed', { stateType: 'started' }))).toBeNull()
    expect(closingReason({ source: 'integration:gitlab', type: 'merge_request.merged', payload: {} })).toBeNull()
    expect(closingReason(ev('integration:github', 'pull_request.merged'))).toBe('pull request merged')
    expect(closingReason(ev('integration:github', 'pull_request.closed'))).toBe('pull request closed')
    expect(closingReason(ev('integration:github', 'pull_request.updated'))).toBeNull()
    expect(closingReason(ev('local-git', 'branch.merged'))).toBe('branch merged')
    expect(closingReason(ev('local-git', 'branch.deleted'))).toBe('branch deleted')
    expect(closingReason(ev('local-git', 'branch.pushed'))).toBeNull()
  })

  it('mergeRequestSubject: from web_url, also under a sub-path', () => {
    expect(mergeRequestSubject({ iid: 12, web_url: 'https://gitlab.com/acme/platform/billing/-/merge_requests/12' })).toEqual({
      system: 'gitlab',
      id: 'acme/platform/billing!12',
    })
    expect(
      mergeRequestSubject(
        { iid: 3, web_url: 'https://git.example.com/gitlab/acme/app/-/merge_requests/3' },
        'https://git.example.com/gitlab',
      ),
    ).toEqual({ system: 'gitlab', id: 'acme/app!3' })
    expect(mergeRequestSubject({ iid: 3 })).toBeNull()
    expect(mergeRequestSubject('text')).toBeNull()
  })

  it('pullRequestSubject: from web_url', () => {
    expect(pullRequestSubject({ number: 12, web_url: 'https://github.com/acme/widgets/pull/12' })).toEqual({
      system: 'github',
      id: 'acme/widgets#12',
    })
    expect(pullRequestSubject({ web_url: 'https://ghe.example.com/acme/widgets/pull/3/' })).toEqual({
      system: 'github',
      id: 'acme/widgets#3',
    })
    expect(pullRequestSubject({ web_url: 'https://github.com/acme/widgets/issues/3' })).toBeNull()
    expect(pullRequestSubject({ number: 3 })).toBeNull()
  })

  it('needsExternalReply: asked, final text, no answer tool and no hand-off', () => {
    const event = (source: string, expectedToAct: boolean) => ({ kind: 'event', content: { source, expectedToAct } }) as any
    const result = (name: string, isError = false) => ({ kind: 'tool_result', content: { name, isError, output: {} } }) as any
    const tools = ['mcp.slack.reply', 'mcp.slack.post_message']
    const src = 'integration:slack'
    expect(needsExternalReply([event(src, true)], 'hi', src, tools)).toBe(true)
    expect(needsExternalReply([event(src, false)], 'hi', src, tools)).toBe(false)
    expect(needsExternalReply([event('chat', true)], 'hi', src, tools)).toBe(false)
    expect(needsExternalReply([event(src, true)], 'NO_REPLY: just thanks', src, tools)).toBe(false)
    // A report on staying out isn't an answer: live, one was posted in the thread it had stayed out of.
    expect(
      needsExternalReply([event(src, true)], "Bo agreed. I didn't reply in the thread, since it's Ana's move.", src, tools),
    ).toBe(false)
    expect(needsExternalReply([event(src, true)], "Here's the fix. I didn't post it earlier.", src, tools)).toBe(true)
    expect(needsExternalReply([event(src, true)], '  ', src, tools)).toBe(false)
    expect(needsExternalReply([event(src, true), result('mcp.slack.reply')], 'hi', src, tools)).toBe(false)
    expect(needsExternalReply([event(src, true), result('mcp.slack.reply', true)], 'hi', src, tools)).toBe(true)
    expect(needsExternalReply([event(src, true), result('mcp.slack.read_thread')], 'hi', src, tools)).toBe(true)
    expect(needsExternalReply([event(src, true), result('sessions.fork')], 'hi', src, tools)).toBe(false)
  })

  it('the webhook rate limiter counts per key and per minute', () => {
    let now = 0
    const limiter = createRateLimiter(2, { now: () => now, iso: () => new Date(now).toISOString() })
    expect([limiter.hit('a'), limiter.hit('a'), limiter.hit('a'), limiter.hit('b')]).toEqual([true, true, false, true])
    now += 60_000
    expect(limiter.hit('a')).toBe(true)
  })
})
