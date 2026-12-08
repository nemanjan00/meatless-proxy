import { createHash } from 'node:crypto'
import { type InboxItem, isMuted, type PushPayload, type PushSubscriptionInput, pushPayloadOf } from '@mp/api'
import type { MessageData } from '@mp/chat'
import type { ContactData } from '@mp/directory'
import { type BusMessage, ConflictError, errorMessage, type KindSchema } from '@mp/core'
import type { Run } from '@mp/sessions'
import { PROPOSAL_KIND, type ProposalData } from '@mp/stdlib'
import type { StoredRecord } from '@mp/store'
import { generateVAPIDKeys, sendNotification } from 'web-push'
import { accessOf } from '../auth/access.ts'
import { ChatVisibility } from '../auth/visibility.ts'
import { BadRequestError } from '../http/util.ts'
import { Views } from '../http/views.ts'
import { type InboxViewer, PersonInbox } from '../inbox.ts'
import { NotificationPrefsStore } from '../notification-prefs.ts'
import type { Services } from '../services.ts'

/**
 * Web Push (docs/spec.md#push-notifications): the inbox items a person's open tabs hear about live
 * (src/live.ts) also go to the devices they turned push on for, so they hear about them with every tab
 * closed. One `push_subscription` record per browser (its key: a hash of the endpoint), saved through
 * `POST /api/me/push-subscriptions`. Their notification preferences apply: muted channels never
 * push, and `hideDmText` hides a DM's text. Subscriptions the push service says are gone (404, 410)
 * are deleted. The VAPID keys come from the environment, else from the secret store, else the first
 * start generates them there (tool-scoped, so no employee's tool or environment can read them).
 */

export const PUSH_SUBSCRIPTION_KIND = 'push_subscription'

export const pushSubscriptionSchema: KindSchema = {
  kind: PUSH_SUBSCRIPTION_KIND,
  prefix: 'psh',
  description: 'A browser a person gets push notifications on. The record key is a hash of the push endpoint.',
  core: [
    { name: 'contactId', type: 'ref', ref: 'contact', required: true },
    { name: 'endpoint', type: 'string', required: true },
    { name: 'p256dh', type: 'string', required: true },
    { name: 'auth', type: 'string', required: true },
    { name: 'device', type: 'string' },
    { name: 'lastPushAt', type: 'timestamp' },
  ],
}

export interface PushSubscriptionData extends Record<string, unknown> {
  contactId: string
  endpoint: string
  p256dh: string
  auth: string
  device?: string
  lastPushAt?: string
}

/** The secret scope of the generated VAPID keys: a tool of their own, which nothing else resolves. */
export const VAPID_SECRET_SCOPE = { type: 'tool', name: 'vegan.push' } as const
export const VAPID_PUBLIC_SECRET = 'VAPID_PUBLIC_KEY'
export const VAPID_PRIVATE_SECRET = 'VAPID_PRIVATE_KEY'

/**
 * The push services browsers subscribe with (Chrome and Edge's FCM, Firefox's autopush, Apple's, Windows').
 * Only these get our requests: an endpoint is a URL the server calls, so anything else is refused.
 */
export const PUSH_SERVICE_HOSTS = [
  /(^|\.)googleapis\.com$/,
  /(^|\.)push\.services\.mozilla\.com$/,
  /(^|\.)push\.apple\.com$/,
  /(^|\.)notify\.windows\.com$/,
]

/** How many devices a person can have push on. */
export const MAX_DEVICES = 20
/** A chat message older than this when its event arrives isn't pushed (a replay, an import). */
const FRESH_MS = 2 * 60_000
/** How long a push service keeps a push for an offline device. */
const TTL_S = 24 * 60 * 60
/** How long the list of subscriptions is reused between events. */
const SUBS_TTL_MS = 30_000
/** Items already pushed per person, remembered so a second event for the same item doesn't push again. */
const MAX_PUSHED = 2000

export interface VapidKeys {
  publicKey: string
  privateKey: string
  subject: string
}

/** One push: throws an error with `statusCode` when the push service refuses it. */
export type PushSend = (
  sub: { endpoint: string; keys: { p256dh: string; auth: string } },
  payload: string,
  opts: { vapid: VapidKeys; ttl: number; urgency: 'normal' | 'high' },
) => Promise<void>

