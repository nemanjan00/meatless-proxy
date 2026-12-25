import { fakeRuntime } from '@mp/containers'
import { isMpError } from '@mp/core'
import { describe, expect, it } from 'vitest'
import {
  CAPTURE_LABEL,
  FAKE_PNG,
  FAKE_WEBM,
  createEnvCapturer,
  parseCaptureSteps,
  parseFps,
  parseViewport,
  playEnvCaptures,
} from '../src/index.ts'

const appEnv = async (rt: ReturnType<typeof fakeRuntime>) => (await rt.createEnv({ name: 'ana-ses', image: 'node:22' })).id

describe('frame rate', () => {
  it('is 24 by default, any whole 1–30 when asked, and refuses anything else', () => {
    expect(parseFps(undefined)).toBe(24)
    expect(parseFps(10)).toBe(10)
    expect(parseFps(30)).toBe(30)
    for (const bad of [0, 31, 12.5, '24', -1]) expect(() => parseFps(bad)).toThrow(/fps must be a whole number from 1 to 30/)
  })
})

describe('capture steps', () => {
  it('takes every kind of step, normalising labels', () => {
    expect(
      parseCaptureSteps([
        { goto: '/settings?tab=1' },
        { click: ' Save ' },
        { type: { into: '#email', text: 'ana@example.com' } },
        { press: 'Enter' },
        { press: 'Control+a' },
        { wait: 500 },
        { waitFor: 'Saved' },
        { scroll: -400 },
        { shot: 'After Save!' },
      ]),
    ).toEqual([
      { goto: '/settings?tab=1' },
      { click: 'Save' },
      { type: { into: '#email', text: 'ana@example.com' } },
      { press: 'Enter' },
      { press: 'Control+a' },
      { wait: 500 },
      { waitFor: 'Saved' },
      { scroll: -400 },
      { shot: 'after-save' },
    ])
    expect(parseCaptureSteps(undefined)).toEqual([])
  })

  it('refuses unknown or mixed steps, bad values, too many steps and waits over the budget, listing each', () => {
    const issues = (v: unknown, limits?: Parameters<typeof parseCaptureSteps>[1]) => {
      try {
        parseCaptureSteps(v, limits)
      } catch (e) {
        expect(isMpError(e, 'validation')).toBe(true)
        return (e as { issues: string[] }).issues
      }
      return []
    }
    expect(
      issues([
        { hover: 'x' },
        { click: 'a', shot: 'b' },
        { goto: 'https://example.com/' },
        { goto: '//evil.test/' },
        { click: '' },
        { type: { into: '#a' } },
        { press: 'Hyper+x' },
        { wait: 6000 },
        { wait: 1.5 },
        { scroll: 'down' },
        { shot: '' },
        'click',
      ]),
    ).toHaveLength(12)
    expect(issues(Array.from({ length: 31 }, () => ({ wait: 0 })))[0]).toMatch(/at most 30 steps/)
    expect(issues([{ wait: 5000 }, { wait: 5000 }], { maxSteps: 30, maxWaitMs: 5000, budgetMs: 8000 })[0]).toMatch(
      /add up to 10000 ms/,
    )
    expect(() => parseCaptureSteps({ click: 'x' })).toThrow(/steps must be a list/)
  })

  it('checks the viewport', () => {
    expect(parseViewport(undefined)).toEqual({ width: 1280, height: 800 })
    expect(parseViewport({ width: 390, height: 844 })).toEqual({ width: 390, height: 844 })
    expect(() => parseViewport({ width: 10000, height: 800 })).toThrow(/viewport/)
  })
})

