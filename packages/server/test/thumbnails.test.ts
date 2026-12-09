/**
 * Page thumbnails (src/thumbnails, docs/spec.md "Page thumbnails"): a picture of an artifact's page after each
 * version, of an app's home page after a release. The fake container runtime plays the screenshot script
 * (`playScreenshots`), so every request its "page" makes really goes through the harness's relay: to the preview
 * listener under a one-version, read-only thumbnail path for artifacts, to the app's container for apps.
 */
import type * as Api from '@mp/api'
import { type FakeRuntime, fakeRuntime } from '@mp/containers'
import { type PlayOptions, THUMBNAIL_CAPTURE_VERSION, createScreenshotter, playScreenshots } from '@mp/screenshots'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ArtifactSigner, THUMBNAIL_VIEWER } from '../src/artifacts/tokens.ts'
import { type TestApp, testApp } from './helpers.ts'
import { freePort, rawRequest, upstreamApp } from './preview-helpers.ts'

const pathOf = (url: string) => {
  const u = new URL(url)
  return `${u.pathname}${u.search}`
}

describe('page thumbnails', () => {
  let t: TestApp & { port: number | null }
  let rt: FakeRuntime
  let up: Awaited<ReturnType<typeof upstreamApp>>
  let employeeId: string
  let play: PlayOptions
  let played: ReturnType<typeof playScreenshots>

  beforeAll(async () => {
    up = await upstreamApp()
    rt = fakeRuntime({ previewTarget: () => ({ host: '127.0.0.1', port: up.port }) })
    play = {}
    // The script's behaviour follows `play` at each capture (tests change it).
    played = playScreenshots(rt, () => play)
    t = await testApp({
      http: true,
      overrides: {
        containers: rt,
        screenshotter: createScreenshotter({ runtime: rt, image: 'mp-screenshot', limits: { timeoutMs: 3000 } }),
        thumbnailDebounceMs: 0,
      },
      env: { APPS_DOMAIN: 'apps.test', PUBLIC_URL: 'http://mp.test', PREVIEW_PORT: String(await freePort()) },
    })
    employeeId = (await t.a.services.directory.employees.byHandle('meatless'))!.id
  })
  afterAll(async () => {
    await t?.close()
    await up?.close()
  })

  const publish = async (o: { id?: string; html?: string; title?: string } = {}) =>
    (
      await t.a.services.artifacts.publish({
        employeeId,
        title: o.title ?? 'Lunch survey',
        html: o.html ?? '<h1>Who wants pizza?</h1>',
        ...(o.id ? { id: o.id } : {}),
      })
    ).artifact
  const list = async () => (await t.req<Api.ArtifactSummary[]>('GET', '/api/artifacts')).body
  const settle = () => t.a.thumbnails.idle()

  it('captures a new artifact through a read-only thumbnail path, and serves the picture to whoever may open it', async () => {
    play = { also: ['_kit/kit.css', 'https://elsewhere.example.com/track.js', '/__mp_preview/artifacts/open?token=x'] }
    const n = played.length
    const a = await publish()
    await settle()
    const cap = played[n]!
    expect(cap).toBeTruthy()
    // The page and its kit came from the preview listener; anything else was refused.
    expect(cap.url).toMatch(/\/__mp_preview\/artifacts\/t\/[^/]+\/index\.html$/)
    expect(cap.requests[0]).toMatchObject({ status: 200 })
    expect(cap.requests[0]!.body).toContain('Who wants pizza?')
    expect(cap.requests[1]).toMatchObject({ status: 200 })
    expect(cap.requests[2]).toMatchObject({ failed: 'blocked' })
    // Its own origin outside its path is refused too.
    expect(cap.requests[3]).toMatchObject({ failed: 'blocked' })
    // The path ended with the capture.
    const port = t.a.previews.port()!
    expect((await rawRequest(port, pathOf(cap.url), { host: new URL(cap.url).host })).status).toBe(404)

    const row = (await list()).find((x) => x.id === a.id)!
    expect(row.thumbnailUrl).toBe(`/api/artifacts/${a.id}/thumbnail?v=1`)
    expect(row.thumbnailVersion).toBe(1)
    const img = await t.a.app.request(`http://mp.test${row.thumbnailUrl}`, { headers: (await t.admin()).headers })
    expect(img.status).toBe(200)
    expect(img.headers.get('content-type')).toBe('image/webp')
    expect(img.headers.get('x-content-type-options')).toBe('nosniff')
    expect(img.headers.get('cache-control')).toMatch(/private/)
    expect((await t.req<Api.ArtifactDetail>('GET', `/api/artifacts/${a.id}`)).body.thumbnailUrl).toBe(row.thumbnailUrl)

    // Someone it isn't shared with: 404, like the artifact itself.
    const bo = await t.a.services.directory.contacts.create({ name: 'Bo', kind: 'person', access: 'member' })
    const res = await t.a.app.request(`http://mp.test${row.thumbnailUrl}`, { headers: await t.as(bo.id, { access: 'member' }) })
    expect(res.status).toBe(404)
  })

  it('reads through the runtime but never writes, asks or shows presence', async () => {
    play = {
      also: [
        // As Chromium sends it from the sandboxed (opaque-origin) page, with credentials: CORS must name `null`.
        { url: '_mp/rpc', method: 'POST', body: JSON.stringify({ op: 'hello', args: {} }), headers: { Origin: 'null' } },
        { url: '_mp/rpc', method: 'POST', body: JSON.stringify({ op: 'db.set', args: { collection: 'x', value: {} } }) },
        { url: '_mp/rpc', method: 'POST', body: JSON.stringify({ op: 'ask.create', args: { text: 'hi' } }) },
        { url: '_mp/rpc', method: 'POST', body: JSON.stringify({ op: 'board.presence', args: {} }) },
        { url: 'index.html', method: 'POST', body: 'x' },
      ],
    }
    const n = played.length
    await publish({ title: 'Runtime page' })
    await settle()
    const r = played[n]!.requests
    expect(r[1]).toMatchObject({ status: 200 })
    const cors = Object.fromEntries(r[1]!.headers!.map(([k, v]) => [k.toLowerCase(), v]))
    expect(cors).toMatchObject({ 'access-control-allow-origin': 'null', 'access-control-allow-credentials': 'true' })
    for (const i of [2, 3, 4]) {
      expect(r[i]!.status, r[i]!.body).toBe(403)
      expect(r[i]!.body).toMatch(/only reads/)
    }
    // A POST anywhere but the runtime isn't relayed at all.
    expect(r[5]).toMatchObject({ failed: 'blocked' })
  })

  it('captures each version once, and keeps the last good picture while a newer one fails', async () => {
    play = {}
    const a = await publish({ title: 'Versions' })
    await settle()
    const n = played.length
    // The same version again (a retry, another instance): nothing new.
    t.a.thumbnails.artifact(a.id)
    await settle()
    expect(played.length).toBe(n)

    play = { outcome: 'error' }
    await publish({ id: a.id, html: '<h1>v2</h1>' })
    await settle()
    expect(played.length).toBe(n + 1)
    const row = (await list()).find((x) => x.id === a.id)!
    expect(row.version).toBe(2)
    expect(row.thumbnailVersion).toBe(1)
    const rec = await t.a.services.thumbnails.get({ kind: 'artifact', id: a.id })
    expect(rec!.data).toMatchObject({ version: 2, status: 'failed' })
    expect(rec!.data.error).toMatch(/chromium crashed/)
    // Failed versions aren't tried again on their own.
    t.a.thumbnails.artifact(a.id)
    await settle()
    expect(played.length).toBe(n + 1)
    expect(rt.envs().filter((e) => e.spec.labels?.['mp.screenshot'])).toEqual([])
  })

  it('takes pictures an older capture made once more, in the sweep', async () => {
    play = {}
    const a = await publish({ title: 'Old picture' })
    await settle()
    const n = played.length
    const rec = (await t.a.services.thumbnails.get({ kind: 'artifact', id: a.id }))!
    const { capture: _c, ...old } = rec.data
    await t.a.services.records.update('thumbnail', rec.id, old, { replace: true })
    t.a.thumbnails.start({ backfill: true })
    await new Promise((r) => setTimeout(r, 50))
    await settle()
    expect(played.length).toBe(n + 1)
    expect((await t.a.services.thumbnails.get({ kind: 'artifact', id: a.id }))!.data).toMatchObject({
      status: 'ready',
      capture: THUMBNAIL_CAPTURE_VERSION,
    })
    // Once: the next sweep leaves it.
    t.a.thumbnails.start({ backfill: true })
    await new Promise((r) => setTimeout(r, 50))
    await settle()
    expect(played.length).toBe(n + 1)
  })

  it('a failed first capture leaves the drawn placeholder (no thumbnailUrl, 404)', async () => {
    play = { outcome: 'big' }
    const a = await publish({ title: 'Too big' })
    await settle()
    const row = (await list()).find((x) => x.id === a.id)!
    expect(row.thumbnailUrl).toBeUndefined()
    expect((await t.req('GET', `/api/artifacts/${a.id}/thumbnail`)).status).toBe(404)
  })

  it('with the feature off, captures nothing and shows placeholders', async () => {
    play = {}
    await t.req('PUT', '/api/features/thumbnails', { enabled: false })
    try {
      const n = played.length
      const a = await publish({ title: 'Off' })
      await settle()
      expect(played.length).toBe(n)
      expect((await list()).every((x) => x.thumbnailUrl === undefined)).toBe(true)
      expect((await t.req('GET', `/api/artifacts/${a.id}/thumbnail`)).status).toBe(404)
    } finally {
      await t.req('PUT', '/api/features/thumbnails', { enabled: null })
    }
  })

  it("forgets a deleted artifact's picture", async () => {
    play = {}
    const a = await publish({ title: 'Doomed' })
    await settle()
    expect(await t.a.services.thumbnails.get({ kind: 'artifact', id: a.id })).not.toBeNull()
    await t.a.services.artifacts.delete(a.id)
    await new Promise((r) => setTimeout(r, 20))
    expect(await t.a.services.thumbnails.get({ kind: 'artifact', id: a.id })).toBeNull()
  })

  it("captures an app's home page after a release, at its container, as nobody, GET only", async () => {
    play = { also: ['/api/votes', { url: '/api/votes', method: 'POST', body: '{}' }, 'https://cdn.example.com/x.js'] }
    await t.a.services.files.forEmployee(employeeId).write('/apps/poll/server.js', 'require("http")')
    const n = played.length
    const seenBefore = up.seen.length
    const r = await t.a.services.apps.deploy({
      name: 'lunch-poll',
      employeeId,
      source: { files: '/apps/poll' },
      start: 'node server.js',
      port: 3000,
    })
    expect(r.ok).toBe(true)
    await settle()
    const cap = played[n]!
    expect(cap.url).toBe('http://lunch-poll.apps.test/')
    expect(cap.requests[0]).toMatchObject({ status: 200 })
    expect(cap.requests[1]).toMatchObject({ status: 200 })
    expect(cap.requests[2]).toMatchObject({ failed: 'blocked' })
    expect(cap.requests[3]).toMatchObject({ failed: 'blocked' })
    const hits = up.seen.slice(seenBefore).filter((x) => x.headers['x-vegan-thumbnail'])
    expect(hits.map((x) => `${x.method} ${x.url}`)).toEqual(['GET /', 'GET /api/votes'])
    for (const h of hits) {
      expect(h.headers.host).toBe('lunch-poll.apps.test')
      expect(h.headers['x-vegan-user']).toBeUndefined()
      expect(h.headers.cookie).toBeUndefined()
    }

    const apps = (await t.req<Api.AppSummary[]>('GET', '/api/apps')).body
    const app = apps.find((x) => x.name === 'lunch-poll')!
    expect(app.thumbnailUrl).toBe(`/api/apps/${app.id}/thumbnail?v=1`)
    const img = await t.a.app.request(`http://mp.test${app.thumbnailUrl}`, { headers: (await t.admin()).headers })
    expect(img.status).toBe(200)
    expect(img.headers.get('content-type')).toBe('image/webp')

    // A wake with a picture already: nothing new.
    t.a.thumbnails.app(app.id, true)
    await settle()
    expect(played.length).toBe(n + 1)
  })
})

