import { ConflictError, DeniedError, type KindSchema, UnavailableError, ValidationError } from '@mp/core'
import { ProjectRoles } from '@mp/directory'
import { localRepoUrl } from '@mp/git'
import type { Principal } from '../auth/guard.ts'
import { actorOf } from '../http/views.ts'
import { projectByRepository } from '../projects/index.ts'
import type { Services } from '../services.ts'
import { localRepoOf } from './index.ts'

/** Each move of a project's repository from the harness to a git host: who, when, from where to where. */
export const REPOSITORY_MOVE_KIND = 'repository_move'
export const repositoryMoveSchema: KindSchema = {
  kind: REPOSITORY_MOVE_KIND,
  prefix: 'rmv',
  description: "A project's repository moved from the harness to GitLab or GitHub: where to, by whom, and what was pushed.",
  core: [
    { name: 'projectId', type: 'ref', ref: 'project', required: true },
    { name: 'host', type: 'enum', values: ['gitlab', 'github'], required: true },
    { name: 'from', type: 'string', required: true },
    { name: 'url', type: 'string', required: true },
    { name: 'httpUrl', type: 'string' },
    { name: 'webUrl', type: 'string' },
    { name: 'visibility', type: 'string', required: true },
    { name: 'branches', type: 'json', required: true },
    { name: 'by', type: 'ref', ref: 'contact', required: true },
    { name: 'at', type: 'timestamp', required: true },
  ],
}

export type RepoHost = 'gitlab' | 'github'
export type RepoVisibility = 'private' | 'internal' | 'public'

export interface PromoteInput {
  host: RepoHost
  /** A GitLab group or user path (`acme/tools`), or a GitHub organisation or user. */
  namespace: string
  /** The repository's name there. Default: the local repository's. */
  name?: string
  visibility: RepoVisibility
}

export interface PromoteResult {
  projectId: string
  url: string
  httpUrl: string
  webUrl: string
  branches: string[]
  previousUrl: string
}

/**
 * The deployment's token for creating repositories on a host: its own secret, else the deployment-wide hooks token
 * (both global, never an employee's), and the API's base URL.
 */
export const HOST_TOKENS: Record<RepoHost, { secrets: string[]; baseSecret: string; defaultBase: string; scope: string }> = {
  gitlab: {
    secrets: ['GITLAB_REPOS_TOKEN', 'GITLAB_HOOKS_TOKEN'],
    baseSecret: 'GITLAB_BASE_URL',
    defaultBase: 'https://gitlab.com',
    scope: 'the api scope, as a Maintainer (or Owner) of the group',
  },
  github: {
    secrets: ['GITHUB_REPOS_TOKEN', 'GITHUB_HOOKS_TOKEN'],
    baseSecret: 'GITHUB_BASE_URL',
    defaultBase: 'https://api.github.com',
    scope:
      'a classic token with the repo scope (and admin:org for an organisation), or a fine-grained token with Administration and Contents: read and write',
  },
}

/**
 * Who may move a project's repository: admins, the project's owners and leads, and the owner of an app built from it.
 * People only: no employee tool does this (they may suggest it to the owner).
 */
export async function mayPromote(s: Services, projectId: string, p: Pick<Principal, 'contactId' | 'access'>): Promise<boolean> {
  if (p.access === 'admin') return true
  for (const role of [ProjectRoles.owner, ProjectRoles.lead])
    if ((await s.directory.projects.members(projectId, { role })).some((m) => m.contact.id === p.contactId)) return true
  return (await s.apps.list({ projectId })).some((a) => a.data.ownerContactId === p.contactId)
}

