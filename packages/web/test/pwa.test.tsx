import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/app.tsx'
import {
  base64UrlToBytes,
  deviceLabel,
  installModeOf,
  isIos,
  type PushEnv,
  pushSupportOf,
  registerServiceWorker,
  takePendingClick,
} from '../src/lib/pwa.ts'
import { createMockDataLayer } from '../src/mock/index.ts'
import {
  BYPASS_SEGMENTS,
  clickTarget,
  isShellResponse,
  PENDING_CLICK_CACHE,
  PENDING_CLICK_KEY,
  PENDING_CLICK_MS,
  parsePushData,
  pendingClickOf,
  pendingClickPath,
  routeOf,
  shellAssets,
  clickAction,
  shouldShowPush,
} from '../src/sw/routing.ts'

const ROOT = join(__dirname, '..')
const ORIGIN = 'https://vegan.example.com'
const get = (path: string, mode = 'cors') => ({ url: `${ORIGIN}${path}`, method: 'GET', mode })

const CHROME_ANDROID =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36'
const SAFARI_IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
const SAFARI_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'
const FIREFOX_LINUX = 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0'

describe('the manifest', () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'public/manifest.webmanifest'), 'utf8'))

  it('makes the app installable: name, start URL in scope, standalone, theme, icons of 192 and 512', () => {
    expect(manifest).toMatchObject({ name: 'vegan', short_name: 'vegan', scope: '/', display: 'standalone' })
    expect(manifest.start_url.startsWith(manifest.scope)).toBe(true)
    expect(manifest.description).toBeTruthy()
    expect(manifest.theme_color).toMatch(/^#[0-9a-f]{6}$/i)
    expect(manifest.background_color).toMatch(/^#[0-9a-f]{6}$/i)
    const sizes = (purpose: string) =>
      manifest.icons.filter((i: any) => i.type === 'image/png' && i.purpose === purpose).map((i: any) => i.sizes)
    expect(sizes('any')).toEqual(expect.arrayContaining(['192x192', '512x512']))
    expect(sizes('maskable')).toContain('512x512')
  })

  it('points at icons that exist, as PNGs of the size it says', () => {
    for (const icon of manifest.icons.filter((i: any) => i.type === 'image/png')) {
      const png = readFileSync(join(ROOT, 'public', icon.src))
      expect(png.subarray(1, 4).toString(), icon.src).toBe('PNG')
      const [w, h] = [png.readUInt32BE(16), png.readUInt32BE(20)]
      expect(`${w}x${h}`, icon.src).toBe(icon.sizes)
    }
  })

  it('has shortcuts to the Inbox, Chat and Sessions', () => {
    expect(manifest.shortcuts.map((s: any) => [s.name, s.url])).toEqual([
      ['Inbox', '/inbox'],
      ['Chat', '/chat'],
      ['Sessions', '/sessions'],
    ])
  })

  it('is linked from index.html, with theme colours for light and dark and the iOS tags', () => {
    const html = readFileSync(join(ROOT, 'index.html'), 'utf8')
    expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest" />')
    expect(html).toMatch(/name="theme-color" content="#[0-9a-f]{6}" media="\(prefers-color-scheme: light\)"/)
    expect(html).toMatch(/name="theme-color" content="#[0-9a-f]{6}" media="\(prefers-color-scheme: dark\)"/)
    expect(html).toContain('name="apple-mobile-web-app-capable"')
    expect(html).toContain('rel="apple-touch-icon"')
  })
})

