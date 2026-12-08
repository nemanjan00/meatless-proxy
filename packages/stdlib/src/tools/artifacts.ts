import type { Artifact, Artifacts, ArtifactVersion, SourceFile } from '@mp/artifacts'
import { NotFoundError, ValidationError } from '@mp/core'
import type { ToolContext } from '@mp/tools'
import { clip, fail, ok, type Kit } from '../kit.ts'
import { withProduced } from '../session-outcomes.ts'
import { SANDBOX_PATHS_NOTE } from './chat.ts'
import { employeeSeesChannel } from './images.ts'

/** The text of an entry file `artifacts.get` returns, so it can be edited and published again. */
const ENTRY_TEXT_CHARS = 20_000

const view = (arts: Artifacts, a: Artifact) => ({
  id: a.id,
  title: a.data.title,
  ...(a.data.description ? { description: a.data.description } : {}),
  kind: a.data.kind,
  version: a.data.version,
  entry: a.data.entry,
  files: a.data.files,
  size: a.data.size,
  url: arts.link(a.id),
  sharedWith: {
    people: a.data.sharing.contacts,
    channels: a.data.sharing.channels,
    company: a.data.sharing.company,
    ...(arts.isPublic(a) ? { public: true } : a.data.public?.requestedAt ? { public: 'requested' } : {}),
  },
  updatedAt: a.data.updatedAt,
})

/**
 * Shareable artifacts (docs/spec.md#artifacts): `artifacts.publish` turns work into a page people open by link (a new
 * artifact, or a new version of one), `artifacts.list`, `artifacts.get`, and `artifacts.share`.
 */
