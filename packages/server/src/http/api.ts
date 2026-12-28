import type * as Api from '@mp/api'
import { FILE_WRITE_MAX_BYTES } from '@mp/api'
import type { Message as DomainMessage } from '@mp/chat'
import type { Checklist as DomainChecklist } from '@mp/checklists'
import { ConflictError, DeniedError, NotFoundError, ValidationError, errorMessage, isMpError, type Json } from '@mp/core'
import { invalidNetwork, projectRoleProblem } from '@mp/directory'
import { invalidBranchPattern } from '@mp/git'
import { downloadMime, isVideoMime, sniffFile } from '@mp/files'
import type { MpEvent } from '@mp/events'
import type { SlackIntegration } from '@mp/integration-slack'
import type { SecretScope as DomainScope } from '@mp/secrets'
import { ANY_EMPLOYEE, UNKNOWN_SENDER, type CapturedSecret } from '../captured-secrets.ts'
import { TERMINAL_RUN_STATES, type RunState, type Session } from '@mp/sessions'
import { matches as matchesAll, normalizeWhere, type Condition, type Revision, type StoredRecord } from '@mp/store'
import type { UsageData } from '@mp/usage'
import { Hono, type Context } from 'hono'
import { AUTH_KINDS } from '../auth/access.ts'
import { OAUTH_KINDS } from '../oauth/index.ts'
import { APP_RECORD_KINDS } from '@mp/apps'
import { ARTIFACT_RECORD_KINDS } from '@mp/artifacts'
import { PersonInbox } from '../inbox.ts'
import { principalOf, viewerOf } from '../auth/guard.ts'
import { type ChatVisibility, PRIVATE_TITLE, type Viewer, redactSession } from '../auth/visibility.ts'
import type { Services } from '../services.ts'
import { rotateSshKey } from '../ssh.ts'
import { lineage } from './lineage.ts'
import { EventEnricher, filterConditions, noiseConditions, outcomeConditions, readFilters } from './event-explore.ts'
import { querySessionList, sessionOrigins } from './session-list.ts'
import { bytesOf, contentDisposition, employeeFiles, fileBytes } from './files-access.ts'
import { canReadWorkRecord, privateWorkFilter, visibleEventsPage, visibleLineage, visibleTree } from './private-views.ts'
import { BadRequestError, boolParam, intParam, jsonBody, requireString } from './util.ts'
import {
  Views,
  actorOf,
  checklistCounts,
  emptyTotals,
  mapChecklist,
  mapEvent,
  mapSubscription,
  shownPlace,
  toJson,
  usageFilter,
} from './views.ts'
import type { NowTracker } from '../live.ts'
import { DATABASE_RECORD_KINDS } from '@mp/databases'
import { projectByRepository } from '../projects/index.ts'
import { canSeeMemoryRecord } from '../knowledge/memory-access.ts'
import { assertLocalReposUnchanged, assertMayGrantRole } from '../local-projects/access.ts'

/** Kinds the generic records API never exposes: secrets and credentials, and MCP servers (their own admin API). */
// A person's inbox state and notification preferences are theirs alone (src/inbox.ts, src/notification-prefs.ts).
const HIDDEN_KINDS = new Set<string>([
  'secret',
  ...AUTH_KINDS,
  // Registered apps, their grants, codes and tokens (src/oauth): credentials, with their own API.
  ...OAUTH_KINDS,
  'mcp_server',
  'mcp_oauth_state',
  'inbox_state',
  'notification_prefs',
])
// Chat images' metadata and saved descriptions have their own API, with the image's visibility (a DM's images are private).
for (const k of ['chat_attachment', 'image_description']) HIDDEN_KINDS.add(k)
// Integration users without a contact (names, emails): admins, through /api/identity (src/integrations/identity-routes.ts).
HIDDEN_KINDS.add('identity_link')
// Keys pasted into messages have their own API (src/captured-secrets.ts): admins and the sender only.
HIDDEN_KINDS.add('captured_secret')
// Thumbnails are served with their artifact's or app's access (src/thumbnails): a private artifact's picture is private.
HIDDEN_KINDS.add('thumbnail')
// Scheduled tasks have their own API (src/schedules), which hides a private (DM) session's tasks from non-members.
HIDDEN_KINDS.add('scheduled_task')
// Webhooks have their own admin API (src/webhooks), which checks their auth and rules.
HIDDEN_KINDS.add('webhook')
// Feedback has its own API (src/feedback/routes.ts): who rated what is for the session's readers and admins.
HIDDEN_KINDS.add('feedback')
HIDDEN_KINDS.add('chat_post')
// Shares of a port have their own API (src/previews/share-routes.ts): a public share's key is derived from its salt.
HIDDEN_KINDS.add('preview_share')
// Artifacts have their own API (src/artifacts): who may see one is decided per viewer.
for (const k of ARTIFACT_RECORD_KINDS) HIDDEN_KINDS.add(k)
for (const k of APP_RECORD_KINDS) HIDDEN_KINDS.add(k)
// Databases and saved queries (src/http/databases.ts): where a company's data is, for admins.
for (const k of DATABASE_RECORD_KINDS) HIDDEN_KINDS.add(k)
// The dashboard assistant's prepared changes are the person's own (src/assistant).
HIDDEN_KINDS.add('assistant_change')
// A person's push subscriptions hold their browser's push keys (src/push): theirs alone, through /api/me/push-subscriptions.
HIDDEN_KINDS.add('push_subscription')
HIDDEN_KINDS.add('assistant_ask')
// Proposals have their own admin API (src/proposals): a member must not approve one by editing its record.
HIDDEN_KINDS.add('proposal')
/** Kinds whose records can belong to a DM (and are then visible to its members only). */
const CHAT_KINDS = new Set(['channel', 'message', 'event'])

const LIVE_STATES: RunState[] = ['queued', 'running', 'suspended', 'paused']
const ALL_STATES: RunState[] = ['queued', 'running', 'suspended', 'paused', 'completed', 'failed', 'cancelled']

export interface ApiDeps {
  services: Services
  tracker: NowTracker
  version: string
  /** Whether migrations are applied (for /readyz). */
  migrationsReady: () => Promise<boolean>
  /** Who may see which chat (DMs: their members only). */
  visibility: ChatVisibility
}

/** The signed-in contact making the request (see src/auth: there is no other way to say who you are). */
export async function currentContact(_s: Services, c: Context): Promise<string> {
  return principalOf(c).contactId
}

/**
 * @deprecated There is no default web user any more: everyone signs in. Kept as a no-op
 * until bootstrap.ts stops calling it.
 */
export async function defaultWebContact(_s: Services): Promise<string> {
  return ''
}

/** The scopes the secrets API names: a person's own (`requester`) are captured secrets, an app's (`app`) its config vars, each with their own API. */
type ListedScope = Exclude<DomainScope, { type: 'requester' } | { type: 'app' }>
const listed = <T extends { scope: DomainScope }>(m: T): m is T & { scope: ListedScope } =>
  m.scope.type !== 'requester' && m.scope.type !== 'app'

const toApiScope = (s: ListedScope): Api.SecretScope =>
  s.type === 'global' ? { type: 'global' } : s.type === 'tool' ? { type: 'tool', id: s.name } : { type: s.type, id: s.id }

function toDomainScope(type: unknown, id: unknown): ListedScope {
  if (type === 'global' || type === undefined || type === '') return { type: 'global' }
  if (typeof id !== 'string' || !id) throw new BadRequestError('scope id is required for employee, project and tool scopes')
  if (type === 'employee' || type === 'project') return { type, id }
  if (type === 'tool') return { type: 'tool', name: id }
  throw new BadRequestError('scope type must be global, employee, project or tool')
}

function parseWhere(raw: string | undefined): Record<string, Json> | Condition[] | undefined {
  if (!raw) return undefined
  try {
    const v = JSON.parse(raw)
    if (v && typeof v === 'object') return v
  } catch {}
  throw new BadRequestError('where must be URL-encoded JSON: an object or a list of { field, op, value }')
}

const isoHour = (at: string) => `${at.slice(0, 13)}:00:00.000Z`
const isoDay = (at: string) => `${at.slice(0, 10)}T00:00:00.000Z`

/** The HTTP API of `@mp/api`, as a hono app mounted at the root. */
/**
 * Whether every change to a record after `since` was made by the harness itself and touched none of `fields`:
 * then a save based on `since` that sets only `fields` can't undo anything a person did.
 */
export function onlySystemChanges(revisions: Revision[], since: number, fields: string[]): boolean {
  const sorted = [...revisions].sort((a, b) => a.version - b.version)
  let previous = sorted.find((r) => r.version === since)?.data
  if (!previous) return false
  const later = sorted.filter((r) => r.version > since)
  for (const r of later) {
    if (r.actor.type !== 'system' || !r.data) return false
    const before = previous
    if (fields.some((f) => JSON.stringify(before[f]) !== JSON.stringify(r.data![f]))) return false
    previous = r.data
  }
  return later.length > 0
}

