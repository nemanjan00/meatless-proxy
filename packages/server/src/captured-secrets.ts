import { createHmac } from 'node:crypto'
import {
  ConflictError,
  DeniedError,
  NotFoundError,
  ValidationError,
  errorMessage,
  type Clock,
  type Hooks,
  type Json,
  type KindSchema,
  type Logger,
} from '@mp/core'
import type { Events, IngestInput } from '@mp/events'
import type { Records } from '@mp/records'
import { afterToolCall } from '@mp/runner'
import {
  PLACEHOLDER_RE,
  SECRET_NAME_RE,
  detectSecrets,
  replaceValues,
  secretPlaceholder,
  uniqueName,
  type SecretScope,
  type SecretStore,
} from '@mp/secrets'
import type { Store, StoredRecord } from '@mp/store'
import { reservedSecret } from './env-secrets.ts'

/**
 * Secrets people paste into messages (docs/spec.md "Keys pasted into messages"). An incoming message is
 * screened before anything stores it: each key-shaped value (`@mp/secrets` `detectSecrets`) is saved as a
 * pending secret, encrypted in the secret store and scoped to the person who sent it and the employee it
 * went to, and the text that is kept (the event, the chat message, the history, the logs) has a placeholder
 * instead: `[secret: OPENAI_API_KEY — saved, use it by name]`. The employee uses it by name (env.up
 * `secrets`) on that person's behalf, never seeing it, until an admin or the sender keeps it for the
 * employee, or deletes it. Its value is masked in every tool output and log line, like any secret.
 */

export const CAPTURED_SECRET_KIND = 'captured_secret'
/** Captured where no employee is known (a harness chat message): usable by any employee working for the sender. */
export const ANY_EMPLOYEE = '*'
/** Captured from someone the harness doesn't know: only an admin can keep it. */
export const UNKNOWN_SENDER = 'unknown'

export interface CapturedSecretData {
  [field: string]: unknown
  /** The secret's name while pending (in the requester scope). */
  name: string
  status: 'pending' | 'kept' | 'deleted'
  /** The employee it was sent to, or `*`. */
  employeeId: string
  /** The contact who sent it, or `unknown`. */
  contactId: string
  /** What it looked like (`openai`, `github`, `generic`…). */
  detected: string
  /** The event source it came in by: `integration:slack`, `chat`… */
  source: string
  /** Posted where others could read it (a channel, not a DM): it should be rotated. */
  shared: boolean
  /** HMAC of the value: finds it again without keeping it in the record. */
  fingerprint: string
  createdAt: string
  /** Kept: the employee-scoped secret it became. */
  keptAs?: string
  keptFor?: string
  decidedAt?: string
  decidedBy?: string
}
export type CapturedSecret = StoredRecord<CapturedSecretData>

export const capturedSecretSchema: KindSchema = {
  kind: CAPTURED_SECRET_KIND,
  prefix: 'cps',
  description:
    'A key someone pasted into a message, taken out of it and saved as a secret. Holds no value: the value is in the secret store.',
  titleField: 'name',
  core: [
    { name: 'name', type: 'string', required: true },
    { name: 'status', type: 'enum', values: ['pending', 'kept', 'deleted'], required: true },
    { name: 'employeeId', type: 'string', required: true },
    { name: 'contactId', type: 'string', required: true },
    { name: 'detected', type: 'string', required: true },
    { name: 'source', type: 'string', required: true },
    { name: 'shared', type: 'boolean', required: true },
    { name: 'fingerprint', type: 'string', required: true },
    { name: 'createdAt', type: 'timestamp', required: true },
    { name: 'keptAs', type: 'string' },
    { name: 'keptFor', type: 'string' },
    { name: 'decidedAt', type: 'timestamp' },
    { name: 'decidedBy', type: 'string' },
  ],
}

export interface ScreenContext {
  employeeId?: string
  contactId?: string
  source: string
  shared: boolean
}

export interface Screened<T> {
  value: T
  /** The names of every secret now in it as a placeholder. */
  names: string[]
  /** The names saved by this call (not seen before). */
  fresh: string[]
}

