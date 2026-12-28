import { timingSafeEqual } from 'node:crypto'
import { DeniedError, LimitError, MpError, NotFoundError } from '@mp/core'
import type { ContactData } from '@mp/directory'
import type { StoredRecord } from '@mp/store'
import type { Context, MiddlewareHandler } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import type { Services } from '../services.ts'
import { contactForToken } from '../tokens.ts'
import { type Level, accessOf, atLeast, guestable } from './access.ts'
import { KNOWLEDGE_GUARD_RULES } from '../knowledge/guard-rules.ts'
import { mergeGuard } from '../local-projects/access.ts'
import { ownSchedule } from '../schedules/index.ts'
import { resolveClientAddress, type TrustProxy } from '../http/client-address.ts'
import { RateLimiter } from './rate-limit.ts'
import { SESSION_TTL_MS, resolveAuthSession } from './sessions.ts'
import { ChatVisibility, type PrivateMark, type Viewer, markOf } from './visibility.ts'

/** The session cookie: httpOnly, SameSite=Lax, Path=/, Secure over https. */
export const SESSION_COOKIE = 'mp_session'
/** The double-submit CSRF cookie (readable by the page, which echoes it in `x-mp-csrf`). */
export const CSRF_COOKIE = 'mp_csrf'
export const CSRF_HEADER = 'x-mp-csrf'

/** Who is making a request: always a signed-in person, never a caller's word. */
export interface Principal {
  contactId: string
  name: string
  email?: string
  /** `guest`: signed in with Slack without an access (docs/spec.md "Guests"); only `need: 'guest'` routes admit them. */
  access: Level
  /** A session cookie (web UI) or a bearer token (scripts, agents, MCP). */
  via: 'session' | 'token'
}

export class UnauthorizedError extends MpError {
  constructor(message = 'sign in first') {
    super('unauthorized', message)
  }
}

const PRINCIPAL = 'mp.principal'

/** The signed-in principal of a request. Throws 401 when there is none (only on public routes). */
export function principalOf(c: Context): Principal {
  const p = c.get(PRINCIPAL as never) as Principal | undefined
  if (!p) throw new UnauthorizedError()
  return p
}

/** The principal, or undefined on public routes without credentials. */
export const maybePrincipal = (c: Context): Principal | undefined => c.get(PRINCIPAL as never) as Principal | undefined

// ── The guard table ─────────────────────────────────────────────────────────

/**
 * What a route needs: nothing (`public`, it checks credentials itself if any), or at least this access.
 * `guest` admits guests too: only routes that serve what was shared with them (their `check` decides what).
 */
export type Need = 'public' | Level

export interface GuardContext {
  c: Context
  principal: Principal
  params: Record<string, string>
  s: Services
}

export interface GuardRule {
  method: string
  /** `:name` matches one segment, a trailing `*` anything. */
  path: string
  need: Need | ((params: Record<string, string>) => Need)
  /** An extra check after the access check, e.g. "their own work". Throws to refuse. */
  check?: (g: GuardContext) => Promise<void>
}

/** Record kinds members may edit: knowledge. Every other kind (employees, triggers, settings, …) is for admins. */
export const KNOWLEDGE_KINDS = new Set(['contact', 'project', 'procedure', 'memory', 'skill', 'doc', 'template'])
/** Kinds whose records members may link from (knowledge, and sessions). */
const LINKABLE_KINDS = new Set([...KNOWLEDGE_KINDS, 'session'])

const knowledge = (p: Record<string, string>): Need => (KNOWLEDGE_KINDS.has(p.kind ?? '') ? 'member' : 'admin')

/** Members may pause, resume and cancel runs they asked for. Admins any run. */
const ownRun = async ({ principal, params, s }: GuardContext) => {
  if (principal.access === 'admin') return
  const run = await s.sessions.getRun(params.id ?? '')
  if (!run) return // the handler answers 404
  if (run.data.requesterId !== principal.contactId) throw new DeniedError('only admins can steer work someone else asked for')
}

/** The principal as the visibility rules see them. */
export const viewerOf = (p: Principal): Viewer => ({ contactId: p.contactId, admin: p.access === 'admin' })

/**
 * Private sessions (work from a DM) are for the DM's members: 404 for everyone else. With
 * `redacted`, an admin passes too (the handler shows them that it exists, and nothing more).
 */
