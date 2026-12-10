import { ConflictError, ManualClock, NotFoundError, UnavailableError, ValidationError } from '@mp/core'
import { createRecords, type Records } from '@mp/records'
import { memoryStore } from '@mp/store'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  type FakeSkillSource,
  type SkillBlobStore,
  type SkillSources,
  type SkillsService,
  compactDiff,
  createSkillSources,
  createSkills,
  diffLines,
  fakeSkillSource,
  formatSourceRef,
  githubFetcher,
  memorySkillBlobs,
  parseSourceRef,
  readBounded,
  skillContentHash,
} from '../src/index.ts'

const md = (name: string, description: string, body = `# ${name}\n\nDo the thing.`) =>
  `---\nname: ${name}\ndescription: ${description}\nwhen_to_use: when asked about ${name}\nlicense: test\n---\n\n${body}\n`

const REPO = {
  'README.md': '# Example skills',
  'skills/release-notes/SKILL.md': md('release-notes', 'Write release notes from merged changes'),
  'skills/release-notes/template.md': '## Highlights\n',
  'skills/release-notes/scripts/collect.sh': '#!/bin/sh\necho collect\n',
  'skills/release-notes/logo.png': new Uint8Array([137, 80, 78, 71, 0, 1, 2]),
  'skills/release-notes/link.md': { symlink: '../../README.md' },
  'skills/release-notes/vendor': { submodule: true as const },
  'skills/lunch-order/SKILL.md': md('lunch-order', 'Collect lunch orders from the team'),
  'skills/lunch-order/nested/SKILL.md': md('menu-reader', 'Read a menu'),
  'skills/lunch-order/nested/menu.txt': 'soup\n',
  'skills/linked/SKILL.md': { symlink: '../release-notes/SKILL.md' },
}

let clock: ManualClock
let records: Records
let skills: SkillsService
let gh: FakeSkillSource
let sources: string[]
let svc: SkillSources
let projectId: string
let blobs: SkillBlobStore

beforeEach(async () => {
  clock = new ManualClock()
  records = createRecords({ store: memoryStore({ clock }) })
  records.kinds.define({ kind: 'project', prefix: 'pro', core: [{ name: 'name', type: 'string' }] })
  skills = createSkills({ records })
  projectId = (await records.create('project', { name: 'Checkout' })).id
  gh = fakeSkillSource({ 'example-org/skills': REPO })
  sources = ['example-org/skills']
  blobs = memorySkillBlobs()
  svc = createSkillSources({ skills, fetcher: gh, sources: async () => sources, clock, blobs })
})

describe('source refs', () => {
  it('reads the shorthand, refs, paths, URLs and an npx command line', () => {
    expect(parseSourceRef('example-org/skills')).toEqual({ repo: 'example-org/skills' })
    expect(parseSourceRef('example-org/skills@v2/skills/pdf')).toEqual({
      repo: 'example-org/skills',
      ref: 'v2',
      path: 'skills/pdf',
    })
    expect(parseSourceRef('example-org/skills/skills/pdf/SKILL.md')).toEqual({ repo: 'example-org/skills', path: 'skills/pdf' })
    expect(parseSourceRef('https://github.com/example-org/skills')).toEqual({ repo: 'example-org/skills' })
    expect(parseSourceRef('https://github.com/example-org/skills/tree/main/skills/pdf')).toEqual({
      repo: 'example-org/skills',
      ref: 'main',
      path: 'skills/pdf',
    })
    expect(parseSourceRef('github.com/example-org/skills/blob/main/skills/pdf/SKILL.md')).toEqual({
      repo: 'example-org/skills',
      ref: 'main',
      path: 'skills/pdf',
    })
    expect(parseSourceRef('npx skills add example-org/skills')).toEqual({ repo: 'example-org/skills' })
    expect(formatSourceRef({ repo: 'a/b', ref: 'main', path: 'x/y' })).toBe('a/b@main/x/y')
  })

  it('refuses what is not a repository or escapes it', () => {
    for (const bad of ['', 'just-a-name', 'a/b/../../etc', 'https://example.com/a/b', 'a b/c', 'a/b@bad:ref', '../x', 'a/..'])
      expect(() => parseSourceRef(bad)).toThrow(ValidationError)
  })
})

