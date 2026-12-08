import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { ContainerRuntime } from '@mp/containers'
import {
  type Clock,
  type EventBus,
  ConflictError,
  DeniedError,
  type KindSchema,
  type Logger,
  NotFoundError,
  UnavailableError,
  ValidationError,
  isMpError,
} from '@mp/core'
import { parseDuration } from '@mp/events'
import type { Directory } from '@mp/directory'
import type { Records } from '@mp/records'
import type { Session, Sessions } from '@mp/sessions'
import type { StoredRecord } from '@mp/store'
import { deriveKey } from './tokens.ts'

/**
 * Shares of a port (docs/spec.md "Sharing a port"): who, besides the session's readers, may open an app running in an
 * environment, until the share expires, is revoked or its environment goes away. Every share, revocation and opening
 * is recorded on the `preview_share` record.
 *
 * - `session` and `company` shares widen who the preview origin's bounce (src/previews/index.ts) lets in: anyone
 *   signed in who is in the audience opens the real preview URL. `/p/<id>` on the harness opens it too.
 * - `people` shares give each person their own link (`<preview origin>/__mp_preview/s/<token>`), signed, bound to the
 *   share, the person and the environment's port: no harness sign-in needed (most people have none), the share is the
 *   permission. A forwarded link works for whoever has it until the share expires or the person is taken off it.
 * - `slack_channel` shares open for the members of one Slack channel, checked when it's opened (cached at most 5
 *   minutes, src/integrations/slack-members.ts): the real preview URL, posted in that channel, works for them after
 *   they sign in (with Slack) once, and stops when they leave the channel.
 * - `public` shares (no sign-in) need `PREVIEW_PUBLIC_SHARES` and an admin's approval; their link carries a key.
 *
 * Keys and personal links are HMACs (SECRETS_KEY) of the share and a salt on the record, so the record holds no
 * secret, and revoking the share or the person invalidates them.
 */

export const PREVIEW_SHARE_KIND = 'preview_share'

export type ShareAudience = 'session' | 'people' | 'company' | 'public' | 'slack_channel'
export const SHARE_AUDIENCES: readonly ShareAudience[] = ['session', 'people', 'company', 'public', 'slack_channel']
/** A Slack conversation a share can be for: a channel or a group DM (a DM is one person: share with `people`). */
const SLACK_CHANNEL_RE = /^[CG][A-Z0-9]{2,}$/

/** How long a share lives when the call doesn't say. */
export const SHARE_DEFAULT_TTL_MS = 24 * 3600_000
/** How long a `people` share (personal links) lives when the call doesn't say. */
export const SHARE_PEOPLE_TTL_MS = 7 * 24 * 3600_000
/** Where the preview origin takes a personal link: `<prefix><share id>.<contact id>.<mac>`. */
export const PERSONAL_LINK_PREFIX = '/__mp_preview/s/'
/** The longest a share may live. */
export const SHARE_MAX_TTL_MS = 30 * 24 * 3600_000
/** Openings kept on the record (the count keeps going). */
export const SHARE_ACCESS_LOG = 50
/** Bus topic: a share was revoked, approved or ended (`{ shareId, sessionId }`). */
export const PREVIEW_SHARE_TOPIC = 'preview.share'

export type ShareStatus = 'active' | 'pending' | 'expired' | 'revoked' | 'ended'

export interface ShareAccess {
  at: string
  /** `contact:<id>`, or `public` for an opening of a public share without sign-in. */
  by: string
  /** `link`: with the person's own link (no sign-in); `signed-in`: through the harness. */
  via?: 'link' | 'signed-in' | 'key'
}

/** Someone taken off a `people` share: their personal link stops working. */
export interface ShareRevokedPerson {
  contactId: string
  at: string
  by: string
}

