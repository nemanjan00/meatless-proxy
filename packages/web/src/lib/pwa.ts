import type { ApiClient } from '@mp/api'
import { useEffect, useState } from 'react'
import { PENDING_CLICK_CACHE, PENDING_CLICK_KEY, pendingClickPath } from '../sw/routing.ts'

/**
 * The installable app (docs/spec.md#install-and-push): the service worker's registration and update
 * flow, the install prompt, and push notifications on this device.
 */

// ─── The service worker ─────────────────────────────────────────────────────

export interface SwRegistrationOptions {
  /** A new version's worker is installed and waits: offer a reload (`activateUpdate`). */
  onUpdate(reg: ServiceWorkerRegistration): void
  /** A notification click asks the app to open a page. */
  onNavigate(path: string): void
}

const swContainer = (): ServiceWorkerContainer | undefined =>
  typeof navigator !== 'undefined' && 'serviceWorker' in navigator ? navigator.serviceWorker : undefined

/** Registers `/sw.js` (production builds only) and reports waiting updates. Returns a cleanup. */
export function registerServiceWorker(o: SwRegistrationOptions, enabled = import.meta.env.PROD): () => void {
  const sw = swContainer()
  if (!sw || !enabled) return () => {}
  let stopped = false
  // The click a message already opened: its stored copy (which may land after the message) isn't opened again.
  let opened: string | null = null
  const onMessage = (e: MessageEvent) => {
    const d = e.data as { type?: string; url?: unknown } | null
    if (d?.type === 'vegan:navigate' && typeof d.url === 'string' && d.url.startsWith('/') && !d.url.startsWith('//')) {
      opened = d.url
      void takePendingClick()
      o.onNavigate(d.url)
    }
  }
  sw.addEventListener('message', onMessage)
  // A click the worker couldn't bring here itself (a tab Firefox for Android kept frozen): opened once the app
  // is in front, also when the click's message never arrived.
  const onFront = () => {
    if (document.visibilityState !== 'visible') return
    void takePendingClick().then((path) => {
      if (!path) return
      if (!stopped && path !== opened) o.onNavigate(path)
      opened = null
    })
  }
  document.addEventListener('visibilitychange', onFront)
  window.addEventListener('focus', onFront)
  window.addEventListener('pageshow', onFront)
  onFront()
  const watch = (r: ServiceWorkerRegistration) => {
    // A waiting worker while another controls the page is an update; the first install isn't.
    if (r.waiting && sw.controller) o.onUpdate(r)
    r.addEventListener('updatefound', () => {
      const next = r.installing
      next?.addEventListener('statechange', () => {
        if (next.state === 'installed' && sw.controller) o.onUpdate(r)
      })
    })
  }
  sw.register('/sw.js', { scope: '/' })
    .then((r) => {
      if (!stopped) watch(r)
    })
    .catch(() => {
      // No worker (a private window, a blocked origin): the app works without one.
    })
  return () => {
    stopped = true
    sw.removeEventListener('message', onMessage)
    document.removeEventListener('visibilitychange', onFront)
    window.removeEventListener('focus', onFront)
    window.removeEventListener('pageshow', onFront)
  }
}

/** The page a recent notification click asked for, if any; it's forgotten once taken. */
export async function takePendingClick(store: CacheStorage | undefined = globalThis.caches, now = Date.now()) {
  if (!store) return null
  try {
    const cache = await store.open(PENDING_CLICK_CACHE)
    const res = await cache.match(PENDING_CLICK_KEY)
    if (!res) return null
    await cache.delete(PENDING_CLICK_KEY)
    return pendingClickPath(await res.json().catch(() => null), now)
  } catch {
    // No Cache Storage here (a private window): the click's message is all there is.
    return null
  }
}

/** Asks the browser for a newer worker (after `/version.json` named a new deployment). */
export async function checkForWorkerUpdate(): Promise<void> {
  const sw = swContainer()
  const reg = await sw?.getRegistration()
  await reg?.update().catch(() => {})
}