/** The real sender: the `web-push` package (RFC 8291 encryption, VAPID). */
export const webPushSend: PushSend = async (sub, payload, opts) => {
  await sendNotification(sub, payload, {
    vapidDetails: { subject: opts.vapid.subject, publicKey: opts.vapid.publicKey, privateKey: opts.vapid.privateKey },
    TTL: opts.ttl,
    urgency: opts.urgency,
    timeout: 10_000,
  })
}

/** Checks a subscription from a browser: an https endpoint of a known push service, and its two keys. */
export function parseSubscription(body: unknown): PushSubscriptionInput {
  const b = (body ?? {}) as Record<string, unknown>
  const endpoint = b.endpoint
  if (typeof endpoint !== 'string' || endpoint.length > 2000) throw new BadRequestError('endpoint must be a URL')
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    throw new BadRequestError('endpoint must be a URL')
  }
  if (url.protocol !== 'https:' || !PUSH_SERVICE_HOSTS.some((re) => re.test(url.hostname)))
    throw new BadRequestError('endpoint must be a browser push service (https)')
  const keys = (b.keys ?? {}) as Record<string, unknown>
  const b64 = (v: unknown, min: number, max: number) =>
    typeof v === 'string' && v.length >= min && v.length <= max && /^[A-Za-z0-9_-]+=*$/.test(v)
  if (!b64(keys.p256dh, 80, 100) || !b64(keys.auth, 16, 30)) throw new BadRequestError('keys.p256dh and keys.auth are required')
  const device = typeof b.device === 'string' ? b.device.trim().slice(0, 80) : undefined
  return {
    endpoint,
    keys: { p256dh: keys.p256dh as string, auth: keys.auth as string },
    ...(device ? { device } : {}),
  }
}

/** The record key of an endpoint. */
export const endpointKey = (endpoint: string) => createHash('sha256').update(endpoint).digest('base64url').slice(0, 32)

/** Whether a push service's answer means the subscription is gone for good. */
export const isGone = (err: unknown) => {
  const code = (err as { statusCode?: unknown } | null)?.statusCode
  return code === 404 || code === 410
}

/** A push's urgency: paused runs, limits and alerts are `high` (delivered at once, even on a sleeping phone). */
const urgencyOf = (i: InboxItem): 'normal' | 'high' =>
  i.type === 'paused_run' || i.type === 'limit' || i.type === 'alert' || i.type === 'dm' || i.type === 'mention'
    ? 'high'
    : 'normal'

export interface PushOptions {
  send?: PushSend
}

export class PushService {
  private sendPush: PushSend
  private inbox: PersonInbox
  private prefs: NotificationPrefsStore
  private keysP: Promise<VapidKeys> | null = null
  private subsCache: { at: number; subs: Promise<StoredRecord<PushSubscriptionData>[]> } | null = null
  private pushed = new Map<string, Set<string>>()
  private chain: Promise<void> = Promise.resolve()
  private offs: (() => void)[] = []

  constructor(
    private s: Services,
    opts: PushOptions = {},
  ) {
    if (!s.records.kinds.has(PUSH_SUBSCRIPTION_KIND)) s.records.kinds.define(pushSubscriptionSchema)
    this.sendPush = opts.send ?? webPushSend
    this.inbox = new PersonInbox(s, new ChatVisibility(s))
    this.prefs = new NotificationPrefsStore(s)
  }

  /** The VAPID keys: the environment's, else the stored ones, else a new pair stored for the next start. */
  keys(): Promise<VapidKeys> {
    this.keysP ??= this.loadKeys().catch((err) => {
      this.keysP = null
      throw err
    })
    return this.keysP
  }