const readableSession =
  (redacted = false) =>
  async ({ principal, params, s }: GuardContext) => {
    if (!(await s.sessions.get(params.id ?? ''))) return // the handler answers 404
    await new ChatVisibility(s).requireSession(viewerOf(principal), params.id ?? '', { redacted })
  }

/** A run of a private session, or a private run of a shared context: its DM's members only. */
const readableRun = async ({ principal, params, s }: GuardContext) => {
  if (!(await s.sessions.getRun(params.id ?? ''))) return
  await new ChatVisibility(s).requireRun(viewerOf(principal), params.id ?? '')
}

/**
 * What a guest may read of a session: only private work they're in (their own DMs with an employee,
 * docs/spec.md "Guests"), never the company's other sessions. Everyone else: the usual private-session rule.
 * 404 either way, so a guest learns nothing about sessions they may not read.
 */
const guestReadableSession = async (g: GuardContext) => {
  if (g.principal.access !== 'guest') return readableSession()(g)
  const id = g.params.id ?? ''
  const session = await g.s.sessions.get(id)
  if (!session || !(await guestReadsMark(g, markOf(session)))) throw new NotFoundError('session', id)
}

/** The detail of a session (admins outside its DM get it redacted), with the guest rule above. */
const guestReadableSessionDetail = async (g: GuardContext) => {
  if (g.principal.access !== 'guest') return readableSession(true)(g)
  return guestReadableSession(g)
}

/** A run's history: for a guest, a run of a session they may read (and the run's own marker). */
const guestReadableRun = async (g: GuardContext) => {
  if (g.principal.access !== 'guest') return readableRun(g)
  const id = g.params.id ?? ''
  const run = await g.s.sessions.getRun(id)
  const session = run ? await g.s.sessions.get(run.data.sessionId) : null
  if (!run || !session || !(await guestReadsMark(g, markOf(session))) || !(await guestReadsMark(g, markOf(run), true)))
    throw new NotFoundError('run', id)
}

/** Whether a guest is in a private marker. No marker: only when `unmarkedOk` (a run of a private session). */
async function guestReadsMark({ principal, s }: GuardContext, mark: PrivateMark | null, unmarkedOk = false) {
  if (!mark) return unmarkedOk
  return new ChatVisibility(s).canReadMark({ contactId: principal.contactId }, mark)
}

const all =
  (...checks: NonNullable<GuardRule['check']>[]) =>
  async (g: GuardContext) => {
    for (const c of checks) await c(g)
  }

/**
 * Every route and what it needs, first match wins. Anything not listed
 * needs `viewer` for GET and `admin` otherwise, so a new route is closed
 * until it is listed here.
 */
