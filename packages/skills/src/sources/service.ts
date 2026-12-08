import { createHash } from 'node:crypto'
import { parseSkillMarkdown } from '@mp/api'
import {
  type Clock,
  ConflictError,
  LimitError,
  type Logger,
  NotFoundError,
  ValidationError,
  errorMessage,
  isMpError,
  silentLogger,
} from '@mp/core'
import type { Actor } from '@mp/store'
import type { Skill, SkillData, SkillFile, SkillScope, SkillSource, SkillsService } from '../skills.ts'
import { type DiffLine, compactDiff, diffLines } from './diff.ts'
import type { SkillSourceFetcher, SourceTree, SourceTreeEntry } from './fetcher.ts'
import { type SkillSourceRef, formatSourceRef, githubUrl, parseSourceRef, safeRepoPath } from './ref.ts'

/** What fetching a public skill may take: the content is untrusted and comes over the network. */
export interface SkillSourceLimits {
  /** The most a `SKILL.md` may be. */
  skillMdBytes: number
  /** The most one attached file may be. */
  fileBytes: number
  /** The most a skill (its `SKILL.md` and files) may be in all. */
  skillBytes: number
  /** The most files a skill keeps besides its `SKILL.md`. */
  files: number
  /** The most skills one source lists. */
  skillsPerSource: number
}

export const DEFAULT_SKILL_SOURCE_LIMITS: SkillSourceLimits = {
  skillMdBytes: 128 * 1024,
  fileBytes: 256 * 1024,
  skillBytes: 1024 * 1024,
  files: 50,
  skillsPerSource: 200,
}

/** How long a source's index and a ref's commit are reused before they are read again. */
export const SKILL_INDEX_TTL_MS = 3600_000

/** Files never installed: they are not text. */
const BINARY_EXT = new Set(
  'png jpg jpeg gif webp ico bmp tif tiff pdf zip gz tgz bz2 xz tar 7z rar jar war class so dylib dll exe bin o a woff woff2 ttf otf eot mp3 mp4 m4a mov avi wav ogg flac webm psd ai sketch fig xlsx docx pptx xls doc ppt odt ods odp sqlite db pyc wasm'.split(
    ' ',
  ),
)
const MAX_NAME = 80
const MAX_LINE = 400
const CONCURRENCY = 4

/** A file of a skill that isn't installed, and why. */
export interface SkippedFile {
  path: string
  reason: string
}

/** A skill a source offers, from its `SKILL.md` front matter and the repository tree. */
export interface CatalogSkill {
  /** `owner/repo@ref/path`: what install, preview and the proposal tools take. */
  id: string
  /** The configured source it is listed under (or the input it was inspected from). */
  source: string
  repo: string
  /** The branch, tag or commit it was read at. */
  ref: string
  commitSha: string
  /** Its folder in the repository ('' for a skill at the root). */
  path: string
  /** The folder's tree sha: it changes when anything in the skill does. */
  treeSha: string
  name: string
  description: string
  whenToUse?: string
  /** The files it would install besides `SKILL.md` (paths relative to its folder). */
  files: { path: string; size: number }[]
  /** Files left out: symlinks, submodules, binaries, too large, over the count. */
  skipped: SkippedFile[]
  url: string
  /** Its `SKILL.md` couldn't be read. */
  error?: string
}

/** A configured source and what it offers. */
export interface CatalogSource {
  source: string
  repo: string
  ref?: string
  path?: string
  commitSha?: string
  skills: CatalogSkill[]
  fetchedAt?: string
  /** It couldn't be read (the skills are then empty). */
  error?: string
  /** Not every skill is listed: the repository is very large or has more than the limit. */
  truncated?: boolean
}

/** A skill with its content, as installing it would store it. */
export interface FetchedSkill extends CatalogSkill {
  body: string
  content: SkillFile[]
}

