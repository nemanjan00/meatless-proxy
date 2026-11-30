import { Hono } from 'hono'
import type { Services } from '../services.ts'
import {
  GITHUB_HOOK_KIND,
  GITHUB_HOOKS_TOKEN_SECRET,
  type GithubHookData,
  GITLAB_HOOK_KIND,
  type GitlabHookData,
  HOOKS_TOKEN_SECRET,
  type HookProvisioning,
} from './provisioning.ts'

/** Whether one integration is set up for an employee (its own secret, or the deployment-wide fallback). */
export interface IntegrationSetup {
  /** The token resolves, so its tools work. */
  token: boolean
  /** The webhook secret for `/webhooks/<integration>/<employee>` resolves. */
  webhookSecret: boolean
}

export interface GitlabHookStatus {
  gitlabProject: string
  repository?: string
  projectIds: string[]
  url?: string
  hookId?: number
  status: 'ok' | 'error'
  error?: string
  lastAction?: string
  lastAttemptAt: string
  lastOkAt?: string
}

export interface GithubHookStatus extends Omit<GitlabHookStatus, 'gitlabProject'> {
  githubRepo: string
}

/** How one host's webhook provisioning stands. */
export interface HookProvisioningStatus {
  enabled: boolean
  /** Why provisioning is off. */
  reason?: string
  /** Whether the provisioning token (`GITLAB_HOOKS_TOKEN`, `GITHUB_HOOKS_TOKEN`) is set deployment-wide. */
  provisioningToken: boolean
  lastRunAt: string | null
}

/** `GET /api/integrations/status` (admins). */
export interface IntegrationsStatus {
  enabled: string[]
  gitlabHooks: {
    enabled: boolean
    /** Why provisioning is off. */
    reason?: string
    /** Whether `GITLAB_HOOKS_TOKEN` (the provisioning token) is set deployment-wide. */
    provisioningToken: boolean
    lastRunAt: string | null
  }
  employees: {
    id: string
    name: string
    integrations: Record<string, IntegrationSetup>
    gitlabHooks: GitlabHookStatus[]
    githubHooks: GithubHookStatus[]
  }[]
  githubHooks: HookProvisioningStatus
}

/** A hook record as the status shows it. */
const hookStatus = (d: GitlabHookData | GithubHookData) => ({
  projectIds: d.projectIds ?? [],
  status: d.status,
  lastAttemptAt: d.lastAttemptAt,
  ...(d.repository ? { repository: d.repository } : {}),
  ...(d.url ? { url: d.url } : {}),
  ...(d.hookId !== undefined ? { hookId: d.hookId } : {}),
  ...(d.error ? { error: d.error } : {}),
  ...(d.lastAction ? { lastAction: d.lastAction } : {}),
  ...(d.lastOkAt ? { lastOkAt: d.lastOkAt } : {}),
})

/** Builds the status from secret metadata (values are never read) and the `gitlab_hook` and `github_hook` records. */
export async function integrationsStatus(
  s: Services,
  provisioning: HookProvisioning | null,
  githubProvisioning: HookProvisioning | null = null,
): Promise<IntegrationsStatus> {
  const specs = Object.values(s.integrations?.specs ?? {})
  const metas = await s.secrets.list()
  const has = (name: string, employeeId: string) =>
    metas.some(
      (m) => m.name === name && (m.scope.type === 'global' || (m.scope.type === 'employee' && m.scope.id === employeeId)),
    )
  const hooks = s.records.kinds.has(GITLAB_HOOK_KIND) ? (await s.records.query<GitlabHookData>(GITLAB_HOOK_KIND, {})).items : []
  const ghHooks = s.records.kinds.has(GITHUB_HOOK_KIND) ? (await s.records.query<GithubHookData>(GITHUB_HOOK_KIND, {})).items : []
  const employees = (await s.directory.employees.list()).items.map((e) => ({
    id: e.id,
    name: e.data.name,
    integrations: Object.fromEntries(
      specs.map((spec) => [spec.name, { token: has(spec.tokenSecret, e.id), webhookSecret: has(spec.webhookSecret, e.id) }]),
    ),
    gitlabHooks: hooks
      .filter((h) => h.data.employeeId === e.id)
      .sort((a, b) => a.data.gitlabProject.localeCompare(b.data.gitlabProject))
      .map((h) => ({ gitlabProject: h.data.gitlabProject, ...hookStatus(h.data) })),
    githubHooks: ghHooks
      .filter((h) => h.data.employeeId === e.id)
      .sort((a, b) => a.data.githubRepo.localeCompare(b.data.githubRepo))
      .map((h) => ({ githubRepo: h.data.githubRepo, ...hookStatus(h.data) })),
  }))
  return {
    enabled: specs.map((x) => x.name),
    gitlabHooks: {
      enabled: !!provisioning?.enabled,
      ...(provisioning
        ? provisioning.reason
          ? { reason: provisioning.reason }
          : {}
        : { reason: 'the GitLab integration is disabled (INTEGRATIONS)' }),
      provisioningToken: metas.some((m) => m.name === HOOKS_TOKEN_SECRET && m.scope.type === 'global'),
      lastRunAt: provisioning?.lastRunAt() ?? null,
    },
    githubHooks: {
      enabled: !!githubProvisioning?.enabled,
      ...(githubProvisioning
        ? githubProvisioning.reason
          ? { reason: githubProvisioning.reason }
          : {}
        : { reason: 'the GitHub integration is disabled (INTEGRATIONS)' }),
      provisioningToken: metas.some((m) => m.name === GITHUB_HOOKS_TOKEN_SECRET && m.scope.type === 'global'),
      lastRunAt: githubProvisioning?.lastRunAt() ?? null,
    },
    employees,
  }
}

/** `GET /api/integrations/status`: admins only (see `GUARD_RULES`). */
export function integrationStatusRoutes(
  s: Services,
  provisioning: () => HookProvisioning | null,
  githubProvisioning: () => HookProvisioning | null = () => null,
): Hono {
  const app = new Hono()
  app.get('/api/integrations/status', async (c) => c.json(await integrationsStatus(s, provisioning(), githubProvisioning())))
  return app
}