export const GUARD_RULES: GuardRule[] = [
  // Public: health, sign-in, webhooks (their signature is the auth), MCP (own bearer auth), metrics (own check).
  // The OAuth endpoints (/oauth/*, /.well-known/*: src/oauth) are outside /api, so public too: they check their own.
  { method: 'GET', path: '/healthz', need: 'public' },
  { method: 'GET', path: '/readyz', need: 'public' },
  // The deep health check a deploy guard polls (src/http/features.ts): counts only, no details.
  { method: 'GET', path: '/api/health/deep', need: 'public' },
  { method: '*', path: '/auth/*', need: 'public' },
  { method: 'GET', path: '/api/auth/config', need: 'public' },
  { method: '*', path: '/webhooks/*', need: 'public' },
  { method: '*', path: '/mcp', need: 'public' },
  { method: '*', path: '/mcp/admin', need: 'public' },
  { method: 'GET', path: '/metrics', need: 'public' },

  // Guests (docs/spec.md "Guests") get these and nothing else: who they are, signing out, what was shared with
  // them, and their own DMs' private work. Each check keeps them to that. A new guest route is a deliberate choice:
  // test/guests.test.ts lists every one.
  { method: 'GET', path: '/api/me', need: 'guest' },
  { method: 'POST', path: '/api/auth/logout', need: 'guest' },
  { method: 'GET', path: '/api/shared', need: 'guest' },
  { method: 'GET', path: '/api/sessions/:id', need: 'guest', check: guestReadableSessionDetail },
  { method: 'GET', path: '/api/sessions/:id/history', need: 'guest', check: guestReadableSession },
  { method: 'GET', path: '/api/sessions/:id/runs', need: 'guest', check: guestReadableSession },
  { method: 'GET', path: '/api/runs/:id/history', need: 'guest', check: guestReadableRun },
  // An artifact shared with them (named, their channels, a Slack channel they're in, the company): its page, a token to
  // open it, and its page's runtime calls as themselves. The handlers answer 404 for anything not shared with them.
  { method: 'GET', path: '/api/artifacts/:id', need: 'guest' },
  { method: 'POST', path: '/api/artifacts/:id/open', need: 'guest' },
  { method: 'POST', path: '/api/artifacts/:id/rpc', need: 'guest' },

  // Your own sign-in and tokens (tokens for others: admins, checked by the handler).
  { method: 'GET', path: '/api/auth/tokens', need: 'viewer' },
  { method: 'POST', path: '/api/auth/tokens', need: 'viewer' },
  { method: 'DELETE', path: '/api/auth/tokens/:id', need: 'viewer' },
  { method: 'POST', path: '/api/mcp/tokens', need: 'viewer' },
  // Apps signed in with OAuth (src/oauth): the consent screen and your connected apps (others': admins, by the handler).
  // Approving needs a web sign-in (the handler), so a token can't approve an app for its person.
  { method: 'GET', path: '/api/oauth/requests/:id', need: 'viewer' },
  { method: 'POST', path: '/api/oauth/requests/:id/approve', need: 'viewer' },
  { method: 'POST', path: '/api/oauth/requests/:id/deny', need: 'viewer' },
  { method: 'GET', path: '/api/oauth/apps', need: 'viewer' },
  { method: 'DELETE', path: '/api/oauth/apps/:id', need: 'viewer' },
  // The provider's models, for the model pickers (src/http/models.ts).
  { method: 'GET', path: '/api/models', need: 'viewer' },
  // The dashboard assistant (src/assistant): your own conversation; writing to it is for members, as in chat.
  // Its changes are applied as you, by the API's own rules: confirming one checks nothing more here.
  { method: 'POST', path: '/api/assistant/*', need: 'member' },
  { method: 'POST', path: '/api/auth/links', need: 'admin' },

  // Keys pasted into messages (src/captured-secrets.ts): names only; the handlers show people the ones they sent,
  // and only an admin or the sender keeps or deletes one.
  { method: 'GET', path: '/api/captured-secrets', need: 'viewer' },
  { method: 'POST', path: '/api/captured-secrets/:id/keep', need: 'viewer' },
  { method: 'DELETE', path: '/api/captured-secrets/:id', need: 'viewer' },
  // Admin: secrets (even their names), employees, the kill switch, import and export.
  { method: '*', path: '/api/secrets', need: 'admin' },
  { method: '*', path: '/api/secrets/*', need: 'admin' },
  // The employee page: everyone signed in sees an employee's SSH key and setup status; changes are for admins (src/setup).
  { method: 'GET', path: '/api/employees/:id/ssh-key', need: 'viewer' },
  { method: 'GET', path: '/api/employees/:id/integrations', need: 'viewer' },
  { method: 'GET', path: '/api/employees/:id/projects', need: 'viewer' },
  { method: 'POST', path: '/api/employees', need: 'admin' },
  // Proposals an employee drafted, and the employee presets (src/proposals): admins review and decide.
  // Members read the ones they asked for (the handler shows them only theirs); deciding is for admins.
  { method: 'GET', path: '/api/proposals', need: 'member' },
  { method: 'GET', path: '/api/proposals/:id', need: 'member' },
  { method: '*', path: '/api/proposals', need: 'admin' },
  { method: '*', path: '/api/proposals/*', need: 'admin' },
  // Housekeeping runs (src/housekeeping): admins; an employee's own are under /api/employees/*.
  { method: '*', path: '/api/housekeeping/*', need: 'admin' },
  { method: 'GET', path: '/api/employee-presets', need: 'admin' },
  { method: '*', path: '/api/employees/*', need: 'admin' },
  { method: 'POST', path: '/api/control/*', need: 'admin' },
  { method: '*', path: '/api/import', need: 'admin' },
  { method: '*', path: '/api/import/*', need: 'admin' },
  { method: '*', path: '/api/export', need: 'admin' },
  { method: '*', path: '/api/export/*', need: 'admin' },
  { method: 'POST', path: '/api/events', need: 'admin' },
  // Integration setup and webhook provisioning status (src/integrations/status.ts).
  { method: 'GET', path: '/api/integrations/status', need: 'admin' },
  // The first-run checklist on Now (src/setup-checklist.ts): what is set up, and dismissing it, per admin.
  { method: '*', path: '/api/setup/checklist', need: 'admin' },
  // Integration users and the contacts they are (src/integrations/identity-routes.ts): names and emails, so admins.
  { method: '*', path: '/api/identity/*', need: 'admin' },
  // MCP servers (src/mcp-servers), reading included: their URLs and secret names are for admins.
  // Employees' own webhooks (src/webhooks): their secrets and rules are for admins.
  { method: '*', path: '/api/webhooks', need: 'admin' },
  { method: '*', path: '/api/webhooks/*', need: 'admin' },
  // Employees' databases (src/http/databases.ts), reading included: where they are, and what they hold.
  { method: '*', path: '/api/databases', need: 'admin' },
  { method: '*', path: '/api/databases/*', need: 'admin' },
  { method: '*', path: '/api/mcp-servers', need: 'admin' },
  { method: '*', path: '/api/mcp-servers/*', need: 'admin' },
  // The MCP OAuth callback checks the sign-in itself: its state is bound to the admin who started it.
  { method: 'GET', path: '/oauth/mcp/callback', need: 'public' },

  // Memory, skills and people (src/knowledge/guard-rules.ts), and memory records in the generic API.
  ...KNOWLEDGE_GUARD_RULES,

  // Knowledge edits: members for knowledge kinds; employees, triggers, limits, settings: admins.
  // A session's document and title are knowledge too (its other fields, e.g. its tools, are not: see api.ts).
  { method: 'PATCH', path: '/api/records/session/:id', need: 'member' },
  // Adding and removing people is for admins (as on /api/people): a contact is who signs in and who is heard in
  // integrations. Members edit people's profiles, not their email or handles (checked by the handler, src/http/api.ts).
  { method: 'POST', path: '/api/records/contact', need: 'admin' },
  { method: 'DELETE', path: '/api/records/contact/:id', need: 'admin' },
  { method: 'POST', path: '/api/records/:kind', need: knowledge },
  { method: 'PATCH', path: '/api/records/:kind/:id', need: knowledge },
  { method: 'DELETE', path: '/api/records/:kind/:id', need: knowledge },
  {
    method: 'POST',
    path: '/api/records/:kind/:id/links',
    need: (p) => (LINKABLE_KINDS.has(p.kind ?? '') ? 'member' : 'admin'),
  },
  { method: 'DELETE', path: '/api/links/:id', need: 'member' },
  // Local projects (src/local-projects): creating one and attaching a remote are for admins; merging and deleting
  // branches for admins and the project's owners, backups and reviewers. AI employees never sign in: no route merges for them.
  { method: 'POST', path: '/api/projects/local', need: 'admin' },
  { method: 'POST', path: '/api/projects/:id/local/remote', need: 'admin' },
  // Moving it to GitLab or GitHub: admins, its owners and leads, an app's owner (checked by the handler).
  { method: 'POST', path: '/api/projects/:id/local/promote', need: 'member' },
  { method: 'POST', path: '/api/projects/:id/local/merge', need: 'member', check: mergeGuard },
  { method: 'POST', path: '/api/projects/:id/local/branches/delete', need: 'member', check: mergeGuard },
  // Projects and who works on them (src/projects): knowledge too, like the links they are.
  { method: 'POST', path: '/api/projects', need: 'member' },
  { method: 'POST', path: '/api/projects/:id/people', need: 'member' },
  { method: 'DELETE', path: '/api/projects/:id/people/:contactId', need: 'member' },
  { method: 'PUT', path: '/api/files/:employeeId/content', need: 'member' },
  // Procedures (src/procedures): knowledge, so members create, run, rebuild and archive them; their triggers are admins'.
  { method: 'POST', path: '/api/procedures', need: 'member' },
  { method: 'POST', path: '/api/procedures/:id/run', need: 'member' },
  { method: 'POST', path: '/api/procedures/:id/context/rebuild', need: 'member' },
  { method: 'POST', path: '/api/procedures/:id/archive', need: 'member' },
  { method: '*', path: '/api/procedures/:id/triggers', need: 'admin' },
  { method: '*', path: '/api/procedures/:id/triggers/:triggerId', need: 'admin' },
  // Scheduled tasks (src/schedules): members create them; running, pausing, editing and deleting one is for
  // admins and the person who asked for it.
  { method: 'POST', path: '/api/schedules', need: 'member' },
  { method: 'PATCH', path: '/api/schedules/:id', need: 'member', check: ownSchedule },
  { method: 'DELETE', path: '/api/schedules/:id', need: 'member', check: ownSchedule },
  { method: 'POST', path: '/api/schedules/:id/run', need: 'member', check: ownSchedule },

  // Chat, messages to sessions, forks, and steering one's own work. Marking read is your own state.
  { method: 'POST', path: '/api/chat/read', need: 'viewer' },
  { method: 'POST', path: '/api/inbox/read', need: 'viewer' },
  { method: 'PUT', path: '/api/me/notifications', need: 'viewer' },
  // Push notifications on this device (src/push): your own subscriptions only.
  { method: 'POST', path: '/api/me/push-subscriptions', need: 'viewer' },
  { method: 'DELETE', path: '/api/me/push-subscriptions', need: 'viewer' },
  { method: 'POST', path: '/api/me/push-subscriptions/test', need: 'viewer' },
  { method: 'POST', path: '/api/chat/*', need: 'member' },
  { method: 'PATCH', path: '/api/chat/*', need: 'member' },
  { method: 'DELETE', path: '/api/chat/*', need: 'member' },
  { method: 'POST', path: '/api/sessions/:id/message', need: 'member', check: readableSession() },
  { method: 'POST', path: '/api/sessions/:id/fork', need: 'member', check: readableSession() },
  // Live previews: a token for yourself, to watch a session's environment (src/previews).
  { method: 'POST', path: '/api/previews/token', need: 'member' },
  // Shares of a port (src/previews/share-routes.ts): the link checks the share's audience itself (signed in, or a
  // public share's key); sharing is for members who may read the session; revoking for admins, whoever shared it and
  // the session's requesters (checked by the handler); approving public shares and the full list for admins.
  { method: 'GET', path: '/p/:id', need: 'public' },
  // Where a preview origin bounces a viewer without a cookie: it checks the sign-in itself (src/previews/share-routes.ts).
  { method: 'GET', path: '/previews/open', need: 'public' },
  { method: 'POST', path: '/api/sessions/:id/preview/shares', need: 'member', check: readableSession() },
  { method: 'DELETE', path: '/api/previews/shares/:id', need: 'member' },
  { method: 'DELETE', path: '/api/previews/shares/:id/people/:contactId', need: 'member' },
  { method: 'POST', path: '/api/previews/shares/:id/approve', need: 'admin' },
  { method: 'GET', path: '/api/previews/shares', need: 'admin' },
  // Artifacts (src/artifacts): opening one is a token for yourself (viewers too: the handler checks it's shared with
  // you); sharing is for members (the handler: admins and the person it was made for); deleting for admins.
  { method: 'PUT', path: '/api/artifacts/:id/sharing', need: 'member' },
  { method: 'POST', path: '/api/artifacts/:id/public', need: 'member' },
  { method: 'DELETE', path: '/api/artifacts/:id', need: 'admin' },
  // Apps (src/apps): the bounce from an app's origin checks the sign-in itself; everything that changes an app is for
  // members, and the handler lets only its owner and admins.
  { method: 'GET', path: '/apps/open', need: 'public' },
  { method: 'POST', path: '/api/apps/:id/deploy', need: 'member' },
  { method: 'PUT', path: '/api/apps/:id/people', need: 'member' },
  { method: 'POST', path: '/api/apps/:id/sql', need: 'member' },
  { method: 'POST', path: '/api/apps/:id/rollback', need: 'member' },
  { method: 'POST', path: '/api/apps/:id/restart', need: 'member' },
  { method: 'POST', path: '/api/apps/:id/sleep', need: 'member' },
  { method: 'PUT', path: '/api/apps/:id/settings', need: 'member' },
  { method: 'PUT', path: '/api/apps/:id/config', need: 'member' },
  { method: 'POST', path: '/api/apps/:id/config/allow', need: 'member' },
  { method: 'PUT', path: '/api/apps/:id/sharing', need: 'member' },
  { method: 'POST', path: '/api/apps/:id/public', need: 'member' },
  { method: 'DELETE', path: '/api/apps/:id', need: 'member' },
  // Environments (src/environments): stopping one is for admins and the session's requester, checked by the handler;
  // a desktop's viewer is for members (control: admins and the requester, checked by the handler too).
  { method: 'POST', path: '/api/environments/:id/stop', need: 'member' },
  { method: 'POST', path: '/api/environments/:id/desktop', need: 'member' },
  // Keep-alive: admins turn it on or off, the session's requester only off (checked by the handler).
  { method: 'POST', path: '/api/environments/:id/keep-alive', need: 'member' },
  { method: 'POST', path: '/api/runs/:id/pause', need: 'member', check: all(readableRun, ownRun) },
  { method: 'POST', path: '/api/runs/:id/resume', need: 'member', check: all(readableRun, ownRun) },
  { method: 'POST', path: '/api/runs/:id/cancel', need: 'member', check: all(readableRun, ownRun) },

  // Sessions from a DM are private (src/auth/visibility.ts): the detail shows admins a redacted session.
  { method: 'GET', path: '/api/sessions/:id', need: 'viewer', check: readableSession(true) },
  { method: 'GET', path: '/api/sessions/:id/*', need: 'viewer', check: readableSession() },
  { method: 'GET', path: '/api/runs/:id', need: 'viewer', check: readableRun },
  { method: 'GET', path: '/api/runs/:id/*', need: 'viewer', check: readableRun },

  // Reading: everything else, for everyone signed in (secrets are above).
  { method: 'GET', path: '/api/*', need: 'viewer' },
  { method: 'GET', path: '/ws', need: 'viewer' },
]