export interface PreviewShareData extends Record<string, unknown> {
  sessionId: string
  envId: string
  port: number
  employeeId: string
  audience: ShareAudience
  /** `people`: the contacts it is for. */
  people?: string[]
  /** `slack_channel`: the Slack channel (or group DM) id whose members it opens for. */
  slackChannel?: string
  /** `employee:<id>` (env.share) or `contact:<id>` (the UI). */
  createdBy: string
  createdAt: string
  expiresAt: string
  approvedAt?: string
  approvedBy?: string
  revokedAt?: string
  revokedBy?: string
  endedAt?: string
  endedReason?: string
  /** Public and people shares: the salt their keys are derived from (with SECRETS_KEY). Not a secret by itself. */
  keySalt?: string
  /** People taken off a `people` share. */
  revokedPeople?: ShareRevokedPerson[]
  accessCount: number
  lastAccessAt?: string
  accesses?: ShareAccess[]
}
export type PreviewShareRecord = StoredRecord<PreviewShareData>

export const previewShareSchema: KindSchema = {
  kind: PREVIEW_SHARE_KIND,
  prefix: 'psh',
  description: "A link to an app running in an environment's port, for an audience, until it expires or is revoked.",
  core: [
    { name: 'sessionId', type: 'ref', ref: 'session', required: true },
    { name: 'envId', type: 'string', required: true },
    { name: 'port', type: 'number', required: true },
    { name: 'employeeId', type: 'string', required: true },
    { name: 'audience', type: 'enum', values: [...SHARE_AUDIENCES], required: true },
    { name: 'people', type: 'list', of: { type: 'string' } },
    { name: 'slackChannel', type: 'string' },
    { name: 'createdBy', type: 'string', required: true },
    { name: 'createdAt', type: 'timestamp', required: true },
    { name: 'expiresAt', type: 'timestamp', required: true },
    { name: 'approvedAt', type: 'timestamp' },
    { name: 'approvedBy', type: 'string' },
    { name: 'revokedAt', type: 'timestamp' },
    { name: 'revokedBy', type: 'string' },
    { name: 'endedAt', type: 'timestamp' },
    { name: 'endedReason', type: 'string' },
    { name: 'keySalt', type: 'string' },
    { name: 'revokedPeople', type: 'json' },
    { name: 'accessCount', type: 'number', required: true },
    { name: 'lastAccessAt', type: 'timestamp' },
    { name: 'accesses', type: 'json' },
  ],
}

/** A share as the API and the tools show it. `publicUrl` (with the key) only for those who may hand it out. */
export interface PreviewShareView {
  id: string
  sessionId: string
  envId: string
  port: number
  employeeId: string
  audience: ShareAudience
  people?: string[]
  slackChannel?: string
  status: ShareStatus
  /** The share's link on the harness (`/p/<id>`): signs in and checks the audience. */
  url: string
  /** The app's own address on the preview origin: anyone allowed opens it (the bounce signs them in). */
  previewUrl?: string
  publicUrl?: string
  /** `people` shares: each person's own link (`url` only for those who may hand it out). */
  personal?: { contactId: string; url?: string; revokedAt?: string }[]
  createdBy: string
  createdAt: string
  expiresAt: string
  approvedAt?: string
  approvedBy?: string
  revokedAt?: string
  revokedBy?: string
  endedAt?: string
  endedReason?: string
  accessCount: number
  lastAccessAt?: string
  accesses: ShareAccess[]
}

export interface CreateShareInput {
  sessionId: string
  port: number
  audience?: unknown
  people?: unknown
  /** For audience `slack_channel`: the Slack channel id (`C…`, `G…`). */
  slackChannel?: unknown
  /** A duration (`24h`, `3 days`) or seconds. Default 24 hours (7 days for people), at most 30 days. */
  expiresIn?: unknown
  /** Who shares: an employee (env.share) or a signed-in person (the UI; `admin` approves a public share at once). */
  by: { kind: 'employee'; id: string } | { kind: 'contact'; id: string; admin: boolean }
}

