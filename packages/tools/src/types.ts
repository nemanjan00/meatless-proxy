import type { Clock, Json, Logger } from '@mp/core'
import type { ImageRef, ToolSpec } from '@mp/model'
import type { WaitCondition } from '@mp/sessions'

/** How a tool call behaves when repeated after a crash. See docs/execution.md#side-effects. */
export type EffectClass = 'read' | 'idempotent' | 'non_idempotent'

export interface ToolDefinition {
  /** Namespaced, e.g. `sessions.fork`, `mcp.linear.create_issue`. */
  name: string
  /** What the model sees. */
  description: string
  /** JSON schema of the arguments (an `object` schema). */
  parameters: Record<string, unknown>
  effect: EffectClass
  /** Secret variable names injected at call time. */
  secrets?: string[]
  source: 'stdlib' | 'mcp'
  /** For MCP tools: the server name. */
  server?: string
  tags?: string[]
  /**
   * Off unless asked for by name: only an allow pattern that names the tool's namespace (`employees.*`,
   * `employees.propose`) turns it on, never a pattern starting with a wildcard (`**`, `*.propose`). For
   * tools few employees should have, e.g. the HR tools, which every employee on `**` would otherwise get.
   */
  optIn?: boolean
  /**
   * How long one call may take before the runner ends it with a "timed out" error (and aborts its signal), in ms,
   * when it differs from the runner's default (`TOOL_TIMEOUT_S`): longer for tools with a time limit of their own
   * (code.run, env.exec), `'none'` for tools that only steer the run and return at once (sessions.wait).
   */
  timeoutMs?: number | 'none'
}

/** Everything a handler gets besides its arguments. */
export interface ToolContext {
  employeeId: string
  sessionId: string
  runId: string
  /** The model's tool_call id. */
  callId: string
  /** `runId:step:callId`, stable across retries of the same call. */
  idempotencyKey: string
  /** The contact the work is for, if known. */
  requesterId?: string
  /** Injected secret values, by variable name. Never put these in outputs. */
  secrets: Record<string, string>
  signal: AbortSignal
  /**
   * The call's time limit in ms (the tool's `timeoutMs`, else the runner's default), when it has one: `signal`
   * aborts when it runs out. For tools that pass a timeout on (an MCP request).
   */
  timeoutMs?: number
  logger: Logger
  clock: Clock
  /** Publishes a bus message (the runner wires this to the event bus). */
  emit(topic: string, payload: unknown): void
  /**
   * Code mode: other tools of this session, callable from inside this call (code.run's `tools` bindings). Set by
   * the runner on direct calls only (a nested call gets none, so nesting stops at one level).
   */
  nested?: NestedTools
}

/**
 * Tool calls made from inside another tool call (code.run's cells). Each goes through the runner's own tool-call
 * path, like a call of the model: the session's toolset and the employee's lists, `beforeToolCall` (policies),
 * secrets injected at call time, `afterToolCall`, output redaction, events. Each is recorded as its own
 * `tool_result` entry beside the history (`meta.nestedIn`: the outer call's id), never on the path the model sees.
 */
export interface NestedTools {
  /** The tools a nested call may name now: the session's toolset, registered, allowed by the lists, usable by this model. */
  available(): Promise<ToolDefinition[]>
  /** The session's tools that aren't registered right now: their MCP server is down or needs reconnecting. */
  offline?(): Promise<string[]>
  /**
   * Calls one tool (by name or provider-safe name). Never throws for a tool's own failure: refusals, unknown tools,
   * limits and handler errors come back as `{ isError: true, output: { error } }`. Throws only for errors the run
   * itself must handle (`unavailable`, an aborted signal).
   */
  call(name: string, args: unknown, opts?: NestedCallOptions): Promise<NestedCallResult>
}

export interface NestedCallOptions {
  /** A caller's own gate, checked after the session's checks and before any hook: a reason refuses the call. */
  refuse?: (def: ToolDefinition, args: unknown) => string | undefined
  /** Aborts the call (e.g. the cell timed out). Default: the outer call's signal. */
  signal?: AbortSignal
}

