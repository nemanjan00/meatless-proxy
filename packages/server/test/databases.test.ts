import { fakeDatabaseAdapter } from '@mp/database'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type TestApp, testApp } from './helpers.ts'

const URL = 'postgres://reader:example-reader-pass@db.example.com/shop'

describe('databases API', () => {
  let t: TestApp
  let ana: string
  let bo: string
  const fake = fakeDatabaseAdapter({ tables: { orders: [{ id: 1 }] } })

  beforeAll(async () => {
    t = await testApp({ overrides: { databaseAdapters: [{ ...fake, target: () => 'db.example.com/shop' }] } })
    const { employees } = t.a.services.directory
    ana = (await employees.create({ name: 'Ana', personality: 'x', toolAllow: ['**'] })).id
    bo = (await employees.create({ name: 'Bo', personality: 'x', toolAllow: ['**'] })).id
  })
  afterAll(() => t.close())

  it('is for admins, and in no generic listing', async () => {
    const person = await t.a.services.directory.contacts.create({ name: 'Cy', kind: 'person', access: 'member' })
    const member = await t.as(person.id)
    expect((await t.req('GET', `/api/databases?employeeId=${ana}`, undefined, member)).status).toBe(403)
    expect((await t.req('POST', '/api/databases', { employeeId: ana, name: 'x', url: URL }, member)).status).toBe(403)
    for (const kind of ['employee_database', 'saved_query']) expect((await t.req('GET', `/api/records/${kind}`)).status).toBe(404)
  })

  it('adds, checks and removes one, never giving the URL back', async () => {
    const made = await t.req('POST', '/api/databases', { employeeId: ana, name: 'shop', url: URL, description: 'Orders' })
    expect(made).toMatchObject({
      status: 201,
      body: { warnings: [], database: { name: 'shop', engine: 'postgres', target: 'db.example.com/shop' } },
    })
    const { id } = made.body.database
    const list = await t.req('GET', `/api/databases?employeeId=${ana}`)
    expect(list.body).toHaveLength(1)
    expect((await t.req('GET', `/api/databases?employeeId=${bo}`)).body).toEqual([])
    expect((await t.req('POST', `/api/databases/${id}/check`)).body).toEqual({
      ok: true,
      version: 'Fake 1.0',
      readOnlyLogin: true,
      warnings: [],
    })
    fake.failure = new Error('gone')
    expect((await t.req('POST', `/api/databases/${id}/check`)).body).toMatchObject({ ok: false, error: 'gone' })
    delete fake.failure
    const secrets = await t.req('GET', '/api/secrets')
    for (const x of [made.body, list.body, secrets.body, t.logs]) expect(JSON.stringify(x)).not.toContain('example-reader-pass')

    expect((await t.req('POST', '/api/databases', { employeeId: ana, name: 'shop', url: URL })).status).toBe(409)
    expect((await t.req('POST', '/api/databases', { employeeId: ana, name: 'b', url: 'ftp://x' })).status).toBe(422)
    expect((await t.req('POST', '/api/databases', { employeeId: 'emp_none', name: 'b', url: URL })).status).toBe(404)
    expect((await t.req('PATCH', `/api/databases/${id}`, { description: 'All orders' })).body.database.description).toBe(
      'All orders',
    )
    expect((await t.req('DELETE', `/api/databases/${id}`)).status).toBe(204)
    expect((await t.req('GET', `/api/databases?employeeId=${ana}`)).body).toEqual([])
  })

  it('tests a connection without keeping it', async () => {
    const good = await t.req('POST', '/api/databases/test', { url: URL, engine: 'postgres' })
    expect(good).toMatchObject({ status: 200, body: { ok: true, version: 'Fake 1.0', readOnlyLogin: true } })
    fake.failure = new Error('refused')
    expect((await t.req('POST', '/api/databases/test', { url: URL })).body).toEqual({ ok: false, error: 'refused', warnings: [] })
    delete fake.failure
    expect((await t.req('POST', '/api/databases/test', { url: 'ftp://x' })).body).toMatchObject({ ok: false })
    expect((await t.req('POST', '/api/databases/test', { url: URL, engine: 'oracle' })).body.error).toMatch(/engine must be/)
    expect((await t.req('GET', `/api/databases?employeeId=${bo}`)).body).toEqual([])
    const person = await t.a.services.directory.contacts.create({ name: 'Di', kind: 'person', access: 'member' })
    expect((await t.req('POST', '/api/databases/test', { url: URL }, await t.as(person.id))).status).toBe(403)
  })
})
