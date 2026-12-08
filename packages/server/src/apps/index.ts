import { randomBytes } from 'node:crypto'
import type * as Api from '@mp/api'
import type { App, AppRelease, AppSharing, AppViewer } from '@mp/apps'
import { DeniedError, NotFoundError } from '@mp/core'
import type { ContactData } from '@mp/directory'
import type { StoredRecord } from '@mp/store'
import type { Context, MiddlewareHandler } from 'hono'
import { Hono } from 'hono'
import { accessOf, guestable } from '../auth/access.ts'
import { authenticate, principalOf, type Principal } from '../auth/guard.ts'
import { signInUrl } from '../auth/return-to.ts'
import { ChatVisibility } from '../auth/visibility.ts'
import { artifactViewFacts } from '../artifacts/index.ts'
import { statusNotice } from '../http/notice-page.ts'
import { BadRequestError, jsonBody } from '../http/util.ts'
import type { Previews } from '../previews/index.ts'
import { safeLocalPath } from '../previews/proxy.ts'
import { PreviewSigner, deriveKey } from '../previews/tokens.ts'
import type { Services } from '../services.ts'
import { APP_AUTH_PATH, HARNESS_APP_OPEN, createAppFront } from './front.ts'

export * from './front.ts'
export { AppKeeper } from './keeper.ts'

export interface AppServing {
  /** The harness API (`/api/apps…`) and the bounce (`/apps/open`). */
  routes: Hono
  /** Mounted first on the harness: refuses requests whose Host or Origin is an app's. */
  refuse: MiddlewareHandler
  /** Whether apps have an address here (APPS_DOMAIN, and a listener to serve it). */
  served: boolean
  close(): void
}

/** The host name of an `Origin` or `Host` header. */
const hostName = (v: string) =>
  v
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, '')
    .replace(/[:/].*$/, '')
    .replace(/\.$/, '')

/** Whether a host is on the apps domain (the domain itself or any name under it). */
export const isAppsHost = (domain: string, host: string | undefined) => {
  if (!host) return false
  const h = hostName(host)
  return h === domain || h.endsWith(`.${domain}`)
}

/**
 * Apps on the harness and on their own origins (docs/spec.md "Apps"). The harness only mints short-lived tokens for
 * signed-in people an app is shared with; the app itself is served by the preview listener at `<name>.<APPS_DOMAIN>`
 * (src/apps/front.ts), never on the harness's origin.
 */
