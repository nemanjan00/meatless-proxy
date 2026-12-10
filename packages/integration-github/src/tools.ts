import { DeniedError, errorMessage, isMpError, MpError, ValidationError } from '@mp/core'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { type GithubClient, repoRef } from './client.ts'
import * as f from './format.ts'

export const SERVER_NAME = 'github'
export const SERVER_VERSION = '0.0.0'

/** Default and maximum sizes, so results stay small enough for a model's context. */
export const LIMITS = {
  /** Below the harness's 20,000-character limit for a tool result. */
  fileBytes: 15_000,
  grepLines: 200,
  changesBytes: 60_000,
  diffFileBytes: 20_000,
  jobLogKb: 32,
  jobLogMaxKb: 512,
  listDefault: 20,
  listMax: 100,
}

/** The tools this server exposes. There is deliberately no merge, approve or auto-merge tool. */
export const TOOL_NAMES = [
  'get_repo',
  'list_branches',
  'get_file',
  'list_tree',
  'create_pull_request',
  'update_pull_request',
  'get_pull_request',
  'list_pull_requests',
  'pull_request_changes',
  'comment_pull_request',
  'comment_with_files',
  'reply_review_comment',
  'checks_status',
  'job_log',
  'get_issue',
  'create_issue',
  'comment_issue',
  'current_user',
] as const

/** The tools that only read (MCP annotation `readOnlyHint`): the harness registers them with effect `read`. */
export const READ_TOOLS: ReadonlySet<string> = new Set<(typeof TOOL_NAMES)[number]>([
  'get_repo',
  'list_branches',
  'get_file',
  'list_tree',
  'get_pull_request',
  'list_pull_requests',
  'pull_request_changes',
  'checks_status',
  'job_log',
  'get_issue',
  'current_user',
])
/** Writes that are safe to repeat (MCP annotation `idempotentHint`). */
export const IDEMPOTENT_TOOLS: ReadonlySet<string> = new Set<(typeof TOOL_NAMES)[number]>(['update_pull_request'])
const annotationsOf = (name: string) =>
  READ_TOOLS.has(name)
    ? { readOnlyHint: true, openWorldHint: true }
    : { readOnlyHint: false, destructiveHint: false, idempotentHint: IDEMPOTENT_TOOLS.has(name), openWorldHint: true }

const repoArg = z.string().min(3).describe('The repository, "owner/name" (e.g. "acme/widgets")')
/** A ref in a path: encoded, but with its slashes kept (`feature/x`), as GitHub expects. */
const encRef = (ref: string) => encodeURIComponent(ref).replace(/%2F/gi, '/')
const numberArg = (what: string) => z.number().int().positive().describe(`The ${what} number (e.g. 12 for #12)`)
const limitArg = z
  .number()
  .int()
  .min(1)
  .max(LIMITS.listMax)
  .optional()
  .describe(`Maximum results (default ${LIMITS.listDefault})`)

type Result = { content: { type: 'text'; text: string }[]; isError?: boolean }

const ok = (value: unknown): Result => ({ content: [{ type: 'text', text: JSON.stringify(f.compact(value)) }] })
const fail = (e: unknown): Result => {
  const status = e instanceof MpError ? e.details?.status : undefined
  const code = e instanceof MpError ? e.code : 'error'
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: errorMessage(e), code, ...(status ? { status } : {}) }) }],
    isError: true,
  }
}

const notFound = (e: unknown) => isMpError(e, 'integration_request') && e.details?.status === 404