describe('the service worker’s routing', () => {
  it('never touches the API, sockets, MCP, sign-in, OAuth, webhooks, artifacts or previews', () => {
    for (const path of [
      '/api/inbox',
      '/api/me',
      '/ws',
      '/mcp',
      '/mcp/admin',
      '/auth/login?token=x',
      '/oauth/authorize',
      '/.well-known/oauth-authorization-server',
      '/webhooks/slack/emp_1',
      '/a/art_1',
      '/p/shr_1',
      '/previews/open',
      '/healthz',
      '/metrics',
      '/sw.js',
      '/version.json',
    ]) {
      expect(routeOf(get(path), ORIGIN), path).toBe('bypass')
      expect(routeOf(get(path, 'navigate'), ORIGIN), `${path} (navigation)`).toBe('bypass')
    }
    expect(BYPASS_SEGMENTS).toEqual(expect.arrayContaining(['api', 'ws', 'mcp', 'auth', 'oauth', '.well-known', 'webhooks']))
  })

  it('never touches another origin, or anything but a GET', () => {
    expect(routeOf({ url: 'https://avatars.slack-edge.com/x.png', method: 'GET' }, ORIGIN)).toBe('bypass')
    expect(routeOf({ url: 'https://env-1-3000.preview.example.com/', method: 'GET', mode: 'navigate' }, ORIGIN)).toBe('bypass')
    expect(routeOf({ url: `${ORIGIN}/chat`, method: 'POST', mode: 'navigate' }, ORIGIN)).toBe('bypass')
    expect(routeOf({ url: 'not a url', method: 'GET' }, ORIGIN)).toBe('bypass')
  })

  it('serves pages network first, hashed files cache first, and our other files with a fallback', () => {
    expect(routeOf(get('/chat/chn_1/msg_1', 'navigate'), ORIGIN)).toBe('navigate')
    expect(routeOf(get('/', 'navigate'), ORIGIN)).toBe('navigate')
    // A path that merely starts like a bypassed one is a page.
    expect(routeOf(get('/apis', 'navigate'), ORIGIN)).toBe('navigate')
    expect(routeOf(get('/assets/index-abc.js'), ORIGIN)).toBe('asset')
    expect(routeOf(get('/icons/icon-192.png'), ORIGIN)).toBe('static')
  })

  it('caches as the shell only a page we served, not a redirect or an error', () => {
    const res = (o: Partial<{ ok: boolean; redirected: boolean; type: string; ct: string }>) => ({
      ok: o.ok ?? true,
      redirected: o.redirected ?? false,
      type: o.type ?? 'basic',
      headers: { get: () => o.ct ?? 'text/html; charset=utf-8' },
    })
    expect(isShellResponse(res({}))).toBe(true)
    expect(isShellResponse(res({ ok: false }))).toBe(false)
    expect(isShellResponse(res({ redirected: true }))).toBe(false)
    expect(isShellResponse(res({ type: 'opaqueredirect' }))).toBe(false)
    expect(isShellResponse(res({ ct: 'application/json' }))).toBe(false)
  })

  it('precaches the shell’s scripts, preloads and styles from the built index.html', () => {
    const html = `<script type="module" crossorigin src="/assets/index-a.js"></script>
      <link rel="modulepreload" crossorigin href="/assets/react-b.js"><link rel="stylesheet" href="/assets/index-c.css">
      <link rel="icon" href="/favicon.svg">`
    expect(shellAssets(html)).toEqual(['/assets/index-a.js', '/assets/index-c.css', '/assets/react-b.js'])
  })
})

