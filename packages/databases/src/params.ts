import { type Json, ValidationError } from '@mp/core'
import { type BoundParam, type BoundParams, type DatabaseQuery, PARAM_TYPES, type ParamType, placeholdersIn } from '@mp/database'
import type { QueryParam } from './schema.ts'

const MAX_PARAMS = 30
const MAX_LIST = 1000
const MAX_TEXT = 10_000
const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 }

/** `now`, `now-7d`, `now+1h`: a time relative to `now` (minutes, hours, days, weeks), or undefined for anything else. */
function relativeTime(text: string, now: number): number | undefined {
  const m = /^now(?:([+-])(\d{1,6})([mhdw]))?$/.exec(text)
  if (!m) return undefined
  return now + (m[1] ? (m[1] === '-' ? -1 : 1) * Number(m[2]) * UNIT_MS[m[3]!]! : 0)
}

type Scalar = string | number | boolean

/** One value as its type, or undefined when it isn't one. Numbers and booleans may come as text (from a form or a URL). */
function scalar(type: ParamType, v: unknown, now: number): Scalar | undefined {
  switch (type) {
    case 'string':
      return typeof v === 'string' && v.length <= MAX_TEXT ? v : typeof v === 'number' ? String(v) : undefined
    case 'number':
    case 'integer': {
      const n = typeof v === 'string' && v.trim() ? Number(v) : v
      return typeof n === 'number' && Number.isFinite(n) && (type === 'number' || Number.isSafeInteger(n)) ? n : undefined
    }
    case 'boolean':
      return typeof v === 'boolean' ? v : v === 'true' ? true : v === 'false' ? false : undefined
    case 'date':
    case 'datetime': {
      if (typeof v !== 'string') return undefined
      const at = relativeTime(v, now) ?? (/^\d{4}-\d\d-\d\d([T ]\d\d:\d\d.*)?$/.test(v) ? Date.parse(v) : Number.NaN)
      if (Number.isNaN(at) || Math.abs(at) > 8.64e15) return undefined
      const iso = new Date(at).toISOString()
      return type === 'date' ? iso.slice(0, 10) : iso
    }
    default:
      return undefined
  }
}

function checkedValue(p: QueryParam, given: unknown, now: number): BoundParam['value'] {
  const bad = (): never => {
    const example =
      p.type === 'date' ? ' (2026-01-31, or now-7d)' : p.type === 'datetime' ? ' (2026-01-31T10:00:00Z, or now-24h)' : ''
    throw new ValidationError(`${p.name} must be a ${p.type}${example}`)
  }
  const one = (type: ParamType, v: unknown) => {
    const x = scalar(type, v, now) ?? bad()
    if (p.options && !p.options.includes(x as string | number))
      throw new ValidationError(`${p.name} must be one of ${p.options.join(', ')}`)
    return x
  }
  if (!p.type.endsWith('[]')) return one(p.type, given)
  const list = Array.isArray(given) ? given : [given]
  if (list.length > MAX_LIST) throw new ValidationError(`${p.name} takes at most ${MAX_LIST} values`)
  return list.map((v) => one(p.type.slice(0, -2) as ParamType, v)) as string[] | number[]
}

/** The arguments of a run, checked against the query's parameters, with the defaults filled in. */
export function bindArgs(params: QueryParam[], args: Record<string, unknown>, now: number): BoundParams {
  const unknown = Object.keys(args).filter((k) => !params.some((p) => p.name === k))
  if (unknown.length)
    throw new ValidationError(
      `the query has no parameter ${unknown.join(', ')}${params.length ? `; it takes ${params.map((p) => p.name).join(', ')}` : ''}`,
    )
  return Object.fromEntries(
    params.map((p) => {
      const given = Object.hasOwn(args, p.name) ? args[p.name] : undefined
      const v = given ?? p.default
      if (v === undefined || v === null) {
        if (!p.optional) throw new ValidationError(`${p.name} is required (${p.type})`)
        return [p.name, { type: p.type, value: null }]
      }
      return [p.name, { type: p.type, value: checkedValue(p, v, now) }]
    }),
  )
}

/** Checks the parameters of a query to save: each well formed, used, and every placeholder declared. */
export function checkParams(input: unknown, query: DatabaseQuery, now: number): QueryParam[] {
  const list = input ?? []
  if (!Array.isArray(list) || list.length > MAX_PARAMS)
    throw new ValidationError(`params must be a list of at most ${MAX_PARAMS}`)
  const params = list.map((raw: unknown): QueryParam => {
    const p = (raw ?? {}) as Record<string, unknown>
    const { name, type, description, options } = p
    if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name))
      throw new ValidationError('every parameter needs a name of letters, digits and _')
    if (!PARAM_TYPES.includes(type as ParamType))
      throw new ValidationError(`${name}: type must be one of ${PARAM_TYPES.join(', ')}`)
    const extra = Object.keys(p).filter((k) => !['name', 'type', 'description', 'default', 'options', 'optional'].includes(k))
    if (extra.length) throw new ValidationError(`${name}: ${extra.join(', ')} is not something a parameter has`)
    if (
      options !== undefined &&
      (!Array.isArray(options) || !options.length || options.some((o) => typeof o !== 'string' && typeof o !== 'number'))
    )
      throw new ValidationError(`${name}: options must be a list of texts or numbers`)
    const out: QueryParam = {
      name,
      type: type as ParamType,
      ...(typeof description === 'string' && description ? { description } : {}),
      ...(options ? { options: options as (string | number)[] } : {}),
      ...(p.optional === true ? { optional: true } : {}),
    }
    if (p.default === undefined || p.default === null) return out
    // Checked now, kept as written: `now-7d` stays relative.
    checkedValue(out, p.default, now)
    return { ...out, default: p.default as NonNullable<QueryParam['default']> }
  })
  const names = params.map((p) => p.name)
  const twice = names.find((n, i) => names.indexOf(n) !== i)
  if (twice) throw new ValidationError(`the parameter ${twice} is there twice`)
  const used = placeholdersIn(query)
  const undeclared = used.filter((n) => !names.includes(n))
  if (undeclared.length) throw new ValidationError(`the query uses {{${undeclared[0]}}}: add it to params`)
  const unused = names.filter((n) => !used.includes(n))
  if (unused.length)
    throw new ValidationError(`the query doesn't use the parameter ${unused[0]}: write {{${unused[0]}}} where it goes`)
  return params
}

/** The values a run used, as shown with its result. */
export const argsOf = (bound: BoundParams): Record<string, Json> =>
  Object.fromEntries(Object.entries(bound).map(([k, p]) => [k, p.value]))
