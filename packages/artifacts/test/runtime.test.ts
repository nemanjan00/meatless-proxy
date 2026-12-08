import type { ArtifactRpc } from '@mp/api'
import { ManualClock, createEventBus } from '@mp/core'
import { createFiles, memoryStorage } from '@mp/files'
import { createRecords, type Records } from '@mp/records'
import { memoryStore } from '@mp/store'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  ARTIFACT_RUNTIME_TOPIC,
  type Artifact,
  type Artifacts,
  type RuntimeCaller,
  type RuntimeChange,
  createArtifacts,
  normalizeCapabilities,
  whereConditions,
} from '../src/index.ts'

describe('the artifact runtime', () => {
  let records: Records
  let arts: Artifacts
  let emp: string
  let changes: RuntimeChange[]
  const clock = new ManualClock()
  const ana: RuntimeCaller = { kind: 'contact', id: 'con_ana', name: 'Ana' }
  const bo: RuntimeCaller = { kind: 'contact', id: 'con_bo', name: 'Bo' }
  const anon: RuntimeCaller = { kind: 'public', id: 'pub_x' }
  let me: RuntimeCaller

  const publish = async (capabilities?: unknown, html = '<h1>Tool</h1>') =>
    (await arts.publish({ employeeId: emp, title: 'Tool', html, ...(capabilities ? { capabilities } : {}) })).artifact
  const call = (a: Artifact, who: RuntimeCaller, rpc: ArtifactRpc) => arts.runtime.call(a, who, rpc)
  const err = async (p: Promise<unknown>) => {
    try {
      await p
    } catch (e) {
      return e as { code: string; message: string }
    }
    throw new Error('expected an error')
  }

  beforeEach(async () => {
    records = createRecords({ store: memoryStore() })
    records.kinds.define({ kind: 'employee', prefix: 'emp', core: [{ name: 'contactId', type: 'ref' }] })
    emp = (await records.create('employee', { contactId: 'con_emp' })).id
    me = { kind: 'employee', id: emp }
    const storage = memoryStorage()
    const bus = createEventBus()
    changes = []
    bus.subscribe<RuntimeChange>(ARTIFACT_RUNTIME_TOPIC, (m) => void changes.push(m.payload))
    arts = createArtifacts({ records, storage, files: createFiles({ records, storage }), clock, bus })
  })

  it('checks declarations: unknown capabilities, bad collection names, public without a schema', () => {
    expect(normalizeCapabilities(undefined)).toBeUndefined()
    expect(normalizeCapabilities({ db: true, viewer: {} })).toEqual({ db: {}, viewer: {} })
    expect(() => normalizeCapabilities({ camera: {} })).toThrow(/unknown capability camera/)
    expect(() => normalizeCapabilities({ db: { collections: { _x: {} } } })).toThrow(/collection name/)
    expect(() => normalizeCapabilities({ db: { collections: { s: { public: true } } } })).toThrow(/schema/)
    expect(() => normalizeCapabilities({ db: { collections: { s: { schema: [{ name: '1x' }] } } } })).toThrow(/name/)
  })

  it('a schema error names the format, with an example; a simple JSON Schema is taken and turned into fields', () => {
    for (const schema of [
      [],
      'title',
      { type: 'object' },
      { type: 'object', properties: { tags: { type: 'array', items: { type: 'object' } } } },
    ]) {
      let message = ''
      try {
        normalizeCapabilities({ db: { collections: { notes: { schema } } } })
      } catch (e) {
        message = (e as Error).message
      }
      expect(message).toContain('collections.notes')
      expect(message).toContain('[{ name, type')
      expect(message).toContain('not JSON Schema')
      expect(message).toContain('"name": "title"')
    }
    const caps = normalizeCapabilities({
      db: {
        collections: {
          notes: {
            schema: {
              type: 'object',
              properties: {
                title: { type: 'string', title: 'Title' },
                votes: { type: 'integer', minimum: 0 },
                done: { type: 'boolean' },
                email: { type: 'string', format: 'email' },
                due: { type: 'string', format: 'date' },
                size: { type: 'string', enum: ['S', 'M'] },
                tags: { type: 'array', items: { enum: ['a', 'b'] } },
              },
              required: ['title'],
            },
          },
        },
      },
    })
    expect(caps?.db?.collections?.notes?.schema).toEqual([
      { name: 'title', type: 'text', label: 'Title', required: true },
      { name: 'votes', type: 'number', min: 0 },
      { name: 'done', type: 'checkbox' },
      { name: 'email', type: 'email' },
      { name: 'due', type: 'date' },
      { name: 'size', type: 'select', options: ['S', 'M'] },
      { name: 'tags', type: 'multiselect', options: ['a', 'b'] },
    ])
  })

  it('offers only what was declared; hello says who is viewing only with viewer', async () => {
    const none = await publish()
    expect((await err(call(none, ana, { op: 'db.query', args: { collection: 'rows' } }))).code).toBe('denied')
    expect((await err(call(none, ana, { op: 'ask.create', args: { question: 'hi?' } }))).code).toBe('denied')
    expect(await call(none, ana, { op: 'hello' })).toMatchObject({ capabilities: {}, artifact: { title: 'Tool' } })
    expect(await call(none, ana, { op: 'hello' })).not.toHaveProperty('viewer')
    const a = await publish({ db: {}, viewer: {} })
    expect(await call(a, ana, { op: 'hello' })).toMatchObject({ viewer: { id: 'con_ana', name: 'Ana' } })
    // The employee may always use the database.
    expect(await call(none, me, { op: 'db.set', args: { collection: 'rows', value: { n: 1 } } })).toMatchObject({ version: 1 })
  })

  it('a shared database: everyone sees the same documents, writes are attributed, versions compare-and-swap', async () => {
    const a = await publish({ db: {}, viewer: {} })
    const d = (await call(a, ana, { op: 'db.set', args: { collection: 'orders', id: 'o1', value: { dish: 'soup' } } })) as any
    expect(d).toMatchObject({ id: 'o1', version: 1, mine: true, createdBy: { kind: 'contact', id: 'con_ana', name: 'Ana' } })
    const seen = (await call(a, bo, { op: 'db.get', args: { collection: 'orders', id: 'o1' } })) as any
    expect(seen).toMatchObject({ value: { dish: 'soup' }, mine: false })
    const u = (await call(a, bo, {
      op: 'db.update',
      args: { collection: 'orders', id: 'o1', patch: { n: 2 }, ifVersion: 1 },
    })) as any
    expect(u).toMatchObject({ value: { dish: 'soup', n: 2 }, version: 2, updatedBy: { name: 'Bo' } })
    expect(
      (await err(call(a, ana, { op: 'db.update', args: { collection: 'orders', id: 'o1', patch: { n: 3 }, ifVersion: 1 } })))
        .code,
    ).toBe('conflict')
    const made = (await call(a, ana, { op: 'db.set', args: { collection: 'orders', value: { dish: 'bread' } } })) as any
    expect(made.id).toMatch(/^doc_/)
    const q = (await call(a, bo, { op: 'db.query', args: { collection: 'orders', where: { dish: 'soup' } } })) as any
    expect(q.docs.map((x: any) => x.id)).toEqual(['o1'])
    const ordered = (await call(a, bo, { op: 'db.query', args: { collection: 'orders', orderBy: { field: 'dish' } } })) as any
    expect(ordered.docs.map((x: any) => x.value.dish)).toEqual(['bread', 'soup'])
    expect(await call(a, ana, { op: 'db.delete', args: { collection: 'orders', id: 'o1' } })).toEqual({ deleted: true })
    expect(changes.map((c) => c.type)).toEqual(['db.created', 'db.updated', 'db.created', 'db.deleted'])
    // Nothing declared notify: no change wakes the session.
    expect(changes.every((c) => !c.notify)).toBe(true)
  })

  it('hides names without viewer, and refuses bad names, paths and where', async () => {
    const a = await publish({ db: {} })
    const d = (await call(a, ana, { op: 'db.set', args: { collection: 'votes', value: { v: 1 } } })) as any
    const other = (await call(a, bo, { op: 'db.get', args: { collection: 'votes', id: d.id } })) as any
    expect(other.createdBy).toEqual({ kind: 'contact', id: 'someone' })
    expect((await err(call(a, ana, { op: 'db.set', args: { collection: '_kit', value: {} } }))).code).toBe('validation')
    expect((await err(call(a, ana, { op: 'db.set', args: { collection: 'x', id: '../y', value: {} } }))).code).toBe('validation')
    expect((await err(call(a, ana, { op: 'db.set', args: { collection: 'x', value: [1] as any } }))).code).toBe('validation')
    expect(() => whereConditions({ 'a;drop': 1 })).toThrow(/field path/)
    expect(() => whereConditions({ a: { $regex: 'x' } })).toThrow(/regex/)
    expect(whereConditions({ score: { $gte: 3 }, team: 'a' })).toEqual([
      { field: 'value.score', op: 'gte', value: 3 },
      { field: 'value.team', op: 'eq', value: 'a' },
    ])
  })

  it('collection rules: schema checked on the server, one per viewer, own visibility, read-only, notify', async () => {
    const a = await publish({
      db: {
        collections: {
          answers: {
            schema: [
              { name: 'name', type: 'text', required: true },
              { name: 'size', type: 'select', options: ['S', 'M'] },
            ],
            perViewer: true,
            visibility: 'own',
            notify: true,
          },
          numbers: { readOnly: true },
        },
      },
    })
    expect((await err(call(a, ana, { op: 'db.set', args: { collection: 'answers', value: { size: 'S' } } }))).message).toMatch(
      /name is required/,
    )
    expect(
      (await err(call(a, ana, { op: 'db.set', args: { collection: 'answers', value: { name: 'Ana', size: 'XL' } } }))).message,
    ).toMatch(/one of S, M/)
    expect(
      (await err(call(a, ana, { op: 'db.set', args: { collection: 'answers', value: { name: 'Ana', admin: true } } }))).message,
    ).toMatch(/not a field/)
    const mine = (await call(a, ana, { op: 'db.set', args: { collection: 'answers', value: { name: 'Ana', size: 'S' } } })) as any
    expect(mine.id).toBe('con_ana')
    // Answering again changes the same one.
    await call(a, ana, { op: 'db.set', args: { collection: 'answers', value: { name: 'Ana', size: 'M' } } })
    expect(
      (await err(call(a, bo, { op: 'db.set', args: { collection: 'answers', id: 'con_ana', value: { name: 'Bo' } } }))).code,
    ).toBe('denied')
    await call(a, bo, { op: 'db.set', args: { collection: 'answers', value: { name: 'Bo' } } })
    // Each sees only their own; a manager and the employee see all.
    const anaSees = (await call(a, ana, { op: 'db.query', args: { collection: 'answers' } })) as any
    expect(anaSees.docs.map((d: any) => d.id)).toEqual(['con_ana'])
    expect(await call(a, bo, { op: 'db.get', args: { collection: 'answers', id: 'con_ana' } })).toBeNull()
    const all = (await call(a, me, { op: 'db.query', args: { collection: 'answers' } })) as any
    expect(all.docs).toHaveLength(2)
    const mgr = (await call(a, { ...bo, manager: true } as RuntimeCaller, {
      op: 'db.query',
      args: { collection: 'answers' },
    })) as any
    expect(mgr.docs).toHaveLength(2)
    expect(await call(a, bo, { op: 'db.delete', args: { collection: 'answers', id: 'con_ana' } })).toEqual({ deleted: false })
    // Read-only for viewers, not for the employee.
    expect((await err(call(a, ana, { op: 'db.set', args: { collection: 'numbers', value: { n: 1 } } }))).code).toBe('denied')
    await call(a, me, { op: 'db.set', args: { collection: 'numbers', id: 'spec', value: { n: 1 } } })
    expect(await call(a, ana, { op: 'db.get', args: { collection: 'numbers', id: 'spec' } })).toMatchObject({ value: { n: 1 } })
    // Viewers' writes to a notify collection wake the session; the employee's own don't.
    expect(changes.filter((c) => c.collection === 'answers').map((c) => [c.type, c.notify])).toEqual([
      ['db.created', true],
      ['db.updated', true],
      ['db.created', true],
    ])
    expect(changes.find((c) => c.collection === 'numbers')?.notify).toBe(false)
  })

  it('public submissions only into a public collection, adding only', async () => {
    const a = await publish({
      db: { collections: { signups: { schema: [{ name: 'email', type: 'email', required: true }], public: true } } },
    })
    const d = (await call(a, anon, { op: 'db.set', args: { collection: 'signups', value: { email: 'ana@example.com' } } })) as any
    expect(d.createdBy).toMatchObject({ kind: 'public' })
    expect((await err(call(a, anon, { op: 'db.set', args: { collection: 'signups', value: { email: 'nope' } } }))).code).toBe(
      'validation',
    )
    expect((await err(call(a, anon, { op: 'db.query', args: { collection: 'signups' } }))).code).toBe('denied')
    expect((await err(call(a, anon, { op: 'db.set', args: { collection: 'other', value: {} } }))).code).toBe('denied')
    expect((await err(call(a, anon, { op: 'db.update', args: { collection: 'signups', id: d.id, patch: {} } }))).code).toBe(
      'denied',
    )
  })

  it("limits: a document's size, a collection's documents, the artifact's bytes", async () => {
    const small = createArtifacts({
      records,
      storage: memoryStorage(),
      files: createFiles({ records, storage: memoryStorage() }),
      clock,
    })
    const a = (await small.publish({ employeeId: emp, title: 'T', html: 'x', capabilities: { db: {} } })).artifact
    const big = 'x'.repeat(70 * 1024)
    expect((await err(small.runtime.call(a, ana, { op: 'db.set', args: { collection: 'c', value: { big } } }))).code).toBe(
      'limit',
    )
    // Lower limits to see the others.
    const tiny = createArtifacts({
      records,
      storage: memoryStorage(),
      files: createFiles({ records, storage: memoryStorage() }),
      clock,
    })
    ;(tiny.runtime.limits as { collectionDocs: number; artifactBytes: number }).collectionDocs = 2
    await tiny.runtime.call(a, ana, { op: 'db.set', args: { collection: 'c', value: { n: 1 } } })
    await tiny.runtime.call(a, ana, { op: 'db.set', args: { collection: 'c', value: { n: 2 } } })
    expect((await err(tiny.runtime.call(a, ana, { op: 'db.set', args: { collection: 'c', value: { n: 3 } } }))).message).toMatch(
      /2 documents/,
    )
    ;(tiny.runtime.limits as { artifactBytes: number }).artifactBytes = 30
    expect(
      (await err(tiny.runtime.call(a, ana, { op: 'db.set', args: { collection: 'd', value: { n: 'abcdefghijkl' } } }))).message,
    ).toMatch(/at its limit/)
  })

  it("a viewer's own store persists per person", async () => {
    const a = await publish({ viewer: {} })
    await call(a, ana, { op: 'viewer.set', args: { key: 'draft', value: { text: 'hi' } } })
    expect(await call(a, ana, { op: 'viewer.get', args: { key: 'draft' } })).toEqual({ text: 'hi' })
    expect(await call(a, bo, { op: 'viewer.get', args: { key: 'draft' } })).toBeNull()
    expect(await call(a, ana, { op: 'viewer.keys' })).toEqual(['draft'])
    expect((await err(call(a, anon, { op: 'viewer.get', args: { key: 'draft' } }))).code).toBe('denied')
    expect(await arts.runtime.viewerEntries(a)).toMatchObject([{ viewer: 'con_ana', key: 'draft', value: { text: 'hi' } }])
    expect(await call(a, ana, { op: 'viewer.delete', args: { key: 'draft' } })).toEqual({ deleted: true })
  })

  it('files: types and sizes capped; listed and read back', async () => {
    const a = await publish({ files: { maxBytes: 10, types: ['image/*', '.csv'], notify: true } })
    const b64 = (s: string) => Buffer.from(s).toString('base64')
    const up = (await call(a, ana, { op: 'files.upload', args: { name: 'a.csv', type: 'text/csv', base64: b64('a,b') } })) as any
    expect(up).toMatchObject({ name: 'a.csv', size: 3, mine: true })
    expect(
      (await err(call(a, ana, { op: 'files.upload', args: { name: 'x.exe', type: 'application/x', base64: b64('1') } }))).code,
    ).toBe('validation')
    expect(
      (await err(call(a, ana, { op: 'files.upload', args: { name: 'b.csv', type: 'text/csv', base64: b64('x'.repeat(20)) } })))
        .code,
    ).toBe('limit')
    expect((await call(a, bo, { op: 'files.list' })) as any[]).toHaveLength(1)
    const got = (await call(a, bo, { op: 'files.get', args: { id: up.id } })) as any
    expect(Buffer.from(got.base64, 'base64').toString()).toBe('a,b')
    expect((await arts.runtime.readUpload(a, up.id)).upload.name).toBe('a.csv')
    expect(changes.at(-1)).toMatchObject({ type: 'files.uploaded', notify: true })
  })

  it('ask: a question waits for the answer; only its asker sees it; always wakes the session', async () => {
    const a = await publish({ ask: {} })
    const q = (await call(a, ana, { op: 'ask.create', args: { question: 'Which plan fits a team of 5?' } })) as any
    expect(q).toMatchObject({ status: 'pending' })
    expect(changes.at(-1)).toMatchObject({ type: 'ask.created', askId: q.id, notify: true })
    expect((await err(call(a, bo, { op: 'ask.get', args: { id: q.id } }))).code).toBe('not_found')
    await arts.runtime.answer(a, q.id, 'The Team plan.', emp)
    expect(await call(a, ana, { op: 'ask.get', args: { id: q.id } })).toMatchObject({
      status: 'answered',
      answer: 'The Team plan.',
    })
    expect((await err(call(a, ana, { op: 'ask.create', args: { question: 'x'.repeat(5000) } }))).code).toBe('validation')
  })

  it('a new version without capabilities takes them away; deleting the artifact drops its data', async () => {
    const a = await publish({ db: {} })
    await call(a, ana, { op: 'db.set', args: { collection: 'c', value: { n: 1 } } })
    const v2 = (await arts.publish({ employeeId: emp, id: a.id, html: '<p>v2</p>' })).artifact
    expect((await err(call(v2, ana, { op: 'db.query', args: { collection: 'c' } }))).code).toBe('denied')
    expect(await arts.runtime.collections(v2)).toEqual([{ name: 'c', docs: 1, bytes: expect.any(Number) }])
    await arts.delete(a.id)
    expect((await records.query('artifact_doc', { where: { artifactId: a.id } })).items).toHaveLength(0)
  })

  it('refuses files in the reserved _kit/ and _mp/ directories', async () => {
    await expect(arts.publish({ employeeId: emp, title: 'T', html: 'x', entry: '_kit/kit.css' })).rejects.toThrow(/reserved/)
  })
})