export interface CompiledRule extends GuardRule {
  re: RegExp
  names: string[]
}

/** Compiles a guard table for `matchRule`. */
export function compileRules(rules: GuardRule[]): CompiledRule[] {
  return rules.map((r) => {
    const names: string[] = []
    const body = r.path
      .split('/')
      .map((seg) => {
        if (seg === '*') return '.*'
        if (seg.startsWith(':')) {
          names.push(seg.slice(1))
          return '([^/]+)'
        }
        return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      })
      .join('/')
    return { ...r, re: new RegExp(`^${body}$`), names }
  })
}

/** The matching rule and its path parameters. `null` means the path isn't an API path (the web UI: public). */
export function matchRule(
  rules: CompiledRule[],
  method: string,
  path: string,
): { rule: GuardRule; params: Record<string, string> } | null {
  const m = method === 'HEAD' ? 'GET' : method
  for (const r of rules) {
    if (r.method !== '*' && r.method !== m) continue
    const hit = r.re.exec(path)
    if (!hit) continue
    const params: Record<string, string> = {}
    r.names.forEach((n, i) => {
      params[n] = decodeURIComponent(hit[i + 1]!)
    })
    return { rule: r, params }
  }
  if (path.startsWith('/api/') || path === '/ws')
    return { rule: { method: m, path, need: m === 'GET' ? 'viewer' : 'admin' }, params: {} }
  return null
}