/** How an installed skill compares with its source. */
export interface SkillUpstreamStatus {
  source: SkillSource
  /** What the source has now (missing when the source couldn't be read, or wasn't read yet). */
  latest?: { commitSha: string; treeSha: string; checkedAt: string }
  /** The source changed since install (or the last update), and that change wasn't ignored. */
  updateAvailable: boolean
  /** The latest change was ignored. */
  ignored: boolean
  /** The skill was edited here since install or the last update. */
  modifiedLocally: boolean
  /** The source no longer has the skill. */
  missing: boolean
  error?: string
}

/** One changed part of a skill: a field or a file. */
export interface SkillChange {
  /** `description`, `whenToUse`, `body`, or `file:<path>`. */
  field: string
  kind: 'changed' | 'added' | 'removed'
  /** Changed lines with a little context. */
  lines: DiffLine[]
}

/** What updating would change in the skill as it is here. */
export interface SkillUpdateDiff {
  status: SkillUpstreamStatus
  upstream: { commitSha: string; treeSha: string; url: string }
  changes: SkillChange[]
  skipped: SkippedFile[]
}

export interface InstallSkillInput {
  repo: string
  ref?: string
  path: string
  /** Default: company. */
  scope?: SkillScope
  /** Another name than the source's, e.g. when that one is taken here. */
  name?: string
}

/** Public skill sources: the catalog, installing, and keeping installed skills up to date. */
export interface SkillSources {
  /** The configured sources, parsed. Unparseable entries are left out. */
  configured(): Promise<(SkillSourceRef & { source: string })[]>
  /** Every configured source's skills, read again after the TTL or with `refresh`. A failing source carries `error`. */
  index(opts?: { refresh?: boolean }): Promise<CatalogSource[]>
  /** The index as cached, without reading anything; null before the first read. */
  cachedIndex(): CatalogSource[] | null
  /** Skills whose name, description, when-to-use or path has every word of `query`. */
  search(query: string, opts?: { source?: string; limit?: number }): Promise<CatalogSkill[]>
  /** The skills at any `owner/repo[@ref][/path]` or GitHub URL (not only configured sources). */
  inspect(input: string): Promise<CatalogSource>
  /** A skill's content at the ref's current commit, within the limits. `NotFoundError` when there's no `SKILL.md` there. */
  fetch(input: { repo: string; ref?: string; path: string }, opts?: { fresh?: boolean }): Promise<FetchedSkill>
  /** Fetches and stores the skill with its files and where it came from. Nothing in it runs. */
  install(input: InstallSkillInput, opts?: { actor?: Actor }): Promise<Skill>
  /** How an installed skill compares with its source; null for a skill not installed from one. `cachedOnly` reads nothing. */
  status(skill: Skill, opts?: { cachedOnly?: boolean }): Promise<SkillUpstreamStatus | null>
  /** What updating the skill would change. */
  diff(skillId: string): Promise<SkillUpdateDiff>
  /**
   * Replaces the skill's description, instructions and files with the source's, as a new version (its name, scope
   * and switch stay). `ConflictError` when it was modified here and `confirm` isn't set.
   */
  update(skillId: string, opts?: { confirm?: boolean; actor?: Actor }): Promise<Skill>
  /** Stops offering the source's current change as an update (a later change is offered again). */
  ignore(skillId: string, opts?: { actor?: Actor }): Promise<Skill>
}

export interface SkillSourcesDeps {
  skills: SkillsService
  fetcher: SkillSourceFetcher
  /** The configured sources (`owner/repo[@ref][/path]`), read on every index. */
  sources: () => Promise<string[]>
  clock: Clock
  logger?: Logger
  ttlMs?: number
  limits?: Partial<SkillSourceLimits>
}

