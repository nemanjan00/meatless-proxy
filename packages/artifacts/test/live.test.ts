import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import type { ArtifactQueryResult } from '@mp/api'
import { ManualClock, NotFoundError, ValidationError } from '@mp/core'
import { createFiles, memoryStorage } from '@mp/files'
import { createRecords } from '@mp/records'
import { memoryStore } from '@mp/store'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  type Artifact,
  createArtifacts,
  type LiveQuery,
  type LiveQuerySource,
  type RuntimeCaller,
  renderTemplatePage,
} from '../src/index.ts'

const SECRET_SQL = 'select status, count(*) from orders where tenant = {{tenant}} group by 1'
const ana: RuntimeCaller = { kind: 'contact', id: 'con_ana', name: 'Ana' }
const boss: RuntimeCaller = { kind: 'contact', id: 'con_boss', name: 'Boss', manager: true }

function setup() {
  const clock = new ManualClock(Date.UTC(2026, 0, 10))
  const records = createRecords({ store: memoryStore() })
  const storage = memoryStorage()
  const saved: Record<string, LiveQuery> = {
    by_status: {
      name: 'by_status',
      revision: 1,
      database: 'shop',
      query: SECRET_SQL,
      params: [
        { name: 'tenant', type: 'string' },
        { name: 'since', type: 'date', default: 'now-7d' },
        { name: 'app', type: 'string', optional: true },
      ],
    },
    apps: { name: 'apps', revision: 1, database: 'shop', query: 'select app from apps', params: [] },
  }
  const runs: { employeeId: string; q: LiveQuery; args: Record<string, unknown> }[] = []
  const state = { fail: undefined as Error | undefined, running: 0, most: 0, gate: undefined as Promise<void> | undefined }
  const source: LiveQuerySource = {
    async get(_e, name) {
      if (!saved[name]) throw new NotFoundError(`saved query ${name}`)
      return structuredClone(saved[name]!)
    },
    check(q, args) {
      if (args.since === 'soon') throw new ValidationError('since must be a date')
      const missing = q.params.find((p) => args[p.name] === undefined && p.default === undefined && !p.optional)
      if (missing) throw new ValidationError(`${missing.name} is required`)
    },
    async run(employeeId, q, args) {
      runs.push({ employeeId, q, args })
      state.most = Math.max(state.most, ++state.running)
      await state.gate
      state.running--
      if (state.fail) throw state.fail
      return q.name === 'apps'
        ? { columns: [{ name: 'app' }], rows: [['shop'], ['cafe']], truncated: false }
        : { columns: [{ name: 'status' }, { name: 'n' }], rows: [['paid', runs.length]], truncated: false }
    },
  }
  const arts = createArtifacts({ records, storage, files: createFiles({ records, storage }), clock, liveQueries: source })
  const publish = async (content: object, more: object = {}) =>
    (await arts.publish({ employeeId: 'emp_ana', title: 'Orders', type: 'data', content, ...more })).artifact
  const run = (a: Artifact, name: string, args: object = {}, who = ana, fresh = false) =>
    arts.runtime.call(a, who, {
      op: 'query.run',
      args: { name, args: args as Record<string, unknown>, fresh },
    }) as Promise<ArtifactQueryResult>
  return { clock, records, arts, saved, runs, state, publish, run }
}

const dashboard = {
  refresh: 60,
  filters: [
    { name: 'since', type: 'period' },
    { name: 'app', type: 'select', optionsFrom: 'apps' },
  ],
  panels: [{ title: 'By status', type: 'bar', query: 'by_status', args: { tenant: 'acme-secret' }, x: 'status', y: 'n' }],
}

