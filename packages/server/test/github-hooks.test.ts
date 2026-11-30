/**
 * GitHub webhook self-provisioning through the composition root
 * (src/integrations/provisioning.ts, the GitHub provider): a fake GitHub behind
 * a `fetch` stub with repository hooks, tokens with roles, and the 404 GitHub
 * gives a token without admin.
 */
import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { GITHUB_HOOK_KIND } from '../src/integrations/index.ts'
import type { GithubHookData } from '../src/integrations/provisioning.ts'
import { type TestApp, testApp, until } from './helpers.ts'

const GITHUB_URL = 'https://github.test'
const PUBLIC_URL = 'https://mp.example.com'

interface FakeHook {
  id: number
  repo: string
  active: boolean
  events: string[]
  config: { url: string; content_type?: string; insecure_ssl?: string; secret?: string }
}

function fakeGithub() {
  const repos = new Set(['acme/app', 'acme/web', 'acme/infra'])
  /** Token → role. Hooks need `admin`. */
  const tokens = new Map<string, 'write' | 'admin'>()
  const hooks: FakeHook[] = []
  const calls: { method: string; path: string; token: string | null; body: any }[] = []
  let nextId = 100
  const json = (value: unknown, status = 200) =>
    new Response(value === null ? null : JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
  const visible = ({ repo: _, ...h }: FakeHook) => ({
    ...h,
    config: { ...h.config, secret: h.config.secret ? '********' : undefined },
  })

  const fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    if (url.origin !== GITHUB_URL) throw new Error(`unexpected fetch ${url.href}`)
    const method = (init.method ?? 'GET').toUpperCase()
    const token = (new Headers(init.headers).get('authorization') ?? '').replace(/^Bearer /, '')
    const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : null
    const path = url.pathname.replace(/^\/api\/v3/, '')
    calls.push({ method, path, token, body })
    const role = tokens.get(token)
    if (!role) return json({ message: 'Bad credentials' }, 401)
    const m = /^\/repos\/([^/]+\/[^/]+)\/hooks(?:\/(\d+))?$/.exec(path)
    if (!m) return json({ message: 'Not Found' }, 404)
    const repo = m[1]!
    // GitHub hides what a token can't manage: no admin, no hooks, a 404.
    if (!repos.has(repo) || role !== 'admin') return json({ message: 'Not Found' }, 404)
    const mine = hooks.filter((h) => h.repo === repo)
    if (!m[2]) {
      if (method === 'GET') return json(mine.map(visible))
      if (method === 'POST') {
        const h: FakeHook = { id: nextId++, repo, active: body.active ?? true, events: body.events, config: { ...body.config } }
        hooks.push(h)
        return json(visible(h), 201)
      }
    }
    const h = mine.find((x) => x.id === Number(m[2]))
    if (!h) return json({ message: 'Not Found' }, 404)
    if (method === 'PATCH') {
      if (body.events) h.events = body.events
      if (body.active !== undefined) h.active = body.active
      if (body.config) h.config = { ...h.config, ...body.config }
      return json(visible(h))
    }
    if (method === 'DELETE') {
      hooks.splice(hooks.indexOf(h), 1)
      return json(null, 204)
    }
    return json({ message: 'Not Found' }, 404)
  }) as typeof globalThis.fetch

  const writes = () => calls.filter((c) => c.method !== 'GET')
  return { fetch, tokens, hooks, calls, writes, repos, reset: () => calls.splice(0) }
}

let t: TestApp | null = null
afterEach(async () => {
  await t?.close()
  t = null
})

