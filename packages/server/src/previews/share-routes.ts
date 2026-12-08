import type * as Api from '@mp/api'
import { DESKTOP_PORTS, type EnvInfo } from '@mp/containers'
import { DeniedError, NotFoundError } from '@mp/core'
import type { ContactData } from '@mp/directory'
import type { Session } from '@mp/sessions'
import type { StoredRecord } from '@mp/store'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { accessOf, atLeast } from '../auth/access.ts'
import { type Principal, authenticate, clientAddress, principalOf, viewerOf } from '../auth/guard.ts'
import { RateLimiter } from '../auth/rate-limit.ts'
import { ChatVisibility, type Viewer } from '../auth/visibility.ts'
import { mayOpenShared } from '../auth/shared.ts'
import { mayControlEnv } from '../environments/access.ts'
import { mayOpenAsSlackChannelMember } from '../integrations/slack-members.ts'
import { noticePage, statusNotice, wantsPage } from '../http/notice-page.ts'
import { jsonBody } from '../http/util.ts'
import type { Services } from '../services.ts'
import { parseDesktopPath } from './desktop.ts'
import { HARNESS_OPEN_PATH, PREVIEW_SHARE_PATH, safeLocalPath } from './proxy.ts'
import type { PreviewShareRecord, PreviewShares } from './shares.ts'
import type { PreviewScope } from './tokens.ts'

/** Openings of public share links per client address per minute, on the harness. */
const PUBLIC_OPEN_LIMIT = 60

/** A way to sign in, offered to someone bounced from a preview without a sign-in (e.g. "Sign in with Slack"). */
export interface SignInLink {
  label: string
  href: string
}

export interface ShareRoutesOptions {
  /** Whether previews can be served at all, and why not. */
  enabled: boolean
  reasonOff: string | null
  /** Mints a preview token for a scope, for the request's host (src/previews/index.ts). */
  mint(c: Context, scope: PreviewScope): { url: string; origin: string }
  /** The origin of a preview, for the request's host. */
  originOf(c: Context, scope: { envId: string; port: number }): string
  /**
   * The ways to sign in offered on the page someone without a sign-in lands on (the bounce, a share link): after
   * signing in they come back to `next`. Default: the harness's own sign-in. Other providers add theirs here.
   */
  signInLinks?: (next: string) => SignInLink[]
}

/** Who someone is, as a share's audience sees them. */
interface ShareViewer {
  contactId: string
  admin: boolean
}

const envOf = (s: Session): { id: string; expose?: number[] } | null => {
  const e = s.data.meta?.env as unknown as { id?: unknown; expose?: unknown } | undefined
  return e && typeof e === 'object' && typeof e.id === 'string'
    ? { id: e.id, ...(Array.isArray(e.expose) ? { expose: e.expose.filter((p): p is number => Number.isInteger(p)) } : {}) }
    : null
}

/**
 * Whether a signed-in person is in a share's audience: `company` everyone signed in, `session` whoever may read the
 * session, `slack_channel` the members of that Slack channel now, `people` the listed people still on it (and whoever
 * shared it), `public` anyone.
 */
export async function inAudience(s: Services, share: PreviewShareRecord, who: ShareViewer): Promise<boolean> {
  switch (share.data.audience) {
    case 'company':
    case 'public':
      return true
    case 'people':
      return s.previewShares.hasPerson(share, who.contactId) || share.data.createdBy === `contact:${who.contactId}`
    case 'slack_channel':
      // Members of that Slack channel now, as the sharing employee's bot sees them (cached at most 5 minutes).
      return (
        !!share.data.slackChannel &&
        (await mayOpenShared(
          s,
          { contactId: who.contactId, access: who.admin ? 'admin' : 'member' },
          { slackChannels: [share.data.slackChannel] },
          {
            slackChannelMember: (contactId, channel) => mayOpenAsSlackChannelMember(s, contactId, channel, share.data.employeeId),
          },
        ))
      )
    case 'session': {
      const session = await s.sessions.get(share.data.sessionId)
      return await new ChatVisibility(s).canReadSession({ contactId: who.contactId, admin: who.admin } as Viewer, session)
    }
    default:
      return false
  }
}

/** Whether someone may revoke a share and see its keys: admins, whoever shared it, the session's requesters. */
async function mayManage(s: Services, p: Principal, share: PreviewShareRecord): Promise<boolean> {
  if (p.access === 'admin') return true
  if (share.data.createdBy === `contact:${p.contactId}`) return true
  return mayControlEnv(s, p, await s.sessions.get(share.data.sessionId))
}

/** A person who works here, whatever their harness access (a personal link needs no sign-in). */
const isPerson = (c: StoredRecord<ContactData> | null) =>
  !!c && c.data.kind === 'person' && !c.data.deactivatedAt && c.data.status !== 'left'