/**
 * Lets the waiting worker take over and reloads once it has. Without a waiting worker it just reloads
 * (pages are fetched from the network first, so the reload gets the new version either way).
 */
export async function activateUpdate(reload: () => void = () => window.location.reload()): Promise<void> {
  const sw = swContainer()
  const reg = await sw?.getRegistration().catch(() => undefined)
  const waiting = reg?.waiting
  if (!sw || !waiting) return reload()
  let done = false
  const go = () => {
    if (done) return
    done = true
    reload()
  }
  sw.addEventListener('controllerchange', go, { once: true })
  waiting.postMessage({ type: 'SKIP_WAITING' })
  // A worker that never takes over must not leave the button doing nothing.
  setTimeout(go, 3000)
}

// ─── Platform ───────────────────────────────────────────────────────────────

/** iPhone, iPad (which says it's a Mac, with touch) or iPod. */
export function isIos(ua: string, maxTouchPoints = 0): boolean {
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && maxTouchPoints > 1)
}

/** Whether the app runs installed (from the home screen or the dock), not in a browser tab. */
export function isStandalone(): boolean {
  if (typeof window === 'undefined') return false
  const nav = navigator as Navigator & { standalone?: boolean }
  return nav.standalone === true || window.matchMedia?.('(display-mode: standalone)').matches === true
}

/** A short name for this device: `Chrome on Android`, `Safari on iPhone`. */
export function deviceLabel(ua: string): string {
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\/|FxiOS/.test(ua)
      ? 'Firefox'
      : /Chrome\/|CriOS/.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'Browser'
  const os = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua)
      ? 'iPad'
      : /Android/.test(ua)
        ? 'Android'
        : /Mac OS X|Macintosh/.test(ua)
          ? 'macOS'
          : /Windows/.test(ua)
            ? 'Windows'
            : /Linux/.test(ua)
              ? 'Linux'
              : 'this device'
  return `${browser} on ${os}`
}

// ─── Push notifications ─────────────────────────────────────────────────────

/**
 * What push can do here: `supported`; `ios-install` (Safari on iOS pushes only to an app added to the
 * home screen); `denied` (the browser blocks notifications for this site); `unsupported`.
 */
export type PushSupport = 'supported' | 'ios-install' | 'denied' | 'unsupported'

export interface PushEnv {
  ua: string
  maxTouchPoints: number
  standalone: boolean
  hasServiceWorker: boolean
  hasPushManager: boolean
  hasNotification: boolean
  permission: NotificationPermission | 'unsupported'
}

export function pushSupportOf(e: PushEnv): PushSupport {
  if (isIos(e.ua, e.maxTouchPoints) && !e.standalone) return 'ios-install'
  if (!e.hasServiceWorker || !e.hasPushManager || !e.hasNotification) return 'unsupported'
  if (e.permission === 'denied') return 'denied'
  return 'supported'
}

function pushEnv(): PushEnv {
  const N = (globalThis as { Notification?: typeof Notification }).Notification
  return {
    ua: typeof navigator !== 'undefined' ? navigator.userAgent : '',
    maxTouchPoints: typeof navigator !== 'undefined' ? (navigator.maxTouchPoints ?? 0) : 0,
    standalone: isStandalone(),
    hasServiceWorker: !!swContainer(),
    hasPushManager: typeof window !== 'undefined' && 'PushManager' in window,
    hasNotification: !!N,
    permission: N ? N.permission : 'unsupported',
  }
}

export const pushSupport = (): PushSupport => pushSupportOf(pushEnv())

