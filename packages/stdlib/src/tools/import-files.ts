import { randomBytes } from 'node:crypto'
import { join, posix } from 'node:path'
import { ConflictError, DeniedError, type Json, LimitError, ValidationError } from '@mp/core'
import type { DirEntry } from '@mp/files'
import { type GitCache, assertPushAllowed, isLocalRepoUrl, localBranchSubject, localRepoSlug, mirrorKey } from '@mp/git'
import type { ToolContext } from '@mp/tools'
import { type Kit, ok, str } from '../kit.ts'
import { withProduced } from '../session-outcomes.ts'
import type { WorktreeFs } from '../types.ts'
import {
  LOCAL_REVIEW_NOTE,
  accessFailure,
  authorFor,
  branchFor,
  gitAuthFor,
  ownPushPolicy,
  branchEmployees,
  ownsBranch,
  trailersFor,
} from './git.ts'

/** What an import copies at most. */
export const IMPORT_LIMITS = { maxFiles: 2000, maxBytes: 50 * 1024 * 1024, maxFileBytes: 10 * 1024 * 1024 }

/** Directories never copied: dependencies, virtualenvs, caches, build state and version control. */
const SKIP_DIRS = new Set([
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.git',
  '.cache',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.next',
  '.turbo',
  '.parcel-cache',
  '.data',
  'data',
])

/** Files never copied: databases and their journals, compiled Python, OS litter, and environment files (secrets). */
const SKIP_FILES: { re: RegExp; why: string }[] = [
  { re: /\.(db|sqlite|sqlite3)(-wal|-shm|-journal)?$/i, why: 'a database (data, not code)' },
  { re: /\.py[co]$/i, why: 'compiled Python' },
  { re: /^\.DS_Store$|^Thumbs\.db$/, why: 'OS litter' },
  { re: /^\.env(\..*)?$/, why: 'an environment file (may hold secrets): put keys in secret config, not the repository' },
]

/** One `.gitignore` line as a test on a path relative to the folder (directories end with `/`). */
function ignoreRule(line: string): ((rel: string, dir: boolean) => boolean) | null {
  const raw = line.trim()
  if (!raw || raw.startsWith('#') || raw.startsWith('!')) return null
  const dirOnly = raw.endsWith('/')
  const body = raw.replace(/\/+$/, '')
  const anchored = body.includes('/')
  const re = new RegExp(
    `^${body
      .replace(/^\//, '')
      .split('**')
      .map((part) =>
        part
          .split('*')
          .map((s) => s.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\?/g, '[^/]'))
          .join('[^/]*'),
      )
      .join('.*')}$`,
  )
  return (rel, dir) => {
    if (dirOnly && !dir) return false
    return anchored ? re.test(rel) : re.test(posix.basename(rel))
  }
}

/** A path of the employee's own files: absolute, no `..`, never under `/shared` (others' files). */
function ownFilesPath(from: unknown): string {
  if (typeof from !== 'string' || !from.trim())
    throw new ValidationError('from is a folder (or file) of your files, e.g. /apps/foo')
  const p = posix.normalize(`/${from.trim().replace(/\\/g, '/').replace(/^\/+/, '')}`).replace(/\/+$/, '') || '/'
  if (from.split(/[\\/]/).includes('..')) throw new DeniedError('from must stay inside your files (no ..)')
  if (p === '/shared' || p.startsWith('/shared/'))
    throw new DeniedError('only your own files can be imported, not files shared with you (copy them into your files first)')
  return p
}

/** A directory of the repository to copy into: relative, no `..`, never `.git`. */
function repoDir(to: unknown): string {
  if (to === undefined || to === null || to === '' || to === '/' || to === '.') return ''
  if (typeof to !== 'string') throw new ValidationError('to is a directory of the repository, e.g. app')
  const parts = to
    .replace(/\\/g, '/')
    .split('/')
    .filter((x) => x && x !== '.')
  if (parts.includes('..')) throw new DeniedError('to must stay inside the repository (no ..)')
  if (parts[0] === '.git') throw new DeniedError("the repository's .git is off limits")
  return parts.join('/')
}

interface Picked {
  rel: string
  bytes?: Uint8Array
  text?: string
  size: number
}