export interface NestedCallResult {
  /** The id the nested call was recorded under (`<outer call id>.<n>`). */
  callId: string
  /** The tool's registered name; the name as asked when it is unknown. */
  name: string
  /** The output, redacted. */
  output: Json
  isError?: boolean
}

/** What a tool asks the runner to do after it returns. Applied in order. */
export type ControlSignal =
  | { type: 'suspend'; wait: WaitCondition }
  | { type: 'commit'; summary?: string }
  | { type: 'discard' }
  /** Rewind to `toEntry` with a summary; with `keepAfter` (the last entry collapsed), what follows it is kept verbatim. */
  | { type: 'rewind'; toEntry: string; summary: string; keepAfter?: string; carry?: string[] }
  | { type: 'offload'; entryId: string; pointer: { text: string; doc?: { id: string; chapter?: string } } }
  | { type: 'restore'; pointerEntryId: string }
  | { type: 'compact'; summary: string }
  /** End the run; `result` is structured data stored on the run next to its output (`sessions.finish { result }`). */
  | { type: 'end'; status: 'completed' | 'failed'; output?: string; result?: Json }

export interface ToolResult {
  output: Json
  isError?: boolean
  control?: ControlSignal[]
  /**
   * Images for the model to look at, by reference (never the bytes): the history keeps these, and
   * the runner loads the bytes each time it builds a request (e.g. `image.view`).
   */
  images?: ImageRef[]
}

/** Handlers validate their own arguments beyond the minimal schema check. */
export type ToolHandler = (args: any, ctx: ToolContext) => Promise<ToolResult>

export interface RegisteredTool {
  def: ToolDefinition
  handler: ToolHandler
}

/** An employee's (or session's) tool lists. Patterns use `globMatch`: `*` within a segment, `**` across. */
export interface ToolLists {
  allow: string[]
  deny: string[]
}

export interface ToolRegistry {
  /** Throws `ConflictError` if the name (or its provider-safe name) is taken, unless `replace`. */
  register(def: ToolDefinition, handler: ToolHandler, opts?: { replace?: boolean }): void
  /** Returns whether a tool was removed. */
  unregister(name: string): boolean
  get(name: string): RegisteredTool | null
  /** Every definition, sorted by name. */
  list(): ToolDefinition[]
  /**
   * Definitions allowed by the lists, sorted by name: on `allow` and not on `deny`. Nothing is allowed by default.
   * An `optIn` tool needs an allow pattern that names its namespace (see `ToolDefinition.optIn`).
   */
  allowed(lists: ToolLists): ToolDefinition[]
  isAllowed(name: string, lists: ToolLists): boolean
  /** OpenAI tool specs for these tools, sorted by name, with provider-safe names. Unknown names throw `NotFoundError`. */
  specs(names: string[]): ToolSpec[]
  /** The provider-safe name of a tool name (`sessions.fork` -> `sessions__fork`). */
  providerName(name: string): string
  /** The registered tool name for a provider-safe name, or null. */
  resolveProviderName(providerName: string): string | null
  /**
   * Runs a tool.
   * - Unknown tool: throws `NotFoundError`.
   * - Arguments that aren't an object, miss a required field or have the wrong top-level type:
   *   returns `{ output: { error }, isError: true }` without calling the handler, so the model can fix them.
   * - Handler errors: returned as `{ output: { error }, isError: true }`, except `MpError`s with code
   *   `denied`, `limit` or `unavailable`, and any error once `ctx.signal` is aborted, which are rethrown
   *   for the runner to handle (policy, pause, retry with backoff, cancellation).
   */
  execute(name: string, args: unknown, ctx: ToolContext): Promise<ToolResult>
}

/** Error codes `execute` rethrows instead of turning into a tool error. */
export const RETHROWN_ERROR_CODES: readonly string[] = ['denied', 'limit', 'unavailable']

/**
 * Session meta key listing the on-demand tools a session has loaded (`tools.load`, or by calling one).
 * The runner offers them from the next model call on, for the rest of the session.
 */
export const LOADED_TOOLS_META = 'loadedTools'

/** The tools a session has loaded, from its meta. */
export function loadedToolsOf(meta: Record<string, unknown> | undefined): string[] {
  const v = meta?.[LOADED_TOOLS_META]
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}
