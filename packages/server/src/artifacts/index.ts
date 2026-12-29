import type { IncomingMessage } from 'node:http'
import type * as Api from '@mp/api'
import { ARTIFACT_RPC_OPS } from '@mp/api'
import {
  type Artifact,
  type ArtifactViewer,
  type RuntimeCaller,
  type ViewFacts,
  ARTIFACT_CHANGED,
  prepareKit,
} from '@mp/artifacts'
import { DeniedError, NotFoundError, UnavailableError } from '@mp/core'
import type { Thumbnail } from '@mp/screenshots'
import type { ContactData } from '@mp/directory'
import type { StoredRecord } from '@mp/store'
import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { accessOf, guestable } from '../auth/access.ts'
import { signInUrl } from '../auth/return-to.ts'
import { SESSION_COOKIE, principalOf, signedIn, type Principal } from '../auth/guard.ts'
import { ChatVisibility } from '../auth/visibility.ts'
import { BadRequestError, jsonBody } from '../http/util.ts'
import { mayOpenAsSlackChannelMember } from '../integrations/slack-members.ts'
import { previewOrigin } from '../previews/origins.ts'
import type { Previews } from '../previews/index.ts'
import type { Services } from '../services.ts'
import {
  ARTIFACT_OPEN_PATH,
  ARTIFACT_PREFIX,
  ARTIFACT_SANDBOX,
  artifactsHost,
  createArtifactHandler,
  publicPath,
  standalonePath,
} from './serve.ts'
import { createRuntimeGlue, isWriteOp } from './runtime.ts'
import { ArtifactSigner, THUMBNAIL_VIEWER } from './tokens.ts'

export * from './runtime.ts'
export * from './serve.ts'
export * from './tokens.ts'

/**
 * Whether any of these contacts may open an artifact as members of a Slack channel (the `slack_channel` audience,
 * docs/spec.md#artifacts), in place of the Slack integration's own check (`mayOpenAsSlackChannelMember`).
 */
export type SlackChannelAudience = (channelId: string, contactIds: string[]) => Promise<boolean>

/** How long a viewer's access to an artifact is trusted on the artifact origin before it is checked again. */
const ACCESS_CACHE_MS = 30_000

/**
 * What a thumbnail capture's page may call (docs/spec.md "Page thumbnails"): reads only. Nothing it does is seen by
 * anyone (no writes, no questions, no presence on a whiteboard).
 */
const THUMBNAIL_OPS = new Set([
  'hello',
  'db.get',
  'db.query',
  'viewer.get',
  'viewer.keys',
  'files.list',
  'files.get',
  'ask.get',
  'ask.list',
  'query.run',
  'board.open',
  'board.pull',
])

/** The address of an artifact's picture on the harness (with the version it shows, so a new one isn't cached). */
export const artifactThumbnailUrl = (id: string, version: number) =>
  `/api/artifacts/${encodeURIComponent(id)}/thumbnail?v=${version}`

export interface ArtifactServing {
  signer: ArtifactSigner
  /** The harness API (`/api/artifacts…`) and `/a/:id` for public links. */
  routes: Hono
  /** Whether artifacts can be opened: the preview listener can run. */
  viewable: boolean
  /** The artifact origin for a request that reached the harness at `host`. */
  origin(host: string): string
  /** Replaces the check of the `slack_channel` audience (null: the Slack integration's channel membership again). */
  setSlackChannelAudience(check: SlackChannelAudience | null): void
  /**
   * Where the harness's thumbnail capture opens a version on the artifact origin (src/thumbnails): the path of its
   * entry page and the Host to ask for it with. Valid until `release` (or a minute), read-only. Null when artifacts
   * aren't served here.
   */
  thumbnailPage(
    artifactId: string,
    version: number,
  ): Promise<{ base: string; path: string; host: string | null; scheme: 'http' | 'https'; release(): void } | null>
}

/**
 * Artifacts (docs/spec.md#artifacts) on the harness and on the artifact origin. The harness only mints short-lived
 * tokens for signed-in viewers who may see an artifact; the bytes are served by the preview listener, on its own
 * origin (`artifacts.<PREVIEW_DOMAIN>`, or the preview port), never on the harness's.
 */