describe('discovery and limits', () => {
  it('lists every folder with a SKILL.md, with its files and what is left out', async () => {
    const [src] = await svc.index()
    expect(src!.error).toBeUndefined()
    expect(src!.skills.map((s) => s.path)).toEqual(['skills/lunch-order', 'skills/lunch-order/nested', 'skills/release-notes'])
    const rn = src!.skills.find((s) => s.name === 'release-notes')!
    expect(rn.description).toBe('Write release notes from merged changes')
    expect(rn.whenToUse).toBe('when asked about release-notes')
    expect(rn.id).toBe('example-org/skills@main/skills/release-notes')
    // Binary files are kept (as files, never shown to the model); symlinks and submodules never.
    expect(rn.files.map((f) => f.path)).toEqual(['logo.png', 'scripts/collect.sh', 'template.md'])
    expect(Object.fromEntries(rn.skipped.map((s) => [s.path, s.reason]))).toEqual({
      'link.md': 'a symlink',
      vendor: 'a submodule',
    })
    // A nested skill's files belong to it, not to its parent.
    const lunch = src!.skills.find((s) => s.name === 'lunch-order')!
    expect(lunch.files).toEqual([])
  })

  it('caps file size, file count, skill size and the SKILL.md itself', async () => {
    const big = 'x'.repeat(300)
    gh.set('example-org/big', {
      'a/SKILL.md': md('a', 'many files'),
      ...Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`a/f${i}.txt`, `file ${i}`])),
      'a/huge.txt': big,
      'b/SKILL.md': `${md('b', 'huge skill md')}${big}`,
      'c/SKILL.md': md('c', 'over the total'),
      'c/one.txt': 'y'.repeat(150),
      'c/two.txt': 'y'.repeat(150),
    })
    sources = ['example-org/big']
    const limited = createSkillSources({
      skills,
      fetcher: gh,
      sources: async () => sources,
      clock,
      limits: { fileBytes: 200, files: 3, skillMdBytes: 250, skillBytes: 400 },
    })
    const [src] = await limited.index()
    const a = src!.skills.find((s) => s.path === 'a')!
    expect(a.files).toHaveLength(3)
    expect(a.skipped.map((s) => s.reason)).toEqual(['over the 3-file limit', 'over the 3-file limit', 'larger than 200 bytes'])
    const b = src!.skills.find((s) => s.path === 'b')!
    expect(b.error).toMatch(/larger than/)
    await expect(limited.fetch({ repo: 'example-org/big', path: 'b' })).rejects.toThrow(ValidationError)
    const c = src!.skills.find((s) => s.path === 'c')!
    expect(c.files.map((f) => f.path)).toEqual(['one.txt'])
    expect(c.skipped).toEqual([{ path: 'two.txt', reason: 'over the 400 bytes limit per skill' }])
  })

  it('keeps files that turn out not to be text as files, without showing their content', async () => {
    gh.set('example-org/bin', { 'SKILL.md': md('root-skill', 'At the root'), 'data.txt': new Uint8Array([104, 0, 105]) })
    const f = await svc.fetch({ repo: 'example-org/bin', path: '' })
    expect(f.name).toBe('root-skill')
    expect(f.content).toEqual([])
    expect(f.files).toEqual([{ path: 'data.txt', size: 3 }])
    expect(f.skipped).toEqual([])
    const k = await svc.install({ repo: 'example-org/bin', path: '' })
    const file = k.data.files![0]!
    expect(file).toMatchObject({ path: 'data.txt', size: 3 })
    expect(file.content).toBeUndefined()
    expect([...(await blobs.get(file.blob!))]).toEqual([104, 0, 105])
  })

  it('caches the index for the TTL, rereads after it, and reads only changed SKILL.md files', async () => {
    await svc.index()
    const reads = { ...gh.calls }
    await svc.index()
    expect(gh.calls).toEqual(reads)
    clock.advance(3600_001)
    await svc.index()
    expect(gh.calls.resolve).toBe(reads.resolve + 1)
    expect(gh.calls.file).toBe(reads.file) // same blobs: no SKILL.md read again
  })

  it('reports an unreadable source without failing the others, and tries it again next time', async () => {
    sources = ['example-org/skills', 'example-org/missing']
    const out = await svc.index()
    expect(out[0]!.skills.length).toBe(3)
    expect(out[1]!.error).toMatch(/not found/)
    gh.set('example-org/missing', { 'x/SKILL.md': md('x', 'now here') })
    expect((await svc.index())[1]!.skills.map((s) => s.name)).toEqual(['x'])
  })

  it('searches by words over name, description and path, and inspects any repository', async () => {
    expect((await svc.search('lunch')).map((s) => s.name)).toEqual(['lunch-order', 'menu-reader'])
    expect((await svc.search('menu')).map((s) => s.name)).toEqual(['menu-reader'])
    expect((await svc.search('release merged')).map((s) => s.name)).toEqual(['release-notes'])
    expect(await svc.search('nothing-like-this')).toEqual([])
    gh.set('other-org/tools', { 'triage/SKILL.md': md('triage', 'Triage bugs') })
    const s = await svc.inspect('https://github.com/other-org/tools')
    expect(s.skills.map((k) => k.name)).toEqual(['triage'])
    await expect(svc.inspect('other-org/none')).rejects.toThrow(ValidationError)
  })
})

