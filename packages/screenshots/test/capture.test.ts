import { fakeRuntime } from '@mp/containers'
import { isMpError } from '@mp/core'
import { describe, expect, it } from 'vitest'
import { FAKE_WEBP, type PageFetcher, SCREENSHOT_LABEL, createScreenshotter, imageType, playScreenshots } from '../src/index.ts'

const page = (body: string, type = 'text/html'): Awaited<ReturnType<PageFetcher>> => ({
  status: 200,
  headers: { 'content-type': type, 'content-length': String(body.length), 'content-encoding': 'gzip' },
  body: new TextEncoder().encode(body),
})

/** Answers the page's own origin only. */
const sameOrigin =
  (origin: string): PageFetcher =>
  async (r) =>
    new URL(r.url).origin === origin ? page(`<h1>${new URL(r.url).pathname}</h1>`) : null

describe('screenshots', () => {
  it('captures a page in a container with no network, no secrets and limits, and removes it', async () => {
    const rt = fakeRuntime()
    const played = playScreenshots(rt, { also: ['/style.css', 'https://cdn.example.com/x.js'] })
    const shots = createScreenshotter({ runtime: rt, image: 'mp-screenshot' })
    const shot = await shots.capture({
      url: 'http://artifacts.example.com/v/x/index.html',
      fetch: sameOrigin('http://artifacts.example.com'),
    })
    expect(shot.mime).toBe('image/webp')
    expect([...shot.bytes]).toEqual([...FAKE_WEBP])
    expect(shot).toMatchObject({ width: 640, height: 400 })
    expect(played[0]).toMatchObject({ url: 'http://artifacts.example.com/v/x/index.html', width: 1280, height: 800, scale: 0.5 })

    // Only the page's own origin was answered; the rest was refused.
    const reqs = played[0]!.requests
    expect(reqs[0]).toMatchObject({ status: 200, body: '<h1>/v/x/index.html</h1>' })
    expect(reqs[1]).toMatchObject({ status: 200, body: '<h1>/style.css</h1>' })
    expect(reqs[2]).toMatchObject({ failed: 'blocked' })
    // Hop-by-hop and encoding headers never reach the page (the body is decoded).
    expect(reqs[0]!.headers!.map(([k]) => k)).toEqual(['content-type'])

    const spec = rt.created[0]!
    expect(spec.image).toBe('mp-screenshot')
    expect(spec.egress).toBeUndefined()
    expect(spec.allowInternet).toBeFalsy()
    expect(spec.direct).toBeUndefined()
    expect(spec.env).toBeUndefined()
    expect(spec.mounts ?? []).toEqual([])
    expect(spec.volumeMounts ?? []).toEqual([])
    expect(spec.readOnlyRootfs).toBe(true)
    expect(spec.user).toBe('1000:1000')
    expect(spec.limits).toMatchObject({ cpus: 1, memoryMb: 1024 })
    expect(spec.labels).toMatchObject({ [SCREENSHOT_LABEL]: '1' })
    expect(rt.envs()).toEqual([])
  })

  it('relays a POST with its body, and refuses what the fetcher refuses or throws on', async () => {
    const rt = fakeRuntime()
    const played = playScreenshots(rt, { also: ['/boom', { url: '/_mp/rpc', method: 'POST', body: '{"op":"hello"}' }] })
    const seen: unknown[] = []
    const shots = createScreenshotter({ runtime: rt, image: 'img' })
    await shots.capture({
      url: 'http://a.test/',
      fetch: async (r) => {
        if (r.url.endsWith('/boom')) throw new Error('connection refused')
        if (r.method === 'POST') seen.push(r.body)
        return page('ok')
      },
    })
    expect(played[0]!.requests[1]).toMatchObject({ failed: 'blocked' })
    expect(played[0]!.requests[2]).toMatchObject({ status: 200 })
    expect(seen).toEqual(['{"op":"hello"}'])
  })

  it('caps requests and bytes a page may load', async () => {
    const rt = fakeRuntime()
    const played = playScreenshots(rt, { also: ['/a', '/b', '/c'] })
    const shots = createScreenshotter({ runtime: rt, image: 'img', limits: { maxRequests: 2 } })
    await shots.capture({ url: 'http://a.test/', fetch: async () => page('x') })
    expect(played[0]!.requests.filter((r) => r.failed === 'too many requests')).toHaveLength(2)

    const rt2 = fakeRuntime()
    const played2 = playScreenshots(rt2, { also: ['/big'] })
    const shots2 = createScreenshotter({ runtime: rt2, image: 'img', limits: { maxPageBytes: 10 } })
    await shots2.capture({ url: 'http://a.test/', fetch: async (r) => page(r.url.endsWith('/big') ? 'x'.repeat(100) : 'x') })
    expect(played2[0]!.requests[1]).toMatchObject({ failed: 'too much' })
  })

  it('fails on an image over the size cap, bytes that are no image, an error, or a silent exit; the container goes', async () => {
    for (const [outcome, code] of [
      ['big', 'limit'],
      ['garbage', 'validation'],
      ['error', 'unavailable'],
      ['exit', 'unavailable'],
    ] as const) {
      const rt = fakeRuntime()
      playScreenshots(rt, { outcome, bytes: 151 * 1024 })
      const shots = createScreenshotter({ runtime: rt, image: 'img' })
      const err = await shots.capture({ url: 'http://a.test/', fetch: async () => page('x') }).catch((e) => e)
      expect(isMpError(err, code), `${outcome}: ${err}`).toBe(true)
      expect(rt.envs()).toEqual([])
    }
  })

  it('times out, kills the process and removes the container', async () => {
    const rt = fakeRuntime()
    playScreenshots(rt, { outcome: 'hang' })
    const shots = createScreenshotter({ runtime: rt, image: 'img', limits: { timeoutMs: 100 } })
    const err = await shots.capture({ url: 'http://a.test/', fetch: async () => page('x') }).catch((e) => e)
    expect(isMpError(err, 'limit')).toBe(true)
    expect(String(err.message)).toMatch(/the screenshot took longer than 100 ms/)
    expect(rt.envs()).toEqual([])
  })

  it("gives the container's start a time of its own, and removes one that started too late", async () => {
    const rt = fakeRuntime()
    playScreenshots(rt)
    const create = rt.createEnv.bind(rt)
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    rt.createEnv = async (spec) => {
      await gate
      return create(spec)
    }
    const shots = createScreenshotter({ runtime: rt, image: 'img', limits: { startTimeoutMs: 50, timeoutMs: 10 } })
    const err = await shots.capture({ url: 'http://a.test/', fetch: async () => page('x') }).catch((e) => e)
    expect(String(err.message)).toMatch(/starting the screenshot container took longer than 50 ms/)
    release()
    await new Promise((r) => setTimeout(r, 20))
    expect(rt.envs()).toEqual([])
  })

  it('fails cleanly when the container cannot start, and refuses what is not a web page', async () => {
    const rt = fakeRuntime()
    rt.failNextCreate(new Error('no such image'))
    const shots = createScreenshotter({ runtime: rt, image: 'img' })
    await expect(shots.capture({ url: 'http://a.test/', fetch: async () => null })).rejects.toThrow(/no such image/)
    await expect(shots.capture({ url: 'file:///etc/passwd', fetch: async () => null })).rejects.toThrow(/http/)
    await expect(shots.capture({ url: 'nope', fetch: async () => null })).rejects.toThrow(/not a URL/)
  })

  it('sweeps capture containers a crash left behind, and nothing else', async () => {
    const rt = fakeRuntime()
    await rt.createEnv({ name: 'left', image: 'img', labels: { [SCREENSHOT_LABEL]: '1' } })
    const other = await rt.createEnv({ name: 'other', image: 'img' })
    const shots = createScreenshotter({ runtime: rt, image: 'img' })
    // Not ones made since (another instance's capture under way).
    expect(await shots.sweep({ createdBefore: 0 })).toBe(0)
    expect(await shots.sweep()).toBe(1)
    expect(rt.envs().map((e) => e.info.id)).toEqual([other.id])
  })

  it('tells images by their bytes', () => {
    expect(imageType(FAKE_WEBP)).toBe('image/webp')
    expect(imageType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('image/png')
    expect(imageType(new TextEncoder().encode('<svg onload=alert(1)>'))).toBeNull()
  })
})
