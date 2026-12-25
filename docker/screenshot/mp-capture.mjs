#!/usr/bin/env node
// A short recording of a page in an environment, for env.capture (docs/spec.md "Capturing a UI change").
//
// The container runs on the environment's own private network and nothing else, so the page is the environment's
// app at http://main:<port>. Chromium runs headless with the DevTools protocol on a pipe (no port); only the host
// `main` resolves (`--host-resolver-rules`), and every request the page makes to any other host is refused here too
// (an IP address skips the resolver). It follows the steps it is given (open, click, type, press, wait, scroll,
// screenshots), records the screen as it goes (a screencast, encoded to WebM with ffmpeg) and sends the files back
// over stdout. One JSON object per line, both ways.
//
//   harness → here   { type: 'capture', url, host, steps, width, height, screenshots: 'end'|'each', video, fps,
//                      budgetMs, maxShotBytes, maxVideoBytes }
//   here → harness   { type: 'step', index, kind, ok, ms, error? }       (index 0 is opening the page)
//                    { type: 'chunk', id, data (base64) }                 (a file's bytes, in order)
//                    { type: 'file', id, kind: 'shot'|'video', name, mime, bytes, label?, step?, width?, height?,
//                      durationMs? }
//                    { type: 'done', ms, failed?: { index, kind, error } }
//                    { type: 'error', message }                           (the capture itself broke)
//                    { type: 'log', text }                                (the page's errors, a few; what was refused)
//
// No dependencies: Node's own modules, Chromium and ffmpeg.

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'

const CHROME = [process.env.CHROME_BIN, '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => p && existsSync(p))
const FFMPEG = ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find((p) => existsSync(p))
const FRAMES = '/tmp/frames'
/** Bytes per chunk line (before base64). */
const CHUNK = 192 * 1024
/** How long a click, type or waitFor looks for its element before it fails (within the budget). */
const FIND_MS = 5000
/** waitFor's own limit. */
const WAIT_FOR_MS = 10_000
/** Keys `press` knows besides single characters: [code, keyCode, text]. */
const KEYS = {
  Enter: ['Enter', 13, '\r'],
  Tab: ['Tab', 9, ''],
  Escape: ['Escape', 27, ''],
  Backspace: ['Backspace', 8, ''],
  Delete: ['Delete', 46, ''],
  ArrowUp: ['ArrowUp', 38, ''],
  ArrowDown: ['ArrowDown', 40, ''],
  ArrowLeft: ['ArrowLeft', 37, ''],
  ArrowRight: ['ArrowRight', 39, ''],
  Home: ['Home', 36, ''],
  End: ['End', 35, ''],
  PageUp: ['PageUp', 33, ''],
  PageDown: ['PageDown', 34, ''],
  Space: ['Space', 32, ' '],
}
const MODIFIERS = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Cmd: 4, Shift: 8 }

