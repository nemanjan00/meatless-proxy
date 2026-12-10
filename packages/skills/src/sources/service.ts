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
import { type SkillBlobStore, memorySkillBlobs, sha256Hex } from '../blobs.ts'
import {
  type Skill,
  type SkillFile,
  type SkillPack,
  type SkillPackFile,
  type SkillPackSource,
  type SkillScope,
  type SkillSource,
  type SkillsService,
  checkSkillScope,
  skillContentHash,
} from '../skills.ts'
import { type DiffLine, compactDiff, diffLines } from './diff.ts'
import type { SkillSourceFetcher, SourceTree, SourceTreeEntry } from './fetcher.ts'
import { type SkillSourceRef, formatSourceRef, githubUrl, parseSourceRef, safeRepoPath } from './ref.ts'

/** What fetching a public skill may take: the content is untrusted and comes over the network. */
export interface SkillSourceLimits {
  /** The most a `SKILL.md` may be. */
  skillMdBytes: number
  /** The most one file may be. */
  fileBytes: number
  /** The most a skill or a pack (every file, `SKILL.md`s included) may be in all. */
  skillBytes: number
  /** The most files a skill or a pack keeps. */
  files: number
  /** The most skills one source lists. */
  skillsPerSource: number
}

/** About 5 MB per file: data files, fonts and images real skills ship. */
export const SKILL_FILE_MAX_BYTES = 5 * 1024 * 1024
/** About 20 MB per skill or pack. */
export const SKILL_MAX_BYTES = 20 * 1024 * 1024
/** Files per skill or pack. */
export const SKILL_MAX_FILES = 2000

export const DEFAULT_SKILL_SOURCE_LIMITS: SkillSourceLimits = {
  skillMdBytes: 512 * 1024,
  fileBytes: SKILL_FILE_MAX_BYTES,
  skillBytes: SKILL_MAX_BYTES,
  files: SKILL_MAX_FILES,
  skillsPerSource: 200,
}

/** How long a source's index and a ref's commit are reused before they are read again. */
export const SKILL_INDEX_TTL_MS = 3600_000

/**
 * Folders of coding agents a repository may ship the same skill in (`.claude/skills/x`, `.cursor/skills/x`…).
 * Any folder starting with a dot counts too; these are the ones known.
 */
export const AGENT_DIRS = [
  '.claude',
  '.agents',
  '.agent',
  '.cursor',
  '.gemini',
  '.github',
  '.codex',
  '.windsurf',
  '.opencode',
  '.kiro',
  '.roo',
  '.cline',
  '.continue',
  '.augment',
  '.qwen',
  '.factory',
  '.goose',
  '.trae',
  '.junie',
  '.amazonq',
  '.kilocode',
]

const MAX_NAME = 80
const MAX_LINE = 400
const CONCURRENCY = 4
/** Text files up to this size get a line diff; larger ones and binaries only say they changed. */
const DIFF_MAX_BYTES = 256 * 1024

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
  /** Files left out: symlinks, submodules, too large, over the count. */
  skipped: SkippedFile[]
  url: string
  /** Its `SKILL.md` couldn't be read. */
  error?: string
  /** The same skill is also in these folders (other agents' copies), listed once here. */
  duplicates?: string[]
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
  /** Its text files with their content (binary files are in `files` only: they are stored, never shown). */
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
  /** Changed lines with a little context (none for binary or large files). */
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
  /** Another name than the source's (for a pack: the pack's folder name), e.g. when that one is taken here. */
  name?: string
  /**
   * Install the folder as a pack: every skill under it, with the folders they share, stored once with the
   * repository's structure. Without it, a folder that isn't itself a skill is refused.
   */
  pack?: boolean
  /**
   * For a channel scope: the skill to apply always there (`apply: 'always'`), the channel's entry point. `true` for a
   * single skill; for a pack, the name (or folder in the pack) of one of its skills. `ValidationError` otherwise.
   */
  alwaysApply?: boolean | string
}