export function registerArtifactTools(kit: Kit, arts: Artifacts) {
  const { deps } = kit
  const cdns = deps.artifactCdns ?? []
  const NETWORK_NOTE = cdns.length
    ? `Pages can't reach the network (no fetch, no WebSocket) except their own files (fetch('data.csv') works); scripts, styles and fonts load from the page's own files or ${cdns.join(', ')}. No cookies or localStorage.`
    : "Pages can't reach the network: put scripts, styles, fonts and data in the page or in its files (fetch('data.csv') of its own files works), no CDN links, no cookies or localStorage."

  const own = async (id: string, ctx: ToolContext) => {
    const a = await arts.get(id)
    if (!a || a.data.ownerEmployeeId !== ctx.employeeId) throw new NotFoundError('artifact of yours', id)
    return a
  }

  kit.tool(
    {
      name: 'artifacts.publish',
      description: `Publish work as an artifact: a page people open by link in the harness (a report, a dashboard, a chart page, a table viewer, a small tool), or a new version of one you published (id). Give exactly one of html (a whole page), markdown (rendered to a styled page) or path (a file or directory of your filesystem: a directory needs an index.html or index.md, or entry; a CSV becomes a table viewer). files adds images, CSV, JS or CSS from your filesystem next to the page, so relative links (img/chart.png, data.csv) resolve. ${NETWORK_NOTE} Every version is kept. It is private to the person you work for and admins until you share it (artifacts.share). Returns the link: post it with the title where you were asked (Slack too).  ${SANDBOX_PATHS_NOTE}`,
      effect: 'idempotent',
      params: {
        properties: {
          id: { type: 'string', description: 'An artifact of yours: publish a new version of it.' },
          title: { type: 'string', description: 'Required for a new artifact.' },
          description: { type: 'string' },
          html: { type: 'string', description: 'A whole HTML page (index.html).' },
          markdown: { type: 'string', description: 'A Markdown document (index.md), rendered to a page.' },
          path: {
            type: 'string',
            description: 'A file or directory of your filesystem, e.g. /reports/q3/ or /work/files/out/report.html.',
          },
          files: {
            type: 'array',
            description:
              'Supporting files from your filesystem: a path (placed by its name) or { path, as } (as: its path in the artifact).',
            items: {
              anyOf: [
                { type: 'string' },
                { type: 'object', properties: { path: { type: 'string' }, as: { type: 'string' } }, required: ['path'] },
              ],
            },
          },
          entry: { type: 'string', description: 'The file to open at, when it is not index.html, index.md or the only file.' },
        },
      },
    },
    async (a, ctx) => {
      if (a.id) await own(a.id, ctx)
      const r = await arts.publish({
        employeeId: ctx.employeeId,
        ...(a.id ? { id: a.id } : {}),
        ...(a.title !== undefined ? { title: String(a.title) } : {}),
        ...(a.description !== undefined ? { description: String(a.description) } : {}),
        ...(a.html !== undefined ? { html: String(a.html) } : {}),
        ...(a.markdown !== undefined ? { markdown: String(a.markdown) } : {}),
        ...(a.path !== undefined ? { path: String(a.path) } : {}),
        ...(Array.isArray(a.files) ? { files: a.files as SourceFile[] } : {}),
        ...(a.entry !== undefined ? { entry: String(a.entry) } : {}),
        sessionId: ctx.sessionId,
        runId: ctx.runId,
        ...(ctx.requesterId ? { requesterId: ctx.requesterId } : {}),
        callKey: ctx.idempotencyKey,
        actor: kit.actor(ctx),
      })
      const url = arts.link(r.artifact.id)
      await kit.patchMeta(ctx.sessionId, (m) =>
        withProduced(m, { kind: 'artifact', what: `${r.artifact.data.title} (${r.artifact.id})`, url, at: deps.clock.iso() }),
      )
      const shared = r.artifact.data.sharing
      const privateNote =
        !shared.company && !shared.contacts.length && !shared.channels.length
          ? ` Only ${r.artifact.data.requesterId ? 'the person you work for' : 'admins'} can open it so far: artifacts.share to show it to others.`
          : ''
      return ok({
        ...view(arts, r.artifact),
        version: r.version.data.version,
        files: r.version.data.files.map((f) => f.path),
        note: `Published version ${r.version.data.version}. Post the link with its title where you were asked: ${url}.${privateNote}`,
      })
    },
  )

  kit.tool(
    {
      name: 'artifacts.list',
      description: 'List the artifacts you published (newest first), with their links and who they are shared with.',
      effect: 'read',
      params: { properties: { query: { type: 'string', description: 'Words in the title or description.' } } },
    },
    async (a, ctx) => {
      const items = await arts.list({
        ownerEmployeeId: ctx.employeeId,
        ...(a.query ? { text: String(a.query) } : {}),
        limit: 100,
      })
      return ok({ artifacts: items.map((x) => view(arts, x)) })
    },
  )

  kit.tool(
    {
      name: 'artifacts.get',
      description:
        'One of your artifacts: its versions and files, who sees it, and the text of its page (to change it and publish a new version with id).',
      effect: 'read',
      params: { properties: { id: { type: 'string' }, version: { type: 'number' } }, required: ['id'] },
    },
    async (a, ctx) => {
      const art = await own(String(a.id), ctx)
      let v: ArtifactVersion
      try {
        v = await arts.version(art.id, a.version === undefined ? undefined : Number(a.version))
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e))
      }
      const entry = v.data.files.find((f) => f.path === v.data.entry)
      let content: string | undefined
      if (entry && (entry.mime.startsWith('text/') || entry.mime.startsWith('application/json'))) {
        const { bytes } = await arts.readFile(v, entry.path)
        content = clip(new TextDecoder().decode(bytes), ENTRY_TEXT_CHARS)
      }
      const versions = await arts.versions(art.id)
      return ok({
        ...view(arts, art),
        shown: { version: v.data.version, entry: v.data.entry, files: v.data.files.map((f) => ({ path: f.path, size: f.size })) },
        versions: versions.map((x) => ({ version: x.data.version, createdAt: x.data.createdAt, size: x.data.size })),
        ...(content !== undefined ? { content } : {}),
      })
    },
  )

  /** A person, a channel, the company or a public link, from what the model wrote. */
  async function target(w: string, ctx: ToolContext) {
    const s = w.trim()
    const low = s.toLowerCase()
    if (['company', 'everyone', 'all'].includes(low)) return { company: true as const }
    if (low === 'public') return { public: true as const }
    const channel = async (id: string) => {
      if (!(await employeeSeesChannel(kit, ctx.employeeId, id))) throw new NotFoundError('channel', id)
      return { channel: id }
    }
    if (/^chn_/.test(s)) return channel(s)
    // A Slack channel or group DM: its members now (`slack_channel:C…`, or the bare id).
    const slack = /^(?:slack_channel:|slack:#?)?([CG][A-Z0-9]{2,})$/.exec(s)
    if (slack) return { slackChannel: slack[1]! }
    if (s.startsWith('#')) {
      const ch = await deps.chat.channelByName(s.slice(1))
      if (!ch) throw new NotFoundError('channel', s)
      return channel(ch.id)
    }
    if (/^con_/.test(s)) {
      const c = await deps.directory.contacts.require(s)
      if (c.data.kind !== 'person') throw new ValidationError(`${s} is not a person: share with people, channels or the company`)
      return { contact: c.id }
    }
    if (s.includes('@') && !s.startsWith('@')) {
      const c = await deps.directory.contacts.byEmail(s)
      if (!c) throw new NotFoundError('contact with email', s)
      return { contact: c.id }
    }
    const sys = /^([a-z]+):(.+)$/.exec(s)
    const c = sys
      ? await deps.directory.contacts.byHandle(sys[1]!, sys[2]!)
      : await deps.directory.contacts.byHandle('mp', s.replace(/^@/, ''))
    if (!c) throw new NotFoundError('person', s)
    if (c.data.kind !== 'person') throw new ValidationError(`${s} is not a person: share with people, channels or the company`)
    return { contact: c.id }
  }

  kit.tool(
    {
      name: 'artifacts.share',
      description:
        "Show one of your artifacts to more people, or fewer (unshare: true). with: people (contact ids, @handles, emails, slack:U…), harness chat channels (#name or channel id: their members, now and later), Slack channels (slack_channel:C…, e.g. the channel or group DM you were asked in: its members, checked when they open it; they sign in with Slack the first time), 'company' (everyone signed in) or 'public' (asks an admin for a link that opens without signing in, when the deployment allows it). Share only with people who may see what's in it; asked in a Slack channel, share with that channel, then post the plain link there.",
      effect: 'idempotent',
      params: {
        properties: {
          id: { type: 'string' },
          with: {
            description: 'One or more: a person, a #channel, company, or public.',
            anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          },
          unshare: { type: 'boolean' },
        },
        required: ['id', 'with'],
      },
    },
    async (a, ctx) => {
      const art = await own(String(a.id), ctx)
      const list = (Array.isArray(a.with) ? a.with : [a.with]).map(String).filter((x: string) => x.trim())
      if (!list.length) return fail('with names nobody')
      const by = { kind: 'employee', id: ctx.employeeId }
      const contacts: string[] = []
      const channels: string[] = []
      const slackChannels: string[] = []
      let company = false
      let pub = false
      for (const w of list) {
        const t = await target(w, ctx)
        if ('company' in t) company = true
        else if ('public' in t) pub = true
        else if ('channel' in t) channels.push(t.channel)
        else if ('slackChannel' in t) slackChannels.push(String(t.slackChannel))
        else contacts.push(t.contact)
      }
      let next = art
      if (contacts.length || channels.length || slackChannels.length || company)
        next = await arts.share(
          art.id,
          a.unshare
            ? { remove: { contacts, channels, slackChannels, ...(company ? { company: true } : {}) } }
            : { add: { contacts, channels, slackChannels, ...(company ? { company: true } : {}) } },
          by,
        )
      let note: string | undefined
      if (pub) {
        if (a.unshare) next = await arts.revokePublic(art.id, by)
        else {
          if (!arts.publicLinks)
            return fail('public links are off in this deployment: share with people, a channel or the company')
          next = await arts.requestPublic(art.id, by)
          note = arts.isPublic(next)
            ? 'It is public already.'
            : 'An admin has to approve the public link: until then it opens only for people signed in who may see it.'
        }
      }
      return ok({ ...view(arts, next), ...(note ? { note } : {}) })
    },
  )
}
