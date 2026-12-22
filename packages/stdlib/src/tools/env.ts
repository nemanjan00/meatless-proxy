import { createHash } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { errorMessage, type Json } from '@mp/core'
import { SKILLS_DIR } from '@mp/files'
import { type CaptureStep, invalidAppPath, parseCaptureSteps, parseFps, parseViewport } from '@mp/screenshots'
import { createRedactor } from '@mp/secrets'
import {
  DESKTOP_DISPLAY,
  START_DIR,
  egressEntryCovered,
  invalidExpose,
  invalidStart,
  launchStart,
  reviveStart,
  startLogs,
  type ContainerRuntime,
  type EnvSpec,
} from '@mp/containers'
import type { Session } from '@mp/sessions'
import type { ToolContext, ToolHandler } from '@mp/tools'
import { DEFAULT_ENV_PROFILES, describeProfiles, envProfile } from '../env-profiles.ts'
import {
  ENV_UP_TIMEOUT_MS,
  EXEC_MAX_TIMEOUT_S,
  envOf,
  fail,
  ok,
  str,
  TOOL_TIMEOUT_GRACE_MS,
  worktreesOf,
  type Kit,
  type WorktreeMeta,
} from '../kit.ts'
import { nodeWorktreeFs } from '../worktree-fs.ts'

/** One repository in an environment: a checkout of the session (writable, on its branch) or a read-only worktree of a ref. */
interface RepoMount {
  key: string
  projectId: string
  url: string
  hostPath: string
  /** /repos/<name>. */
  containerPath: string
  /** A checkout: the session's own branch. */
  branch?: string
  /** A read-only worktree: the ref asked for, and the commit it is at. */
  ref?: string
  sha?: string
  writable: boolean
}

/** Where each repository is in an environment: /repos/<repository name>, made unique (a ref's copy gets `<name>@<ref>`). */
function nameRepoMounts(list: Omit<RepoMount, 'containerPath'>[]): RepoMount[] {
  const used = new Set<string>()
  const clean = (x: string) => x.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+/, '')
  return list.map((m) => {
    const base = clean(m.key.split('/').pop() || '') || 'repo'
    const first = used.has(base) && m.ref ? `${base}@${clean(m.ref) || 'ref'}` : base
    let name = first
    for (let n = 2; used.has(name); n++) name = `${first}-${n}`
    used.add(name)
    return { ...m, containerPath: `/repos/${name}` }
  })
}

/** What env.up lists for each repository of an environment. */
const repoView = (m: { containerPath: string; key: string; branch?: string; ref?: string; sha?: string; writable: boolean }) => ({
  path: m.containerPath,
  key: m.key,
  ...(m.branch ? { branch: m.branch } : {}),
  ...(m.ref ? { ref: m.ref, ...(m.sha ? { sha: m.sha.slice(0, 12) } : {}) } : {}),
  writable: m.writable,
})

/**
 * Lets git inside the container read a checkout whose metadata is owned by another user (the harness):
 * without it every git command there fails with "dubious ownership".
 */
const GIT_SAFE_ENV = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '*' }

/** env.up started without a repository: a later checkout means a restart, so say it before the work starts. */
export const NO_REPOS_NOTE =
  "No repository is mounted: there is no /workspace or /repos. Mounts can't be added while it runs, so if the work needs a project's code or docs, call env.up { restart: true, repos: [<project id>] } now, before installing anything."

/** One entry of env.up `repos`: a project id or a checkout's key, or `{ project, ref?, repo?, primary? }`. */
interface RepoRequest {
  target: string
  ref?: string
  repoIndex?: number
  primary: boolean
}

export function parseRepoRequests(v: unknown): RepoRequest[] | string {
  if (!Array.isArray(v)) return 'repos must be a list of project ids, checkout keys or { project, ref } objects'
  const out: RepoRequest[] = []
  for (const item of v as unknown[]) {
    if (typeof item === 'string' && item.trim()) out.push({ target: item.trim(), primary: false })
    else if (item && typeof item === 'object') {
      const o = item as Record<string, unknown>
      const target = [o.project, o.projectId, o.key].find((x): x is string => typeof x === 'string' && !!x.trim())
      if (!target) return 'each entry of repos needs project (a project id or a checkout key)'
      if (o.ref !== undefined && (typeof o.ref !== 'string' || !o.ref.trim() || o.ref.trim().startsWith('-')))
        return `not a ref: ${JSON.stringify(o.ref)}`
      if (o.repo !== undefined && !(Number.isInteger(o.repo) && (o.repo as number) >= 0))
        return 'repo must be an index into the project repositories'
      out.push({
        target: target.trim(),
        ...(typeof o.ref === 'string' ? { ref: o.ref.trim() } : {}),
        ...(typeof o.repo === 'number' ? { repoIndex: o.repo } : {}),
        primary: o.primary === true,
      })
    } else return 'repos must be a list of project ids, checkout keys or { project, ref } objects'
  }
  if (!out.length)
    return 'repos is empty: leave it out to bring up every checkout of this session (none if it has none), or name the projects to mount'
  if (out.filter((r) => r.primary).length > 1) return 'only one entry of repos can be primary'
  return out
}

/** Where the employee's own files are in an environment (when the deployment keeps them on disk). */
export const FILES_MOUNT = '/files'
const FILES_NOTE =
  '/files in an environment is your filesystem root (/files/a.zip is /a.zip for fs.* and chat attachments): copy a build output there to attach it or fs.share it.'

/** Told with every environment: what it holds, and what it doesn't. */
const ENV_NOTE =
  "A checkout is at /workspace and every repository of the environment at /repos/<name> (repos says which: your checkouts are writable, a ref's copy is read-only). Read-only git works inside (git log, show, diff, grep, status, branch -a): the history is mounted read-only. Commit and push only with the git.* tools: git commit inside fails."

/** The most kept-alive environments one employee may have running, unless the deployment says (`ENV_KEEP_ALIVE_MAX`). */
export const DEFAULT_KEEP_ALIVE_MAX = 3

/** Told with every environment: what survives, and how to keep an app running for people. */
export const PERSIST_NOTE =
  'What survives env.down, a restart or the idle stop: the repositories (commit and push with git.*) and /files. Everything else is lost: packages installed outside them, files elsewhere, running processes. For an app people use beyond this session, keep its code in /files/apps/<name> (or a repository) and deploy it with apps.deploy: a stable address, releases, a disk that lasts, and it sleeps when idle. start (supervised: restarted when it crashes and after every restart) and keepAlive: true keep the processes of this environment up while you work.'
/** The same, for an environment without the employee's files (they aren't on disk here). */
export const PERSIST_NOTE_NO_FILES =
  'What survives env.down, a restart or the idle stop: only the repositories (commit and push with git.*). Everything else is lost: packages installed, other files, running processes. For an app people use beyond this session, keep its code in a repository and deploy it with apps.deploy: a stable address, releases, and it sleeps when idle. start (supervised: restarted when it crashes and after every restart) and keepAlive: true keep the processes of this environment up while you work.'

/** Where files shared with the employee are in an environment: `/shared/<owner>/<path>`. */
export const SHARED_MOUNT = '/shared'
/** Where the skill tree is in an environment, read-only: the same path as for the fs tools and code.run. */
export const SKILLS_MOUNT = SKILLS_DIR
const SKILLS_NOTE = `${SKILLS_DIR} holds the company's skills, read-only (skills.load names a skill's folder).`

/** Added to env.up's note when the environment has no network. */
const NO_NETWORK_NOTE = 'It has no network: nothing can be installed, so pick an image that already has the tools you need.'
/** Added when it has one. */
const NETWORK_NOTE =
  'It has network: install what the work needs (npm install, pip install), tools outside the checkout (e.g. in /tmp).'

import { DIRECT_NOTE, PROXY_NOTE, directNetworkName, networkFor, type NetworkDecision } from '../network.ts'
import { mirrorKey } from '@mp/git'
import { checkoutRepo, refWorktree, worktreeFor } from './git.ts'

/**
 * Longest environment name. The runtime prefixes it (`mp-`) and suffixes container and network
 * names (`-proxy`, `-egress`, `-<service>`), which keeps them under Docker's 63 characters.
 */
export const MAX_ENV_NAME = 40

const cleanSlug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')

/**
 * `<employee slug>-<session slug>`, reduced to `[a-z0-9-]`. Longer than `max`, it is cut and gets a
 * short hash of the full name, so different sessions keep different names.
 */
export function envNameFor(employeeSlug: string, sessionSlug: string, max = MAX_ENV_NAME): string {
  const full = `${cleanSlug(employeeSlug) || 'employee'}-${cleanSlug(sessionSlug) || 'session'}`
  if (full.length <= max) return full
  const hash = createHash('sha256').update(full).digest('hex').slice(0, 6)
  return `${full.slice(0, max - hash.length - 1).replace(/-+$/, '')}-${hash}`
}

/** The exposed ports recorded in a session's environment meta. */
const exposedOf = (env: object | null): number[] => {
  const e = (env as { expose?: unknown } | null)?.expose
  return Array.isArray(e) ? e.filter((p): p is number => Number.isInteger(p)) : []
}

/**
 * A harness path as a link to post: absolute with the harness's public address (`PUBLIC_URL`), so it opens
 * wherever it is posted (Slack, email), and the path itself when the deployment has none. Live, a relative
 * link made the model guess the host.
 */
export const harnessUrl = (path: string, publicUrl?: string) => (publicUrl ? `${publicUrl.replace(/\/+$/, '')}${path}` : path)

/**
 * The harness UI link to a session's live preview of `port`: its session page with the Preview tab
 * open, absolute with `publicUrl`. It carries no token: the UI mints one for whoever signed in opens it.
 */
export const previewLink = (sessionId: string, port: number, publicUrl?: string) =>
  harnessUrl(`/sessions/${encodeURIComponent(sessionId)}?tab=preview&port=${port}`, publicUrl)

/**
 * The harness UI link to a session's live desktop: its Preview tab with the desktop open. Like
 * `previewLink`, it carries no token: the UI mints a single-use one, scoped to the viewer, on open.
 */
export const desktopLink = (sessionId: string, publicUrl?: string) =>
  harnessUrl(`/sessions/${encodeURIComponent(sessionId)}?tab=preview&desktop=1`, publicUrl)

