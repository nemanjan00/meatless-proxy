import { createHash } from 'node:crypto'
import { parseSkillPlace } from '@mp/api'
import { ConflictError, NotFoundError, ValidationError, type KindSchema } from '@mp/core'
import type { Records } from '@mp/records'
import type { Actor, StoredRecord } from '@mp/store'

export { parseSkillPlace }

/** `Omit` that keeps known keys of types with an index signature. */
type Without<T, K extends PropertyKey> = { [P in keyof T as P extends K ? never : P]: T[P] }

export const skillSchema: KindSchema = {
  kind: 'skill',
  prefix: 'skl',
  description:
    'A packaged playbook: instructions for doing one kind of work well, company-wide, for one project or for one channel.',
  titleField: 'name',
  core: [
    { name: 'name', type: 'string', required: true },
    { name: 'description', type: 'string', required: true, description: 'One line, used to decide relevance.' },
    { name: 'whenToUse', type: 'string', description: 'When to load it, in plain words; shown with the description.' },
    { name: 'body', type: 'text', required: true, description: 'Markdown instructions. Link records with [[kind:id]].' },
    {
      name: 'scope',
      type: 'object',
      required: true,
      fields: [
        { name: 'type', type: 'enum', values: ['company', 'project', 'channel'], required: true },
        { name: 'projectId', type: 'ref', ref: 'project' },
        {
          name: 'place',
          type: 'string',
          description: 'For a channel: slack:<channel id>, telegram:<chat id> or chat:<harness channel id>.',
        },
      ],
    },
    {
      name: 'files',
      type: 'list',
      description:
        'Attached files (scripts, templates, data), at paths relative to its folder: text inline (content), or any file by its blob (sha-256 in the skill blob store).',
      of: {
        type: 'object',
        fields: [
          { name: 'path', type: 'string', required: true },
          { name: 'content', type: 'string' },
          { name: 'blob', type: 'string' },
          { name: 'size', type: 'number' },
        ],
      },
    },
    {
      name: 'pack',
      type: 'object',
      description: 'A skill of a pack: the pack, and its folder inside the pack (relative links in it resolve there).',
      fields: [
        { name: 'id', type: 'ref', ref: 'skill_pack', required: true },
        { name: 'dir', type: 'string', required: true },
      ],
    },
    {
      name: 'apply',
      type: 'enum',
      values: ['offered', 'always'],
      description:
        'For a channel skill: always gives its instructions to every run working in that channel; offered (default) lists it.',
    },
    {
      name: 'listed',
      type: 'boolean',
      description: 'False: not in the skill lists employees start with; they find it with skills.search. Default true.',
    },
    { name: 'enabled', type: 'boolean', description: 'False switches it off: no session sees or loads it. Default true.' },
    {
      name: 'source',
      type: 'json',
      description:
        'Where it was installed from: a public repository (repo, path, ref, commitSha, treeSha, installedAt). Its content is external.',
    },
    {
      name: 'learned',
      type: 'json',
      description:
        "The approved proposal its text last came from, when learned from an employee's work: employeeId, proposalId, at.",
    },
  ],
}

/**
 * A pack: a repository folder holding several skills (folders with a `SKILL.md`) and the folders they share
 * (templates, frameworks…), installed together and stored once, with the repository's structure, so links
 * like `../../templates/x.md` resolve. Each of its skills is a `skill` record with `pack: { id, dir }`.
 */