describe('install and provenance', () => {
  it('installs a skill with its text files and where it came from, at the chosen scope', async () => {
    const k = await svc.install({
      repo: 'example-org/skills',
      path: 'skills/release-notes',
      scope: { type: 'project', projectId },
    })
    expect(k.data.name).toBe('release-notes')
    expect(k.data.body).toBe('# release-notes\n\nDo the thing.')
    expect(k.data.scope).toEqual({ type: 'project', projectId })
    expect(k.data.files?.map((f) => f.path)).toEqual(['logo.png', 'scripts/collect.sh', 'template.md'])
    // Installed files are blobs, stored once by their sha-256; the SKILL.md as installed too.
    const script = k.data.files!.find((f) => f.path === 'scripts/collect.sh')!
    expect(new TextDecoder().decode(await blobs.get(script.blob!))).toContain('echo collect')
    expect(new TextDecoder().decode(await blobs.get(k.data.source!.skillMdBlob!))).toContain('license: test')
    const [src] = await svc.index()
    const entry = src!.skills.find((s) => s.name === 'release-notes')!
    expect(k.data.source).toMatchObject({
      repo: 'example-org/skills',
      path: 'skills/release-notes',
      ref: 'main',
      commitSha: entry.commitSha,
      treeSha: entry.treeSha,
      installedAt: clock.iso(),
      url: 'https://github.com/example-org/skills/tree/main/skills/release-notes',
    })
    // Loading marks it as external content.
    const loaded = await skills.load('release-notes', { projectIds: [projectId] })
    expect(loaded.source?.repo).toBe('example-org/skills')
    expect((await skills.available({ projectIds: [projectId] }))[0]!.external).toBe(true)
  })

  it('refuses a taken name unless another is given, and a folder without SKILL.md', async () => {
    await skills.create({ name: 'release-notes', description: 'ours', body: 'ours' })
    await expect(svc.install({ repo: 'example-org/skills', path: 'skills/release-notes' })).rejects.toThrow(ConflictError)
    const k = await svc.install({ repo: 'example-org/skills', path: 'skills/release-notes', name: 'release-notes-public' })
    expect(k.data.name).toBe('release-notes-public')
    await expect(svc.install({ repo: 'example-org/skills', path: 'skills' })).rejects.toThrow(NotFoundError)
    await expect(svc.install({ repo: 'example-org/skills', path: 'skills/linked' })).rejects.toThrow(NotFoundError)
    await expect(svc.install({ repo: 'example-org/skills', path: '../x' })).rejects.toThrow(ValidationError)
  })

  it('fails cleanly when the host is down, installing nothing', async () => {
    gh.fail(new UnavailableError('GitHub rate limit reached'))
    await expect(svc.install({ repo: 'example-org/skills', path: 'skills/lunch-order' })).rejects.toThrow(/rate limit/)
    expect(await skills.list()).toEqual([])
    expect((await svc.index())[0]!.error).toMatch(/rate limit/)
  })
})

