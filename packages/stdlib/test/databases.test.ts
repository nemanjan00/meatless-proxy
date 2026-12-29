import { DeniedError, LimitError, UnavailableError } from '@mp/core'
import { SYSTEM } from '@mp/store'
import { describe, expect, it } from 'vitest'
import { DEFAULT_TOOLSET, groupOf, ROUTER_EXCLUDED_TOOLS } from '../src/index.ts'
import { stack } from './helpers.ts'

const TOOLS = ['db.list', 'db.query', 'db.schema', 'queries.delete', 'queries.run', 'queries.save', 'queries.search']

async function withDatabase() {
  const t = await stack()
  await t.deps.databases!.create(
    {
      employeeId: t.employee.id,
      name: 'shop',
      url: 'fake://reader:example-pass@db.example.com/shop',
      engine: 'postgres',
      description: 'Orders',
    },
    SYSTEM,
  )
  return t
}

describe('database tools', () => {
  it('are in every toolset, on demand, and not the router’s', () => {
    expect(DEFAULT_TOOLSET).toEqual(expect.arrayContaining(TOOLS))
    for (const n of TOOLS) expect(groupOf(n)?.name, n).toBe('databases')
    expect(ROUTER_EXCLUDED_TOOLS).toEqual(expect.arrayContaining(['db.**', 'queries.**']))
  })

  it('say there is no database, and who adds one', async () => {
    const t = await stack()
    expect(await t.out('db.list')).toMatchObject({ databases: [], note: expect.stringContaining('admin') })
    const r = await t.call('db.query', { database: 'shop', query: 'from orders' })
    expect(r).toMatchObject({
      isError: true,
      output: { error: 'database shop not found', hint: expect.stringContaining('admin') },
    })
  })

  it('list databases with how to query them, never their URL', async () => {
    const t = await withDatabase()
    const out = await t.out('db.list')
    expect(out).toMatchObject({
      databases: [{ name: 'shop', engine: 'postgres', description: 'Orders' }],
      queries: { postgres: expect.stringContaining('SQL') },
    })
    expect(JSON.stringify(out)).not.toMatch(/example-pass|db\.example/)
    expect(await t.out('db.schema', { database: 'shop', name: 'orders' })).toMatchObject({
      items: [{ name: 'orders', fields: ['id number', 'status string'] }],
    })
  })

  it('query, saying when rows were left out', async () => {
    const t = await withDatabase()
    expect(await t.out('db.query', { database: 'shop', query: 'from orders' })).toEqual({
      columns: ['id', 'status'],
      rows: [
        [1, 'paid'],
        [2, 'open'],
      ],
      rowCount: 2,
    })
    expect((await t.out('db.query', { database: 'shop', query: 'from orders', maxRows: 1 })).truncated).toMatch(/more rows/)
  })

  it('save a query, find it, run it with arguments, delete it', async () => {
    const t = await withDatabase()
    const saved = await t.out('queries.save', {
      name: 'by_status',
      description: 'Orders of one status',
      database: 'shop',
      query: 'from orders where status = {{status}}',
      params: [{ name: 'status', type: 'string' }],
      args: { status: 'paid' },
    })
    expect(saved).toMatchObject({ saved: { name: 'by_status', revision: 1 }, sample: { rowCount: 1 } })
    expect((await t.out('queries.search', { query: 'status' })).queries).toHaveLength(1)
    expect(await t.out('queries.run', { name: 'by_status', args: { status: 'open' } })).toMatchObject({ rows: [[2, 'open']] })
    await t.out('queries.delete', { name: 'by_status' })
    expect((await t.call('queries.run', { name: 'by_status' })).isError).toBe(true)
  })

  it('give a failure back to the model instead of pausing the run', async () => {
    const t = await withDatabase()
    const databases = t.deps.databases!
    const query = databases.query
    for (const err of [new UnavailableError('down'), new LimitError('too slow'), new DeniedError('only reads')]) {
      databases.query = async () => {
        throw err
      }
      expect(await t.call('db.query', { database: 'shop', query: 'x' })).toMatchObject({
        isError: true,
        output: { error: err.message },
      })
    }
    databases.query = query
    const r = await t.call('db.query', { database: 'shop', query: 'from gone' })
    expect(r.output).toMatchObject({ error: 'table gone does not exist', hint: expect.stringContaining('db.schema') })
  })

  it('ask for live panels when database rows are about to be pasted in a page, unless it is a snapshot', async () => {
    const t = await withDatabase()
    const rows = { columns: ['id', 'status'], rows: [[1, 'paid']] }
    const publish = (args: object) => t.call('artifacts.publish', { title: 'Orders', ...args })
    // Rows from anywhere else are fine.
    expect((await publish({ type: 'sheet', content: rows })).isError).toBeFalsy()
    const read = { kind: 'tool_result', meta: {}, content: { toolCallId: 'c1', name: 'db.query', output: {} } }
    t.deps.sessions.runHistory = async () => [read] as never
    const refused = await publish({ type: 'sheet', content: rows })
    expect(refused).toMatchObject({ isError: true, output: { hint: expect.stringContaining('panels') } })
    expect((await publish({ type: 'sheet', content: rows, snapshot: true })).isError).toBeFalsy()
    expect((await publish({ type: 'doc', markdown: '# Notes' })).isError).toBeFalsy()
  })
})