/** What installing a folder as a pack would install. */
export interface PackPlan {
  repo: string
  ref: string
  commitSha: string
  path: string
  treeSha: string
  url: string
  /** The pack's folder name here (default: the folder's, or the repository's). */
  name: string
  /** Its skills (duplicates in other agents' folders listed once), paths relative to the repository. */
  skills: CatalogSkill[]
  files: { path: string; size: number }[]
  bytes: number
  skipped: SkippedFile[]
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
  /** What installing a folder as a pack would install. `NotFoundError` when there's no skill under it. */
  planPack(input: { repo: string; ref?: string; path: string; name?: string }): Promise<PackPlan>
  /**
   * Fetches and stores the skill with its files and where it came from; with `pack`, every skill under the folder
   * (returning the first). Nothing in it runs.
   */
  install(input: InstallSkillInput, opts?: { actor?: Actor }): Promise<Skill>
  /** How an installed skill compares with its source; null for a skill not installed from one. `cachedOnly` reads nothing. */
  status(skill: Skill, opts?: { cachedOnly?: boolean }): Promise<SkillUpstreamStatus | null>
  /** What updating the skill would change. */
  diff(skillId: string): Promise<SkillUpdateDiff>
  /**
   * Replaces the skill's description, instructions and files with the source's, as a new version (its name, scope
   * and switch stay); for a skill of a pack, the whole pack and every skill of it. `ConflictError` when it (or, for a
   * pack, any of its skills) was modified here and `confirm` isn't set.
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
  /** Where installed files are kept. Default: in memory (tests). */
  blobs?: SkillBlobStore
  logger?: Logger
  ttlMs?: number
  limits?: Partial<SkillSourceLimits>
}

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
  /** Other folders with the same skill (other agents' copies). */
  duplicates?: string[]
}

/** Folders whose skills are a repository's test fixtures, not skills to install (unless the source points inside one). */
const TEST_DIRS = ['test', 'tests', '__tests__', 'fixtures', '__fixtures__', 'testdata', 'test-fixtures', 'e2e']
const inTests = (dir: string, base: string) => {
  const rest = base && (dir === base || dir.startsWith(`${base}/`)) ? dir.slice(base.length) : dir
  return rest.split('/').some((seg) => TEST_DIRS.includes(seg.toLowerCase()))
}

/** The folders under `base` that hold a `SKILL.md` (not a symlink), test fixtures left out. */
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
    .filter((f) => !inTests(f.dir, base))
    .sort((a, b) => a.dir.localeCompare(b.dir))
}

const isAgentDir = (seg: string) => AGENT_DIRS.includes(seg) || (seg.startsWith('.') && seg.length > 1)

/**
 * What makes two folders the same skill: a folder under a skills directory is that skill wherever the directory is
 * (`.claude/skills/x`, `.cursor/skills/x`, `plugin/skills/x`, `workspace/custom-skills/x` are all `skills/x`: live, a
 * repository shipped one skill in 27 such places); any other folder, its path without agent folders.
 */
export function skillKey(dir: string): string {
  const segs = dir.split('/')
  const parent = segs.at(-2)?.toLowerCase()
  if (segs.length >= 2 && parent && (parent === 'skills' || parent.endsWith('-skills') || parent.endsWith('_skills')))
    return `skills/${segs.at(-1)}`
  const i = segs.findIndex(isAgentDir)
  return i < 0 ? dir : [...segs.slice(0, i), ...segs.slice(i + 1)].join('/')
}

/** Copies differ a little per agent; a SKILL.md of very different size under the same name is another skill. */
const SAME_SIZE = 0.25
const similar = (a?: number, b?: number) => a === undefined || b === undefined || Math.abs(a - b) <= SAME_SIZE * Math.max(a, b)

const preference = (dir: string): [number, number, string] => {
  const segs = dir.split('/')
  return [segs.includes('.claude') ? 0 : segs.includes('.agents') ? 1 : 2, dir.length, dir]
}

/**
 * One entry per skill when a repository ships it in several agents' folders (`.claude/skills/x`, `.cursor/skills/x`,
 * `.agents/skills/x`…): `.claude/` wins, then `.agents/`, then the shortest path. The others are its `duplicates`.
 */
export function collapseDuplicates<T extends { dir: string; skillMd?: { size?: number } }>(
  found: T[],
): (T & { duplicates?: string[] })[] {
  const groups = new Map<string, T[]>()
  for (const f of found) groups.set(skillKey(f.dir), [...(groups.get(skillKey(f.dir)) ?? []), f])
  const out: (T & { duplicates?: string[] })[] = []
  for (const g of groups.values()) {
    let left = [...g].sort((a, b) => {
      const x = preference(a.dir)
      const y = preference(b.dir)
      return x[0] - y[0] || x[1] - y[1] || x[2].localeCompare(y[2])
    })
    while (left.length) {
      const [keep, ...rest] = left
      const same = rest.filter((r) => similar(keep!.skillMd?.size, r.skillMd?.size))
      left = rest.filter((r) => !same.includes(r))
      out.push(same.length ? { ...keep!, duplicates: same.map((r) => r.dir) } : keep!)
    }
  }
  return out.sort((a, b) => a.dir.localeCompare(b.dir))
}