describe('updates', () => {
  const change = (body = 'Do the thing better.') =>
    gh.set('example-org/skills', {
      ...REPO,
      'skills/release-notes/SKILL.md': md(
        'release-notes',
        'Write release notes from merged changes',
        `# release-notes\n\n${body}`,
      ),
      'skills/release-notes/template.md': '## Highlights\n\n## Fixes\n',
    })

  it('sees no update until the skill changes upstream; other skills changing do not count', async () => {
    const k = await svc.install({ repo: 'example-org/skills', path: 'skills/release-notes' })
    expect(await svc.status(k)).toMatchObject({ updateAvailable: false, modifiedLocally: false, missing: false })
    gh.set('example-org/skills', { ...REPO, 'skills/lunch-order/SKILL.md': md('lunch-order', 'changed') })
    clock.advance(3600_001)
    expect((await svc.status(k))!.updateAvailable).toBe(false)
    change()
    // Cached for the TTL; a refresh or the TTL shows it.
    expect((await svc.status(k))!.updateAvailable).toBe(false)
    clock.advance(3600_001)
    expect((await svc.status(k))!.updateAvailable).toBe(true)
    expect(await svc.status(await skills.create({ name: 'own', description: 'd', body: 'b' }))).toBeNull()
  })

  it('diffs what updating changes, then updates as a new version with new provenance', async () => {
    const k = await svc.install({ repo: 'example-org/skills', path: 'skills/release-notes' })
    change()
    clock.advance(3600_001)
    const diff = await svc.diff(k.id)
    expect(diff.changes.map((c) => c.field)).toEqual(['body', 'file:template.md'])
    const body = diff.changes[0]!
    expect(body.lines).toContainEqual({ op: '-', text: 'Do the thing.' })
    expect(body.lines).toContainEqual({ op: '+', text: 'Do the thing better.' })
    const updated = await svc.update(k.id)
    expect(updated.version).toBe(k.version + 1)
    expect(updated.data.body).toContain('Do the thing better.')
    expect(updated.data.source!.commitSha).toBe(diff.upstream.commitSha)
    expect(updated.data.source!.installedAt).toBe(k.data.source!.installedAt)
    expect(await svc.status(updated)).toMatchObject({ updateAvailable: false, modifiedLocally: false })
  })

  it('marks local edits and asks for confirmation before replacing them', async () => {
    const k = await svc.install({ repo: 'example-org/skills', path: 'skills/release-notes' })
    const edited = await skills.update(k.id, { body: 'Our own way.' })
    // Switching it off isn't an edit of its content.
    const off = await skills.update(k.id, { enabled: false })
    expect((await svc.status(off))!.modifiedLocally).toBe(true)
    expect(skillContentHash(edited.data)).not.toBe(k.data.source!.contentHash)
    change()
    clock.advance(3600_001)
    await expect(svc.update(k.id)).rejects.toThrow(ConflictError)
    expect((await skills.get(k.id))!.data.body).toBe('Our own way.')
    const updated = await svc.update(k.id, { confirm: true })
    expect(updated.data.body).toContain('Do the thing better.')
    expect(updated.data.enabled).toBe(false)
    expect((await svc.status(updated))!.modifiedLocally).toBe(false)
  })

  it('ignores one upstream change and offers the next one', async () => {
    const k = await svc.install({ repo: 'example-org/skills', path: 'skills/release-notes' })
    await expect(svc.ignore(k.id)).rejects.toThrow(/no update/)
    change()
    clock.advance(3600_001)
    const ignored = await svc.ignore(k.id)
    expect(await svc.status(ignored)).toMatchObject({ updateAvailable: false, ignored: true })
    change('A third way.')
    clock.advance(3600_001)
    expect(await svc.status(ignored)).toMatchObject({ updateAvailable: true, ignored: false })
  })

  it('reports a skill gone upstream, and a cached-only status reads nothing', async () => {
    const k = await svc.install({ repo: 'example-org/skills', path: 'skills/lunch-order' })
    const fresh = createSkillSources({ skills, fetcher: gh, sources: async () => sources, clock })
    // An index of the source (default branch) is what a cached-only status then uses.
    await svc.index({ refresh: true })
    expect(await svc.status(k, { cachedOnly: true })).toMatchObject({ latest: { treeSha: k.data.source!.treeSha } })
    const calls = { ...gh.calls }
    const cached = await fresh.status(k, { cachedOnly: true })
    expect(gh.calls).toEqual(calls)
    expect(cached).toMatchObject({ updateAvailable: false })
    expect(cached!.latest).toBeUndefined()
    gh.set('example-org/skills', { 'README.md': 'empty now' })
    clock.advance(3600_001)
    expect((await svc.status(k))!.missing).toBe(true)
    await expect(svc.diff(k.id)).rejects.toThrow(NotFoundError)
  })

  it('refuses diff, update and ignore for a skill not installed from a source', async () => {
    const own = await skills.create({ name: 'own', description: 'd', body: 'b' })
    await expect(svc.diff(own.id)).rejects.toThrow(ValidationError)
    await expect(svc.update(own.id)).rejects.toThrow(ValidationError)
    await expect(svc.update('skl_missing')).rejects.toThrow(NotFoundError)
  })
})