// Writes to a pipe are asynchronous, and process.exit drops what the pipe hasn't taken yet (64 KB): live, every
// image bigger than that arrived cut off and the harness saw the process end without it. Blocking writes finish first.
process.stdout._handle?.setBlocking?.(true)
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`)
const fail = (message) => {
  send({ type: 'error', message: String(message).slice(0, 500) })
  process.exit(1)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)))

const input = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY })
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
  }
})
input.on('close', () => {
  if (!job) process.exit(1)
})

function launch(o) {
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
    `--window-size=${o.width},${o.height}`,
    // Only the environment's main container has a name; nothing else resolves.
    `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ${o.host}`,
    'about:blank',
  ]
  const child = spawn(CHROME, args, { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
  child.on('exit', (code) => fail(`chromium exited (${code})`))
  const toChrome = child.stdio[3]
  const fromChrome = child.stdio[4]
  // A write to a browser that died is EPIPE: unhandled, it killed node with exit 1 before the exit above said why.
  toChrome.on('error', (e) => fail(`the browser stopped answering (${e.code ?? e.message}): it crashed or ran out of memory`))
  fromChrome.on('error', (e) => fail(`the browser stopped answering (${e.code ?? e.message}): it crashed or ran out of memory`))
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

/** Sends a file's bytes in chunks, then what it is. */
let fileSeq = 0
function sendFile(bytes, meta) {
  const id = ++fileSeq
  for (let at = 0; at < bytes.length; at += CHUNK)
    send({ type: 'chunk', id, data: Buffer.from(bytes.subarray(at, at + CHUNK)).toString('base64') })
  send({ type: 'file', id, bytes: bytes.length, ...meta })
}

/** The page-side finder: a CSS selector, else visible text (a button's, a link's, a label's…), as a function body. */
const FINDER = `
  const visible = (el) => {
    const r = el.getBoundingClientRect()
    const s = getComputedStyle(el)
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'
  }
  const textOf = (el) => (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || '').replace(/\\s+/g, ' ').trim().toLowerCase()
  const find = (t, forInput) => {
    let el = null
    try {
      el = [...document.querySelectorAll(t)].find(visible) || null
    } catch {}
    if (el) return el
    const want = t.replace(/\\s+/g, ' ').trim().toLowerCase()
    if (!want) return null
    if (forInput) {
      const fields = [...document.querySelectorAll('input, textarea, select, [contenteditable=""], [contenteditable=true]')].filter(visible)
      const byLabel = [...document.querySelectorAll('label')].find((l) => visible(l) && textOf(l).includes(want))
      const labelled = byLabel && (byLabel.control || byLabel.querySelector('input, textarea, select'))
      if (labelled) return labelled
      return fields.find((f) => [f.getAttribute('placeholder'), f.getAttribute('aria-label'), f.getAttribute('name')].some((v) => (v || '').toLowerCase().includes(want))) || null
    }
    const clickable = [...document.querySelectorAll('button, a, [role=button], [role=link], [role=tab], [role=menuitem], [role=option], [role=checkbox], input[type=submit], input[type=button], input[type=checkbox], input[type=radio], label, summary, [onclick], [tabindex]')].filter(visible)
    el = clickable.find((e) => textOf(e) === want) || clickable.find((e) => textOf(e).includes(want))
    if (el) return el
    // Any element whose own text says it: the innermost.
    let best = null
    for (const e of document.body ? document.body.querySelectorAll('*') : []) {
      if (!visible(e) || !textOf(e).includes(want)) continue
      if (!best || best.contains(e)) best = e
    }
    return best
  }