export interface PreviewSharesDeps {
  records: Records
  sessions: Sessions
  directory: Pick<Directory, 'contacts'>
  containers: ContainerRuntime | null
  clock: Clock
  logger: Logger
  /** `PUBLIC_URL`: links are absolute with it, paths without. */
  publicUrl?: string | undefined
  /** `PREVIEW_PUBLIC_SHARES`. */
  publicShares: boolean
  /** SECRETS_KEY, for public shares' keys. Without it they are random per process (links die on restart). */
  secretsKey?: string | undefined
  /** Told when a share is revoked, approved or ended (`preview.share`), so the preview listener forgets its verdict. */
  bus?: EventBus
  /** The origin of a preview (`https://<env>-<port>.<PREVIEW_DOMAIN>`), absolute; null when previews are off. */
  previewOriginOf?: (envId: string, port: number) => string | null
  /** The address to open a preview at (its origin's `/`, or the port-mode entry point); null when previews are off. */
  previewUrlOf?: (envId: string, port: number) => string | null
}

/** `<base><path>`, or the path alone without a base. */
export const absoluteUrl = (base: string | undefined, path: string) => (base ? `${base.replace(/\/+$/, '')}${path}` : path)

/** The path of a share's link on the harness. */
export const sharePath = (id: string) => `/p/${encodeURIComponent(id)}`

/** The milliseconds a share lives: a duration, seconds, or the default; never more than the maximum. */
export function shareTtlMs(v: unknown, def = SHARE_DEFAULT_TTL_MS): number {
  if (v === undefined || v === null || v === '') return def
  let ms: number
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v <= 0) throw new ValidationError('expiresIn must be a positive number of seconds or a duration')
    ms = v * 1000
  } else if (typeof v === 'string' && /^\d+$/.test(v.trim())) ms = Number(v.trim()) * 1000
  else ms = parseDuration(v)
  if (ms < 60_000) throw new ValidationError('a share must live at least a minute')
  if (ms > SHARE_MAX_TTL_MS) throw new ValidationError('a share lives at most 30 days')
  return Math.round(ms)
}

const envOf = (s: Session): { id: string; expose?: number[] } | null => {
  const e = s.data.meta?.env as unknown as { id?: unknown; expose?: unknown } | undefined
  return e && typeof e === 'object' && typeof e.id === 'string'
    ? { id: e.id, ...(Array.isArray(e.expose) ? { expose: e.expose.filter((p): p is number => Number.isInteger(p)) } : {}) }
    : null
}

export class PreviewShares {
  private readonly key: Buffer

  constructor(private readonly d: PreviewSharesDeps) {
    if (!d.records.kinds.has(PREVIEW_SHARE_KIND)) d.records.kinds.define(previewShareSchema)
    this.key = deriveKey(d.secretsKey ?? randomBytes(32).toString('hex'), 'preview share')
  }

  /** Whether public shares are allowed in this deployment. */
  get publicAllowed(): boolean {
    return this.d.publicShares
  }

  url(id: string): string {
    return absoluteUrl(this.d.publicUrl, sharePath(id))
  }

  /** A public share's key: an HMAC of its id and salt, so revoking or re-salting invalidates it. */
  keyOf(r: PreviewShareRecord): string | null {
    if (!r.data.keySalt) return null
    return createHmac('sha256', this.key).update(`${r.id}.${r.data.keySalt}`).digest('base64url').slice(0, 32)
  }

  checkKey(r: PreviewShareRecord, key: string): boolean {
    return r.data.audience === 'public' && same(this.keyOf(r), key)
  }

  /** A person's own key for a `people` share: an HMAC of the share, the person and the salt. */
  personalKeyOf(r: PreviewShareRecord, contactId: string): string | null {
    if (!r.data.keySalt || r.data.audience !== 'people') return null
    return createHmac('sha256', this.key)
      .update(`person\0${r.id}\0${contactId}\0${r.data.keySalt}`)
      .digest('base64url')
      .slice(0, 32)
  }

  /** A person's own link to a `people` share, on the preview origin; null when previews are off. */
  personalLinkOf(r: PreviewShareRecord, contactId: string): string | null {
    const origin = this.d.previewOriginOf?.(r.data.envId, r.data.port)
    const key = this.personalKeyOf(r, contactId)
    return origin && key ? `${origin}${PERSONAL_LINK_PREFIX}${r.id}.${contactId}.${key}` : null
  }

  /** Whether a person is on a `people` share now (listed, and not taken off it). */
  hasPerson(r: PreviewShareRecord, contactId: string): boolean {
    return (
      r.data.audience === 'people' &&
      (r.data.people ?? []).includes(contactId) &&
      !(r.data.revokedPeople ?? []).some((p) => p.contactId === contactId)
    )
  }