/** Reads what to copy from the employee's files, leaving out what never belongs in a repository. */
async function collect(kit: Kit, employeeId: string, from: string) {
  const fs = kit.deps.files.forEmployee(employeeId)
  const picked: Picked[] = []
  const skipped: { path: string; why: string }[] = []
  let total = 0
  const take = async (path: string, rel: string, size: number | undefined) => {
    const name = posix.basename(rel)
    const rule = SKIP_FILES.find((r) => r.re.test(name))
    if (rule) return void skipped.push({ path, why: rule.why })
    if ((size ?? 0) > IMPORT_LIMITS.maxFileBytes)
      return void skipped.push({ path, why: `over ${IMPORT_LIMITS.maxFileBytes / 1048576} MB` })
    if (picked.length >= IMPORT_LIMITS.maxFiles)
      throw new LimitError(`at most ${IMPORT_LIMITS.maxFiles} files are imported at once: import a smaller folder`)
    const f = await fs.read(path)
    // Defense in depth: what was read must be the employee's own.
    if (f.ownerEmployeeId !== employeeId) throw new DeniedError('only your own files can be imported')
    const bytes = f.encoding === 'base64' ? new Uint8Array(Buffer.from(f.content, 'base64')) : undefined
    const n = bytes ? bytes.length : Buffer.byteLength(f.content)
    if (n > IMPORT_LIMITS.maxFileBytes) return void skipped.push({ path, why: `over ${IMPORT_LIMITS.maxFileBytes / 1048576} MB` })
    total += n
    if (total > IMPORT_LIMITS.maxBytes)
      throw new LimitError(`at most ${IMPORT_LIMITS.maxBytes / 1048576} MB is imported at once: import a smaller folder`)
    picked.push({ rel, ...(bytes ? { bytes } : { text: f.content }), size: n })
  }
  let entries: DirEntry[] | null = null
  try {
    entries = await fs.list(from)
  } catch (e) {
    if (!(e instanceof ValidationError)) throw e
  }
  if (!entries) {
    // A single file.
    await take(from, posix.basename(from), undefined)
    return { picked, skipped, total }
  }
  const rules: ((rel: string, dir: boolean) => boolean)[] = []
  const ignore = entries.find((e) => e.type === 'file' && e.name === '.gitignore')
  if (ignore) {
    const text = (await fs.read(ignore.path)).content
    for (const line of text.split('\n').slice(0, 500)) {
      const r = ignoreRule(line)
      if (r) rules.push(r)
    }
  }
  const visit = async (list: DirEntry[], prefix: string) => {
    for (const e of [...list].sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name
      if (e.path === '/shared' || e.path.startsWith('/shared/')) continue
      const dir = e.type === 'dir'
      if (dir && SKIP_DIRS.has(e.name)) {
        skipped.push({
          path: e.path,
          why: e.name === 'data' || e.name === '.data' ? 'a data directory' : 'dependencies or a cache',
        })
        continue
      }
      if (rules.some((r) => r(rel, dir))) {
        skipped.push({ path: e.path, why: 'in .gitignore' })
        continue
      }
      if (dir) await visit(await fs.list(e.path), rel)
      else await take(e.path, rel, e.size)
    }
  }
  await visit(entries, '')
  return { picked, skipped, total }
}

/**
 * `projects.import_files` (docs/spec.md "Importing files into a project"): copies a folder of the employee's own files
 * into a project repository as one commit, on a branch of the employee's own (a merge request or a review in the web
 * UI takes it further), or, for a repository the harness hosts whose default branch has no files yet, as its first
 * commit there. Never a protected branch otherwise; never others' files; dependencies, caches, databases and
 * environment files stay out.
 */
