import { errorMessage, globMatch, type Json } from '@mp/core'
import type { CellTools, ToolBinding } from '@mp/sandbox'
import { offlineToolError, type NestedTools, type ToolDefinition } from '@mp/tools'

/**
 * Code mode: code.run cells call the session's tools as `tools.<namespace>.<tool>(…)` (Python) or
 * `await tools.<namespace>.<tool>({ … })` (Node), so data goes tool → code → file without passing through the
 * model's context. Each call goes through the runner's own tool-call path (`ToolContext.nested`); this module only
 * decides which tools code may call and how they look there.
 */

/** Tool calls one cell may make, unless the deployment says otherwise (`CODE_MAX_TOOL_CALLS`). */
export const DEFAULT_CODE_MAX_TOOL_CALLS = 200

/**
 * Never callable from code, whatever the cell asks: control flow of the session (sessions.*, which suspend, end,
 * rewind, fork, start or message sessions, or change a session's record), code itself, loading tools, the
 * dashboard assistant's and HR's tools, proposals, and starting procedures. The model calls these directly.
 * `CODE_READS` are the exceptions: lookups in those namespaces that change nothing.
 */
export const CODE_NEVER: readonly string[] = [
  'code.*',
  'sessions.*',
  'tools.*',
  'assistant.*',
  'employees.*',
  'proposals.*',
  'procedures.*',
  'skills.propose_install',
]

/**
 * Read-only tools of the `CODE_NEVER` namespaces that code may call: live, an employee paging through its own
 * sessions from code (to analyse them without filling its context) got an AttributeError. Each sees what a direct
 * call sees (the employee's own sessions; HR's opt-in lookups; its own proposals) and changes nothing.
 * `sessions.restore` only reads from code: with `offset` or `length` (a piece of an entry); putting an offloaded
 * entry back into the history steers the run (`codeRefusal`). Not here, though they only look: `sessions.wait`
 * (suspends the run) and `tools.find` (code has `tools.search` and `tools.describe`).
 */
export const CODE_READS: readonly string[] = [
  'sessions.list',
  'sessions.look_up',
  'sessions.search',
  'sessions.get',
  'sessions.tree',
  'sessions.contents',
  'sessions.restore',
  'employees.list',
  'employees.get',
  'proposals.status',
]

/**
 * Writes to the employee's own filesystem: the point of code mode, so they need no `allowWrites`. env.capture is one:
 * it only reads the session's own environment and writes the pictures and the video into the employee's files.
 */
export const CODE_OWN_FILE_WRITES: readonly string[] = ['fs.write', 'fs.move', 'fs.delete', 'env.capture']

/**
 * How code may call a tool:
 * - `read`: by default. Tools whose effect is `read`, and writes to the employee's own files (`CODE_OWN_FILE_WRITES`).
 * - `write`: only from a cell run with `allowWrites: true`. Everything else that changes things: posting in chat or
 *   Slack, writing docs or memories, tickets, schedules, git, `idempotent` or `non_idempotent` alike (idempotent
 *   means safe to retry, not harmless). MCP tools are `non_idempotent` unless their server's `effects` say `read`.
 * - `never`: `CODE_NEVER`, except `CODE_READS` (`read`).
 */
export function codeAccess(def: ToolDefinition): 'read' | 'write' | 'never' {
  if (CODE_READS.includes(def.name)) return 'read'
  if (CODE_NEVER.some((p) => globMatch(p, def.name))) return 'never'
  if (def.effect === 'read' || CODE_OWN_FILE_WRITES.includes(def.name)) return 'read'
  return 'write'
}

/**
 * Added to the refusal of an MCP tool: live, a server that declared no effects had its read tools refused as writes, and
 * only an admin can say otherwise.
 */
export const MCP_READ_ONLY_NOTE =
  ". MCP tools whose server declares no effect count as writes: if it only reads, an admin can mark it read-only (Settings → MCP servers, the server's tools), and code may then call it without allowWrites"

/** Why code may not call a tool now (with these arguments), or undefined when it may. */
export function codeRefusal(def: ToolDefinition, allowWrites: boolean, args?: unknown): string | undefined {
  const access = codeAccess(def)
  if (access === 'never') return `${def.name} can't be called from code: call it directly`
  if (def.name === 'sessions.restore') {
    const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
    if (a.offset === undefined && a.length === undefined)
      return "sessions.restore from code only reads a piece of an entry (offset and length): putting an offloaded entry back into your history can't be done from code: call it directly"
  }
  if (access === 'write' && !allowWrites)
    return `${def.name} changes things outside your files, so code may call it only in a code.run with allowWrites: true (or call it directly)${def.name.startsWith('mcp.') ? MCP_READ_ONLY_NOTE : ''}`
  return undefined
}

const PY_KEYWORDS = new Set(
  'False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case type'.split(
    ' ',
  ),
)
/** Top-level names `tools` itself uses. */
const RESERVED_TOP = new Set(['search', 'list', 'describe', 'help', 'ToolError'])

