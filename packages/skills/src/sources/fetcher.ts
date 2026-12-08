import { LimitError, NotFoundError, UnavailableError } from '@mp/core'

/** One entry of a repository tree at a commit, as GitHub's git trees API returns it. */
export interface SourceTreeEntry {
  path: string
  /** `blob` (a file), `tree` (a directory) or `commit` (a submodule). */
  type: 'blob' | 'tree' | 'commit'
  /** Git file mode: `100644`, `100755`, `120000` (a symlink), `040000`, `160000`. */
  mode: string
  sha: string
  size?: number
}

export interface SourceTree {
  /** The root tree's sha. */
  sha: string
  entries: SourceTreeEntry[]
  /** The listing was cut by the host (a very large repository). */
  truncated: boolean
}

/**
 * How the harness reads public skill sources. The GitHub implementation is `githubFetcher`; tests use
 * `fakeSkillSource` (no network).
 */
export interface SkillSourceFetcher {
  /** The commit `ref` (default: the default branch) points at now, and the ref's name. */
  resolve(repo: string, ref?: string): Promise<{ ref: string; commitSha: string }>
  /** The whole tree at a commit. */
  tree(repo: string, commitSha: string): Promise<SourceTree>
  /** A file's bytes at a commit; `LimitError` when it is larger than `maxBytes`. */
  file(repo: string, commitSha: string, path: string, maxBytes: number): Promise<Uint8Array>
}

export interface GithubFetcherOptions {
  /** Default: the global fetch. */
  fetch?: typeof fetch
  /** A GitHub token for higher rate limits, read when needed. Sent to the API host only. */
  token?: () => Promise<string | undefined>
  apiUrl?: string
  rawUrl?: string
  timeoutMs?: number
  /** The most a tree listing may be. Default 16 MiB. */
  maxTreeBytes?: number
}

/** Reads at most `max` bytes of a response; `LimitError` beyond. */
export async function readBounded(res: Response, max: number, what: string): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length') ?? 'NaN')
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => {})
    throw new LimitError(`${what} is larger than ${max} bytes`)
  }
  if (!res.body) return new Uint8Array(await res.arrayBuffer()).slice(0, max + 1)
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel().catch(() => {})
      throw new LimitError(`${what} is larger than ${max} bytes`)
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let at = 0
  for (const c of chunks) {
    out.set(c, at)
    at += c.byteLength
  }
  return out
}

const enc = (p: string) => p.split('/').map(encodeURIComponent).join('/')

/** Reads public GitHub repositories: the REST API for refs and trees, raw.githubusercontent.com for files. */
export function githubFetcher(o: GithubFetcherOptions = {}): SkillSourceFetcher {
  const f = o.fetch ?? fetch
  const api = (o.apiUrl ?? 'https://api.github.com').replace(/\/$/, '')
  const raw = (o.rawUrl ?? 'https://raw.githubusercontent.com').replace(/\/$/, '')
  const timeoutMs = o.timeoutMs ?? 15_000
  const maxTree = o.maxTreeBytes ?? 16 * 1024 * 1024

  const get = async (url: string, accept: string, auth: boolean, what: string): Promise<Response> => {
    const headers: Record<string, string> = { accept, 'user-agent': 'vegan-skill-sources' }
    if (auth) {
      const token = await o.token?.()
      if (token) headers.authorization = `Bearer ${token}`
    }
    let res: Response
    try {
      res = await f(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) })
    } catch (e) {
      throw new UnavailableError(`GitHub did not answer for ${what}: ${e instanceof Error ? e.message : String(e)}`)
    }
    if (res.ok) return res
    await res.body?.cancel().catch(() => {})
    if (res.status === 404) throw new NotFoundError(what)
    if ((res.status === 403 || res.status === 429) && res.headers.get('x-ratelimit-remaining') === '0')
      throw new UnavailableError('GitHub rate limit reached: try again later, or set a GITHUB_TOKEN secret')
    throw new UnavailableError(`GitHub answered ${res.status} for ${what}`)
  }

  const json = async <T>(url: string, what: string, max = 1024 * 1024): Promise<T> => {
    const res = await get(url, 'application/vnd.github+json', true, what)
    return JSON.parse(new TextDecoder().decode(await readBounded(res, max, what))) as T
  }

  return {
    async resolve(repo, ref) {
      const name = ref ?? (await json<{ default_branch?: string }>(`${api}/repos/${repo}`, `repository ${repo}`)).default_branch
      if (!name) throw new UnavailableError(`repository ${repo} has no default branch`)
      const res = await get(
        `${api}/repos/${repo}/commits/${encodeURIComponent(name)}`,
        'application/vnd.github.sha',
        true,
        `ref ${name} of ${repo}`,
      )
      const sha = new TextDecoder().decode(await readBounded(res, 200, 'a commit sha')).trim()
      if (!/^[0-9a-f]{40}$/.test(sha)) throw new UnavailableError(`GitHub returned no commit for ${repo}@${name}`)
      return { ref: name, commitSha: sha }
    },

    async tree(repo, commitSha) {
      const t = await json<{ sha: string; truncated?: boolean; tree: SourceTreeEntry[] }>(
        `${api}/repos/${repo}/git/trees/${commitSha}?recursive=1`,
        `the files of ${repo}`,
        maxTree,
      )
      return {
        sha: t.sha,
        truncated: t.truncated === true,
        entries: (t.tree ?? []).map((e) => ({
          path: e.path,
          type: e.type,
          mode: e.mode,
          sha: e.sha,
          ...(typeof e.size === 'number' ? { size: e.size } : {}),
        })),
      }
    },

    async file(repo, commitSha, path, maxBytes) {
      const res = await get(`${raw}/${repo}/${commitSha}/${enc(path)}`, '*/*', false, `${path} in ${repo}`)
      return readBounded(res, maxBytes, path)
    },
  }
}
