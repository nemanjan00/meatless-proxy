import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import {
  ARTIFACT_GUIDE,
  checkAgainstSchema,
  inferColumnType,
  isWholeDocument,
  parseSlides,
  prepareTemplate,
  renderTemplatePage,
  rendersPage,
  templateType,
  wrapHtmlPage,
} from '../src/index.ts'

const ctx = (o: Record<string, unknown> = {}) => ({
  title: 'Q3 <report>',
  kitBase: '_kit/',
  entryName: 'x',
  author: 'Billing Bot',
  date: '2026-12-08T10:00:00Z',
  version: 2,
  ...o,
})
const text = (b: Uint8Array) => new TextDecoder().decode(b)
const prep = (type: Parameters<typeof prepareTemplate>[0], content: unknown, options?: Record<string, unknown>) => {
  const p = prepareTemplate(type, { content, ...(options ? { options } : {}) })
  return { ...p, source: text(p.files[0]!.bytes) }
}

/** Every <script> of a page: only the kit's files, and inert JSON. */
function checkScripts(html: string, opts: { sdk: boolean }) {
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)]
  for (const [, attrs, body] of scripts) {
    if (/type="application\/json"/.test(attrs!)) {
      expect(body).not.toMatch(/<\/?script/i)
      expect(body).not.toContain('<')
      continue
    }
    expect(attrs).toMatch(/src="_kit\/(kit|sdk)\.js"/)
    expect(body).toBe('')
  }
  expect(html).toContain('<link rel="stylesheet" href="_kit/kit.css">')
  expect(html.includes('src="_kit/sdk.js"')).toBe(opts.sdk)
  // No inline handlers.
  expect(html).not.toMatch(/<[^>]*\son[a-z]+=/i)
}

/** The page's JSON data, parsed back. */
const dataOf = (html: string) =>
  JSON.parse(/<script type="application\/json" id="vegan-data">([\s\S]*?)<\/script>/.exec(html)![1]!)