describe('env captures', () => {
  it("runs on the environment's network only, with no secrets or mounts, and returns the shots and the video", async () => {
    const rt = fakeRuntime()
    const envId = await appEnv(rt)
    const played = playEnvCaptures(rt, { logs: ['refused a request to cdn.example.com'] })
    const cap = createEnvCapturer({ runtime: rt, image: 'mp-screenshot' })
    const r = await cap.capture({
      envId,
      port: 5173,
      path: '/login',
      steps: [{ click: 'Sign in' }, { shot: 'signed-in' }, { scroll: 300 }],
    })
    expect(r.url).toBe('http://main:5173/login')
    expect(r.shots.map((s) => [s.label, s.step])).toEqual([
      ['signed-in', 2],
      ['end', 3],
    ])
    expect([...r.shots[0]!.bytes]).toEqual([...FAKE_PNG])
    expect([...r.video!.bytes]).toEqual([...FAKE_WEBM])
    expect(r.steps.map((s) => s.kind)).toEqual(['open', 'click', 'shot', 'scroll'])
    expect(r.failed).toBeUndefined()
    expect(r.notes).toEqual(['refused a request to cdn.example.com'])
    expect(played[0]!.job).toMatchObject({ url: 'http://main:5173/login', host: 'main', video: true, fps: 24, budgetMs: 60_000 })

    const spec = rt.created.find((s) => s.labels?.[CAPTURE_LABEL])!
    expect(spec.joinEnv).toBe(envId)
    expect(spec.egress).toBeUndefined()
    expect(spec.allowInternet).toBeFalsy()
    expect(spec.direct).toBeUndefined()
    expect(spec.expose).toBeUndefined()
    expect(spec.services).toBeUndefined()
    expect(spec.env).toBeUndefined()
    expect(spec.mounts ?? []).toEqual([])
    expect(spec.volumeMounts ?? []).toEqual([])
    expect(spec.readOnlyRootfs).toBe(true)
    expect(spec.user).toBe('1000:1000')
    expect(spec.limits).toMatchObject({ cpus: 1, memoryMb: 1536 })
    // The capture container is gone; the environment stays.
    expect(rt.envs().map((e) => e.info.id)).toEqual([envId])
  })

  it("takes one after every step with screenshots: 'each', and no video when it isn't asked for", async () => {
    const rt = fakeRuntime()
    const envId = await appEnv(rt)
    playEnvCaptures(rt)
    const r = await createEnvCapturer({ runtime: rt, image: 'img' }).capture({
      envId,
      port: 3000,
      steps: [{ click: '#go' }, { press: 'Enter' }],
      screenshots: 'each',
      video: false,
    })
    expect(r.shots.map((s) => s.label)).toEqual(['open', 'click-1', 'press-2'])
    expect(r.video).toBeUndefined()
  })

  it('reports the step that failed, with a screenshot of that moment', async () => {
    const rt = fakeRuntime()
    const envId = await appEnv(rt)
    playEnvCaptures(rt, { failAt: 2 })
    const r = await createEnvCapturer({ runtime: rt, image: 'img' }).capture({
      envId,
      port: 3000,
      steps: [{ click: 'Open menu' }, { click: 'Delete' }, { shot: 'never' }],
    })
    expect(r.failed).toMatchObject({ index: 2, kind: 'click' })
    expect(r.failed!.error).toMatch(/Delete/)
    expect(r.shots.map((s) => [s.label, s.failed])).toEqual([['failed-click-2', true]])
    expect(r.steps.at(-1)).toMatchObject({ index: 2, ok: false })
    expect(r.video).toBeDefined()
  })

  it('leaves out a video or screenshot over its cap, and refuses a process that sends too much', async () => {
    const rt = fakeRuntime()
    const envId = await appEnv(rt)
    playEnvCaptures(rt, { videoBytes: 3000, shotBytes: 2000 })
    const r = await createEnvCapturer({ runtime: rt, image: 'img', limits: { maxVideoBytes: 2500, maxShotBytes: 1000 } }).capture(
      { envId, port: 3000 },
    )
    expect(r.video).toBeUndefined()
    expect(r.shots).toEqual([])
    expect(r.notes.join('\n')).toMatch(/video left out: 3000 bytes/)
    expect(r.notes.join('\n')).toMatch(/screenshot end left out/)

    const rt2 = fakeRuntime()
    const env2 = await appEnv(rt2)
    playEnvCaptures(rt2, { videoBytes: 50_000 })
    const err = await createEnvCapturer({
      runtime: rt2,
      image: 'img',
      limits: { maxVideoBytes: 1000, maxShotBytes: 1000, maxShots: 2 },
    })
      .capture({ envId: env2, port: 3000 })
      .catch((e) => e)
    expect(isMpError(err, 'limit')).toBe(true)
    expect(rt2.envs().map((e) => e.info.id)).toEqual([env2])
  })

  it('fails on an error, a silent exit or a timeout, and removes the container every time', async () => {
    for (const [outcome, code] of [
      ['error', 'unavailable'],
      // A silent exit is the capture failing, not the harness being down: a validation error the model reads, not
      // an unavailable one that retries the run.
      ['exit', 'validation'],
      ['crash', 'validation'],
      ['hang', 'limit'],
    ] as const) {
      const rt = fakeRuntime()
      const envId = await appEnv(rt)
      playEnvCaptures(rt, { outcome })
      const limits = outcome === 'hang' ? { budgetMs: 50, finishTimeoutMs: 50 } : {}
      const err = await createEnvCapturer({ runtime: rt, image: 'img', limits })
        .capture({ envId, port: 3000 })
        .catch((e) => e)
      expect(isMpError(err, code), `${outcome}: ${err}`).toBe(true)
      if (outcome === 'exit')
        expect(String(err)).toMatch(/stopped without finishing .* before the first step: the browser may have/)
      // Node's own words on stderr say why, instead of a guess.
      if (outcome === 'crash')
        expect(String(err)).toMatch(/stopped without finishing \(exit 1\) before the first step: Error: write EPIPE\. /)
      expect(rt.envs().map((e) => e.info.id)).toEqual([envId])
    }
  })

  it('refuses bad input before starting anything, and an environment that is gone', async () => {
    const rt = fakeRuntime()
    const envId = await appEnv(rt)
    playEnvCaptures(rt)
    const cap = createEnvCapturer({ runtime: rt, image: 'img' })
    for (const input of [
      { envId, port: 0 },
      { envId, port: 3000, path: 'login' },
      { envId, port: 3000, steps: [{ hover: 'x' }] as never },
      { envId, port: 3000, viewport: { width: 1, height: 1 } },
    ]) {
      const err = await cap.capture(input).catch((e) => e)
      expect(isMpError(err, 'validation'), JSON.stringify(input)).toBe(true)
    }
    expect(rt.created).toHaveLength(1)
    const gone = await cap.capture({ envId: 'env_gone', port: 3000 }).catch((e) => e)
    expect(isMpError(gone, 'not_found')).toBe(true)
    const off = fakeRuntime({ features: { volumeSubpath: true, joinEnv: false } })
    const err = await createEnvCapturer({ runtime: off, image: 'img' })
      .capture({ envId: await appEnv(off), port: 3000 })
      .catch((e) => e)
    expect(isMpError(err, 'unavailable')).toBe(true)
  })

  it('sweeps capture containers a crash left', async () => {
    const rt = fakeRuntime()
    const envId = await appEnv(rt)
    await rt.createEnv({ name: 'capture-left', image: 'img', joinEnv: envId, labels: { [CAPTURE_LABEL]: '1' } })
    expect(await createEnvCapturer({ runtime: rt, image: 'img' }).sweep()).toBe(1)
    expect(rt.envs().map((e) => e.info.id)).toEqual([envId])
  })
})
