import { subscriptionScope } from './subscription-presets.ts'
import { ConflictError, NotFoundError, ValidationError, isMpError, type Json } from '@mp/core'
import type { Employee } from '@mp/directory'
import type { AssistantContent, Run, Session, SessionData } from '@mp/sessions'
import type { Actor, Entry, Ref } from '@mp/store'
import type { EffectClass, ToolContext, ToolRegistry, ToolResult } from '@mp/tools'
import { checkForkLimits } from '@mp/usage'
import { employeePrompt } from './prompt.ts'
import { channelSkillsEntry, placeLabeler, placesOfSession } from './channel-skills.ts'
import { projectsEntry } from './projects-entry.ts'
import { requesterEntry } from './requester-entry.ts'
import type { StdlibDeps } from './types.ts'

/** Record kind remembering the output of a tool call by idempotency key, so retries don't repeat the effect. */
export const ONCE_KIND = 'stdlib_once'

/** Session meta keys written by the stdlib itself. `sessions.save_metadata` can't overwrite them. */
export const RESERVED_META = [
  'worktrees',
  'refWorktrees',
  'env',
  'reviewFor',
  'reviews',
  'idem',
  'skills',
  'procedureId',
  'realTask',
  'scheduledTaskId',
  'loadedTools',
  'produced',
] as const

/** Link roles the stdlib uses. */
export const Roles = {
  requestedBy: 'requested_by',
  createdBy: 'created_by',
  procedureFor: 'procedure_for',
  runsProcedure: 'runs_procedure',
  reviews: 'reviews',
  worksOn: 'works_on',
} as const

/** Where a session's checkout is, as recorded in `session.meta.worktrees`. */
export interface WorktreeMeta {
  key: string
  projectId: string
  repoIndex: number
  url: string
  path: string
  branch: string
  /** The commit the worktree started from. */
  baseSha: string
  /** The ref it started from (as asked, else the default branch), when known. git.sync merges from it. */
  base?: string
  /** The base commit of a merge git.sync left in progress: the new `baseSha` once git.commit finishes it. */
  pendingBaseSha?: string
}

/**
 * A read-only worktree of one ref of a project repository (a branch or a commit, detached), made by
 * env.up `repos: [{ project, ref }]` to read another branch next to the session's own checkouts.
 * Recorded in `session.meta.refWorktrees`; never committed to or pushed.
 */
export interface RefWorktreeMeta {
  key: string
  projectId: string
  repoIndex: number
  url: string
  path: string
  ref: string
  /** The commit it is at. */
  sha: string
}

/** The request a router handed over: its event, and the entry the router saw for it. */
interface Origin {
  eventId: string
  entry: Record<string, Json>
}

export interface EnvMeta {
  id: string
  name: string
  /** What env.up said about its network (`via`: proxy, direct or none). */
  network?: Json
  /** What the network setting gave when it started, to tell when it has changed since. */
  networkKey?: string
  /** The project whose allowlist it started with. */
  projectId?: string
  /** Ports exposed as live previews. */
  expose?: number[]
  /** The image it runs (`build`: built from the checkout's Dockerfile), and the profile it came from. */
  image?: string
  profile?: string
  /** Whether it has a desktop. */
  desktop?: boolean
  /** Whether the employee's files are mounted at /files (environments started before that aren't). */
  files?: boolean
  /** Whether the skill tree is mounted at /skills, read-only (environments started before that aren't). */
  skills?: boolean
  /**
   * Its checkouts: `/workspace` and `/repos/<name>`. `ref` and `writable: false` for a read-only worktree
   * of a ref (env.up `repos: [{ project, ref }]`).
   */
  checkouts?: { key: string; path: string; ref?: string; writable?: boolean }[]
  /** Its service containers' names. */
  services?: string[]
  /** The secrets set in its environment variables (env.up `secrets`), by name. */
  secrets?: string[]
  /** Files shared with the employee, mounted at `/shared/<owner><path>` (read-write for a write grant). */
  shared?: { owner: string; path: string; writable?: boolean }[]
  /** Start commands: run after it starts and after every restart, supervised (env.up `start`). */
  start?: string[]
  /** The main container's start time the start commands were last launched for: another one means they need launching. */
  startFor?: string
  /** Exempt from the idle stop (env.up `keepAlive`), while its session isn't abandoned. */
  keepAlive?: boolean
}

