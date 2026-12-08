import type * as Api from '@mp/api'
import { type Clock, errorMessage, type Json, type Logger } from '@mp/core'
import type { Project, Repository } from '@mp/directory'
import { isLocalRepoUrl } from '@mp/git'
import { githubRepoPath } from '@mp/integration-github'
import { gitlabProjectPath } from '../integrations/policies.ts'

/**
 * A project's README, rendered on its page (docs/spec.md#projects): read from its first repository at the
 * default branch, straight from the local repository or through the GitLab or GitHub integration, and
 * cached for 10 minutes. Anything that goes wrong (no README, no token, the host down) is "no README":
 * the page shows nothing rather than an error.
 */

/** How long a README (or its absence) is reused. */
export const README_TTL_MS = 10 * 60_000
/** The most of a README that is returned. */
export const README_MAX_BYTES = 256 * 1024
/** Cached READMEs, at most (oldest dropped first). */
const MAX_CACHED = 500

/** README file names, best first: `README.md` wins over `readme.txt`. */
const README_RE = /^readme(\.(md|markdown|mdx|txt|rst|adoc|org))?$/i

/** The README among a directory's file names, or null. */
export function pickReadme(names: string[]): string | null {
  const hits = names.filter((n) => README_RE.test(n))
  const rank = (n: string) => {
    const ext = n.slice(n.indexOf('.') + 1).toLowerCase()
    const i = ['md', 'markdown', 'mdx'].indexOf(ext)
    return (i >= 0 ? 0 : n.includes('.') ? 2 : 1) * 10 + (n.startsWith('README') ? 0 : 1)
  }
  return hits.sort((a, b) => rank(a) - rank(b))[0] ?? null
}

/** Markdown for `.md`, `.markdown`, `.mdx` and a bare `README`; anything else is shown as text. */
export const readmeFormat = (path: string): Api.RepoReadme['format'] =>
  /\.(md|markdown|mdx)$/i.test(path) || !path.includes('.') ? 'markdown' : 'text'

/** A repository's web page (https), from `httpUrl` or `url` (ssh or https). Null for a local repository. */
export function repoWebBase(repo: Pick<Repository, 'url' | 'httpUrl'>): string | null {
  for (const raw of [repo.httpUrl, repo.url]) {
    const u = raw?.trim()
    if (!u || isLocalRepoUrl(u)) continue
    const scp = /^[\w.-]+@([^:/]+):(?!\/)(.+?)(?:\.git)?\/?$/.exec(u)
    if (scp) return `https://${scp[1]!.toLowerCase()}/${scp[2]!}`
    try {
      const p = new URL(u)
      const path = p.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '')
      if (!path) continue
      if (p.protocol === 'https:' || p.protocol === 'http:') return `${p.protocol}//${p.host}/${path}`
      if (p.protocol === 'ssh:') return `https://${p.hostname}/${path}`
    } catch {}
  }
  return null
}

/** A ref in a URL path: encoded, slashes kept (`feature/x`). */
const refPath = (ref: string) => ref.split('/').map(encodeURIComponent).join('/')
const filePath = (path: string) => path.split('/').map(encodeURIComponent).join('/')

/** Where a file of the repository is on its host: GitLab's `/-/blob` and `/-/raw`, GitHub's `/blob` and `/raw`. */
export function hostLinks(source: 'gitlab' | 'github', web: string, ref: string, path: string) {
  const sep = source === 'gitlab' ? '/-' : ''
  const blobBase = `${web}${sep}/blob/${refPath(ref)}`
  const rawBase = `${web}${sep}/raw/${refPath(ref)}`
  return { blobBase, rawBase, webUrl: `${blobBase}/${filePath(path)}` }
}

/** What reading a README needs: the local repositories, and the integrations' tools. */
export interface ReadmeDeps {
  clock: Clock
  logger: Logger
  localRepos?: {
    tree(slug: string): Promise<{ ref: string; entries: { name: string; type: string }[] }>
    readFile(
      slug: string,
      o: { path: string; maxBytes?: number },
    ): Promise<{ path: string; ref: string; size: number; binary: boolean; tooLarge: boolean; content: string | null }>
  }
  /** Which host a remote repository is on (null: neither, or its integration is off). */
  hostOf(url: string): 'gitlab' | 'github' | null
  /** Calls an integration's tool for a project: with a token that works (deployment-wide, or an employee's on it). */
  callTool(host: 'gitlab' | 'github', project: Project, tool: string, args: Record<string, unknown>): Promise<Json | null>
  ttlMs?: number
}

