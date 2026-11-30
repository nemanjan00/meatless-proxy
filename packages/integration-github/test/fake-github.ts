import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

/**
 * A local fake of the GitHub REST v3 and GraphQL APIs: the endpoints the integration uses, with
 * payload shapes, `Link` pagination and errors as documented at docs.github.com/rest. It serves
 * the API at the root (like api.github.com) and at `/api/v3` (like GitHub Enterprise Server).
 */

export const TOKEN = 'ghp_test_token'

export interface RecordedRequest {
  method: string
  /** Decoded path below the API root. */
  path: string
  query: URLSearchParams
  body: any
  headers: IncomingMessage['headers']
}

export interface Injected {
  status: number
  headers?: Record<string, string>
  body?: string
}

const user = (id: number, login: string, name: string | null, extra: Record<string, unknown> = {}) => ({
  id,
  login,
  name,
  type: 'User',
  html_url: `https://github.example.com/${login}`,
  email: null,
  ...extra,
})

export function seed() {
  const users: any[] = [
    user(7, 'widgets-bot', 'Widgets Bot (AI)'),
    user(11, 'ana', 'Ana Example', { email: 'ana@example.com' }),
    user(12, 'bo', null),
    user(13, 'ci-helper[bot]', null, { type: 'Bot' }),
  ]
  const repo = {
    id: 42,
    name: 'widgets',
    full_name: 'acme/widgets',
    description: 'Widget service',
    default_branch: 'main',
    private: true,
    visibility: 'private',
    html_url: 'https://github.example.com/acme/widgets',
    ssh_url: 'git@github.example.com:acme/widgets.git',
    clone_url: 'https://github.example.com/acme/widgets.git',
    archived: false,
    fork: false,
    pushed_at: '2026-09-28T10:00:00Z',
    permissions: { admin: false, maintain: false, push: true, triage: true, pull: true },
  }
  const sha = (i: number) => `${String(i).padStart(4, '0')}abcdef0123456789abcdef0123456789abcd`
  const branches = [
    { name: 'main', protected: true, commit: { sha: sha(1) } },
    { name: 'mp/widgets-bot/fix-rounding', protected: false, commit: { sha: sha(2) } },
    ...Array.from({ length: 128 }, (_, i) => ({
      name: `feature/f-${String(i).padStart(3, '0')}`,
      protected: false,
      commit: { sha: sha(10 + i) },
    })),
  ]
  const files: Record<string, Record<string, string>> = {
    main: {
      'README.md': '# Widgets\n\nThe widget service.\n',
      'src/app.ts': `export const round = (n: number) => Math.round(n * 100) / 100\n${'// filler\n'.repeat(20_000)}`,
      'assets/logo.png': '\u0089PNG\r\n\u001a\n\u0000\u0000\u0000\rIHDR',
    },
    'mp/widgets-bot/fix-rounding': { 'README.md': '# Widgets (branch)\n' },
  }
  const pullOf = (n: number, extra: Record<string, unknown> = {}) => ({
    id: 1000 + n,
    node_id: `PR_node_${n}`,
    number: n,
    title: `PR ${n}`,
    body: 'Rounds to cents.',
    state: 'open',
    draft: false,
    merged: false,
    merged_at: null,
    user: users[0],
    head: { ref: 'mp/widgets-bot/fix-rounding', sha: sha(2), repo },
    base: { ref: 'main', sha: sha(1), repo },
    labels: [{ name: 'bug' }],
    assignees: [users[0]],
    requested_reviewers: [users[1]],
    mergeable_state: 'blocked',
    html_url: `https://github.example.com/acme/widgets/pull/${n}`,
    created_at: '2026-09-27T10:00:00Z',
    updated_at: '2026-09-28T10:00:00Z',
    ...extra,
  })
  const pulls: any[] = [
    pullOf(12, { title: 'Fix rounding in invoices' }),
    pullOf(11, { title: 'Old work', state: 'closed', merged_at: '2026-09-20T10:00:00Z', user: users[1] }),
    pullOf(10, { title: 'Abandoned', state: 'closed', user: users[1] }),
  ]
  const pullFiles: Record<number, any[]> = {
    12: [
      {
        filename: 'src/app.ts',
        status: 'modified',
        additions: 2,
        deletions: 1,
        patch:
          '@@ -1,2 +1,3 @@\n-export const round = (n: number) => n\n+export const round = (n: number) =>\n+  Math.round(n * 100) / 100\n',
      },
      { filename: 'docs/new.md', status: 'added', additions: 1, deletions: 0, patch: `@@ -0,0 +1 @@\n+${'x'.repeat(30_000)}\n` },
      { filename: 'assets/logo.png', status: 'added', additions: 0, deletions: 0 },
    ],
  }
  const reviewComments: any[] = [
    {
      id: 501,
      user: users[1],
      body: 'Use banker’s rounding here?',
      path: 'src/app.ts',
      line: 2,
      in_reply_to_id: undefined,
      html_url: 'https://github.example.com/acme/widgets/pull/12#discussion_r501',
      created_at: '2026-09-28T09:00:00Z',
      pull: 12,
    },
  ]
  const issues: any[] = [
    {
      number: 7,
      title: 'Rounding is off by a cent',
      body: 'Totals differ.',
      state: 'open',
      user: users[1],
      assignees: [users[0]],
      labels: [{ name: 'bug' }],
      milestone: { title: 'Q4' },
      html_url: 'https://github.example.com/acme/widgets/issues/7',
      created_at: '2026-09-26T10:00:00Z',
      updated_at: '2026-09-28T10:00:00Z',
    },
  ]
  const comments: Record<number, any[]> = {
    7: Array.from({ length: 25 }, (_, i) => ({
      id: 900 + i,
      user: i % 2 ? users[1] : users[2],
      body: `comment ${i}`,
      html_url: `https://github.example.com/acme/widgets/issues/7#issuecomment-${900 + i}`,
      created_at: '2026-09-28T10:00:00Z',
    })),
    12: [],
  }
  const runs: any[] = [
    {
      id: 3001,
      name: 'CI',
      workflow_id: 1,
      run_number: 5,
      run_attempt: 1,
      status: 'completed',
      conclusion: 'success',
      event: 'pull_request',
      head_branch: 'mp/widgets-bot/fix-rounding',
      head_sha: sha(2),
      html_url: 'https://github.example.com/acme/widgets/actions/runs/3001',
      created_at: '2026-09-28T10:00:00Z',
      updated_at: '2026-09-28T10:05:00Z',
    },
    {
      id: 3002,
      name: 'CI',
      workflow_id: 1,
      run_number: 5,
      run_attempt: 2,
      status: 'completed',
      conclusion: 'failure',
      event: 'pull_request',
      head_branch: 'mp/widgets-bot/fix-rounding',
      head_sha: sha(2),
      html_url: 'https://github.example.com/acme/widgets/actions/runs/3002',
      created_at: '2026-09-28T11:00:00Z',
      updated_at: '2026-09-28T11:05:00Z',
    },
    {
      id: 3003,
      name: 'Lint',
      workflow_id: 2,
      run_number: 9,
      run_attempt: 1,
      status: 'completed',
      conclusion: 'success',
      event: 'push',
      head_branch: 'main',
      head_sha: sha(1),
      html_url: 'https://github.example.com/acme/widgets/actions/runs/3003',
    },
  ]
  const jobs: Record<number, any[]> = {
    3002: [
      {
        id: 4001,
        name: 'test',
        status: 'completed',
        conclusion: 'failure',
        steps: [
          { name: 'checkout', conclusion: 'success' },
          { name: 'npm test', conclusion: 'failure' },
        ],
        html_url: 'https://github.example.com/acme/widgets/actions/runs/3002/job/4001',
      },
      { id: 4002, name: 'build', status: 'completed', conclusion: 'success', steps: [] },
    ],
  }
  const checkRuns: Record<string, any[]> = {
    [sha(2)]: [
      { id: 1, name: 'test', app: { slug: 'github-actions' }, status: 'completed', conclusion: 'failure' },
      {
        id: 2,
        name: 'coverage',
        app: { slug: 'cov-app', name: 'Cov' },
        status: 'completed',
        conclusion: 'success',
        output: { title: '91%' },
        html_url: 'https://cov.example.com/1',
      },
    ],
  }
  const logs: Record<number, string> = {
    4001: `﻿2026-09-28T11:01:00.0000000Z ##[group]Run npm test\n2026-09-28T11:01:01.0000000Z \u001b[31mFAIL\u001b[0m src/app.test.ts\n${'2026-09-28T11:01:02.0000000Z noise\n'.repeat(5000)}2026-09-28T11:01:03.0000000Z Error: expected 1.01\n`,
  }
  const threads = [
    {
      isResolved: false,
      isOutdated: false,
      path: 'src/app.ts',
      line: 2,
      comments: { totalCount: 2, nodes: [{ databaseId: 501, body: 'Use banker’s rounding here?', author: { login: 'ana' } }] },
    },
    {
      isResolved: true,
      isOutdated: false,
      path: 'README.md',
      line: 1,
      comments: { totalCount: 1, nodes: [{ databaseId: 502, body: 'typo', author: { login: 'ana' } }] },
    },
  ]
  const hooks: any[] = []
  /** Whether the token may manage hooks (admin on the repository). */
  const hooksAllowed = true
  return {
    hooksAllowed,
    users,
    me: users[0],
    repo,
    branches,
    files,
    pulls,
    pullFiles,
    reviewComments,
    issues,
    comments,
    runs,
    jobs,
    checkRuns,
    logs,
    threads,
    hooks,
    sha,
  }
}

