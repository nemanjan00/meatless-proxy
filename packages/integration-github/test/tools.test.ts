import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { commentWithLinks, createGithubIntegration, type GithubIntegration, TOOL_NAMES } from '../src/index.ts'
import { type FakeGithub, startFakeGithub, TOKEN } from './fake-github.ts'

let fake: FakeGithub
let integration: GithubIntegration
let client: Client

const connect = async (i: GithubIntegration) => {
  const [c, s] = InMemoryTransport.createLinkedPair()
  await i.createMcpServer().connect(s)
  const cl = new Client({ name: 'test', version: '0.0.0' })
  await cl.connect(c)
  return cl
}

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r: any = await client.callTool({ name, arguments: args })
  const text = r.content?.[0]?.text ?? ''
  return { isError: !!r.isError, data: JSON.parse(text) }
}
const ok = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await call(name, args)
  if (r.isError) throw new Error(`${name} failed: ${JSON.stringify(r.data)}`)
  return r.data
}
const lastRequest = (method: string, pathPart: string) =>
  [...fake.requests].reverse().find((r) => r.method === method && r.path.endsWith(pathPart))!

const repo = 'acme/widgets'

beforeEach(async () => {
  fake = await startFakeGithub()
  integration = createGithubIntegration({
    secrets: { token: TOKEN, webhookSecret: 'whsec-test' },
    baseUrl: fake.baseUrl,
    retry: { retryBaseMs: 1, retryMaxMs: 20 },
  })
  client = await connect(integration)
})
afterEach(async () => {
  await client.close()
  await fake.close()
})

describe('tools list', () => {
  it('exposes exactly the documented tools, with descriptions', async () => {
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort())
    for (const t of tools) expect(t.description!.length).toBeGreaterThan(20)
  })

  it('has no merge, approve or auto-merge tool, and no tool argument that could merge (the hard rule)', async () => {
    const { tools } = await client.listTools()
    for (const t of tools) {
      expect(t.name).not.toMatch(/merge|approv|accept|auto/i)
      const props = Object.keys((t.inputSchema as any).properties ?? {})
      for (const p of props) expect(p).not.toMatch(/merge|approv|auto|squash|event/i)
    }
    for (const forbidden of ['merge_pull_request', 'approve_pull_request', 'enable_auto_merge', 'merge']) {
      const r: any = await client
        .callTool({ name: forbidden, arguments: { repo, number: 12 } })
        .catch((e: Error) => ({ error: e.message }))
      expect(r.isError || r.error).toBeTruthy()
    }
    expect(fake.requests.some((r) => /\/merge$|\/reviews$/.test(r.path))).toBe(false)
  })

  it('drops arguments that could merge: an update with merge fields only changes what it may', async () => {
    await ok('update_pull_request', { repo, number: 12, title: 'Renamed', merge_method: 'squash', auto_merge: true } as any)
    const patch = lastRequest('PATCH', '/pulls/12')
    expect(patch.body).toEqual({ title: 'Renamed' })
    expect(fake.state.pulls[0].merged).toBe(false)
  })

  it('has no webhook or admin tool: managing hooks is the harness’s job, never the model’s', async () => {
    const { tools } = await client.listTools()
    for (const t of tools) {
      expect(t.name).not.toMatch(/hook|admin|member|permission|protect|token|key|setting|collaborator/i)
      expect(t.description ?? '').not.toMatch(/webhook/i)
    }
  })
})