/** The VAPID public key (base64url) as the bytes `pushManager.subscribe` wants. */
export function base64UrlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const b64 = (s + '='.repeat((4 - (s.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(b64)
  const out = new Uint8Array(new ArrayBuffer(raw.length))
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}

function sameKey(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a) return false
  const x = new Uint8Array(a)
  return x.length === b.length && x.every((v, i) => v === b[i])
}

/** The active worker's registration, once there is one (never resolves without a worker: callers check support). */
async function readyRegistration(): Promise<ServiceWorkerRegistration | null> {
  const sw = swContainer()
  if (!sw) return null
  const reg = await sw.getRegistration()
  return reg ? sw.ready : null
}

/** This browser's push subscription, or null. */
export async function currentPushSubscription(): Promise<PushSubscription | null> {
  const reg = await readyRegistration()
  return (await reg?.pushManager.getSubscription()) ?? null
}

type PushApi = Pick<ApiClient, 'pushConfig' | 'addPushSubscription' | 'removePushSubscription'>

/**
 * Turns push on for this device (from a click: the browser asks for permission): subscribes with the
 * server's key (again, when the key changed) and saves the subscription for the signed-in person.
 */
export async function enablePush(api: PushApi): Promise<NotificationPermission> {
  const permission = await Notification.requestPermission()
  if (permission !== 'granted') return permission
  const reg = await readyRegistration()
  if (!reg) throw new Error('The app’s service worker isn’t running. Reload the page and try again.')
  const { publicKey } = await api.pushConfig()
  const key = base64UrlToBytes(publicKey)
  let sub = await reg.pushManager.getSubscription()
  if (sub && !sameKey(sub.options.applicationServerKey, key)) {
    await sub.unsubscribe().catch(() => {})
    sub = null
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
  await api.addPushSubscription({ ...(sub.toJSON() as PushSubscriptionJSONFull), device: deviceLabel(navigator.userAgent) })
  return permission
}

type PushSubscriptionJSONFull = { endpoint: string; keys: { p256dh: string; auth: string }; expirationTime?: number | null }

/** Turns push off for this device: the browser forgets the subscription and the server stops sending. */
export async function disablePush(api: PushApi): Promise<void> {
  const sub = await currentPushSubscription()
  if (!sub) return
  const endpoint = sub.endpoint
  await sub.unsubscribe().catch(() => {})
  await api.removePushSubscription(endpoint).catch(() => {})
}

/**
 * Saves this browser's subscription again on start, if it has one and permission still stands: the
 * server may have pruned it, or the browser rotated it.
 */
export async function resyncPush(api: PushApi): Promise<void> {
  if (pushSupport() !== 'supported' || Notification.permission !== 'granted') return
  const sub = await currentPushSubscription()
  if (!sub) return
  await api.addPushSubscription({ ...(sub.toJSON() as PushSubscriptionJSONFull), device: deviceLabel(navigator.userAgent) })
}

// ─── Install ────────────────────────────────────────────────────────────────

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

let deferred: BeforeInstallPromptEvent | null = null
const listeners = new Set<() => void>()
const changed = () => {
  for (const l of listeners) l()
}

// Caught as early as the module loads: the browser fires it once, soon after the page loads.
if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault()
    deferred = e as BeforeInstallPromptEvent
    changed()
  })
  window.addEventListener('appinstalled', () => {
    deferred = null
    changed()
  })
}

/**
 * How the app can be installed here: `prompt` (the browser's own dialog), `ios` (Share → Add to Home
 * Screen), `installed` (it runs installed), or `none`.
 */
export type InstallMode = 'prompt' | 'ios' | 'installed' | 'none'

export function installModeOf(o: { standalone: boolean; canPrompt: boolean; ios: boolean }): InstallMode {
  if (o.standalone) return 'installed'
  if (o.canPrompt) return 'prompt'
  if (o.ios) return 'ios'
  return 'none'
}

export function useInstall(): { mode: InstallMode; install(): Promise<void> } {
  const [, tick] = useState(0)
  useEffect(() => {
    const l = () => tick((n) => n + 1)
    listeners.add(l)
    return () => void listeners.delete(l)
  }, [])
  const mode = installModeOf({
    standalone: isStandalone(),
    canPrompt: !!deferred,
    ios: typeof navigator !== 'undefined' && isIos(navigator.userAgent, navigator.maxTouchPoints ?? 0),
  })
  return {
    mode,
    async install() {
      const e = deferred
      if (!e) return
      deferred = null
      changed()
      await e.prompt()
      await e.userChoice.catch(() => undefined)
    },
  }
}
