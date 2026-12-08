import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ValidationError, createEventBus, type Clock } from '@mp/core'
import { createRecords, type Records } from '@mp/records'
import { memoryStore } from '@mp/store'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import {
  FILE_CHANGED,
  createFiles,
  directoryStorage,
  memoryStorage,
  type FileChanged,
  type FileStorage,
  type FilesService,
} from '../src/index.ts'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const TTL = 7 * DAY

const roots: string[] = []
afterAll(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true })
})
const tempDir = async () => {
  const d = await mkdtemp(join(tmpdir(), 'mp-files-tmp-'))
  roots.push(d)
  return d
}
const storages: [string, () => Promise<FileStorage>][] = [
  ['memory', async () => memoryStorage()],
  ['directory', async () => directoryStorage({ root: await tempDir() })],
]

describe.each(storages)('/tmp expiry on %s storage', (name, makeStorage) => {
  let records: Records
  let storage: FileStorage
  let fs: FilesService
  let a: string
  let person: string
  let bus: ReturnType<typeof createEventBus>
  let changes: FileChanged[]
  let now: number
  const clock: Clock = { now: () => now, iso: () => new Date(now).toISOString() }

  const make = (s: FileStorage) => createFiles({ records, storage: s, bus, clock, tmpTtlMs: TTL })

  beforeEach(async () => {
    records = createRecords({ store: memoryStore() })
    records.kinds.define({ kind: 'contact', prefix: 'con', core: [{ name: 'name', type: 'string' }] })
    records.kinds.define({ kind: 'employee', prefix: 'emp', core: [{ name: 'contactId', type: 'ref' }] })
    const aC = (await records.create('contact', { name: 'A' })).id
    person = (await records.create('contact', { name: 'Ana' })).id
    a = (await records.create('employee', { contactId: aC })).id
    storage = await makeStorage()
    bus = createEventBus()
    changes = []
    bus.subscribe(FILE_CHANGED, (m) => void changes.push(m.payload as FileChanged))
    now = Date.now()
    fs = make(storage)
  })

  const exists = async (p: string) => (await storage.stat(a, p)) !== null

  it('gives files under /tmp the default lifetime from their last modification, and nothing else', async () => {
    const f = await fs.write(a, '/tmp/export.csv', 'x,y\n')
    await fs.write(a, '/keep.txt', 'k')
    expect(f.expiresAt).toBe(new Date(f.version + TTL).toISOString())
    expect((await fs.read(a, '/tmp/export.csv')).expiresAt).toBe(f.expiresAt)
    expect((await fs.list(a, '/tmp')).map((e) => [e.name, e.expiresAt])).toEqual([['export.csv', f.expiresAt]])
    expect((await fs.list(a, '/tmp/export.csv'))[0]!.expiresAt).toBe(f.expiresAt)
    const root = await fs.list(a)
    expect(root.find((e) => e.name === 'keep.txt')!.expiresAt).toBeUndefined()
    expect(root.find((e) => e.name === 'tmp')!.expiresAt).toBeUndefined()
    expect((await fs.read(a, '/keep.txt')).expiresAt).toBeUndefined()
    // Code names it /work/files/tmp/…: the same file.
    expect((await fs.read(a, '/work/files/tmp/export.csv')).expiresAt).toBe(f.expiresAt)

    expect(await fs.sweepTmp({ owners: [a], now: f.version + TTL - 1 })).toEqual({ deleted: 0 })
    expect(await exists('/tmp/export.csv')).toBe(true)
    expect(await fs.sweepTmp({ owners: [a], now: f.version + TTL })).toEqual({ deleted: 1 })
    expect(await exists('/tmp/export.csv')).toBe(false)
    expect(await exists('/keep.txt')).toBe(true)
    await bus.idle()
    expect(changes.at(-1)).toEqual({
      ownerEmployeeId: a,
      op: 'delete',
      path: '/tmp/export.csv',
      actor: { type: 'system', id: 'files.tmp-sweep' },
    })
  })

  it('renews the default lifetime on every write', async () => {
    const v1 = await fs.write(a, '/tmp/a.txt', '1')
    // A newer write, as code would make it.
    await storage.write(a, '/tmp/a.txt', new TextEncoder().encode('2'))
    // Its version is always later than the one it replaced, so it isn't expired yet.
    expect(await fs.sweepTmp({ owners: [a], now: v1.version + TTL })).toEqual({ deleted: 0 })
    const later = await fs.read(a, '/tmp/a.txt')
    expect(later.expiresAt).toBe(new Date(later.version + TTL).toISOString())
  })

  it('takes a lifetime per file, shorter or longer, until the next write', async () => {
    const short = await fs.write(a, '/tmp/short.csv', 's', { expiresInMs: 2 * HOUR })
    expect(short.expiresAt).toBe(new Date(now + 2 * HOUR).toISOString())
    const long = await fs.write(a, '/tmp/long.csv', 'l', { expiresInMs: 30 * DAY })
    expect(long.expiresAt).toBe(new Date(now + 30 * DAY).toISOString())
    expect((await fs.list(a, '/tmp')).map((e) => [e.name, e.expiresAt])).toEqual([
      ['long.csv', long.expiresAt],
      ['short.csv', short.expiresAt],
    ])

    expect(await fs.sweepTmp({ owners: [a], now: now + 2 * HOUR - 1 })).toEqual({ deleted: 0 })
    expect(await fs.sweepTmp({ owners: [a], now: now + 2 * HOUR })).toEqual({ deleted: 1 })
    expect(await exists('/tmp/short.csv')).toBe(false)
    expect(await fs.sweepTmp({ owners: [a], now: now + 8 * DAY })).toEqual({ deleted: 0 })
    expect(await exists('/tmp/long.csv')).toBe(true)
    expect(await fs.sweepTmp({ owners: [a], now: now + 30 * DAY })).toEqual({ deleted: 1 })
    expect((await records.query('fs_expiry')).items).toEqual([])

    // A write without it puts the file back on the default.
    await fs.write(a, '/tmp/c.txt', 'c', { expiresInMs: 30 * DAY })
    const back = await fs.write(a, '/tmp/c.txt', 'c2')
    expect(back.expiresAt).toBe(new Date(back.version + TTL).toISOString())
    expect((await records.query('fs_expiry')).items).toEqual([])
  })

  it('ignores a per-file lifetime once code rewrote the file', async () => {
    await fs.write(a, '/tmp/r.txt', 'r', { expiresInMs: 30 * DAY })
    const s = await storage.write(a, '/tmp/r.txt', new TextEncoder().encode('by code'))
    expect((await fs.read(a, '/tmp/r.txt')).expiresAt).toBe(new Date(Math.floor(s.mtimeMs) + TTL).toISOString())
    expect(await fs.sweepTmp({ owners: [a], now: Math.floor(s.mtimeMs) + TTL })).toEqual({ deleted: 1 })
  })

  it('refuses a lifetime outside /tmp, or out of range', async () => {
    await expect(fs.write(a, '/notes/a.md', 'a', { expiresInMs: HOUR })).rejects.toThrow(/only files under \/tmp expire/)
    await expect(fs.write(a, '/tmp', 'a', { expiresInMs: HOUR })).rejects.toThrow(ValidationError)
    await expect(fs.write(a, '/tmp/a', 'a', { expiresInMs: 1000 })).rejects.toThrow(/at least a minute/)
    await expect(fs.write(a, '/tmp/a', 'a', { expiresInMs: 401 * DAY })).rejects.toThrow(/at most 400 days/)
    await expect(fs.write(a, '/tmp/a', 'a', { expiresInMs: Number.NaN })).rejects.toThrow(ValidationError)
    expect(await exists('/tmp/a')).toBe(false)
  })

  it('carries lifetimes through moves: kept within /tmp, fresh into it, none out of it', async () => {
    const kept = await fs.write(a, '/tmp/k.txt', 'k', { expiresInMs: 3 * HOUR })
    await fs.move(a, '/tmp/k.txt', '/tmp/sub/k2.txt')
    expect((await fs.read(a, '/tmp/sub/k2.txt')).expiresAt).toBe(kept.expiresAt)

    // An old file moved into /tmp gets the default from the move, not from its modification time.
    await fs.write(a, '/old/report.csv', 'r')
    now += 30 * DAY
    await fs.move(a, '/old', '/tmp/old')
    expect((await fs.read(a, '/tmp/old/report.csv')).expiresAt).toBe(new Date(now + TTL).toISOString())
    expect(await fs.sweepTmp({ owners: [a], now: now + TTL - 1 })).toMatchObject({ deleted: 1 }) // only k2 (3 hours)
    expect(await exists('/tmp/old/report.csv')).toBe(true)

    // Out of /tmp: no expiry any more.
    await fs.move(a, '/tmp/old/report.csv', '/keep/report.csv')
    expect((await fs.read(a, '/keep/report.csv')).expiresAt).toBeUndefined()
    expect((await records.query('fs_expiry')).items).toEqual([])
    expect(await fs.sweepTmp({ owners: [a], now: now + 100 * DAY })).toEqual({ deleted: 0 })
    expect(await exists('/keep/report.csv')).toBe(true)
  })

  it('drops a lifetime with the file it belongs to', async () => {
    await fs.write(a, '/tmp/d/x.txt', 'x', { expiresInMs: 30 * DAY })
    await fs.delete(a, '/tmp/d', { recursive: true })
    expect((await records.query('fs_expiry')).items).toEqual([])
    // Deleted by code: the sweep cleans up the record.
    await fs.write(a, '/tmp/y.txt', 'y', { expiresInMs: 30 * DAY })
    await storage.delete(a, '/tmp/y.txt')
    await fs.sweepTmp({ owners: [a], now })
    expect((await records.query('fs_expiry')).items).toEqual([])
  })

  it('removes the grants of what it deletes, and only those', async () => {
    await fs.write(a, '/tmp/shared.csv', 's')
    await fs.write(a, '/tmp/fresh.csv', 'f', { expiresInMs: 30 * DAY })
    await fs.write(a, '/report.md', 'r')
    await fs.share(a, '/tmp/shared.csv', person)
    await fs.share(a, '/tmp/fresh.csv', person)
    await fs.share(a, '/report.md', person)
    const listed = await fs.forContact(person).list(`/shared/${a}/tmp`)
    expect(listed.map((e) => e.name)).toEqual(['fresh.csv', 'shared.csv'])
    expect(listed.every((e) => e.expiresAt)).toBe(true)
    expect(await fs.sweepTmp({ owners: [a], now: now + TTL + MIN })).toEqual({ deleted: 1 })
    expect((await fs.sharesOf(a)).map((s) => s.data.path).sort()).toEqual(['/report.md', '/tmp/fresh.csv'])
  })

  it('keeps a file written again after the sweep looked at it', async () => {
    await fs.write(a, '/tmp/busy.txt', 'old')
    // The write lands between the sweep's walk and its delete.
    const racing: FileStorage = {
      ...storage,
      async walk(owner, dir) {
        const out = await storage.walk(owner, dir)
        await storage.write(owner, '/tmp/busy.txt', new TextEncoder().encode('new'))
        return out
      },
    }
    const raced = make(racing)
    expect(await raced.sweepTmp({ owners: [a], now: now + TTL + DAY })).toEqual({ deleted: 0 })
    expect(new TextDecoder().decode(await storage.read(a, '/tmp/busy.txt'))).toBe('new')
  })

  it('runs concurrently (several instances) without errors or double deletes', async () => {
    for (let i = 0; i < 12; i++) await fs.write(a, `/tmp/f${i}.txt`, String(i), i % 2 ? { expiresInMs: HOUR } : {})
    await fs.share(a, '/tmp/f3.txt', person)
    await bus.idle()
    changes = []
    const others = [make(storage), make(storage)]
    const results = await Promise.all([fs, ...others].map((f) => f.sweepTmp({ owners: [a], now: now + TTL + DAY })))
    expect(results.reduce((n, r) => n + r.deleted, 0)).toBe(12)
    expect(await storage.walk(a, '/tmp')).toEqual([])
    expect((await records.query('fs_expiry')).items).toEqual([])
    expect(await fs.sharesOf(a)).toEqual([])
    await bus.idle()
    expect(changes.filter((c) => c.op === 'delete')).toHaveLength(12)
  })

  it('keeps going past an owner it cannot sweep, and ignores owners without /tmp', async () => {
    await fs.write(a, '/tmp/x', 'x')
    expect(await fs.sweepTmp({ owners: ['../bad', 'emp_none', a], now: now + TTL + DAY })).toEqual({ deleted: 1 })
  })

  it('leaves a plain file called /tmp alone', async () => {
    await fs.write(a, '/tmp', 'not a directory')
    expect((await fs.read(a, '/tmp')).expiresAt).toBeUndefined()
    expect(await fs.sweepTmp({ owners: [a], now: now + 100 * DAY })).toEqual({ deleted: 0 })
    expect(await exists('/tmp')).toBe(true)
  })

  if (name === 'directory') {
    it('never follows links out of /tmp, nor a /tmp that is a link', async () => {
      const outside = await tempDir()
      await writeFile(join(outside, 'secret.txt'), 'secret')
      await mkdir(join(outside, 'dir'))
      await writeFile(join(outside, 'dir', 'inner.txt'), 'inner')
      const home = await storage.localPath!(a)
      await mkdir(join(home, 'tmp'), { recursive: true })
      await symlink(join(outside, 'secret.txt'), join(home, 'tmp', 'link.txt'))
      await symlink(join(outside, 'dir'), join(home, 'tmp', 'dirlink'))
      expect(await fs.sweepTmp({ owners: [a], now: now + 100 * DAY })).toEqual({ deleted: 0 })
      expect((await readdir(outside)).sort()).toEqual(['dir', 'secret.txt'])
      expect(await readdir(join(outside, 'dir'))).toEqual(['inner.txt'])

      // /tmp itself a link to somewhere else.
      await rm(join(home, 'tmp'), { recursive: true })
      await symlink(join(outside, 'dir'), join(home, 'tmp'))
      expect(await fs.sweepTmp({ owners: [a], now: now + 100 * DAY })).toEqual({ deleted: 0 })
      expect(await readdir(join(outside, 'dir'))).toEqual(['inner.txt'])
    })

    it('removes empty directories under /tmp once they are old, and keeps ones in use', async () => {
      const home = await storage.localPath!(a)
      await mkdir(join(home, 'tmp', 'empty', 'deeper'), { recursive: true })
      await fs.write(a, '/tmp/used/f.txt', 'f', { expiresInMs: 30 * DAY })
      expect(await fs.sweepTmp({ owners: [a], now })).toEqual({ deleted: 0 })
      expect(await readdir(join(home, 'tmp', 'empty'))).toEqual(['deeper'])
      await fs.sweepTmp({ owners: [a], now: now + TTL + DAY })
      expect((await readdir(join(home, 'tmp'))).sort()).toEqual(['used'])
      // The last file going takes its now-empty directories with it.
      await fs.sweepTmp({ owners: [a], now: now + 31 * DAY })
      expect(await readdir(home)).toEqual([])
    })
  }
})
