import { isMpError } from '@mp/core'
import { DEFAULT_BASE_URL, type GithubClient, repoRef } from './client.ts'

/**
 * Repository webhooks, managed by the harness (docs/spec.md#integrations: "Webhooks set themselves up").
 * This is harness-side API only: it is never exposed as an MCP tool, so the model can't touch hooks.
 */

/** The webhook events the integration handles. */
export const HOOK_EVENTS = [
  'push',
  'pull_request',
  'pull_request_review',
  'pull_request_review_comment',
  'issue_comment',
  'issues',
  'workflow_run',
  'workflow_job',
  'check_run',
] as const

/** A repository hook as GitHub returns it (the secret is shown as `********`). */
export interface RepoHook {
  id: number
  name?: string
  active?: boolean
  events?: string[]
  config?: { url?: string; content_type?: string; insecure_ssl?: string | number; secret?: string }
  [key: string]: unknown
}

export interface EnsureHookInput {
  /** The hook's URL. Ours is found by this URL. */
  url: string
  /** The secret GitHub signs deliveries with (`X-Hub-Signature-256`). */
  secret: string
  /** Events; default `HOOK_EVENTS`. */
  events?: readonly string[]
  /**
   * The id of the hook whose secret is known to equal `secret` (from a previous `ensureRepoHook`).
   * GitHub never returns secrets, so any other existing hook gets the secret set again. Omit it to always set it.
   */
  secretKnownFor?: number
}

export interface EnsureHookResult {
  action: 'created' | 'updated' | 'unchanged'
  hook: RepoHook
  /** What was repaired on an update: `events`, `active`, `content_type`, `insecure_ssl`, `secret`. */
  changed: string[]
  /** Ids of duplicate hooks with the same URL that were removed. */
  removedDuplicates: number[]
}

/** Repository hook management, over a client whose token has admin on the repository (or `admin:repo_hook`). */
export interface GithubHooks {
  listRepoHooks(repo: string): Promise<RepoHook[]>
  /** Creates our hook, or repairs its events, activity, content type, SSL check and secret, and removes duplicates. Never creates a second one. */
  ensureRepoHook(repo: string, input: EnsureHookInput): Promise<EnsureHookResult>
  /** Removes a hook by id, or every hook with this URL. Missing hooks are fine. Returns how many were removed. */
  removeRepoHook(repo: string, hook: number | { url: string }): Promise<number>
}

/** SSL verification is on unless the URL is plain http. */
export const insecureSslFor = (url: string) => (/^http:/i.test(url) ? '1' : '0')

const normUrl = (u: string) => u.trim().replace(/\/+$/, '')

function drift(hook: RepoHook, url: string, events: readonly string[]): string[] {
  const out: string[] = []
  const have = new Set(hook.events ?? [])
  if (have.has('*') || events.length !== have.size || events.some((e) => !have.has(e))) out.push('events')
  if (hook.active === false) out.push('active')
  if (hook.config?.content_type !== 'json') out.push('content_type')
  if (String(hook.config?.insecure_ssl ?? '0') !== insecureSslFor(url)) out.push('insecure_ssl')
  return out
}

export function createGithubHooks(client: GithubClient): GithubHooks {
  const base = (repo: string) => `/repos/${repoRef(repo)}/hooks`
  const config = (url: string, secret?: string) => ({
    url,
    content_type: 'json',
    insecure_ssl: insecureSslFor(url),
    ...(secret !== undefined ? { secret } : {}),
  })

  const hooks: GithubHooks = {
    listRepoHooks: (repo) => client.paginate<RepoHook>(base(repo), {}, 1000),

    async ensureRepoHook(repo, input) {
      const url = normUrl(input.url)
      const events = input.events ?? HOOK_EVENTS
      const ours = (await hooks.listRepoHooks(repo)).filter((h) => normUrl(h.config?.url ?? '') === url)
      if (!ours.length) {
        const hook = await client.post<RepoHook>(base(repo), {
          name: 'web',
          active: true,
          events: [...events],
          config: config(url, input.secret),
        })
        return { action: 'created', hook, changed: [], removedDuplicates: [] }
      }
      // Keep the one whose secret we know, else the oldest; remove the rest.
      const keep = ours.find((h) => h.id === input.secretKnownFor) ?? [...ours].sort((a, b) => a.id - b.id)[0]!
      const removedDuplicates: number[] = []
      for (const h of ours) {
        if (h.id === keep.id) continue
        await hooks.removeRepoHook(repo, h.id)
        removedDuplicates.push(h.id)
      }
      const changed = drift(keep, url, events)
      const resetSecret = input.secretKnownFor === undefined || keep.id !== input.secretKnownFor
      if (resetSecret) changed.push('secret')
      if (!changed.length) return { action: 'unchanged', hook: keep, changed, removedDuplicates }
      const hook = await client.patch<RepoHook>(`${base(repo)}/${keep.id}`, {
        active: true,
        events: [...events],
        config: config(url, resetSecret ? input.secret : undefined),
      })
      return { action: 'updated', hook, changed, removedDuplicates }
    },

    async removeRepoHook(repo, hook) {
      const ids =
        typeof hook === 'number'
          ? [hook]
          : (await hooks.listRepoHooks(repo)).filter((h) => normUrl(h.config?.url ?? '') === normUrl(hook.url)).map((h) => h.id)
      let removed = 0
      for (const id of ids) {
        try {
          await client.delete(`${base(repo)}/${id}`)
          removed++
        } catch (e) {
          if (!(isMpError(e, 'integration_request') && e.details?.status === 404)) throw e
        }
      }
      return removed
    },
  }
  return hooks
}

/**
 * The `owner/repo` of a repository URL on this GitHub, or null when it's elsewhere. Accepts
 * `https://host/owner/repo(.git)` (with anything after, e.g. `/pull/12`), `git@host:owner/repo.git`
 * and `ssh://git@host[:port]/owner/repo.git`. `github.com` always counts as GitHub.
 */
export function githubRepoPath(repoUrl: string, baseUrl: string = DEFAULT_BASE_URL): string | null {
  const s = repoUrl.trim()
  let baseHost: string
  try {
    baseHost = new URL(baseUrl).hostname.toLowerCase()
  } catch {
    baseHost = 'github.com'
  }
  const hosts = new Set([baseHost, 'github.com', 'www.github.com'])
  const clean = (p: string) => {
    const parts = p
      .replace(/^\/+|\/+$/g, '')
      .split('/')
      .filter(Boolean)
    if (parts.length < 2) return null
    const repo = decodeURIComponent(parts[1]!).replace(/\.git$/, '')
    return repo ? `${decodeURIComponent(parts[0]!)}/${repo}` : null
  }
  const scp = /^[\w.-]+@([^:/]+):(?!\/)(.+)$/.exec(s)
  if (scp) return hosts.has(scp[1]!.toLowerCase()) ? clean(scp[2]!) : null
  let u: URL
  try {
    u = new URL(s)
  } catch {
    return null
  }
  if (!hosts.has(u.hostname.toLowerCase())) return null
  if (u.protocol !== 'https:' && u.protocol !== 'http:' && u.protocol !== 'ssh:') return null
  return clean(u.pathname)
}
