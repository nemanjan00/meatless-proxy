import type * as Api from '@mp/api'
import { zipSync } from 'fflate'
import { afterEach, describe, expect, it } from 'vitest'
import { testApp, type TestApp } from './helpers.ts'

const apps: TestApp[] = []
afterEach(async () => {
  for (const t of apps.splice(0)) await t.close()
})

const enc = (s: string) => new TextEncoder().encode(s)
const PACK = {
  'pm/skills/weekly-report/SKILL.md': enc(
    '---\nname: weekly-report\ndescription: Write the weekly report.\n---\n\nRead `📚 Guides/report.md`.',
  ),
  'pm/skills/pick-a-place/SKILL.md': enc('---\nname: pick-a-place\ndescription: Pick a place for lunch.\n---\n\nAsk first.'),
  'pm/📚 Guides/report.md': enc('Numbers first.'),
}

async function setup() {
  const t = await testApp({ workers: false })
  apps.push(t)
  const admin = await t.admin()
  type Headers = Record<string, string>
  const send = async <T = any>(path: string, options: object, as?: Headers, file: Uint8Array = zipSync(PACK)) => {
    const form = new FormData()
    form.set('file', new File([file as BlobPart], 'pm.zip', { type: 'application/zip' }))
    form.set('options', JSON.stringify(options))
    const encoded = new Request('http://x', { method: 'POST', body: form })
    const body = new Uint8Array(await encoded.arrayBuffer())
    const res = await t.a.app.request(path, {
      method: 'POST',
      headers: {
        ...(as ?? (await t.as(admin.contactId))),
        'content-type': encoded.headers.get('content-type')!,
        'content-length': String(body.length),
      },
      body,
    })
    return { status: res.status, body: (await res.json()) as T }
  }
  return { t, admin, send }
}

describe('uploaded packs over HTTP', () => {
  it('previews, installs, updates and removes a pack, whose folders employees read', async () => {
    const { t, send } = await setup()
    const s = t.a.services
    const p = await send<Api.SkillPackPreview>('/api/skill-packs/preview', {})
    expect(p.status).toBe(200)
    expect(p.body.skills.map((k) => k.name)).toEqual(['pick-a-place', 'weekly-report'])
    expect(await s.skills.listPacks()).toEqual([])

    const made = await send<Api.SkillPackInfo>('/api/skill-packs', { listed: ['skills/pick-a-place'] })
    expect(made.status).toBe(201)
    expect(made.body).toMatchObject({ name: 'pm', skills: 2, unlisted: 1, upload: { fileName: 'pm.zip' } })
    await s.skillTree.reconcile()
    const bo = await s.directory.employees.create({ name: 'Bo' })
    expect((await s.files.read(bo.id, '/skills/pm/📚 Guides/report.md')).content).toBe('Numbers first.')

    const taken = await send('/api/skill-packs', {})
    expect(taken.status).toBe(409)
    const again = await send<Api.SkillPackInfo>('/api/skill-packs', { packId: made.body.id, skills: ['skills/pick-a-place'] })
    expect(again.body).toMatchObject({ id: made.body.id, skills: 1 })

    expect((await t.req('GET', '/api/skill-packs')).body).toHaveLength(1)
    expect((await t.req('DELETE', `/api/skill-packs/${made.body.id}`)).status).toBe(204)
    expect(await s.skills.list()).toEqual([])
  })

  it('is for admins, and says what is wrong with a bad upload', async () => {
    const { t, send } = await setup()
    const member = await t.as(
      (await t.a.services.directory.contacts.create({ name: 'Ana', kind: 'person', access: 'member' })).id,
    )
    expect((await send('/api/skill-packs/preview', {}, member)).status).toBe(403)
    expect((await send('/api/skill-packs', {}, member)).status).toBe(403)
    const bad = await send('/api/skill-packs/preview', {}, undefined, enc('not a zip'))
    expect(bad.status).toBeGreaterThanOrEqual(400)
    expect(bad.status).toBeLessThan(500)
    expect(bad.body.error.message).toMatch(/not a zip/)
    expect((await send('/api/skill-packs', { skills: 'all of them' })).status).toBe(400)
    expect((await send('/api/skill-packs', { packId: 'skp_nope' })).status).toBe(404)
  })
})
