/**
 * Page thumbnails with a real Docker daemon and the real screenshot image (docker/screenshot). Opt-in:
 * `MP_DOCKER_TEST=1 npx vitest run --project node packages/server/test/thumbnails-docker.test.ts`.
 *
 * Builds the image as `mp-screenshot-test` (or uses `MP_SCREENSHOT_IMAGE`), publishes a tiny HTML artifact, and
 * waits for its picture: Chromium in a container with no network, the page relayed from the preview listener.
 */
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import type { PublishInput } from '@mp/artifacts'
import { dockerRuntime } from '@mp/containers-docker'
import { memoryLogger } from '@mp/core'
import { SCREENSHOT_LABEL, createScreenshotter, imageType } from '@mp/screenshots'
import Docker from 'dockerode'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type TestApp, testApp } from './helpers.ts'
import { freePort } from './preview-helpers.ts'

const ENABLED = process.env.MP_DOCKER_TEST === '1'
const PREFIX = `mp-shot-${randomBytes(3).toString('hex')}-`

describe.skipIf(!ENABLED)('page thumbnails with real Docker', () => {
  let t: TestApp & { port: number | null }
  const docker = new Docker()
  /** What the pages said (their errors), for a failure's message. */
  const shotLog = memoryLogger()

  beforeAll(async () => {
    let image = process.env.MP_SCREENSHOT_IMAGE
    if (!image) {
      image = 'mp-screenshot-test'
      execFileSync('docker', ['build', '-q', '-t', image, join(import.meta.dirname, '../../../docker/screenshot')], {
        stdio: 'ignore',
      })
    }
    const runtime = dockerRuntime({ namePrefix: PREFIX })
    t = await testApp({
      http: true,
      env: { PREVIEW_PORT: String(await freePort()) },
      overrides: {
        containers: runtime,
        screenshotter: createScreenshotter({ runtime, image, limits: { timeoutMs: 60_000 }, logger: shotLog }),
        thumbnailDebounceMs: 0,
      },
    })
  }, 600_000)

  afterAll(async () => {
    await t?.close()
  })

  /** Publishes, waits for its picture, and returns its bytes (also written to MP_SHOT_OUT, to look at). */
  const shotOf = async (name: string, input: Omit<PublishInput, 'employeeId'>) => {
    const employeeId = (await t.a.services.directory.employees.byHandle('meatless'))!.id
    const { artifact } = await t.a.services.artifacts.publish({ employeeId, ...input })
    await t.a.thumbnails.idle()
    const rec = await t.a.services.thumbnails.get({ kind: 'artifact', id: artifact.id })
    expect(rec?.data.status, `${name}: ${rec?.data.error}`).toBe('ready')
    const got = (await t.a.services.thumbnails.read({ kind: 'artifact', id: artifact.id }))!
    expect(imageType(got.bytes)).toBe('image/webp')
    expect(got.bytes.length).toBeLessThanOrEqual(150 * 1024)
    expect(got.image).toMatchObject({ version: 1, width: 640, height: 400 })
    if (process.env.MP_SHOT_OUT) writeFileSync(join(process.env.MP_SHOT_OUT, `${name}.webp`), got.bytes)
    return got.bytes
  }
  /** A white page's picture: what "nothing drawn yet" looks like (a uniform image compresses to almost nothing). */
  let blank = 0
  const notBlank = (bytes: Uint8Array) => expect(bytes.length).toBeGreaterThan(Math.max(2000, blank * 2.5))

  it('takes a blank page as a tiny picture (the yardstick), and leaves no container behind', async () => {
    blank = (
      await shotOf('blank', {
        title: 'Blank',
        html: '<!doctype html><html><body style="margin:0;background:#fff"></body></html>',
      })
    ).length
    expect(blank).toBeLessThan(1500)
    const left = await docker.listContainers({ all: true, filters: { label: [`${SCREENSHOT_LABEL}=1`] } })
    expect(left.filter((c) => c.Names.some((n) => n.includes(PREFIX)))).toEqual([])
  }, 120_000)

  it('takes a busy page whose picture is bigger than a pipe holds (64 KB as base64)', async () => {
    // Live, the script exited right after writing the picture and the pipe dropped all but its first 64 KB.
    const bytes = await shotOf('busy', {
      title: 'Busy',
      html: `<!doctype html><html><body style="margin:0"><canvas id="c" width="1280" height="800"></canvas><script>
        const x = document.getElementById('c').getContext('2d'); let s = 7
        const r = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648)
        for (let i = 0; i < 6000; i++) { x.fillStyle = 'hsl(' + r() * 360 + ',70%,' + (30 + r() * 50) + '%)'; x.fillRect(r() * 1280, r() * 800, 4 + r() * 16, 4 + r() * 16) }
      </script></body></html>`,
    })
    expect(bytes.length).toBeGreaterThan(64 * 1024)
  }, 120_000)

  it('waits for a page that draws after a fetch of its own data and a short timer (no signal)', async () => {
    const employeeId = (await t.a.services.directory.employees.byHandle('meatless'))!.id
    const rows = Array.from({ length: 12 }, (_, i) => ({ name: `Row ${i + 1}`, value: (i * 37) % 100 }))
    await t.a.services.files.forEmployee(employeeId).write('/fixtures/data.json', JSON.stringify(rows))
    notBlank(
      await shotOf('fetch', {
        title: 'Late data',
        html: `<!doctype html><html><body style="margin:0;background:#fff;font:20px sans-serif">
<div id="out"></div>
<script>
fetch('data.json').then((r) => r.json()).then((rows) => setTimeout(() => {
  document.getElementById('out').innerHTML = rows.map((r) =>
    '<div style="display:flex;gap:12px;align-items:center;margin:6px 24px"><span style="width:90px">' + r.name +
    '</span><span style="height:22px;width:' + r.value * 6 + 'px;background:hsl(' + r.value * 3 + ' 70% 50%)"></span></div>').join('')
}, 150))
</script></body></html>`,
        files: ['/fixtures/data.json'],
      }),
    )
  }, 120_000)

  it('waits for the signal of a page that says it gives one (data-mp-wait), well past the settle time', async () => {
    notBlank(
      await shotOf('signal', {
        title: 'Slow page',
        html: `<!doctype html><html data-mp-wait><body style="margin:0;background:#fff;font:28px sans-serif">
<script>
setTimeout(() => {
  document.body.innerHTML = '<h1 style="margin:40px">Drawn after 2.5 s</h1>' +
    Array.from({ length: 8 }, (_, i) => '<div style="margin:8px 40px;height:24px;width:' + (200 + i * 70) + 'px;background:hsl(' + i * 40 + ' 70% 55%)"></div>').join('')
  document.documentElement.setAttribute('data-mp-ready', '')
}, 2500)
</script></body></html>`,
      }),
    )
  }, 120_000)

  it('waits for a slides deck to be laid out', async () => {
    notBlank(
      await shotOf('slides', {
        title: 'Offsite plan',
        type: 'slides',
        content:
          '# Team offsite\n\nThree days, one plan\n\n---\n\n## Day one\n\n- Arrive by noon\n- Lunch at the lake\n\n---\n\n## Day two\n\n- Workshops\n- Dinner',
      }),
    )
  }, 120_000)

  it("waits for a dashboard's charts to be drawn", async () => {
    notBlank(
      await shotOf('data', {
        title: 'Q3 revenue',
        type: 'data',
        content: {
          title: 'Q3 revenue',
          stats: [
            { label: 'Revenue', value: 120000, unit: '$' },
            { label: 'Users', value: 3400 },
          ],
          charts: [
            {
              title: 'Weekly',
              type: 'bar',
              labels: ['W1', 'W2', 'W3', 'W4', 'W5'],
              series: [{ name: 'Sales', values: [3, 5, 4, 7, 6] }],
            },
            {
              title: 'Trend',
              type: 'line',
              labels: ['Jul', 'Aug', 'Sep'],
              series: [{ name: 'Users', values: [2900, 3100, 3400] }],
            },
          ],
        },
      }),
    )
  }, 120_000)
})

