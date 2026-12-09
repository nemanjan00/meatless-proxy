/**
 * env.capture's browser with a real Docker daemon and the real screenshot image (docker/screenshot). Opt-in:
 * `MP_DOCKER_TEST=1 npx vitest run --project node packages/server/test/env-capture-docker.test.ts`.
 *
 * Builds the image as `mp-screenshot-test` (or uses `MP_SCREENSHOT_IMAGE`), starts a tiny app in an environment with
 * no way out, and records it: two screenshots and a short video, from a container on that environment's network
 * only. With `MP_SHOT_OUT=<dir>` the files are written there, to look at.
 */
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dockerRuntime } from '@mp/containers-docker'
import { memoryLogger } from '@mp/core'
import { CAPTURE_LABEL, createEnvCapturer, isPng, isWebm } from '@mp/screenshots'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const ENABLED = process.env.MP_DOCKER_TEST === '1'
const PREFIX = `mp-cap-${randomBytes(3).toString('hex')}-`

/** A greeting page: a field, a button, and a picture from another host (which the capture must refuse). */
const APP = `require('http').createServer((q, r) => {
  r.setHeader('content-type', 'text/html')
  r.end('<!doctype html><title>Demo</title><style>body{font-family:sans-serif;padding:40px}#out{font-size:28px;color:#063}</style>'
    + '<h1>Greeting demo</h1><label>Name <input id="name" placeholder="Your name"></label> '
    + '<button onclick="out.textContent=\\'Hello, \\'+document.getElementById(\\'name\\').value+\\'!\\'">Say hello</button>'
    + '<p id="out"></p><img src="http://example.com/x.png" alt="">')
}).listen(3000, '0.0.0.0')`

describe.skipIf(!ENABLED)('env.capture with real Docker', () => {
  const runtime = dockerRuntime({ namePrefix: PREFIX })
  let image = process.env.MP_SCREENSHOT_IMAGE ?? 'mp-screenshot-test'
  let envId = ''

  beforeAll(async () => {
    if (!process.env.MP_SCREENSHOT_IMAGE) {
      image = 'mp-screenshot-test'
      execFileSync('docker', ['build', '-q', '-t', image, join(import.meta.dirname, '../../../docker/screenshot')], {
        stdio: 'ignore',
      })
    }
    const env = await runtime.createEnv({ name: 'app', image: 'node:22-alpine', command: ['node', '-e', APP] })
    envId = env.id
    // The server is up once it answers inside the environment.
    for (let i = 0; i < 50; i++) {
      const r = await runtime.exec(envId, ['wget', '-q', '-O', '-', 'http://127.0.0.1:3000/'], { timeoutMs: 5000 })
      if (r.exitCode === 0) break
      await new Promise((res) => setTimeout(res, 200))
    }
  }, 600_000)

  afterAll(async () => {
    if (envId) await runtime.destroyEnv(envId).catch(() => undefined)
  })

  it('types, clicks and records: two screenshots and a video, nothing reachable but the app', async () => {
    const log = memoryLogger()
    const cap = createEnvCapturer({ runtime, image, logger: log })
    const r = await cap.capture({
      envId,
      port: 3000,
      steps: [
        { type: { into: 'Your name', text: 'Ana' } },
        { shot: 'typed' },
        { click: 'Say hello' },
        { waitFor: 'Hello, Ana!' },
        { shot: 'greeted' },
      ],
    })
    const out = process.env.MP_SHOT_OUT
    if (out) {
      mkdirSync(out, { recursive: true })
      for (const s of r.shots) writeFileSync(join(out, `capture-${s.label}.png`), s.bytes)
      if (r.video) writeFileSync(join(out, 'capture-demo.webm'), r.video.bytes)
    }
    expect(r.failed, JSON.stringify(r)).toBeUndefined()
    expect(r.steps.every((s) => s.ok)).toBe(true)
    expect(r.shots.map((s) => s.label)).toEqual(['typed', 'greeted'])
    for (const s of r.shots) {
      expect(isPng(s.bytes)).toBe(true)
      expect(Buffer.from(s.bytes).readUInt32BE(16)).toBe(1280)
    }
    // Different pictures: the greeting is only on the second.
    expect(Buffer.compare(Buffer.from(r.shots[0]!.bytes), Buffer.from(r.shots[1]!.bytes))).not.toBe(0)
    expect(isWebm(r.video!.bytes)).toBe(true)
    expect(r.video!.bytes.length).toBeGreaterThan(1000)
    expect(r.video!.durationMs).toBeGreaterThan(1000)
    // The other host was refused by the browser, and the network has no way out anyway.
    expect(r.notes.join('\n')).toMatch(/refused a request to example\.com/)
    // The capture container is gone; the environment stays.
    expect(await runtime.listEnvs({ [CAPTURE_LABEL]: '1' })).toEqual([])
    expect((await runtime.getEnv(envId))?.status).toBe('running')
  }, 180_000)

  it('stops at a step that fails, with a screenshot of that moment', async () => {
    const cap = createEnvCapturer({ runtime, image })
    const r = await cap.capture({ envId, port: 3000, steps: [{ click: '#does-not-exist' }], video: false })
    expect(r.failed).toMatchObject({ index: 1, kind: 'click' })
    expect(r.shots.map((s) => s.label)).toEqual(['failed-click-1'])
    expect(r.video).toBeUndefined()
  }, 180_000)

  it('fails to open a port nothing listens on, and says so', async () => {
    const cap = createEnvCapturer({ runtime, image })
    const r = await cap.capture({ envId, port: 4999, video: false })
    expect(r.failed).toMatchObject({ index: 0, kind: 'open' })
    expect(r.failed!.error).toMatch(/ERR_CONNECTION_REFUSED/)
  }, 180_000)
})