/**
 * Time limits of tools that may take longer than the runner's default per-call timeout (`TOOL_TIMEOUT_S`). A tool
 * with a timeout of its own (code.run, env.exec) gets its maximum plus this grace, so its own limit ends it first.
 */
export const TOOL_TIMEOUT_GRACE_MS = 60_000
/** env.exec's longest timeoutSeconds. */
export const EXEC_MAX_TIMEOUT_S = 3600
/** env.up: pulling or building an image and checking out repositories. */
export const ENV_UP_TIMEOUT_MS = 30 * 60_000
/** git.checkout, git.sync, git.push: a clone or fetch of a big repository. */
export const GIT_NETWORK_TIMEOUT_MS = 15 * 60_000

export interface ParamSpec {
  properties: Record<string, unknown>
  required?: string[]
}

export interface ToolSpecInput {
  name: string
  description: string
  effect: EffectClass
  params?: ParamSpec
  /** Registry tags, e.g. `vision` for tools that need a model that can see images. */
  tags?: string[]
  /** Off unless an allow pattern names its namespace (`ToolDefinition.optIn`), e.g. the HR tools. */
  optIn?: boolean
  /** The call's time limit when the runner's default (`TOOL_TIMEOUT_S`) doesn't fit (`ToolDefinition.timeoutMs`). */
  timeoutMs?: number | 'none'
}

export type Handler = (args: any, ctx: ToolContext) => Promise<ToolResult>

/** Everything the tool modules share. */
export interface Kit {
  deps: StdlibDeps
  registry: ToolRegistry
  names: string[]
  tool(spec: ToolSpecInput, handler: Handler): void
  actor(ctx: ToolContext): Actor
  /** Runs `fn` once per tool call: a retry of the same call (same idempotency key) returns the first output. */
  once(name: string, ctx: ToolContext, fn: () => Promise<Json>): Promise<Json>
  /** A session of the calling employee (`NotFoundError` for anything else, so nothing leaks). */
  ownSession(id: string | undefined, ctx: ToolContext): Promise<Session>
  /** Read-modify-write of a session's meta, compare-and-swap, retried. */
  patchMeta(sessionId: string, fn: (meta: Record<string, Json>) => Record<string, Json>): Promise<Session>
  employee(id: string): Promise<Employee>
  /** The system prompt for a new session of an employee. */
  promptFor(employeeId: string, projectIds?: string[]): Promise<string>
  /** Projects linked to a session, then the ones its employee works on. */
  projectsOf(session: Session): Promise<string[]>
  /** The conversation places a session works in (`slack:<channel id>`…), for channel skills; see channel-skills.ts. */
  placesOf(session: Session): Promise<string[]>
  contactsOf(session: Session): Promise<string[]>
  /** Where to fork "at the current point": the run's tip, minus the assistant message that made this call. */
  currentPoint(ctx: ToolContext): Promise<string | null>
  /**
   * From a router: throws `ValidationError` when another active session of the employee already owns the subject
   * of the event it's routing, so the router forwards it there instead of starting a second session on it.
   */
  refuseOwnedSubject(ctx: ToolContext): Promise<void>
  /** Throws `ValidationError` when forking would break the fork limits. */
  checkLimits(employeeId: string, parent: Session | null, newChildren: number): Promise<void>
  /** Creates a run with a user instruction and queues it. */
  startRun(
    sessionId: string,
    ctx: ToolContext,
    opts: { instruction?: string; type: 'fork' | 'loop'; mode?: 'continuing' | 'ephemeral'; note?: string },
  ): Promise<Run>
}

