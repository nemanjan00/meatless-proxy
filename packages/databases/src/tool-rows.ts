import { type Json, ValidationError } from '@mp/core'
import { type BoundParams, fillJson, type QueryLimits, type QueryResult, tableOf } from '@mp/database'

/**
 * Queries that read through a tool (an MCP server's) instead of a database: the tool's arguments, with placeholders as
 * whole values, and its JSON answer as a table.
 */

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)

/** Columns of a table made from an answer, and how deep nested objects become columns (`customer.email`). */
const MAX_COLUMNS = 200
const DEPTH = 4

/** The tool's arguments with their values. An optional parameter without a value leaves its argument out. */
export function toolArguments(query: Json, params: BoundParams): Obj {
  if (!isObj(query)) throw new ValidationError("a tool's query is its arguments: an object")
  const missing = Symbol('missing')
  const filled = fillJson(query as Json, params, { value: (p) => (p.value === null ? missing : p.value) })
  const clean = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.filter((x) => x !== missing).map(clean)
    if (!isObj(v)) return v
    return Object.fromEntries(
      Object.entries(v)
        .filter(([, x]) => x !== missing)
        .map(([k, x]) => [k, clean(x)]),
    )
  }
  return clean(filled) as Obj
}

/** An answer as JSON. Tools answer with text, which must then be JSON. */
function parsed(output: Json): unknown {
  if (typeof output !== 'string') return output
  try {
    return JSON.parse(output)
  } catch {
    throw new ValidationError(
      `the tool answers with text, not JSON, so there are no rows to read. It begins: ${JSON.stringify(output.slice(0, 200))}`,
    )
  }
}

/** Where rows can be found, for errors: the paths of lists in an answer. */
function listPaths(v: unknown, path = '', depth = 0): string[] {
  if (Array.isArray(v)) return [path || '(the answer itself)']
  if (!isObj(v) || depth > 3) return []
  return Object.entries(v).flatMap(([k, x]) => listPaths(x, path ? `${path}.${k}` : k, depth + 1))
}

/** The list of rows in an answer: at `path` (`data.items`), else the answer itself or the only list in it. */
function rowsAt(answer: unknown, path: string | undefined): unknown[] {
  const lists = listPaths(answer)
  const hint = lists.length ? `lists in the answer: ${lists.slice(0, 10).join(', ')}` : 'the answer has no list'
  if (path) {
    const at = path.split('.').reduce<unknown>((v, k) => (isObj(v) && Object.hasOwn(v, k) ? v[k] : undefined), answer)
    if (Array.isArray(at)) return at
    if (isObj(at)) return [at]
    throw new ValidationError(`there are no rows at ${path}: ${hint}`)
  }
  if (Array.isArray(answer)) return answer
  if (!isObj(answer)) return [answer]
  if (lists.length > 1) throw new ValidationError(`say in rows where the rows are: ${hint}`)
  return lists.length ? rowsAt(answer, lists[0]) : [answer]
}

/** One row as columns: nested objects by their path, lists as they are. */
function flat(row: unknown): Record<string, Json> {
  if (!isObj(row)) return { value: row as Json }
  const out: Record<string, Json> = {}
  const visit = (o: Obj, prefix: string, depth: number) => {
    for (const [k, v] of Object.entries(o)) {
      if (isObj(v) && depth < DEPTH) visit(v, `${prefix}${k}.`, depth + 1)
      else out[`${prefix}${k}`] = v as Json
    }
  }
  visit(row, '', 1)
  return out
}

/** A tool's answer as a table. */
export function toolTable(
  output: Json,
  rows: string | undefined,
  limits: Pick<QueryLimits, 'maxRows' | 'maxBytes'>,
): QueryResult {
  const table = tableOf(rowsAt(parsed(output), rows).map(flat), limits)
  if (table.columns.length > MAX_COLUMNS)
    throw new ValidationError(
      `the rows have ${table.columns.length} fields: ask the tool for fewer, or give rows a narrower path`,
    )
  return table
}