export const skillPackSchema: KindSchema = {
  kind: 'skill_pack',
  prefix: 'skp',
  description: 'A pack of skills installed together from a public repository, with the folders they share.',
  titleField: 'name',
  core: [
    { name: 'name', type: 'string', required: true, description: 'Its folder name under /skills.' },
    {
      name: 'scope',
      type: 'object',
      required: true,
      fields: [
        { name: 'type', type: 'enum', values: ['company', 'project', 'channel'], required: true },
        { name: 'projectId', type: 'ref', ref: 'project' },
        {
          name: 'place',
          type: 'string',
          description: 'For a channel: slack:<channel id>, telegram:<chat id> or chat:<harness channel id>.',
        },
      ],
    },
    {
      name: 'files',
      type: 'list',
      description: "Every file of the pack, at its path in the pack's folder, by blob.",
      of: {
        type: 'object',
        fields: [
          { name: 'path', type: 'string', required: true },
          { name: 'blob', type: 'string', required: true },
          { name: 'size', type: 'number', required: true },
        ],
      },
    },
    { name: 'source', type: 'json', description: 'Where it was installed from (repo, path, ref, commitSha, treeSha, url).' },
    { name: 'upload', type: 'json', description: 'For a pack uploaded as a zip: the file, when, and what each skill said.' },
  ],
}

/**
 * Where a skill applies: everywhere (`company`), in work on one project, or in work in one conversation place
 * (`channel`, with `place` the channel part of the subjects there: `slack:<channel id>`, `telegram:<chat id>`,
 * `chat:<harness channel id>`).
 */
export interface SkillScope {
  type: 'company' | 'project' | 'channel'
  projectId?: string
  place?: string
}

/** How a channel skill reaches sessions there: listed (`offered`, default), or its instructions given up front. */
export type SkillApply = 'offered' | 'always'

/**
 * A file of a skill, at a path relative to its folder: text kept inline (`content`, what people write on the
 * Skills page), or any file (text or binary) kept in the skill blob store by its sha-256 (`blob`, what installs
 * store). Binary files are never shown to the model; they are on disk in the skill's folder.
 */
export interface SkillFile {
  path: string
  content?: string
  /** The sha-256 (hex) of its bytes in the blob store. */
  blob?: string
  /** Bytes, for a blob. */
  size?: number
}

/** Where a skill of a pack is: the pack, and its folder in it (`''` for the pack's root). */
export interface SkillPackRef {
  id: string
  dir: string
}

/** A file of a pack, by blob. */
export interface SkillPackFile {
  path: string
  blob: string
  size: number
}

/** Where a pack came from: a folder of a public repository. */
export interface SkillPackSource extends Record<string, unknown> {
  repo: string
  /** The pack's folder in the repository ('' for the root). */
  path: string
  ref: string
  commitSha: string
  /** The folder's tree sha: a different one upstream means an update for every skill of the pack. */
  treeSha: string
  url: string
  installedAt: string
  updatedAt?: string
}

export interface SkillPackData extends Record<string, unknown> {
  name: string
  scope: SkillScope
  files: SkillPackFile[]
  source?: SkillPackSource
  /** Uploaded as a zip instead (see `SkillUploads`). */
  upload?: SkillPackUpload
}

/** The zip an uploaded pack came from. */
export interface SkillPackUpload {
  fileName: string
  uploadedAt: string
  /** Each skill's content hash as uploaded, by folder: a different one now means it was edited here. */
  hashes: Record<string, string>
}

export type SkillPack = StoredRecord<SkillPackData>

/**
 * Where an installed skill came from (a public GitHub repository), recorded at install and on each
 * update. A skill with a source is external content: sessions get it marked as such.
 */
export interface SkillSource extends Record<string, unknown> {
  /** `owner/repo`. */
  repo: string
  /** Its folder in the repository ('' for the root). */
  path: string
  /** The branch, tag or commit it follows. */
  ref: string
  /** The commit it was installed (or last updated) from. */
  commitSha: string
  /** The folder's tree sha at that commit: a different one upstream means an update. */
  treeSha: string
  url: string
  installedAt: string
  updatedAt?: string
  /** A hash of the content as installed: a different one now means it was modified here. */
  contentHash: string
  /** An upstream tree sha an admin chose not to update to. */
  ignoredTreeSha?: string
  /** The blob of the `SKILL.md` as installed: written as it was while the skill isn't edited here. */
  skillMdBlob?: string
  /** For a skill of a pack: the pack's folder in the repository (whose tree sha `treeSha` is). */
  packPath?: string
}

