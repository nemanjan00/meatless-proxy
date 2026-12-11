import type { Directory } from '@mp/directory'
import type { MpEvent } from '@mp/events'
import type { Records } from '@mp/records'
import type { Sessions } from '@mp/sessions'

/** GitLab and GitHub events about builds and branches: the session that pushed follows them by subscription, nobody else acts on them. */
const GITLAB_BUILD_NOISE = /^(push|pipeline\.|job\.)/

const lower = (x: unknown) => (typeof x === 'string' ? x.toLowerCase() : undefined)
const listed = (v: unknown, name: string) => Array.isArray(v) && v.some((x) => lower(x) === name)

/** Whether a text mentions `@name` (GitLab usernames and GitHub logins: letters, digits, `.`, `_`, `-`). */
export function mentionsUser(text: unknown, name: string): boolean {
  if (typeof text !== 'string' || !name) return false
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^|[^\\w.-])@${escaped}(?![\\w-]|\\.\\w)`, 'i').test(text)
}

/**
 * Whether a GitLab event nobody claimed (no subscription, trigger or tag took it) is worth a router run
 * of the employee with GitLab username `username`. Live, nearly every unclaimed push, pipeline, job and
 * merge request update ended in "nothing to route", each a full model call. Worth it: a merge request
 * or issue assigned to it or asking its review, a comment that mentions it, or a new comment on one it commented
 * on (`iCommented`: a person's follow-up there needn't tag it again). Never its own actions, nor
 * builds and pushes. Without a username (GitLab not set up for it) only builds and pushes are dropped.
 * A trigger still gets any of them to a session: triggers run before the fallback.
 */
export function gitlabWantsRouter(
  event: Pick<MpEvent['data'], 'type' | 'payload'>,
  username: string | undefined,
  iCommented = false,
): boolean {
  if (GITLAB_BUILD_NOISE.test(event.type)) return false
  const name = lower(username)
  if (!name) return true
  const p = (event.payload ?? {}) as Record<string, unknown>
  if (lower(p.actor) === name) return false
  if (event.type === 'comment.created') return p.system !== true && (mentionsUser(p.body, name) || iCommented)
  if (/^(merge_request|pull_request|issue)\./.test(event.type))
    return (
      listed(p.assignees, name) ||
      listed(p.reviewers, name) ||
      lower(p.requested_reviewer) === name ||
      mentionsUser(p.description, name)
    )
  return true
}

/**
 * The same for GitHub, with the employee's GitHub login: its events have the same types and payload fields
 * (`pull_request.*` for merge requests, `requested_reviewer` when a review is asked of someone).
 */
export const githubWantsRouter = gitlabWantsRouter

/** Who the employee is in Linear: its user id, and the names a comment may `@`-mention it by. */
export interface LinearSelf {
  id: string | undefined
  names: string[]
}

/** What the harness has seen of a Linear issue: whether it's assigned to the employee, whether it commented on it. */
export interface LinearIssueSeen {
  assignedToMe: boolean
  iCommented: boolean
}

/**
 * Whether a Linear event nobody claimed is worth a router run of the employee. Live, every unclaimed
 * update, state change and comment edit went to the router and ended in "just a status change", one
 * model call or more each, ten at once for a bulk edit. Worth it: the issue assigned to the employee,
 * a new comment that mentions it, or a new comment on an issue assigned to it or that it commented on.
 * Never its own actions. A session that follows an issue still gets everything by subscription, and a
 * trigger still gets any of them to a session: both run before the fallback.
 */
export function linearWantsRouter(
  event: Pick<MpEvent['data'], 'type' | 'payload'>,
  me: LinearSelf,
  seen: LinearIssueSeen,
  hasSlack = false,
): boolean {
  const p = (event.payload ?? {}) as Record<string, unknown>
  const idOf = (v: unknown) => (v && typeof v === 'object' ? (v as { id?: unknown }).id : undefined)
  if (me.id && (idOf(p.actor) === me.id || (event.type.startsWith('comment.') && idOf(p.author) === me.id))) return false
  // A comment mirrored from a Slack thread (an issue made from one syncs its replies both ways): the employee
  // got the Slack message itself. Live, each reply reached the work session twice, its own replies too.
  if (hasSlack && event.type.startsWith('comment.') && listed(p.syncedWith, 'slack')) return false
  if (event.type === 'issue.assigned') return !!me.id && idOf(p.assignee) === me.id
  if (event.type === 'comment.created')
    return me.names.some((n) => mentionsUser(p.body, n)) || seen.assignedToMe || seen.iCommented
  return false
}

/** What a source's rule knows of the employee whose router would get the event. */
export interface FallbackContext {
  /** Its handle in a system (`gitlab`, `linear`, `mp`…), from its contact. */
  handle(system: string): string | undefined
  /** The names a message may `@`-mention it by: its chat handle, its key, its name. */
  names: string[]
  records: Records
}

/**
 * Per event source: whether an event nobody claimed is worth a router run of the employee. A source
 * without a rule always is. A new integration with noisy events adds its rule here.
 */
export const FALLBACK_RULES: Record<string, (event: MpEvent, ctx: FallbackContext) => Promise<boolean> | boolean> = {
  'integration:gitlab': async (event, ctx) =>
    gitlabWantsRouter(event.data, ctx.handle('gitlab'), await commentedOn(ctx.records, event, ctx.handle('gitlab'))),
  'integration:github': async (event, ctx) =>
    githubWantsRouter(event.data, ctx.handle('github'), await commentedOn(ctx.records, event, ctx.handle('github'))),
  // Deploy on push (src/apps/autodeploy.ts): a failure reaches the maintainer it runs as; a success only sessions that follow the app.
  apps: (event) => event.data.type === 'app.deploy_failed',
  'integration:linear': async (event, ctx) => {
    const me = { id: ctx.handle('linear'), names: ctx.names }
    return linearWantsRouter(event.data, me, await linearIssueSeen(ctx.records, event, me.id), !!ctx.handle('slack'))
  },
}

/**
 * Whether the employee (`username` on the code host) commented on the merge request, pull request or issue a
 * new comment is on, from the stored events. Live, a person's untagged follow-up on a merged merge request (its
 * subscriptions end at the merge) reached nobody, though the employee had commented there four times.
 */
async function commentedOn(records: Records, event: MpEvent, username: string | undefined): Promise<boolean> {
  const name = lower(username)
  const subject = event.data.subject?.id
  if (!name || !subject || event.data.type !== 'comment.created') return false
  const past = await records.query<MpEvent['data']>('event', {
    where: { source: event.data.source, type: 'comment.created', 'subject.id': subject },
    orderBy: { field: 'receivedAt', dir: 'desc' },
    limit: 200,
  })
  return past.items.some((e) => e.id !== event.id && lower((e.data.payload as { actor?: unknown } | undefined)?.actor) === name)
}

/** What the stored Linear events of the issue say: its latest assignee, whether the employee commented on it. */
async function linearIssueSeen(records: Records, event: MpEvent, myId: string | undefined): Promise<LinearIssueSeen> {
  const seen = { assignedToMe: false, iCommented: false }
  const issue = event.data.subject?.id
  if (!myId || !issue || event.data.type !== 'comment.created') return seen
  const past = await records.query<MpEvent['data']>('event', {
    where: { source: event.data.source, 'subject.id': issue },
    orderBy: { field: 'receivedAt', dir: 'desc' },
    limit: 200,
  })
  const idOf = (v: unknown) => (v && typeof v === 'object' ? (v as { id?: unknown }).id : undefined)
  const payload = (e: { data: MpEvent['data'] } | undefined) => (e?.data.payload ?? {}) as Record<string, unknown>
  const latestIssue = past.items.find((e) => e.data.type.startsWith('issue.') && e.id !== event.id)
  seen.assignedToMe = idOf(payload(latestIssue).assignee) === myId
  seen.iCommented = past.items.some((e) => e.data.type === 'comment.created' && idOf(payload(e).author) === myId)
  return seen
}

/** The router's `wantsFallback`: the event source's rule (FALLBACK_RULES), with the router's employee as context. */
export function createWantsFallback(d: { sessions: Sessions; directory: Directory; records: Records }) {
  return async (event: MpEvent, routerSessionId: string): Promise<boolean> => {
    const rule = FALLBACK_RULES[event.data.source]
    if (!rule) return true
    const employeeId = (await d.sessions.get(routerSessionId))?.data.employeeId
    const employee = employeeId ? await d.directory.employees.get(employeeId) : null
    const contact = employee ? await d.directory.contacts.get(employee.data.contactId) : null
    const handle = (system: string) => contact?.data.handles?.find((h) => h.system === system)?.id
    const names = [handle('mp'), employee?.key, contact?.data.name].filter((n): n is string => !!n)
    return rule(event, { handle, names, records: d.records })
  }
}
