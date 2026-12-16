import { DeniedError, errorMessage, MpError, ValidationError } from '@mp/core'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { type GitlabClient, projectRef } from './client.ts'
import * as f from './format.ts'

export const SERVER_NAME = 'gitlab'
export const SERVER_VERSION = '0.0.0'

/** Default and maximum sizes, so results stay small enough for a model's context. */
export const LIMITS = {
  /** Below the harness's 20,000-character limit for a tool result: live, every bigger read came back offloaded. */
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
  'search_projects',
  'get_project',
  'list_branches',
  'get_file',
  'list_tree',
  'create_merge_request',
  'update_merge_request',
  'get_merge_request',
  'list_merge_requests',
  'merge_request_changes',
  'comment_merge_request',
  'comment_with_files',
  'upload_file',
  'reply_discussion',
  'pipeline_status',
  'job_log',
  'get_issue',
  'create_issue',
  'comment_issue',
  'current_user',
] as const

/** The tools that only read (MCP annotation `readOnlyHint`): the harness registers them with effect `read`. */
export const READ_TOOLS: ReadonlySet<string> = new Set<(typeof TOOL_NAMES)[number]>([
  'search_projects',
  'get_project',
  'list_branches',
  'get_file',
  'list_tree',
  'get_merge_request',
  'list_merge_requests',
  'merge_request_changes',
  'pipeline_status',
  'job_log',
  'get_issue',
  'current_user',
])
/** Writes that are safe to repeat (MCP annotation `idempotentHint`). */
export const IDEMPOTENT_TOOLS: ReadonlySet<string> = new Set<(typeof TOOL_NAMES)[number]>(['update_merge_request'])
const annotationsOf = (name: string) =>
  READ_TOOLS.has(name)
    ? { readOnlyHint: true, openWorldHint: true }
    : { readOnlyHint: false, destructiveHint: false, idempotentHint: IDEMPOTENT_TOOLS.has(name), openWorldHint: true }

const projectArg = z
  .union([z.string().min(1), z.number().int().positive()])
  .describe('Project id (e.g. 42) or full path (e.g. "group/sub/repo")')
const iidArg = (what: string) =>
  z.number().int().positive().describe(`The ${what} number within the project (iid, e.g. 12 for !12)`)
const limitArg = z
  .number()
  .int()
  .min(1)
  .max(LIMITS.listMax)
  .optional()
  .describe(`Maximum results (default ${LIMITS.listDefault})`)

type Result = { content: { type: 'text'; text: string }[]; isError?: boolean }

const ok = (value: unknown): Result => ({ content: [{ type: 'text', text: JSON.stringify(f.compact(value)) }] })
/**
 * Added to a "Project Not Found": live, a session guessed seven paths for one project from code, each a 404 (GitLab says
 * the same for a project the token can't see).
 */
export const PROJECT_NOT_FOUND_HINT =
  'No project at that path that this account can see. Find its path with search_projects { search: "<part of its name>" } instead of guessing.'

const fail = (e: unknown): Result => {
  const status = e instanceof MpError ? e.details?.status : undefined
  const code = e instanceof MpError ? e.code : 'error'
  const message = errorMessage(e)
  const hint = status === 404 && /Project Not Found/.test(message) ? { hint: PROJECT_NOT_FOUND_HINT } : {}
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: message, code, ...(status ? { status } : {}), ...hint }) }],
    isError: true,
  }
}

/** Builds the GitLab MCP server over a client. A new server per connection. */
/** Pipeline states that are final. */
const PIPELINE_DONE = new Set(['success', 'failed', 'canceled', 'skipped', 'manual'])