export function apiRoutes(deps: ApiDeps): Hono {
  const s = deps.services
  const app = new Hono()
  const views = () => new Views(s)
  const actor = async (c: Context) => actorOf(await currentContact(s, c))
  const vis = deps.visibility
  const inbox = new PersonInbox(s, vis)
  const me_ = (c: Context) => principalOf(c).contactId
  const origins = sessionOrigins(s)
  /** The caller, for the private-session rule (src/auth/visibility.ts). */
  const viewer = (c: Context) => viewerOf(principalOf(c))
  /** The employee's Slack integration (the deployment's without one), when Slack is on and has a bot token. */
  const slackFor = async (employeeId: string | undefined): Promise<SlackIntegration | null> => {
    if (!s.integrations?.specs.slack) return null
    const inst = await s.integrations.instanceFor('slack', employeeId).catch(() => null)
    return inst?.hasToken ? (inst.integration as SlackIntegration) : null
  }

  /** Extra conditions hiding DM channels (and their messages and chat events) from people who aren't members. */
  const dmFilter = async (c: Context, kind: string): Promise<Condition[]> => {
    const work = await privateWorkFilter(vis, viewer(c), kind)
    if (!CHAT_KINDS.has(kind)) return work
    const hidden = [...(await vis.hiddenChannels(me_(c)))]
    if (!hidden.length) return work
    const field = kind === 'channel' ? 'id' : kind === 'message' ? 'channelId' : 'payload.channelId'
    return [...work, { field, op: 'nin', value: hidden }]
  }
  /** 404 for a record in a DM the caller isn't in. */
  const requireVisible = async <R extends StoredRecord | null>(c: Context, r: R): Promise<R> => {
    if (r && CHAT_KINDS.has(r.kind) && !(await vis.canSeeRecord(me_(c), r))) throw new NotFoundError(r.kind, r.id)
    if (r && !(await canReadWorkRecord(s, vis, viewer(c), r))) throw new NotFoundError(r.kind, r.id)
    return r
  }
  /** Only admins change who may do what, or anything of a session but its document and title. */
  const guardAccessField = (c: Context, kind: string, data: Record<string, unknown>) => {
    if (principalOf(c).access === 'admin') return
    if (kind === 'contact' && ['access', 'deactivatedAt', 'deactivatedBy'].some((k) => k in data))
      throw new DeniedError("only admins can change someone's access")
    if (kind === 'session' && Object.keys(data).some((k) => k !== 'document' && k !== 'title'))
      throw new DeniedError("members can edit a session's document and title only")
  }

  /**
   * A contact's identity through the generic records API: how they sign in (email), who they are in integrations
   * (handles) and what kind of contact they are. A member who changed another's would sign in or be heard as them, and
   * this path skips the directory's checks, so only admins change them here (people change their own on /api/people).
   * Members edit people's other fields, never AI employees' or agents' contacts. The form sends every field: unchanged
   * ones pass.
   */
  const guardContactIdentity = (c: Context, current: StoredRecord | null, data: Record<string, unknown>) => {
    if (principalOf(c).access === 'admin' || current?.kind !== 'contact') return
    const d = current.data as { kind?: string; email?: string; handles?: { system: string; id: string }[] }
    if ((d.kind ?? 'person') !== 'person') throw new DeniedError('only admins edit AI employees and agents')
    const handleKey = (v: unknown) =>
      (Array.isArray(v) ? v : [])
        .map((h) => `${(h as { system?: unknown })?.system}\0${(h as { id?: unknown })?.id}`)
        .sort()
        .join('\n')
    const changed =
      ('email' in data && String(data.email ?? '').toLowerCase() !== String(d.email ?? '').toLowerCase()) ||
      ('handles' in data && handleKey(data.handles) !== handleKey(d.handles)) ||
      ('kind' in data && (data.kind ?? 'person') !== (d.kind ?? 'person'))
    if (changed) throw new DeniedError("only admins change a contact's email, handles or kind (how they sign in)")
  }

  /** An employee's network setting is checked here too: the generic records API bypasses the directory. */
  const checkNetwork = (kind: string, data: Record<string, unknown>) => {
    // A project's branch pattern must keep whose a branch is provable (the push policy depends on it).
    if (kind === 'project' && 'branchPattern' in data && data.branchPattern !== null && data.branchPattern !== '') {
      const bad = invalidBranchPattern(data.branchPattern)
      if (bad) throw new ValidationError(bad)
    }
    if (kind !== 'employee' || !('network' in data) || data.network === null) return
    const bad = invalidNetwork(data.network)
    if (bad) throw new ValidationError(bad)
  }

  const visibleKind = (kind: string) => {
    if (HIDDEN_KINDS.has(kind) || !s.records.kinds.has(kind)) throw new NotFoundError('record kind', kind)
    return kind
  }

  // ── Records ──────────────────────────────────────────────────────────────

  app.get('/api/kinds', (c) => c.json(s.records.kinds.list().filter((k) => !HIDDEN_KINDS.has(k.kind)) as Api.ApiKindSchema[]))

  app.get('/api/records/:kind', async (c) => {
    const kind = visibleKind(c.req.param('kind'))
    const q = c.req.query()
    const parsed = parseWhere(q.where)
    const hide = await dmFilter(c, kind)
    const where = hide.length ? [...normalizeWhere(parsed), ...hide] : parsed
    const page = await s.records.query(kind, {
      ...(where ? { where } : {}),
      ...(q.text ? { text: q.text } : {}),
      orderBy: { field: q.orderBy || 'updatedAt', dir: q.dir === 'asc' ? 'asc' : 'desc' },
      limit: intParam(q.limit, 'limit', 50, 500, 1),
      offset: intParam(q.offset, 'offset', 0),
    })
    return c.json(page satisfies Api.Page<Api.ApiRecord>)
  })

  app.get('/api/records/:kind/:id', async (c) =>
    c.json(await requireVisible(c, await s.records.require(visibleKind(c.req.param('kind')), c.req.param('id')))),
  )

  app.post('/api/records/:kind', async (c) => {
    const kind = visibleKind(c.req.param('kind'))
    const body = await jsonBody<{ data?: unknown; key?: unknown }>(c)
    if (!body.data || typeof body.data !== 'object' || Array.isArray(body.data))
      throw new BadRequestError('data must be an object')
    if (body.key !== undefined && typeof body.key !== 'string') throw new BadRequestError('key must be a string')
    guardAccessField(c, kind, body.data as Record<string, unknown>)
    checkNetwork(kind, body.data as Record<string, unknown>)
    if (kind === 'project' && 'repositories' in body.data)
      await assertLocalReposUnchanged(s, principalOf(c), null, (body.data as Record<string, unknown>).repositories)
    const r = await s.records.create(kind, body.data as Record<string, unknown>, {
      actor: await actor(c),
      ...(typeof body.key === 'string' ? { key: body.key } : {}),
    })
    return c.json(r, 201)
  })

  app.patch('/api/records/:kind/:id', async (c) => {
    const kind = visibleKind(c.req.param('kind'))
    const id = c.req.param('id')
    const body = await jsonBody<{ data?: unknown; version?: unknown }>(c)
    if (!body.data || typeof body.data !== 'object' || Array.isArray(body.data))
      throw new BadRequestError('data must be an object')
    if (body.version !== undefined && typeof body.version !== 'number') throw new BadRequestError('version must be a number')
    guardAccessField(c, kind, body.data as Record<string, unknown>)
    checkNetwork(kind, body.data as Record<string, unknown>)
    // Who merges into a local project follows from it (src/local-projects/access.ts): admins only re-point it.
    if (kind === 'project' && 'repositories' in body.data)
      await assertLocalReposUnchanged(s, principalOf(c), id, (body.data as Record<string, unknown>).repositories)
    guardContactIdentity(c, await requireVisible(c, await s.records.get(kind, id)), body.data as Record<string, unknown>)
    const patch: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(body.data as Record<string, unknown>)) patch[k] = v === null ? undefined : v
    const by = await actor(c)
    // An employee's rename also renames its contact and moves its @handle (the directory does both).
    const save = (expectedVersion?: number) => {
      const opts = { actor: by, ...(expectedVersion !== undefined ? { expectedVersion } : {}) }
      return kind === 'employee' && 'name' in patch
        ? s.directory.employees.update(id, patch as Parameters<typeof s.directory.employees.update>[1], opts)
        : s.records.update(kind, id, patch, opts)
    }
    try {
      return c.json(await save(typeof body.version === 'number' ? body.version : undefined))
    } catch (e) {
      if (!isMpError(e, 'conflict') || typeof body.version !== 'number') throw e
      const current = await s.records.get(kind, id)
      // Changes the harness made since (an employee's router context, rebuilt after each save of its prompt) to
      // fields this save leaves alone don't make it stale. Live, every second save of an employee's settings
      // was refused. Anyone else's change still is.
      if (current && onlySystemChanges(await s.records.revisions(kind, id), body.version, Object.keys(patch))) {
        try {
          return c.json(await save(current.version))
        } catch (again) {
          if (!isMpError(again, 'conflict')) throw again
        }
      }
      throw new ConflictError(e.message, { current: await s.records.get(kind, id) })
    }
  })

  app.delete('/api/records/:kind/:id', async (c) => {
    const kind = visibleKind(c.req.param('kind'))
    const id = c.req.param('id')
    const current = await requireVisible(c, await s.records.require(kind, id))
    const version = c.req.query('version')
    if (version !== undefined && version !== '' && Number(version) !== current.version)
      throw new ConflictError(`${kind} ${id} is at version ${current.version}`, { current })
    await s.records.delete(kind, id, { actor: await actor(c), cascade: boolParam(c.req.query('cascade')) })
    return c.body(null, 204)
  })

  app.get('/api/records/:kind/:id/links', async (c) => {
    const kind = visibleKind(c.req.param('kind'))
    const id = c.req.param('id')
    await requireVisible(c, await s.records.require(kind, id))
    const dir = c.req.query('direction')
    if (dir && !['out', 'in', 'both'].includes(dir)) throw new BadRequestError('direction must be out, in or both')
    const role = c.req.query('role')
    const linked = await s.records.linked(
      { kind, id },
      { direction: (dir as 'out' | 'in' | 'both') || 'both', ...(role ? { role } : {}) },
    )
    const shown = []
    for (const l of linked)
      if (
        !HIDDEN_KINDS.has(l.record.kind) &&
        (await vis.canSeeRecord(me_(c), l.record as StoredRecord)) &&
        (await canReadWorkRecord(s, vis, viewer(c), l.record as StoredRecord)) &&
        (await canSeeMemoryRecord(s, principalOf(c), l.record))
      )
        shown.push(l)
    return c.json(shown satisfies Api.ApiLinkedRecord[])
  })

  app.post('/api/records/:kind/:id/links', async (c) => {
    const kind = visibleKind(c.req.param('kind'))
    const id = c.req.param('id')
    const body = await jsonBody<{ to?: { kind?: unknown; id?: unknown }; role?: unknown; data?: unknown }>(c)
    const toKind = requireString(body.to?.kind, 'to.kind')
    const toId = requireString(body.to?.id, 'to.id')
    const role = requireString(body.role, 'role')
    visibleKind(toKind)
    // A role that merges into a local project is given only by someone who can merge there (src/local-projects/access.ts).
    if (kind === 'contact' && toKind === 'project') {
      await assertMayGrantRole(s, principalOf(c), toId, role.trim().toLowerCase())
      // A project's lead is a person, never an AI (packages/directory: PERSON_ONLY_ROLES).
      const problem = projectRoleProblem(await s.directory.contacts.require(id), role.trim().toLowerCase())
      if (problem) throw new ValidationError(problem)
    }
    const link = await s.records.link(
      { kind, id },
      { kind: toKind, id: toId },
      role,
      body.data && typeof body.data === 'object' ? (body.data as Record<string, unknown>) : {},
      { actor: await actor(c) },
    )
    return c.json(link satisfies Api.ApiLink, 201)
  })

  app.delete('/api/links/:id', async (c) => {
    const link = await s.store.links.get(c.req.param('id'))
    if (!link) throw new NotFoundError('link', c.req.param('id'))
    await s.store.links.unlink(link.id, { actor: await actor(c) })
    return c.body(null, 204)
  })

  app.get('/api/records/:kind/:id/revisions', async (c) => {
    const kind = visibleKind(c.req.param('kind'))
    await requireVisible(c, await s.records.get(kind, c.req.param('id')))
    const revs = await s.records.revisions(kind, c.req.param('id'))
    if (!revs.length) throw new NotFoundError(kind, c.req.param('id'))
    return c.json(revs satisfies Api.ApiRevision[])
  })

  app.get('/api/records/:kind/:id/backlinks', async (c) => {
    const kind = visibleKind(c.req.param('kind'))
    const id = c.req.param('id')
    await requireVisible(c, await s.records.require(kind, id))
    const shown = []
    for (const r of await s.records.backlinks({ kind, id }))
      if (
        !HIDDEN_KINDS.has(r.kind) &&
        (await canReadWorkRecord(s, vis, viewer(c), r as StoredRecord)) &&
        (await canSeeMemoryRecord(s, principalOf(c), r))
      )
        shown.push(r)
    return c.json(shown satisfies Api.ApiRecord[])
  })

  // ── Sessions and runs ────────────────────────────────────────────────────

  app.get('/api/sessions', async (c) => {
    const page = await querySessionList(s, origins, c.req.query())
    const v = views()
    // Private sessions: redacted for admins who aren't in the DM, left out for everyone else.
    const who = viewer(c)
    const shown: typeof page.items = []
    for (const x of page.items) {
      const access = await vis.sessionAccess(who, x)
      if (access !== 'none') shown.push(access === 'redacted' ? redactSession(x) : x)
    }
    const hiddenChannels = await vis.hiddenChannels(me_(c))
    const items = await Promise.all(shown.map((x) => v.sessionListItem(x, page.origins.get(x.id), hiddenChannels)))
    return c.json({ items, total: page.total - (page.items.length - shown.length) } satisfies Api.Page<Api.SessionListItem>)
  })

  app.get('/api/sessions/:id', async (c) => {
    const session = await vis.requireSession(viewer(c), c.req.param('id'), { redacted: true })
    const v = views()
    if (session.data.meta?.redacted === true) {
      // An admin outside the DM: that the session exists, whose it is and what it cost, nothing it holds.
      return c.json({
        session: session as Api.Session,
        employee: await v.employeeSummary(session.data.employeeId),
        checklist: null,
        activeRun: null,
        links: [],
        tokens: await v.tokens({ sessionId: session.id }),
        threads: [],
      } satisfies Api.SessionDetail)
    }
    const [employee, checklist, runs, links, tokens, subs] = await Promise.all([
      v.employeeSummary(session.data.employeeId),
      s.records.getByKey<DomainChecklist['data']>('checklist', session.id),
      v.runsOf(session.id),
      s.records.linked({ kind: 'session', id: session.id }),
      v.tokens({ sessionId: session.id }),
      s.events.subscriptions.forSession(session.id),
    ])
    const live = runs.filter((r) => !TERMINAL_RUN_STATES.includes(r.data.state))
    const activeRun = live.find((r) => r.data.mode === 'continuing') ?? live.at(-1) ?? null
    const threads: Api.SessionDetail['threads'] = []
    for (const sub of subs) {
      if (sub.data.subject.system !== 'mp' || !sub.data.subject.id.startsWith('msg_')) continue
      const msg = await s.chat.getMessage(sub.data.subject.id)
      if (!msg) continue
      threads.push({ channelId: msg.data.channelId, threadId: msg.id, title: msg.data.text.slice(0, 80) })
    }
    // Threads the session posted in without subscribing (e.g. a router's ephemeral runs replying).
    const posted = await s.records.query<DomainMessage['data']>('message', {
      where: { 'author.kind': 'session', 'author.id': session.id },
      orderBy: { field: 'createdAt', dir: 'desc' },
      limit: 50,
    })
    for (const m of posted.items) {
      const rootId = m.data.threadId ?? m.id
      if (threads.some((t) => t.threadId === rootId)) continue
      const root = rootId === m.id ? m : await s.chat.getMessage(rootId)
      if (root) threads.push({ channelId: root.data.channelId, threadId: root.id, title: root.data.text.slice(0, 80) })
    }
    const hidden = await vis.hiddenChannels(me_(c))
    const shownLinks = []
    for (const l of links)
      if (
        !HIDDEN_KINDS.has(l.record.kind) &&
        !(l.record.kind === 'channel' && hidden.has(l.record.id)) &&
        (await canReadWorkRecord(s, vis, viewer(c), l.record as StoredRecord))
      )
        shownLinks.push(l)
    const shownRun = activeRun && (await vis.canReadRun(viewer(c), activeRun)) ? activeRun : null
    const [outcome, where, requester] = await Promise.all([
      v.outcome(session),
      v.place(session, runs),
      v.requester(session, runs),
    ])
    const place = where && shownPlace(where, hidden)
    // A guest (docs/spec.md "Guests") reads their own DM's work, not the records and channels it touched.
    const guest = principalOf(c).access === 'guest'
    return c.json({
      session: session as Api.Session,
      employee,
      checklist: checklist ? mapChecklist(checklist as DomainChecklist) : null,
      activeRun: shownRun as Api.Run | null,
      links: guest ? [] : shownLinks,
      tokens,
      threads: guest ? [] : threads.filter((t) => !hidden.has(t.channelId)),
      ...(outcome ? { outcome } : {}),
      ...(place ? { place } : {}),
      ...(requester && !guest ? { requester } : {}),
      model: await s.sessionModel(session),
    } satisfies Api.SessionDetail)
  })

  app.get('/api/sessions/:id/history', async (c) =>
    c.json((await vis.redactEntries(viewer(c), await s.sessions.history(c.req.param('id')))) as Api.ApiEntry[]),
  )

  app.get('/api/sessions/:id/tree', async (c) => {
    const tree = await s.sessions.tree(c.req.param('id'))
    const v = views()
    const build = async (n: typeof tree, siblings: (typeof tree)[] = []): Promise<Api.SessionTreeNode> => {
      const d = n.session.data
      const loopMeta = d.meta?.loop as { index?: number; of?: number } | undefined
      const loop = loopMeta
        ? {
            ...loopMeta,
            of:
              loopMeta.of ??
              siblings.filter((x) => x.session.data.meta?.loop && x.session.data.parent?.entryId === d.parent?.entryId).length,
          }
        : undefined
      const [employee, runState, tokens, children] = await Promise.all([
        v.employeeSummary(d.employeeId),
        v.latestRunState(n.session.id),
        v.tokens({ sessionId: n.session.id }),
        Promise.all(n.children.map((ch) => build(ch, n.children))),
      ])
      return {
        id: n.session.id,
        title: d.title,
        slug: d.slug,
        status: d.status,
        employee,
        origin: !d.parent ? 'root' : loop ? 'loop' : 'fork',
        ...(loop && typeof loop.index === 'number' && typeof loop.of === 'number'
          ? { loop: { index: loop.index, of: loop.of } }
          : {}),
        runState,
        tokens: tokens.total,
        createdAt: n.session.createdAt,
        children,
      }
    }
    return c.json(await visibleTree(s, vis, viewer(c), await build(tree)))
  })

  app.get('/api/sessions/:id/entry-tree', async (c) => {
    const session = await s.sessions.require(c.req.param('id'))
    const runs = await s.sessions.runs({ sessionId: session.id })
    const byId = new Map<string, Api.ApiEntry>()
    const add = (es: Api.ApiEntry[]) => {
      for (const e of es) byId.set(e.id, e)
    }
    add((await s.sessions.history(session.id)) as Api.ApiEntry[])
    for (const r of runs) add((await s.sessions.runHistory(r.id)) as Api.ApiEntry[])
    // Rewound branches and offloaded entries hang off summaries and pointers.
    for (const e of [...byId.values()]) {
      const content = e.content as Record<string, unknown> | null
      if (e.kind === 'summary' && typeof content?.replacesTip === 'string')
        add((await s.store.entries.path(content.replacesTip)) as Api.ApiEntry[])
      if (e.kind === 'pointer' && typeof content?.original === 'string') {
        const orig = await s.store.entries.get(content.original)
        if (orig) add([orig as Api.ApiEntry])
      }
      // Tool calls a code.run cell made (code mode) hang beside the history, as a chain its result points at.
      if (e.kind === 'tool_result' && typeof e.meta.nestedTip === 'string')
        add(((await s.store.entries.path(e.meta.nestedTip)) as Api.ApiEntry[]).filter((x) => x.meta.aside === true))
    }
    const entries = (await vis.redactEntries(viewer(c), [...byId.values()] as never[])) as Api.ApiEntry[]
    entries.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1))
    const shownRuns = []
    for (const r of runs) if (await vis.canReadRun(viewer(c), r)) shownRuns.push(r)
    return c.json({
      sessionId: session.id,
      head: session.data.head,
      entries,
      runs: shownRuns.map((r) => ({ id: r.id, mode: r.data.mode, state: r.data.state, base: r.data.base, tip: r.data.tip })),
    } satisfies Api.EntryTree)
  })

  app.get('/api/sessions/:id/runs', async (c) => {
    const session = await s.sessions.require(c.req.param('id'))
    const shown = []
    for (const r of await s.sessions.runs({ sessionId: session.id })) if (await vis.canReadRun(viewer(c), r)) shown.push(r)
    return c.json(shown.reverse() as Api.Run[])
  })

  app.get('/api/subscriptions', async (c) => {
    const q = c.req.query()
    const sessionId = q.sessionId
    // Filters and paging (the Triggers page); without them, the latest 500 as before.
    const where: Condition[] = []
    if (q.sessionIds) {
      const ids = q.sessionIds.split(',').filter(Boolean)
      if (ids.length > 100) throw new BadRequestError('sessionIds takes at most 100 ids')
      where.push({ field: 'sessionId', op: 'in', value: ids })
    }
    if (q.system) where.push({ field: 'subject.system', op: 'eq', value: q.system })
    if (q.active === 'true' || q.active === 'false') where.push({ field: 'active', op: 'eq', value: q.active === 'true' })
    else if (q.active) throw new BadRequestError('active must be true or false')
    if (q.q?.trim()) where.push({ field: 'subjectKey', op: 'like', value: q.q.trim() })
    const subs = sessionId
      ? (await s.events.subscriptions.forSession(sessionId)).filter((x) => matchesAll(x, where))
      : (
          await s.records.query<any>('subscription', {
            where,
            orderBy: { field: 'createdAt', dir: 'desc' },
            limit: intParam(q.limit, 'limit', 500, 500, 1),
            offset: intParam(q.offset, 'offset', 0),
          })
        ).items
    if (sessionId) await vis.requireSession(viewer(c), sessionId)
    const hiddenWork = await vis.hiddenWork(viewer(c))
    const out = subs.filter((x) => !hiddenWork.sessions.has(x.data.sessionId)).map(mapSubscription)
    // Their sessions in one query: each one's title (so a list needs no sessions list beside it) and employee.
    const sessionIds = [...new Set(out.map((x) => x.data.sessionId))]
    const sessionsById = new Map(
      sessionIds.length
        ? (
            await s.records.query<Session['data']>('session', {
              where: [{ field: 'id', op: 'in', value: sessionIds }],
              limit: sessionIds.length,
            })
          ).items.map((x) => [x.id, x as Session])
        : [],
    )
    for (const sub of out) {
      const title = sessionsById.get(sub.data.sessionId)?.data.title
      if (title) sub.data.sessionTitle = title
    }
    // Chat threads have no title of their own: use the start of the thread's first message.
    // What the UI needs to link a subject: a thread's channel, a GitLab or GitHub instance, a local repository's project.
    const threads = new Map<string, { title: string; channelId: string } | null>()
    const hostBases = new Map<string, string>()
    const localProjects = new Map<string, string | null>()
    const hostBaseOf = async (host: 'gitlab' | 'github', sessionId: string) => {
      const key = `${host}:${sessionId}`
      const known = hostBases.get(key)
      if (known) return known
      const secret = host === 'gitlab' ? 'GITLAB_BASE_URL' : 'GITHUB_BASE_URL'
      const session = sessionsById.get(sessionId) ?? (await s.sessions.get(sessionId))
      const values = session ? await s.secrets.resolve([secret], { employeeId: session.data.employeeId }) : {}
      const fallback =
        host === 'gitlab' ? s.config.GITLAB_BASE_URL || 'https://gitlab.com' : s.config.GITHUB_BASE_URL || 'https://github.com'
      const base = (values[secret]?.trim() || fallback).replace(/\/+$/, '')
      hostBases.set(key, base)
      return base
    }
    const employeeOf = new Map<string, string | undefined>()
    const slackChannelName = async (sessionId: string, channel: string) => {
      if (!employeeOf.has(sessionId))
        employeeOf.set(sessionId, (sessionsById.get(sessionId) ?? (await s.sessions.get(sessionId)))?.data.employeeId)
      return (await slackFor(employeeOf.get(sessionId)))?.channelName(channel).catch(() => undefined)
    }
    for (const sub of out) {
      const subject = sub.data.subject
      const ref = subject.ref
      if (subject.system === 'mp' && ref.startsWith('msg_')) {
        if (!threads.has(ref)) {
          const msg = await s.chat.getMessage(ref)
          const seen = msg && (await vis.canSeeChannel(me_(c), msg.data.channelId))
          threads.set(
            ref,
            seen ? { title: msg.data.text.replace(/\s+/g, ' ').slice(0, 80), channelId: msg.data.channelId } : null,
          )
        }
        const thread = threads.get(ref)
        if (thread) sub.data.subject = { ...subject, title: subject.title ?? thread.title, channelId: thread.channelId }
      } else if (subject.system === 'gitlab' || subject.system === 'github') {
        sub.data.subject = { ...subject, baseUrl: await hostBaseOf(subject.system, sub.data.sessionId) }
      } else if (subject.system === 'slack') {
        const channel = ref.split('/')[0] ?? ''
        const name = await slackChannelName(sub.data.sessionId, channel)
        if (name) sub.data.subject = { ...subject, channelName: name }
      } else if (subject.system === 'local-git') {
        const slug = ref.split('/')[0] ?? ''
        if (!localProjects.has(slug)) localProjects.set(slug, (await projectByRepository(s, [`local:${slug}`]))?.id ?? null)
        const projectId = localProjects.get(slug)
        if (projectId) sub.data.subject = { ...subject, projectId }
      }
    }
    return c.json(out satisfies Api.Subscription[])
  })

  /**
   * `GET /api/subjects/permalink?subject=slack:<channel>/<ts>&sessionId=|eventId=`: the Slack thread's
   * permalink (`chat.getPermalink` with the employee's bot token, cached by the integration), for a
   * subject of a session you can see (one it's subscribed to) or of an event you can see. Without a
   * token, or when Slack can't say, it's `app_redirect`, which opens the channel.
   */
  app.get('/api/subjects/permalink', async (c) => {
    const key = c.req.query('subject') ?? ''
    const m = /^slack:([A-Z0-9]{2,30})\/(\d{6,12}\.\d{1,8})$/.exec(key)
    if (!m) throw new BadRequestError('subject must be a Slack thread, slack:<channel>/<ts>')
    const [, channel, ts] = m as unknown as [string, string, string]
    const sessionId = c.req.query('sessionId')
    const eventId = c.req.query('eventId')
    if (!sessionId === !eventId) throw new BadRequestError('give the sessionId or the eventId the subject belongs to')
    let employeeId: string | undefined
    let channelType: unknown
    if (sessionId) {
      const session = await vis.requireSession(viewer(c), sessionId)
      const subs = await s.events.subscriptions.forSession(session.id)
      if (!subs.some((x) => x.data.subjectKey === key)) throw new NotFoundError('subscription', key)
      employeeId = session.data.employeeId
      const latest = await s.records.query<MpEvent['data']>('event', {
        where: [{ field: 'subjectKey', op: 'eq', value: key }],
        orderBy: { field: 'receivedAt', dir: 'desc' },
        limit: 1,
      })
      channelType = (latest.items[0]?.data.payload as { channel_type?: unknown } | undefined)?.channel_type
    } else {
      const e = await requireVisible(c, await s.rawEvents.require(eventId!))
      const subject = e.data.subject
      if (!subject || `${subject.system}:${subject.id}` !== key) throw new NotFoundError('event subject', key)
      employeeId = e.data.employeeId
      channelType = (e.data.payload as { channel_type?: unknown } | undefined)?.channel_type
    }
    // Slack opens a DM's or group DM's messages only for its members: say so, rather than hand out a link that fails.
    const conversation = channelType === 'im' ? 'dm' : channelType === 'mpim' ? 'group_dm' : undefined
    const slack = await slackFor(employeeId)
    const url = await slack?.permalink(channel, ts).catch((err) => {
      s.logger.debug('slack permalink failed', { channel, err: errorMessage(err) })
      return undefined
    })
    return c.json({
      ...(url ? { url, permalink: true } : { url: `https://slack.com/app_redirect?channel=${channel}`, permalink: false }),
      ...(conversation ? { conversation } : {}),
    } satisfies Api.SubjectPermalink)
  })

  app.post('/api/sessions/:id/fork', async (c) => {
    const body = await jsonBody<{ atEntry?: unknown; title?: unknown }>(c)
    if (body.atEntry !== undefined && body.atEntry !== null && typeof body.atEntry !== 'string')
      throw new BadRequestError('atEntry must be an entry id')
    if (body.title !== undefined && typeof body.title !== 'string') throw new BadRequestError('title must be a string')
    const fork = await s.sessions.fork(c.req.param('id'), {
      ...(body.atEntry !== undefined ? { atEntry: body.atEntry as string | null } : {}),
      ...(typeof body.title === 'string' && body.title.trim() ? { title: body.title } : {}),
      actor: await actor(c),
    })
    return c.json(fork as Api.Session, 201)
  })

  app.post('/api/sessions/:id/message', async (c) => {
    const session = await s.sessions.require(c.req.param('id'))
    const body = await jsonBody<{ text?: unknown }>(c)
    const text = requireString(body.text, 'text')
    const contactId = await currentContact(s, c)
    const { event } = await s.rawEvents.ingest({
      source: 'ui',
      type: 'message.posted',
      subject: { system: 'mp', id: session.id },
      actorContactId: contactId,
      payload: { text, sessionId: session.id },
      // Posted on this session's page: the run's final message is the reply there (chat.reply has no thread to answer).
      text: `On your session page (your final message is your reply here):\n${text}`,
      dedupeKey: `ui:${session.id}:${s.clock.now()}:${Math.random().toString(36).slice(2)}`,
    })
    const outcome = await s.router.deliver(event, {
      sessionId: session.id,
      reason: 'session_tag',
      expectedToAct: true,
      trusted: true,
      fork: false,
      priority: 10,
    })
    await s.rawEvents.markRouted(event.id)
    const routed = await s.records.update('event', event.id, {
      routing: toJson({
        at: s.clock.iso(),
        deliveries: [
          {
            sessionId: session.id,
            reason: 'session_tag',
            expectedToAct: true,
            trusted: true,
            fork: false,
            outcome: { ...outcome },
          },
        ],
        triggerIds: [],
        subscriptionIds: [],
      }),
    })
    if (outcome.type === 'skipped') throw new ConflictError(`not delivered: ${outcome.reason}`)
    return c.json({
      event: mapEvent(routed as unknown as MpEvent),
      runId: outcome.runId,
      inbox: outcome.type === 'inbox' || outcome.type === 'woke',
    })
  })

  app.get('/api/entries/:id/children', async (c) => {
    const id = c.req.param('id')
    const entry = await s.store.entries.get(id)
    if (!entry) throw new NotFoundError('entry', id)
    // An entry of a private session is as private as the session.
    const sid = typeof entry.meta.sessionId === 'string' ? entry.meta.sessionId : null
    if (sid && !(await vis.canReadSession(viewer(c), await s.sessions.get(sid)))) throw new NotFoundError('entry', id)
    return c.json((await vis.redactEntries(viewer(c), await s.store.entries.children(id))) as Api.ApiEntry[])
  })

  app.get('/api/runs/:id', async (c) => c.json((await s.sessions.requireRun(c.req.param('id'))) as Api.Run))
  app.get('/api/runs/:id/history', async (c) =>
    c.json((await vis.redactEntries(viewer(c), await s.sessions.runHistory(c.req.param('id')))) as Api.ApiEntry[]),
  )

  app.post('/api/runs/:id/pause', async (c) => {
    const body = await jsonBody<{ reason?: unknown }>(c)
    const run = await s.sessions.requireRun(c.req.param('id'))
    const contactId = await currentContact(s, c)
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason : `paused by ${contactId}`
    if (run.data.state === 'paused') return c.json(run as Api.Run)
    const r = await s.sessions.transition(run.id, ['queued', 'running', 'suspended'], 'paused', { pauseReason: reason })
    return c.json(r as Api.Run)
  })

  app.post('/api/runs/:id/resume', async (c) => {
    const run = await s.sessions.requireRun(c.req.param('id'))
    if (run.data.state === 'queued') return c.json(run as Api.Run)
    const r = await s.sessions.transition(run.id, 'paused', 'queued', { pauseReason: undefined } as never)
    await s.runner.enqueue(r.id, { priority: r.data.priority })
    return c.json(r as Api.Run)
  })

  app.post('/api/runs/:id/cancel', async (c) => {
    const run = await s.sessions.requireRun(c.req.param('id'))
    if (TERMINAL_RUN_STATES.includes(run.data.state)) {
      if (run.data.state === 'cancelled') return c.json(run as Api.Run)
      throw new ConflictError(`run ${run.id} already ${run.data.state}`)
    }
    const r = await s.sessions.transition(run.id, ['queued', 'running', 'suspended', 'paused'], 'cancelled', {
      result: { status: 'cancelled' },
      endedAt: s.clock.iso(),
    })
    for (const w of await s.sessions.waitersOf(run.id)) await s.runner.wake(w.id)
    return c.json(r as Api.Run)
  })

  app.get('/api/lineage/:id', async (c) => c.json(await visibleLineage(s, vis, viewer(c), await lineage(s, c.req.param('id')))))

  // ── Activity ─────────────────────────────────────────────────────────────

  app.get('/api/now', async (c) => {
    const v = views()
    const runs = (await s.sessions.runs({ state: LIVE_STATES })).reverse()
    const items: Api.NowItem[] = []
    for (const run of runs.slice(0, 200)) {
      const session = await v.session(run.data.sessionId)
      if (!session || !(await vis.canReadRun(viewer(c), run))) continue
      const [employee, tokens, checklist] = await Promise.all([
        v.employeeSummary(run.data.employeeId),
        v.tokens({ runId: run.id }),
        s.records.getByKey<DomainChecklist['data']>('checklist', session.id),
      ])
      const activity = deps.tracker.activity(run.id)
      const since = run.updatedAt
      const step: Api.NowItem['step'] =
        run.data.state === 'running'
          ? (activity?.step ?? { kind: 'model', label: 'thinking', since })
          : run.data.state === 'queued'
            ? { kind: 'queued', label: 'queued', since }
            : run.data.state === 'paused'
              ? { kind: 'paused', label: run.data.pauseReason ?? 'paused', since }
              : { kind: 'waiting', label: 'waiting', since }
      const counts = checklistCounts(checklist as DomainChecklist | null)
      const wait = run.data.wait
      const waitingOn: Api.NowItem['waitingOn'] | undefined =
        run.data.state !== 'suspended' || !wait
          ? undefined
          : wait.type === 'runs'
            ? {
                type: 'children',
                label: `${wait.mode} of ${wait.runIds.length} runs`,
                refs: wait.runIds.map((id) => ({ kind: 'run', id })),
              }
            : wait.type === 'timer'
              ? { type: 'timer', label: `until ${wait.until}` }
              : { type: 'delivery', label: 'a reply or event' }
      items.push({
        run: run as Api.Run,
        session: session as Api.Session,
        employee,
        step,
        ...(waitingOn ? { waitingOn } : {}),
        tokens,
        ...(counts ? { checklist: counts } : {}),
        recentTools: activity?.recentTools ?? [],
        ...(activity && run.data.state === 'running' ? { streaming: activity.streaming } : {}),
      })
    }
    const counts = {} as Record<RunState, number>
    for (const st of ALL_STATES) counts[st] = await s.store.records.count('run', { state: st })
    return c.json({ items, paused: (await s.control.state()).paused, counts } satisfies Api.NowSnapshot)
  })

  app.get('/api/inbox', async (c) => {
    const viewer = { contactId: me_(c), admin: principalOf(c).access === 'admin' }
    return c.json((await inbox.items(viewer, views())) satisfies Api.InboxItem[])
  })

  app.post('/api/inbox/read', async (c) => {
    const body = await jsonBody<{ ids?: unknown; clear?: unknown }>(c)
    if (body.ids !== undefined && (!Array.isArray(body.ids) || body.ids.some((x) => typeof x !== 'string')))
      throw new BadRequestError('ids must be a list of inbox item ids')
    if (body.clear !== undefined && typeof body.clear !== 'boolean') throw new BadRequestError('clear must be a boolean')
    await inbox.mark(me_(c), { ...(body.ids ? { ids: body.ids as string[] } : {}), ...(body.clear ? { clear: true } : {}) })
    return c.body(null, 204)
  })

  // ── Events and triggers ──────────────────────────────────────────────────

  app.get('/api/events', async (c) => {
    const q = c.req.query()
    if (q.noise !== undefined && q.noise !== 'hide') throw new BadRequestError('noise must be hide')
    // The chat DM rule; integration DMs are handled by `visibleEventsPage` (a `private` marker).
    const hiddenDms = [...(await vis.hiddenChannels(me_(c)))]
    const where: Condition[] = hiddenDms.length ? [{ field: 'payload.channelId', op: 'nin', value: hiddenDms }] : []
    where.push(
      ...(await filterConditions(s.records.store.records, readFilters(q))),
      ...outcomeConditions(q.routed),
      ...(q.noise === 'hide' ? noiseConditions(q.routed) : []),
    )
    const limit = intParam(q.limit, 'limit', 50, 500, 1)
    const offset = intParam(q.offset, 'offset', 0)
    const page = await visibleEventsPage(s, viewer(c), where, limit, offset, q.q?.trim() || undefined)
    const enrich = new EventEnricher(views(), vis, viewer(c))
    return c.json({ items: await enrich.events(page.items), total: page.total } satisfies Api.Page<Api.ApiEvent>)
  })

  app.get('/api/events/:id', async (c) => {
    const e = await s.rawEvents.require(c.req.param('id'))
    await requireVisible(c, e as unknown as StoredRecord)
    const runs = await s.records.query('run', { where: { 'cause.eventId': e.id }, orderBy: { field: 'createdAt' } })
    const extra = new Set(
      views()
        .deliveries(e)
        .flatMap((d) => (d.data.runId ? [d.data.runId] : [])),
    )
    const all = new Map(runs.items.map((r) => [r.id, r]))
    for (const id of extra) {
      if (!all.has(id)) {
        const r = await s.sessions.getRun(id)
        if (r) all.set(id, r)
      }
    }
    const shownRuns = []
    for (const r of all.values()) if (await vis.canReadRun(viewer(c), r as never)) shownRuns.push(r)
    const enrich = new EventEnricher(views(), vis, viewer(c))
    return c.json({
      event: await enrich.event(e),
      deliveries: views().deliveries(e),
      runs: shownRuns as Api.Run[],
      names: await enrich.names(s, e),
    } satisfies Api.EventDetail)
  })

  app.post('/api/events', async (c) => {
    const body = await jsonBody<Partial<Api.IngestEventBody>>(c)
    const source = requireString(body.source, 'source')
    const type = requireString(body.type, 'type')
    if (!('payload' in body)) throw new BadRequestError('payload is required')
    if (body.dedupeKey !== undefined && typeof body.dedupeKey !== 'string')
      throw new BadRequestError('dedupeKey must be a string')
    let subject: { system: string; id: string } | undefined
    if (body.subject !== undefined) {
      const sub = body.subject as { system?: unknown; ref?: unknown; id?: unknown }
      subject = { system: requireString(sub.system, 'subject.system'), id: requireString(sub.ref ?? sub.id, 'subject.ref') }
    }
    const { event, created } = await s.events.ingest({
      source,
      type,
      ...(body.dedupeKey ? { dedupeKey: body.dedupeKey } : {}),
      ...(subject ? { subject } : {}),
      payload: (body.payload ?? null) as Json,
    })
    return c.json({ event: mapEvent(event), created }, created ? 201 : 200)
  })

  const visibleOnly = async (c: Context, events: MpEvent[]) => {
    const out: MpEvent[] = []
    for (const e of events) if (await vis.canSeeEvent(viewer(c), e)) out.push(e)
    return out
  }

  app.get('/api/triggers', async (c) => {
    const v = views()
    // Each trigger's lookups at once: one after another, they added up to most of a second.
    const out = await Promise.all(
      (await s.events.triggers.list()).map(async (t): Promise<Api.TriggerStats> => {
        const trigger = await v.trigger(t)
        const ctx = trigger.data.contextId ? await v.session(trigger.data.contextId) : null
        const recent = await s.records.query<MpEvent['data']>('event', {
          where: [{ field: 'routing.triggerIds', op: 'contains', value: t.id }],
          orderBy: { field: 'receivedAt', dir: 'desc' },
          limit: 10,
        })
        return {
          trigger,
          context: ctx ? { id: ctx.id, title: ctx.data.title, slug: ctx.data.slug } : null,
          employee: await v.employeeSummary(t.data.employeeId),
          fires: t.data.fired ?? 0,
          lastFiredAt: t.data.lastFiredAt ?? null,
          recentEvents: (await visibleOnly(c, recent.items as MpEvent[])).map((e) => ({
            id: e.id,
            type: e.data.type,
            ...(e.data.subject ? { subject: { system: e.data.subject.system, ref: e.data.subject.id } } : {}),
            ...(typeof e.data.text === 'string' && e.data.text ? { text: e.data.text.slice(0, 200) } : {}),
            receivedAt: e.data.receivedAt,
          })),
        }
      }),
    )
    return c.json(out)
  })

  // ── Chat ─────────────────────────────────────────────────────────────────

  app.get('/api/chat/channels', async (c) => {
    const v = views()
    const out: Api.ChannelSummary[] = []
    const hidden = await vis.hiddenChannels(me_(c))
    for (const ch of await s.chat.listChannels()) {
      if (hidden.has(ch.id)) continue
      const last = await s.records.query<DomainMessage['data']>('message', {
        where: { channelId: ch.id },
        orderBy: { field: 'createdAt', dir: 'desc' },
        limit: 1,
      })
      out.push({ channel: await v.channel(ch), lastMessageAt: last.items[0]?.data.createdAt ?? null, messages: last.total })
    }
    return c.json(out)
  })

  const memberRef = (m: { type?: unknown; id?: unknown }) => {
    const id = requireString(m.id, 'member id')
    if (m.type === 'employee') return { kind: 'employee', id }
    if (m.type === 'session') return { kind: 'session', id }
    if (m.type === 'person') return { kind: 'contact', id }
    throw new BadRequestError('member type must be employee, session or person')
  }

  /**
   * A DM with an employee is a request to it: new top-level messages go to its router,
   * like #requests. Adds that trigger once per employee member (idempotent).
   */
  const routeDmToEmployees = async <C extends { id: string }>(ch: C, by: Awaited<ReturnType<typeof actor>>): Promise<C> => {
    let out = ch
    const members = await s.chat.members(ch.id)
    for (const m of members.filter((x) => x.kind === 'employee' || x.kind === 'contact')) {
      const e = m.kind === 'employee' ? await s.directory.employees.get(m.id) : await s.directory.employees.byContact(m.id)
      if (!e) continue
      const existing = (await s.events.triggers.list({ employeeId: e.id })).find(
        (t) => t.data.match.where?.['payload.channelId'] === ch.id,
      )
      if (existing) continue
      await s.events.triggers.create(
        {
          name: `DM: ${e.data.name}`,
          employeeId: e.id,
          match: { source: 'chat', type: 'message.posted', where: { 'payload.channelId': ch.id } },
          target: { type: 'router' },
        },
        by,
      )
      const routerId = await s.routerSessionFor(e.id)
      if (routerId) out = (await s.chat.updateChannel(ch.id, { contextSessionId: routerId }, by)) as unknown as C
    }
    return out
  }

  app.post('/api/chat/channels', async (c) => {
    const body = await jsonBody<{ name?: unknown; topic?: unknown; members?: unknown; dm?: unknown }>(c)
    const name = requireString(body.name, 'name')
    if (body.members !== undefined && !Array.isArray(body.members)) throw new BadRequestError('members must be a list')
    const contactId = await currentContact(s, c)
    const members = ((body.members as { type?: unknown; id?: unknown }[] | undefined) ?? []).map(memberRef)
    // A DM also has the person who opened it as a member.
    if (body.dm === true && !members.some((m) => m.kind === 'contact' && m.id === contactId))
      members.push({ kind: 'contact', id: contactId })
    let ch = await s.chat.createChannel({
      name,
      ...(typeof body.topic === 'string' ? { topic: body.topic } : {}),
      createdBy: { kind: 'contact', id: contactId },
      members,
    })
    if (body.dm === true) {
      ch = (await s.records.update('channel', ch.id, { dm: true })) as typeof ch
      ch = await routeDmToEmployees(ch, await actor(c))
    }
    return c.json(await views().channel(ch), 201)
  })

  app.get('/api/chat/channels/:id/messages', async (c) => {
    const ch = await s.chat.getChannel(c.req.param('id'))
    if (!ch) throw new NotFoundError('channel', c.req.param('id'))
    await vis.requireChannel(me_(c), ch.id)
    const before = c.req.query('before')
    const msgs = await s.chat.messages(ch.id, {
      limit: intParam(c.req.query('limit'), 'limit', 50, 500, 1),
      ...(before ? { before } : {}),
    })
    const v = views()
    return c.json(await Promise.all(msgs.map((m) => v.message(m))))
  })

  app.get('/api/chat/threads/:id', async (c) => {
    await vis.requireMessage(me_(c), c.req.param('id'))
    const msgs = await s.chat.thread(c.req.param('id'))
    const v = views()
    const [root, ...replies] = await Promise.all(msgs.map((m) => v.message(m)))
    const subs = await s.events.subscriptions.forSubject({ system: 'mp', id: msgs[0]!.id })
    const sessions: Api.ChatThread['sessions'] = []
    // Subscribed sessions first, then sessions that posted in the thread.
    const ids = [
      ...new Set([
        ...subs.map((sub) => sub.data.sessionId),
        ...msgs.flatMap((m) => (m.data.author.kind === 'session' ? [m.data.author.id] : [])),
      ]),
    ]
    for (const id of ids) {
      const x = await v.session(id)
      if (x && (await vis.canReadSession(viewer(c), x)))
        sessions.push({ id: x.id, slug: x.data.slug, title: x.data.title, employee: await v.employeeSummary(x.data.employeeId) })
    }
    return c.json({ root: root!, replies, sessions } satisfies Api.ChatThread)
  })

  app.post('/api/chat/channels/:id/messages', async (c) => {
    const body = await jsonBody<{ text?: unknown; threadId?: unknown; attachments?: unknown }>(c)
    const attachments = body.attachments ?? []
    if (!Array.isArray(attachments) || attachments.some((a) => typeof a !== 'string'))
      throw new BadRequestError('attachments must be a list of attachment ids')
    // With attachments, the text may be empty.
    const text = attachments.length ? (typeof body.text === 'string' ? body.text : '') : requireString(body.text, 'text')
    if (body.threadId !== undefined && body.threadId !== null && typeof body.threadId !== 'string')
      throw new BadRequestError('threadId must be a string')
    const contactId = await currentContact(s, c)
    await vis.requireChannel(contactId, c.req.param('id'))
    const msg = await s.chat.post({
      channelId: c.req.param('id'),
      ...(typeof body.threadId === 'string' ? { threadId: body.threadId } : {}),
      author: { kind: 'contact', id: contactId },
      text,
      ...(attachments.length ? { attachments: attachments as string[] } : {}),
    })
    return c.json(await views().message(msg), 201)
  })

  const messageOr404 = async (id: string, c: Context) => {
    const m = await s.chat.getMessage(id)
    if (!m || !(await vis.canSeeChannel(me_(c), m.data.channelId))) throw new NotFoundError('message', id)
    return m
  }
  const me = async (c: Context) => ({ kind: 'contact', id: await currentContact(s, c) })

  app.patch('/api/chat/messages/:id', async (c) => {
    const body = await jsonBody<{ text?: unknown }>(c)
    const text = requireString(body.text, 'text')
    await messageOr404(c.req.param('id'), c)
    return c.json(await views().message(await s.chat.edit(c.req.param('id'), text, await me(c))))
  })

  app.delete('/api/chat/messages/:id', async (c) => {
    await messageOr404(c.req.param('id'), c)
    return c.json(await views().message(await s.chat.delete(c.req.param('id'), await me(c))))
  })

  const emojiOf = (v: unknown) => {
    const emoji = requireString(v, 'emoji').trim()
    if (!emoji || emoji.length > 32) throw new BadRequestError('emoji must be 1 to 32 characters')
    return emoji
  }

  app.post('/api/chat/messages/:id/reactions', async (c) => {
    const body = await jsonBody<{ emoji?: unknown }>(c)
    await messageOr404(c.req.param('id'), c)
    return c.json(await views().message(await s.chat.react(c.req.param('id'), emojiOf(body.emoji), await me(c))))
  })

  app.delete('/api/chat/messages/:id/reactions', async (c) => {
    let emoji: unknown = c.req.query('emoji')
    if (emoji === undefined && c.req.header('content-type')?.includes('json'))
      emoji = (await jsonBody<{ emoji?: unknown }>(c)).emoji
    await messageOr404(c.req.param('id'), c)
    const msg = await s.chat.unreact(c.req.param('id'), emojiOf(emoji), await me(c))
    // Taking back a 👍, 👎 or 📝 takes back that feedback (src/feedback); a note it made stays.
    const rating = s.feedback.ratingOf(emojiOf(emoji))
    if (rating) await s.feedback.withdraw({ system: 'mp', id: msg.id }, `contact:${me_(c)}`, rating)
    return c.json(await views().message(msg))
  })

  app.post('/api/chat/read', async (c) => {
    const body = await jsonBody<{ scope?: unknown; messageId?: unknown }>(c)
    const scope = requireString(body.scope, 'scope')
    if (body.messageId !== undefined && typeof body.messageId !== 'string')
      throw new BadRequestError('messageId must be a string')
    await s.chat.markRead(await me(c), scope, typeof body.messageId === 'string' ? { messageId: body.messageId } : {})
    return c.body(null, 204)
  })

  app.get('/api/chat/unread', async (c) => {
    const reader = await me(c)
    const hidden = await vis.hiddenChannels(reader.id)
    const unread = (await s.chat.unread(reader, { taggedIds: [reader.id] })).filter((u) => !hidden.has(u.channelId))
    return c.json(unread satisfies Api.ChannelUnread[])
  })

  app.post('/api/chat/dms', async (c) => {
    const body = await jsonBody<{ members?: unknown }>(c)
    if (!Array.isArray(body.members) || !body.members.length) throw new BadRequestError('members must be a non-empty list')
    const refs = (body.members as { kind?: unknown; type?: unknown; id?: unknown }[]).map((m) => {
      const kind = m.kind ?? m.type
      return memberRef({ type: kind === 'contact' ? 'person' : kind, id: m.id })
    })
    const self = await me(c)
    const before = await s.store.records.count('channel')
    let ch = await s.chat.openDm([self, ...refs], self)
    ch = await routeDmToEmployees(ch, await actor(c))
    const created = (await s.store.records.count('channel')) > before
    return c.json(await views().channel(ch), created ? 201 : 200)
  })

  app.get('/api/chat/search', async (c) => {
    const q = c.req.query()
    let author: { kind: string; id: string } | undefined
    if (q.author) {
      const [kind, id] = q.author.includes(':')
        ? q.author.split(':', 2)
        : [q.author.startsWith('ses_') ? 'session' : 'contact', q.author]
      author = { kind: kind!, id: id! }
    }
    if (q.channelId) await vis.requireChannel(me_(c), q.channelId)
    const hidden = await vis.hiddenChannels(me_(c))
    const found = (
      await s.chat.search(q.text ?? '', {
        ...(q.channelId ? { channelId: q.channelId } : {}),
        ...(author ? { author } : {}),
        ...(q.tagged ? { tagged: q.tagged } : {}),
        ...(q.threadId ? { threadId: q.threadId } : {}),
        limit: intParam(q.limit, 'limit', 50, 200, 1),
      })
    ).filter((m) => !hidden.has(m.data.channelId))
    const v = views()
    const channels = new Map<string, { id: string; name: string; dm: boolean }>()
    const out: Api.ChatSearchResult[] = []
    for (const m of found) {
      let ch = channels.get(m.data.channelId)
      if (!ch) {
        const rec = await s.chat.getChannel(m.data.channelId)
        ch = { id: m.data.channelId, name: rec?.data.name ?? m.data.channelId, dm: rec?.data.dm === true }
        channels.set(ch.id, ch)
      }
      out.push({ message: await v.message(m, { summary: false }), channel: ch, threadId: m.data.threadId ?? m.id })
    }
    return c.json(out)
  })

  app.post('/api/chat/channels/:id/members', async (c) => {
    const body = await jsonBody<{ type?: unknown; id?: unknown }>(c)
    const ref = memberRef(body)
    await vis.requireChannel(me_(c), c.req.param('id'))
    await s.chat.addMember(c.req.param('id'), ref, await actor(c))
    const ch = await s.chat.getChannel(c.req.param('id'))
    return c.json(await views().channel(ch!))
  })

  // ── Usage ────────────────────────────────────────────────────────────────

  const usageRecords = async (q: Record<string, string | undefined>) => {
    const f = usageFilter(q)
    const where: Condition[] = []
    for (const [k, val] of Object.entries(f)) {
      if (k === 'since') where.push({ field: 'at', op: 'gte', value: val })
      else if (k === 'until') where.push({ field: 'at', op: 'lt', value: val })
      else where.push({ field: k, op: 'eq', value: val })
    }
    return (await s.records.query<UsageData>('usage', { where, orderBy: { field: 'at' } })).items
  }

  const groupKey = (u: StoredRecord<UsageData>, by: Api.UsageGroupBy): string => {
    const d = u.data
    switch (by) {
      case 'employee':
        return d.employeeId ?? ''
      case 'model':
        return d.model
      case 'session':
        return d.sessionId ?? ''
      case 'tree':
        return d.rootSessionId ?? ''
      case 'project':
        return d.projectId ?? ''
      case 'contact':
        return d.requesterId ?? ''
      case 'template':
        return d.templateId ?? ''
      case 'tool':
        return (d as { tool?: string }).tool ?? ''
      case 'day':
        return isoDay(d.at)
      case 'hour':
        return isoHour(d.at)
    }
  }

  const labelOf = async (v: Views, by: Api.UsageGroupBy, key: string, who?: Viewer): Promise<string> => {
    if (!key) return '(none)'
    if (by === 'employee') return (await v.employeeName(key)) ?? key
    if (by === 'session' || by === 'tree') {
      // The numbers of private sessions count; their titles are the DM's members' only.
      const x = await v.session(key)
      if (x && who && !(await vis.canReadSession(who, x))) return PRIVATE_TITLE
      return x?.data.title ?? key
    }
    if (by === 'contact') return (await v.contact(key))?.data.name ?? key
    if (by === 'project') return (await s.directory.projects.get(key))?.data.name ?? key
    if (by === 'template') return (await s.sessions.getTemplate(key))?.data.name ?? key
    return key
  }

  const GROUPS: Api.UsageGroupBy[] = [
    'employee',
    'model',
    'session',
    'tree',
    'project',
    'contact',
    'template',
    'tool',
    'day',
    'hour',
  ]

  app.get('/api/usage/totals', async (c) => c.json(await views().tokens(usageFilter(c.req.query()))))

  app.get('/api/usage/breakdown', async (c) => {
    const q = c.req.query()
    const groupBy = (q.groupBy ?? 'employee') as Api.UsageGroupBy
    if (!GROUPS.includes(groupBy)) throw new BadRequestError(`groupBy must be one of ${GROUPS.join(', ')}`)
    const rows = new Map<string, Api.UsageRow>()
    for (const u of await usageRecords(q)) {
      const key = groupKey(u as StoredRecord<UsageData>, groupBy)
      const row = rows.get(key) ?? { key, label: key, ...emptyTotals() }
      row.input += u.data.promptTokens
      row.output += u.data.completionTokens
      row.cached += u.data.cachedTokens ?? 0
      row.reasoning += u.data.reasoningTokens ?? 0
      row.total += u.data.promptTokens + u.data.completionTokens
      row.cost += u.data.costUsd
      row.calls++
      rows.set(key, row)
    }
    const v = views()
    for (const r of rows.values()) r.label = await labelOf(v, groupBy, r.key, viewer(c))
    const list = [...rows.values()]
    if (groupBy === 'day' || groupBy === 'hour') list.sort((a, b) => (a.key < b.key ? -1 : 1))
    else list.sort((a, b) => b.total - a.total)
    return c.json({ groupBy, rows: list } satisfies Api.UsageBreakdown)
  })

  app.get('/api/usage/series', async (c) => {
    const q = c.req.query()
    const interval = q.interval === 'hour' ? 'hour' : q.interval === 'day' || !q.interval ? 'day' : null
    if (!interval) throw new BadRequestError('interval must be hour or day')
    const splitBy = q.splitBy as Api.UsageGroupBy | undefined
    if (splitBy && !GROUPS.includes(splitBy)) throw new BadRequestError(`splitBy must be one of ${GROUPS.join(', ')}`)
    const buckets = new Map<string, Record<string, number>>()
    const keys = new Map<string, number>()
    for (const u of await usageRecords(q)) {
      const t = interval === 'hour' ? isoHour(u.data.at) : isoDay(u.data.at)
      const key = splitBy ? groupKey(u as StoredRecord<UsageData>, splitBy) || '(none)' : 'total'
      const tokens = u.data.promptTokens + u.data.completionTokens
      const b = buckets.get(t) ?? {}
      b[key] = (b[key] ?? 0) + tokens
      buckets.set(t, b)
      keys.set(key, (keys.get(key) ?? 0) + tokens)
    }
    const v = views()
    const keyList = [...keys.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k)
    const labelled = await Promise.all(
      keyList.map(async (key) => ({ key, label: splitBy && key !== '(none)' ? await labelOf(v, splitBy, key, viewer(c)) : key })),
    )
    const points = [...buckets.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([t, b]) => {
        const p: { t: string } & Record<string, number | string> = { t }
        for (const k of keyList) p[k] = b[k] ?? 0
        return p
      })
    return c.json({ interval, ...(splitBy ? { splitBy } : {}), keys: labelled, points } satisfies Api.UsageSeries)
  })

  // ── Files ────────────────────────────────────────────────────────────────

  app.get('/api/files/:employeeId', async (c) => {
    const employeeId = c.req.param('employeeId')
    await s.directory.employees.require(employeeId)
    // Private: admins see all of it, others what was shared with them (src/http/files-access.ts).
    return c.json((await employeeFiles(s, principalOf(c), employeeId).list(c.req.query('dir') || '/')) satisfies Api.FileEntry[])
  })

  app.get('/api/files/:employeeId/content', async (c) => {
    const path = requireString(c.req.query('path'), 'path')
    const employeeId = c.req.param('employeeId')
    await s.directory.employees.require(employeeId)
    return c.json((await employeeFiles(s, principalOf(c), employeeId).read(path)) satisfies Api.FileContent)
  })

  // The bytes, for <img src>, <video src> and downloads: the same read permissions as /content. The type comes from
  // the bytes: PNG, JPEG, GIF and WebP images and WebM and MP4 videos are inline; everything else (SVG, HTML, PDF,
  // text…) is an attachment, never with a type a browser would run or render. Cached by the file's version. A video
  // can be asked for in ranges (`Range: bytes=a-b`), so players can seek.
  app.get('/api/files/:employeeId/raw', async (c) => {
    const path = requireString(c.req.query('path'), 'path')
    const employeeId = c.req.param('employeeId')
    await s.directory.employees.require(employeeId)
    const f = await employeeFiles(s, principalOf(c), employeeId).read(path)
    const bytes = bytesOf(f)
    const info = sniffFile(bytes, path)
    const shown = info.kind === 'image' || isVideoMime(info.mime)
    const inline = shown && c.req.query('download') !== '1'
    const etag = `"${f.version}"`
    const headers: Record<string, string> = {
      etag,
      // Keyed on the version: a URL with the current one never changes; any other is checked every time.
      'cache-control': c.req.query('v') === String(f.version) ? 'private, max-age=31536000, immutable' : 'private, no-cache',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
    }
    if (c.req.header('if-none-match') === etag) return new Response(null, { status: 304, headers })
    const name = path.slice(path.lastIndexOf('/') + 1) || 'file'
    const type = shown ? info.mime : downloadMime(info.mime)
    const disposition = contentDisposition(inline ? 'inline' : 'attachment', name)
    const range = isVideoMime(info.mime) ? byteRange(c.req.header('range'), bytes.length) : null
    if (range === 'unsatisfiable')
      return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${bytes.length}` } })
    if (range) {
      const part = bytes.subarray(range.start, range.end + 1)
      return new Response(part as Uint8Array<ArrayBuffer>, {
        status: 206,
        headers: {
          ...headers,
          'content-type': type,
          'content-length': String(part.length),
          'content-range': `bytes ${range.start}-${range.end}/${bytes.length}`,
          'accept-ranges': 'bytes',
          'content-disposition': disposition,
        },
      })
    }
    return new Response(bytes as Uint8Array<ArrayBuffer>, {
      status: 200,
      headers: {
        ...headers,
        'content-type': type,
        'content-length': String(bytes.length),
        'content-disposition': disposition,
        ...(isVideoMime(info.mime) ? { 'accept-ranges': 'bytes' } : {}),
      },
    })
  })

  app.put('/api/files/:employeeId/content', async (c) => {
    const path = requireString(c.req.query('path'), 'path')
    const tooLarge = () =>
      c.json(
        { error: { code: 'validation', message: `a file can be at most ${Math.round(FILE_WRITE_MAX_BYTES / 1024 / 1024)} MB` } },
        413,
      )
    // Base64 is 4/3 of the bytes; leave room for the rest of the JSON.
    const declared = Number(c.req.header('content-length') ?? Number.NaN)
    if (Number.isFinite(declared) && declared > Math.ceil((FILE_WRITE_MAX_BYTES * 4) / 3) + 64 * 1024) return tooLarge()
    const body = await jsonBody<{ content?: unknown; version?: unknown; encoding?: unknown }>(c)
    if (typeof body.content !== 'string') throw new BadRequestError('content must be a string')
    if (body.version !== undefined && typeof body.version !== 'number') throw new BadRequestError('version must be a number')
    if (body.encoding !== undefined && body.encoding !== 'utf8' && body.encoding !== 'base64')
      throw new BadRequestError('encoding must be utf8 or base64')
    const encoding: Api.FileEncoding = body.encoding ?? 'utf8'
    if (fileBytes(body.content, encoding) > FILE_WRITE_MAX_BYTES) return tooLarge()
    const employeeId = c.req.param('employeeId')
    await s.directory.employees.require(employeeId)
    // Admins, or a person the path was shared with for writing.
    const f = await employeeFiles(s, principalOf(c), employeeId).write(path, body.content, {
      ...(typeof body.version === 'number' ? { expectedVersion: body.version } : {}),
      encoding,
      actor: await actor(c),
    })
    return c.json(f satisfies Api.FileContent)
  })

  // ── Secrets (names only; values are write-only) ──────────────────────────

  app.get('/api/secrets', async (c) => {
    // A person's own keys (pasted into a message, still pending) are listed with the captured secrets below.
    const list = (await s.secrets.list()).filter(listed)
    return c.json(
      list.map((m) => ({
        name: m.name,
        scope: toApiScope(m.scope),
        createdAt: m.updatedAt,
        updatedAt: m.updatedAt,
      })) satisfies Api.SecretInfo[],
    )
  })

  app.put('/api/secrets', async (c) => {
    const body = await jsonBody<{ name?: unknown; value?: unknown; scope?: { type?: unknown; id?: unknown } }>(c)
    const name = requireString(body.name, 'name')
    if (typeof body.value !== 'string' || !body.value) throw new BadRequestError('value is required')
    const scope = toDomainScope(body.scope?.type, body.scope?.id)
    await s.secrets.set(name, body.value, scope, await currentContact(s, c))
    const meta = (await s.secrets.list())
      .filter(listed)
      .find((m) => m.name === name && JSON.stringify(toApiScope(m.scope)) === JSON.stringify(toApiScope(scope)))
    const at = meta?.updatedAt ?? s.clock.iso()
    return c.json({ name, scope: toApiScope(scope), createdAt: at, updatedAt: at } satisfies Api.SecretInfo)
  })

  app.delete('/api/secrets', async (c) => {
    const name = requireString(c.req.query('name'), 'name')
    await s.secrets.delete(name, toDomainScope(c.req.query('scopeType'), c.req.query('scopeId')))
    return c.body(null, 204)
  })

  // ── Keys pasted into messages (src/captured-secrets.ts): never values ─────

  const capturedInfo = async (r: CapturedSecret): Promise<Api.CapturedSecretInfo> => {
    const d = r.data
    const employeeId = d.employeeId === ANY_EMPLOYEE ? null : d.employeeId
    const contactId = d.contactId === UNKNOWN_SENDER ? null : d.contactId
    const employeeName = employeeId ? (await s.directory.employees.get(employeeId))?.data.name : undefined
    const contactName = contactId ? (await s.directory.contacts.get(contactId))?.data.name : undefined
    return {
      id: r.id,
      name: d.name,
      status: d.status,
      employeeId,
      ...(employeeName ? { employeeName } : {}),
      contactId,
      ...(contactName ? { contactName } : {}),
      detected: d.detected,
      source: d.source,
      shared: d.shared,
      createdAt: d.createdAt,
      ...(d.keptAs ? { keptAs: d.keptAs } : {}),
      ...(d.keptFor ? { keptFor: d.keptFor } : {}),
      ...(d.decidedAt ? { decidedAt: d.decidedAt } : {}),
    }
  }
  const decider = (c: Context) => ({ contactId: principalOf(c).contactId, admin: principalOf(c).access === 'admin' })

  app.get('/api/captured-secrets', async (c) => {
    const by = decider(c)
    const list = await s.capturedSecrets.list(by.admin ? {} : { contactId: by.contactId })
    return c.json(await Promise.all(list.map(capturedInfo)))
  })

  app.post('/api/captured-secrets/:id/keep', async (c) => {
    const body = await jsonBody<{ name?: unknown; employeeId?: unknown }>(c).catch(
      () => ({}) as { name?: unknown; employeeId?: unknown },
    )
    const kept = await s.capturedSecrets.keep(c.req.param('id'), decider(c), {
      ...(typeof body.name === 'string' && body.name.trim() ? { name: body.name.trim() } : {}),
      ...(typeof body.employeeId === 'string' && body.employeeId ? { employeeId: body.employeeId } : {}),
    })
    return c.json(await capturedInfo(kept))
  })

  app.delete('/api/captured-secrets/:id', async (c) => {
    return c.json(await capturedInfo(await s.capturedSecrets.remove(c.req.param('id'), decider(c))))
  })

  // ── Employees' SSH keys ─────────────────────────────────────────────────

  app.post('/api/employees/:id/ssh-key', async (c) => {
    const id = c.req.param('id')
    await s.directory.employees.require(id)
    const publicKey = await rotateSshKey(s, id)
    return c.json({ employeeId: id, publicKey })
  })

  // ── Control and health ───────────────────────────────────────────────────

  app.get('/api/control', async (c) => c.json(await s.control.state()))
  app.post('/api/control/pause-all', async (c) => c.json(await s.control.pauseAll(await actor(c))))
  app.post('/api/control/resume-all', async (c) => c.json(await s.control.resumeAll(await actor(c))))

  app.get('/healthz', (c) => c.json({ ok: true, version: deps.version } satisfies Api.Health))

  app.get('/readyz', async (c) => {
    const checks: Record<string, boolean> = {}
    checks.database = await s.store.records
      .count('setting')
      .then(() => true)
      .catch(() => false)
    checks.queue = await s.queue
      .counts('runs')
      .then(() => true)
      .catch(() => false)
    checks.migrations = await deps.migrationsReady().catch(() => false)
    const ok = Object.values(checks).every(Boolean)
    return c.json({ ok, checks, version: deps.version } satisfies Api.Health, ok ? 200 : 503)
  })

  app.all('/api/*', () => {
    throw new NotFoundError('route')
  })

  return app
}

/**
 * One byte range of a `Range` header (`bytes=a-b`, `bytes=a-`, `bytes=-n`), within `size`: null for none or one this
 * doesn't serve (several ranges, other units: the whole file then), `unsatisfiable` past the end.
 */
export function byteRange(header: string | undefined, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '')
  if (!m || (!m[1] && !m[2])) return null
  if (!m[1]) {
    const n = Number(m[2])
    if (!n) return 'unsatisfiable'
    return { start: Math.max(0, size - n), end: size - 1 }
  }
  const start = Number(m[1])
  const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1
  if (start >= size || end < start) return 'unsatisfiable'
  return { start, end }
}