/** A successful result. Outputs are plain JSON-able objects. */
export const ok = (output: unknown): ToolResult => ({ output: output as Json })
export const fail = (error: string, extra: Record<string, Json> = {}): ToolResult => ({
  output: { error, ...extra },
  isError: true,
})

/** Truncates long text with a note saying how much was left out. */
export function clip(text: string | null | undefined, max = 2000): string {
  const t = text ?? ''
  if (t.length <= max) return t
  return `${t.slice(0, max)}\n… [truncated: ${t.length - max} more characters]`
}

/** One line, at most `max` characters. */
export function line(text: string | null | undefined, max = 160): string {
  const t = (text ?? '').replace(/\s+/g, ' ').trim()
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`
}

export const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined)

export function sessionBrief(s: Session): Record<string, Json> {
  return {
    id: s.id,
    title: s.data.title,
    slug: s.data.slug,
    status: s.data.status,
    ...(s.data.parent ? { parentId: s.data.parent.sessionId } : {}),
  }
}

export function checkRef(ref: unknown, kinds: string[], what = 'ref'): Ref {
  const r = ref as Ref
  if (!r || typeof r !== 'object' || typeof r.kind !== 'string' || typeof r.id !== 'string' || !r.id)
    throw new ValidationError(`${what} must be { kind, id }`)
  if (!kinds.includes(r.kind)) throw new ValidationError(`${what}.kind must be one of ${kinds.join(', ')}`)
  return { kind: r.kind, id: r.id }
}

export const worktreesOf = (s: Session): WorktreeMeta[] =>
  Array.isArray(s.data.meta?.worktrees) ? (s.data.meta!.worktrees as unknown as WorktreeMeta[]) : []

export const refWorktreesOf = (s: Session): RefWorktreeMeta[] =>
  Array.isArray(s.data.meta?.refWorktrees) ? (s.data.meta!.refWorktrees as unknown as RefWorktreeMeta[]) : []

export const envOf = (s: Session): EnvMeta | null => {
  const e = s.data.meta?.env as unknown as EnvMeta | undefined
  return e && typeof e === 'object' && typeof e.id === 'string' ? e : null
}

/** A value at a dot path. */
export function pathValue(obj: unknown, path: string): unknown {
  let cur: any = obj
  for (const part of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = cur[part]
  }
  return cur
}

/** The projects an employee works on: its contact's project links, then any older `scope.projects`. */
export async function assignedProjectsOf(deps: Pick<StdlibDeps, 'directory'>, employee: Employee): Promise<string[]> {
  return [
    ...new Set([
      ...(await deps.directory.projects.forContact(employee.data.contactId)).map((m) => m.project.id),
      ...(employee.data.scope?.projects ?? []),
    ]),
  ]
}

/** The employee prompt as it would be written now, with the skills of its projects and `projectIds`. */
export async function promptForEmployee(
  deps: Pick<StdlibDeps, 'directory' | 'skills' | 'clock'> &
    Partial<Pick<StdlibDeps, 'toolsetFor' | 'offeredToolsetFor'>> & { config?: Pick<StdlibDeps['config'], 'toolsOnDemand'> },
  employeeId: string,
  projectIds: string[] = [],
): Promise<string> {
  const { directory } = deps
  const employee = await directory.employees.require(employeeId)
  const contact = await directory.contacts.require(employee.data.contactId)
  const scope = employee.data.scope ?? {}
  const pids = [...new Set([...(await assignedProjectsOf(deps, employee)), ...projectIds])]
  const procedures = (await Promise.all((scope.procedures ?? []).map((p) => directory.procedures.get(p)))).filter(
    (p) => p !== null,
  )
  const skills = await deps.skills.available({ projectIds: pids })
  return employeePrompt({
    employee,
    contact,
    procedures,
    skills,
    now: deps.clock.iso(),
    toolsOnDemand: deps.config?.toolsOnDemand !== false,
    // The groups it can load: what it's offered now (not an integration it has no token for).
    ...(deps.offeredToolsetFor || deps.toolsetFor
      ? { tools: await (deps.offeredToolsetFor ?? deps.toolsetFor)!(employeeId) }
      : {}),
  })
}

export function createKit(registry: ToolRegistry, deps: StdlibDeps): Kit {
  const { records, sessions, directory } = deps
  /** A session by its slug, of the employee with this handle (default: the caller). */
  const bySlugOf = async (handle: string | undefined, slug: string, ctx: ToolContext) => {
    const emp = handle ? await directory.employees.byHandle(handle) : null
    if (handle && !emp) return null
    return (await sessions.bySlug(emp?.id ?? ctx.employeeId, slug)) ?? null
  }
  if (!records.kinds.has(ONCE_KIND))
    records.kinds.define({
      kind: ONCE_KIND,
      prefix: 'onc',
      description: 'The output of a stdlib tool call, by idempotency key, so a retried call returns it instead of acting again.',
      core: [
        { name: 'tool', type: 'string', required: true },
        { name: 'runId', type: 'string' },
        { name: 'output', type: 'json' },
      ],
    })

  const names: string[] = []

  /**
   * When a router context starts new work, the session it starts subscribes to the subject the router
   * was asked about (the thread, issue or MR), so follow-ups skip the router. It becomes the primary
   * subscriber (the owner, which acts on untagged messages) unless another session already owns it.
   */
  const handOverSubject = async (newSessionId: string, ctx: ToolContext): Promise<Origin | undefined> => {
    const caller = await sessions.get(ctx.sessionId)
    if (caller?.data.meta?.role !== 'router') return undefined
    const run = await sessions.getRun(ctx.runId)
    const eventId = run?.data.cause.eventId
    if (!eventId) return undefined
    const event = await deps.events.get(eventId)
    // The request itself, as the router got it: the new session answers it where it was asked.
    const seen = (await sessions.runHistory(ctx.runId)).find(
      (e) => e.kind === 'event' && (e.content as { eventId?: unknown } | null)?.eventId === eventId,
    )
    const origin: Origin | undefined = seen
      ? { eventId, entry: { ...(seen.content as Record<string, Json>), expectedToAct: true } }
      : undefined
    const subject = event?.data.subject
    if (!subject) return origin
    // One owner per subject: a thread another session already owns (e.g. another employee's) keeps its
    // owner, and this session follows it; tags still reach it.
    const owned = (await deps.events.subscriptions.forSubject(subject)).some(
      (x) => x.data.primary && x.data.sessionId !== newSessionId,
    )
    await deps.events.subscriptions.subscribe(newSessionId, subject, {
      primary: !owned,
      ...subscriptionScope(subject.system),
      actor: { type: 'session', id: ctx.sessionId },
    })
    return origin
  }

  const assignedProjects = (employee: Employee) => assignedProjectsOf(deps, employee)

  /** The channel skills entry for a session's new run, or null (none there, unchanged, or they couldn't be read). */
  const startChannelSkills = async (target: Session) => {
    try {
      const places = await placesOfSession(deps, target)
      if (!places.length) return null
      return await channelSkillsEntry({ ...deps, label: placeLabeler(deps) }, target.id, {
        places,
        projectIds: await kit.projectsOf(target),
      })
    } catch (err) {
      deps.logger.warn('could not add the channel skills to a run', { sessionId: target.id, err: String(err) })
      return null
    }
  }

  const kit: Kit = {
    deps,
    registry,
    names,

    tool(spec, handler) {
      registry.register(
        {
          name: spec.name,
          description: spec.description,
          effect: spec.effect,
          source: 'stdlib',
          ...(spec.tags?.length ? { tags: spec.tags } : {}),
          ...(spec.optIn ? { optIn: true } : {}),
          ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
          parameters: {
            type: 'object',
            properties: spec.params?.properties ?? {},
            ...(spec.params?.required?.length ? { required: spec.params.required } : {}),
            additionalProperties: false,
          },
        },
        handler,
      )
      names.push(spec.name)
    },

    actor: (ctx) => ({ type: 'session', id: ctx.sessionId }),

    async once(name, ctx, fn) {
      const key = `${name}:${ctx.idempotencyKey}`
      const hit = await records.getByKey<{ output: Json }>(ONCE_KIND, key)
      if (hit) return hit.data.output
      const output = await fn()
      try {
        await records.create(ONCE_KIND, { tool: name, runId: ctx.runId, output }, { key })
      } catch (e) {
        if (!(e instanceof ConflictError)) throw e
      }
      return output
    },

    async ownSession(id, ctx) {
      const sid = (id ?? ctx.sessionId).trim()
      // Live, a session passed one of its own sessions as chat names it (@handle#slug) and got "not found".
      const tag = /^(?:@([A-Za-z0-9][A-Za-z0-9._-]*))?#?([A-Za-z0-9][A-Za-z0-9_-]*)$/.exec(sid)
      const own = tag && !/^ses_/.test(sid) ? await bySlugOf(tag[1], tag[2]!, ctx) : undefined
      const s = own ?? (await sessions.get(sid))
      if (!s || s.data.employeeId !== ctx.employeeId) throw new NotFoundError('session', sid)
      return s
    },

    async patchMeta(sessionId, fn) {
      for (let attempt = 1; ; attempt++) {
        const s = await sessions.require(sessionId)
        const meta = fn(structuredClone((s.data.meta ?? {}) as Record<string, Json>))
        try {
          return await records.update<SessionData>('session', sessionId, { meta }, { expectedVersion: s.version })
        } catch (e) {
          if (!isMpError(e, 'conflict') || attempt >= 10) throw e
        }
      }
    },

    employee: (id) => directory.employees.require(id),

    promptFor: (employeeId, projectIds = []) => promptForEmployee(deps, employeeId, projectIds),

    async projectsOf(session) {
      const linked = await records.linked({ kind: 'session', id: session.id }, { direction: 'out', kind: 'project' })
      const emp = await directory.employees.get(session.data.employeeId)
      return [...new Set([...linked.map((l) => l.record.id), ...(emp ? await assignedProjects(emp) : [])])]
    },

    placesOf: (session) => placesOfSession(deps, session),

    async contactsOf(session) {
      const linked = await records.linked({ kind: 'session', id: session.id }, { direction: 'out', kind: 'contact' })
      return [...new Set(linked.map((l) => l.record.id))]
    },

    async currentPoint(ctx) {
      const run = await sessions.getRun(ctx.runId)
      if (!run || run.data.sessionId !== ctx.sessionId) return (await sessions.require(ctx.sessionId)).data.head
      const path: Entry[] = await sessions.runHistory(run.id)
      for (let i = path.length - 1; i >= 0; i--) {
        const e = path[i]!
        if (e.kind !== 'assistant') continue
        const calls = (e.content as unknown as AssistantContent).toolCalls ?? []
        if (calls.some((c) => c.id === ctx.callId)) return e.parent
        break
      }
      return path.at(-1)?.id ?? run.data.base
    },

    async refuseOwnedSubject(ctx) {
      const caller = await sessions.get(ctx.sessionId)
      if (caller?.data.meta?.role !== 'router') return
      const eventId = (await sessions.getRun(ctx.runId))?.data.cause.eventId
      const subject = eventId ? (await deps.events.get(eventId))?.data.subject : undefined
      if (!subject) return
      // Live, two replies 16 s apart both reached the router before the first session took the thread, and
      // the second started another session: two answers to every message after that.
      for (const sub of await deps.events.subscriptions.forSubject(subject)) {
        if (!sub.data.primary) continue
        const owner = await sessions.get(sub.data.sessionId)
        if (!owner || owner.data.employeeId !== ctx.employeeId || owner.data.status !== 'active') continue
        const emp = await directory.employees.get(ctx.employeeId)
        const tag = `@${emp?.key ?? ctx.employeeId}#${owner.data.slug}`
        throw new ValidationError(
          `${tag} (${owner.id}) already owns this ${subject.system} thread (it may have started moments ago): forward the event to it with sessions.message { to: "${tag}" } instead of starting another session on it`,
        )
      }
    },

    async checkLimits(employeeId, parent, newChildren) {
      // The deployment defaults (in @mp/usage) overridden by limit records; `config.defaults` fills what neither sets.
      const eff = await deps.usage.limits.effective({
        employeeId,
        ...(parent ? { sessionId: parent.id, rootSessionId: parent.data.rootId } : {}),
        ...(parent?.data.template ? { templateId: parent.data.template.id } : {}),
        ...(typeof parent?.data.meta?.procedureId === 'string' ? { procedureId: parent.data.meta.procedureId } : {}),
      })
      const d = deps.config.defaults ?? {}
      const pick = (f: 'maxDepth' | 'maxFanOut') => (eff.sources[f] !== undefined ? eff[f] : d[f])
      const children = parent && newChildren === 1 ? (await sessions.children(parent.id)).length : 0
      // Runs working at once are capped by the runner: work over the cap waits in the queue, it isn't refused.
      const check = checkForkLimits({
        depth: parent ? parent.data.depth + 1 : 0,
        fanOut: newChildren === 1 ? children + 1 : newChildren,
        runningSessions: 0,
        limits: { maxDepth: pick('maxDepth'), maxFanOut: pick('maxFanOut') },
      })
      if (!check.ok)
        throw new ValidationError(`limit reached: ${check.reason}. Ask the requester or owner to raise it, or do less.`)
    },

    async startRun(sessionId, ctx, o) {
      // A router hands the subject over: the new session owns it now, so follow-ups reach it directly. It gets
      // the request as an event too, so its answer goes where it was asked (the chat or Slack thread): live, a
      // session told to answer elsewhere never answered in the thread.
      const origin = o.type !== 'loop' ? await handOverSubject(sessionId, ctx) : undefined
      // The employee's current projects, after the history (so the cached prefix stays), unless unchanged.
      // Loop children skip it: they branch from the looping session's context, and their item stays last.
      const target = await sessions.require(sessionId)
      const projects = o.type === 'loop' ? null : await projectsEntry(deps, target.data.employeeId, sessionId)
      // Who asked and how to work with them, once per person per session (unless their contact changed).
      const requester = o.type === 'loop' || !ctx.requesterId ? null : await requesterEntry(deps, ctx.requesterId, sessionId)
      // The skills of the channel it works in (the subject it was just handed, or its parent's), once until they change.
      const channel = o.type === 'loop' ? null : await startChannelSkills(target)
      const input = [
        ...(projects ? [projects] : []),
        ...(channel ? [channel] : []),
        ...(requester ? [requester] : []),
        ...(origin ? [{ kind: 'event' as const, content: origin.entry, meta: { origin: true } }] : []),
        ...(o.instruction ? [{ kind: 'user' as const, content: { text: o.instruction } }] : []),
      ]
      const run = await sessions.createRun({
        sessionId,
        ...(o.mode ? { mode: o.mode } : {}),
        cause: {
          type: o.type,
          parentRunId: ctx.runId,
          ...(origin ? { eventId: origin.eventId } : {}),
          ...(o.note ? { note: o.note } : {}),
        },
        ...(ctx.requesterId ? { requesterId: ctx.requesterId } : {}),
        ...(input.length ? { input } : {}),
        actor: kit.actor(ctx),
      })
      await deps.enqueueRun(run.id)
      return run
    },
  }
  return kit
}
