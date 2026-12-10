import { posix } from 'node:path'
import { ConflictError, ManualClock, NotFoundError, createEventBus } from '@mp/core'
import { createRecords, type Records } from '@mp/records'
import { memoryStore } from '@mp/store'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_SKILL_SOURCE_LIMITS,
  type FakeSkillSource,
  SKILL_FILE_MAX_BYTES,
  SKILL_MAX_BYTES,
  SKILL_MAX_FILES,
  type SkillBlobStore,
  type SkillSources,
  type SkillTree,
  type SkillTreeStorage,
  type SkillsService,
  collapseDuplicates,
  createSkillSources,
  createSkillTree,
  createSkills,
  discoverSkills,
  fakeSkillSource,
  memorySkillBlobs,
  planSkillTree,
  safeRelPath,
  skillKey,
  skillSlug,
} from '../src/index.ts'

/** A storage in memory with the semantics the tree needs (atomic writes, implicit directories). */
function memTree(hooks: { beforeWrite?: (path: string) => Promise<void> } = {}) {
  const files = new Map<string, { bytes: Uint8Array; mtimeMs: number }>()
  let tick = 0
  const key = (o: string, p: string) => `${o}:${p}`
  const storage: SkillTreeStorage = {
    async read(o, p) {
      const f = files.get(key(o, p))
      if (!f) throw new NotFoundError('file', p)
      return new Uint8Array(f.bytes)
    },
    async stat(o, p) {
      const f = files.get(key(o, p))
      if (f) return { path: p, type: 'file', size: f.bytes.byteLength, mtimeMs: f.mtimeMs }
      return [...files.keys()].some((k) => k.startsWith(`${key(o, p)}/`)) ? { path: p, type: 'dir', size: 0, mtimeMs: 0 } : null
    },
    async write(o, p, bytes) {
      await hooks.beforeWrite?.(p)
      const f = { bytes: new Uint8Array(bytes), mtimeMs: ++tick }
      files.set(key(o, p), f)
      return { path: p, size: bytes.byteLength, mtimeMs: f.mtimeMs }
    },
    async walk(o, dir = '/') {
      const prefix = dir === '/' ? `${o}:/` : `${key(o, dir)}/`
      return [...files.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .map(([k, f]) => ({ path: k.slice(o.length + 1), type: 'file' as const, size: f.bytes.byteLength, mtimeMs: f.mtimeMs }))
        .sort((a, b) => a.path.localeCompare(b.path))
    },
    async delete(o, p, opts = {}) {
      if (files.delete(key(o, p))) return
      const inside = [...files.keys()].filter((k) => k.startsWith(`${key(o, p)}/`))
      if (!inside.length) throw new NotFoundError('file', p)
      if (!opts.recursive) throw new Error('not empty')
      for (const k of inside) files.delete(k)
    },
  }
  const text = (p: string) => {
    const f = files.get(key('skills', p))
    return f ? new TextDecoder().decode(f.bytes) : null
  }
  const paths = () =>
    [...files.keys()]
      .filter((k) => k.startsWith('skills:'))
      .map((k) => k.slice('skills:'.length))
      .sort()
  return { storage, files, text, paths }
}

const md = (name: string, description: string, body = `# ${name}\n\nDo the thing.`) =>
  `---\nname: ${name}\ndescription: ${description}\nlicense: test\n---\n\n${body}\n`

/** A pack in the shape real ones have: skills linking to shared folders above them. */
const PACK = {
  'README.md': '# Toolkit',
  'skills/eval-writer/SKILL.md': md(
    'eval-writer',
    'Write evals',
    'Use [the spec](../../templates/ai/eval-spec.md) as the template.',
  ),
  'skills/eval-writer/notes.md': 'notes',
  'skills/brand-check/SKILL.md': md('brand-check', 'Check brand rules', 'Fonts are in ../../assets/fonts.'),
  'templates/ai/eval-spec.md': '# Eval spec\n',
  'assets/fonts/display.woff2': new Uint8Array([0, 1, 2, 3, 0, 255]),
  'scripts/run.sh': '#!/bin/sh\necho run\n',
  'link.md': { symlink: 'README.md' },
}

let clock: ManualClock
let records: Records
let skills: SkillsService
let blobs: SkillBlobStore
let gh: FakeSkillSource
let svc: SkillSources
let mem: ReturnType<typeof memTree>
let tree: SkillTree
let projectId: string

beforeEach(async () => {
  clock = new ManualClock()
  records = createRecords({ store: memoryStore({ clock }) })
  records.kinds.define({ kind: 'project', prefix: 'pro', core: [{ name: 'name', type: 'string' }] })
  skills = createSkills({ records })
  projectId = (await records.create('project', { name: 'Checkout' })).id
  blobs = memorySkillBlobs()
  gh = fakeSkillSource({ 'example-org/toolkit': PACK })
  svc = createSkillSources({ skills, fetcher: gh, sources: async () => ['example-org/toolkit'], clock, blobs })
  mem = memTree()
  tree = createSkillTree({ skills, storage: mem.storage, blobs })
})

describe('folder names', () => {
  it('slugs names, keeps paths inside their folder', () => {
    expect(skillSlug('Showing a UI change')).toBe('showing-a-ui-change')
    expect(skillSlug('Ünïcode / Names!')).toBe('unicode-names')
    expect(skillSlug('...')).toBe('skill')
    expect(safeRelPath('a/b.md')).toBe('a/b.md')
    for (const bad of ['../x', '/etc/passwd', 'a/../b', 'a//b', 'a\\b', '', './a']) expect(safeRelPath(bad)).toBeNull()
  })
})

describe('sync from records', () => {
  it('writes, updates, renames, switches off and deletes skill folders', async () => {
    const k = await skills.create({
      name: 'Release notes',
      description: 'Write release notes',
      body: 'Collect merged changes.',
      files: [
        { path: 'templates/notes.md', content: '## Highlights\n' },
        { path: '../escape.md', content: 'never written' },
        { path: 'SKILL.md', content: 'never written either: SKILL.md is made from the record' },
      ],
    })
    await tree.reconcile()
    expect(mem.paths()).toEqual(['/release-notes/SKILL.md', '/release-notes/templates/notes.md'])
    expect(mem.text('/release-notes/SKILL.md')).toContain('name: Release notes')
    expect(mem.text('/release-notes/SKILL.md')).toContain('Collect merged changes.')
    expect(await tree.folderOf(k.id)).toBe('/skills/release-notes')

    await skills.update(k.id, { body: 'Collect merged changes, newest first.' })
    const r = await tree.reconcile()
    expect(mem.text('/release-notes/SKILL.md')).toContain('newest first')
    expect(r).toMatchObject({ written: 1, deleted: 0, errors: [] })

    await skills.update(k.id, { name: 'Changelog' })
    await tree.reconcile()
    expect(mem.paths()).toEqual(['/changelog/SKILL.md', '/changelog/templates/notes.md'])

    await skills.update(k.id, { enabled: false })
    await tree.reconcile()
    expect(mem.paths()).toEqual([])
    expect(await tree.folderOf(k.id)).toBeNull()

    await skills.update(k.id, { enabled: true })
    await tree.reconcile()
    expect(mem.paths()).toHaveLength(2)
    await skills.remove(k.id)
    await tree.reconcile()
    expect(mem.paths()).toEqual([])
  })

  it('puts project skills under projects/<id>, keeps names unique per scope and reserves projects', async () => {
    await skills.create({ name: 'Deploy', description: 'd', body: 'company' })
    await skills.create({ name: 'Deploy', description: 'd', body: 'project', scope: { type: 'project', projectId } })
    await skills.create({ name: 'deploy!', description: 'd', body: 'same slug' })
    await skills.create({ name: 'Projects', description: 'd', body: 'a skill called projects' })
    await tree.reconcile()
    expect(mem.paths()).toEqual([
      '/deploy-2/SKILL.md',
      '/deploy/SKILL.md',
      `/projects-2/SKILL.md`,
      `/projects/${projectId}/deploy/SKILL.md`,
    ])
  })

  it('rebuilds the tree from the records: missing, changed and stray files', async () => {
    await skills.create({ name: 'lunch', description: 'd', body: 'Order lunch.', files: [{ path: 'menu.txt', content: 'soup' }] })
    await tree.reconcile()
    await mem.storage.delete('skills', '/lunch/menu.txt')
    await mem.storage.write('skills', '/lunch/SKILL.md', new TextEncoder().encode('tampered'))
    await mem.storage.write('skills', '/stray/file.txt', new TextEncoder().encode('left over'))
    // A new process knows nothing of what was written before: it reads and compares.
    const fresh = createSkillTree({ skills, storage: mem.storage, blobs })
    const r = await fresh.reconcile()
    expect(r).toMatchObject({ written: 2, deleted: 1, errors: [] })
    expect(mem.paths()).toEqual(['/lunch/SKILL.md', '/lunch/menu.txt'])
    expect(mem.text('/lunch/SKILL.md')).toContain('Order lunch.')
    // Nothing to do the second time.
    expect(await fresh.reconcile()).toMatchObject({ written: 0, deleted: 0 })
  })

  it('keeps going past a file it cannot write, and says which', async () => {
    const failing = memTree({
      async beforeWrite(p) {
        if (p.endsWith('/bad.txt')) throw new Error('disk full')
      },
    })
    const t = createSkillTree({ skills, storage: failing.storage, blobs })
    await skills.create({
      name: 'x',
      description: 'd',
      body: 'b',
      files: [
        { path: 'bad.txt', content: 'b' },
        { path: 'good.txt', content: 'g' },
      ],
    })
    const r = await t.reconcile()
    expect(r.errors).toEqual([{ path: '/x/bad.txt', error: 'disk full' }])
    expect(failing.paths()).toEqual(['/x/SKILL.md', '/x/good.txt'])
  })

  it('syncs on every change published on the bus', async () => {
    const bus = createEventBus()
    const r2 = createRecords({ store: memoryStore({ clock, bus }) })
    const s2 = createSkills({ records: r2 })
    const m2 = memTree()
    const t2 = createSkillTree({ skills: s2, storage: m2.storage, blobs })
    const off = t2.watch(bus)
    const k = await s2.create({ name: 'watched', description: 'd', body: 'v1' })
    await bus.idle()
    await t2.reconcile()
    expect(m2.text('/watched/SKILL.md')).toContain('v1')
    off()
    await s2.update(k.id, { body: 'v2' })
    await bus.idle()
    expect(m2.text('/watched/SKILL.md')).toContain('v1')
  })
})

describe('races', () => {
  it('two quick edits end with the latest on disk', async () => {
    const k = await skills.create({ name: 'race', description: 'd', body: 'v1' })
    const a = skills.update(k.id, { body: 'v2' }).then(() => tree.reconcile())
    const b = skills.update(k.id, { body: 'v3' }).then(() => tree.reconcile())
    const c = tree.reconcile()
    await Promise.all([a, b, c])
    expect(mem.text('/race/SKILL.md')).toContain('v3')
  })

  it('an edit landing while a sync writes is picked up by the same sync', async () => {
    const k = await skills.create({ name: 'mid', description: 'd', body: 'before' })
    let edited = false
    const racy = memTree({
      async beforeWrite() {
        if (edited) return
        edited = true
        // Another instance saves a new version while this one is writing the old one.
        await skills.update(k.id, { body: 'after' })
      },
    })
    const t = createSkillTree({ skills, storage: racy.storage, blobs })
    await t.reconcile()
    expect(racy.text('/mid/SKILL.md')).toContain('after')
  })
})

describe('installed skills and packs', () => {
  it('writes an installed skill with its binary files, the SKILL.md as installed and an EXTERNAL.md', async () => {
    gh.set('example-org/single', {
      'brand/SKILL.md': md('brand', 'Brand rules'),
      'brand/logo.png': new Uint8Array([137, 80, 78, 71, 0, 9]),
    })
    const k = await svc.install({ repo: 'example-org/single', path: 'brand' })
    await tree.reconcile()
    expect(mem.paths()).toEqual(['/brand/EXTERNAL.md', '/brand/SKILL.md', '/brand/logo.png'])
    // As installed (front matter it had included), until edited here.
    expect(mem.text('/brand/SKILL.md')).toContain('license: test')
    expect([...(await mem.storage.read('skills', '/brand/logo.png'))]).toEqual([137, 80, 78, 71, 0, 9])
    expect(mem.text('/brand/EXTERNAL.md')).toContain('example-org/single')
    await skills.update(k.id, { body: 'Our own rules.' })
    await tree.reconcile()
    expect(mem.text('/brand/SKILL.md')).not.toContain('license: test')
    expect(mem.text('/brand/SKILL.md')).toContain('Our own rules.')
  })

  it('installs a pack once, with its structure, so relative links resolve on disk', async () => {
    await expect(svc.install({ repo: 'example-org/toolkit', path: '' })).rejects.toThrow(/install it as a pack/)
    const first = await svc.install({ repo: 'example-org/toolkit', path: '', pack: true })
    const all = await skills.list()
    expect(all.map((k) => k.data.name).sort()).toEqual(['brand-check', 'eval-writer'])
    expect(first.data.pack).toMatchObject({ dir: 'skills/brand-check' })
    const [pack] = await skills.listPacks()
    expect(pack!.data.name).toBe('toolkit')
    // Symlinks never go in.
    expect(pack!.data.files.map((f) => f.path)).not.toContain('link.md')
    await tree.reconcile()
    expect(mem.paths()).toEqual([
      '/toolkit/EXTERNAL.md',
      '/toolkit/README.md',
      '/toolkit/assets/fonts/display.woff2',
      '/toolkit/scripts/run.sh',
      '/toolkit/skills/brand-check/SKILL.md',
      '/toolkit/skills/eval-writer/SKILL.md',
      '/toolkit/skills/eval-writer/notes.md',
      '/toolkit/templates/ai/eval-spec.md',
    ])
    const evalWriter = all.find((k) => k.data.name === 'eval-writer')!
    const folder = (await tree.folderOf(evalWriter.id))!
    expect(folder).toBe('/skills/toolkit/skills/eval-writer')
    // The link in its SKILL.md, from its folder, lands on the pack's template.
    const target = posix.join(folder, '../../templates/ai/eval-spec.md').replace(/^\/skills/, '')
    expect(mem.text(target)).toBe('# Eval spec\n')
    const view = (await tree.describe(evalWriter.id))!
    expect(view.files).toEqual([
      { path: 'notes.md', size: 5 },
      { path: 'SKILL.md', size: expect.any(Number) },
    ])
    expect(view.pack).toEqual({
      path: '/skills/toolkit',
      entries: ['EXTERNAL.md', 'README.md', 'assets/', 'scripts/', 'skills/', 'templates/'],
    })
  })

  it('updates the whole pack from one of its skills, adding and removing skills', async () => {
    const first = await svc.install({ repo: 'example-org/toolkit', path: '', pack: true })
    const { 'skills/brand-check/SKILL.md': _gone, ...rest } = PACK
    gh.set('example-org/toolkit', {
      ...rest,
      'templates/ai/eval-spec.md': '# Eval spec v2\n',
      'skills/triage/SKILL.md': md('triage', 'Triage bugs'),
    })
    clock.advance(3600_001)
    const ew = (await skills.list()).find((k) => k.data.name === 'eval-writer')!
    expect((await svc.status(ew))!.updateAvailable).toBe(true)
    const diff = await svc.diff(ew.id)
    expect(diff.changes.map((c) => c.field)).toEqual(
      expect.arrayContaining(['file:templates/ai/eval-spec.md', 'file:skills/triage/SKILL.md']),
    )
    await svc.update(ew.id)
    expect((await skills.list()).map((k) => k.data.name).sort()).toEqual(['eval-writer', 'triage'])
    expect(await skills.get(first.id)).toBeNull()
    await tree.reconcile()
    expect(mem.text('/toolkit/templates/ai/eval-spec.md')).toBe('# Eval spec v2\n')
    expect(mem.text('/toolkit/skills/brand-check/SKILL.md')).toBeNull()
    expect(mem.text('/toolkit/skills/triage/SKILL.md')).toContain('Triage bugs')
    expect((await svc.status((await skills.get(ew.id))!))!.updateAvailable).toBe(false)
  })

  it('asks before an update replaces a pack skill edited here, and refuses taken names on install', async () => {
    await skills.create({ name: 'eval-writer', description: 'ours', body: 'ours' })
    await expect(svc.install({ repo: 'example-org/toolkit', path: '', pack: true })).rejects.toThrow(ConflictError)
    expect(await skills.listPacks()).toEqual([])
    await skills.remove((await skills.list())[0]!.id)
    await svc.install({ repo: 'example-org/toolkit', path: '', pack: true })
    const ew = (await skills.list()).find((k) => k.data.name === 'eval-writer')!
    await skills.update(ew.id, { body: 'Edited here.' })
    gh.set('example-org/toolkit', { ...PACK, 'README.md': '# Toolkit v2' })
    clock.advance(3600_001)
    await expect(svc.update(ew.id)).rejects.toThrow(/eval-writer was changed here/)
    await svc.update(ew.id, { confirm: true })
    expect((await skills.get(ew.id))!.data.body).toContain('../../templates')
  })

  it('switching off a pack skill removes its SKILL.md; removing the last skill removes the pack', async () => {
    await svc.install({ repo: 'example-org/toolkit', path: '', pack: true })
    const [a, b] = await skills.list()
    await skills.update(a!.id, { enabled: false })
    await tree.reconcile()
    expect(mem.paths().filter((p) => p.endsWith('SKILL.md'))).toEqual([`/toolkit/${b!.data.pack!.dir}/SKILL.md`])
    await skills.update(b!.id, { enabled: false })
    await tree.reconcile()
    expect(mem.paths()).toEqual([])
    await skills.remove(a!.id)
    expect(await skills.listPacks()).toHaveLength(1)
    await skills.remove(b!.id)
    expect(await skills.listPacks()).toEqual([])
  })

  it('stores a project pack under the project', async () => {
    await svc.install({ repo: 'example-org/toolkit', path: '', pack: true, scope: { type: 'project', projectId } })
    await tree.reconcile()
    expect(mem.paths()).toContain(`/projects/${projectId}/toolkit/templates/ai/eval-spec.md`)
  })
})

describe('duplicates and limits', () => {
  const AGENTS = {
    '.cursor/skills/review/SKILL.md': md('review', 'Review code'),
    '.claude/skills/review/SKILL.md': md('review', 'Review code'),
    '.agents/skills/review/SKILL.md': md('review', 'Review code'),
    '.github/skills/review/SKILL.md': md('review', 'Review code'),
    '.gemini/skills/plan/SKILL.md': md('plan', 'Plan work'),
    'skills/plan/SKILL.md': md('plan', 'Plan work'),
    '.agents/skills/ship/SKILL.md': md('ship', 'Ship it'),
    '.cursor/skills/ship/SKILL.md': md('ship', 'Ship it'),
  }

  it('lists a skill shipped in several agents’ folders once: .claude, then .agents, then the shortest path', async () => {
    expect(skillKey('.claude/skills/review')).toBe('skills/review')
    expect(skillKey('plugins/x/.cursor/skills/review')).toBe('skills/review')
    // Wherever a skills directory is: plugin and workspace copies are the same skill.
    expect(skillKey('cursor-plugin/skills/review')).toBe('skills/review')
    expect(skillKey('workspace/custom-skills/review')).toBe('skills/review')
    expect(skillKey('modules/regulated')).toBe('modules/regulated')
    const out = collapseDuplicates([
      { dir: '.cursor/skills/review' },
      { dir: '.claude/skills/review' },
      { dir: '.agents/skills/review' },
    ])
    expect(out).toEqual([{ dir: '.claude/skills/review', duplicates: ['.agents/skills/review', '.cursor/skills/review'] }])
    gh.set('example-org/agents', AGENTS)
    const src = await svc.inspect('example-org/agents')
    expect(src.skills.map((k) => k.path)).toEqual(['.agents/skills/ship', '.claude/skills/review', 'skills/plan'])
    await svc.install({ repo: 'example-org/agents', path: '', pack: true })
    expect((await skills.list()).map((k) => k.data.pack!.dir).sort()).toEqual([
      '.agents/skills/ship',
      '.claude/skills/review',
      'skills/plan',
    ])
    await tree.reconcile()
    // The copies are files of the pack, but not skills here.
    expect(mem.paths().filter((p) => p.endsWith('SKILL.md'))).toEqual([
      '/agents/.agents/skills/ship/SKILL.md',
      '/agents/.claude/skills/review/SKILL.md',
      '/agents/skills/plan/SKILL.md',
    ])
  })

  it('lists one skill shipped in many places once (live: 27 copies), leaves out test fixtures, keeps a different skill of the same name', () => {
    const md = (path: string, size: number) => ({ type: 'blob', mode: '100644', path, sha: path, size }) as never
    const places = ['.claude', '.cursor', '.gemini', '.pi', '.vibe', 'plugin', 'cursor-plugin', 'workspace/custom']
    const entries = [
      ...places.map((p, i) => md(`${p}${p.startsWith('workspace') ? '-skills' : '/skills'}/polish/SKILL.md`, 12_600 + i * 60)),
      md('tests/oracle/ws/.claude/skills/audit/SKILL.md', 900),
      md('tests/oracle/ws/.claude/skills/polish/SKILL.md', 12_700),
      // Another skill under the same folder name, a very different SKILL.md: not a copy.
      md('team/skills/polish/SKILL.md', 2_000),
    ]
    const found = collapseDuplicates(discoverSkills({ sha: 'root', entries, truncated: false } as never))
    expect(found.map((f) => f.dir)).toEqual(['.claude/skills/polish', 'team/skills/polish'])
    expect(found[0]!.duplicates).toHaveLength(places.length - 1)
    // A source that points inside a tests folder still lists its skills.
    expect(discoverSkills({ sha: 'root', entries, truncated: false } as never, 'tests/oracle').length).toBe(2)
  })

  it('fits real packs: about 5 MB per file, 20 MB and 2,000 files per skill or pack', async () => {
    expect(DEFAULT_SKILL_SOURCE_LIMITS).toMatchObject({
      fileBytes: SKILL_FILE_MAX_BYTES,
      skillBytes: SKILL_MAX_BYTES,
      files: SKILL_MAX_FILES,
    })
    expect([SKILL_FILE_MAX_BYTES, SKILL_MAX_BYTES, SKILL_MAX_FILES]).toEqual([5 * 1024 * 1024, 20 * 1024 * 1024, 2000])
    gh.set('example-org/big', {
      'a/SKILL.md': md('a', 'A'),
      'b/SKILL.md': md('b', 'B'),
      ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`data/f${i}.bin`, new Uint8Array(100).fill(i + 1)])),
      'data/huge.bin': new Uint8Array(600),
    })
    const limited = createSkillSources({
      skills,
      fetcher: gh,
      sources: async () => [],
      clock,
      blobs,
      limits: { fileBytes: 500, files: 5, skillBytes: 100_000 },
    })
    const plan = await limited.planPack({ repo: 'example-org/big', path: '' })
    // The SKILL.md files first: a limit never drops a skill.
    expect(plan.files.map((f) => f.path)).toEqual(['a/SKILL.md', 'b/SKILL.md', 'data/f0.bin', 'data/f1.bin', 'data/f2.bin'])
    expect(plan.skipped).toEqual([
      { path: 'data/f3.bin', reason: 'over the 5-file limit' },
      { path: 'data/f4.bin', reason: 'over the 5-file limit' },
      { path: 'data/f5.bin', reason: 'over the 5-file limit' },
      { path: 'data/huge.bin', reason: 'larger than 500 bytes' },
    ])
    await limited.install({ repo: 'example-org/big', path: '', pack: true })
    const [pack] = await skills.listPacks()
    expect(pack!.data.files).toHaveLength(5)
  })

  it('a plan of skills with nothing in records is empty', () => {
    expect(planSkillTree([], [])).toEqual({ files: new Map(), folders: new Map(), packs: new Map() })
  })
})

