/**
 * Page thumbnails with a real Docker daemon and the real screenshot image (docker/screenshot). Opt-in:
 * `MP_DOCKER_TEST=1 npx vitest run --project node packages/server/test/thumbnails-docker.test.ts`.
 *
 * Builds the image as `mp-screenshot-test` (or uses `MP_SCREENSHOT_IMAGE`), publishes a tiny HTML artifact, and
 * waits for its picture: Chromium in a container with no network, the page relayed from the preview listener.
 */
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { dockerRuntime } from '@mp/containers-docker'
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
        screenshotter: createScreenshotter({ runtime, image, limits: { timeoutMs: 60_000 } }),
        thumbnailDebounceMs: 0,
      },
    })
  }, 600_000)

  afterAll(async () => {
    await t?.close()
  })

  it('captures a small page as a WebP under the size cap, and leaves no container behind', async () => {
    const employeeId = (await t.a.services.directory.employees.byHandle('meatless'))!.id
    const { artifact } = await t.a.services.artifacts.publish({
      employeeId,
      title: 'Thumbnail check',
      html: '<!doctype html><html><body style="margin:0;background:#5e6ad2;color:#fff;font:48px sans-serif"><h1>Lunch at noon</h1><img src="dot.svg"></body></html>',
    })
    await t.a.thumbnails.idle()
    const rec = await t.a.services.thumbnails.get({ kind: 'artifact', id: artifact.id })
    expect(rec?.data.status, rec?.data.error).toBe('ready')
    const got = (await t.a.services.thumbnails.read({ kind: 'artifact', id: artifact.id }))!
    expect(imageType(got.bytes)).toBe('image/webp')
    expect(got.bytes.length).toBeGreaterThan(200)
    expect(got.bytes.length).toBeLessThanOrEqual(150 * 1024)
    expect(got.image).toMatchObject({ version: 1, width: 640, height: 400 })
    const left = await docker.listContainers({ all: true, filters: { label: [`${SCREENSHOT_LABEL}=1`] } })
    expect(left.filter((c) => c.Names.some((n) => n.includes(PREFIX)))).toEqual([])
  }, 120_000)
})