export interface ReadmeReader {
  read(project: Project): Promise<Api.RepoReadme | null>
  /** Forgets a project's cached README (its repositories changed). */
  forget(projectId: string): void
}

export function readmeReader(d: ReadmeDeps): ReadmeReader {
  const ttl = d.ttlMs ?? README_TTL_MS
  const cache = new Map<string, { at: number; value: Promise<Api.RepoReadme | null> }>()

  const clip = (content: string) => {
    const bytes = new TextEncoder().encode(content)
    if (bytes.length <= README_MAX_BYTES) return { content }
    return { content: new TextDecoder().decode(bytes.subarray(0, README_MAX_BYTES)).replace(/�$/, ''), truncated: true }
  }

  const readLocal = async (slug: string): Promise<Api.RepoReadme | null> => {
    if (!d.localRepos) return null
    const tree = await d.localRepos.tree(slug)
    const name = pickReadme(tree.entries.filter((e) => e.type === 'file').map((e) => e.name))
    if (!name) return null
    const f = await d.localRepos.readFile(slug, { path: name, maxBytes: 4 * README_MAX_BYTES })
    if (f.binary) return null
    if (f.content === null)
      return { path: f.path, ref: f.ref, format: readmeFormat(name), content: '', truncated: true, source: 'local' }
    return { path: f.path, ref: f.ref, format: readmeFormat(name), ...clip(f.content), source: 'local' }
  }

  const readRemote = async (project: Project, repo: Repository, host: 'gitlab' | 'github'): Promise<Api.RepoReadme | null> => {
    const id = host === 'github' ? githubRepoPath(repo.httpUrl ?? repo.url) : gitlabProjectPath(repo.httpUrl ?? repo.url)
    const web = repoWebBase(repo)
    if (!id || !web) return null
    const where = host === 'github' ? { repo: id } : { project: id }
    const ref = repo.defaultBranch
    const tree = await d.callTool(host, project, 'list_tree', { ...where, ...(ref ? { ref } : {}) })
    const entries = Array.isArray(tree) ? tree : []
    const names = entries.flatMap((e) =>
      e && typeof e === 'object' && !Array.isArray(e) && e.type === 'file' && typeof e.path === 'string' ? [e.path] : [],
    )
    const name = pickReadme(names)
    if (!name) return null
    const out = await d.callTool(host, project, 'get_file', {
      ...where,
      path: name,
      max_bytes: README_MAX_BYTES,
      ...(ref ? { ref } : {}),
    })
    if (!out || typeof out !== 'object' || Array.isArray(out) || out.binary || typeof out.content !== 'string') return null
    const at = typeof out.ref === 'string' ? out.ref : (ref ?? 'HEAD')
    return {
      path: name,
      ref: at,
      format: readmeFormat(name),
      content: out.content,
      ...(out.truncated ? { truncated: true } : {}),
      source: host,
      ...hostLinks(host, web, at, name),
    }
  }

  const load = async (project: Project): Promise<Api.RepoReadme | null> => {
    const repo = project.data.repositories?.find((r) => r?.url)
    if (!repo) return null
    try {
      if (isLocalRepoUrl(repo.url)) return await readLocal(repo.url.slice('local:'.length))
      const host = d.hostOf(repo.httpUrl ?? repo.url)
      return host ? await readRemote(project, repo, host) : null
    } catch (err) {
      d.logger.debug('no README', { projectId: project.id, err: errorMessage(err) })
      return null
    }
  }

  return {
    read(project) {
      const key = `${project.id}:${project.data.repositories?.[0]?.url ?? ''}`
      const now = d.clock.now()
      const hit = cache.get(key)
      if (hit && now - hit.at < ttl) return hit.value
      const value = load(project)
      cache.delete(key)
      cache.set(key, { at: now, value })
      while (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!)
      return value
    },
    forget(projectId) {
      for (const k of [...cache.keys()]) if (k.startsWith(`${projectId}:`)) cache.delete(k)
    },
  }
}
