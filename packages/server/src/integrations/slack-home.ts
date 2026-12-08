import type { Artifact } from '@mp/artifacts'
import { type BusMessage, ConflictError, errorMessage, isMpError, type KindSchema, NotFoundError } from '@mp/core'
import type { Contact, Employee } from '@mp/directory'
import {
  type SlackAudience,
  slackCommandFor,
  type SlackEmployeeProfile,
  type SlackHomeData,
  type SlackHomeItem,
  type SlackHomeRequest,
  type SlackIntegration,
  type SlackRequestStatus,
  type SlackSurfaces,
  type SlackUnfurlCard,
  type SlackUnfurlRequest,
  welcomeMessage,
} from '@mp/integration-slack'
import { type Run, type RunData, type RunStateChanged, type Session, SessionTopics } from '@mp/sessions'
import { NO_REPLY_RE } from '@mp/stdlib'
import { artifactViewFacts } from '../artifacts/index.ts'
import { accessOf } from '../auth/access.ts'
import { ChatVisibility } from '../auth/visibility.ts'
import { inAudience } from '../previews/share-routes.ts'
import type { PreviewShareRecord } from '../previews/shares.ts'
import type { Services } from '../services.ts'
import { INTERACTION_KIND, type InteractionData } from './interactions.ts'

/**
 * Slack as a home (docs/spec.md, "Slack as a home"): what the Slack integration shows people who never open the web
 * UI. The Home tab (their requests, what's shared with them, proposals they asked for), link unfurls that never show
 * more than everyone in the conversation may see, and the welcome a person gets the first time they write.
 */

/** Requests, shared items and proposals the Home tab reads (it shows at most 10 of each). */
const READ_LIMIT = 50
/** Most members of a conversation checked one by one for an unfurl. */
const UNFURL_MAX_MEMBERS = 200

export const SLACK_WELCOME_KIND = 'slack_welcome'

export const slackWelcomeSchema: KindSchema = {
  kind: SLACK_WELCOME_KIND,
  prefix: 'swl',
  description: "An employee's welcome to one Slack user (sent once). The key is '<employee id>:<slack user id>'.",
  core: [
    { name: 'employeeId', type: 'ref', ref: 'employee', required: true },
    { name: 'slackUserId', type: 'string', required: true },
    { name: 'contactId', type: 'ref', ref: 'contact' },
    {
      name: 'via',
      type: 'enum',
      values: ['first_message', 'admin', 'known'],
      required: true,
      description: "known: they had asked it for work before the welcome existed, so they weren't sent one.",
    },
    { name: 'at', type: 'timestamp', required: true },
  ],
}

export interface SlackWelcomeData extends Record<string, unknown> {
  employeeId: string
  slackUserId: string
  contactId?: string
  via: 'first_message' | 'admin' | 'known'
  at: string
}

export function defineSlackWelcomeKind(records: Services['records']) {
  if (!records.kinds.has(SLACK_WELCOME_KIND)) records.kinds.define(slackWelcomeSchema)
}

/** An employee's Slack-facing settings (Settings → Employees). */
interface EmployeeSlackFields {
  /** Welcome people the first time they write. Unset: on. */
  slackWelcome?: boolean
  /** The welcome's opening, in the employee's own words. */
  slackWelcomeText?: string
  /** Things people may ask it, shown on its Home tab and in its welcome. */
  askExamples?: string[]
}

const slackHandleOf = (c: Contact | null | undefined) => c?.data.handles?.find((h) => h.system === 'slack')?.id

/** The employee as people meet it in Slack: its name, title, what it does and what to ask. */
export async function slackProfileOf(s: Pick<Services, 'directory'>, employee: Employee): Promise<SlackEmployeeProfile> {
  const contact = await s.directory.contacts.get(employee.data.contactId).catch(() => null)
  const d = employee.data as typeof employee.data & EmployeeSlackFields & { description?: string }
  const description = d.description ?? contact?.data.bio
  const examples = (d.askExamples ?? []).filter((x) => typeof x === 'string' && x.trim())
  return {
    name: d.name,
    ...(contact?.data.role ? { role: contact.data.role } : {}),
    ...(description ? { description } : {}),
    ...(examples.length ? { examples } : {}),
  }
}

/** The employee's slash command, from its handle (the manifest registers the same one). */
export const slackCommandOf = (employee: Employee) => slackCommandFor(employee.key ?? employee.id.toLowerCase())