  private async loadKeys(): Promise<VapidKeys> {
    const c = this.s.config
    const subject =
      c.VAPID_SUBJECT ??
      (c.ADMIN_EMAIL
        ? `mailto:${c.ADMIN_EMAIL}`
        : c.PUBLIC_URL?.startsWith('https:')
          ? c.PUBLIC_URL
          : 'mailto:push@vegan.invalid')
    if (c.VAPID_PUBLIC_KEY && c.VAPID_PRIVATE_KEY)
      return { publicKey: c.VAPID_PUBLIC_KEY, privateKey: c.VAPID_PRIVATE_KEY, subject }
    const names = [VAPID_PUBLIC_SECRET, VAPID_PRIVATE_SECRET]
    const ctx = { tool: VAPID_SECRET_SCOPE.name }
    let stored = await this.s.secrets.resolve(names, ctx)
    if (!stored[VAPID_PUBLIC_SECRET] || !stored[VAPID_PRIVATE_SECRET]) {
      const pair = generateVAPIDKeys()
      await this.s.secrets.set(VAPID_PRIVATE_SECRET, pair.privateKey, VAPID_SECRET_SCOPE, 'system')
      await this.s.secrets.set(VAPID_PUBLIC_SECRET, pair.publicKey, VAPID_SECRET_SCOPE, 'system')
      this.s.logger.info('web push keys generated')
      // Another instance starting at the same time may have stored its pair last: everyone uses what is stored.
      stored = await this.s.secrets.resolve(names, ctx)
    }
    return { publicKey: stored[VAPID_PUBLIC_SECRET]!, privateKey: stored[VAPID_PRIVATE_SECRET]!, subject }
  }