/**
 * What the artifact access check needs besides the artifact: harness chat channel membership, and Slack channel
 * membership now (the owner employee's bot lists the members, cached at most 5 minutes).
 */
export function artifactViewFacts(s: Pick<Services, 'chat' | 'integrations'>): ViewFacts {
  return {
    async inChannel(channelId, ids) {
      const members = await s.chat.members(channelId).catch(() => [])
      return members.some((m) => m.kind === 'contact' && ids.includes(m.id))
    },
    async inSlackChannel(channelId, ids, employeeId) {
      for (const id of ids) if (await mayOpenAsSlackChannelMember(s, id, channelId, employeeId)) return true
      return false
    },
  }
}

export function createArtifactServing(s: Services, previews: Previews): ArtifactServing {
  const config = s.config
  const arts = s.artifacts
  const signer = new ArtifactSigner({
    ...(config.SECRETS_KEY ? { secretsKey: config.SECRETS_KEY } : {}),
    now: () => s.clock.now(),
  })
  const visibility = new ChatVisibility(s)
  const viewable = previews.listenerAvailable

  // The Slack integration's membership check, unless one is plugged in instead (`setSlackChannelAudience`).
  let slackAudience: SlackChannelAudience | null = null
  const base = artifactViewFacts(s)
  const facts: ViewFacts = {
    inChannel: base.inChannel,
    async inSlackChannel(channelId, ids, employeeId) {
      if (slackAudience) return slackAudience(channelId, ids).catch(() => false)
      return base.inSlackChannel ? base.inSlackChannel(channelId, ids, employeeId) : false
    },
  }
  const glue = createRuntimeGlue(s)
  // The kit's bundles (sheets, whiteboards): built in the image; a checkout without them builds them now, once.
  if (viewable && !process.env.VITEST) void prepareKit(s.logger.child({ component: 'artifact-kit' }))
  const contactName = async (id: string) => ((await s.directory.contacts.get(id)) as StoredRecord<ContactData> | null)?.data.name

  // ── Access on the artifact origin: cached briefly, dropped when sharing changes ──
  const cache = new Map<string, { at: number; ok: boolean }>()
  s.bus.subscribe<{ artifactId?: string }>(ARTIFACT_CHANGED, (m) => {
    for (const k of cache.keys()) if (k.startsWith(`${m.payload.artifactId}:`)) cache.delete(k)
  })
  const mayView = async (a: Artifact, contactId: string) => {
    const key = `${a.id}:${contactId}`
    const hit = cache.get(key)
    if (hit && s.clock.now() - hit.at < ACCESS_CACHE_MS) return hit.ok
    const contact = (await s.directory.contacts.get(contactId)) as StoredRecord<ContactData> | null
    // Guests (signed in with Slack, no access of their own) open what was shared with them too.
    const access = accessOf(contact) ?? (guestable(contact) ? 'guest' : null)
    const ok = !!access && (await arts.canView(a, { contactId, admin: access === 'admin' }, facts))
    if (cache.size > 10_000) cache.clear()
    cache.set(key, { at: s.clock.now(), ok })
    return ok
  }

  if (viewable)
    previews.mount(
      createArtifactHandler({
        artifacts: arts,
        signer,
        mode: previews.mode,
        cdns: config.ARTIFACT_CDNS,
        harnessOrigin: (h) => previews.harnessOrigin(h),
        hostOf: (req) => previews.hostOf(req),
        clientAddress: (req) => previews.clientAddress(req),
        secure: (req) => previews.secure(req),
        mayView,
        rpc: async (a, caller, call) => {
          if (caller.kind === 'thumbnail') {
            // The harness's own capture of the page for its picture: it reads what anyone it is shared with sees.
            if (!THUMBNAIL_OPS.has(call.op)) throw new DeniedError('a thumbnail only reads')
            return glue.call(a, { kind: 'contact', id: THUMBNAIL_VIEWER, name: 'Preview' }, call)
          }
          const who: RuntimeCaller =
            caller.kind === 'public'
              ? caller
              : { kind: 'contact', id: caller.contactId, name: (await contactName(caller.contactId)) ?? 'Someone' }
          if (who.kind === 'public' && !['hello', 'db.set', 'board.open', 'board.pull'].includes(call.op))
            throw new DeniedError('someone with the public link can only answer it: open it from vegan for the rest')
          // Only the browser the harness handed the artifact to writes: someone holding a copied link only reads.
          if (caller.kind === 'viewer' && !caller.bound && isWriteOp(call.op))
            throw new DeniedError('open this artifact from vegan to change anything here')
          return glue.call(a, who, call)
        },
        authorName: async (id) => (await s.directory.employees.get(id))?.data.name,
        onPublicView: (a) => arts.countPublicView(a.id),
        ...(config.TLDRAW_LICENSE_KEY ? { boardLicenseKey: config.TLDRAW_LICENSE_KEY } : {}),
        logger: s.logger.child({ component: 'artifacts' }),
      }).handle,
    )

  const origin = (host: string) => {
    const dom = artifactsHost(previews.mode)
    if (dom && previews.mode.kind === 'domain') return `${previews.mode.scheme}://${dom}`
    return previewOrigin(config, { envId: '', port: 0 }, host, previews.port() ?? config.PREVIEW_PORT)
  }

  // ── The harness API ───────────────────────────────────────────────────────
  const viewerOfPrincipal = async (p: Principal): Promise<ArtifactViewer> => ({
    contactId: p.contactId,
    admin: p.access === 'admin',
    also: (await visibility.selfAndAgents(p.contactId)).filter((id) => id !== p.contactId),
  })

  /** The artifact, when the viewer may see it; 404 otherwise (its existence is private too). */
  const visible = async (id: string, v: ArtifactViewer) => {
    const a = await arts.get(id)
    if (!a || !(await arts.canView(a, v, facts))) throw new NotFoundError('artifact', id)
    return a
  }

  const names = new Map<string, Promise<string | undefined>>()
  const nameOf = (kind: string, id: string): Promise<string | undefined> => {
    const key = `${kind}:${id}`
    let p = names.get(key)
    if (!p) {
      p = (async () => {
        if (kind === 'contact') return (await s.directory.contacts.get(id))?.data.name
        if (kind === 'employee') return (await s.directory.employees.get(id))?.data.name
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

  const accessSummary = async (a: Artifact): Promise<Api.ArtifactAccessSummary> => {
    const sh = a.data.sharing
    if (arts.isPublic(a))
      return { level: 'public', people: sh.contacts.length, channels: sh.channels.length, label: 'Anyone with the link' }
    if (sh.company)
      return { level: 'company', people: sh.contacts.length, channels: sh.channels.length, label: 'Everyone signed in' }
    const requester = a.data.requesterId ? await nameOf('contact', a.data.requesterId) : undefined
    const slack = sh.slackChannels ?? []
    if (!sh.contacts.length && !sh.channels.length && !slack.length)
      return { level: 'private', people: 0, channels: 0, label: requester ? `${requester} and admins` : 'Admins only' }
    const parts: string[] = []
    if (sh.contacts.length) parts.push(sh.contacts.length === 1 ? '1 person' : `${sh.contacts.length} people`)
    for (const ch of sh.channels.slice(0, 2)) parts.push((await nameOf('channel', ch)) ?? 'a channel')
    if (sh.channels.length > 2) parts.push(`${sh.channels.length - 2} more channels`)
    if (slack.length) parts.push(slack.length === 1 ? 'a Slack channel' : `${slack.length} Slack channels`)
    return {
      level: 'shared',
      people: sh.contacts.length,
      channels: sh.channels.length,
      label: `${requester ? `${requester}, ` : ''}${parts.join(', ')}`,
    }
  }

  const thumbnailsOn = () => s.features.enabled('thumbnails').catch(() => false)
  const thumbOf = (t: Thumbnail | null | undefined) => (t?.data.image ? { thumbnailVersion: t.data.image.version } : null)

  const summary = async (a: Artifact, host: string, thumb?: Thumbnail | null): Promise<Api.ArtifactSummary> => {
    const d = a.data
    const shown = thumbOf(thumb)
    const requesterName = d.requesterId ? await nameOf('contact', d.requesterId) : undefined
    return {
      id: a.id,
      title: d.title,
      ...(d.description ? { description: d.description } : {}),
      kind: d.kind,
      ownerEmployeeId: d.ownerEmployeeId,
      ownerName: (await nameOf('employee', d.ownerEmployeeId)) ?? d.ownerEmployeeId,
      version: d.version,
      entry: d.entry,
      size: d.size,
      files: d.files,
      ...(d.sessionId ? { sessionId: d.sessionId } : {}),
      ...(d.requesterId ? { requesterId: d.requesterId } : {}),
      ...(requesterName ? { requesterName } : {}),
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
      access: await accessSummary(a),
      link: arts.link(a.id),
      url: `${origin(host)}${standalonePath(previews.mode, a.id)}`,
      ...(d.capabilities && Object.keys(d.capabilities).length ? { capabilities: d.capabilities } : {}),
      ...(shown
        ? { thumbnailUrl: artifactThumbnailUrl(a.id, shown.thumbnailVersion), thumbnailVersion: shown.thumbnailVersion }
        : {}),
    }
  }

  /** What the runtime holds, for managers. */
  const dataSummary = async (a: Artifact): Promise<Api.ArtifactDataSummary | undefined> => {
    const c = a.data.capabilities
    const rt = arts.runtime
    const collections = await rt.collections(a)
    if ((!c || !Object.keys(c).length) && !collections.length) return undefined
    const asks = await rt.asks(a)
    return {
      collections: collections.map((x) => ({ name: x.name, docs: x.docs })),
      files: (await rt.uploads(a)).length,
      asks: {
        pending: asks.filter((x) => x.status === 'pending').length,
        answered: asks.filter((x) => x.status === 'answered').length,
      },
      bytes: await rt.bytes(a),
    }
  }

  const detail = async (a: Artifact, v: ArtifactViewer, host: string): Promise<Api.ArtifactDetail> => {
    const manage = arts.canManage(a, v)
    const versions = await arts.versions(a.id)
    const history = await arts.history(a.id)
    const named = async (r: { kind: string; id: string }) => {
      const name = await nameOf(r.kind === 'session' ? 'employee' : r.kind, r.id)
      return { kind: r.kind, id: r.id, ...(name ? { name } : {}) }
    }
    const pub = a.data.public ?? {}
    const data = manage ? await dataSummary(a) : undefined
    const thumb = (await thumbnailsOn()) ? await s.thumbnails.get({ kind: 'artifact', id: a.id }) : null
    return {
      ...(await summary(a, host, thumb)),
      ...(data ? { data } : {}),
      versions: versions.map((x) => ({
        version: x.data.version,
        title: x.data.title,
        entry: x.data.entry,
        size: x.data.size,
        files: x.data.files,
        ...(x.data.sessionId ? { sessionId: x.data.sessionId } : {}),
        ...(x.data.runId ? { runId: x.data.runId } : {}),
        ...(x.data.source ? { source: x.data.source } : {}),
        createdAt: x.data.createdAt,
      })),
      sharing: {
        contacts: await Promise.all(
          a.data.sharing.contacts.map(async (id) => ({ id, name: (await nameOf('contact', id)) ?? id })),
        ),
        channels: await Promise.all(
          a.data.sharing.channels.map(async (id) => ({ id, name: (await nameOf('channel', id)) ?? id })),
        ),
        company: a.data.sharing.company,
        ...(a.data.sharing.slackChannels?.length ? { slackChannels: a.data.sharing.slackChannels.map((id) => ({ id })) } : {}),
      },
      public: {
        enabled: arts.publicLinks,
        ...(pub.requestedAt ? { requestedAt: pub.requestedAt } : {}),
        ...(pub.approvedAt ? { approvedAt: pub.approvedAt } : {}),
        approval: arts.publicApproval,
        ...(arts.isPublic(a) ? { views: arts.publicViews(a) } : {}),
        ...(manage && arts.isPublic(a) ? { url: `${origin(host)}${publicPath(previews.mode, pub.token!)}` } : {}),
      },
      history: await Promise.all(
        history.map(async (h) => ({
          action: h.data.action,
          ...(h.data.target ? { target: await named(h.data.target) } : {}),
          by: await named(h.data.by),
          at: h.data.at,
        })),
      ),
      canManage: manage,
      canApprovePublic: !!v.admin && arts.publicLinks,
      viewable,
    }
  }

  const hostOf = (c: { req: { header(n: string): string | undefined; url: string } }) =>
    c.req.header('host') ?? new URL(c.req.url).host

  const routes = new Hono()

  routes.get('/api/artifacts', async (c) => {
    const v = await viewerOfPrincipal(principalOf(c))
    const all = await arts.list({
      ...(c.req.query('employeeId') ? { ownerEmployeeId: c.req.query('employeeId')! } : {}),
      ...(c.req.query('sessionId') ? { sessionId: c.req.query('sessionId')! } : {}),
      ...(c.req.query('q') ? { text: c.req.query('q')! } : {}),
    })
    const seen: Artifact[] = []
    for (const a of all) if (await arts.canView(a, v, facts)) seen.push(a)
    const thumbs = (await thumbnailsOn())
      ? await s.thumbnails.many(
          'artifact',
          seen.map((a) => a.id),
        )
      : new Map<string, Thumbnail>()
    const out: Api.ArtifactSummary[] = []
    for (const a of seen) out.push(await summary(a, hostOf(c), thumbs.get(a.id)))
    return c.json(out)
  })

  // Its picture (docs/spec.md "Page thumbnails"): for whoever may open it, like the artifact itself; 404 while there is
  // none (the UI draws its placeholder). The harness made the image (WebP or PNG, checked by its bytes): never markup.
  routes.get('/api/artifacts/:id/thumbnail', async (c) => {
    const v = await viewerOfPrincipal(principalOf(c))
    const a = await visible(c.req.param('id'), v)
    if (!(await thumbnailsOn())) throw new NotFoundError('thumbnail', a.id)
    const got = await s.thumbnails.read({ kind: 'artifact', id: a.id })
    if (!got) throw new NotFoundError('thumbnail', a.id)
    return c.body(Buffer.from(got.bytes), 200, {
      'content-type': got.image.mime,
      'content-length': String(got.bytes.length),
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      // Private (access can change), and the URL names the version it shows.
      'cache-control': 'private, max-age=300',
    })
  })

  routes.get('/api/artifacts/:id', async (c) => {
    const v = await viewerOfPrincipal(principalOf(c))
    const a = await visible(c.req.param('id'), v)
    return c.json((await detail(a, v, hostOf(c))) satisfies Api.ArtifactDetail)
  })

  routes.post('/api/artifacts/:id/open', async (c) => {
    const p = principalOf(c)
    const v = await viewerOfPrincipal(p)
    const a = await visible(c.req.param('id'), v)
    if (!viewable) throw new UnavailableError('artifacts are served on the preview listener, which is off (PREVIEW_PORT is 0)')
    const body = await jsonBody<{ version?: unknown; download?: unknown }>(c)
    if (body.version !== undefined && (!Number.isInteger(body.version) || (body.version as number) < 1))
      throw new BadRequestError('version must be a version number')
    const version = (body.version as number | undefined) ?? a.data.version
    await arts.version(a.id, version) // 404 for a version it doesn't have
    const { token, expiresAt } = signer.token({
      artifactId: a.id,
      version,
      contactId: p.contactId,
      ...(body.download === true ? { download: true } : {}),
    })
    const o = origin(hostOf(c))
    return c.json({
      url: `${o}${ARTIFACT_OPEN_PATH}?token=${encodeURIComponent(token)}`,
      origin: o,
      expiresAt: new Date(expiresAt).toISOString(),
      pathExpiresAt: new Date(s.clock.now() + signer.pathTtlMs).toISOString(),
      sandbox: ARTIFACT_SANDBOX,
    } satisfies Api.ArtifactOpen)
  })

  // A page's runtime call, relayed by the harness viewer framing it: as the signed-in viewer, for this artifact only.
  routes.post('/api/artifacts/:id/rpc', async (c) => {
    const p = principalOf(c)
    const v = await viewerOfPrincipal(p)
    const a = await visible(c.req.param('id'), v)
    const body = await jsonBody<{ op?: unknown; args?: unknown }>(c)
    if (typeof body.op !== 'string' || !(ARTIFACT_RPC_OPS as readonly string[]).includes(body.op))
      throw new BadRequestError(`op is one of ${ARTIFACT_RPC_OPS.join(', ')}`)
    if (body.args !== undefined && (body.args === null || typeof body.args !== 'object' || Array.isArray(body.args)))
      throw new BadRequestError('args is an object')
    const who: RuntimeCaller = {
      kind: 'contact',
      id: p.contactId,
      name: (await contactName(p.contactId)) ?? 'Someone',
      ...(arts.canManage(a, v) ? { manager: true } : {}),
    }
    const result = await glue.call(a, who, { op: body.op, args: body.args ?? {} } as Api.ArtifactRpc)
    return c.json({ result: result ?? null })
  })

  // A collection with who wrote what, for admins and the person it was made for (a form's answers): JSON or CSV.
  routes.get('/api/artifacts/:id/collections/:name', async (c) => {
    const v = await viewerOfPrincipal(principalOf(c))
    const a = await visible(c.req.param('id'), v)
    if (!arts.canManage(a, v)) throw new DeniedError('only admins and the person it was made for see everything people wrote')
    const docs = await arts.runtime.allDocs(a, c.req.param('name'))
    const named = await Promise.all(
      docs.map(async (d) => {
        const fill = async (x?: Api.ArtifactAuthor) =>
          x && !x.name && x.kind === 'contact' ? { ...x, name: (await contactName(x.id)) ?? x.id } : x
        const createdBy = await fill(d.createdBy)
        const updatedBy = await fill(d.updatedBy)
        return { ...d, ...(createdBy ? { createdBy } : {}), ...(updatedBy ? { updatedBy } : {}) }
      }),
    )
    if (c.req.query('format') !== 'csv') return c.json({ docs: named })
    const keys = [...new Set(named.flatMap((d) => Object.keys(d.value)))]
    const cell = (x: unknown) => {
      const t = x === undefined || x === null ? '' : typeof x === 'string' ? x : JSON.stringify(x)
      // A cell a spreadsheet would run as a formula is quoted as text.
      const safe = /^[=+\-@\t\r]/.test(t) ? `'${t}` : t
      return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
    }
    const lines = [
      ['id', ...keys, 'by', 'created', 'updated'].map(cell).join(','),
      ...named.map((d) =>
        [d.id, ...keys.map((k) => d.value[k]), d.createdBy?.name ?? d.createdBy?.id ?? '', d.createdAt, d.updatedAt]
          .map(cell)
          .join(','),
      ),
    ]
    const name = `${a.data.title}-${c.req.param('name')}`.replace(/[^\w.\- ]+/g, '_').slice(0, 100)
    return c.body(`${lines.join('\r\n')}\r\n`, 200, {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${name}.csv"`,
      'x-content-type-options': 'nosniff',
    })
  })

  routes.put('/api/artifacts/:id/sharing', async (c) => {
    const p = principalOf(c)
    const v = await viewerOfPrincipal(p)
    const a = await visible(c.req.param('id'), v)
    if (!arts.canManage(a, v)) throw new DeniedError('only admins and the person it was made for can change who sees it')
    const body = await jsonBody<{ contacts?: unknown; channels?: unknown; company?: unknown }>(c)
    const list = (x: unknown, name: string) => {
      if (!Array.isArray(x) || x.some((i) => typeof i !== 'string')) throw new BadRequestError(`${name} must be a list of ids`)
      return x as string[]
    }
    const contacts = list(body.contacts ?? [], 'contacts')
    const channels = list(body.channels ?? [], 'channels')
    for (const id of contacts) if (!(await s.directory.contacts.get(id))) throw new NotFoundError('contact', id)
    for (const id of channels) {
      // Sharing with a channel you can't see (someone else's DM) would reveal nothing to you, but it isn't yours to share with.
      if (!(await s.chat.getChannel(id)) || !(await visibility.canSeeChannel(p.contactId, id)))
        throw new NotFoundError('channel', id)
    }
    const next = await arts.setSharing(
      a.id,
      { contacts, channels, company: body.company === true },
      { kind: 'contact', id: p.contactId },
    )
    return c.json(await detail(next, v, hostOf(c)))
  })

  routes.post('/api/artifacts/:id/public', async (c) => {
    const p = principalOf(c)
    const v = await viewerOfPrincipal(p)
    const a = await visible(c.req.param('id'), v)
    const { action } = await jsonBody<{ action?: unknown }>(c)
    const by = { kind: 'contact', id: p.contactId }
    let next: Artifact
    if (action === 'create') {
      // Whoever may share it makes the link; a deployment that wants approval has non-admins ask instead.
      if (!arts.canManage(a, v)) throw new DeniedError('only admins and the person it was made for can make a public link')
      next = arts.publicApproval && !v.admin ? await arts.requestPublic(a.id, by) : await arts.createPublic(a.id, by)
    } else if (action === 'request') {
      if (!arts.canManage(a, v)) throw new DeniedError('only admins and the person it was made for can ask for a public link')
      next = await arts.requestPublic(a.id, by)
    } else if (action === 'approve') {
      if (!v.admin) throw new DeniedError('only admins approve public links')
      next = await arts.approvePublic(a.id, p.contactId)
    } else if (action === 'revoke') {
      if (!arts.canManage(a, v)) throw new DeniedError('only admins and the person it was made for can take a public link back')
      next = await arts.revokePublic(a.id, by)
    } else throw new BadRequestError('action must be create, request, approve or revoke')
    return c.json(await detail(next, v, hostOf(c)))
  })

  routes.delete('/api/artifacts/:id', async (c) => {
    const p = principalOf(c)
    const a = await visible(c.req.param('id'), await viewerOfPrincipal(p))
    await arts.delete(a.id, { type: 'contact', id: p.contactId })
    return c.body(null, 204)
  })

  // The link people get (`<PUBLIC_URL>/a/<id>`) is a page of the web UI. Someone not signed in, following the link of
  // an artifact an admin made public, goes straight to its public address; everyone else gets the UI (and signs in).
  routes.get('/a/:id', async (c, next) => {
    // `?open=1`: the hand-off to a tab of its own (Open in new tab, a tab that lost its cookie). Signed in and allowed:
    // a fresh token for this browser, exchanged on the artifact origin for its cookie and a path.
    if (c.req.query('open') === '1') {
      const id = c.req.param('id')
      const v = Number(c.req.query('v'))
      const back = `/a/${encodeURIComponent(id)}?open=1${Number.isInteger(v) && v > 0 ? `&v=${v}` : ''}`
      const p = await signedIn(c, s)
      if (!p) return c.redirect(signInUrl(back), 302)
      const a = await visible(id, await viewerOfPrincipal(p))
      if (!viewable) throw new UnavailableError('artifacts are served on the preview listener, which is off (PREVIEW_PORT is 0)')
      const version = Number.isInteger(v) && v > 0 ? v : a.data.version
      await arts.version(a.id, version)
      const { token } = signer.token({ artifactId: a.id, version, contactId: p.contactId })
      c.header('cache-control', 'no-store')
      return c.redirect(`${origin(hostOf(c))}${ARTIFACT_OPEN_PATH}?token=${encodeURIComponent(token)}`, 302)
    }
    if (getCookie(c, SESSION_COOKIE) || c.req.header('authorization')) return next()
    const a = viewable ? await arts.get(c.req.param('id')) : null
    if (a && arts.isPublic(a)) return c.redirect(`${origin(hostOf(c))}${publicPath(previews.mode, a.data.public!.token!)}`, 302)
    // Anyone else signs in first (the deployment's one-click way), then comes back.
    return c.redirect(signInUrl(`/a/${encodeURIComponent(c.req.param('id'))}`), 302)
  })

  return {
    signer,
    routes,
    viewable,
    origin,
    setSlackChannelAudience(check) {
      slackAudience = check
      cache.clear()
    },
    async thumbnailPage(artifactId, version) {
      if (!viewable) return null
      const v = await arts.version(artifactId, version).catch(() => null)
      if (!v) return null
      const { path, release } = signer.thumbnailPath({ artifactId, version })
      const entry = v.data.entry.split('/').map(encodeURIComponent).join('/')
      const base = `${ARTIFACT_PREFIX}t/${path}/`
      // The scheme the listener believes the capture's requests came over (they carry no forwarding headers): the
      // pages' CSP names their own origin with it, so the capture's page must be at exactly that origin, or the kit's
      // scripts, styles and images are refused (https in domain mode and behind an https PUBLIC_URL).
      const scheme = previews.secure({ headers: {} } as IncomingMessage) ? 'https' : 'http'
      return { base, path: `${base}${entry}`, host: artifactsHost(previews.mode), scheme, release }
    },
  }
}
