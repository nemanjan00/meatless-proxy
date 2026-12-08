import type * as Api from '@mp/api'
import { afterEach, describe, expect, it } from 'vitest'
import { testApp, type TestApp } from './helpers.ts'

const apps: TestApp[] = []
afterEach(async () => {
  for (const t of apps.splice(0)) await t.close()
})

async function make() {
  const t = await testApp({ workers: false })
  apps.push(t)
  return t
}

const byId = (c: Api.SetupChecklist) => Object.fromEntries(c.steps.map((s) => [s.id, s]))

describe('the first-run checklist', () => {
  it('ticks each step from real state, and links each to its guided setup', async () => {
    const t = await make()
    const s = t.a.services
    let r = await t.req<Api.SetupChecklist>('GET', '/api/setup/checklist')
    expect(r.status).toBe(200)
    expect(r.body.total).toBe(5)
    expect(r.body.complete).toBe(false)
    expect(r.body.dismissed).toBe(false)
    const first = byId(r.body)
    expect(first.integrations!.done).toBe(false)
    expect(first.people!.done).toBe(false)
    expect(first.message!.done).toBe(false)
    expect(first.people!.href).toBe('/contacts')

    // An employee with a Slack token, another person, a budget and a message from a person.
    const emp = (await s.directory.employees.list()).items[0] ?? (await s.directory.employees.create({ name: 'Foxy' }))
    await s.secrets.set('SLACK_BOT_TOKEN', 'xoxb-test', { type: 'employee', id: emp.id })
    const bo = await s.directory.contacts.create({ name: 'Bo', kind: 'person', status: 'active' })
    await s.usage.limits.set({ target: { type: 'global' }, period: 'day', maxCostUsd: 5 })
    const general = await s.chat.channelByName('general')
    if (general) await s.chat.post({ channelId: general.id, author: { kind: 'contact', id: bo.id }, text: 'lunch anyone?' })
    r = await t.req<Api.SetupChecklist>('GET', '/api/setup/checklist')
    const now = byId(r.body)
    expect(now.employee!.done).toBe(true)
    expect(now.integrations!.done).toBe(true)
    expect(now.integrations!.href).toBe(`/employees/${(await s.directory.employees.list()).items[0]!.id}?setup=slack`)
    expect(now.people!.done).toBe(true)
    if (general) expect(now.message!.done).toBe(true)
  })

  it('is for admins, shows in their inbox until dismissed, and dismissing is per admin', async () => {
    const t = await make()
    const s = t.a.services
    const ana = await s.directory.contacts.create({ name: 'Ana', kind: 'person', status: 'active' })
    const member = await t.as(ana.id)
    expect((await t.req('GET', '/api/setup/checklist', undefined, member)).status).toBe(403)
    expect((await t.req('PUT', '/api/setup/checklist', { dismissed: true }, member)).status).toBe(403)
    expect((await t.req('PUT', '/api/setup/checklist', { dismissed: 'yes' })).status).toBe(400)

    const inbox = async (h?: Record<string, string>) =>
      (await t.req<Api.InboxItem[]>('GET', '/api/inbox', undefined, h)).body.filter((i) => i.type === 'setup')
    expect(await inbox()).toHaveLength(1)
    expect((await inbox())[0]).toMatchObject({ id: 'setup:checklist', title: 'Finish setting up' })
    expect(await inbox(member)).toHaveLength(0)

    const bo = await s.directory.contacts.create({ name: 'Bo', kind: 'person', status: 'active', access: 'admin' } as never)
    const boHeaders = await t.as(bo.id, { access: 'admin' })
    const d = await t.req<Api.SetupChecklist>('PUT', '/api/setup/checklist', { dismissed: true })
    expect(d.body.dismissed).toBe(true)
    expect(await inbox()).toHaveLength(0)
    // Another admin still has it.
    expect((await t.req<Api.SetupChecklist>('GET', '/api/setup/checklist', undefined, boHeaders)).body.dismissed).toBe(false)
    expect(await inbox(boHeaders)).toHaveLength(1)
    // And it comes back when asked for.
    expect((await t.req<Api.SetupChecklist>('PUT', '/api/setup/checklist', { dismissed: false })).body.dismissed).toBe(false)
    expect(await inbox()).toHaveLength(1)
  })
})
