import { memoryStore } from '@mp/store'
import { createRecords } from '@mp/records'
import { systemClock } from '@mp/core'
import { strToU8, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { createSkillUploads, createSkills, memorySkillBlobs, planSkillTree, readZip, reviewSkill, zipName } from '../src/index.ts'

const md = (name: string, body = 'Do it well.', description = `How to ${name}.`) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`
const zip = (files: Record<string, string>) => zipSync(Object.fromEntries(Object.entries(files).map(([p, t]) => [p, strToU8(t)])))

function setup() {
  const records = createRecords({ store: memoryStore() })
  const skills = createSkills({ records })
  const uploads = createSkillUploads({ skills, blobs: memorySkillBlobs(), clock: systemClock })
  const members = async (packId: string) => (await skills.list()).filter((k) => k.data.pack?.id === packId)
  return { skills, uploads, members }
}

const PACK = {
  'pm/skills/weekly-report/SKILL.md': md('weekly-report', 'Follow [the guide](../../📚 Guides/report.md).'),
  'pm/skills/pick-a-place/SKILL.md': md('pick-a-place'),
  'pm/skills/pick-a-place/places.txt': 'the noodle bar',
  'pm/📚 Guides/report.md': 'Numbers first.',
}

describe('readZip', () => {
  const limits = { files: 3, fileBytes: 100, totalBytes: 150 }

  it('refuses what is not a zip, and what holds too much before unpacking it', () => {
    expect(() => readZip(strToU8('hello'), limits)).toThrow(/not a zip/)
    expect(() => readZip(zip({ a: 'x' }).slice(0, 20), limits)).toThrow(/can't be read/)
    expect(() => readZip(zip({ a: '1', b: '2', c: '3', d: '4' }), limits)).toThrow(/more than 3 files/)
    expect(() => readZip(zip({ a: 'x'.repeat(101) }), limits)).toThrow(/a is larger/)
    expect(() => readZip(zip({ a: 'x'.repeat(90), b: 'x'.repeat(90) }), limits)).toThrow(/unpacked/)
  })

  it('leaves out what computers add, and reads names macOS wrote without saying they are UTF-8', () => {
    const files = readZip(zip({ 'a.md': '1', '__MACOSX/a.md': '2', 'b/.DS_Store': '3', '.git/config': '4' }), limits)
    expect(files.map((f) => f.path)).toEqual(['a.md'])
    const asLatin1 = String.fromCharCode(...new TextEncoder().encode('📚 Guides/caf\u0065\u0301.md'))
    expect(zipName(asLatin1)).toBe('📚 Guides/caf\u00e9.md')
    expect(zipName('caf\u00e9.md')).toBe('caf\u00e9.md')
  })
})

describe('uploaded packs', () => {
  it('shows what a zip holds without storing it, then installs it with its shared folders', async () => {
    const { skills, uploads, members } = setup()
    const p = await uploads.preview(zip(PACK), { fileName: 'pm.zip' })
    expect(p).toMatchObject({ name: 'pm', files: 4, gone: [] })
    expect(p.skills.map((k) => [k.name, k.files, k.notes.length])).toEqual([
      ['pick-a-place', 2, 0],
      ['weekly-report', 1, 0],
    ])
    expect(await skills.list()).toEqual([])

    const pack = await uploads.install(zip(PACK), { fileName: 'pm.zip' })
    expect((await members(pack.id)).map((k) => k.data.source)).toEqual([undefined, undefined])
    const tree = planSkillTree(await skills.list(), await skills.listPacks())
    expect([...tree.files.keys()].sort()).toEqual([
      '/pm/skills/pick-a-place/SKILL.md',
      '/pm/skills/pick-a-place/places.txt',
      '/pm/skills/weekly-report/SKILL.md',
      '/pm/📚 Guides/report.md',
    ])
    expect((await skills.available()).every((k) => !k.external && !k.unlisted)).toBe(true)
  })

  it('installs only the skills picked, leaving out the files of the others', async () => {
    const { skills, uploads } = setup()
    await uploads.install(zip(PACK), { fileName: 'pm.zip', skills: ['skills/weekly-report'], listed: [] })
    expect((await skills.available()).map((k) => [k.name, k.unlisted])).toEqual([['weekly-report', true]])
    const pack = (await skills.listPacks())[0]!
    expect(pack.data.files.map((f) => f.path).sort()).toEqual(['skills/weekly-report/SKILL.md', '📚 Guides/report.md'])
  })

  it('refuses taken names, two of one name, unsafe paths and a zip without skills, storing nothing', async () => {
    const { skills, uploads } = setup()
    await skills.create({ name: 'Pick-a-place', description: 'x', body: 'x' })
    const install = (files: Record<string, string>) => uploads.install(zip(files), { fileName: 'x.zip' })
    await expect(install(PACK)).rejects.toThrow(/already skills named pick-a-place/)
    await expect(install({ 'a/SKILL.md': md('same'), 'b/SKILL.md': md('same') })).rejects.toThrow(/several skills named same/)
    await expect(install({ 'a/SKILL.md': md('a'), '../evil.md': 'x' })).rejects.toThrow(/unsafe path/)
    await expect(install({ 'a/README.md': 'x' })).rejects.toThrow(/no skill/)
    await expect(install({ 'a/SKILL.md': '---\nname: a\n---\n' })).rejects.toThrow(/at least one/)
    expect(await skills.list()).toHaveLength(1)
    expect(await skills.listPacks()).toEqual([])
  })

  it('a revised zip updates the pack: changed, new, moved and gone skills', async () => {
    const { uploads, members } = setup()
    const pack = await uploads.install(zip({ ...PACK, 'pm/skills/old/SKILL.md': md('old') }), { fileName: 'pm.zip', listed: [] })
    const before = await members(pack.id)
    const idOf = (list: typeof before, name: string) => list.find((k) => k.data.name === name)?.id
    const next = zip({
      'pm/skills/weekly-report/SKILL.md': md('weekly-report', 'Short.'),
      'pm/moved/pick-a-place/SKILL.md': md('pick-a-place'),
      'pm/skills/brand-new/SKILL.md': md('brand-new'),
    })
    const p = await uploads.preview(next, { fileName: 'pm2.zip', packId: pack.id })
    expect(Object.fromEntries(p.skills.map((k) => [k.name, k.change]))).toEqual({
      'weekly-report': 'changed',
      'pick-a-place': 'new',
      'brand-new': 'new',
    })
    expect(p.gone).toContain('old')
    await uploads.install(next, { fileName: 'pm2.zip', packId: pack.id })
    const after = await members(pack.id)
    expect(after.map((k) => k.data.name).sort()).toEqual(['brand-new', 'pick-a-place', 'weekly-report'])
    expect(idOf(after, 'weekly-report')).toBe(idOf(before, 'weekly-report'))
    expect(idOf(after, 'pick-a-place')).toBe(idOf(before, 'pick-a-place'))
    // New skills are found by search too, like the rest of the pack.
    expect(after.every((k) => k.data.listed === false)).toBe(true)
  })

  it('a pack whose every folder moved stays the same pack', async () => {
    const { skills, uploads, members } = setup()
    const pack = await uploads.install(zip({ 'a/x/SKILL.md': md('x'), 'a/y/SKILL.md': md('y') }), { fileName: 'a.zip' })
    await uploads.install(zip({ 'a/new/x/SKILL.md': md('x'), 'a/new/z/SKILL.md': md('z') }), {
      fileName: 'a.zip',
      packId: pack.id,
    })
    expect((await members(pack.id)).map((k) => k.data.pack!.dir).sort()).toEqual(['new/x', 'new/z'])
    expect(await skills.listPacks()).toHaveLength(1)
  })

  it('does not replace a skill edited here unless told to', async () => {
    const { skills, uploads, members } = setup()
    const pack = await uploads.install(zip(PACK), { fileName: 'pm.zip' })
    const k = (await members(pack.id)).find((x) => x.data.name === 'pick-a-place')!
    await skills.update(k.id, { body: 'Our own way.' })
    const opts = { fileName: 'pm.zip', packId: pack.id }
    const p = await uploads.preview(zip(PACK), opts)
    expect(p.skills.filter((x) => x.editedHere).map((x) => x.name)).toEqual(['pick-a-place'])
    await expect(uploads.install(zip(PACK), opts)).rejects.toThrow(/edited here/)
    expect((await skills.get(k.id))!.data.body).toBe('Our own way.')
    await uploads.install(zip(PACK), { ...opts, confirm: true })
    expect((await skills.get(k.id))!.data.body).toContain('Do it well.')
  })

  it('a big pack is found by search; in a channel one skill can be its entry', async () => {
    const { skills, uploads } = setup()
    const files = Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`p/s${i}/SKILL.md`, md(`skill-${i}`)]))
    const place = 'slack:C0TEST0001'
    await uploads.install(zip(files), { fileName: 'p.zip', scope: { type: 'channel', place }, alwaysApply: 's7' })
    const list = await skills.available({ places: [place] })
    expect(list.filter((k) => !k.unlisted).map((k) => [k.name, k.apply])).toEqual([['skill-7', 'always']])
    await expect(uploads.install(zip(files), { fileName: 'p.zip', alwaysApply: 's7' })).rejects.toThrow(/only a channel/)
  })
})

describe('reviewSkill', () => {
  it('points at what will not work here, once each', () => {
    const paths = new Set(['skills/a/SKILL.md', 'skills/a/notes.md', 'Guides/x.md', 'bin/save.sh'])
    const text = [
      'Ask with `AskUserQuestion`, and again with AskUserQuestion.',
      'Get the save path with `bash bin/save.sh --project {slug}` and save it to `Guides/{name}.md`.',
      'Read `Guides/x.md`, [notes](notes.md), [gone](../b/SKILL.md) and `Guides/missing.md`.',
      'Post the result to the webhook. See https://example.com/a.md and `src/app.ts`.',
    ].join('\n')
    const notes = reviewSkill({ dir: 'skills/a', texts: [{ path: 'skills/a/SKILL.md', text }], paths })
    expect(notes.map((n) => [n.kind, n.what, n.line])).toEqual([
      ['other_tool', 'AskUserQuestion', 1],
      ['script', 'bash bin/save.sh', 2],
      ['saves_files', 'Guides/', 2],
      ['missing_file', '../b/SKILL.md', 3],
      ['missing_file', 'Guides/missing.md', 3],
      ['sends_data', 'webhook', 4],
    ])
  })
})

describe('search', () => {
  it('finds unlisted skills in plain words, the best first, and none switched off', async () => {
    const { skills } = setup()
    const make = (name: string, description: string, more: object = {}) =>
      skills.create({ name, description, body: 'Steps.', listed: false, ...more })
    await make('metric-drop', 'Use when a metric fell and nobody knows why.')
    await make('success-metric', 'Define the metric before work starts.')
    await make('hard-decision', 'Weigh options for a decision.')
    await make('off', 'A metric fell.', { enabled: false })
    expect((await skills.search('why did our metrics drop?')).map((k) => k.name)).toEqual(['metric-drop', 'success-metric'])
    expect((await skills.search('help me with decisions')).map((k) => k.name)).toEqual(['hard-decision'])
    expect(await skills.search('metric', {}, 1)).toHaveLength(1)
    expect(await skills.search('of a')).toEqual([])
  })
})