  /** Saves a browser's subscription for the person (taking it over from whoever had that browser before). */
  async subscribe(contactId: string, input: PushSubscriptionInput): Promise<void> {
    const key = endpointKey(input.endpoint)
    const data: PushSubscriptionData = {
      contactId,
      endpoint: input.endpoint,
      p256dh: input.keys.p256dh,
      auth: input.keys.auth,
      ...(input.device ? { device: input.device } : {}),
    }
    for (let i = 0; ; i++) {
      const cur = await this.s.records.getByKey<PushSubscriptionData>(PUSH_SUBSCRIPTION_KIND, key)
      try {
        if (cur) {
          await this.s.records.update<PushSubscriptionData>(PUSH_SUBSCRIPTION_KIND, cur.id, data, {
            replace: true,
            expectedVersion: cur.version,
          })
        } else {
          const mine = await this.ofPerson(contactId)
          if (mine.length >= MAX_DEVICES) {
            // The oldest device makes room: browsers drop subscriptions without telling us.
            const oldest = [...mine].sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : 1))[0]!
            await this.s.records.delete(PUSH_SUBSCRIPTION_KIND, oldest.id)
          }
          await this.s.records.create<PushSubscriptionData>(PUSH_SUBSCRIPTION_KIND, data, { key })
        }
        this.subsCache = null
        return
      } catch (err) {
        if (!(err instanceof ConflictError) || i >= 5) throw err
      }
    }
  }

  /** Stops pushes to a browser. Only the person's own: someone else's endpoint is left alone. */
  async unsubscribe(contactId: string, endpoint: string): Promise<void> {
    const cur = await this.s.records.getByKey<PushSubscriptionData>(PUSH_SUBSCRIPTION_KIND, endpointKey(endpoint))
    if (!cur || cur.data.contactId !== contactId) return
    await this.s.records.delete(PUSH_SUBSCRIPTION_KIND, cur.id)
    this.subsCache = null
  }

  /** The person's subscriptions. */
  async ofPerson(contactId: string): Promise<StoredRecord<PushSubscriptionData>[]> {
    return (await this.s.records.query<PushSubscriptionData>(PUSH_SUBSCRIPTION_KIND, { where: { contactId }, limit: 100 })).items
  }

  private allSubs(): Promise<StoredRecord<PushSubscriptionData>[]> {
    const now = this.s.clock.now()
    if (!this.subsCache || now - this.subsCache.at > SUBS_TTL_MS) {
      const subs = this.s.records
        .query<PushSubscriptionData>(PUSH_SUBSCRIPTION_KIND, { limit: 5000 })
        .then((p) => p.items)
        .catch((err) => {
          this.subsCache = null
          throw err
        })
      this.subsCache = { at: now, subs }
    }
    return this.subsCache.subs
  }

  /** Sends one payload to each subscription. Returns how many push services took it; deletes the gone ones. */
  async sendTo(subs: StoredRecord<PushSubscriptionData>[], payload: PushPayload, urgency: 'normal' | 'high' = 'normal') {
    if (!subs.length) return 0
    const vapid = await this.keys()
    const body = JSON.stringify(payload)
    const results = await Promise.all(
      subs.map(async (sub) => {
        try {
          await this.sendPush({ endpoint: sub.data.endpoint, keys: { p256dh: sub.data.p256dh, auth: sub.data.auth } }, body, {
            vapid,
            ttl: TTL_S,
            urgency,
          })
          return true
        } catch (err) {
          if (isGone(err)) {
            await this.s.records.delete(PUSH_SUBSCRIPTION_KIND, sub.id).catch(() => {})
            this.subsCache = null
            this.s.logger.info('push subscription expired, removed', { contactId: sub.data.contactId })
          } else this.s.logger.warn('push failed', { contactId: sub.data.contactId, err: errorMessage(err) })
          return false
        }
      }),
    )
    return results.filter(Boolean).length
  }

  /** A test notification to one of the person's devices (or all of them). */
  async test(contactId: string, endpoint?: string): Promise<number> {
    const subs = (await this.ofPerson(contactId)).filter((s) => !endpoint || s.data.endpoint === endpoint)
    return this.sendTo(subs, {
      title: 'vegan',
      body: 'Push notifications work on this device.',
      url: '/settings/notifications',
      tag: `test:${this.s.clock.now()}`,
    })
  }

  /** Follows the bus: new messages, run states and proposals that are inbox items for someone with push on. */
  start(): () => void {
    const on = (m: BusMessage) => {
      this.chain = this.chain.then(() =>
        this.onEvent(m).catch((err) => this.s.logger.warn('push dropped', { topic: m.topic, err: errorMessage(err) })),
      )
    }
    this.offs.push(
      this.s.bus.subscribe('chat.message', on),
      this.s.bus.subscribe('run.state', on),
      this.s.bus.subscribe<{ kind?: string; op?: string }>('record.changed', (m) => {
        if (m.payload.kind === PROPOSAL_KIND && m.payload.op === 'create') on(m)
      }),
    )
    return () => this.stop()
  }

  stop() {
    for (const off of this.offs.splice(0)) off()
  }

  /** Resolves once every event received so far was handled. */
  flush(): Promise<void> {
    return this.chain
  }

  private async onEvent(m: BusMessage): Promise<void> {
    const all = await this.allSubs()
    if (!all.length) return
    const p = m.payload as { messageId?: string; runId?: string; to?: string; id?: string }
    const views = new Views(this.s)
    let find: (viewer: InboxViewer) => Promise<InboxItem | null>
    if (m.topic === 'chat.message') {
      const msg = typeof p.messageId === 'string' ? await this.s.records.get<MessageData>('message', p.messageId) : null
      if (!msg || this.s.clock.now() - Date.parse(msg.data.createdAt) > FRESH_MS) return
      find = (viewer) => this.inbox.itemForMessage(msg, viewer, views)
    } else if (m.topic === 'run.state') {
      if (p.to !== 'paused' && p.to !== 'suspended') return
      const run = typeof p.runId === 'string' ? ((await this.s.sessions.getRun(p.runId)) as Run | null) : null
      if (!run) return
      find = (viewer) => this.inbox.itemForRun(run, viewer, views)
    } else {
      const proposal = typeof p.id === 'string' ? await this.s.records.get<ProposalData>(PROPOSAL_KIND, p.id) : null
      if (!proposal) return
      find = (viewer) => this.inbox.itemForProposal(proposal, viewer, views)
    }
    const byPerson = new Map<string, StoredRecord<PushSubscriptionData>[]>()
    for (const sub of all) byPerson.set(sub.data.contactId, [...(byPerson.get(sub.data.contactId) ?? []), sub])
    for (const [contactId, subs] of byPerson) {
      const access = accessOf(await this.s.records.get<ContactData>('contact', contactId))
      // Someone who can no longer sign in (left, deactivated, an access of none) gets nothing.
      if (!access) continue
      const item = await find({ contactId, admin: access === 'admin' })
      if (!item || item.read || this.wasPushed(contactId, item.id)) continue
      const prefs = await this.prefs.get(contactId)
      if (isMuted(item, prefs)) continue
      await this.sendTo(subs, pushPayloadOf(item, prefs), urgencyOf(item))
    }
  }

  private wasPushed(contactId: string, itemId: string): boolean {
    let seen = this.pushed.get(contactId)
    if (!seen) this.pushed.set(contactId, (seen = new Set()))
    if (seen.has(itemId)) return true
    seen.add(itemId)
    if (seen.size > MAX_PUSHED) seen.delete(seen.values().next().value!)
    return false
  }
}