describe('live panels', () => {
  let t: ReturnType<typeof setup>
  beforeEach(() => {
    t = setup()
  })

  it('never gives the page, the API or the hello the query, its database or the values fixed for it', async () => {
    const a = await t.publish(dashboard)
    const v = await t.arts.version(a.id)
    const entry = new TextDecoder().decode((await t.arts.readFile(v, v.data.entry)).bytes)
    const page = renderTemplatePage('data', entry, {
      title: 'Orders',
      kitBase: '_kit/',
      entryName: 'data.json',
      capabilities: a.data.capabilities!,
    })
    const hello = await t.arts.runtime.call(a, ana, { op: 'hello' })
    for (const seen of [page, JSON.stringify(hello), JSON.stringify(a.data.capabilities)])
      for (const hidden of ['select ', 'acme-secret', 'tenant', 'by_status']) expect(seen).not.toContain(hidden)
    // The entry file is what the employee reads back: the names, still not the query.
    expect(entry).not.toContain('select ')
    expect(a.data.capabilities!.query!.p1).toEqual({
      refresh: 60,
      params: [
        { name: 'since', type: 'date' },
        { name: 'app', type: 'string', optional: true },
      ],
    })
  })

  it('lets viewers set what a filter is bound to, and nothing else', async () => {
    const a = await t.publish(dashboard)
    await t.run(a, 'p1', { since: 'now-24h', app: 'shop' })
    expect(t.runs.at(-1)).toMatchObject({ employeeId: 'emp_ana', args: { since: 'now-24h', app: 'shop', tenant: 'acme-secret' } })
    await expect(t.run(a, 'p1', { tenant: 'other' })).rejects.toThrow(/tenant can't be set/)
    await expect(t.run(a, 'p1', { since: 'soon' })).rejects.toThrow(/must be a date/)
    for (const name of ['by_status', 'p2', '__proto__', 'constructor'])
      await expect(t.run(a, name), name).rejects.toBeInstanceOf(NotFoundError)
    await expect(t.run(a, 'p1', {}, { kind: 'public', id: 'x' } as never)).rejects.toThrow(/signed in/)
  })

  it('takes only the options of a select', async () => {
    const a = await t.publish({
      ...dashboard,
      filters: [{ name: 'app', type: 'select', options: ['shop', { value: 'cafe', label: 'Café' }], all: true }],
    })
    await expect(t.run(a, 'p1', { app: 'books' })).rejects.toThrow(/one of shop, cafe/)
    await expect(t.run(a, 'p1', { app: null })).resolves.toBeTruthy()
  })

  it('keeps running the query it was published with', async () => {
    const a = await t.publish(dashboard)
    t.saved.by_status!.query = 'select everything'
    delete t.saved.apps
    await t.run(a, 'p1')
    expect(t.runs.at(-1)!.q.query).toBe(SECRET_SQL)
    expect((await t.run(a, 'options.app')).rows).toEqual([['shop'], ['cafe']])
  })

  it('shares one run among everyone asking the same, until it is due', async () => {
    const a = await t.publish(dashboard)
    const before = t.runs.length
    const all = await Promise.all(Array.from({ length: 50 }, (_, i) => t.run(a, 'p1', {}, i % 2 ? ana : boss)))
    expect(t.runs.length).toBe(before + 1)
    expect(new Set(all.map((r) => JSON.stringify(r))).size).toBe(1)
    t.clock.advance(59_000)
    await t.run(a, 'p1')
    expect(t.runs.length).toBe(before + 1)
    // Asked for anew, but not by hammering.
    await t.run(a, 'p1', {}, ana, true)
    await t.run(a, 'p1', {}, ana, true)
    expect(t.runs.length).toBe(before + 2)
    await t.run(a, 'p1', { app: 'cafe' })
    expect(t.runs.length).toBe(before + 3)
  })

  it('runs a few at a time on one database', async () => {
    const a = await t.publish(dashboard)
    let open = () => {}
    t.state.gate = new Promise((r) => {
      open = r
    })
    t.state.most = 0
    const all = Array.from({ length: 12 }, (_, i) => t.run(a, 'p1', { app: `app${i}` }))
    await new Promise((r) => setTimeout(r, 10))
    expect(t.state.running).toBe(3)
    open()
    await Promise.all(all)
    expect(t.state.most).toBe(3)
  })

  it('shows the last good rows when the query fails, and the reason only to who can act on it', async () => {
    const a = await t.publish(dashboard)
    const good = await t.run(a, 'p1')
    t.state.fail = new Error('column "n" does not exist')
    t.clock.advance(61_000)
    expect(await t.run(a, 'p1')).toEqual({ ...good, stale: true })
    const runs = t.runs.length
    await t.run(a, 'p1')
    expect(t.runs.length).toBe(runs)
    await expect(t.run(a, 'p1', { app: 'new' })).rejects.toThrow(/the employee who made this page/)
    await expect(t.run(a, 'p1', { app: 'new' }, boss)).rejects.toThrow(/column "n"/)
    delete t.state.fail
    t.clock.advance(6000)
    expect((await t.run(a, 'p1')).stale).toBeUndefined()
  })

  it('refuses to publish what would not work, saying why', async () => {
    const bad = (change: object, why: RegExp) => expect(t.publish({ ...dashboard, ...change })).rejects.toThrow(why)
    const panel = dashboard.panels[0]!
    await bad({ panels: [{ ...panel, x: 'day' }] }, /no column day \(it has status, n\)/)
    await bad({ panels: [{ ...panel, query: 'gone' }] }, /saved query gone not found/)
    await bad({ panels: [{ ...panel, args: {} }] }, /tenant is required/)
    await bad({ panels: [{ ...panel, args: { tenant: 'a', nope: 1 } }] }, /no parameter nope/)
    await bad({ panels: [{ ...panel, args: { tenant: '{{who}}' } }] }, /no filter who/)
    await bad({ panels: [{ ...panel, type: 'radar' }] }, /type is one of table, stat, gauge/)
    await bad({ filters: [{ name: 'color', type: 'text' }] }, /color changes nothing/)
    await bad({ refresh: 1 }, /from 10/)
    t.state.fail = new Error('permission denied')
    await bad({}, /doesn't run: permission denied/)
    expect(await t.arts.list()).toEqual([])
  })

  it('can be read back, changed and published again', async () => {
    const a = await t.publish(dashboard)
    const v = await t.arts.version(a.id)
    const content = JSON.parse(new TextDecoder().decode((await t.arts.readFile(v, 'data.json')).bytes))
    content.dashboard.panels[0].title = 'Orders by status'
    const b = await t.publish(content, { id: a.id })
    expect(b.data.version).toBe(2)
    await t.run(b, 'p1', { app: 'shop' })
    expect(t.runs.at(-1)!.args).toMatchObject({ tenant: 'acme-secret', app: 'shop' })
  })

  it('gives an employee’s own page the queries it declares', async () => {
    const html = (query: object) =>
      t.arts.publish({ employeeId: 'emp_ana', title: 'Mine', html: '<p>hi</p>', capabilities: { query } })
    const { artifact } = await html({ orders: { query: 'by_status', args: { tenant: 'a' }, params: ['app'] } })
    await t.run(artifact, 'orders', { app: 'x' })
    await expect(t.run(artifact, 'orders', { since: 'now' })).rejects.toThrow(/since can't be set/)
    await expect(html({ by_status: { args: { tenant: 'a' }, params: ['tenant'] } })).rejects.toThrow(/not both/)
    const plain = (await t.arts.publish({ employeeId: 'emp_ana', title: 'Plain', html: '<p>hi</p>' })).artifact
    await expect(t.run(plain, 'orders')).rejects.toThrow(/didn't declare query/)
  })
})

describe('drawing panels', () => {
  const ctx = vm.createContext({ TextEncoder, console, Intl })
  vm.runInContext(readFileSync(join(import.meta.dirname, '..', 'kit', 'kit.js'), 'utf8'), ctx)
  const panels = (ctx as unknown as { kit: any }).kit._panels
  const plain = (v: unknown) => JSON.parse(JSON.stringify(v))
  const long = {
    columns: ['day', 'app', 'n'],
    rows: [
      ['2026-01-01T00:00:00.000Z', 'shop', 3],
      ['2026-01-01T00:00:00.000Z', 'cafe', '4'],
      ['2026-01-02T00:00:00.000Z', 'shop', 5],
    ],
  }

  it('makes one series per value of a column, with gaps where it has none', () => {
    const c = plain(panels.chart({ type: 'line', title: 't', series: 'app' }, long))
    expect(c.labels).toHaveLength(2)
    expect(c.labels[0]).not.toContain('T00')
    expect(c.series).toEqual([
      { name: 'shop', values: [3, 5] },
      { name: 'cafe', values: [4, null] },
    ])
  })

  it('takes the first column as x and the numbers as y, unless told', () => {
    const wide = { columns: ['name', 'a', 'note', 'b'], rows: [['x', 1, 'hi', '2.5']] }
    expect(plain(panels.chart({ type: 'bar' }, wide))).toMatchObject({
      labels: ['x'],
      series: [{ name: 'a' }, { name: 'b', values: [2.5] }],
    })
    expect(plain(panels.chart({ type: 'pie' }, wide)).series).toHaveLength(1)
    expect(plain(panels.chart({ type: 'bar', x: 'note', y: ['b'] }, wide))).toMatchObject({
      labels: ['hi'],
      series: [{ name: 'b' }],
    })
  })

  it('finds a stat’s value and its tone', () => {
    const thresholds = [
      { value: 1, tone: 'warn' },
      { value: 3, tone: 'bad' },
    ]
    const r = { columns: ['label', 'n'], rows: [['x', '12']] }
    expect(panels.value({}, r)).toBe(12)
    expect(panels.value({ value: 'label' }, r)).toBe('x')
    expect(panels.value({}, { columns: ['n'], rows: [] })).toBeNull()
    expect([0.5, 1, 9].map((v) => panels.tone(thresholds, v))).toEqual([undefined, 'warn', 'bad'])
  })

  it('keeps ids as text and objects readable in a table', () => {
    const t = plain(panels.table({}, { columns: ['customer_id', 'n', 'meta', 'day'], rows: [[7, 1200, { a: 1 }, '2026-01-01']] }))
    expect(t.columns.map((c: any) => c.type)).toEqual(['text', 'number', 'text', 'text'])
    expect(t.rows).toEqual([[7, 1200, '{"a":1}', '2026-01-01']])
  })
})