interface Created {
  url: string
  httpUrl: string
  webUrl: string
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/
const NAMESPACE_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/

/**
 * Moves a project's repository from the harness to GitLab or GitHub (docs/spec.md "Moving a repository to a git
 * host"): creates an empty repository there with the deployment's token, pushes the whole history (every branch and
 * tag, through an Authorization header, never a URL with the token), and makes it the project's repository (ssh and
 * https). The local repository stays on disk as `previousUrl`, read-only, until an admin removes it. Apps built from
 * the project keep their releases and deploy branch; their next deploy fetches from the new host.
 */
export async function promoteLocalProject(
  s: Services,
  projectId: string,
  input: PromoteInput,
  by: Pick<Principal, 'contactId' | 'access'>,
  opts: { fetch?: typeof fetch } = {},
): Promise<PromoteResult> {
  const doFetch = opts.fetch ?? fetch
  if (!s.records.kinds.has(REPOSITORY_MOVE_KIND)) s.records.kinds.define(repositoryMoveSchema)
  const project = await s.directory.projects.require(projectId)
  const local = localRepoOf(project)
  if (!local) throw new ValidationError(`${project.data.name}'s repository isn't hosted by the harness: there is nothing to move`)
  if (!(await mayPromote(s, project.id, by)))
    throw new DeniedError(
      "only admins, the project's owners and leads, and the owner of an app built from it move its repository",
    )
  if (input.host !== 'gitlab' && input.host !== 'github') throw new ValidationError('host is gitlab or github')
  if (!['private', 'internal', 'public'].includes(input.visibility))
    throw new ValidationError('visibility is private, internal or public')
  const namespace = String(input.namespace ?? '')
    .trim()
    .replace(/^\/+|\/+$/g, '')
  if (!NAMESPACE_RE.test(namespace) || namespace.includes('..'))
    throw new ValidationError('namespace is a group, organisation or user')
  const name = (input.name ?? local.slug).trim()
  if (!NAME_RE.test(name)) throw new ValidationError('name is the repository name: letters, digits, ., _ and -')

  const spec = HOST_TOKENS[input.host]
  const got = await s.secrets.resolve([...spec.secrets, spec.baseSecret], {})
  const token = spec.secrets.map((n) => got[n]).find(Boolean)
  if (!token)
    throw new ValidationError(
      `no deployment token for ${input.host}: an admin sets ${spec.secrets[0]} (global) in Settings → Secrets, with ${spec.scope}`,
    )
  const base = (got[spec.baseSecret] || spec.defaultBase).replace(/\/+$/, '')
  const created =
    input.host === 'gitlab'
      ? await createGitlabRepo(doFetch, base, token, namespace, name, input.visibility, spec.scope)
      : await createGithubRepo(doFetch, base, token, namespace, name, input.visibility, spec.scope)

  const taken = await projectByRepository(s, [created.url, created.httpUrl])
  if (taken && taken.id !== project.id)
    throw new ConflictError(`project ${taken.data.name} already has that repository`, { projectId: taken.id })
  const defaultBranch = await s.localRepos.defaultBranch(local.slug)
  const { branches } = await s.localRepos.pushAll(local.slug, created.httpUrl, {
    httpBasic: { username: input.host === 'gitlab' ? 'oauth2' : 'x-access-token', password: token },
  })
  const repositories = [...(project.data.repositories ?? [])]
  repositories[local.index] = {
    url: created.url,
    httpUrl: created.httpUrl,
    defaultBranch,
    ...(local.repo.path ? { path: local.repo.path } : {}),
    previousUrl: localRepoUrl(local.slug),
  }
  await s.directory.projects.update(project.id, { repositories }, { actor: actorOf(by.contactId) })
  await s.records.create(REPOSITORY_MOVE_KIND, {
    projectId: project.id,
    host: input.host,
    from: localRepoUrl(local.slug),
    url: created.url,
    httpUrl: created.httpUrl,
    webUrl: created.webUrl,
    visibility: input.visibility,
    branches,
    by: by.contactId,
    at: s.clock.iso(),
  })
  s.logger.info('local repository moved to a git host', {
    projectId: project.id,
    host: input.host,
    url: created.url,
    branches: branches.length,
  })
  return { projectId: project.id, ...created, branches, previousUrl: localRepoUrl(local.slug) }
}

async function call(doFetch: typeof fetch, url: string, init: RequestInit): Promise<{ status: number; body: any }> {
  let res: Response
  try {
    res = await doFetch(url, init)
  } catch (e) {
    throw new UnavailableError(`the git host could not be reached: ${e instanceof Error ? e.message : String(e)}`)
  }
  const text = await res.text()
  let body: any = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = { message: text.slice(0, 300) }
  }
  return { status: res.status, body }
}

