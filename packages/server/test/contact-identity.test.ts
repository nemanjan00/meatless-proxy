import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { testApp, type TestApp } from './helpers.ts'

/**
 * How someone signs in and who they are in integrations (their email, their handles, what kind of contact they are)
 * is not a profile field anyone may edit: changing another person's email or handles would let a member take over
 * their sign-in or their messages. Admins change them, and people their own.
 */
describe("a contact's identity: admins, and the person themself", () => {
  let t: TestApp
  let admin: { id: string; headers: Record<string, string> }
  let ana: { id: string; headers: Record<string, string> }
  let bo: { id: string; headers: Record<string, string> }

  const person = async (name: string, access: 'member' | 'admin') => {
    const c = await t.a.services.directory.contacts.create({
      name,
      kind: 'person',
      access,
      email: `${name.toLowerCase()}@example.com`,
      handles: [{ system: 'slack', id: `U0TEST${name.toUpperCase()}` }],
    })
    return { id: c.id, headers: await t.as(c.id, { access }) }
  }
  const contact = async (id: string) => (await t.a.services.directory.contacts.get(id))!

  beforeAll(async () => {
    t = await testApp()
    admin = await person('Adm', 'admin')
    ana = await person('Ana', 'member')
    bo = await person('Bo', 'member')
  })
  afterAll(async () => {
    await t?.close()
  })

  it("a member edits someone's profile, but not their email or handles", async () => {
    const profile = { name: 'Adm', email: 'adm@example.com', handles: [{ system: 'slack', id: 'U0TESTADM' }] }
    // The profile form sends every field: unchanged ones are fine.
    const ok = await t.req('PATCH', `/api/people/${admin.id}`, { ...profile, role: 'Boss' }, ana.headers)
    expect(ok.status).toBe(200)
    expect((await contact(admin.id)).data.role).toBe('Boss')
    const email = await t.req('PATCH', `/api/people/${admin.id}`, { ...profile, email: 'ana.private@example.com' }, ana.headers)
    expect(email.status).toBe(403)
    const handles = await t.req(
      'PATCH',
      `/api/people/${admin.id}`,
      { ...profile, handles: [{ system: 'slack', id: 'U0TESTANA2' }] },
      ana.headers,
    )
    expect(handles.status).toBe(403)
    expect((await contact(admin.id)).data.email).toBe('adm@example.com')
    expect((await contact(admin.id)).data.handles).toContainEqual({ system: 'slack', id: 'U0TESTADM' })
  })

  it('people change their own email; admins anyone’s', async () => {
    expect((await t.req('PATCH', `/api/people/${bo.id}`, { email: 'bo2@example.com' }, bo.headers)).status).toBe(200)
    expect((await contact(bo.id)).data.email).toBe('bo2@example.com')
    expect((await t.req('PATCH', `/api/people/${bo.id}`, { email: 'bo3@example.com' }, admin.headers)).status).toBe(200)
    expect((await contact(bo.id)).data.email).toBe('bo3@example.com')
  })

  it('the generic records API keeps them too, and only admins add or delete contacts there', async () => {
    const patch = (data: Record<string, unknown>, headers = ana.headers) =>
      t.req('PATCH', `/api/records/contact/${admin.id}`, { data }, headers)
    expect((await patch({ email: 'ana.private@example.com' })).status).toBe(403)
    expect((await patch({ handles: [{ system: 'slack', id: 'U0TESTANA' }] })).status).toBe(403)
    expect((await patch({ kind: 'ai' })).status).toBe(403)
    expect((await patch({ team: 'Ops' })).status).toBe(200)
    expect((await contact(admin.id)).data).toMatchObject({ email: 'adm@example.com', kind: 'person' })
    expect((await t.req('DELETE', `/api/records/contact/${admin.id}`, undefined, ana.headers)).status).toBe(403)
    expect(await contact(admin.id)).not.toBeNull()
    const made = await t.req(
      'POST',
      '/api/records/contact',
      { data: { name: 'Eve', kind: 'person', email: 'e@example.com' } },
      ana.headers,
    )
    expect(made.status).toBe(403)
    expect((await patch({ team: 'Core' }, admin.headers)).status).toBe(200)
  })
})