type Opened = { ok: true; envId: string; port: number } | { ok: false; status: number; message: string }

/**
 * What the preview listener asks about shares (src/previews/proxy.ts): whether a share grant still lets its viewer in,
 * and a public share's key or a person's own link exchanged for that preview's cookie.
 */
export function shareChecks(s: Services) {
  const shares = s.previewShares
  return {
    async shareAllows(grant: PreviewScope): Promise<boolean> {
      if (!grant.shareId) return false
      const share = await shares.get(grant.shareId)
      if (!share || share.data.envId !== grant.envId || share.data.port !== grant.port) return false
      if (await shares.unavailable(share)) return false
      if (grant.contactId.startsWith('share:')) return share.data.audience === 'public' && grant.contactId === `share:${share.id}`
      const contact = (await s.directory.contacts.get(grant.contactId).catch(() => null)) as StoredRecord<ContactData> | null
      // A personal link: the person still on the share is the permission, whatever their harness access.
      if (grant.link) return isPerson(contact) && shares.hasPerson(share, grant.contactId)
      const access = accessOf(contact)
      if (!access) return false
      return inAudience(s, share, { contactId: grant.contactId, admin: access === 'admin' })
    },
    async openPublicShare(id: string, key: string): Promise<Opened> {
      const share = await shares.get(id)
      // Unknown share, a share that isn't public, or a wrong key all look the same.
      if (!share || !shares.checkKey(share, key)) return { ok: false, status: 404, message: 'this link is not valid' }
      const why = await shares.unavailable(share)
      if (why) return { ok: false, status: 410, message: why }
      await shares.recordAccess(share.id, 'public', 'key')
      return { ok: true, envId: share.data.envId, port: share.data.port }
    },
    async openPersonalLink(id: string, contactId: string, key: string): Promise<Opened> {
      const share = await shares.get(id)
      const contact = (await s.directory.contacts.get(contactId).catch(() => null)) as StoredRecord<ContactData> | null
      if (!share || !isPerson(contact) || !shares.checkPersonal(share, contactId, key))
        return { ok: false, status: 404, message: 'this link is not valid (or it was taken back): ask for a new one' }
      const why = await shares.unavailable(share)
      if (why) return { ok: false, status: 410, message: `${why}: ask for a new link` }
      await shares.recordAccess(share.id, `contact:${contactId}`, 'link')
      return { ok: true, envId: share.data.envId, port: share.data.port }
    },
  }
}

/**
 * Shares of a port and the preview bounce (docs/spec.md "Live previews", "Sharing a port"):
 * - `GET /previews/open?env=&port=&path=`: where the preview origin sends a viewer without a valid cookie. Signed in
 *   and allowed (they may read the session, or a live share's audience has them): a fresh token, back to `path`.
 *   Not signed in: a page that says whom to ask for a link, with the ways to sign in.
 * - `GET /p/:id[?key=]`: a share's link on the harness, the same checks; a public share's key goes to the preview
 *   origin to exchange.
 * - `GET|POST /api/sessions/:id/preview/shares`: a session's shares; share a port (members who may read it).
 * - `DELETE /api/previews/shares/:id[/people/:contactId]`: revoke, or take one person off (admins, whoever shared it,
 *   the session's requesters).
 * - `POST /api/previews/shares/:id/approve`, `GET /api/previews/shares`: admins.
 */
