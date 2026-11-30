import { isMpError } from '@mp/core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { apiUrlOf, assertNotMerging, createGithubClient, graphqlUrlOf, nextLink, parseRetryAfter, repoRef } from '../src/index.ts'
import { type FakeGithub, startFakeGithub, TOKEN } from './fake-github.ts'

let fake: FakeGithub
beforeEach(async () => {
  fake = await startFakeGithub()
})
afterEach(async () => {
  await fake.close()
})

const clientFor = (extra: Record<string, unknown> = {}) =>
  createGithubClient({ baseUrl: fake.baseUrl, token: TOKEN, retryBaseMs: 1, retryMaxMs: 20, ...extra })

describe('addresses', () => {
  it('maps github.com to api.github.com and Enterprise Server to /api/v3', () => {
    expect(apiUrlOf('https://github.com')).toBe('https://api.github.com')
    expect(apiUrlOf('https://github.com/')).toBe('https://api.github.com')
    expect(apiUrlOf('https://ghe.example.com')).toBe('https://ghe.example.com/api/v3')
    expect(apiUrlOf('https://ghe.example.com/api/v3')).toBe('https://ghe.example.com/api/v3')
    expect(graphqlUrlOf('https://github.com')).toBe('https://api.github.com/graphql')
    expect(graphqlUrlOf('https://ghe.example.com')).toBe('https://ghe.example.com/api/graphql')
  })

  it('checks owner/name', () => {
    expect(repoRef('acme/widgets')).toBe('acme/widgets')
    expect(repoRef('/acme/widgets.git/')).toBe('acme/widgets')
    expect(() => repoRef('acme')).toThrow(/owner\/name/)
    expect(() => repoRef('a/b/c')).toThrow(/owner\/name/)
  })

  it('reads the next page from a Link header and Retry-After in seconds or as a date', () => {
    expect(nextLink('<https://x/a?page=2>; rel="next", <https://x/a?page=5>; rel="last"')).toBe('https://x/a?page=2')
    expect(nextLink('<https://x/a?page=1>; rel="prev"')).toBeUndefined()
    expect(nextLink(null)).toBeUndefined()
    expect(parseRetryAfter('3', 0)).toBe(3000)
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4000)).toBe(6000)
  })
})

describe('requests', () => {
  it('retries 5xx and 429 with Retry-After, then succeeds', async () => {
    fake.inject(/GET \/user$/, { status: 502, body: 'bad gateway' })
    fake.inject(/GET \/user$/, { status: 429, headers: { 'retry-after': '0' }, body: '{"message":"slow down"}' })
    expect((await clientFor().get('/user')).login).toBe('widgets-bot')
    expect(fake.requests.filter((r) => r.path === '/user')).toHaveLength(3)
  })

  it('retries a secondary rate limit (403 with Retry-After), but not a plain 403', async () => {
    fake.inject(/GET \/user$/, { status: 403, headers: { 'retry-after': '0' }, body: '{"message":"secondary rate limit"}' })
    expect((await clientFor().get('/user')).login).toBe('widgets-bot')
    fake.inject(/GET \/user$/, { status: 403, body: '{"message":"Resource not accessible by personal access token"}' })
    const err = await clientFor()
      .get('/user')
      .catch((e) => e)
    expect(isMpError(err, 'integration_request')).toBe(true)
    expect(err.details.status).toBe(403)
    expect(err.message).toMatch(/Resource not accessible/)
  })

  it('gives up with UnavailableError after the retries', async () => {
    fake.inject(/GET \/user$/, { status: 503, body: '{}' }, 10)
    const err = await clientFor({ maxRetries: 2 })
      .get('/user')
      .catch((e) => e)
    expect(err.code).toBe('unavailable')
    expect(fake.requests.filter((r) => r.path === '/user')).toHaveLength(3)
  })

  it('network errors are retried and the token never appears in errors', async () => {
    const failing: typeof fetch = async () => {
      throw new Error(`connect failed with ${TOKEN}`)
    }
    const err = await createGithubClient({ baseUrl: fake.baseUrl, token: TOKEN, fetch: failing, maxRetries: 1, retryBaseMs: 1 })
      .get('/user')
      .catch((e) => e)
    expect(err.code).toBe('unavailable')
    expect(err.message).not.toContain(TOKEN)
    expect(err.message).toContain('[redacted]')
    fake.inject(/GET \/user$/, { status: 400, body: JSON.stringify({ message: `bad ${TOKEN}` }) })
    const err2 = await clientFor()
      .get('/user')
      .catch((e) => e)
    expect(err2.message).not.toContain(TOKEN)
  })

  it('includes GitHub’s field errors in the message', async () => {
    fake.inject(/POST .*\/pulls$/, {
      status: 422,
      body: JSON.stringify({ message: 'Validation Failed', errors: [{ message: 'A pull request already exists for acme:x.' }] }),
    })
    const err = await clientFor()
      .post('/repos/acme/widgets/pulls', { title: 't', head: 'x', base: 'main' })
      .catch((e) => e)
    expect(err.message).toMatch(/Validation Failed: A pull request already exists/)
  })

  it('GraphQL errors throw, NOT_FOUND as a 404', async () => {
    const err = await clientFor()
      .graphql('query { repository { pullRequest { reviewThreads } } }', { number: 999 })
      .catch((e) => e)
    expect(isMpError(err, 'integration_request')).toBe(true)
    expect(err.details.status).toBe(404)
  })
})