/** What env.up tells about a desktop. */
const desktopOf = (sessionId: string, publicUrl?: string) => ({
  url: desktopLink(sessionId, publicUrl),
  display: DESKTOP_DISPLAY,
  note: `A virtual screen: programs you start with env.exec draw on it (DISPLAY=${DESKTOP_DISPLAY} is set), e.g. a headed browser. People watch it live at url (share it as [Desktop](url)). env.screenshot saves what it shows to your files, for image.view.`,
})

/** Where a screenshot of a session's desktop is saved in the employee's files. */
const screenshotPath = (envName: string, at: string) => `/screenshots/${envName}-${at.replace(/[:.]/g, '-')}.png`

/** What a network decision gave, to tell whether the setting changed since an environment started. */
const networkKey = (net: NetworkDecision) => (net.direct ? 'direct' : [...net.allow].sort().join(','))

/** Keeps the end of long output, which is usually where the error is. */
const tail = (text: string, max = 8000) =>
  text.length <= max ? text : `[… ${text.length - max} earlier characters truncated]\n${text.slice(-max)}`

/**
 * Keeps the start and the end of long command output (where the command's own header and its error
 * usually are), with a marker in the middle saying how much was left out.
 */
export function headAndTail(text: string, keep = 3000): { text: string; cut: boolean } {
  if (text.length <= keep * 2) return { text, cut: false }
  const left = text.length - keep * 2
  return { text: `${text.slice(0, keep)}\n[… ${left} characters left out …]\n${text.slice(-keep)}`, cut: true }
}

/** What env.exec says when it cut output. */
export const cutNote = (length: number) =>
  `output over ${length} characters: redirect it to a file (e.g. > /files/out.txt, or in /workspace) and read ranges with fs.read / git.read_file`

