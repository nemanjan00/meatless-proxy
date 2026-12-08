import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { afterEach, describe, expect, it } from 'vitest'
import { contentSecurityPolicy } from '../src/auth/headers.ts'
import { serveWeb } from '../src/http/static.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function web() {
  const dir = mkdtempSync(join(tmpdir(), 'mp-web-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'assets'))
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>vegan</title>')
  writeFileSync(join(dir, 'assets', 'now-abc.js'), 'export const x = 1')
  writeFileSync(join(dir, 'version.json'), '{"version":"abc"}\n')
  writeFileSync(join(dir, 'sw.js'), 'self.addEventListener("fetch", () => {})')
  writeFileSync(join(dir, 'manifest.webmanifest'), '{"name":"vegan"}')
  const app = new Hono()
  expect(serveWeb(app, dir)).toBe(true)
  return app
}

describe('the web build', () => {
  it('serves pages as index.html, but a missing chunk as a 404 (a new deployment replaced it)', async () => {
    const app = web()
    const page = await app.request('/chat/chn_1')
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('<title>vegan</title>')
    const chunk = await app.request('/assets/now-abc.js')
    expect([chunk.status, chunk.headers.get('content-type'), chunk.headers.get('cache-control')]).toEqual([
      200,
      'text/javascript; charset=utf-8',
      'public, max-age=31536000, immutable',
    ])
    const gone = await app.request('/assets/now-old.js')
    expect(gone.status).toBe(404)
    expect(await gone.text()).not.toContain('<title>')
  })

  it('serves version.json uncached, so an open tab sees a new deployment', async () => {
    const res = await web().request('/version.json')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual({ version: 'abc' })
  })

  it('serves the service worker and the manifest revalidated on every load, the worker for the whole origin', async () => {
    const app = web()
    const sw = await app.request('/sw.js')
    expect([
      sw.status,
      sw.headers.get('content-type'),
      sw.headers.get('cache-control'),
      sw.headers.get('service-worker-allowed'),
    ]).toEqual([200, 'text/javascript; charset=utf-8', 'no-cache', '/'])
    const manifest = await app.request('/manifest.webmanifest')
    expect([manifest.headers.get('content-type'), manifest.headers.get('cache-control')]).toEqual([
      'application/manifest+json',
      'no-cache',
    ])
  })

  it('answers a missing service worker with a 404, never the page as JavaScript', async () => {
    const app = web()
    rmSync(join(dirs.at(-1)!, 'sw.js'))
    const res = await app.request('/sw.js')
    expect(res.status).toBe(404)
    expect(await res.text()).not.toContain('<title>')
  })

  it('lets the page register its worker and read its manifest from our origin only', () => {
    const csp = contentSecurityPolicy({ PUBLIC_URL: 'https://vegan.example.com' })
    expect(csp).toContain("worker-src 'self'")
    expect(csp).toContain("manifest-src 'self'")
  })
})