  /** Checks a personal link's key: the person must still be on the share. */
  checkPersonal(r: PreviewShareRecord, contactId: string, key: string): boolean {
    return this.hasPerson(r, contactId) && same(this.personalKeyOf(r, contactId), key)
  }

  status(r: PreviewShareRecord, now = this.d.clock.now()): ShareStatus {
    if (r.data.revokedAt) return 'revoked'
    if (r.data.endedAt) return 'ended'
    if (Date.parse(r.data.expiresAt) <= now) return 'expired'
    if (r.data.audience === 'public' && (!r.data.approvedAt || !this.d.publicShares)) return 'pending'
    return 'active'
  }

  view(r: PreviewShareRecord, opts: { withKey?: boolean } = {}): PreviewShareView {
    const x = r.data
    const key = opts.withKey && x.audience === 'public' ? this.keyOf(r) : null
    const previewUrl = x.audience !== 'public' ? this.d.previewUrlOf?.(x.envId, x.port) : null
    const revoked = new Map((x.revokedPeople ?? []).map((p) => [p.contactId, p.at]))
    const personal =
      x.audience === 'people'
        ? (x.people ?? []).map((contactId) => {
            const url = opts.withKey && !revoked.has(contactId) ? this.personalLinkOf(r, contactId) : null
            const at = revoked.get(contactId)
            return { contactId, ...(url ? { url } : {}), ...(at ? { revokedAt: at } : {}) }
          })
        : null
    return {
      id: r.id,
      sessionId: x.sessionId,
      envId: x.envId,
      port: x.port,
      employeeId: x.employeeId,
      audience: x.audience,
      ...(x.people?.length ? { people: x.people } : {}),
      ...(x.slackChannel ? { slackChannel: x.slackChannel } : {}),
      status: this.status(r),
      url: this.url(r.id),
      ...(previewUrl ? { previewUrl } : {}),
      ...(key ? { publicUrl: `${this.url(r.id)}?key=${key}` } : {}),
      ...(personal ? { personal } : {}),
      createdBy: x.createdBy,
      createdAt: x.createdAt,
      expiresAt: x.expiresAt,
      ...(x.approvedAt ? { approvedAt: x.approvedAt, ...(x.approvedBy ? { approvedBy: x.approvedBy } : {}) } : {}),
      ...(x.revokedAt ? { revokedAt: x.revokedAt, ...(x.revokedBy ? { revokedBy: x.revokedBy } : {}) } : {}),
      ...(x.endedAt ? { endedAt: x.endedAt, ...(x.endedReason ? { endedReason: x.endedReason } : {}) } : {}),
      accessCount: x.accessCount ?? 0,
      ...(x.lastAccessAt ? { lastAccessAt: x.lastAccessAt } : {}),
      accesses: Array.isArray(x.accesses) ? x.accesses : [],
    }
  }

  async get(id: string): Promise<PreviewShareRecord | null> {
    if (!id.startsWith('psh_')) return null
    return this.d.records.get<PreviewShareData>(PREVIEW_SHARE_KIND, id).catch(() => null)
  }

  async require(id: string): Promise<PreviewShareRecord> {
    const r = await this.get(id)
    if (!r) throw new NotFoundError('share', id)
    return r
  }

  /** A session's shares, newest first. */
  async forSession(sessionId: string): Promise<PreviewShareRecord[]> {
    const page = await this.d.records.query<PreviewShareData>(PREVIEW_SHARE_KIND, {
      where: { sessionId },
      orderBy: { field: 'createdAt', dir: 'desc' },
      limit: 200,
    })
    return page.items
  }

  /** Every share, newest first (Settings → Shares). */
  async all(limit = 500): Promise<PreviewShareRecord[]> {
    const page = await this.d.records.query<PreviewShareData>(PREVIEW_SHARE_KIND, {
      orderBy: { field: 'createdAt', dir: 'desc' },
      limit,
    })
    return page.items
  }

