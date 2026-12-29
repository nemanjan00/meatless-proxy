/*
 * vegan artifact kit 2 (window.kit): theme, the types' pages, and adapters over the libraries they use, each loaded
 * from this directory only by the type that needs it, and each with the kit's own fallback: sheets in Univer
 * (univer.js, else the kit's grid), .xlsx with SheetJS (xlsx.js, else the kit's writer), big read-only tables in AG
 * Grid (ag-grid.js, else HTML), decks in reveal.js (reveal.js, else the kit's deck), charts in Apache ECharts
 * (echarts.js), whiteboards in tldraw (whiteboard.js). The pages the harness renders boot from their JSON (<script
 * type="application/json" id="vegan-data">); hand-written pages call kit.chart and friends. Runs as an opaque origin:
 * no cookies, no localStorage; the runtime is window.vegan (sdk.js).
 */
;((root) => {
  const VERSION = '2'
  const doc = root.document
  const script = doc?.currentScript
  const KIT_BASE = script?.src ? new URL('.', script.src).href : ''

  // ── Small helpers ──────────────────────────────────────────────────────
  const isNum = (v) => typeof v === 'number' && Number.isFinite(v)
  const blank = (v) => v === undefined || v === null || v === ''

  /** A number from what a person typed: `1,234.5`, `$1,200`, `€ 9`, `12%` (0.12), `(40)` (-40). NaN otherwise. */
  const parseNumber = (v) => {
    if (isNum(v)) return v
    if (typeof v === 'boolean') return Number.NaN
    if (typeof v !== 'string') return Number.NaN
    let s = v.trim()
    if (!s) return Number.NaN
    let neg = false
    if (/^\(.*\)$/.test(s)) {
      neg = true
      s = s.slice(1, -1)
    }
    const pct = s.endsWith('%')
    s = s
      .replace(/%$/, '')
      .replace(/^[-+]?\s*[$€£¥]\s*/, (m) => m.replace(/[$€£¥\s]/g, ''))
      .replace(/\s*(USD|EUR|GBP)$/i, '')
    if (!/^[-+]?(\d{1,3}(,\d{3})+|\d+)?(\.\d+)?(e[-+]?\d+)?$/i.test(s) || !/\d/.test(s)) return Number.NaN
    const n = Number(s.replace(/,/g, ''))
    if (!Number.isFinite(n)) return Number.NaN
    return (neg ? -n : n) / (pct ? 100 : 1)
  }

  const parseDate = (v) => {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(v.trim())) return Number.NaN
    return Date.parse(v.trim())
  }

  const parseBool = (v) => {
    if (typeof v === 'boolean') return v
    const s = String(v ?? '')
      .trim()
      .toLowerCase()
    if (['true', 'yes', 'y', '1', '✓'].includes(s)) return true
    if (['false', 'no', 'n', '0', ''].includes(s)) return false
    return null
  }

  const NUMERIC = ['number', 'currency', 'percent']

  /** A cell's value for sorting and stats, by its column type. */
  const typed = (v, type) => {
    if (NUMERIC.includes(type)) return parseNumber(v)
    if (type === 'date') return parseDate(v)
    if (type === 'boolean') {
      const b = parseBool(v)
      return b === null ? Number.NaN : b ? 1 : 0
    }
    return blank(v) ? '' : String(v)
  }

  // ── Formatting ─────────────────────────────────────────────────────────
  const nf = (o) => {
    try {
      return new Intl.NumberFormat(undefined, o)
    } catch {
      return new Intl.NumberFormat('en-US', o)
    }
  }
  /**
   * Formats a number: `number` (default), `integer`, `compact` (1.2K), `percent` (0.12 → 12%), `percent:1`,
   * `currency` / `currency:EUR`, `decimal:2`.
   */
  const formatNumber = (n, format) => {
    if (!isNum(n)) return n === null || n === undefined ? '' : String(n)
    const [kind, arg] = String(format || 'number').split(':')
    switch (kind) {
      case 'integer':
        return nf({ maximumFractionDigits: 0 }).format(n)
      case 'compact':
        return nf({ notation: 'compact', maximumFractionDigits: 1 }).format(n)
      case 'percent':
        return nf({ style: 'percent', maximumFractionDigits: arg ? Number(arg) : 1 }).format(n)
      case 'currency':
        return nf({ style: 'currency', currency: (arg || 'USD').toUpperCase(), maximumFractionDigits: 2 }).format(n)
      case 'decimal':
        return nf({ minimumFractionDigits: Number(arg || 2), maximumFractionDigits: Number(arg || 2) }).format(n)
      default:
        return nf({ maximumFractionDigits: Math.abs(n) >= 1 ? 2 : 4 }).format(n)
    }
  }

  // ── Sheet: sorting, filtering, stats, CSV ──────────────────────────────
  /** Compares two cells of a column: numbers and dates by value, text naturally; blanks always last. */
  const compare = (a, b, type) => {
    const x = typed(a, type)
    const y = typed(b, type)
    const xb = x === '' || (typeof x === 'number' && Number.isNaN(x))
    const yb = y === '' || (typeof y === 'number' && Number.isNaN(y))
    if (xb || yb) return xb === yb ? 0 : xb ? 1 : -1
    if (typeof x === 'number' && typeof y === 'number') return x - y
    return String(x).localeCompare(String(y), undefined, { numeric: true, sensitivity: 'base' })
  }

  /** The rows sorted by one column (stable). `dir` is `asc` or `desc`; blanks stay last either way. */
  const sortRows = (rows, col, dir, type, value = (r, c) => r[c]) => {
    const keyed = rows.map((r, i) => ({ r, i }))
    keyed.sort((p, q) => {
      const a = value(p.r, col)
      const b = value(q.r, col)
      const ab = blank(typed(a, type)) || Number.isNaN(typed(a, type))
      const bb = blank(typed(b, type)) || Number.isNaN(typed(b, type))
      if (ab || bb) return ab === bb ? p.i - q.i : ab ? 1 : -1
      const c = compare(a, b, type)
      return (dir === 'desc' ? -c : c) || p.i - q.i
    })
    return keyed.map((k) => k.r)
  }

  /**
   * Whether a cell passes a column filter. Text: contains (case-insensitive), `=x` exact, `!x` not containing.
   * Numbers, dates: `>10`, `>=10`, `<5`, `<=5`, `=3`, `!=3`, `10..20` (inclusive), or contains as text.
   */
  const matchFilter = (value, type, expr) => {
    const e = String(expr ?? '').trim()
    if (!e) return true
    const text = blank(value) ? '' : String(value)
    if (NUMERIC.includes(type) || type === 'date') {
      const v = typed(value, type)
      const num = (s) => (type === 'date' ? parseDate(s.trim()) : parseNumber(s.trim()))
      const range = /^(.+?)\.\.(.+)$/.exec(e)
      if (range) {
        const lo = num(range[1])
        const hi = num(range[2])
        if (!Number.isNaN(lo) && !Number.isNaN(hi)) return !Number.isNaN(v) && v >= lo && v <= hi
      }
      const op = /^(>=|<=|!=|<>|>|<|=)\s*(.+)$/.exec(e)
      if (op) {
        const n = num(op[2])
        if (!Number.isNaN(n)) {
          if (Number.isNaN(v)) return false
          switch (op[1]) {
            case '>':
              return v > n
            case '>=':
              return v >= n
            case '<':
              return v < n
            case '<=':
              return v <= n
            case '=':
              return v === n
            default:
              return v !== n
          }
        }
      }
    }
    if (e.startsWith('=')) return text.toLowerCase() === e.slice(1).trim().toLowerCase()
    if (e.startsWith('!')) return !text.toLowerCase().includes(e.slice(1).trim().toLowerCase())
    return text.toLowerCase().includes(e.toLowerCase())
  }

  /** The rows passing every column filter (`{ [col]: expr }`) and the search (any cell contains it). */
  const filterRows = (rows, columns, filters, search, value = (r, c) => r[c]) => {
    const q = String(search ?? '')
      .trim()
      .toLowerCase()
    const active = Object.entries(filters || {}).filter(([, e]) => String(e ?? '').trim())
    return rows.filter(
      (r) =>
        active.every(([c, e]) => matchFilter(value(r, Number(c)), columns[Number(c)]?.type ?? 'text', e)) &&
        (!q ||
          columns.some((_, c) =>
            String(value(r, c) ?? '')
              .toLowerCase()
              .includes(q),
          )),
    )
  }

  /** A column's footer: numbers → count, sum, avg, min, max; others → count (filled) and distinct. */
  const columnStats = (values, type) => {
    if (NUMERIC.includes(type)) {
      const ns = values.map((v) => parseNumber(v)).filter((n) => !Number.isNaN(n))
      if (!ns.length) return { count: 0 }
      const sum = ns.reduce((s, n) => s + n, 0)
      return {
        count: ns.length,
        sum,
        avg: sum / ns.length,
        min: ns.reduce((m, n) => Math.min(m, n), Number.POSITIVE_INFINITY),
        max: ns.reduce((m, n) => Math.max(m, n), Number.NEGATIVE_INFINITY),
      }
    }
    const filled = values.filter((v) => !blank(v))
    return { count: filled.length, distinct: new Set(filled.map((v) => String(v))).size }
  }

  const csvCell = (v) => {
    const s = blank(v) ? '' : String(v)
    return /[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  /** RFC 4180 CSV of a header and rows (CRLF line ends). */
  const toCsv = (header, rows) => [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n')

  // ── Formulas ───────────────────────────────────────────────────────────
  const ERR = (code) => ({ error: code })
  const isErr = (v) => !!v && typeof v === 'object' && 'error' in v

  const colIndex = (letters) => letters.split('').reduce((n, ch) => n * 26 + (ch.charCodeAt(0) - 64), 0) - 1
  const colLetters = (i) => {
    let n = i + 1
    let s = ''
    while (n > 0) {
      const m = (n - 1) % 26
      s = String.fromCharCode(65 + m) + s
      n = Math.floor((n - 1) / 26)
    }
    return s
  }

  const tokenize = (src) => {
    const out = []
    let i = 0
    while (i < src.length) {
      const ch = src[i]
      if (/\s/.test(ch)) {
        i++
        continue
      }
      if (ch === '"') {
        let j = i + 1
        let s = ''
        while (j < src.length) {
          if (src[j] === '"') {
            if (src[j + 1] === '"') {
              s += '"'
              j += 2
              continue
            }
            break
          }
          s += src[j++]
        }
        if (j >= src.length) throw ERR('#ERROR!')
        out.push({ t: 'str', v: s })
        i = j + 1
        continue
      }
      const num = /^(\d+(\.\d*)?|\.\d+)(e[-+]?\d+)?/i.exec(src.slice(i))
      if (num) {
        out.push({ t: 'num', v: Number(num[0]) })
        i += num[0].length
        continue
      }
      const ref = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})(?![\w(])/.exec(src.slice(i))
      if (ref) {
        out.push({ t: 'ref', c: colIndex(ref[1].toUpperCase()), r: Number(ref[2]) - 1, s: ref[0] })
        i += ref[0].length
        continue
      }
      const id = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(src.slice(i))
      if (id) {
        out.push({ t: 'id', v: id[0].toUpperCase() })
        i += id[0].length
        continue
      }
      const op = /^(<=|>=|<>|[-+*/^&=<>(),:;%])/.exec(src.slice(i))
      if (!op) throw ERR('#ERROR!')
      out.push({ t: 'op', v: op[0] === ';' ? ',' : op[0] })
      i += op[0].length
    }
    return out
  }

  const parseFormula = (src) => {
    const toks = tokenize(src)
    let p = 0
    const peek = () => toks[p]
    const isOp = (v) => peek()?.t === 'op' && peek().v === v
    const take = (v) => {
      if (!isOp(v)) throw ERR('#ERROR!')
      p++
    }
    const binary = (next, ops) => () => {
      let left = next()
      while (peek()?.t === 'op' && ops.includes(peek().v)) {
        const op = toks[p++].v
        left = { k: 'bin', op, a: left, b: next() }
      }
      return left
    }
    const primary = () => {
      const t = toks[p++]
      if (!t) throw ERR('#ERROR!')
      if (t.t === 'num') return { k: 'lit', v: t.v }
      if (t.t === 'str') return { k: 'lit', v: t.v }
      if (t.t === 'ref') {
        if (isOp(':')) {
          p++
          const e = toks[p++]
          if (e?.t !== 'ref') throw ERR('#REF!')
          return { k: 'range', a: t, b: e }
        }
        return { k: 'ref', c: t.c, r: t.r }
      }
      if (t.t === 'id') {
        if (isOp('(')) {
          p++
          const args = []
          if (!isOp(')')) {
            args.push(expr())
            while (isOp(',')) {
              p++
              args.push(expr())
            }
          }
          take(')')
          return { k: 'call', f: t.v, args }
        }
        if (t.v === 'TRUE' || t.v === 'FALSE') return { k: 'lit', v: t.v === 'TRUE' }
        throw ERR('#NAME?')
      }
      if (t.t === 'op' && t.v === '(') {
        const e = expr()
        take(')')
        return e
      }
      if (t.t === 'op' && (t.v === '-' || t.v === '+')) {
        const e = unary()
        return t.v === '-' ? { k: 'neg', e } : e
      }
      throw ERR('#ERROR!')
    }
    const unary = () => {
      if (isOp('-') || isOp('+')) {
        const neg = toks[p++].v === '-'
        const e = unary()
        return neg ? { k: 'neg', e } : e
      }
      let e = primary()
      while (isOp('%')) {
        p++
        e = { k: 'pct', e }
      }
      return e
    }
    const power = binary(unary, ['^'])
    const mult = binary(power, ['*', '/'])
    const add = binary(mult, ['+', '-'])
    const concat = binary(add, ['&'])
    const expr = binary(concat, ['=', '<>', '<', '>', '<=', '>='])
    const ast = expr()
    if (p !== toks.length) throw ERR('#ERROR!')
    return ast
  }

  const num = (v) => {
    if (isErr(v)) return v
    if (isNum(v)) return v
    if (typeof v === 'boolean') return v ? 1 : 0
    if (blank(v)) return 0
    const n = parseNumber(v)
    return Number.isNaN(n) ? ERR('#VALUE!') : n
  }
  const str = (v) => (isErr(v) ? v : blank(v) ? '' : typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : String(v))
  const truthy = (v) => (isErr(v) ? v : typeof v === 'boolean' ? v : isNum(v) ? v !== 0 : parseBool(v) === true)
  const flat = (args) => args.flatMap((a) => (Array.isArray(a) ? a : [a]))
  const firstErr = (xs) => xs.find(isErr)

  const FUNCS = {
    SUM: (a) => {
      const xs = flat(a)
      const e = firstErr(xs)
      if (e) return e
      return xs.map((v) => (isNum(v) ? v : parseNumber(v))).reduce((s, n) => s + (Number.isNaN(n) ? 0 : n), 0)
    },
    AVERAGE: (a) => {
      const xs = flat(a)
      const e = firstErr(xs)
      if (e) return e
      const ns = xs.map((v) => (isNum(v) ? v : parseNumber(v))).filter((n) => !Number.isNaN(n))
      return ns.length ? ns.reduce((s, n) => s + n, 0) / ns.length : ERR('#DIV/0!')
    },
    COUNT: (a) => flat(a).filter((v) => isNum(v) || !Number.isNaN(parseNumber(v))).length,
    COUNTA: (a) => flat(a).filter((v) => !blank(v)).length,
    MIN: (a) => {
      const ns = flat(a)
        .map((v) => (isNum(v) ? v : parseNumber(v)))
        .filter((n) => !Number.isNaN(n))
      return ns.length ? Math.min(...ns) : 0
    },
    MAX: (a) => {
      const ns = flat(a)
        .map((v) => (isNum(v) ? v : parseNumber(v)))
        .filter((n) => !Number.isNaN(n))
      return ns.length ? Math.max(...ns) : 0
    },
    ROUND: (a) => {
      const x = num(a[0])
      const d = a.length > 1 ? num(a[1]) : 0
      if (isErr(x)) return x
      if (isErr(d)) return d
      const f = 10 ** d
      return Math.round(x * f) / f
    },
    ABS: (a) => {
      const x = num(a[0])
      return isErr(x) ? x : Math.abs(x)
    },
    AND: (a) => {
      const xs = flat(a).map(truthy)
      return firstErr(xs) ?? xs.every(Boolean)
    },
    OR: (a) => {
      const xs = flat(a).map(truthy)
      return firstErr(xs) ?? xs.some(Boolean)
    },
    NOT: (a) => {
      const x = truthy(a[0])
      return isErr(x) ? x : !x
    },
    CONCAT: (a) => {
      const xs = flat(a).map(str)
      return firstErr(xs) ?? xs.join('')
    },
    LEN: (a) => {
      const s = str(a[0])
      return isErr(s) ? s : s.length
    },
    UPPER: (a) => {
      const s = str(a[0])
      return isErr(s) ? s : s.toUpperCase()
    },
    LOWER: (a) => {
      const s = str(a[0])
      return isErr(s) ? s : s.toLowerCase()
    },
  }
  FUNCS.AVG = FUNCS.AVERAGE
  FUNCS.CONCATENATE = FUNCS.CONCAT

  /**
   * A formula evaluator over a grid of raw cells (`grid[row][col]`, row 0 is the first data row = `A1`). Cells starting
   * with `=` are formulas. Returns `value(row, col)`: a number, text, boolean, or `{ error: '#REF!' | '#CYCLE!' |
   * '#DIV/0!' | '#NAME?' | '#VALUE!' | '#ERROR!' }`.
   */
  const createEvaluator = (grid, raw = (r, c) => grid[r]?.[c]) => {
    const cache = new Map()
    const busy = new Set()
    const rows = () => grid.length
    const value = (r, c) => {
      const key = `${r}:${c}`
      if (cache.has(key)) return cache.get(key)
      if (r < 0 || c < 0 || r >= rows()) return ERR('#REF!')
      const v = raw(r, c)
      if (typeof v !== 'string' || !v.startsWith('=')) {
        const n = typeof v === 'string' ? parseNumber(v) : Number.NaN
        return blank(v) ? '' : isNum(v) || typeof v === 'boolean' ? v : Number.isNaN(n) ? v : n
      }
      if (busy.has(key)) return ERR('#CYCLE!')
      busy.add(key)
      let out
      try {
        out = run(parseFormula(v.slice(1)))
      } catch (e) {
        out = isErr(e) ? e : ERR('#ERROR!')
      }
      busy.delete(key)
      if (isErr(out) && out.error === '#CYCLE!' && busy.size) {
        // A cycle poisons every cell on it; cells outside it see the error too.
      }
      cache.set(key, out)
      return out
    }
    const run = (n) => {
      switch (n.k) {
        case 'lit':
          return n.v
        case 'ref':
          return value(n.r, n.c)
        case 'range': {
          const r0 = Math.min(n.a.r, n.b.r)
          const r1 = Math.max(n.a.r, n.b.r)
          const c0 = Math.min(n.a.c, n.b.c)
          const c1 = Math.max(n.a.c, n.b.c)
          if (r1 - r0 > 100000 || c1 - c0 > 1000) return ERR('#REF!')
          const out = []
          for (let r = r0; r <= Math.min(r1, rows() - 1); r++) for (let c = c0; c <= c1; c++) out.push(value(r, c))
          return out
        }
        case 'neg': {
          const x = num(run(n.e))
          return isErr(x) ? x : -x
        }
        case 'pct': {
          const x = num(run(n.e))
          return isErr(x) ? x : x / 100
        }
        case 'call': {
          if (n.f === 'IF') {
            const c = truthy(run(n.args[0] ?? { k: 'lit', v: false }))
            if (isErr(c)) return c
            const pick = c ? n.args[1] : n.args[2]
            return pick ? run(pick) : !!c
          }
          const f = FUNCS[n.f]
          if (!f) return ERR('#NAME?')
          return f(n.args.map(run))
        }
        case 'bin': {
          const a = run(n.a)
          const b = run(n.b)
          if (Array.isArray(a) || Array.isArray(b)) return ERR('#VALUE!')
          if (isErr(a)) return a
          if (isErr(b)) return b
          if (n.op === '&') return str(a) + str(b)
          if (['=', '<>', '<', '>', '<=', '>='].includes(n.op)) {
            const an = isNum(a) ? a : parseNumber(a)
            const bn = isNum(b) ? b : parseNumber(b)
            const both = !Number.isNaN(an) && !Number.isNaN(bn) && !blank(a) && !blank(b)
            const c = both ? an - bn : str(a).toLowerCase().localeCompare(str(b).toLowerCase())
            return n.op === '='
              ? c === 0
              : n.op === '<>'
                ? c !== 0
                : n.op === '<'
                  ? c < 0
                  : n.op === '>'
                    ? c > 0
                    : n.op === '<='
                      ? c <= 0
                      : c >= 0
          }
          const x = num(a)
          const y = num(b)
          if (isErr(x)) return x
          if (isErr(y)) return y
          switch (n.op) {
            case '+':
              return x + y
            case '-':
              return x - y
            case '*':
              return x * y
            case '/':
              return y === 0 ? ERR('#DIV/0!') : x / y
            default:
              return x ** y
          }
        }
        default:
          return ERR('#ERROR!')
      }
    }
    return { value, reset: () => cache.clear() }
  }

  /** One formula evaluated over a grid (convenience for tests and pages). */
  const evaluate = (formula, grid = []) => {
    const g = [...grid, [formula]]
    return createEvaluator(g, (r, c) => (r === g.length - 1 ? (c === 0 ? formula : '') : g[r]?.[c])).value(g.length - 1, 0)
  }

  /** A formula with its row references moved by `dr` (the header row in .xlsx comes first). Strings are left alone. */
  const shiftRefs = (formula, dr) =>
    formula.replace(/"(?:[^"]|"")*"|(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})(?![\w(])/g, (m, d1, col, d2, row) =>
      m.startsWith('"') ? m : `${d1}${col}${d2}${Number(row) + dr}`,
    )

  // ── .xlsx (a minimal workbook: one sheet, inline strings, store-only zip) ──
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      t[n] = c >>> 0
    }
    return t
  })()
  const crc32 = (bytes) => {
    let c = 0xffffffff
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  /** A zip of `[{ name, data: Uint8Array | string }]`, stored (no compression). */
  const zip = (files) => {
    const enc = new TextEncoder()
    const parts = []
    const central = []
    let offset = 0
    files.forEach((f) => {
      const name = enc.encode(f.name)
      const data = typeof f.data === 'string' ? enc.encode(f.data) : f.data
      const crc = crc32(data)
      const head = new DataView(new ArrayBuffer(30))
      head.setUint32(0, 0x04034b50, true)
      head.setUint16(4, 20, true)
      head.setUint16(6, 0x0800, true)
      head.setUint16(8, 0, true)
      head.setUint32(14, crc, true)
      head.setUint32(18, data.length, true)
      head.setUint32(22, data.length, true)
      head.setUint16(26, name.length, true)
      parts.push(new Uint8Array(head.buffer), name, data)
      const cd = new DataView(new ArrayBuffer(46))
      cd.setUint32(0, 0x02014b50, true)
      cd.setUint16(4, 20, true)
      cd.setUint16(6, 20, true)
      cd.setUint16(8, 0x0800, true)
      cd.setUint32(16, crc, true)
      cd.setUint32(20, data.length, true)
      cd.setUint32(24, data.length, true)
      cd.setUint16(28, name.length, true)
      cd.setUint32(42, offset, true)
      central.push(new Uint8Array(cd.buffer), name)
      offset += 30 + name.length + data.length
    })
    const cdSize = central.reduce((n, p) => n + p.length, 0)
    const end = new DataView(new ArrayBuffer(22))
    end.setUint32(0, 0x06054b50, true)
    end.setUint16(8, files.length, true)
    end.setUint16(10, files.length, true)
    end.setUint32(12, cdSize, true)
    end.setUint32(16, offset, true)
    const all = [...parts, ...central, new Uint8Array(end.buffer)]
    const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0))
    all.reduce((o, p) => {
      out.set(p, o)
      return o + p.length
    }, 0)
    return out
  }
  const xml = (s) =>
    String(s)
      // biome-ignore lint/suspicious/noControlCharactersInRegex: XML 1.0 can't hold them
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')

  /**
   * An .xlsx workbook of a header and rows: numbers as numbers, formulas (`=…`, refs moved below the header) with
   * their computed value cached, everything else as text. `values(r, c)` gives a formula's value.
   */
  const toXlsx = (header, rows, opts = {}) => {
    const values = opts.values ?? (() => '')
    const cell = (v, r, c) => {
      const ref = `${colLetters(c)}${r + 1}`
      if (blank(v)) return ''
      if (typeof v === 'string' && v.startsWith('=') && r > 0) {
        const got = values(r - 1, c)
        const cached = isErr(got)
          ? `<v>${xml(got.error)}</v>`
          : isNum(got)
            ? `<v>${got}</v>`
            : typeof got === 'boolean'
              ? `<v>${got ? 1 : 0}</v>`
              : `<v>${xml(got)}</v>`
        const t = isErr(got) ? ' t="e"' : isNum(got) ? '' : typeof got === 'boolean' ? ' t="b"' : ' t="str"'
        return `<c r="${ref}"${t}><f>${xml(shiftRefs(v.slice(1), 1))}</f>${cached}</c>`
      }
      if (isNum(v)) return `<c r="${ref}"><v>${v}</v></c>`
      if (typeof v === 'boolean') return `<c r="${ref}" t="b"><v>${v ? 1 : 0}</v></c>`
      const n = r > 0 && typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : Number.NaN
      if (!Number.isNaN(n)) return `<c r="${ref}"><v>${n}</v></c>`
      return `<c r="${ref}" t="inlineStr"${r === 0 ? ' s="1"' : ''}><is><t xml:space="preserve">${xml(v)}</t></is></c>`
    }
    const data = [header, ...rows]
      .map((row, r) => `<row r="${r + 1}">${row.map((v, c) => cell(v, r, c)).join('')}</row>`)
      .join('')
    const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetData>${data}</sheetData></worksheet>`
    const name =
      xml(
        String(opts.name || 'Sheet1')
          .slice(0, 31)
          .replace(/[\\/?*[\]:]/g, ' '),
      ) || 'Sheet1'
    return zip([
      {
        name: '[Content_Types].xml',
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
      },
      {
        name: '_rels/.rels',
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
      },
      {
        name: 'xl/workbook.xml',
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${name}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
      },
      {
        name: 'xl/styles.xml',
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf/><xf fontId="1" applyFont="1"/></cellXfs></styleSheet>`,
      },
      { name: 'xl/worksheets/sheet1.xml', data: sheet },
    ])
  }

  /**
   * An .xlsx workbook made with SheetJS (`X`, xlsx.js): numbers as numbers, formulas (refs moved below the header)
   * with their computed values, the header row frozen. `values(r, c)` gives a formula's value.
   */
  const toXlsxWith = (X, header, rows, opts = {}) => {
    const values = opts.values ?? (() => '')
    const ws = X.utils.aoa_to_sheet([header.map((v) => (blank(v) ? '' : String(v)))])
    rows.forEach((row, r) => {
      row.forEach((v, c) => {
        if (blank(v)) return
        const ref = X.utils.encode_cell({ r: r + 1, c })
        if (typeof v === 'string' && v.startsWith('=')) {
          const got = values(r, c)
          const f = shiftRefs(v.slice(1), 1)
          if (isErr(got)) ws[ref] = { t: 's', v: got.error, f }
          else if (isNum(got)) ws[ref] = { t: 'n', v: got, f }
          else if (typeof got === 'boolean') ws[ref] = { t: 'b', v: got, f }
          else ws[ref] = { t: 's', v: blank(got) ? '' : String(got), f }
        } else if (isNum(v)) ws[ref] = { t: 'n', v }
        else if (typeof v === 'boolean') ws[ref] = { t: 'b', v }
        else {
          const n = typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : Number.NaN
          ws[ref] = Number.isNaN(n) ? { t: 's', v: String(v) } : { t: 'n', v: n }
        }
      })
    })
    ws['!ref'] = X.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: rows.length, c: Math.max(0, header.length - 1) } })
    ws['!cols'] = header.map((h) => ({ wch: Math.min(40, Math.max(8, String(h ?? '').length + 2)) }))
    const wb = X.utils.book_new()
    const name =
      String(opts.name || 'Sheet1')
        .replace(/[\\/?*[\]:]/g, ' ')
        .slice(0, 31) || 'Sheet1'
    X.utils.book_append_sheet(wb, ws, name)
    return new Uint8Array(X.write(wb, { type: 'array', bookType: 'xlsx' }))
  }

  // ── Live panels: a query's rows as what a panel draws ──────────────────
  /** A database's number: a number, or its digits as text when a number can't hold them exactly. */
  const asNumber = (v) =>
    isNum(v) ? v : typeof v === 'string' && /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(v.trim()) ? Number(v) : null
  const ISO_RE = /^\d{4}-\d\d-\d\d(T\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)?)?$/
  const isTime = (v) => typeof v === 'string' && ISO_RE.test(v)
  /** Labels of an axis: times shortened to what tells them apart, everything else as its text. */
  const axisLabels = (values) => {
    const times = values.filter((v) => !blank(v))
    if (!times.length || !times.every(isTime)) return values.map((v) => (blank(v) ? '(none)' : String(v)))
    // Midnights (in UTC: how a database cuts days) are days.
    const days = times.every((v) => v.length === 10 || /T00:00(:00(\.0+)?)?(Z|[+-]00:?00)?$/.test(v))
    const years = new Set(times.map((v) => v.slice(0, 4))).size > 1
    const f = new Intl.DateTimeFormat(undefined, {
      day: 'numeric',
      month: 'short',
      ...(years ? { year: 'numeric' } : {}),
      ...(days ? { timeZone: 'UTC' } : { hour: '2-digit', minute: '2-digit' }),
    })
    return values.map((v) => (blank(v) ? '(none)' : f.format(new Date(v))))
  }
  const MAX_SERIES = 20
  const panelColumn = (result, name) => result.columns.indexOf(name)
  /** Columns holding numbers (and nothing else but blanks), in order. */
  const numberColumns = (result) =>
    result.columns.filter((_, i) => {
      const vs = result.rows.map((r) => r[i]).filter((v) => !blank(v))
      return vs.length > 0 && vs.every((v) => asNumber(v) !== null)
    })
  /** A chart panel's `kit.chart` spec from its query's rows. */
  const panelChart = (panel, result) => {
    const x = panel.x ?? result.columns.find((c) => c !== panel.series && !(panel.y ?? []).includes(c)) ?? result.columns[0]
    const xi = panelColumn(result, x)
    const numbers = numberColumns(result).filter((c) => c !== x && c !== panel.series)
    const ys = panel.y ?? (numbers.length ? numbers : result.columns.filter((c) => c !== x && c !== panel.series).slice(0, 1))
    const base = {
      title: panel.title,
      type: panel.type,
      ...(panel.format ? { format: panel.format } : {}),
      ...(panel.stacked ? { stacked: true } : {}),
      ...(panel.height ? { height: panel.height } : {}),
    }
    if (panel.type === 'scatter')
      return {
        ...base,
        labels: [],
        series: ys.slice(0, MAX_SERIES).map((y) => ({
          name: y,
          values: result.rows
            .map((r) => ({ x: asNumber(r[xi]), y: asNumber(r[panelColumn(result, y)]) }))
            .filter((p) => p.x !== null && p.y !== null),
        })),
      }
    if (panel.series) {
      // Long rows (day, app, count) as one series per app.
      const si = panelColumn(result, panel.series)
      const yi = panelColumn(result, ys[0])
      const xs = [...new Set(result.rows.map((r) => r[xi]))]
      const at = new Map(xs.map((v, i) => [v, i]))
      const bySeries = new Map()
      result.rows.forEach((r) => {
        const name = blank(r[si]) ? '(none)' : String(r[si])
        if (!bySeries.has(name))
          bySeries.set(
            name,
            xs.map(() => null),
          )
        bySeries.get(name)[at.get(r[xi])] = asNumber(r[yi])
      })
      return {
        ...base,
        labels: axisLabels(xs),
        series: [...bySeries].slice(0, MAX_SERIES).map(([name, values]) => ({ name, values })),
      }
    }
    const round = panel.type === 'pie' || panel.type === 'doughnut'
    return {
      ...base,
      labels: axisLabels(result.rows.map((r) => r[xi])),
      series: ys
        .slice(0, round ? 1 : MAX_SERIES)
        .map((y) => ({ name: y, values: result.rows.map((r) => asNumber(r[panelColumn(result, y)])) })),
    }
  }
  /** The one value of a stat or gauge: from the first row. */
  const panelValue = (panel, result, name = panel.value ?? numberColumns(result)[0] ?? result.columns[0]) => {
    const v = result.rows[0]?.[panelColumn(result, name)]
    return blank(v) ? null : (asNumber(v) ?? v)
  }
  /** The tone of the highest threshold a value reached. */
  const toneOf = (thresholds, v) => (isNum(v) ? (thresholds ?? []).filter((t) => v >= t.value).at(-1)?.tone : undefined)
  /** A table panel's columns: the ones it names, else all; numbers found by their values. */
  const panelTable = (panel, result) => {
    const numbers = numberColumns(result)
    const columns = (panel.columns ?? result.columns.map((key) => ({ key }))).map((c) => ({
      key: c.key,
      label: c.label ?? c.key,
      type: c.type ?? (numbers.includes(c.key) && !/(^|_)id$/i.test(c.key) ? 'number' : 'text'),
      ...(c.format ? { format: c.format } : {}),
    }))
    const at = columns.map((c) => panelColumn(result, c.key))
    const two = (n) => String(n).padStart(2, '0')
    // Times in the viewer's own zone, written so that they still sort; days as they are.
    const time = (v) => {
      const d = new Date(v)
      return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`
    }
    const show = (v) =>
      v !== null && typeof v === 'object' ? JSON.stringify(v) : isTime(v) && /T.*(Z|[+-]\d\d:?\d\d)$/.test(v) ? time(v) : v
    return { columns, rows: result.rows.map((r) => at.map((i) => show(r[i]))) }
  }

  // ── Adapters: a library first, the kit's own when it doesn't load ───────
  /** Who draws each kind of page, in order of preference: the last is always the kit's own. */
  const ADAPTERS = {
    sheet: ['univer', 'kit'],
    table: ['ag-grid', 'kit'],
    slides: ['reveal', 'kit'],
    xlsx: ['sheetjs', 'kit'],
    whiteboard: ['tldraw'],
  }
  /**
   * Adapters a touch-first screen skips. Univer draws the sheet on a canvas that takes every touch: on a phone neither
   * the sheet nor the page around it scrolled. The kit's grid is HTML and scrolls like the rest of the page.
   */
  const TOUCH_SKIPS = { sheet: ['univer'] }
  const touchFirst = () => !!root.matchMedia?.('(pointer: coarse)')?.matches && !root.matchMedia?.('(any-pointer: fine)')?.matches
  /** The adapters this screen skips for a kind of page (`touch` defaults to whether it is touch-first). */
  const skippedHere = (kind, touch = touchFirst()) => (touch ? TOUCH_SKIPS[kind] || [] : [])
  /** The adapter to use for a kind of page: the first not known to have failed (`failed`), or null when none is left. */
  const pickAdapter = (kind, failed = []) => (ADAPTERS[kind] || ['kit']).find((a) => !failed.includes(a)) ?? null
  /**
   * Boots a page with its adapters (`impls[name]()` returns a promise): the first that works wins; one that throws or
   * rejects is noted and the next is tried. Resolves to `{ adapter, result, failed }`.
   */
  const runAdapters = (kind, impls, failed = []) => {
    const name = pickAdapter(kind, failed)
    if (!name) return Promise.reject(new Error(`nothing could draw this ${kind}`))
    const impl = impls[name]
    if (!impl) return runAdapters(kind, impls, [...failed, name])
    let p
    try {
      p = Promise.resolve(impl())
    } catch (e) {
      p = Promise.reject(e)
    }
    return p.then(
      (result) => ({ adapter: name, result, failed }),
      (e) => {
        root.console?.warn?.(`kit: ${kind} with ${name} failed, falling back:`, e?.message || e)
        return runAdapters(kind, impls, [...failed, name])
      },
    )
  }

  const sheetApi = {
    toXlsxWith,
    parseNumber,
    typed,
    compare,
    sortRows,
    matchFilter,
    filterRows,
    columnStats,
    toCsv,
    evaluate,
    createEvaluator,
    parseFormula,
    shiftRefs,
    colLetters,
    toXlsx,
    crc32,
    zip,
  }

  const kit = {
    version: VERSION,
    base: KIT_BASE,
    format: { number: formatNumber },
    _sheet: sheetApi,
    _adapters: { ADAPTERS, pick: pickAdapter, run: runAdapters, skipped: skippedHere },
    _panels: { chart: panelChart, value: panelValue, table: panelTable, tone: toneOf, labels: axisLabels },
  }
  root.kit = kit
  if (!doc) return

  // ── Ready: when the page is drawn (docs/spec.md "Page thumbnails") ─────
  // The harness's thumbnail capture waits for `data-mp-ready` on <html> (and the `mp:ready` event) on the pages it
  // renders (`<body data-kit>`), and on any page that says it will signal (`<html data-mp-wait>`); an employee's own
  // page calls `kit.ready()` once it has drawn. Work the boot starts is tracked; ready is when all of it settled and
  // the fonts and two frames are in. Under `prefers-reduced-motion: reduce` (the capture emulates it) nothing animates.
  const reducedMotion = () => !!root.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
  const pending = new Set()
  /** Tracks work the page's first drawing waits for (its failure counts as done: the page shows its fallback). */
  const track = (p) => {
    const q = Promise.resolve(p).then(
      () => undefined,
      () => undefined,
    )
    pending.add(q)
    q.then(() => pending.delete(q))
    return p
  }
  const frames = (ms = 0) =>
    new Promise((resolve) => {
      const raf = root.requestAnimationFrame?.bind(root) ?? ((f) => root.setTimeout(f, 16))
      raf(() => raf(() => root.setTimeout(resolve, ms)))
    })
  let readyDone = false
  kit.ready = () => {
    if (readyDone) return
    readyDone = true
    doc.documentElement.setAttribute('data-mp-ready', '')
    root.dispatchEvent?.(new root.Event('mp:ready'))
  }
  /** Signals ready once everything tracked settled (more may be tracked meanwhile), the fonts loaded and it painted. */
  const readyWhenSettled = async () => {
    while (pending.size) await Promise.all([...pending])
    await Promise.resolve(doc.fonts?.ready).catch(() => undefined)
    await frames()
    kit.ready()
  }

  // ── DOM helpers ────────────────────────────────────────────────────────
  /** An element: `h('div', { class: 'x', onclick }, child, 'text')`. Text is always text. */
  const h = (tag, attrs, ...children) => {
    const el = doc.createElement(tag)
    Object.entries(attrs || {}).forEach(([k, v]) => {
      if (v === undefined || v === null || v === false) return
      if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v)
      else if (k === 'class') el.className = v
      else if (k === 'text') el.textContent = v
      else if (k === 'style') el.style.cssText = String(v)
      else el.setAttribute(k, v === true ? '' : String(v))
    })
    children.flat().forEach((c) => {
      if (c === undefined || c === null || c === false) return
      el.append(c instanceof root.Node ? c : doc.createTextNode(String(c)))
    })
    return el
  }
  const svgIcon = (paths) => {
    const ns = 'http://www.w3.org/2000/svg'
    const svg = doc.createElementNS(ns, 'svg')
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('fill', 'none')
    svg.setAttribute('stroke', 'currentColor')
    svg.setAttribute('stroke-width', '1.75')
    svg.setAttribute('stroke-linecap', 'round')
    svg.setAttribute('stroke-linejoin', 'round')
    svg.setAttribute('aria-hidden', 'true')
    paths.forEach((d) => {
      const p = doc.createElementNS(ns, 'path')
      p.setAttribute('d', d)
      svg.append(p)
    })
    return svg
  }
  const ICONS = {
    sun: ['M12 3v2', 'M12 19v2', 'M5 5l1.4 1.4', 'M17.6 17.6 19 19', 'M3 12h2', 'M19 12h2', 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z'],
    moon: ['M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z'],
    download: ['M12 4v11', 'M7 10l5 5 5-5', 'M5 20h14'],
    check: ['M5 12.5l4.5 4.5L19 7'],
    grid: ['M4 4h7v7H4z', 'M13 4h7v7h-7z', 'M4 13h7v7H4z', 'M13 13h7v7h-7z'],
    left: ['M15 6l-6 6 6 6'],
    right: ['M9 6l6 6-6 6'],
    notes: ['M5 4h14v16H5z', 'M8 9h8', 'M8 13h8', 'M8 17h5'],
    print: ['M7 9V4h10v5', 'M7 17H5a1 1 0 0 1-1-1v-5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v5a1 1 0 0 1-1 1h-2', 'M7 14h10v6H7z'],
    expand: ['M4 9V4h5', 'M20 9V4h-5', 'M4 15v5h5', 'M20 15v5h-5'],
    filter: ['M4 5h16l-6 7v6l-4 2v-8z'],
  }
  kit.h = h
  kit.icon = (name) => svgIcon(ICONS[name] || [])

  const readData = () => {
    const el = doc.getElementById('vegan-data')
    if (!el) return null
    try {
      return JSON.parse(el.textContent || 'null')
    } catch {
      return null
    }
  }

  const download = (name, data, type) => {
    const blob = data instanceof root.Blob ? data : new root.Blob([data], { type })
    const url = root.URL.createObjectURL(blob)
    const a = h('a', { href: url, download: name })
    doc.body.append(a)
    a.click()
    a.remove()
    root.setTimeout(() => root.URL.revokeObjectURL(url), 4000)
  }
  kit.download = download

  // ── Theme ──────────────────────────────────────────────────────────────
  const media = root.matchMedia ? root.matchMedia('(prefers-color-scheme: dark)') : null
  const themeListeners = new Set()
  const theme = {
    /** `light` or `dark`: what the page shows now. */
    get: () => {
      const t = doc.documentElement.dataset.theme
      if (t === 'light' || t === 'dark') return t
      return media?.matches ? 'dark' : 'light'
    },
    /** `light`, `dark`, or `auto` (the system's). In memory only. */
    set: (t) => {
      if (t === 'light' || t === 'dark') doc.documentElement.dataset.theme = t
      else delete doc.documentElement.dataset.theme
    },
    toggle: () => theme.set(theme.get() === 'dark' ? 'light' : 'dark'),
    onChange: (fn) => {
      themeListeners.add(fn)
      return () => themeListeners.delete(fn)
    },
  }
  kit.theme = theme
  let lastTheme = theme.get()
  const themeChanged = () => {
    const now = theme.get()
    if (now === lastTheme) return
    lastTheme = now
    paintToggles()
    themeListeners.forEach((fn) => {
      fn(now)
    })
  }
  media?.addEventListener?.('change', themeChanged)
  if (root.MutationObserver)
    new root.MutationObserver(themeChanged).observe(doc.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  root.addEventListener('vegan:theme', (e) => e.detail?.theme && theme.set(e.detail.theme))
  const paintToggles = () =>
    doc.querySelectorAll('[data-kit-theme-toggle]').forEach((b) => {
      b.replaceChildren(svgIcon(theme.get() === 'dark' ? ICONS.sun : ICONS.moon))
      b.setAttribute('aria-label', theme.get() === 'dark' ? 'Light theme' : 'Dark theme')
      b.setAttribute('title', theme.get() === 'dark' ? 'Light theme' : 'Dark theme')
    })
  const wireToggles = () => {
    doc.querySelectorAll('[data-kit-theme-toggle]').forEach((b) => {
      if (b.dataset.kitWired) return
      b.dataset.kitWired = '1'
      b.addEventListener('click', () => theme.toggle())
    })
    paintToggles()
  }

  // ── Loading the libraries (from this directory, each only when its type needs it) ──
  const loads = new Map()
  const kitUrl = (name) => new URL(name, KIT_BASE || root.location.href).href
  const once = (key, make) => {
    if (loads.has(key)) return loads.get(key)
    const p = make()
    loads.set(key, p)
    p.catch(() => loads.delete(key))
    return p
  }
  /** A classic script that defines `global`. */
  const loadScript = (name, global) =>
    global && root[global]
      ? Promise.resolve(root[global])
      : once(
          name,
          () =>
            new Promise((resolve, reject) => {
              const s = h('script', { src: kitUrl(name) })
              s.onload = () =>
                !global || root[global] ? resolve(global ? root[global] : true) : reject(new Error(`${name} did not load`))
              s.onerror = () => reject(new Error(`${name} did not load`))
              doc.head.append(s)
            }),
        )
  /** A stylesheet. */
  const loadCss = (name) =>
    once(
      `css:${name}`,
      () =>
        new Promise((resolve, reject) => {
          const l = h('link', { rel: 'stylesheet', href: kitUrl(name) })
          l.onload = () => resolve(true)
          l.onerror = () => reject(new Error(`${name} did not load`))
          doc.head.append(l)
        }),
    )
  /** An ES module bundle (univer.js, whiteboard.js) that defines `global`. */
  const loadModule = (name, global) =>
    root[global]
      ? Promise.resolve(root[global])
      : once(name, () =>
          import(kitUrl(name)).then(() => {
            if (!root[global]) throw new Error(`${name} did not load`)
            return root[global]
          }),
        )
  /** Gives up on a promise after `ms` (a library that never arrives falls back). */
  const within = (p, ms, what) =>
    Promise.race([p, new Promise((_, reject) => root.setTimeout(() => reject(new Error(`${what} took too long`)), ms))])
  kit.load = { script: loadScript, css: loadCss, module: loadModule }

  // ── Toasts ─────────────────────────────────────────────────────────────
  /** A short message at the bottom (and an action, like Undo). */
  const toast = (message, action) => {
    let box = doc.querySelector('.kit-toasts')
    if (!box) {
      box = h('div', { class: 'kit-toasts', role: 'status', 'aria-live': 'polite' })
      doc.body.append(box)
    }
    const t = h(
      'div',
      { class: 'kit-toast' },
      h('span', null, String(message).slice(0, 300)),
      action
        ? h(
            'button',
            {
              type: 'button',
              class: 'kit-btn kit-ghost',
              onclick: () => {
                t.remove()
                action.run()
              },
            },
            action.label,
          )
        : null,
    )
    box.append(t)
    root.setTimeout(() => t.remove(), action ? 9000 : 5000)
    while (box.children.length > 3) box.firstChild.remove()
  }
  kit.toast = toast

  // ── Charts (Apache ECharts behind this adapter: swap the library here) ──
  const loadChart = () => loadScript('echarts.js', 'echarts')
  const css = (name) => root.getComputedStyle(doc.documentElement).getPropertyValue(name).trim()
  const palette = () => ['--c1', '--c2', '--c3', '--c4', '--c5', '--c6', '--c7', '--c8'].map(css)
  const alpha = (hex, a) => {
    const m = /^#([0-9a-f]{6})$/i.exec(hex)
    if (!m) return hex
    const n = Number.parseInt(m[1], 16)
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`
  }

  /** The ECharts option for a kit chart spec, themed from the kit's tokens. */
  const chartOption = (spec) => {
    const type = spec.type || 'bar'
    const colors = palette()
    const fg3 = css('--fg-3')
    const border = css('--border')
    const bg = css('--bg')
    const font = css('--font') || 'sans-serif'
    const series = spec.series || []
    const round = type === 'pie' || type === 'doughnut'
    const fmt = (v) => formatNumber(v, spec.format)
    const horizontal = type === 'hbar'
    // Big amounts are short on an axis (€20K): the tooltip has them in full.
    const currency = /^currency:([A-Z]{3})$/i.exec(spec.format ?? '')?.[1]
    const axisNumber = (v) =>
      currency && (Math.abs(v) >= 1000 || v === 0)
        ? nf({ style: 'currency', currency: currency.toUpperCase(), notation: 'compact', maximumFractionDigits: 1 }).format(v)
        : fmt(v)
    const stacked = spec.stacked || type === 'stacked-bar'
    const tooltip = {
      trigger: round || type === 'scatter' ? 'item' : 'axis',
      backgroundColor: css('--bg-2'),
      borderColor: css('--border-2'),
      borderWidth: 1,
      padding: [8, 10],
      textStyle: { color: css('--fg'), fontFamily: font, fontSize: 12 },
      axisPointer: {
        type: type === 'line' || type === 'area' ? 'line' : 'shadow',
        shadowStyle: { color: alpha(css('--fg-3') || '#888888', 0.08) },
      },
      valueFormatter: (v) => fmt(Array.isArray(v) ? v[1] : v),
    }
    const base = {
      color: colors,
      textStyle: { fontFamily: font },
      animation: !reducedMotion(),
      animationDuration: 350,
      tooltip,
      legend: { show: false },
    }
    if (round)
      return {
        ...base,
        series: [
          {
            type: 'pie',
            radius: type === 'doughnut' ? ['58%', '82%'] : ['0%', '82%'],
            itemStyle: { borderColor: bg, borderWidth: 2 },
            label: { show: false },
            emphasis: { scale: true, scaleSize: 4 },
            data: (series[0]?.values ?? []).map((v, i) => ({ name: (spec.labels ?? [])[i] ?? '', value: v })),
          },
        ],
      }
    if (type === 'gauge') {
      const [min, max] = [spec.min ?? 0, spec.max ?? 100]
      const tones = { good: css('--good'), warn: css('--warn'), bad: css('--bad'), neutral: fg3 }
      const color = tones[toneOf(spec.thresholds, spec.value)] || colors[0]
      const arc = { center: ['50%', '64%'], radius: '96%', startAngle: 200, endAngle: -20, min, max }
      const off = { pointer: { show: false }, axisTick: { show: false }, splitLine: { show: false } }
      const band = (spec.thresholds ?? []).map((t, i, all) => [
        Math.min(1, Math.max(0, ((all[i + 1]?.value ?? max) - min) / (max - min))),
        tones[t.tone],
      ])
      const start = spec.thresholds?.length
        ? [[Math.min(1, Math.max(0, (spec.thresholds[0].value - min) / (max - min))), border]]
        : []
      return {
        ...base,
        tooltip: { show: false },
        series: [
          {
            type: 'gauge',
            ...arc,
            ...off,
            progress: { show: true, width: 14, itemStyle: { color } },
            axisLine: { lineStyle: { width: 14, color: [[1, border]] } },
            axisLabel: {
              color: fg3,
              fontSize: 11,
              distance: -26,
              // The two ends only.
              formatter: (v) => (v === min || v === max ? fmt(v) : ''),
            },
            detail: {
              offsetCenter: [0, '-8%'],
              fontSize: 26,
              fontWeight: 600,
              fontFamily: font,
              color: css('--fg'),
              formatter: (v) => `${fmt(v)}${spec.unit ? ` ${spec.unit}` : ''}`,
            },
            // The needle stops at the end of the scale; the number is the real one.
            data: [{ value: spec.value }],
          },
          // Where the thresholds are, as a thin band outside.
          ...(band.length
            ? [
                {
                  type: 'gauge',
                  ...arc,
                  radius: '100%',
                  ...off,
                  axisLabel: { show: false },
                  detail: { show: false },
                  axisLine: { lineStyle: { width: 3, color: [...start, ...band] } },
                },
              ]
            : []),
        ],
      }
    }
    const axisLine = { lineStyle: { color: border } }
    const axisLabel = { color: fg3, fontSize: 11, margin: 10 }
    const splitLine = { lineStyle: { color: border } }
    const category = {
      type: 'category',
      data: spec.labels || [],
      axisLine,
      axisTick: { show: false },
      axisLabel,
      splitLine: { show: false },
    }
    const value = {
      type: 'value',
      axisLine: { show: false },
      axisLabel: { ...axisLabel, hideOverlap: true, formatter: axisNumber },
      splitLine,
      splitNumber: horizontal ? 4 : 5,
      scale: type === 'scatter',
    }
    const grid = { left: 8, right: 12, top: 12, bottom: 4, containLabel: true }
    const out = series.map((s, i) => {
      const c = s.color && /^#[0-9a-f]{6}$/i.test(s.color) ? s.color : colors[i % colors.length]
      if (type === 'line' || type === 'area')
        return {
          type: 'line',
          name: s.name,
          data: s.values,
          smooth: 0.3,
          symbolSize: (s.values?.length ?? 0) > 24 ? 0 : 5,
          lineStyle: { width: 2, color: c },
          itemStyle: { color: c },
          ...(stacked ? { stack: 'all' } : {}),
          ...(type === 'area' ? { areaStyle: { color: alpha(c, 0.14) } } : {}),
        }
      if (type === 'scatter')
        return {
          type: 'scatter',
          name: s.name,
          data: (s.values ?? []).map((p) => (p && typeof p === 'object' ? [p.x, p.y] : p)),
          symbolSize: 7,
          itemStyle: { color: alpha(c, 0.85) },
        }
      return {
        type: 'bar',
        name: s.name,
        data: s.values,
        barMaxWidth: 36,
        itemStyle: { color: c, borderRadius: stacked ? 0 : horizontal ? [0, 4, 4, 0] : [4, 4, 0, 0] },
        ...(stacked ? { stack: 'all' } : {}),
      }
    })
    if (type === 'scatter') return { ...base, grid, xAxis: { ...value, splitLine }, yAxis: value, series: out }
    return { ...base, grid, xAxis: horizontal ? value : category, yAxis: horizontal ? category : value, series: out }
  }

  const legendFor = (spec) => {
    const colors = palette()
    const round = spec.type === 'pie' || spec.type === 'doughnut'
    const names = round ? (spec.labels ?? []) : (spec.series ?? []).map((s) => s.name)
    if (names.length < 2 && !round) return null
    return h(
      'div',
      { class: 'kit-legend', 'aria-hidden': 'true' },
      names.map((n, i) => h('span', null, h('i', { style: `background:${colors[i % colors.length]}` }), n ?? '')),
    )
  }

  /**
   * Draws a chart in `el` (an element or selector): `{ type: 'bar' | 'line' | 'area' | 'pie' | 'doughnut' | 'scatter'
   * | 'stacked-bar' | 'hbar', labels, series: [{ name, values }], format?, stacked?, height? }`. Themed from the
   * kit's tokens, and redrawn when the theme changes. Resolves to `{ chart, update(spec) }`.
   */
  kit.chart = (target, spec) => {
    const el = typeof target === 'string' ? doc.querySelector(target) : target
    if (!el) return Promise.reject(new Error('kit.chart: no such element'))
    let current = spec
    el.classList.add('kit-chart-host')
    const legend = legendFor(spec)
    const box = h('div', { class: 'kit-chart', style: spec.height ? `--kit-chart-h:${Number(spec.height)}px` : undefined })
    const canvas = h('div', { class: 'kit-chart-canvas', role: 'img', 'aria-label': spec.title || 'Chart' })
    box.append(canvas)
    el.replaceChildren(...(legend ? [legend] : []), box)
    return loadChart().then((echarts) => {
      const chart = echarts.init(canvas, null, { renderer: 'svg' })
      // Resolves once the first drawing (and its animation) finished: a capture waits for it.
      const drawn = new Promise((resolve) => {
        chart.on('finished', resolve)
        root.setTimeout(resolve, 3000)
      })
      chart.setOption(chartOption(current))
      if (root.ResizeObserver) new root.ResizeObserver(() => chart.resize()).observe(box)
      theme.onChange(() => {
        const l = legendFor(current)
        el.querySelector('.kit-legend')?.remove()
        if (l) el.prepend(l)
        chart.setOption(chartOption(current), true)
      })
      return drawn.then(() => ({
        get chart() {
          return chart
        },
        update: (next) => {
          current = { ...current, ...next }
          const l = legendFor(current)
          el.querySelector('.kit-legend')?.remove()
          if (l) el.prepend(l)
          chart.setOption(chartOption(current), true)
        },
      }))
    })
  }

  kit._chart = { chartOption }

  // ── The runtime (window.vegan from sdk.js), when the page has one ─────
  const runtime = () => (root.vegan && typeof root.vegan.use === 'function' ? root.vegan : null)
  /** Resolves to the hello when the runtime answered, or null (a static page, a public link, a file). */
  const runtimeReady = () => {
    const v = runtime()
    if (!v) return Promise.resolve(null)
    return Promise.resolve(v.ready).then(
      (hello) => hello || null,
      () => null,
    )
  }
  const has = (hello, cap) => !!hello?.capabilities?.[cap]

  // ── Doc ────────────────────────────────────────────────────────────────
  const bootDoc = () => {
    const toc = doc.querySelector('.kit-toc')
    if (!toc) return
    const details = toc.querySelector('details')
    const wide = root.matchMedia?.('(min-width: 1040px)')
    if (details && wide?.matches) details.open = true
    wide?.addEventListener?.('change', (e) => details && (details.open = e.matches))
    const links = [...toc.querySelectorAll('a[href^="#"]')]
    const heads = links.map((a) => doc.getElementById(decodeURIComponent(a.getAttribute('href').slice(1)))).filter(Boolean)
    if (!root.IntersectionObserver || !heads.length) return
    const seen = new Map()
    const io = new root.IntersectionObserver(
      (entries) => {
        entries.forEach((e) => {
          seen.set(e.target.id, e.isIntersecting)
        })
        const first = heads.find((x) => seen.get(x.id))
        if (!first) return
        links.forEach((a) => {
          a.classList.toggle('kit-active', a.getAttribute('href') === `#${encodeURIComponent(first.id)}`)
        })
      },
      { rootMargin: '0px 0px -70% 0px' },
    )
    heads.forEach((x) => {
      io.observe(x)
    })
  }

  // ── Live panels (docs/spec.md#live-data) ───────────────────────────────
  const clockTime = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  const fileName = (s) => s.replace(/[^\w.\- ]+/g, '_').trim() || 'data'

  /**
   * Draws a query's result in `el` as a panel (`{ type, title, x?, y?, series?, value?, columns?, format?, … }`), and
   * again with every newer result: `kit.panel(el, panel).draw(result)`.
   */
  kit.panel = (target, panel) => {
    const el = typeof target === 'string' ? doc.querySelector(target) : target
    /** What is drawn now: its kind, and how to give it new rows. */
    let shown = null
    const fresh = (kind, make) => {
      const node = h('div', { class: 'kit-panel-view' })
      el.replaceChildren(node)
      shown = { kind }
      const mine = shown
      return Promise.resolve(make(node)).then((update) => {
        mine.update = update
      })
    }
    const text = (kind, message) => fresh(kind, (node) => node.append(h('div', { class: 'kit-panel-empty' }, message)))

    const drawTable = (result) => {
      const t = panelTable(panel, result)
      const kind = `table:${t.columns.map((c) => `${c.key}/${c.type}`).join('|')}`
      const count = `${formatNumber(t.rows.length, 'integer')}${result.truncated ? '+' : ''} rows`
      if (shown?.kind === kind && shown.update) return shown.update(t.rows, count)
      return fresh(kind, (node) => {
        const search = h('input', {
          class: 'kit-input',
          type: 'search',
          placeholder: 'Search…',
          'aria-label': `Search ${panel.title}`,
        })
        const status = h('span', { class: 'kit-status' }, count)
        const stage = h('div', { class: 'kit-grid-wrap' })
        return mountGrid(stage, { columns: t.columns, rows: t.rows, search }).then((api) => {
          const csv = h(
            'button',
            {
              class: 'kit-btn',
              type: 'button',
              onclick: () => api.exportDataAsCsv({ fileName: `${fileName(panel.title)}.csv` }),
            },
            svgIcon(ICONS.download),
            'CSV',
          )
          node.replaceChildren(
            h('div', { class: 'kit-sheet-bar' }, search, status, h('span', { class: 'kit-spacer' }), csv),
            stage,
          )
          return (rows, n) => {
            // Sorting, filters and the scroll position stay: only the rows are new.
            api.setGridOption('domLayout', rows.length <= 12 ? 'autoHeight' : 'normal')
            stage.querySelector('.kit-aggrid')?.classList.toggle('kit-aggrid-auto', rows.length <= 12)
            api.setGridOption('rowData', gridRows(t.columns, rows))
            status.textContent = n
          }
        })
      })
    }

    const drawStat = (result) => {
      const v = panelValue(panel, result)
      const tone = toneOf(panel.thresholds, v)
      const d = panel.delta ? panelValue(panel, result, panel.delta) : null
      return fresh('stat', (node) => {
        node.append(
          h(
            'div',
            { class: `kit-stat-value${tone ? ` kit-tone-${tone}` : ''}` },
            isNum(v) ? formatNumber(v, panel.format) : String(v ?? '–'),
            panel.unit ? h('span', { class: 'kit-stat-unit' }, panel.unit) : null,
          ),
        )
        if (isNum(d))
          node.append(
            h(
              'div',
              { class: 'kit-stat-foot' },
              h(
                'span',
                { class: `kit-delta kit-${d > 0 ? 'good' : d < 0 ? 'bad' : 'neutral'}` },
                `${d > 0 ? '↑ +' : d < 0 ? '↓ −' : ''}${formatNumber(Math.abs(d), panel.format)}`,
              ),
            ),
          )
      })
    }

    const drawChart = (spec) => {
      if (shown?.kind === 'chart' && shown.update) return shown.update(spec)
      return fresh('chart', (node) => kit.chart(node, spec).then((ch) => (next) => ch.update(next)))
    }

    return {
      text,
      draw: (result) => {
        if (!result.rows.length) return text('empty', 'No data')
        if (panel.type === 'table') return drawTable(result)
        if (panel.type === 'stat') return drawStat(result)
        if (panel.type !== 'gauge') return drawChart(panelChart(panel, result))
        const value = panelValue(panel, result)
        if (!isNum(value)) return text('empty', 'No data')
        const { title, type, format, unit, min, max, thresholds, height } = panel
        return drawChart({ title, type, format, unit, min, max, thresholds, height, value })
      },
    }
  }

  const PERIOD_UNITS = { m: 'minutes', h: 'hours', d: 'days', w: 'weeks' }
  /** `now-7d` → "Last 7 days". */
  const periodLabel = (v) => {
    const m = /^now-(\d+)([mhdw])$/.exec(v)
    return m ? `Last ${m[1]} ${PERIOD_UNITS[m[2]]}` : String(v)
  }

  /** The filters of a dashboard, in its form. Calls `changed()` when a value changed; `values` holds them. */
  const mountFilters = (form, filters, values, changed) => {
    const controls = filters.map((f) => {
      const id = `kit-filter-${f.name}`
      const set = (v) => {
        values[f.name] = v
        changed()
      }
      const wrap = (control) => h('div', { class: 'kit-filter' }, h('label', { for: id }, f.label), control)
      if (f.type === 'select' || f.type === 'period') {
        const select = h('select', { id, class: 'kit-select' })
        let options = []
        const fill = (next) => {
          const same = (a, b) => String(a) === String(b)
          options = [...(f.all ? [{ value: null, label: 'All' }] : []), ...next]
          // A choice that is gone from the options stays shown: it is what the panels were asked for.
          const now = values[f.name]
          if (!options.some((o) => same(o.value, now))) options.push({ value: now, label: String(now) })
          select.replaceChildren(
            ...options.map((o, i) => h('option', { value: String(i) }, f.type === 'period' ? periodLabel(o.label) : o.label)),
          )
          select.value = String(options.findIndex((o) => same(o.value, now)))
        }
        fill(f.options ?? [])
        select.addEventListener('change', () => set(options[Number(select.value)].value))
        return { filter: f, fill, node: wrap(select) }
      }
      const input = h('input', {
        id,
        class: 'kit-input',
        type: { date: 'date', datetime: 'datetime-local', number: 'number' }[f.type] ?? 'search',
        ...(f.type === 'text' ? { placeholder: 'All' } : {}),
      })
      // A relative start (now-7d) as the day it means.
      const start = values[f.name]
      const rel = typeof start === 'string' ? /^now(?:-(\d+)([mhdw]))?$/.exec(start) : null
      if (rel) {
        const ms = { m: 60000, h: 3600000, d: 86400000, w: 604800000 }[rel[2]] ?? 0
        const at = new Date(Date.now() - Number(rel[1] ?? 0) * ms)
        const local = new Date(at.getTime() - at.getTimezoneOffset() * 60000).toISOString()
        input.value = f.type === 'datetime' ? local.slice(0, 16) : local.slice(0, 10)
      } else if (start !== null) input.value = String(start)
      let timer = 0
      input.addEventListener('input', () => {
        root.clearTimeout(timer)
        timer = root.setTimeout(() => {
          const v = input.value.trim()
          if (!v) set(f.all ? null : f.default)
          else if (f.type === 'number') set(Number(v))
          else set(f.type === 'datetime' ? new Date(v).toISOString() : v)
        }, 400)
      })
      return { filter: f, node: wrap(input) }
    })
    form.addEventListener('submit', (e) => e.preventDefault())
    form.replaceChildren(...controls.map((c) => c.node))
    return controls
  }

  const bootPanels = (d) => {
    const stamp = doc.querySelector('[data-kit-refresh]')
    const form = doc.querySelector('[data-kit-filters]')
    const values = Object.fromEntries(d.filters.map((f) => [f.name, f.default]))
    const panels = d.panels
      .map((p) => {
        const card = doc.querySelector(`[data-kit-panel="${p.id}"]`)
        if (!card) return null
        const body = card.querySelector('.kit-panel-body')
        return { p, card, note: card.querySelector('.kit-panel-note'), view: kit.panel(body, p), turn: 0, drawn: false }
      })
      .filter(Boolean)
    let updatedAt = 0
    let timer = 0

    const load = (x, opts) => {
      const turn = ++x.turn
      const args = Object.fromEntries(Object.entries(x.p.bind ?? {}).map(([param, f]) => [param, values[f]]))
      x.card.setAttribute('aria-busy', 'true')
      return root.vegan
        .use('query')(x.p.id, args, opts)
        .then(
          (r) => {
            // The filters moved on while this was running: a newer answer is on its way.
            if (turn !== x.turn) return
            x.note.textContent = r.stale
              ? `Can't update: from ${clockTime(r.at)}`
              : r.truncated
                ? `First ${formatNumber(r.rows.length, 'integer')} rows`
                : ''
            x.note.classList.toggle('kit-panel-stale', !!r.stale)
            x.drawn = true
            return x.view.draw(r)
          },
          (e) => {
            if (turn !== x.turn) return
            x.note.classList.add('kit-panel-stale')
            // What is drawn stays when an update fails; after a changed filter it would be someone else's numbers.
            if (x.drawn && !opts?.changed) x.note.textContent = "Can't update"
            else {
              x.note.textContent = ''
              x.drawn = false
              return x.view.text('error', e?.message || 'This could not be loaded.')
            }
          },
        )
        .catch(() => x.view.text('error', 'This could not be drawn.'))
        .then(() => {
          if (turn === x.turn) x.card.removeAttribute('aria-busy')
        })
    }
    const refresh = (opts) => {
      root.clearTimeout(timer)
      updatedAt = Date.now()
      return Promise.all(panels.map((x) => load(x, opts))).then(() => {
        if (stamp) stamp.textContent = `Live · ${clockTime(Date.now())}`
        root.clearTimeout(timer)
        timer = root.setTimeout(tick, d.refresh * 1000)
      })
    }
    // Only while someone looks: a tab in the background asks nothing, and catches up when it is back.
    const tick = () => (doc.hidden ? undefined : refresh())
    doc.addEventListener('visibilitychange', () => {
      if (!doc.hidden && Date.now() - updatedAt >= d.refresh * 1000) refresh()
    })
    stamp?.addEventListener('click', () => refresh({ fresh: true }))

    const start = () => {
      const controls = form
        ? mountFilters(form, d.filters, values, () => {
            panels
              .filter((x) => Object.keys(x.p.bind ?? {}).length)
              .forEach((x) => {
                load(x, { changed: true })
              })
          })
        : []
      controls
        .filter((c) => c.filter.optionsQuery)
        .forEach((c) => {
          root.vegan
            .use('query')(c.filter.optionsQuery)
            .then(
              (r) => c.fill(r.rows.filter((x) => !blank(x[0])).map((x) => ({ value: x[0], label: String(x[1] ?? x[0]) }))),
              () => {},
            )
        })
      return refresh()
    }
    track(
      runtimeReady().then((hello) => {
        if (!has(hello, 'query')) {
          if (stamp) stamp.hidden = true
          panels.forEach((x) => {
            x.card.removeAttribute('aria-busy')
            x.view.text('error', 'Open this from vegan to see its live data.')
          })
          return
        }
        // A new version keeps the filters people had set.
        root.vegan.hot.snapshot(() => ({ filters: values }))
        return new Promise((resolve) => {
          root.vegan.hot.ready((state) => {
            d.filters.forEach((f) => {
              if (state?.filters && Object.hasOwn(state.filters, f.name)) values[f.name] = state.filters[f.name]
            })
            resolve(start())
          })
        })
      }),
    )
  }

  // ── Data (dashboards) ──────────────────────────────────────────────────
  const bootData = (data) => {
    if (data.dashboard) bootPanels(data.dashboard)
    ;(data.grids || []).forEach((g) => {
      const card = doc.querySelector(`[data-kit-grid="${g.index}"]`)
      const scroll = card?.querySelector('.kit-scroll')
      if (!card || !scroll) return
      track(
        runAdapters('table', {
          'ag-grid': () => {
            const search = h('input', {
              class: 'kit-input',
              type: 'search',
              placeholder: 'Search…',
              'aria-label': 'Search the table',
            })
            const stage = h('div', { class: 'kit-grid-wrap' })
            return mountGrid(stage, { columns: g.columns, rows: g.rows, search }).then((api) => {
              scroll.replaceWith(h('div', { class: 'kit-sheet-bar' }, search), stage)
              return api
            })
          },
          // Without the grid: every row as HTML.
          kit: () => {
            const body = scroll.querySelector('tbody')
            body?.replaceChildren(
              ...g.rows.map((r) =>
                h(
                  'tr',
                  null,
                  g.columns.map((c, k) =>
                    h(
                      'td',
                      { class: NUMERIC.includes(c.type) ? 'kit-n' : undefined },
                      isNum(r[k]) ? formatNumber(r[k], c.format) : (r[k] ?? ''),
                    ),
                  ),
                ),
              ),
            )
          },
        }),
      )
    })
    const charts = new Map()
    ;(data.charts || []).forEach((c, i) => {
      const el = doc.querySelector(`[data-kit-chart="${i}"]`)
      if (!el) return
      track(
        kit.chart(el, c).then(
          (ch) => charts.set(c.id ?? `#${i}`, ch),
          () => el.replaceChildren(h('div', { class: 'kit-notice' }, 'The chart could not be drawn.')),
        ),
      )
    })
    if (!data.live) return
    const apply = (spec) => {
      if (!spec || typeof spec !== 'object') return
      ;(spec.stats || []).forEach((s) => {
        if (!s?.id) return
        const el = doc.querySelector(`[data-kit-stat="${CSS.escape(String(s.id))}"]`)
        if (!el) return
        if (s.value !== undefined) {
          const v = el.querySelector('.kit-stat-value')
          const unit = v?.querySelector('.kit-stat-unit')
          if (v) v.replaceChildren(isNum(s.value) ? formatNumber(s.value, s.format) : String(s.value), ...(unit ? [unit] : []))
        }
        if (s.delta !== undefined) {
          const d = el.querySelector('.kit-delta')
          if (d) d.textContent = String(s.delta)
        }
      })
      ;(spec.charts || []).forEach((c) => {
        if (c?.id && charts.has(c.id)) charts.get(c.id).update(c)
      })
      ;(spec.tables || []).forEach((t) => {
        if (!t?.id || !Array.isArray(t.rows)) return
        const table = doc.querySelector(`[data-kit-table="${CSS.escape(String(t.id))}"]`)
        const cols = (data.tables || []).find((x) => x.id === t.id)?.columns || []
        if (!table) return
        const body = table.querySelector('tbody')
        body?.replaceChildren(
          ...t.rows.map((r) =>
            h(
              'tr',
              null,
              cols.map((c, ci) => {
                const v = Array.isArray(r) ? r[ci] : r?.[c.key]
                return h(
                  'td',
                  { class: NUMERIC.includes(c.type) ? 'kit-n' : undefined },
                  isNum(v) ? formatNumber(v, c.format) : (v ?? ''),
                )
              }),
            ),
          ),
        )
      })
      const stamp = doc.querySelector('[data-kit-updated]')
      if (stamp) stamp.textContent = `Live · updated ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
    }
    track(
      runtimeReady().then((hello) => {
        if (!has(hello, 'db')) return
        const db = root.vegan.use('db')
        db.subscribe('data', (docs) => apply(docs.find((d) => d.id === 'spec')?.value), { intervalMs: 10000 })
        // The live numbers as they are now: the page counts as drawn with them.
        return db.get('data', 'spec').then(
          (d) => d && apply(d.value),
          () => {},
        )
      }),
    )
  }

  // ── Sheet ──────────────────────────────────────────────────────────────
  const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  /** Downloads an .xlsx: SheetJS (xlsx.js) when it loads, else the kit's own writer. */
  const exportXlsx = (file, header, rows, opts) =>
    runAdapters('xlsx', {
      sheetjs: () => within(loadScript('xlsx.js', 'XLSX'), 15000, 'xlsx.js').then((X) => toXlsxWith(X, header, rows, opts)),
      kit: () => toXlsx(header, rows, opts),
    }).then(
      ({ result }) => download(file, result, XLSX_MIME),
      (e) => toast(`Couldn't make the file: ${e.message}`),
    )
  kit.exportXlsx = exportXlsx
  const SHOW_STEP = 500
  const cellId = (sheet, rowIndex, colKey) => {
    const keyCol = sheet.key ? sheet.columns.findIndex((c) => c.key === sheet.key) : -1
    const base = keyCol >= 0 && !blank(sheet.rows[rowIndex]?.[keyCol]) ? String(sheet.rows[rowIndex][keyCol]) : `r${rowIndex}`
    return `${base.replace(/[^\w.:@+-]/g, '_').slice(0, 80)}.${colKey}`.slice(0, 128)
  }
  sheetApi.cellId = cellId

  const bootSheet = (sheet, host) => {
    const cols = sheet.columns
    const rows = sheet.rows.map((r) => cols.map((_, c) => (r[c] === undefined ? null : r[c])))
    const edits = new Map() // cell id → { v, by, at }
    const raw = (r, c) => {
      const e = edits.get(cellId(sheet, r, cols[c].key))
      return e ? e.v : rows[r]?.[c]
    }
    let ev = createEvaluator(rows, raw)
    const shown = (r, c) => {
      const v = raw(r, c)
      return typeof v === 'string' && v.startsWith('=') ? ev.value(r, c) : v
    }
    const cellValue = (r, c) => {
      const v = shown(r, c)
      return isErr(v) ? v.error : v
    }
    const state = { sort: null, filters: {}, search: '', limit: SHOW_STEP, showFilters: false, editing: null }
    let canEdit = false
    let db = null

    const search = h('input', {
      class: 'kit-input',
      type: 'search',
      placeholder: 'Search…',
      'aria-label': 'Search the sheet',
      oninput: (e) => {
        state.search = e.target.value
        state.limit = SHOW_STEP
        draw()
      },
    })
    const count = h('span', { class: 'kit-status', 'aria-live': 'polite' })
    const editNote = h('span', { class: 'kit-status' })
    const filterBtn = h(
      'button',
      {
        class: 'kit-btn kit-ghost',
        type: 'button',
        'aria-pressed': 'false',
        onclick: () => {
          state.showFilters = !state.showFilters
          filterBtn.setAttribute('aria-pressed', String(state.showFilters))
          draw()
        },
      },
      svgIcon(ICONS.filter),
      'Filter',
    )
    const exportRows = () => {
      const order = view()
      return order.map((r) => cols.map((_, c) => raw(r, c)))
    }
    const title = doc.title || 'sheet'
    const fileBase = title.replace(/[^\w.\- ]+/g, '_').trim() || 'sheet'
    const csvBtn = h(
      'button',
      {
        class: 'kit-btn',
        type: 'button',
        onclick: () =>
          download(
            `${fileBase}.csv`,
            `﻿${toCsv(
              cols.map((c) => c.label),
              view().map((r) => cols.map((_, c) => cellValue(r, c))),
            )}`,
            'text/csv;charset=utf-8',
          ),
      },
      svgIcon(ICONS.download),
      'CSV',
    )
    const xlsxBtn = h(
      'button',
      {
        class: 'kit-btn',
        type: 'button',
        onclick: () => {
          const order = view()
          exportXlsx(
            `${fileBase}.xlsx`,
            cols.map((c) => c.label),
            exportRows(),
            { name: title, values: (r, c) => shown(order[r], c) },
          )
        },
      },
      svgIcon(ICONS.download),
      'Excel',
    )
    const bar = h(
      'div',
      { class: 'kit-sheet-bar' },
      search,
      filterBtn,
      count,
      h('span', { class: 'kit-spacer' }),
      editNote,
      csvBtn,
      xlsxBtn,
    )
    const table = h('table', { class: 'kit-table kit-sheet' })
    const wrap = h('div', { class: 'kit-scroll kit-sheet-wrap' }, table)
    const more = h('div', { class: 'kit-row', style: 'justify-content:center;margin-top:12px' })
    host.replaceChildren(bar, wrap, more)

    const view = () => {
      const idx = rows.map((_, i) => i)
      const filtered = filterRows(idx, cols, state.filters, state.search, (r, c) => cellValue(r, c))
      if (!state.sort) return filtered
      return sortRows(filtered, state.sort.col, state.sort.dir, cols[state.sort.col].type, (r, c) => cellValue(r, c))
    }

    const fmtStat = (s, type) => {
      if (NUMERIC.includes(type)) {
        if (!s.count) return ''
        const f = (n) => formatNumber(n, type === 'percent' ? 'percent' : 'number')
        return `Σ ${f(s.sum)} · avg ${f(s.avg)}`
      }
      return s.count ? `${s.count} filled · ${s.distinct} distinct` : ''
    }

    const display = (r, c) => {
      const v = shown(r, c)
      if (isErr(v)) return v.error
      const rv = raw(r, c)
      if (typeof rv === 'string' && rv.startsWith('=')) {
        if (isNum(v))
          return formatNumber(v, cols[c].type === 'percent' ? 'percent' : cols[c].type === 'currency' ? 'decimal:2' : 'number')
        if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE'
        return v
      }
      if (isNum(v)) return formatNumber(v, cols[c].type === 'percent' && Math.abs(v) <= 1 ? 'percent' : 'number')
      if (typeof v === 'boolean') return v ? 'Yes' : 'No'
      return v ?? ''
    }

    const startEdit = (td, r, c) => {
      if (!canEdit || state.editing) return
      const before = raw(r, c)
      const input = h('input', {
        class: 'kit-cell',
        value: blank(before) ? '' : String(before),
        'aria-label': `${cols[c].label}, row ${r + 1}`,
      })
      state.editing = { r, c }
      td.replaceChildren(input)
      input.focus()
      input.select()
      const finish = (save) => {
        if (!state.editing) return
        state.editing = null
        const next = input.value
        if (save && next !== (blank(before) ? '' : String(before))) {
          const id = cellId(sheet, r, cols[c].key)
          edits.set(id, { v: next, by: hello?.viewer?.name, at: new Date().toISOString(), pending: true })
          ev = createEvaluator(rows, raw)
          editNote.textContent = 'Saving…'
          db.set('cells', id, { v: next }).then(
            (d) => {
              edits.set(id, { v: next, by: d?.updatedBy?.name ?? hello?.viewer?.name, at: d?.updatedAt })
              editNote.textContent = 'Saved'
              draw()
            },
            (e) => {
              edits.delete(id)
              ev = createEvaluator(rows, raw)
              editNote.textContent = `Not saved: ${e.message || e}`
              draw()
            },
          )
        }
        draw()
      }
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') finish(true)
        else if (e.key === 'Escape') finish(false)
      })
      input.addEventListener('blur', () => finish(true))
    }

    const draw = () => {
      if (state.editing) return
      ev = createEvaluator(rows, raw)
      const order = view()
      const visible = order.slice(0, state.limit)
      const head = h(
        'tr',
        null,
        h('th', { class: 'kit-rownum', 'aria-label': 'Row' }, ''),
        cols.map((col, c) => {
          const s = state.sort?.col === c ? state.sort.dir : null
          return h(
            'th',
            {
              class: NUMERIC.includes(col.type) ? 'kit-n' : undefined,
              'aria-sort': s ? (s === 'asc' ? 'ascending' : 'descending') : 'none',
              scope: 'col',
            },
            h(
              'button',
              {
                type: 'button',
                title: `Sort by ${col.label}`,
                onclick: () => {
                  state.sort = !s ? { col: c, dir: 'asc' } : s === 'asc' ? { col: c, dir: 'desc' } : null
                  draw()
                },
              },
              col.label,
              h('span', { class: 'kit-type' }, colLetters(c)),
              s ? h('span', { class: 'kit-sort', 'aria-hidden': 'true' }, s === 'asc' ? '▲' : '▼') : null,
            ),
          )
        }),
      )
      const filtersRow = state.showFilters
        ? h(
            'tr',
            { class: 'kit-filters' },
            h('th', null, ''),
            cols.map((col, c) =>
              h(
                'th',
                null,
                h('input', {
                  value: state.filters[c] ?? '',
                  placeholder: NUMERIC.includes(col.type) ? '>10, 5..20' : 'contains',
                  'aria-label': `Filter ${col.label}`,
                  onchange: (e) => {
                    state.filters[c] = e.target.value
                    state.limit = SHOW_STEP
                    draw()
                  },
                  onkeydown: (e) => {
                    if (e.key === 'Enter') e.target.blur()
                  },
                }),
              ),
            ),
          )
        : null
      const body = h(
        'tbody',
        null,
        visible.map((r) =>
          h(
            'tr',
            null,
            h('td', { class: 'kit-rownum' }, String(r + 1)),
            cols.map((col, c) => {
              const v = shown(r, c)
              const rv = raw(r, c)
              const e = edits.get(cellId(sheet, r, col.key))
              const cls = [
                NUMERIC.includes(col.type) || isNum(v) ? 'kit-n' : '',
                isErr(v) ? 'kit-err' : '',
                typeof rv === 'string' && rv.startsWith('=') ? 'kit-formula' : '',
                e ? 'kit-edited' : '',
                canEdit ? 'kit-edit' : '',
                typeof v === 'string' && v.length > 60 ? 'kit-wrap' : '',
              ]
                .filter(Boolean)
                .join(' ')
              const tip = [
                typeof rv === 'string' && rv.startsWith('=') ? rv : '',
                e ? `Edited${e.by ? ` by ${e.by}` : ''}${e.at ? `, ${new Date(e.at).toLocaleString()}` : ''}` : '',
              ]
                .filter(Boolean)
                .join(' · ')
              return h(
                'td',
                {
                  class: cls || undefined,
                  title: tip || undefined,
                  tabindex: canEdit ? '0' : undefined,
                  ondblclick: canEdit ? (ev2) => startEdit(ev2.currentTarget, r, c) : undefined,
                  onkeydown: canEdit
                    ? (ev2) => {
                        if (ev2.key === 'Enter' || ev2.key === 'F2') {
                          ev2.preventDefault()
                          startEdit(ev2.currentTarget, r, c)
                        }
                      }
                    : undefined,
                },
                display(r, c),
              )
            }),
          ),
        ),
      )
      const foot = h(
        'tfoot',
        null,
        h(
          'tr',
          null,
          h('td', null, ''),
          cols.map((col, c) =>
            h(
              'td',
              { class: NUMERIC.includes(col.type) ? 'kit-n' : undefined },
              fmtStat(
                columnStats(
                  order.map((r) => cellValue(r, c)),
                  col.type,
                ),
                col.type,
              ),
            ),
          ),
        ),
      )
      table.replaceChildren(h('thead', null, head, filtersRow), body, foot)
      count.textContent =
        order.length === rows.length
          ? `${formatNumber(rows.length, 'integer')} rows`
          : `${formatNumber(order.length, 'integer')} of ${formatNumber(rows.length, 'integer')} rows`
      more.replaceChildren(
        ...(order.length > visible.length
          ? [
              h(
                'button',
                {
                  class: 'kit-btn',
                  type: 'button',
                  onclick: () => {
                    state.limit += SHOW_STEP
                    draw()
                  },
                },
                `Show ${formatNumber(Math.min(SHOW_STEP, order.length - visible.length), 'integer')} more`,
              ),
            ]
          : []),
      )
    }
    let hello = null
    draw()
    if (!sheet.editable) return
    editNote.textContent = 'Open it in vegan to edit'
    runtimeReady().then((hi) => {
      hello = hi
      if (!has(hi, 'db')) return
      db = root.vegan.use('db')
      const load = (docs) => {
        edits.clear()
        docs.forEach((d) => {
          if (d?.value && 'v' in d.value)
            edits.set(d.id, { v: d.value.v, by: d.updatedBy?.name ?? d.createdBy?.name, at: d.updatedAt })
        })
        draw()
      }
      canEdit = true
      editNote.textContent = 'Double-click a cell to edit'
      db.query('cells', { limit: 5000 }).then(
        (r) => load(r.docs || []),
        () => {},
      )
      db.subscribe('cells', load, { intervalMs: 6000 })
    })
  }

  /** Where an edited cell is: `cellId` back to its row and column. */
  const cellIndex = (sheet) => {
    const keyCol = sheet.key ? sheet.columns.findIndex((c) => c.key === sheet.key) : -1
    const rowsBy = new Map()
    sheet.rows.forEach((r, i) => {
      const base = keyCol >= 0 && !blank(r[keyCol]) ? String(r[keyCol]) : `r${i}`
      rowsBy.set(base.replace(/[^\w.:@+-]/g, '_').slice(0, 80), i)
    })
    const colsBy = new Map(sheet.columns.map((c, i) => [c.key, i]))
    return (id) => {
      const at = id.lastIndexOf('.')
      const r = rowsBy.get(id.slice(0, at))
      const c = colsBy.get(id.slice(at + 1))
      return r === undefined || c === undefined ? null : { r, c }
    }
  }

  /** The sheet in Univer (univer.js): a real spreadsheet. Edits of an editable sheet are saved like the kit grid's. */
  const bootUniverSheet = (sheet, host) =>
    within(Promise.all([loadCss('univer.css'), loadModule('univer.js', 'kitUniver')]), 25000, 'the sheet engine').then(
      ([, U]) => {
        const cols = sheet.columns
        const rows = sheet.rows.map((r) => cols.map((_, c) => (r[c] === undefined ? null : r[c])))
        const title = doc.title || 'sheet'
        const fileBase = title.replace(/[^\w.\- ]+/g, '_').trim() || 'sheet'
        const header = cols.map((c) => c.label)
        const editNote = h('span', { class: 'kit-status' })
        const stage = h('div', { class: 'kit-univer' })
        let u = null
        const btn = (label, onclick) => h('button', { class: 'kit-btn', type: 'button', onclick }, svgIcon(ICONS.download), label)
        const bar = h(
          'div',
          { class: 'kit-sheet-bar' },
          h('span', { class: 'kit-status' }, sheet.editable ? 'Formulas recalculate as you edit' : ''),
          h('span', { class: 'kit-spacer' }),
          editNote,
          btn('CSV', () => {
            const g = u.grid()
            download(`${fileBase}.csv`, `\ufeff${toCsv(header, g.values)}`, 'text/csv;charset=utf-8')
          }),
          btn('Excel', () => {
            const g = u.grid()
            exportXlsx(`${fileBase}.xlsx`, header, g.raw, { name: title, values: (r, c) => g.values[r]?.[c] })
          }),
        )
        host.replaceChildren(bar, stage)
        host.classList.add('kit-univer-host')
        const widths = cols.map((c) => (NUMERIC.includes(c.type) ? 110 : Math.min(320, Math.max(110, c.label.length * 9 + 40))))
        let db = null
        const known = new Map() // cell id → the value last saved or seen
        const where = cellIndex(sheet)
        u = U.mount(stage, {
          name: title,
          header,
          rows,
          widths,
          dark: theme.get() === 'dark',
          editable: false,
          toolbar: !!sheet.editable,
          onEdit: (r, c, value) => {
            if (!db) return
            const id = cellId(sheet, r, cols[c].key)
            // Univer reports recalculated cells too: only a value that differs from what is stored is an edit.
            const was = known.has(id) ? known.get(id) : blank(rows[r]?.[c]) ? '' : String(rows[r][c])
            if (was === value) return
            known.set(id, value)
            editNote.textContent = 'Saving…'
            db.set('cells', id, { v: value }).then(
              () => {
                editNote.textContent = 'Saved'
              },
              (e) => {
                editNote.textContent = `Not saved: ${e.message || e}`
              },
            )
          },
        })
        theme.onChange((t) => u.setDark(t === 'dark'))
        if (sheet.editable) {
          editNote.textContent = 'Open it in vegan to edit'
          runtimeReady().then((hello) => {
            if (!has(hello, 'db')) return
            db = root.vegan.use('db')
            const load = (docs) => {
              docs.forEach((d) => {
                if (!d?.value || !('v' in d.value) || known.get(d.id) === d.value.v) return
                known.set(d.id, d.value.v)
                const at = where(d.id)
                if (at) u.setCell(at.r, at.c, d.value.v)
              })
            }
            db.query('cells', { limit: 5000 }).then(
              (res) => {
                load(res.docs || [])
                u.setEditable(true)
                editNote.textContent = 'Edits are saved for everyone'
                db.subscribe('cells', load, { intervalMs: 6000 })
              },
              () => {},
            )
          })
        }
        return u
      },
    )

  /** AG Grid's theme from the kit's tokens (light or dark, whichever shows). */
  const gridTheme = (ag) =>
    ag.themeQuartz.withParams({
      accentColor: css('--brand'),
      backgroundColor: css('--card') || css('--bg'),
      foregroundColor: css('--fg'),
      borderColor: css('--border'),
      headerBackgroundColor: css('--bg-1'),
      headerTextColor: css('--fg-3'),
      oddRowBackgroundColor: css('--zebra'),
      rowHoverColor: css('--bg-hover'),
      selectedRowBackgroundColor: css('--select'),
      fontFamily: css('--font') || 'sans-serif',
      fontSize: 13,
      headerFontSize: 12,
      spacing: 6,
      wrapperBorderRadius: 8,
      borderRadius: 6,
      browserColorScheme: theme.get(),
    })

  /** Rows as the grid takes them: a field per column, numbers as numbers. */
  const gridRows = (columns, rows) =>
    rows.map((r) =>
      Object.fromEntries(
        columns.map((c, i) => {
          const v = r[i] ?? null
          if (!NUMERIC.includes(c.type) || isNum(v) || blank(v)) return [`c${i}`, v]
          const n = parseNumber(v)
          return [`c${i}`, Number.isNaN(n) ? v : n]
        }),
      ),
    )

  /** A big read-only table in AG Grid (ag-grid.js): sort, filter per column, search, resize. Resolves to its API. */
  const mountGrid = (target, { columns, rows, search }) =>
    within(loadScript('ag-grid.js', 'agGrid'), 15000, 'the grid').then((ag) => {
      try {
        if (ag.ModuleRegistry && ag.AllCommunityModule) ag.ModuleRegistry.registerModules([ag.AllCommunityModule])
      } catch {
        /* registered already */
      }
      const el = h('div', { class: `kit-aggrid${rows.length <= 12 ? ' kit-aggrid-auto' : ''}` })
      target.replaceChildren(el)
      const num = (c) => NUMERIC.includes(c.type)
      const api = ag.createGrid(el, {
        theme: gridTheme(ag),
        columnDefs: columns.map((c, i) => ({
          field: `c${i}`,
          headerName: c.label,
          ...(num(c)
            ? {
                type: 'rightAligned',
                filter: 'agNumberColumnFilter',
                valueFormatter: (p) =>
                  isNum(p.value)
                    ? formatNumber(p.value, c.format || (c.type === 'percent' ? 'percent' : 'number'))
                    : (p.value ?? ''),
              }
            : { filter: 'agTextColumnFilter' }),
        })),
        rowData: gridRows(columns, rows),
        defaultColDef: { sortable: true, filter: true, resizable: true, minWidth: 96, flex: 1 },
        enableCellTextSelection: true,
        ensureDomOrder: true,
        domLayout: rows.length <= 12 ? 'autoHeight' : 'normal',
        ...(search ? { quickFilterText: '' } : {}),
      })
      theme.onChange(() => api.setGridOption('theme', gridTheme(ag)))
      search?.addEventListener('input', () => api.setGridOption('quickFilterText', search.value))
      return api
    })
  kit.grid = mountGrid

  /** A file's table (CSV, TSV): read-only, in AG Grid; the kit's grid when that doesn't load. */
  const bootTable = (sheet, host) =>
    runAdapters('table', {
      'ag-grid': () => {
        const title = doc.title || 'table'
        const search = h('input', {
          class: 'kit-input',
          type: 'search',
          placeholder: 'Search…',
          'aria-label': 'Search the table',
        })
        const stage = h('div', { class: 'kit-grid-wrap' })
        return mountGrid(stage, { columns: sheet.columns, rows: sheet.rows, search }).then((api) => {
          const csvBtn = h(
            'button',
            {
              class: 'kit-btn',
              type: 'button',
              onclick: () => api.exportDataAsCsv({ fileName: `${title.replace(/[^\w.\- ]+/g, '_').trim() || 'table'}.csv` }),
            },
            svgIcon(ICONS.download),
            'CSV',
          )
          host.replaceChildren(
            h(
              'div',
              { class: 'kit-sheet-bar' },
              search,
              h('span', { class: 'kit-status' }, `${formatNumber(sheet.rows.length, 'integer')} rows`),
              h('span', { class: 'kit-spacer' }),
              csvBtn,
            ),
            stage,
          )
          return api
        })
      },
      kit: () => bootSheet(sheet, host),
    })

  // ── Slides ─────────────────────────────────────────────────────────────
  /** The deck in reveal.js (reveal.js): keyboard, swipe, overview, notes, print. The kit's deck when it doesn't load. */
  const bootReveal = (deck) =>
    within(Promise.all([loadCss('reveal.css'), loadScript('reveal.js', 'Reveal')]), 15000, 'the deck').then(([, Reveal]) => {
      const main = doc.querySelector('.kit-deck')
      if (!main) throw new Error('no deck')
      const marp = main.querySelector(':scope > .marpit')
      const slidesEl = marp || h('div', null)
      slidesEl.classList.add('slides')
      if (!marp)
        main.querySelectorAll(':scope > .kit-slide').forEach((s) => {
          // Every slide 'current' to the kit's styles: reveal.js decides which one shows.
          s.classList.add('kit-current')
          s.removeAttribute('aria-hidden')
          s.querySelector(':scope > .kit-slide-no')?.remove()
          slidesEl.append(s)
        })
      const sections = [...slidesEl.children].filter((el) => el.tagName === 'SECTION')
      if (!sections.length) throw new Error('no slides')
      const revealEl = h(
        'div',
        {
          class: 'reveal kit-reveal',
          'aria-roledescription': 'slide deck',
          'aria-label': main.getAttribute('aria-label') || doc.title,
        },
        slidesEl,
      )
      main.replaceWith(revealEl)
      doc.body.classList.add('kit-reveal-body')
      const [sw, sh] = deck.aspect === '4:3' ? [960, 720] : [1280, 720]
      doc.documentElement.style.setProperty('--kit-sw', `${sw}px`)
      doc.documentElement.style.setProperty('--kit-sh', `${sh}px`)
      const r = new Reveal(revealEl, {
        width: sw,
        height: sh,
        margin: 0.06,
        center: true,
        hash: false,
        history: false,
        respondToHashChanges: false,
        controls: true,
        controlsTutorial: false,
        progress: true,
        slideNumber: 'c/t',
        transition: reducedMotion() ? 'none' : 'fade',
        transitionSpeed: 'fast',
        backgroundTransition: 'none',
        keyboard: true,
        touch: true,
        overview: true,
        help: false,
        embedded: false,
        plugins: [],
      })
      return r.initialize().then(() => {
        const notes = h('div', { class: 'kit-notes', hidden: true })
        const showNotes = () => {
          const n = deck.notes?.[r.getIndices().h]
          notes.replaceChildren(
            h('h4', null, 'Notes'),
            ...(n ? n.split(/\n{2,}/).map((p) => h('p', null, p)) : [h('p', { class: 'kit-faint' }, 'No notes for this slide.')]),
          )
        }
        const toggleNotes = () => {
          notes.hidden = !notes.hidden
          showNotes()
          r.layout()
        }
        const btn = (icon, label, onclick) =>
          h(
            'button',
            { class: 'kit-btn kit-ghost kit-icon', type: 'button', 'aria-label': label, title: label, onclick },
            svgIcon(ICONS[icon]),
          )
        const bar = h(
          'div',
          { class: 'kit-deck-bar kit-reveal-bar' },
          btn('grid', 'All slides (O)', () => r.toggleOverview()),
          btn('notes', 'Notes (N)', toggleNotes),
          btn('expand', 'Full screen (F)', () => {
            if (doc.fullscreenElement) doc.exitFullscreen?.()
            else doc.documentElement.requestFullscreen?.().catch(() => {})
          }),
          btn('print', 'Print or save as PDF', () => root.print()),
          h('button', { class: 'kit-theme', type: 'button', 'data-kit-theme-toggle': '' }),
        )
        doc.body.append(notes, bar)
        wireToggles()
        r.addKeyBinding({ keyCode: 78, key: 'N', description: 'Notes' }, toggleNotes)
        r.on('slidechanged', () => {
          if (!notes.hidden) showNotes()
          try {
            root.history?.replaceState(null, '', `#${r.getIndices().h + 1}`)
          } catch {
            /* a sandboxed page may not change its URL */
          }
        })
        const start = Number(/^#(\d+)$/.exec(root.location?.hash || '')?.[1] ?? 1) - 1
        if (start > 0) r.slide(Math.min(start, sections.length - 1))
        root.vegan?.hot?.snapshot?.(() => ({ slide: r.getIndices().h }))
        root.vegan?.hot?.ready?.((d) => Number.isInteger(d?.slide) && r.slide(d.slide))
        return r
      })
    })

  const bootSlides = (deck) => {
    const slides = [...doc.querySelectorAll('.kit-deck > .kit-slide, .kit-deck > .marpit > section')]
    slides.forEach((s, i) => {
      s.classList.add('kit-slide')
      s.classList.toggle('kit-current', i === 0)
    })
    if (!slides.length) return
    const [sw, sh] = deck.aspect === '4:3' ? [960, 720] : [1280, 720]
    doc.documentElement.style.setProperty('--kit-sw', `${sw}px`)
    doc.documentElement.style.setProperty('--kit-sh', `${sh}px`)
    doc.documentElement.style.setProperty('--kit-ar', `${sw} / ${sh}`)
    let at = Math.min(Math.max(0, Number(/^#(\d+)$/.exec(root.location?.hash || '')?.[1] ?? 1) - 1), slides.length - 1)
    const progress = h('div', { class: 'kit-progress' })
    const counter = h('span', { class: 'kit-count', 'aria-live': 'polite' })
    const notes = h('div', { class: 'kit-notes', hidden: true })
    let overview = null
    const btn = (icon, label, onclick) =>
      h(
        'button',
        { class: 'kit-btn kit-ghost kit-icon', type: 'button', 'aria-label': label, title: label, onclick },
        svgIcon(ICONS[icon]),
      )
    const go = (i) => {
      at = Math.min(Math.max(0, i), slides.length - 1)
      slides.forEach((s, j) => {
        s.classList.toggle('kit-current', j === at)
        s.setAttribute('aria-hidden', String(j !== at))
      })
      counter.textContent = `${at + 1} / ${slides.length}`
      progress.style.width = `${((at + 1) / slides.length) * 100}%`
      const n = deck.notes?.[at]
      notes.replaceChildren(
        h('h4', null, 'Notes'),
        ...(n ? n.split(/\n{2,}/).map((p) => h('p', null, p)) : [h('p', { class: 'kit-faint' }, 'No notes for this slide.')]),
      )
      try {
        root.history?.replaceState(null, '', `#${at + 1}`)
      } catch {
        /* a sandboxed page may not change its URL */
      }
    }
    const fit = () => {
      const w = root.innerWidth
      const below = notes.hidden ? 0 : Math.min(root.innerHeight * 0.34, notes.offsetHeight || 0)
      const deckEl2 = doc.querySelector('.kit-deck')
      if (deckEl2) deckEl2.style.bottom = `${below}px`
      const hh = root.innerHeight - below
      const pad = w < 600 ? 12 : 48
      const scale = Math.min((w - pad * 2) / sw, (hh - pad * 2 - (w < 600 ? 0 : 40)) / sh)
      doc.documentElement.style.setProperty('--kit-scale', String(Math.max(0.1, scale)))
    }
    const toggleOverview = () => {
      if (overview) {
        overview.remove()
        overview = null
        return
      }
      overview = h(
        'div',
        { class: 'kit-overview', role: 'dialog', 'aria-label': 'All slides' },
        slides.map((s, i) => {
          const frame = h('div', { class: 'kit-thumb-frame' })
          const clone = s.cloneNode(true)
          clone.classList.add('kit-current')
          clone.removeAttribute('aria-hidden')
          frame.append(clone)
          return h(
            'button',
            {
              class: `kit-thumb${i === at ? ' kit-current' : ''}`,
              type: 'button',
              onclick: () => {
                go(i)
                toggleOverview()
              },
            },
            frame,
            `${i + 1}`,
          )
        }),
      )
      doc.body.append(overview)
      root.requestAnimationFrame(() => {
        const f = overview?.querySelector('.kit-thumb-frame')
        if (f) overview.style.setProperty('--kit-tscale', String(f.clientWidth / sw))
      })
      overview.querySelector('.kit-current')?.focus()
    }
    const toggleNotes = () => {
      notes.hidden = !notes.hidden
      fit()
    }
    const fullscreen = () => {
      const el = doc.documentElement
      if (doc.fullscreenElement) doc.exitFullscreen?.()
      else el.requestFullscreen?.().catch(() => {})
    }
    const bar = h(
      'div',
      { class: 'kit-deck-bar' },
      btn('left', 'Previous slide', () => go(at - 1)),
      counter,
      btn('right', 'Next slide', () => go(at + 1)),
      btn('grid', 'All slides (O)', toggleOverview),
      btn('notes', 'Notes (N)', toggleNotes),
      btn('expand', 'Full screen (F)', fullscreen),
      btn('print', 'Print or save as PDF', () => root.print()),
      h('button', { class: 'kit-theme', type: 'button', 'data-kit-theme-toggle': '' }),
    )
    doc.body.append(progress, notes, bar)
    wireToggles()
    doc.addEventListener('keydown', (e) => {
      if (e.target?.closest?.('input, textarea, select')) return
      if (overview && e.key === 'Escape') return toggleOverview()
      const k = e.key
      if (['ArrowRight', 'ArrowDown', 'PageDown', ' ', 'Enter'].includes(k)) go(at + 1)
      else if (['ArrowLeft', 'ArrowUp', 'PageUp', 'Backspace'].includes(k)) go(at - 1)
      else if (k === 'Home') go(0)
      else if (k === 'End') go(slides.length - 1)
      else if (k === 'o' || k === 'O') toggleOverview()
      else if (k === 'n' || k === 'N') toggleNotes()
      else if (k === 'f' || k === 'F') fullscreen()
      else return
      e.preventDefault()
    })
    const deckEl = doc.querySelector('.kit-deck')
    deckEl.addEventListener('click', (e) => {
      if (e.target.closest('a, button')) return
      go(e.clientX < root.innerWidth / 3 ? at - 1 : at + 1)
    })
    let touch = null
    deckEl.addEventListener('touchstart', (e) => (touch = e.touches[0]?.clientX ?? null), { passive: true })
    deckEl.addEventListener('touchend', (e) => {
      const x = e.changedTouches[0]?.clientX
      if (touch === null || x === undefined) return
      if (Math.abs(x - touch) > 40) go(x < touch ? at + 1 : at - 1)
      touch = null
    })
    let idle = 0
    const wake = () => {
      doc.body.classList.remove('kit-deck-idle')
      root.clearTimeout(idle)
      idle = root.setTimeout(() => doc.body.classList.add('kit-deck-idle'), 2500)
    }
    doc.addEventListener('mousemove', wake)
    wake()
    root.addEventListener('resize', fit)
    fit()
    go(at)
    root.vegan?.hot?.snapshot?.(() => ({ slide: at }))
    root.vegan?.hot?.ready?.((d) => Number.isInteger(d?.slide) && go(d.slide))
  }

  // ── Form ───────────────────────────────────────────────────────────────
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
  /** Client-side check, the same rules the server applies (it checks again). Returns `{ [field]: message }`. */
  const validateForm = (fields, values) => {
    const errs = {}
    fields.forEach((f) => {
      const v = values[f.name]
      const empty = v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length) || (f.type === 'checkbox' && !v)
      if (empty) {
        if (f.required) errs[f.name] = f.type === 'checkbox' ? 'Check this to continue' : 'Required'
        return
      }
      if (['text', 'textarea', 'email', 'url'].includes(f.type)) {
        const max = f.max ?? (f.type === 'textarea' ? 10000 : 1000)
        if (v.length > max) errs[f.name] = `At most ${max} characters`
        else if (f.min !== undefined && v.length < f.min) errs[f.name] = `At least ${f.min} characters`
        else if (f.type === 'email' && !EMAIL_RE.test(v)) errs[f.name] = 'Enter an email address'
        else if (f.type === 'url' && !/^https?:\/\/\S+$/i.test(v)) errs[f.name] = 'Enter a link starting with http:// or https://'
      } else if (f.type === 'number' || f.type === 'rating') {
        const n = Number(v)
        const min = f.min ?? (f.type === 'rating' ? 1 : undefined)
        const max = f.max ?? (f.type === 'rating' ? 5 : undefined)
        if (!Number.isFinite(n)) errs[f.name] = 'Enter a number'
        else if (min !== undefined && n < min) errs[f.name] = `At least ${min}`
        else if (max !== undefined && n > max) errs[f.name] = `At most ${max}`
      } else if (f.type === 'date' && Number.isNaN(Date.parse(v))) errs[f.name] = 'Enter a date'
    })
    return errs
  }
  kit._form = { validate: validateForm }

  const bootForm = (spec) => {
    const form = doc.querySelector('form.kit-form')
    if (!form) return
    const fields = spec.fields
    const once = spec.once !== false
    const card = form.closest('.kit-form-card') || form
    const notice = doc.querySelector('[data-kit-form-notice]')
    const submit = form.querySelector('button[type="submit"]')
    const status = form.querySelector('[data-kit-form-status]')
    let mineId = null
    let db = null
    let hello = null

    form.querySelectorAll('.kit-rating').forEach((group) => {
      const input = group.parentElement.querySelector('input[type="hidden"]')
      group.querySelectorAll('button').forEach((b) => {
        b.addEventListener('click', () => {
          const now = input.value === b.dataset.value ? '' : b.dataset.value
          input.value = now
          group.querySelectorAll('button').forEach((x) => {
            x.setAttribute('aria-pressed', String(!!now && Number(x.dataset.value) <= Number(now)))
          })
        })
      })
    })

    const read = () => {
      const out = {}
      fields.forEach((f) => {
        if (f.type === 'multiselect')
          out[f.name] = [...form.querySelectorAll(`input[name="${f.name}"]:checked`)].map((i) => i.value)
        else if (f.type === 'checkbox') out[f.name] = !!form.querySelector(`input[name="${f.name}"]`)?.checked
        else {
          const el = form.elements.namedItem(f.name)
          const v = el && 'value' in el ? el.value : ''
          out[f.name] = (f.type === 'number' || f.type === 'rating') && v !== '' ? Number(v) : v
        }
      })
      return out
    }
    const fill = (values) => {
      fields.forEach((f) => {
        const v = values?.[f.name]
        if (f.type === 'multiselect')
          form.querySelectorAll(`input[name="${f.name}"]`).forEach((i) => {
            i.checked = Array.isArray(v) && v.includes(i.value)
          })
        else if (f.type === 'checkbox') {
          const i = form.querySelector(`input[name="${f.name}"]`)
          if (i) i.checked = !!v
        } else if (f.type === 'rating') {
          const input = form.querySelector(`input[name="${f.name}"]`)
          if (input) input.value = v ?? ''
          form.querySelectorAll(`[data-kit-rating="${f.name}"] button`).forEach((x) => {
            x.setAttribute('aria-pressed', String(!blank(v) && Number(x.dataset.value) <= Number(v)))
          })
        } else {
          const el = form.elements.namedItem(f.name)
          if (el && 'value' in el) el.value = v ?? ''
        }
      })
    }
    const showErrors = (errs) => {
      fields.forEach((f) => {
        const wrap = form.querySelector(`[data-kit-field="${f.name}"]`)
        const slot = wrap?.querySelector('.kit-error')
        wrap?.classList.toggle('kit-invalid', !!errs[f.name])
        if (slot) slot.textContent = errs[f.name] || ''
      })
      const first = fields.find((f) => errs[f.name])
      if (first)
        form
          .querySelector(
            `[data-kit-field="${first.name}"] input, [data-kit-field="${first.name}"] textarea, [data-kit-field="${first.name}"] select, [data-kit-field="${first.name}"] button`,
          )
          ?.focus()
    }
    const thanks = (values) => {
      const box = h(
        'div',
        { class: 'kit-thanks', role: 'status' },
        h('div', { class: 'kit-thanks-mark' }, svgIcon(ICONS.check)),
        h('h2', { style: 'margin:0 0 6px;font-size:20px' }, spec.thanks || 'Thanks, your answer is in.'),
        h(
          'p',
          { class: 'kit-muted', style: 'margin:0 0 18px' },
          once ? 'You can change your answer any time.' : 'You can send another one.',
        ),
        h(
          'button',
          {
            class: 'kit-btn',
            type: 'button',
            onclick: () => {
              box.remove()
              form.hidden = false
              if (once) fill(values)
              else {
                form.reset()
                fill({})
                mineId = null
              }
            },
          },
          once ? 'Edit your answer' : 'Send another',
        ),
      )
      form.hidden = true
      card.append(box)
    }
    const setEnabled = (on) => {
      form.querySelectorAll('input, textarea, select, button').forEach((el) => {
        el.disabled = !on
      })
    }

    form.addEventListener('submit', (e) => {
      e.preventDefault()
      if (!db) return
      const values = read()
      const errs = validateForm(fields, values)
      showErrors(errs)
      if (Object.keys(errs).length) return
      const clean = Object.fromEntries(
        Object.entries(values).filter(([k, v]) => {
          const f = fields.find((x) => x.name === k)
          return !(v === '' && f && f.type !== 'checkbox')
        }),
      )
      submit.disabled = true
      if (status) status.textContent = 'Sending…'
      const id = once && hello?.viewer?.id ? hello.viewer.id : mineId
      db.set('submissions', id ?? null, clean).then(
        (d) => {
          submit.disabled = false
          if (status) status.textContent = ''
          mineId = once ? (d?.id ?? id) : null
          thanks(values)
        },
        (err) => {
          submit.disabled = false
          const msg = err?.message || String(err)
          const f = fields.find((x) => msg.startsWith(x.label || x.name))
          if (f) showErrors({ [f.name]: msg })
          if (status) status.textContent = f ? '' : `Not sent: ${msg}`
        },
      )
    })

    setEnabled(false)
    runtimeReady().then((hi) => {
      hello = hi
      if (!has(hi, 'db')) {
        if (notice) notice.hidden = false
        return
      }
      db = root.vegan.use('db')
      setEnabled(true)
      if (once && hi.viewer?.id)
        db.get('submissions', hi.viewer.id).then(
          (d) => {
            if (!d) return
            mineId = d.id
            fill(d.value)
            thanks(d.value)
          },
          () => {},
        )
    })
  }

  // ── Whiteboard ─────────────────────────────────────────────────────────
  /** The board (tldraw, whiteboard.js), synced through the page's runtime. */
  const bootBoard = (data) => {
    const host = doc.querySelector('[data-kit-board]')
    if (!host) return
    const fail = (message) =>
      host.replaceChildren(h('div', { class: 'kit-board-loading' }, h('div', { class: 'kit-notice' }, message)))
    const drawn = runAdapters('whiteboard', {
      tldraw: () =>
        Promise.all([
          within(Promise.all([loadCss('whiteboard.css'), loadModule('whiteboard.js', 'kitWhiteboard')]), 25000, 'the board'),
          runtimeReady(),
        ]).then(([[, WB], hello]) => {
          if (!has(hello, 'board')) throw new Error('This board opens from vegan, or from its own link.')
          const board = root.vegan.use('board')
          const stage = h('div', { class: 'kit-board-stage' })
          host.replaceChildren(stage)
          return WB.mount(stage, {
            title: data.title || doc.title,
            licenseKey: data.licenseKey,
            kitBase: KIT_BASE,
            dark: theme.get() === 'dark',
            onTheme: (fn) => theme.onChange((t) => fn(t === 'dark')),
            runtime: {
              call: (op, args) => board.call(op, args),
              onEvent: board.onEvent,
              live: () => board.live,
              onLive: board.onLive,
            },
            download,
            notify: toast,
          })
        }),
    }).catch((e) => fail(e?.message || 'The board could not be shown.'))
    // tldraw draws its shapes in the frames after it mounts.
    track(drawn.then(() => frames(500)))
  }

  // ── Boot ───────────────────────────────────────────────────────────────
  const boot = () => {
    wireToggles()
    const type = doc.body?.dataset.kit
    const data = readData()
    try {
      if (type === 'doc') bootDoc()
      else if (type === 'data' && data) bootData(data)
      else if (type === 'sheet' && data) {
        const host = doc.querySelector('[data-kit-sheet]')
        if (host && data.table) track(bootTable(data, host))
        else if (host)
          // Univer draws on a canvas in the frames after it mounts.
          track(
            runAdapters(
              'sheet',
              {
                univer: () => bootUniverSheet(data, host),
                kit: () => bootSheet(data, host),
              },
              skippedHere('sheet'),
            ).then(() => frames(400)),
          )
      } else if (type === 'slides' && data)
        track(
          runAdapters('slides', {
            reveal: () => bootReveal(data),
            kit: () => bootSlides(data),
          }).then(() => frames(150)),
        )
      else if (type === 'form' && data) bootForm(data)
      else if (type === 'whiteboard' && data) bootBoard(data)
    } catch (e) {
      root.console?.error?.('kit:', e)
    }
    // The pages the harness renders say when they are drawn; an employee's own page says it itself (kit.ready()).
    if (type) {
      track(runtimeReady())
      void readyWhenSettled()
    }
  }
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', boot)
  else boot()
})(typeof window !== 'undefined' ? window : globalThis)
