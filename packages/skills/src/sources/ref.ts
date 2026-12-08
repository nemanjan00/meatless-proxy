import { ValidationError } from '@mp/core'

/**
 * Where public skills come from: a GitHub repository, optionally at a ref (branch, tag or commit) and
 * under a path. Written `owner/repo[@ref][/path]`, the shorthand `npx skills add owner/repo` takes.
 */
export interface SkillSourceRef {
  /** `owner/repo`. */
  repo: string
  /** A branch, tag or commit. Default: the repository's default branch. */
  ref?: string
  /** A directory inside the repository (no leading or trailing slash). Default: the whole repository. */
  path?: string
}

const NAME_RE = /^(?!\.+$)[A-Za-z0-9_.-]{1,100}$/
const REF_RE = /^[A-Za-z0-9_./-]{1,200}$/

/** Checks a path inside a repository: relative, no `..`, no empty or dot segments. Returns it without outer slashes. */
export function safeRepoPath(p: string): string {
  const t = p.replace(/^\/+|\/+$/g, '')
  if (!t) return ''
  const parts = t.split('/')
  if (parts.some((s) => !s || s === '.' || s === '..' || s.includes('\\') || s.includes('\0')))
    throw new ValidationError(`not a safe path inside a repository: ${p}`)
  return t
}

/**
 * Reads a source as people write it: `owner/repo`, `owner/repo@ref`, `owner/repo/path/to/dir`,
 * `owner/repo@ref/path`, a GitHub URL (`https://github.com/owner/repo`, `…/tree/<ref>/<path>`,
 * `…/blob/<ref>/<path>/SKILL.md`), or a whole `npx skills add owner/repo` command line.
 */
export function parseSourceRef(input: string): SkillSourceRef {
  let s = input.trim()
  s = s.replace(/^npx\s+(-y\s+)?skills(@\S+)?\s+(add|install)\s+/, '')
  s = s.split(/\s+/)[0] ?? ''
  if (!s) throw new ValidationError('a source is owner/repo, owner/repo@ref/path or a github.com URL')
  const url = /^(?:https?:\/\/)?(?:www\.)?github\.com\/(.+)$/i.exec(s)
  let repo: string
  let ref: string | undefined
  let path: string | undefined
  if (url) {
    const parts = url[1]!
      .replace(/[?#].*$/, '')
      .replace(/\.git$/, '')
      .split('/')
      .filter(Boolean)
    if (parts.length < 2) throw new ValidationError(`not a repository URL: ${input}`)
    repo = `${parts[0]}/${parts[1]}`
    if ((parts[2] === 'tree' || parts[2] === 'blob') && parts[3]) {
      ref = parts[3]
      path = parts.slice(4).join('/')
      if (parts[2] === 'blob') path = path.replace(/(^|\/)SKILL\.md$/, '')
    } else if (parts.length > 2) throw new ValidationError(`not a repository or folder URL: ${input}`)
  } else {
    const m = /^([^/@\s]+)\/([^/@\s]+)(?:@([^/\s]+))?(?:\/(.*))?$/.exec(s)
    if (!m) throw new ValidationError(`a source is owner/repo, owner/repo@ref/path or a github.com URL, not ${input}`)
    repo = `${m[1]}/${m[2]!.replace(/\.git$/, '')}`
    ref = m[3]
    path = m[4]?.replace(/(^|\/)SKILL\.md$/, '')
  }
  const [owner, name] = repo.split('/')
  if (!NAME_RE.test(owner!) || !NAME_RE.test(name!)) throw new ValidationError(`not a GitHub repository: ${repo}`)
  if (ref !== undefined && (!REF_RE.test(ref) || ref.split('/').includes('..')))
    throw new ValidationError(`not a valid ref: ${ref}`)
  const clean = path ? safeRepoPath(path) : ''
  return { repo, ...(ref ? { ref } : {}), ...(clean ? { path: clean } : {}) }
}

/** The canonical `owner/repo[@ref][/path]` form. */
export function formatSourceRef(r: SkillSourceRef): string {
  return `${r.repo}${r.ref ? `@${r.ref}` : ''}${r.path ? `/${r.path}` : ''}`
}

/** A browsable link to a folder (or the repository) at a ref or commit. */
export function githubUrl(repo: string, ref?: string, path?: string): string {
  if (!ref) return `https://github.com/${repo}`
  return `https://github.com/${repo}/tree/${ref}${path ? `/${path}` : ''}`
}
