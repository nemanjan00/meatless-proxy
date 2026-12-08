import { type Clock, errorMessage, type FieldDef, type Logger, sleep } from '@mp/core'
import type { Contact, Directory } from '@mp/directory'
import type { ExternalUser } from '@mp/mcp'
import type { Records } from '@mp/records'
import type { Actor } from '@mp/store'
import type { IdentityLookup } from './identity-lookups.ts'
import type { IntegrationInstance } from './instances.ts'
import type { IntegrationSpec } from './specs.ts'

/** How long a picture read from an integration is kept before it's read again. */
export const AVATAR_TTL_MS = 7 * 24 * 60 * 60_000
/** How long after a failed (or skipped) refresh the same contact is tried again on the next event. */
export const AVATAR_RETRY_MS = 60 * 60_000
/** The pause between two lookups of the backfill, so it never hammers the system's API. */
export const AVATAR_BACKFILL_PAUSE_MS = 1000
/** How often the backfill runs (at start, then this often). */
export const AVATAR_SYNC_EVERY_MS = 24 * 60 * 60_000
/** Consecutive failed lookups after which a backfill round stops (the token is gone, the API is down). */
const MAX_FAILURES = 5
/** `avatarSource` when an admin set or cleared the picture: it isn't read from an integration any more. */
export const ADMIN_AVATAR_SOURCE = 'admin'

const AVATAR_ACTOR: Actor = { type: 'system', id: 'avatars' }

/** Hosts a picture may come from: Slack's image CDN, the one the web UI's CSP lets images load from (src/auth/headers.ts). */
const AVATAR_HOST = /(^|\.)slack-edge\.com$/

/** Whether `url` is a picture the web UI may show: https, on Slack's image CDN. */
export function allowedAvatarUrl(url: string): boolean {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && AVATAR_HOST.test(u.hostname) && !u.username && !u.password
  } catch {
    return false
  }
}

/** The contact's profile picture fields (extensions of `contact`). */
export const contactAvatarFields: FieldDef[] = [
  {
    name: 'avatarUrl',
    type: 'string',
    description: "Their profile picture: a public https image URL (from Slack's profile, or set by an admin).",
  },
  {
    name: 'avatarSource',
    type: 'string',
    description:
      "Where avatarUrl comes from: an integration (e.g. slack), read again every week; or admin, when an admin set or cleared it (then it's left alone).",
  },
  { name: 'avatarFetchedAt', type: 'timestamp', description: 'When the picture was last read from avatarSource.' },
]

/** Adds the avatar fields to `contact` (idempotent). */
export function defineAvatarFields(records: Records) {
  const have = new Set((records.kinds.get('contact').extensions ?? []).map((f) => f.name))
  const add = contactAvatarFields.filter((f) => !have.has(f.name))
  if (add.length) records.kinds.extend('contact', add)
}

type AvatarData = Record<string, unknown>

/**
 * Whether the contact's picture should be read from `system` again: not when an admin chose it, not when it
 * comes from another system, and not within `ttlMs` of the last read (pictures or none).
 */
export function avatarStale(data: AvatarData, system: string, now: number, ttlMs = AVATAR_TTL_MS): boolean {
  const source = data.avatarSource as string | undefined
  if (source === ADMIN_AVATAR_SOURCE) return false
  if (source && source !== system) return false
  const at = Date.parse(String(data.avatarFetchedAt ?? ''))
  return !Number.isFinite(at) || now - at >= ttlMs
}

/**
 * The contact fields from what `system` says about the user: their picture, or none (a user who went back to
 * Slack's default loses it here too), with when it was read. Empty when an admin's choice or another
 * system's picture stands. Removed fields are `undefined` (an update removes them).
 */
export function avatarPatch(data: AvatarData, system: string, user: ExternalUser, nowIso: string): Record<string, unknown> {
  const source = data.avatarSource as string | undefined
  if (source === ADMIN_AVATAR_SOURCE || (source && source !== system)) return {}
  const url = user.avatarUrl && allowedAvatarUrl(user.avatarUrl) ? user.avatarUrl : undefined
  return { avatarUrl: url, avatarSource: system, avatarFetchedAt: nowIso }
}

/** `avatarPatch` without the removed fields, for a new contact. */
export function avatarFields(system: string, user: ExternalUser, nowIso: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(avatarPatch({}, system, user, nowIso)).filter(([, v]) => v !== undefined))
}

/** Reads the contact again and writes the picture `system` gave. Returns whether the picture changed. */
export async function applyAvatar(
  directory: Directory,
  contactId: string,
  system: string,
  user: ExternalUser,
  nowIso: string,
): Promise<boolean> {
  const contact = await directory.contacts.get(contactId)
  if (!contact) return false
  const patch = avatarPatch(contact.data, system, user, nowIso)
  if (!Object.keys(patch).length) return false
  await directory.contacts.update(contact.id, patch, { actor: AVATAR_ACTOR })
  return patch.avatarUrl !== contact.data.avatarUrl
}

export interface AvatarSyncDeps {
  directory: Directory
  clock: Clock
  logger: Logger
  specs: Record<string, IntegrationSpec>
  lookupOf(spec: IntegrationSpec): IdentityLookup | undefined
  instanceFor(spec: IntegrationSpec, employeeId: string | undefined): Promise<IntegrationInstance>
}