describe('repository and files', () => {
  it('get_repo returns the compact repository with clone URLs and permissions', async () => {
    const r = await ok('get_repo', { repo })
    expect(r).toMatchObject({
      repo: 'acme/widgets',
      default_branch: 'main',
      ssh_url: 'git@github.example.com:acme/widgets.git',
      visibility: 'private',
      permissions: ['push', 'triage', 'pull'],
    })
    expect(lastRequest('GET', '/repos/acme/widgets').headers.authorization).toBe(`Bearer ${TOKEN}`)
    expect(lastRequest('GET', '/repos/acme/widgets').headers['x-github-api-version']).toBe('2022-11-28')
  })

  it('rejects a repo that is not owner/name, and reports 404s', async () => {
    expect((await call('get_repo', { repo: 'widgets/x/y' })).data.error).toMatch(/owner\/name/)
    const r = await call('get_repo', { repo: 'acme/nope' })
    expect(r).toMatchObject({ isError: true, data: { status: 404, code: 'integration_request' } })
  })

  it('list_branches follows Link pagination, marks the default, and searches by name', async () => {
    const all = await ok('list_branches', { repo, limit: 100 })
    expect(all).toHaveLength(100)
    expect(all[0]).toEqual({ name: 'main', default: true, protected: true, commit: '0001abcd' })
    expect(fake.requests.filter((r) => r.path.endsWith('/branches')).length).toBe(1)
    const found = await ok('list_branches', { repo, search: 'F-12' })
    expect(found.map((b: any) => b.name)).toEqual([
      'feature/f-120',
      'feature/f-121',
      'feature/f-122',
      'feature/f-123',
      'feature/f-124',
      'feature/f-125',
      'feature/f-126',
      'feature/f-127',
    ])
    expect(fake.requests.filter((r) => r.path.endsWith('/branches')).length).toBeGreaterThan(2)
  })

  it('get_file reads raw content at the default branch or a ref, by lines, by grep, and refuses directories', async () => {
    const readme = await ok('get_file', { repo, path: 'README.md' })
    expect(readme).toEqual({ path: 'README.md', ref: 'main', size: 31, content: '# Widgets\n\nThe widget service.\n' })
    expect(lastRequest('GET', '/contents/README.md').headers.accept).toBe('application/vnd.github.raw')
    expect((await ok('get_file', { repo, path: '/README.md', ref: 'mp/widgets-bot/fix-rounding' })).content).toBe(
      '# Widgets (branch)\n',
    )
    const long = await ok('get_file', { repo, path: 'src/app.ts' })
    expect(long).toMatchObject({ truncated: true, from_line: 1, next: expect.stringMatching(/^start_line \d+ reads on$/) })
    expect(long.content.length).toBeLessThanOrEqual(15_000)
    const range = await ok('get_file', { repo, path: 'src/app.ts', start_line: 1, end_line: 2 })
    expect(range.content).toBe('export const round = (n: number) => Math.round(n * 100) / 100\n// filler')
    const grep = await ok('get_file', { repo, path: 'src/app.ts', grep: 'ROUND' })
    expect(grep).toMatchObject({ matches: 1, content: '1: export const round = (n: number) => Math.round(n * 100) / 100' })
    expect(await ok('get_file', { repo, path: 'assets/logo.png' })).toMatchObject({ binary: true })
    expect((await call('get_file', { repo, path: 'src' })).data.error).toMatch(/directory: list it with list_tree/)
  })

  it('list_tree lists a directory, or everything below it recursively', async () => {
    expect(await ok('list_tree', { repo })).toEqual([
      { path: 'README.md', type: 'file' },
      { path: 'src', type: 'dir' },
      { path: 'assets', type: 'dir' },
    ])
    expect(await ok('list_tree', { repo, path: 'src', recursive: true })).toEqual([{ path: 'src/app.ts', type: 'file' }])
    expect((await ok('list_tree', { repo, recursive: true })).length).toBe(5)
    expect((await call('list_tree', { repo, path: 'README.md' })).data.error).toMatch(/is a file/)
  })
})

