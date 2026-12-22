/**
 * The service worker's decisions, as pure functions (src/sw/sw.ts uses them; test/pwa.test.ts tests them).
 * See docs/spec.md#install-and-push.
 */

/**
 * Paths the worker never touches: the API, the live socket, MCP, sign-in and OAuth, webhooks, artifacts
 * and shared previews (served by the harness or the preview origin, each with its own auth), health and
 * metrics, and the files the update flow must always fetch fresh. Matched on the first path segment.
 */
export const BYPASS_SEGMENTS = [
  'api',
  'ws',
  'mcp',
  'auth',
  'oauth',
  '.well-known',
  'webhooks',
  'a',
  'p',
  'previews',
  'healthz',
  'readyz',
  'metrics',
]
/** Single files the worker leaves to the network: the update flow and the HTTP cache decide. */
export const BYPASS_FILES = ['/sw.js', '/version.json', '/manifest.webmanifest']

/**
 * What the worker does with a request:
 * - `bypass`: nothing (the browser fetches it as if there were no worker);
 * - `navigate`: network first, the cached app shell when offline;
 * - `asset`: a hashed build file (`/assets/…`, immutable): cache first;
 * - `static`: another file of ours (icons, fonts): network first, the cache when offline.
 */
export type SwRoute = 'bypass' | 'navigate' | 'asset' | 'static'

export interface SwRequest {
  url: string
  method: string
  /** `Request.mode`: `navigate` for page loads. */
  mode?: string
}

export function routeOf(req: SwRequest, origin: string): SwRoute {
  if (req.method !== 'GET') return 'bypass'
  let url: URL
  try {
    url = new URL(req.url)
  } catch {
    return 'bypass'
  }
  if (url.origin !== origin) return 'bypass'
  const path = url.pathname
  const first = path.split('/')[1] ?? ''
  if (BYPASS_SEGMENTS.includes(first) || BYPASS_FILES.includes(path)) return 'bypass'
  if (req.mode === 'navigate') return 'navigate'
  if (path.startsWith('/assets/')) return 'asset'
  return 'static'
}

/** The cache of one deployment: a new version's worker drops the others when it activates. */
export const cacheName = (version: string) => `vegan-${version}`

/** The key the app shell (`index.html`) is cached under. */
export const SHELL_URL = '/index.html'

/** Whether a navigation's response may become the cached shell: a page we served, not a redirect or an error. */
export function isShellResponse(res: {
  ok: boolean
  redirected: boolean
  type: string
  headers: { get(n: string): string | null }
}) {
  return res.ok && !res.redirected && res.type === 'basic' && (res.headers.get('content-type') ?? '').startsWith('text/html')
}

/** The files to precache, from the built `index.html`: the entry script, its preloads and styles. */
export function shellAssets(indexHtml: string): string[] {
  const out = new Set<string>()
  for (const m of indexHtml.matchAll(/(?:src|href)="(\/assets\/[^"?#]+)"/g)) out.add(m[1]!)
  return [...out].sort()
}

/** What a push carries (packages/api `PushPayload`); anything malformed is shown as a plain notification. */
export interface PushData {
  title: string
  body: string
  url: string
  tag?: string
}

export function parsePushData(raw: unknown): PushData {
  const d = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '')
  const url = str(d.url, 2000)
  return {
    title: str(d.title, 200) || 'vegan',
    body: str(d.body, 500),
    // Only a path on this origin: a push never opens another site.
    url: url.startsWith('/') && !url.startsWith('//') ? url : '/inbox',
    ...(typeof d.tag === 'string' && d.tag ? { tag: d.tag.slice(0, 200) } : {}),
  }
}

/** A window of the app, as `clients.matchAll` gives it. */
export interface WindowLike {
  focused?: boolean
  visibilityState?: string
}

/**
 * Whether a push shows a notification. Not while a window of the app is focused and visible: the app's
 * toast tells them already. Safari revokes the subscription of a site whose pushes show nothing, so
 * there it always shows.
 */
export function shouldShowPush(windows: WindowLike[], userAgent: string): boolean {
  if (isSafari(userAgent)) return true
  return !windows.some((w) => w.focused && w.visibilityState === 'visible')
}

/** Safari (macOS and every iOS browser, which are WebKit), not Chrome or Firefox on the desktop. */
export function isSafari(ua: string): boolean {
  if (/iPhone|iPad|iPod/.test(ua)) return true
  return /Safari\//.test(ua) && !/Chrome\/|Chromium\/|Edg\/|Firefox\/|Android/.test(ua)
}

/**
 * How a notification click opens its page. `message`: the app is the visible tab, so it navigates itself without a
 * reload. `navigate`: a tab in the background, which the browser loads at the link (a frozen or discarded tab, as
 * Firefox keeps them on Android, never handles a message: live, a click only brought Firefox up, on whatever page
 * the tab was showing). `open`: no tab of the app, a new window.
 */
export function clickAction<W extends WindowLike>(
  windows: W[],
): { kind: 'message'; window: W } | { kind: 'navigate'; window: W } | { kind: 'open' } {
  const visible = windows.find((w) => w.focused && w.visibilityState === 'visible')
  if (visible) return { kind: 'message', window: visible }
  const any = windows[0]
  return any ? { kind: 'navigate', window: any } : { kind: 'open' }
}

/** The app path a notification click opens, on the worker's origin. */
export function clickTarget(url: string | undefined, origin: string): string {
  const path = parsePushData({ url }).url
  return new URL(path, origin).href
}

/**
 * Where the worker leaves the page a notification click asked for, for the app to open when it comes to the
 * front (`takePendingClick` in src/lib/pwa.ts). Not a `vegan-` cache: activating a new worker drops those.
 */
export const PENDING_CLICK_CACHE = 'pending-click'
export const PENDING_CLICK_KEY = '/__pending-click'
/** A click older than this is forgotten: opening the app later doesn't jump to an old notification's page. */
export const PENDING_CLICK_MS = 2 * 60_000

/** What the worker stores for a click on `target` (a URL on its origin). */
export function pendingClickOf(target: string, now: number): { path: string; at: number } {
  const u = new URL(target)
  return { path: u.pathname + u.search + u.hash, at: now }
}

/** The page a stored click asks for: a path on this origin, clicked less than `PENDING_CLICK_MS` ago. */
export function pendingClickPath(raw: unknown, now: number): string | null {
  const d = (raw && typeof raw === 'object' ? raw : {}) as { path?: unknown; at?: unknown }
  if (typeof d.path !== 'string' || !d.path.startsWith('/') || d.path.startsWith('//')) return null
  if (typeof d.at !== 'number' || now - d.at > PENDING_CLICK_MS || d.at - now > PENDING_CLICK_MS) return null
  return d.path
}