export interface CapturedSecrets {
  /** Takes every key-shaped value out of `input` (a string, or deeply in JSON), saving each as a pending secret. */
  screen<T extends Json | string>(input: T, ctx: ScreenContext): Promise<Screened<T>>
  /**
   * Masks the values of captured secrets in `input` (placeholders for pending and kept ones). With
   * `detect`, also masks key-shaped values matching a deleted one. Returns `input` itself when nothing changed.
   */
  redact<T>(input: T, opts?: { detect?: boolean }): Promise<T>
  /** The same, synchronously, with the values loaded last (for log lines). */
  redactNow<T>(input: T): T
  /** Newest first. */
  list(q?: { contactId?: string; status?: CapturedSecretData['status'] }): Promise<CapturedSecret[]>
  get(id: string): Promise<CapturedSecret | null>
  /** Keeps a pending one for its employee (or `employeeId`, when it came with none): an employee secret, allowed in environments. */
  keep(id: string, by: Decider, o?: { name?: string; employeeId?: string }): Promise<CapturedSecret>
  /** Deletes its value. The record stays, without the value, so the key is still masked if it turns up again. */
  remove(id: string, by: Decider): Promise<CapturedSecret>
  /** Names of the pending secrets an employee may use on this person's behalf. */
  usableNames(employeeId: string, requesterId: string): Promise<string[]>
  /** Reloads the values now (after a change elsewhere). */
  refresh(): Promise<void>
}

export interface Decider {
  contactId: string
  admin: boolean
}

export interface CapturedSecretsOptions {
  records: Records
  secrets: SecretStore
  /** Keys the fingerprints (e.g. the `SECRETS_KEY`). */
  key: string
  clock: Clock
  logger: Logger
  /** How long loaded values are trusted before they're reloaded (other processes capture too). Default 5 s. */
  cacheMs?: number
  /** Allows a kept secret's name in an employee's environments. */
  allowInEnvironments?: (employeeId: string, name: string) => Promise<void>
}

const MASK = '[secret]'

const requesterScope = (d: Pick<CapturedSecretData, 'employeeId' | 'contactId'>): SecretScope => ({
  type: 'requester',
  employeeId: d.employeeId,
  contactId: d.contactId,
})

/** Every string in a JSON value (or the string itself). */
function stringsOf(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v)
  else if (Array.isArray(v)) for (const x of v) stringsOf(x, out)
  else if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype)
    for (const x of Object.values(v)) stringsOf(x, out)
  return out
}

/** Applies `fn` to every string, deeply; returns the same object when nothing changed. Leaves class instances alone. */
export function mapStrings<T>(v: T, fn: (s: string) => string): T {
  if (typeof v === 'string') return fn(v) as T
  if (Array.isArray(v)) {
    let changed = false
    const out = v.map((x) => {
      const y = mapStrings(x, fn)
      if (y !== x) changed = true
      return y
    })
    return (changed ? out : v) as T
  }
  if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    let changed = false
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v)) {
      const y = mapStrings(x, fn)
      if (y !== x) changed = true
      out[k] = y
    }
    return (changed ? out : v) as T
  }
  return v
}