async function setup(opts: { publicUrl?: string | null } = {}) {
  const gh = fakeGithub()
  const env: Record<string, string> = { INTEGRATIONS: 'github' }
  if (opts.publicUrl !== null) env.PUBLIC_URL = opts.publicUrl ?? PUBLIC_URL
  t = await testApp({
    env,
    overrides: {
      integrations: {
        fetch: gh.fetch,
        baseUrls: { github: GITHUB_URL },
        provisioning: { debounceMs: 5, retry: { maxRetries: 0 } },
      },
    },
  })
  const app = t
  const s = app.a.services
  const prov = app.a.githubHookProvisioning!
  const quiesce = async () => {
    for (let i = 0; i < 3; i++) {
      await app.settle()
      await prov.idle()
    }
  }
  const bot = await s.directory.employees.create({ name: 'Widgets Bot', toolAllow: ['**'] })
  const other = await s.directory.employees.create({ name: 'Other Bot', toolAllow: ['**'] })
  const project = await s.directory.projects.create({
    name: 'App',
    repositories: [{ url: `${GITHUB_URL}/acme/app.git` }, { url: 'https://gitlab.com/acme/mirror.git' }],
  })
  await s.directory.projects.addMember(project.id, bot.data.contactId, 'member')
  const emp = (id: string) => ({ type: 'employee' as const, id })
  const hookUrl = `${PUBLIC_URL}/webhooks/github/${bot.id}`
  const secretOf = async (employeeId: string) =>
    (await s.secrets.resolve(['GITHUB_WEBHOOK_SECRET'], { employeeId })).GITHUB_WEBHOOK_SECRET
  const statusOf = async (employeeId: string) =>
    (await s.records.query<GithubHookData>(GITHUB_HOOK_KIND, { where: { employeeId } })).items
  return { gh, app, s, prov, bot, other, project, emp, hookUrl, secretOf, statusOf, quiesce }
}

const enableBot = async (x: Awaited<ReturnType<typeof setup>>, token = 'ghp-bot', role: 'write' | 'admin' = 'admin') => {
  x.gh.tokens.set(token, role)
  await x.s.secrets.set('GITHUB_TOKEN', token, x.emp(x.bot.id))
  await x.quiesce()
}