/** A secret's name as env.up takes it: an environment variable's name. */
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/** The secrets a session's environments get when env.up doesn't name any: the last ones it asked for. */
const sessionSecretsOf = (session: Session): string[] => {
  const v = session.data.meta?.envSecrets
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

/** The start commands a session's environments get when env.up doesn't give any: the last ones it gave. */
const sessionStartOf = (session: Session): string[] => {
  const v = session.data.meta?.envStart
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

/** What env.up says about start commands. */
const startView = (commands: string[], error?: string) => ({
  commands,
  logs: `env.logs shows each command's output (kept in ${START_DIR} in the environment)`,
  ...(error ? { error } : {}),
})

/** Told when an environment has secrets. */
const secretsNote = (names: string[]) =>
  `Secrets set as environment variables: ${names.map((n) => `$${n}`).join(', ')}. Use them by name (e.g. in .npmrc as \${NPM_TOKEN}); never print them: their values are masked in outputs.`

export function registerEnvTools(kit: Kit, runtime: ContainerRuntime): void {
  /**
   * The values each environment was started with, to mask them in its outputs even after a secret
   * changes (the environment keeps the old value). Lost on a restart of the harness: then the current
   * values are masked.
   */
  const injected = new Map<string, string[]>()
  /** Links the model posts are absolute with the harness's public address. */
  const publicUrl = kit.deps.config.publicUrl
  /**
   * A port's links: `url` the app's own address on the preview origin (anyone allowed opens it), else the session's
   * Preview tab; `dashboardUrl` the Preview tab, absolute.
   */
  const previewOf = (sessionId: string, envId: string, port: number) => {
    const dashboardUrl = previewLink(sessionId, port, publicUrl)
    return { port, url: kit.deps.previewUrl?.(envId, port) ?? dashboardUrl, dashboardUrl }
  }

  /** Masks an environment's secrets: the values it started with and their current ones. */
  const redactorFor = async (session: Session, env: { id: string; projectId?: string; secrets?: string[] }) => {
    const names = Array.isArray(env.secrets) ? env.secrets : []
    if (!names.length) return <T extends Json | string>(x: T) => x
    const now = kit.deps.envSecrets
      ? await kit.deps.envSecrets(names, {
          employeeId: session.data.employeeId,
          ...(env.projectId ? { projectId: env.projectId } : {}),
        })
      : {}
    return createRedactor([...Object.values(now), ...(injected.get(env.id) ?? [])])
  }

  /**
   * The employee's other environments kept alive and running (another session's, whose meta still points
   * at it), for the `keepAlive` cap.
   */
  const keptAliveElsewhere = async (employeeId: string, sessionId: string): Promise<string[]> => {
    const out: string[] = []
    for (const e of await runtime.listEnvs({ 'mp.employee': employeeId })) {
      const sid = e.labels['mp.session']
      if (!sid || sid === sessionId || e.status !== 'running') continue
      const other = await kit.deps.sessions.get(sid)
      const meta = other ? envOf(other) : null
      if (meta?.id === e.id && meta.keepAlive === true && other!.data.status !== 'abandoned') out.push(e.id)
    }
    return out
  }

  /**
   * The network from the employee's setting with the project (the checkout's, else the session's
   * first linked one), or the deployment default.
   */
  const decideNetwork = async (session: Session, ctx: ToolContext, projectId: string | undefined) => {
    const pid = projectId ?? (await kit.projectsOf(session))[0]
    const project = pid ? await kit.deps.directory.projects.get(pid) : null
    const emp = await kit.employee(ctx.employeeId)
    const net = networkFor({
      network: emp.data.network,
      projectAllow: project?.data.egress?.allow,
      fallback: kit.deps.config.defaultEgress ?? [],
      direct: kit.deps.config.directNetwork ?? true,
      defaultNetwork: kit.deps.config.defaultNetwork,
    })
    return { net, emp, projectId: pid, project }
  }

  /** env.up's handler, so env.exec can start the default environment by itself. */
  let upEnv: ToolHandler = async () => fail('env.up is not ready')

  /** A requested repository, identified without changing anything: an existing checkout, one to make, or a ref's copy. */
  type Identified =
    | { kind: 'checkout'; w: WorktreeMeta; id: string; primary: boolean }
    | { kind: 'new' | 'ref'; projectId: string; repoIndex: number; key: string; ref?: string; id: string; primary: boolean }
  const identify = async (session: Session, req: RepoRequest): Promise<Identified | string> => {
    const w = worktreesOf(session).find(
      (x) =>
        x.key === req.target ||
        x.url === req.target ||
        (x.projectId === req.target && (req.repoIndex === undefined || x.repoIndex === req.repoIndex)),
    )
    if (w && !req.ref) return { kind: 'checkout', w, id: w.key, primary: req.primary }
    const projectId = w?.projectId ?? req.target
    const repoIndex = w?.repoIndex ?? req.repoIndex ?? 0
    const project = await kit.deps.directory.projects.get(projectId)
    if (!project)
      return `no project or checkout ${req.target}: give a project id (directory.find_project) or the key of one of your checkouts`
    const repo = project.data.repositories?.[repoIndex]
    if (!repo) return `project ${project.data.name} has no repository #${repoIndex}`
    const key = mirrorKey(repo.url)
    const existing = worktreesOf(session).find((x) => x.key === key)
    if (!req.ref && existing) return { kind: 'checkout', w: existing, id: key, primary: req.primary }
    return req.ref
      ? { kind: 'ref', projectId: project.id, repoIndex, key, ref: req.ref, id: `${key}@${req.ref}`, primary: req.primary }
      : { kind: 'new', projectId: project.id, repoIndex, key, id: key, primary: req.primary }
  }

  /** The repositories in a running environment, as identities (`key`, or `key@ref` for a ref's copy). */
  const mountedIds = (checkouts: { key: string; path: string; ref?: string }[] | undefined) =>
    new Set((checkouts ?? []).map((c) => (c.ref ? `${c.key}@${c.ref}` : c.key)))

  /** The exact env.up call that restarts an environment with these repositories. */
  const restartCall = (a: Record<string, unknown>) => `env.up ${JSON.stringify({ ...a, restart: true })}`

  kit.tool(
    {
      name: 'env.up',
      // Pulling or building an image and checking out repositories can take minutes.
      timeoutMs: ENV_UP_TIMEOUT_MS,
      description:
        "Start this session's environment (containers on a private network) to explore, build, test or run code. Each repository is at /repos/<name>, one also at /workspace (the working directory). repos: projects to bring up together; a project id checks it out first if needed (your own writable branch, like git.checkout); { project, ref } mounts a read-only copy of a branch or commit. Without repos: every checkout of this session. Read-only git works inside (log, show, diff, grep); commit and push only with the git.* tools. /files is your filesystem root: copy what you build there to attach or share it. One environment per session: calling it again returns the running one; restart: true restarts it to add repositories or change its image (files outside the repositories and /files are lost). The result says its network (via proxy to allowed hosts, direct, or none): with network install what the work needs; without it nothing installs, so pick the profile with your tools. expose ports (listening on 0.0.0.0) to let people watch a dev server live (env.preview); desktop: true for GUI programs (env.screenshot). Only the repositories and /files survive a restart, env.down or the idle stop: for an app people keep using, put its code in /files/apps/<name> or a repository and deploy it with apps.deploy (a stable address; it sleeps when idle). start runs commands supervised (restarted after crashes and restarts); keepAlive: true keeps this environment up.",
      effect: 'idempotent',
      params: {
        properties: {
          profile: {
            type: 'string',
            description: `A ready-made toolkit to work in, by name (the usual choice): ${describeProfiles(kit.deps.config.envProfiles ?? DEFAULT_ENV_PROFILES)}. Without network nothing can be installed, so pick the one with the tools you need. Default: the project's profile, else ${kit.deps.config.envDefaultProfile ?? 'default'} (the checkout's Dockerfile only with build: true).`,
          },
          image: {
            type: 'string',
            description: 'Any other image instead of a profile, e.g. node:22 or python:3.13.',
          },
          build: {
            type: 'boolean',
            description: "Build the checkout's Dockerfile instead (usually the app's production image, not a place to work).",
          },
          dockerfile: { type: 'string', description: 'Dockerfile path in the checkout, to build (implies build).' },
          repos: {
            type: 'array',
            description:
              'Repositories to bring up together, each at /repos/<name>: { project } or a plain project id; with ref, a read-only copy of that branch or commit. Your other checkouts are mounted as well.',
            items: {
              type: 'object',
              properties: {
                project: { type: 'string', description: 'A project id, or the key of one of your checkouts.' },
                ref: { type: 'string', description: 'A branch or commit, mounted read-only.' },
                repo: { type: 'number', description: "Index into the project's repositories. Default 0." },
                primary: { type: 'boolean', description: 'This one goes at /workspace.' },
              },
              required: ['project'],
            },
          },
          repo: {
            type: 'string',
            description:
              'Without repos: the checkout at /workspace, by key (e.g. gitlab.com/group/repo) or project id. Default: the most recent.',
          },
          restart: {
            type: 'boolean',
            description: 'Restart a running environment (to add repositories: mounts are fixed while it runs).',
          },
          env: { type: 'object', description: 'Environment variables. Never put a secret here: name it in secrets.' },
          secrets: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Secrets to set as environment variables, by name, e.g. ["NPM_TOKEN"]: only those your prompt lists under "Secrets for your environments". You never see the values; they are masked in outputs. Default: the ones this session asked for last; [] for none.',
          },
          services: {
            type: 'array',
            description: 'Extra containers on the same network, e.g. [{name:"db", image:"postgres:18"}].',
            items: {
              type: 'object',
              properties: { name: { type: 'string' }, image: { type: 'string' }, env: { type: 'object' } },
              required: ['name', 'image'],
            },
          },
          egress: {
            type: 'array',
            items: { type: 'string' },
            description: 'Narrow the allowed hosts to these. Default: all of them.',
          },
          expose: {
            type: 'array',
            items: { type: 'number' },
            description: 'Ports your app serves, e.g. [5173], shown to people as live previews (env.preview).',
          },
          desktop: {
            type: 'boolean',
            description: 'A virtual screen (1440x900, DISPLAY=:99) for GUI programs and headed browsers; people watch it live.',
          },
          start: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Shell commands run in the background after the environment starts and after every restart, each supervised: restarted with a backoff when it exits, its output in env.logs. E.g. ["cd /files/todo-app && node server.js"]. On a running environment it replaces the running ones; the same ones again start any that stopped running. Default: the ones this session gave last; [] for none.',
          },
          restartStart: {
            type: 'boolean',
            description:
              'Stop and start again only the start commands (e.g. after changing the code they run), not the environment: its files stay. Rather than pkill -f.',
          },
          keepAlive: {
            type: 'boolean',
            description: `Keep it running while nobody uses it (not stopped when idle), for an app people use beyond this session. At most ${kit.deps.config.envKeepAliveMax ?? DEFAULT_KEEP_ALIVE_MAX} of your environments at once; an admin can turn it off. Default: what this session asked for last.`,
          },
        },
      },
    },
    (upEnv = async (a, ctx) => {
      let session = await kit.ownSession(undefined, ctx)
      if (a.restart !== undefined && typeof a.restart !== 'boolean') return fail('restart must be true or false')
      // What was asked for, identified before anything changes.
      const requests = a.repos === undefined ? null : parseRepoRequests(a.repos)
      if (typeof requests === 'string') return fail(requests)
      // `repo` alone names the checkout for /workspace; one that isn't checked out yet is checked out, like repos.
      const repoArg = requests === null ? str(a.repo) : undefined
      const asked =
        repoArg && !worktreesOf(session).some((w) => w.key === repoArg || w.projectId === repoArg || w.url === repoArg)
          ? [{ target: repoArg, primary: true }]
          : (requests ?? [])
      const wanted: Identified[] = []
      for (const r of asked) {
        const id = await identify(session, r)
        if (typeof id === 'string') return fail(id)
        if (!wanted.some((x) => x.id === id.id)) wanted.push(id)
      }
      // Secrets, by name: the ones asked for (each must be allowed for the employee and have a value), else
      // the ones this session asked for last (still allowed and set). Checked before anything restarts.
      if (a.secrets !== undefined && (!Array.isArray(a.secrets) || a.secrets.some((x: unknown) => typeof x !== 'string')))
        return fail('secrets must be a list of secret names, e.g. ["NPM_TOKEN"]')
      const askedSecrets = a.secrets === undefined ? null : [...new Set((a.secrets as string[]).map((x) => x.trim()))]
      // Allowed: the names an admin allowed for the employee, and the keys the requester gave it themselves.
      const ownSecrets =
        ctx.requesterId && kit.deps.ownSecrets
          ? await kit.deps.ownSecrets({ employeeId: ctx.employeeId, requesterId: ctx.requesterId })
          : []
      const allowedSecrets = [...new Set([...((await kit.employee(ctx.employeeId)).data.envSecrets ?? []), ...ownSecrets])]
      let secretNames = (askedSecrets ?? sessionSecretsOf(session)).filter((n) => askedSecrets || allowedSecrets.includes(n))
      const badName = secretNames.find((n) => !SECRET_NAME.test(n))
      if (badName) return fail(`not a secret name: ${JSON.stringify(badName)}`)
      const notAllowed = secretNames.filter((n) => !allowedSecrets.includes(n))
      if (notAllowed.length)
        return fail(
          `${notAllowed.join(', ')} ${notAllowed.length > 1 ? 'are' : 'is'} not allowed in your environments: an admin allows secrets for them in Settings → Employees`,
          { allowed: allowedSecrets },
        )
      if (secretNames.length && !kit.deps.envSecrets) return fail('this deployment gives environments no secrets')
      // The project the environment is likely for, for project-scoped secrets: the first repository asked for, else as before.
      const first = wanted.find((x) => x.primary) ?? wanted[0]
      const secretProject =
        (first ? (first.kind === 'checkout' ? first.w.projectId : first.projectId) : undefined) ??
        envOf(session)?.projectId ??
        (await kit.projectsOf(session))[0]
      const secretValues = secretNames.length
        ? await kit.deps.envSecrets!(secretNames, {
            employeeId: ctx.employeeId,
            ...(secretProject ? { projectId: secretProject } : {}),
            ...(ctx.requesterId ? { requesterId: ctx.requesterId } : {}),
          })
        : {}
      const unset = secretNames.filter((n) => secretValues[n] === undefined)
      if (unset.length && askedSecrets)
        return fail(
          `no value for ${unset.join(', ')}: ask an admin to set ${unset.length > 1 ? 'them' : 'it'} in Settings → Secrets (the integrations' own tokens and the SSH key never go into environments)`,
        )
      secretNames = secretNames.filter((n) => secretValues[n] !== undefined)
      const clash = secretNames.filter((n) => a.env && Object.hasOwn(a.env, n))
      if (clash.length) return fail(`${clash.join(', ')} is both in env and in secrets: leave it out of env`)
      // Start commands and keep-alive: the ones given, else what this session asked for last.
      const badStart = invalidStart(a.start)
      if (badStart.length) return fail('start must be a list of shell commands', { issues: badStart })
      if (a.keepAlive !== undefined && typeof a.keepAlive !== 'boolean') return fail('keepAlive must be true or false')
      if (a.restartStart !== undefined && typeof a.restartStart !== 'boolean') return fail('restartStart must be true or false')
      const startArg = a.start === undefined ? null : (a.start as string[]).map((c) => c.trim())
      const startCmds = startArg ?? sessionStartOf(session)
      const keepAlive = a.keepAlive === undefined ? session.data.meta?.envKeepAlive === true : a.keepAlive === true
      if (keepAlive && envOf(session)?.keepAlive !== true) {
        const max = kit.deps.config.envKeepAliveMax ?? DEFAULT_KEEP_ALIVE_MAX
        if (max <= 0)
          return fail('keepAlive is off in this deployment (ENV_KEEP_ALIVE_MAX=0): environments are stopped when idle')
        const others = await keptAliveElsewhere(ctx.employeeId, session.id)
        if (others.length >= max)
          return fail(
            `you already keep ${others.length} environments alive, the most allowed (${max}): env.down one of them, or ask an admin to turn keep-alive off for one on the Environments page`,
            { keptAlive: others },
          )
      }
      let restarted: string | undefined
      // A restart keeps what it ran (its profile or image) unless it's given another.
      let previous: { profile?: string; image?: string } | undefined
      const current = envOf(session)
      if (current) {
        const info = await runtime.getEnv(current.id)
        const missing = wanted.filter((x) => !mountedIds(current.checkouts).has(x.id)).map((x) => x.id)
        if (info?.status === 'running' && a.restart !== true) {
          const exposed = exposedOf(current)
          // Running environments keep the network they started with.
          const started = current.networkKey
          const changed =
            typeof started === 'string' && started !== networkKey((await decideNetwork(session, ctx, current.projectId)).net)
          const notes = [
            ...(missing.length
              ? [
                  `the environment is already running without ${missing.join(', ')}: mounts can't be added to a running environment. To restart it with them (files outside the repositories and /files are lost), call ${restartCall(a)}`,
                ]
              : []),
            ...(a.expose !== undefined && JSON.stringify(a.expose) !== JSON.stringify(exposed)
              ? ['the environment is already running with its own ports: env.down first to change them']
              : []),
            ...(changed
              ? [
                  'your network setting changed since this environment started: it keeps the network it started with. env.down, then env.up, to use the new one',
                ]
              : []),
            ...(a.desktop === true && !current.desktop
              ? ['the environment is already running without a desktop: env.down, then env.up with desktop: true']
              : []),
            ...(askedSecrets && [...askedSecrets].sort().join() !== [...(current.secrets ?? [])].sort().join()
              ? [`the environment is already running with its own secrets: to change them, call ${restartCall(a)}`]
              : []),
          ]
          // Start commands and keep-alive change without a restart.
          let liveStart = current.start ?? []
          let startChanged = false
          let startError: string | undefined
          let relaunched: string[] | undefined
          if (startArg !== null && JSON.stringify(startArg) !== JSON.stringify(liveStart)) {
            const r = await launchStart(runtime, info.id, startArg).catch((e: unknown) => ({
              exitCode: -1,
              stdout: '',
              stderr: e instanceof Error ? e.message : String(e),
            }))
            if (r.exitCode !== 0)
              startError = `the start commands could not be started: ${r.stderr.slice(-300) || r.stdout.slice(-300)}`
            else {
              liveStart = startArg
              startChanged = true
              notes.push(
                startArg.length
                  ? 'start commands replaced: the earlier ones were stopped and these started'
                  : 'start commands stopped',
              )
            }
          } else if (liveStart.length && a.restartStart === true) {
            // Only the start commands, stopped and started again: the environment and its files stay.
            const r = await launchStart(runtime, info.id, liveStart).catch((e: unknown) => ({
              exitCode: -1,
              stdout: '',
              stderr: e instanceof Error ? e.message : String(e),
            }))
            if (r.exitCode !== 0)
              startError = `the start commands could not be restarted: ${r.stderr.slice(-300) || r.stdout.slice(-300)}`
            else notes.push('start commands restarted: each was stopped and started again; the environment and its files stayed')
          } else if (liveStart.length) {
            // The same start commands: live, a pkill -f had taken their supervisors down, and env.up said they ran.
            // Each supervisor that isn't running is started again.
            const r = await reviveStart(runtime, info.id, liveStart).catch((e: unknown) => ({
              exitCode: -1,
              started: [] as number[],
              alive: [] as number[],
              stderr: e instanceof Error ? e.message : String(e),
            }))
            if (r.exitCode !== 0) startError = `the start commands could not be checked: ${r.stderr.slice(-300)}`
            else if (r.started.length) {
              relaunched = r.started.map((i) => liveStart[i]!)
              notes.push(
                `${relaunched.length === 1 ? 'a start command was' : `${relaunched.length} start commands were`} not running (its supervisor was gone, e.g. after a pkill -f): started again: ${relaunched.join('; ')}`,
              )
            }
          } else if (a.restartStart === true) notes.push('there are no start commands to restart: give them in start')
          const liveKeep = a.keepAlive === undefined ? current.keepAlive === true : keepAlive
          if (startChanged || liveKeep !== (current.keepAlive === true)) {
            await kit.patchMeta(session.id, (m) => {
              const e = (m.env ?? {}) as Record<string, Json>
              if (e.id !== info.id) return m
              const { start: _s, startFor: _f, keepAlive: _k, ...rest } = e
              return {
                ...m,
                envStart: liveStart,
                envKeepAlive: liveKeep,
                env: {
                  ...rest,
                  ...(liveStart.length ? { start: liveStart, startFor: info.startedAt ?? info.createdAt } : {}),
                  ...(liveKeep ? { keepAlive: true } : {}),
                },
              }
            })
            kit.deps.bus?.publish('env.changed', { sessionId: session.id, envId: info.id, op: 'up' })
          }
          return ok({
            envId: info.id,
            name: info.name,
            status: info.status,
            existing: true,
            ...(liveStart.length || startError
              ? { start: { ...startView(liveStart, startError), ...(relaunched ? { relaunched } : {}) } }
              : {}),
            ...(liveKeep ? { keepAlive: true } : {}),
            ...(current.checkouts?.length
              ? {
                  repos: current.checkouts
                    .filter((c) => c.path !== '/workspace')
                    .map((c) => ({ path: c.path, key: c.key, ...(c.ref ? { ref: c.ref } : {}), writable: c.writable !== false })),
                }
              : {}),
            ...(missing.length ? { missing } : {}),
            ...(current.network ? { network: current.network } : {}),
            ...(exposed.length ? { previews: exposed.map((port) => previewOf(session.id, current.id, port)) } : {}),
            ...(current.desktop ? { desktop: desktopOf(session.id, publicUrl) } : {}),
            ...(current.secrets?.length ? { secrets: current.secrets } : {}),
            ...(notes.length ? { note: notes.join('; ') } : {}),
          })
        }
        if (info?.status === 'running' && a.restart === true) {
          previous = {
            ...(typeof current.profile === 'string' ? { profile: current.profile } : {}),
            ...(typeof current.image === 'string' && current.image !== 'build' ? { image: current.image } : {}),
          }
          await runtime.destroyEnv(current.id)
          await kit.patchMeta(session.id, (m) => {
            delete m.env
            return m
          })
          kit.deps.bus?.publish('env.changed', { sessionId: session.id, envId: current.id, op: 'down' })
          restarted = missing.length
            ? `The environment was restarted to add ${missing.join(', ')}: anything outside the repositories and /files is gone.`
            : 'The environment was restarted: anything outside the repositories and /files is gone.'
        }
      }
      const badExpose = invalidExpose(a.expose)
      if (badExpose.length) return fail('expose must be a list of distinct ports (1-65535)', { issues: badExpose })
      const expose = (a.expose as number[] | undefined) ?? []
      if (a.desktop !== undefined && typeof a.desktop !== 'boolean') return fail('desktop must be true or false')
      const desktop = a.desktop === true
      if (desktop && (!runtime.screenshot || !(await runtime.features?.())?.desktop))
        return fail('this deployment has no desktops: its container runtime cannot run one')
      if (wanted.some((x) => x.kind !== 'checkout') && !kit.deps.git)
        return fail('this deployment has no git: only existing checkouts can be mounted')

      // Which repository goes at /workspace: the primary one, else the first asked for; without repos, the
      // checkout named by repo, else the most recent one.
      const all = worktreesOf(session)
      const primary = wanted.find((x) => x.primary) ?? wanted[0]
      let fallbackNote: string | undefined
      let chosen: WorktreeMeta | null = null
      if (!primary && all.length) {
        if (str(a.repo)) chosen = worktreeFor(session, str(a.repo))
        else {
          chosen = all.at(-1)!
          if (all.length > 1)
            fallbackNote = `/workspace is ${chosen.key}, your most recent checkout: pass repo (or repos with primary) to choose another.`
        }
      }
      if (!str(a.image) && !str(a.profile) && !primary && !chosen)
        return fail('give an image or a profile, or check out a repository first (git.checkout, or env.up with repos)')

      // The employee's network setting with the project, or the deployment default. The model can
      // only narrow it: a direct network to proxied hosts, proxied hosts to fewer. Never to direct.
      const workspaceProject = primary
        ? primary.kind === 'checkout'
          ? primary.w.projectId
          : primary.projectId
        : chosen?.projectId
      const { net, emp, projectId, project } = await decideNetwork(session, ctx, workspaceProject)

      // What to run: an image, a named profile, the project's profile, the checkout's Dockerfile,
      // else the default profile (most repositories have no Dockerfile to build).
      const profiles = kit.deps.config.envProfiles ?? [...DEFAULT_ENV_PROFILES]
      let image = str(a.image)
      let profile: string | undefined
      const given = str(a.profile) ?? (!image && !str(a.dockerfile) && a.build !== true ? previous?.profile : undefined)
      if (!image && !given && !str(a.dockerfile) && a.build !== true && previous?.image) image = previous.image
      if (!image && given) {
        const p = envProfile(profiles, given)
        if (!p) return fail(`no profile ${given}: pick one of ${profiles.map((x) => x.name).join(', ')}`)
        image = p.image
        profile = p.name
      }
      if (!image && !str(a.dockerfile) && project?.data.envProfile) {
        const p = envProfile(profiles, project.data.envProfile)
        if (p) {
          image = p.image
          profile = p.name
        }
      }
      let egress: EnvSpec['egress'] = net.allow.length ? { allow: [...net.allow] } : undefined
      let direct = net.direct === true
      if (a.egress !== undefined) {
        if (!Array.isArray(a.egress)) return fail('egress must be a list of hosts')
        const requested = (a.egress as unknown[]).map(String)
        // A direct network allows any public host; through the proxy, as any other list.
        const allowed = direct ? ['*'] : net.allow
        const wider = requested.filter((e) => !egressEntryCovered(e, allowed))
        if (wider.length)
          return fail(
            allowed.length ? 'egress can only narrow the allowed hosts' : `there is no network to narrow (${net.reason})`,
            { notAllowed: wider, allowed: direct ? ['any public host (direct network)'] : net.allow },
          )
        if (allowed.length) {
          egress = { allow: requested }
          direct = false
        }
      }

      // Make what isn't there yet: checkouts of the repositories asked for, read-only worktrees of refs.
      const fs = kit.deps.worktreeFs ?? nodeWorktreeFs()
      const made: Omit<RepoMount, 'containerPath'>[] = []
      let workspaceIndex = -1
      for (const x of wanted) {
        if (x === primary) workspaceIndex = made.length
        if (x.kind === 'checkout') {
          made.push({
            key: x.w.key,
            projectId: x.w.projectId,
            url: x.w.url,
            hostPath: x.w.path,
            branch: x.w.branch,
            writable: true,
          })
        } else if (x.kind === 'new') {
          const r = await checkoutRepo(kit, kit.deps.git!, fs, ctx, { projectId: x.projectId, repoIndex: x.repoIndex })
          if ('failure' in r) return r.failure
          made.push({
            key: r.w.key,
            projectId: r.w.projectId,
            url: r.w.url,
            hostPath: r.w.path,
            branch: r.w.branch,
            writable: true,
          })
        } else {
          const r = await refWorktree(kit, kit.deps.git!, ctx, { projectId: x.projectId, repoIndex: x.repoIndex, ref: x.ref! })
          if ('failure' in r) return r.failure
          made.push({
            key: r.r.key,
            projectId: r.r.projectId,
            url: r.r.url,
            hostPath: r.r.path,
            ref: r.r.ref,
            sha: r.r.sha,
            writable: false,
          })
        }
      }
      // Every other checkout of the session is there too: one environment works across them.
      session = await kit.ownSession(undefined, ctx)
      for (const w of worktreesOf(session)) {
        if (made.some((m) => !m.ref && m.key === w.key)) continue
        if (chosen && w.key === chosen.key) workspaceIndex = made.length
        made.push({ key: w.key, projectId: w.projectId, url: w.url, hostPath: w.path, branch: w.branch, writable: true })
      }
      const repoMounts = nameRepoMounts(made)
      const workspace = workspaceIndex >= 0 ? repoMounts[workspaceIndex]! : null

      // A repository's Dockerfile is usually its production image, not a place to work: build it only when asked
      // (build: true or a dockerfile path). Live, an environment for reading code built a failing app image.
      if (!image && !str(a.dockerfile) && a.build !== true) {
        const p = envProfile(profiles, kit.deps.config.envDefaultProfile ?? 'default') ?? profiles[0]
        if (p) {
          image = p.image
          profile = p.name
        }
      }
      if (!image && !workspace) return fail('nothing to build: give an image or a profile')

      const network: Json = direct
        ? { via: 'direct', note: DIRECT_NOTE }
        : egress
          ? { via: 'proxy', allow: egress.allow, note: PROXY_NOTE }
          : { via: 'none', reason: net.reason ?? 'no network: env.up was asked for no hosts' }

      // Each worktree's .git points into its mirror: mounted read-only at the same path, git log, show, diff,
      // grep and status work inside, and nothing can be committed there (that goes through git.*, with its rules).
      const mirrors = [
        ...new Set(
          repoMounts.flatMap((m) => {
            try {
              const dir = kit.deps.git?.mirrorPath(m.url)
              return dir && isAbsolute(dir) && !dir.includes(':') ? [dir] : []
            } catch {
              return []
            }
          }),
        ),
      ]
      // The employee's own files, at /files: builds can leave their results there for fs.* and chat.
      const filesRoot = kit.deps.config.filesDir
      const ownFiles = filesRoot && /^[A-Za-z0-9_-]+$/.test(ctx.employeeId) ? resolve(filesRoot, ctx.employeeId) : null
      if (ownFiles) await mkdir(ownFiles, { recursive: true })
      // Files shared with the employee, at /shared/<owner><path>: read-only, or read-write for a write grant.
      const shared = ownFiles && filesRoot ? await sharedMounts(kit, filesRoot, ctx.employeeId, emp.data.contactId) : []
      // The skill tree, read-only, at the same path as everywhere else.
      const skillsOwner = kit.deps.files.skillsOwner
      const skillsHost = filesRoot && skillsOwner ? resolve(filesRoot, skillsOwner) : null
      if (skillsHost) await mkdir(skillsHost, { recursive: true })
      const mounts = [
        ...(workspace
          ? [
              { hostPath: workspace.hostPath, containerPath: '/workspace', ...(workspace.writable ? {} : { readOnly: true }) },
              ...repoMounts.map((m) => ({
                hostPath: m.hostPath,
                containerPath: m.containerPath,
                ...(m.writable ? {} : { readOnly: true }),
              })),
              ...mirrors.map((dir) => ({ hostPath: dir, containerPath: dir, readOnly: true })),
            ]
          : []),
        ...(ownFiles ? [{ hostPath: ownFiles, containerPath: FILES_MOUNT }] : []),
        ...shared.map((m) => ({
          hostPath: m.hostPath,
          containerPath: m.containerPath,
          ...(m.writable ? {} : { readOnly: true }),
        })),
        ...(skillsHost ? [{ hostPath: skillsHost, containerPath: SKILLS_MOUNT, readOnly: true }] : []),
      ]
      const envVars = {
        // An app's code finds its state where it will in production (an app's /data), but here /data is the environment's
        // own throwaway volume: a preview never touches a deployed app's real disk.
        DATA_DIR: '/data',
        DATABASE_URL: 'sqlite:///data/app.db',
        ...(workspace ? GIT_SAFE_ENV : {}),
        ...(a.env ? Object.fromEntries(Object.entries(a.env).map(([k, v]) => [k, String(v)])) : {}),
        ...Object.fromEntries(secretNames.map((n) => [n, secretValues[n]!])),
      }
      const spec: EnvSpec = {
        name: envNameFor(emp.key ?? emp.data.name, session.data.slug || session.id),
        ...(image
          ? { image }
          : { build: { context: workspace!.hostPath, ...(str(a.dockerfile) ? { dockerfile: a.dockerfile } : {}) } }),
        ...(mounts.length ? { mounts } : {}),
        // Its own /data, removed with it (see DATA_DIR above).
        volumes: ['/data'],
        ...(workspace ? { workdir: '/workspace' } : {}),
        ...(Object.keys(envVars).length ? { env: envVars } : {}),
        ...(a.services ? { services: a.services } : {}),
        ...(egress ? { egress } : {}),
        ...(direct ? { direct: { network: directNetworkName(emp.key ?? emp.data.name) } } : {}),
        ...(expose.length ? { expose } : {}),
        ...(desktop ? { desktop: {} } : {}),
        labels: { 'mp.session': session.id, 'mp.employee': ctx.employeeId },
      }
      const info = await runtime.createEnv(spec)
      // The start commands, supervised in the background. A failure to launch them doesn't undo the environment.
      let startError: string | undefined
      if (startCmds.length) {
        const r = await launchStart(runtime, info.id, startCmds).catch((e: unknown) => ({
          exitCode: -1,
          stdout: '',
          stderr: e instanceof Error ? e.message : String(e),
        }))
        if (r.exitCode !== 0)
          startError = `the start commands could not be started: ${r.stderr.slice(-300) || r.stdout.slice(-300)}`
      }
      if (secretNames.length) {
        injected.set(info.id, Object.values(secretValues))
        // Every use is recorded: which secrets, which session and call. Never the values.
        const use = {
          names: secretNames,
          tool: 'env.up',
          envId: info.id,
          sessionId: session.id,
          runId: ctx.runId,
          callId: ctx.callId,
        }
        kit.deps.bus?.publish('secret.used', use)
        ctx.logger.info('secrets set in an environment', use)
      }
      const checkoutOf = (m: RepoMount, path: string) => ({
        key: m.key,
        path,
        ...(m.ref ? { ref: m.ref } : {}),
        ...(m.writable ? {} : { writable: false }),
      })
      await kit.patchMeta(session.id, (m) => ({
        ...m,
        envSecrets: secretNames,
        envStart: startCmds,
        envKeepAlive: keepAlive,
        env: {
          id: info.id,
          name: info.name,
          ...(expose.length ? { expose } : {}),
          network,
          networkKey: networkKey(net),
          ...(projectId ? { projectId } : {}),
          image: image ?? 'build',
          ...(profile ? { profile } : {}),
          ...(desktop ? { desktop: true } : {}),
          ...(ownFiles ? { files: true } : {}),
          ...(skillsHost ? { skills: true } : {}),
          ...(workspace
            ? { checkouts: [checkoutOf(workspace, '/workspace'), ...repoMounts.map((r) => checkoutOf(r, r.containerPath))] }
            : {}),
          ...(a.services ? { services: (a.services as { name: unknown }[]).map((x) => String(x.name)) } : {}),
          ...(secretNames.length ? { secrets: secretNames } : {}),
          ...(shared.length
            ? { shared: shared.map((x) => ({ owner: x.owner, path: x.path, ...(x.writable ? { writable: true } : {}) })) }
            : {}),
          ...(startCmds.length && !startError ? { start: startCmds, startFor: info.startedAt ?? info.createdAt } : {}),
          ...(keepAlive ? { keepAlive: true } : {}),
        },
      }))
      kit.deps.bus?.publish('env.changed', { sessionId: session.id, envId: info.id, op: 'up' })
      return ok({
        envId: info.id,
        name: info.name,
        status: info.status,
        ...(restarted ? { restarted: true } : {}),
        ...(workspace ? { workspace: '/workspace', checkout: workspace.key, workspaceIs: workspace.containerPath } : {}),
        ...(image ? { image } : {}),
        ...(profile ? { profile } : {}),
        ...(repoMounts.length ? { repos: repoMounts.map(repoView) } : {}),
        network,
        ...(expose.length ? { previews: expose.map((port) => previewOf(session.id, info.id, port)) } : {}),
        ...(desktop ? { desktop: desktopOf(session.id, publicUrl) } : {}),
        ...(ownFiles ? { files: FILES_MOUNT } : {}),
        ...(shared.length ? { shared: shared.map((x) => ({ path: x.containerPath, writable: x.writable })) } : {}),
        ...(skillsHost ? { skills: SKILLS_MOUNT } : {}),
        ...(secretNames.length ? { secrets: secretNames } : {}),
        ...(startCmds.length ? { start: startView(startCmds, startError) } : {}),
        ...(keepAlive ? { keepAlive: true } : {}),
        note: [
          ...(restarted ? [restarted] : []),
          ...(fallbackNote ? [fallbackNote] : []),
          ...(workspace ? [ENV_NOTE] : [NO_REPOS_NOTE]),
          net.direct || net.allow.length ? NETWORK_NOTE : NO_NETWORK_NOTE,
          ...(ownFiles ? [FILES_NOTE] : []),
          ...(skillsHost ? [SKILLS_NOTE] : []),
          ...(secretNames.length ? [secretsNote(secretNames)] : []),
          ownFiles ? PERSIST_NOTE : PERSIST_NOTE_NO_FILES,
        ].join(' '),
      })
    }),
  )

  kit.tool(
    {
      name: 'env.exec',
      // Its own timeoutSeconds (at most an hour) ends the command; the runner's limit is only a backstop.
      timeoutMs: EXEC_MAX_TIMEOUT_S * 1000 + TOOL_TIMEOUT_GRACE_MS,
      description:
        'Run a command in this session\'s environment, in /workspace (/files in it is your filesystem root: /files/a.zip is /a.zip for fs.* and chat attachments). Without one it starts the default environment first (your checkout, in the project\'s profile or the default profile; with no checkout, the default profile and no repository): use env.up yourself to pick a profile, image or ports. An argv list, e.g. ["npm", "test"]; for pipes and globs use ["sh", "-c", "grep -rn router src | wc -l"] (a string is run that way too). Returns the exit code and the end of stdout/stderr. Default timeout 300 s. Install tools the work needs (a browser, a linter) outside the checkout, e.g. in /tmp: only the project\'s own dependencies belong in it. To only wait, use time.sleep, not sleep here (no environment needed). To restart start commands use env.up { restartStart: true }; pkill -f <pattern> also matches the shell running it.',
      effect: 'non_idempotent',
      params: {
        properties: {
          cmd: { type: ['array', 'string'], items: { type: 'string' } },
          timeoutSeconds: { type: 'number' },
          workdir: { type: 'string' },
        },
        required: ['cmd'],
      },
    },
    async (a, ctx) => {
      let session = await kit.ownSession(undefined, ctx)
      let env = envOf(session)
      const cmd = argvOf(a.cmd)
      if (!cmd.length) return fail('cmd is empty')
      // No environment yet, or it stopped: start the default one (the checkout, with the project's
      // profile, its Dockerfile or the default profile), as env.up with no arguments would.
      const running = env ? (await runtime.getEnv(env.id))?.status === 'running' : false
      let started: Json | undefined
      // Live, a model started an environment only to run `sleep 5`: a plain wait needs none.
      if (!running && plainSleep(cmd))
        return fail('to only wait, call time.sleep { seconds } (at most 60): it needs no environment, and none was started')
      if (!running) {
        // With no checkout there's no project to pick a profile: the default one, without a repository.
        const up = await upEnv(
          worktreesOf(session).length ? {} : { profile: kit.deps.config.envDefaultProfile ?? 'default' },
          ctx,
        )
        if (up.isError) return up
        started = up.output as Json
        session = await kit.ownSession(undefined, ctx)
        env = envOf(session)
        if (!env) return fail('the environment could not be started')
      }
      if (!env) return fail('the environment could not be started')
      const envId = env.id
      const timeoutMs = Math.min(Math.max(1, a.timeoutSeconds ?? 300), EXEC_MAX_TIMEOUT_S) * 1000
      // What runs where, for the Environments page: started, and finished whatever the outcome.
      const execution = { sessionId: session.id, envId, runId: ctx.runId, callId: ctx.callId, cmd }
      kit.deps.bus?.publish('env.exec.started', { ...execution, startedAt: ctx.clock.iso() })
      let r: Awaited<ReturnType<typeof runtime.exec>>
      try {
        r = await runtime.exec(envId, cmd, {
          timeoutMs,
          signal: ctx.signal,
          ...(str(a.workdir) ? { workdir: a.workdir } : {}),
        })
      } finally {
        kit.deps.bus?.publish('env.exec.finished', execution)
      }
      const redact = await redactorFor(session, env)
      const stdout = headAndTail(redact(r.stdout), 3000)
      const stderr = headAndTail(redact(r.stderr), 1500)
      const longest = Math.max(stdout.cut ? r.stdout.length : 0, stderr.cut ? r.stderr.length : 0)
      return {
        output: {
          exitCode: r.exitCode,
          ...(r.timedOut ? { timedOut: true } : {}),
          durationMs: r.durationMs,
          stdout: stdout.text,
          stderr: stderr.text,
          ...(longest ? { note: cutNote(longest) } : {}),
          ...(r.exitCode !== 0 && execHint(cmd, r) ? { hint: execHint(cmd, r) } : {}),
          ...(started ? { started: redact(started) } : {}),
          // Started before environments mounted the employee's files: say so, or /files looks missing.
          ...(kit.deps.config.filesDir && !env.files
            ? {
                filesNote: `This environment was started before ${FILES_MOUNT} (your filesystem) was mounted in environments: env.down, then env.up, to get it.`,
              }
            : {}),
        },
        ...(r.exitCode !== 0 ? { isError: true } : {}),
      }
    },
  )

  kit.tool(
    {
      name: 'env.logs',
      description:
        "The latest logs of this session's environment (or another of your sessions', for reviews), and its start commands' output (env.up start).",
      effect: 'read',
      params: { properties: { tail: { type: 'number', description: 'Lines. Default 200.' }, sessionId: { type: 'string' } } },
    },
    async (a, ctx) => {
      const session = await kit.ownSession(a.sessionId, ctx)
      const env = envOf(session)
      if (!env) return fail('this session has no environment')
      const lines = Math.min(Math.max(1, a.tail ?? 200), 2000)
      const logs = await runtime.logs(env.id, { tail: lines })
      const redact = await redactorFor(session, env)
      // The start commands' output is in their own logs, inside the environment.
      const started = env.start?.length ? await startLogs(runtime, env.id, lines).catch(() => '') : ''
      return ok({
        envId: env.id,
        logs: tail(redact(logs), 12000),
        ...(env.start?.length ? { start: env.start, startLogs: tail(redact(started), 12000) } : {}),
      })
    },
  )

  kit.tool(
    {
      name: 'env.preview',
      description:
        "The link to a port of your environment (from env.up's expose): url is the running app's own address, for people who can read this session (anyone else is asked to sign in, or needs env.share). Post url exactly as it is, never guess a host. dashboardUrl is the session's Preview tab in the harness, which reloads as you commit.",
      effect: 'read',
      params: {
        properties: {
          port: { type: 'number', description: 'Which exposed port. Default: the only one.' },
          sessionId: { type: 'string', description: "Another of your sessions' environment." },
        },
      },
    },
    async (a, ctx) => {
      const session = await kit.ownSession(a.sessionId, ctx)
      const env = envOf(session)
      if (!env) return fail('this session has no environment: call env.up with expose first')
      const ports = exposedOf(env)
      if (!ports.length) return fail('the environment exposes no ports: env.down, then env.up with expose')
      const port = a.port ?? (ports.length === 1 ? ports[0] : undefined)
      if (port === undefined) return fail('which port? the environment exposes several', { ports })
      if (!ports.includes(port)) return fail(`port ${port} is not exposed`, { ports })
      const info = await runtime.getEnv(env.id)
      if (!info) return fail('the environment is gone: call env.up again')
      return ok({ ...previewOf(session.id, env.id, port), envId: env.id, ports, status: info.status })
    },
  )

  const shares = kit.deps.previewShares
  /** The port a call means: the one asked for, else the only exposed one. */
  const portOf = (env: object, asked: unknown): number | { error: string; ports: number[] } => {
    const ports = exposedOf(env)
    if (!ports.length) return { error: 'the environment exposes no ports: env.up { restart: true, expose: [<port>] }', ports }
    const port = asked ?? (ports.length === 1 ? ports[0] : undefined)
    if (port === undefined) return { error: 'which port? the environment exposes several', ports }
    if (typeof port !== 'number' || !ports.includes(port)) return { error: `port ${String(port)} is not exposed`, ports }
    return port
  }
  /** A share as the model sees it: the link(s) to post, and what they mean. */
  const shareOut = (v: Json) => {
    const x = v as Record<string, Json>
    const status = x.status as string
    const personal = (Array.isArray(x.personal) ? x.personal : []) as {
      contactId: string
      name?: string
      url?: string
      revokedAt?: string
    }[]
    const links = personal
      .filter((p) => p.url && !p.revokedAt)
      .map((p) => ({ contactId: p.contactId, ...(p.name ? { name: p.name } : {}), url: p.url! }))
    const link =
      (x.publicUrl as string | undefined) ??
      (links.length === 1 ? links[0]!.url : undefined) ??
      (x.previewUrl as string | undefined) ??
      (x.url as string)
    const who: Record<string, string> = {
      session: 'people who can read this session (they sign in)',
      people: 'the people listed',
      company: 'everyone in the company who signs in',
      public: 'anyone with the link, without signing in',
      slack_channel: 'the members of that Slack channel (they sign in once, the first time, with their company account)',
    }
    const until = x.expiresAt as string
    return {
      shareId: x.id as string,
      ...(x.audience === 'people' && links.length > 1 ? {} : { url: link }),
      ...(x.audience === 'people' ? { links } : {}),
      port: x.port as number,
      audience: x.audience as string,
      ...(typeof x.slackChannel === 'string' ? { slackChannel: x.slackChannel } : {}),
      status,
      expiresAt: until,
      ...(typeof x.accessCount === 'number' && x.accessCount ? { opened: x.accessCount } : {}),
      note:
        status === 'pending'
          ? 'A public share waits for an admin to approve it (Settings → Shares). Tell the person it needs approval; env.status shows when it is active, with its link.'
          : status !== 'active'
            ? `This share is ${status}.`
            : x.audience === 'people'
              ? `Each person has their own link (no sign-in needed): send each one only their own url, in a 1:1 direct message, e.g. [Open the app](url). Never post a personal link in a channel, a thread or a group DM (Slack refuses it there): a forwarded link opens the app as that person until ${until}. For a channel, share with it (audience slack_channel) and post the plain url. Post each url exactly as it is, never build or guess a host.`
              : `Post url exactly as it is, e.g. [Open the app](url): it opens the app full-screen for ${who[x.audience as string] ?? 'its audience'} until ${until}. Never build or guess another host.`,
    }
  }

  if (shares) {
    kit.tool(
      {
        name: 'env.share',
        description:
          "Share a port of your environment like ngrok, when you run something for people (they open the running app full-screen). Default: where you were asked. Asked in a Slack channel, thread or group DM: its members (slack_channel), and you post the plain url there; they sign in once, the first time, with their company account (never say which provider: the sign-in page shows it). Asked in a DM, or anywhere else: the person who asked, with their own link (no sign-in needed) that you send only to them, 1:1. audience: people (the contact ids in people: each gets a personal link, default 7 days), slack_channel (the members of channel, a Slack channel id, default the one you were asked in; 7 days), session (people who can read this session sign in), company (everyone who signs in) or public (no sign-in; only where the deployment allows it, after an admin approves). Post the url exactly as returned, never guess a host, and never a personal link where others read. expiresIn: e.g. '2 hours', '3 days' (default 24 hours, 7 days for people and Slack channels; at most 30 days). The share ends with the environment (env.down) or env.unshare.",
        effect: 'non_idempotent',
        params: {
          properties: {
            port: { type: 'number', description: 'Which exposed port. Default: the only one.' },
            audience: { type: 'string', enum: ['people', 'slack_channel', 'session', 'company', 'public'] },
            channel: {
              type: 'string',
              description: 'For slack_channel: the Slack channel id (C… or G…). Default: the conversation you were asked in.',
            },
            people: {
              type: 'array',
              items: { type: 'string' },
              description: 'Contact ids, for audience people. Default: the person who asked.',
            },
            expiresIn: { type: 'string', description: "How long it works, e.g. '8 hours'. At most 30 days." },
          },
        },
      },
      async (a, ctx) => {
        const session = await kit.ownSession(undefined, ctx)
        const env = envOf(session)
        if (!env) return fail('this session has no environment: env.up with expose first')
        const port = portOf(env, a.port)
        if (typeof port !== 'number') return fail(port.error, { ports: port.ports })
        if (a.audience === 'public' && !shares.publicAllowed())
          return fail(
            'public shares are off in this deployment: share with people (each gets their own link) or with those who sign in (session, company)',
          )
        // Nobody named: where it was asked. A Slack channel or group DM: its members, with the plain link posted there
        // (personal links never go where others read). Else the person who asked, with their own link; else the
        // session's readers.
        let audience = a.audience as string | undefined
        let people = a.people as unknown
        const run = await kit.deps.sessions.getRun(ctx.runId).catch(() => null)
        const askedIn = await slackConversationOf(kit, run?.data.cause.eventId)
        let slackChannel = typeof a.channel === 'string' && a.channel.trim() ? a.channel.trim() : undefined
        if (audience === undefined && people === undefined) {
          const requester = run?.data.requesterId
          const contact = requester ? await kit.deps.directory.contacts.get(requester).catch(() => null) : null
          if (askedIn && !askedIn.oneToOne) {
            audience = 'slack_channel'
            slackChannel ??= askedIn.channel
          } else if (contact?.data.kind === 'person') {
            audience = 'people'
            people = [contact.id]
          } else audience = 'session'
        } else if (audience === undefined) audience = 'people'
        if (audience === 'slack_channel') {
          slackChannel ??= askedIn && !askedIn.oneToOne ? askedIn.channel : undefined
          if (!slackChannel)
            return fail('slack_channel needs channel: the Slack channel id (C… or G…); for a DM, share with the person (people)')
        }
        const out = await kit.once('env.share', ctx, async () =>
          shareOut(
            await shares.create({
              sessionId: session.id,
              employeeId: ctx.employeeId,
              port,
              audience,
              ...(people !== undefined ? { people } : {}),
              ...(audience === 'slack_channel' && slackChannel ? { slackChannel } : {}),
              ...(a.expiresIn !== undefined ? { expiresIn: a.expiresIn } : {}),
            }),
          ),
        )
        return ok(out)
      },
    )

    kit.tool(
      {
        name: 'env.unshare',
        description:
          "Revoke a share made with env.share: its links stop working at once. By shareId (with people: take only those people off a people share; the others' links keep working), or every live share of a port.",
        effect: 'idempotent',
        params: {
          properties: {
            shareId: { type: 'string' },
            people: { type: 'array', items: { type: 'string' }, description: 'Contact ids to take off the share.' },
            port: { type: 'number', description: 'Revoke every live share of this port.' },
          },
        },
      },
      async (a, ctx) => {
        const session = await kit.ownSession(undefined, ctx)
        if (str(a.shareId) && Array.isArray(a.people)) {
          let out: Json = null
          for (const p of a.people as unknown[]) out = await shares.revokePerson(a.shareId, String(p), session.id, ctx.employeeId)
          return ok({ share: shareOut(out) as unknown as Json, removed: (a.people as unknown[]).length })
        }
        const ids: string[] = []
        if (str(a.shareId)) ids.push(a.shareId)
        else if (typeof a.port === 'number') {
          for (const v of await shares.list(session.id)) {
            const x = v as Record<string, Json>
            if (x.port === a.port && (x.status === 'active' || x.status === 'pending')) ids.push(x.id as string)
          }
        } else return fail('give shareId, or port to revoke every share of it')
        const revoked: Json[] = []
        for (const id of ids) revoked.push(shareOut(await shares.revoke(id, session.id, ctx.employeeId)) as unknown as Json)
        return ok({ revoked: revoked.length, shares: revoked })
      },
    )
  }

  kit.tool(
    {
      name: 'env.status',
      description:
        "This session's environment at a glance: whether it runs, its exposed ports with their links (url: the app's own address; dashboardUrl: the session's Preview tab), its desktop, and the live shares of its ports (env.share) with their links, audiences and expiry.",
      effect: 'read',
    },
    async (_a, ctx) => {
      const session = await kit.ownSession(undefined, ctx)
      const env = envOf(session)
      if (!env) return ok({ status: 'none', note: 'this session has no environment: env.up starts one' })
      const info = await runtime.getEnv(env.id)
      const ports = exposedOf(env)
      const live = shares
        ? (await shares.list(session.id))
            .filter((v) => {
              const x = v as Record<string, Json>
              return x.envId === env.id && (x.status === 'active' || x.status === 'pending')
            })
            .map(shareOut)
        : []
      return ok({
        envId: env.id,
        name: env.name,
        status: info?.status ?? 'missing',
        ...(ports.length ? { previews: ports.map((port) => previewOf(session.id, env.id, port)) } : {}),
        ...(env.desktop ? { desktop: desktopOf(session.id, publicUrl) } : {}),
        ...(shares ? { shares: live } : {}),
        ...(!info ? { note: 'the environment is gone: env.up starts a new one' } : {}),
      } as unknown as Json)
    },
  )

  kit.tool(
    {
      name: 'env.screenshot',
      description:
        "See the desktop of this session's environment (env.up with desktop: true): saves a PNG of the whole screen to your files and returns its path. Look at it with image.view { path }.",
      effect: 'non_idempotent',
      params: {
        properties: {
          path: {
            type: 'string',
            description:
              'Where to save it in your files, e.g. /screenshots/login.png. Default: /screenshots/<environment>-<time>.png.',
          },
        },
      },
    },
    async (a, ctx) => {
      const session = await kit.ownSession(undefined, ctx)
      const env = envOf(session)
      if (!env) return fail('this session has no environment: call env.up with desktop: true first')
      if (!env.desktop) return fail('the environment has no desktop: env.down, then env.up with desktop: true')
      if (!runtime.screenshot) return fail('this deployment has no desktops')
      const path = str(a.path) ?? screenshotPath(env.name, ctx.clock.iso())
      if (!/\.png$/i.test(path)) return fail('path must end in .png')
      const output = await kit.once('env.screenshot', ctx, async () => {
        const png = Buffer.from(await runtime.screenshot!(env.id))
        const file = await kit.deps.files.write(ctx.employeeId, path, png.toString('base64'), {
          encoding: 'base64',
          mime: 'image/png',
          actor: kit.actor(ctx),
        })
        const size: Record<string, Json> = png.length >= 24 ? { width: png.readUInt32BE(16), height: png.readUInt32BE(20) } : {}
        return {
          path: file.path,
          bytes: png.length,
          ...size,
          envId: env.id,
          note: `Look at it with image.view { path: "${file.path}" }.`,
        }
      })
      return ok(output)
    },
  )

  const capturer = kit.deps.envCapture
  if (capturer)
    kit.tool(
      {
        name: 'env.capture',
        description: `Record a short demo of your environment's app, like a reviewer would see it: a browser next to the environment opens http://main:<port><path> (the dev server must listen on 0.0.0.0), follows steps, and saves PNG screenshots and a WebM video to your files under /captures/<date>-<name>/ (/files/captures/… in the environment), with steps.json. Steps (at most ${capturer.limits.maxSteps}, ${Math.round(capturer.limits.budgetMs / 1000)} s together): { goto: '/path' }, { click: 'CSS selector or visible text' }, { type: { into: 'selector, label or placeholder', text } }, { press: 'Enter' | 'Tab' | 'Escape' | 'Control+a' … }, { wait: ms ≤ ${capturer.limits.maxWaitMs} }, { waitFor: 'selector or text' }, { scroll: px }, { shot: 'label' }. screenshots: 'end' (default: one at the end, plus each shot step) or 'each' (after every step). The browser reaches only the environment's own app: no internet, no cookies, no secrets, so a page that needs a sign-in shows its sign-in page unless the dev server lets it in. A failed step stops the capture and says which, with a screenshot of that moment. Look at the screenshots with image.view before posting them anywhere: they come from a dev environment and can show private data. For a merge request, capture the base branch and yours with the same steps and post them as a before/after comment (skill "Showing a UI change").`,
        effect: 'non_idempotent',
        params: {
          properties: {
            port: { type: 'number', description: 'The port the app listens on. Default: the only exposed port.' },
            path: { type: 'string', description: "Where to open, e.g. '/settings'. Default '/'." },
            steps: {
              type: 'array',
              items: { type: 'object' },
              description:
                "e.g. [{ click: 'Settings' }, { type: { into: 'Email', text: 'ana@example.com' } }, { press: 'Enter' }, { waitFor: 'Saved' }, { shot: 'saved' }]",
            },
            screenshots: { type: 'string', enum: ['end', 'each'] },
            video: { type: 'boolean', description: 'Record a video (demo.webm). Default true.' },
            fps: {
              type: 'number',
              description: 'The video frame rate, 1–30. Default 24; 10 keeps a long recording small.',
            },
            viewport: {
              type: 'object',
              properties: { width: { type: 'number' }, height: { type: 'number' } },
              description: 'Default 1280×800; e.g. 390×844 for a phone.',
            },
            name: { type: 'string', description: "Names the folder, e.g. 'login-before'. Default 'capture'." },
          },
        },
      },
      async (a, ctx) => {
        const session = await kit.ownSession(undefined, ctx)
        const env = envOf(session)
        if (!env) return fail('this session has no environment: env.up first, with the app running (start or env.exec)')
        const ports = exposedOf(env)
        const port = a.port ?? (ports.length === 1 ? ports[0] : undefined)
        if (port === undefined)
          return fail(
            ports.length ? 'which port? the environment exposes several' : 'port is required: the port your app listens on',
            { ports },
          )
        if (!Number.isInteger(port) || port < 1 || port > 65535) return fail('port must be 1–65535')
        const path = str(a.path) ?? '/'
        const badPath = invalidAppPath(path)
        if (badPath) return fail(`path ${badPath}`)
        let steps: CaptureStep[]
        let viewport: { width: number; height: number }
        let fps: number
        try {
          steps = parseCaptureSteps(a.steps, capturer.limits)
          viewport = parseViewport(a.viewport)
          fps = parseFps(a.fps, capturer.limits)
        } catch (e) {
          return fail(errorMessage(e), { issues: ((e as { issues?: string[] }).issues ?? []) as Json })
        }
        if (a.screenshots !== undefined && a.screenshots !== 'end' && a.screenshots !== 'each')
          return fail("screenshots must be 'end' or 'each'")
        const info = await runtime.getEnv(env.id)
        if (info?.status !== 'running') return fail('the environment is not running: env.up starts it again')
        const output = await kit.once('env.capture', ctx, async () => {
          const r = await capturer.capture({
            envId: env.id,
            port,
            path,
            steps,
            screenshots: a.screenshots ?? 'end',
            video: a.video !== false,
            viewport,
            fps,
          })
          const dir = await captureDir(ctx.employeeId, ctx.clock.iso(), str(a.name) ?? 'capture')
          const write = async (name: string, bytes: Uint8Array, mime: string) => {
            const f = await kit.deps.files.write(ctx.employeeId, `${dir}/${name}`, Buffer.from(bytes).toString('base64'), {
              encoding: 'base64',
              mime,
              actor: kit.actor(ctx),
            })
            return f.path
          }
          const files: Record<string, Json>[] = []
          const seen = new Set<string>()
          for (const s of r.shots) {
            let name = `step-${String(s.step).padStart(2, '0')}-${s.label}.png`
            for (let n = 2; seen.has(name); n++) name = `step-${String(s.step).padStart(2, '0')}-${s.label}-${n}.png`
            seen.add(name)
            files.push({
              path: await write(name, s.bytes, 'image/png'),
              kind: 'screenshot',
              label: s.label,
              step: s.step,
              bytes: s.bytes.length,
              width: s.width,
              height: s.height,
            })
          }
          if (r.video)
            files.push({
              path: await write('demo.webm', r.video.bytes, 'video/webm'),
              kind: 'video',
              bytes: r.video.bytes.length,
              seconds: Math.round(r.video.durationMs / 100) / 10,
            })
          const record = {
            url: r.url,
            viewport: r.viewport,
            at: ctx.clock.iso(),
            steps: steps as unknown as Json,
            results: r.steps as unknown as Json,
            ...(r.failed ? { failed: r.failed } : {}),
            ...(r.notes.length ? { notes: r.notes } : {}),
            files: files.map((f) => f.path),
          }
          const stepsPath = await write(
            'steps.json',
            new TextEncoder().encode(`${JSON.stringify(record, null, 2)}\n`),
            'application/json',
          )
          const shots = files.filter((f) => f.kind === 'screenshot').length
          const said = [
            `${shots} screenshot${shots === 1 ? '' : 's'}`,
            ...(r.video ? [`a ${Math.max(1, Math.round(r.video.durationMs / 1000))} s video`] : []),
          ].join(' and ')
          return {
            dir,
            files: files as Json,
            stepsFile: stepsPath,
            url: r.url,
            steps: r.steps.map((s) => ({ index: s.index, kind: s.kind, ok: s.ok, ...(s.error ? { error: s.error } : {}) })),
            ...(r.failed ? { failed: r.failed } : {}),
            ...(r.notes.length ? { notes: r.notes } : {}),
            description: r.failed
              ? `Stopped at step ${r.failed.index} (${r.failed.kind}): ${r.failed.error}. Saved ${said} in ${dir}; the last screenshot shows that moment.`
              : `Captured ${r.url} (${r.viewport.width}×${r.viewport.height}, ${steps.length} step${steps.length === 1 ? '' : 's'}): ${said} in ${dir} (${FILES_MOUNT}${dir} in the environment).`,
            note: `Look at each screenshot with image.view { path } before you post it: a dev environment can show private data. Attach them with chat.post/Slack upload_file, or to a merge request with mcp.gitlab.comment_with_files (GitHub: mcp.github.comment_with_files links them).`,
          } as Json
        })
        return ok(output)
      },
    )

  /** A new folder for a capture: /captures/<date>-<name>, with -2, -3… when it is taken. */
  const captureDir = async (employeeId: string, at: string, name: string) => {
    const slug =
      name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40) || 'capture'
    const base = `/captures/${at.slice(0, 10)}-${slug}`
    const taken = new Set((await kit.deps.files.list(employeeId, '/captures').catch(() => [])).map((e) => e.path))
    let dir = base
    for (let n = 2; taken.has(dir); n++) dir = `${base}-${n}`
    return dir
  }

  kit.tool(
    {
      name: 'env.down',
      description: "Tear down this session's environment (containers, network, volumes).",
      effect: 'idempotent',
    },
    async (_a, ctx) => {
      const session = await kit.ownSession(undefined, ctx)
      const env = envOf(session)
      if (!env) return ok({ down: true, note: 'there was no environment' })
      await runtime.destroyEnv(env.id)
      injected.delete(env.id)
      await kit.patchMeta(session.id, (m) => {
        delete m.env
        return m
      })
      kit.deps.bus?.publish('env.changed', { sessionId: session.id, envId: env.id, op: 'down' })
      return ok({ down: true, envId: env.id } as Json)
    },
  )
}

