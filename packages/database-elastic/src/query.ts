import { type Json, ValidationError } from '@mp/core'
import { type BoundParams, bindText, type DatabaseQuery, fillJson } from '@mp/database'

type Obj = Record<string, unknown>
export type ElasticQuery = { kind: 'search'; index: string; body: Obj } | { kind: 'esql'; query: string; params: unknown[] }

const FORM =
  '{ "index": "orders-*", "body": { "query": …, "aggs": …, "size": … } } for a search, or { "esql": "FROM orders | …" }'

export const isObject = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)

/** The keys under which text is code (Painless), where an argument may only be one of its `params`. */
const SCRIPT_KEYS = [
  'script',
  'script_fields',
  'runtime_mappings',
  'init_script',
  'map_script',
  'combine_script',
  'reduce_script',
]

const refuseInScripts = (path: string[]) => {
  const at = path.findIndex((k) => SCRIPT_KEYS.includes(k))
  return at >= 0 && !path.slice(at).includes('params')
    ? 'a placeholder can’t be part of a script: pass it in the script’s params'
    : undefined
}

export function parseQuery(input: DatabaseQuery, params: BoundParams, maxRows: number): ElasticQuery {
  let raw: unknown = input
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw)
    } catch {
      throw new ValidationError(`the query must be JSON: ${FORM}`)
    }
  }
  if (!isObject(raw)) throw new ValidationError(`the query must be an object: ${FORM}`)
  const extra = Object.keys(raw).filter((k) => !['index', 'body', 'esql'].includes(k))
  if (extra.length || (raw.esql !== undefined) === (raw.index !== undefined))
    throw new ValidationError(`the query must be ${FORM}${extra.length ? ` (not ${extra.join(', ')})` : ''}`)
  if (raw.esql !== undefined) {
    if (typeof raw.esql !== 'string' || raw.body !== undefined)
      throw new ValidationError('esql must be the text of one ES|QL query')
    const { text, names } = bindText(raw.esql, params, (n) => `?p${n}`)
    return { kind: 'esql', query: text, params: names.map((name, i) => ({ [`p${i + 1}`]: params[name]!.value })) }
  }
  const { index } = raw
  // An index is a name or a pattern; `_all` and paths would reach other APIs.
  if (typeof index !== 'string' || !/^[^\s_/\\?#{}"<>|][^\s/\\?#{}"<>|]*$/.test(index))
    throw new ValidationError(`index must be an index name or pattern: ${FORM}`)
  if (raw.body !== undefined && !isObject(raw.body)) throw new ValidationError(`body must be an object: ${FORM}`)
  const body = fillJson((raw.body ?? {}) as Json, params, { refuse: refuseInScripts }) as Obj
  const size = body.size === undefined ? (body.aggs || body.aggregations ? 0 : maxRows + 1) : Number(body.size)
  if (!Number.isInteger(size) || size < 0) throw new ValidationError('size must be a whole number')
  return { kind: 'search', index, body: { ...body, size: Math.min(size, maxRows + 1) } }
}
