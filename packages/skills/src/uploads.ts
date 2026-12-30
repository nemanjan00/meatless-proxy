import { parseSkillMarkdown } from '@mp/api'
import { type Clock, ConflictError, NotFoundError, ValidationError } from '@mp/core'
import type { Actor } from '@mp/store'
import { type SkillBlobStore, sha256Hex } from './blobs.ts'
import { type PackNote, reviewSkill, unusedParts } from './pack-review.ts'
import {
  type Skill,
  type SkillPack,
  type SkillPackFile,
  type SkillPackUpload,
  type SkillScope,
  type SkillsService,
  checkSkillScope,
  skillContentHash,
} from './skills.ts'
import type { SourceTree } from './sources/fetcher.ts'
import { SKILL_FILE_MAX_BYTES, SKILL_MAX_BYTES, SKILL_MAX_FILES, collapseDuplicates, discoverSkills } from './sources/service.ts'
import { safeRelPath } from './tree.ts'
import { type ZipFile, type ZipLimits, readZip } from './zip.ts'

/**
 * Uploaded packs (docs/spec.md "Uploaded packs"): a zip of skills and the folders they share, given by an admin
 * instead of read from a public repository. It is the company's own content: nothing marks it external, and only a
 * new upload changes it. Reading the zip shows what it holds and what in it won't work here, so it can be revised
 * first; installing takes the skills picked; uploading a revised zip for the same pack updates it in place.
 */

/** A pack of more skills than this is found by search unless asked otherwise: listing them fills every prompt. */
export const LIST_ALL_MAX = 30
const MAX_NAME = 80
const MAX_LINE = 400

export type UploadChange = 'new' | 'changed' | 'same'

export interface UploadedSkill {
  /** Its folder in the pack: what `skills` picks it by. */
  dir: string
  name: string
  description: string
  files: number
  notes: PackNote[]
  /** Why it can't be installed: no instructions, or a name taken here. */
  problem?: string
  /** For a new version of a pack: against what is installed. */
  change?: UploadChange
  /** It was edited here since the last upload: installing replaces that. */
  editedHere?: boolean
}

export interface PackPreview {
  name: string
  files: number
  bytes: number
  skills: UploadedSkill[]
  /** Hooks, agents, MCP servers and the like: nothing here uses them. */
  unused: string[]
  /** For a new version: installed skills the zip no longer has. */
  gone: string[]
}

export interface UploadOptions {
  fileName: string
  /** The pack this is a new version of. */
  packId?: string
}

export interface InstallUploadOptions extends UploadOptions {
  scope?: SkillScope
  name?: string
  /** The folders (`dir`) of the skills to install. Default: every one that can be. */
  skills?: string[]
  /** Which are in every employee's skill list, by folder; the others are found by search. Default: all, up to `LIST_ALL_MAX`. */
  listed?: 'all' | string[]
  /** For a channel: the skill applied always there, by folder. */
  alwaysApply?: string
  /** Replace skills that were edited here since the last upload. */
  confirm?: boolean
}

export interface SkillUploads {
  /** What a zip holds; nothing is stored. */
  preview(zip: Uint8Array, opts: UploadOptions): Promise<PackPreview>
  /**
   * Installs the zip as a pack, or with `packId` as that pack's new version: its files are replaced, its skills
   * updated, added and removed to match. `ConflictError` for a taken name, or a skill edited here without `confirm`.
   */
  install(zip: Uint8Array, opts: InstallUploadOptions, by?: { actor?: Actor }): Promise<SkillPack>
}

const oneLine = (s: string, max: number) => s.replace(/\s+/g, ' ').trim().slice(0, max)
const norm = (s: string) => s.trim().toLowerCase()
const inDir = (path: string, dir: string) => dir === '' || path.startsWith(`${dir}/`)

function textOf(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\ufeff/, '')
  } catch {
    return null
  }
}

/** The files without the one folder around all of them (zipping a folder adds it), and that folder's name. */
function unwrap(files: ZipFile[]): { files: ZipFile[]; folder?: string } {
  const top = files[0]?.path.split('/')[0]
  if (!top || !files.every((f) => f.path.startsWith(`${top}/`))) return { files }
  return { files: files.map((f) => ({ ...f, path: f.path.slice(top.length + 1) })), folder: top }
}

interface ReadSkill {
  dir: string
  name: string
  data: { description: string; whenToUse?: string; body: string }
}

