import { DeniedError, type Json, ValidationError } from '@mp/core'
import { type BoundParam, type BoundParams, type DatabaseQuery, fillJson } from '@mp/database'
import { BSON, type Document } from 'mongodb'

export type MongoQuery =
  | { kind: 'find'; collection: string; filter: Document; projection?: Document; sort?: Document; skip?: number; limit?: number }
  | { kind: 'aggregate'; collection: string; pipeline: Document[] }
  | { kind: 'count'; collection: string; filter: Document }
  | { kind: 'distinct'; collection: string; field: string; filter: Document }

const FORM =
  '{ "collection": "orders", "find": { "status": "paid" }, "projection"?, "sort"?, "skip"?, "limit"? }, or with "aggregate": [stages], "count": {filter}, or "distinct": "field" and "filter"?'

/** Stages that write, and operators that run JavaScript on the server. */
const REFUSED = new Set(['$out', '$merge', '$where', '$function', '$accumulator'])

/** Aggregation stages that look at the server or at other people's sessions and queries instead of data. */
const SERVER_STAGES = new Set(['$currentOp', '$listSessions', '$listLocalSessions', '$planCacheStats', '$changeStream'])

function refuse(v: unknown): void {
  if (Array.isArray(v)) v.forEach(refuse)
  else if (v && typeof v === 'object')
    Object.entries(v).forEach(([k, x]) => {
      if (REFUSED.has(k)) throw new DeniedError(`${k} is not allowed: only reads, without server-side JavaScript`)
      if (SERVER_STAGES.has(k)) throw new DeniedError(`${k} is not allowed: only the data of the database`)
      refuse(x)
    })
}

/**
 * A parameter's value for Mongo. A date becomes a Date. Text that starts with `$` is refused: in an aggregation it
 * would name a field instead of being a value.
 */
function mongoValue(p: BoundParam, name: string): unknown {
  const { type, value } = p
  if (value === null) return null
  if ((Array.isArray(value) ? value : [value]).some((v) => typeof v === 'string' && v.startsWith('$')))
    throw new ValidationError(`{{${name}}} can't start with $: MongoDB would read it as a field`)
  return type === 'date' || type === 'datetime' ? { $date: new Date(String(value)).toISOString() } : value
}

const isObject = (v: unknown): v is Document => !!v && typeof v === 'object' && !Array.isArray(v)

function whole(v: unknown, what: string): number | undefined {
  if (v === undefined) return undefined
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new ValidationError(`${what} must be a whole number`)
  return v
}

export function parseQuery(input: DatabaseQuery, params: BoundParams): MongoQuery {
  let raw: unknown = input
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw)
    } catch {
      throw new ValidationError(`the query must be JSON: ${FORM}`)
    }
  }
  if (!isObject(raw)) throw new ValidationError(`the query must be an object: ${FORM}`)
  refuse(raw)
  const filled = fillJson(raw as Json, params, {
    value: mongoValue,
    refuse: (path) =>
      path[0] === 'collection' || path[0] === 'distinct' ? "a placeholder can't name a collection or field" : undefined,
  })
  let q: Document
  try {
    // Extended JSON: { "$date": "…" } and { "$oid": "…" } become dates and ids.
    q = BSON.EJSON.deserialize(filled as Document)
  } catch (err) {
    throw new ValidationError(`could not read the query: ${(err as Error).message}`)
  }
  const { collection } = q
  if (typeof collection !== 'string' || !collection || collection.startsWith('system.'))
    throw new ValidationError(`the query must name a collection: ${FORM}`)
  const known: Record<string, string[]> = {
    find: ['projection', 'sort', 'skip', 'limit'],
    aggregate: [],
    count: [],
    distinct: ['filter'],
  }
  const kinds = Object.keys(known).filter((k) => q[k] !== undefined)
  const kind = kinds[0]
  if (!kind || kinds.length > 1)
    throw new ValidationError(`the query must have one of find, aggregate, count or distinct: ${FORM}`)
  const extra = Object.keys(q).filter((k) => ![kind, 'collection', ...known[kind]!].includes(k))
  if (extra.length) throw new ValidationError(`${extra.join(', ')} can't be used with ${kind}: ${FORM}`)
  const object = (k: string): Document => {
    if (q[k] === undefined) return {}
    if (!isObject(q[k])) throw new ValidationError(`${k} must be an object: ${FORM}`)
    return q[k]
  }
  if (kind === 'aggregate') {
    if (!Array.isArray(q.aggregate) || !q.aggregate.every(isObject))
      throw new ValidationError('aggregate must be a list of stages')
    return { kind, collection, pipeline: q.aggregate }
  }
  if (kind === 'count') return { kind, collection, filter: object('count') }
  if (kind === 'distinct') {
    if (typeof q.distinct !== 'string') throw new ValidationError('distinct must be a field name')
    return { kind, collection, field: q.distinct, filter: object('filter') }
  }
  const [skip, limit] = [whole(q.skip, 'skip'), whole(q.limit, 'limit')]
  return {
    kind: 'find',
    collection,
    filter: object('find'),
    ...(q.projection ? { projection: object('projection') } : {}),
    ...(q.sort ? { sort: object('sort') } : {}),
    ...(skip ? { skip } : {}),
    ...(limit ? { limit } : {}),
  }
}

/** A BSON value as plain JSON: ids and big numbers as text when a number can't hold them, dates as ISO times. */
export function plain(v: unknown): Json {
  if (v === null || v === undefined) return null
  if (typeof v === 'bigint') return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString()
  if (typeof v === 'number') return Number.isFinite(v) ? v : String(v)
  if (typeof v !== 'object') return v as Json
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString()
  if (Array.isArray(v)) return v.map(plain)
  if (v instanceof BSON.Long) return plain(v.toBigInt())
  if (v instanceof BSON.Decimal128) {
    const n = Number(v.toString())
    return String(n) === v.toString() ? n : v.toString()
  }
  if (v instanceof BSON.Double || v instanceof BSON.Int32) return plain(v.valueOf())
  if (v instanceof BSON.UUID || v instanceof BSON.ObjectId) return v.toString()
  if (v instanceof BSON.Binary) return v.sub_type === BSON.Binary.SUBTYPE_UUID ? v.toUUID().toString() : v.toString('base64')
  if ('_bsontype' in v) return String(v)
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]))
}

export function typeOf(v: unknown): string {
  if (v === null || v === undefined) return 'null'
  if (Array.isArray(v)) return 'array'
  if (v instanceof Date) return 'date'
  const bson = (v as { _bsontype?: string })._bsontype
  return bson ? bson.toLowerCase() : typeof v
}