const firstLine = (s: string | undefined, max = 140) => {
  const line =
    (s ?? '')
      .split('\n')
      .find((l) => l.trim())
      ?.trim() ?? ''
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

const statusOf = (run: Run, waiting: boolean): SlackRequestStatus => {
  if (run.data.state === 'completed') return 'done'
  if (run.data.state === 'failed' || run.data.state === 'cancelled') return 'stopped'
  return waiting ? 'waiting_on_you' : 'working'
}

/** A Slack thread from an event subject, `C123/1712.0001`. */
const threadOf = (subject: { system: string; id: string } | undefined) => {
  if (subject?.system !== 'slack') return undefined
  const m = /^([A-Z0-9]+)\/(\d+\.\d+)$/.exec(subject.id)
  return m ? { channel: m[1]!, ts: m[2]! } : undefined
}

/**
 * The Home tab's and unfurls' content for one employee's Slack app: `home` shows the person who opened it only their
 * own requests and what's shared with them; `unfurl` shows a harness link only when everyone who reads the
 * conversation may open it.
 */
export function createSlackSurfaces(s: Services, employeeId: string): SlackSurfaces {
  const visibility = new ChatVisibility(s)
  const facts = artifactViewFacts(s)
  const base = s.config.PUBLIC_URL?.replace(/\/+$/, '')
  const link = (path: string) => (base ? `${base}${path}` : undefined)

  const requestsOf = async (contactId: string): Promise<{ requests: SlackHomeRequest[]; sessions: string[] }> => {
    const runs = await s.records.query<RunData>('run', {
      where: [
        { field: 'requesterId', op: 'eq', value: contactId },
        { field: 'employeeId', op: 'eq', value: employeeId },
      ],
      orderBy: { field: 'createdAt', dir: 'desc' },
      limit: READ_LIMIT,
    })
    const viewer = { contactId }
    const seen = new Set<string>()
    const picked: { run: Run; session: Session }[] = []
    for (const r of runs.items as Run[]) {
      if (seen.has(r.data.sessionId)) continue
      seen.add(r.data.sessionId)
      // The router's own runs are triage, not work: the session it started is the request.
      const session = await s.sessions.get(r.data.sessionId)
      if (!session || session.data.meta?.role === 'router' || NO_REPLY_RE.test(r.data.result?.output ?? '')) continue
      if (!(await visibility.canReadRun(viewer, r))) continue
      picked.push({ run: r, session })
    }
    const sessionIds = picked.map((p) => p.session.id)
    const open = sessionIds.length
      ? await s.records.query<InteractionData>(INTERACTION_KIND, {
          where: [
            { field: 'sessionId', op: 'in', value: sessionIds },
            { field: 'status', op: 'eq', value: 'open' },
          ],
          limit: READ_LIMIT,
        })
      : { items: [] }
    const waiting = new Set(open.items.map((i) => i.data.sessionId))
    const requests: SlackHomeRequest[] = []
    for (const { run, session } of picked) {
      const event = run.data.cause.eventId ? await s.events.get(run.data.cause.eventId).catch(() => null) : null
      const thread = threadOf(event?.data.subject)
      const status = statusOf(run, waiting.has(session.id))
      const detail =
        status === 'waiting_on_you'
          ? 'a question for you in the thread'
          : status === 'done'
            ? firstLine(run.data.result?.output)
            : run.data.state === 'paused'
              ? 'paused'
              : undefined
      requests.push({
        title: session.data.title || firstLine(event?.data.text) || 'A request',
        status,
        at: run.createdAt,
        ...(detail ? { detail } : {}),
        ...(thread ? { thread } : {}),
      })
    }
    return { requests, sessions: sessionIds }
  }

  const sharedWith = async (contactId: string, sessions: string[]): Promise<SlackHomeItem[]> => {
    const items: SlackHomeItem[] = []
    for (const a of await s.artifacts.list({ ownerEmployeeId: employeeId, limit: READ_LIMIT }))
      if (a.data.requesterId === contactId || a.data.sharing.contacts.includes(contactId))
        items.push({
          kind: 'artifact',
          title: a.data.title,
          url: s.artifacts.link(a.id),
          ...(a.data.description ? { detail: firstLine(a.data.description) } : {}),
        })
    for (const share of await s.previewShares.all(READ_LIMIT * 4)) {
      if (share.data.employeeId !== employeeId || s.previewShares.status(share) !== 'active') continue
      if (share.data.audience !== 'people' || !s.previewShares.hasPerson(share, contactId)) continue
      // The Home tab is theirs alone, so their own link is safe here.
      const url = s.previewShares.personalLinkOf(share, contactId) ?? s.previewShares.url(share.id)
      items.push({ kind: 'preview', title: `Live app on port ${share.data.port}`, url, detail: `until ${share.data.expiresAt}` })
    }
    if (sessions.length) {
      const forms = await s.records.query<InteractionData>(INTERACTION_KIND, {
        where: [
          { field: 'sessionId', op: 'in', value: sessions },
          { field: 'status', op: 'eq', value: 'open' },
        ],
        limit: READ_LIMIT,
      })
      for (const f of forms.items)
        items.push({
          kind: 'form',
          title: firstLine(f.data.text, 120) || 'A question for you',
          detail: 'waiting for your answer',
          thread: { channel: f.data.channel, ts: f.data.threadTs ?? f.data.ts },
        })
    }
    return items
  }

  const proposalsOf = async (contactId: string): Promise<SlackHomeItem[]> => {
    if (!s.records.kinds.has('proposal')) return []
    const page = await s.records.query<{ title: string; state: string; proposedBy?: { employeeId?: string } }>('proposal', {
      where: [
        { field: 'requesterId', op: 'eq', value: contactId },
        { field: 'state', op: 'in', value: ['pending', 'approving'] },
      ],
      orderBy: { field: 'createdAt', dir: 'desc' },
      limit: READ_LIMIT,
    })
    return page.items
      .filter((p) => p.data.proposedBy?.employeeId === employeeId)
      .map((p) => {
        const url = link(`/proposals/${p.id}`)
        return { kind: 'proposal' as const, title: p.data.title, detail: 'waiting for a decision', ...(url ? { url } : {}) }
      })
  }

  const home: SlackSurfaces['home'] = async (slackUserId) => {
    const employee = await s.directory.employees.get(employeeId)
    if (!employee) return null
    const employeeProfile = await slackProfileOf(s, employee)
    const contact = await s.directory.contacts.byHandle('slack', slackUserId)
    const data: SlackHomeData = {
      employee: employeeProfile,
      requests: [],
      shared: [],
      proposals: [],
      command: slackCommandOf(employee),
      ...(base ? { webUrl: base } : {}),
    }
    // Someone the harness doesn't know yet has nothing here: their first message links them.
    if (contact?.data.kind !== 'person') return data
    const { requests, sessions } = await requestsOf(contact.id)
    return {
      ...data,
      person: { name: contact.data.name },
      requests,
      shared: await sharedWith(contact.id, sessions),
      proposals: await proposalsOf(contact.id),
    }
  }

  // ── Unfurls ────────────────────────────────────────────────────────────────

  /** The contacts reading a conversation, or null when someone in it is unknown (then only open things unfurl). */
  const readersOf = async (audience: SlackAudience): Promise<string[] | null> => {
    if (!audience.members || audience.members.length > UNFURL_MAX_MEMBERS) return null
    const instance = await s.integrations?.instanceFor('slack', employeeId).catch(() => null)
    const ids: string[] = []
    for (const m of audience.members) {
      const c = await s.directory.contacts.byHandle('slack', m)
      if (c?.data.kind === 'person') {
        ids.push(c.id)
        continue
      }
      // Another app's bot reads nothing on anyone's behalf; any other unknown member is someone we can't vouch for.
      if (c?.data.kind === 'ai' || c?.data.kind === 'agent') continue
      const u = await instance?.integration.resolveUser?.(m).catch(() => null)
      if (u?.bot) continue
      return null
    }
    return ids
  }

  const isAdmin = async (contactId: string) => accessOf(await s.directory.contacts.get(contactId)) === 'admin'
  const contactOfPoster = async (poster: string | undefined) =>
    poster ? ((await s.directory.contacts.byHandle('slack', poster))?.id ?? null) : undefined

  /**
   * Whether everyone reading may see it: the poster (unless it's this employee's own bot), and the conversation's
   * readers. `open` says it's for the whole company or this very channel.
   */
  const allowed = async (
    req: SlackUnfurlRequest,
    may: (contactId: string) => Promise<boolean>,
    open: { company: boolean; thisChannel: boolean; anyone?: boolean },
  ): Promise<boolean> => {
    const poster = await contactOfPoster(req.poster)
    if (poster === null) return false
    if (poster !== undefined && !(await may(poster))) return false
    if (open.anyone || open.thisChannel) return true
    if (open.company && !req.audience.external) return true
    const readers = await readersOf(req.audience)
    if (!readers) return false
    for (const id of readers) if (!(await may(id))) return false
    return true
  }

  const ownerName = async (id: string) => (await s.directory.employees.get(id))?.data.name

  const artifactCard = async (req: SlackUnfurlRequest, a: Artifact): Promise<SlackUnfurlCard | null> => {
    const sh = a.data.sharing
    const may = async (contactId: string) =>
      s.artifacts.canView(a, { contactId, admin: await isAdmin(contactId) }, facts).catch(() => false)
    const thisChannel = (sh.slackChannels ?? []).includes(req.channel)
    const ok = await allowed(req, may, { company: sh.company, thisChannel, anyone: s.artifacts.isPublic(a) })
    if (!ok) return null
    const access = s.artifacts.isPublic(a)
      ? 'Anyone with the link'
      : sh.company
        ? 'Everyone at the company'
        : thisChannel
          ? 'Members of this channel'
          : 'Shared with the people here'
    const owner = await ownerName(a.data.ownerEmployeeId)
    return {
      title: a.data.title,
      ...(a.data.description ? { description: a.data.description } : {}),
      kind: `Artifact · ${a.data.kind === 'markdown' ? 'document' : a.data.kind === 'html' ? 'page' : 'file'} · v${a.data.version}`,
      ...(owner ? { owner } : {}),
      access,
      url: req.url,
    }
  }

  const previewCard = async (req: SlackUnfurlRequest, share: PreviewShareRecord): Promise<SlackUnfurlCard | null> => {
    if (s.previewShares.status(share) !== 'active') return null
    const may = async (contactId: string) =>
      inAudience(s, share, { contactId, admin: await isAdmin(contactId) }).catch(() => false)
    const audience = share.data.audience
    const thisChannel = audience === 'slack_channel' && share.data.slackChannel === req.channel
    const ok = await allowed(req, may, { company: audience === 'company', thisChannel, anyone: audience === 'public' })
    if (!ok) return null
    const owner = await ownerName(share.data.employeeId)
    return {
      title: `Live app on port ${share.data.port}`,
      description: `Running in an environment, until ${share.data.expiresAt}.`,
      kind: 'Live preview',
      ...(owner ? { owner } : {}),
      access:
        audience === 'company'
          ? 'Everyone at the company'
          : thisChannel
            ? 'Members of this channel'
            : audience === 'public'
              ? 'Anyone with the link'
              : 'Shared with the people here',
      url: req.url,
    }
  }

  const sessionCard = async (req: SlackUnfurlRequest, session: Session): Promise<SlackUnfurlCard | null> => {
    const may = async (contactId: string) =>
      visibility.canReadSession({ contactId, admin: await isAdmin(contactId) }, session).catch(() => false)
    // Sessions are read by who may read them; nothing about one is for "the company" by default.
    const ok = await allowed(req, may, { company: false, thisChannel: false })
    if (!ok) return null
    const owner = await ownerName(session.data.employeeId)
    return {
      title: session.data.title,
      ...(session.data.document ? { description: firstLine(session.data.document, 300) } : {}),
      kind: `Session · ${session.data.status}`,
      ...(owner ? { owner } : {}),
      access: 'Shared with the people here',
      url: req.url,
    }
  }

  const unfurl: SlackSurfaces['unfurl'] = async (req) => {
    if (!base) return null
    let url: URL
    try {
      url = new URL(req.url)
    } catch {
      return null
    }
    if (url.origin !== new URL(base).origin) return null
    const path = url.pathname.slice(new URL(base).pathname.replace(/\/+$/, '').length)
    const m = /^\/(a|p|sessions)\/([^/?#]+)\/?$/.exec(path)
    if (!m) return null
    const id = decodeURIComponent(m[2]!)
    try {
      if (m[1] === 'a') {
        const a = await s.artifacts.get(id)
        return a ? await artifactCard(req, a) : null
      }
      if (m[1] === 'p') {
        const share = await s.previewShares.get(id)
        return share ? await previewCard(req, share) : null
      }
      const session = await s.sessions.get(id)
      return session ? await sessionCard(req, session) : null
    } catch (err) {
      if (isMpError(err, 'not_found')) return null
      throw err
    }
  }

  return { home, unfurl }
}

/** Why a welcome wasn't sent, or that it was. */
export type WelcomeOutcome = 'sent' | 'already' | 'off' | 'not_a_person' | 'no_slack' | 'known'

/**
 * The welcome an employee sends a person in Slack (docs/spec.md, "Slack as a home"): once per person, the first
 * time they write to it, unless the employee's `slackWelcome` is off. `force` (an admin's "introduce yourself")
 * sends it again. A send that fails is forgotten, so the next message tries again.
 */
export async function sendSlackWelcome(
  s: Services,
  input: {
    employeeId: string
    slackUserId: string
    contactId?: string
    via: 'first_message' | 'admin'
    force?: boolean
    /** When their message arrived: someone who asked the employee for work before then isn't new. */
    since?: string
  },
): Promise<WelcomeOutcome> {
  defineSlackWelcomeKind(s.records)
  const employee = await s.directory.employees.get(input.employeeId)
  if (!employee) throw new NotFoundError('employee', input.employeeId)
  const fields = employee.data as typeof employee.data & EmployeeSlackFields
  if (!input.force && fields.slackWelcome === false) return 'off'
  if (input.contactId) {
    const c = await s.directory.contacts.get(input.contactId)
    if (c?.data.kind !== 'person') return 'not_a_person'
  }
  const instance = await s.integrations?.instanceFor('slack', employee.id).catch(() => null)
  if (!instance?.hasToken) return 'no_slack'
  const key = `${employee.id}:${input.slackUserId}`
  // People who worked with it before the welcome existed aren't new: remembered as such, and not welcomed.
  const known =
    !input.force &&
    !!input.contactId &&
    !!input.since &&
    (
      await s.records.query('run', {
        where: [
          { field: 'requesterId', op: 'eq', value: input.contactId },
          { field: 'employeeId', op: 'eq', value: employee.id },
          { field: 'createdAt', op: 'lt', value: input.since },
        ],
        limit: 1,
      })
    ).items.length > 0
  const data: SlackWelcomeData = {
    employeeId: employee.id,
    slackUserId: input.slackUserId,
    ...(input.contactId ? { contactId: input.contactId } : {}),
    via: known ? 'known' : input.via,
    at: s.clock.iso(),
  }
  let rec: { id: string } | null
  try {
    rec = await s.records.create<SlackWelcomeData>(SLACK_WELCOME_KIND, data, { key })
  } catch (err) {
    if (!(err instanceof ConflictError) && !isMpError(err, 'conflict')) throw err
    if (!input.force) return 'already'
    rec = null
  }
  if (known) return 'known'
  try {
    const message = welcomeMessage(await slackProfileOf(s, employee), {
      command: slackCommandOf(employee),
      ...(fields.slackWelcomeText ? { custom: fields.slackWelcomeText } : {}),
    })
    await (instance.integration as SlackIntegration).directMessage(input.slackUserId, message)
  } catch (err) {
    if (rec) await s.records.delete(SLACK_WELCOME_KIND, rec.id).catch(() => {})
    throw err
  }
  return 'sent'
}

/** Slack message types that mean a person wrote to the employee. */
const WRITES_TO_EMPLOYEE = new Set(['message.direct', 'message.mentioned'])

/** After a Slack event is ingested: the welcome, for a person writing to the employee for the first time. */
export function welcomeOnFirstMessage(s: Services) {
  return async (input: { employeeId: string; type: string; slackUserId?: string; contactId?: string; at?: string }) => {
    if (!WRITES_TO_EMPLOYEE.has(input.type) || !input.slackUserId || !input.contactId) return
    try {
      await sendSlackWelcome(s, {
        employeeId: input.employeeId,
        slackUserId: input.slackUserId,
        contactId: input.contactId,
        via: 'first_message',
        ...(input.at ? { since: input.at } : {}),
      })
    } catch (err) {
      s.logger.warn('slack welcome not sent', { employeeId: input.employeeId, err: errorMessage(err) })
    }
  }
}

/**
 * Keeps open Home tabs current: when a run someone asked for changes state, that person's Home tab on that
 * employee's app is refreshed (rate limited per person by the integration; only tabs it published before).
 */
export function wireSlackHomeRefresh(s: Services): () => void {
  return s.bus.subscribe<RunStateChanged>(SessionTopics.runState, async (m: BusMessage<RunStateChanged>) => {
    try {
      if (!s.integrations?.specs.slack) return
      const run = await s.sessions.getRun(m.payload.runId)
      const requester = run?.data.requesterId
      if (!run || !requester) return
      const slackId = slackHandleOf(await s.directory.contacts.get(requester).catch(() => null))
      if (!slackId) return
      const instance = await s.integrations.instanceFor('slack', run.data.employeeId)
      if (!instance.hasToken) return
      await (instance.integration as SlackIntegration).publishHome(slackId, { reason: 'change' })
    } catch (err) {
      s.logger.debug('slack home tab not refreshed', { runId: m.payload.runId, err: errorMessage(err) })
    }
  })
}