`

async function capture(o) {
  const t0 = Date.now()
  const deadline = t0 + o.budgetMs
  const left = () => Math.max(0, deadline - Date.now())
  const cdp = launch(o)
  const { targetId } = await cdp.call('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await cdp.call('Target.attachToTarget', { targetId, flatten: true })
  const page = (method, params) => cdp.call(method, params, sessionId)

  // ── what the page does: load events, requests in flight, refused hosts, errors ──
  let loads = 0
  const inflight = new Set()
  let lastActivity = Date.now()
  let logged = 0
  const log = (text) => {
    if (logged++ < 30) send({ type: 'log', text: String(text ?? '').slice(0, 500) })
  }
  /** Screencast frames: the newest per slot of 1/fps seconds, written as they come. */
  const fps = o.fps
  const slots = new Map()
  let recording = false
  let firstFrameAt = null
  let lastFrameAt = null
  let writes = Promise.resolve()
  cdp.on((msg) => {
    if (msg.sessionId !== sessionId) return
    const p = msg.params ?? {}
    switch (msg.method) {
      case 'Page.loadEventFired':
        loads++
        break
      case 'Network.requestWillBeSent':
        inflight.add(p.requestId)
        lastActivity = Date.now()
        break
      case 'Network.loadingFinished':
      case 'Network.loadingFailed':
        inflight.delete(p.requestId)
        lastActivity = Date.now()
        break
      case 'Fetch.requestPaused': {
        let host = ''
        try {
          host = new URL(p.request.url).hostname
        } catch {}
        if (host === o.host) page('Fetch.continueRequest', { requestId: p.requestId }).catch(() => undefined)
        else {
          log(`refused a request to ${host || p.request.url.slice(0, 80)}: only the environment's own app is reachable`)
          page('Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' }).catch(() => undefined)
        }
        break
      }
      case 'Runtime.exceptionThrown':
        log(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text)
        break
      case 'Runtime.consoleAPICalled':
        if (p.type === 'error') log((p.args ?? []).map((a) => a.value ?? a.description ?? '').join(' '))
        break
      case 'Page.screencastFrame': {
        page('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => undefined)
        if (!recording) break
        const at = Date.now()
        firstFrameAt ??= at
        lastFrameAt = at
        const slot = Math.floor(((at - firstFrameAt) * fps) / 1000)
        const file = `${FRAMES}/${String(slot).padStart(6, '0')}.jpg`
        slots.set(slot, file)
        const data = Buffer.from(p.data, 'base64')
        writes = writes.then(() => writeFile(file, data)).catch(() => undefined)
        break
      }
    }
  })

  await page('Page.enable')
  await page('Network.enable')
  await page('Runtime.enable')
  await page('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] })
  await page('Emulation.setDeviceMetricsOverride', { width: o.width, height: o.height, deviceScaleFactor: 1, mobile: false })

  const evaluate = async (expression, ms = Math.min(left(), 5000)) => {
    const r = await Promise.race([
      page('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }).catch((e) => ({ error: e })),
      sleep(ms).then(() => ({ timeout: true })),
    ])
    return r?.result?.value
  }
  const until = async (cond, ms) => {
    const end = Math.min(deadline, Date.now() + ms)
    while (Date.now() < end) {
      if (await cond()) return true
      await sleep(100)
    }
    return !!(await cond())
  }
  /** Network quiet (no request in flight for 400 ms), for at most `ms`. */
  const quiet = (ms) => until(() => inflight.size === 0 && Date.now() - lastActivity >= 400, ms)
  const settle = async () => {
    await quiet(3000)
    await evaluate(
      'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => r(true), 150))))',
      2000,
    )
  }

  const navigate = async (url) => {
    const before = loads
    const r = await page('Page.navigate', { url })
    if (r?.errorText) throw new Error(`could not open ${url}: ${r.errorText}`)
    const loaded = await until(() => loads > before, 15_000)
    if (!loaded) throw new Error(`${url} did not finish loading`)
    await settle()
  }

  /** Finds an element (selector or text) and returns its centre, scrolled into view; null when there is none. */
  const locate = (target, forInput) =>
    evaluate(`(() => {${FINDER}
      const el = find(${JSON.stringify(target)}, ${forInput ? 'true' : 'false'})
      if (!el) return null
      el.scrollIntoView({ block: 'center', inline: 'center' })
      const r = el.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })()`)
  const locateWithin = async (target, forInput, ms) => {
    let at = null
    await until(async () => {
      at = await locate(target, forInput)
      return !!at
    }, ms)
    return at
  }
  const click = async (x, y) => {
    await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    await page('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
    await page('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
  }
  const press = async (combo) => {
    const parts = String(combo).split('+')
    const key = parts.pop()
    let modifiers = 0
    for (const m of parts) {
      if (!(m in MODIFIERS)) throw new Error(`unknown modifier ${m}: Control, Shift, Alt or Meta`)
      modifiers |= MODIFIERS[m]
    }
    let def = KEYS[key]
    if (!def && key.length === 1)
      def = [/[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : '', key.toUpperCase().charCodeAt(0), key]
    if (!def) throw new Error(`unknown key ${key}: a character, or one of ${Object.keys(KEYS).join(', ')}`)
    const [code, keyCode, text] = def
    const common = { key: key === 'Space' ? ' ' : key, code, windowsVirtualKeyCode: keyCode, modifiers }
    const typed = text && !(modifiers & (MODIFIERS.Control | MODIFIERS.Meta | MODIFIERS.Alt))
    await page('Input.dispatchKeyEvent', { type: typed ? 'keyDown' : 'rawKeyDown', ...common, ...(typed ? { text } : {}) })
    await page('Input.dispatchKeyEvent', { type: 'keyUp', ...common })
  }

  /** A PNG of the viewport, at most `maxShotBytes` (scaled down when it is bigger). */
  const shoot = async (label, step) => {
    for (const scale of [1, 0.75, 0.5, 0.35]) {
      const { data } = await page('Page.captureScreenshot', {
        format: 'png',
        clip: { x: 0, y: 0, width: o.width, height: o.height, scale },
        captureBeyondViewport: false,
      })
      const bytes = Buffer.from(data, 'base64')
      if (bytes.length <= o.maxShotBytes) {
        sendFile(bytes, {
          kind: 'shot',
          name: label,
          mime: 'image/png',
          label,
          step,
          width: Math.round(o.width * scale),
          height: Math.round(o.height * scale),
        })
        return
      }
    }
    log(`the screenshot ${label} is bigger than ${o.maxShotBytes} bytes even at a third of its size: left out`)
  }

  const runStep = async (s, index) => {
    if ('goto' in s) return navigate(new URL(s.goto, o.url).href)
    if ('click' in s) {
      const at = await locateWithin(s.click, false, FIND_MS)
      if (!at) throw new Error(`nothing to click matches ${JSON.stringify(s.click)} (a CSS selector or visible text)`)
      await click(at.x, at.y)
      return settle()
    }
    if ('type' in s) {
      const at = await locateWithin(s.type.into, true, FIND_MS)
      if (!at) throw new Error(`no field matches ${JSON.stringify(s.type.into)} (a CSS selector, label, placeholder or name)`)
      await click(at.x, at.y)
      // A character at a time, so the recording shows it being typed.
      for (const ch of String(s.type.text)) {
        await page('Input.insertText', { text: ch })
        await sleep(25)
      }
      return settle()
    }
    if ('press' in s) {
      await press(s.press)
      return settle()
    }
    if ('wait' in s) return sleep(Math.min(s.wait, left()))
    if ('waitFor' in s) {
      const found = await locateWithin(s.waitFor, false, WAIT_FOR_MS)
      if (!found) throw new Error(`${JSON.stringify(s.waitFor)} did not show up within ${WAIT_FOR_MS / 1000} s`)
      return settle()
    }
    if ('scroll' in s) {
      await evaluate(`window.scrollBy({ top: ${Number(s.scroll)}, behavior: 'instant' })`)
      return settle()
    }
    if ('shot' in s) return shoot(s.shot, index)
    throw new Error(`unknown step ${JSON.stringify(s)}`)
  }
  const kindOf = (s) => Object.keys(s)[0]
  const label = (s, index) => `${kindOf(s)}${index ? `-${index}` : ''}`

  if (o.video) {
    await mkdir(FRAMES, { recursive: true })
    recording = true
    await page('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: o.width, maxHeight: o.height, everyNthFrame: 1 })
  }

  // ── the steps: opening the page is step 0 ──
  let failed = null
  const steps = [{ goto: o.url }, ...o.steps]
  for (let index = 0; index < steps.length; index++) {
    const s = steps[index]
    const kind = index === 0 ? 'open' : kindOf(s)
    const at = Date.now()
    try {
      if (!left()) throw new Error(`out of time: the steps may take ${Math.round(o.budgetMs / 1000)} s together`)
      await Promise.race([
        runStep(s, index),
        sleep(left()).then(() => {
          throw new Error(`out of time: the steps may take ${Math.round(o.budgetMs / 1000)} s together`)
        }),
      ])
      send({ type: 'step', index, kind, ok: true, ms: Date.now() - at })
      if (o.screenshots === 'each' && kind !== 'shot') await shoot(index === 0 ? 'open' : label(s, index), index)
    } catch (e) {
      const error = String(e?.message ?? e).slice(0, 300)
      send({ type: 'step', index, kind, ok: false, ms: Date.now() - at, error })
      failed = { index, kind, error }
      // What it looked like when it failed.
      await shoot(`failed-${kind}${index ? `-${index}` : ''}`, index).catch(() => undefined)
      break
    }
  }
  // `end`: the final state, unless the last step just took it.
  const last = steps.at(-1)
  if (!failed && o.screenshots !== 'each' && !(steps.length > 1 && 'shot' in last)) await shoot('end', steps.length - 1)

  // ── the recording: frames held for as long as they were on screen, at `fps`, then a last second ──
  if (o.video) {
    await sleep(Math.min(1000 / fps + 100, 600))
    recording = false
    await page('Page.stopScreencast').catch(() => undefined)
    await writes
    cdp.kill()
    const list = [...slots.keys()].sort((a, b) => a - b)
    if (!FFMPEG) log('no ffmpeg in this image: no video')
    else if (!list.length) log('the page drew nothing: no video')
    else {
      const durationMs = Math.max(1000 / fps, (lastFrameAt ?? 0) - (firstFrameAt ?? 0)) + 1000
      const lines = []
      list.forEach((slot, i) => {
        const next = list[i + 1] ?? slot + fps
        lines.push(`file '${slots.get(slot)}'`, `duration ${((next - slot) / fps).toFixed(3)}`)
      })
      lines.push(`file '${slots.get(list.at(-1))}'`)
      await writeFile(`${FRAMES}/list.txt`, `${lines.join('\n')}\n`)
      // A bit rate that fits the cap, at most 2 Mbit/s.
      const kbps = Math.max(150, Math.min(2000, Math.floor((((o.maxVideoBytes * 8) / (durationMs / 1000)) * 0.75) / 1000)))
      const out = '/tmp/demo.webm'
      const code = await new Promise((resolve) => {
        const ff = spawn(
          FFMPEG,
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            '-f',
            'concat',
            '-safe',
            '0',
            '-i',
            `${FRAMES}/list.txt`,
            '-vf',
            `fps=${fps},scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p`,
            '-c:v',
            'libvpx',
            '-b:v',
            `${kbps}k`,
            '-maxrate',
            `${kbps}k`,
            '-bufsize',
            `${kbps * 2}k`,
            '-deadline',
            'realtime',
            '-cpu-used',
            '8',
            '-auto-alt-ref',
            '0',
            '-an',
            out,
          ],
          { stdio: ['ignore', 'ignore', 'pipe'] },
        )
        let err = ''
        ff.stderr.on('data', (d) => {
          err = (err + d).slice(-500)
        })
        ff.on('exit', (c) => {
          if (c !== 0) log(`ffmpeg: ${err.trim()}`)
          resolve(c)
        })
      })
      await rm(FRAMES, { recursive: true, force: true }).catch(() => undefined)
      if (code === 0) {
        const bytes = await readFile(out)
        if (bytes.length > o.maxVideoBytes) log(`the video is ${bytes.length} bytes, more than ${o.maxVideoBytes}: left out`)
        else
          sendFile(bytes, {
            kind: 'video',
            name: 'demo',
            mime: 'video/webm',
            width: o.width,
            height: o.height,
            durationMs: Math.round(durationMs),
          })
      }
    }
  } else cdp.kill()
  finished = true
  send({ type: 'done', ms: Date.now() - t0, ...(failed ? { failed } : {}) })
}

// Node ends with exit code 0 when nothing is left to wait for, even though a browser call is still pending: the
// harness then saw the process end without a word. Say why instead.
let finished = false
// Anything else that escapes: the harness hears what it was, not only exit 1.
process.on('uncaughtException', (e) => fail(e?.stack?.split('\n').slice(0, 2).join(' ') ?? e))
process.on('unhandledRejection', (e) => fail(e?.message ?? e))
process.on('beforeExit', () => {
  if (!finished) fail('the capture stopped waiting: a browser call never answered (the page or the browser hung)')
})

const opts = await new Promise((resolve) => {
  if (job) resolve(job)
  else started = resolve
})
// The steps' budget, then time to encode and send.
setTimeout(() => fail('timed out'), opts.budgetMs + 60_000).unref()
try {
  await capture(opts)
  process.exit(0)
} catch (e) {
  fail(e?.message ?? e)
}
