import type { Json, SetupStep } from '@mp/api'
import { ConflictError, DeniedError, errorMessage, UnavailableError, ValidationError } from '@mp/core'
import { apiUrlOf } from '@mp/integration-github'
import { GITHUB_HOOK_KIND, type GithubHookData } from '../integrations/provisioning.ts'
import { sshFingerprint } from '../ssh.ts'
import {
  addHandle,
  addTrigger,
  ago,
  http,
  type HttpResult,
  type IntegrationSetupModule,
  redact,
  routingStep,
  type SetupContext,
  secretState,
  step,
  webhookUrl,
} from './common.ts'
import { keyTitle, TOKEN_EXPIRY_WARN_DAYS } from './gitlab.ts'
import { addGitlabProjects, harnessProjectsByRepo } from './gitlab-projects.ts'
import type { GitlabProject } from './gitlab.ts'

export const GITHUB_DEFAULT_URL = 'https://github.com'
/** Repositories whose default branch protection is checked (the most recently pushed first). */
export const MAX_CHECKED_REPOS = 20
/** Repositories listed by the check. */
export const LISTED_REPOS = 50

/** The instance: an employee (or global) `GITHUB_BASE_URL` secret, else the deployment's, else github.com. */
export function githubBase(ctx: SetupContext): { url: string; source: 'secret' | 'config' | 'default' } {
  const secret = ctx.values.GITHUB_BASE_URL?.trim()
  if (secret) return { url: secret.replace(/\/+$/, ''), source: 'secret' }
  const config = ctx.deps.baseUrls.github ?? ctx.s.config.GITHUB_BASE_URL
  if (config) return { url: config.replace(/\/+$/, ''), source: 'config' }
  return { url: GITHUB_DEFAULT_URL, source: 'default' }
}

interface GithubUser {
  id: number
  login: string
  name?: string | null
  avatar_url?: string
  html_url?: string
  type?: string
  site_admin?: boolean
}

interface GithubKey {
  id: number
  title?: string
  key: string
}

export interface GithubRepo {
  id: number
  name: string
  full_name: string
  description?: string | null
  html_url?: string
  clone_url?: string
  ssh_url?: string
  default_branch?: string
  archived?: boolean
  permissions?: { admin?: boolean; maintain?: boolean; push?: boolean; pull?: boolean }
}

