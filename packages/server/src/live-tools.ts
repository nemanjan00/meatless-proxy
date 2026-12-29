import { type Clock, DeniedError, type Json, type Logger, NotFoundError, newId, ValidationError } from '@mp/core'
import { createRedactor, type SecretStore } from '@mp/secrets'
import type { EffectClass, ToolLists, ToolRegistry } from '@mp/tools'

/** Servers whose reads are people's conversations: never on a page, whoever it is shared with. */
const CONVERSATIONS = ['slack', 'telegram', 'harness']

export interface ToolReaderDeps {
  tools: ToolRegistry
  secrets: SecretStore
  toolListsFor(employeeId: string): Promise<ToolLists>
  /** The tool's effect on this employee's own server, when it differs from the registered one (names can be shared). */
  effectFor(name: string, employeeId: string): EffectClass | undefined
  /** Masks what no output may hold (keys people pasted into messages). */
  redact<T>(x: T): T
  clock: Clock
  logger: Logger
}

/**
 * Calls an MCP server's tool as an employee, outside of any run: for saved queries, which artifacts run while people
 * look (docs/spec.md#live-data). Only what reads: the effect is checked on every call, since an admin may change it.
 * The employee's own lists decide what it may call, its secrets are injected and redacted, as in a run.
 */
export function createToolReader(d: ToolReaderDeps) {
  return async (
    employeeId: string,
    name: string,
    args: Record<string, unknown>,
    opts: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<Json> => {
    const def = d.tools.get(name)?.def
    if (!def) throw new NotFoundError(`tool ${name}`, undefined, { hint: 'Its MCP server may be down or need signing in.' })
    if (def.source !== 'mcp') throw new DeniedError(`${name} can't be a saved query: only the tools of MCP servers can`)
    if (CONVERSATIONS.includes(name.split('.')[1] ?? ''))
      throw new DeniedError(`${name} reads conversations, which don't belong on a page`)
    if (!d.tools.isAllowed(name, await d.toolListsFor(employeeId))) throw new DeniedError(`${name} is not one of your tools`)
    if ((d.effectFor(name, employeeId) ?? def.effect) !== 'read')
      throw new DeniedError(
        `${name} isn't marked as a tool that only reads, so a page can't call it. If it only reads, an admin can mark it Read in the MCP server's tools list.`,
      )
    const secrets = def.secrets?.length ? await d.secrets.resolve(def.secrets, { employeeId, tool: name }) : {}
    const redact = createRedactor(Object.values(secrets))
    const timer = AbortSignal.timeout(opts.timeoutMs)
    const id = newId('call')
    const call = d.tools.execute(name, args, {
      employeeId,
      sessionId: '',
      runId: '',
      callId: id,
      idempotencyKey: id,
      secrets,
      signal: opts.signal ? AbortSignal.any([opts.signal, timer]) : timer,
      timeoutMs: opts.timeoutMs,
      logger: d.logger.child({ tool: name }),
      clock: d.clock,
      emit: () => {},
    })
    // A tool that ignores its signal doesn't hold the caller.
    const late = new Promise<never>((_, reject) => {
      timer.addEventListener('abort', () => reject(new ValidationError(`${name} took longer than ${opts.timeoutMs / 1000} s`)), {
        once: true,
      })
    })
    call.catch(() => {})
    const { output, isError } = await Promise.race([call, late])
    const clean = d.redact(redact(output))
    if (!isError) return clean
    const text = typeof clean === 'string' ? clean : String((clean as { error?: unknown } | null)?.error ?? JSON.stringify(clean))
    throw new ValidationError(text.slice(0, 1000))
  }
}
