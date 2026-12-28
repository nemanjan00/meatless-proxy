import { ManualClock, NotFoundError, createEventBus, createHooks, memoryLogger, newId, type Json } from '@mp/core'
import { createChat, createChatAttachments, createImageDescriber, type ImageDescribeMode } from '@mp/chat'
import { createChecklists } from '@mp/checklists'
import { fakeRuntime } from '@mp/containers'
import { createEnvCapturer } from '@mp/screenshots'
import { fakeDatabaseAdapter } from '@mp/database'
import { createDatabases } from '@mp/databases'
import { createDirectory } from '@mp/directory'
import { createEvents } from '@mp/events'
import { createApps } from '@mp/apps'
import { createArtifacts } from '@mp/artifacts'
import { SKILLS_DIR, SKILLS_OWNER, createFiles } from '@mp/files'
import { fakeGitCache } from '@mp/git'
import { createMemory } from '@mp/memory'
import type { ModelClient } from '@mp/model'
import { createDocs, createRecords } from '@mp/records'
import { createSandbox, fakeSandboxRuntime } from '@mp/sandbox'
import { createSessions } from '@mp/sessions'
import { createSkillTree, createSkills, memorySkillBlobs } from '@mp/skills'
import { memorySecretStore } from '@mp/secrets'
import { memoryStore } from '@mp/store'
import { createToolRegistry, type ToolContext } from '@mp/tools'
import { createUsage, type LimitDefaults } from '@mp/usage'
import { DEFAULT_TOOLSET, registerStdlib, type StdlibDeps, type WorktreeFs } from '../src/index.ts'

export const REPO = 'https://github.com/acme/billing.git'

/** A worktree filesystem in memory that also tells the fake git cache about writes. */
export function memoryWorktreeFs(onWrite: (root: string, rel: string, content: string) => void) {
  const files = new Map<string, string>()
  const executables = new Set<string>()
  const fs: WorktreeFs & { files: Map<string, string>; executables: Set<string> } = {
    files,
    executables,
    async setExecutable(root, rel, executable) {
      if (executable) executables.add(`${root}/${rel}`)
      else executables.delete(`${root}/${rel}`)
    },
    async read(root, rel) {
      const v = files.get(`${root}/${rel}`)
      if (v === undefined) throw new NotFoundError('file', rel)
      return v
    },
    async write(root, rel, content) {
      files.set(`${root}/${rel}`, content)
      onWrite(root, rel, content)
    },
    async writeBytes(root, rel, bytes) {
      const content = `base64:${Buffer.from(bytes).toString('base64')}`
      files.set(`${root}/${rel}`, content)
      onWrite(root, rel, content)
    },
    async list(root, rel) {
      const prefix = rel ? `${root}/${rel}/` : `${root}/`
      const out = new Map<string, 'file' | 'dir'>()
      for (const k of files.keys()) {
        if (!k.startsWith(prefix)) continue
        const rest = k.slice(prefix.length).split('/')
        out.set(rest[0]!, rest.length > 1 ? 'dir' : 'file')
      }
      return [...out].map(([name, type]) => ({ name, type }))
    },
  }
  return fs
}

export interface StackOptions {
  git?: boolean
  containers?: boolean
  /** The code.run sandbox (on a fake runtime whose kernels run JavaScript). Default on. */
  sandbox?: boolean
  defaults?: StdlibDeps['config']['defaults']
  /** Deployment defaults of the usage service. */
  usageDefaults?: LimitDefaults
  /** Replaces the default `enqueueRun` (which only records ids). */
  enqueueRun?: (runId: string) => Promise<void>
  /** Whether the model can see images (image.view). Default on. */
  vision?: boolean
  /** Saved image descriptions, made by this model (e.g. a scripted one). Default: none. */
  describeModel?: ModelClient
  describeMode?: ImageDescribeMode
  /** Where employee files are on disk (config.filesDir): env.up mounts them at /files. Default: none. */
  filesDir?: string
  /** projects.create_local (a fake that writes the project and its member link). Default on. */
  localProjects?: boolean
  /** Tools on demand (tools.find, tools.load). Default on. */
  toolsOnDemand?: boolean
  /** Secret values for env.up `secrets`. Default: none (environments get no secrets). */
  envSecrets?: StdlibDeps['envSecrets']
  /** PUBLIC_URL: links the tools give are absolute with it. Default: none (paths). */
  publicUrl?: string
  /** Whether the fake shares allow public ones. Default false. */
  publicShares?: boolean
  /** Shares of a port (env.share): a fake in memory. Default on. */
  previewShares?: boolean
  /** The preview origin's domain: previews get their own address there (deps.previewUrl). Default: none. */
  previewDomain?: string
  /** Tool calls one code.run cell may make (code mode). Default: the stdlib's (200). */
  codeMaxToolCalls?: number
  /** env.capture (a capturer on the fake runtime: play it with `playEnvCaptures`). Default on. */
  envCapture?: boolean
  /** The skill tree at /skills (files read-only there, skills.load with folders). Default off. */
  skillTree?: boolean
  /** The `skills.run_scripts` flag, as skills.load reads it. Default: not wired (off). */
  skillScripts?: boolean
  /** Names of conversation places (`slack:<channel id>`), for channel skills. Default: none. */
  placeName?: StdlibDeps['placeName']
}

