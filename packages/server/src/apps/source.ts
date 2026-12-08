import { randomBytes } from 'node:crypto'
import { lstat, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { SnapshotFile } from '@mp/apps'
import { DeniedError, LimitError, NotFoundError, ValidationError } from '@mp/core'
import type { Directory } from '@mp/directory'
import { type GitAuth, type GitCache, isLocalRepoUrl } from '@mp/git'
import { type GitRun, gitRunner } from '@mp/git-cli'
import { asEmployee } from '../git-store.ts'

/** The most files and bytes a repository snapshot reads (the app's own limits apply after). */
const MAX_FILES = 10_000
const MAX_BYTES = 500 * 1024 * 1024

export interface GitSourceDeps {
  git: GitCache
  directory: Pick<Directory, 'projects'>
  /** Where to make the short-lived worktree. */
  worktreesRoot: string
  /** The employee's SSH key, for remote repositories. */
  sshKeyFor?(employeeId: string): Promise<string | undefined>
}

/**
 * A `{ repo, ref, path }` app source, read at one commit (docs/spec.md "Apps"): the repository of a project (its id, or
 * the URL of one of its repositories: never any other URL), fetched with the employee's own key, checked out detached
 * into a temporary worktree, read (without `.git`), and removed.
 */
export function gitSourceReader(deps: GitSourceDeps) {
  return (o: { employeeId: string; repo: string; ref?: string; path?: string }) =>
    // The employee's own store and key: outside a run (a deploy from the API, deploy on push) there is no other.
    asEmployee(o.employeeId, () => readAt(deps, o))
}

async function readAt(deps: GitSourceDeps, o: { employeeId: string; repo: string; ref?: string; path?: string }) {
  const url = await repoUrl(deps, o.repo)
  const auth: GitAuth | undefined = isLocalRepoUrl(url)
    ? undefined
    : await deps.sshKeyFor?.(o.employeeId).then((k) => (k ? { sshPrivateKey: k } : undefined))
  await deps.git.fetch(url, auth)
  const path = join(deps.worktreesRoot, '_apps', randomBytes(8).toString('hex'))
  const info = await deps.git.createWorktree(url, { path, ...(o.ref ? { ref: o.ref } : {}), ...(auth ? { auth } : {}) })
  try {
    const sub = (o.path ?? '').replace(/^\/+|\/+$/g, '')
    if (sub.split('/').includes('..')) throw new ValidationError('source.path must stay inside the repository')
    const files = await readTree(sub ? join(info.path, sub) : info.path)
    const [head] = await deps.git.log(info.path, 1).catch(() => [])
    return {
      commit: info.head,
      ...(head?.subject ? { subject: head.subject } : {}),
      ...(head?.author ? { author: head.author } : {}),
      files,
    }
  } finally {
    await deps.git.removeWorktree(url, info.path).catch(() => undefined)
    await rm(path, { recursive: true, force: true }).catch(() => undefined)
  }
}

const SHA_RE = /^[0-9a-f]{7,64}$/i

/**
 * Whether `older` is `newer` or one of its ancestors, in the employee's mirror of the app's repository (fetched first):
 * deploy on push never goes back to an older commit. null when it can't tell (a commit the mirror doesn't have).
 */
export function gitAncestry(deps: GitSourceDeps & { run?: GitRun }) {
  const run = deps.run ?? gitRunner({ git: 'git', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeoutMs: 60_000 })
  return (o: { employeeId: string; repo: string; older: string; newer: string }): Promise<boolean | null> =>
    asEmployee(o.employeeId, async () => {
      if (!SHA_RE.test(o.older) || !SHA_RE.test(o.newer)) return null
      if (o.older.toLowerCase() === o.newer.toLowerCase()) return true
      const url = await repoUrl(deps, o.repo)
      const auth: GitAuth | undefined = isLocalRepoUrl(url)
        ? undefined
        : await deps.sshKeyFor?.(o.employeeId).then((k) => (k ? { sshPrivateKey: k } : undefined))
      await deps.git.fetch(url, auth).catch(() => undefined)
      const r = await run(['--git-dir', deps.git.mirrorPath(url), 'merge-base', '--is-ancestor', o.older, o.newer], {
        allowFail: true,
      }).catch(() => null)
      return r?.code === 0 ? true : r?.code === 1 ? false : null
    })
}

/** A project id, or the URL of one of a project's repositories. */
async function repoUrl(deps: GitSourceDeps, repo: string): Promise<string> {
  const r = repo.trim()
  const project = await deps.directory.projects.get(r)
  if (project) {
    const url = project.data.repositories?.[0]?.url
    if (!url) throw new ValidationError(`project ${project.data.name} has no repository`)
    return url
  }
  const page = await deps.directory.projects.list({ limit: 1000 })
  for (const p of page.items) if ((p.data.repositories ?? []).some((x) => x.url === r)) return r
  if (/^[a-z]+:\/\//i.test(r) || r.includes('@'))
    throw new DeniedError('an app deploys from a project repository: give the project id')
  throw new NotFoundError('project', r)
}

/** Every regular file under a directory, relative to it, without `.git`. Symbolic links are skipped. */
async function readTree(root: string): Promise<SnapshotFile[]> {
  const out: SnapshotFile[] = []
  let bytes = 0
  const visit = async (dir: string, prefix: string) => {
    let entries: string[]
    try {
      entries = (await readdir(dir)).sort()
    } catch {
      throw new ValidationError(`there is no directory ${prefix || '/'} in the repository`)
    }
    for (const name of entries) {
      if (!prefix && name === '.git') continue
      const full = join(dir, name)
      const rel = prefix ? `${prefix}/${name}` : name
      const st = await lstat(full)
      if (st.isDirectory()) await visit(full, rel)
      else if (st.isFile()) {
        if (out.length >= MAX_FILES) throw new LimitError(`the repository has more than ${MAX_FILES} files there`)
        bytes += st.size
        if (bytes > MAX_BYTES) throw new LimitError('the repository is too large to deploy as an app')
        out.push({ path: rel, bytes: new Uint8Array(await readFile(full)), mode: st.mode & 0o777 })
      }
    }
  }
  await visit(root, '')
  return out
}
