// ─── Notifications: how a person hears about new inbox items ────────────────
//
// Served by packages/server/src/notification-prefs.ts. New inbox items arrive live on the
// WebSocket channel `person:<contactId>` (topic `inbox.item`), and `inbox.read` tells every tab
// of the same person that items were read or the inbox cleared. Only the signed-in person can
// subscribe to their own channel. These preferences decide what the web UI does with an item;
// they are stored per person on the server, so every device follows them.

import { SHARED_MEMORIES } from './housekeeping.ts'
import type { InboxItem } from './resources.ts'

/** A person's notification preferences. */
export interface NotificationPrefs {
  /** Show a toast for a new item. */
  toasts: boolean
  /** Show a desktop notification for a new item while the tab is hidden (the browser asks for permission). */
  desktop: boolean
  /** Play a short, quiet sound for a new item. */
  sound: boolean
  /** Desktop notifications for DMs say who wrote, never what. */
  hideDmText: boolean
  /** Channel ids that never toast, sound or notify. Their items still count in the inbox. */
  mutedChannels: string[]
}

/** What a person has before they change anything. */
export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  toasts: true,
  desktop: false,
  sound: false,
  hideDmText: false,
  mutedChannels: [],
}

/** The routes of this section (merged into `ROUTES`). */
export const NOTIFICATION_ROUTES = {
  notificationPrefs: ['GET', '/api/me/notifications'],
  setNotificationPrefs: ['PUT', '/api/me/notifications'],
  pushConfig: ['GET', '/api/me/push'],
  addPushSubscription: ['POST', '/api/me/push-subscriptions'],
  removePushSubscription: ['DELETE', '/api/me/push-subscriptions'],
  testPush: ['POST', '/api/me/push-subscriptions/test'],
} as const

/** The client methods of this section (part of `ApiClient`). */
export interface NotificationsApi {
  /** `GET /api/me/notifications` → your preferences (the defaults until you change them). */
  notificationPrefs(): Promise<NotificationPrefs>
  /**
   * `PUT /api/me/notifications` body: the fields to change → your preferences after the change.
   * Anyone signed in can change their own; nobody can read or change someone else's.
   */
  setNotificationPrefs(patch: Partial<NotificationPrefs>): Promise<NotificationPrefs>
  /** `GET /api/me/push` → the server's VAPID public key, to subscribe this device with. */
  pushConfig(): Promise<PushConfig>
  /**
   * `POST /api/me/push-subscriptions` body: the browser's `PushSubscription.toJSON()` (and a device label) →
   * saved for the signed-in person. The same endpoint again replaces it (another person's included: one browser,
   * one subscriber).
   */
  addPushSubscription(sub: PushSubscriptionInput): Promise<{ ok: true }>
  /** `DELETE /api/me/push-subscriptions` body `{ endpoint }`: stops pushes to that device (only your own). */
  removePushSubscription(endpoint: string): Promise<{ ok: true }>
  /** `POST /api/me/push-subscriptions/test` body `{ endpoint? }`: a test notification to that device (or all of yours). */
  testPush(endpoint?: string): Promise<{ sent: number }>
}

/** `GET /api/me/push`. */
export interface PushConfig {
  /** The VAPID public key (base64url), the `applicationServerKey` of `pushManager.subscribe`. */
  publicKey: string
  /** How many devices of yours get pushes. */
  devices: number
}

/** A browser's push subscription, as `PushSubscription.toJSON()` gives it. */
export interface PushSubscriptionInput {
  endpoint: string
  keys: { p256dh: string; auth: string }
  expirationTime?: number | null
  /** A short label for the device, e.g. `Chrome on Android`. */
  device?: string
}

/** What a push notification carries to the service worker. */
export interface PushPayload {
  title: string
  body: string
  /** The page it opens: a path on the harness (`/chat/<channel>/<thread>`). */
  url: string
  /** Replaces an earlier notification with the same tag (the inbox item id): never two for one item. */
  tag: string
}

/** Where an inbox item opens. */
export function inboxHref(i: InboxItem): string {
  if (i.type === 'setup') return '/now#setup'
  if (i.proposalId) return `/proposals/${i.proposalId}`
  if (i.type === 'housekeeping' && i.employee?.id === SHARED_MEMORIES) return '/memory?employee=shared#housekeeping'
  if (i.type === 'housekeeping' && i.employee) return `/employees/${i.employee.id}#housekeeping`
  if (i.channelId && i.threadId) return `/chat/${i.channelId}/${i.threadId}`
  if (i.sessionId) return `/sessions/${i.sessionId}`
  return '/usage?view=tokens'
}

/** Where it happened, in one short line: `#billing › thread`, `DM` or the session. */
export function placeOf(i: InboxItem): string {
  if (i.channel?.dm) return 'DM'
  if (i.channel)
    return i.threadId && i.type !== 'mention' && i.type !== 'alert' ? `#${i.channel.name} › thread` : `#${i.channel.name}`
  if (i.type === 'housekeeping') return 'Housekeeping'
  if (i.type === 'setup') return 'Setup'
  if (i.type === 'paused_run' || i.type === 'limit' || i.type === 'waiting') return 'Session'
  if (i.proposalId) return 'Proposal'
  return 'Inbox'
}

/** Whether a muted channel silences the item. It still counts in the inbox. */
export function isMuted(i: InboxItem, prefs: Pick<NotificationPrefs, 'mutedChannels'>): boolean {
  return !!i.channelId && prefs.mutedChannels.includes(i.channelId)
}

/** A desktop or push notification's title and body. DMs never show their text with `hideDmText`. */
export function desktopContent(i: InboxItem, prefs: Pick<NotificationPrefs, 'hideDmText'>): { title: string; body: string } {
  const who = i.author?.name ?? i.employee?.name
  const place = placeOf(i)
  const hide = prefs.hideDmText && (i.type === 'dm' || i.channel?.dm === true)
  const title = who ? `${who} · ${place}` : i.title
  return { title, body: hide ? 'New direct message' : (i.detail ?? i.title) }
}

/** The push notification for an inbox item: the desktop notification's text, and the page it opens. */
export function pushPayloadOf(i: InboxItem, prefs: Pick<NotificationPrefs, 'hideDmText'>): PushPayload {
  return { ...desktopContent(i, prefs), url: inboxHref(i), tag: i.id }
}

type Call = <T>(
  route: keyof typeof NOTIFICATION_ROUTES,
  params?: Record<string, string>,
  query?: Record<string, string | number | boolean | undefined | null>,
  body?: unknown,
) => Promise<T>

/** The `NotificationsApi` half of `createApiClient`. */
export function notificationsMethods(call: Call): NotificationsApi {
  return {
    notificationPrefs: () => call('notificationPrefs'),
    setNotificationPrefs: (patch) => call('setNotificationPrefs', undefined, undefined, patch),
    pushConfig: () => call('pushConfig'),
    addPushSubscription: (sub) => call('addPushSubscription', undefined, undefined, sub),
    removePushSubscription: (endpoint) => call('removePushSubscription', undefined, undefined, { endpoint }),
    testPush: (endpoint) => call('testPush', undefined, undefined, endpoint ? { endpoint } : {}),
  }
}
