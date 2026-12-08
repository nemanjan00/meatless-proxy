import type { Json } from '@mp/core'
import { ValidationError } from '@mp/core'
import type { AggregateQuery, AggregateRow, Condition, GroupField, RecordQuery, StoredRecord, Where } from './types.ts'

/** Shared query semantics, used by the in-memory store and as the reference for adapters. */
export function normalizeWhere(where: Where | undefined): Condition[] {
  if (!where) return []
  if (Array.isArray(where)) return where
  return Object.entries(where).map(([field, value]) => ({ field, op: 'eq', value }) as Condition)
}

const TOP = new Set(['id', 'key', 'version', 'createdAt', 'updatedAt'])

export function fieldValue(record: StoredRecord<any>, field: string): unknown {
  if (TOP.has(field)) return (record as unknown as Record<string, unknown>)[field]
  let v: unknown = record.data
  for (const part of field.split('.')) {
    if (v === null || typeof v !== 'object') return undefined
    v = (v as Record<string, unknown>)[part]
  }
  return v
}

export function deepMatch(actual: unknown, expected: Json): boolean {
  if (expected === null || typeof expected !== 'object') return actual === expected
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && expected.length === actual.length && expected.every((e, i) => deepMatch(actual[i], e))
  }
  if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) return false
  return Object.entries(expected).every(([k, v]) => deepMatch((actual as Record<string, unknown>)[k], v))
}

function equal(a: unknown, b: Json): boolean {
  if (b !== null && typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b)
  return a === b
}

export function matches(record: StoredRecord<any>, conditions: Condition[]): boolean {
  return conditions.every((c) => {
    const v = fieldValue(record, c.field)
    switch (c.op) {
      case 'eq':
        return equal(v, c.value)
      case 'ne':
        return !equal(v, c.value)
      case 'in':
        return c.value.some((x) => equal(v, x))
      case 'nin':
        return !c.value.some((x) => equal(v, x))
      case 'gt':
        return v !== undefined && v !== null && (v as any) > c.value
      case 'gte':
        return v !== undefined && v !== null && (v as any) >= c.value
      case 'lt':
        return v !== undefined && v !== null && (v as any) < c.value
      case 'lte':
        return v !== undefined && v !== null && (v as any) <= c.value
      case 'contains':
        return Array.isArray(v) && v.some((item) => deepMatch(item, c.value))
      case 'like':
        return typeof v === 'string' && v.toLowerCase().includes(c.value.toLowerCase())
      case 'exists':
        return (v !== undefined && v !== null) === c.value
      default:
        return false
    }
  })
}

export function applyQuery<T>(records: StoredRecord<T>[], q: RecordQuery = {}): { items: StoredRecord<T>[]; total: number } {
  const conds = normalizeWhere(q.where)
  const text = q.text?.toLowerCase()
  let items = records.filter((r) => matches(r, conds) && (!text || JSON.stringify(r.data).toLowerCase().includes(text)))
  const { field = 'createdAt', dir = 'asc' } = q.orderBy ?? {}
  items.sort((a, b) => {
    const av = fieldValue(a, field) as any
    const bv = fieldValue(b, field) as any
    const c =
      av === bv ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : av === undefined ? 1 : bv === undefined ? -1 : av < bv ? -1 : 1
    return dir === 'desc' ? -c : c
  })
  const total = items.length
  const offset = q.offset ?? 0
  items = items.slice(offset, q.limit === undefined ? undefined : offset + q.limit)
  return { items, total }
}

/** Checks a `groupBy` entry: a field name, or `{ field, prefix }` with a positive integer prefix. */
export function groupFieldOf(g: GroupField): { field: string; prefix?: number } {
  if (typeof g === 'string') return { field: g }
  if (!g || typeof g.field !== 'string' || !Number.isInteger(g.prefix) || g.prefix < 1) {
    throw new ValidationError('groupBy entries are a field or { field, prefix } with a positive integer prefix')
  }
  return g
}

const isNull = (v: unknown) => v === undefined || v === null

/** `aggregate` over records already filtered by kind: the reference semantics (adapters compute the same in their query). */
export function aggregateRecords(records: StoredRecord<any>[], q: AggregateQuery = {}): AggregateRow[] {
  const conds = normalizeWhere(q.where)
  const groupBy = (q.groupBy ?? []).map(groupFieldOf)
  const text = q.text?.toLowerCase()
  const groups = new Map<string, { row: AggregateRow; seen: Map<string, Set<string>>; nums: Map<string, number> }>()
  for (const r of records) {
    if (!matches(r, conds)) continue
    if (text && !JSON.stringify(r.data).toLowerCase().includes(text)) continue
    const group = groupBy.map(({ field, prefix }) => {
      const v = fieldValue(r, field)
      if (isNull(v)) return null
      return (prefix && typeof v === 'string' ? v.slice(0, prefix) : v) as Json
    })
    const k = JSON.stringify(group)
    let g = groups.get(k)
    if (!g) {
      const row: AggregateRow = { group: JSON.parse(k), count: 0, sum: {}, max: {}, distinct: {} }
      for (const f of q.sum ?? []) row.sum[f] = 0
      for (const f of q.max ?? []) row.max[f] = null
      for (const f of q.distinct ?? []) row.distinct[f] = 0
      g = { row, seen: new Map((q.distinct ?? []).map((f) => [f, new Set<string>()])), nums: new Map() }
      groups.set(k, g)
    }
    g.row.count++
    for (const f of q.sum ?? []) {
      const v = fieldValue(r, f)
      if (typeof v === 'number') g.row.sum[f]! += v
    }
    for (const f of q.max ?? []) {
      const v = fieldValue(r, f)
      if (typeof v === 'number') {
        const cur = g.nums.get(f)
        if (cur === undefined || v > cur) g.nums.set(f, v)
      } else if (typeof v === 'string' && !g.nums.has(f)) {
        const cur = g.row.max[f]
        if (typeof cur !== 'string' || v > cur) g.row.max[f] = v
      }
    }
    for (const f of q.distinct ?? []) {
      const v = fieldValue(r, f)
      if (!isNull(v)) g.seen.get(f)!.add(JSON.stringify(v))
    }
  }
  return [...groups.values()].map(({ row, seen, nums }) => {
    for (const [f, n] of nums) row.max[f] = n
    for (const [f, s] of seen) row.distinct[f] = s.size
    return row
  })
}

/**
 * What an entry search matches, lowercased: `text` as one substring, or with `allWords` each of its
 * whitespace-separated words (at most 16), all of which must appear.
 */
export function searchWords(text: string, allWords?: boolean): string[] {
  const t = text.toLowerCase()
  if (!allWords) return [t]
  const words = [...new Set(t.split(/\s+/).filter(Boolean))].slice(0, 16)
  return words.length ? words : [t]
}