/** A name as an identifier for both Python and JavaScript: `clients-db` → `clients_db`, `from` → `from_`, `2fa` → `_2fa`. */
export function identifier(name: string): string {
  let id = name.replace(/[^A-Za-z0-9_]/g, '_')
  if (!id) id = '_'
  if (/^[0-9]/.test(id)) id = `_${id}`
  if (PY_KEYWORDS.has(id)) id = `${id}_`
  return id
}

type Schema = Record<string, unknown>

const typeOf = (s: Schema | undefined): string | undefined => {
  const t = s?.type
  return Array.isArray(t) ? (t.find((x) => x !== 'null') as string | undefined) : (t as string | undefined)
}

const pyType = (s: Schema | undefined) =>
  ({ string: 'str', integer: 'int', number: 'float', boolean: 'bool', array: 'list', object: 'dict' })[typeOf(s) ?? ''] ?? 'Any'

const tsType = (s: Schema | undefined): string => {
  if (Array.isArray(s?.enum) && s.enum.length) return s.enum.map((v) => JSON.stringify(v)).join(' | ')
  const t = typeOf(s)
  if (t === 'string') return 'string'
  if (t === 'integer' || t === 'number') return 'number'
  if (t === 'boolean') return 'boolean'
  if (t === 'array') {
    const item = tsType(s?.items as Schema | undefined)
    return item.includes('|') ? `(${item})[]` : `${item}[]`
  }
  if (t === 'object') return 'object'
  return 'any'
}

const firstLine = (text: string) => {
  const line = text.trim().split('\n')[0] ?? ''
  const sentence = line.match(/^(.{20,}?[.!?])\s/)?.[1] ?? line
  return sentence.length > 160 ? `${sentence.slice(0, 159)}…` : sentence
}

/**
 * The bindings for a set of tools: one per tool, under `tools.<segments>` (each segment of the name as an
 * identifier). An MCP tool, `mcp.<server>.<tool>`, sits under `tools.<server>.<tool>` unless that server's name
 * is taken by a namespace of the harness (`fs`, `chat`…), then under `tools.mcp.<server>.<tool>`. Clashes get a `_`.
 * Every MCP tool also answers to `tools.mcp.<server>.<tool>` (an alias), the form its name suggests.
 */
export function toolBindings(defs: ToolDefinition[]): ToolBinding[] {
  const sorted = [...defs].sort((a, b) => a.name.localeCompare(b.name))
  const harnessTop = new Set(sorted.filter((d) => d.source !== 'mcp').map((d) => identifier(d.name.split('.')[0]!)))
  const taken = new Set<string>()
  const out: ToolBinding[] = []
  for (const def of sorted) {
    let segs = def.name.split('.').map(identifier)
    if (def.source === 'mcp' && segs[0] === 'mcp' && segs.length >= 3 && !harnessTop.has(segs[1]!) && !RESERVED_TOP.has(segs[1]!))
      segs = segs.slice(1)
    if (RESERVED_TOP.has(segs[0]!) || segs[0]!.startsWith('_')) segs[0] = `${segs[0]}_`
    if (segs.length === 1) segs = ['_', ...segs]
    // A leaf can't also be a namespace, and two names may sanitize the same.
    while (taken.has(segs.join('.')) || [...taken].some((t) => t.startsWith(`${segs.join('.')}.`)))
      segs = [...segs.slice(0, -1), `${segs.at(-1)}_`]
    for (let i = 1; i < segs.length; i++) taken.add(`${segs.slice(0, i).join('.')}.`)
    taken.add(segs.join('.'))
    out.push(binding(def, segs))
  }
  // The `tools.mcp.<server>.<tool>` alias of each MCP tool not already bound there, unless a binding has that path.
  const paths = new Set(out.map((b) => b.path.join('.')))
  for (const b of out) {
    const def = sorted.find((d) => d.name === b.name)!
    if (def.source !== 'mcp' || b.path[0] === 'mcp') continue
    const segs = def.name.split('.').map(identifier)
    if (segs[0] !== 'mcp' || segs.length < 3) continue
    const alias = segs.join('.')
    if (paths.has(alias) || [...paths].some((p) => p.startsWith(`${alias}.`) || alias.startsWith(`${p}.`))) continue
    paths.add(alias)
    b.aliases = [segs]
    b.doc += `\nAlso callable as tools.${alias}.`
  }
  return out
}