// ── Credentials ─────────────────────────────────────────────────────────────

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

export interface GuardOptions {
  rules?: GuardRule[]
  /** Failed credential checks per client address per minute before it gets 429s. Default 30. */
  maxFailures?: number
}

/**
 * The client's address: the socket's, or behind the `TRUST_PROXY` proxies the right-most `x-forwarded-for` entry
 * that isn't one of them (src/http/client-address.ts). Never the leftmost, which the client writes.
 */
export function clientAddress(c: Context, trustProxy: TrustProxy): string {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined
  return resolveClientAddress(
    env?.incoming?.socket?.remoteAddress,
    { forwardedFor: c.req.header('x-forwarded-for'), realIp: c.req.header('x-real-ip') },
    trustProxy,
    'local',
  )
}

/** Whether cookies should be `Secure` for this request. */
export function secureCookies(c: Context, s: Services): boolean {
  const mode = s.config.COOKIE_SECURE
  if (mode === 'true') return true
  if (mode === 'false') return false
  if (s.config.PUBLIC_URL) return s.config.PUBLIC_URL.startsWith('https:')
  if (new URL(c.req.url).protocol === 'https:') return true
  return !!s.config.TRUST_PROXY && c.req.header('x-forwarded-proto') === 'https'
}

/** Sets the session and CSRF cookies. */
export function setSessionCookies(c: Context, s: Services, sessionId: string, maxAgeS: number) {
  const secure = secureCookies(c, s)
  setCookie(c, SESSION_COOKIE, sessionId, { httpOnly: true, secure, sameSite: 'Lax', path: '/', maxAge: maxAgeS })
  const csrf = getCookie(c, CSRF_COOKIE) || randomToken()
  setCookie(c, CSRF_COOKIE, csrf, { httpOnly: false, secure, sameSite: 'Lax', path: '/', maxAge: maxAgeS })
}