/** Where a session's checkout is on disk (git.checkout no longer says: it isn't a path for the model). */
export async function checkoutPath(
  t: { sessions: { require(id: string): Promise<{ data: { meta?: Record<string, unknown> } }> } },
  sessionId: string,
  index = 0,
): Promise<string> {
  const s = await t.sessions.require(sessionId)
  return ((s.data.meta?.worktrees ?? []) as { path: string }[])[index]!.path
}

export async function stack(opts: StackOptions = {}) {
  const clock = new ManualClock(Date.UTC(2026, 8, 29, 9))
  const bus = createEventBus()
  const store = memoryStore({ bus })
  const records = createRecords({ store, bus })
  const docs = createDocs(records)
  const directory = createDirectory({ records, clock })
  const sessions = createSessions({ records, clock, bus })
  const events = createEvents({ records, clock, bus })
  const files = createFiles({ records, ...(opts.skillTree ? { skillsOwner: SKILLS_OWNER } : {}) })
  const attachments = createChatAttachments({ records, storage: files.storage, clock })
  const artifacts = createArtifacts({ records, storage: files.storage, files, clock, bus })
  const chat = createChat({
    records,
    events,
    clock,
    bus,
    attachments,
    resolveName: async (name) => {
      const emp = await directory.employees.byHandle(name)
      if (emp) return { type: 'employee', employeeId: emp.id, contactId: emp.data.contactId }
      const c = await directory.contacts.byHandle('mp', name)
      return c ? { type: 'person', contactId: c.id } : null
    },
    resolveSessionSlug: async (employeeId, slug) => (await sessions.bySlug(employeeId, slug))?.id ?? null,
  })
  const memory = createMemory({ records, clock })
  const skills = createSkills({ records })
  const skillBlobs = memorySkillBlobs()
  const skillTree = opts.skillTree
    ? createSkillTree({ skills, storage: files.storage, blobs: skillBlobs, owner: SKILLS_OWNER, dir: SKILLS_DIR })
    : undefined
  const checklists = createChecklists({ records, sessions, clock, bus })
  const usage = createUsage({ records, clock, bus, ...(opts.usageDefaults ? { defaults: opts.usageDefaults } : {}) })
  const git = fakeGitCache({ now: () => clock.now() })
  const containers = fakeRuntime({ clock })
  const apps = createApps({ records, storage: files.storage, files, runtime: containers, clock, bus })
  const sandboxRuntime = fakeSandboxRuntime({ clock })
  const sandbox = createSandbox({ runtime: sandboxRuntime, files, image: 'mp-sandbox:test', clock, reapIntervalMs: 0 })
  const tools = createToolRegistry()
  const hooks = createHooks()
  const logger = memoryLogger()
  const enqueued: string[] = []
  const woken: string[] = []
  const worktreeFs = memoryWorktreeFs((root, rel, content) => git.writeFile(root, rel, content))

  const describer = opts.describeModel
    ? createImageDescriber({
        records,
        attachments,
        model: opts.describeModel,
        vision: opts.vision ?? true,
        clock,
        ...(opts.describeMode ? { mode: opts.describeMode } : {}),
      })
    : undefined
  /** What projects.create_local asked for. */
  const localCreated: { name: string; description?: string; employeeId: string }[] = []
  const localProjects: NonNullable<StdlibDeps['localProjects']> = {
    async create(input) {
      localCreated.push({
        name: input.name,
        employeeId: input.employeeId,
        ...(input.description ? { description: input.description } : {}),
      })
      const slug = input.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')
      const p = await directory.projects.create(
        { name: input.name, repositories: [{ url: `local:${slug}`, defaultBranch: 'main' }] },
        { actor: input.actor },
      )
      const emp = await directory.employees.require(input.employeeId)
      await directory.projects.addMember(p.id, emp.data.contactId, 'member', {}, { actor: input.actor })
      return { projectId: p.id, name: input.name, url: `local:${slug}`, defaultBranch: 'main' }
    },
  }
  // Employees' webhooks, in memory: enough for the webhooks.* tools (the server's own are tested there).
  const webhookList: { id: string; employeeId: string; [k: string]: unknown }[] = []
  // Shares of a port, in memory: enough for env.share / env.unshare / env.status (the server's own are tested there).
  const shareList: Record<string, unknown>[] = []
  const previewShares: NonNullable<StdlibDeps['previewShares']> = {
    async create(input) {
      const audience = (input.audience as string | undefined) ?? 'session'
      if (!['session', 'people', 'company', 'public', 'slack_channel'].includes(audience)) throw new Error('bad audience')
      if (audience === 'slack_channel' && !/^[CG][A-Z0-9]+$/.test(String(input.slackChannel))) throw new Error('bad channel')
      if (audience === 'public' && !opts.publicShares) throw new Error('public shares are off')
      const id = `psh_${shareList.length + 1}`
      const base = opts.publicUrl ? opts.publicUrl.replace(/\/+$/, '') : ''
      const env = (await sessions.require(input.sessionId)).data.meta?.env as { id?: string } | undefined
      const envId = String(env?.id)
      const origin = opts.previewDomain ? `https://${envId.toLowerCase()}-${input.port}.${opts.previewDomain}` : null
      if (audience === 'people' && (!Array.isArray(input.people) || !input.people.length)) throw new Error('people is empty')
      const share = {
        id,
        sessionId: input.sessionId,
        envId,
        port: input.port,
        audience,
        ...(Array.isArray(input.people) ? { people: input.people } : {}),
        ...(audience === 'slack_channel' ? { slackChannel: input.slackChannel } : {}),
        ...(audience === 'people'
          ? {
              personal: (input.people as string[]).map((contactId) => ({
                contactId,
                ...(origin ? { url: `${origin}/__mp_preview/s/${id}.${contactId}.key` } : {}),
              })),
            }
          : {}),
        ...(origin && audience !== 'public' ? { previewUrl: `${origin}/` } : {}),
        status: audience === 'public' ? 'pending' : 'active',
        url: `${base}/p/${id}`,
        createdBy: `employee:${input.employeeId}`,
        expiresAt: new Date(clock.now() + 24 * 3600_000).toISOString(),
        accessCount: 0,
      }
      shareList.push(share)
      return share as never
    },
    async revoke(id, sessionId) {
      const x = shareList.find((s) => s.id === id && s.sessionId === sessionId)
      if (!x) throw new Error(`share not found: ${id}`)
      x.status = 'revoked'
      return x as never
    },
    async revokePerson(id, contactId, sessionId) {
      const x = shareList.find((s) => s.id === id && s.sessionId === sessionId)
      const p = (x?.personal as { contactId: string; revokedAt?: string }[] | undefined)?.find((y) => y.contactId === contactId)
      if (!p) throw new Error(`not on the share: ${contactId}`)
      p.revokedAt = new Date(clock.now()).toISOString()
      return x as never
    },
    list: async (sessionId) => shareList.filter((s) => s.sessionId === sessionId) as never,
    publicAllowed: () => opts.publicShares === true,
  }
  const databaseAdapter = fakeDatabaseAdapter({
    tables: {
      orders: [
        { id: 1, status: 'paid' },
        { id: 2, status: 'open' },
      ],
    },
  })
  const databases = createDatabases({
    records,
    secrets: memorySecretStore({ clock }),
    adapters: [databaseAdapter],
    clock,
    logger,
    bus,
  })

  const deps: StdlibDeps = {
    ...(opts.previewShares === false ? {} : { previewShares }),
    ...(opts.previewDomain
      ? { previewUrl: (envId: string, port: number) => `https://${envId.toLowerCase()}-${port}.${opts.previewDomain}/` }
      : {}),
    webhooks: {
      list: async (employeeId) => webhookList.filter((w) => w.employeeId === employeeId),
      create: async (body) => {
        const webhook = { id: `whk_${webhookList.length + 1}`, employeeId: String(body.employeeId), ...body }
        webhookList.push(webhook)
        return { webhook }
      },
      update: async (id, body) => Object.assign(webhookList.find((w) => w.id === id) ?? {}, body),
    },
    records,
    docs,
    sessions,
    events,
    chat,
    directory,
    memory,
    skills,
    ...(skillTree ? { skillTree } : {}),
    ...(opts.skillScripts !== undefined ? { skillScripts: async () => opts.skillScripts === true } : {}),
    ...(opts.placeName ? { placeName: opts.placeName } : {}),
    files,
    checklists,
    usage,
    attachments,
    artifacts,
    apps,
    databases,
    vision: { enabled: opts.vision ?? true },
    ...(describer ? { describer } : {}),
    ...(opts.git === false ? {} : { git }),
    ...(opts.containers === false ? {} : { containers }),
    ...(opts.containers === false || opts.envCapture === false
      ? {}
      : { envCapture: createEnvCapturer({ runtime: containers, image: 'mp-screenshot' }) }),
    ...(opts.sandbox === false ? {} : { sandbox }),
    ...(opts.localProjects === false ? {} : { localProjects }),
    ...(opts.envSecrets ? { envSecrets: opts.envSecrets } : {}),
    enqueueRun:
      opts.enqueueRun ??
      (async (id) => {
        enqueued.push(id)
      }),
    wakeRun: async (id) => {
      woken.push(id)
      return false
    },
    clock,
    logger,
    bus,
    config: {
      worktreesRoot: '/wt',
      pushPolicy: { allow: ['mp/**'], protected: ['main', 'master', 'release/**'] },
      ...(opts.defaults ? { defaults: opts.defaults } : {}),
      ...(opts.filesDir ? { filesDir: opts.filesDir } : {}),
      ...(opts.toolsOnDemand === false ? { toolsOnDemand: false } : {}),
      ...(opts.publicUrl ? { publicUrl: opts.publicUrl } : {}),
      ...(opts.codeMaxToolCalls !== undefined ? { codeMaxToolCalls: opts.codeMaxToolCalls } : {}),
    },
    worktreeFs,
  }
  const names = registerStdlib(tools, deps)

  const employee = await directory.employees.create({
    name: 'Billing Bot',
    personality: 'Dry humour. Signs off with a tidy commit message.',
    toolAllow: ['**'],
    git: { name: 'Billing Bot', email: 'billing-bot@example.com' },
  })
  const ana = await directory.contacts.create({
    name: 'Ana Lima',
    handles: [{ system: 'mp', id: 'ana' }],
    email: 'ana@example.com',
    role: 'Backend engineer',
  })
  const project = await directory.projects.create({
    name: 'Billing',
    aliases: ['payments'],
    description: 'Invoices and payments.',
    repositories: [{ url: REPO, defaultBranch: 'main' }],
  })
  await directory.projects.setOwner(project.id, ana.id)

  const newSession = (title = 'Work', employeeId = employee.id) =>
    sessions.create({
      employeeId,
      title,
      toolset: [...DEFAULT_TOOLSET],
      entries: [{ kind: 'system', content: { text: `You are ${title}.` } }],
    })

  /** A running run in a session, like the runner would have. */
  const startRun = async (sessionId: string, text = 'do it', requesterId?: string) => {
    const run = await sessions.createRun({
      sessionId,
      cause: { type: 'manual' },
      ...(requesterId ? { requesterId } : {}),
      input: [{ kind: 'user', content: { text } }],
    })
    return sessions.transition(run.id, 'queued', 'running')
  }

  const session = await newSession()
  const run = await startRun(session.id, 'do it', ana.id)

  const ctxFor = (sessionId: string, runId: string, over: Partial<ToolContext> = {}): ToolContext => {
    const callId = over.callId ?? newId('call')
    return {
      employeeId: employee.id,
      sessionId,
      runId,
      callId,
      idempotencyKey: `${runId}:0:${callId}`,
      requesterId: ana.id,
      secrets: {},
      signal: new AbortController().signal,
      logger,
      clock,
      emit: () => {},
      ...over,
    }
  }
  const ctx = (over: Partial<ToolContext> = {}) => ctxFor(session.id, run.id, over)

  /** Calls a tool as the main session's run. */
  const call = (name: string, args: unknown = {}, c: ToolContext = ctx()) => tools.execute(name, args, c)
  /** Calls a tool and returns its output, failing the test on a tool error. */
  const out = async (name: string, args: unknown = {}, c: ToolContext = ctx()): Promise<any> => {
    const r = await call(name, args, c)
    if (r.isError) throw new Error(`${name} failed: ${JSON.stringify(r.output)}`)
    return r.output
  }
  /** Appends an assistant tool call and its result to a run, like the runner does. Returns the tool call id. */
  const recordCall = async (runId: string, name: string, output: Json, isError = false) => {
    const id = newId('call')
    await sessions.append(runId, { kind: 'assistant', content: { text: null, toolCalls: [{ id, name, arguments: '{}' }] } })
    const entry = await sessions.append(runId, {
      kind: 'tool_result',
      content: { toolCallId: id, name, output, ...(isError ? { isError: true } : {}) },
    })
    return { callId: id, entryId: entry.id }
  }

  return {
    clock,
    bus,
    store,
    records,
    docs,
    directory,
    sessions,
    events,
    chat,
    memory,
    skills,
    skillTree,
    skillBlobs,
    files,
    attachments,
    artifacts,
    apps,
    describer,
    checklists,
    usage,
    git,
    containers,
    sandbox,
    sandboxRuntime,
    tools,
    hooks,
    logger,
    deps,
    names,
    enqueued,
    woken,
    worktreeFs,
    localCreated,
    shareList,
    employee,
    ana,
    project,
    session,
    run,
    newSession,
    startRun,
    ctx,
    ctxFor,
    call,
    out,
    recordCall,
  }
}

export type Stack = Awaited<ReturnType<typeof stack>>
