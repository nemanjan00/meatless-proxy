import { errorMessage } from '@mp/core'
import { LANGUAGES, type Language, type Sandbox } from '@mp/sandbox'
import type { SessionData } from '@mp/sessions'
import type { ToolContext } from '@mp/tools'
import { DEFAULT_CODE_MAX_TOOL_CALLS, cellTools } from '../code-mode.ts'
import { fail, ok, TOOL_TIMEOUT_GRACE_MS, type Kit } from '../kit.ts'

const ENDED: readonly SessionData['status'][] = ['done', 'abandoned']

export interface CodeToolOptions {
  /** Tool calls one cell may make (code mode). Default `DEFAULT_CODE_MAX_TOOL_CALLS` (200). */
  maxToolCalls?: number
}

export function registerCodeTools(kit: Kit, sandbox: Sandbox, o: CodeToolOptions = {}): void {
  const maxCalls = o.maxToolCalls ?? DEFAULT_CODE_MAX_TOOL_CALLS
  const { defaultMs, maxMs } = sandbox.timeouts
  kit.tool(
    {
      name: 'code.run',
      description:
        "Run Python or Node in your sandbox, like a notebook: variables, imports and functions stay for your next code.run in this session (one kernel per language), and the last expression's value comes back as result. Use it for math, data and charts instead of working things out in your head. " +
        "Your tools are callable from the code as `tools`: Python `rows = tools.fs.read(path='/a.json')`, Node `await tools.fs.read({ path: '/a.json' })` (an MCP tool mcp.<server>.<tool> as tools.<server>.<tool> or tools.mcp.<server>.<tool>); the value is the tool's output (JSON parsed), a failure raises tools.ToolError. tools.search('words') finds tools, tools.describe('name') shows one's arguments. " +
        'For 3+ data calls, joins, aggregation or exporting data to a file, write ONE code.run that calls the tools, saves what people need under /work/files (e.g. /work/files/tmp/out.csv) and returns a short summary, not the rows: tool results inside code never enter your context. ' +
        'Code may call read tools and write your own files; tools that change anything else (posting, docs, tickets, MCP writes) need allowWrites: true, and tools that steer sessions (finish, wait, fork, message…), proposals and HR changes only work called directly; reads such as sessions.list, sessions.search and sessions.get work from code (e.g. to go through many past sessions without filling your context). ' +
        `The working directory is /work/files: your own files (the same ones as fs.*), so read inputs there and save outputs there to keep them (e.g. plt.savefig('chart.png')), then attach them to a chat message or fs.share them. /work/files in code.run is your filesystem root: /work/files/a.txt is /a.txt for fs.* and attachments; files_changed lists both (path and sandboxPath). Files shared with you are under /work/shared/<owner>/… (read-only unless shared for writing); the company's skills are folders under /skills (read-only; never run their scripts here). Python has numpy, pandas (with Excel files and to_markdown), scipy, statsmodels, sympy and matplotlib. No network unless the deployment allows some hosts. ` +
        `A timeout (default ${defaultMs / 1000} s, at most ${maxMs / 1000} s) restarts the kernel and loses its state; fresh: true runs in a throwaway kernel. ` +
        'Long data jobs (several slow searches or many pages): set timeoutMs to fit, and write partial results to a file as you go (append each batch to /work/files/tmp/…), so a timeout loses nothing already fetched.',
      effect: 'non_idempotent',
      // The cell's own timeout ends it; the runner's limit is only a backstop.
      timeoutMs: maxMs + TOOL_TIMEOUT_GRACE_MS,
      params: {
        properties: {
          language: { type: 'string', enum: [...LANGUAGES] },
          code: { type: 'string' },
          timeoutMs: { type: 'number', description: `Default ${defaultMs}, at most ${maxMs}.` },
          fresh: { type: 'boolean', description: 'Run in a new, throwaway kernel instead of this session’s.' },
          allowWrites: {
            type: 'boolean',
            description:
              'Let the code call tools that change things beyond your own files (post, write docs, create tickets). Default false: only reads and fs.* writes.',
          },
        },
        required: ['language', 'code'],
      },
    },
    async (a, ctx) => {
      await kit.ownSession(undefined, ctx)
      // Code mode: the session's tools, through the runner's own tool-call path, for as long as this cell runs.
      const code = ctx.nested ? await cellTools(ctx.nested, { allowWrites: a.allowWrites === true, maxCalls }) : undefined
      const r = await sandbox.run({
        employeeId: ctx.employeeId,
        sessionId: ctx.sessionId,
        language: a.language as Language,
        code: a.code,
        ...(typeof a.timeoutMs === 'number' ? { timeoutMs: a.timeoutMs } : {}),
        ...(a.fresh === true ? { fresh: true } : {}),
        signal: ctx.signal,
        actor: kit.actor(ctx),
        ...(code ? { tools: code.tools } : {}),
        hadCells: () => ranCodeBefore(kit, ctx, a.language as Language),
      })
      const calls = code?.count.calls ?? 0
      const output = {
        ...r,
        ...(calls ? { tool_calls: calls } : {}),
        ...(code?.count.errors ? { tool_errors: code.count.errors } : {}),
      }
      return { output: output as unknown as Record<string, never>, ...(r.error ? { isError: true } : {}) }
    },
  )

  kit.tool(
    {
      name: 'code.reset',
      description:
        "Restart this session's code.run kernel for a language (or both), dropping its variables and imports. Your files stay.",
      effect: 'idempotent',
      params: { properties: { language: { type: 'string', enum: [...LANGUAGES] } } },
    },
    async (a, ctx) => {
      await kit.ownSession(undefined, ctx)
      if (a.language !== undefined && !LANGUAGES.includes(a.language))
        return fail(`language must be one of ${LANGUAGES.join(', ')}`)
      const reset = await sandbox.reset(ctx.sessionId, a.language)
      return ok({ reset, ...(reset.length ? {} : { note: 'there was no running kernel' }) })
    },
  )

  // A finished session's kernels go.
  kit.deps.bus?.subscribe<{ kind: string; id: string }>('record.changed', async (m) => {
    if (m.payload.kind !== 'session' || !sandbox.hasSession(m.payload.id)) return
    const s = await kit.deps.sessions.get(m.payload.id)
    if (!s || ENDED.includes(s.data.status))
      await sandbox
        .endSession(m.payload.id)
        .catch((e) => kit.deps.logger.warn('could not stop kernels', { err: errorMessage(e) }))
  })
}

/** Whether the session's history has an earlier code.run call in `language` (not this one, not a fresh one). */
async function ranCodeBefore(kit: Kit, ctx: ToolContext, language: Language): Promise<boolean> {
  const history = await kit.deps.sessions.runHistory(ctx.runId)
  return history.some((e) => {
    if (e.kind !== 'assistant') return false
    const calls = (e.content as { toolCalls?: { id?: string; name?: string; arguments?: unknown }[] } | null)?.toolCalls ?? []
    return calls.some((c) => {
      if (c.id === ctx.callId || (c.name !== 'code.run' && c.name !== 'code__run')) return false
      try {
        const args = (typeof c.arguments === 'string' ? JSON.parse(c.arguments) : c.arguments) as Record<string, unknown>
        return args?.language === language && args?.fresh !== true
      } catch {
        return false
      }
    })
  })
}