export function shareRoutes(s: Services, opts: ShareRoutesOptions): Hono {
  const app = new Hono()
  const shares: PreviewShares = s.previewShares
  const publicOpens = new RateLimiter(PUBLIC_OPEN_LIMIT, 60_000, () => s.clock.now())
  const visibility = new ChatVisibility(s)
  const signInLinks =
    opts.signInLinks ?? ((next: string) => [{ label: 'Sign in', href: `/login?next=${encodeURIComponent(next)}` }])

  /** A refusal: a line of text for scripts, a notice page (src/http/notice-page.ts) for a browser. */
  const notice = (c: Context, status: number, text: string) => {
    c.header('cache-control', 'no-store')
    c.header('referrer-policy', 'no-referrer')
    if (!wantsPage({ accept: c.req.header('accept'), 'sec-fetch-dest': c.req.header('sec-fetch-dest') }, c.req.method))
      return c.text(`${text}\n`, status as 400)
    return c.html(statusNotice(status, text, { actions: [{ label: 'Open vegan', href: '/' }] }), status as 400)
  }

  /** The page for someone without a sign-in: whom to ask for their own link, and the ways to sign in. */
  const askForLink = async (c: Context, employeeId: string | undefined, next: string) => {
    const name = employeeId ? (await s.directory.employees.get(employeeId).catch(() => null))?.data.name : undefined
    const links = signInLinks(next)
    c.header('cache-control', 'no-store')
    c.header('referrer-policy', 'no-referrer')
    return c.html(
      noticePage({
        title: 'This preview is private',
        tone: 'info',
        body: [
          `Ask ${name ?? 'the employee who sent it'} in Slack for your link. It opens the app for you, no sign-in needed.`,
          ...(links.length ? ['Have an account here? Sign in and it opens right away.'] : []),
        ],
        actions: links.map((l, i) => ({ label: l.label, href: l.href, primary: i === 0 })),
      }),
      401,
    )
  }

  /** The environment behind an id from a preview host (lowercased there), and the session that runs it. */
  const findEnv = async (env: string): Promise<{ info: EnvInfo; session: Session } | null> => {
    const runtime = s.containers
    if (!runtime) return null
    let info = await runtime.getEnv(env).catch(() => null)
    if (!info) info = (await runtime.listEnvs().catch(() => [])).find((e) => e.id.toLowerCase() === env.toLowerCase()) ?? null
    if (!info) return null
    const sessionId = info.labels['mp.session']
    const session = sessionId ? await s.sessions.get(sessionId) : null
    if (!session || envOf(session)?.id !== info.id) return null
    return { info, session }
  }

  app.get(HARNESS_OPEN_PATH, async (c) => {
    if (!opts.enabled) return notice(c, 503, `Live previews are off here: ${opts.reasonOff}`)
    const env = c.req.query('env') ?? ''
    const port = Number(c.req.query('port'))
    const path = safeLocalPath(c.req.query('path') ?? '/')
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(env) || !Number.isInteger(port) || port < 1 || port > 65535 || !path)
      return notice(c, 400, 'Not a preview link.')
    const found = await findEnv(env)
    const p = await authenticate(c, s)
    const here = new URL(c.req.url)
    if (!p) return askForLink(c, found?.session.data.employeeId, `${here.pathname}${here.search}`)
    if (!found) return notice(c, 404, 'This preview has ended: its environment is gone.')
    const { info, session } = found
    const viewer = viewerOf(p)
    const readable = await visibility.canReadSession(viewer, session)
    const desk = parseDesktopPath(new URL(path, 'http://x').pathname)
    if (desk) {
      // A desktop's page: the view port for whoever may read the session; control for admins and its requesters.
      if (desk.envId.toLowerCase() !== info.id.toLowerCase() || desk.port !== port || !info.desktop || !readable)
        return notice(c, 403, "You don't have access to this desktop.")
      if (!atLeast(p.access, 'member')) return notice(c, 403, 'Desktops are for members.')
      const control = port === DESKTOP_PORTS.control && (await mayControlEnv(s, p, session))
      const t = opts.mint(c, {
        envId: info.id,
        port: control ? DESKTOP_PORTS.control : DESKTOP_PORTS.view,
        contactId: p.contactId,
        desktop: true,
      })
      return c.redirect(`${t.url}${/[?&]thumbnail=1/.test(path) ? '&thumbnail=1' : ''}`, 302)
    }
    if (!(envOf(session)?.expose ?? []).includes(port)) return notice(c, 404, 'That port is not shared by this environment.')
    let scope: PreviewScope | null =
      readable && atLeast(p.access, 'member') ? { envId: info.id, port, contactId: p.contactId } : null
    if (!scope) {
      // Not on their own: a live share of this port whose audience has them.
      for (const r of await shares.forSession(session.id)) {
        if (r.data.envId !== info.id || r.data.port !== port || shares.status(r) !== 'active') continue
        if (!(await inAudience(s, r, { contactId: p.contactId, admin: p.access === 'admin' }))) continue
        if (await shares.unavailable(r)) continue
        scope = { envId: info.id, port, contactId: p.contactId, shareId: r.id }
        await shares.recordAccess(r.id, `contact:${p.contactId}`, 'signed-in')
        break
      }
    }
    if (!scope) return notice(c, 403, `You don't have access to this preview. Ask whoever sent it to share it with you.`)
    const t = opts.mint(c, scope)
    c.header('cache-control', 'no-store')
    c.header('referrer-policy', 'no-referrer')
    return c.redirect(`${t.url}&next=${encodeURIComponent(path)}`, 302)
  })

  app.get('/p/:id', async (c) => {
    const share = await shares.get(c.req.param('id'))
    if (!share) return notice(c, 404, 'This link does not exist.')
    if (!opts.enabled) return notice(c, 503, `Live previews are off here: ${opts.reasonOff}`)
    const key = c.req.query('key')
    if (share.data.audience === 'public' && key) {
      const addr = clientAddress(c, s.config.TRUST_PROXY)
      if (!publicOpens.hit(addr)) {
        c.header('retry-after', '60')
        return notice(c, 429, 'Too many tries: wait a minute.')
      }
      if (!shares.checkKey(share, key)) return notice(c, 404, 'This link is not valid.')
      const why = await shares.unavailable(share)
      if (why) return notice(c, 410, `${why[0]!.toUpperCase()}${why.slice(1)}.`)
      // The preview origin exchanges the key for a cookie of its own (src/previews/proxy.ts); the harness's never goes there.
      const origin = opts.originOf(c, { envId: share.data.envId, port: share.data.port })
      return c.redirect(`${origin}${PREVIEW_SHARE_PATH}?id=${encodeURIComponent(share.id)}&key=${encodeURIComponent(key)}`, 302)
    }
    const p = await authenticate(c, s)
    if (!p) return askForLink(c, share.data.employeeId, `/p/${share.id}`)
    if (!(await inAudience(s, share, { contactId: p.contactId, admin: p.access === 'admin' })))
      return notice(c, 403, 'This link is not shared with you. Ask whoever sent it.')
    const why = await shares.unavailable(share)
    if (why) return notice(c, 410, `${why[0]!.toUpperCase()}${why.slice(1)}.`)
    const t = opts.mint(c, { envId: share.data.envId, port: share.data.port, contactId: p.contactId, shareId: share.id })
    await shares.recordAccess(share.id, `contact:${p.contactId}`, 'signed-in')
    c.header('cache-control', 'no-store')
    c.header('referrer-policy', 'no-referrer')
    return c.redirect(t.url, 302)
  })

  const views = async (p: Principal, list: PreviewShareRecord[]): Promise<Api.PreviewShare[]> => {
    const names = new Map<string, string>()
    const out: Api.PreviewShare[] = []
    for (const r of list) {
      const v = shares.view(r, { withKey: await mayManage(s, p, r) }) as Api.PreviewShare
      if (v.personal)
        for (const x of v.personal) {
          if (!names.has(x.contactId))
            names.set(x.contactId, (await s.directory.contacts.get(x.contactId).catch(() => null))?.data.name ?? x.contactId)
          x.name = names.get(x.contactId)!
        }
      out.push(v)
    }
    return out
  }

  // The guard checks the session is readable (GET /api/sessions/:id/*, POST here: src/auth/guard.ts).
  app.get('/api/sessions/:id/preview/shares', async (c) => {
    const session = await s.sessions.require(c.req.param('id'))
    return c.json(await views(principalOf(c), await shares.forSession(session.id)))
  })

  app.post('/api/sessions/:id/preview/shares', async (c) => {
    const p = principalOf(c)
    const session = await s.sessions.require(c.req.param('id'))
    const body = await jsonBody<{
      port?: unknown
      audience?: unknown
      people?: unknown
      slackChannel?: unknown
      expiresIn?: unknown
    }>(c)
    const r = await shares.create({
      sessionId: session.id,
      port: Number(body.port),
      audience: body.audience,
      people: body.people,
      slackChannel: body.slackChannel,
      expiresIn: body.expiresIn,
      by: { kind: 'contact', id: p.contactId, admin: p.access === 'admin' },
    })
    return c.json((await views(p, [r]))[0]!, 201)
  })

  /** A share the person may manage (404 when they may not even read its session). */
  const managed = async (c: Context) => {
    const p = principalOf(c)
    const share = await shares.get(c.req.param('id') ?? '')
    const session = share ? await s.sessions.get(share.data.sessionId) : null
    if (!share || !(await visibility.canReadSession(viewerOf(p), session)))
      throw new NotFoundError('share', c.req.param('id') ?? '')
    if (!(await mayManage(s, p, share)))
      throw new DeniedError("only admins, whoever shared it and the people the session's work is for can revoke a share")
    return { p, share }
  }

  app.delete('/api/previews/shares/:id', async (c) => {
    const { p, share } = await managed(c)
    return c.json((await views(p, [await shares.revoke(share.id, `contact:${p.contactId}`)]))[0]!)
  })

  app.delete('/api/previews/shares/:id/people/:contactId', async (c) => {
    const { p, share } = await managed(c)
    const r = await shares.revokePerson(share.id, c.req.param('contactId'), `contact:${p.contactId}`)
    return c.json((await views(p, [r]))[0]!)
  })

  app.post('/api/previews/shares/:id/approve', async (c) => {
    const p = principalOf(c)
    if (p.access !== 'admin') throw new DeniedError('only admins approve public shares')
    return c.json((await views(p, [await shares.approve(c.req.param('id'), p.contactId)]))[0]!)
  })

  app.get('/api/previews/shares', async (c) => {
    const p = principalOf(c)
    if (p.access !== 'admin') throw new DeniedError('only admins see every share')
    return c.json({
      publicShares: shares.publicAllowed,
      shares: await views(p, await shares.all()),
    } satisfies Api.PreviewShareList)
  })

  return app
}