export function createCapturedSecrets(opts: CapturedSecretsOptions): CapturedSecrets {
  const { records, secrets, clock, logger } = opts
  if (!records.kinds.has(CAPTURED_SECRET_KIND)) records.kinds.define(capturedSecretSchema)
  const cacheMs = opts.cacheMs ?? 5000
  const fingerprint = (value: string) => createHmac('sha256', opts.key).update(`captured-secret\0${value}`).digest('hex')

  // ── The values, for masking ────────────────────────────────────────────────
  /** Per record: the version its value was read at, the value and what replaces it. */
  let loaded = new Map<string, { version: number; value?: string; replacement: string; fingerprint: string }>()
  let replacements = new Map<string, string>()
  let tombstones = new Set<string>()
  let loadedAt = Number.NEGATIVE_INFINITY
  let loading: Promise<void> | null = null

  const secretValueOf = async (r: CapturedSecret): Promise<string | undefined> => {
    const d = r.data
    if (d.status === 'deleted') return undefined
    const ctx =
      d.status === 'kept' && d.keptAs && d.keptFor
        ? { employeeId: d.keptFor }
        : { ...(d.employeeId !== ANY_EMPLOYEE ? { employeeId: d.employeeId } : {}), requesterId: d.contactId }
    const name = d.status === 'kept' && d.keptAs ? d.keptAs : d.name
    return (await secrets.resolve([name], ctx))[name]
  }

  const load = async () => {
    const page = await records.query<CapturedSecretData>(CAPTURED_SECRET_KIND, { limit: 100_000 })
    const next = new Map<string, { version: number; value?: string; replacement: string; fingerprint: string }>()
    for (const r of page.items) {
      const had = loaded.get(r.id)
      if (had && had.version === r.version) {
        next.set(r.id, had)
        continue
      }
      let value: string | undefined
      try {
        value = await secretValueOf(r)
      } catch (err) {
        logger.warn('a captured secret could not be read for masking', { id: r.id, err: errorMessage(err) })
      }
      // A value that changed under its name (a kept one set again) isn't this key any more.
      if (value !== undefined && fingerprint(value) !== r.data.fingerprint) value = undefined
      const name = r.data.status === 'kept' && r.data.keptAs ? r.data.keptAs : r.data.name
      next.set(r.id, {
        version: r.version,
        ...(value !== undefined ? { value } : {}),
        replacement: r.data.status === 'deleted' ? MASK : secretPlaceholder(name),
        fingerprint: r.data.fingerprint,
      })
    }
    loaded = next
    replacements = new Map([...next.values()].filter((x) => x.value !== undefined).map((x) => [x.value!, x.replacement]))
    tombstones = new Set([...next.values()].map((x) => x.fingerprint))
    loadedAt = clock.now()
  }

  const ensure = async (force = false) => {
    if (!force && clock.now() - loadedAt < cacheMs) return
    if (!loading)
      loading = load().finally(() => {
        loading = null
      })
    await loading
  }

  const maskString = (s: string, detect: boolean): string => {
    let out = replaceValues(s, replacements)
    if (detect && tombstones.size)
      for (const d of detectSecrets(out)) if (tombstones.has(fingerprint(d.value))) out = out.split(d.value).join(MASK)
    return out
  }

  const redactWith = <T>(input: T, detect: boolean): T => {
    if (!replacements.size && !(detect && tombstones.size)) return input
    return mapStrings(input, (s) => maskString(s, detect))
  }

  // ── Capturing ───────────────────────────────────────────────────────────────
  const capture = async (
    value: string,
    suggested: string,
    detected: string,
    ctx: ScreenContext,
    taken: Set<string>,
  ): Promise<{ name: string; fresh: boolean }> => {
    const employeeId = ctx.employeeId ?? ANY_EMPLOYEE
    const contactId = ctx.contactId ?? UNKNOWN_SENDER
    const fp = fingerprint(value)
    const key = `${employeeId}:${contactId}:${fp}`
    const existing = await records.getByKey<CapturedSecretData>(CAPTURED_SECRET_KIND, key)
    if (existing && existing.data.status !== 'deleted') {
      taken.add(existing.data.name)
      return {
        name: existing.data.status === 'kept' && existing.data.keptAs ? existing.data.keptAs : existing.data.name,
        fresh: false,
      }
    }
    // The harness's own credentials' names (GITHUB_TOKEN, SLACK_BOT_TOKEN…) are never a person's key.
    let base = SECRET_NAME_RE.test(suggested) ? suggested : 'API_KEY'
    if (reservedSecret(base)) base = `MY_${base}`
    const name = uniqueName(base, taken)
    taken.add(name)
    const scope = requesterScope({ employeeId, contactId })
    await secrets.set(name, value, scope, 'system')
    const data: CapturedSecretData = {
      name,
      status: 'pending',
      employeeId,
      contactId,
      detected,
      source: ctx.source,
      shared: ctx.shared,
      fingerprint: fp,
      createdAt: clock.iso(),
    }
    try {
      if (existing) await records.update<CapturedSecretData>(CAPTURED_SECRET_KIND, existing.id, data, { replace: true })
      else await records.create<CapturedSecretData>(CAPTURED_SECRET_KIND, data, { key })
    } catch (err) {
      if (!(err instanceof ConflictError)) throw err
      // The same message screened twice at once (Slack sends a mention as two events): one record wins.
      const winner = await records.getByKey<CapturedSecretData>(CAPTURED_SECRET_KIND, key)
      if (!winner) throw err
      if (winner.data.name !== name) await secrets.delete(name, scope)
      return { name: winner.data.name, fresh: false }
    }
    logger.info('a key in a message was saved as a pending secret', {
      name,
      detected,
      source: ctx.source,
      employeeId,
      contactId,
    })
    return { name, fresh: true }
  }

  const pendingNames = async (employeeId: string, contactId: string) =>
    (
      await records.query<CapturedSecretData>(CAPTURED_SECRET_KIND, {
        where: { employeeId, contactId, status: 'pending' },
        limit: 1000,
      })
    ).items.map((r) => r.data.name)

  const decide = async (id: string, by: Decider) => {
    const r = await records.get<CapturedSecretData>(CAPTURED_SECRET_KIND, id)
    if (!r) throw new NotFoundError(CAPTURED_SECRET_KIND, id)
    if (!by.admin && by.contactId !== r.data.contactId)
      throw new DeniedError('only an admin or the person who sent it can keep or delete a saved key')
    return r
  }

  const service: CapturedSecrets = {
    async screen(input, ctx) {
      const found = new Map<string, { name: string; kind: string }>()
      for (const s of stringsOf(input))
        for (const d of detectSecrets(s)) if (!found.has(d.value)) found.set(d.value, { name: d.name, kind: d.kind })
      await ensure()
      const map = new Map<string, string>()
      const fresh: string[] = []
      if (found.size) {
        const taken = new Set(await pendingNames(ctx.employeeId ?? ANY_EMPLOYEE, ctx.contactId ?? UNKNOWN_SENDER))
        // Names already in this employee's or the deployment's scope stay theirs: a pasted key gets its own.
        for (const m of await secrets.list())
          if (m.scope.type === 'global' || (m.scope.type === 'employee' && m.scope.id === ctx.employeeId)) taken.add(m.name)
        for (const [value, d] of found) {
          const r = await capture(value, d.name, d.kind, ctx, taken)
          map.set(value, secretPlaceholder(r.name))
          if (r.fresh) fresh.push(r.name)
        }
        await ensure(true)
      }
      // Keys captured before (from someone else, or in an earlier message) that the detector doesn't see here.
      for (const [v, rep] of replacements) if (!map.has(v)) map.set(v, rep)
      const value = mapStrings(input, (s) => replaceValues(s, map))
      const names = new Set<string>()
      for (const s of stringsOf(value)) for (const m of s.matchAll(PLACEHOLDER_RE)) names.add(m[1]!)
      return { value, names: [...names], fresh }
    },

    async redact(input, o = {}) {
      try {
        await ensure()
      } catch (err) {
        logger.warn('captured secrets could not be loaded: masking with the ones loaded before', { err: errorMessage(err) })
      }
      return redactWith(input, !!o.detect)
    },

    redactNow: (input) => redactWith(input, false),

    async list(q = {}) {
      const where: Record<string, Json> = {}
      if (q.contactId) where.contactId = q.contactId
      if (q.status) where.status = q.status
      const page = await records.query<CapturedSecretData>(CAPTURED_SECRET_KIND, {
        where,
        orderBy: { field: 'createdAt', dir: 'desc' },
        limit: 1000,
      })
      return page.items
    },

    get: (id) => records.get<CapturedSecretData>(CAPTURED_SECRET_KIND, id),

    async keep(id, by, o = {}) {
      const r = await decide(id, by)
      if (r.data.status !== 'pending') throw new ConflictError(`${r.data.name} is ${r.data.status} already`)
      const employeeId = r.data.employeeId !== ANY_EMPLOYEE ? r.data.employeeId : o.employeeId
      if (!employeeId) throw new ValidationError('it came with no employee: say which employee keeps it (employeeId)')
      const name = (o.name ?? r.data.name).trim()
      if (!SECRET_NAME_RE.test(name)) throw new ValidationError(`not a secret name: ${JSON.stringify(name)}`)
      if (reservedSecret(name)) throw new ValidationError(`${name} is one of the harness's own credentials: pick another name`)
      const clash = (await secrets.list()).find(
        (m) => m.name === name && (m.scope.type === 'global' || (m.scope.type === 'employee' && m.scope.id === employeeId)),
      )
      if (clash)
        throw new ConflictError(
          `a secret named ${name} exists ${clash.scope.type === 'global' ? 'for everyone' : 'for this employee'}: keep it under another name`,
        )
      const value = await secretValueOf(r)
      if (value === undefined) throw new NotFoundError('secret value', r.data.name)
      await secrets.set(name, value, { type: 'employee', id: employeeId }, by.contactId)
      await opts.allowInEnvironments?.(employeeId, name)
      await secrets.delete(r.data.name, requesterScope(r.data))
      const kept = await records.update<CapturedSecretData>(CAPTURED_SECRET_KIND, r.id, {
        status: 'kept',
        keptAs: name,
        keptFor: employeeId,
        decidedAt: clock.iso(),
        decidedBy: by.contactId,
      })
      logger.info('a saved key was kept', { id, name, employeeId, by: by.contactId })
      await ensure(true)
      return kept
    },

    async remove(id, by) {
      const r = await decide(id, by)
      if (r.data.status === 'deleted') return r
      if (r.data.status === 'pending') await secrets.delete(r.data.name, requesterScope(r.data))
      if (r.data.status === 'kept' && r.data.keptAs && r.data.keptFor)
        await secrets.delete(r.data.keptAs, { type: 'employee', id: r.data.keptFor })
      const gone = await records.update<CapturedSecretData>(CAPTURED_SECRET_KIND, r.id, {
        status: 'deleted',
        decidedAt: clock.iso(),
        decidedBy: by.contactId,
      })
      logger.info('a saved key was deleted', { id, name: r.data.name, by: by.contactId })
      await ensure(true)
      return gone
    },

    async usableNames(employeeId, requesterId) {
      const own = await records.query<CapturedSecretData>(CAPTURED_SECRET_KIND, {
        where: [
          { field: 'contactId', op: 'eq', value: requesterId },
          { field: 'employeeId', op: 'in', value: [employeeId, ANY_EMPLOYEE] },
          { field: 'status', op: 'eq', value: 'pending' },
        ],
        limit: 1000,
      })
      return [...new Set(own.items.map((r) => r.data.name))].sort()
    },

    refresh: () => ensure(true),
  }
  return service
}

