import { DeniedError, LimitError, ManualClock, NotFoundError, ValidationError, createEventBus } from '@mp/core'
import { createFiles, memoryStorage, solidPng, type FileStorage, type FilesService } from '@mp/files'
import { createRecords, type Records } from '@mp/records'
import { memoryStore } from '@mp/store'
import { beforeEach, describe, expect, it } from 'vitest'
import { ARTIFACTS_OWNER, ARTIFACT_CHANGED, artifactPath, createArtifacts, type Artifacts } from '../src/index.ts'

const text = (b: Uint8Array) => new TextDecoder().decode(b)

describe('artifacts', () => {
  let records: Records
  let storage: FileStorage
  let files: FilesService
  let arts: Artifacts
  let emp: string
  let other: string
  let changes: string[]
  const clock = new ManualClock()
  const ana = 'con_ana'
  const bo = 'con_bo'

  const make = (o: { publicLinks?: boolean; maxBytes?: number; maxFiles?: number } = {}) =>
    createArtifacts({
      records,
      storage,
      files,
      clock,
      bus,
      publicUrl: 'https://harness.example.com/',
      ...(o.publicLinks ? { publicLinks: true } : {}),
      limits: { ...(o.maxBytes ? { maxBytes: o.maxBytes } : {}), ...(o.maxFiles ? { maxFiles: o.maxFiles } : {}) },
    })
  let bus: ReturnType<typeof createEventBus>

  beforeEach(async () => {
    records = createRecords({ store: memoryStore() })
    records.kinds.define({ kind: 'contact', prefix: 'con', core: [{ name: 'name', type: 'string' }] })
    records.kinds.define({ kind: 'employee', prefix: 'emp', core: [{ name: 'contactId', type: 'ref' }] })
    emp = (await records.create('employee', { contactId: 'con_emp' })).id
    other = (await records.create('employee', { contactId: 'con_other' })).id
    storage = memoryStorage()
    files = createFiles({ records, storage })
    bus = createEventBus()
    changes = []
    bus.subscribe(ARTIFACT_CHANGED, (m) => void changes.push((m.payload as { op: string }).op))
    arts = make()
  })

  describe('publishing', () => {
    it('publishes inline HTML as a new artifact with a link, private by default', async () => {
      const r = await arts.publish({
        employeeId: emp,
        title: 'Q3 report',
        html: '<h1>Q3</h1>',
        sessionId: 'ses_1',
        runId: 'run_1',
        requesterId: ana,
      })
      expect(r.created).toBe(true)
      expect(r.artifact.id).toMatch(/^art_/)
      expect(r.artifact.data).toMatchObject({
        title: 'Q3 report',
        kind: 'html',
        ownerEmployeeId: emp,
        requesterId: ana,
        sessionId: 'ses_1',
        version: 1,
        entry: 'index.html',
        files: 1,
        sharing: { contacts: [], channels: [], company: false },
      })
      expect(r.version.data).toMatchObject({ version: 1, entry: 'index.html', artifactId: r.artifact.id })
      expect(r.version.data.files[0]).toMatchObject({ path: 'index.html', mime: 'text/html; charset=utf-8', size: 11 })
      expect(arts.link(r.artifact.id)).toBe(`https://harness.example.com/a/${r.artifact.id}`)
      const { bytes } = await arts.readFile(r.version, 'index.html')
      expect(text(bytes)).toBe('<h1>Q3</h1>')
      // The bytes are outside the employee's own tree.
      expect((await storage.walk(ARTIFACTS_OWNER)).map((s) => s.path)).toEqual([`/${r.artifact.id}/${r.version.id}/index.html`])
      expect((await storage.walk(emp)).length).toBe(0)
      await bus.idle()
      expect(changes).toEqual(['created'])
    })

    it('publishes markdown, and a directory with supporting files that resolve relative to the page', async () => {
      const md = await arts.publish({ employeeId: emp, title: 'Notes', markdown: '# Hi' })
      expect(md.artifact.data).toMatchObject({ kind: 'markdown', entry: 'index.md' })

      await files.write(emp, '/reports/q3/index.html', '<img src="img/chart.png"><script src="app.js"></script>')
      await files.write(emp, '/reports/q3/app.js', 'console.log(1)')
      await files.write(emp, '/reports/q3/img/chart.png', Buffer.from(solidPng(2, 2, [255, 0, 0, 255])).toString('base64'), {
        encoding: 'base64',
      })
      await files.write(emp, '/data/sales.csv', 'a,b\n1,2\n')
      const r = await arts.publish({ employeeId: emp, title: 'Q3', path: '/work/files/reports/q3', files: ['/data/sales.csv'] })
      expect(r.artifact.data).toMatchObject({ kind: 'html', entry: 'index.html', files: 4 })
      expect(r.version.data.source).toBe('/reports/q3')
      expect(r.version.data.files.map((f) => [f.path, f.mime])).toEqual([
        ['app.js', 'text/javascript; charset=utf-8'],
        ['img/chart.png', 'image/png'],
        ['index.html', 'text/html; charset=utf-8'],
        ['sales.csv', 'text/csv; charset=utf-8'],
      ])
      const png = await arts.readFile(r.version, 'img/chart.png')
      expect(png.bytes[1]).toBe(0x50) // P of \x89PNG: binary content survived the copy
    })

    it('a single file: its kind from its name; a CSV is a file artifact', async () => {
      await files.write(emp, '/exports/big.csv', 'id,name\n1,Ana\n')
      const r = await arts.publish({ employeeId: emp, title: 'Export', path: '/exports/big.csv' })
      expect(r.artifact.data).toMatchObject({ kind: 'file', entry: 'big.csv' })
    })

    it('a new version of the same artifact: numbered, immutable, the old one still readable', async () => {
      await files.write(emp, '/r.md', 'v1')
      const v1 = await arts.publish({ employeeId: emp, title: 'Report', path: '/r.md', requesterId: ana })
      // The employee changing its file doesn't change the published version.
      await files.write(emp, '/r.md', 'v2')
      expect(text((await arts.readFile(v1.version, 'r.md')).bytes)).toBe('v1')
      const v2 = await arts.publish({ employeeId: emp, id: v1.artifact.id, path: '/r.md', description: 'Updated' })
      expect(v2.artifact.id).toBe(v1.artifact.id)
      expect(v2.artifact.data).toMatchObject({ version: 2, title: 'Report', description: 'Updated', requesterId: ana })
      expect(text((await arts.readFile(await arts.version(v1.artifact.id, 1), 'r.md')).bytes)).toBe('v1')
      expect(text((await arts.readFile(await arts.version(v1.artifact.id), 'r.md')).bytes)).toBe('v2')
      expect((await arts.versions(v1.artifact.id)).map((v) => v.data.version)).toEqual([2, 1])
      await expect(arts.version(v1.artifact.id, 7)).rejects.toThrow(NotFoundError)
    })

    it('two new versions at once both land, one after the other', async () => {
      const a = await arts.publish({ employeeId: emp, title: 'Live', html: '0' })
      const [x, y] = await Promise.all([
        arts.publish({ employeeId: emp, id: a.artifact.id, html: '1' }),
        arts.publish({ employeeId: emp, id: a.artifact.id, html: '2' }),
      ])
      expect([x.version.data.version, y.version.data.version].sort()).toEqual([2, 3])
      expect((await arts.require(a.artifact.id)).data.version).toBe(3)
      // Each version's files are its own; no orphans were left behind by the retry.
      const dirs = new Set((await storage.walk(ARTIFACTS_OWNER)).map((s) => s.path.split('/')[2]))
      expect(dirs.size).toBe(3)
    })

    it('a retried tool call returns the version it made instead of another', async () => {
      const a = await arts.publish({ employeeId: emp, title: 'Once', html: 'x', callKey: 'run_1:3:call_1' })
      const b = await arts.publish({ employeeId: emp, title: 'Once', html: 'x', callKey: 'run_1:3:call_1' })
      expect(b.created).toBe(false)
      expect(b.artifact.id).toBe(a.artifact.id)
      expect((await arts.list()).length).toBe(1)
    })

    it('refuses: no title, two sources, another employee’s artifact, a missing entry, escapes, limits', async () => {
      await expect(arts.publish({ employeeId: emp, html: 'x' })).rejects.toThrow(/needs a title/)
      await expect(arts.publish({ employeeId: emp, title: 'T', html: 'x', markdown: 'y' })).rejects.toThrow(ValidationError)
      await expect(arts.publish({ employeeId: emp, title: 'T' })).rejects.toThrow(/exactly one/)
      const mine = await arts.publish({ employeeId: emp, title: 'Mine', html: 'x' })
      await expect(arts.publish({ employeeId: other, id: mine.artifact.id, html: 'y' })).rejects.toThrow(DeniedError)
      await expect(arts.publish({ employeeId: emp, title: 'T', html: 'x', entry: 'other.html', files: [] })).resolves.toBeTruthy()
      await files.write(emp, '/site/a.html', 'a')
      await files.write(emp, '/site/b.html', 'b')
      await expect(arts.publish({ employeeId: emp, title: 'T', path: '/site' })).rejects.toThrow(/no index.html/)
      await expect(arts.publish({ employeeId: emp, title: 'T', path: '/site', entry: 'b.html' })).resolves.toBeTruthy()
      await expect(arts.publish({ employeeId: emp, title: 'T', path: '/nope.md' })).rejects.toThrow(NotFoundError)
      await expect(arts.publish({ employeeId: emp, title: 'T', path: '../etc/passwd' })).rejects.toThrow(ValidationError)
      await expect(
        arts.publish({ employeeId: emp, title: 'T', html: 'x', files: [{ path: '/site/a.html', as: '../../x' }] }),
      ).rejects.toThrow(/\.\./)
      // Another employee's files aren't reachable unless shared.
      await files.write(other, '/secret.txt', 's')
      await expect(arts.publish({ employeeId: emp, title: 'T', path: `/shared/${other}/secret.txt` })).rejects.toThrow()

      const small = make({ maxBytes: 10, maxFiles: 2 })
      await expect(small.publish({ employeeId: emp, title: 'Big', html: 'x'.repeat(11) })).rejects.toThrow(LimitError)
      await files.write(emp, '/three/a', '1')
      await files.write(emp, '/three/b', '2')
      await files.write(emp, '/three/c', '3')
      await expect(small.publish({ employeeId: emp, title: 'Many', path: '/three', entry: 'a' })).rejects.toThrow(
        /at most 2 files/,
      )
      // Nothing of a refused publish is left in storage.
      const before = (await storage.walk(ARTIFACTS_OWNER)).length
      await expect(small.publish({ employeeId: emp, title: 'Big', html: 'x'.repeat(11) })).rejects.toThrow()
      expect((await storage.walk(ARTIFACTS_OWNER)).length).toBe(before)
    })

    it('reads only files of the version', async () => {
      const r = await arts.publish({ employeeId: emp, title: 'T', html: 'x' })
      await expect(arts.readFile(r.version, 'other.html')).rejects.toThrow(NotFoundError)
      await expect(arts.readFile(r.version, '../../etc/passwd')).rejects.toThrow(ValidationError)
    })

    it('lists by employee and session, newest first', async () => {
      const a = await arts.publish({ employeeId: emp, title: 'A', html: 'a', sessionId: 'ses_1' })
      clock.advance(1000)
      const b = await arts.publish({ employeeId: emp, title: 'B', html: 'b', sessionId: 'ses_2' })
      clock.advance(1000)
      await arts.publish({ employeeId: other, title: 'C', html: 'c' })
      expect((await arts.list({ ownerEmployeeId: emp })).map((x) => x.id)).toEqual([b.artifact.id, a.artifact.id])
      expect((await arts.list({ sessionId: 'ses_1' })).map((x) => x.id)).toEqual([a.artifact.id])
    })
  })

  describe('access and sharing', () => {
    const noChannels = { inChannel: async () => false }

    it('private: admins and the requester; then people, channel members and the company', async () => {
      const { artifact } = await arts.publish({ employeeId: emp, title: 'T', html: 'x', requesterId: ana })
      expect(await arts.canView(artifact, { contactId: ana }, noChannels)).toBe(true)
      expect(await arts.canView(artifact, { contactId: 'con_admin', admin: true }, noChannels)).toBe(true)
      expect(await arts.canView(artifact, { contactId: bo }, noChannels)).toBe(false)
      expect(arts.canManage(artifact, { contactId: ana })).toBe(true)
      expect(arts.canManage(artifact, { contactId: bo })).toBe(false)

      const byEmp = { kind: 'employee', id: emp }
      let a = await arts.share(artifact.id, { add: { contacts: [bo] } }, byEmp)
      expect(await arts.canView(a, { contactId: bo }, noChannels)).toBe(true)
      // Sharing with Bo doesn't let him manage it.
      expect(arts.canManage(a, { contactId: bo })).toBe(false)

      a = await arts.share(artifact.id, { remove: { contacts: [bo] }, add: { channels: ['chn_team'] } }, byEmp)
      expect(await arts.canView(a, { contactId: bo }, noChannels)).toBe(false)
      const team = { inChannel: async (ch: string, ids: string[]) => ch === 'chn_team' && ids.includes(bo) }
      expect(await arts.canView(a, { contactId: bo }, team)).toBe(true)
      expect(await arts.canView(a, { contactId: 'con_cy' }, team)).toBe(false)
      // A local agent of Bo's reads as Bo.
      expect(await arts.canView(a, { contactId: 'con_agent', also: [bo] }, team)).toBe(true)

      a = await arts.share(artifact.id, { add: { company: true } }, { kind: 'contact', id: ana })
      expect(await arts.canView(a, { contactId: 'con_cy' }, noChannels)).toBe(true)
      a = await arts.setSharing(artifact.id, { contacts: [], channels: [], company: false }, { kind: 'contact', id: ana })
      expect(await arts.canView(a, { contactId: 'con_cy' }, noChannels)).toBe(false)

      expect((await arts.history(artifact.id)).map((h) => [h.data.action, h.data.target?.id ?? null, h.data.by.id])).toEqual([
        ['share', bo, emp],
        ['share', 'chn_team', emp],
        ['unshare', bo, emp],
        ['company', null, ana],
        ['unshare', 'chn_team', ana],
        ['uncompany', null, ana],
      ])
    })

    it('a Slack channel: its members now, as the owner employee sees them; the share dialog keeps it', async () => {
      const { artifact } = await arts.publish({ employeeId: emp, title: 'T', html: 'x', requesterId: ana })
      const asked: [string, string[], string][] = []
      const slack = {
        inChannel: async () => false,
        inSlackChannel: async (ch: string, ids: string[], employeeId: string) => {
          asked.push([ch, ids, employeeId])
          return ch === 'C0TEST0001' && ids.includes(bo)
        },
      }
      let a = await arts.share(artifact.id, { add: { slackChannels: ['C0TEST0001'] } }, { kind: 'employee', id: emp })
      expect(a.data.sharing.slackChannels).toEqual(['C0TEST0001'])
      expect(await arts.canView(a, { contactId: bo }, slack)).toBe(true)
      expect(asked[0]).toEqual(['C0TEST0001', [bo], emp])
      expect(await arts.canView(a, { contactId: 'con_cy' }, slack)).toBe(false)
      // Without a way to check Slack, a Slack channel share opens for nobody.
      expect(await arts.canView(a, { contactId: bo }, noChannels)).toBe(false)
      // The share dialog sends people, channels and the company: the Slack channel stays.
      a = await arts.setSharing(artifact.id, { contacts: [bo], channels: [], company: false }, { kind: 'contact', id: ana })
      expect(a.data.sharing.slackChannels).toEqual(['C0TEST0001'])
      a = await arts.share(artifact.id, { remove: { slackChannels: ['C0TEST0001'] } }, { kind: 'employee', id: emp })
      expect(a.data.sharing.slackChannels).toEqual([])
      expect(
        (await arts.history(artifact.id)).filter((h) => h.data.target?.kind === 'slack_channel').map((h) => h.data.action),
      ).toEqual(['share', 'unshare'])
    })

    it('sharing the same thing again records nothing', async () => {
      const { artifact } = await arts.publish({ employeeId: emp, title: 'T', html: 'x' })
      await arts.share(artifact.id, { add: { contacts: [bo] } }, { kind: 'employee', id: emp })
      await arts.share(artifact.id, { add: { contacts: [bo, bo] } }, { kind: 'employee', id: emp })
      expect((await arts.require(artifact.id)).data.sharing.contacts).toEqual([bo])
      expect((await arts.history(artifact.id)).length).toBe(1)
    })

    it('public links: off by default; requested, approved by an admin, revoked', async () => {
      const { artifact } = await arts.publish({ employeeId: emp, title: 'T', html: 'x' })
      await expect(arts.requestPublic(artifact.id, { kind: 'employee', id: emp })).rejects.toThrow(DeniedError)
      await expect(arts.approvePublic(artifact.id, 'con_admin')).rejects.toThrow(DeniedError)
      expect(arts.isPublic(artifact)).toBe(false)

      const pub = make({ publicLinks: true })
      let a = await pub.requestPublic(artifact.id, { kind: 'employee', id: emp })
      expect(a.data.public?.requestedAt).toBeTruthy()
      // Asking isn't approving.
      expect(pub.isPublic(a)).toBe(false)
      expect(await pub.byPublicToken('x'.repeat(32))).toBeNull()
      a = await pub.approvePublic(artifact.id, 'con_admin')
      expect(pub.isPublic(a)).toBe(true)
      const token = a.data.public!.token!
      expect((await pub.byPublicToken(token))?.id).toBe(artifact.id)
      // The deployment turning public links off closes every public link.
      expect(arts.isPublic(a)).toBe(false)
      expect(await arts.byPublicToken(token)).toBeNull()
      a = await pub.revokePublic(artifact.id, { kind: 'contact', id: 'con_admin' })
      expect(pub.isPublic(a)).toBe(false)
      expect(await pub.byPublicToken(token)).toBeNull()
      expect((await pub.history(artifact.id)).map((h) => h.data.action)).toEqual([
        'public_requested',
        'public_approved',
        'public_revoked',
      ])
    })

    it('deleting removes versions, files and history', async () => {
      const { artifact } = await arts.publish({ employeeId: emp, title: 'T', html: 'x' })
      await arts.share(artifact.id, { add: { company: true } }, { kind: 'employee', id: emp })
      await arts.delete(artifact.id)
      expect(await arts.get(artifact.id)).toBeNull()
      expect(await arts.versions(artifact.id)).toEqual([])
      expect(await arts.history(artifact.id)).toEqual([])
      expect((await storage.walk(ARTIFACTS_OWNER)).length).toBe(0)
    })
  })

  it('artifact paths stay inside the version', () => {
    expect(artifactPath('img//a.png')).toBe('img/a.png')
    expect(artifactPath('./a/./b')).toBe('a/b')
    expect(() => artifactPath('../a')).toThrow(ValidationError)
    expect(() => artifactPath('a\\b')).toThrow(ValidationError)
    expect(() => artifactPath('')).toThrow(ValidationError)
    expect(() => artifactPath('a\u0000b')).toThrow(ValidationError)
  })
})