export function clearSessionCookies(c: Context, s: Services) {
  const secure = secureCookies(c, s)
  for (const name of [SESSION_COOKIE, CSRF_COOKIE])
    setCookie(c, name, '', { httpOnly: name === SESSION_COOKIE, secure, sameSite: 'Lax', path: '/', maxAge: 0 })
}

function randomToken() {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString('base64url')
}

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/** The bearer token of a request, if any. */
export const bearerOf = (c: Context): string | null => {
  const m = /^Bearer\s+(.+)$/i.exec(c.req.header('authorization') ?? '')
  return m ? m[1]!.trim() : null
}

/**
 * The origin a cookie-authenticated unsafe request must come from: `PUBLIC_URL`, or the request's
 * own host (same-origin). The second keeps the UI working when `PUBLIC_URL` names another address
 * (a wrong tunnel, a second hostname): a cross-site page's origin never matches the harness's host,
 * previews run on another port or domain, and a rebound hostname never gets the harness's cookie.
 */
function originAllowed(c: Context, s: Services, origin: string): boolean {
  let o: URL
  try {
    o = new URL(origin)
  } catch {
    return false
  }
  if (s.config.PUBLIC_URL && o.origin === new URL(s.config.PUBLIC_URL).origin) return true
  const host = c.req.header('host') ?? new URL(c.req.url).host
  return o.host === host
}

