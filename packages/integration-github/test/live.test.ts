import { describe, expect, it } from 'vitest'
import { createGithubIntegration } from '../src/index.ts'

// Opt-in: one harmless read (GET /user) against a real GitHub. Needs MP_LIVE_GITHUB=1 and
// GITHUB_TOKEN; GITHUB_BASE_URL is optional (default https://github.com).
const live = process.env.MP_LIVE_GITHUB === '1'

describe.skipIf(!live)('GitHub live smoke test (MP_LIVE_GITHUB=1)', () => {
  it('reads the current user', { timeout: 30_000 }, async () => {
    const token = process.env.GITHUB_TOKEN
    if (!token) throw new Error('set GITHUB_TOKEN')
    const github = createGithubIntegration({
      secrets: { token, webhookSecret: 'unused' },
      ...(process.env.GITHUB_BASE_URL ? { baseUrl: process.env.GITHUB_BASE_URL } : {}),
      retry: { maxRetries: 1 },
    })
    const me = await github.client.get('/user')
    expect(typeof me.login).toBe('string')
    expect(await github.resolveUser!(me.login)).toMatchObject({ handle: { system: 'github', id: me.login } })
  })
})