describe('channel skills in the tree', () => {
  const place = 'slack:C0TEST0001'

  it('puts channel skills under channels/<integration>/<channel id>, and reserves channels', async () => {
    await skills.create({ name: 'channels', description: 'd', body: 'b' })
    const k = await skills.create({ name: 'Lunch orders', description: 'd', body: 'b', scope: { type: 'channel', place } })
    await skills.create({
      name: 'Lunch orders',
      description: 'd',
      body: 'b',
      scope: { type: 'channel', place: 'chat:chn_test1' },
    })
    await skills.create({
      name: 'Lunch orders',
      description: 'd',
      body: 'b',
      scope: { type: 'channel', place: 'telegram:-1001234567890' },
    })
    await tree.reconcile()
    expect(mem.paths()).toEqual([
      '/channels-2/SKILL.md',
      '/channels/chat/chn_test1/lunch-orders/SKILL.md',
      '/channels/slack/C0TEST0001/lunch-orders/SKILL.md',
      '/channels/telegram/-1001234567890/lunch-orders/SKILL.md',
    ])
    expect(await tree.folderOf(k.id)).toBe('/skills/channels/slack/C0TEST0001/lunch-orders')
  })

  it('installs a pack for one channel with an entry skill applied always; its links resolve there', async () => {
    const first = await svc.install({
      repo: 'example-org/toolkit',
      path: '',
      pack: true,
      scope: { type: 'channel', place },
      alwaysApply: 'eval-writer',
    })
    expect(first.data.scope).toEqual({ type: 'channel', place })
    const all = await skills.list({ scope: { type: 'channel', place } })
    expect(all.map((k) => [k.data.name, k.data.apply ?? 'offered']).sort()).toEqual([
      ['brand-check', 'offered'],
      ['eval-writer', 'always'],
    ])
    const [pack] = await skills.listPacks()
    expect(pack!.data.scope).toEqual({ type: 'channel', place })
    await tree.reconcile()
    const ew = all.find((k) => k.data.name === 'eval-writer')!
    const folder = (await tree.folderOf(ew.id))!
    expect(folder).toBe('/skills/channels/slack/C0TEST0001/toolkit/skills/eval-writer')
    const target = posix.join(folder, '../../templates/ai/eval-spec.md').replace(/^\/skills/, '')
    expect(mem.text(target)).toBe('# Eval spec\n')
    // The same pack in another channel is another install; in the same channel its names are taken.
    await expect(
      svc.install({ repo: 'example-org/toolkit', path: '', pack: true, scope: { type: 'channel', place } }),
    ).rejects.toThrow(ConflictError)
    await svc.install({
      repo: 'example-org/toolkit',
      path: '',
      pack: true,
      scope: { type: 'channel', place: 'slack:C0TEST0002' },
    })
    expect(await skills.listPacks()).toHaveLength(2)
    // An update keeps the entry skill's apply.
    gh.set('example-org/toolkit', { ...PACK, 'README.md': '# Toolkit v2' })
    clock.advance(3600_001)
    await svc.update(ew.id)
    expect((await skills.get(ew.id))!.data.apply).toBe('always')
  })

  it('refuses an entry skill the pack lacks, or one outside a channel, installing nothing', async () => {
    await expect(
      svc.install({ repo: 'example-org/toolkit', path: '', pack: true, scope: { type: 'channel', place }, alwaysApply: 'nope' }),
    ).rejects.toThrow(/no skill nope/)
    await expect(svc.install({ repo: 'example-org/toolkit', path: '', pack: true, alwaysApply: 'eval-writer' })).rejects.toThrow(
      /only a channel skill/,
    )
    await expect(
      svc.install({ repo: 'example-org/toolkit', path: '', pack: true, scope: { type: 'channel', place: 'slack:bad id' } }),
    ).rejects.toThrow(/scope.place/)
    expect(await skills.list()).toEqual([])
    expect(await skills.listPacks()).toEqual([])
  })
})