describe('push in the service worker', () => {
  it('reads a payload, and never opens another site', () => {
    expect(parsePushData({ title: 'Bob · DM', body: 'hi', url: '/chat/chn_1/msg_1', tag: 'dm:msg_1' })).toEqual({
      title: 'Bob · DM',
      body: 'hi',
      url: '/chat/chn_1/msg_1',
      tag: 'dm:msg_1',
    })
    expect(parsePushData(null)).toEqual({ title: 'vegan', body: '', url: '/inbox' })
    expect(parsePushData({ url: 'https://evil.example.com/' }).url).toBe('/inbox')
    expect(parsePushData({ url: '//evil.example.com/' }).url).toBe('/inbox')
    expect(clickTarget('/sessions/ses_1', ORIGIN)).toBe(`${ORIGIN}/sessions/ses_1`)
    expect(clickTarget('javascript:alert(1)', ORIGIN)).toBe(`${ORIGIN}/inbox`)
  })

  it('a click messages the visible app, loads the link in a background tab, and opens a window when there is none', () => {
    const front = { id: 'a', focused: true, visibilityState: 'visible' }
    const behind = { id: 'b', focused: false, visibilityState: 'hidden' }
    expect(clickAction([behind, front])).toEqual({ kind: 'message', window: front })
    // A background tab (frozen on Firefox for Android) never handles a message: the browser navigates it.
    expect(clickAction([behind])).toEqual({ kind: 'navigate', window: behind })
    expect(clickAction([{ ...front, visibilityState: 'hidden' }])).toMatchObject({ kind: 'navigate' })
    expect(clickAction([])).toEqual({ kind: 'open' })
  })

  it('a click is left for the app: a path on this origin, fresh for two minutes', () => {
    const now = 1_700_000_000_000
    const stored = pendingClickOf(`${ORIGIN}/chat/chn_1?m=msg_1#end`, now)
    expect(stored).toEqual({ path: '/chat/chn_1?m=msg_1#end', at: now })
    expect(pendingClickPath(stored, now + 5_000)).toBe('/chat/chn_1?m=msg_1#end')
    expect(pendingClickPath(stored, now + PENDING_CLICK_MS + 1)).toBeNull()
    expect(pendingClickPath({ path: '//evil.example.com/', at: now }, now)).toBeNull()
    expect(pendingClickPath({ path: 'https://evil.example.com/', at: now }, now)).toBeNull()
    expect(pendingClickPath({ path: '/inbox' }, now)).toBeNull()
    expect(pendingClickPath(null, now)).toBeNull()
  })

  it('the app takes a stored click once, and ignores a stale one', async () => {
    const entries = new Map<string, Response>()
    const opened: string[] = []
    const cache = {
      match: async (k: string) => entries.get(k)?.clone(),
      delete: async (k: string) => entries.delete(k),
    }
    const store = {
      open: async (name: string) => {
        opened.push(name)
        return cache
      },
    } as unknown as CacheStorage
    const now = 1_700_000_000_000
    entries.set(PENDING_CLICK_KEY, new Response(JSON.stringify({ path: '/inbox', at: now - 1_000 })))
    expect(await takePendingClick(store, now)).toBe('/inbox')
    expect(await takePendingClick(store, now)).toBeNull()
    entries.set(PENDING_CLICK_KEY, new Response(JSON.stringify({ path: '/inbox', at: now - PENDING_CLICK_MS - 1 })))
    expect(await takePendingClick(store, now)).toBeNull()
    expect(entries.size).toBe(0)
    expect(opened.every((n) => n === PENDING_CLICK_CACHE)).toBe(true)
    // Not a cache a new worker drops when it activates.
    expect(PENDING_CLICK_CACHE.startsWith('vegan-')).toBe(false)
    expect(await takePendingClick(undefined, now)).toBeNull()
  })

  it('the app opens a stored click when it comes to the front, once even if the message came too', async () => {
    const entries = new Map<string, Response>()
    const cache = { match: async (k: string) => entries.get(k)?.clone(), delete: async (k: string) => entries.delete(k) }
    vi.stubGlobal('caches', { open: async () => cache })
    const listeners: ((e: MessageEvent) => void)[] = []
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        controller: null,
        addEventListener: (_: string, fn: (e: MessageEvent) => void) => listeners.push(fn),
        removeEventListener: () => {},
        register: () => Promise.reject(new Error('no worker in tests')),
      },
    })
    const settle = () => new Promise((r) => setTimeout(r, 0))
    const at = Date.now()
    try {
      entries.set(PENDING_CLICK_KEY, new Response(JSON.stringify({ path: '/sessions/ses_1', at })))
      const onNavigate = vi.fn()
      const stop = registerServiceWorker({ onUpdate: () => {}, onNavigate }, true)
      await settle()
      expect(onNavigate.mock.calls).toEqual([['/sessions/ses_1']])
      // The message is handled first and the stored copy lands after it: opened once.
      for (const fn of listeners) fn(new MessageEvent('message', { data: { type: 'vegan:navigate', url: '/inbox' } }))
      entries.set(PENDING_CLICK_KEY, new Response(JSON.stringify({ path: '/inbox', at })))
      window.dispatchEvent(new Event('focus'))
      await settle()
      expect(onNavigate.mock.calls).toEqual([['/sessions/ses_1'], ['/inbox']])
      expect(entries.size).toBe(0)
      stop()
    } finally {
      vi.unstubAllGlobals()
      Reflect.deleteProperty(navigator, 'serviceWorker')
    }
  })

  it('shows nothing while the app is in front, except on Safari (which revokes silent pushes)', () => {
    const front = [{ focused: true, visibilityState: 'visible' }]
    const behind = [{ focused: false, visibilityState: 'hidden' }]
    expect(shouldShowPush(front, CHROME_ANDROID)).toBe(false)
    expect(shouldShowPush(behind, CHROME_ANDROID)).toBe(true)
    expect(shouldShowPush([], FIREFOX_LINUX)).toBe(true)
    expect(shouldShowPush(front, SAFARI_IPHONE)).toBe(true)
    expect(shouldShowPush(front, SAFARI_MAC)).toBe(true)
  })
})