describe('page thumbnails on an https artifact origin (PREVIEW_DOMAIN)', () => {
  it('opens the page at the origin its CSP names, so the kit and its images load', async () => {
    const rt = fakeRuntime()
    const play: PlayOptions = { also: ['_kit/kit.css', '_kit/kit.js', '_kit/reveal.css', '_kit/inter.woff2'] }
    const played = playScreenshots(rt, play)
    const t = await testApp({
      http: true,
      env: { PREVIEW_DOMAIN: 'preview.test', PUBLIC_URL: 'https://mp.test', PREVIEW_PORT: String(await freePort()) },
      overrides: { containers: rt, screenshotter: createScreenshotter({ runtime: rt, image: 'img' }), thumbnailDebounceMs: 0 },
    })
    try {
      const employeeId = (await t.a.services.directory.employees.byHandle('meatless'))!.id
      await t.a.services.files.forEmployee(employeeId).write('/decks/offsite.md', '# Offsite\n\n---\n\n## Day one\n\n- Lunch')
      await t.a.services.artifacts.publish({ employeeId, title: 'Offsite', type: 'slides', path: '/decks/offsite.md' })
      await t.a.thumbnails.idle()
      const cap = played.at(-1)!
      expect(cap.url).toMatch(/^https:\/\/artifacts\.preview\.test\/__mp_preview\/artifacts\/t\/[^/]+\/slides\.md$/)
      for (const r of cap.requests) expect(r.status, r.url).toBe(200)
      // The page's CSP allows the kit at the very origin and path the capture's page is at.
      const csp = Object.fromEntries(cap.requests[0]!.headers!.map(([k, v]) => [k.toLowerCase(), v]))['content-security-policy']!
      const base = cap.url.slice(0, cap.url.lastIndexOf('/') + 1)
      expect(csp).toContain(`script-src ${base}_kit/`)
      expect(csp).toContain(`style-src ${base}_kit/`)
      expect(csp).toContain(`img-src ${base}`)
    } finally {
      await t.close()
    }
  })
})

