import {
  ConflictError,
  defineHook,
  errorMessage,
  isMpError,
  LimitError,
  silentLogger,
  systemClock,
  type Clock,
  type EventBus,
  type Hooks,
  type Json,
  type Logger,
} from '@mp/core'
import { contextWindowOf, type ChatMessage, type ImageRef, type ModelClient, type ModelResponse, type ToolSpec } from '@mp/model'
import type { Queue } from '@mp/queue'
import { createRedactor, type SecretStore } from '@mp/secrets'
import {
  currentRequester,
  type AssistantContent,
  type Run,
  type RunContextSize,
  type RunResult,
  type Session,
  type Sessions,
  type ToolResultContent,
  type WaitCondition,
} from '@mp/sessions'
import type { Entry } from '@mp/store'
import {
  LOADED_TOOLS_META,
  loadedToolsOf,
  offlineTool,
  offlineToolError,
  type ControlSignal,
  type NestedCallOptions,
  type NestedCallResult,
  type NestedTools,
  type ToolContext,
  type ToolDefinition,
  type ToolLists,
  type ToolRegistry,
  type ToolResult,
} from '@mp/tools'
import { answeredCall, lastAssistantText, renderMessages } from './context.ts'
import {
  COMPACTION_PROMPT,
  compactionCut,
  contextNearText,
  contextNoteDecision,
  contextNoteText,
  contextSuggestions,
  earlierTasks,
  taskBoundaryText,
  boundaryCollapse,
  estimateTokens,
  isContextOverflow,
  kTokens,
  notedInHistory,
  oversizedPointerText,
  requestChars,
  tokensPerChar,
  withCompactionLine,
} from './context-window.ts'
import { createImageResolver, VISION_TAG, type LoadedImage } from './images.ts'

export const RUNS_QUEUE = 'runs'

/** How long a tool call may take, unless its definition says otherwise (`TOOL_TIMEOUT_S`). */
export const DEFAULT_TOOL_TIMEOUT_MS = 120_000

/** A tool call's time limit in ms, or undefined for none: the tool's own `timeoutMs`, else the runner's default. */
export function toolTimeoutOf(def: Pick<ToolDefinition, 'timeoutMs'>, defaultMs: number): number | undefined {
  if (def.timeoutMs === 'none') return undefined
  const ms = typeof def.timeoutMs === 'number' && def.timeoutMs > 0 ? def.timeoutMs : defaultMs
  return ms > 0 ? ms : undefined
}

/**
 * The result of a call that ran out of time. A non-idempotent call may or may not have happened (like a call
 * interrupted by a restart), so the model is told to check before trying again.
 */
export function timedOutResult(def: Pick<ToolDefinition, 'name' | 'effect'>, ms: number): ToolResult {
  const secs = ms % 1000 === 0 ? ms / 1000 : Math.round(ms / 100) / 10
  const after: Record<string, Json> =
    def.effect === 'non_idempotent'
      ? {
          uncertain: true,
          note: 'It may or may not have happened. Check (e.g. read the thread or search for the ticket) before trying again.',
        }
      : def.effect === 'idempotent'
        ? { note: 'Safe to try again, with a smaller request if it keeps taking this long.' }
        : { note: 'Nothing was changed. Try again with a smaller request (fewer items, a narrower search).' }
  return { output: { error: `${def.name} timed out after ${secs} s`, code: 'timeout', ...after }, isError: true }
}

/** A tool call's outcome as the run logs and counts it. */
interface ToolOutcome {
  name: string
  callId: string
  output: Json
  isError?: boolean
  nestedIn?: string
}

/** How much of a failed call's error a log line keeps. */
export const LOGGED_ERROR_CHARS = 200

/** How much of a long error's end a log line keeps: where a traceback names the exception. */
const LOGGED_ERROR_TAIL = 120

/**
 * A failed call's error for a log line: its message (the output is already redacted), cut short. A long one keeps its
 * start and its end: live, a Python traceback cut after its first lines hid the exception that said what was missing.
 */
export function errorText(output: Json): string {
  const o = output as Record<string, Json> | null
  const text =
    typeof output === 'string'
      ? output
      : o && typeof o === 'object' && !Array.isArray(o) && typeof o.error === 'string'
        ? o.error
        : (JSON.stringify(output) ?? '')
  if (text.length <= LOGGED_ERROR_CHARS) return text
  const head = LOGGED_ERROR_CHARS - LOGGED_ERROR_TAIL
  return `${text.slice(0, head)} … ${text.slice(-LOGGED_ERROR_TAIL).trimStart()}`
}

/**
 * How long after a model call the provider's prompt cache is surely gone (Anthropic keeps a prefix 5 minutes, or an
 * hour at most): a run woken after longer re-reads its whole prompt anyway.
 */
export const COLD_CACHE_MS = 60 * 60_000

/** How much more room the summary call of an automatic compaction gets when its first answer hit the limit. */
const SUMMARY_RETRY_FACTOR = 2

/** Bus topics the runner publishes about context management. */
export const ContextTopics = {
  /** `{ runId, sessionId, automatic, tokensBefore, tokensAfter, window, keptEntries }` */
  compacted: 'context.compacted',
  /** `{ runId, sessionId, error }`: the summary call of an automatic compaction failed; the run carries on. */
  compactFailed: 'context.compact_failed',
  /** `{ runId, sessionId }`: an automatic compaction's summary was cut off at its token limit, even after a retry. */
  summaryTruncated: 'context.summary_truncated',
  /**
   * `{ runId, sessionId, tokens, window, percent, near, suggestions }`: the model was told how full its context is
   * (`near`: asked to free space in its next turn), with `suggestions` concrete things to free.
   */
  noted: 'context.noted',
  /** `{ runId, sessionId, tokens, window, tasks, taskTokens }`: a new run was told about big finished requests above it. */
  boundary: 'context.boundary',
  boundaryCollapsed: 'context.boundary_collapsed',
  /** `{ runId, sessionId, callId, name, chars, entryId }`: an oversized tool result was kept as a preview. */
  resultOffloaded: 'context.result_offloaded',
} as const

// ─── Hook points (declared here, registered by higher layers) ──────────────

export interface RunContext {
  run: Run
  session: Session
}

/** Before each model call. `{ pause }` pauses the run (e.g. over budget). */
export const beforeModelCall = defineHook<RunContext & { messages: ChatMessage[]; step: number }, { pause: string }>(
  'runner.beforeModelCall',
)

/** After each model call, e.g. to record usage. Decisions are ignored. */
export const afterModelCall = defineHook<RunContext & { response: ModelResponse; step: number; model: string }, never>(
  'runner.afterModelCall',
)

/** Before each tool call. `{ deny }` refuses the call; the model sees the reason. */
export const beforeToolCall = defineHook<
  RunContext & {
    tool: ToolDefinition
    args: unknown
    callId: string
    /** Set for a call made from inside another tool call (code mode): the outer call's id. */
    nestedIn?: string
  },
  { deny: string }
>('runner.beforeToolCall')

/** After each tool call: transform the result (redaction, trimming). */
export const afterToolCall = defineHook<
  RunContext & {
    tool: ToolDefinition
    result: ToolResult
    /** The call's arguments, as the model (or, for a nested call, its code) gave them. */
    args?: unknown
    /**
     * Set for a call made from inside another tool call (code mode): the outer call's id. Its result goes to code,
     * not to the model, so notes meant for the model don't belong in it.
     */
    nestedIn?: string
  },
  never
>('runner.afterToolCall')

/**
 * Before a run finishes. `{ block }` sends the message back to the model and
 * keeps the run going (docs maintenance, checklist gate…). Like a Stop hook.
 */
export const beforeFinish = defineHook<RunContext & { status: 'completed' | 'failed'; output?: string }, { block: string }>(
  'runner.beforeFinish',
)

/** After a run reached a terminal state. Decisions are ignored. */
export const afterRun = defineHook<RunContext & { result: RunResult }, never>('runner.afterRun')

// ─── Options ───────────────────────────────────────────────────────────────

