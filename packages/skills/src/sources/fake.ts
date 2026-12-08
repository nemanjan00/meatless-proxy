import { createHash } from 'node:crypto'
import { LimitError, NotFoundError, UnavailableError } from '@mp/core'
import type { SkillSourceFetcher, SourceTree, SourceTreeEntry } from './fetcher.ts'

/** A file of a fake repository: text, bytes, or a symlink to another path. */
export type FakeFile = string | Uint8Array | { symlink: string } | { submodule: true }

const sha1 = (s: string | Uint8Array) => createHash('sha1').update(s).digest('hex')

/** A fake public repository host for tests: no network, content set per repository and branch. */
export interface FakeSkillSource extends SkillSourceFetcher {
  /** Sets (or replaces: a new commit) the files of `repo` at `branch` (default `main`). */
  set(repo: string, files: Record<string, FakeFile>, branch?: string): void
  /** Makes every call fail (as GitHub being down or rate limiting would). */
  fail(error: Error | null): void
  /** Calls made so far, by method. */
  calls: { resolve: number; tree: number; file: number }
}

interface Commit {
  sha: string
  files: Record<string, FakeFile>
  tree: SourceTree
}

function buildTree(files: Record<string, FakeFile>): SourceTree {
  const entries: SourceTreeEntry[] = []
  const dirs = new Set<string>()
  for (const [path, f] of Object.entries(files)) {
    const parts = path.split('/')
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'))
    if (typeof f === 'string' || f instanceof Uint8Array) {
      const bytes = typeof f === 'string' ? new TextEncoder().encode(f) : f
      entries.push({ path, type: 'blob', mode: '100644', sha: sha1(bytes), size: bytes.byteLength })
    } else if ('symlink' in f) entries.push({ path, type: 'blob', mode: '120000', sha: sha1(f.symlink), size: f.symlink.length })
    else entries.push({ path, type: 'commit', mode: '160000', sha: sha1(`submodule:${path}`) })
  }
  // A directory's sha changes when anything under it does, as git's do.
  const dirSha = (dir: string) =>
    sha1(
      entries
        .filter((e) => e.path.startsWith(`${dir}/`))
        .map((e) => `${e.path}:${e.sha}`)
        .sort()
        .join('\n'),
    )
  for (const d of [...dirs].sort()) entries.push({ path: d, type: 'tree', mode: '040000', sha: dirSha(d) })
  const root = sha1(
    entries
      .filter((e) => e.type !== 'tree')
      .map((e) => `${e.path}:${e.sha}`)
      .sort()
      .join('\n'),
  )
  return { sha: root, truncated: false, entries: entries.sort((a, b) => a.path.localeCompare(b.path)) }
}

export function fakeSkillSource(repos: Record<string, Record<string, FakeFile>> = {}): FakeSkillSource {
  const branches = new Map<string, Map<string, Commit>>()
  const commits = new Map<string, Commit>()
  let failure: Error | null = null
  const calls = { resolve: 0, tree: 0, file: 0 }
  const check = () => {
    if (failure) throw failure
  }

  const fake: FakeSkillSource = {
    calls,
    set(repo, files, branch = 'main') {
      const tree = buildTree(files)
      const sha = sha1(`${repo}:${branch}:${tree.sha}`)
      const c: Commit = { sha, files: { ...files }, tree }
      commits.set(`${repo}:${sha}`, c)
      if (!branches.has(repo)) branches.set(repo, new Map())
      branches.get(repo)!.set(branch, c)
    },
    fail(error) {
      failure = error
    },
    async resolve(repo, ref) {
      calls.resolve++
      check()
      const b = branches.get(repo)
      if (!b) throw new NotFoundError(`repository ${repo}`)
      const name = ref ?? (b.has('main') ? 'main' : [...b.keys()][0]!)
      const c = b.get(name) ?? (commits.get(`${repo}:${name}`) ? commits.get(`${repo}:${name}`) : undefined)
      if (!c) throw new NotFoundError(`ref ${name} of ${repo}`)
      return { ref: name, commitSha: c.sha }
    },
    async tree(repo, commitSha) {
      calls.tree++
      check()
      const c = commits.get(`${repo}:${commitSha}`)
      if (!c) throw new NotFoundError(`commit ${commitSha} of ${repo}`)
      return structuredClone(c.tree)
    },
    async file(repo, commitSha, path, maxBytes) {
      calls.file++
      check()
      const c = commits.get(`${repo}:${commitSha}`)
      const f = c?.files[path]
      if (f === undefined) throw new NotFoundError(`${path} in ${repo}`)
      if (typeof f !== 'string' && !(f instanceof Uint8Array)) throw new UnavailableError(`${path} is not a file`)
      const bytes = typeof f === 'string' ? new TextEncoder().encode(f) : f
      if (bytes.byteLength > maxBytes) throw new LimitError(`${path} is larger than ${maxBytes} bytes`)
      return bytes
    },
  }
  for (const [repo, files] of Object.entries(repos)) fake.set(repo, files)
  return fake
}