describe('page thumbnails of a gallery of pictures', () => {
  it("fetches the artifact's own images and the CDNs' (as its viewers' browsers may), nothing else", async () => {
    const rt = fakeRuntime()
    const played = playScreenshots(rt, {
      also: ['img/ana.png', 'https://cdn.test/faces/bo.png', 'https://elsewhere.test/cyd.png'],
    })
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
    const real = globalThis.fetch
    const cdnCalls: string[] = []
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input)
      if (!url.startsWith('https://cdn.test/')) return real(input, init)
      cdnCalls.push(`${init?.method ?? 'GET'} ${url} ${JSON.stringify(init?.headers ?? {})}`)
      return new Response(png, { status: 200, headers: { 'content-type': 'image/png', 'set-cookie': 'track=1' } })
    })
    const t = await testApp({
      http: true,
      env: { ARTIFACT_CDNS: 'https://cdn.test', PREVIEW_PORT: String(await freePort()) },
      overrides: { containers: rt, screenshotter: createScreenshotter({ runtime: rt, image: 'img' }), thumbnailDebounceMs: 0 },
    })
    try {
      const employeeId = (await t.a.services.directory.employees.byHandle('meatless'))!.id
      await t.a.services.files.forEmployee(employeeId).write('/pics/img/ana.png', Buffer.from(png).toString('base64'), {
        encoding: 'base64',
      })
      await t.a.services.artifacts.publish({
        employeeId,
        title: 'Team photos',
        html: '<div class="grid"><img src="img/ana.png"><img src="https://cdn.test/faces/bo.png"></div>',
        files: [{ path: '/pics/img/ana.png', as: 'img/ana.png' }],
      })
      await t.a.thumbnails.idle()
      const r = played.at(-1)!.requests
      expect(r[1]).toMatchObject({ status: 200 })
      expect(Object.fromEntries(r[1]!.headers!)['content-type']).toBe('image/png')
      expect(r[2]).toMatchObject({ status: 200 })
      expect(r[2]!.headers!.map(([k]) => k)).not.toContain('set-cookie')
      expect(r[3]).toMatchObject({ failed: 'blocked' })
      expect(cdnCalls).toHaveLength(1)
      expect(cdnCalls[0]).not.toMatch(/cookie|authorization/i)
      // Refused requests are in the debug log, with their URL.
      expect(t.logs.some((l) => l.msg === 'thumbnail request refused' && String(l.fields?.url).includes('elsewhere.test'))).toBe(
        true,
      )
    } finally {
      spy.mockRestore()
      await t.close()
    }
  })
})

