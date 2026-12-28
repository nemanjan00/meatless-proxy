import { type Json, ValidationError } from '@mp/core'
import type { BoundParam, BoundParams, DatabaseQuery } from './types.ts'

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g
const WHOLE = /^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/

/** The placeholder names in a query, in order of appearance, once each. Keys of objects count too. */
export function placeholdersIn(query: DatabaseQuery): string[] {
  const names = new Set<string>()
  const walk = (v: unknown): void => {
    if (typeof v === 'string') for (const m of v.matchAll(PLACEHOLDER)) names.add(m[1]!)
    else if (Array.isArray(v)) v.forEach(walk)
    else if (v && typeof v === 'object')
      Object.entries(v).forEach(([k, x]) => {
        walk(k)
        walk(x)
      })
  }
  walk(query)
  return [...names]
}

function paramOf(name: string, params: BoundParams): BoundParam {
  if (!Object.hasOwn(params, name)) throw new ValidationError(`the query uses {{${name}}}, which is not one of its parameters`)
  return params[name]!
}

/**
 * Text whose placeholders are replaced by the engine's bound markers (`$1`), and the values in their order. The same
 * name gets the same marker. Values never enter the text.
 */
export function bindText(
  text: string,
  params: BoundParams,
  marker: (n: number) => string,
): { text: string; values: BoundParam['value'][]; names: string[] } {
  const names: string[] = []
  const out = text.replace(PLACEHOLDER, (_, name: string) => {
    paramOf(name, params)
    if (!names.includes(name)) names.push(name)
    return marker(names.indexOf(name) + 1)
  })
  return { text: out, values: names.map((n) => params[n]!.value), names }
}

/** Text with the values written into it: only where the text is one argument of a protocol that keeps arguments apart. */
export function fillArgument(text: string, params: BoundParams): string {
  return text.replace(PLACEHOLDER, (_, name: string) => {
    const { value } = paramOf(name, params)
    if (value === null) throw new ValidationError(`{{${name}}} needs a value here`)
    if (Array.isArray(value)) throw new ValidationError(`{{${name}}} is a list: it can't be part of one argument`)
    return String(value)
  })
}

/**
 * A JSON query with its placeholders replaced. A placeholder is a whole value, and stays a value: it can't be a key or
 * part of a string, so an argument can't add an operator. `refuse` names places where none may be (a script's source).
 */
export function fillJson(
  query: Json,
  params: BoundParams,
  opts: { value?: (p: BoundParam, name: string) => unknown; refuse?: (path: string[]) => string | undefined } = {},
): unknown {
  const walk = (v: unknown, path: string[]): unknown => {
    if (typeof v === 'string') {
      const used = placeholdersIn(v)
      if (!used.length) return v
      const why = opts.refuse?.(path)
      if (why) throw new ValidationError(why)
      const whole = WHOLE.exec(v)
      if (!whole) throw new ValidationError(`{{${used[0]}}} must be the whole value, not part of ${JSON.stringify(v)}`)
      const p = paramOf(whole[1]!, params)
      return opts.value ? opts.value(p, whole[1]!) : p.value
    }
    if (Array.isArray(v)) return v.map((x, i) => walk(x, [...path, String(i)]))
    if (v && typeof v === 'object')
      return Object.fromEntries(
        Object.entries(v).map(([k, x]) => {
          if (placeholdersIn(k).length) throw new ValidationError(`a placeholder can't be a field name: ${JSON.stringify(k)}`)
          return [k, walk(x, [...path, k])]
        }),
      )
    return v
  }
  return walk(query, [])
}