/** Where a learned skill's text came from: the employee whose work taught it, and the proposal an admin approved. */
export interface SkillLearned {
  employeeId: string
  proposalId: string
  at: string
}

export interface SkillData extends Record<string, unknown> {
  name: string
  description: string
  whenToUse?: string
  body: string
  scope: SkillScope
  /** For a channel skill only: `always` puts its instructions in every run working in the channel. Default offered. */
  apply?: SkillApply
  files?: SkillFile[]
  /** False: found with `search` instead of listed up front (for packs of many skills). Default true. */
  listed?: boolean
  /** False: switched off (not listed or loaded anywhere). Default true. */
  enabled?: boolean
  /** Installed from a public source (see `SkillSources`). */
  source?: SkillSource
  /** A skill of a pack: its folder is inside the pack's. */
  pack?: SkillPackRef
  /** The approved `skill.learn` proposal its text last came from. */
  learned?: SkillLearned
}

export type Skill = StoredRecord<SkillData>

/** What the model sees up front: enough to decide whether to load it. */
export interface SkillSummary {
  id: string
  name: string
  description: string
  whenToUse?: string
  version: number
  scope: SkillScope
  /** A channel skill applied always there. */
  apply?: SkillApply
  /** The skill of the same name this one replaces here (a company one for a project skill; either for a channel skill). */
  overrides?: string
  /** Installed from a public source: external content, not the company's own. */
  external?: boolean
  /** Not to be listed up front: `search` finds it. */
  unlisted?: boolean
}

export interface LoadedSkill {
  skill: Skill
  body: string
  /** Record it with the session, so it's known which version was used. */
  version: number
  files: SkillFile[]
  /** Where it was installed from, when it is external content. */
  source?: SkillSource
}

/** Where a session is: its projects decide which project skills it sees, its places which channel skills. */
export interface SkillContext {
  projectIds?: string[]
  /** The conversation places it works in (`slack:<channel id>`…), the first one winning a name between them. */
  places?: string[]
}

export interface SkillsService {
  /** `ConflictError` if a skill with the same name exists in the same scope (company, or that project). */
  create(data: Without<SkillData, 'scope'> & { scope?: SkillScope }, opts?: { actor?: Actor }): Promise<Skill>
  update(id: string, patch: Partial<SkillData>, opts?: { actor?: Actor; expectedVersion?: number }): Promise<Skill>
  get(id: string): Promise<Skill | null>
  /** All skills, or only company skills (`{ type: 'company' }`), one project's or one channel's (`{ type: 'channel', place }`). */
  list(filter?: { scope?: SkillScope }): Promise<Skill[]>
  /**
   * Company skills plus the skills of `projectIds` and of `places`, one per name. A channel skill overrides a
   * project or company skill with the same name, a project skill a company one; between projects (or places), the
   * one listed first wins. Switched-off skills (`enabled: false`) are left out, and don't override.
   */
  available(ctx?: SkillContext): Promise<SkillSummary[]>
  /**
   * The available skills that fit `query` best, listed or not: the more of its words (rare ones count more) in the
   * name, then the description and when-to-use, then the instructions, the higher.
   */
  search(query: string, ctx?: SkillContext, limit?: number): Promise<SkillSummary[]>
  /** Loads the skill with this name (or id) as `available` resolves it. `NotFoundError` if there's none. */
  load(nameOrId: string, ctx?: SkillContext): Promise<LoadedSkill>
  /** Deletes a skill. The last skill of a pack takes the pack with it. */
  remove(id: string, opts?: { actor?: Actor }): Promise<void>
  /** Packs (`skill_pack`), made by `SkillSources`. `ConflictError` for a pack name taken in the scope. */
  createPack(data: SkillPackData, opts?: { actor?: Actor }): Promise<SkillPack>
  updatePack(id: string, patch: Partial<SkillPackData>, opts?: { actor?: Actor; expectedVersion?: number }): Promise<SkillPack>
  getPack(id: string): Promise<SkillPack | null>
  listPacks(): Promise<SkillPack[]>
  /** Deletes a pack and every skill of it. */
  removePack(id: string, opts?: { actor?: Actor }): Promise<void>
}