const UNRESOLVED_THREADS = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) {
        nodes { isResolved isOutdated path line comments(first: 1) { totalCount nodes { databaseId body author { login } } } }
      }
    }
  }
}`

const SET_DRAFT = (draft: boolean) =>
  draft
    ? 'mutation($id: ID!) { convertPullRequestToDraft(input: { pullRequestId: $id }) { pullRequest { isDraft } } }'
    : 'mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }'

/** Builds the GitHub MCP server over a client. A new server per connection. */
export function createGithubMcpServer(api: GithubClient): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION })
  const tool = <S extends z.ZodRawShape>(
    name: (typeof TOOL_NAMES)[number],
    description: string,
    shape: S,
    run: (args: any) => Promise<unknown>,
  ) =>
    server.registerTool(name, { description, inputSchema: shape, annotations: annotationsOf(name) }, (async (args: any) => {
      try {
        return ok(await run(args))
      } catch (e) {
        return fail(e)
      }
    }) as any)

  const r = (repo: string) => `/repos/${repoRef(repo)}`
  const defaultBranch = async (repo: string): Promise<string> => {
    const info = await api.get(r(repo))
    if (!info?.default_branch) throw new ValidationError(`repository ${repo} has no default branch`)
    return info.default_branch
  }
  const pr = (repo: string, n: number) => `${r(repo)}/pulls/${n}`
  const issuePath = (repo: string, n: number) => `${r(repo)}/issues/${n}`
  const logins = (names: string[] | undefined) => names?.map((n) => n.replace(/^@/, '')).filter(Boolean)
  const owner = (repo: string) => repo.trim().split('/')[0]!

  /** The workflow runs and other apps' check runs of a commit, summed up. */
  const checksOf = async (repo: string, sha: string) => {
    const [runs, checks] = await Promise.all([
      api.paginate(`${r(repo)}/actions/runs`, { head_sha: sha }, 50, (d) => d?.workflow_runs ?? []),
      api
        .paginate(`${r(repo)}/commits/${encRef(sha)}/check-runs`, {}, 100, (d) => d?.check_runs ?? [])
        .catch((e) => (notFound(e) ? [] : Promise.reject(e))),
    ])
    // The latest run of each workflow: a re-run replaces the earlier attempt.
    const latest = new Map<string, any>()
    for (const run of runs) {
      const key = String(run.workflow_id ?? run.name)
      const seen = latest.get(key)
      if (
        !seen ||
        Number(run.run_number ?? 0) * 100 + Number(run.run_attempt ?? 0) >
          Number(seen.run_number ?? 0) * 100 + Number(seen.run_attempt ?? 0)
      )
        latest.set(key, run)
    }
    const others = checks.filter((c: any) => c.app?.slug !== 'github-actions')
    const all = [...latest.values()]
    const running = all.some((x) => x.status !== 'completed') || others.some((c: any) => c.status !== 'completed')
    const failing = (c: unknown) => c === 'failure' || c === 'timed_out' || c === 'startup_failure'
    const failed = all.filter((x) => failing(x.conclusion))
    const state =
      failed.length || others.some((c: any) => failing(c.conclusion))
        ? 'failed'
        : running
          ? 'running'
          : all.length || others.length
            ? 'succeeded'
            : 'none'
    const jobs = (
      await Promise.all(
        failed.slice(0, 5).map((run) => api.paginate(`${r(repo)}/actions/runs/${run.id}/jobs`, {}, 100, (d) => d?.jobs ?? [])),
      )
    ).flat()
    return {
      sha: sha.slice(0, 8),
      state,
      runs: all.map(f.workflowRun),
      failed_jobs: jobs.filter((j: any) => failing(j.conclusion)).map(f.job),
      checks: others.length ? others.map(f.checkRun) : undefined,
    }
  }

  tool(
    'get_repo',
    'Get a GitHub repository: its default branch, clone URLs (use ssh_url with git), visibility and your permissions on it.',
    { repo: repoArg },
    async ({ repo }) => f.repo(await api.get(r(repo))),
  )

  tool(
    'list_branches',
    'List branches of a repository, with their latest commit and whether they are protected or the default.',
    {
      repo: repoArg,
      search: z.string().optional().describe('Only branches whose name contains this'),
      limit: limitArg,
    },
    async ({ repo, search, limit }) => {
      const max = limit ?? LIMITS.listDefault
      const [def, all] = await Promise.all([defaultBranch(repo), api.paginate(`${r(repo)}/branches`, {}, search ? 1000 : max)])
      const needle = search?.toLowerCase()
      return all
        .filter((b: any) => !needle || String(b.name).toLowerCase().includes(needle))
        .slice(0, max)
        .map((b: any) => f.branch(b, def))
    },
  )

  tool(
    'get_file',
    `Read one file from the repository at a branch, tag or commit (default: the default branch). Up to ${LIMITS.fileBytes.toLocaleString('en-US')} characters by default, cut at a line, with the line to go on from; read a long file by lines (start_line, end_line), or find what you need first with grep (matching lines with their numbers).`,
    {
      repo: repoArg,
      path: z.string().min(1).describe('File path in the repository, e.g. "src/app.ts"'),
      ref: z.string().optional().describe('Branch, tag or commit sha (default: the default branch)'),
      start_line: z.number().int().min(1).optional().describe('First line to read (1-based)'),
      end_line: z.number().int().min(1).optional().describe('Last line to read (inclusive)'),
      grep: z
        .string()
        .min(1)
        .optional()
        .describe(`Return only the lines containing this text (case-insensitive), numbered, at most ${LIMITS.grepLines}`),
      max_bytes: z
        .number()
        .int()
        .min(1)
        .max(1_000_000)
        .optional()
        .describe(`Truncate after this many characters (default ${LIMITS.fileBytes})`),
    },
    async ({ repo, path, ref, start_line, end_line, grep, max_bytes }) => {
      const at = ref ?? (await defaultBranch(repo))
      const clean = String(path).replace(/^\/+/, '')
      const text = await api.getText(`${r(repo)}/contents/${clean.split('/').map(encodeURIComponent).join('/')}`, { ref: at })
      // A directory comes back as its JSON listing, even with the raw media type.
      if (/^\s*\[/.test(text)) {
        try {
          const list = JSON.parse(text)
          if (Array.isArray(list) && list.every((e) => e && typeof e === 'object' && 'type' in e))
            throw new ValidationError(`${clean} is a directory: list it with list_tree`)
        } catch (e) {
          if (e instanceof ValidationError) throw e
        }
      }
      if (text.includes('\u0000')) return { path: clean, ref: at, binary: true, size: text.length }
      const lines = text.split('\n')
      if (grep) {
        const needle = grep.toLowerCase()
        const hits = lines.flatMap((l, i) => (l.toLowerCase().includes(needle) ? [`${i + 1}: ${l}`] : []))
        return {
          path: clean,
          ref: at,
          lines: lines.length,
          matches: hits.length,
          ...(hits.length > LIMITS.grepLines ? { truncated: true } : {}),
          content: hits.slice(0, LIMITS.grepLines).join('\n'),
        }
      }
      const max = max_bytes ?? LIMITS.fileBytes
      if (!start_line && !end_line && text.length <= max) return { path: clean, ref: at, size: text.length, content: text }
      const from = Math.min(start_line ?? 1, lines.length)
      const to = Math.min(end_line ?? lines.length, lines.length)
      // Whole lines up to the limit, so the next read starts where this one stopped.
      let last = from - 1
      let used = 0
      while (last < to && used + lines[last]!.length + 1 <= max) used += lines[last++]!.length + 1
      if (last === from - 1)
        return { path: clean, ref: at, size: text.length, truncated: true, content: lines[from - 1]!.slice(0, max) }
      return {
        path: clean,
        ref: at,
        size: text.length,
        lines: lines.length,
        from_line: from,
        to_line: last,
        ...(last < to ? { truncated: true, next: `start_line ${last + 1} reads on` } : {}),
        content: lines.slice(from - 1, last).join('\n'),
      }
    },
  )

  tool(
    'list_tree',
    'List files and directories in the repository at a path and ref (default: the root of the default branch).',
    {
      repo: repoArg,
      path: z.string().optional().describe('Directory to list (default: the repository root)'),
      ref: z.string().optional().describe('Branch, tag or commit sha (default: the default branch)'),
      recursive: z.boolean().optional().describe('Include everything below the path'),
      limit: z.number().int().min(1).max(1000).optional().describe('Maximum entries (default 200)'),
    },
    async ({ repo, path, ref, recursive, limit }) => {
      const max = limit ?? 200
      const dir = String(path ?? '')
        .replace(/^\/+|\/+$/g, '')
        .trim()
      const at = ref ?? (await defaultBranch(repo))
      const kind = (t: string) => (t === 'tree' || t === 'dir' ? 'dir' : t === 'blob' || t === 'file' ? 'file' : t)
      if (recursive) {
        const tree = await api.get(`${r(repo)}/git/trees/${encRef(at)}`, { recursive: 1 })
        const entries = (tree?.tree ?? []).filter((e: any) => !dir || String(e.path).startsWith(`${dir}/`))
        const out = entries.slice(0, max).map((e: any) => ({ path: e.path, type: kind(e.type) }))
        return tree?.truncated || entries.length > max ? { truncated: true, entries: out } : out
      }
      const list = await api.get(`${r(repo)}/contents/${dir.split('/').filter(Boolean).map(encodeURIComponent).join('/')}`, {
        ref: at,
      })
      if (!Array.isArray(list)) throw new ValidationError(`${dir || '/'} is a file: read it with get_file`)
      return list.slice(0, max).map((e: any) => ({ path: e.path, type: kind(e.type) }))
    },
  )

  tool(
    'create_pull_request',
    'Open a pull request from a branch you pushed (with git over SSH) into the base branch. ' +
      'You can never merge it yourself: CI or people do that. Open it as a draft while work is unfinished. ' +
      'When it changes something people see, show it: before/after captures (env.capture) linked with comment_with_files. When it changes how the system fits together (dependencies, an API, a schema, CI), show that too: Projections diagrams (the skill Showing a structural change).',
    {
      repo: repoArg,
      head_branch: z.string().min(1).describe('Your branch, already pushed (or "owner:branch" from a fork)'),
      base_branch: z.string().optional().describe("Default: the repository's default branch"),
      title: z.string().min(1),
      description: z.string().optional().describe('Markdown: what changed, why, and how it was tested'),
      draft: z.boolean().optional().describe('Open as a draft'),
      labels: z.array(z.string()).optional(),
      reviewers: z.array(z.string()).optional().describe('GitHub logins to request review from'),
      assignees: z.array(z.string()).optional().describe('GitHub logins to assign'),
    },
    async (a) => {
      const base = a.base_branch ?? (await defaultBranch(a.repo))
      const created = await api.post(`${r(a.repo)}/pulls`, {
        title: a.title,
        head: a.head_branch,
        base,
        ...(a.description !== undefined ? { body: a.description } : {}),
        ...(a.draft ? { draft: true } : {}),
      })
      const n = created.number as number
      const extras: Promise<unknown>[] = []
      if (a.labels?.length) extras.push(api.post(`${issuePath(a.repo, n)}/labels`, { labels: a.labels }))
      const assignees = logins(a.assignees)
      if (assignees?.length) extras.push(api.post(`${issuePath(a.repo, n)}/assignees`, { assignees }))
      const reviewers = logins(a.reviewers)
      if (reviewers?.length) extras.push(api.post(`${pr(a.repo, n)}/requested_reviewers`, { reviewers }))
      const settled = await Promise.allSettled(extras)
      const problems = settled.flatMap((s) => (s.status === 'rejected' ? [errorMessage(s.reason)] : []))
      const full = extras.length ? await api.get(pr(a.repo, n)) : created
      return { ...f.pullRequest(full), ...(problems.length ? { warnings: problems } : {}) }
    },
  )

  tool(
    'update_pull_request',
    'Change a pull request: title, description, labels, draft state or base branch, or close or reopen one you opened (e.g. one replaced by another). It cannot merge, approve or set auto-merge.',
    {
      repo: repoArg,
      number: numberArg('pull request'),
      title: z.string().min(1).optional(),
      description: z.string().optional(),
      labels: z.array(z.string()).optional().describe('Replace all labels'),
      add_labels: z.array(z.string()).optional(),
      remove_labels: z.array(z.string()).optional(),
      draft: z.boolean().optional().describe('true: convert to draft; false: mark as ready for review'),
      base_branch: z.string().min(1).optional().describe('The branch it merges into, e.g. "main"'),
      state: z.enum(['close', 'reopen']).optional().describe('Close or reopen it: only pull requests you opened'),
    },
    async (a) => {
      const body: Record<string, unknown> = {}
      let current: any
      const load = async () => (current ??= await api.get(pr(a.repo, a.number)))
      if (a.state) {
        const [p, me] = await Promise.all([load(), api.get('/user')])
        if (p.user?.id !== me.id)
          throw new DeniedError('you can only close or reopen pull requests you opened: ask its author or a maintainer')
        body.state = a.state === 'close' ? 'closed' : 'open'
      }
      if (a.title !== undefined) body.title = a.title
      if (a.description !== undefined) body.body = a.description
      if (a.base_branch !== undefined) body.base = a.base_branch
      const labelWork = a.labels !== undefined || !!a.add_labels?.length || !!a.remove_labels?.length
      if (!Object.keys(body).length && a.draft === undefined && !labelWork)
        throw new ValidationError('nothing to update: give title, description, labels, draft, base_branch or state')
      let updated = Object.keys(body).length ? await api.patch(pr(a.repo, a.number), body) : undefined
      if (a.labels !== undefined) await api.put(`${issuePath(a.repo, a.number)}/labels`, { labels: a.labels })
      if (a.add_labels?.length) await api.post(`${issuePath(a.repo, a.number)}/labels`, { labels: a.add_labels })
      for (const label of a.remove_labels ?? [])
        await api.delete(`${issuePath(a.repo, a.number)}/labels/${encodeURIComponent(label)}`).catch((e) => {
          if (!notFound(e)) throw e
        })
      if (a.draft !== undefined) {
        const p = updated ?? (await load())
        if (!!p.draft !== a.draft) await api.graphql(SET_DRAFT(a.draft), { id: p.node_id })
      }
      if (labelWork || a.draft !== undefined || !updated) updated = await api.get(pr(a.repo, a.number))
      return f.pullRequest(updated)
    },
  )

  tool(
    'get_pull_request',
    'Get a pull request with its diff stats, the state of its checks (Actions runs) and its unresolved review threads (with comment ids for reply_review_comment).',
    { repo: repoArg, number: numberArg('pull request') },
    async ({ repo, number }) => {
      const p = await api.get(pr(repo, number))
      const [files, checks, threads] = await Promise.all([
        api.paginate(`${pr(repo, number)}/files`, {}, 3000),
        p.head?.sha ? checksOf(repo, p.head.sha).catch(() => undefined) : Promise.resolve(undefined),
        unresolvedThreads(repo, number),
      ])
      const stats = files.reduce(
        (acc: { additions: number; deletions: number }, x: any) => ({
          additions: acc.additions + Number(x.additions ?? 0),
          deletions: acc.deletions + Number(x.deletions ?? 0),
        }),
        { additions: 0, deletions: 0 },
      )
      return {
        ...f.pullRequest(p),
        description: f.truncate(p.body, 4000),
        diff: { files: files.length, ...stats },
        checks: checks ? { state: checks.state, failed_jobs: checks.failed_jobs.map((j) => j.name) } : null,
        unresolved_threads: threads.length,
        threads: threads.slice(0, 20),
      }
    },
  )

  /** Unresolved review threads: GraphQL knows which are resolved; without it, every top-level review comment. */
  async function unresolvedThreads(repo: string, number: number) {
    const [o, name] = repo.trim().split('/')
    try {
      const data = await api.graphql(UNRESOLVED_THREADS, { owner: o, name, number })
      const nodes = data?.repository?.pullRequest?.reviewThreads?.nodes ?? []
      return nodes
        .filter((t: any) => !t.isResolved)
        .map((t: any) => {
          const first = t.comments?.nodes?.[0]
          return {
            comment_id: first?.databaseId,
            author: first?.author?.login,
            body: f.truncate(first?.body, 500),
            path: t.path,
            line: t.line ?? undefined,
            outdated: t.isOutdated || undefined,
            replies: Math.max(0, Number(t.comments?.totalCount ?? 1) - 1),
          }
        })
    } catch {
      const comments = await api.paginate(`${pr(repo, number)}/comments`, {}, 500)
      const replies = new Map<number, number>()
      for (const c of comments) if (c.in_reply_to_id) replies.set(c.in_reply_to_id, (replies.get(c.in_reply_to_id) ?? 0) + 1)
      return comments
        .filter((c: any) => !c.in_reply_to_id)
        .map((c: any) => ({
          comment_id: c.id,
          author: c.user?.login,
          body: f.truncate(c.body, 500),
          path: c.path,
          line: c.line ?? c.original_line ?? undefined,
          replies: replies.get(c.id) ?? 0,
        }))
    }
  }

  tool(
    'list_pull_requests',
    'List pull requests in a repository, newest first, filtered by state, author or branch.',
    {
      repo: repoArg,
      state: z.enum(['open', 'closed', 'merged', 'all']).optional().describe('Default: open'),
      author: z.string().optional().describe('GitHub login of the author'),
      head_branch: z.string().optional(),
      base_branch: z.string().optional(),
      search: z.string().optional().describe('Text in the title or description'),
      limit: limitArg,
    },
    async (a) => {
      const max = a.limit ?? LIMITS.listDefault
      const author = a.author?.replace(/^@/, '').toLowerCase()
      const needle = a.search?.toLowerCase()
      const filtering = !!author || !!needle || a.state === 'merged'
      const list = await api.paginate(
        `${r(a.repo)}/pulls`,
        {
          state: a.state === 'merged' ? 'closed' : (a.state ?? 'open'),
          ...(a.head_branch ? { head: a.head_branch.includes(':') ? a.head_branch : `${owner(a.repo)}:${a.head_branch}` } : {}),
          ...(a.base_branch ? { base: a.base_branch } : {}),
          sort: 'created',
          direction: 'desc',
        },
        filtering ? 500 : max,
      )
      return list
        .filter((p: any) => a.state !== 'merged' || !!p.merged_at)
        .filter((p: any) => !author || String(p.user?.login ?? '').toLowerCase() === author)
        .filter((p: any) => !needle || `${p.title}\n${p.body ?? ''}`.toLowerCase().includes(needle))
        .slice(0, max)
        .map(f.pullRequest)
    },
  )

  tool(
    'pull_request_changes',
    'Read the diffs of a pull request, file by file. Long diffs are truncated; pass path to read one file.',
    {
      repo: repoArg,
      number: numberArg('pull request'),
      path: z.string().optional().describe('Only this file (old or new path)'),
      max_bytes: z
        .number()
        .int()
        .min(1000)
        .max(500_000)
        .optional()
        .describe(`Total diff budget (default ${LIMITS.changesBytes})`),
    },
    async ({ repo, number, path, max_bytes }) => {
      const all = await api.paginate(`${pr(repo, number)}/files`, {}, 3000)
      const files = path ? all.filter((d: any) => d.filename === path || d.previous_filename === path) : all
      let budget = max_bytes ?? LIMITS.changesBytes
      let truncated = false
      const changes = files.map((d: any) => {
        const diff = String(d.patch ?? '')
        const room = Math.max(0, Math.min(budget, path ? budget : LIMITS.diffFileBytes))
        const cut = diff.length > room
        if (cut) truncated = true
        budget -= Math.min(diff.length, room)
        return {
          path: d.filename,
          old_path: d.previous_filename ?? undefined,
          status: d.status,
          additions: d.additions,
          deletions: d.deletions,
          diff:
            d.patch === undefined
              ? '[no diff: binary or too large]'
              : cut
                ? room
                  ? `${diff.slice(0, room)}\n… [diff truncated]`
                  : '[omitted: budget used up]'
                : diff,
        }
      })
      return { number, files: changes.length, truncated: truncated || undefined, changes }
    },
  )

  tool(
    'comment_pull_request',
    'Post a comment on a pull request (in its conversation). To answer a review comment on a line, use reply_review_comment instead.',
    { repo: repoArg, number: numberArg('pull request'), body: z.string().min(1).describe('Markdown') },
    async ({ repo, number, body }) => f.comment(await api.post(`${issuePath(repo, number)}/comments`, { body })),
  )

  tool(
    'comment_with_files',
    "Post a comment on a pull request (or an issue) that links files from your filesystem, e.g. an env.capture's before/after screenshots and demo.webm. GitHub has no API to attach files to a comment, so they stay in the harness and the comment links to them: reviewers open them signed in to the harness, so fs.share them with the reviewers (or say who to ask). files are paths in your filesystem (/captures/…; /files/… in an environment is the same), at most 10; only your own files. Check every picture with image.view first: captures come from dev environments and can show private data. Only a comment: nothing is merged, approved or committed.",
    {
      repo: repoArg,
      number: numberArg('pull request or issue'),
      body: z.string().min(1).describe('Markdown, before the links'),
      files: z
        .array(z.string().min(1))
        .min(1)
        .max(10)
        .describe('Paths in your filesystem, e.g. /captures/2026-12-09-login/step-03-after.png'),
    },
    // It reads the employee's own files, which this server doesn't have: the harness does it.
    async () => {
      throw new MpError(
        'not_supported',
        "comment_with_files only works in the harness, which reads the files from the employee's files: this MCP server has no file store",
      )
    },
  )

  tool(
    'reply_review_comment',
    "Reply in a review thread on a pull request: comment_id is the thread's first comment (from get_pull_request or a comment event).",
    {
      repo: repoArg,
      number: numberArg('pull request'),
      comment_id: z.number().int().positive().describe('The review comment that starts the thread'),
      body: z.string().min(1).describe('Markdown'),
    },
    async ({ repo, number, comment_id, body }) => {
      const c = await api.post(`${pr(repo, number)}/comments/${comment_id}/replies`, { body })
      return { thread: comment_id, ...f.comment(c) }
    },
  )

  tool(
    'checks_status',
    "The CI state of a pull request (pass number) or of a branch, tag or commit (pass ref; default: the default branch): its GitHub Actions runs, the jobs that failed (with ids for job_log) and other apps' checks.",
    {
      repo: repoArg,
      number: numberArg('pull request').optional(),
      ref: z.string().optional().describe('Branch, tag or commit sha, when not asking about a pull request'),
    },
    async ({ repo, number, ref }) => {
      let sha: string
      if (number !== undefined) sha = (await api.get(pr(repo, number))).head?.sha
      else {
        const at = ref ?? (await defaultBranch(repo))
        sha = (await api.get(`${r(repo)}/commits/${encRef(at)}`)).sha
      }
      if (!sha) throw new ValidationError('no commit to check')
      return checksOf(repo, sha)
    },
  )

  tool(
    'job_log',
    'Read the end of a GitHub Actions job log (timestamps and ANSI colours removed). Use it to see why a job failed.',
    {
      repo: repoArg,
      job_id: z.number().int().positive(),
      tail_kb: z
        .number()
        .int()
        .min(1)
        .max(LIMITS.jobLogMaxKb)
        .optional()
        .describe(`Last N KB of the log (default ${LIMITS.jobLogKb})`),
    },
    async ({ repo, job_id, tail_kb }) => {
      const text = f.cleanLog(await api.getText(`${r(repo)}/actions/jobs/${job_id}/logs`, {}, '*/*'))
      const max = (tail_kb ?? LIMITS.jobLogKb) * 1024
      const cut = text.length > max
      return { job_id, bytes: text.length, truncated: cut || undefined, log: cut ? text.slice(-max) : text }
    },
  )

  tool(
    'get_issue',
    'Get an issue with its description and recent comments.',
    { repo: repoArg, number: numberArg('issue') },
    async ({ repo, number }) => {
      const [i, comments] = await Promise.all([
        api.get(issuePath(repo, number)),
        api.paginate(`${issuePath(repo, number)}/comments`, {}, 500),
      ])
      return { ...f.issue(i), description: f.truncate(i.body, 4000), comments: comments.slice(-20).map(f.comment) }
    },
  )

  tool(
    'create_issue',
    'Create an issue in a repository.',
    {
      repo: repoArg,
      title: z.string().min(1),
      description: z.string().optional().describe('Markdown'),
      labels: z.array(z.string()).optional(),
      assignees: z.array(z.string()).optional().describe('GitHub logins'),
    },
    async (a) => {
      const assignees = logins(a.assignees)
      const i = await api.post(`${r(a.repo)}/issues`, {
        title: a.title,
        ...(a.description !== undefined ? { body: a.description } : {}),
        ...(a.labels?.length ? { labels: a.labels } : {}),
        ...(assignees?.length ? { assignees } : {}),
      })
      return f.issue(i)
    },
  )

  tool(
    'comment_issue',
    'Post a comment on an issue.',
    { repo: repoArg, number: numberArg('issue'), body: z.string().min(1).describe('Markdown') },
    async ({ repo, number, body }) => f.comment(await api.post(`${issuePath(repo, number)}/comments`, { body })),
  )

  tool('current_user', 'Who you are on GitHub: your own login, name and id.', {}, async () => {
    const u = await api.get('/user')
    return {
      id: u.id,
      login: u.login,
      name: u.name ?? undefined,
      email: u.email || undefined,
      bot: u.type === 'Bot' || undefined,
    }
  })

  return server
}