/**
 * env.exec's argv: a list as it is, a string through `sh -c`. A string that is a JSON list of
 * strings is that list: live, models passed '["sh","-c","…"]' as a string and sh ran it as a name.
 */
export function argvOf(cmd: unknown): string[] {
  if (typeof cmd !== 'string') return (cmd as unknown[]).map(String)
  const t = cmd.trim()
  if (t.startsWith('[') && t.endsWith(']')) {
    try {
      const v = JSON.parse(t) as unknown
      if (Array.isArray(v) && v.length && v.every((x) => typeof x === 'string')) return v
    } catch {}
  }
  return ['sh', '-c', cmd]
}

/** A command that only sleeps (`sleep 5`, `["sleep", "5"]`, `sh -c "sleep 5"`): a wait, which needs no environment. */
export function plainSleep(cmd: string[]): boolean {
  const line = cmd[0] === 'sh' && cmd[1] === '-c' && cmd.length === 3 ? cmd[2]! : cmd.join(' ')
  return /^\s*sleep\s+\d+(\.\d+)?[smh]?\s*;?\s*$/.test(line)
}

/** How soon a SIGTERM (exit 143) counts as the command's own `pkill -f` matching the shell that ran it. */
const SELF_KILL_MS = 5000

/** `pkill -f` / `pgrep -f` (any flags with f), which match full command lines: the shell running them has the pattern too. */
const PKILL_F = /\bp(?:kill|grep)\b(?:\s+-{1,2}[\w-]+)*?\s+-[A-Za-z]*f/