// ─── Where messages come in ──────────────────────────────────────────────────

/** Event sources whose text and payload are screened: what people write (integrations, harness chat). */
export const screensSource = (source: string) => source === 'chat' || source.startsWith('integration:')

/** What the model reads after a message a key was taken out of. */
export function capturedNote(names: string[], shared: boolean): string {
  const list = names.join(', ')
  const one = names.length === 1
  return (
    `\n[The harness took ${one ? 'a key' : `${names.length} keys`} out of this message and saved ${one ? 'it as a secret' : 'them as secrets'}: ${list}. ` +
    `You never see the values. Use ${one ? 'it' : 'them'} by name: env.up { secrets: ${JSON.stringify(names)} } sets ${one ? 'it' : 'them'} as environment variables ($${names[0]}). ` +
    `Never ask for the value again or write it anywhere. Tell the sender, once and briefly, that ${one ? 'it was' : 'they were'} saved as ${one ? 'a secret' : 'secrets'} and removed from the conversation` +
    `${shared ? `, and that since ${one ? 'it was' : 'they were'} posted where others can read ${one ? 'it' : 'them'}, they should rotate ${one ? 'it' : 'them'}` : ''}.]`
  )
}

export interface CapturingEventsDeps {
  records: Records
  logger: Logger
  /** The `secrets.capture` feature flag: when it says no, messages pass through unscreened. Default on. */
  enabled?: () => Promise<boolean>
}