export interface AvatarSync {
  /**
   * Reads every person's picture that is stale (`avatarStale`), from each system with pictures they have a
   * handle in, one lookup at a time with `pauseMs` between them. Contacts whose picture an admin chose are
   * skipped. Stops after a few failures in a row, or when `signal` aborts.
   */
  backfill(opts?: { pauseMs?: number; signal?: AbortSignal }): Promise<{ checked: number; updated: number }>
  /** Reads one contact's picture now, whatever its age (an admin asked for the integration's picture back). */
  refresh(contactId: string): Promise<boolean>
  /** Runs the backfill now and then every `everyMs` in the background. Returns a stop function. */
  start(opts?: { everyMs?: number; pauseMs?: number }): () => void
}

/**
 * Profile pictures from integrations' directories (docs/spec.md#identity-from-integrations): filled when an
 * integration user is matched or created (./identity.ts), read again lazily when they show up and the picture
 * is a week old, and for everyone else by this backfill. The lookups use the systems' own credentials: the
 * deployment's token, else each employee's, the first that knows the user.
 */
export function createAvatarSync(deps: AvatarSyncDeps): AvatarSync {
  const { directory, clock, logger } = deps
  const systems = Object.values(deps.specs)
    .map((spec) => ({ spec, lookup: deps.lookupOf(spec) }))
    .filter((x): x is { spec: IntegrationSpec; lookup: IdentityLookup } => !!x.lookup?.avatars)

  /** The instances to look users up with: the deployment's, then each employee's, those with a token. */
  const instancesOf = async (spec: IntegrationSpec): Promise<IntegrationInstance[]> => {
    const ids = [undefined, ...(await directory.employees.list({ limit: 1000 })).items.map((e) => e.id)]
    const out: IntegrationInstance[] = []
    const seen = new Set<IntegrationInstance>()
    for (const id of ids) {
      const inst = await deps.instanceFor(spec, id).catch(() => null)
      if (inst?.hasToken && !seen.has(inst)) {
        seen.add(inst)
        out.push(inst)
      }
    }
    return out
  }

  /** The user as the first instance that knows them sees them; null when none does. Throws when all failed. */
  const lookUp = async (lookup: IdentityLookup, instances: IntegrationInstance[], id: string) => {
    let failure: unknown
    for (const inst of instances) {
      try {
        const user = await lookup.lookup(inst.integration, id)
        if (user) return user
      } catch (err) {
        failure = err
      }
    }
    if (failure) throw failure
    return null
  }

  /** The system doesn't know the user (any more): what's there stays, and they're asked about again in a week. */
  const markRead = async (contactId: string, system: string) => {
    const c = await directory.contacts.get(contactId)
    if (!c || !avatarStale(c.data, system, clock.now())) return
    await directory.contacts.update(
      c.id,
      { avatarSource: (c.data.avatarSource as string | undefined) ?? system, avatarFetchedAt: clock.iso() },
      { actor: AVATAR_ACTOR },
    )
  }

  const handleIn = (c: Contact, system: string) => (c.data.handles ?? []).find((h) => h.system === system)

  const backfill: AvatarSync['backfill'] = async (opts = {}) => {
    const pauseMs = opts.pauseMs ?? AVATAR_BACKFILL_PAUSE_MS
    let checked = 0
    let updated = 0
    for (const { spec, lookup } of systems) {
      const due: Contact[] = []
      for (let offset = 0; ; offset += 500) {
        const page = await directory.contacts.list({ where: { kind: 'person' }, limit: 500, offset })
        for (const c of page.items)
          if (c.data.status !== 'left' && handleIn(c, lookup.system) && avatarStale(c.data, lookup.system, clock.now()))
            due.push(c)
        if (page.items.length < 500) break
      }
      if (!due.length) continue
      const instances = await instancesOf(spec)
      if (!instances.length) continue
      let failures = 0
      for (const c of due) {
        if (opts.signal?.aborted) return { checked, updated }
        if (checked > 0 && pauseMs > 0) await sleep(pauseMs)
        checked++
        try {
          const user = await lookUp(lookup, instances, handleIn(c, lookup.system)!.id)
          failures = 0
          if (user && !user.bot) {
            if (await applyAvatar(directory, c.id, lookup.system, user, clock.iso())) updated++
          } else await markRead(c.id, lookup.system)
        } catch (err) {
          failures++
          logger.warn('could not read a profile picture', { system: lookup.system, contactId: c.id, err: errorMessage(err) })
          if (failures >= MAX_FAILURES) {
            logger.warn('profile pictures: too many failures in a row, trying again later', { system: lookup.system })
            break
          }
        }
      }
    }
    if (checked) logger.info('profile pictures read', { checked, updated })
    return { checked, updated }
  }

  const refresh: AvatarSync['refresh'] = async (contactId) => {
    const c = await directory.contacts.get(contactId)
    if (!c) return false
    for (const { spec, lookup } of systems) {
      const h = handleIn(c, lookup.system)
      if (!h) continue
      const user = await lookUp(lookup, await instancesOf(spec), h.id)
      if (!user || user.bot) continue
      return applyAvatar(directory, c.id, lookup.system, user, clock.iso())
    }
    return false
  }

  const start: AvatarSync['start'] = (opts = {}) => {
    if (!systems.length) return () => {}
    const ctrl = new AbortController()
    let running = false
    const round = () => {
      if (running) return
      running = true
      backfill({ signal: ctrl.signal, ...(opts.pauseMs !== undefined ? { pauseMs: opts.pauseMs } : {}) })
        .catch((err) => logger.warn('profile pictures: backfill failed', { err: errorMessage(err) }))
        .finally(() => {
          running = false
        })
    }
    round()
    const timer = setInterval(round, opts.everyMs ?? AVATAR_SYNC_EVERY_MS)
    timer.unref?.()
    return () => {
      ctrl.abort()
      clearInterval(timer)
    }
  }

  return { backfill, refresh, start }
}