export interface RunnerOptions {
  sessions: Sessions
  tools: ToolRegistry
  model: ModelClient
  queue: Queue
  hooks: Hooks
  secrets?: SecretStore
  bus?: EventBus
  clock?: Clock
  logger?: Logger
  /** Allow and deny lists of an employee. */
  toolListsFor: (employeeId: string) => Promise<ToolLists>
  /** The project a session works on, for secret scoping. */
  projectOf?: (session: Session) => Promise<string | undefined>
  /** Model calls per run before it pauses. Default 60. */
  maxSteps?: number
  /** Wall-clock time a run may work before it pauses, when `limitsFor` doesn't say. Default: none. */
  maxWallMs?: number
  /**
   * Tool calls a run may make from inside other tool calls (code.run's cells, code mode), when `limitsFor` doesn't
   * say. Calls over it are refused with an error the code sees. Default 1000.
   */
  maxNestedCalls?: number
  /**
   * The limits of a run, read before it starts and before every model call (e.g. from `@mp/usage`):
   * its step and wall-clock limits, and how many runs its employee may have working at once.
   */
  limitsFor?: (run: Run, session: Session) => Promise<RunLimits>
  /** How long a run held back by its employee's concurrency cap waits before it is tried again. Default 3000. */
  concurrencyRetryMs?: number
  /** Times in a row `beforeFinish` may block before the run pauses for a person. Work in between (tool calls) starts the count again. Default 5. */
  maxFinishBlocks?: number
  maxTokens?: number
  /**
   * Whether the model can see images (`MODEL_VISION`). Off: tools tagged `vision` (image.view) are
   * neither offered nor run, and images in a history are replaced by a short note. Default false.
   */
  vision?: boolean
  /**
   * Loads the bytes of an image a history refers to, when a request is built. Null when it is gone
   * or its bytes changed (the model then sees "[image no longer available]").
   */
  loadImage?: (ref: ImageRef) => Promise<LoadedImage | null>
  /**
   * The tool names a session should have now, read when a run starts; undefined keeps its toolset as it
   * is (a deliberately narrowed one). A session's toolset is fixed when it is created, so tools added
   * since would never reach it: the runner brings it up to date and tells the model what changed, since
   * its history may say a tool is missing.
   */
  currentToolset?: (session: Session) => Promise<string[] | undefined>
  /**
   * Tools on demand (`TOOLS_ON_DEMAND`): for a session, which tools of its toolset are offered only once
   * loaded; undefined (or no option) offers every tool of the toolset. A session is offered the others,
   * the tools listed in its meta (`LOADED_TOOLS_META`), and the tools its history has called (a fork's
   * inherited calls). A call to an on-demand tool that isn't loaded, but is in the toolset and allowed,
   * loads it and runs: the call is valid, and the tool stays loaded.
   */
  onDemand?: (session: Session) => ((name: string) => boolean) | undefined
  /**
   * The model a session's runs use when it names none (e.g. a cheaper one for router contexts, the employee's own),
   * asked before each model call. Default: the client's.
   */
  modelFor?: (session: Session) => string | undefined | Promise<string | undefined>
  /**
   * What of a session's history the model is shown (default: all of it), e.g. a router context's latest
   * decision lines only. The history itself is kept as it is.
   */
  viewHistory?: (session: Session, history: Entry[]) => Entry[]
  /**
   * The current text of a session's first entry (the employee prompt it was created with), read when a
   * run starts; undefined keeps it. The model sees the current text in place of the stored one.
   */
  currentPrompt?: (session: Session, stored: string) => Promise<string | undefined>
  /** The context window of a model, in tokens. Default: `contextWindowOf` (the known table, else 128k). */
  contextWindow?: (model: string) => number
  /**
   * Context sizes (percent of the window) at which the model gets a note about it, naming the biggest finished
   * parts it could free. Each fires once, and again only after the context fell well below it. Default [70]: one note, so the model
   * collapses rarely and in big pieces (earlier notes made it collapse every few steps; see CONTEXT.md).
   */
  contextNotes?: number[]
  /**
   * Percent of the window at which the model is asked, in its next turn, to free space before it goes on
   * (`CONTEXT_NEAR_AT`): collapse finished work or compact with its own summary. Only below `compactAt`, which
   * stays the safety net. Default 80; 0 turns it off.
   */
  contextNearAt?: number
  /**
   * Percent of the window at which the runner compacts the context by itself before the next model call
   * (`CONTEXT_COMPACT_AT`). Default 85; 0 turns it off.
   */
  compactAt?: number
  /**
   * A size in tokens over which a run compacts its history (what follows the prompt; tool definitions don't count)
   * before its first model call, whatever the window: for sessions every run re-reads, such as a scheduled task's own
   * session (`TASK_COMPACT_TOKENS`). Undefined or 0 for a run leaves it to `compactAt`.
   */
  compactBeforeRun?: (run: Run, session: Session) => number | undefined
  /**
   * Percent of the window that finished earlier requests must take, at the start of a run, for the model to be
   * told it can collapse them, each whole (`CONTEXT_BOUNDARY_AT`). Default 30; 0 turns it off.
   */
  contextBoundaryAt?: number
  /** Share of the window kept verbatim after an automatic compaction (the latest entries). Default 0.15. */
  compactKeep?: number
  /** max_tokens of the summary call of an automatic compaction (reasoning included). Default 8000. */
  compactSummaryMaxTokens?: number
  /**
   * Tool results whose text is longer than this many characters are stored in full and kept in the history as
   * a preview (head and tail) with a pointer (`TOOL_RESULT_MAX_CHARS`). Default 20000; 0 turns it off.
   */
  toolResultMaxChars?: number
  /**
   * How long one tool call may take, direct or from code, before it ends with a "timed out" error and its signal is
   * aborted (`TOOL_TIMEOUT_S`), unless the tool declares its own `timeoutMs`. A hung tool can't hold a run. Default
   * 120000; 0 turns the default off (tools that declare one keep it).
   */
  toolTimeoutMs?: number
}

/** Limits of one run. Missing fields fall back to the runner's options. */
export interface RunLimits {
  maxSteps?: number
  maxWallMs?: number
  /** Runs of the same employee working (`running`) at once; a run over it stays queued and is tried again. */
  maxConcurrentRuns?: number
  /** Tool calls from inside code.run cells per run (code mode); calls over it are refused. */
  maxNestedCalls?: number
}

export type ExecuteOutcome =
  | { status: 'completed' | 'failed' | 'cancelled'; runId: string }
  | { status: 'suspended' | 'paused'; runId: string; reason?: string }
  | { status: 'skipped'; runId: string; reason: string }

export interface Runner {
  /**
   * Executes (or resumes) a run until it finishes, suspends or pauses. Safe to
   * call for a run another worker already finished: it's skipped. Throws only
   * for errors worth retrying (e.g. the model provider is unavailable): the
   * run stays `running` and the next attempt resumes from its journal.
   * `timer`: the job is a wait's time running out (`enqueue { timer }`): it only wakes a run still waiting.
   */
  execute(runId: string, opts?: { timer?: boolean }): Promise<ExecuteOutcome>
  /** Re-queues suspended runs whose wait is satisfied. Called when runs end and by timers. */
  wake(runId: string): Promise<boolean>
  /** Adds a run to the queue. `timer`: the job is for when a wait's time runs out; pass it on to `execute`. */
  enqueue(runId: string, opts?: { delayMs?: number; priority?: number; timer?: boolean }): Promise<void>
}

const WAKE_PREFIX = 'wake:'