/**
 * A hint for a failed env.exec: a `pkill -f`/`pgrep -f` that killed its own shell (live, exit 143 in ~45 ms), else
 * what git needs there (`gitHint`).
 */
export function execHint(cmd: string[], r: { exitCode: number; durationMs?: number; stdout: string; stderr: string }) {
  if (r.exitCode === 143 && (r.durationMs ?? 0) < SELF_KILL_MS && PKILL_F.test(cmd.join(' ')))
    return "Exit 143 (SIGTERM) right away: the pkill -f pattern matched your own shell, whose command line holds the pattern. Anchor it to the program (pkill -f '^python app.py', pgrep -f '^node server'), or find the PID (ps aux) and kill it. For start commands, env.up { restartStart: true } restarts them."
  return gitHint(`${r.stderr}\n${r.stdout}`)
}

/**
 * What to do instead when git fails in an environment the way it always does there. Live, models cloned over
 * https (no credentials, so "could not read Username") and fetched in a read-only copy, then gave up or read stale code.
 */
export function gitHint(stderr: string): string | undefined {
  if (
    /could not read (Username|Password) for 'https?:|terminal prompts disabled|Authentication failed for 'https?:/i.test(stderr)
  )
    return "Environments have no git credentials. Bring a repository in with env.up { repos: [...] } (or git.checkout it), or read it with the git host's tools (mcp.gitlab.get_file or mcp.github.get_file, list_tree)."
  if (/FETCH_HEAD[^\n]*Read-only file system/i.test(stderr))
    return "This repository copy is read-only and pinned to the commit env.up mounted: it can't fetch. For newer code, env.down then env.up to mount it again, or read the branch with the git host's tools (mcp.gitlab.get_file or mcp.github.get_file)."
  // Live, `git stash` in a checkout failed on the history (mounted read-only) with no word on how to work.
  if (
    /Read-only file system/i.test(stderr) &&
    /\.lock\b|\/refs\/|\/worktrees\/|\.git\/|\/objects\/|\/(config|index|logs|HEAD|ORIG_HEAD)\b|stash/i.test(stderr)
  )
    return "The git history (.git) is mounted read-only in environments: commit, stash, checkout -b, reset, merge and rebase fail inside. Files in a checkout are writable: edit them, then commit and push with git.commit and git.push (your session's branch; git.checkout for another). To set changes aside, copy the files (e.g. to /tmp) or commit them on your branch with git.commit."
  return undefined
}