export function registerImportFiles(kit: Kit, git: GitCache, wfs: WorktreeFs): void {
  const { deps } = kit
  kit.tool(
    {
      name: 'projects.import_files',
      description:
        "Copy a folder of your own files (e.g. a prototype in /apps/foo) into a project's repository as one commit: on a new branch of your own (pushed; then open a merge request with the git host's tools, or a person reviews it on the project's page for a project the harness hosts), or as the first commit of main for a harness-hosted repository that has no files yet (e.g. right after projects.create_local or apps.create). Leaves out node_modules, virtualenvs, caches, databases, data directories, .env files and what the folder's .gitignore names, and says what it skipped. Keys never go in the repository: use secret config.",
      effect: 'non_idempotent',
      timeoutMs: 120_000,
      params: {
        properties: {
          projectId: { type: 'string', description: 'The project to import into.' },
          from: { type: 'string', description: 'A folder (or file) of your files, e.g. /apps/foo.' },
          to: { type: 'string', description: 'A directory of the repository to put them in. Default: its root.' },
          branch: {
            type: 'string',
            description: 'A branch of your own to commit on (new or existing). Default: a new one named for the folder.',
          },
          message: { type: 'string', description: 'The commit message. Default: "Import <folder> from files".' },
        },
        required: ['projectId', 'from'],
      },
    },
    async (a, ctx) => kit.once('projects.import_files', ctx, () => importFiles(kit, git, wfs, a, ctx)).then(ok),
  )

  async function importFiles(_kit: Kit, g: GitCache, fs: WorktreeFs, a: Record<string, unknown>, ctx: ToolContext) {
    const from = ownFilesPath(a.from)
    const to = repoDir(a.to)
    const project = await deps.directory.projects.require(String(a.projectId ?? ''))
    const repo = project.data.repositories?.[0]
    if (!repo) throw new ValidationError(`project ${project.data.name} has no repository`)
    const session = await kit.ownSession(undefined, ctx)
    const emp = await kit.employee(ctx.employeeId)
    const slug = localRepoSlug(repo.url)
    const defaultBranch = repo.defaultBranch ?? 'main'
    const asked = str(a.branch)
      ?.trim()
      .replace(/^refs\/heads\//, '')
    // A harness-hosted repository whose default branch has no files yet: nothing to review, the import is its start.
    const local = deps.localProjects
    const empty =
      slug && (!asked || asked === defaultBranch) && local?.tree && local.startDefaultBranch
        ? (await local.tree(slug).catch(() => null))?.entries.length === 0
        : false
    const folder =
      posix
        .basename(from)
        .replace(/[^a-z0-9-]+/gi, '-')
        .replace(/^-+|-+$/g, '')
        .toLowerCase() || 'files'
    // Always a branch of the employee's own: the first commit of an empty default branch gets there by a fast-forward
    // the harness makes (below), never by the employee pushing it.
    const branch = (empty ? undefined : asked) ?? branchFor(emp, `import-${folder}-${randomBytes(2).toString('hex')}`, project)
    // The hard limit first, whoever's the branch looks like; then only the employee's own branches.
    assertPushAllowed(branch, { protected: deps.config.pushPolicy.protected, allow: ['**'] })
    if (!ownsBranch(emp, branch, { project, employees: await branchEmployees(deps.directory) }))
      throw new DeniedError(
        `importing onto ${branch} is not allowed: it isn't one of your branches. Leave branch out for a new one of your own.`,
      )
    const { picked, skipped, total } = await collect(kit, ctx.employeeId, from)
    if (!picked.length)
      throw new ValidationError(`there are no files to import in ${from}${skipped.length ? ' (all were left out)' : ''}`)
    const binary = picked.filter((p) => p.bytes)
    if (binary.length && !fs.writeBytes) throw new ValidationError('binary files can not be copied into a checkout here')

    const auth = isLocalRepoUrl(repo.url) ? undefined : await gitAuthFor(deps, ctx.employeeId)
    try {
      await g.fetch(repo.url, auth)
    } catch (err) {
      const why = accessFailure(err, repo.url, !!auth)
      if (why) throw new DeniedError(why)
      throw err
    }
    const path = join(deps.config.worktreesRoot, session.id, 'import@', mirrorKey(repo.url), randomBytes(4).toString('hex'))
    // A new branch from the default branch (an existing one is refused: that is a checkout's work, git.checkout).
    let info: Awaited<ReturnType<GitCache['createWorktree']>>
    try {
      info = await g.createWorktree(repo.url, { path, ref: defaultBranch, newBranch: branch, ...(auth ? { auth } : {}) })
    } catch (e) {
      if (e instanceof ConflictError)
        throw new ConflictError(`${branch} already exists: leave branch out for a new one, or git.checkout to work on it`)
      throw e
    }
    try {
      for (const p of picked) {
        const rel = to ? `${to}/${p.rel}` : p.rel
        if (p.bytes) await fs.writeBytes!(info.path, rel, p.bytes)
        else await fs.write(info.path, rel, p.text ?? '')
      }
      const message = str(a.message) ?? `Import ${from} from files`
      const commit = await g.commitAll(info.path, {
        message,
        author: await authorFor(deps, ctx.employeeId),
        trailers: trailersFor(ctx.sessionId, ctx.requesterId),
      })
      if (!commit) throw new ValidationError(`nothing changed: ${branch} already has these files`)
      await g.push(info.path, branch, ownPushPolicy(deps.config.pushPolicy, emp, branch, project), auth)
      // The first files of an empty harness-hosted repository: its default branch moves to them (a fast-forward, only
      // while it is still empty). Anything else waits for a review like every branch.
      const started = empty && slug ? await local!.startDefaultBranch!(slug, branch) : null
      await kit.patchMeta(session.id, (m) =>
        withProduced(m, {
          kind: 'branch',
          what: `${started ? defaultBranch : branch} in ${slug ? `local:${slug}` : repo.url}`,
          at: deps.clock.iso(),
        }),
      )
      if (slug && !started)
        await deps.events.subscriptions.subscribe(ctx.sessionId, localBranchSubject(slug, branch), {
          primary: true,
          types: ['branch.*'],
          actor: kit.actor(ctx),
        })
      return {
        project: project.data.name,
        projectId: project.id,
        branch: started ? defaultBranch : branch,
        commit,
        files: picked.length,
        bytes: total,
        ...(to ? { to } : {}),
        ...(skipped.length
          ? { skipped: skipped.slice(0, 50).map((s) => `${s.path}: ${s.why}`) as Json, skippedCount: skipped.length }
          : {}),
        next: started
          ? `It is the first commit of ${defaultBranch} (the repository had no files). From now on work on your own branches (git.checkout), reviewed before they reach ${defaultBranch}.`
          : slug
            ? LOCAL_REVIEW_NOTE
            : `Pushed ${branch}. Open a merge request into ${defaultBranch} with the git host's tools (e.g. mcp.gitlab.create_merge_request or mcp.github.create_pull_request).`,
      } as Json
    } finally {
      await g.removeWorktree(repo.url, info.path).catch(() => undefined)
    }
  }
}