describe('thumbnail paths', () => {
  it('open one version, for no viewer, until released or a minute has passed', () => {
    let now = 1_000_000
    const signer = new ArtifactSigner({ secretsKey: 'k'.repeat(64), now: () => now })
    const a = signer.thumbnailPath({ artifactId: 'art_1', version: 2 })
    const ok = signer.checkThumbnailPath(a.path)
    expect(ok.ok && ok.grant).toMatchObject({ artifactId: 'art_1', version: 2, contactId: THUMBNAIL_VIEWER })
    // Not a viewer's path, and a viewer's path isn't one.
    expect(signer.checkPath(a.path).ok).toBe(false)
    expect(signer.checkThumbnailPath(signer.path({ artifactId: 'art_1', version: 2, contactId: 'con_1' })).ok).toBe(false)
    // Tampered: another version.
    const [body, mac] = a.path.split('.')
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body!, 'base64url').toString()), n: 3 })).toString(
      'base64url',
    )
    expect(signer.checkThumbnailPath(`${forged}.${mac}`).ok).toBe(false)
    a.release()
    expect(signer.checkThumbnailPath(a.path).ok).toBe(false)
    const b = signer.thumbnailPath({ artifactId: 'art_1', version: 2 })
    now += 60_001
    expect(signer.checkThumbnailPath(b.path).ok).toBe(false)
    // Another instance (another signer with the same key) never started that capture.
    const c = signer.thumbnailPath({ artifactId: 'art_1', version: 2 })
    const other = new ArtifactSigner({ secretsKey: 'k'.repeat(64), now: () => now })
    expect(other.checkThumbnailPath(c.path).ok).toBe(false)
  })
})

describe('page thumbnails without Docker', () => {
  it('stay off: publishing works, nothing is captured, placeholders stay', async () => {
    const t = await testApp({ overrides: { thumbnailDebounceMs: 0 } })
    try {
      expect(t.a.thumbnails.enabled).toBe(false)
      const employeeId = (await t.a.services.directory.employees.byHandle('meatless'))!.id
      const { artifact } = await t.a.services.artifacts.publish({ employeeId, title: 'Plain', html: '<p>hi</p>' })
      await t.a.thumbnails.idle()
      expect(await t.a.services.thumbnails.get({ kind: 'artifact', id: artifact.id })).toBeNull()
      const rows = (await t.req<Api.ArtifactSummary[]>('GET', '/api/artifacts')).body
      expect(rows.find((x) => x.id === artifact.id)!.thumbnailUrl).toBeUndefined()
    } finally {
      await t.close()
    }
  })
})