/** One GitHub REST call as the token's account. Rate limits and 5xx become `UnavailableError`. */
export async function githubApi(
  ctx: SetupContext,
  token: string,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<HttpResult> {
  const r = await http(ctx.deps, `${apiUrlOf(githubBase(ctx).url)}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  })
  if (r.status === 429 || (r.status === 403 && r.headers.get('x-ratelimit-remaining') === '0'))
    throw new UnavailableError('GitHub is rate limiting the harness; try again in a minute')
  if (r.status >= 500) throw new UnavailableError(`GitHub answered ${path.split('?')[0]} with HTTP ${r.status}`)
  return r
}

async function currentUser(ctx: SetupContext, token: string): Promise<{ user: GithubUser; r: HttpResult } | { status: number }> {
  const r = await githubApi(ctx, token, '/user')
  if (r.ok && r.json?.login) return { user: r.json as GithubUser, r }
  return { status: r.status }
}

/** A classic token's scopes (`X-OAuth-Scopes`); null for a fine-grained token, which has permissions instead. */
const scopesOf = (r: HttpResult) => {
  const v = r.headers.get('x-oauth-scopes')
  return v === null
    ? null
    : v
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean)
}

/** When the token expires (`GitHub-Authentication-Token-Expiration`), or null. */
const expiryOf = (r: HttpResult) => {
  const v = r.headers.get('github-authentication-token-expiration')
  if (!v) return null
  const t = Date.parse(v.replace(' UTC', 'Z').replace(' ', 'T'))
  return Number.isNaN(t) ? null : new Date(t).toISOString().slice(0, 10)
}

const days = (iso: string, now: number) => Math.floor((Date.parse(`${iso}T00:00:00Z`) - now) / 86_400_000)

async function listKeys(ctx: SetupContext, token: string): Promise<GithubKey[]> {
  const r = await githubApi(ctx, token, '/user/keys?per_page=100')
  if (!r.ok) throw new UnavailableError(`GitHub answered GET /user/keys with HTTP ${r.status}`)
  return (r.json ?? []) as GithubKey[]
}

/** A GitHub repository in the shape the project import shares with GitLab's. */
export const asImport = (r: GithubRepo): GitlabProject => ({
  id: r.id,
  name: r.name,
  path_with_namespace: r.full_name,
  ...(r.description ? { description: r.description } : {}),
  ...(r.html_url ? { web_url: r.html_url } : {}),
  ...(r.clone_url ? { http_url_to_repo: r.clone_url } : {}),
  ...(r.ssh_url ? { ssh_url_to_repo: r.ssh_url } : {}),
  ...(r.default_branch ? { default_branch: r.default_branch } : {}),
})

/** The warning for a role that could change branch protection or merge, or null. */
export function adminWarning(ctx: SetupContext, r: GithubRepo): string | null {
  if (!r.permissions?.admin && !r.permissions?.maintain) return null
  const role = r.permissions.admin ? 'Admin' : 'Maintain'
  return ctx.values.GITHUB_HOOKS_TOKEN
    ? `${role}: it could change branch protection or merge. Set it to Write: webhooks use the provisioning token.`
    : `${role}: it could change branch protection or merge. Add a webhook provisioning token, then set this account to Write.`
}

/** GitHub's guided setup: instance, machine user, token, SSH key, repositories, webhooks, routing. */
export const githubSetup: IntegrationSetupModule = {
  name: 'github',
  label: 'GitHub',
  tokenSecret: 'GITHUB_TOKEN',
  secrets: [
    { name: 'GITHUB_TOKEN', label: 'Personal access token (fine-grained, or classic with repo)', placeholder: 'github_pat_…' },
    { name: 'GITHUB_BASE_URL', label: 'Instance URL (GitHub Enterprise Server only)', placeholder: GITHUB_DEFAULT_URL },
    {
      name: 'GITHUB_HOOKS_TOKEN',
      label: 'Webhook provisioning token (admin on the repositories; used only to register webhooks)',
      placeholder: 'github_pat_…',
    },
  ],

  async check(ctx) {
    const id = ctx.employee.id
    const now = ctx.s.clock.now()
    const base = githubBase(ctx)
    const token = ctx.values.GITHUB_TOKEN
    const tokenState = secretState(ctx.metas, 'GITHUB_TOKEN', id)
    const steps: SetupStep[] = []

    steps.push(
      step(
        'instance',
        'GitHub instance',
        'done',
        base.source === 'default'
          ? 'github.com. For GitHub Enterprise Server, set its URL below or GITHUB_BASE_URL on the server.'
          : `${base.url} (from ${base.source === 'secret' ? 'the GITHUB_BASE_URL secret' : 'the server’s GITHUB_BASE_URL'}).`,
        { baseUrl: base.url, source: base.source, signupUrl: `${base.url}/signup` },
      ),
    )

    let user: GithubUser | null = null
    if (!token) {
      steps.push(
        step(
          'account',
          'A machine user for the employee',
          'todo',
          'Create a GitHub account for the employee, then paste its token below.',
        ),
      )
      steps.push(step('token', 'Paste its access token', 'todo', 'A fine-grained personal access token of the account.'))
    } else {
      try {
        const u = await currentUser(ctx, token)
        if ('status' in u) {
          steps.push(step('account', 'A machine user for the employee', 'todo', 'Needs a working token.'))
          steps.push(
            step(
              'token',
              'Paste its access token',
              'error',
              u.status === 401
                ? 'GitHub rejected the token: it was revoked, expired or mistyped.'
                : `GitHub answered /user with HTTP ${u.status}.`,
            ),
          )
        } else {
          user = u.user
          steps.push(
            step(
              'account',
              'A machine user for the employee',
              user.site_admin ? 'warning' : 'done',
              `@${user.login}.${user.site_admin ? ' The account is a site administrator: give the employee an account without admin rights.' : ''}`,
              { login: user.login, name: user.name ?? null, avatarUrl: user.avatar_url ?? null, webUrl: user.html_url ?? null },
            ),
          )
          const scopes = scopesOf(u.r)
          const expires = expiryOf(u.r)
          const problems: string[] = []
          let status: SetupStep['status'] = 'done'
          if (scopes && !scopes.includes('repo')) {
            problems.push(
              `The classic token lacks the repo scope (it has ${scopes.join(', ') || 'none'}): make a new one with repo.`,
            )
            status = 'error'
          }
          const left = expires ? days(expires, now) : null
          if (left !== null && left < TOKEN_EXPIRY_WARN_DAYS) {
            problems.push(
              left < 0
                ? 'The token has expired.'
                : `The token expires in ${left} day${left === 1 ? '' : 's'} (${expires}): rotate it.`,
            )
            if (status === 'done') status = left < 0 ? 'error' : 'warning'
          }
          if (!tokenState.own) {
            problems.push('It uses the deployment-wide token: paste this employee’s own, so its work shows as its own account.')
            if (status === 'done') status = 'warning'
          }
          steps.push(
            step(
              'token',
              'Paste its access token',
              status,
              problems.length
                ? problems.join(' ')
                : `Works${scopes ? `, a classic token with ${scopes.join(', ')}` : ', a fine-grained token'}${expires ? `; expires ${expires}` : ''}.`,
              {
                scopes: (scopes ?? null) as Json,
                fineGrained: scopes === null,
                expiresAt: expires,
                ...(left !== null ? { daysLeft: left } : {}),
              },
            ),
          )
        }
      } catch (err) {
        steps.push(step('account', 'A machine user for the employee', 'todo', 'Needs a working token.'))
        steps.push(
          step('token', 'Paste its access token', 'warning', redact(ctx, `Couldn't check the token: ${errorMessage(err)}`)),
        )
      }
    }

    // The employee's SSH key on the account.
    const publicKey = typeof ctx.employee.data.sshPublicKey === 'string' ? ctx.employee.data.sshPublicKey : null
    const fingerprint = publicKey ? sshFingerprint(publicKey) : null
    const keyData = { publicKey, fingerprint, title: keyTitle(ctx.handle), keysUrl: `${base.url}/settings/keys` }
    if (!publicKey)
      steps.push(step('ssh-key', 'Add its SSH key', 'error', 'The employee has no SSH key yet: rotate it to make one.', keyData))
    else if (!user || !token)
      steps.push(step('ssh-key', 'Add its SSH key', 'todo', 'Needs a working token, or add the key by hand.', keyData))
    else {
      try {
        const keys = await listKeys(ctx, token)
        const found = keys.find((k) => sshFingerprint(k.key) === fingerprint)
        steps.push(
          found
            ? step('ssh-key', 'Add its SSH key', 'done', `On @${user.login} as “${found.title ?? 'untitled'}”.`, {
                ...keyData,
                keyId: found.id,
              })
            : step(
                'ssh-key',
                'Add its SSH key',
                'todo',
                `Not on @${user.login} yet. Add it, so the employee can push over SSH.`,
                keyData,
              ),
        )
      } catch (err) {
        steps.push(
          step(
            'ssh-key',
            'Add its SSH key',
            'warning',
            redact(
              ctx,
              `Couldn't list the account's keys (${errorMessage(err)}): a fine-grained token needs the “Git SSH keys” permission; or add the key by hand.`,
            ),
            keyData,
          ),
        )
      }
    }

    // Repositories, roles and protected default branches.
    if (!user || !token) steps.push(step('repositories', 'Give it access to repositories', 'todo', 'Needs a working token.'))
    else {
      try {
        const r = await githubApi(
          ctx,
          token,
          `/user/repos?per_page=${LISTED_REPOS}&sort=pushed&affiliation=owner,collaborator,organization_member`,
        )
        if (!r.ok) throw new UnavailableError(`GitHub answered GET /user/repos with HTTP ${r.status}`)
        const repos = ((r.json ?? []) as GithubRepo[]).filter((x) => !x.archived)
        const known = await harnessProjectsByRepo(ctx)
        const checked = await Promise.all(
          repos.map(async (repo, i) => {
            const warnings: string[] = []
            const admin = adminWarning(ctx, repo)
            if (admin) warnings.push(admin)
            if (!repo.permissions?.push) warnings.push('Read only: it can’t push branches here. Give it the Write role.')
            let protectedDefault: boolean | null = null
            if (repo.default_branch && i < MAX_CHECKED_REPOS) {
              const b = await githubApi(
                ctx,
                token,
                `/repos/${repo.full_name.split('/').map(encodeURIComponent).join('/')}/branches/${encodeURIComponent(repo.default_branch)}`,
              ).catch(() => null)
              if (b?.ok) {
                protectedDefault = !!b.json?.protected
                if (!protectedDefault)
                  warnings.push(`${repo.default_branch} isn’t protected: add a rule or ruleset so only people can merge.`)
              }
            }
            return {
              id: repo.full_name,
              path: repo.full_name,
              webUrl: repo.html_url ?? null,
              added: known(asImport(repo)),
              role: repo.permissions?.admin
                ? 'Admin'
                : repo.permissions?.maintain
                  ? 'Maintain'
                  : repo.permissions?.push
                    ? 'Write'
                    : 'Read',
              defaultBranch: repo.default_branch ?? null,
              protected: protectedDefault,
              warnings,
            }
          }),
        )
        const warned = checked.filter((x) => x.warnings.length)
        const notAdded = checked.filter((x) => !x.added?.linked).length
        const addNote = notAdded
          ? ` ${notAdded} ${notAdded === 1 ? 'isn’t' : 'aren’t'} a harness project of the employee yet: add ${notAdded === 1 ? 'it' : 'them'} so it knows it works on ${notAdded === 1 ? 'it' : 'them'}.`
          : ''
        steps.push(
          step(
            'repositories',
            'Give it access to repositories',
            !checked.length ? 'todo' : warned.length ? 'warning' : 'done',
            !checked.length
              ? `@${user.login} can’t reach any repository. Add it with the Write role to the repositories it works on.`
              : warned.length
                ? `${warned.length} of ${checked.length} repositor${checked.length === 1 ? 'y needs' : 'ies need'} attention.${addNote}`
                : `Write on ${checked.length} repositor${checked.length === 1 ? 'y' : 'ies'}, with protected default branches.${addNote}`,
            { repositories: checked as unknown as Json, notAdded },
          ),
        )
      } catch (err) {
        steps.push(
          step(
            'repositories',
            'Give it access to repositories',
            'warning',
            redact(ctx, `Couldn't list its repositories: ${errorMessage(err)}`),
          ),
        )
      }
    }

    // Webhooks: registered by the harness, and when they last arrived.
    const provisioning = ctx.deps.githubProvisioning()
    const hooks = ctx.s.records.kinds.has(GITHUB_HOOK_KIND)
      ? (await ctx.s.records.query<GithubHookData>(GITHUB_HOOK_KIND, { where: { employeeId: id }, limit: 200 })).items
      : []
    const activity = await ctx.deps.activity.get(id, 'github')
    const hookRows = hooks
      .map((h) => ({
        project: h.data.githubRepo,
        status: h.data.status,
        error: h.data.error ?? null,
        url: h.data.url ?? null,
        lastOkAt: h.data.lastOkAt ?? null,
        lastReceivedAt: activity?.projects?.[h.data.githubRepo] ?? null,
      }))
      .sort((a, b) => a.project.localeCompare(b.project))
    const failed = hookRows.filter((h) => h.status === 'error')
    const hookData = {
      url: webhookUrl(ctx, 'github'),
      hooks: hookRows as unknown as Json,
      provisioning: !!provisioning?.enabled,
      reason: provisioning ? (provisioning.reason ?? null) : 'the GitHub integration is disabled',
      lastReceivedAt: activity?.lastAt ?? null,
    }
    if (failed.length)
      steps.push(
        step(
          'webhooks',
          'Webhooks',
          'warning',
          /needs admin/.test(failed[0]!.error ?? '')
            ? `${failed.length} webhook${failed.length === 1 ? '' : 's'} couldn’t be registered: registering a webhook needs admin on the repository. Add a webhook provisioning token below (an admin’s fine-grained token with Webhooks: read and write), and keep this account at Write.`
            : `${failed.length} webhook${failed.length === 1 ? '' : 's'} couldn’t be registered: ${failed[0]!.error ?? 'unknown error'}`,
          hookData,
        ),
      )
    else if (activity)
      steps.push(step('webhooks', 'Webhooks', 'done', `The last event arrived ${ago(activity.lastAt, now)}.`, hookData))
    else if (hookRows.length)
      steps.push(
        step(
          'webhooks',
          'Webhooks',
          'todo',
          `Registered on ${hookRows.length} repositor${hookRows.length === 1 ? 'y' : 'ies'}; no event has arrived yet.`,
          hookData,
        ),
      )
    else
      steps.push(
        step(
          'webhooks',
          'Webhooks',
          'todo',
          !provisioning?.enabled
            ? `The harness registers them itself, but can’t now: ${hookData.reason ?? 'provisioning is off'}.`
            : 'The harness registers them on every GitHub repository of the projects the employee is on. Add a repository as one of its projects.',
          hookData,
        ),
      )

    steps.push(
      await routingStep(
        ctx,
        'github',
        'GitHub',
        'The recommended trigger sends open issues assigned to it to the router context.',
      ),
    )
    return steps
  },

  async validate(ctx, given) {
    if (given.GITHUB_BASE_URL !== undefined) {
      let u: URL
      try {
        u = new URL(given.GITHUB_BASE_URL.trim())
      } catch {
        throw new ValidationError('The instance URL must be a URL, like https://github.example.com')
      }
      if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new ValidationError('The instance URL must be http(s)')
    }
    if (given.GITHUB_HOOKS_TOKEN !== undefined) {
      let h: Awaited<ReturnType<typeof currentUser>>
      try {
        h = await currentUser(ctx, given.GITHUB_HOOKS_TOKEN)
      } catch (err) {
        return { message: redact(ctx, `Saved, but GitHub couldn't be reached to check it: ${errorMessage(err)}`) }
      }
      if ('status' in h)
        throw new ValidationError(
          h.status === 401
            ? 'GitHub rejected the provisioning token (401). It was not saved.'
            : `GitHub answered /user with HTTP ${h.status}. The provisioning token was not saved.`,
        )
      if (given.GITHUB_TOKEN === undefined)
        return {
          message: `Provisioning token saved (@${h.user.login}). Webhooks are registered with it; keep the employee's own account at Write.`,
          after: async () => {
            ctx.deps.githubProvisioning()?.schedule(ctx.employee.id)
            return undefined
          },
        }
    }
    const token = ctx.values.GITHUB_TOKEN
    if (!token) return { message: 'Instance URL saved.' }
    let u: Awaited<ReturnType<typeof currentUser>>
    try {
      u = await currentUser(ctx, token)
    } catch (err) {
      if (given.GITHUB_TOKEN === undefined) return { message: 'Instance URL saved.' }
      return { message: redact(ctx, `Saved, but GitHub couldn't be reached to check it: ${errorMessage(err)}`) }
    }
    if ('status' in u) {
      if (given.GITHUB_TOKEN === undefined)
        throw new ValidationError(`The token doesn’t work on ${githubBase(ctx).url} (HTTP ${u.status}). Nothing was saved.`)
      throw new ValidationError(
        u.status === 401
          ? 'GitHub rejected the token (401). It was not saved.'
          : `GitHub answered /user with HTTP ${u.status}. The token was not saved.`,
      )
    }
    const scopes = scopesOf(u.r)
    if (scopes && !scopes.includes('repo'))
      throw new ValidationError(
        `The classic token needs the repo scope (it has ${scopes.join(', ') || 'none'}). It was not saved.`,
      )
    const user = u.user
    return {
      message: `Connected as @${user.login}.`,
      after: async () => {
        const note = await addHandle(ctx, 'github', user.login)
        ctx.deps.githubProvisioning()?.schedule(ctx.employee.id)
        return note
      },
    }
  },

  actions: {
    async 'add-ssh-key'(ctx) {
      const token = ctx.values.GITHUB_TOKEN
      if (!token) throw new ValidationError('Paste the account’s token first.')
      const publicKey = typeof ctx.employee.data.sshPublicKey === 'string' ? ctx.employee.data.sshPublicKey : null
      const fingerprint = publicKey ? sshFingerprint(publicKey) : null
      if (!publicKey || !fingerprint) throw new ValidationError('The employee has no SSH key: rotate it to make one.')
      const u = await currentUser(ctx, token)
      if ('status' in u) throw new ValidationError(`GitHub rejected the token (HTTP ${u.status}).`)
      const title = keyTitle(ctx.handle)
      const keys = await listKeys(ctx, token)
      const stale = keys.filter((k) => k.title === title && sshFingerprint(k.key) !== fingerprint)
      const removeStale = async () => {
        for (const k of stale) await githubApi(ctx, token, `/user/keys/${k.id}`, { method: 'DELETE' }).catch(() => null)
        return stale.length ? ` Removed the old key “${stale[0]!.title}”.` : ''
      }
      if (keys.some((k) => sshFingerprint(k.key) === fingerprint))
        return `The key is already on @${u.user.login}.${await removeStale()}`
      const r = await githubApi(ctx, token, '/user/keys', { method: 'POST', body: { title, key: publicKey.trim() } })
      if (r.status === 201 || r.ok) return `Added the key to @${u.user.login} as “${title}”.${await removeStale()}`
      const message = JSON.stringify(r.json?.errors ?? r.json?.message ?? '')
      if (r.status === 422 && /already in use/i.test(message))
        throw new ConflictError(
          'GitHub says this key is already in use on another account. Remove it there (or rotate this employee’s key), then add it again.',
        )
      if (r.status === 401 || r.status === 403 || r.status === 404)
        throw new DeniedError(
          `GitHub refused to add the key (HTTP ${r.status}): the token needs the “Git SSH keys” permission (classic: write:public_key), or add it by hand.`,
        )
      throw new UnavailableError(redact(ctx, `GitHub couldn’t add the key (HTTP ${r.status}${message ? `: ${message}` : ''}).`))
    },

    /** `{ projects: ["owner/repo"] }`: each becomes a harness project with the employee as a member (idempotent). */
    async 'add-projects'(ctx, input) {
      const token = ctx.values.GITHUB_TOKEN
      if (!token) throw new ValidationError('Paste the account’s token first.')
      const names = input.projects
      if (!Array.isArray(names) || !names.length || names.some((x) => typeof x !== 'string' || !/^[^/\s]+\/[^/\s]+$/.test(x)))
        throw new ValidationError('Pick the GitHub repositories to add, as owner/name.')
      const fetchRepo = async (name: number | string) => {
        const r = await githubApi(ctx, token, `/repos/${String(name).split('/').map(encodeURIComponent).join('/')}`)
        if (r.status === 404 || r.status === 403) return null
        if (!r.ok) throw new UnavailableError(`GitHub answered GET /repos/${name} with HTTP ${r.status}`)
        return asImport(r.json as GithubRepo)
      }
      return addGitlabProjects(ctx, fetchRepo, names as string[])
    },

    async 'register-webhooks'(ctx) {
      const p = ctx.deps.githubProvisioning()
      if (!p) throw new ValidationError('The GitHub integration is disabled.')
      if (!p.enabled) throw new ValidationError(`Webhooks can’t be registered: ${p.reason ?? 'provisioning is off'}.`)
      const r = await p.run(ctx.employee.id)
      const failed = r.hooks.filter((h) => h.data.status === 'error')
      if (r.outcome === 'not_set_up')
        return `Nothing to register: ${r.reason ?? 'the employee has no GitHub token or repositories'}.`
      if (r.outcome === 'failed' || failed.length)
        return `Registered ${r.hooks.length - failed.length} of ${r.hooks.length} webhooks${r.reason ? `: ${r.reason}` : ''}.`
      return `Webhooks are in place on ${r.hooks.length} repositor${r.hooks.length === 1 ? 'y' : 'ies'}.`
    },

    async 'add-trigger'(ctx) {
      const token = ctx.values.GITHUB_TOKEN
      if (!token) throw new ValidationError('Paste the account’s token first: the trigger matches issues assigned to its login.')
      const u = await currentUser(ctx, token)
      if ('status' in u) throw new ValidationError(`GitHub rejected the token (HTTP ${u.status}).`)
      return addTrigger(ctx, 'github', {
        name: `GitHub: issues assigned to @${u.user.login}`,
        match: {
          source: 'integration:github',
          type: 'issue.*',
          filter: { 'payload.assignees': u.user.login, 'payload.state': 'open' },
        },
        target: { type: 'router' },
        fork: false,
        mode: 'ephemeral',
      })
    },
  },

  available(steps, ctx) {
    const out: string[] = []
    const status = (id: string) => steps.find((s) => s.id === id)?.status
    const tokenOk = status('token') === 'done' || status('token') === 'warning'
    if (tokenOk && status('ssh-key') !== 'done') out.push('add-ssh-key')
    const repos = steps.find((x) => x.id === 'repositories')?.data?.repositories
    if (ctx.values.GITHUB_TOKEN && Array.isArray(repos) && repos.length) out.push('add-projects')
    if (ctx.deps.githubProvisioning()?.enabled && ctx.values.GITHUB_TOKEN) out.push('register-webhooks')
    if (status('routing') !== 'done' && ctx.values.GITHUB_TOKEN) out.push('add-trigger')
    return out
  },
}
