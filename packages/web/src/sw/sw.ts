/**
 * The service worker (built to `/sw.js` by the `vegan:sw` plugin in vite.config.ts, as a classic script).
 * It precaches the app shell of its deployment, serves pages network first with the shell as the
 * offline fallback, never touches the API, sockets, sign-in or anything cross-origin (./routing.ts), and
 * shows push notifications. A new worker waits until the app asks it to take over ("Reload").
 * See docs/spec.md#install-and-push.
 */
import {
  clickAction,
  cacheName,
  clickTarget,
  isShellResponse,
  PENDING_CLICK_CACHE,
  PENDING_CLICK_KEY,
  parsePushData,
  pendingClickOf,
  routeOf,
  SHELL_URL,
  shouldShowPush,
  type WindowLike,
} from './routing.ts'

// The worker's own types: the app's tsconfig has the DOM library, not WebWorker's.
interface ExtendableEvent extends Event {
  waitUntil(p: Promise<unknown>): void
}
interface FetchEvent extends ExtendableEvent {
  request: Request
  respondWith(r: Response | Promise<Response>): void
}
interface PushEvent extends ExtendableEvent {
  data: { json(): unknown; text(): string } | null
}
interface NotificationEvent extends ExtendableEvent {
  notification: Notification
}
interface WindowClient extends WindowLike {
  url: string
  focus(): Promise<WindowClient>
  /** Loads `url` in this window (a client the worker controls); resolves null when the browser won't. */
  navigate(url: string): Promise<WindowClient | null>
  postMessage(m: unknown): void
}
interface Scope {
  location: Location
  registration: ServiceWorkerRegistration
  clients: {
    matchAll(o: { type: 'window'; includeUncontrolled: boolean }): Promise<WindowClient[]>
    openWindow(url: string): Promise<WindowClient | null>
    claim(): Promise<void>
  }
  skipWaiting(): Promise<void>
  addEventListener(type: string, fn: (e: never) => void): void
}

const sw = self as unknown as Scope

/** Replaced at build time with `{ version, precache }` (vite.config.ts). */
const MANIFEST: { version: string; precache: string[] } = JSON.parse('__VEGAN_SW_MANIFEST__')
const CACHE = cacheName(MANIFEST.version)

const OFFLINE_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>vegan</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0c20;color:#f4f4ff;font:14px/1.5 system-ui,sans-serif}main{text-align:center;padding:24px}h1{font-size:16px;font-weight:600;margin:0 0 4px}p{color:#9b9ecb;margin:0 0 16px}button{background:#5b57ee;color:#fff;border:0;border-radius:6px;padding:6px 12px;font:inherit;cursor:pointer}</style></head><body><main><h1>You're offline</h1><p>vegan needs a connection. It opens again as soon as you're back online.</p><button onclick="location.reload()">Try again</button></main></body></html>`

sw.addEventListener('install', (e: ExtendableEvent) => {
  // Waits once installed: the app offers a reload, and the new worker takes over then (`SKIP_WAITING`).
  e.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll([SHELL_URL, ...MANIFEST.precache].map((u) => new Request(u, { cache: 'reload' }))))
      .catch(() => {
        // A deployment that replaced a file mid-install: the worker still installs, and caches as it goes.
      }),
  )
})

sw.addEventListener('activate', (e: ExtendableEvent) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('vegan-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => sw.clients.claim()),
  )
})

sw.addEventListener('message', (e: MessageEvent) => {
  if ((e.data as { type?: string } | null)?.type === 'SKIP_WAITING') void sw.skipWaiting()
})

async function navigate(req: Request): Promise<Response> {
  try {
    const res = await fetch(req)
    if (isShellResponse(res)) {
      const copy = res.clone()
      void caches.open(CACHE).then((c) => c.put(SHELL_URL, copy))
    }
    return res
  } catch {
    const shell = await caches.match(SHELL_URL)
    return shell ?? new Response(OFFLINE_HTML, { status: 503, headers: { 'content-type': 'text/html; charset=utf-8' } })
  }
}

async function asset(req: Request): Promise<Response> {
  const hit = await caches.match(req)
  if (hit) return hit
  const res = await fetch(req)
  if (res.ok && res.type === 'basic') {
    const copy = res.clone()
    void caches.open(CACHE).then((c) => c.put(req, copy))
  }
  return res
}

async function networkFirst(req: Request): Promise<Response> {
  try {
    const res = await fetch(req)
    if (res.ok && res.type === 'basic') {
      const copy = res.clone()
      void caches.open(CACHE).then((c) => c.put(req, copy))
    }
    return res
  } catch (err) {
    const hit = await caches.match(req)
    if (hit) return hit
    throw err
  }
}

sw.addEventListener('fetch', (e: FetchEvent) => {
  const route = routeOf(e.request, sw.location.origin)
  if (route === 'bypass') return
  if (route === 'navigate') e.respondWith(navigate(e.request))
  else if (route === 'asset') e.respondWith(asset(e.request))
  else e.respondWith(networkFirst(e.request))
})

sw.addEventListener('push', (e: PushEvent) => {
  let raw: unknown = null
  try {
    raw = e.data?.json() ?? null
  } catch {
    raw = { body: e.data?.text() ?? '' }
  }
  const data = parsePushData(raw)
  e.waitUntil(
    sw.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      if (!shouldShowPush(windows, navigator.userAgent)) return
      return sw.registration.showNotification(data.title, {
        body: data.body,
        icon: '/icons/icon-192.png',
        data: { url: data.url },
        ...(data.tag ? { tag: data.tag } : {}),
      })
    }),
  )
})

sw.addEventListener('notificationclick', (e: NotificationEvent) => {
  e.notification.close()
  const target = clickTarget((e.notification.data as { url?: string } | null)?.url, sw.location.origin)
  const pending = pendingClickOf(target, Date.now())
  // Left for the app as well, whichever way the browser comes up: Firefox for Android neither navigates a
  // background tab nor lets a click open a window once a second has passed, and brought itself up on whatever
  // page the tab showed. The app opens it when it comes to the front, and forgets it once opened.
  const remember = caches
    .open(PENDING_CLICK_CACHE)
    .then((c) => c.put(PENDING_CLICK_KEY, new Response(JSON.stringify(pending))))
    .catch(() => undefined)
  e.waitUntil(
    sw.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (windows) => {
      const action = clickAction(windows)
      if (action.kind === 'open') await sw.clients.openWindow(target).catch(() => null)
      else {
        // Focus first, while the click still allows it (a second on Firefox); the message reaches a running app.
        const focused = await action.window.focus().catch(() => null)
        const win = focused ?? action.window
        win.postMessage({ type: 'vegan:navigate', url: pending.path })
        // A tab in the background is loaded at the link by the browser where it can (Chrome; a frozen tab).
        if (action.kind === 'navigate') {
          const loaded = await win.navigate(target).catch(() => null)
          if (!loaded && !focused) await sw.clients.openWindow(target).catch(() => null)
        }
      }
      await remember
    }),
  )
})
