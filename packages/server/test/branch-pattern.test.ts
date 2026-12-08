import { afterEach, describe, expect, it } from 'vitest'
import { testApp, type TestApp } from './helpers.ts'

const apps: TestApp[] = []
afterEach(async () => {
  for (const t of apps.splice(0)) await t.close()
})

describe("a project's branch pattern over the API", () => {
  it('stores a valid pattern, refuses one that loses ownership, and clears it', async () => {
    const t = await testApp({ workers: false })
    apps.push(t)
    const created = await t.req('POST', '/api/records/project', {
      data: { name: 'Portal', branchPattern: 'mp-{employee}_{slug}' },
    })
    expect(created.status).toBe(201)
    const p = created.body as { id: string }
    expect((await t.a.services.directory.projects.require(p.id)).data.branchPattern).toBe('mp-{employee}_{slug}')

    for (const bad of ['mp-{employee}-{slug}', 'mp/{slug}', 'mp/{employee}', 'main', 'mp/{employee}/{slug}.lock', 42]) {
      const r = await t.req('PATCH', `/api/records/project/${p.id}`, { data: { branchPattern: bad } })
      expect(r.status, String(bad)).toBe(422)
    }
    expect((await t.req('POST', '/api/records/project', { data: { name: 'Bad', branchPattern: 'x/{slug}' } })).status).toBe(422)
    expect((await t.a.services.directory.projects.require(p.id)).data.branchPattern).toBe('mp-{employee}_{slug}')

    expect(
      (await t.req('PATCH', `/api/records/project/${p.id}`, { data: { branchPattern: 'ai/{employee}/{slug}' } })).status,
    ).toBe(200)
    expect((await t.req('PATCH', `/api/records/project/${p.id}`, { data: { branchPattern: null } })).status).toBe(200)
    expect((await t.a.services.directory.projects.require(p.id)).data.branchPattern).toBeUndefined()
  })
})