describe('the merge guard', () => {
  const denied = (method: string, path: string, body?: unknown) => {
    try {
      assertNotMerging(method, path, body)
      return false
    } catch (e) {
      return isMpError(e, 'denied')
    }
  }

  it('refuses merging, approving, auto-merge and writing branches through the API', () => {
    expect(denied('PUT', '/repos/acme/widgets/pulls/12/merge')).toBe(true)
    expect(denied('POST', '/repos/acme/widgets/merges', { base: 'main', head: 'x' })).toBe(true)
    expect(denied('POST', '/repos/acme/widgets/merge-upstream', { branch: 'main' })).toBe(true)
    expect(denied('POST', '/repos/acme/widgets/pulls/12/reviews', { event: 'APPROVE' })).toBe(true)
    expect(denied('POST', '/repos/acme/widgets/pulls/12/reviews/5/events', { event: 'approve' })).toBe(true)
    expect(denied('PATCH', '/repos/acme/widgets/pulls/12', { merge_method: 'squash' })).toBe(true)
    expect(denied('PUT', '/repos/acme/widgets/contents/README.md', { message: 'm', content: 'eA==' })).toBe(true)
    expect(denied('PATCH', '/repos/acme/widgets/git/refs/heads/main', { sha: 'abc', force: true })).toBe(true)
    expect(denied('POST', '/repos/acme/widgets/git/commits', {})).toBe(true)
    for (const m of [
      'mergePullRequest',
      'enablePullRequestAutoMerge',
      'addPullRequestReview',
      'createCommitOnBranch',
      'updateRef',
    ])
      expect(denied('POST', '/graphql', { query: `mutation { ${m}(input: {}) { clientMutationId } }` })).toBe(true)
  })

  it('allows reading, commenting, review comments and draft changes', () => {
    expect(denied('GET', '/repos/acme/widgets/pulls/12/merge')).toBe(false)
    expect(denied('PATCH', '/repos/acme/widgets/pulls/12', { title: 't', state: 'closed' })).toBe(false)
    expect(denied('POST', '/repos/acme/widgets/pulls/12/reviews', { event: 'COMMENT', body: 'x' })).toBe(false)
    expect(denied('POST', '/repos/acme/widgets/issues/12/comments', { body: 'merge it?' })).toBe(false)
    expect(
      denied('POST', '/graphql', {
        query: 'mutation($id: ID!) { convertPullRequestToDraft(input: { pullRequestId: $id }) { clientMutationId } }',
      }),
    ).toBe(false)
    expect(denied('POST', '/graphql', { query: 'query { viewer { login } } # mergePullRequest' })).toBe(false)
  })

  it('the client refuses before sending anything', async () => {
    const err = await clientFor()
      .put('/repos/acme/widgets/pulls/12/merge', {})
      .catch((e) => e)
    expect(isMpError(err, 'denied')).toBe(true)
    const gerr = await clientFor()
      .graphql('mutation($id: ID!) { mergePullRequest(input: { pullRequestId: $id }) { clientMutationId } }', { id: 'x' })
      .catch((e) => e)
    expect(isMpError(gerr, 'denied')).toBe(true)
    expect(fake.requests).toHaveLength(0)
  })

  it('works the same against an Enterprise Server API under /api/v3', async () => {
    const err = await clientFor()
      .request('PUT', `${fake.apiUrl}/repos/acme/widgets/pulls/12/merge`)
      .catch((e) => e)
    expect(isMpError(err, 'denied')).toBe(true)
  })
})