export function createRunner(opts: RunnerOptions): Runner {
  const { sessions, tools, model, queue, hooks } = opts
  const clock = opts.clock ?? systemClock
  const baseLogger = opts.logger ?? silentLogger
  const maxSteps = opts.maxSteps ?? 150
  const maxFinishBlocks = opts.maxFinishBlocks ?? 5
  const maxNestedCalls = opts.maxNestedCalls ?? 1000
  const toolTimeoutMs = opts.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS
  const noLimits: RunLimits = {}
  const limitsOf = async (run: Run, session: Session): Promise<RunLimits> =>
    opts.limitsFor ? await opts.limitsFor(run, session) : noLimits
  /** How long the run has been working: earlier work plus the time since it last started. */
  const activeMs = (run: Run) => {
    const since = run.data.runningSince ?? run.data.startedAt
    return (run.data.activeMs ?? 0) + (since ? Math.max(0, clock.now() - Date.parse(since)) : 0)
  }
  /**
   * Counts a step's tool results on the run, by tool, and logs each error (its start, never the arguments): what the
   * logs tell about how a run uses its tools, live and across resumes (docs/spec.md#observability).
   */
  const countTools = async (runId: string, results: ToolOutcome[], logger: Logger) => {
    if (!results.length) return
    for (const r of results.filter((x) => x.isError))
      logger.info('tool call failed', {
        tool: r.name,
        callId: r.callId,
        ...(r.nestedIn ? { nestedIn: r.nestedIn } : {}),
        error: errorText(r.output),
      })
    try {
      const run = await sessions.requireRun(runId)
      const toolCalls = { ...(run.data.toolCalls ?? {}) }
      for (const r of results) {
        const t = toolCalls[r.name] ?? { calls: 0, errors: 0 }
        toolCalls[r.name] = { calls: t.calls + 1, errors: t.errors + (r.isError ? 1 : 0) }
      }
      const nested = results.filter((r) => r.nestedIn && r.isError).length
      await sessions.updateRun(runId, {
        toolCalls,
        ...(nested ? { nestedErrors: (run.data.nestedErrors ?? 0) + nested } : {}),
      })
    } catch (err) {
      logger.warn('could not count tool calls', { err: errorMessage(err) })
    }
  }
  /** Logs how a run went when it ends, from what the runner kept on it (docs/spec.md#observability). */
  const logFinished = (run: Run, status: string, logger: Logger) => {
    const tools = Object.entries(run.data.toolCalls ?? {}).sort((a, b) => b[1].calls - a[1].calls)
    const sum = (k: 'calls' | 'errors') => tools.reduce((n, [, t]) => n + t[k], 0)
    // A call from code that fails usually fails its code.run too: toolErrors counts what the model saw fail, once.
    const nestedErrors = run.data.nestedErrors ?? 0
    logger.info('run finished', {
      status,
      durationMs: activeMs(run),
      modelCalls: run.data.steps,
      toolCalls: sum('calls'),
      toolErrors: sum('errors') - nestedErrors,
      ...(tools.length ? { topTools: tools.slice(0, 5).map(([name, t]) => `${name}×${t.calls}`) } : {}),
      ...(tools.some(([, t]) => t.errors)
        ? { failingTools: tools.filter(([, t]) => t.errors).map(([name, t]) => `${name}×${t.errors}`) }
        : {}),
      ...(run.data.nestedCalls ? { nestedCalls: run.data.nestedCalls } : {}),
      ...(nestedErrors ? { nestedErrors } : {}),
      ...(run.data.offloaded ? { offloaded: run.data.offloaded } : {}),
      ...(run.data.compactions ? { compactions: run.data.compactions } : {}),
      ...(run.data.context ? { contextTokens: run.data.context.tokens, contextWindow: run.data.context.window } : {}),
    })
  }
  const minutes = (ms: number) => {
    const m = Math.round(ms / 60_000)
    return m < 1 ? `${Math.round(ms / 1000)} seconds` : m === 1 ? '1 minute' : `${m} minutes`
  }
  const emit = (topic: string, payload: unknown) => opts.bus?.publish(topic, payload)
  const windowOf = (m: string) => opts.contextWindow?.(m) ?? contextWindowOf(m)
  const noteAt = [...(opts.contextNotes ?? [70])].filter((t) => t > 0).sort((a, b) => a - b)
  const compactAt = opts.compactAt ?? 85
  const nearAt = opts.contextNearAt ?? 80
  /** Every threshold the model is told about: the notes, and the near-limit instruction when it comes before compaction. */
  const nearOn = nearAt > 0 && (!compactAt || nearAt < compactAt)
  const thresholds = [...new Set([...noteAt, ...(nearOn ? [nearAt] : [])])].sort((a, b) => a - b)
  const compactKeep = opts.compactKeep ?? 0.15
  const boundaryAt = opts.contextBoundaryAt ?? 30
  const summaryMaxTokens = opts.compactSummaryMaxTokens ?? 8000
  const resultMaxChars = opts.toolResultMaxChars ?? 20_000

  const enqueue: Runner['enqueue'] = async (runId, { timer, ...o } = {}) => {
    await queue.add(
      RUNS_QUEUE,
      { runId, ...(timer ? { timer } : {}) },
      { jobId: o.delayMs ? `${WAKE_PREFIX}${runId}:${clock.now() + o.delayMs}` : runId, ...o },
    )
  }
  let wakeSeq = 0
  /**
   * Re-queues a woken run under a fresh job id: its previous job may still be
   * active (it suspended moments ago), and a queue drops jobs whose id is still
   * in use. Running twice is safe: only one `queued -> running` transition wins.
   */
  const requeue = (runId: string, priority: number) =>
    queue.add(RUNS_QUEUE, { runId }, { jobId: `${WAKE_PREFIX}${runId}:${clock.now()}:${++wakeSeq}`, priority })

  const wake: Runner['wake'] = async (runId) => {
    const run = await sessions.getRun(runId)
    if (run?.data.state !== 'suspended') return false
    if (!(await sessions.isWaitSatisfied(run))) return false
    try {
      await sessions.transition(runId, 'suspended', 'queued')
    } catch (err) {
      if (isMpError(err, 'conflict')) return false
      throw err
    }
    await requeue(runId, run.data.priority)
    return true
  }

  const scheduleTimers = async (run: Run, wait: WaitCondition) => {
    const at = wait.type === 'timer' ? wait.until : wait.timeoutAt
    if (!at) return
    const delayMs = Math.max(0, Date.parse(at) - clock.now())
    await enqueue(run.id, { delayMs, timer: true })
  }

  const wakeWaiters = async (runId: string) => {
    for (const w of await sessions.waitersOf(runId)) await wake(w.id)
  }

  const finish = async (run: Run, session: Session, result: RunResult): Promise<ExecuteOutcome> => {
    let current = await sessions.requireRun(run.id)
    // A failed run is an outcome too: its request, its work and why it failed stay in the session's history. Uncommitted,
    // the session's head stayed before the request, so the page showed nothing and the next run started without it.
    if (result.status === 'completed' || result.status === 'failed') {
      const wantCommit = current.data.mode === 'continuing' ? current.data.commit !== false : current.data.commit === true
      if (wantCommit) {
        try {
          if (current.data.commitSummary) await sessions.commitSummary(run.id, current.data.commitSummary)
          else await sessions.commit(run.id)
        } catch (err) {
          if (!isMpError(err, 'conflict')) throw err
          // The head moved while this run worked: keep a summary on top of the new head instead.
          const history = await sessions.runHistory(run.id)
          const summary = current.data.commitSummary ?? lastAssistantText(history) ?? 'Run completed.'
          await sessions.commitSummary(run.id, summary)
        }
      }
    }
    current = await sessions.transition(run.id, 'running', result.status, { result, endedAt: clock.iso() })
    logFinished(current, result.status, baseLogger.child({ runId: run.id, sessionId: session.id }))
    await hooks.decide(afterRun, { run: current, session, result })
    await wakeWaiters(run.id)
    await followUpInbox(current, session)
    return { status: result.status, runId: run.id }
  }

  /**
   * A delivery that reached a continuing run's inbox during its last step is still unread when the run
   * ends. If any of it asks the session to act, a new run picks it up; otherwise it waits for next time.
   */
  const followUpInbox = async (run: Run, session: Session) => {
    if (run.data.mode !== 'continuing' || run.data.state !== 'completed') return
    const left = (await sessions.inbox(session.id)).filter((i) => i.data.expectedToAct)
    if (!left.length) return
    if (await sessions.activeContinuingRun(session.id)) return
    const next = await sessions.createRun({
      sessionId: session.id,
      mode: 'continuing',
      cause: { type: 'event', eventId: left[0]!.data.eventId, source: left[0]!.data.source, note: 'inbox' },
      // Whoever sent the delivery it picks up, else whoever the last run worked for.
      ...((left[0]!.data.requesterId ?? currentRequester(run))
        ? { requesterId: left[0]!.data.requesterId ?? currentRequester(run) }
        : {}),
      priority: run.data.priority,
    })
    await enqueue(next.id, { priority: run.data.priority })
    baseLogger.info('run started for deliveries that arrived as the last one ended', {
      sessionId: session.id,
      runId: next.id,
      items: left.length,
    })
  }

  const vision = opts.vision === true
  const resolveImages = createImageResolver({ vision, ...(opts.loadImage ? { load: opts.loadImage } : {}), logger: baseLogger })
  /** A vision tool (image.view) when the model can't see images. */
  const blind = (def: ToolDefinition) => !vision && !!def.tags?.includes(VISION_TAG)

  /** Tool names called in a history: a fork inherits its parent's calls, so it keeps being offered those tools. */
  const calledIn = (history: Entry[]) => {
    const out = new Set<string>()
    for (const e of history) {
      if (e.kind !== 'assistant') continue
      for (const c of (e.content as unknown as AssistantContent).toolCalls ?? [])
        out.add(tools.resolveProviderName(c.name) ?? c.name)
    }
    return out
  }

  /**
   * The tools offered at a model call: the session's toolset, registered, allowed and visible to the model,
   * minus on-demand tools it hasn't loaded. The session is read again for what it loaded (tools.load).
   */
  const toolNamesFor = async (session: Session, history: Entry[] = []): Promise<string[]> => {
    const lists = await opts.toolListsFor(session.data.employeeId)
    let names = session.data.toolset.filter((n) => {
      const t = tools.get(n)
      return t && !blind(t.def) && tools.isAllowed(n, lists)
    })
    const onDemand = opts.onDemand?.(session)
    if (onDemand) {
      const current = (await sessions.get(session.id)) ?? session
      const loaded = new Set([...loadedToolsOf(current.data.meta), ...calledIn(history)])
      names = names.filter((n) => !onDemand(n) || loaded.has(n))
    }
    return names
  }

  /**
   * The order the run's previous tools were offered in: the session's latest run that recorded one, else its parent
   * session's (a fork starts with its parent's prefix).
   */
  const previousToolOrder = async (run: Run, session: Session): Promise<string[] | undefined> => {
    for (const sessionId of [session.id, session.data.parent?.sessionId]) {
      if (!sessionId) continue
      const runs = await sessions.runs({ sessionId, newestFirst: true, limit: 5 })
      const found = runs.find((r) => r.id !== run.id && Array.isArray(r.data.toolOrder))?.data.toolOrder
      if (found) return found
    }
    return undefined
  }

  /**
   * The tools offered at a model call, in an append-only order (`appendOnlyToolOrder`), recorded on the run so a
   * resumed run and the next one keep it. Tools come first in the provider's prompt, so a tool landing mid-list (the
   * registry sorts by name) changed the start of every request after a tools.load.
   */
  const offeredTools = async (run: Run, session: Session, history: Entry[]): Promise<{ run: Run; specs: ToolSpec[] }> => {
    const names = await toolNamesFor(session, history)
    const own = run.data.toolOrder
    const seed = own ?? (await previousToolOrder(run, session))
    const order = appendOnlyToolOrder(seed, names, (n) => {
      // Within a run, a tool offered at an earlier step stays offered while it is registered: calls to it are still
      // checked (toolset, lists) when made.
      if (!own) return false
      const t = tools.get(n)
      return !!t && !blind(t.def)
    })
    if (!own || own.length !== order.length || own.some((n, i) => n !== order[i]))
      run = await sessions.updateRun(run.id, { toolOrder: order })
    if (!order.length) return { run, specs: [] }
    const byName = new Map(tools.specs(order).map((s) => [s.function.name, s]))
    return { run, specs: order.map((n) => byName.get(tools.providerName(n))!) }
  }

  /**
   * Loads an on-demand tool the model called before loading it (it is in the toolset and allowed, so the
   * call is valid): it stays offered for the rest of the session. A failure to record it is logged; the call runs anyway.
   */
  const loadOnCall = async (session: Session, name: string, logger: Logger) => {
    const onDemand = opts.onDemand?.(session)
    if (!onDemand?.(name)) return
    try {
      const current = await sessions.require(session.id)
      const loaded = loadedToolsOf(current.data.meta)
      if (loaded.includes(name)) return
      await sessions.update(session.id, {
        meta: { ...(current.data.meta ?? {}), [LOADED_TOOLS_META]: [...loaded, name].sort() },
      })
      emit('tools.loaded', { sessionId: session.id, names: [name], by: 'call' })
      logger.info('on-demand tool loaded by calling it', { tool: name })
    } catch (err) {
      logger.warn('could not record a tool as loaded', { tool: name, err: errorMessage(err) })
    }
  }

  /**
   * Brings a session up to date as a run starts: tools added or taken away since its toolset was fixed
   * (with a note to the model, since its history may say otherwise), and the current employee prompt.
   * Not while tool calls are open: a note between a call and its result would break the history.
   */
  const refreshSession = async (run: Run, session: Session, logger: Logger): Promise<{ session: Session; prompt?: string }> => {
    if (!opts.currentToolset && !opts.currentPrompt) return { session }
    try {
      const history = await sessions.runHistory(run.id)
      let out: { session: Session; prompt?: string } = { session }
      const first = history[0]
      if (opts.currentPrompt && first?.kind === 'system') {
        const stored = String((first.content as { text?: unknown } | null)?.text ?? '')
        const current = await opts.currentPrompt(session, stored)
        if (current !== undefined && current !== stored) out = { ...out, prompt: current }
      }
      if (!opts.currentToolset || pendingCalls(history).length) return out
      const want = await opts.currentToolset(session)
      if (!want) return out
      const known = (n: string) => {
        const t = tools.get(n)
        return !!t && !blind(t.def)
      }
      const have = new Set(session.data.toolset)
      const wanted = new Set(want)
      const added = want.filter((n) => !have.has(n) && known(n))
      // Only tools the model was offered before count as taken away (not ones it never saw).
      const removed = session.data.toolset.filter((n) => !wanted.has(n) && known(n))
      if (!added.length && !removed.length) return out
      const updated = await sessions.update(session.id, { toolset: [...want] })
      const lines = ['[tools changed since earlier in this conversation]']
      if (added.length)
        lines.push(
          `Now available, in addition to the tools you already had: ${added.join(', ')}. Anything said earlier about these tools not existing is out of date; use them.`,
        )
      if (removed.length) lines.push(`No longer available: ${removed.join(', ')}.`)
      await sessions.append(run.id, { kind: 'system', content: { text: lines.join('\n') }, meta: { toolsetChanged: true } })
      logger.info('session toolset brought up to date', { sessionId: session.id, added, removed })
      return { ...out, session: updated }
    } catch (err) {
      logger.warn('could not bring the session up to date', { sessionId: session.id, err: errorMessage(err) })
      return { session }
    }
  }

  /**
   * A change to the history asked for by a tool. The tool checked it, but the history may have changed since
   * (another call of the same turn): a change that no longer applies leaves the history as it is and tells
   * the model, instead of failing the run. So does any other error of the change (logged): tidying the context
   * must never cost the work. Only an outage (`unavailable`) goes up, so the run is retried.
   */
  const historyOp = async (run: Run, tool: string, op: () => Promise<unknown>): Promise<boolean> => {
    try {
      await op()
      return true
    } catch (err) {
      if (isMpError(err, 'unavailable')) throw err
      if (!isMpError(err, 'validation'))
        baseLogger.error('a history change failed; the run goes on without it', {
          runId: run.id,
          tool,
          err: errorMessage(err),
        })
      await sessions.append(run.id, {
        kind: 'system',
        content: { text: `[harness] ${tool} was not applied: ${errorMessage(err)}. The history is unchanged.` },
        meta: { historyOpFailed: tool },
      })
      return false
    }
  }

  /** The latest measured context size of a session's earlier runs: tokens per character for a run that has none yet. */
  const previousContext = async (run: Run): Promise<RunContextSize | undefined> => {
    const runs = await sessions.runs({ sessionId: run.data.sessionId, newestFirst: true, limit: 5 })
    return runs.find((r) => r.id !== run.id && r.data.context && r.data.context.chars > 0 && r.data.context.tokens > 0)?.data
      .context
  }

  /** What a summary records about the context notes so far, so the next run doesn't note the same thresholds again. */
  const notedMeta = (run: Run): Record<string, Json> => ({ contextNoted: run.data.context?.noted ?? 0 })

  const applyControl = async (run: Run, signals: ControlSignal[]): Promise<{ suspend?: WaitCondition; end?: RunResult }> => {
    const out: { suspend?: WaitCondition; end?: RunResult } = {}
    for (const c of signals) {
      switch (c.type) {
        case 'suspend':
          out.suspend = c.wait
          break
        case 'commit':
          await sessions.updateRun(run.id, { commit: true, ...(c.summary ? { commitSummary: c.summary } : {}) })
          break
        case 'discard':
          await sessions.updateRun(run.id, { commit: false })
          break
        case 'rewind':
          await historyOp(run, 'sessions.rewind', () =>
            sessions.rewind(run.id, c.toEntry, c.summary, {
              ...(c.keepAfter ? { keepAfter: c.keepAfter } : {}),
              ...(c.carry?.length ? { carry: c.carry } : {}),
              meta: notedMeta(run),
            }),
          )
          break
        case 'offload':
          await historyOp(run, 'sessions.offload', () => sessions.offload(run.id, c.entryId, c.pointer))
          break
        case 'restore':
          await historyOp(run, 'sessions.restore', () => sessions.restore(run.id, c.pointerEntryId))
          break
        case 'compact':
          await historyOp(run, 'sessions.compact', () => sessions.compact(run.id, c.summary, { meta: notedMeta(run) }))
          break
        case 'end':
          out.end = {
            status: c.status,
            ...(c.output !== undefined ? { output: c.output } : {}),
            ...(c.result !== undefined ? { result: c.result } : {}),
          }
          break
      }
    }
    return out
  }

  /** Tool calls of the last assistant entry that have no result yet (after a crash, or a suspend). */
  const pendingCalls = (history: Entry[]) => {
    let lastAssistant = -1
    for (let i = history.length - 1; i >= 0; i--) {
      if (history[i]!.kind === 'assistant') {
        lastAssistant = i
        break
      }
    }
    if (lastAssistant < 0) return []
    const a = history[lastAssistant]!.content as unknown as AssistantContent
    // A pointer standing for an offloaded result answers its call too.
    const done = new Set(
      history
        .slice(lastAssistant + 1)
        .map(answeredCall)
        .filter(Boolean),
    )
    return (a.toolCalls ?? []).filter((t) => !done.has(t.id))
  }

  /**
   * A tool result too long to keep in the context: the entry just appended keeps it in full, and the history
   * gets a pointer in its place with a preview (head and tail) and how to read the rest. Images are left alone.
   */
  const offloadOversized = async (run: Run, entry: Entry, content: ToolResultContent, logger: Logger) => {
    if (!resultMaxChars || content.images?.length) return
    const body = typeof content.output === 'string' ? content.output : JSON.stringify(content.output)
    if (body.length <= resultMaxChars) return
    const head = Math.min(3000, Math.floor(resultMaxChars / 2))
    const tail = Math.min(1500, Math.floor(resultMaxChars / 4))
    const text = oversizedPointerText({
      name: content.name,
      text: body,
      originalId: entry.id,
      isError: !!content.isError,
      head,
      tail,
    })
    try {
      await sessions.offload(run.id, entry.id, { text }, { meta: { automatic: true, chars: body.length } })
      // Counted on the run, for Usage → Activity's hints on what makes runs expensive.
      const latest = await sessions.requireRun(run.id)
      await sessions.updateRun(run.id, { offloaded: (latest.data.offloaded ?? 0) + 1 })
      emit(ContextTopics.resultOffloaded, {
        runId: run.id,
        sessionId: run.data.sessionId,
        callId: content.toolCallId,
        name: content.name,
        chars: body.length,
        entryId: entry.id,
      })
      logger.info('oversized tool result kept as a preview', { tool: content.name, chars: body.length, entryId: entry.id })
    } catch (err) {
      logger.warn('could not offload an oversized tool result', { tool: content.name, err: errorMessage(err) })
    }
  }

  /**
   * Automatic compaction, the safety net near the end of the context window: a model call (no tools) writes a
   * summary of the work so far, and the history becomes the first entry, that summary, and the latest entries
   * verbatim (about `compactKeep` of the window, never splitting a call from its results). A failure is
   * reported, never thrown: the run carries on and the caller decides what to do.
   */
  const autoCompact = async (a: {
    run: Run
    session: Session
    history: Entry[]
    prompt: string | undefined
    specs: ToolSpec[]
    modelName: string
    window: number
    tokens: number
    /** The measured context size to estimate with (this run's, or the previous run's before its first call). */
    sizing: RunContextSize | undefined
    logger: Logger
  }): Promise<{ ok: true; kept: number } | { ok: false; error: string }> => {
    const { run, session, history, logger } = a
    // The kept tail is a share of the window, or of the request when it's smaller (the provider may have said
    // a request too long for a window the table overestimates).
    const budget = Math.floor(compactKeep * Math.min(a.window, a.tokens))
    const cut = compactionCut(history, budget, tokensPerChar(a.sizing))
    if (cut <= 1) return { ok: false, error: 'nothing to summarise: the latest entries alone fill the context' }
    const messages = renderMessages(history.slice(0, cut))
    if (a.prompt !== undefined && history[0]?.kind === 'system' && messages[0]?.role === 'system')
      messages[0] = { ...messages[0], content: a.prompt }
    messages.push({ role: 'user', content: COMPACTION_PROMPT })
    let withTools = false
    const ask = (maxTokens: number) =>
      model.complete({
        model: a.modelName,
        messages,
        ...(withTools && a.specs.length ? { tools: a.specs } : {}),
        maxTokens,
      })
    const record = async (r: ModelResponse) => {
      await hooks.decide(afterModelCall, { run, session, response: r, step: run.data.steps, model: r.model || a.modelName })
      emit('usage.recorded', { runId: run.id, sessionId: session.id, usage: r.usage, purpose: 'compaction' })
    }
    let response: ModelResponse
    try {
      try {
        response = await ask(summaryMaxTokens)
      } catch (err) {
        // Some providers want the tool definitions whenever the history has tool calls: try once more with them.
        if (!isMpError(err, 'model_request') || isContextOverflow(err) || !a.specs.length) throw err
        logger.warn('summary call without tools was refused; trying with them', { err: errorMessage(err) })
        withTools = true
        response = await ask(summaryMaxTokens)
      }
      await record(response)
      // A summary cut off at the token limit silently loses its end (often what's still to do): ask again with room.
      if (response.finishReason === 'length') {
        logger.warn('the compaction summary hit its token limit; asking again with more room', { maxTokens: summaryMaxTokens })
        response = await ask(summaryMaxTokens * SUMMARY_RETRY_FACTOR)
        await record(response)
      }
    } catch (err) {
      return { ok: false, error: errorMessage(err) }
    }
    const truncated = response.finishReason === 'length'
    if (truncated) emit(ContextTopics.summaryTruncated, { runId: run.id, sessionId: session.id })
    const text = `${(response.message.content ?? '').trim()}${
      truncated ? '\n\n[this summary was cut off at its length limit: whatever came after this point is missing]' : ''
    }`.trim()
    if (!text) return { ok: false, error: `the summary call returned no text (finish reason ${response.finishReason})` }
    const summary = text.length > 40_000 ? `${text.slice(0, 40_000)}\n[summary cut at 40,000 characters]` : text
    const kept = history.length - cut
    try {
      await sessions.compact(run.id, summary, {
        ...(kept ? { keepFrom: history[cut]!.id } : {}),
        meta: {
          automatic: true,
          tokensBefore: a.tokens,
          window: a.window,
          contextNoted: run.data.context?.noted ?? notedInHistory(history),
        },
      })
    } catch (err) {
      return { ok: false, error: errorMessage(err) }
    }
    await recordCompaction(run, session.id, { tokens: a.tokens, window: a.window, summary }, logger)
    return { ok: true, kept }
  }

  /**
   * A line in the session document saying the context was compacted, with the summary (or its start), so a
   * long-lived session keeps a trace outside the conversation. Only for runs whose history the session keeps.
   */
  const recordCompaction = async (
    run: Run,
    sessionId: string,
    c: { tokens: number; window: number; summary: string },
    logger: Logger,
  ) => {
    if (run.data.mode !== 'continuing' && run.data.commit !== true) return
    try {
      const current = await sessions.require(sessionId)
      await sessions.update(sessionId, { document: withCompactionLine(current.data.document ?? '', { at: clock.iso(), ...c }) })
    } catch (err) {
      logger.warn('could not note the compaction in the session document', { err: errorMessage(err) })
    }
  }

  /**
   * The part of a tool call every call goes through, direct or nested (code mode): `beforeToolCall`, secrets
   * injected at call time, the handler, `afterToolCall`, redaction of the output, and the events.
   */
  const invoke = async (a: {
    run: Run
    session: Session
    def: ToolDefinition
    args: unknown
    callId: string
    step: number
    idempotencyKey: string
    signal: AbortSignal
    logger: Logger
    /** For a nested call: the id of the call it was made from. */
    nestedIn?: string
    nested?: NestedTools
  }): Promise<{ denied: string } | { result: ToolResult; output: Json; args: Json }> => {
    const { run, session, def, args, callId, step } = a
    const name = def.name
    const decision = await hooks.decide(beforeToolCall, {
      run,
      session,
      tool: def,
      args,
      callId,
      ...(a.nestedIn ? { nestedIn: a.nestedIn } : {}),
    })
    if (decision) return { denied: decision.deny }

    const secretValues: Record<string, string> = {}
    if (def.secrets?.length && opts.secrets) {
      const projectId = opts.projectOf ? await opts.projectOf(session) : undefined
      Object.assign(
        secretValues,
        await opts.secrets.resolve(def.secrets, {
          employeeId: session.data.employeeId,
          tool: name,
          ...(projectId ? { projectId } : {}),
        }),
      )
    }
    const redact = createRedactor(Object.values(secretValues))
    // The call's own signal: aborted with the caller's, or when the call runs out of time.
    const limitMs = toolTimeoutOf(def, toolTimeoutMs)
    const ac = new AbortController()
    const forward = () => ac.abort(a.signal.reason)
    if (a.signal.aborted) forward()
    else a.signal.addEventListener('abort', forward, { once: true })
    const ctx: ToolContext = {
      employeeId: session.data.employeeId,
      sessionId: session.id,
      runId: run.id,
      callId,
      idempotencyKey: a.idempotencyKey,
      ...(currentRequester(run) ? { requesterId: currentRequester(run) } : {}),
      secrets: secretValues,
      signal: ac.signal,
      ...(limitMs ? { timeoutMs: limitMs } : {}),
      logger: a.logger.child({ tool: name }),
      clock,
      emit,
      ...(a.nested ? { nested: a.nested } : {}),
    }
    const where = { runId: run.id, sessionId: session.id, callId, step, name, ...(a.nestedIn ? { nestedIn: a.nestedIn } : {}) }
    const shownArgs = redact((args ?? {}) as Json)
    emit('tool.called', { ...where, args: shownArgs })
    let result: ToolResult
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const running = tools.execute(name, args, ctx)
      if (!limitMs) result = await running
      else {
        // A tool that ignores its signal can't hold the run: the call ends at the limit whatever the handler does.
        const outOfTime = new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), limitMs)
        })
        const first = await Promise.race([running, outOfTime])
        if (first === 'timeout') {
          running.catch(() => {})
          ac.abort(new LimitError(`${name} timed out after ${limitMs} ms`))
          a.logger.warn('a tool call timed out', { tool: name, callId, timeoutMs: limitMs })
          result = timedOutResult(def, limitMs)
        } else result = first
      }
    } catch (err) {
      if (isMpError(err, 'unavailable')) throw err
      if (a.nestedIn && a.signal.aborted) throw err
      result = { output: { error: errorMessage(err), ...(isMpError(err) ? { code: err.code } : {}) }, isError: true }
    } finally {
      clearTimeout(timer)
      a.signal.removeEventListener('abort', forward)
    }
    result = await hooks
      .transform(afterToolCall, { run, session, tool: def, result, args, ...(a.nestedIn ? { nestedIn: a.nestedIn } : {}) })
      .then((x) => x.result)
    const output = redact(result.output)
    emit('tool.result', { ...where, isError: !!result.isError })
    return { result, output, args: shownArgs }
  }

  /**
   * Code mode: the tools a direct call (code.run) may call from inside itself. Each nested call takes the same
   * checks as the model's own calls (toolset, lists, vision, then `invoke`), counts toward the run's
   * `maxNestedCalls`, and is recorded as a `tool_result` entry beside the history: the first under the run's tip
   * when the outer call made it, the next under the one before (one chain per outer call, `meta.nestedIn`). The
   * model never sees them; the outer call's result entry points at the chain (`meta.nestedTip`).
   */
  const nestedFor = (
    run: Run,
    session: Session,
    outer: { id: string; step: number; signal: AbortSignal },
    logger: Logger,
  ): { tools: NestedTools; recorded: () => { count: number; tip?: string } } => {
    let seq = 0
    let tip: string | undefined
    let anchor: string | null | undefined
    let used: number | undefined
    let lists: ToolLists | undefined
    let limit: number | undefined
    let queue: Promise<unknown> = Promise.resolve()
    const available = async () => {
      const lists = await opts.toolListsFor(session.data.employeeId)
      return session.data.toolset
        .map((n) => tools.get(n)?.def)
        .filter((d): d is ToolDefinition => !!d && !blind(d) && tools.isAllowed(d.name, lists))
    }
    const offline = async () => session.data.toolset.filter((n) => !tools.get(n))
    const one = async (asked: string, args: unknown, o: NestedCallOptions = {}): Promise<NestedCallResult> => {
      const n = ++seq
      const callId = `${outer.id}.${n}`
      const provider = tools.resolveProviderName(asked)
      const registered = tools.get(asked) ?? (provider ? tools.get(provider) : null)
      const name = registered?.def.name ?? asked
      const signal = o.signal ?? outer.signal
      // Read once per outer call: a cell may make hundreds of calls.
      lists ??= await opts.toolListsFor(session.data.employeeId)
      limit ??= (await limitsOf(run, session)).maxNestedCalls ?? maxNestedCalls
      used = (used ?? (await sessions.requireRun(run.id)).data.nestedCalls ?? 0) + 1
      let refusal: string | undefined
      if (!registered) {
        const like = similarTools(asked, session.data.toolset)
        const gone = offlineTool(asked, session.data.toolset, tools.providerName)
        refusal = gone
          ? offlineToolError(gone)
          : `unknown tool ${asked}${like.length ? `. Did you mean: ${like.join(', ')}?` : ''}`
      } else if (blind(registered.def)) refusal = "this model can't see images"
      else if (!session.data.toolset.includes(name) || !tools.isAllowed(name, lists))
        refusal = `tool ${name} is not available in this session`
      else if (used > limit)
        refusal = `limit: this run already made ${limit} tool calls from code (maxNestedCalls); do the rest in fewer calls or ask a person to raise the limit`
      else refusal = o.refuse?.(registered.def, args ?? {})
      let output: Json
      let isError = false
      let shownArgs: Json = (args ?? {}) as Json
      if (refusal !== undefined) {
        output = { error: refusal }
        isError = true
      } else {
        const r = await invoke({
          run,
          session,
          def: registered!.def,
          args: args ?? {},
          callId,
          step: outer.step,
          idempotencyKey: `${run.id}:${outer.step}:${callId}`,
          signal,
          logger,
          nestedIn: outer.id,
        })
        if ('denied' in r) {
          output = { error: `denied: ${r.denied}` }
          isError = true
        } else {
          output = r.output
          isError = !!r.result.isError
          shownArgs = r.args
          if (r.result.control?.length)
            logger.warn('a tool called from code asked to change the run; ignored', {
              tool: name,
              control: r.result.control.map((c) => c.type),
            })
        }
      }
      await sessions.updateRun(run.id, { nestedCalls: used }).catch(() => {})
      await countTools(run.id, [{ name, callId, output, isError, nestedIn: outer.id }], logger)
      try {
        anchor ??= (await sessions.requireRun(run.id)).data.tip ?? run.data.base
        const parent = tip ?? anchor
        if (parent) {
          const entry = await sessions.appendAside(run.id, parent, {
            kind: 'tool_result',
            content: { toolCallId: callId, name, output, ...(isError ? { isError: true } : {}) } as unknown as Json,
            meta: { nestedIn: outer.id, nestedSeq: n, args: shownArgs, step: outer.step },
          })
          tip = entry.id
        }
      } catch (err) {
        logger.warn('could not record a tool call made from code', { tool: name, err: errorMessage(err) })
      }
      return { callId, name, output, ...(isError ? { isError: true } : {}) }
    }
    return {
      tools: {
        available,
        offline,
        // One at a time, so the recorded chain is in call order.
        call: (asked, args, o) => {
          const next = queue.then(() => one(asked, args, o))
          queue = next.catch(() => undefined)
          return next
        },
      },
      recorded: () => ({ count: seq, ...(tip ? { tip } : {}) }),
    }
  }

  const callTool = async (
    run: Run,
    session: Session,
    call: { id: string; name: string; arguments: string },
    step: number,
    resumed: boolean,
    logger: Logger,
  ): Promise<{ content: ToolResultContent; control: ControlSignal[]; meta?: Record<string, Json> }> => {
    const name =
      tools.resolveProviderName(call.name) ?? strayPrefixTool(call.name, session.data.toolset, tools.providerName) ?? call.name
    const registered = tools.get(name)
    const base = { toolCallId: call.id, name }
    if (!registered) {
      // Live, models wrote names the way other harnesses spell them (`mcp__gitlab__list_commits`): say which
      // of the session's tools look like what was meant.
      const like = similarTools(call.name, session.data.toolset)
      const gone = offlineTool(call.name, session.data.toolset, tools.providerName)
      const error = gone
        ? offlineToolError(gone)
        : `unknown tool ${call.name}${like.length ? `. Did you mean: ${like.join(', ')}?` : ''}`
      return { content: { ...base, output: { error }, isError: true }, control: [] }
    }
    const def = registered.def
    if (blind(def)) return { content: { ...base, output: { error: "this model can't see images" }, isError: true }, control: [] }
    const lists = await opts.toolListsFor(session.data.employeeId)
    if (!session.data.toolset.includes(name) || !tools.isAllowed(name, lists)) {
      return {
        content: { ...base, output: { error: `tool ${name} is not available in this session` }, isError: true },
        control: [],
      }
    }
    await loadOnCall(session, name, logger)
    // Crash recovery: a non-idempotent call whose outcome we don't know is never retried blindly.
    if (resumed && def.effect === 'non_idempotent') {
      // Calls it made from its code before the restart (code mode) did happen: name them, so the model knows.
      const runNow = await sessions.requireRun(run.id)
      const anchor = runNow.data.tip ?? runNow.data.base
      const made = anchor ? (await sessions.asideOf(anchor)).filter((e) => e.meta.nestedIn === call.id) : []
      const calls = made.map((e) => {
        const c = e.content as unknown as ToolResultContent
        return { name: c.name, ...(c.isError ? { isError: true } : {}) }
      })
      return {
        content: {
          ...base,
          output: {
            uncertain: true,
            note: runNow.data.retriedFor
              ? `This call was cut off (${runNow.data.retriedFor}) and the run was tried again. It may or may not have happened. Check (e.g. read the thread or search for the ticket) before trying again.`
              : 'The harness restarted during this call. It may or may not have happened. Check (e.g. read the thread or search for the ticket) before trying again.',
            ...(calls.length
              ? {
                  calls_made: calls as unknown as Json,
                  calls_note: 'These tool calls from its code did happen before the restart; its files may be half written.',
                }
              : {}),
          },
          isError: true,
        },
        control: [],
        ...(made.length ? { meta: { nestedCalls: made.length, nestedTip: made.at(-1)!.id } } : {}),
      }
    }
    let args: unknown
    try {
      args = call.arguments ? JSON.parse(call.arguments) : {}
    } catch {
      return { content: { ...base, output: { error: 'arguments are not valid JSON' }, isError: true }, control: [] }
    }
    const ac = new AbortController()
    const nested = nestedFor(run, session, { id: call.id, step, signal: ac.signal }, logger)
    const r = await invoke({
      run,
      session,
      def,
      args,
      callId: call.id,
      step,
      idempotencyKey: `${run.id}:${step}:${call.id}`,
      signal: ac.signal,
      logger,
      nested: nested.tools,
    })
    if ('denied' in r) return { content: { ...base, output: { error: `denied: ${r.denied}` }, isError: true }, control: [] }
    const { result, output } = r
    const made = nested.recorded()
    return {
      content: {
        ...base,
        output,
        ...(result.isError ? { isError: true } : {}),
        ...(result.images?.length ? { images: result.images as unknown as Json[] } : {}),
      },
      control: result.control ?? [],
      ...(made.count ? { meta: { nestedCalls: made.count, ...(made.tip ? { nestedTip: made.tip } : {}) } } : {}),
    }
  }

  /** Runs this process is working on now, and which call of `execute` is. */
  const working = new Map<string, object>()
  const execute: Runner['execute'] = async (runId, o = {}) => {
    const me = {}
    try {
      return await work(runId, me, o.timer === true)
    } finally {
      // Not the mark of the call that took over: a run that suspended may be woken before this one has returned.
      if (working.get(runId) === me) working.delete(runId)
    }
  }

  const work = async (runId: string, me: object, timer: boolean): Promise<ExecuteOutcome> => {
    let run = await sessions.getRun(runId)
    if (!run) return { status: 'skipped', runId, reason: 'run not found' }
    const logger = baseLogger.child({ runId, sessionId: run.data.sessionId })

    // Wake-up jobs for suspended runs (timers and timeouts).
    if (run.data.state === 'suspended') {
      const woke = await wake(runId)
      return woke
        ? { status: 'skipped', runId, reason: 'woken; queued again' }
        : { status: 'skipped', runId, reason: 'still waiting' }
    }
    // A wait that ended early leaves its timer behind. Live, it went off while the woken run was working, was taken for
    // the retry of a crashed job, and a second worker went on with the same run.
    if (timer) return { status: 'skipped', runId, reason: `no longer waiting: the run is ${run.data.state}` }
    let resumed = false
    if (run.data.state === 'queued') {
      // An employee over its concurrency cap: the run waits in the queue and is tried again.
      const cap = opts.limitsFor ? (await limitsOf(run, await sessions.require(run.data.sessionId))).maxConcurrentRuns : undefined
      if (cap !== undefined) {
        const working = await sessions.runs({ employeeId: run.data.employeeId, state: 'running', limit: cap + 1 })
        if (working.length >= cap) {
          await enqueue(runId, { delayMs: opts.concurrencyRetryMs ?? 3000, priority: run.data.priority })
          emit('run.deferred', { runId, employeeId: run.data.employeeId, working: working.length, max: cap })
          return { status: 'skipped', runId, reason: `${working.length} runs of this employee are working (limit ${cap})` }
        }
      }
      const limitPaused = run.data.limitPaused
      if (!working.has(runId)) working.set(runId, me)
      try {
        run = await sessions.transition(runId, 'queued', 'running', {
          ...(run.data.startedAt ? {} : { startedAt: clock.iso() }),
          runningSince: clock.iso(),
          // Resumed after a step or wall-clock pause: a fresh allowance.
          ...(limitPaused === 'wall' ? { activeMs: 0 } : {}),
          ...(limitPaused === 'steps' ? { stepsFrom: run.data.steps } : {}),
          ...(limitPaused ? { limitPaused: undefined } : {}),
        })
      } catch (err) {
        if (isMpError(err, 'conflict')) return { status: 'skipped', runId, reason: 'claimed by another worker' }
        throw err
      }
    } else if (run.data.state === 'running') {
      if (working.has(runId)) return { status: 'skipped', runId, reason: 'this process is already working on it' }
      // A retried or recovered job: resume from the journal.
      resumed = true
    } else {
      return { status: 'skipped', runId, reason: `run is ${run.data.state}` }
    }
    working.set(runId, me)

    let session = await sessions.require(run.data.sessionId)
    let finishBlocks = 0
    /** The step at which automatic compaction was last tried, and the step at which the provider said the request is too long. */
    let compactTried = -1
    let overflowAt = -1
    const fresh = await refreshSession(run, session, logger)
    session = fresh.session
    const prompt = fresh.prompt

    /**
     * Whether the next model call starts the run's work afresh, for `compactBeforeRun`: its first, or its first after
     * a wait long enough that the provider's prompt cache is surely cold (a scheduled task's run woken by the next
     * firing re-reads everything anyway).
     */
    let freshStart =
      run.data.steps === 0 ||
      (!!run.data.wait && !resumed && !!run.data.context?.at && clock.now() - Date.parse(run.data.context.at) >= COLD_CACHE_MS)

    // Resuming after a wait: tell the model what it was waiting for. After the results of calls left open (a crash
    // between a suspend and its result): a note between a call and its result is a request the provider refuses.
    // Live, a run killed in a deploy just after sessions.wait suspended it woke with the note first and failed.
    let wakeNote: string | undefined
    if (run.data.wait && !resumed) {
      const wait = run.data.wait
      let text = '[wait finished]'
      if (wait.type === 'runs') {
        const results = await sessions.waitResults(run)
        text += `\n${JSON.stringify(
          results.map((r) => ({
            runId: r.runId,
            sessionId: r.sessionId,
            done: r.done,
            state: r.state,
            output: r.result?.output,
            error: r.result?.error,
            ...(r.result?.result !== undefined ? { result: r.result.result } : {}),
          })),
          null,
          2,
        )}`
      } else if (wait.type === 'timer') text += ` (timer until ${wait.until})`
      if (pendingCalls(await sessions.runHistory(runId)).length) wakeNote = text
      else await sessions.append(runId, { kind: 'user', content: { text }, meta: { wake: true } })
      await sessions.updateRun(runId, { wait: undefined } as any)
    }

    /** The previous run's measured context size, looked up once (null: there is none). */
    let measuredBefore: RunContextSize | null | undefined
    try {
      for (;;) {
        run = await sessions.requireRun(runId)
        if (run.data.state !== 'running') {
          // Paused from outside (a person, the kill switch): keep the time it worked.
          if (run.data.state === 'paused') await sessions.updateRun(runId, { activeMs: activeMs(run) }).catch(() => {})
          return { status: 'paused', runId, reason: `run is ${run.data.state}` }
        }

        // Finish tool calls left open by a crash or by a suspend in the middle of several calls.
        let history = await sessions.runHistory(runId)
        const pending = pendingCalls(history)
        if (pending.length) {
          const step = run.data.steps
          let control: ControlSignal[] = []
          const outcomes: ToolOutcome[] = []
          for (const call of pending) {
            const r = await callTool(run, session, call, step, resumed, logger)
            const entry = await sessions.append(runId, {
              kind: 'tool_result',
              content: r.content as unknown as Json,
              ...(r.meta ? { meta: r.meta } : {}),
            })
            await offloadOversized(run, entry, r.content, logger)
            control = control.concat(r.control)
            outcomes.push({ name: r.content.name, callId: call.id, output: r.content.output, isError: r.content.isError })
          }
          await countTools(runId, outcomes, logger)
          if (resumed && run.data.retriedFor) await sessions.updateRun(runId, { retriedFor: null })
          resumed = false
          const c = await applyControl(run, control)
          if (wakeNote && !c.suspend) {
            await sessions.append(runId, { kind: 'user', content: { text: wakeNote }, meta: { wake: true } })
            wakeNote = undefined
          }
          if (c.end) {
            const o = await finishWithPolicies(run, session, c.end, () => finishBlocks++)
            if (o) return o
            continue
          }
          if (c.suspend) {
            await sessions.updateRun(runId, { activeMs: activeMs(run) })
            const suspended = await sessions.suspend(runId, c.suspend)
            await scheduleTimers(suspended, c.suspend)
            // The wait may already be satisfied (children finished very fast).
            await wake(runId)
            return { status: 'suspended', runId }
          }
          continue
        }
        resumed = false

        // New deliveries for a continuing run are seen at the next step.
        if (run.data.mode === 'continuing') {
          const items = await sessions.takeInbox(session.id, runId)
          for (const item of items) {
            await sessions.append(runId, {
              kind: 'event',
              content: {
                eventId: item.data.eventId,
                source: item.data.source,
                type: item.data.type,
                text: item.data.text,
                trusted: item.data.trusted,
                expectedToAct: item.data.expectedToAct,
              },
              meta: { inboxId: item.id },
            })
          }
          // A later request (someone else in the thread, say) is who the run works for from now on.
          const asked = items.filter((i) => i.data.expectedToAct && i.data.requesterId)
          if (asked.length)
            run = await sessions.updateRun(runId, {
              requests: [
                ...(run.data.requests ?? []),
                ...asked.map((i) => ({ eventId: i.data.eventId, requesterId: i.data.requesterId!, at: clock.iso() })),
              ],
            })
          if (items.length) history = await sessions.runHistory(runId)
        }

        const limits = await limitsOf(run, session)
        const stepLimit = limits.maxSteps ?? maxSteps
        if (run.data.steps - (run.data.stepsFrom ?? 0) >= stepLimit) {
          await sessions.transition(runId, 'running', 'paused', {
            pauseReason: `reached ${stepLimit} model calls in one run. Resuming gives it another ${stepLimit}.`,
            limitPaused: 'steps',
            activeMs: activeMs(run),
          })
          emit('run.paused', { runId, reason: 'max steps' })
          return { status: 'paused', runId, reason: 'max steps' }
        }
        // Wall clock: checked between steps, so a tool call in progress is never cut off.
        const wallLimit = limits.maxWallMs ?? opts.maxWallMs
        const worked = activeMs(run)
        if (wallLimit !== undefined && worked >= wallLimit) {
          const reason = `worked for ${minutes(worked)}, over the limit of ${minutes(wallLimit)} per run. Resuming gives it another ${minutes(wallLimit)}.`
          await sessions.transition(runId, 'running', 'paused', { pauseReason: reason, limitPaused: 'wall', activeMs: worked })
          emit('run.paused', { runId, reason })
          return { status: 'paused', runId, reason: 'wall clock' }
        }

        const offered = await offeredTools(run, session, history)
        run = offered.run
        const specs = offered.specs
        const modelName = session.data.model ?? (await opts.modelFor?.(session)) ?? model.defaultModel
        const window = windowOf(modelName)
        const base = run.data.base
        const render = (h: Entry[]) => {
          const m = renderMessages(opts.viewHistory ? opts.viewHistory(session, h) : h, {
            ...(base ? { cacheAfter: base } : {}),
            cacheTail: true,
          })
          if (prompt !== undefined && h[0]?.kind === 'system' && m[0]?.role === 'system') m[0] = { ...m[0], content: prompt }
          return m
        }
        const stepNow = run.data.steps
        // Before its first model call a run hasn't measured tokens per character: the session's previous run has
        // (text like code or tables can be twice as dense as the default assumes).
        if (!run.data.context && measuredBefore === undefined) measuredBefore = (await previousContext(run)) ?? null
        const sizing = run.data.context ?? measuredBefore ?? undefined
        let messages = render(history)
        let chars = requestChars(messages, specs)
        let tokens = estimateTokens(chars, sizing)

        // The safety net: compact near the end of the window, or when the provider said the request is too long.
        let compactError: string | undefined
        // Before the first model call, a session every run re-reads may be compacted at a smaller size.
        const startAt = freshStart ? (opts.compactBeforeRun?.(run, session) ?? 0) : 0
        // Measured on what compaction can shrink, the history after the prompt: live, a scheduled task whose prompt and
        // tools alone came near the size was compacted at every firing to free a few thousand tokens.
        const beforeRun =
          startAt > 0 &&
          tokens >= startAt &&
          estimateTokens(
            chars - JSON.stringify(messages[0] ?? '').length - (specs.length ? JSON.stringify(specs).length : 0),
            sizing,
          ) >= startAt
        if (
          compactTried !== stepNow &&
          (beforeRun || (compactAt > 0 && (overflowAt === stepNow || tokens >= (window * compactAt) / 100)))
        ) {
          compactTried = stepNow
          const before = tokens
          const r = await autoCompact({ run, sizing, session, history, prompt, specs, modelName, window, tokens, logger })
          if (r.ok) {
            history = await sessions.runHistory(runId)
            messages = render(history)
            chars = requestChars(messages, specs)
            tokens = estimateTokens(chars, sizing)
            emit(ContextTopics.compacted, {
              runId,
              sessionId: session.id,
              automatic: true,
              tokensBefore: before,
              tokensAfter: tokens,
              window,
              keptEntries: r.kept,
              ...(beforeRun ? { beforeRun: true } : {}),
            })
            logger.info('context compacted automatically', { before, after: tokens, window, keptEntries: r.kept, beforeRun })
            run = await sessions.updateRun(runId, { compactions: (run.data.compactions ?? 0) + 1 })
          } else {
            compactError = r.error
            emit(ContextTopics.compactFailed, { runId, sessionId: session.id, error: r.error })
            logger.warn('automatic compaction failed; carrying on', { err: r.error, tokens, window })
          }
        }
        if (compactError !== undefined && (overflowAt === stepNow || tokens >= window))
          return pauseForContext(run, tokens, window, `, and automatic compaction failed: ${compactError}`)

        // Finished requests the model was told about and kept: after its first turn with the note (or at the next
        // request, for a note it got earlier), the harness collapses them itself, keeping each request and its final
        // reply word for word. Waiting longer is too late: by the next request a collapse at 80% or a compaction has
        // folded them in with the new work.
        if (boundaryAt > 0 && stepNow <= 1 && !pendingCalls(history).length) {
          const named = new Set(
            history.flatMap((e) =>
              e.meta.contextBoundary === true && (e.meta.runId !== runId || stepNow === 1) && Array.isArray(e.meta.boundaryTasks)
                ? (e.meta.boundaryTasks as string[])
                : [],
            ),
          )
          const c = named.size ? boundaryCollapse(history, runId, tokensPerChar(sizing), named) : undefined
          if (c && c.tokens >= (window * boundaryAt) / 100) {
            const meta = { ...notedMeta(run), boundaryCollapse: true }
            const done = await historyOp(run, 'boundary collapse', () =>
              sessions.rewind(runId, c.toEntry, c.summary, {
                keepAfter: c.keepAfter,
                carry: c.carry,
                meta,
              }),
            )
            if (done) {
              const before = tokens
              history = await sessions.runHistory(runId)
              messages = render(history)
              chars = requestChars(messages, specs)
              tokens = estimateTokens(chars, sizing)
              emit(ContextTopics.boundaryCollapsed, {
                runId,
                sessionId: session.id,
                requests: c.requests,
                tokensBefore: before,
                tokensAfter: tokens,
                window,
              })
              logger.info('harness collapsed finished requests left after a note', {
                requests: c.requests,
                before,
                after: tokens,
              })
            }
          }
        }

        // A new request on top of big finished ones: the moment to keep only what it needs (once per run, first step).
        if (
          boundaryAt > 0 &&
          run.data.steps === 0 &&
          !pendingCalls(history).length &&
          !history.some((e) => e.meta.contextBoundary === true && e.meta.runId === runId)
        ) {
          const all = earlierTasks(history, runId, tokensPerChar(sizing), {
            minTokens: Math.max(200, Math.round(window * 0.02)),
          })
          // Once per finished request: a note fires only when one of them hasn't been named in an earlier note,
          // so a model that kept its finished work on purpose isn't told again at every request.
          const named = new Set(
            history.flatMap((e) => (Array.isArray(e.meta.boundaryTasks) ? (e.meta.boundaryTasks as string[]) : [])),
          )
          const tasks = all.slice(0, 3)
          const total = all.reduce((n, t) => n + t.tokens, 0)
          const fresh = all.some((t) => t.kind === 'task' && !named.has(t.from))
          if (tasks.length && fresh && total >= (window * boundaryAt) / 100) {
            await sessions.append(runId, {
              kind: 'system',
              content: { text: taskBoundaryText(tokens, window, tasks) },
              meta: {
                contextBoundary: true,
                boundaryTasks: all.flatMap((t) => (t.kind === 'task' ? [t.from] : [])),
                contextTokens: tokens,
                contextWindow: window,
              },
            })
            history = await sessions.runHistory(runId)
            messages = render(history)
            chars = requestChars(messages, specs)
            emit(ContextTopics.boundary, { runId, sessionId: session.id, tokens, window, tasks: tasks.length, taskTokens: total })
            logger.info('model told about finished requests at a new one', { tokens, window, taskTokens: total })
          }
        }

        // Tell the model how full its context is and what is big, once per threshold. Never between a call and its result.
        let noted = run.data.context?.noted ?? notedInHistory(history)
        if (thresholds.length && !pendingCalls(history).length) {
          const d = contextNoteDecision((tokens / window) * 100, noted, thresholds)
          noted = d.noted
          if (d.note !== undefined) {
            const near = nearOn && d.note === nearAt
            const minTokens = Math.max(200, Math.round(window * 0.02))
            // Whole finished requests compete with stretches of the current work: the biggest come first.
            const suggestions = [
              ...earlierTasks(history, runId, tokensPerChar(sizing), { minTokens }),
              ...contextSuggestions(history, tokensPerChar(sizing), { minTokens }),
            ]
              .sort((a, b) => b.tokens - a.tokens)
              .slice(0, 3)
            const text = near
              ? contextNearText(tokens, window, compactAt || undefined, suggestions)
              : contextNoteText(tokens, window, compactAt || undefined, suggestions)
            await sessions.append(runId, {
              // Near the limit it is an instruction for the model's next turn, not an aside.
              kind: near ? 'user' : 'system',
              content: { text },
              meta: {
                contextNote: d.note,
                contextTokens: tokens,
                contextWindow: window,
                transient: true,
                ...(near ? { contextNear: true } : {}),
              },
            })
            history = await sessions.runHistory(runId)
            messages = render(history)
            chars = requestChars(messages, specs)
            emit(ContextTopics.noted, {
              runId,
              sessionId: session.id,
              tokens,
              window,
              percent: d.note,
              near,
              suggestions: suggestions.length,
            })
            logger.info('model told about its context size', { tokens, window, threshold: d.note, near })
          }
        }

        const pause = await hooks.decide(beforeModelCall, { run, session, messages, step: run.data.steps })
        if (pause) {
          await sessions.transition(runId, 'running', 'paused', { pauseReason: pause.pause, activeMs: activeMs(run) })
          emit('run.paused', { runId, reason: pause.pause })
          return { status: 'paused', runId, reason: pause.pause }
        }

        let response: ModelResponse
        try {
          response = await model.complete({
            model: modelName,
            messages: await resolveImages(messages),
            ...(specs.length ? { tools: specs } : {}),
            ...(opts.maxTokens ? { maxTokens: opts.maxTokens } : {}),
            onDelta: (d) => emit('model.delta', { runId, sessionId: session.id, ...d }),
          })
        } catch (err) {
          if (!isContextOverflow(err)) throw err
          logger.warn('the request is longer than the context window', { tokens, window, err: errorMessage(err) })
          if (compactAt > 0 && compactTried !== stepNow) {
            overflowAt = stepNow
            continue
          }
          return pauseForContext(
            run,
            tokens,
            window,
            compactAt > 0 ? ', even after automatic compaction' : ' (automatic compaction is off)',
          )
        }
        freshStart = false
        const step = run.data.steps
        await hooks.decide(afterModelCall, { run, session, response, step, model: response.model || modelName })
        emit('usage.recorded', { runId, sessionId: session.id, usage: response.usage })

        const calls = (response.message.tool_calls ?? []).map((t) => ({
          id: t.id,
          name: t.function.name,
          arguments: t.function.arguments,
        }))
        const content: AssistantContent = {
          text: response.message.content ?? null,
          ...(response.message.reasoning_content ? { reasoning: response.message.reasoning_content } : {}),
          ...(calls.length ? { toolCalls: calls } : {}),
        }
        await sessions.append(runId, {
          kind: 'assistant',
          content: content as unknown as Json,
          meta: { step, model: response.model || modelName, finishReason: response.finishReason },
        })
        const context: RunContextSize = {
          tokens: response.usage?.promptTokens || tokens,
          window,
          chars,
          model: response.model || modelName,
          at: clock.iso(),
          noted,
        }
        await sessions.updateRun(runId, { steps: step + 1, context })

        // Working on what a finish block asked for starts its count again: live, a run that fixed the docs it was
        // asked for after its third block was paused anyway.
        if (calls.length) finishBlocks = 0
        if (calls.length) continue // executed at the top of the loop, so a crash between here and there is recoverable

        const output = response.message.content ?? undefined
        const outcome = await finishWithPolicies(
          run,
          session,
          { status: 'completed', ...(output ? { output } : {}) },
          () => finishBlocks++,
        )
        if (outcome) return outcome
      }
    } catch (err) {
      if (isMpError(err, 'unavailable')) {
        logger.warn('run hit an unavailable dependency; will retry', { err: errorMessage(err) })
        // The call that was cut off is told why when the run resumes: live, an MCP server that was down came back as
        // "the harness restarted during this call".
        await sessions.updateRun(runId, { retriedFor: errorMessage(err) }).catch(() => undefined)
        throw err
      }
      logger.error('run failed', { err: errorMessage(err) })
      const current = await sessions.getRun(runId)
      if (current?.data.state === 'running') {
        logFinished(current, 'failed', logger)
        // Its request and what it did stay in the session's history, as for a run that finishes as failed.
        try {
          const keep = current.data.mode === 'continuing' ? current.data.commit !== false : current.data.commit === true
          if (keep && !current.data.committed) await sessions.commit(runId)
        } catch (e) {
          if (!isMpError(e, 'conflict')) logger.warn('a failed run could not be kept in its session', { err: errorMessage(e) })
        }
        const result: RunResult = {
          status: 'failed',
          error: errorMessage(err),
          crashed: true,
          ...(isMpError(err, 'model_refusal') ? { refused: true } : {}),
        }
        let ended: Run | null = null
        try {
          ended = await sessions.transition(runId, 'running', 'failed', { result, endedAt: clock.iso() })
        } catch (e) {
          if (!(e instanceof ConflictError)) throw e
        }
        // Like a run that ends itself: the end-of-run policies run, so the person who asked hears it failed. Live, a
        // run crashed mid-work and nobody was told until the person asked the next day.
        if (ended)
          await hooks
            .decide(afterRun, { run: ended, session, result })
            .catch((e) => logger.warn('end-of-run policies failed after a crash', { err: errorMessage(e) }))
        await wakeWaiters(runId)
      }
      return { status: 'failed', runId }
    }

    /** Pauses a run whose context no longer fits the model's window, saying so plainly. */
    async function pauseForContext(r: Run, tokens: number, window: number, why: string): Promise<ExecuteOutcome> {
      const reason =
        `context full: about ${kTokens(tokens)} tokens for a ${kTokens(window)}-token context window${why}. ` +
        'Resuming tries to compact again; or fork the session from an earlier point.'
      await sessions.transition(runId, 'running', 'paused', { pauseReason: reason, activeMs: activeMs(r) })
      emit('run.paused', { runId, reason })
      return { status: 'paused', runId, reason }
    }

    async function finishWithPolicies(
      r: Run,
      s: Session,
      result: RunResult,
      countBlock?: () => number,
    ): Promise<ExecuteOutcome | undefined> {
      if (result.status !== 'cancelled') {
        const block = await hooks.decide(beforeFinish, {
          run: r,
          session: s,
          status: result.status,
          ...(result.output !== undefined ? { output: result.output } : {}),
        })
        if (block) {
          const n = countBlock ? countBlock() + 1 : maxFinishBlocks + 1
          if (n > maxFinishBlocks) {
            await sessions.transition(runId, 'running', 'paused', {
              pauseReason: `could not finish: ${block.block}`,
              activeMs: activeMs(r),
            })
            return { status: 'paused', runId, reason: block.block }
          }
          await sessions.append(runId, {
            kind: 'user',
            content: { text: `[harness] Not finished yet: ${block.block}` },
            meta: { policy: true },
          })
          return undefined
        }
      }
      return finish(r, s, result)
    }
  }

  return { execute, wake, enqueue }
}