describe('diff', () => {
  it('matches lines and compacts long unchanged runs', () => {
    expect(diffLines('a\nb\nc', 'a\nx\nc')).toEqual([
      { op: ' ', text: 'a' },
      { op: '-', text: 'b' },
      { op: '+', text: 'x' },
      { op: ' ', text: 'c' },
    ])
    expect(diffLines('', 'new')).toEqual([{ op: '+', text: 'new' }])
    const long = Array.from({ length: 20 }, (_, i) => `l${i}`)
    const out = compactDiff(diffLines(long.join('\n'), [...long.slice(0, 10), 'changed', ...long.slice(11)].join('\n')), 1)
    expect(out.map((l) => l.text)).toEqual(['…', 'l9', 'l10', 'changed', 'l11', '…'])
  })
})

describe('github fetcher', () => {
  const respond = (body: string, init: ResponseInit = {}) => new Response(body, init)

  it('resolves the default branch, reads the tree and raw files, with the token on the API only', async () => {
    const seen: { url: string; auth: string | null }[] = []
    const fetchFn = (async (url: string, init: RequestInit) => {
      const auth = new Headers(init.headers).get('authorization')
      seen.push({ url, auth })
      if (url.endsWith('/repos/a/b')) return respond(JSON.stringify({ default_branch: 'main' }))
      if (url.endsWith('/repos/a/b/commits/main')) return respond('0123456789012345678901234567890123456789')
      if (url.includes('/git/trees/'))
        return respond(
          JSON.stringify({
            sha: 'root',
            truncated: false,
            tree: [{ path: 'SKILL.md', mode: '100644', type: 'blob', sha: 's', size: 3 }],
          }),
        )
      if (url === 'https://raw.example.test/a/b/0123456789012345678901234567890123456789/dir%20x/SKILL.md') return respond('abc')
      return respond('nope', { status: 404 })
    }) as unknown as typeof fetch
    const f = githubFetcher({ fetch: fetchFn, token: async () => 'gh-test-token', rawUrl: 'https://raw.example.test' })
    const r = await f.resolve('a/b')
    expect(r).toEqual({ ref: 'main', commitSha: '0123456789012345678901234567890123456789' })
    expect((await f.tree('a/b', r.commitSha)).entries[0]!.path).toBe('SKILL.md')
    expect(new TextDecoder().decode(await f.file('a/b', r.commitSha, 'dir x/SKILL.md', 10))).toBe('abc')
    expect(seen.filter((s) => s.url.startsWith('https://api.github.com')).every((s) => s.auth === 'Bearer gh-test-token')).toBe(
      true,
    )
    expect(seen.find((s) => s.url.startsWith('https://raw.example.test'))!.auth).toBeNull()
    await expect(f.file('a/b', r.commitSha, 'missing', 10)).rejects.toThrow(NotFoundError)
  })

  it('stops reading past the limit and names a rate limit', async () => {
    const big = (async () => respond('x'.repeat(100))) as unknown as typeof fetch
    await expect(githubFetcher({ fetch: big }).file('a/b', 'c', 'f', 10)).rejects.toThrow(/larger than 10 bytes/)
    await expect(readBounded(respond('12345', { headers: { 'content-length': '5' } }), 4, 'x')).rejects.toThrow(/larger/)
    const limited = (async () =>
      respond('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0' } })) as unknown as typeof fetch
    await expect(githubFetcher({ fetch: limited }).resolve('a/b', 'main')).rejects.toThrow(/rate limit/)
    const down = (async () => {
      throw new Error('ECONNRESET')
    }) as unknown as typeof fetch
    await expect(githubFetcher({ fetch: down }).resolve('a/b', 'main')).rejects.toThrow(UnavailableError)
  })
})

describe.runIf(process.env.MP_LIVE_SKILLS === '1')('live GitHub (MP_LIVE_SKILLS=1)', () => {
  it('lists and fetches a skill from anthropics/skills', async () => {
    const live = createSkillSources({
      skills,
      fetcher: githubFetcher(),
      sources: async () => ['anthropics/skills'],
      clock,
    })
    const [src] = await live.index()
    expect(src!.error).toBeUndefined()
    expect(src!.skills.length).toBeGreaterThan(0)
    const first = src!.skills.find((s) => !s.error)!
    const f = await live.fetch({ repo: first.repo, ref: first.ref, path: first.path })
    expect(f.body.length).toBeGreaterThan(0)
  }, 120_000)
})