/** A stable hash of what a skill says, to tell local edits from what was installed. */
export function skillContentHash(d: Pick<SkillData, 'description' | 'whenToUse' | 'body' | 'files'>): string {
  const files = [...(d.files ?? [])].sort((a, b) => a.path.localeCompare(b.path)).map((f) => [f.path, f.content])
  return createHash('sha256')
    .update(JSON.stringify([d.description ?? '', d.whenToUse ?? '', d.body ?? '', files]))
    .digest('hex')
}

const extOf = (p: string) => /\.([A-Za-z0-9]+)$/.exec(p)?.[1]?.toLowerCase() ?? ''
const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')
const under = (path: string, dir: string) => dir === '' || path.startsWith(`${dir}/`)
const rel = (path: string, dir: string) => (dir === '' ? path : path.slice(dir.length + 1))
const oneLine = (s: string, max: number) => s.replace(/\s+/g, ' ').trim().slice(0, max)
const kb = (n: number) =>
  n >= 1024 * 1024 ? `${Math.round(n / 1024 / 1024)} MiB` : n >= 1024 ? `${Math.round(n / 1024)} KiB` : `${n} bytes`

/** Runs `fn` over `items`, `n` at a time, keeping their order. */
async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker))
  return out
}

/** Decodes text, or null for bytes that aren't UTF-8 text (a NUL, or invalid UTF-8). */
function textOf(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^﻿/, '')
  } catch {
    return null
  }
}

interface Snapshot {
  ref: string
  commitSha: string
  tree: SourceTree
}

interface Found {
  dir: string
  skillMd: SourceTreeEntry
  treeSha: string
}

/** The folders under `base` that hold a `SKILL.md` (not a symlink). */
export function discoverSkills(tree: SourceTree, base = ''): Found[] {
  const dirs = new Map(tree.entries.filter((e) => e.type === 'tree').map((e) => [e.path, e.sha]))
  return tree.entries
    .filter(
      (e) =>
        e.type === 'blob' &&
        e.mode !== '120000' &&
        (e.path === 'SKILL.md' || e.path.endsWith('/SKILL.md')) &&
        (base === '' || e.path === `${base}/SKILL.md` || e.path.startsWith(`${base}/`)),
    )
    .map((e) => {
      const dir = dirOf(e.path)
      return { dir, skillMd: e, treeSha: dir === '' ? tree.sha : (dirs.get(dir) ?? e.sha) }
    })
    .sort((a, b) => a.dir.localeCompare(b.dir))
}

/** Which files of a skill folder would be installed, from the tree alone, and which are left out and why. */
export function planFiles(
  tree: SourceTree,
  found: Found,
  all: Found[],
  limits: SkillSourceLimits,
): { files: SourceTreeEntry[]; skipped: SkippedFile[] } {
  const nested = all.filter((f) => f.dir !== found.dir && under(f.dir, found.dir) && f.dir !== '').map((f) => f.dir)
  const files: SourceTreeEntry[] = []
  const skipped: SkippedFile[] = []
  let total = found.skillMd.size ?? 0
  for (const e of tree.entries) {
    if (e.type === 'tree' || e.path === found.skillMd.path || !under(e.path, found.dir)) continue
    if (nested.some((d) => e.path === d || e.path.startsWith(`${d}/`))) continue
    const path = rel(e.path, found.dir)
    const skip = (reason: string) => skipped.push({ path, reason })
    if (e.type === 'commit') skip('a submodule')
    else if (e.mode === '120000') skip('a symlink')
    else if (BINARY_EXT.has(extOf(e.path))) skip('not a text file')
    else if ((e.size ?? 0) > limits.fileBytes) skip(`larger than ${kb(limits.fileBytes)}`)
    else if (files.length >= limits.files) skip(`over the ${limits.files}-file limit`)
    else if (total + (e.size ?? 0) > limits.skillBytes) skip(`over the ${kb(limits.skillBytes)} limit per skill`)
    else {
      files.push(e)
      total += e.size ?? 0
    }
  }
  return { files, skipped }
}

