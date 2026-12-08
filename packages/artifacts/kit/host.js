/*
 * vegan artifact host 1: the page at an artifact's own link on the artifact origin (`<artifact origin>/<id>`). It shows
 * the artifact alone, full screen, in a sandboxed frame (an opaque origin, like in the harness), and is the frame's
 * runtime bridge: the page's calls (window.vegan, postMessage) go to this link's endpoint as the viewer this browser
 * was handed the artifact to (its cookie). It opens the frame's path again before it runs out, keeping the page's state.
 */
;(() => {
  const VERSION = 1
  const doc = document
  const cfg = JSON.parse(doc.getElementById('vegan-host')?.textContent || '{}')
  const frame = doc.querySelector('iframe')
  if (!frame || !cfg.src) return
  let expiresAt = Date.parse(cfg.expiresAt || '') || Date.now() + 25 * 60_000
  let greeted = false
  let lastTraffic = 0
  let handover = null
  const snapshots = new Map()
  const dark = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null
  const theme = () => (dark?.matches ? 'dark' : 'light')
  const post = (msg) => frame.contentWindow?.postMessage({ vegan: VERSION, ...msg }, '*')

  const call = (op, args) =>
    fetch(cfg.rpc, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify({ op, args: args || {} }),
    }).then((res) =>
      res.text().then((text) => {
        let body = null
        try {
          body = text ? JSON.parse(text) : null
        } catch {
          body = null
        }
        if (!res.ok || !body || body.error) {
          const err = new Error(body?.error?.message || `the call failed (${res.status})`)
          err.code = body?.error?.code || 'error'
          throw err
        }
        return body.result
      }),
    )

  window.addEventListener('message', (e) => {
    if (e.source !== frame.contentWindow) return
    const m = e.data
    if (!m || typeof m !== 'object' || m.vegan !== VERSION || typeof m.id !== 'string' || m.id.length > 64) return
    if (typeof m.op !== 'string' || m.op.length > 64) return
    const args = m.args && typeof m.args === 'object' && !Array.isArray(m.args) ? m.args : {}
    lastTraffic = Date.now()
    if (m.op === 'hot.snapshot') {
      snapshots.get(m.id)?.(args.data)
      return
    }
    call(m.op, args).then(
      (result) => {
        post({ id: m.id, ok: true, result })
        if (m.op === 'hello') {
          greeted = true
          post({ event: 'theme', theme: theme() })
          if (handover) {
            post({ event: 'hot.data', data: handover.data })
            handover = null
          }
        }
      },
      (err) => post({ id: m.id, ok: false, error: { code: err.code || 'error', message: err.message || String(err) } }),
    )
  })
  dark?.addEventListener?.('change', () => greeted && post({ event: 'theme', theme: theme() }))

  // The path lives 30 minutes: a fresh one before it runs out, keeping the page's state across the reload.
  let busy = false
  const refresh = () => {
    if (busy || Date.now() < expiresAt - 5 * 60_000) return
    busy = true
    const ask = greeted
      ? new Promise((resolve) => {
          const id = `hot-${Math.random().toString(36).slice(2, 10)}`
          const t = setTimeout(() => resolve(undefined), 1000)
          snapshots.set(id, (d) => {
            clearTimeout(t)
            snapshots.delete(id)
            resolve(d)
          })
          post({ event: 'hot.snapshot', id })
        })
      : Promise.resolve(undefined)
    ask
      .then((data) =>
        fetch(cfg.frame, { credentials: 'same-origin', cache: 'no-store' })
          .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
          .then((next) => {
            const wait = () =>
              Date.now() - lastTraffic < 2000 ? new Promise((r) => setTimeout(r, 250)).then(wait) : Promise.resolve()
            return wait().then(() => {
              handover = data === undefined ? null : { data }
              greeted = false
              expiresAt = Date.parse(next.expiresAt) || Date.now() + 25 * 60_000
              frame.src = next.src
            })
          }),
      )
      .catch(() => {
        // Signed out or no longer shared: the next page load goes through the harness again.
      })
      .finally(() => {
        busy = false
      })
  }
  setInterval(refresh, 60_000)
  window.addEventListener('focus', refresh)
})()
