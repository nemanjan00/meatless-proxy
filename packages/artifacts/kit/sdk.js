/*
 * vegan artifact runtime SDK 1 (window.vegan). A page that declared capabilities at publishing uses them here:
 *
 *   const db = vegan.use('db')              // a database shared by everyone the artifact is shared with
 *   const me = vegan.use('viewer')          // who is viewing, and their own small store
 *   const files = vegan.use('files')        // files viewers upload
 *   const ask = vegan.use('ask')            // ask the employee a question
 *   const query = vegan.use('query')        // run a saved query of the employee's databases, by its declared name
 *   vegan.hot.ready((state) => start(state)) // keep state when the employee publishes a new version
 *
 * Calls go to the harness viewer framing the page (postMessage, the bridge), or, in a tab of its own (a personal link,
 * "Open in new tab"), straight to the artifact origin under the page's own signed path (`_mp/rpc`). Nothing else.
 */
;((root) => {
  const VERSION = 1
  const doc = root.document
  const script = doc?.currentScript
  /** The version's own path: the directory above `_kit/`. */
  const BASE = script?.src ? new URL('..', new URL('.', script.src)).href : ''
  const LIMITS = { docBytes: 64 * 1024, fileBytes: 10 * 1024 * 1024, questionChars: 4000 }
  const HELLO_TIMEOUT_MS = 1500
  const CALL_TIMEOUT_MS = 30000
  /** A query may wait for others on its database, then run for a while. */
  const QUERY_TIMEOUT_MS = 90000
  const CAPS = ['db', 'viewer', 'files', 'ask', 'board', 'query']
  const BOARD_OPS = ['board.open', 'board.push', 'board.pull', 'board.presence', 'board.ask', 'board.undo']

  const randomId = () => {
    const c = root.crypto
    if (c?.getRandomValues) {
      const a = new Uint8Array(12)
      c.getRandomValues(a)
      return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('')
    }
    return Math.random().toString(36).slice(2) + Date.now().toString(36)
  }

  /** An error with a code, like the server's (`not_found`, `denied`, `limit`, `validation`, `conflict`, `unavailable`). */
  const fail = (code, message) => Object.assign(new Error(message), { code })
  const OPEN_IN_VEGAN = 'this page runs its features only when opened from vegan (or your personal link)'

  const byteLength = (s) => (root.TextEncoder ? new root.TextEncoder().encode(s).length : s.length)
  const jsonSize = (v) => byteLength(JSON.stringify(v ?? null))

  // ── Transports ─────────────────────────────────────────────────────────
  const framed = (() => {
    try {
      return !!root.parent && root.parent !== root
    } catch {
      return true
    }
  })()
  const pending = new Map()
  let snapshotFn = null
  const hotListeners = []
  // A whiteboard's pushes from the harness (its live channel), and whether they come.
  const boardListeners = new Set()
  const liveListeners = new Set()
  let boardLive = false

  const post = (msg) => root.parent.postMessage(msg, '*')

  const onMessage = (e) => {
    if (!framed || e.source !== root.parent) return
    const m = e.data
    if (!m || typeof m !== 'object' || m.vegan !== VERSION) return
    if (typeof m.event === 'string') {
      if (m.event === 'theme' && (m.theme === 'light' || m.theme === 'dark')) {
        if (doc) doc.documentElement.dataset.theme = m.theme
        root.dispatchEvent?.(new root.CustomEvent('vegan:theme', { detail: { theme: m.theme } }))
      } else if (m.event === 'hot.snapshot' && typeof m.id === 'string') {
        let data = null
        try {
          data = snapshotFn ? snapshotFn() : null
        } catch {
          data = null
        }
        post({ vegan: VERSION, id: m.id, op: 'hot.snapshot', args: { data: data ?? null } })
      } else if (m.event === 'board' && typeof m.topic === 'string' && m.payload && typeof m.payload === 'object') {
        boardListeners.forEach((fn) => {
          fn({ topic: m.topic, payload: m.payload })
        })
      } else if (m.event === 'board.live') {
        boardLive = m.on === true
        liveListeners.forEach((fn) => {
          fn(boardLive)
        })
      } else if (m.event === 'hot.data') {
        hot.data = m.data ?? undefined
        hotListeners.splice(0).forEach((fn) => {
          fn(hot.data)
        })
      }
      return
    }
    if (typeof m.id !== 'string' || !pending.has(m.id)) return
    const p = pending.get(m.id)
    pending.delete(m.id)
    root.clearTimeout(p.timer)
    if (m.ok === true) p.resolve(m.result)
    else p.reject(fail(m.error?.code ?? 'error', m.error?.message ?? 'the call failed'))
  }
  root.addEventListener?.('message', onMessage)

  const viaBridge = (op, args, timeoutMs = CALL_TIMEOUT_MS) =>
    new Promise((resolve, reject) => {
      const id = randomId()
      const timer = root.setTimeout(() => {
        pending.delete(id)
        reject(fail('timeout', `${op} got no answer`))
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      try {
        post({ vegan: VERSION, id, op, args: args ?? {} })
      } catch (e) {
        pending.delete(id)
        root.clearTimeout(timer)
        reject(e)
      }
    })

  const viaPath = (op, args) => {
    if (!BASE || !/^https?:/.test(BASE) || typeof root.fetch !== 'function')
      return Promise.reject(fail('unavailable', OPEN_IN_VEGAN))
    return root
      .fetch(new URL('_mp/rpc', BASE).href, {
        method: 'POST',
        headers: { 'content-type': 'text/plain;charset=UTF-8' },
        body: JSON.stringify({ op, args: args ?? {} }),
        // The artifact's cookie: a tab the harness handed it to may write; a copied link only reads.
        credentials: 'include',
        cache: 'no-store',
      })
      .then((res) =>
        res.text().then((text) => {
          let body = null
          try {
            body = text ? JSON.parse(text) : null
          } catch {
            body = null
          }
          if (!res.ok || !body || body.error)
            throw fail(
              body?.error?.code ?? (res.status === 404 ? 'unavailable' : 'error'),
              body?.error?.message ?? (res.status === 404 ? OPEN_IN_VEGAN : `the call failed (${res.status})`),
            )
          return body.result
        }),
      )
  }

  let transport = null // 'bridge' | 'path' | null
  const call = (op, args, timeoutMs) => {
    if (transport === 'bridge') return viaBridge(op, args, timeoutMs)
    if (transport === 'path') return viaPath(op, args)
    return Promise.reject(fail('unavailable', OPEN_IN_VEGAN))
  }

  /** The handshake: the harness viewer first, the page's own path second. */
  const ready = (() => {
    const direct = () =>
      viaPath('hello').then((hello) => {
        transport = 'path'
        return hello
      })
    const start = framed
      ? viaBridge('hello', {}, HELLO_TIMEOUT_MS).then(
          (hello) => {
            transport = 'bridge'
            return hello
          },
          () => direct(),
        )
      : direct()
    return start.then(
      (hello) => {
        state.hello = hello
        if (hello?.viewer) viewer.id = hello.viewer.id
        if (hello?.viewer) viewer.name = hello.viewer.name
        return hello
      },
      (e) => {
        transport = null
        throw e.code === 'unavailable' || e.code === 'timeout' ? fail('unavailable', OPEN_IN_VEGAN) : e
      },
    )
  })()
  ready.catch(() => {})

  const state = { hello: null }

  const declared = (cap) => {
    const caps = state.hello?.capabilities
    return !!caps && Object.hasOwn(caps, cap)
  }
  /** A capability method: waits for the handshake, refuses what the artifact didn't declare. */
  const guarded =
    (cap, fn) =>
    (...a) =>
      ready.then(() => {
        if (!declared(cap)) throw fail('denied', `this artifact did not declare the ${cap} capability`)
        return fn(...a)
      })

  // ── db ─────────────────────────────────────────────────────────────────
  const checkCollection = (c) => {
    if (typeof c !== 'string' || !/^[A-Za-z0-9][\w.-]{0,63}$/.test(c)) throw fail('validation', `not a collection name: ${c}`)
  }
  const checkValue = (v, what) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw fail('validation', `${what} must be an object`)
    if (jsonSize(v) > LIMITS.docBytes) throw fail('limit', `${what} is larger than ${LIMITS.docBytes} bytes`)
  }
  const sig = (docs) => docs.map((d) => `${d.id}@${d.version ?? d.updatedAt}`).join('|')

  const db = {
    get: guarded('db', (collection, id) => {
      checkCollection(collection)
      return call('db.get', { collection, id: String(id) })
    }),
    /** `{ where?, orderBy?: { field, dir }, limit?, after?, since? }` → `{ docs, next? }`. */
    query: guarded('db', (collection, opts = {}) => {
      checkCollection(collection)
      return call('db.query', { collection, ...opts })
    }),
    /** The documents (first page), as a list. */
    list: (collection, opts = {}) => db.query(collection, opts).then((r) => r?.docs ?? []),
    /** Creates (id null: a new id) or replaces a document. `{ ifVersion }` makes it compare-and-swap. */
    set: guarded('db', (collection, id, value, opts = {}) => {
      checkCollection(collection)
      checkValue(value, 'value')
      return call('db.set', {
        collection,
        ...(id === null || id === undefined ? {} : { id: String(id) }),
        value,
        ...(opts.ifVersion !== undefined ? { ifVersion: opts.ifVersion } : {}),
      })
    }),
    /** Merges fields into a document. */
    update: guarded('db', (collection, id, patch, opts = {}) => {
      checkCollection(collection)
      checkValue(patch, 'patch')
      return call('db.update', {
        collection,
        id: String(id),
        patch,
        ...(opts.ifVersion !== undefined ? { ifVersion: opts.ifVersion } : {}),
      })
    }),
    delete: guarded('db', (collection, id, opts = {}) => {
      checkCollection(collection)
      return call('db.delete', {
        collection,
        id: String(id),
        ...(opts.ifVersion !== undefined ? { ifVersion: opts.ifVersion } : {}),
      })
    }),
    /**
     * Calls `fn(docs)` with the collection now and whenever it changes (polled; `intervalMs` default 5000, at least
     * 2000). Returns a function that stops it.
     */
    subscribe: (collection, fn, opts = {}) => {
      const every = Math.max(2000, Number(opts.intervalMs) || 5000)
      let last = null
      let stopped = false
      let timer = 0
      const tick = () =>
        db
          .query(collection, { limit: opts.limit ?? 1000, ...(opts.where ? { where: opts.where } : {}) })
          .then(
            (r) => {
              const docs = r?.docs ?? []
              const s = sig(docs)
              if (!stopped && s !== last) {
                last = s
                fn(docs)
              }
            },
            () => {},
          )
          .then(() => {
            if (!stopped) timer = root.setTimeout(tick, every)
          })
      tick()
      return () => {
        stopped = true
        root.clearTimeout(timer)
      }
    },
  }

  // ── viewer ─────────────────────────────────────────────────────────────
  const checkKey = (k) => {
    if (typeof k !== 'string' || !/^[\w.:@+-]{1,128}$/.test(k)) throw fail('validation', `not a key: ${k}`)
  }
  const viewer = {
    id: null,
    name: null,
    store: {
      get: guarded('viewer', (key) => {
        checkKey(key)
        return call('viewer.get', { key })
      }),
      set: guarded('viewer', (key, value) => {
        checkKey(key)
        if (jsonSize(value) > LIMITS.docBytes) throw fail('limit', `the value is larger than ${LIMITS.docBytes} bytes`)
        return call('viewer.set', { key, value })
      }),
      delete: guarded('viewer', (key) => {
        checkKey(key)
        return call('viewer.delete', { key })
      }),
      keys: guarded('viewer', () => call('viewer.keys', {})),
    },
  }

  // ── files ──────────────────────────────────────────────────────────────
  const toBase64 = (buf) => {
    const bytes = new Uint8Array(buf)
    let s = ''
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    return root.btoa(s)
  }
  const fromBase64 = (b64) => {
    const s = root.atob(b64)
    const out = new Uint8Array(s.length)
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i)
    return out
  }
  const files = {
    /** Uploads a File or Blob (with `name` for a Blob). Resolves to its `{ id, name, type, size, … }`. */
    upload: guarded('files', (file, name) => {
      if (!file || typeof file.arrayBuffer !== 'function') throw fail('validation', 'upload takes a File or a Blob')
      const max = Math.min(LIMITS.fileBytes, state.hello?.capabilities?.files?.maxBytes ?? LIMITS.fileBytes)
      if (file.size > max) throw fail('limit', `the file is larger than ${max} bytes`)
      return file.arrayBuffer().then((buf) =>
        call('files.upload', {
          name: String(name ?? file.name ?? 'file').slice(0, 200),
          type: file.type || 'application/octet-stream',
          base64: toBase64(buf),
        }),
      )
    }),
    list: guarded('files', () => call('files.list', {})),
    /** A file's bytes, as a Blob. */
    get: guarded('files', (id) =>
      call('files.get', { id: String(id) }).then(
        (r) => new root.Blob([fromBase64(r.base64 ?? '')], { type: r.info?.type ?? r.type ?? 'application/octet-stream' }),
      ),
    ),
  }

  // ── ask ────────────────────────────────────────────────────────────────
  const ASK_POLL_MS = 3000
  /** Asks the employee; resolves to its answer (it may take a while: a session wakes up for it). */
  const ask = Object.assign(
    guarded('ask', (question, opts = {}) => {
      const q = String(question ?? '').trim()
      if (!q) throw fail('validation', 'ask needs a question')
      if (q.length > LIMITS.questionChars) throw fail('limit', `a question is at most ${LIMITS.questionChars} characters`)
      return call('ask.create', { question: q }).then((a) => {
        opts.onPending?.(a)
        const wait = (x) =>
          x?.status === 'answered'
            ? (x.answer ?? '')
            : new Promise((r) => root.setTimeout(r, ASK_POLL_MS)).then(() => call('ask.get', { id: a.id })).then(wait)
        return wait(a)
      })
    }),
    {
      list: guarded('ask', () => call('ask.list', {})),
      get: guarded('ask', (id) => call('ask.get', { id: String(id) })),
    },
  )

  // ── query ──────────────────────────────────────────────────────────────
  /**
   * Runs a declared query: `query(name, { parameter: value }, { fresh? })` → `{ columns, rows, records, truncated, at,
   * stale? }`. `records` are the rows as objects. Answers are shared for the query's `refresh` seconds; `fresh` asks for
   * a newer one. `stale`: the query fails now, and these are its last rows.
   */
  const query = guarded('query', (name, args = {}, opts = {}) =>
    call('query.run', { name: String(name), args: args ?? {}, ...(opts.fresh ? { fresh: true } : {}) }, QUERY_TIMEOUT_MS).then(
      (r) => ({
        ...r,
        records: r.rows.map((row) => Object.fromEntries(r.columns.map((c, i) => [c, row[i]]))),
      }),
    ),
  )

  // ── hot updates ────────────────────────────────────────────────────────
  const hot = {
    /** The state handed over after a republish (what `snapshot` returned), else undefined. */
    data: undefined,
    /** Calls `fn(data)` once the handshake settled (with the handed-over state, if any). */
    ready: (fn) => {
      let done = false
      const once = (d) => {
        if (done) return
        done = true
        fn(d)
      }
      ready.then(
        () => {
          if (hot.data !== undefined || !framed || transport !== 'bridge') return once(hot.data)
          hotListeners.push(once)
          root.setTimeout(() => once(hot.data), 300)
        },
        () => once(undefined),
      )
    },
    /** Registers what to keep when the page is reloaded with a new version: `fn()` returns JSON. */
    snapshot: (fn) => {
      snapshotFn = typeof fn === 'function' ? fn : null
    },
  }

  // ── board (whiteboards) ──────────────────────────────────────────────────
  const board = {
    /** A board call: `board.open`, `board.push`, `board.pull` (`wait` long-polls), `board.presence`, `board.ask`, `board.undo`. */
    call: guarded('board', (op, args) => {
      if (!BOARD_OPS.includes(op)) throw fail('validation', `not a board call: ${op}`)
      return call(op, args ?? {})
    }),
    /** Changes and cursors pushed by the harness, when the page is framed by it. Returns a function that stops it. */
    onEvent: (fn) => {
      boardListeners.add(fn)
      return () => boardListeners.delete(fn)
    },
    /** Whether the harness pushes changes (else the board long-polls). */
    get live() {
      return boardLive
    },
    onLive: (fn) => {
      liveListeners.add(fn)
    },
  }

  const caps = { db, viewer, files, ask, board, query }
  const vegan = {
    version: VERSION,
    ready,
    hot,
    /** Asks the employee (the `ask` capability); the same as `vegan.use('ask')(question)`. */
    ask,
    /** Whether the artifact declared a capability (after `ready`). */
    has: (name) => declared(name),
    /** A capability the artifact declared at publishing: `db`, `viewer`, `files`, `ask`, `query` or `board` (whiteboards). */
    use: (name) => {
      if (!CAPS.includes(name)) throw fail('validation', `no capability ${name}: one of ${CAPS.join(', ')}`)
      if (state.hello && !declared(name)) throw fail('denied', `this artifact did not declare the ${name} capability`)
      return caps[name]
    },
    get transport() {
      return transport
    },
  }
  root.vegan = vegan
})(typeof window !== 'undefined' ? window : globalThis)