export type FakeState = ReturnType<typeof seed>

export interface FakeGithub {
  baseUrl: string
  /** The API root, e.g. `http://127.0.0.1:1234/api/v3`. */
  apiUrl: string
  state: FakeState
  requests: RecordedRequest[]
  /** Queues a response for the next request whose `METHOD path` matches. */
  inject(match: RegExp, response: Injected, times?: number): void
  /** Turns GraphQL off (answers with an error), to test REST fallbacks. */
  graphqlDown: boolean
  close(): Promise<void>
}

const PER_PAGE_DEFAULT = 30

export async function startFakeGithub(): Promise<FakeGithub> {
  const state = seed()
  const requests: RecordedRequest[] = []
  const injections: { match: RegExp; response: Injected; times: number }[] = []
  let nextHookId = 1
  let nextCommentId = 2000
  let nextNumber = 20
  const fake = { graphqlDown: false } as FakeGithub

  const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers })
    res.end(body === undefined ? '' : JSON.stringify(body))
  }
  const text = (res: ServerResponse, status: number, body: string) => {
    res.writeHead(status, { 'content-type': 'text/plain' })
    res.end(body)
  }
  const notFound = (res: ServerResponse) => send(res, 404, { message: 'Not Found', documentation_url: 'https://docs.github.com' })

  const page = (req: IncomingMessage, res: ServerResponse, url: URL, all: any[], wrap?: string) => {
    const perPage = Number(url.searchParams.get('per_page') ?? PER_PAGE_DEFAULT)
    const p = Number(url.searchParams.get('page') ?? 1)
    const items = all.slice((p - 1) * perPage, p * perPage)
    const headers: Record<string, string> = {}
    if (p * perPage < all.length) {
      const next = new URL(url)
      next.searchParams.set('page', String(p + 1))
      headers.link = `<${next.toString()}>; rel="next", <${next.toString()}>; rel="last"`
    }
    void req
    send(res, 200, wrap ? { total_count: all.length, [wrap]: items } : items, headers)
  }

  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const raw = Buffer.concat(chunks).toString('utf8')
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`)
    const path = decodeURIComponent(url.pathname.replace(/^\/api\/v3/, '').replace(/^\/api\/graphql$/, '/graphql'))
    let body: any = null
    try {
      body = raw ? JSON.parse(raw) : null
    } catch {}
    requests.push({ method: req.method ?? 'GET', path, query: url.searchParams, body, headers: req.headers })
    const method = req.method ?? 'GET'

    const inj = injections.find((i) => i.match.test(`${method} ${path}`))
    if (inj) {
      inj.times--
      if (inj.times <= 0) injections.splice(injections.indexOf(inj), 1)
      res.writeHead(inj.response.status, { 'content-type': 'application/json', ...inj.response.headers })
      res.end(inj.response.body ?? '')
      return
    }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(res, 401, { message: 'Bad credentials' })

    const s = state
    let m: RegExpExecArray | null

    if (path === '/graphql' && method === 'POST') {
      if (fake.graphqlDown)
        return send(res, 200, { errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }] })
      const q = String(body?.query ?? '')
      if (q.includes('reviewThreads')) {
        const n = Number(body.variables?.number)
        if (!s.pulls.find((p) => p.number === n))
          return send(res, 200, {
            data: { repository: { pullRequest: null } },
            errors: [{ type: 'NOT_FOUND', message: 'not found' }],
          })
        return send(res, 200, { data: { repository: { pullRequest: { reviewThreads: { nodes: s.threads } } } } })
      }
      const draft = /convertPullRequestToDraft|markPullRequestReadyForReview/.exec(q)
      if (draft) {
        const p = s.pulls.find((x) => x.node_id === body.variables?.id)
        if (!p) return send(res, 200, { errors: [{ type: 'NOT_FOUND', message: 'no pull request' }] })
        p.draft = draft[0] === 'convertPullRequestToDraft'
        return send(res, 200, { data: { [draft[0]]: { pullRequest: { isDraft: p.draft } } } })
      }
      return send(res, 200, { errors: [{ message: 'unknown query' }] })
    }

    if (path === '/user' && method === 'GET') return send(res, 200, s.me)
    if ((m = /^\/user\/(\d+)$/.exec(path))) {
      const u = s.users.find((x) => x.id === Number(m![1]))
      return u ? send(res, 200, u) : notFound(res)
    }
    if ((m = /^\/users\/([^/]+)$/.exec(path))) {
      const u = s.users.find((x) => x.login.toLowerCase() === m![1]!.toLowerCase())
      return u ? send(res, 200, u) : notFound(res)
    }

    m = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(path)
    if (!m) return notFound(res)
    if (`${m[1]}/${m[2]}` !== s.repo.full_name) return notFound(res)
    const rest = m[3] ?? ''

    if (rest === '' && method === 'GET') return send(res, 200, s.repo)
    if (rest === '/branches') return page(req, res, url, s.branches)

    if ((m = /^\/contents(?:\/(.*))?$/.exec(rest)) && method === 'GET') {
      const ref = url.searchParams.get('ref') ?? s.repo.default_branch
      const tree = s.files[ref]
      if (!tree) return send(res, 404, { message: `No commit found for the ref ${ref}` })
      const p = m[1] ?? ''
      if (p in tree) {
        if (req.headers.accept === 'application/vnd.github.raw') return text(res, 200, tree[p]!)
        return send(res, 200, { type: 'file', path: p, size: tree[p]!.length })
      }
      const prefix = p ? `${p}/` : ''
      const below = Object.keys(tree).filter((f) => f.startsWith(prefix))
      if (!below.length) return notFound(res)
      const seen = new Map<string, string>()
      for (const f of below) {
        const restPath = f.slice(prefix.length)
        const [first, ...more] = restPath.split('/')
        seen.set(`${prefix}${first}`, more.length ? 'dir' : 'file')
      }
      return send(
        res,
        200,
        [...seen].map(([path, type]) => ({ type, path, name: path.split('/').pop() })),
      )
    }
    if ((m = /^\/git\/trees\/(.+)$/.exec(rest)) && method === 'GET') {
      const tree = s.files[m[1]!]
      if (!tree) return notFound(res)
      const dirs = new Set<string>()
      for (const f of Object.keys(tree)) {
        const parts = f.split('/')
        for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'))
      }
      return send(res, 200, {
        sha: 'tree',
        truncated: false,
        tree: [
          ...[...dirs].map((d) => ({ path: d, type: 'tree' })),
          ...Object.keys(tree).map((f) => ({ path: f, type: 'blob' })),
        ],
      })
    }
    if ((m = /^\/commits\/(.+)\/check-runs$/.exec(rest))) return page(req, res, url, s.checkRuns[m[1]!] ?? [], 'check_runs')
    if ((m = /^\/commits\/(.+)$/.exec(rest)) && method === 'GET') {
      const b = s.branches.find((x) => x.name === m![1])
      if (b) return send(res, 200, { sha: b.commit.sha })
      if (/^[0-9a-f]{40}$/.test(m[1]!)) return send(res, 200, { sha: m[1] })
      return send(res, 422, { message: `No commit found for SHA: ${m[1]}` })
    }
    if (rest === '/actions/runs') {
      const shaQ = url.searchParams.get('head_sha')
      return page(
        req,
        res,
        url,
        s.runs.filter((r) => !shaQ || r.head_sha === shaQ),
        'workflow_runs',
      )
    }
    if ((m = /^\/actions\/runs\/(\d+)\/jobs$/.exec(rest))) return page(req, res, url, s.jobs[Number(m[1])] ?? [], 'jobs')
    if ((m = /^\/actions\/jobs\/(\d+)\/logs$/.exec(rest))) {
      const log = s.logs[Number(m[1])]
      return log === undefined ? notFound(res) : text(res, 200, log)
    }

    if (rest === '/pulls' && method === 'GET') {
      const st = url.searchParams.get('state') ?? 'open'
      const head = url.searchParams.get('head')
      const base = url.searchParams.get('base')
      const list = s.pulls
        .filter((p) => st === 'all' || p.state === st)
        .filter((p) => !head || `${s.repo.full_name.split('/')[0]}:${p.head.ref}` === head)
        .filter((p) => !base || p.base.ref === base)
        .sort((a, b) => b.number - a.number)
      return page(req, res, url, list)
    }
    if (rest === '/pulls' && method === 'POST') {
      if (!body?.title || !body?.head || !body?.base)
        return send(res, 422, { message: 'Validation Failed', errors: [{ field: 'head', code: 'missing' }] })
      if (!s.branches.some((b) => b.name === body.head))
        return send(res, 422, {
          message: 'Validation Failed',
          errors: [{ resource: 'PullRequest', field: 'head', code: 'invalid' }],
        })
      const p = {
        ...s.pulls[0],
        id: 1000 + nextNumber,
        node_id: `PR_node_${nextNumber}`,
        number: nextNumber++,
        title: body.title,
        body: body.body ?? null,
        draft: !!body.draft,
        state: 'open',
        head: { ...s.pulls[0].head, ref: body.head },
        base: { ...s.pulls[0].base, ref: body.base },
        labels: [],
        assignees: [],
        requested_reviewers: [],
        user: s.me,
      }
      p.html_url = `https://github.example.com/acme/widgets/pull/${p.number}`
      s.pulls.unshift(p)
      s.comments[p.number] = []
      return send(res, 201, p)
    }
    if ((m = /^\/pulls\/(\d+)(\/.*)?$/.exec(rest))) {
      const p = s.pulls.find((x) => x.number === Number(m![1]))
      if (!p) return notFound(res)
      const sub = m[2] ?? ''
      if (sub === '' && method === 'GET') return send(res, 200, p)
      if (sub === '' && method === 'PATCH') {
        if (body.title !== undefined) p.title = body.title
        if (body.body !== undefined) p.body = body.body
        if (body.base !== undefined) p.base = { ...p.base, ref: body.base }
        if (body.state !== undefined) p.state = body.state
        return send(res, 200, p)
      }
      if (sub === '/files') return page(req, res, url, s.pullFiles[p.number] ?? [])
      if (sub === '/comments' && method === 'GET')
        return page(
          req,
          res,
          url,
          s.reviewComments.filter((c) => c.pull === p.number),
        )
      if ((m = /^\/comments\/(\d+)\/replies$/.exec(sub)) && method === 'POST') {
        const parent = s.reviewComments.find((c) => c.id === Number(m![1]))
        if (!parent) return notFound(res)
        const c = {
          id: nextCommentId++,
          user: s.me,
          body: body.body,
          path: parent.path,
          line: parent.line,
          in_reply_to_id: parent.id,
          pull: p.number,
          created_at: '2026-09-29T10:00:00Z',
        }
        s.reviewComments.push(c)
        return send(res, 201, c)
      }
      if (sub === '/requested_reviewers' && method === 'POST') {
        const unknown = (body.reviewers ?? []).find((l: string) => !s.users.some((u) => u.login === l))
        if (unknown) return send(res, 422, { message: 'Reviews may only be requested from collaborators.' })
        p.requested_reviewers = (body.reviewers ?? []).map((l: string) => s.users.find((u) => u.login === l))
        return send(res, 201, p)
      }
      return notFound(res)
    }

    if (rest === '/issues' && method === 'POST') {
      const i = {
        number: nextNumber++,
        title: body.title,
        body: body.body ?? null,
        state: 'open',
        user: s.me,
        assignees: (body.assignees ?? []).map((l: string) => s.users.find((u) => u.login === l)),
        labels: (body.labels ?? []).map((name: string) => ({ name })),
        html_url: '',
        created_at: '2026-09-29T10:00:00Z',
      }
      i.html_url = `https://github.example.com/acme/widgets/issues/${i.number}`
      s.issues.push(i)
      s.comments[i.number] = []
      return send(res, 201, i)
    }
    if ((m = /^\/issues\/(\d+)(\/.*)?$/.exec(rest))) {
      const n = Number(m[1])
      const issue = s.issues.find((x) => x.number === n)
      const pull = s.pulls.find((x) => x.number === n)
      const target: any = issue ?? pull
      if (!target) return notFound(res)
      const sub = m[2] ?? ''
      if (sub === '' && method === 'GET') return send(res, 200, issue ?? { ...pull, pull_request: { url: pull.html_url } })
      if (sub === '/comments' && method === 'GET') return page(req, res, url, s.comments[n] ?? [])
      if (sub === '/comments' && method === 'POST') {
        const c = {
          id: nextCommentId++,
          user: s.me,
          body: body.body,
          html_url: `${target.html_url}#issuecomment-${nextCommentId}`,
          created_at: '2026-09-29T10:00:00Z',
        }
        ;(s.comments[n] ??= []).push(c)
        return send(res, 201, c)
      }
      if (sub === '/labels' && method === 'POST') {
        for (const name of body.labels ?? []) if (!target.labels.some((l: any) => l.name === name)) target.labels.push({ name })
        return send(res, 200, target.labels)
      }
      if (sub === '/labels' && method === 'PUT') {
        target.labels = (body.labels ?? []).map((name: string) => ({ name }))
        return send(res, 200, target.labels)
      }
      if ((m = /^\/labels\/(.+)$/.exec(sub)) && method === 'DELETE') {
        const before = target.labels.length
        target.labels = target.labels.filter((l: any) => l.name !== m![1])
        return before === target.labels.length
          ? send(res, 404, { message: 'Label does not exist' })
          : send(res, 200, target.labels)
      }
      if (sub === '/assignees' && method === 'POST') {
        target.assignees = (body.assignees ?? []).map((l: string) => s.users.find((u) => u.login === l)).filter(Boolean)
        return send(res, 201, target)
      }
      return notFound(res)
    }

    if (rest === '/hooks' && method === 'GET') {
      if (!s.repo.permissions.admin && !s.hooksAllowed) return notFound(res)
      return page(
        req,
        res,
        url,
        s.hooks.map((h) => ({ ...h, config: { ...h.config, secret: h.config.secret ? '********' : undefined } })),
      )
    }
    if (rest === '/hooks' && method === 'POST') {
      if (!s.repo.permissions.admin && !s.hooksAllowed) return notFound(res)
      const h = {
        id: nextHookId++,
        name: 'web',
        active: body.active ?? true,
        events: body.events ?? ['push'],
        config: { ...body.config },
      }
      s.hooks.push(h)
      return send(res, 201, { ...h, config: { ...h.config, secret: '********' } })
    }
    if ((m = /^\/hooks\/(\d+)$/.exec(rest))) {
      const h = s.hooks.find((x) => x.id === Number(m![1]))
      if (!h) return notFound(res)
      if (method === 'PATCH') {
        if (body.events) h.events = body.events
        if (body.active !== undefined) h.active = body.active
        if (body.config) h.config = { ...h.config, ...body.config }
        return send(res, 200, { ...h, config: { ...h.config, secret: '********' } })
      }
      if (method === 'DELETE') {
        s.hooks.splice(s.hooks.indexOf(h), 1)
        res.writeHead(204)
        return res.end()
      }
    }
    return notFound(res)
  })

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as AddressInfo
  const baseUrl = `http://127.0.0.1:${port}`
  Object.assign(fake, {
    baseUrl,
    apiUrl: `${baseUrl}/api/v3`,
    state,
    requests,
    inject(match: RegExp, response: Injected, times = 1) {
      injections.push({ match, response, times })
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  })
  return fake
}