/** Creates the public skill sources service. */
export function createSkillSources(d: SkillSourcesDeps): SkillSources {
  const limits: SkillSourceLimits = { ...DEFAULT_SKILL_SOURCE_LIMITS, ...d.limits }
  const ttl = d.ttlMs ?? SKILL_INDEX_TTL_MS
  const logger = d.logger ?? silentLogger
  const snapshots = new Map<string, { at: number; value: Promise<Snapshot> }>()
  const indexes = new Map<string, { at: number; value: CatalogSource }>()
  /** Parsed `SKILL.md`s by blob sha: a refresh only reads the changed ones. */
  const metas = new Map<string, { name: string; description: string; whenToUse: string; body: string }>()
  let lastIndex: CatalogSource[] | null = null
  let indexing: Promise<CatalogSource[]> | null = null

  const snapshot = (repo: string, ref: string | undefined, fresh = false): Promise<Snapshot> => {
    const key = `${repo}@${ref ?? ''}`
    const hit = snapshots.get(key)
    if (hit && !fresh && d.clock.now() - hit.at < ttl) return hit.value
    const at = d.clock.now()
    const value = (async () => {
      const r = await d.fetcher.resolve(repo, ref)
      const tree = await d.fetcher.tree(repo, r.commitSha)
      const snap = { ref: r.ref, commitSha: r.commitSha, tree }
      // The default branch's snapshot is also its branch's: installed skills follow the branch by name.
      if (ref === undefined) snapshots.set(`${repo}@${r.ref}`, { at, value: Promise.resolve(snap) })
      return snap
    })()
    snapshots.set(key, { at, value })
    // A failure isn't cached: the next call tries again.
    value.catch(() => {
      if (snapshots.get(key)?.value === value) snapshots.delete(key)
    })
    return value
  }

  const cachedSnapshot = async (repo: string, ref: string | undefined): Promise<Snapshot | null> => {
    const hit = snapshots.get(`${repo}@${ref ?? ''}`)
    if (!hit) return null
    return hit.value.catch(() => null)
  }

  const readMeta = async (repo: string, commitSha: string, e: SourceTreeEntry) => {
    const hit = metas.get(`${repo}:${e.sha}`)
    if (hit) return hit
    if ((e.size ?? 0) > limits.skillMdBytes) throw new LimitError(`SKILL.md is larger than ${kb(limits.skillMdBytes)}`)
    const text = textOf(await d.fetcher.file(repo, commitSha, e.path, limits.skillMdBytes))
    if (text === null) throw new ValidationError('SKILL.md is not text')
    const p = parseSkillMarkdown(text)
    const meta = { name: p.name, description: p.description, whenToUse: p.whenToUse, body: p.body }
    if (metas.size > 2000) metas.delete(metas.keys().next().value!)
    metas.set(`${repo}:${e.sha}`, meta)
    return meta
  }

  const entryOf = async (source: string, repo: string, snap: Snapshot, f: Found, all: Found[]): Promise<CatalogSkill> => {
    const plan = planFiles(snap.tree, f, all, limits)
    const base = {
      id: formatSourceRef({ repo, ref: snap.ref, ...(f.dir ? { path: f.dir } : {}) }),
      source,
      repo,
      ref: snap.ref,
      commitSha: snap.commitSha,
      path: f.dir,
      treeSha: f.treeSha,
      files: plan.files.map((e) => ({ path: rel(e.path, f.dir), size: e.size ?? 0 })),
      skipped: plan.skipped,
      url: githubUrl(repo, snap.ref, f.dir),
    }
    const fallback = f.dir ? f.dir.slice(f.dir.lastIndexOf('/') + 1) : repo.split('/')[1]!
    try {
      const m = await readMeta(repo, snap.commitSha, f.skillMd)
      return {
        ...base,
        name: oneLine(m.name || fallback, MAX_NAME),
        description: oneLine(m.description, MAX_LINE),
        ...(m.whenToUse ? { whenToUse: oneLine(m.whenToUse, MAX_LINE) } : {}),
      }
    } catch (e) {
      return { ...base, name: fallback, description: '', error: errorMessage(e) }
    }
  }

  const readSource = async (source: string, r: SkillSourceRef, fresh: boolean): Promise<CatalogSource> => {
    const head = { source, repo: r.repo, ...(r.ref ? { ref: r.ref } : {}), ...(r.path ? { path: r.path } : {}) }
    try {
      const snap = await snapshot(r.repo, r.ref, fresh)
      const found = discoverSkills(snap.tree, r.path ?? '')
      const listed = found.slice(0, limits.skillsPerSource)
      const skills = await pool(listed, CONCURRENCY, (f) => entryOf(source, r.repo, snap, f, found))
      return {
        ...head,
        ref: snap.ref,
        commitSha: snap.commitSha,
        skills,
        fetchedAt: d.clock.iso(),
        ...(snap.tree.truncated || found.length > listed.length ? { truncated: true } : {}),
      }
    } catch (e) {
      logger.warn('skill source unreadable', { source, err: errorMessage(e) })
      return { ...head, skills: [], fetchedAt: d.clock.iso(), error: errorMessage(e) }
    }
  }

  const configured = async () => {
    const out: (SkillSourceRef & { source: string })[] = []
    for (const s of await d.sources()) {
      try {
        const r = parseSourceRef(s)
        out.push({ ...r, source: formatSourceRef(r) })
      } catch (e) {
        logger.warn('skill source ignored', { source: s, err: errorMessage(e) })
      }
    }
    return out
  }

  const index = async (refresh: boolean): Promise<CatalogSource[]> => {
    const list = await configured()
    const out: CatalogSource[] = []
    for (const r of list) {
      const hit = indexes.get(r.source)
      if (hit && !refresh && !hit.value.error && d.clock.now() - hit.at < ttl) {
        out.push(hit.value)
        continue
      }
      const value = await readSource(r.source, r, refresh)
      indexes.set(r.source, { at: d.clock.now(), value })
      out.push(value)
    }
    lastIndex = out
    return out
  }

  const fetchSkill: SkillSources['fetch'] = async (input, opts = {}) => {
    const path = safeRepoPath(input.path)
    const snap = await snapshot(input.repo, input.ref, opts.fresh === true)
    const all = discoverSkills(snap.tree, '')
    const f = all.find((x) => x.dir === path)
    if (!f) throw new NotFoundError(`a SKILL.md in ${formatSourceRef({ repo: input.repo, ...(path ? { path } : {}) })}`)
    const entry = await entryOf(input.repo, input.repo, snap, f, all)
    if (entry.error) throw new ValidationError(`${entry.id}: ${entry.error}`)
    const meta = await readMeta(input.repo, snap.commitSha, f.skillMd)
    const plan = planFiles(snap.tree, f, all, limits)
    const skipped = [...plan.skipped]
    const read = await pool(plan.files, CONCURRENCY, async (e) => {
      const p = rel(e.path, f.dir)
      try {
        const text = textOf(await d.fetcher.file(input.repo, snap.commitSha, e.path, limits.fileBytes))
        if (text === null) {
          skipped.push({ path: p, reason: 'not a text file' })
          return null
        }
        return { path: p, content: text }
      } catch (err) {
        if (isMpError(err, 'limit')) {
          skipped.push({ path: p, reason: `larger than ${kb(limits.fileBytes)}` })
          return null
        }
        throw err
      }
    })
    const content = read.filter((x): x is SkillFile => x !== null)
    return {
      ...entry,
      files: content.map((c) => ({ path: c.path, size: new TextEncoder().encode(c.content).byteLength })),
      skipped: skipped.sort((a, b) => a.path.localeCompare(b.path)),
      body: meta.body,
      content,
    }
  }

  const sourceOf = (skill: Skill): SkillSource | null => {
    const s = skill.data.source
    return s && typeof s === 'object' && typeof s.repo === 'string' ? s : null
  }

  const status = async (skill: Skill, cachedOnly: boolean): Promise<SkillUpstreamStatus | null> => {
    const src = sourceOf(skill)
    if (!src) return null
    const modifiedLocally = skillContentHash(skill.data) !== src.contentHash
    const base = { source: src, modifiedLocally, updateAvailable: false, ignored: false, missing: false }
    let snap: Snapshot | null
    try {
      snap = cachedOnly ? await cachedSnapshot(src.repo, src.ref) : await snapshot(src.repo, src.ref)
    } catch (e) {
      return { ...base, error: errorMessage(e) }
    }
    if (!snap) return base
    const found = discoverSkills(snap.tree, '').find((f) => f.dir === src.path)
    const checkedAt = new Date(snapshots.get(`${src.repo}@${src.ref}`)?.at ?? d.clock.now()).toISOString()
    if (!found) return { ...base, missing: true, latest: { commitSha: snap.commitSha, treeSha: '', checkedAt } }
    const changed = found.treeSha !== src.treeSha
    const ignored = changed && src.ignoredTreeSha === found.treeSha
    return {
      ...base,
      latest: { commitSha: snap.commitSha, treeSha: found.treeSha, checkedAt },
      updateAvailable: changed && !ignored,
      ignored,
    }
  }

  const requireInstalled = async (skillId: string) => {
    const skill = await d.skills.get(skillId)
    if (!skill) throw new NotFoundError('skill', skillId)
    const src = sourceOf(skill)
    if (!src) throw new ValidationError(`${skill.data.name} wasn't installed from a public source`)
    return { skill, src }
  }

  const service: SkillSources = {
    configured,

    index(opts = {}) {
      if (opts.refresh) return index(true)
      // Concurrent readers share one read.
      if (!indexing)
        indexing = index(false).finally(() => {
          indexing = null
        })
      return indexing
    },

    cachedIndex: () => lastIndex,

    async search(query, opts = {}) {
      const words = query.toLowerCase().split(/\s+/).filter(Boolean)
      const all = (await service.index()).filter((s) => !opts.source || s.source === opts.source).flatMap((s) => s.skills)
      const scored = all
        .filter((k) => !k.error)
        .map((k) => {
          const name = k.name.toLowerCase()
          const hay = `${name} ${k.description} ${k.whenToUse ?? ''} ${k.path}`.toLowerCase()
          if (!words.every((w) => hay.includes(w))) return null
          return { k, score: words.filter((w) => name.includes(w)).length * 2 + (words.join(' ') === name ? 5 : 0) }
        })
        .filter((x): x is { k: CatalogSkill; score: number } => x !== null)
        .sort((a, b) => b.score - a.score || a.k.name.localeCompare(b.k.name))
      return scored.slice(0, opts.limit ?? 50).map((x) => x.k)
    },

    async inspect(input) {
      const r = parseSourceRef(input)
      const source = formatSourceRef(r)
      const s = await readSource(source, r, false)
      if (s.error) throw new ValidationError(`couldn't read ${source}: ${s.error}`)
      return s
    },

    fetch: fetchSkill,

    async install(input, opts = {}) {
      const fetched = await fetchSkill(input, { fresh: true })
      if (!fetched.body.trim()) throw new ValidationError(`${fetched.id}: its SKILL.md has no instructions`)
      const name = oneLine(input.name ?? fetched.name, MAX_NAME)
      if (!name) throw new ValidationError('the skill needs a name')
      const description = fetched.description || `${name}, from ${fetched.repo}`
      const data = {
        description,
        ...(fetched.whenToUse ? { whenToUse: fetched.whenToUse } : {}),
        body: fetched.body,
        ...(fetched.content.length ? { files: fetched.content } : {}),
      }
      const source: SkillSource = {
        repo: fetched.repo,
        path: fetched.path,
        ref: fetched.ref,
        commitSha: fetched.commitSha,
        treeSha: fetched.treeSha,
        url: fetched.url,
        installedAt: d.clock.iso(),
        contentHash: skillContentHash(data),
      }
      const skill = await d.skills.create(
        { name, ...data, ...(input.scope ? { scope: input.scope } : {}), source },
        opts.actor ? { actor: opts.actor } : {},
      )
      logger.info('public skill installed', { skillId: skill.id, source: fetched.id, commitSha: fetched.commitSha })
      return skill
    },

    status: (skill, opts = {}) => status(skill, opts.cachedOnly === true),

    async diff(skillId) {
      const { skill, src } = await requireInstalled(skillId)
      const st = (await status(skill, false))!
      if (st.error) throw new ValidationError(`couldn't read ${src.repo}: ${st.error}`)
      if (st.missing) throw new NotFoundError(`${src.path || src.repo} in ${src.repo}@${src.ref}`)
      const up = await fetchSkill({ repo: src.repo, ref: src.ref, path: src.path })
      const changes: SkillChange[] = []
      const field = (name: string, a: string, b: string) => {
        if (a === b) return
        changes.push({
          field: name,
          kind: !a ? 'added' : !b ? 'removed' : 'changed',
          lines: compactDiff(diffLines(a, b)),
        })
      }
      field('description', skill.data.description, up.description)
      field('whenToUse', skill.data.whenToUse ?? '', up.whenToUse ?? '')
      field('body', skill.data.body, up.body)
      const local = new Map((skill.data.files ?? []).map((f) => [f.path, f.content]))
      const remote = new Map(up.content.map((f) => [f.path, f.content]))
      for (const p of [...new Set([...local.keys(), ...remote.keys()])].sort())
        field(`file:${p}`, local.get(p) ?? '', remote.get(p) ?? '')
      return {
        status: st,
        upstream: { commitSha: up.commitSha, treeSha: up.treeSha, url: up.url },
        changes,
        skipped: up.skipped,
      }
    },

    async update(skillId, opts = {}) {
      const { skill, src } = await requireInstalled(skillId)
      const modified = skillContentHash(skill.data) !== src.contentHash
      if (modified && !opts.confirm)
        throw new ConflictError(
          `${skill.data.name} was changed here since it was installed: updating replaces those changes. Confirm to update anyway.`,
          { modifiedLocally: true },
        )
      const up = await fetchSkill({ repo: src.repo, ref: src.ref, path: src.path }, { fresh: true })
      if (!up.body.trim()) throw new ValidationError(`${up.id}: its SKILL.md has no instructions`)
      const data = {
        description: up.description || skill.data.description,
        whenToUse: up.whenToUse || undefined,
        body: up.body,
        files: up.content,
      }
      const { ignoredTreeSha: _i, ...keep } = src
      const next: SkillSource = {
        ...keep,
        commitSha: up.commitSha,
        treeSha: up.treeSha,
        url: up.url,
        updatedAt: d.clock.iso(),
        contentHash: skillContentHash(data),
      }
      const updated = await d.skills.update(
        skill.id,
        { ...data, source: next },
        { expectedVersion: skill.version, ...(opts.actor ? { actor: opts.actor } : {}) },
      )
      logger.info('public skill updated', { skillId, commitSha: up.commitSha, replacedLocalChanges: modified })
      return updated
    },

    async ignore(skillId, opts = {}) {
      const { skill, src } = await requireInstalled(skillId)
      const st = (await status(skill, false))!
      if (!st.latest?.treeSha || st.latest.treeSha === src.treeSha) throw new ValidationError('there is no update to ignore')
      return d.skills.update(
        skill.id,
        { source: { ...src, ignoredTreeSha: st.latest.treeSha } },
        { expectedVersion: skill.version, ...(opts.actor ? { actor: opts.actor } : {}) },
      )
    },
  }
  return service
}