describe('github webhook provisioning', () => {
  it('creates the repository hook when the token is set, with a generated per-employee secret', async () => {
    const x = await setup()
    expect(x.prov.enabled).toBe(true)
    await x.quiesce()
    expect(x.gh.hooks).toHaveLength(0)
    await enableBot(x)

    expect(x.gh.hooks).toHaveLength(1) // the GitLab mirror is ignored, the other employee has no token
    const [hook] = x.gh.hooks
    const secret = await x.secretOf(x.bot.id)
    expect(secret).toMatch(/^[\w-]{40,}$/)
    expect(hook).toMatchObject({
      repo: 'acme/app',
      active: true,
      config: { url: x.hookUrl, content_type: 'json', insecure_ssl: '0', secret },
    })
    expect(hook!.events).toEqual(
      expect.arrayContaining(['push', 'pull_request', 'issue_comment', 'workflow_run', 'workflow_job']),
    )
    const metas = await x.s.secrets.list()
    expect(metas.find((m) => m.name === 'GITHUB_WEBHOOK_SECRET')?.scope).toEqual({ type: 'employee', id: x.bot.id })

    const [status] = await x.statusOf(x.bot.id)
    expect(status!.data).toMatchObject({
      githubRepo: 'acme/app',
      projectIds: [x.project.id],
      url: x.hookUrl,
      hookId: hook!.id,
      status: 'ok',
      lastAction: 'created',
    })
    expect(JSON.stringify(status!.data)).not.toContain(secret!)
  })

  it('is idempotent and repairs drift without resending a known secret', async () => {
    const x = await setup()
    await enableBot(x)
    x.gh.reset()
    expect((await x.prov.run(x.bot.id)).hooks[0]!.data.lastAction).toBe('unchanged')
    expect(x.gh.writes()).toEqual([])

    Object.assign(x.gh.hooks[0]!, { active: false, events: ['push'] })
    const r = await x.prov.run(x.bot.id)
    expect(r.hooks[0]!.data.lastAction).toBe('updated')
    expect(x.gh.hooks[0]).toMatchObject({ active: true })
    expect(x.gh.writes().at(-1)!.body.config).not.toHaveProperty('secret')

    await x.s.secrets.set('GITHUB_WEBHOOK_SECRET', 'rotated-webhook-secret', x.emp(x.bot.id))
    await x.quiesce()
    expect(x.gh.hooks).toHaveLength(1)
    expect(x.gh.hooks[0]!.config.secret).toBe('rotated-webhook-secret')
  })

  it('records the 404 of a token without admin with what to do, and the hooks token fixes it', async () => {
    const x = await setup()
    await enableBot(x, 'ghp-write', 'write')
    expect(x.gh.hooks).toHaveLength(0)
    const [status] = await x.statusOf(x.bot.id)
    expect(status!.data).toMatchObject({ status: 'error', githubRepo: 'acme/app' })
    expect(status!.data.error).toMatch(/needs admin on the repository.*set GITHUB_HOOKS_TOKEN/)
    expect(status!.data.error).not.toContain('ghp-write')

    x.gh.tokens.set('ghp-hooks', 'admin')
    await x.s.secrets.set('GITHUB_HOOKS_TOKEN', 'ghp-hooks', { type: 'global' })
    await x.quiesce()
    const [fixed] = await x.statusOf(x.bot.id)
    expect(fixed!.data.status).toBe('ok')
    expect(x.gh.calls.filter((c) => c.method !== 'GET').every((c) => c.token === 'ghp-hooks')).toBe(true)
  })

  it('removes the hook of a repository that is no longer linked', async () => {
    const x = await setup()
    await enableBot(x)
    await x.s.directory.projects.update(x.project.id, {
      repositories: [{ url: `${GITHUB_URL}/acme/app.git` }, { url: 'git@github.test:acme/web.git' }],
    })
    await x.quiesce()
    expect(x.gh.hooks.map((h) => h.repo).sort()).toEqual(['acme/app', 'acme/web'])
    await x.s.directory.projects.update(x.project.id, { repositories: [{ url: 'git@github.test:acme/web.git' }] })
    await x.quiesce()
    expect(x.gh.hooks.map((h) => h.repo)).toEqual(['acme/web'])
    expect((await x.statusOf(x.bot.id)).map((r) => r.data.githubRepo)).toEqual(['acme/web'])
  })

  it('is off without PUBLIC_URL', async () => {
    const x = await setup({ publicUrl: null })
    await enableBot(x)
    expect(x.prov.enabled).toBe(false)
    expect(x.gh.calls).toEqual([])
    const status = await x.app.req('GET', '/api/integrations/status')
    expect(status.body.githubHooks).toMatchObject({ enabled: false, reason: expect.stringContaining('PUBLIC_URL') })
  })

  it('accepts a delivery signed with the generated secret on the per-employee route, and shows the status', async () => {
    const x = await setup()
    await enableBot(x)
    const hook = x.gh.hooks[0]!
    const payload = {
      action: 'opened',
      sender: { login: 'ana' },
      repository: { id: 1, full_name: 'acme/app' },
      issue: { number: 9, title: 'Broken', state: 'open', assignees: [], labels: [] },
    }
    const body = JSON.stringify(payload)
    const send = (secret: string, delivery: string) =>
      x.app.a.app.request(new URL(hook.config.url).pathname, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'issues',
          'x-github-delivery': delivery,
          'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
        },
        body,
      })
    expect((await send('not-the-secret', 'd-bad')).status).toBe(401)
    expect((await send(hook.config.secret!, 'd-good')).status).toBe(200)
    await x.s.integrations!.idle()
    const event = await until(
      async () =>
        (await x.s.rawEvents.query({ source: 'integration:github' })).find((e) => (e.data.payload as any)?.number === 9),
      'the issue event',
    )
    expect(event.data).toMatchObject({
      type: 'issue.opened',
      employeeId: x.bot.id,
      subject: { system: 'github', id: 'acme/app#9' },
    })

    const r = await x.app.req('GET', '/api/integrations/status')
    expect(r.body.enabled).toEqual(['github'])
    expect(r.body.githubHooks).toMatchObject({ enabled: true, provisioningToken: false })
    const bot = r.body.employees.find((e: any) => e.id === x.bot.id)
    expect(bot.integrations.github).toEqual({ token: true, webhookSecret: true })
    expect(bot.githubHooks).toEqual([expect.objectContaining({ githubRepo: 'acme/app', status: 'ok' })])
    expect(JSON.stringify(r.body)).not.toContain('ghp-bot')
  })
})