describe('artifact types', () => {
  it('knows the types and their other names', () => {
    expect(templateType('Dashboard')).toBe('data')
    expect(templateType('document')).toBe('doc')
    expect(templateType('deck')).toBe('slides')
    expect(templateType('sheet')).toBe('sheet')
    expect(templateType('whiteboard')).toBe('whiteboard')
    expect(templateType('canvas')).toBe('whiteboard')
    expect(templateType('poster')).toBeNull()
    expect(rendersPage('whiteboard', 'board.json')).toBe(true)
    expect(rendersPage('file', 'export.csv')).toBe(true)
    expect(rendersPage('file', 'chart.png')).toBe(false)
    expect(rendersPage('html', 'index.html')).toBe(false)
  })

  it('a doc: title once, byline, lede, contents, callouts, tables in a scroll box, escaped HTML', () => {
    const md = [
      '# Q3 <report>',
      '',
      '## Summary <b>bold</b>',
      'Text with <script>alert(1)</script> and [x](javascript:alert(1)).',
      '',
      '> [!WARNING]',
      '> Careful.',
      '',
      '## Numbers',
      '| a | b |',
      '|---|---|',
      '| 1 | 2 |',
      '',
      '### Detail',
      '## Summary <b>bold</b>',
    ].join('\n')
    const p = prep('doc', md)
    expect(p).toMatchObject({ kind: 'doc', entry: 'index.md' })
    expect(p.capabilities).toBeUndefined()
    const html = renderTemplatePage('doc', p.source, ctx({ description: 'What changed & why' }))
    checkScripts(html, { sdk: false })
    expect(html).toContain('<title>Q3 &lt;report&gt;</title>')
    expect(html.match(/<h1>/g)).toHaveLength(1) // the leading # heading repeated the title
    expect(html).toContain('<p class="kit-lede">What changed &amp; why</p>')
    expect(html).toContain('<span>Billing Bot</span>')
    expect(html).toContain('8 December 2026')
    expect(html).toContain('Version 2')
    expect(html).toContain('class="kit-toc"')
    expect(html).toContain('href="#summary-b-bold-b"')
    expect(html).toContain('id="summary-b-bold-b-2"') // unique ids
    expect(html).toContain('class="kit-callout kit-warning"')
    expect(html).toContain('<div class="kit-scroll"><table>')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).not.toContain('javascript:')
    expect(html).toContain('data-kit="doc"')
  })

  it('a short doc has no table of contents', () => {
    const html = renderTemplatePage('markdown', 'Just a note.', ctx())
    expect(html).not.toContain('kit-toc')
    expect(html).toContain('kit-narrow')
  })

  it('data: stats with deltas and sources, charts as data for kit.js, tables, escaped', () => {
    const spec = {
      subtitle: 'Acme <support>',
      stats: [
        { id: 'closed', label: 'Closed', value: 1284, delta: 0.12, deltaFormat: 'percent', source: 'Helpdesk <export>' },
        { label: 'Reply', value: 14, unit: 'min', delta: '−3 min', tone: 'good' },
        { label: 'Refunds', value: 23, delta: 5, tone: 'bad', source: { label: 'Ledger', url: 'https://example.com/ledger' } },
      ],
      charts: [{ id: 'w', title: 'Per week', type: 'bar', labels: ['W1', 'W2'], series: [{ name: 'Closed', values: [1, 2] }] }],
      tables: [{ id: 't', title: 'Teams', rows: [{ Team: 'Billing</td><script>', Open: 12 }] }],
      sections: [{ title: 'Notes', markdown: 'Some **notes** <img src=x onerror=alert(1)>' }],
    }
    const p = prep('data', spec)
    expect(p).toMatchObject({ kind: 'data', entry: 'data.json' })
    expect(p.capabilities).toBeUndefined()
    const html = renderTemplatePage('data', p.source, ctx())
    checkScripts(html, { sdk: false })
    expect(html).toContain('data-kit-stat="closed"')
    expect(html).toContain('1,284')
    expect(html).toContain('<span class="kit-delta kit-good"><span aria-hidden="true">↑</span>+12%</span>')
    expect(html).toContain('<span class="kit-delta kit-good"><span aria-hidden="true">↓</span>−3 min</span>')
    expect(html).toContain('kit-delta kit-bad')
    expect(html).toContain('Source: Helpdesk &lt;export&gt;')
    expect(html).toContain('href="https://example.com/ledger" target="_blank" rel="noopener noreferrer"')
    expect(html).toContain('data-kit-chart="0"')
    expect(html).toContain('Billing&lt;/td&gt;&lt;script&gt;')
    expect(html).toContain('<td class="kit-n">12</td>')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(dataOf(html).charts[0]).toMatchObject({ id: 'w', type: 'bar', labels: ['W1', 'W2'] })
  })

  it('data with live numbers declares a read-only data collection', () => {
    const p = prep('data', { stats: [{ id: 'a', label: 'A', value: 1 }] }, { live: true })
    expect(p.capabilities).toEqual({ db: { collections: { data: { readOnly: true } } } })
    const html = renderTemplatePage('data', p.source, ctx({ capabilities: p.capabilities }))
    checkScripts(html, { sdk: true })
    expect(dataOf(html).live).toBe(true)
  })

  it('data specs are checked, with errors that say where', () => {
    const bad = (spec: unknown, msg: RegExp) => expect(() => prepareTemplate('data', { content: spec })).toThrow(msg)
    bad('{nope', /JSON/)
    bad({}, /needs panels, stats, charts, tables or sections/)
    bad({ stats: [{ label: 'A' }] }, /stats\[0\]\.value/)
    bad({ charts: [{ title: 'C', type: 'radar', labels: [], series: [] }] }, /charts\[0\]\.type is one of/)
    bad({ charts: [{ title: 'C', labels: ['a', 'b'], series: [{ name: 'S', values: [1] }] }] }, /1 values for 2 labels/)
    bad({ charts: [{ title: 'C', labels: ['a'], series: [{ name: 'S', values: ['1'] }] }] }, /values\[0\] is a number/)
    bad({ charts: [{ title: 'C', type: 'pie', labels: ['a'], series: [{ values: [1] }, { values: [2] }] }] }, /one series/)
    bad({ stats: [{ label: 'A', value: 1, source: { url: 'javascript:alert(1)' } }] }, /http\(s\) link/)
    bad({ tables: [{ rows: [[1, 2]] }] }, /columns is required/)
  })

  it('a sheet from CSV: column keys and types, the data for kit.js, the first rows as HTML', () => {
    const csv =
      'Name,Hours,Rate,Share,Start,Active\nAna,6,"$1,200",10%,2026-10-01,yes\nBo <b>,4,$90,5%,2026-10-02,no\nTotal,=SUM(B1:B2),,,,'
    const p = prepareTemplate('sheet', { content: csv, fileName: 'hours.csv', options: { key: 'Name' } })
    expect(p).toMatchObject({ kind: 'sheet', entry: 'sheet.json' })
    const sheet = JSON.parse(text(p.files[0]!.bytes))
    expect(sheet.columns).toEqual([
      { key: 'name', label: 'Name', type: 'text' },
      { key: 'hours', label: 'Hours', type: 'number' },
      { key: 'rate', label: 'Rate', type: 'currency' },
      { key: 'share', label: 'Share', type: 'percent' },
      { key: 'start', label: 'Start', type: 'date' },
      { key: 'active', label: 'Active', type: 'boolean' },
    ])
    expect(sheet.key).toBe('name')
    expect(sheet.rows[2]).toEqual(['Total', '=SUM(B1:B2)', '', '', '', ''])
    const html = renderTemplatePage('sheet', text(p.files[0]!.bytes), ctx())
    checkScripts(html, { sdk: false })
    expect(html).toContain('Bo &lt;b&gt;')
    expect(dataOf(html).rows[1][0]).toBe('Bo <b>')
    expect(html).toContain('3 rows · 6 columns')
  })

  it('an editable sheet declares its cells collection and who is viewing', () => {
    const p = prepareTemplate('sheet', { content: [{ a: 1 }, { a: 2 }], options: { editable: true } })
    expect(p.capabilities).toEqual({ db: { collections: { cells: {} } }, viewer: {} })
    expect(JSON.parse(text(p.files[0]!.bytes)).editable).toBe(true)
  })

  it('sheets from JSON rows, lists, or { columns, rows }; a spreadsheet file only by its bytes', () => {
    const cols = (content: unknown) => JSON.parse(text(prepareTemplate('sheet', { content }).files[0]!.bytes))
    expect(
      cols([
        ['A', 'B'],
        [1, 'x'],
      ]).rows,
    ).toEqual([[1, 'x']])
    expect(cols({ columns: [{ key: 'n', label: 'Name' }], rows: [{ n: 'Ana' }] })).toMatchObject({
      columns: [{ label: 'Name' }],
      rows: [['Ana']],
    })
    expect(cols('[{"x": 1, "y": 2}, {"x": 3}]').rows).toEqual([
      [1, 2],
      [3, null],
    ])
    expect(cols('a\tb\n1\t2').columns.map((c: { key: string }) => c.key)).toEqual(['a', 'b'])
    expect(() => prepareTemplate('sheet', { content: 'xx', fileName: 'book.xlsx' })).toThrow(/published by its path/)
    expect(() => prepareTemplate('sheet', { content: '' })).toThrow(/needs content/)
    expect(() => prepareTemplate('sheet', { content: [1, 2] })).toThrow(/all objects, or all lists/)
    expect(() => prepareTemplate('sheet', { content: 'a\n1', options: { key: 'zzz' } })).toThrow(/not a column/)
    expect(() => prepareTemplate('sheet', { content: 'a\n1', options: { columns: [{ key: 'a', type: 'money' }] } })).toThrow(
      /type is one of/,
    )
  })

  it('infers column types, ignoring blanks and formulas', () => {
    expect(inferColumnType(['1', '2.5', '', null, '=A1'])).toBe('number')
    expect(inferColumnType(['€5', '€6'])).toBe('currency')
    expect(inferColumnType(['10%', ' 5% '])).toBe('percent')
    expect(inferColumnType(['2026-01-01', '2026-02-01T10:00:00Z'])).toBe('date')
    expect(inferColumnType(['yes', 'No', true])).toBe('boolean')
    expect(inferColumnType(['1', 'two'])).toBe('text')
    expect(inferColumnType(['', null])).toBe('text')
  })

  it('a CSV file renders as a read-only sheet with its download', () => {
    const html = renderTemplatePage(
      'file',
      'a,b\n1,<x>',
      ctx({ entryName: 'data/export.csv', downloadHref: 'export.csv?download=1' }),
    )
    checkScripts(html, { sdk: false })
    expect(html).toContain('&lt;x&gt;')
    expect(html).toContain('href="export.csv?download=1"')
    expect(dataOf(html).editable).toBeUndefined()
  })

  it('slides: split on --- outside code, notes, front matter for the aspect', () => {
    const md = [
      '---',
      'aspect: 4:3',
      '---',
      '# Q3 review',
      'Acme',
      'Note: welcome everyone',
      '',
      'and introduce Bo',
      '---',
      '## Code',
      '```',
      'a',
      '---',
      'b',
      '```',
      '   ---   ',
      '',
      '---',
      'Notes: only notes',
    ].join('\n')
    const slides = parseSlides(md)
    expect(slides).toHaveLength(3)
    expect(slides[0]).toMatchObject({ markdown: '# Q3 review\nAcme', notes: 'welcome everyone\n\nand introduce Bo' })
    expect(slides[1]!.markdown).toBe('## Code\n```\na\n---\nb\n```')
    expect(slides[2]).toMatchObject({ markdown: '', notes: 'only notes' })
    const html = renderTemplatePage('slides', md, ctx())
    checkScripts(html, { sdk: false })
    expect(html.match(/<section class="kit-slide/g)).toHaveLength(3)
    expect(html).toContain('<section class="kit-slide kit-title kit-current"')
    expect(html).toContain('kit-ar-43')
    expect(dataOf(html)).toEqual({ aspect: '4:3', notes: ['welcome everyone\n\nand introduce Bo', '', 'only notes'] })
    expect(html).not.toContain('welcome everyone</') // notes are data, not on the slide
  })

  it('slides: the aspect option is written into the deck; bad input is refused', () => {
    const p = prep('slides', '# A\n---\n## B', { aspect: '4:3' })
    expect(p).toMatchObject({ kind: 'slides', entry: 'slides.md' })
    expect(p.source.startsWith('---\naspect: 4:3\n---\n')).toBe(true)
    expect(() => prepareTemplate('slides', { content: '  ' })).toThrow(/need content/)
    expect(() => prepareTemplate('slides', { content: '# A', options: { aspect: '21:9' } })).toThrow(/16:9 or 4:3/)
    expect(() => prepareTemplate('slides', { content: '---\n---\n' })).toThrow(/no slides/)
  })

  it('a form: its fields, checked; one answer per person by default; submissions private to each', () => {
    const spec = {
      intro: 'Tell us <b>what</b> you think.',
      fields: [
        { name: 'name', label: 'Your name', type: 'text', required: true },
        { name: 'team', type: 'select', options: ['Billing', 'Platform'] },
        { name: 'used', type: 'multiselect', options: ['A', 'B <i>'] },
        { name: 'rating', type: 'rating', required: true },
        { name: 'ok', label: 'I agree', type: 'checkbox' },
      ],
      submitLabel: 'Send <it>',
    }
    const p = prep('form', spec)
    expect(p).toMatchObject({ kind: 'form', entry: 'form.json' })
    expect(p.capabilities).toEqual({
      db: {
        collections: {
          submissions: { schema: expect.any(Array), perViewer: true, visibility: 'own', notify: true },
        },
      },
      viewer: {},
    })
    const html = renderTemplatePage('form', p.source, ctx({ capabilities: p.capabilities }))
    checkScripts(html, { sdk: true })
    expect(html).toContain('<form class="kit-form" novalidate>')
    expect(html).toContain('<label class="kit-label" for="f-name">Your name<span class="kit-req" aria-hidden="true">*</span>')
    expect(html).toContain('<option>Billing</option>')
    expect(html).toContain('value="B &lt;i&gt;"')
    expect(html).toContain('data-kit-rating="rating"')
    expect(html).toContain('Send &lt;it&gt;')
    expect(html).toContain('Tell us &lt;b&gt;what&lt;/b&gt; you think.')
    expect(html).toContain('data-kit-form-notice hidden')
    expect(dataOf(html)).toMatchObject({ once: true, fields: expect.any(Array) })

    const many = prep('form', { ...spec, once: false, notify: false, public: true })
    expect(many.capabilities!.db!.collections!.submissions).toEqual({
      schema: expect.any(Array),
      visibility: 'own',
      public: true,
      notify: false,
    })
    // The server checks answers against the same fields.
    const schema = p.capabilities!.db!.collections!.submissions!.schema!
    expect(checkAgainstSchema(schema, { name: 'Ana', rating: 4, used: ['A'] })).toEqual({ name: 'Ana', rating: 4, used: ['A'] })
    expect(() => checkAgainstSchema(schema, { name: 'Ana' })).toThrow(/rating is required/)
  })

  it('forms are checked', () => {
    expect(() => prepareTemplate('form', { content: { fields: [] } })).toThrow(/non-empty list/)
    expect(() => prepareTemplate('form', { content: { fields: [{ name: '1x', type: 'text' }] } })).toThrow(
      /must start with a letter/,
    )
    expect(() => prepareTemplate('form', { content: { fields: [{ name: 'a', type: 'select' }] } })).toThrow(/needs options/)
  })

  it('a page whose data is broken says so instead of failing', () => {
    const html = renderTemplatePage('sheet', '{not json', ctx())
    expect(html).toContain('This page can’t be shown')
    expect(renderTemplatePage('html', 'x', ctx())).toContain('renders no page for html')
  })

  it('wraps body-only HTML in the skeleton; whole documents only get the SDK, when declared', () => {
    const body = '<h1>Lunch</h1><script>draw()</script>'
    expect(isWholeDocument(body)).toBe(false)
    const wrapped = wrapHtmlPage(body, { title: 'Lunch <orders>', kitBase: '_kit/' })
    expect(wrapped.startsWith('<!doctype html>')).toBe(true)
    expect(wrapped).toContain('viewport-fit=cover')
    expect(wrapped).toContain('<title>Lunch &lt;orders&gt;</title>')
    expect(wrapped).toContain('<link rel="stylesheet" href="_kit/kit.css">')
    expect(wrapped).toContain('safe-area-inset-top')
    expect(wrapped).not.toContain('sdk.js')
    expect(wrapped).toContain(body)
    const caps = { db: {} }
    expect(wrapHtmlPage(body, { title: 'L', kitBase: '../_kit/', capabilities: caps })).toContain(
      '<script src="../_kit/sdk.js"></script><link rel="stylesheet" href="../_kit/kit.css">',
    )

    const whole = '<!-- made by Bo -->\n<!DOCTYPE html><html lang="en"><head><title>X</title></head><body>hi</body></html>'
    expect(isWholeDocument(whole)).toBe(true)
    expect(wrapHtmlPage(whole, { title: 'X', kitBase: '_kit/' })).toBe(whole)
    expect(wrapHtmlPage(whole, { title: 'X', kitBase: '_kit/', capabilities: caps })).toBe(
      whole.replace('<head>', '<head><script src="_kit/sdk.js"></script>'),
    )
    expect(wrapHtmlPage('<html><body>x</body></html>', { title: 'X', kitBase: '_kit/', capabilities: caps })).toBe(
      '<html><script src="_kit/sdk.js"></script><body>x</body></html>',
    )
    expect(wrapHtmlPage('<!doctype html><p>x', { title: 'X', kitBase: '_kit/', capabilities: caps })).toBe(
      '<!doctype html><script src="_kit/sdk.js"></script><p>x',
    )
  })

  it('the guide covers each type, the runtime and hand-written pages', () => {
    expect(Object.keys(ARTIFACT_GUIDE).sort()).toEqual([
      'dashboard',
      'data',
      'doc',
      'form',
      'html',
      'sdk',
      'sheet',
      'slides',
      'whiteboard',
    ])
    expect(ARTIFACT_GUIDE.html).toContain(':root:not([data-theme="light"])')
    expect(ARTIFACT_GUIDE.sdk).toContain("vegan.use('db')")
    for (const t of Object.values(ARTIFACT_GUIDE)) expect(t.length).toBeLessThan(5000)
  })

  it('an .xlsx file publishes as a sheet: values, formulas (moved past the header), dates, the sheet asked for', () => {
    const X = createRequire(import.meta.url)('xlsx') as typeof import('xlsx')
    const ws = X.utils.aoa_to_sheet([
      ['Team', 'Budget', 'Spent', 'Since'],
      ['Design', 100, 40, new Date('2026-03-01T00:00:00Z')],
      ['Ops', 50, 60, new Date('2026-04-01T00:00:00Z')],
    ])
    ws.E1 = { t: 's', v: 'Left' }
    ws.E2 = { t: 'n', v: 60, f: 'B2-C2' }
    ws.E3 = { t: 'n', v: -10, f: 'B3-C3' }
    ws['!ref'] = 'A1:E3'
    const wb = X.utils.book_new()
    X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet([['ignore']]), 'Notes')
    X.utils.book_append_sheet(wb, ws, 'Budget')
    const bytes = new Uint8Array(X.write(wb, { type: 'array', bookType: 'xlsx' }))
    const p = prepareTemplate('sheet', { content: bytes, fileName: 'q3.xlsx', options: { sheet: 'budget' } })
    const sheet = JSON.parse(text(p.files[0]!.bytes))
    expect(sheet.columns.map((c: { label: string }) => c.label)).toEqual(['Team', 'Budget', 'Spent', 'Since', 'Left'])
    expect(sheet.columns.map((c: { type: string }) => c.type)).toEqual(['text', 'number', 'number', 'date', 'number'])
    expect(sheet.rows).toEqual([
      ['Design', 100, 40, '2026-03-01', '=B1-C1'],
      ['Ops', 50, 60, '2026-04-01', '=B2-C2'],
    ])
    expect(() => prepareTemplate('sheet', { content: bytes, fileName: 'q3.xlsx', options: { sheet: 'Nope' } })).toThrow(
      /no sheet Nope in the file: it has Notes, Budget/,
    )
  })

  it('a report: tables over 50 rows become grids (the first rows as HTML, all of them as data)', () => {
    const rows = Array.from({ length: 120 }, (_, i) => [`r${i}`, i])
    const html = renderTemplatePage(
      'data',
      prep('data', {
        tables: [
          { title: 'Big', columns: ['Name', 'N'], rows },
          { title: 'Small', columns: ['A'], rows: [['x']] },
        ],
      }).source,
      ctx(),
    )
    expect(html).toContain('data-kit-grid="0"')
    expect(html).not.toContain('data-kit-grid="1"')
    expect(html.match(/<tr>/g)!.length).toBeLessThan(60)
    const data = dataOf(html)
    expect(data.grids).toHaveLength(1)
    expect(data.grids[0]).toMatchObject({ index: 0, columns: [{ label: 'Name' }, { label: 'N', type: 'number' }] })
    expect(data.grids[0].rows).toHaveLength(120)
  })

  it('a Marp deck (marp: true): Marp renders it in the kit theme, notes from Note: and comments, no raw HTML', () => {
    const md =
      '---\nmarp: true\npaginate: true\naspect: 4:3\n---\n# One <b>bold</b>\n\n<!-- say hi -->\n\nNote: welcome\n\n---\n\n<!-- _class: lead -->\n## Two\n'
    const p = prep('slides', md)
    const html = renderTemplatePage('slides', p.source, ctx())
    checkScripts(html, { sdk: false })
    expect(html).toContain('<main class="kit-deck kit-marp"')
    expect(html).toContain('<div class="marpit">')
    expect(html).toContain('data-size="4:3"')
    expect(html).toContain('class="lead"')
    expect(html).toContain('&lt;b&gt;bold&lt;/b&gt;')
    // The kit's theme: its tokens.
    expect(html).toMatch(/div\.marpit\s*>\s*section[^{]*\{[^}]*var\(--bg/)
    const data = dataOf(html)
    expect(data).toMatchObject({ marp: true, aspect: '4:3', notes: ['welcome\n\nsay hi', ''] })
  })

  it('a whiteboard: starts empty or from ops (checked), editors, and a page that loads the board', () => {
    expect(prep('whiteboard', undefined)).toMatchObject({
      kind: 'whiteboard',
      entry: 'board.json',
      capabilities: { viewer: {}, board: {} },
    })
    const p = prep('whiteboard', { ops: [{ op: 'create', type: 'note', text: 'hi' }] }, { editors: 'managers' })
    expect(JSON.parse(p.source)).toMatchObject({ ops: [{ op: 'create' }], editors: 'managers' })
    expect(p.capabilities).toEqual({ viewer: {}, board: { editors: 'managers' } })
    expect(() => prep('whiteboard', [{ op: 'nope' }])).toThrow(/op is one of/)
    expect(() => prep('whiteboard', '{oops')).toThrow(/JSON/)
    expect(() => prep('whiteboard', [], { editors: 'nobody' })).toThrow(/editors/)
    const html = renderTemplatePage('whiteboard', p.source, ctx({ capabilities: p.capabilities, boardLicenseKey: 'tldraw-test' }))
    checkScripts(html, { sdk: true })
    expect(html).toContain('data-kit-board')
    expect(html).toContain('body data-kit="whiteboard"')
    expect(dataOf(html)).toMatchObject({ licenseKey: 'tldraw-test' })
  })
})