/** The tree sha of a folder ('' is the root), or undefined when the folder isn't there. */
function dirSha(tree: SourceTree, dir: string): string | undefined {
  if (dir === '') return tree.sha
  return tree.entries.find((e) => e.type === 'tree' && e.path === dir)?.sha
}

/** Picks files of a tree within the limits; what is left out says why. Symlinks and submodules never go in. */
function pickFiles(
  entries: SourceTreeEntry[],
  relTo: string,
  limits: SkillSourceLimits,
  start = 0,
): { files: SourceTreeEntry[]; skipped: SkippedFile[]; total: number } {
  const files: SourceTreeEntry[] = []
  const skipped: SkippedFile[] = []
  let total = start
  for (const e of entries) {
    const path = rel(e.path, relTo)
    const skip = (reason: string) => skipped.push({ path, reason })
    if (e.type === 'commit') skip('a submodule')
    else if (e.mode === '120000') skip('a symlink')
    else if ((e.size ?? 0) > limits.fileBytes) skip(`larger than ${kb(limits.fileBytes)}`)
    else if (files.length >= limits.files) skip(`over the ${limits.files}-file limit`)
    else if (total + (e.size ?? 0) > limits.skillBytes) skip(`over the ${kb(limits.skillBytes)} limit per skill`)
    else {
      files.push(e)
      total += e.size ?? 0
    }
  }
  return { files, skipped, total }
}

/** Which files of a skill folder would be installed, from the tree alone, and which are left out and why. */
export function planFiles(
  tree: SourceTree,
  found: Found,
  all: Found[],
  limits: SkillSourceLimits,
): { files: SourceTreeEntry[]; skipped: SkippedFile[] } {
  const nested = all.filter((f) => f.dir !== found.dir && under(f.dir, found.dir) && f.dir !== '').map((f) => f.dir)
  const entries = tree.entries.filter(
    (e) =>
      e.type !== 'tree' &&
      e.path !== found.skillMd.path &&
      under(e.path, found.dir) &&
      !nested.some((d) => e.path === d || e.path.startsWith(`${d}/`)),
  )
  const { files, skipped } = pickFiles(entries, found.dir, limits, found.skillMd.size ?? 0)
  return { files, skipped }
}

