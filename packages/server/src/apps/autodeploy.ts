import { APP_AUTO_DEPLOYED, type App, type AutoDeployResult, type AutoDeployed, type ReleaseTrigger } from '@mp/apps'
import { errorMessage, type Json } from '@mp/core'
import type { MpEvent } from '@mp/events'
import { GIT_PUSHED, type GitPushed } from '@mp/git'
import { type Alerts, contactTag } from '../alerts.ts'
import { repoKey } from '../projects/index.ts'
import type { Services } from '../services.ts'

/** The source of the events deploy on push makes (`app.deployed`, `app.deploy_failed`), about `{ system: 'app', id: <name> }`. */
export const APPS_EVENT_SOURCE = 'apps'
export const APP_SUBJECT_SYSTEM = 'app'

const SHA_RE = /^[0-9a-f]{40,64}$/i

/** The repository an app deploys from, as a repository key (`host/path`, `harness/<slug>`): its project's first one. */
async function appRepoKey(s: Pick<Services, 'directory'>, a: App): Promise<string | null> {
  if (!('repo' in a.data.source)) return null
  const repo = a.data.source.repo
  const project = await s.directory.projects.get(repo).catch(() => null)
  const url = project ? project.data.repositories?.[0]?.url : repo
  return url ? repoKey(url) : null
}

export interface BranchMoved {
  /** Whether a repository key is the repository that moved. */
  repo(key: string): boolean
  branch: string
  commit: string
  trigger: ReleaseTrigger
}

/**
 * Deploy on push (docs/spec.md "Apps"): a branch of a repository got a new commit, so every app that deploys on push
 * from it queues that commit (`Apps.autoDeploy`: one deploy at a time, the newest commit wins, never an older one).
 * Returns what each app did with it; the deploys themselves run in the background.
 */
export async function deployOnPush(
  s: Pick<Services, 'apps' | 'directory' | 'logger'>,
  moved: BranchMoved,
): Promise<{ app: string; result: AutoDeployResult }[]> {
  const out: { app: string; result: AutoDeployResult }[] = []
  if (!SHA_RE.test(moved.commit)) return out
  for (const a of await s.apps.list()) {
    if (a.data.deployBranch !== moved.branch) continue
    const key = await appRepoKey(s, a)
    if (!key || !moved.repo(key)) continue
    try {
      const result = await s.apps.autoDeploy({ appId: a.id, commit: moved.commit, trigger: moved.trigger })
      if (!result.queued) s.logger.info('not deployed on push', { app: a.data.name, commit: moved.commit, why: result.reason })
      out.push({ app: a.data.name, result })
    } catch (err) {
      s.logger.warn('deploy on push failed', { app: a.data.name, commit: moved.commit, err: errorMessage(err) })
    }
  }
  return out
}

/** An employee pushed its branch (`git.push`): apps deploying on push from that branch of that repository. */
export function deployOnGitPush(s: Pick<Services, 'apps' | 'directory' | 'logger'>, p: GitPushed) {
  const key = repoKey(p.url)
  if (!key) return Promise.resolve([])
  return deployOnPush(s, {
    repo: (k) => k === key,
    branch: p.branch,
    commit: p.sha,
    trigger: { kind: 'push', branch: p.branch, by: { kind: 'employee', id: p.employeeId } },
  })
}

/**
 * A push the git host told us about (a GitLab or GitHub `push` event): apps deploying on push from that branch of the
 * repository at that path. A deleted branch deploys nothing.
 */
export function deployOnPushEvent(s: Pick<Services, 'apps' | 'directory' | 'logger'>, event: MpEvent) {
  const d = event.data
  const github = d.source === 'integration:github'
  if (d.type !== 'push' || (!github && d.source !== 'integration:gitlab')) return Promise.resolve([])
  const p = (d.payload ?? {}) as Record<string, unknown>
  const path = String((github ? p.repo : p.project) ?? '').toLowerCase()
  const branch = typeof p.branch === 'string' ? p.branch : ''
  const after = typeof p.after === 'string' ? p.after : ''
  if (p.deleted === true || !path || !branch || !SHA_RE.test(after)) return Promise.resolve([])
  return deployOnPush(s, {
    repo: (key) => {
      const [host = '', ...rest] = key.split('/')
      return rest.join('/') === path && host.includes('github') === github
    },
    branch,
    commit: after,
    trigger: {
      kind: 'webhook',
      branch,
      ...(typeof p.actor === 'string' && p.actor ? { actor: p.actor } : {}),
      eventId: event.id,
    },
  })
}

/** A deploy on push ended: an event about the app (a maintainer's session can follow it), and the owner hears of a failure. */
export async function reportAutoDeploy(s: Services, alerts: Pick<Alerts, 'post'> | null, p: AutoDeployed) {
  if (p.skipped) return
  const app = await s.apps.get(p.appId)
  if (!app) return
  const short = p.commit.slice(0, 12)
  const how =
    p.trigger.kind === 'webhook'
      ? `a push to ${p.trigger.branch}${p.trigger.actor ? ` by ${p.trigger.actor}` : ''}`
      : `${p.trigger.kind === 'merge' ? 'a merge into' : 'a push to'} ${p.trigger.branch}`
  const type = p.ok ? 'app.deployed' : 'app.deploy_failed'
  const text = p.ok
    ? `${app.data.name}: release ${p.version} (${short}) deployed on ${how}, and serves.`
    : `${app.data.name}: release${p.version ? ` ${p.version}` : ''} (${short}) from ${how} failed${p.error ? `: ${p.error.slice(0, 300)}` : ''}. The release before keeps serving.`
  await s.events
    .ingest({
      source: APPS_EVENT_SOURCE,
      type,
      dedupeKey: `${APPS_EVENT_SOURCE}:${type}:${p.releaseId ?? `${p.appId}:${p.commit}`}`,
      subject: { system: APP_SUBJECT_SYSTEM, id: app.data.name },
      employeeId: app.data.runAs,
      payload: {
        appId: app.id,
        app: app.data.name,
        commit: p.commit,
        ok: p.ok,
        ...(p.version ? { version: p.version } : {}),
        ...(p.error ? { error: p.error.slice(0, 1000) } : {}),
        trigger: p.trigger as unknown as Json,
      },
      text,
    })
    .catch((e) => s.logger.warn('could not record a deploy on push', { appId: app.id, err: errorMessage(e) }))
  if (p.ok) return
  const tag = await contactTag(s, app.data.ownerContactId)
  await alerts
    ?.post(`app.deploy-failed:${app.id}:${p.commit}`, { condition: 'app.deploy', text, ...(tag ? { tags: [tag] } : {}) }, null)
    .catch((e) => s.logger.warn('could not post an app alert', { appId: app.id, err: errorMessage(e) }))
}

/**
 * Where the workers run: employees' pushes deploy the apps that deploy on push from that branch, and the end of each
 * deploy on push is reported. Returns the unsubscribe.
 */
export function wireAutoDeploy(s: Services, alerts: Pick<Alerts, 'post'> | null): () => void {
  const offPush = s.bus.subscribe<GitPushed>(GIT_PUSHED, (m) => {
    void deployOnGitPush(s, m.payload).catch((e) => s.logger.warn('deploy on push failed', { err: errorMessage(e) }))
  })
  const offDone = s.bus.subscribe<AutoDeployed>(APP_AUTO_DEPLOYED, (m) => {
    void reportAutoDeploy(s, alerts, m.payload).catch((e) =>
      s.logger.warn('could not report a deploy on push', { err: errorMessage(e) }),
    )
  })
  return () => {
    offPush()
    offDone()
  }
}