/**
 * The Slack conversation a run was asked in (its cause event's subject, `slack:<channel>/<ts>`), and whether it's
 * one person's (a DM): links shared there go to its members, and personal links only into a DM.
 */
async function slackConversationOf(
  kit: {
    deps: {
      events: { get(id: string): Promise<{ data: { subject?: { system: string; id: string }; payload?: unknown } } | null> }
    }
  },
  eventId: string | undefined,
): Promise<{ channel: string; oneToOne: boolean } | null> {
  if (!eventId) return null
  const event = await kit.deps.events.get(eventId).catch(() => null)
  const subject = event?.data.subject
  if (subject?.system !== 'slack') return null
  const channel = subject.id.split('/')[0] ?? ''
  if (!/^[CDG][A-Z0-9]+$/.test(channel)) return null
  const type = (event?.data.payload as { channel_type?: unknown } | undefined)?.channel_type
  return { channel, oneToOne: channel.startsWith('D') || type === 'im' }
}

/** A file or directory shared with the employee, as an environment mounts it. */
interface SharedMount {
  owner: string
  /** The path in the owner's files. */
  path: string
  hostPath: string
  /** `/shared/<owner><path>`. */
  containerPath: string
  writable: boolean
}

/**
 * The live grants to the employee's contact from other employees (not dangling), as mounts under
 * `/shared/<owner>`: read-only, or read-write for a write grant. Paths that would leave the owner's
 * directory are skipped, and a grant inside another one of the same owner that gives no more is
 * mounted through the outer one.
 */