export interface SkillsDeps {
  records: Records
}

const normName = (n: string) => n.trim().toLowerCase()

/** A stable hash of what a skill says, to tell local edits from what was installed. */
export function skillContentHash(d: Pick<SkillData, 'description' | 'whenToUse' | 'body' | 'files'>): string {
  const files = [...(d.files ?? [])]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((f) => [f.path, typeof f.content === 'string' ? f.content : `blob:${f.blob}`])
  return createHash('sha256')
    .update(JSON.stringify([d.description ?? '', d.whenToUse ?? '', d.body ?? '', files]))
    .digest('hex')
}

/** The part of a record key that names the scope: `company`, the project id, or `channel:<place>`. */
const scopeKey = (scope: SkillScope) =>
  scope.type === 'company' ? 'company' : scope.type === 'channel' ? `channel:${scope.place}` : scope.projectId

function skillKey(d: Pick<SkillData, 'name' | 'scope'>): string {
  return `${scopeKey(d.scope)}:${normName(d.name)}`
}

const packKey = (d: Pick<SkillPackData, 'name' | 'scope'>) => `${scopeKey(d.scope)}:${normName(d.name)}`

/** Whether two scopes are the same place (company, one project, one channel). */
export const sameSkillScope = (a: SkillScope, b: SkillScope) =>
  a.type === b.type && (a.projectId ?? '') === (b.projectId ?? '') && (a.place ?? '') === (b.place ?? '')

/** `ValidationError` unless the scope is company, a project (with its id) or a channel (with a valid place). */
export function checkSkillScope(scope: SkillScope | undefined, what = 'skill') {
  if (!scope) return
  if (scope.type !== 'company' && scope.type !== 'project' && scope.type !== 'channel')
    throw new ValidationError(`a ${what}'s scope is company, project or channel`)
  if (scope.type === 'project' && !scope.projectId) throw new ValidationError(`a project ${what} needs scope.projectId`)
  if (scope.type !== 'project' && scope.projectId) throw new ValidationError(`a ${scope.type} ${what} has no scope.projectId`)
  if (scope.type === 'channel' && !parseSkillPlace(scope.place))
    throw new ValidationError(
      `a channel ${what} needs scope.place: slack:<channel id>, telegram:<chat id> or chat:<harness channel id>`,
    )
  if (scope.type !== 'channel' && scope.place !== undefined)
    throw new ValidationError(`a ${scope.type} ${what} has no scope.place`)
}

const checkScope = checkSkillScope

function checkData(d: SkillData) {
  if (!d.name?.trim()) throw new ValidationError('skill name is required')
  checkScope(d.scope, 'skill')
  if (d.apply !== undefined && d.apply !== 'offered' && d.apply !== 'always')
    throw new ValidationError('apply is offered or always')
  if (d.apply === 'always' && d.scope.type !== 'channel')
    throw new ValidationError('only a channel skill can apply always: a company or project skill is offered')
  const paths = (d.files ?? []).map((f) => f.path)
  if (new Set(paths).size !== paths.length) throw new ValidationError('skill file paths must be unique')
  for (const f of d.files ?? [])
    if (typeof f.content !== 'string' && typeof f.blob !== 'string')
      throw new ValidationError(`skill file ${f.path} needs content or a blob`)
}

const summary = (s: Skill, overrides?: string): SkillSummary => ({
  id: s.id,
  name: s.data.name,
  description: s.data.description,
  ...(s.data.whenToUse ? { whenToUse: s.data.whenToUse } : {}),
  version: s.version,
  scope: s.data.scope,
  ...(s.data.scope.type === 'channel' && s.data.apply === 'always' ? { apply: 'always' as const } : {}),
  ...(overrides ? { overrides } : {}),
  ...(s.data.source ? { external: true } : {}),
  // One applied always is given in full where it applies, so it is never hidden.
  ...(s.data.listed === false && !(s.data.scope.type === 'channel' && s.data.apply === 'always') ? { unlisted: true } : {}),
})