/**
 * CSRF protection for cookie-authenticated unsafe requests: the `Origin`
 * header must match the public origin, or the `x-mp-csrf` header must repeat
 * the `mp_csrf` cookie. WebSocket upgrades must come from the public origin
 * (browsers always send `Origin` there).
 */
export function checkCsrf(c: Context, s: Services): void {
  const origin = c.req.header('origin')
  const upgrade = c.req.header('upgrade')?.toLowerCase() === 'websocket'
  if (upgrade) {
    if (origin && !originAllowed(c, s, origin)) throw new DeniedError('cross-site WebSocket refused')
    return
  }
  if (SAFE_METHODS.has(c.req.method)) return
  if (origin && origin !== 'null' && originAllowed(c, s, origin)) return
  const cookie = getCookie(c, CSRF_COOKIE)
  const header = c.req.header(CSRF_HEADER)
  if (cookie && header && safeEqual(cookie, header)) return
  throw new DeniedError('cross-site request refused (send it from the web UI, or use a bearer token)')
}

/**
 * The principal of a contact, with their current access. A guest sign-in (`guest`) of someone without an
 * access is a guest; anything else of someone without one (a token, a session from before an admin took their
 * access away) is nobody.
 */
async function principalFor(s: Services, contactId: string, via: Principal['via'], guest = false): Promise<Principal | null> {
  const contact = (await s.directory.contacts.get(contactId)) as StoredRecord<ContactData> | null
  const access: Level | null = accessOf(contact) ?? (guest && guestable(contact) ? 'guest' : null)
  if (!contact || !access) return null
  return {
    contactId,
    name: contact.data.name,
    ...(contact.data.email ? { email: contact.data.email } : {}),
    access,
    via,
  }
}

/**
 * Requests this process makes to its own API on behalf of a person (the dashboard assistant,
 * src/assistant): the `Request` object itself is the credential, so nothing outside the process
 * can claim one. The person's access is read fresh, as for a token.
 */
const IN_PROCESS = new WeakMap<Request, { contactId: string; refuse?: (method: string, path: string) => string | null }>()