describe('pull requests', () => {
  it('create_pull_request opens into the default branch, then sets labels, assignees and reviewers', async () => {
    const pr = await ok('create_pull_request', {
      repo,
      head_branch: 'mp/widgets-bot/fix-rounding',
      title: 'Round to cents',
      description: 'Tested with npm test.',
      draft: true,
      labels: ['bug'],
      assignees: ['@widgets-bot'],
      reviewers: ['ana'],
    })
    expect(pr).toMatchObject({
      number: 20,
      draft: true,
      head_branch: 'mp/widgets-bot/fix-rounding',
      base_branch: 'main',
      labels: ['bug'],
      assignees: ['widgets-bot'],
      reviewers: ['ana'],
      web_url: 'https://github.example.com/acme/widgets/pull/20',
    })
    expect(lastRequest('POST', '/pulls').body).toEqual({
      title: 'Round to cents',
      head: 'mp/widgets-bot/fix-rounding',
      base: 'main',
      body: 'Tested with npm test.',
      draft: true,
    })
  })

  it('create_pull_request reports GitHub’s validation errors, and warns about reviewers it could not request', async () => {
    const bad = await call('create_pull_request', { repo, head_branch: 'nope', title: 'x' })
    expect(bad).toMatchObject({ isError: true, data: { status: 422 } })
    expect(bad.data.error).toMatch(/Validation Failed.*head invalid/)
    const warned = await ok('create_pull_request', {
      repo,
      head_branch: 'feature/f-001',
      base_branch: 'main',
      title: 'y',
      reviewers: ['nobody'],
    })
    expect(warned.warnings[0]).toMatch(/collaborators/)
  })

  it('update_pull_request changes title, description, base branch, labels and draft state', async () => {
    const pr = await ok('update_pull_request', {
      repo,
      number: 12,
      title: 'Round invoices',
      description: 'New text',
      base_branch: 'release',
      add_labels: ['ready'],
      remove_labels: ['bug', 'missing-label'],
      draft: true,
    })
    expect(pr).toMatchObject({ title: 'Round invoices', base_branch: 'release', labels: ['ready'], draft: true })
    expect(lastRequest('PATCH', '/pulls/12').body).toEqual({ title: 'Round invoices', body: 'New text', base: 'release' })
    expect(lastRequest('POST', '/graphql').body.query).toMatch(/convertPullRequestToDraft/)
    const ready = await ok('update_pull_request', { repo, number: 12, draft: false, labels: ['a', 'b'] })
    expect(ready).toMatchObject({ draft: false, labels: ['a', 'b'] })
    expect(lastRequest('POST', '/graphql').body.query).toMatch(/markPullRequestReadyForReview/)
  })

  it('update_pull_request closes and reopens only its own pull requests', async () => {
    expect(await ok('update_pull_request', { repo, number: 12, state: 'close' })).toMatchObject({ state: 'closed' })
    expect(lastRequest('PATCH', '/pulls/12').body).toEqual({ state: 'closed' })
    expect(await ok('update_pull_request', { repo, number: 12, state: 'reopen' })).toMatchObject({ state: 'open' })
    const theirs = await call('update_pull_request', { repo, number: 10, state: 'reopen' })
    expect(theirs).toMatchObject({ isError: true, data: { code: 'denied' } })
    expect(theirs.data.error).toMatch(/only close or reopen pull requests you opened/)
    expect(fake.requests.some((r) => r.method === 'PATCH' && r.path.endsWith('/pulls/10'))).toBe(false)
  })

  it('update_pull_request with nothing to change says what it takes', async () => {
    expect((await call('update_pull_request', { repo, number: 12 })).data.error).toMatch(/nothing to update/)
  })

  it('get_pull_request has diff stats, the checks state and unresolved threads (GraphQL, with a REST fallback)', async () => {
    const pr = await ok('get_pull_request', { repo, number: 12 })
    expect(pr).toMatchObject({
      number: 12,
      state: 'open',
      diff: { files: 3, additions: 3, deletions: 1 },
      checks: { state: 'failed', failed_jobs: ['test'] },
      unresolved_threads: 1,
      threads: [{ comment_id: 501, author: 'ana', path: 'src/app.ts', line: 2, replies: 1 }],
    })
    fake.graphqlDown = true
    const fallback = await ok('get_pull_request', { repo, number: 12 })
    expect(fallback.threads).toEqual([
      { comment_id: 501, author: 'ana', body: 'Use banker’s rounding here?', path: 'src/app.ts', line: 2, replies: 0 },
    ])
  })

  it('list_pull_requests filters by state, author, branch and text', async () => {
    expect((await ok('list_pull_requests', { repo })).map((p: any) => p.number)).toEqual([12])
    expect((await ok('list_pull_requests', { repo, state: 'merged' })).map((p: any) => p.number)).toEqual([11])
    expect((await ok('list_pull_requests', { repo, state: 'all', author: 'ana' })).map((p: any) => p.number)).toEqual([11, 10])
    expect((await ok('list_pull_requests', { repo, state: 'all', search: 'abandon' })).map((p: any) => p.number)).toEqual([10])
    await ok('list_pull_requests', { repo, head_branch: 'mp/widgets-bot/fix-rounding' })
    expect(lastRequest('GET', '/pulls').query.get('head')).toBe('acme:mp/widgets-bot/fix-rounding')
  })

  it('pull_request_changes returns diffs within a budget, and one file by path', async () => {
    const all = await ok('pull_request_changes', { repo, number: 12 })
    expect(all.files).toBe(3)
    expect(all.truncated).toBe(true)
    expect(all.changes[0]).toMatchObject({ path: 'src/app.ts', status: 'modified', additions: 2, deletions: 1 })
    expect(all.changes[1].diff).toMatch(/diff truncated/)
    expect(all.changes[2].diff).toBe('[no diff: binary or too large]')
    const one = await ok('pull_request_changes', { repo, number: 12, path: 'docs/new.md', max_bytes: 100_000 })
    expect(one).toMatchObject({ files: 1, changes: [{ path: 'docs/new.md' }] })
    expect(one.truncated).toBeUndefined()
  })

  it('comment_with_files is the harness’s; commentWithLinks posts one comment linking the files', async () => {
    const r = await call('comment_with_files', { repo, number: 12, body: 'Before/after', files: ['/captures/a.png'] })
    expect(r.isError).toBe(true)
    expect(r.data.error).toMatch(/only works in the harness/)
    expect(fake.requests.filter((x) => x.method === 'POST')).toEqual([])

    const c = await commentWithLinks(integration.client, {
      repo,
      number: 12,
      body: '**Before / after**',
      where: 'Vegan',
      files: [
        {
          name: 'step-03-after.png',
          url: 'https://vegan.example.com/files/emp_1/captures/x/step-03-after.png',
          kind: 'image',
          bytes: 120_000,
        },
        { name: 'demo.webm', url: 'https://vegan.example.com/files/emp_1/captures/x/demo.webm', kind: 'video', bytes: 3_400_000 },
      ],
    })
    const sent = lastRequest('POST', '/issues/12/comments').body.body as string
    expect(sent).toBe(c.body)
    expect(sent).toContain('**Before / after**')
    expect(sent).toContain(
      '- [step-03-after.png](https://vegan.example.com/files/emp_1/captures/x/step-03-after.png) (image, 117 KB)',
    )
    expect(sent).toContain('- [demo.webm](https://vegan.example.com/files/emp_1/captures/x/demo.webm) (video, 3.2 MB)')
    expect(sent).toMatch(/GitHub can't take attachments from its API/)
    await expect(commentWithLinks(integration.client, { repo, number: 12, body: 'x', files: [] })).rejects.toThrow(/empty/)
  })

  it('comment_pull_request comments in the conversation; reply_review_comment answers in a thread', async () => {
    expect(await ok('comment_pull_request', { repo, number: 12, body: 'Pushed a fix.' })).toMatchObject({
      author: 'widgets-bot',
      body: 'Pushed a fix.',
    })
    expect(lastRequest('POST', '/issues/12/comments').body).toEqual({ body: 'Pushed a fix.' })
    expect(await ok('reply_review_comment', { repo, number: 12, comment_id: 501, body: 'Done.' })).toMatchObject({
      thread: 501,
      in_reply_to: 501,
      path: 'src/app.ts',
    })
    expect((await call('reply_review_comment', { repo, number: 12, comment_id: 9, body: 'x' })).data.status).toBe(404)
  })
})

describe('CI and issues', () => {
  it('checks_status sums up the latest run per workflow, failed jobs and other apps’ checks', async () => {
    const byPr = await ok('checks_status', { repo, number: 12 })
    expect(byPr).toMatchObject({
      sha: '0002abcd',
      state: 'failed',
      runs: [{ id: 3002, name: 'CI', conclusion: 'failure' }],
      failed_jobs: [{ id: 4001, name: 'test', failed_step: 'npm test' }],
      checks: [{ name: 'coverage', app: 'cov-app', conclusion: 'success', summary: '91%' }],
    })
    const main = await ok('checks_status', { repo })
    expect(main).toMatchObject({ state: 'succeeded', runs: [{ id: 3003 }], failed_jobs: [] })
    expect((await ok('checks_status', { repo, ref: 'feature/f-001' })).state).toBe('none')
  })

  it('job_log returns the cleaned tail of a job log', async () => {
    const log = await ok('job_log', { repo, job_id: 4001, tail_kb: 1 })
    expect(log.truncated).toBe(true)
    expect(log.log.length).toBe(1024)
    expect(log.log).toMatch(/Error: expected 1\.01\n$/)
    expect(log.log).not.toMatch(/2026-09-28T/)
    expect(log.log).not.toContain(String.fromCharCode(27))
    const full = await ok('job_log', { repo, job_id: 4001, tail_kb: 512 })
    expect(full.log.startsWith('Run npm test\nFAIL src/app.test.ts')).toBe(true)
  })

  it('get_issue returns the issue with its last 20 comments; create_issue and comment_issue write', async () => {
    const i = await ok('get_issue', { repo, number: 7 })
    expect(i).toMatchObject({
      number: 7,
      author: 'ana',
      assignees: ['widgets-bot'],
      labels: ['bug'],
      milestone: 'Q4',
      description: 'Totals differ.',
    })
    expect(i.comments).toHaveLength(20)
    expect(i.comments.at(-1).body).toBe('comment 24')
    const created = await ok('create_issue', {
      repo,
      title: 'Flaky test',
      description: 'Seen twice',
      labels: ['ci'],
      assignees: ['@ana'],
    })
    expect(created).toMatchObject({ title: 'Flaky test', labels: ['ci'], assignees: ['ana'] })
    expect(lastRequest('POST', '/issues').body).toEqual({
      title: 'Flaky test',
      body: 'Seen twice',
      labels: ['ci'],
      assignees: ['ana'],
    })
    expect(await ok('comment_issue', { repo, number: 7, body: 'On it' })).toMatchObject({ body: 'On it' })
  })

  it('current_user says who the token is', async () => {
    expect(await ok('current_user')).toEqual({ id: 7, login: 'widgets-bot', name: 'Widgets Bot (AI)' })
  })
})

describe('identity', () => {
  it('resolveUser finds users by login or id, with the public email and bots marked', async () => {
    expect(await integration.resolveUser!('@ana')).toEqual({
      handle: { system: 'github', id: 'ana' },
      email: 'ana@example.com',
      name: 'Ana Example',
      displayName: 'ana',
    })
    expect(await integration.resolveUser!('12')).toEqual({ handle: { system: 'github', id: 'bo' } })
    expect(await integration.resolveUser!('ci-helper[bot]')).toMatchObject({ bot: true })
    expect(await integration.resolveUser!('nobody')).toBeNull()
    expect(await integration.resolveUser!(' ')).toBeNull()
  })
})