function binding(def: ToolDefinition, path: string[]): ToolBinding {
  const schema = (def.parameters ?? {}) as Schema
  const props = (schema.properties ?? {}) as Record<string, Schema>
  const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : [])
  const used = new Set<string>()
  const params = Object.entries(props).map(([name, s]) => {
    const py = identifier(name)
    const ok = py === name || (!props[py] && !used.has(py))
    if (ok) used.add(py)
    return { name, ...(ok ? { py } : {}), pytype: pyType(s), ...(required.has(name) ? { required: true } : {}), schema: s }
  })
  // Required arguments first, as Python wants them before ones with defaults (all keyword-only anyway).
  params.sort((a, b) => Number(!!b.required) - Number(!!a.required))
  const call = `tools.${path.join('.')}`
  const pyArgs = params
    .filter((p) => p.py)
    .map((p) => `${p.py}: ${p.pytype}${p.required ? '' : ' = None'}`)
    .concat(params.some((p) => !p.py) ? ['**more'] : [])
  const python = `${call}(${pyArgs.length ? `*, ${pyArgs.join(', ')}` : ''}) -> Any`
  const nodeArgs = params.map(
    (p) => `${/^[A-Za-z_$][\w$]*$/.test(p.name) ? p.name : JSON.stringify(p.name)}${p.required ? '' : '?'}: ${tsType(p.schema)}`,
  )
  const node = `await ${call}(${nodeArgs.length ? `{ ${nodeArgs.join(', ')} }` : ''})`
  const access = codeAccess(def)
  const lines = params.map((p) => {
    const desc = typeof p.schema.description === 'string' ? ` ${p.schema.description}` : ''
    const en = Array.isArray(p.schema.enum) ? ` One of ${p.schema.enum.map((v) => JSON.stringify(v)).join(', ')}.` : ''
    const as = p.py && p.py !== p.name ? ` (Python: ${p.py}=)` : !p.py ? ' (Python: pass a dict)' : ''
    return `  ${p.name} (${tsType(p.schema)}${p.required ? ', required' : ''})${as}:${desc}${en}`
  })
  const doc = [
    def.description.trim() || def.name,
    lines.length ? `Arguments:\n${lines.join('\n')}` : 'No arguments.',
    `Tool: ${def.name}. ${access === 'never' ? 'Not callable from code: call it directly.' : access === 'write' ? 'Changes things: callable only from a code.run with allowWrites: true.' : 'Callable from code.'}`,
  ].join('\n\n')
  return {
    name: def.name,
    path,
    summary: firstLine(def.description || def.name),
    doc,
    python,
    node,
    params: params.map(({ schema: _s, ...p }) => p),
    writes: access === 'write',
    ...(access === 'never' ? { refused: codeRefusal(def, false) } : {}),
  }
}

/** A tool's output as code gets it: JSON text (most MCP tools answer in text) parsed, anything else as it is. */
export function toolValue(output: Json): unknown {
  if (typeof output !== 'string') return output
  const t = output.trim()
  if (!/^[[{"]/.test(t) && !/^-?\d/.test(t) && t !== 'true' && t !== 'false' && t !== 'null') return output
  try {
    return JSON.parse(t)
  } catch {
    return output
  }
}

/** The text of a tool error, for the exception code sees. */
function errorText(output: Json): string {
  if (output && typeof output === 'object' && !Array.isArray(output) && typeof output.error === 'string') return output.error
  return typeof output === 'string' ? output : JSON.stringify(output)
}

export interface CellToolsCount {
  calls: number
  errors: number
}

/**
 * The tools of one cell: the session's tools, and a call that refuses writes unless `allowWrites`, stops at
 * `maxCalls`, and otherwise hands the call to the runner (`nested.call`). The ones code may never call
 * (`CODE_NEVER`) are bound too, marked `refused`: calling one fails with the reason in the cell itself (live, a
 * missing binding surfaced as Python's AttributeError, which told the model nothing), and search leaves them out.
 */
export async function cellTools(
  nested: NestedTools,
  o: { allowWrites: boolean; maxCalls: number },
): Promise<{ tools: CellTools; count: CellToolsCount }> {
  const defs = await nested.available()
  // A tool whose MCP server is offline is bound too, refused with why: live, a cell was told its server's
  // namespace was "not in this session's tools" while the server was down for a minute.
  const offline = ((await nested.offline?.()) ?? []).filter((n) => n.startsWith('mcp.'))
  const stubs: ToolDefinition[] = offline.map((name) => ({
    name,
    description: offlineToolError(name),
    parameters: { type: 'object', properties: {} },
    effect: 'read',
    source: 'mcp',
  }))
  const bindings = toolBindings([...defs, ...stubs]).map((b) =>
    offline.includes(b.name) ? { ...b, refused: offlineToolError(b.name) } : b,
  )
  const count: CellToolsCount = { calls: 0, errors: 0 }
  const tools: CellTools = {
    bindings,
    async call(name, args, signal) {
      if (count.calls >= o.maxCalls) {
        count.errors++
        return {
          ok: false,
          error: `limit: a code.run cell may make at most ${o.maxCalls} tool calls; fetch more per call (bigger pages, one query) or split the work over cells`,
        }
      }
      count.calls++
      try {
        // Code can't put an entry back into the history, so a restore without a piece reads one from the start. Live, a
        // cell called it with only an entry id and failed.
        const a = args as Record<string, unknown> | undefined
        const wholeRestore = name === 'sessions.restore' && !!a && a.offset === undefined && a.length === undefined
        const r = await nested.call(name, wholeRestore ? { ...a, offset: 0 } : args, {
          signal,
          refuse: (def, a) => codeRefusal(def, o.allowWrites, a),
        })
        if (r.isError) {
          count.errors++
          return { ok: false, error: errorText(r.output) }
        }
        return { ok: true, value: toolValue(r.output) }
      } catch (e) {
        count.errors++
        return { ok: false, error: errorMessage(e) }
      }
    },
  }
  return { tools, count }
}