  /** Shares a port of the session's running environment. */
  async create(input: CreateShareInput): Promise<PreviewShareRecord> {
    const audience = (input.audience ?? 'session') as ShareAudience
    if (!SHARE_AUDIENCES.includes(audience))
      throw new ValidationError('audience must be session, people, company, slack_channel or public')
    const slackChannel = audience === 'slack_channel' ? String(input.slackChannel ?? '').trim() : undefined
    if (slackChannel !== undefined && !SLACK_CHANNEL_RE.test(slackChannel))
      throw new ValidationError('slack_channel needs the Slack channel id (C… or G…); for a DM, share with the person (people)')
    const port = Number(input.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ValidationError('port must be a port number')
    const ttl = shareTtlMs(
      input.expiresIn,
      audience === 'people' || audience === 'slack_channel' ? SHARE_PEOPLE_TTL_MS : SHARE_DEFAULT_TTL_MS,
    )
    const session = await this.d.sessions.get(input.sessionId)
    if (!session) throw new NotFoundError('session', input.sessionId)
    const env = envOf(session)
    if (!env) throw new ValidationError('this session has no environment: env.up with expose first')
    if (!(env.expose ?? []).includes(port))
      throw new ValidationError(`port ${port} is not exposed: env.up { restart: true, expose: [${port}] } first`)
    if (!this.d.containers) throw new UnavailableError('this deployment runs no environments')
    const info = await this.d.containers.getEnv(env.id)
    if (info?.status !== 'running') throw new ValidationError('the environment is not running: env.up first')
    let people: string[] | undefined
    if (audience === 'people') {
      if (!Array.isArray(input.people) || !input.people.length || !input.people.every((p) => typeof p === 'string' && p))
        throw new ValidationError('people must list the contact ids it is for')
      people = [...new Set(input.people as string[])]
      for (const id of people) {
        const c = await this.d.directory.contacts.get(id).catch(() => null)
        if (c?.data.kind !== 'person' || c.data.deactivatedAt || c.data.status === 'left')
          throw new ValidationError(`not a person who works here: ${id}`)
      }
    }
    if (audience === 'public' && !this.d.publicShares)
      throw new DeniedError('public shares are off in this deployment (PREVIEW_PUBLIC_SHARES): share it with people who sign in')
    const now = this.d.clock.now()
    const by = input.by.kind === 'employee' ? `employee:${input.by.id}` : `contact:${input.by.id}`
    const approved = audience === 'public' && input.by.kind === 'contact' && input.by.admin
    const data: PreviewShareData = {
      sessionId: session.id,
      envId: env.id,
      port,
      employeeId: session.data.employeeId,
      audience,
      ...(people ? { people } : {}),
      ...(slackChannel ? { slackChannel } : {}),
      createdBy: by,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttl).toISOString(),
      ...(approved ? { approvedAt: new Date(now).toISOString(), approvedBy: by } : {}),
      ...(audience === 'public' || audience === 'people' ? { keySalt: randomBytes(12).toString('base64url') } : {}),
      accessCount: 0,
      accesses: [],
    }
    const r = await this.d.records.create<PreviewShareData>(PREVIEW_SHARE_KIND, data)
    this.d.logger.info('port shared', { shareId: r.id, sessionId: session.id, envId: env.id, port, audience, by })
    return r
  }

  async approve(id: string, contactId: string): Promise<PreviewShareRecord> {
    const r = await this.require(id)
    if (r.data.audience !== 'public') throw new ValidationError('only public shares need approval')
    if (!this.d.publicShares) throw new DeniedError('public shares are off in this deployment (PREVIEW_PUBLIC_SHARES)')
    const st = this.status(r)
    if (st !== 'pending') throw new ConflictError(`the share is ${st}`)
    const out = await this.patch(r.id, { approvedAt: this.d.clock.iso(), approvedBy: `contact:${contactId}` })
    this.d.logger.info('public share approved', { shareId: id, by: contactId })
    return out
  }

  async revoke(id: string, by: string): Promise<PreviewShareRecord> {
    const r = await this.require(id)
    if (r.data.revokedAt || r.data.endedAt) return r
    const out = await this.patch(r.id, { revokedAt: this.d.clock.iso(), revokedBy: by })
    this.d.logger.info('share revoked', { shareId: id, by })
    return out
  }