/** A solid-colour PNG, w×h. */
function png(w: number, h: number, [r, g, b]: [number, number, number]): Uint8Array {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (buf: Buffer) => {
    let c = 0xffffffff
    for (const x of buf) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type), data])
    const c = Buffer.alloc(4)
    c.writeUInt32BE(crc(td))
    return Buffer.concat([len, td, c])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr.set([8, 2, 0, 0, 0], 8)
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: w }, () => [r, g, b]).flat())])
  const raw = Buffer.concat(Array.from({ length: h }, () => row))
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('IDAT', deflateSync(raw)),
      chunk('IEND', Buffer.alloc(0)),
    ]),
  )
}

// Production's shape: artifacts on their own https origin (PREVIEW_DOMAIN), so their pages' CSP names https.
describe.skipIf(!ENABLED)('page thumbnails with real Docker, on an https artifact origin', () => {
  let t: TestApp & { port: number | null }
  const shotLog = memoryLogger()

  beforeAll(async () => {
    const image = process.env.MP_SCREENSHOT_IMAGE ?? 'mp-screenshot-test'
    if (!process.env.MP_SCREENSHOT_IMAGE)
      execFileSync('docker', ['build', '-q', '-t', image, join(import.meta.dirname, '../../../docker/screenshot')], {
        stdio: 'ignore',
      })
    const runtime = dockerRuntime({ namePrefix: `${PREFIX}h-` })
    t = await testApp({
      http: true,
      env: {
        PREVIEW_DOMAIN: 'preview.test',
        PUBLIC_URL: 'https://mp.test',
        TRUST_PROXY: '1',
        PREVIEW_PORT: String(await freePort()),
      },
      overrides: {
        containers: runtime,
        screenshotter: createScreenshotter({ runtime, image, limits: { timeoutMs: 60_000 }, logger: shotLog }),
        thumbnailDebounceMs: 0,
      },
    })
  }, 600_000)
  afterAll(async () => {
    await t?.close()
  })

  /** Publishes, waits, and checks the page was drawn with its styles and images, nothing refused or failed. */
  const drawn = async (name: string, input: Omit<PublishInput, 'employeeId'>, o: { images?: number; styled?: boolean } = {}) => {
    const employeeId = (await t.a.services.directory.employees.byHandle('meatless'))!.id
    const { artifact } = await t.a.services.artifacts.publish({ employeeId, ...input })
    await t.a.thumbnails.idle()
    const rec = await t.a.services.thumbnails.get({ kind: 'artifact', id: artifact.id })
    expect(rec?.data.status, `${name}: ${rec?.data.error}`).toBe('ready')
    const got = (await t.a.services.thumbnails.read({ kind: 'artifact', id: artifact.id }))!
    if (process.env.MP_SHOT_OUT) writeFileSync(join(process.env.MP_SHOT_OUT, `host-${name}.webp`), got.bytes)
    const troubles = t.logs.filter(
      (l) => /^thumbnail request (refused|failed)$/.test(l.msg) && l.fields?.artifactId === artifact.id,
    )
    expect(troubles.map((l) => `${l.fields?.url} ${l.fields?.status ?? ''}`)).toEqual([])
    const taken = t.logs.find((l) => l.msg === 'artifact thumbnail taken' && l.fields?.artifactId === artifact.id)
    const page = taken?.fields?.page as
      | { waited: boolean; signalled: boolean; styleSheets: number; images: number; brokenImages: number }
      | undefined
    const said = shotLog.lines.filter((l) => l.msg === 'screenshot page said').map((l) => l.fields?.text)
    expect(page, JSON.stringify(said)).toBeTruthy()
    if (o.styled !== false) expect(page!.styleSheets, JSON.stringify(said)).toBeGreaterThan(0)
    expect(page!.brokenImages, JSON.stringify(said)).toBe(0)
    if (o.images !== undefined) expect(page!.images).toBe(o.images)
    if (page!.waited) expect(page!.signalled).toBe(true)
    return page!
  }

  it('draws a Markdown deck with the kit and reveal.js', async () => {
    const employeeId = (await t.a.services.directory.employees.byHandle('meatless'))!.id
    await t.a.services.files
      .forEmployee(employeeId)
      .write('/decks/offsite.md', '# Team offsite\n\nThree days, one plan\n\n---\n\n## Day one\n\n- Arrive by noon\n- Lunch')
    const page = await drawn('slides', { title: 'Offsite', type: 'slides', path: '/decks/offsite.md' })
    expect(page.waited).toBe(true)
  }, 120_000)

  it('draws a dashboard with its charts', async () => {
    await drawn('data', {
      title: 'Q3 revenue',
      type: 'data',
      content: {
        title: 'Q3 revenue',
        stats: [{ label: 'Revenue', value: 120000, unit: '$' }],
        charts: [{ title: 'Weekly', type: 'bar', labels: ['W1', 'W2', 'W3'], series: [{ name: 'Sales', values: [3, 5, 4] }] }],
      },
    })
  }, 120_000)

  it('draws a grid of pictures from its own files', async () => {
    const employeeId = (await t.a.services.directory.employees.byHandle('meatless'))!.id
    const f = t.a.services.files.forEmployee(employeeId)
    const colours: [number, number, number][] = [
      [94, 106, 210],
      [76, 183, 130],
      [235, 87, 87],
      [242, 201, 76],
    ]
    for (const [i, c] of colours.entries())
      await f.write(`/photos/p${i}.png`, Buffer.from(png(120, 120, c)).toString('base64'), { encoding: 'base64' })
    const figures = colours
      .map(
        (_, i) =>
          `<figure style="margin:0"><img src="p${i}.png" width="160" height="160" style="border-radius:8px"><figcaption>Person ${i + 1}</figcaption></figure>`,
      )
      .join('')
    await drawn(
      'images',
      {
        title: 'Team photos',
        html: `<!doctype html><html><body style="margin:0;padding:24px;background:#fff;font:16px sans-serif"><h1>Team photos</h1><div style="display:grid;grid-template-columns:repeat(4,160px);gap:16px">${figures}</div></body></html>`,
        files: colours.map((_, i) => `/photos/p${i}.png`),
      },
      // Inline styles only: no style sheets to count.
      { images: 4, styled: false },
    )
  }, 120_000)
})
