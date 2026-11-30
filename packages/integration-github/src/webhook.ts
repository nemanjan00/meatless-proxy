import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { Json } from '@mp/core'
import type { IntegrationEvent, WebhookRequest, WebhookResult } from '@mp/mcp'
import { truncate } from './format.ts'

export const SOURCE = 'integration:github'
export const SYSTEM = 'github'

/**
 * Constant-time check of `X-Hub-Signature-256` (`sha256=<hex HMAC of the raw body>`) against the
 * webhook's secret. The body must be the exact bytes GitHub sent.
 */
export function verifyGithubSignature(header: string | undefined, body: string, secret: string): boolean {
  if (!secret || typeof header !== 'string' || !header.startsWith('sha256=')) return false
  const expected = `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`
  const a = createHash('sha256').update(header).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')

/** The dedupe key: GitHub's delivery id (the same on redelivery), else the body hash. */
export function dedupeKey(headers: Record<string, string>, body: string, kind: string): string {
  const delivery = headers['x-github-delivery']
  return `github:${kind}:${delivery || sha256(body).slice(0, 32)}`
}

/**
 * Workflow runs: one event per run, attempt and state. GitHub sends `requested`, `in_progress` and
 * `completed` per run, and a re-run starts a new attempt: each must wake the session once.
 */
function pipelineKey(event: Omit<IntegrationEvent, 'dedupeKey'>): string | null {
  const p = event.payload as { repo?: unknown; run_id?: unknown; attempt?: unknown } | undefined
  if (!event.type.startsWith('pipeline.') || p?.run_id === undefined || p.run_id === null) return null
  return `github:pipeline:${String(p.repo ?? '')}:${String(p.run_id)}:${String(p.attempt ?? 1)}:${event.type}`
}

const json = (status: number, value: unknown): Pick<WebhookResult, 'status' | 'body' | 'headers'> => ({
  status,
  body: JSON.stringify(value),
  headers: { 'content-type': 'application/json' },
})

/** Verifies and maps one GitHub webhook delivery. Unknown or uninteresting events (and `ping`) are acknowledged with no events. */
export function handleGithubWebhook(req: WebhookRequest, secret: string): WebhookResult {
  if (req.method.toUpperCase() !== 'POST') return { ...json(405, { error: 'method not allowed' }), events: [] }
  if (!verifyGithubSignature(req.headers['x-hub-signature-256'], req.body, secret))
    return { ...json(401, { error: 'invalid signature' }), events: [] }
  let body: any
  try {
    body = JSON.parse(req.body)
  } catch {
    return { ...json(400, { error: 'invalid JSON' }), events: [] }
  }
  if (!body || typeof body !== 'object') return { ...json(400, { error: 'invalid payload' }), events: [] }
  const kind = String(req.headers['x-github-event'] ?? 'unknown')
  const event = mapGithubEvent(kind, body)
  const events = event ? [{ ...event, dedupeKey: pipelineKey(event) ?? dedupeKey(req.headers, req.body, kind) }] : []
  return { ...json(200, { ok: true, events: events.length }), events }
}

type Mapped = Omit<IntegrationEvent, 'dedupeKey'>

const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v !== '' ? v : typeof v === 'number' ? String(v) : undefined
const logins = (list: unknown): string[] =>
  Array.isArray(list) ? list.map((x: any) => x?.login).filter((x): x is string => typeof x === 'string') : []
const labels = (list: unknown): string[] =>
  Array.isArray(list) ? list.map((x: any) => x?.name).filter((x): x is string => typeof x === 'string') : []

const repoOf = (b: any): string => str(b.repository?.full_name) ?? 'unknown'
const branchOf = (ref: string | undefined) => (ref ?? '').replace(/^refs\/heads\//, '')
/** Pull requests and issues share one number space on GitHub: both are `owner/repo#<n>`. */
const numberSubject = (repo: string, n: number | string) => ({ system: SYSTEM, id: `${repo}#${n}` })
const refSubject = (repo: string, ref: string) => ({ system: SYSTEM, id: `${repo}@${ref}` })
const actorOf = (login: unknown) => {
  const id = str(login)
  return id ? { actor: { system: SYSTEM, id } } : {}
}

const PR_ACTIONS: Record<string, string> = {
  opened: 'opened',
  reopened: 'opened',
  edited: 'updated',
  synchronize: 'updated',
  ready_for_review: 'updated',
  converted_to_draft: 'updated',
  labeled: 'updated',
  unlabeled: 'updated',
  assigned: 'updated',
  unassigned: 'updated',
  review_requested: 'updated',
  review_request_removed: 'updated',
}
const ISSUE_ACTIONS: Record<string, string> = {
  opened: 'opened',
  reopened: 'opened',
  edited: 'updated',
  labeled: 'updated',
  unlabeled: 'updated',
  assigned: 'updated',
  unassigned: 'updated',
  milestoned: 'updated',
  demilestoned: 'updated',
  closed: 'closed',
}
const CONCLUSIONS: Record<string, string> = {
  success: 'succeeded',
  failure: 'failed',
  timed_out: 'failed',
  startup_failure: 'failed',
  cancelled: 'canceled',
}

/** Maps a parsed GitHub webhook body (with its `X-GitHub-Event`) to an event without its dedupe key, or null when it isn't one we route. */
export function mapGithubEvent(kind: string, b: any): Mapped | null {
  switch (kind) {
    case 'pull_request':
      return mapPullRequest(b)
    case 'pull_request_review':
      return mapReview(b)
    case 'pull_request_review_comment':
      return mapReviewComment(b)
    case 'issue_comment':
      return mapIssueComment(b)
    case 'issues':
      return mapIssue(b)
    case 'push':
      return mapPush(b)
    case 'workflow_run':
      return mapWorkflowRun(b)
    case 'workflow_job':
      return mapWorkflowJob(b)
    case 'check_run':
      return mapCheckRun(b)
    default:
      return null
  }
}

const prPayload = (b: any, p: any, repo: string, who: string | undefined, extra: Record<string, Json> = {}) =>
  ({
    repo,
    number: p.number ?? null,
    title: p.title ?? null,
    url: p.html_url ?? null,
    action: b.action ?? null,
    state: p.merged ? 'merged' : (p.state ?? null),
    draft: !!p.draft,
    head_branch: p.head?.ref ?? null,
    base_branch: p.base?.ref ?? null,
    head_sha: p.head?.sha ?? null,
    labels: labels(p.labels),
    assignees: logins(p.assignees),
    reviewers: logins(p.requested_reviewers),
    actor: who ?? null,
    ...extra,
  }) as Json

function mapPullRequest(b: any): Mapped | null {
  const p = b.pull_request ?? {}
  const repo = repoOf(b)
  const who = str(b.sender?.login)
  let action = PR_ACTIONS[String(b.action)]
  if (b.action === 'closed') action = p.merged ? 'merged' : 'closed'
  if (!action) return null
  const pushed = b.action === 'synchronize'
  const changed = b.changes && typeof b.changes === 'object' ? Object.keys(b.changes) : []
  const detail = pushed
    ? 'new commits pushed'
    : b.action === 'ready_for_review'
      ? 'ready for review'
      : b.action === 'converted_to_draft'
        ? 'converted to draft'
        : b.action === 'review_requested'
          ? `review requested from ${str(b.requested_reviewer?.login) ? `@${b.requested_reviewer.login}` : (str(b.requested_team?.name) ?? 'a team')}`
          : b.action === 'labeled' || b.action === 'unlabeled'
            ? `label ${str(b.label?.name) ?? ''} ${b.action === 'labeled' ? 'added' : 'removed'}`.replace(/\s+/g, ' ')
            : b.action === 'assigned' || b.action === 'unassigned'
              ? `${b.action} @${str(b.assignee?.login) ?? '?'}`
              : changed.length
                ? `${changed.join(', ')} changed`
                : ''
  return {
    source: SOURCE,
    type: `pull_request.${action}`,
    subject: numberSubject(repo, p.number),
    ...actorOf(who),
    text: `GitHub ${repo}#${p.number} "${truncate(p.title, 120)}": pull request ${action}${detail ? ` (${detail})` : ''}${who ? ` by @${who}` : ''}`,
    payload: prPayload(b, p, repo, who, {
      description: truncate(p.body, 4000),
      new_commits: pushed,
      changed,
      requested_reviewer: str(b.requested_reviewer?.login) ?? null,
    }),
  }
}

function mapReview(b: any): Mapped | null {
  if (b.action !== 'submitted') return null
  const rv = b.review ?? {}
  const p = b.pull_request ?? {}
  const repo = repoOf(b)
  const who = str(rv.user?.login) ?? str(b.sender?.login)
  const state = String(rv.state ?? '').toLowerCase()
  const ref = `${repo}#${p.number}`
  if (state === 'approved')
    return {
      source: SOURCE,
      type: 'pull_request.approved',
      subject: numberSubject(repo, p.number),
      ...actorOf(who),
      text: `GitHub ${ref} "${truncate(p.title, 120)}": pull request approved${who ? ` by @${who}` : ''}${rv.body ? `: ${truncate(String(rv.body).replace(/\s+/g, ' '), 200)}` : ''}`,
      payload: prPayload(b, p, repo, who, { review_id: rv.id ?? null, review_state: state, body: truncate(rv.body, 4000) }),
    }
  // A plain "commented" review without a body is the wrapper of line comments, which arrive on their own.
  if (state === 'commented' && !str(rv.body)) return null
  const verb = state === 'changes_requested' ? 'changes requested' : 'review'
  return {
    source: SOURCE,
    type: 'comment.created',
    subject: numberSubject(repo, p.number),
    ...actorOf(who),
    text: `GitHub ${ref} "${truncate(p.title, 120)}": ${verb}${who ? ` by @${who}` : ''}${rv.body ? `: ${truncate(String(rv.body).replace(/\s+/g, ' '), 200)}` : ''}`,
    payload: {
      repo,
      on: 'pull_request',
      number: p.number ?? null,
      title: p.title ?? null,
      comment_id: null,
      review_id: rv.id ?? null,
      review_state: state,
      thread: null,
      body: truncate(rv.body, 4000),
      url: rv.html_url ?? null,
      author: who ?? null,
      actor: who ?? null,
      system: false,
      path: null,
      line: null,
    } as Json,
  }
}

function mapReviewComment(b: any): Mapped | null {
  if (b.action !== 'created') return null
  const c = b.comment ?? {}
  const p = b.pull_request ?? {}
  const repo = repoOf(b)
  const who = str(c.user?.login) ?? str(b.sender?.login)
  return {
    source: SOURCE,
    type: 'comment.created',
    subject: numberSubject(repo, p.number),
    ...actorOf(who),
    text: `GitHub ${repo}#${p.number} "${truncate(p.title, 120)}": review comment${who ? ` by @${who}` : ''}${c.path ? ` on ${c.path}${c.line ? `:${c.line}` : ''}` : ''}: ${truncate(String(c.body ?? '').replace(/\s+/g, ' '), 200)}`,
    payload: {
      repo,
      on: 'pull_request',
      number: p.number ?? null,
      title: p.title ?? null,
      comment_id: c.id ?? null,
      // The thread to answer with reply_review_comment: the comment it replies to, or itself.
      thread: c.in_reply_to_id ?? c.id ?? null,
      review_id: c.pull_request_review_id ?? null,
      body: truncate(c.body, 4000),
      url: c.html_url ?? null,
      author: who ?? null,
      actor: who ?? null,
      system: false,
      path: c.path ?? null,
      line: c.line ?? c.original_line ?? null,
    } as Json,
  }
}

function mapIssueComment(b: any): Mapped | null {
  if (b.action !== 'created') return null
  const c = b.comment ?? {}
  const i = b.issue ?? {}
  const repo = repoOf(b)
  const who = str(c.user?.login) ?? str(b.sender?.login)
  const onPr = !!i.pull_request
  return {
    source: SOURCE,
    type: 'comment.created',
    subject: numberSubject(repo, i.number),
    ...actorOf(who),
    text: `GitHub ${repo}#${i.number} "${truncate(i.title, 120)}": comment${who ? ` by @${who}` : ''}: ${truncate(String(c.body ?? '').replace(/\s+/g, ' '), 200)}`,
    payload: {
      repo,
      on: onPr ? 'pull_request' : 'issue',
      number: i.number ?? null,
      title: i.title ?? null,
      comment_id: c.id ?? null,
      thread: null,
      body: truncate(c.body, 4000),
      url: c.html_url ?? null,
      author: who ?? null,
      actor: who ?? null,
      system: c.user?.type === 'Bot',
      path: null,
      line: null,
    } as Json,
  }
}

function mapIssue(b: any): Mapped | null {
  const i = b.issue ?? {}
  // Pull requests are issues too, but their changes arrive as pull_request events.
  if (i.pull_request) return null
  const action = ISSUE_ACTIONS[String(b.action)]
  if (!action) return null
  const repo = repoOf(b)
  const who = str(b.sender?.login)
  const changed = b.changes && typeof b.changes === 'object' ? Object.keys(b.changes) : []
  const what =
    b.action === 'assigned' || b.action === 'unassigned'
      ? `${b.action} @${str(b.assignee?.login) ?? '?'}`
      : b.action === 'labeled' || b.action === 'unlabeled'
        ? `label ${str(b.label?.name) ?? ''} ${b.action === 'labeled' ? 'added' : 'removed'}`.replace(/\s+/g, ' ')
        : changed.length
          ? `${changed.join(', ')} changed`
          : ''
  const detail = action === 'updated' && what ? ` (${what})` : ''
  return {
    source: SOURCE,
    type: `issue.${action}`,
    subject: numberSubject(repo, i.number),
    ...actorOf(who),
    text: `GitHub ${repo}#${i.number} "${truncate(i.title, 120)}": issue ${action}${detail}${who ? ` by @${who}` : ''}`,
    payload: {
      repo,
      number: i.number ?? null,
      title: i.title ?? null,
      description: truncate(i.body, 4000),
      state: i.state ?? null,
      state_reason: i.state_reason ?? null,
      action: b.action ?? null,
      url: i.html_url ?? null,
      changed,
      labels: labels(i.labels),
      assignees: logins(i.assignees),
      actor: who ?? null,
    } as Json,
  }
}

const ZERO_SHA = /^0+$/

function mapPush(b: any): Mapped | null {
  if (!String(b.ref ?? '').startsWith('refs/heads/')) return null
  const repo = repoOf(b)
  const branch = branchOf(b.ref)
  const who = str(b.sender?.login) ?? str(b.pusher?.name)
  const created = !!b.created || ZERO_SHA.test(String(b.before ?? ''))
  const deleted = !!b.deleted || ZERO_SHA.test(String(b.after ?? ''))
  const count = Array.isArray(b.commits) ? b.commits.length : 0
  const what = deleted
    ? 'deleted the branch'
    : `pushed ${count} commit${count === 1 ? '' : 's'}${created ? ' (new branch)' : ''}${b.forced ? ' (forced)' : ''}`
  return {
    source: SOURCE,
    type: 'push',
    subject: refSubject(repo, branch),
    ...actorOf(who),
    text: `GitHub ${repo}@${branch}: ${who ? `@${who} ` : ''}${what}`,
    payload: {
      repo,
      branch,
      before: b.before ?? null,
      after: b.after ?? null,
      created,
      deleted,
      forced: !!b.forced,
      total_commits: count,
      commits: Array.isArray(b.commits)
        ? b.commits.slice(0, 20).map((c: any) => ({
            id: String(c.id ?? '').slice(0, 8),
            title: String(c.message ?? '').split('\n')[0] ?? null,
            author: c.author?.name ?? null,
          }))
        : [],
      actor: who ?? null,
    } as Json,
  }
}

/** The pull request a run or check belongs to: the first one of the same repository in `pull_requests`. */
const prOf = (list: unknown, repoId: unknown): number | undefined => {
  if (!Array.isArray(list)) return undefined
  const same = list.find((p: any) => p?.base?.repo?.id === undefined || repoId === undefined || p.base.repo.id === repoId)
  return typeof same?.number === 'number' ? same.number : undefined
}

function mapWorkflowRun(b: any): Mapped | null {
  const run = b.workflow_run ?? {}
  let status: string | undefined
  if (b.action === 'completed') status = CONCLUSIONS[String(run.conclusion)]
  else if (b.action === 'in_progress') status = 'running'
  if (!status) return null
  const repo = repoOf(b)
  const number = prOf(run.pull_requests, b.repository?.id)
  const branch = String(run.head_branch ?? '')
  const where = number !== undefined ? `${repo}#${number}` : `${repo}@${branch}`
  return {
    source: SOURCE,
    type: `pipeline.${status}`,
    subject: number !== undefined ? numberSubject(repo, number) : refSubject(repo, branch),
    ...actorOf(run.triggering_actor?.login ?? run.actor?.login ?? b.sender?.login),
    text: `GitHub ${where}: workflow "${truncate(run.name ?? 'run', 80)}" run ${run.id} ${status}`,
    payload: {
      repo,
      run_id: run.id ?? null,
      attempt: run.run_attempt ?? 1,
      workflow: run.name ?? null,
      status: run.status ?? null,
      conclusion: run.conclusion ?? null,
      branch: branch || null,
      sha: run.head_sha ?? null,
      event: run.event ?? null,
      url: run.html_url ?? null,
      pull_request: number ?? null,
      actor: str(run.triggering_actor?.login ?? run.actor?.login ?? b.sender?.login) ?? null,
    } as Json,
  }
}

function mapWorkflowJob(b: any): Mapped | null {
  const j = b.workflow_job ?? {}
  if (b.action !== 'completed' || CONCLUSIONS[String(j.conclusion)] !== 'failed') return null
  const repo = repoOf(b)
  const branch = String(j.head_branch ?? '')
  const failedStep = Array.isArray(j.steps) ? j.steps.find((s: any) => s.conclusion === 'failure')?.name : undefined
  return {
    source: SOURCE,
    type: 'job.failed',
    subject: refSubject(repo, branch),
    ...actorOf(b.sender?.login),
    text: `GitHub ${repo}@${branch}: job ${j.name} (${j.workflow_name ?? 'workflow'}) failed${failedStep ? ` at step "${failedStep}"` : ''}`,
    payload: {
      repo,
      job_id: j.id ?? null,
      name: j.name ?? null,
      workflow: j.workflow_name ?? null,
      run_id: j.run_id ?? null,
      conclusion: j.conclusion ?? null,
      failed_step: failedStep ?? null,
      branch: branch || null,
      sha: j.head_sha ?? null,
      url: j.html_url ?? null,
      actor: str(b.sender?.login) ?? null,
    } as Json,
  }
}

/** Checks of other apps (not Actions, whose jobs arrive as workflow_job): failures only. */
function mapCheckRun(b: any): Mapped | null {
  const c = b.check_run ?? {}
  if (b.action !== 'completed' || c.app?.slug === 'github-actions' || CONCLUSIONS[String(c.conclusion)] !== 'failed') return null
  const repo = repoOf(b)
  const number = prOf(c.pull_requests, b.repository?.id)
  const branch = String(c.check_suite?.head_branch ?? '')
  const where = number !== undefined ? `${repo}#${number}` : `${repo}@${branch}`
  return {
    source: SOURCE,
    type: 'job.failed',
    subject: number !== undefined ? numberSubject(repo, number) : refSubject(repo, branch),
    ...actorOf(b.sender?.login),
    text: `GitHub ${where}: check ${c.name} (${c.app?.name ?? c.app?.slug ?? 'app'}) failed${c.output?.title ? `: ${truncate(c.output.title, 120)}` : ''}`,
    payload: {
      repo,
      check_id: c.id ?? null,
      name: c.name ?? null,
      app: c.app?.slug ?? null,
      conclusion: c.conclusion ?? null,
      branch: branch || null,
      sha: c.head_sha ?? null,
      pull_request: number ?? null,
      url: c.html_url ?? null,
      actor: str(b.sender?.login) ?? null,
    } as Json,
  }
}