describe('the device', () => {
  const env = (o: Partial<PushEnv>): PushEnv => ({
    ua: CHROME_ANDROID,
    maxTouchPoints: 5,
    standalone: false,
    hasServiceWorker: true,
    hasPushManager: true,
    hasNotification: true,
    permission: 'default',
    ...o,
  })

  it('knows when push works, and that iOS needs the app on the home screen', () => {
    expect(pushSupportOf(env({}))).toBe('supported')
    expect(pushSupportOf(env({ ua: SAFARI_IPHONE, hasPushManager: false }))).toBe('ios-install')
    expect(pushSupportOf(env({ ua: SAFARI_MAC, maxTouchPoints: 5 }))).toBe('ios-install') // an iPad
    expect(pushSupportOf(env({ ua: SAFARI_IPHONE, standalone: true }))).toBe('supported')
    expect(pushSupportOf(env({ permission: 'denied' }))).toBe('denied')
    expect(pushSupportOf(env({ hasPushManager: false }))).toBe('unsupported')
    expect(isIos(SAFARI_MAC, 0)).toBe(false)
  })

  it('offers the browser’s install dialog, the iOS steps, or nothing once installed', () => {
    expect(installModeOf({ standalone: true, canPrompt: true, ios: false })).toBe('installed')
    expect(installModeOf({ standalone: false, canPrompt: true, ios: false })).toBe('prompt')
    expect(installModeOf({ standalone: false, canPrompt: false, ios: true })).toBe('ios')
    expect(installModeOf({ standalone: false, canPrompt: false, ios: false })).toBe('none')
  })

  it('names itself, and decodes the server key', () => {
    expect(deviceLabel(CHROME_ANDROID)).toBe('Chrome on Android')
    expect(deviceLabel(SAFARI_IPHONE)).toBe('Safari on iPhone')
    expect(deviceLabel(FIREFOX_LINUX)).toBe('Firefox on Linux')
    expect([...base64UrlToBytes('AQID_-8')]).toEqual([1, 2, 3, 255, 239])
  })
})

describe('Settings › Notifications', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('has push on this device, and says where the browser can’t', async () => {
    render(
      <MemoryRouter initialEntries={['/settings/notifications']}>
        <App data={createMockDataLayer({ now: Date.now() })} />
      </MemoryRouter>,
    )
    expect(await screen.findByText('Push notifications on this device')).toBeInTheDocument()
    // jsdom has no service worker or PushManager.
    expect(screen.getByTestId('push-hint')).toHaveTextContent("This browser doesn't support push notifications.")
    expect(screen.getByRole('switch', { name: /Push notifications on this device/ })).toBeDisabled()
  })
})