/** Creates the public skill sources service. */
export function createSkillSources(d: SkillSourcesDeps): SkillSources {
  const limits: SkillSourceLimits = { ...DEFAULT_SKILL_SOURCE_LIMITS, ...d.limits }
  const ttl = d.ttlMs ?? SKILL_INDEX_TTL_MS
  const logger = d.logger ?? silentLogger
  const blobs = d.blobs ?? memorySkillBlobs()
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

  const parseMd = (bytes: Uint8Array) => {
    const text = textOf(bytes)
    if (text === null) throw new ValidationError('SKILL.md is not text')
    const p = parseSkillMarkdown(text)
    return { name: p.name, description: p.description, whenToUse: p.whenToUse, body: p.body }
  }

  const readMeta = async (repo: string, commitSha: string, e: SourceTreeEntry) => {
    const hit = metas.get(`${repo}:${e.sha}`)
    if (hit) return hit
    if ((e.size ?? 0) > limits.skillMdBytes) throw new LimitError(`SKILL.md is larger than ${kb(limits.skillMdBytes)}`)
    const meta = parseMd(await d.fetcher.file(repo, commitSha, e.path, limits.skillMdBytes))
    if (metas.size > 2000) metas.delete(metas.keys().next().value!)
    metas.set(`${repo}:${e.sha}`, meta)
    return meta
  }

  const fallbackName = (repo: string, dir: string) => (dir ? dir.slice(dir.lastIndexOf('/') + 1) : repo.split('/')[1]!)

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
      ...(f.duplicates?.length ? { duplicates: f.duplicates } : {}),
    }
    const fallback = fallbackName(repo, f.dir)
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
      const all = discoverSkills(snap.tree, r.path ?? '')
      // The same skill in several agents' folders is listed once.
      const found = collapseDuplicates(all)
      const listed = found.slice(0, limits.skillsPerSource)
      const skills = await pool(listed, CONCURRENCY, (f) => entryOf(source, r.repo, snap, f, all))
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

  /** Reads files' bytes; one over the limit after all (the tree said less) is left out with why. */
  const readFiles = async (
    repo: string,
    commitSha: string,
    entries: SourceTreeEntry[],
    relTo: string,
    skipped: SkippedFile[],
  ) => {
    const read = await pool(entries, CONCURRENCY, async (e) => {
      try {
        return { path: rel(e.path, relTo), bytes: await d.fetcher.file(repo, commitSha, e.path, limits.fileBytes) }
      } catch (err) {
        if (isMpError(err, 'limit')) {
          skipped.push({ path: rel(e.path, relTo), reason: `larger than ${kb(limits.fileBytes)}` })
          return null
        }
        throw err
      }
    })
    return read.filter((x): x is { path: string; bytes: Uint8Array } => x !== null)
  }

  /** A skill folder's content: SKILL.md (bytes and parsed) and every file's bytes. */
  const readSkill = async (input: { repo: string; ref?: string; path: string }, fresh: boolean) => {
    const path = safeRepoPath(input.path)
    const snap = await snapshot(input.repo, input.ref, fresh)
    const all = discoverSkills(snap.tree, '')
    const f = all.find((x) => x.dir === path)
    if (!f) throw new NotFoundError(`a SKILL.md in ${formatSourceRef({ repo: input.repo, ...(path ? { path } : {}) })}`)
    const entry = await entryOf(input.repo, input.repo, snap, f, all)
    if (entry.error) throw new ValidationError(`${entry.id}: ${entry.error}`)
    const skillMd = await d.fetcher.file(input.repo, snap.commitSha, f.skillMd.path, limits.skillMdBytes)
    const meta = parseMd(skillMd)
    const plan = planFiles(snap.tree, f, all, limits)
    const skipped = [...plan.skipped]
    const files = await readFiles(input.repo, snap.commitSha, plan.files, f.dir, skipped)
    return { snap, entry, meta, skillMd, files, skipped: skipped.sort((a, b) => a.path.localeCompare(b.path)) }
  }

  const fetchSkill: SkillSources['fetch'] = async (input, opts = {}) => {
    const r = await readSkill(input, opts.fresh === true)
    const content: SkillFile[] = []
    for (const f of r.files) {
      const text = textOf(f.bytes)
      if (text !== null) content.push({ path: f.path, content: text })
    }
    return {
      ...r.entry,
      files: r.files.map((f) => ({ path: f.path, size: f.bytes.byteLength })),
      skipped: r.skipped,
      body: r.meta.body,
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
    // A skill of a pack follows its pack's folder: anything changing in the pack is an update.
    const sha =
      typeof src.packPath === 'string'
        ? snap.tree.entries.some((e) => e.path === (src.path ? `${src.path}/SKILL.md` : 'SKILL.md'))
          ? dirSha(snap.tree, src.packPath)
          : undefined
        : discoverSkills(snap.tree, '').find((f) => f.dir === src.path)?.treeSha
    const checkedAt = new Date(snapshots.get(`${src.repo}@${src.ref}`)?.at ?? d.clock.now()).toISOString()
    if (!sha) return { ...base, missing: true, latest: { commitSha: snap.commitSha, treeSha: '', checkedAt } }
    const changed = sha !== src.treeSha
    const ignored = changed && src.ignoredTreeSha === sha
    return {
      ...base,
      latest: { commitSha: snap.commitSha, treeSha: sha, checkedAt },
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

  const putFiles = (files: { path: string; bytes: Uint8Array }[]) =>
    pool(files, CONCURRENCY, async (f) => {
      const b = await blobs.put(f.bytes)
      return { path: f.path, blob: b.sha, size: b.size }
    })

  // ─── packs ───

  const readPack = async (input: { repo: string; ref?: string; path: string; name?: string }, fresh: boolean) => {
    const path = safeRepoPath(input.path)
    const snap = await snapshot(input.repo, input.ref, fresh)
    const treeSha = dirSha(snap.tree, path)
    const all = discoverSkills(snap.tree, path)
    if (treeSha === undefined || !all.length)
      throw new NotFoundError(`a skill under ${formatSourceRef({ repo: input.repo, ...(path ? { path } : {}) })}`)
    const found = collapseDuplicates(all)
    const entries = snap.tree.entries.filter((e) => e.type !== 'tree' && under(e.path, path))
    // The skills' own SKILL.md files first, so limits never drop one.
    const mds = new Set(all.map((f) => f.skillMd.path))
    const ordered = [...entries.filter((e) => mds.has(e.path)), ...entries.filter((e) => !mds.has(e.path))]
    const picked = pickFiles(ordered, path, limits)
    const name = oneLine(input.name ?? fallbackName(input.repo, path), MAX_NAME)
    if (!name) throw new ValidationError('the pack needs a name')
    return { snap, path, treeSha, all, found, picked, name }
  }

  const planPack: SkillSources['planPack'] = async (input) => {
    const p = await readPack(input, false)
    const skills = await pool(p.found, CONCURRENCY, (f) => entryOf(input.repo, input.repo, p.snap, f, p.all))
    return {
      repo: input.repo,
      ref: p.snap.ref,
      commitSha: p.snap.commitSha,
      path: p.path,
      treeSha: p.treeSha,
      url: githubUrl(input.repo, p.snap.ref, p.path),
      name: p.name,
      skills,
      files: p.picked.files.map((e) => ({ path: rel(e.path, p.path), size: e.size ?? 0 })),
      bytes: p.picked.total,
      skipped: p.picked.skipped,
    }
  }

  /** A pack's content: its files stored as blobs, and each of its skills parsed. */
  const fetchPack = async (input: { repo: string; ref?: string; path: string; name?: string }) => {
    const p = await readPack(input, true)
    const skipped = [...p.picked.skipped]
    const read = await readFiles(input.repo, p.snap.commitSha, p.picked.files, p.path, skipped)
    const bytesOf = new Map(read.map((f) => [f.path, f.bytes]))
    const files: SkillPackFile[] = await putFiles(read)
    const skills: { dir: string; repoDir: string; meta: ReturnType<typeof parseMd>; skillMdBlob: string; name: string }[] = []
    for (const f of p.found) {
      const dir = rel(f.dir, p.path)
      const md = bytesOf.get(dir ? `${dir}/SKILL.md` : 'SKILL.md')
      if (!md) {
        logger.warn('pack skill left out: its SKILL.md was not read', { repo: input.repo, dir: f.dir })
        continue
      }
      let meta: ReturnType<typeof parseMd>
      try {
        meta = parseMd(md)
      } catch (e) {
        logger.warn('pack skill left out', { repo: input.repo, dir: f.dir, err: errorMessage(e) })
        continue
      }
      if (!meta.body.trim()) continue
      const name = oneLine(meta.name || fallbackName(input.repo, f.dir), MAX_NAME)
      skills.push({ dir, repoDir: f.dir, meta, skillMdBlob: sha256Hex(md), name })
    }
    if (!skills.length) throw new ValidationError(`no skill with instructions under ${input.repo}/${p.path}`)
    const source: SkillPackSource = {
      repo: input.repo,
      path: p.path,
      ref: p.snap.ref,
      commitSha: p.snap.commitSha,
      treeSha: p.treeSha,
      url: githubUrl(input.repo, p.snap.ref, p.path),
      installedAt: d.clock.iso(),
    }
    return { name: p.name, files, skills, source, skipped }
  }

  const packSkillData = (
    s: { dir: string; repoDir: string; meta: ReturnType<typeof parseMd>; skillMdBlob: string; name: string },
    src: SkillPackSource,
  ) => {
    const description = oneLine(s.meta.description, MAX_LINE) || `${s.name}, from ${src.repo}`
    const whenToUse = s.meta.whenToUse ? oneLine(s.meta.whenToUse, MAX_LINE) : undefined
    const data = { description, ...(whenToUse ? { whenToUse } : {}), body: s.meta.body }
    const source: SkillSource = {
      repo: src.repo,
      path: s.repoDir,
      ref: src.ref,
      commitSha: src.commitSha,
      treeSha: src.treeSha,
      url: githubUrl(src.repo, src.ref, s.repoDir),
      installedAt: src.installedAt,
      contentHash: skillContentHash(data),
      skillMdBlob: s.skillMdBlob,
      packPath: src.path,
    }
    return { data, source }
  }

  /** The `alwaysApply` asked for, checked: only in a channel. */
  const alwaysEntry = (input: InstallSkillInput, scope: SkillScope): boolean | string | undefined => {
    const a = input.alwaysApply
    if (a === undefined || a === false || a === '') return undefined
    if (scope.type !== 'channel') throw new ValidationError('only a channel skill can apply always')
    if (a !== true && typeof a !== 'string') throw new ValidationError('alwaysApply is true or the name of a skill of the pack')
    return a
  }

  const installPack = async (input: InstallSkillInput, actor?: Actor): Promise<Skill> => {
    const scope = input.scope ?? { type: 'company' as const }
    const fetched = await fetchPack(input)
    // Every name must be free before anything is stored.
    const taken = new Set(
      (await d.skills.list({ scope }))
        .filter((k) => k.data.scope.type === scope.type)
        .map((k) => k.data.name.trim().toLowerCase()),
    )
    const entry = alwaysEntry(input, scope)
    const entrySkill =
      typeof entry === 'string'
        ? fetched.skills.find((s) => s.name.toLowerCase() === entry.toLowerCase() || s.dir === entry)
        : undefined
    if (typeof entry === 'string' && !entrySkill)
      throw new ValidationError(
        `the pack has no skill ${entry} to apply always: its skills are ${fetched.skills.map((s) => s.name).join(', ')}`,
      )
    const clash = fetched.skills.filter((s) => taken.has(s.name.toLowerCase())).map((s) => s.name)
    if (clash.length)
      throw new ConflictError(`skills named ${clash.join(', ')} already exist in this scope: remove or rename them first`)
    const dup = fetched.skills.map((s) => s.name.toLowerCase()).filter((n, i, all) => all.indexOf(n) !== i)
    if (dup.length) throw new ConflictError(`the pack has several skills named ${[...new Set(dup)].join(', ')}`)
    const o = actor ? { actor } : {}
    const pack = await d.skills.createPack({ name: fetched.name, scope, files: fetched.files, source: fetched.source }, o)
    const created: Skill[] = []
    try {
      for (const s of fetched.skills) {
        const { data, source } = packSkillData(s, fetched.source)
        const apply = s === entrySkill ? { apply: 'always' as const } : {}
        created.push(
          await d.skills.create({ name: s.name, ...data, scope, ...apply, pack: { id: pack.id, dir: s.dir }, source }, o),
        )
      }
    } catch (e) {
      // All or nothing: a pack half installed would show some skills and miss others.
      await d.skills.removePack(pack.id, o).catch(() => undefined)
      throw e
    }
    logger.info('public skill pack installed', {
      packId: pack.id,
      source: formatSourceRef({ repo: input.repo, ...(input.ref ? { ref: input.ref } : {}), path: fetched.source.path }),
      skills: created.length,
      files: fetched.files.length,
    })
    return created[0]!
  }

  const updatePack = async (pack: SkillPack, opts: { confirm?: boolean; actor?: Actor }): Promise<SkillPack> => {
    const src = pack.data.source
    if (!src) throw new ValidationError(`the pack ${pack.data.name} wasn't installed from a public source`)
    const members = (await d.skills.list()).filter((k) => k.data.pack?.id === pack.id)
    const modified = members.filter((k) => k.data.source && skillContentHash(k.data) !== k.data.source.contentHash)
    if (modified.length && !opts.confirm)
      throw new ConflictError(
        `${modified.map((k) => k.data.name).join(', ')} ${modified.length === 1 ? 'was' : 'were'} changed here since installed: updating the pack replaces those changes. Confirm to update anyway.`,
        { modifiedLocally: true },
      )
    const up = await fetchPack({ repo: src.repo, ref: src.ref, path: src.path, name: pack.data.name })
    const o = opts.actor ? { actor: opts.actor } : {}
    const next: SkillPackSource = { ...up.source, installedAt: src.installedAt, updatedAt: d.clock.iso() }
    const updated = await d.skills.updatePack(pack.id, { files: up.files, source: next }, { ...o, expectedVersion: pack.version })
    const scope = pack.data.scope
    for (const s of up.skills) {
      const { data, source } = packSkillData(s, next)
      const have = members.find((k) => k.data.pack?.dir === s.dir)
      if (have) {
        await d.skills.update(have.id, { ...data, whenToUse: data.whenToUse, source }, o)
        continue
      }
      try {
        await d.skills.create({ name: s.name, ...data, scope, pack: { id: pack.id, dir: s.dir }, source }, o)
      } catch (e) {
        if (!(e instanceof ConflictError)) throw e
        logger.warn('new pack skill not added: its name is taken', { packId: pack.id, name: s.name })
      }
    }
    // Skills gone upstream go here too (the pack keeps at least one: upstream has one).
    for (const k of members) if (!up.skills.some((s) => s.dir === k.data.pack?.dir)) await d.skills.remove(k.id, o)
    logger.info('public skill pack updated', {
      packId: pack.id,
      commitSha: next.commitSha,
      replacedLocalChanges: modified.length,
    })
    return updated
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
    planPack,

    async install(input, opts = {}) {
      checkSkillScope(input.scope)
      const path = safeRepoPath(input.path)
      if (input.pack) return installPack({ ...input, path }, opts.actor)
      let r: Awaited<ReturnType<typeof readSkill>>
      try {
        r = await readSkill(input, true)
      } catch (e) {
        if (!(e instanceof NotFoundError)) throw e
        // A folder of skills: say how to install them.
        const snap = await snapshot(input.repo, input.ref)
        const below = collapseDuplicates(discoverSkills(snap.tree, path)).length
        if (below)
          throw new NotFoundError(
            `a SKILL.md in ${formatSourceRef({ repo: input.repo, ...(path ? { path } : {}) })}: it holds ${below} skill${below === 1 ? '' : 's'} in folders below; install it as a pack to install them together`,
          )
        throw e
      }
      if (!r.meta.body.trim()) throw new ValidationError(`${r.entry.id}: its SKILL.md has no instructions`)
      const name = oneLine(input.name ?? r.entry.name, MAX_NAME)
      if (!name) throw new ValidationError('the skill needs a name')
      const description = r.entry.description || `${name}, from ${r.entry.repo}`
      const files = await putFiles(r.files)
      const data = {
        description,
        ...(r.entry.whenToUse ? { whenToUse: r.entry.whenToUse } : {}),
        body: r.meta.body,
        ...(files.length ? { files } : {}),
      }
      const md = await blobs.put(r.skillMd)
      const source: SkillSource = {
        repo: r.entry.repo,
        path: r.entry.path,
        ref: r.entry.ref,
        commitSha: r.entry.commitSha,
        treeSha: r.entry.treeSha,
        url: r.entry.url,
        installedAt: d.clock.iso(),
        contentHash: skillContentHash(data),
        skillMdBlob: md.sha,
      }
      const entry = alwaysEntry(input, input.scope ?? { type: 'company' })
      if (typeof entry === 'string') throw new ValidationError('alwaysApply names a skill of a pack: for one skill it is true')
      const skill = await d.skills.create(
        { name, ...data, ...(input.scope ? { scope: input.scope } : {}), ...(entry ? { apply: 'always' as const } : {}), source },
        opts.actor ? { actor: opts.actor } : {},
      )
      logger.info('public skill installed', { skillId: skill.id, source: r.entry.id, commitSha: r.entry.commitSha })
      return skill
    },

    status: (skill, opts = {}) => status(skill, opts.cachedOnly === true),

    async diff(skillId) {
      const { skill, src } = await requireInstalled(skillId)
      const st = (await status(skill, false))!
      if (st.error) throw new ValidationError(`couldn't read ${src.repo}: ${st.error}`)
      if (st.missing) throw new NotFoundError(`${src.path || src.repo} in ${src.repo}@${src.ref}`)
      const changes: SkillChange[] = []
      const field = (name: string, a: string, b: string) => {
        if (a === b) return
        changes.push({ field: name, kind: !a ? 'added' : !b ? 'removed' : 'changed', lines: compactDiff(diffLines(a, b)) })
      }
      const fileChange = (name: string, a: Uint8Array | null, b: Uint8Array | null) => {
        if (a && b && sha256Hex(a) === sha256Hex(b)) return
        const ta = a && a.byteLength <= DIFF_MAX_BYTES ? textOf(a) : null
        const tb = b && b.byteLength <= DIFF_MAX_BYTES ? textOf(b) : null
        const textual = (a === null || ta !== null) && (b === null || tb !== null)
        if (textual) return field(`file:${name}`, ta ?? '', tb ?? '')
        changes.push({ field: `file:${name}`, kind: !a ? 'added' : !b ? 'removed' : 'changed', lines: [] })
      }
      if (typeof src.packPath === 'string') {
        // A skill of a pack: its text, and what changes in the pack's files.
        const snap = await snapshot(src.repo, src.ref)
        const mdPath = src.path ? `${src.path}/SKILL.md` : 'SKILL.md'
        const up = parseMd(await d.fetcher.file(src.repo, snap.commitSha, mdPath, limits.skillMdBytes))
        field('description', skill.data.description, oneLine(up.description, MAX_LINE))
        field('whenToUse', skill.data.whenToUse ?? '', oneLine(up.whenToUse, MAX_LINE))
        field('body', skill.data.body, up.body)
        const pack = skill.data.pack ? await d.skills.getPack(skill.data.pack.id) : null
        const plan = await planPack({ repo: src.repo, ref: src.ref, path: src.packPath })
        const local = new Map((pack?.data.files ?? []).map((f) => [f.path, f.size]))
        const remote = new Map(plan.files.map((f) => [f.path, f.size]))
        // Without reading every file: added, removed, and a different size.
        for (const p of [...new Set([...local.keys(), ...remote.keys()])].sort()) {
          if (p === mdPath.slice(src.packPath ? src.packPath.length + 1 : 0)) continue
          const a = local.get(p)
          const b = remote.get(p)
          if (a === b) continue
          changes.push({
            field: `file:${p}`,
            kind: a === undefined ? 'added' : b === undefined ? 'removed' : 'changed',
            lines: [],
          })
        }
        return {
          status: st,
          upstream: { commitSha: plan.commitSha, treeSha: plan.treeSha, url: plan.url },
          changes,
          skipped: plan.skipped,
        }
      }
      const up = await readSkill({ repo: src.repo, ref: src.ref, path: src.path }, false)
      field('description', skill.data.description, up.entry.description)
      field('whenToUse', skill.data.whenToUse ?? '', up.entry.whenToUse ?? '')
      field('body', skill.data.body, up.meta.body)
      const enc = new TextEncoder()
      const local = new Map<string, Uint8Array | null>()
      for (const f of skill.data.files ?? [])
        local.set(f.path, typeof f.content === 'string' ? enc.encode(f.content) : await blobs.get(f.blob!).catch(() => null))
      const remote = new Map(up.files.map((f) => [f.path, f.bytes]))
      for (const p of [...new Set([...local.keys(), ...remote.keys()])].sort())
        fileChange(p, local.get(p) ?? null, remote.get(p) ?? null)
      return {
        status: st,
        upstream: { commitSha: up.entry.commitSha, treeSha: up.entry.treeSha, url: up.entry.url },
        changes,
        skipped: up.skipped,
      }
    },

    async update(skillId, opts = {}) {
      const { skill, src } = await requireInstalled(skillId)
      if (skill.data.pack?.id) {
        const pack = await d.skills.getPack(skill.data.pack.id)
        if (!pack) throw new NotFoundError('skill pack', skill.data.pack.id)
        await updatePack(pack, opts)
        const after = await d.skills.get(skillId)
        if (after) return after
        // Gone upstream: the pack's first skill stands for it.
        const first = (await d.skills.list()).find((k) => k.data.pack?.id === pack.id)
        if (!first) throw new NotFoundError('skill', skillId)
        return first
      }
      const modified = skillContentHash(skill.data) !== src.contentHash
      if (modified && !opts.confirm)
        throw new ConflictError(
          `${skill.data.name} was changed here since it was installed: updating replaces those changes. Confirm to update anyway.`,
          { modifiedLocally: true },
        )
      const up = await readSkill({ repo: src.repo, ref: src.ref, path: src.path }, true)
      if (!up.meta.body.trim()) throw new ValidationError(`${up.entry.id}: its SKILL.md has no instructions`)
      const data = {
        description: up.entry.description || skill.data.description,
        whenToUse: up.entry.whenToUse || undefined,
        body: up.meta.body,
        files: await putFiles(up.files),
      }
      const md = await blobs.put(up.skillMd)
      const { ignoredTreeSha: _i, ...keep } = src
      const next: SkillSource = {
        ...keep,
        commitSha: up.entry.commitSha,
        treeSha: up.entry.treeSha,
        url: up.entry.url,
        updatedAt: d.clock.iso(),
        contentHash: skillContentHash(data),
        skillMdBlob: md.sha,
      }
      const updated = await d.skills.update(
        skill.id,
        { ...data, source: next },
        { expectedVersion: skill.version, ...(opts.actor ? { actor: opts.actor } : {}) },
      )
      logger.info('public skill updated', { skillId, commitSha: up.entry.commitSha, replacedLocalChanges: modified })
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
