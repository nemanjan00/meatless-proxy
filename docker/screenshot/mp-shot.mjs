#!/usr/bin/env node
// A screenshot of one page, for the harness's thumbnails (docs/spec.md "Page thumbnails").
//
// Runs Chromium headless with the DevTools protocol on a pipe (no port), and relays every request the page makes to
// the harness over stdin and stdout: the container has no network, so the harness fetches what it allows (the page's
// own origin) and refuses the rest. One JSON object per line, both ways.
//
//   harness → here   { type: 'capture', url, width, height, scale, maxBytes, settleMs, timeoutMs }
//
// It shoots once the page is ready: loaded, the network quiet (counting the relayed requests), the fonts in, the
// page's own signal when it says it gives one (`data-mp-ready` on <html>, or the `mp:ready` event: the design kit's
// pages, and pages with `data-mp-wait`), two frames painted and a short settle; under `prefers-reduced-motion: reduce`.
//                    { type: 'response', id, status, headers: [[name, value]…], body (base64) }
//                    { type: 'fail', id, reason }
//   here → harness   { type: 'request', id, url, method, headers: { … }, resourceType, body? }
//                    { type: 'shot', mime: 'image/webp', data (base64), width, height, page }
//                    (`page`: what the page looked like when shot: { ready, signalled, styleSheets, images, brokenImages })
//                    { type: 'error', message }
//                    { type: 'log', text }   (the page's errors and warnings, a few)
//
// No dependencies: Node's own modules and Chromium.

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'