/**
 * The events service, but people's messages are screened first: keys are saved as pending secrets and
 * replaced by placeholders in the text and the payload, and the text gets a note for the model. When
 * screening fails, the keys are still taken out (with nothing saved): a key is never stored as it came.
 */
export function capturingEvents(inner: Events, captured: CapturedSecrets, deps: CapturingEventsDeps): Events {
  const sharedOf = async (input: IngestInput): Promise<boolean> => {
    if (input.type === 'message.direct') return false
    if (input.source === 'chat') {
      const channelId = (input.payload as { channelId?: unknown } | undefined)?.channelId
      if (typeof channelId !== 'string') return true
      return (await deps.records.get<{ dm?: boolean }>('channel', channelId))?.data.dm !== true
    }
    const p = input.payload as { channel_type?: unknown; dm?: unknown } | undefined
    return !(p?.channel_type === 'im' || p?.dm === true)
  }

  const screenEvent = async (input: IngestInput): Promise<IngestInput> => {
    const shared = await sharedOf(input)
    const r = await captured.screen({ text: input.text ?? null, payload: input.payload ?? null } as Json, {
      ...(input.employeeId ? { employeeId: input.employeeId } : {}),
      ...(input.actorContactId ? { contactId: input.actorContactId } : {}),
      source: input.source,
      shared,
    })
    const v = r.value as { text: string | null; payload: Json | null }
    if (!r.names.length && v.text === (input.text ?? null)) return input
    const text = v.text === null ? undefined : r.names.length ? v.text + capturedNote(r.names, shared) : v.text
    return {
      ...input,
      ...(text !== undefined ? { text } : {}),
      ...(input.payload !== undefined ? { payload: v.payload as Json } : {}),
    }
  }

  return {
    ...inner,
    async ingest(input) {
      if (!input || typeof input.source !== 'string' || !screensSource(input.source)) return inner.ingest(input)
      if (deps.enabled && !(await deps.enabled())) return inner.ingest(input)
      let screened: IngestInput
      try {
        screened = await screenEvent(input)
      } catch (err) {
        deps.logger.error('a message could not be screened for keys: they are removed without being saved', {
          source: input.source,
          type: input.type,
          err: errorMessage(err),
        })
        screened = stripKeys(input)
      }
      return inner.ingest(screened)
    },
  }
}

