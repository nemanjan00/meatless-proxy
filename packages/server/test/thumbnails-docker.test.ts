/**
 * Page thumbnails with a real Docker daemon and the real screenshot image (docker/screenshot). Opt-in:
 * `MP_DOCKER_TEST=1 npx vitest run --project node packages/server/test/thumbnails-docker.test.ts`.
 *
 * Builds the image as `mp-screenshot-test` (or uses `MP_SCREENSHOT_IMAGE`), publishes a tiny HTML artifact, and
 * waits for its picture: Chromium in a container with no network, the page relayed from the preview listener.
 */
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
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