const CHROME = [process.env.CHROME_BIN, '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => p && existsSync(p))
/** Qualities tried, best first, until the image fits `maxBytes`. */
const QUALITIES = [80, 65, 50, 35, 20]

// Writes to a pipe are asynchronous, and process.exit drops what the pipe hasn't taken yet (64 KB): live, every
// image bigger than that arrived cut off and the harness saw the process end without it. Blocking writes finish first.
process.stdout._handle?.setBlocking?.(true)
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`)
const fail = (message) => {
  send({ type: 'error', message: String(message).slice(0, 500) })
  process.exit(1)
}

const input = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY })
const replies = new Map()
let job = null
let started = null
input.on('line', (line) => {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  if (msg.type === 'capture' && !job) {
    job = msg
    started?.(msg)
  } else if ((msg.type === 'response' || msg.type === 'fail') && replies.has(msg.id)) {
    const done = replies.get(msg.id)
    replies.delete(msg.id)
    done(msg)
  }
})
input.on('close', () => {
  if (!job) process.exit(1)
})

function launch() {
  if (!CHROME) fail('no chromium in this image')
  const args = [
    '--headless',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--remote-debugging-pipe',
    '--user-data-dir=/tmp/chrome',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-default-apps',
    '--mute-audio',
    '--hide-scrollbars',
    '--force-device-scale-factor=1',
    // Nothing leaves the container anyway (no network); a dead proxy makes sure nothing even tries.
    '--proxy-server=127.0.0.1:9',
    '--proxy-bypass-list=<-loopback>',
    'about:blank',
  ]
  const child = spawn(CHROME, args, { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
  child.on('exit', (code) => fail(`chromium exited (${code})`))
  const toChrome = child.stdio[3]
  const fromChrome = child.stdio[4]
  let nextId = 1
  const pending = new Map()
  const listeners = []
  let buf = Buffer.alloc(0)
  fromChrome.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk])
    for (let i = buf.indexOf(0); i >= 0; i = buf.indexOf(0)) {
      const text = buf.subarray(0, i).toString('utf8')
      buf = buf.subarray(i + 1)
      let msg
      try {
        msg = JSON.parse(text)
      } catch {
        continue
      }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`))
        else p.resolve(msg.result)
      } else if (msg.method) for (const l of listeners) l(msg)
    }
  })
  const call = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject, method })
      toChrome.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`)
    })
  const kill = () => {
    child.removeAllListeners('exit')
    child.kill('SIGKILL')
  }
  return { call, on: (fn) => listeners.push(fn), kill }
}

async function capture(opts) {
  const width = opts.width ?? 1280
  const height = opts.height ?? 800
  const scale = opts.scale ?? 0.5
  const maxBytes = opts.maxBytes ?? 150 * 1024
  const deadline = Date.now() + (opts.timeoutMs ?? 20_000) - 1500
  const cdp = launch()
  const { targetId } = await cdp.call('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await cdp.call('Target.attachToTarget', { targetId, flatten: true })
  const page = (method, params) => cdp.call(method, params, sessionId)

  let inflight = 0
  let lastActivity = Date.now()
  let loaded = false
  let seq = 0
  let logged = 0
  cdp.on((msg) => {
    if (msg.sessionId !== sessionId) return
    if (msg.method === 'Page.loadEventFired') loaded = true
    // The page's errors and warnings, a few, for the harness's debug log.
    if (
      (msg.method === 'Runtime.consoleAPICalled' && /^(error|warning)$/.test(msg.params.type)) ||
      msg.method === 'Runtime.exceptionThrown'
    ) {
      if (logged++ < 20) {
        const text =
          msg.method === 'Runtime.exceptionThrown'
            ? (msg.params.exceptionDetails?.exception?.description ?? msg.params.exceptionDetails?.text)
            : (msg.params.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ')
        send({ type: 'log', text: String(text ?? '').slice(0, 500) })
      }
    }
    if (msg.method !== 'Fetch.requestPaused') return
    const { requestId, request, resourceType } = msg.params
    const id = ++seq
    inflight++
    lastActivity = Date.now()
    replies.set(id, (reply) => {
      inflight--
      lastActivity = Date.now()
      const done =
        reply.type === 'response'
          ? page('Fetch.fulfillRequest', {
              requestId,
              responseCode: reply.status,
              responseHeaders: (reply.headers ?? []).map(([name, value]) => ({ name, value: String(value) })),
              body: reply.body ?? '',
            })
          : page('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
      done.catch(() => undefined)
    })
    send({
      type: 'request',
      id,
      url: request.url,
      method: request.method,
      headers: request.headers ?? {},
      resourceType,
      ...(typeof request.postData === 'string' ? { body: request.postData } : {}),
    })
  })

  await page('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] })
  await page('Page.enable')
  await page('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
  // Pages show their final state: no animations, transitions or charts growing in.
  await page('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
  await page('Runtime.enable')
  await page('Page.navigate', { url: opts.url })

  // Ready, all within the deadline: (1) the load event, (2) the network quiet (no relayed request for 500 ms),
  // (3) the fonts, (4) the page's own signal when it gives one (`data-mp-ready` on <html>: the kit's pages, and any
  // page with `data-mp-wait`), then quiet and fonts again; and always two frames painted and a short settle.
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const left = () => Math.max(0, deadline - Date.now())
  const until = async (cond) => {
    while (Date.now() < deadline && !cond()) await sleep(50)
  }
  const quiet = () => until(() => inflight === 0 && Date.now() - lastActivity >= 500)
  /** A value from the page (an expression, awaited), or undefined when it fails or takes longer than `ms`. */
  const evaluate = (expression, ms = left()) =>
    Promise.race([
      page('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }).then(
        (r) => r?.result?.value,
        () => undefined,
      ),
      sleep(ms).then(() => undefined),
    ])
  const fonts = () => evaluate('document.fonts ? document.fonts.ready.then(() => true) : true')

  await until(() => loaded)
  await quiet()
  await fonts()
  const signals = await evaluate(
    "!!(document.body && document.body.hasAttribute('data-kit')) || document.documentElement.hasAttribute('data-mp-wait')",
    2000,
  )
  if (signals === true) {
    const ms = left()
    await evaluate(
      `new Promise((resolve) => {
        const done = () => document.documentElement.hasAttribute('data-mp-ready')
        if (done()) return resolve(true)
        const t = setInterval(() => done() && (clearInterval(t), resolve(true)), 50)
        addEventListener('mp:ready', () => (clearInterval(t), resolve(true)))
        setTimeout(() => (clearInterval(t), resolve(false)), ${ms})
      })`,
      ms,
    )
    await quiet()
    await fonts()
  }
  // Images decoded (a gallery of pictures is the page).
  await evaluate(
    'Promise.all([...document.images].map((i) => (i.complete ? null : i.decode().catch(() => null)))).then(() => true)',
  )
  const settle = Math.min(opts.settleMs ?? 300, left())
  await evaluate(
    `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => r(true), ${settle}))))`,
    settle + 1000,
  )

  // What the page looked like when it was shot, for the harness's log and tests: its own signal, the style sheets
  // that loaded (one the CSP refused isn't there), its images and the ones that didn't load.
  const pageInfo = await evaluate(
    `({
      signalled: document.documentElement.hasAttribute('data-mp-ready'),
      styleSheets: document.styleSheets.length,
      images: document.images.length,
      brokenImages: [...document.images].filter((i) => i.complete && i.naturalWidth === 0).length,
    })`,
    2000,
  )
  for (const quality of QUALITIES) {
    const { data } = await page('Page.captureScreenshot', {
      format: 'webp',
      quality,
      clip: { x: 0, y: 0, width, height, scale },
      captureBeyondViewport: false,
    })
    if (Buffer.byteLength(data, 'base64') <= maxBytes) {
      send({
        type: 'shot',
        mime: 'image/webp',
        data,
        width: Math.round(width * scale),
        height: Math.round(height * scale),
        ...(pageInfo ? { page: { ...pageInfo, waited: signals === true } } : {}),
      })
      cdp.kill()
      return
    }
  }
  cdp.kill()
  fail(`the screenshot is bigger than ${maxBytes} bytes at every quality`)
}

const opts = await new Promise((resolve) => {
  if (job) resolve(job)
  else started = resolve
})
setTimeout(() => fail('timed out'), opts.timeoutMs ?? 20_000).unref()
try {
  await capture(opts)
  process.exit(0)
} catch (e) {
  fail(e?.message ?? e)
}