async function sharedMounts(
  kit: Kit,
  filesRoot: string,
  employeeId: string,
  contactId: string | undefined,
): Promise<SharedMount[]> {
  if (!contactId) return []
  const out: SharedMount[] = []
  for (const g of await kit.deps.files.sharedWith(contactId).catch(() => [])) {
    const { ownerEmployeeId: owner, path, permission } = g.data
    if (owner === employeeId || !/^[A-Za-z0-9_-]+$/.test(owner) || typeof path !== 'string' || !path.startsWith('/')) continue
    if (path.split('/').some((p) => p === '..' || p === '.')) continue
    if (await kit.deps.files.isDangling(g).catch(() => true)) continue
    const ownerRoot = resolve(filesRoot, owner)
    const hostPath = resolve(ownerRoot, `.${path}`)
    if (hostPath !== ownerRoot && !hostPath.startsWith(`${ownerRoot}/`)) continue
    const containerPath = `${SHARED_MOUNT}/${owner}${path === '/' ? '' : path.replace(/\/+$/, '')}`
    out.push({ owner, path, hostPath, containerPath, writable: permission === 'write' })
  }
  return out
    .sort((a, b) => a.containerPath.localeCompare(b.containerPath))
    .filter(
      (m, _i, all) =>
        !all.some((o) => o !== m && m.containerPath.startsWith(`${o.containerPath}/`) && (o.writable || !m.writable)),
    )
}
