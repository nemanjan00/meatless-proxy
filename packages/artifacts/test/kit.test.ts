import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'
import { kitAsset, KIT_DIR, KIT_FILES, prepareTemplate } from '../src/index.ts'

const KIT = join(import.meta.dirname, '..', 'kit')

/** kit.js run the way a browser would, in a context of its own (no document: the pure helpers only). */
function loadKit() {
  const ctx = vm.createContext({ TextEncoder, console })
  vm.runInContext(readFileSync(join(KIT, 'kit.js'), 'utf8'), ctx)
  return (ctx as unknown as { kit: any }).kit
}

describe('the kit’s files', () => {
  it('serves the kit, the fonts, ECharts and the licenses with their types; nothing else', () => {
    expect(KIT_DIR).toBe('_kit')
    for (const [name, mime] of [
      ['kit.css', 'text/css; charset=utf-8'],
      ['kit.js', 'text/javascript; charset=utf-8'],
      ['sdk.js', 'text/javascript; charset=utf-8'],
      ['echarts.js', 'text/javascript; charset=utf-8'],
      ['inter.woff2', 'font/woff2'],
      ['inter-latin-ext.woff2', 'font/woff2'],
      ['mono.woff2', 'font/woff2'],
      ['LICENSES.txt', 'text/plain; charset=utf-8'],
    ] as const) {
      const a = kitAsset(name)
      expect(a, name).not.toBeNull()
      expect(a!.mime).toBe(mime)
      expect(a!.bytes.length).toBeGreaterThan(100)
    }
    // woff2 files start with wOF2.
    expect(new TextDecoder().decode(kitAsset('inter.woff2')!.bytes.slice(0, 4))).toBe('wOF2')
    expect(KIT_FILES).toContain('sdk.js')
    for (const bad of [
      '../package.json',
      '../../src/kit.ts',
      'kit.css/../../package.json',
      'nope.js',
      '',
      '/etc/passwd',
      'constructor',
      '__proto__',
    ])
      expect(kitAsset(bad), bad).toBeNull()
  })

  it('names the bundled assets’ licenses', () => {
    const text = new TextDecoder().decode(kitAsset('LICENSES.txt')!.bytes)
    expect(text).toContain('SIL Open Font License')
    expect(text).toContain('Apache ECharts')
    expect(text).toMatch(/Apache License/)
    for (const lib of ['Univer', 'SheetJS', 'AG Grid', 'reveal.js', 'tldraw', 'React']) expect(text).toContain(lib)
  })

  it('serves the libraries the types load (each its own file) and tldraw’s assets, never outside them', () => {
    for (const [name, mime] of [
      ['xlsx.js', 'text/javascript; charset=utf-8'],
      ['ag-grid.js', 'text/javascript; charset=utf-8'],
      ['reveal.js', 'text/javascript; charset=utf-8'],
      ['reveal.css', 'text/css; charset=utf-8'],
      ['host.js', 'text/javascript; charset=utf-8'],
      ['tldraw/fonts/IBMPlexSans-Medium.woff2', 'font/woff2'],
      ['tldraw/icons/icon/0_merged.svg', 'image/svg+xml'],
      ['tldraw/translations/en.json', 'application/json; charset=utf-8'],
    ] as const) {
      const a = kitAsset(name)
      expect(a, name).not.toBeNull()
      expect(a!.mime).toBe(mime)
    }
    for (const bad of [
      'tldraw/../package.json',
      'tldraw/fonts/../../package.json',
      'tldraw/LICENSE.md',
      'tldraw/selfHosted.js',
      'chunks/../../src/kit.ts',
      'chunks/',
      'tldraw/fonts/x.exe',
    ])
      expect(kitAsset(bad), bad).toBeNull()
  })

  it('has light and dark tokens, the three-state theme switch and the fonts', () => {
    const css = new TextDecoder().decode(kitAsset('kit.css')!.bytes)
    expect(css).toMatch(/:root \{[^}]*--bg: #ffffff;/)
    expect(css).toMatch(/@media \(prefers-color-scheme: dark\) \{\s*:root:not\(\[data-theme=["']light["']\]\) \{/)
    expect(css).toMatch(/:root\[data-theme=["']dark["']\] \{[^}]*--bg: #08090a;/)
    expect(css).toMatch(/url\(["']inter.woff2["']\)/)
    expect(css).toMatch(/url\(["']mono.woff2["']\)/)
    for (const cls of [
      '.kit-page',
      '.kit-card',
      '.kit-stat',
      '.kit-callout',
      '.kit-badge',
      '.kit-table',
      '.kit-slide',
      '.kit-sheet',
    ])
      expect(css, cls).toContain(cls)
    // Phones: no horizontal page scroll.
    expect(css).toContain('overflow-x: hidden')
  })
})

describe('kit.js sheet helpers', () => {
  const kit = loadKit()
  const s = kit._sheet

  it('reads numbers the way people write them', () => {
    expect(s.parseNumber('1,234.5')).toBe(1234.5)
    expect(s.parseNumber('$1,200')).toBe(1200)
    expect(s.parseNumber('12%')).toBeCloseTo(0.12)
    expect(s.parseNumber('(40)')).toBe(-40)
    expect(s.parseNumber('-€ 9')).toBe(-9)
    expect(s.parseNumber('12abc')).toBeNaN()
    expect(s.parseNumber('1,23')).toBeNaN()
    expect(s.parseNumber('')).toBeNaN()
  })

  it('sorts numbers by value and text naturally, blanks last both ways, stably', () => {
    const rows = [
      ['b', '10'],
      ['a', '9'],
      ['c', ''],
      ['d', '100'],
      ['e', '9'],
    ]
    expect(s.sortRows(rows, 1, 'asc', 'number').map((r: string[]) => r[0])).toEqual(['a', 'e', 'b', 'd', 'c'])
    expect(s.sortRows(rows, 1, 'desc', 'number').map((r: string[]) => r[0])).toEqual(['d', 'b', 'a', 'e', 'c'])
    expect(s.sortRows([['item 10'], ['item 9'], ['Item 1']], 0, 'asc', 'text').map((r: string[]) => r[0])).toEqual([
      'Item 1',
      'item 9',
      'item 10',
    ])
    expect(s.sortRows([['2026-03-01'], ['2025-12-31']], 0, 'asc', 'date').map((r: string[]) => r[0])).toEqual([
      '2025-12-31',
      '2026-03-01',
    ])
  })

  it('filters with comparisons, ranges, exact and negated text', () => {
    expect(s.matchFilter('15', 'number', '>10')).toBe(true)
    expect(s.matchFilter('5', 'number', '>10')).toBe(false)
    expect(s.matchFilter('$1,500', 'currency', '>=1500')).toBe(true)
    expect(s.matchFilter('12', 'number', '10..20')).toBe(true)
    expect(s.matchFilter('21', 'number', '10..20')).toBe(false)
    expect(s.matchFilter('', 'number', '<5')).toBe(false)
    expect(s.matchFilter('3', 'number', '!=3')).toBe(false)
    expect(s.matchFilter('2026-10-05', 'date', '>2026-10-01')).toBe(true)
    expect(s.matchFilter('North', 'text', 'nor')).toBe(true)
    expect(s.matchFilter('North', 'text', '=north')).toBe(true)
    expect(s.matchFilter('Northeast', 'text', '=north')).toBe(false)
    expect(s.matchFilter('North', 'text', '!nor')).toBe(false)
    const cols = [{ type: 'text' }, { type: 'number' }]
    const rows = [
      ['Ana', '12'],
      ['Bo', '3'],
      ['Cy', '40'],
    ]
    expect(s.filterRows(rows, cols, { 1: '>10' }, '').map((r: string[]) => r[0])).toEqual(['Ana', 'Cy'])
    expect(s.filterRows(rows, cols, {}, 'bo').map((r: string[]) => r[0])).toEqual(['Bo'])
  })

  it('sums numbers and counts text in the footer', () => {
    expect(s.columnStats(['1', '2', '', 'x', '$3'], 'number')).toEqual({ count: 3, sum: 6, avg: 2, min: 1, max: 3 })
    expect(s.columnStats(['a', 'b', 'a', ''], 'text')).toEqual({ count: 3, distinct: 2 })
    expect(s.columnStats([], 'number')).toEqual({ count: 0 })
  })

  it('writes CSV that quotes what needs quoting', () => {
    expect(
      s.toCsv(
        ['a', 'b'],
        [
          ['x, y', 'say "hi"'],
          ['line\nbreak', 3],
          [null, ' pad'],
        ],
      ),
    ).toBe('a,b\r\n"x, y","say ""hi"""\r\n"line\nbreak",3\r\n," pad"')
  })

  it('evaluates formulas: refs, ranges, functions, IF, text, errors and cycles', () => {
    const grid = [
      ['10', '2', '=A1*B1'],
      ['20', '3', '=A2*B2'],
      ['', 'x', '=SUM(C1:C2)'],
      ['=A4', '=B5', '=1/0'],
      ['5', '=B4', '=ROUND(10/3, 2)'],
    ]
    const ev = s.createEvaluator(grid)
    expect(ev.value(0, 2)).toBe(20)
    expect(ev.value(2, 2)).toBe(80)
    expect(ev.value(3, 0)).toEqual({ error: '#CYCLE!' })
    expect(ev.value(3, 1)).toEqual({ error: '#CYCLE!' })
    expect(ev.value(3, 2)).toEqual({ error: '#DIV/0!' })
    expect(ev.value(4, 2)).toBe(3.33)
    expect(s.evaluate('=AVERAGE(A1:A2)', [['4'], ['8']])).toBe(6)
    expect(s.evaluate('=AVG(A1:A2)+MAX(A1:A2)-MIN(A1:A2)', [['4'], ['8']])).toBe(10)
    expect(s.evaluate('=COUNT(A1:A3)&"/"&COUNTA(A1:A3)', [['4'], ['x'], ['']])).toBe('1/2')
    expect(s.evaluate('=IF(A1>5,"big","small")', [['7']])).toBe('big')
    expect(s.evaluate('=IF(AND(A1>5, NOT(A1>8)), UPPER("ok"), LOWER("NO"))', [['7']])).toBe('OK')
    expect(s.evaluate('=OR(FALSE, A1=7)', [['7']])).toBe(true)
    expect(s.evaluate('=LEN(CONCAT("ab", "c"))')).toBe(3)
    expect(s.evaluate('=ABS(-2)^3 + 50%')).toBe(8.5)
    expect(s.evaluate('=-A1*2', [['$1,000']])).toBe(-2000)
    expect(s.evaluate('=NOPE(1)')).toEqual({ error: '#NAME?' })
    expect(s.evaluate('=A1+1', [['abc']])).toEqual({ error: '#VALUE!' })
    expect(s.evaluate('=Z99')).toEqual({ error: '#REF!' })
    expect(s.evaluate('=(1+')).toEqual({ error: '#ERROR!' })
    expect(s.evaluate('="unterminated')).toEqual({ error: '#ERROR!' })
    expect(s.evaluate('=SUM(A1:A2)', [['=1/0'], ['2']])).toEqual({ error: '#DIV/0!' })
  })

  it('moves formula references for .xlsx, leaving strings alone', () => {
    expect(s.shiftRefs('SUM(A1:B2)*$C$3&"A1"', 1)).toBe('SUM(A2:B3)*$C$4&"A1"')
    expect(s.colLetters(0)).toBe('A')
    expect(s.colLetters(25)).toBe('Z')
    expect(s.colLetters(26)).toBe('AA')
  })

  it('writes an .xlsx: a zip with the workbook parts, numbers as numbers, formulas with their values', () => {
    const bytes: Uint8Array = s.toXlsx(
      ['Name', 'Hours'],
      [
        ['Ana', '6'],
        ['Bo <&>', 4],
        ['Total', '=SUM(B1:B2)'],
      ],
      {
        name: 'Hours',
        values: (r: number, c: number) => (r === 2 && c === 1 ? 10 : ''),
      },
    )
    const files = unzip(bytes)
    expect(Object.keys(files).sort()).toEqual([
      '[Content_Types].xml',
      '_rels/.rels',
      'xl/_rels/workbook.xml.rels',
      'xl/styles.xml',
      'xl/workbook.xml',
      'xl/worksheets/sheet1.xml',
    ])
    const sheet = files['xl/worksheets/sheet1.xml']!
    expect(sheet).toContain('<c r="B2"><v>6</v></c>')
    expect(sheet).toContain('Bo &lt;&amp;&gt;')
    expect(sheet).toContain('<c r="B4"><f>SUM(B2:B3)</f><v>10</v></c>')
    expect(files['xl/workbook.xml']).toContain('name="Hours"')
  })

  it('picks a page’s adapter: the library first, the next one when it failed, the kit’s own last', () => {
    const { pick, ADAPTERS } = kit._adapters
    expect(ADAPTERS.sheet).toEqual(['univer', 'kit'])
    expect(pick('sheet')).toBe('univer')
    expect(pick('sheet', ['univer'])).toBe('kit')
    expect(pick('table')).toBe('ag-grid')
    expect(pick('slides', ['reveal'])).toBe('kit')
    expect(pick('xlsx')).toBe('sheetjs')
    expect(pick('whiteboard', ['tldraw'])).toBeNull()
    expect(pick('doc')).toBe('kit')
  })

  it('draws a sheet with the kit’s grid on a touch-first screen (Univer’s canvas takes the finger: nothing scrolled)', () => {
    const { pick, skipped } = kit._adapters
    expect(skipped('sheet', true)).toEqual(['univer'])
    expect(pick('sheet', skipped('sheet', true))).toBe('kit')
    expect(skipped('sheet', false)).toEqual([])
    expect(pick('sheet', skipped('sheet', false))).toBe('univer')
    // Only sheets: tables (AG Grid) and slides (reveal.js) scroll and swipe on a phone.
    expect(skipped('table', true)).toEqual([])
    expect(skipped('slides', true)).toEqual([])
  })

  it('falls back when an adapter throws or rejects, and says which one drew the page', async () => {
    const tried: string[] = []
    const r = await kit._adapters.run('sheet', {
      univer: () => {
        tried.push('univer')
        return Promise.reject(new Error('univer.js did not load'))
      },
      kit: () => {
        tried.push('kit')
        return 'grid'
      },
    })
    expect(tried).toEqual(['univer', 'kit'])
    expect(r).toMatchObject({ adapter: 'kit', result: 'grid', failed: ['univer'] })
    const thrown = await kit._adapters.run('slides', {
      reveal: () => {
        throw new Error('boom')
      },
      kit: () => 'deck',
    })
    expect(thrown.adapter).toBe('kit')
    expect((await kit._adapters.run('table', { 'ag-grid': () => 'grid', kit: () => 'html' })).adapter).toBe('ag-grid')
    await expect(kit._adapters.run('whiteboard', { tldraw: () => Promise.reject(new Error('no')) })).rejects.toThrow(
      /nothing could draw this whiteboard/,
    )
  })

  it('round-trips a sheet through .xlsx: SheetJS writes it (formulas with values), the harness reads it back', () => {
    const X = createRequire(import.meta.url)('xlsx')
    const header = ['Team', 'Budget', 'Spent', 'Left']
    const rows = [
      ['Design', 12000, '8400', '=B1-C1'],
      ['Ops', 9000, 4100, '=B2-C2'],
      ['Total', '=SUM(B1:B2)', '=SUM(C1:C2)', '=D1+D2'],
    ]
    const ev = kit._sheet.createEvaluator(rows)
    const bytes = kit._sheet.toXlsxWith(X, header, rows, { name: 'Q3 budget', values: (r: number, c: number) => ev.value(r, c) })
    // The cached values are there for apps that don't recalculate.
    const wb = X.read(bytes, { type: 'array', cellFormula: true })
    const ws = wb.Sheets['Q3 budget']
    expect(ws.D2).toMatchObject({ f: 'B2-C2', v: 3600 })
    expect(ws.B4).toMatchObject({ f: 'SUM(B2:B3)', v: 21000 })
    expect(ws.C2).toMatchObject({ t: 'n', v: 8400 })
    const back = JSON.parse(
      new TextDecoder().decode(prepareTemplate('sheet', { content: bytes, fileName: 'q3.xlsx' }).files[0]!.bytes),
    )
    expect(back.columns.map((c: { label: string }) => c.label)).toEqual(header)
    expect(back.rows).toEqual([
      ['Design', 12000, 8400, '=B1-C1'],
      ['Ops', 9000, 4100, '=B2-C2'],
      ['Total', '=SUM(B1:B2)', '=SUM(C1:C2)', '=D1+D2'],
    ])
  })

  it('formats numbers', () => {
    expect(kit.format.number(1234.5)).toMatch(/1,234\.5/)
    expect(kit.format.number(0.125, 'percent')).toBe('12.5%')
    expect(kit.format.number(1200, 'currency:EUR')).toMatch(/€1,200/)
  })
})

/** The files of a stored zip, checking every CRC. */
function unzip(bytes: Uint8Array): Record<string, string> {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const kit = loadKit()
  const out: Record<string, string> = {}
  let p = 0
  while (dv.getUint32(p, true) === 0x04034b50) {
    expect(dv.getUint16(p + 8, true)).toBe(0) // stored
    const crc = dv.getUint32(p + 14, true)
    const size = dv.getUint32(p + 18, true)
    const nameLen = dv.getUint16(p + 26, true)
    const name = new TextDecoder().decode(bytes.slice(p + 30, p + 30 + nameLen))
    const data = bytes.slice(p + 30 + nameLen, p + 30 + nameLen + size)
    expect(kit._sheet.crc32(data)).toBe(crc)
    out[name] = new TextDecoder().decode(data)
    p += 30 + nameLen + size
  }
  expect(dv.getUint32(p, true)).toBe(0x02014b50) // the central directory follows
  return out
}

// ── sdk.js ──────────────────────────────────────────────────────────────────

interface FakePage {
  vegan: any
  sent: { m: any; origin: string }[]
  fetches: { url: string; body: any }[]
  /** A message to the page, from `source` (the parent by default). */
  deliver(data: unknown, source?: unknown): void
  parent: unknown
}

function loadSdk(o: { framed?: boolean; src?: string; fetch?: (url: string, body: any) => unknown } = {}): FakePage {
  const sent: { m: any; origin: string }[] = []
  const fetches: { url: string; body: any }[] = []
  const listeners: ((e: unknown) => void)[] = []
  const parent = { postMessage: (m: unknown, origin: string) => sent.push({ m: structuredClone(m), origin }) }
  const sandbox: Record<string, unknown> = {
    URL,
    TextEncoder,
    Uint8Array,
    Blob,
    btoa,
    atob,
    crypto,
    console,
    // Time runs 100× faster here: the hello's 1500 ms is 15 ms.
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, Math.ceil((ms ?? 0) / 100)),
    clearTimeout,
    addEventListener: (type: string, fn: (e: unknown) => void) => type === 'message' && listeners.push(fn),
    dispatchEvent: () => true,
    CustomEvent: class {
      constructor(
        public type: string,
        public init: unknown,
      ) {}
    },
    document: o.src ? { currentScript: { src: o.src }, documentElement: { dataset: {} } } : undefined,
    fetch: o.fetch
      ? async (url: string, init: { body: string }) => {
          const body = JSON.parse(init.body)
          fetches.push({ url, body })
          const r = o.fetch!(url, body) as { status?: number; json: unknown }
          return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, text: async () => JSON.stringify(r.json) }
        }
      : undefined,
  }
  const ctx = vm.createContext(sandbox)
  sandbox.window = ctx
  sandbox.parent = o.framed === false ? ctx : parent
  vm.runInContext(readFileSync(join(KIT, 'sdk.js'), 'utf8'), ctx)
  return {
    vegan: (ctx as unknown as { vegan: unknown }).vegan,
    sent,
    fetches,
    parent,
    deliver: (data, source = parent) => {
      for (const fn of listeners) fn({ data, source })
    },
  }
}

const tick = () => new Promise((r) => setTimeout(r, 5))
const HELLO = {
  artifact: { id: 'art_1', title: 'Lunch', version: 2 },
  capabilities: { db: {}, viewer: {} },
  viewer: { id: 'con_ana', name: 'Ana' },
}

describe('sdk.js', () => {
  it('says hello to the frame’s host, and talks to it only: replies by id, from the parent window', async () => {
    const p = loadSdk()
    expect(p.sent).toHaveLength(1)
    const hello = p.sent[0]!
    expect(hello.origin).toBe('*')
    expect(hello.m).toMatchObject({ vegan: 1, op: 'hello', args: {} })
    expect(typeof hello.m.id).toBe('string')
    expect(hello.m.id.length).toBeLessThanOrEqual(64)
    // Someone else's window can't answer for the host.
    p.deliver({ vegan: 1, id: hello.m.id, ok: true, result: { ...HELLO, capabilities: { files: {} } } }, { postMessage() {} })
    // Nor a message of another protocol, or a reply to nothing.
    p.deliver({ vegan: 2, id: hello.m.id, ok: true, result: {} })
    p.deliver({ vegan: 1, id: 'nope', ok: true, result: {} })
    p.deliver({ vegan: 1, id: hello.m.id, ok: true, result: HELLO })
    await expect(p.vegan.ready).resolves.toEqual(HELLO)
    expect(p.vegan.transport).toBe('bridge')
    expect(p.vegan.use('viewer')).toMatchObject({ id: 'con_ana', name: 'Ana' })

    const db = p.vegan.use('db')
    const got = db.get('orders', 'o1')
    await tick()
    const call = p.sent[1]!.m
    expect(call).toMatchObject({ vegan: 1, op: 'db.get', args: { collection: 'orders', id: 'o1' } })
    expect(call.id).not.toBe(hello.m.id)
    p.deliver({ vegan: 1, id: call.id, ok: false, error: { code: 'not_found', message: 'no such document' } })
    await expect(got).rejects.toMatchObject({ code: 'not_found', message: 'no such document' })

    const set = db.set('orders', null, { dish: 'Soup' }, { ifVersion: 3 })
    await tick()
    expect(p.sent[2]!.m).toMatchObject({ op: 'db.set', args: { collection: 'orders', value: { dish: 'Soup' }, ifVersion: 3 } })
    expect(p.sent[2]!.m.args).not.toHaveProperty('id')
    p.deliver({ vegan: 1, id: p.sent[2]!.m.id, ok: true, result: { id: 'd1', value: { dish: 'Soup' } } })
    await expect(set).resolves.toMatchObject({ id: 'd1' })
  })

  it('refuses what the artifact did not declare, and checks sizes and names before sending', async () => {
    const p = loadSdk()
    p.deliver({ vegan: 1, id: p.sent[0]!.m.id, ok: true, result: HELLO })
    await p.vegan.ready
    expect(() => p.vegan.use('files')).toThrow(/did not declare the files capability/)
    expect(() => p.vegan.use('camera')).toThrow(/no capability camera/)
    const db = p.vegan.use('db')
    await expect(db.set('orders', 'a', { big: 'x'.repeat(70_000) })).rejects.toMatchObject({ code: 'limit' })
    await expect(db.set('../x', 'a', {})).rejects.toMatchObject({ code: 'validation' })
    await expect(db.set('orders', 'a', ['not', 'an', 'object'])).rejects.toMatchObject({ code: 'validation' })
    expect(p.sent).toHaveLength(1) // nothing went out
  })

  it('answers the host’s snapshot request, and starts from the state it hands back', async () => {
    const p = loadSdk()
    p.vegan.hot.snapshot(() => ({ slide: 4 }))
    p.deliver({ vegan: 1, id: p.sent[0]!.m.id, ok: true, result: HELLO })
    const started: unknown[] = []
    p.vegan.hot.ready((d: unknown) => started.push(d))
    p.deliver({ vegan: 1, event: 'hot.data', data: { slide: 2 } })
    await tick()
    expect(started).toEqual([{ slide: 2 }])
    p.deliver({ vegan: 1, event: 'hot.snapshot', id: 'snap1' })
    expect(p.sent.at(-1)!.m).toEqual({ vegan: 1, id: 'snap1', op: 'hot.snapshot', args: { data: { slide: 4 } } })
  })

  it('falls back to its own path when no host answers (a personal link, a new tab)', async () => {
    const p = loadSdk({
      src: 'https://artifacts.example.com/__mp_preview/artifacts/v/tok.sig/_kit/sdk.js',
      fetch: (_url, body) => (body.op === 'hello' ? { json: { result: HELLO } } : { json: { result: { docs: [] } } }),
    })
    await expect(p.vegan.ready).resolves.toEqual(HELLO)
    expect(p.vegan.transport).toBe('path')
    expect(p.fetches[0]).toEqual({
      url: 'https://artifacts.example.com/__mp_preview/artifacts/v/tok.sig/_mp/rpc',
      body: { op: 'hello', args: {} },
    })
    await expect(p.vegan.use('db').list('orders')).resolves.toEqual([])
    expect(p.fetches[1]!.body).toEqual({ op: 'db.query', args: { collection: 'orders' } })
  })

  it('without a host or a path, says to open it from vegan', async () => {
    const p = loadSdk({ framed: false })
    expect(p.sent).toHaveLength(0)
    await expect(p.vegan.ready).rejects.toThrow(/opened from vegan/)
    await expect(p.vegan.use('db').get('x', 'y')).rejects.toThrow(/opened from vegan/)
  })

  it('a server error over the path keeps its code', async () => {
    const p = loadSdk({
      framed: false,
      src: 'https://artifacts.example.com/__mp_preview/artifacts/v/tok.sig/_kit/sdk.js',
      fetch: (_url, body) =>
        body.op === 'hello'
          ? { json: { result: HELLO } }
          : { status: 403, json: { error: { code: 'denied', message: 'the orders collection is read-only' } } },
    })
    await p.vegan.ready
    await expect(p.vegan.use('db').set('orders', 'a', { x: 1 })).rejects.toMatchObject({
      code: 'denied',
      message: 'the orders collection is read-only',
    })
  })
})