const messageOf = (b: any) =>
  typeof b?.message === 'string'
    ? b.message
    : typeof b?.error === 'string'
      ? b.error
      : JSON.stringify(b?.message ?? b ?? '').slice(0, 300)

async function createGitlabRepo(
  doFetch: typeof fetch,
  base: string,
  token: string,
  namespace: string,
  name: string,
  visibility: RepoVisibility,
  scope: string,
): Promise<Created> {
  const headers = { 'private-token': token, 'content-type': 'application/json', accept: 'application/json' }
  const ns = await call(doFetch, `${base}/api/v4/namespaces/${encodeURIComponent(namespace)}`, { headers })
  if (ns.status === 401 || ns.status === 403) throw new DeniedError(`GitLab refused the deployment's token: it needs ${scope}`)
  if (ns.status === 404 || !ns.body?.id) throw new ValidationError(`GitLab has no group or user ${namespace} this token can see`)
  const r = await call(doFetch, `${base}/api/v4/projects`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name, path: name, namespace_id: ns.body.id, visibility, initialize_with_readme: false }),
  })
  if (r.status === 401 || r.status === 403)
    throw new DeniedError(`GitLab refused to create the repository: the deployment's token needs ${scope} (${messageOf(r.body)})`)
  if (r.status === 400 && /taken|exists/i.test(JSON.stringify(r.body)))
    throw new ConflictError(`${namespace}/${name} already exists on GitLab: pick another name`)
  if (r.status >= 300 || !r.body?.ssh_url_to_repo) throw new UnavailableError(`GitLab: ${r.status} ${messageOf(r.body)}`)
  return { url: r.body.ssh_url_to_repo, httpUrl: r.body.http_url_to_repo, webUrl: r.body.web_url ?? r.body.http_url_to_repo }
}

async function createGithubRepo(
  doFetch: typeof fetch,
  base: string,
  token: string,
  owner: string,
  name: string,
  visibility: RepoVisibility,
  scope: string,
): Promise<Created> {
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'content-type': 'application/json',
  }
  const me = await call(doFetch, `${base}/user`, { headers })
  if (me.status === 401) throw new DeniedError(`GitHub refused the deployment's token: it needs ${scope}`)
  const mine = typeof me.body?.login === 'string' && me.body.login.toLowerCase() === owner.toLowerCase()
  const body = { name, private: visibility !== 'public', ...(mine ? {} : { visibility }), auto_init: false }
  const r = await call(doFetch, mine ? `${base}/user/repos` : `${base}/orgs/${encodeURIComponent(owner)}/repos`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
  if (r.status === 401 || r.status === 403)
    throw new DeniedError(`GitHub refused to create the repository: the deployment's token needs ${scope} (${messageOf(r.body)})`)
  if (r.status === 404) throw new ValidationError(`GitHub has no organisation ${owner} this token can create repositories in`)
  if (r.status === 422 && /exists/i.test(JSON.stringify(r.body)))
    throw new ConflictError(`${owner}/${name} already exists on GitHub: pick another name`)
  if (r.status >= 300 || !r.body?.ssh_url) throw new UnavailableError(`GitHub: ${r.status} ${messageOf(r.body)}`)
  return { url: r.body.ssh_url, httpUrl: r.body.clone_url, webUrl: r.body.html_url ?? r.body.clone_url }
}