/**
 * The order to offer tools in: `previous` (the order offered so far) with the tools no longer offered left out, then
 * the new ones, by name. Tools already offered never move, so a tool loaded mid-run changes only the end of the tool
 * list. `keep` says which tools of `previous` stay offered though `names` no longer has them (within a run: until it
 * ends, so taking a tool away doesn't change the list either).
 */
export function appendOnlyToolOrder(
  previous: readonly string[] | undefined,
  names: readonly string[],
  keep: (name: string) => boolean = () => false,
): string[] {
  const prev = previous ?? []
  const now = new Set(names)
  const kept = prev.filter((n, i) => prev.indexOf(n) === i && (now.has(n) || keep(n)))
  const had = new Set(kept)
  return [...kept, ...[...now].filter((n) => !had.has(n)).sort()]
}

/**
 * The tool of a toolset that `asked` names with a stray prefix: its provider name (`git__edit_file`), or that name
 * without `mcp__` (`sentry__search_issues`), ends `asked` after an underscore. Live, models wrote real tool names
 * behind made-up prefixes (`mcp__orchard_git__edit_file`, `mcp__acme-mcp__loop_code__run`) and repeated the
 * call after a "did you mean". Only a whole namespaced name counts, and the longest match must be the only one.
 */
export function strayPrefixTool(
  asked: string,
  toolset: readonly string[],
  providerName: (name: string) => string,
): string | null {
  const matches = toolset
    .map((name) => {
      const pn = providerName(name)
      const len = [pn, pn.replace(/^mcp__/, '')]
        .filter(
          (p) => p.includes('__') && asked.length > p.length && asked.endsWith(p) && asked[asked.length - p.length - 1] === '_',
        )
        .reduce((m, p) => Math.max(m, p.length), 0)
      return { name, len }
    })
    .filter((m) => m.len > 0)
    .sort((a, b) => b.len - a.len)
  if (matches.length) return matches[1]?.len === matches[0]!.len ? null : matches[0]!.name
  return looseToolName(asked, toolset)
}