/**
 * Marks a request this process builds as made by `contactId` (with their current access, never more). `refuse` says
 * why a route is closed to the caller (the assistant's blocked routes); the guard asks it with the path as routed,
 * after decoding, so no spelling of a path gets past it.
 */
export function asContact(req: Request, contactId: string, refuse?: (method: string, path: string) => string | null): Request {
  IN_PROCESS.set(req, { contactId, ...(refuse ? { refuse } : {}) })
  return req
}

/**
 * The principal behind a request's credentials: `Authorization: Bearer <api token>`,
 * or the `mp_session` cookie (rotated and re-set when due). Null when there are none
 * or they don't check out.
 */
export async function authenticate(c: Context, s: Services): Promise<Principal | null> {
  const inProcess = IN_PROCESS.get(c.req.raw)
  if (inProcess) return principalFor(s, inProcess.contactId, 'token')
  const bearer = bearerOf(c)
  if (bearer) {
    const contactId = await contactForToken(s.records, bearer)
    return contactId ? principalFor(s, contactId, 'token') : null
  }
  const cookie = getCookie(c, SESSION_COOKIE)
  if (!cookie) return null
  const session = await resolveAuthSession(s, cookie)
  if (!session) return null
  const p = await principalFor(s, session.contactId, 'session', session.guest === true)
  if (p && session.rotated) setSessionCookies(c, s, session.rotated, Math.floor(SESSION_TTL_MS / 1000))
  return p
}

/**
 * The signed-in principal on any route, public ones included (the guard doesn't look at credentials there):
 * for routes under `/auth/handoff/` and the like, which send someone without a sign-in to sign in first.
 */
export async function signedIn(c: Context, s: Services): Promise<Principal | null> {
  const p = maybePrincipal(c)
  if (p) return p
  const found = await authenticate(c, s)
  if (found) c.set(PRINCIPAL as never, found as never)
  return found
}

/**
 * The one place access is enforced: resolves who is calling, refuses
 * cross-site cookie requests, and checks the route's rule in `GUARD_RULES`.
 * Public paths (sign-in, health, webhooks, MCP, metrics and the web UI) pass
 * through, with the principal set when credentials came along.
 */
export function guard(s: Services, opts: GuardOptions = {}): MiddlewareHandler {
  const rules = compileRules(opts.rules ?? GUARD_RULES)
  const failures = new RateLimiter(opts.maxFailures ?? 30, 60_000, () => s.clock.now())
  return async (c, next) => {
    const why = IN_PROCESS.get(c.req.raw)?.refuse?.(c.req.method, c.req.path)
    if (why) throw new DeniedError(`not available here: ${why}`)
    const hit = matchRule(rules, c.req.method, c.req.path)
    const need = hit ? (typeof hit.rule.need === 'function' ? hit.rule.need(hit.params) : hit.rule.need) : 'public'
    const hasCredentials = IN_PROCESS.has(c.req.raw) || !!bearerOf(c) || !!getCookie(c, SESSION_COOKIE)
    // Public routes don't look at credentials (the web UI, sign-in, webhooks and /mcp, which checks its own),
    // except /metrics, which admins may read.
    if (hasCredentials && (need !== 'public' || c.req.path === '/metrics')) {
      const addr = clientAddress(c, s.config.TRUST_PROXY)
      if (failures.blocked(addr)) {
        c.header('retry-after', String(failures.retryAfter(addr)))
        throw new LimitError('too many failed sign-in attempts, try again in a minute')
      }
      const p = await authenticate(c, s)
      if (p) {
        if (p.via === 'session') checkCsrf(c, s)
        c.set(PRINCIPAL as never, p as never)
      } else if (need !== 'public') {
        failures.hit(addr)
        throw new UnauthorizedError('your sign-in has expired or the token is not valid')
      }
    }
    if (need === 'public') return next()
    const p = maybePrincipal(c)
    if (!p) throw new UnauthorizedError()
    if (!atLeast(p.access, need))
      throw new DeniedError(
        p.access === 'guest'
          ? 'guests open only what was shared with them: ask an admin for an access to see more'
          : `${need === 'admin' ? 'admins' : 'members'} only: you are signed in as a ${p.access}`,
      )
    if (hit?.rule.check) await hit.rule.check({ c, principal: p, params: hit.params, s })
    return next()
  }
}