const queryWords = (q: string) => [...new Set(q.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])]
/** A word without a common ending, so "decisions" finds "decision" and "prioritizing" finds "prioritize". */
const stem = (w: string) => (w.length > 5 ? w.replace(/(?:ing|ies|ed|es|s|e|y)$/, '') : w)

/** Registers the `skill` kind and returns the skills service. */
export function createSkills({ records }: SkillsDeps): SkillsService {
  records.kinds.define(skillSchema)
  if (!records.kinds.has('skill_pack')) records.kinds.define(skillPackSchema)

  /** Name -> the winning skill, plus the company skill it replaced. */
  const resolve = async (ctx: SkillContext = {}) => {
    const all = (await records.query<SkillData>('skill', { orderBy: { field: 'createdAt' } })).items.filter(
      (s) => s.data.enabled !== false,
    )
    const out = new Map<string, { skill: Skill; overrides?: string }>()
    for (const s of all) if (s.data.scope.type === 'company') out.set(normName(s.data.name), { skill: s })
    // Each layer overrides the one below it (company < project < channel); inside a layer the first listed wins.
    const layer = (keys: string[], matches: (s: Skill, key: string) => boolean) => {
      const claimed = new Set<string>()
      for (const key of keys) {
        for (const s of all) {
          if (!matches(s, key)) continue
          const n = normName(s.data.name)
          if (claimed.has(n)) continue
          claimed.add(n)
          const below = out.get(n)
          out.set(n, { skill: s, ...(below ? { overrides: below.skill.id } : {}) })
        }
      }
    }
    layer(ctx.projectIds ?? [], (s, pid) => s.data.scope.type === 'project' && s.data.scope.projectId === pid)
    layer(ctx.places ?? [], (s, place) => s.data.scope.type === 'channel' && s.data.scope.place === place)
    return out
  }

  const service: SkillsService = {
    async create(input, opts = {}) {
      const data = { ...input, scope: input.scope ?? { type: 'company' } } as SkillData
      checkData(data)
      try {
        return await records.create<SkillData>('skill', data, { ...opts, key: skillKey(data) })
      } catch (e) {
        if (e instanceof ConflictError) throw new ConflictError(`a skill named ${data.name} already exists in this scope`)
        throw e
      }
    },

    async update(id, input, opts = {}) {
      const current = await records.require<SkillData>('skill', id)
      // Moved out of a channel: `apply` only means something there, so it goes (unless the patch sets it).
      const patch: Partial<SkillData> =
        input.scope && input.scope.type !== 'channel' && current.data.apply !== undefined && !('apply' in input)
          ? { ...input, apply: undefined }
          : input
      const next = { ...current.data, ...patch } as SkillData
      checkData(next)
      const key = skillKey(next)
      try {
        return await records.update<SkillData>('skill', id, patch, {
          ...(opts.actor ? { actor: opts.actor } : {}),
          ...(opts.expectedVersion !== undefined ? { expectedVersion: opts.expectedVersion } : {}),
          ...(key !== current.key ? { key } : {}),
        })
      } catch (e) {
        if (e instanceof ConflictError && key !== current.key && opts.expectedVersion === undefined)
          throw new ConflictError(`a skill named ${next.name} already exists in this scope`)
        throw e
      }
    },

    get: (id) => records.get<SkillData>('skill', id),

    async list(filter = {}) {
      const where: Record<string, string> = {}
      if (filter.scope) {
        where['scope.type'] = filter.scope.type
        if (filter.scope.projectId) where['scope.projectId'] = filter.scope.projectId
        if (filter.scope.place) where['scope.place'] = filter.scope.place
      }
      return (await records.query<SkillData>('skill', { where, orderBy: { field: 'createdAt' } })).items
    },

    async available(ctx) {
      const out = [...(await resolve(ctx)).values()].map((v) => summary(v.skill, v.overrides))
      return out.sort((a, b) => a.name.localeCompare(b.name))
    },

    async search(query, ctx, limit = 10) {
      const words = [...new Set(queryWords(query).map(stem))]
      if (!words.length) return []
      const all = [...(await resolve(ctx)).values()].map((v) => {
        const { name, description, whenToUse, body } = v.skill.data
        const about = `${description} ${whenToUse ?? ''}`.toLowerCase()
        return { v, name: name.toLowerCase().replace(/[-_]/g, ' '), about, body: body.toLowerCase() }
      })
      const starts = (text: string, w: string) => new RegExp(`(?<![\\p{L}\\p{N}])${w}`, 'u').test(text)
      const scores = new Map<(typeof all)[number], number>()
      for (const w of words) {
        const hits = all.map((k) => (starts(k.name, w) ? 6 : 0) + (starts(k.about, w) ? 3 : 0) + (starts(k.body, w) ? 0.5 : 0))
        const rarity = Math.log(1 + all.length / Math.max(1, hits.filter((h) => h >= 3).length))
        all.forEach((k, i) => {
          if (hits[i]) scores.set(k, (scores.get(k) ?? 0) + hits[i]! * rarity)
        })
      }
      return [...scores]
        .sort(([a, x], [b, y]) => y - x || a.name.localeCompare(b.name))
        .slice(0, limit)
        .map(([k]) => summary(k.v.skill, k.v.overrides))
    },

    async load(nameOrId, ctx) {
      const resolved = await resolve(ctx)
      let skill = resolved.get(normName(nameOrId))?.skill
      if (!skill) {
        // By id, as long as it's available here.
        skill = [...resolved.values()].find((v) => v.skill.id === nameOrId)?.skill
      }
      if (!skill) throw new NotFoundError('skill', nameOrId)
      return {
        skill,
        body: skill.data.body,
        version: skill.version,
        files: skill.data.files ?? [],
        ...(skill.data.source ? { source: skill.data.source } : {}),
      }
    },

    async remove(id, opts = {}) {
      const k = await records.get<SkillData>('skill', id)
      await records.delete('skill', id, { cascade: true, ...opts })
      const packId = k?.data.pack?.id
      if (!packId) return
      const rest = (await records.query<SkillData>('skill', { where: { 'pack.id': packId } })).items
      if (rest.length) return
      try {
        await records.delete('skill_pack', packId, { cascade: true, ...opts })
      } catch (e) {
        if (!(e instanceof NotFoundError)) throw e
      }
    },

    async createPack(data, opts = {}) {
      if (!data.name?.trim()) throw new ValidationError('pack name is required')
      checkScope(data.scope, 'pack')
      try {
        return await records.create<SkillPackData>('skill_pack', data, { ...opts, key: packKey(data) })
      } catch (e) {
        if (e instanceof ConflictError) throw new ConflictError(`a pack named ${data.name} already exists in this scope`)
        throw e
      }
    },

    updatePack: (id, patch, opts = {}) =>
      records.update<SkillPackData>('skill_pack', id, patch, {
        ...(opts.actor ? { actor: opts.actor } : {}),
        ...(opts.expectedVersion !== undefined ? { expectedVersion: opts.expectedVersion } : {}),
      }),

    getPack: (id) => records.get<SkillPackData>('skill_pack', id),

    async listPacks() {
      return (await records.query<SkillPackData>('skill_pack', { orderBy: { field: 'createdAt' } })).items
    },

    async removePack(id, opts = {}) {
      for (const k of (await records.query<SkillData>('skill', { where: { 'pack.id': id } })).items)
        await records.delete('skill', k.id, { cascade: true, ...opts })
      await records.delete('skill_pack', id, { cascade: true, ...opts })
    },
  }
  return service
}