/** A tool name with every run of `.`, `_` and `-` as one `_`, lower case: how loosely spelled names are compared. */
const looseName = (name: string) =>
  name
    .toLowerCase()
    .replace(/[._-]+/g, '_')
    .replace(/^_|_$/g, '')

/**
 * The tool of a toolset that `asked` spells loosely: the same name, or the end of it after an underscore, once
 * separators are ignored (`.`, `_`, `__`, `-` all alike), with or without `mcp.`. Live, a model called
 * `mcp_acme-crm_db__query` for `mcp.acme-crm.db.query`. Only namespaced tools count, and only one may match best.
 */
export function looseToolName(asked: string, toolset: readonly string[]): string | null {
  const want = looseName(asked)
  if (!want) return null
  const matches = toolset
    .map((name) => {
      const score = [name, name.replace(/^mcp\./, '')]
        .filter((n) => n.includes('.'))
        .map(looseName)
        // An exact match beats any match of the end.
        .map((n) => (n === want ? Number.MAX_SAFE_INTEGER : want.endsWith(`_${n}`) ? n.length : 0))
        .reduce((m, x) => Math.max(m, x), 0)
      return { name, score }
    })
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score)
  if (!matches.length || matches[1]?.score === matches[0]!.score) return null
  return matches[0]!.name
}

/**
 * Up to `max` tools of a toolset whose names look like `asked`: the same last part (`list_commits`), or
 * many words in common, best first.
 */
export function similarTools(asked: string, toolset: readonly string[], max = 3): string[] {
  const parts = (n: string) =>
    n
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
  const want = parts(asked)
  const tail = asked.toLowerCase().split(/\.|__/).filter(Boolean).at(-1) ?? ''
  return toolset
    .map((name) => {
      const have = new Set(parts(name))
      const shared = want.filter((w) => have.has(w)).length
      const sameTail = name.toLowerCase().split('.').at(-1) === tail ? 3 : 0
      return { name, score: shared + sameTail }
    })
    .filter((x) => x.score >= 2)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, max)
    .map((x) => x.name)
}