export function createAppServing(s: Services, previews: Previews): AppServing {
  const config = s.config
  const apps = s.apps
  const domain = config.APPS_DOMAIN?.toLowerCase()
  const log = s.logger.child({ component: 'apps' })
  const signer = new PreviewSigner({
    secretsKey: deriveKey(config.SECRETS_KEY ?? randomBytes(32).toString('hex'), 'apps').toString('hex'),
    now: () => s.clock.now(),
  })
  const facts = artifactViewFacts(s)
  const visibility = new ChatVisibility(s)
  const harnessOrigin = config.PUBLIC_URL ? new URL(config.PUBLIC_URL).origin : null
  if (domain && harnessOrigin && isAppsHost(domain, new URL(harnessOrigin).hostname))
    throw new Error(`APPS_DOMAIN (${domain}) must not contain the harness's own host (PUBLIC_URL): apps would share its origin`)
  const served = !!domain && previews.listenerAvailable
  if (domain && !previews.listenerAvailable) log.warn('APPS_DOMAIN is set but the preview listener is off (PREVIEW_PORT is 0)')

  const front =
    served && domain
      ? createAppFront({
          apps,
          domain,
          signer,
          directory: s.directory,
          facts,
          bus: s.bus,
          logger: log,
          now: () => s.clock.now(),
          harnessOrigin,
          secure: (req) => previews.secure(req),
          hostOf: (req) => previews.hostOf(req),
        })
      : null
  if (front) previews.mountHost(front)

  const refuse: MiddlewareHandler = async (c, next) => {
    if (domain) {
      const host = c.req.header('host') ?? new URL(c.req.url).host
      if (isAppsHost(domain, host)) throw new DeniedError('this is an app origin: the harness does not answer here')
      const origin = c.req.header('origin')
      if (origin && origin !== 'null' && isAppsHost(domain, origin))
        throw new DeniedError('requests from app origins are refused')
    }
    return next()
  }

  // ── Who someone is ───────────────────────────────────────────────────────
  const viewerOf = async (p: Pick<Principal, 'contactId' | 'access'>): Promise<AppViewer> => ({
    contactId: p.contactId,
    admin: p.access === 'admin',
    also: (await visibility.selfAndAgents(p.contactId)).filter((id) => id !== p.contactId),
  })
  const actorOf = (p: Principal) => ({ ref: { kind: 'contact', id: p.contactId }, admin: p.access === 'admin' })

  /** The app, when the viewer may see it; 404 otherwise (its existence is private too). */
  const visible = async (id: string, v: AppViewer) => {
    const a = await apps.byName(id)
    if (!a || !(await apps.canView(a, v, facts))) throw new NotFoundError('app', id)
    return a
  }
  const managed = async (c: Context) => {
    const p = principalOf(c)
    const v = await viewerOf(p)
    const a = await visible(c.req.param('id') ?? '', v)
    if (!apps.canManage(a, v)) throw new DeniedError('only its owner and admins change an app')
    return { p, v, a }
  }

  // ── Views ────────────────────────────────────────────────────────────────
  const names = new Map<string, Promise<string | undefined>>()
  const nameOf = (kind: string, id: string): Promise<string | undefined> => {
    const key = `${kind}:${id}`
    let p = names.get(key)
    if (!p) {
      p = (async () => {
        if (kind === 'contact') return (await s.directory.contacts.get(id))?.data.name
        if (kind === 'employee') return (await s.directory.employees.get(id))?.data.name
        if (kind === 'project') return (await s.directory.projects.get(id))?.data.name
        if (kind === 'channel') {
          const ch = await s.chat.getChannel(id)
          return ch ? (ch.data.dm ? 'a direct message' : `#${ch.data.name}`) : undefined
        }
        return undefined
      })().catch(() => undefined)
      names.set(key, p)
      if (names.size > 2000) names.clear()
    }
    return p
  }

  const accessSummary = async (a: App): Promise<Api.AppAccessSummary> => {
    const sh = a.data.sharing
    if (apps.isPublic(a)) return { level: 'public', label: 'Anyone with the link' }
    if (sh.company) return { level: 'company', label: 'Everyone signed in' }
    const requester = a.data.ownerContactId ? await nameOf('contact', a.data.ownerContactId) : undefined
    const parts: string[] = []
    if (sh.contacts.length) parts.push(sh.contacts.length === 1 ? '1 person' : `${sh.contacts.length} people`)
    for (const ch of sh.channels.slice(0, 2)) parts.push((await nameOf('channel', ch)) ?? 'a channel')
    const slack = sh.slackChannels ?? []
    if (slack.length) parts.push(slack.length === 1 ? 'a Slack channel' : `${slack.length} Slack channels`)
    if (!parts.length) return { level: 'private', label: requester ? `${requester} and admins` : 'Admins only' }
    return { level: 'shared', label: `${requester ? `${requester}, ` : ''}${parts.join(', ')}` }
  }

  /** Its picture (src/thumbnails), when one was taken and thumbnails are on. */
  const thumbnailOf = async (a: App): Promise<{ thumbnailUrl?: string }> => {
    if (!(await s.features.enabled('thumbnails').catch(() => false))) return {}
    const img = (await s.thumbnails.get({ kind: 'app', id: a.id }))?.data.image
    return img ? { thumbnailUrl: `/api/apps/${encodeURIComponent(a.id)}/thumbnail?v=${img.version}` } : {}
  }

  const summary = async (a: App): Promise<Api.AppSummary> => {
    const d = a.data
    const ownerName = d.ownerContactId ? await nameOf('contact', d.ownerContactId) : undefined
    const projectName = d.projectId ? await nameOf('project', d.projectId) : undefined
    const last = apps.lastRequest(a)
    return {
      id: a.id,
      name: d.name,
      ...(d.description ? { description: d.description } : {}),
      status: d.status,
      ...(d.statusReason ? { statusReason: d.statusReason } : {}),
      url: apps.url(a),
      ...(d.ownerContactId ? { ownerContactId: d.ownerContactId, ownerName: ownerName ?? d.ownerContactId } : {}),
      maintainers: await Promise.all(d.maintainers.map(async (id) => ({ id, name: (await nameOf('employee', id)) ?? id }))),
      ...(d.projectId ? { projectId: d.projectId, projectName: projectName ?? d.projectId } : {}),
      ...(d.deployBranch ? { deployBranch: d.deployBranch } : {}),
      ...(d.deployQueued ? { deployQueued: { commit: d.deployQueued.commit, at: d.deployQueued.at } } : {}),
      ...(d.currentVersion ? { currentVersion: d.currentVersion } : {}),
      version: d.version,
      ...(last ? { lastRequestAt: last } : {}),
      ...(d.startedAt && d.envId ? { startedAt: d.startedAt } : {}),
      alwaysOn: d.alwaysOn,
      idleMinutes: d.idleMinutes,
      access: await accessSummary(a),
      ...(await thumbnailOf(a)),
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
    }
  }

  const releaseView = async (r: AppRelease): Promise<Api.AppReleaseView> => {
    const d = r.data
    const by = await nameOf(d.createdBy.kind, d.createdBy.id)
    return {
      id: r.id,
      version: d.version,
      status: d.status,
      source: d.source,
      ...(d.commit ? { commit: d.commit } : {}),
      ...(d.commitSubject ? { commitSubject: d.commitSubject } : {}),
      ...(d.commitAuthor ? { commitAuthor: d.commitAuthor } : {}),
      ...(d.snapshot ? { snapshot: d.snapshot } : {}),
      ...(d.files !== undefined ? { files: d.files } : {}),
      ...(d.size !== undefined ? { size: d.size } : {}),
      ...(d.image ? { image: d.image } : {}),
      ...(d.dockerfile ? { dockerfile: d.dockerfile } : {}),
      start: d.start,
      port: d.port,
      ...(d.healthPath ? { healthPath: d.healthPath } : {}),
      ...(d.error ? { error: d.error } : {}),
      ...(d.rollbackOf ? { rollbackOf: d.rollbackOf } : {}),
      ...(d.trigger
        ? {
            trigger: {
              kind: d.trigger.kind,
              branch: d.trigger.branch,
              ...(d.trigger.actor ? { actor: d.trigger.actor } : {}),
            },
          }
        : {}),
      createdBy: { kind: d.createdBy.kind, id: d.createdBy.id, ...(by ? { name: by } : {}) },
      createdAt: d.createdAt,
      ...(d.readyAt ? { readyAt: d.readyAt } : {}),
    }
  }

  const detail = async (a: App, v: AppViewer): Promise<Api.AppDetail> => {
    const d = a.data
    return {
      ...(await summary(a)),
      source: d.source,
      ...(d.image ? { image: d.image } : {}),
      ...(d.profile ? { profile: d.profile } : {}),
      ...(d.dockerfile ? { dockerfile: d.dockerfile } : {}),
      start: d.start,
      port: d.port,
      ...(d.healthPath ? { healthPath: d.healthPath } : {}),
      env: d.env,
      secrets: d.secrets,
      configSecrets: await Promise.all(
        Object.entries(d.configSecrets ?? {})
          .sort(([x], [y]) => x.localeCompare(y))
          .map(async ([name, v]) => {
            const setBy = await nameOf(v.setBy.kind, v.setBy.id)
            const allowedBy = v.allowedBy ? await nameOf(v.allowedBy.kind, v.allowedBy.id) : undefined
            return {
              name,
              status: v.status,
              setBy: { kind: v.setBy.kind, id: v.setBy.id, ...(setBy ? { name: setBy } : {}) },
              setAt: v.setAt,
              ...(v.from ? { from: v.from } : {}),
              ...(v.allowedBy
                ? { allowedBy: { kind: v.allowedBy.kind, id: v.allowedBy.id, ...(allowedBy ? { name: allowedBy } : {}) } }
                : {}),
              ...(v.allowedAt ? { allowedAt: v.allowedAt } : {}),
            }
          }),
      ),
      limits: d.limits,
      network: d.network,
      ...(d.envId ? { envId: d.envId } : {}),
      releases: await Promise.all((await apps.releases(a.id)).slice(0, 50).map(releaseView)),
      sharing: {
        contacts: await Promise.all(d.sharing.contacts.map(async (id) => ({ id, name: (await nameOf('contact', id)) ?? id }))),
        channels: await Promise.all(d.sharing.channels.map(async (id) => ({ id, name: (await nameOf('channel', id)) ?? id }))),
        ...(d.sharing.slackChannels?.length ? { slackChannels: d.sharing.slackChannels.map((id) => ({ id })) } : {}),
        company: d.sharing.company,
      },
      public: {
        enabled: apps.config.publicApps,
        ...(d.public?.requestedAt ? { requestedAt: d.public.requestedAt } : {}),
        ...(d.public?.approvedAt ? { approvedAt: d.public.approvedAt } : {}),
      },
      canManage: apps.canManage(a, v),
      canAdmin: !!v.admin,
    }
  }

  // ── Routes ───────────────────────────────────────────────────────────────
  const routes = new Hono()

  const notice = (c: Context, status: number, body: string) => {
    c.header('cache-control', 'no-store')
    c.header('referrer-policy', 'no-referrer')
    return c.html(statusNotice(status, body, { actions: [{ label: 'Open vegan', href: '/apps' }] }), status as 400)
  }

  // Where an app origin sends someone without a cookie: signed in (Google, or Slack when that's how the app was shared)
  // and allowed, a fresh token and back to the same path on the app.
  routes.get(HARNESS_APP_OPEN, async (c) => {
    const name = c.req.query('app') ?? ''
    const path = safeLocalPath(c.req.query('path') ?? '/')
    if (!domain || !front)
      return notice(c, 503, 'Apps have no address on this server yet: an admin sets up an apps domain (APPS_DOMAIN).')
    if (!/^[a-z0-9-]{1,63}$/.test(name) || !path) return notice(c, 400, 'Not an app link.')
    const app = await apps.byName(name)
    const p = await authenticate(c, s)
    if (!p) {
      const here = new URL(c.req.url)
      const slackOnly =
        !!app?.data.sharing.slackChannels?.length && !app.data.sharing.channels.length && !app.data.sharing.contacts.length
      return c.redirect(signInUrl(`${here.pathname}${here.search}`, { provider: slackOnly ? 'slack' : 'google' }), 302)
    }
    if (!app) return notice(c, 404, `There is no app called ${name}.`)
    const contact = (await s.directory.contacts.get(p.contactId).catch(() => null)) as StoredRecord<ContactData> | null
    const level = accessOf(contact) ?? (guestable(contact) ? 'guest' : null)
    if (!level || !(await apps.canView(app, await viewerOf({ contactId: p.contactId, access: level }), facts)))
      return notice(c, 403, `${app.data.name} is not shared with you. Ask the person who sent you the link.`)
    const { token } = signer.token({ envId: app.id, port: 0, contactId: p.contactId })
    const origin = apps.url(app)!.replace(/\/$/, '')
    c.header('cache-control', 'no-store')
    c.header('referrer-policy', 'no-referrer')
    return c.redirect(`${origin}${APP_AUTH_PATH}?token=${encodeURIComponent(token)}&next=${encodeURIComponent(path)}`, 302)
  })

  routes.get('/api/apps', async (c) => {
    const v = await viewerOf(principalOf(c))
    const all = await apps.list({
      ...(c.req.query('owner') ? { ownerContactId: c.req.query('owner')! } : {}),
      ...(c.req.query('maintainer') ? { maintainer: c.req.query('maintainer')! } : {}),
      ...(c.req.query('projectId') ? { projectId: c.req.query('projectId')! } : {}),
      ...(c.req.query('status') ? { status: c.req.query('status')! } : {}),
      ...(c.req.query('q') ? { text: c.req.query('q')! } : {}),
    })
    const out: Api.AppSummary[] = []
    for (const a of all) if (await apps.canView(a, v, facts)) out.push(await summary(a))
    return c.json(out)
  })

  routes.get('/api/apps/:id', async (c) => {
    const v = await viewerOf(principalOf(c))
    return c.json((await detail(await visible(c.req.param('id'), v), v)) satisfies Api.AppDetail)
  })

  // Its picture, for whoever may open it (docs/spec.md "Page thumbnails"); 404 while there is none.
  routes.get('/api/apps/:id/thumbnail', async (c) => {
    const a = await visible(c.req.param('id'), await viewerOf(principalOf(c)))
    const got = (await s.features.enabled('thumbnails')) ? await s.thumbnails.read({ kind: 'app', id: a.id }) : null
    if (!got) throw new NotFoundError('thumbnail', a.id)
    return c.body(Buffer.from(got.bytes), 200, {
      'content-type': got.image.mime,
      'content-length': String(got.bytes.length),
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      'cache-control': 'private, max-age=300',
    })
  })

  routes.get('/api/apps/:id/logs', async (c) => {
    const { a } = await managed(c)
    const version = c.req.query('version')
    const lines = c.req.query('lines')
    if (version !== undefined && !/^\d+$/.test(version)) throw new BadRequestError('version is a release number')
    const out = await apps.logs(a.id, {
      ...(version ? { version: Number(version) } : {}),
      ...(lines && /^\d+$/.test(lines) ? { lines: Number(lines) } : {}),
    })
    return c.json(out satisfies Api.AppLogs)
  })

  // A new release of what it runs (its owner and admins): the same source, fetched again (a branch moves on), or a ref.
  routes.post('/api/apps/:id/deploy', async (c) => {
    const { p, v, a } = await managed(c)
    const { ref } = await jsonBody<{ ref?: unknown }>(c)
    if (ref !== undefined && (typeof ref !== 'string' || !/^[A-Za-z0-9._/-]{1,200}$/.test(ref)))
      throw new BadRequestError('ref is a branch, tag or commit')
    const r = await apps.deploy({
      name: a.data.name,
      employeeId: a.data.runAs,
      person: { contactId: p.contactId, ...(p.access === 'admin' ? { admin: true } : {}) },
      ...(typeof ref === 'string' ? { ref } : {}),
      actor: { type: 'contact', id: p.contactId },
    })
    return c.json({ ok: r.ok, release: await releaseView(r.release), app: await detail(r.app, v) })
  })

  routes.post('/api/apps/:id/rollback', async (c) => {
    const { p, v, a } = await managed(c)
    const { version } = await jsonBody<{ version?: unknown }>(c)
    if (!Number.isInteger(version)) throw new BadRequestError('version is a release number')
    const r = await apps.rollback(a.id, version as number, actorOf(p))
    return c.json({ ok: r.ok, release: await releaseView(r.release), app: await detail(r.app, v) })
  })

  routes.post('/api/apps/:id/restart', async (c) => {
    const { p, v, a } = await managed(c)
    return c.json(await detail(await apps.restart(a.id, actorOf(p)), v))
  })

  routes.post('/api/apps/:id/sleep', async (c) => {
    const { p, v, a } = await managed(c)
    log.info('app put to sleep by hand', { appId: a.id, by: p.contactId })
    return c.json(await detail(await apps.sleep(a.id, 'put to sleep by hand'), v))
  })

  routes.put('/api/apps/:id/settings', async (c) => {
    const { p, v, a } = await managed(c)
    const body = await jsonBody<Api.AppSettingsInput>(c)
    const next = await apps.settings(
      a.id,
      {
        ...(body.description !== undefined ? { description: String(body.description) } : {}),
        ...(body.env !== undefined ? { env: body.env } : {}),
        ...(body.secrets !== undefined ? { secrets: body.secrets } : {}),
        ...(body.idleMinutes !== undefined ? { idleMinutes: body.idleMinutes } : {}),
        ...(body.alwaysOn !== undefined ? { alwaysOn: body.alwaysOn } : {}),
        ...(body.limits !== undefined ? { limits: body.limits } : {}),
        ...(body.deployBranch !== undefined ? { deployBranch: body.deployBranch } : {}),
      },
      actorOf(p),
    )
    return c.json(await detail(next, v))
  })

  // Config vars (its owner and admins): plain ones set or unset, secret ones set at once (values never come back).
  routes.put('/api/apps/:id/config', async (c) => {
    const { p, v, a } = await managed(c)
    const body = await jsonBody<Api.AppConfigInput>(c)
    const r = await apps.setConfig(
      a.id,
      {
        ...(body.set !== undefined ? { set: body.set } : {}),
        ...(body.unset !== undefined ? { unset: body.unset } : {}),
        ...(body.secret !== undefined ? { secret: body.secret } : {}),
      },
      actorOf(p),
    )
    return c.json(await detail(r.app, v))
  })

  routes.post('/api/apps/:id/config/allow', async (c) => {
    const { p, v, a } = await managed(c)
    const { name } = await jsonBody<{ name?: unknown }>(c)
    if (typeof name !== 'string' || !name) throw new BadRequestError('name is a config var')
    return c.json(await detail(await apps.allowConfig(a.id, name, actorOf(p)), v))
  })

  routes.put('/api/apps/:id/sharing', async (c) => {
    const { p, v, a } = await managed(c)
    const body = await jsonBody<{ contacts?: unknown; channels?: unknown; slackChannels?: unknown; company?: unknown }>(c)
    const list = (x: unknown, name: string) => {
      if (!Array.isArray(x) || x.some((i) => typeof i !== 'string')) throw new BadRequestError(`${name} must be a list of ids`)
      return x as string[]
    }
    const contacts = list(body.contacts ?? [], 'contacts')
    const channels = list(body.channels ?? [], 'channels')
    const slackChannels = list(body.slackChannels ?? [], 'slackChannels')
    for (const id of contacts) if (!(await s.directory.contacts.get(id))) throw new NotFoundError('contact', id)
    for (const id of channels)
      if (!(await s.chat.getChannel(id)) || !(await visibility.canSeeChannel(p.contactId, id)))
        throw new NotFoundError('channel', id)
    if (slackChannels.some((id) => !/^[CG][A-Z0-9]{2,}$/.test(id)))
      throw new BadRequestError('slackChannels are Slack channel ids')
    const next: AppSharing = {
      contacts,
      channels,
      company: body.company === true,
      ...(slackChannels.length ? { slackChannels } : {}),
    }
    return c.json(await detail(await apps.setSharing(a.id, next, actorOf(p)), v))
  })

  routes.post('/api/apps/:id/public', async (c) => {
    const p = principalOf(c)
    const v = await viewerOf(p)
    const a = await visible(c.req.param('id'), v)
    const { action } = await jsonBody<{ action?: unknown }>(c)
    let next: App
    if (action === 'request') {
      if (!apps.canManage(a, v)) throw new DeniedError('only admins and the person it was made for ask for that')
      next = await apps.requestPublic(a.id, actorOf(p))
    } else if (action === 'approve') {
      if (!v.admin) throw new DeniedError('only admins make an app public')
      next = await apps.approvePublic(a.id, p.contactId)
    } else if (action === 'revoke') {
      if (!apps.canManage(a, v)) throw new DeniedError('only admins and the person it was made for change that')
      next = await apps.revokePublic(a.id, actorOf(p))
    } else throw new BadRequestError('action must be request, approve or revoke')
    return c.json(await detail(next, v))
  })

  // Who owns it (admins) and maintains it (its owner and admins): employee ids.
  routes.put('/api/apps/:id/people', async (c) => {
    const { p, v, a } = await managed(c)
    const body = await jsonBody<Api.AppPeopleInput>(c)
    if (body.maintainers !== undefined) {
      if (!Array.isArray(body.maintainers)) throw new BadRequestError('maintainers is a list of employee ids')
      for (const id of body.maintainers)
        if (!(await s.directory.employees.get(String(id)))) throw new NotFoundError('employee', String(id))
    }
    if (typeof body.ownerContactId === 'string' && !(await s.directory.contacts.get(body.ownerContactId)))
      throw new NotFoundError('contact', body.ownerContactId)
    const next = await apps.setPeople(
      a.id,
      {
        ...(body.ownerContactId !== undefined ? { ownerContactId: body.ownerContactId } : {}),
        ...(body.maintainers !== undefined ? { maintainers: body.maintainers.map(String) } : {}),
      },
      actorOf(p),
    )
    return c.json(await detail(next, v))
  })

  // One read-only query against its SQLite database (its owner and admins; maintainers use apps.sql).
  routes.post('/api/apps/:id/sql', async (c) => {
    const { p, a } = await managed(c)
    const body = await jsonBody<{ query?: unknown; params?: unknown; file?: unknown; maxRows?: unknown }>(c)
    if (typeof body.query !== 'string') throw new BadRequestError('query is one SELECT statement')
    const out = await apps.sql(
      a.id,
      {
        query: body.query,
        ...(Array.isArray(body.params) ? { params: body.params as (string | number | null)[] } : {}),
        ...(typeof body.file === 'string' ? { file: body.file } : {}),
        ...(typeof body.maxRows === 'number' ? { maxRows: body.maxRows } : {}),
      },
      actorOf(p),
    )
    return c.json(out satisfies Api.AppSqlResult)
  })

  routes.delete('/api/apps/:id', async (c) => {
    const { p, a } = await managed(c)
    await apps.delete(a.id, actorOf(p))
    return c.body(null, 204)
  })

  return {
    routes,
    refuse,
    served,
    close() {
      front?.close()
    },
  }
}
