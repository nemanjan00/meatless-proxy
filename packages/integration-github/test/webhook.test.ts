import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createGithubIntegration, dedupeKey, handleGithubWebhook, mapGithubEvent, verifyGithubSignature } from '../src/index.ts'

const SECRET = 'whsec-test'
const sign = (body: string, secret = SECRET) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`

const repository = { id: 42, full_name: 'acme/widgets' }
const ana = { login: 'ana', id: 11 }
const bot = { login: 'widgets-bot', id: 7 }

const deliver = (event: string, payload: unknown, opts: { delivery?: string; secret?: string; method?: string } = {}) => {
  const body = JSON.stringify(payload)
  return handleGithubWebhook(
    {
      method: opts.method ?? 'POST',
      headers: {
        'x-github-event': event,
        'x-hub-signature-256': sign(body, opts.secret),
        ...(opts.delivery ? { 'x-github-delivery': opts.delivery } : {}),
      },
      body,
      query: {},
    },
    SECRET,
  )
}

const pull = (extra: Record<string, unknown> = {}) => ({
  number: 12,
  title: 'Fix rounding',
  body: 'Rounds to cents. cc @widgets-bot',
  html_url: 'https://github.com/acme/widgets/pull/12',
  state: 'open',
  draft: false,
  merged: false,
  head: { ref: 'mp/widgets-bot/fix-rounding', sha: 'abc123' },
  base: { ref: 'main' },
  labels: [{ name: 'bug' }],
  assignees: [bot],
  requested_reviewers: [ana],
  ...extra,
})

describe('verification', () => {
  it('accepts a correct HMAC signature and rejects a wrong, missing or malformed one', () => {
    const body = '{"a":1}'
    expect(verifyGithubSignature(sign(body), body, SECRET)).toBe(true)
    expect(verifyGithubSignature(sign(body, 'other'), body, SECRET)).toBe(false)
    expect(verifyGithubSignature(sign(body), `${body} `, SECRET)).toBe(false)
    expect(verifyGithubSignature(undefined, body, SECRET)).toBe(false)
    expect(verifyGithubSignature('sha1=abc', body, SECRET)).toBe(false)
    expect(verifyGithubSignature(sign(body), body, '')).toBe(false)
  })

  it('answers 401 to a bad signature, 405 to other methods and 400 to bad JSON, with no events', () => {
    expect(deliver('push', {}, { secret: 'wrong' })).toMatchObject({ status: 401, events: [] })
    expect(deliver('push', {}, { method: 'GET' })).toMatchObject({ status: 405, events: [] })
    const bad = handleGithubWebhook(
      { method: 'POST', headers: { 'x-github-event': 'push', 'x-hub-signature-256': sign('{') }, body: '{', query: {} },
      SECRET,
    )
    expect(bad).toMatchObject({ status: 400, events: [] })
  })

  it('acknowledges ping and unknown events with 200 and no events, so GitHub keeps the hook', () => {
    expect(deliver('ping', { zen: 'Keep it logically awesome.' })).toMatchObject({ status: 200, events: [] })
    expect(deliver('star', { action: 'created', repository })).toMatchObject({ status: 200, events: [] })
  })

  it('the integration verifies with its own secret', async () => {
    const gh = createGithubIntegration({ secrets: { token: 't', webhookSecret: SECRET } })
    const body = JSON.stringify({ action: 'opened', pull_request: pull(), repository, sender: ana })
    const r = await gh.handleWebhook({
      method: 'POST',
      headers: { 'x-github-event': 'pull_request', 'x-hub-signature-256': sign(body) },
      body,
      query: {},
    })
    expect(r.events).toHaveLength(1)
  })
})

describe('dedupe keys', () => {
  it('uses the delivery id, the same on redelivery, else a body hash', () => {
    const a = deliver('pull_request', { action: 'opened', pull_request: pull(), repository, sender: ana }, { delivery: 'd-1' })
    expect(a.events[0]!.dedupeKey).toBe('github:pull_request:d-1')
    expect(dedupeKey({}, '{"x":1}', 'push')).toMatch(/^github:push:[0-9a-f]{32}$/)
    expect(dedupeKey({}, '{"x":1}', 'push')).toBe(dedupeKey({}, '{"x":1}', 'push'))
  })

  it('workflow runs get one key per run, attempt and state, whatever the delivery', () => {
    const run = (action: string, attempt = 1) =>
      deliver(
        'workflow_run',
        {
          action,
          workflow_run: {
            id: 3002,
            run_attempt: attempt,
            name: 'CI',
            status: 'completed',
            conclusion: 'failure',
            head_branch: 'x',
            pull_requests: [],
          },
          repository,
        },
        { delivery: `d-${Math.random()}` },
      ).events[0]!.dedupeKey
    expect(run('completed')).toBe(run('completed'))
    expect(run('completed', 2)).not.toBe(run('completed'))
  })
})

describe('event mapping', () => {
  it('pull requests: opened, new commits, review requested, merged and closed', () => {
    const opened = mapGithubEvent('pull_request', { action: 'opened', pull_request: pull(), repository, sender: ana })!
    expect(opened).toMatchObject({
      source: 'integration:github',
      type: 'pull_request.opened',
      subject: { system: 'github', id: 'acme/widgets#12' },
      actor: { system: 'github', id: 'ana' },
      text: 'GitHub acme/widgets#12 "Fix rounding": pull request opened by @ana',
      payload: {
        repo: 'acme/widgets',
        number: 12,
        head_branch: 'mp/widgets-bot/fix-rounding',
        base_branch: 'main',
        labels: ['bug'],
        assignees: ['widgets-bot'],
        reviewers: ['ana'],
        actor: 'ana',
        new_commits: false,
      },
    })
    const pushed = mapGithubEvent('pull_request', { action: 'synchronize', pull_request: pull(), repository, sender: bot })!
    expect(pushed).toMatchObject({ type: 'pull_request.updated', payload: { new_commits: true } })
    expect(pushed.text).toMatch(/updated \(new commits pushed\) by @widgets-bot$/)
    const asked = mapGithubEvent('pull_request', {
      action: 'review_requested',
      requested_reviewer: bot,
      pull_request: pull(),
      repository,
      sender: ana,
    })!
    expect(asked.text).toMatch(/review requested from @widgets-bot/)
    expect(asked.payload).toMatchObject({ requested_reviewer: 'widgets-bot' })
    expect(
      mapGithubEvent('pull_request', {
        action: 'closed',
        pull_request: pull({ merged: true, state: 'closed' }),
        repository,
        sender: ana,
      }),
    ).toMatchObject({
      type: 'pull_request.merged',
      payload: { state: 'merged' },
    })
    expect(
      mapGithubEvent('pull_request', { action: 'closed', pull_request: pull({ state: 'closed' }), repository, sender: ana })!
        .type,
    ).toBe('pull_request.closed')
    expect(mapGithubEvent('pull_request', { action: 'auto_merge_enabled', pull_request: pull(), repository })).toBeNull()
  })

  it('reviews: approval, changes requested as a comment, and empty comment reviews dropped', () => {
    const review = (state: string, body: string | null) =>
      mapGithubEvent('pull_request_review', {
        action: 'submitted',
        review: { id: 5, state, body, user: ana, html_url: 'u' },
        pull_request: pull(),
        repository,
        sender: ana,
      })
    expect(review('approved', null)).toMatchObject({ type: 'pull_request.approved', subject: { id: 'acme/widgets#12' } })
    expect(review('changes_requested', 'Please add a test')).toMatchObject({
      type: 'comment.created',
      text: 'GitHub acme/widgets#12 "Fix rounding": changes requested by @ana: Please add a test',
      payload: { on: 'pull_request', review_state: 'changes_requested', body: 'Please add a test' },
    })
    expect(review('commented', null)).toBeNull()
    expect(review('commented', 'Looks fine overall')!.type).toBe('comment.created')
  })

  it('review comments carry the thread to reply in, the path and the line', () => {
    const c = mapGithubEvent('pull_request_review_comment', {
      action: 'created',
      comment: { id: 502, in_reply_to_id: 501, body: 'And here', path: 'src/app.ts', line: 3, user: ana, html_url: 'u' },
      pull_request: pull(),
      repository,
    })!
    expect(c).toMatchObject({
      type: 'comment.created',
      subject: { id: 'acme/widgets#12' },
      text: 'GitHub acme/widgets#12 "Fix rounding": review comment by @ana on src/app.ts:3: And here',
      payload: { comment_id: 502, thread: 501, path: 'src/app.ts', line: 3, author: 'ana' },
    })
    expect(
      mapGithubEvent('pull_request_review_comment', { action: 'edited', comment: {}, pull_request: pull(), repository }),
    ).toBeNull()
  })

  it('issue comments say whether they are on a pull request or an issue', () => {
    const onIssue = mapGithubEvent('issue_comment', {
      action: 'created',
      issue: { number: 7, title: 'Off by a cent' },
      comment: { id: 9, body: '@widgets-bot can you look?', user: ana },
      repository,
    })!
    expect(onIssue).toMatchObject({
      subject: { id: 'acme/widgets#7' },
      payload: { on: 'issue', body: '@widgets-bot can you look?', system: false },
    })
    const onPr = mapGithubEvent('issue_comment', {
      action: 'created',
      issue: { number: 12, title: 'Fix rounding', pull_request: { url: 'x' } },
      comment: { id: 10, body: 'ok', user: { login: 'ci-helper[bot]', type: 'Bot' } },
      repository,
    })!
    expect(onPr.payload).toMatchObject({ on: 'pull_request', system: true })
  })

  it('issues: opened, assigned, closed; pull requests seen as issues are skipped', () => {
    const issue = {
      number: 7,
      title: 'Off by a cent',
      body: 'Totals differ',
      state: 'open',
      labels: [{ name: 'bug' }],
      assignees: [bot],
    }
    expect(mapGithubEvent('issues', { action: 'opened', issue, repository, sender: ana })).toMatchObject({
      type: 'issue.opened',
      subject: { id: 'acme/widgets#7' },
      payload: { assignees: ['widgets-bot'], labels: ['bug'], description: 'Totals differ' },
    })
    expect(mapGithubEvent('issues', { action: 'assigned', assignee: bot, issue, repository, sender: ana })!.text).toBe(
      'GitHub acme/widgets#7 "Off by a cent": issue updated (assigned @widgets-bot) by @ana',
    )
    expect(mapGithubEvent('issues', { action: 'closed', issue: { ...issue, state: 'closed' }, repository })!.type).toBe(
      'issue.closed',
    )
    expect(mapGithubEvent('issues', { action: 'opened', issue: { ...issue, pull_request: {} }, repository })).toBeNull()
  })

  it('pushes to branches (not tags), with new and deleted branches', () => {
    const push = mapGithubEvent('push', {
      ref: 'refs/heads/mp/widgets-bot/fix',
      before: '0000000000000000000000000000000000000000',
      after: 'abc',
      created: true,
      commits: [{ id: 'abcdef123456', message: 'Fix\n\nbody', author: { name: 'Bot' } }],
      repository,
      sender: bot,
    })!
    expect(push).toMatchObject({
      type: 'push',
      subject: { id: 'acme/widgets@mp/widgets-bot/fix' },
      text: 'GitHub acme/widgets@mp/widgets-bot/fix: @widgets-bot pushed 1 commit (new branch)',
      payload: { created: true, commits: [{ id: 'abcdef12', title: 'Fix', author: 'Bot' }] },
    })
    expect(mapGithubEvent('push', { ref: 'refs/heads/x', deleted: true, after: '0000', repository, sender: ana })!.text).toMatch(
      /deleted the branch/,
    )
    expect(mapGithubEvent('push', { ref: 'refs/tags/v1', repository })).toBeNull()
  })

  it('workflow runs map to pipeline events on the pull request, or on the branch', () => {
    const run = (action: string, conclusion: string | null, prs: unknown[] = []) =>
      mapGithubEvent('workflow_run', {
        action,
        workflow_run: {
          id: 3002,
          name: 'CI',
          status: action === 'completed' ? 'completed' : 'in_progress',
          conclusion,
          head_branch: 'fix',
          head_sha: 'abc',
          pull_requests: prs,
          triggering_actor: bot,
        },
        repository,
      })
    expect(run('completed', 'failure', [{ number: 12, base: { repo: { id: 42 } } }])).toMatchObject({
      type: 'pipeline.failed',
      subject: { id: 'acme/widgets#12' },
      text: 'GitHub acme/widgets#12: workflow "CI" run 3002 failed',
      payload: { run_id: 3002, pull_request: 12, actor: 'widgets-bot' },
    })
    expect(run('completed', 'success')).toMatchObject({ type: 'pipeline.succeeded', subject: { id: 'acme/widgets@fix' } })
    expect(run('completed', 'cancelled')!.type).toBe('pipeline.canceled')
    expect(run('in_progress', null)!.type).toBe('pipeline.running')
    expect(run('requested', null)).toBeNull()
    expect(run('completed', 'skipped')).toBeNull()
    // A pull request from a fork is listed for its own repository: it isn't this one's.
    expect(run('completed', 'failure', [{ number: 3, base: { repo: { id: 99 } } }])!.subject).toEqual({
      system: 'github',
      id: 'acme/widgets@fix',
    })
  })

  it('failed jobs and other apps’ failed checks map to job.failed; Actions check runs are skipped', () => {
    expect(
      mapGithubEvent('workflow_job', {
        action: 'completed',
        workflow_job: {
          id: 4001,
          run_id: 3002,
          name: 'test',
          workflow_name: 'CI',
          conclusion: 'failure',
          head_branch: 'fix',
          steps: [{ name: 'npm test', conclusion: 'failure' }],
        },
        repository,
      }),
    ).toMatchObject({
      type: 'job.failed',
      subject: { id: 'acme/widgets@fix' },
      text: 'GitHub acme/widgets@fix: job test (CI) failed at step "npm test"',
      payload: { job_id: 4001 },
    })
    expect(
      mapGithubEvent('workflow_job', { action: 'completed', workflow_job: { conclusion: 'success' }, repository }),
    ).toBeNull()
    expect(
      mapGithubEvent('check_run', {
        action: 'completed',
        check_run: {
          id: 1,
          name: 'coverage',
          app: { slug: 'cov-app', name: 'Cov' },
          conclusion: 'failure',
          check_suite: { head_branch: 'fix' },
          pull_requests: [{ number: 12 }],
          output: { title: 'Dropped to 80%' },
        },
        repository,
      }),
    ).toMatchObject({
      type: 'job.failed',
      subject: { id: 'acme/widgets#12' },
      text: 'GitHub acme/widgets#12: check coverage (Cov) failed: Dropped to 80%',
    })
    expect(
      mapGithubEvent('check_run', {
        action: 'completed',
        check_run: { app: { slug: 'github-actions' }, conclusion: 'failure' },
        repository,
      }),
    ).toBeNull()
  })

  it('never puts anyone’s email in the payload', () => {
    const push = mapGithubEvent('push', {
      ref: 'refs/heads/x',
      commits: [{ id: 'a', message: 'm', author: { name: 'Ana', email: 'ana@example.com' } }],
      pusher: { name: 'ana', email: 'ana@example.com' },
      repository,
      sender: ana,
    })!
    expect(JSON.stringify(push)).not.toMatch(/@example\.com/)
  })
})
