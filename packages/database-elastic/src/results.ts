import type { Json } from '@mp/core'
import { isObject } from './query.ts'

type Row = Record<string, Json>
type Obj = Record<string, unknown>

/** A search's hits as rows: `_id` (and `_index`, when there are several), then the document's fields. */
export function hitRows(hits: Obj[]): Row[] {
  const several = new Set(hits.map((h) => h._index)).size > 1
  return hits.map((h) => ({
    _id: h._id as Json,
    ...(several ? { _index: h._index as Json } : {}),
    ...((h._source ?? {}) as Row),
    ...((h.fields ?? {}) as Row),
    ...(h.highlight ? { highlight: h.highlight as Json } : {}),
  }))
}

const label = (b: Obj): Json => (b.key_as_string ?? b.key ?? null) as Json

/** A metric's value: one column, or one per part (`stats`, `percentiles`). */
function metricColumns(name: string, agg: Obj): Row {
  if ('value' in agg) return { [name]: (agg.value_as_string ?? agg.value) as Json }
  const parts = isObject(agg.values) ? agg.values : agg
  const scalar = Object.entries(parts).filter(
    ([k, v]) => k !== 'meta' && !k.endsWith('_as_string') && (v === null || typeof v !== 'object'),
  )
  return scalar.length ? Object.fromEntries(scalar.map(([k, v]) => [`${name}.${k}`, v as Json])) : { [name]: agg as Json }
}

const bucketsOf = (agg: Obj): Obj[] | undefined => {
  if (Array.isArray(agg.buckets)) return agg.buckets as Obj[]
  // Named buckets (`filters`, keyed ranges).
  if (isObject(agg.buckets)) return Object.entries(agg.buckets).map(([key, b]) => ({ key, ...(b as Obj) }))
  return undefined
}

/**
 * Aggregations as rows: one per innermost bucket, with a column per level (its key), `count`, and a column per metric.
 * Aggregations side by side give their rows one after the other.
 */
export function aggregationRows(aggs: Obj): Row[] {
  const walk = (level: Obj, parents: Row, count: Row): Row[] => {
    const entries = Object.entries(level).filter((e): e is [string, Obj] => isObject(e[1]))
    const metrics: Row = {}
    const nested: [string, Obj[]][] = []
    const single: [string, Obj][] = []
    for (const [name, agg] of entries) {
      const buckets = bucketsOf(agg)
      if (buckets) nested.push([name, buckets])
      // One bucket without a key (`filter`, `nested`, `global`): its count, and what is inside it.
      else if ('doc_count' in agg) single.push([name, agg])
      else Object.assign(metrics, metricColumns(name, agg))
    }
    const inner = [
      ...single.flatMap(([name, agg]) => walk(agg, { ...parents, ...metrics }, { [`${name}.count`]: agg.doc_count as Json })),
      ...nested.flatMap(([name, buckets]) =>
        buckets.flatMap((b) => {
          const key = isObject(b.key) ? (b.key as Row) : { [name]: label(b) }
          return walk(b, { ...parents, ...metrics, ...key }, { count: b.doc_count as Json })
        }),
      ),
    ]
    return inner.length ? inner : nested.length ? [] : [{ ...parents, ...count, ...metrics }]
  }
  return walk(aggs, {}, {})
}