export function createGitlabMcpServer(api: GitlabClient): McpServer {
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

  const p = (project: string | number) => `/projects/${projectRef(project)}`
  const defaultBranch = async (project: string | number): Promise<string> => {
    const proj = await api.get(p(project))
    if (!proj?.default_branch) throw new ValidationError(`project ${project} has no default branch`)
    return proj.default_branch
  }
  const userIds = async (names: string[] | undefined): Promise<number[] | undefined> => {
    if (!names?.length) return undefined
    return Promise.all(
      names.map(async (raw) => {
        const username = raw.replace(/^@/, '')
        const found = await api.get('/users', { username })
        const id = Array.isArray(found) ? found[0]?.id : undefined
        if (!id) throw new ValidationError(`no GitLab user @${username}`)
        return id as number
      }),
    )
  }
  const mrPath = (project: string | number, iid: number) => `${p(project)}/merge_requests/${iid}`

  tool(
    'search_projects',
    "Find GitLab projects this account can see by part of their name or path (namespaces included), most recently active first. Use it to learn a project's path instead of guessing one.",
    {
      search: z.string().min(2).describe('Part of the project name or path, e.g. "billing"'),
      limit: limitArg,
    },
    async ({ search, limit }) =>
      (
        await api.paginate(
          '/projects',
          { search, search_namespaces: true, membership: true, order_by: 'last_activity_at', simple: true },
          limit ?? LIMITS.listDefault,
        )
      ).map((x: any) => ({
        path: x.path_with_namespace,
        name: x.name,
        default_branch: x.default_branch,
        last_activity_at: x.last_activity_at,
        archived: x.archived || undefined,
      })),
  )

  tool(
    'get_project',
    'Get a GitLab project: its path, default branch, clone URLs (use ssh_url with git) and visibility.',
    { project: projectArg },
    async ({ project }) => f.project(await api.get(p(project))),
  )

  tool(
    'list_branches',
    'List branches of a project, with their latest commit and whether they are protected or the default.',
    { project: projectArg, search: z.string().optional().describe('Only branches whose name contains this'), limit: limitArg },
    async ({ project, search, limit }) =>
      (await api.paginate(`${p(project)}/repository/branches`, { search }, limit ?? LIMITS.listDefault)).map(f.branch),
  )

  tool(
    'get_file',
    `Read one file from the repository at a branch, tag or commit (default: the default branch). Up to ${LIMITS.fileBytes.toLocaleString('en-US')} characters by default, cut at a line, with the line to go on from; read a long file by lines (start_line, end_line), or find what you need first with grep (matching lines with their numbers).`,
    {
      project: projectArg,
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
    async ({ project, path, ref, start_line, end_line, grep, max_bytes }) => {
      const at = ref ?? (await defaultBranch(project))
      const clean = String(path).replace(/^\/+/, '')
      const text = await api.getText(`${p(project)}/repository/files/${encodeURIComponent(clean)}/raw`, { ref: at })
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
      project: projectArg,
      path: z.string().optional().describe('Directory to list (default: the repository root)'),
      ref: z.string().optional().describe('Branch, tag or commit sha (default: the default branch)'),
      recursive: z.boolean().optional().describe('Include everything below the path'),
      limit: z.number().int().min(1).max(1000).optional().describe('Maximum entries (default 200)'),
    },
    async ({ project, path, ref, recursive, limit }) => {
      const entries = await api.paginate(`${p(project)}/repository/tree`, { path, ref, recursive }, limit ?? 200)
      return entries.map((e: any) => ({ path: e.path, type: e.type === 'tree' ? 'dir' : e.type === 'blob' ? 'file' : e.type }))
    },
  )

  tool(
    'create_merge_request',
    'Open a merge request from a branch you pushed (with git over SSH) into the target branch. ' +
      'You can never merge it yourself: CI or people do that. Mark it draft while work is unfinished. ' +
      'When it changes something people see, show it: before/after captures (env.capture) posted with comment_with_files. When it changes how the system fits together (dependencies, an API, a schema, CI), show that too: Projections diagrams (the skill Showing a structural change).',
    {
      project: projectArg,
      source_branch: z.string().min(1).describe('Your branch, already pushed'),
      target_branch: z.string().optional().describe("Default: the project's default branch"),
      title: z.string().min(1),
      description: z.string().optional().describe('Markdown: what changed, why, and how it was tested'),
      draft: z.boolean().optional().describe('Open as a draft (title prefixed "Draft:")'),
      labels: z.array(z.string()).optional(),
      reviewers: z.array(z.string()).optional().describe('GitLab usernames to request review from'),
      assignees: z.array(z.string()).optional().describe('GitLab usernames to assign'),
    },
    async (a) => {
      const [target, reviewerIds, assigneeIds] = await Promise.all([
        a.target_branch ? a.target_branch : defaultBranch(a.project),
        userIds(a.reviewers),
        userIds(a.assignees),
      ])
      const mr = await api.post(`${p(a.project)}/merge_requests`, {
        source_branch: a.source_branch,
        target_branch: target,
        title: a.draft === undefined ? a.title : f.withDraft(a.title, a.draft),
        ...(a.description !== undefined ? { description: a.description } : {}),
        ...(a.labels?.length ? { labels: a.labels.join(',') } : {}),
        ...(reviewerIds ? { reviewer_ids: reviewerIds } : {}),
        ...(assigneeIds ? { assignee_ids: assigneeIds } : {}),
      })
      return f.mergeRequest(mr)
    },
  )

  tool(
    'update_merge_request',
    'Change a merge request: title, description, labels, draft state or target branch, or close or reopen one you opened (e.g. one replaced by another). It cannot merge, approve or set auto-merge.',
    {
      project: projectArg,
      iid: iidArg('merge request'),
      title: z.string().min(1).optional(),
      description: z.string().optional(),
      labels: z.array(z.string()).optional().describe('Replace all labels'),
      add_labels: z.array(z.string()).optional(),
      remove_labels: z.array(z.string()).optional(),
      draft: z.boolean().optional().describe('true: mark as draft; false: mark as ready for review'),
      target_branch: z.string().min(1).optional().describe('The branch it merges into, e.g. "main"'),
      state: z.enum(['close', 'reopen']).optional().describe('Close or reopen it: only merge requests you opened'),
    },
    async (a) => {
      const body: Record<string, unknown> = {}
      if (a.state) {
        const [mr, me] = await Promise.all([api.get(mrPath(a.project, a.iid)), api.get('/user')])
        if ((mr.author as { id?: number } | undefined)?.id !== me.id)
          throw new DeniedError('you can only close or reopen merge requests you opened: ask its author or a maintainer')
        body.state_event = a.state
      }
      if (a.target_branch !== undefined) body.target_branch = a.target_branch
      let title: string | undefined = a.title
      if (a.draft !== undefined) {
        title ??= (await api.get(mrPath(a.project, a.iid))).title as string
        title = f.withDraft(title, a.draft)
      }
      if (title !== undefined) body.title = title
      if (a.description !== undefined) body.description = a.description
      if (a.labels) body.labels = a.labels.join(',')
      if (a.add_labels?.length) body.add_labels = a.add_labels.join(',')
      if (a.remove_labels?.length) body.remove_labels = a.remove_labels.join(',')
      if (!Object.keys(body).length)
        throw new ValidationError('nothing to update: give title, description, labels, draft, target_branch or state')
      return f.mergeRequest(await api.put(mrPath(a.project, a.iid), body))
    },
  )

  tool(
    'get_merge_request',
    'Get a merge request with its diff stats, latest pipeline status and unresolved review discussions (with ids for reply_discussion).',
    { project: projectArg, iid: iidArg('merge request') },
    async ({ project, iid }) => {
      const [mr, diffs, discussions] = await Promise.all([
        api.get(mrPath(project, iid)),
        api.paginate(`${mrPath(project, iid)}/diffs`, {}, 500),
        api.paginate(`${mrPath(project, iid)}/discussions`, {}, 500),
      ])
      const stats = diffs.reduce(
        (acc: { additions: number; deletions: number }, d: any) => {
          const s = f.diffStats(d.diff ?? '')
          return { additions: acc.additions + s.additions, deletions: acc.deletions + s.deletions }
        },
        { additions: 0, deletions: 0 },
      )
      const unresolved = discussions.filter((d: any) => (d.notes ?? []).some((n: any) => n.resolvable && !n.resolved))
      const pl = mr.head_pipeline ?? mr.pipeline
      return {
        ...f.mergeRequest(mr),
        description: f.truncate(mr.description, 4000),
        diff: { files: diffs.length, ...stats },
        pipeline: pl ? { id: pl.id, status: pl.status, web_url: pl.web_url } : null,
        unresolved_discussions: unresolved.length,
        discussions: unresolved.slice(0, 20).map((d: any) => {
          const first = d.notes[0]
          return {
            id: d.id,
            author: first?.author?.username,
            body: f.truncate(first?.body, 500),
            path: first?.position?.new_path ?? first?.position?.old_path,
            line: first?.position?.new_line ?? first?.position?.old_line,
            replies: d.notes.length - 1,
          }
        }),
      }
    },
  )

  tool(
    'list_merge_requests',
    'List merge requests in a project, newest first, filtered by state, author or source branch.',
    {
      project: projectArg,
      state: z.enum(['opened', 'closed', 'merged', 'locked', 'all']).optional().describe('Default: opened'),
      author: z.string().optional().describe('GitLab username of the author'),
      source_branch: z.string().optional(),
      target_branch: z.string().optional(),
      search: z.string().optional().describe('Text in the title or description'),
      limit: limitArg,
    },
    async (a) =>
      (
        await api.paginate(
          `${p(a.project)}/merge_requests`,
          {
            state: a.state ?? 'opened',
            author_username: a.author?.replace(/^@/, ''),
            source_branch: a.source_branch,
            target_branch: a.target_branch,
            search: a.search,
            order_by: 'created_at',
            sort: 'desc',
          },
          a.limit ?? LIMITS.listDefault,
        )
      ).map(f.mergeRequest),
  )

  tool(
    'merge_request_changes',
    'Read the diffs of a merge request, file by file. Long diffs are truncated; pass path to read one file.',
    {
      project: projectArg,
      iid: iidArg('merge request'),
      path: z.string().optional().describe('Only this file (old or new path)'),
      max_bytes: z
        .number()
        .int()
        .min(1000)
        .max(500_000)
        .optional()
        .describe(`Total diff budget (default ${LIMITS.changesBytes})`),
    },
    async ({ project, iid, path, max_bytes }) => {
      const all = await api.paginate(`${mrPath(project, iid)}/diffs`, {}, 1000)
      const diffs = path ? all.filter((d: any) => d.new_path === path || d.old_path === path) : all
      let budget = max_bytes ?? LIMITS.changesBytes
      let truncated = false
      const files = diffs.map((d: any) => {
        const diff = String(d.diff ?? '')
        const room = Math.max(0, Math.min(budget, path ? budget : LIMITS.diffFileBytes))
        const cut = diff.length > room
        if (cut) truncated = true
        budget -= Math.min(diff.length, room)
        return {
          path: d.new_path,
          old_path: d.old_path !== d.new_path ? d.old_path : undefined,
          status: d.new_file ? 'added' : d.deleted_file ? 'deleted' : d.renamed_file ? 'renamed' : 'modified',
          ...f.diffStats(diff),
          diff: cut ? (room ? `${diff.slice(0, room)}\n… [diff truncated]` : '[omitted: budget used up]') : diff,
          too_large: d.too_large || d.collapsed || undefined,
        }
      })
      return { iid, files: files.length, truncated: truncated || undefined, changes: files }
    },
  )

  tool(
    'comment_merge_request',
    'Post a comment (a note) on a merge request. To answer a review thread, use reply_discussion instead.',
    { project: projectArg, iid: iidArg('merge request'), body: z.string().min(1).describe('Markdown') },
    async ({ project, iid, body }) => f.note(await api.post(`${mrPath(project, iid)}/notes`, { body })),
  )

  // These two read the employee's own files, which this server doesn't have: the harness does them.
  const harnessOnly = (name: string) => async () => {
    throw new MpError(
      'not_supported',
      `${name} only works in the harness, which reads the files from the employee's files: this MCP server has no file store`,
    )
  }
  tool(
    'comment_with_files',
    "Post a comment on a merge request (or an issue, on: 'issue') with files from your filesystem attached: screenshots and videos show inline (e.g. an env.capture's before/after pictures and demo.webm). files are paths in your filesystem (/captures/…, as fs.list shows; /files/… in an environment is the same), at most 10, 25 MB each; only your own files, never /shared. Check every picture with image.view first: captures come from dev environments and can show private data. Only a comment: nothing is merged or approved.",
    {
      project: projectArg,
      iid: iidArg('merge request or issue'),
      body: z.string().min(1).describe('Markdown, before the files'),
      files: z
        .array(z.string().min(1))
        .min(1)
        .max(10)
        .describe('Paths in your filesystem, e.g. /captures/2026-12-09-login/step-03-after.png'),
      on: z.enum(['merge_request', 'issue']).optional().describe('Default: merge_request'),
    },
    harnessOnly('comment_with_files'),
  )
  tool(
    'upload_file',
    "Upload one file from your filesystem to a project, for Markdown you write yourself (a merge request's description, a comment): returns { markdown, url }, e.g. ![after](/uploads/…/after.png). path is in your filesystem (your own files only, at most 25 MB). An upload is not a commit. To post pictures in a comment, comment_with_files does both.",
    {
      project: projectArg,
      path: z.string().min(1).describe('The file in your filesystem, e.g. /captures/2026-12-09-login/demo.webm'),
    },
    harnessOnly('upload_file'),
  )

  tool(
    'reply_discussion',
    'Reply in an existing discussion thread on a merge request (default) or an issue. Discussion ids come from get_merge_request or events.',
    {
      project: projectArg,
      iid: iidArg('merge request or issue'),
      discussion_id: z.string().min(1),
      body: z.string().min(1).describe('Markdown'),
      on: z.enum(['merge_request', 'issue']).optional().describe('Default: merge_request'),
    },
    async ({ project, iid, discussion_id, body, on }) => {
      const kind = on === 'issue' ? 'issues' : 'merge_requests'
      const n = await api.post(`${p(project)}/${kind}/${iid}/discussions/${encodeURIComponent(discussion_id)}/notes`, { body })
      return { discussion_id, ...f.note(n) }
    },
  )

  tool(
    'pipeline_status',
    'The latest pipeline of a merge request (pass iid) or of a branch or tag (pass ref; default: the default branch), with its jobs.',
    {
      project: projectArg,
      iid: iidArg('merge request').optional(),
      ref: z.string().optional().describe('Branch or tag, when not asking about a merge request'),
    },
    async ({ project, iid, ref }) => {
      let latest: any
      if (iid !== undefined) {
        const list = await api.get(`${mrPath(project, iid)}/pipelines`, { per_page: 1 })
        latest = Array.isArray(list) ? list[0] : undefined
      } else {
        const at = ref ?? (await defaultBranch(project))
        const list = await api.get(`${p(project)}/pipelines`, { ref: at, per_page: 1, order_by: 'id', sort: 'desc' })
        latest = Array.isArray(list) ? list[0] : undefined
      }
      if (!latest) return { pipeline: null }
      const [full, jobs] = await Promise.all([
        api.get(`${p(project)}/pipelines/${latest.id}`),
        api.paginate(`${p(project)}/pipelines/${latest.id}/jobs`, {}, 200),
      ])
      const failed = jobs.filter((j: any) => j.status === 'failed' && !j.allow_failure).map((j: any) => j.name)
      // Still going: say how to be told when it ends, instead of asking again in a loop (live, a model polled this
      // every 30 seconds for 14 minutes in a code cell).
      const subject = iid !== undefined ? `${project}!${iid}` : `${project}@${full.ref ?? ref ?? ''}`
      const going = !PIPELINE_DONE.has(String(full.status))
      return {
        pipeline: f.pipeline(full),
        failed_jobs: failed.length ? failed : undefined,
        jobs: jobs.map(f.job),
        ...(going
          ? {
              to_wait: `Don't poll. Subscribe to { system: "gitlab", id: "${subject}" } and end your run: pipeline.succeeded or pipeline.failed brings you back.`,
            }
          : {}),
      }
    },
  )

  tool(
    'job_log',
    'Read the end of a CI job log (ANSI colours removed). Use it to see why a job failed.',
    {
      project: projectArg,
      job_id: z.number().int().positive(),
      tail_kb: z
        .number()
        .int()
        .min(1)
        .max(LIMITS.jobLogMaxKb)
        .optional()
        .describe(`Last N KB of the log (default ${LIMITS.jobLogKb})`),
    },
    async ({ project, job_id, tail_kb }) => {
      const text = f.cleanTrace(await api.getText(`${p(project)}/jobs/${job_id}/trace`))
      const max = (tail_kb ?? LIMITS.jobLogKb) * 1024
      const cut = text.length > max
      return { job_id, bytes: text.length, truncated: cut || undefined, log: cut ? text.slice(-max) : text }
    },
  )

  tool(
    'get_issue',
    'Get an issue with its description and recent comments.',
    { project: projectArg, iid: iidArg('issue') },
    async ({ project, iid }) => {
      const [i, notes] = await Promise.all([
        api.get(`${p(project)}/issues/${iid}`),
        api.paginate(`${p(project)}/issues/${iid}/notes`, { sort: 'desc', order_by: 'created_at' }, 50),
      ])
      const human = notes.filter((n: any) => !n.system).slice(0, 20)
      return { ...f.issue(i), description: f.truncate(i.description, 4000), comments: human.reverse().map(f.note) }
    },
  )

  tool(
    'create_issue',
    'Create an issue in a project.',
    {
      project: projectArg,
      title: z.string().min(1),
      description: z.string().optional().describe('Markdown'),
      labels: z.array(z.string()).optional(),
      assignees: z.array(z.string()).optional().describe('GitLab usernames'),
      confidential: z.boolean().optional(),
    },
    async (a) => {
      const assigneeIds = await userIds(a.assignees)
      const i = await api.post(`${p(a.project)}/issues`, {
        title: a.title,
        ...(a.description !== undefined ? { description: a.description } : {}),
        ...(a.labels?.length ? { labels: a.labels.join(',') } : {}),
        ...(assigneeIds ? { assignee_ids: assigneeIds } : {}),
        ...(a.confidential !== undefined ? { confidential: a.confidential } : {}),
      })
      return f.issue(i)
    },
  )

  tool(
    'comment_issue',
    'Post a comment on an issue.',
    { project: projectArg, iid: iidArg('issue'), body: z.string().min(1).describe('Markdown') },
    async ({ project, iid, body }) => f.note(await api.post(`${p(project)}/issues/${iid}/notes`, { body })),
  )

  tool('current_user', 'Who you are on GitLab: your own username, name and id.', {}, async () => {
    const u = await api.get('/user')
    return { id: u.id, username: u.username, name: u.name, public_email: u.public_email || undefined, bot: u.bot || undefined }
  })

  return server
}