/** Takes key-shaped values out with nothing saved: the fallback when the secret store can't be reached. */
export function stripKeys<T>(input: T): T {
  const values = new Map<string, string>()
  for (const s of stringsOf(input)) for (const d of detectSecrets(s)) values.set(d.value, `[secret: ${d.name} — removed]`)
  return values.size ? mapStrings(input, (s) => replaceValues(s, values)) : input
}

// ─── Everything else that is kept ───────────────────────────────────────────

/**
 * The store, but every entry appended to a history has captured secrets' values masked: the last line of
 * defence for content that reaches a history without passing a tool call or an event (thread context, notes).
 */
export function maskingEntries(store: Store, redact: () => CapturedSecrets | null): Store {
  const wrap = (s: Store): Store => ({
    ...s,
    entries: {
      ...s.entries,
      append: async (e) => {
        const r = redact()
        const content = r ? await r.redact(e.content) : e.content
        return s.entries.append(content === e.content ? e : { ...e, content }) as never
      },
    },
    transaction: (fn) => s.transaction((tx) => fn(wrap(tx))),
  })
  return wrap(store)
}

/** A logger whose lines have captured secrets' values masked. */
export function maskingLogger(inner: Logger, redact: <T>(x: T) => T): Logger {
  const fields = (f?: Record<string, unknown>) => (f ? redact(f) : f)
  return {
    debug: (m, f) => inner.debug(redact(m), fields(f)),
    info: (m, f) => inner.info(redact(m), fields(f)),
    warn: (m, f) => inner.warn(redact(m), fields(f)),
    error: (m, f) => inner.error(redact(m), fields(f)),
    child: (f) => maskingLogger(inner.child(redact(f)), redact),
  }
}

/**
 * Masks captured secrets in every tool result (a Slack thread read back, a file, a command's output), last
 * of the `afterToolCall` transforms, and also key-shaped values matching one that was deleted.
 * Returns the function that removes it.
 */
export function registerCapturedSecretMasking(s: { hooks: Hooks; capturedSecrets: CapturedSecrets }): () => void {
  return s.hooks.onTransform(
    afterToolCall,
    async (p) => {
      const output = await s.capturedSecrets.redact(p.result.output, { detect: true })
      return output === p.result.output ? p : { ...p, result: { ...p.result, output } }
    },
    { order: 1000 },
  )
}