  /** Takes one person off a `people` share: their own link stops working; the others keep theirs. */
  async revokePerson(id: string, contactId: string, by: string): Promise<PreviewShareRecord> {
    const r = await this.require(id)
    if (r.data.audience !== 'people' || !(r.data.people ?? []).includes(contactId))
      throw new NotFoundError('person on the share', contactId)
    if (!this.hasPerson(r, contactId)) return r
    const out = await this.patch(r.id, {
      revokedPeople: [...(r.data.revokedPeople ?? []), { contactId, at: this.d.clock.iso(), by }],
    })
    this.d.logger.info('person taken off a share', { shareId: id, contactId, by })
    return out
  }

  /** Ends every live share of an environment (it was stopped or replaced). */
  async endForEnv(envId: string, reason: string): Promise<number> {
    const page = await this.d.records.query<PreviewShareData>(PREVIEW_SHARE_KIND, { where: { envId }, limit: 500 })
    let n = 0
    for (const r of page.items) {
      if (r.data.revokedAt || r.data.endedAt) continue
      await this.patch(r.id, { endedAt: this.d.clock.iso(), endedReason: reason }).catch((e) => {
        if (!isMpError(e, 'not_found')) throw e
      })
      n++
    }
    if (n) this.d.logger.info('shares ended with their environment', { envId, count: n, reason })
    return n
  }

  /**
   * Why the share can't be opened now, or null when it can: it is active, and its environment is still the session's,
   * running, with the port exposed. A share found dead because its environment went is marked ended.
   */
  async unavailable(r: PreviewShareRecord): Promise<string | null> {
    const st = this.status(r)
    if (st === 'pending')
      return this.d.publicShares ? 'this share is waiting for an admin to approve it' : 'public shares are off'
    if (st !== 'active') return `this share has ${st === 'expired' ? 'expired' : st === 'revoked' ? 'been revoked' : 'ended'}`
    const session = await this.d.sessions.get(r.data.sessionId)
    const env = session ? envOf(session) : null
    const info = env?.id === r.data.envId && this.d.containers ? await this.d.containers.getEnv(r.data.envId) : null
    if (!env || env.id !== r.data.envId || !info) {
      await this.endForEnv(r.data.envId, 'environment gone').catch(() => {})
      return 'this share has ended: its environment is gone'
    }
    if (info.status !== 'running') return 'the environment is stopped'
    if (!(env.expose ?? []).includes(r.data.port)) return 'the port is no longer exposed'
    return null
  }

  /** Records an opening (who, when, how) on the share. */
  async recordAccess(id: string, by: string, via?: ShareAccess['via']): Promise<void> {
    for (let i = 0; i < 3; i++) {
      const r = await this.get(id)
      if (!r) return
      const at = this.d.clock.iso()
      const accesses = [...(Array.isArray(r.data.accesses) ? r.data.accesses : []), { at, by, ...(via ? { via } : {}) }].slice(
        -SHARE_ACCESS_LOG,
      )
      try {
        await this.d.records.update<PreviewShareData>(
          PREVIEW_SHARE_KIND,
          id,
          { accessCount: (r.data.accessCount ?? 0) + 1, lastAccessAt: at, accesses },
          { expectedVersion: r.version },
        )
        return
      } catch (e) {
        if (!isMpError(e, 'conflict')) throw e
      }
    }
  }

  private async patch(id: string, patch: Partial<PreviewShareData>): Promise<PreviewShareRecord> {
    const r = await this.d.records.update<PreviewShareData>(PREVIEW_SHARE_KIND, id, patch)
    this.d.bus?.publish(PREVIEW_SHARE_TOPIC, { shareId: id, sessionId: r.data.sessionId })
    return r
  }
}

/** Constant-time equality of a key against the expected one (null: never). */
function same(want: string | null, got: string): boolean {
  if (!want || !got) return false
  const a = Buffer.from(want)
  const b = Buffer.from(got)
  return a.length === b.length && timingSafeEqual(a, b)
}