export function createSkillUploads(d: {
  skills: SkillsService
  blobs: SkillBlobStore
  clock: Clock
  limits?: Partial<ZipLimits>
}): SkillUploads {
  const limits: ZipLimits = {
    files: SKILL_MAX_FILES,
    fileBytes: SKILL_FILE_MAX_BYTES,
    totalBytes: SKILL_MAX_BYTES,
    ...d.limits,
  }

  const read = (zip: Uint8Array, fileName: string) => {
    const { files: all, folder } = unwrap(readZip(zip, limits))
    const files = new Map<string, Uint8Array>()
    for (const f of all) {
      if (!safeRelPath(f.path)) throw new ValidationError(`the zip has a file with an unsafe path: ${f.path.slice(0, 200)}`)
      files.set(f.path, f.bytes)
    }
    const tree: SourceTree = {
      sha: '',
      truncated: false,
      entries: [...files].map(([path, b]) => ({ path, type: 'blob', mode: '100644', sha: '', size: b.byteLength })),
    }
    const found = collapseDuplicates(discoverSkills(tree))
    if (!found.length) throw new ValidationError('the zip has no skill: a skill is a folder with a SKILL.md file')
    const name = oneLine(folder ?? fileName.replace(/\.zip$/i, ''), MAX_NAME) || 'pack'
    const skills = found.map((f): ReadSkill => {
      const md = parseSkillMarkdown(textOf(files.get(f.skillMd.path)!) ?? '')
      const own = oneLine(md.name || f.dir.split('/').at(-1) || name, MAX_NAME)
      const whenToUse = md.whenToUse ? oneLine(md.whenToUse, MAX_LINE) : undefined
      return {
        dir: f.dir,
        name: own,
        data: {
          description: oneLine(md.description, MAX_LINE) || `${own}, from ${name}`,
          ...(whenToUse ? { whenToUse } : {}),
          body: md.body,
        },
      }
    })
    return { files, name, skills }
  }

  /** The files that are a skill's own: in its folder, and not in another skill's below it. */
  const ownFiles = (files: Map<string, Uint8Array>, dir: string, dirs: string[]) => {
    const below = dirs.filter((x) => x !== dir && inDir(x, dir) && x !== '')
    // A skill at the root shares its folder with the whole pack.
    if (dir === '' && below.length) return [...files.keys()].filter((p) => p === 'SKILL.md')
    return [...files.keys()].filter((p) => inDir(p, dir) && !below.some((b) => inDir(p, b)))
  }

  const packOf = async (packId: string | undefined) => {
    if (!packId) return null
    const pack = await d.skills.getPack(packId)
    if (!pack) throw new NotFoundError('skill pack', packId)
    if (!pack.data.upload)
      throw new ValidationError(`the pack ${pack.data.name} follows a public repository: update it from there`)
    const members = (await d.skills.list()).filter((k) => k.data.pack?.id === pack.id)
    return { pack, upload: pack.data.upload, members }
  }
  type Current = NonNullable<Awaited<ReturnType<typeof packOf>>>
  const memberAt = (cur: Current | null, dir: string) => cur?.members.find((k) => k.data.pack?.dir === dir)
  const edited = (cur: Current, k: Skill) => skillContentHash(k.data) !== cur.upload.hashes[k.data.pack?.dir ?? '']

  /** Skills of a scope that aren't this pack's, by name. */
  const takenIn = async (scope: SkillScope, packId?: string) =>
    new Set((await d.skills.list({ scope })).filter((k) => !packId || k.data.pack?.id !== packId).map((k) => norm(k.data.name)))

  return {
    async preview(zip, o) {
      const cur = await packOf(o.packId)
      const z = read(zip, o.fileName)
      const dirs = z.skills.map((k) => k.dir)
      const paths = new Set(z.files.keys())
      const before = new Map((cur?.pack.data.files ?? []).map((f) => [f.path, f.blob]))
      const names = new Map<string, number>()
      for (const k of z.skills) names.set(norm(k.name), (names.get(norm(k.name)) ?? 0) + 1)
      const taken = cur ? await takenIn(cur.pack.data.scope, cur.pack.id) : new Set<string>()
      return {
        name: cur?.pack.data.name ?? z.name,
        files: z.files.size,
        bytes: [...z.files.values()].reduce((n, b) => n + b.byteLength, 0),
        skills: z.skills.map((k): UploadedSkill => {
          const own = ownFiles(z.files, k.dir, dirs)
          const texts = own.flatMap((path) => {
            const text = /\.(?:md|mdc|txt)$/i.test(path) ? textOf(z.files.get(path)!) : null
            return text === null ? [] : [{ path, text }]
          })
          const have = memberAt(cur, k.dir)
          const same = own.every((p) => before.get(p) === sha256Hex(z.files.get(p)!))
          const problem = !k.data.body.trim()
            ? 'its SKILL.md has no instructions'
            : names.get(norm(k.name))! > 1
              ? `the zip has several skills named ${k.name}`
              : taken.has(norm(k.name))
                ? `another skill here is named ${k.name}`
                : undefined
          return {
            dir: k.dir,
            name: k.name,
            description: k.data.description,
            files: own.length,
            notes: reviewSkill({ dir: k.dir, texts, paths }),
            ...(problem ? { problem } : {}),
            ...(cur ? { change: !have ? 'new' : same ? 'same' : 'changed' } : {}),
            ...(cur && have && edited(cur, have) ? { editedHere: true } : {}),
          }
        }),
        unused: unusedParts(paths),
        gone: (cur?.members ?? []).filter((k) => !dirs.includes(k.data.pack?.dir ?? '')).map((k) => k.data.name),
      }
    },

    async install(zip, o, by = {}) {
      const cur = await packOf(o.packId)
      const scope = cur?.pack.data.scope ?? o.scope ?? { type: 'company' as const }
      checkSkillScope(scope, 'pack')
      const z = read(zip, o.fileName)
      const dirs = z.skills.map((k) => k.dir)
      const unknown = (o.skills ?? []).filter((x) => !dirs.includes(x))
      if (unknown.length) throw new ValidationError(`the zip has no skill at ${unknown.slice(0, 5).join(', ')}`)
      const picked = z.skills.filter((k) => (o.skills ? o.skills.includes(k.dir) : k.data.body.trim() !== ''))
      if (!picked.length) throw new ValidationError('pick at least one skill')
      const empty = picked.filter((k) => !k.data.body.trim())
      if (empty.length) throw new ValidationError(`${empty.map((k) => k.name).join(', ')}: no instructions in its SKILL.md`)
      const all = picked.map((k) => norm(k.name))
      const twice = [...new Set(all.filter((n, i) => all.indexOf(n) !== i))]
      if (twice.length)
        throw new ConflictError(`the zip has several skills named ${twice.join(', ')}: rename or leave out all but one`)
      const taken = await takenIn(scope, cur?.pack.id)
      const clash = picked.filter((k) => taken.has(norm(k.name))).map((k) => k.name)
      if (clash.length)
        throw new ConflictError(`there are already skills named ${clash.join(', ')} here: rename or leave them out`)
      if (o.alwaysApply !== undefined) {
        if (scope.type !== 'channel') throw new ValidationError('only a channel skill can apply always')
        if (!picked.some((k) => k.dir === o.alwaysApply)) throw new ValidationError('the skill to apply always is not one picked')
      }
      const gone = (cur?.members ?? []).filter((k) => !picked.some((x) => x.dir === k.data.pack?.dir))
      const lost = cur ? cur.members.filter((k) => edited(cur, k)).map((k) => k.data.name) : []
      if (lost.length && !o.confirm)
        throw new ConflictError(
          `${lost.join(', ')} ${lost.length === 1 ? 'was' : 'were'} edited here since the last upload, and this would replace that. Confirm to do it anyway`,
          { modifiedLocally: true },
        )

      // A skill left out takes its own files with it; shared folders stay.
      const left = dirs.filter((x) => !picked.some((k) => k.dir === x))
      const dropped = new Set(left.flatMap((x) => ownFiles(z.files, x, dirs)))
      const files: SkillPackFile[] = []
      for (const [path, bytes] of z.files) {
        if (dropped.has(path)) continue
        const b = await d.blobs.put(bytes)
        files.push({ path, blob: b.sha, size: b.size })
      }
      const upload: SkillPackUpload = {
        fileName: oneLine(o.fileName, 200) || 'pack.zip',
        uploadedAt: d.clock.iso(),
        hashes: Object.fromEntries(picked.map((k) => [k.dir, skillContentHash(k.data)])),
      }
      const isListed = (dir: string) => {
        if (o.alwaysApply === dir) return true
        if (o.listed === 'all') return true
        if (o.listed) return o.listed.includes(dir)
        // A new skill of a pack found by search is found by search too.
        return cur ? !cur.members.some((k) => k.data.listed === false) : picked.length <= LIST_ALL_MAX
      }
      const add = (packId: string, k: ReadSkill) =>
        d.skills.create(
          {
            name: k.name,
            ...k.data,
            scope,
            pack: { id: packId, dir: k.dir },
            ...(isListed(k.dir) ? {} : { listed: false }),
            ...(o.alwaysApply === k.dir ? { apply: 'always' as const } : {}),
          },
          by,
        )

      if (!cur) {
        const name = oneLine(o.name ?? '', MAX_NAME) || z.name
        const pack = await d.skills.createPack({ name, scope, files, upload }, by)
        try {
          for (const k of picked) await add(pack.id, k)
        } catch (e) {
          // All or nothing: a pack half installed would show some skills and miss others.
          await d.skills.removePack(pack.id, by).catch(() => undefined)
          throw e
        }
        return pack
      }
      const pack = await d.skills.updatePack(cur.pack.id, { files, upload }, { ...by, expectedVersion: cur.pack.version })
      for (const k of picked) {
        const have = memberAt(cur, k.dir)
        if (!have) continue
        const listed = o.listed ? { listed: isListed(k.dir) ? undefined : false } : {}
        await d.skills.update(have.id, { name: k.name, ...k.data, whenToUse: k.data.whenToUse, ...listed }, by)
      }
      // A skill whose folder moved keeps its record (its versions, and who used it). Skills are removed last: a pack
      // that loses its last one is removed with it.
      const fresh = picked.filter((k) => !memberAt(cur, k.dir))
      const moved = new Set<string>()
      for (const k of fresh) {
        const from = gone.find((g) => norm(g.data.name) === norm(k.name))
        if (!from) {
          await add(pack.id, k)
          continue
        }
        moved.add(from.id)
        await d.skills.update(from.id, { ...k.data, whenToUse: k.data.whenToUse, pack: { id: pack.id, dir: k.dir } }, by)
      }
      for (const k of gone) if (!moved.has(k.id)) await d.skills.remove(k.id, by)
      return pack
    },
  }
}
