import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createGithubClient,
  createGithubHooks,
  type GithubHooks,
  githubRepoPath,
  HOOK_EVENTS,
  insecureSslFor,
} from '../src/index.ts'
import { type FakeGithub, startFakeGithub, TOKEN } from './fake-github.ts'

let fake: FakeGithub
let hooks: GithubHooks
const repo = 'acme/widgets'
const url = 'https://mp.example.com/webhooks/github/emp_1'

beforeEach(async () => {
  fake = await startFakeGithub()
  hooks = createGithubHooks(createGithubClient({ baseUrl: fake.baseUrl, token: TOKEN, retryBaseMs: 1, maxRetries: 0 }))
})
afterEach(async () => {
  await fake.close()
})

describe('repository hooks', () => {
  it('creates the hook once, with JSON, the secret, SSL verification and the events', async () => {
    const r = await hooks.ensureRepoHook(repo, { url, secret: 's1' })
    expect(r.action).toBe('created')
    expect(fake.state.hooks).toHaveLength(1)
    expect(fake.state.hooks[0]).toMatchObject({
      active: true,
      events: [...HOOK_EVENTS],
      config: { url, content_type: 'json', insecure_ssl: '0', secret: 's1' },
    })
    const again = await hooks.ensureRepoHook(repo, { url, secret: 's1', secretKnownFor: r.hook.id })
    expect(again).toMatchObject({ action: 'unchanged', changed: [] })
    expect(fake.state.hooks).toHaveLength(1)
  })

  it('sets the secret again when it isn’t known to be on the hook', async () => {
    const r = await hooks.ensureRepoHook(repo, { url, secret: 's1' })
    const again = await hooks.ensureRepoHook(repo, { url, secret: 's2' })
    expect(again).toMatchObject({ action: 'updated', changed: ['secret'] })
    expect(fake.state.hooks[0].config.secret).toBe('s2')
    const other = await hooks.ensureRepoHook(repo, { url, secret: 's3', secretKnownFor: r.hook.id + 100 })
    expect(other.changed).toContain('secret')
  })

  it('repairs drift: events, a disabled hook, the content type and SSL verification', async () => {
    const r = await hooks.ensureRepoHook(repo, { url, secret: 's1' })
    Object.assign(fake.state.hooks[0], { active: false, events: ['*'] })
    fake.state.hooks[0].config.content_type = 'form'
    fake.state.hooks[0].config.insecure_ssl = '1'
    const fixed = await hooks.ensureRepoHook(repo, { url, secret: 's1', secretKnownFor: r.hook.id })
    expect(fixed).toMatchObject({ action: 'updated', changed: ['events', 'active', 'content_type', 'insecure_ssl'] })
    expect(fake.state.hooks[0]).toMatchObject({
      active: true,
      events: [...HOOK_EVENTS],
      config: { content_type: 'json', insecure_ssl: '0', secret: 's1' },
    })
  })

  it('removes duplicates with the same URL and keeps the one whose secret it knows', async () => {
    await hooks.ensureRepoHook(repo, { url, secret: 's1' })
    fake.state.hooks.push({
      id: 50,
      active: true,
      events: [...HOOK_EVENTS],
      config: { url: `${url}/`, content_type: 'json', insecure_ssl: '0' },
    })
    const r = await hooks.ensureRepoHook(repo, { url, secret: 's1', secretKnownFor: 50 })
    expect(r.removedDuplicates).toEqual([1])
    expect(fake.state.hooks.map((h) => h.id)).toEqual([50])
  })

  it('leaves other hooks alone and removes ours by id or URL; a missing hook is fine', async () => {
    fake.state.hooks.push({ id: 90, events: ['push'], config: { url: 'https://ci.example.com/hook' } })
    const r = await hooks.ensureRepoHook(repo, { url, secret: 's1' })
    expect(await hooks.removeRepoHook(repo, { url })).toBe(1)
    expect(await hooks.removeRepoHook(repo, r.hook.id)).toBe(0)
    expect(fake.state.hooks.map((h) => h.id)).toEqual([90])
  })

  it('a plain http URL turns SSL verification off', async () => {
    expect(insecureSslFor('http://localhost:3000/x')).toBe('1')
    await hooks.ensureRepoHook(repo, { url: 'http://mp.internal/webhooks/github', secret: 's' })
    expect(fake.state.hooks[0].config.insecure_ssl).toBe('1')
  })

  it('without admin on the repository GitHub answers 404, and the error says so', async () => {
    fake.state.hooksAllowed = false
    const err = await hooks.ensureRepoHook(repo, { url, secret: 's' }).catch((e) => e)
    expect(err.details.status).toBe(404)
  })
})

describe('repository URLs', () => {
  it('reads owner/repo from https, scp-like and ssh URLs on this GitHub', () => {
    expect(githubRepoPath('https://github.com/acme/widgets')).toBe('acme/widgets')
    expect(githubRepoPath('https://github.com/acme/widgets.git')).toBe('acme/widgets')
    expect(githubRepoPath('https://github.com/acme/widgets/pull/12')).toBe('acme/widgets')
    expect(githubRepoPath('git@github.com:acme/widgets.git')).toBe('acme/widgets')
    expect(githubRepoPath('ssh://git@github.com:22/acme/widgets.git')).toBe('acme/widgets')
    expect(githubRepoPath('git@ghe.example.com:acme/widgets.git', 'https://ghe.example.com')).toBe('acme/widgets')
    expect(githubRepoPath('https://github.com/acme/widgets', 'https://ghe.example.com')).toBe('acme/widgets')
  })

  it('anything else is not GitHub', () => {
    expect(githubRepoPath('git@gitlab.com:acme/widgets.git')).toBeNull()
    expect(githubRepoPath('https://gitlab.com/acme/widgets')).toBeNull()
    expect(githubRepoPath('https://github.com/acme')).toBeNull()
    expect(githubRepoPath('local:widgets')).toBeNull()
    expect(githubRepoPath('not a url')).toBeNull()
  })
})
