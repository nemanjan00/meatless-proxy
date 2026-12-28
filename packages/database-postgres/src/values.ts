import type { Json } from '@mp/core'
import pg from 'pg'

const INT8 = 20
const NUMERIC = 1700
const TIMESTAMP = 1114
const TIMESTAMPTZ = 1184
const FLOATS = [700, 701]
const NATIVE = [16, 21, 23, 26, 114, 3802] // bool, int2, int4, oid, json, jsonb

/** A number when it holds the value exactly (`count(*)`, most sums), else the text, so nothing is rounded silently. */
export function exactNumber(text: string): number | string {
  const n = Number(text)
  if (!Number.isFinite(n)) return text
  if (Number.isInteger(n)) return Number.isSafeInteger(n) ? n : text
  return text.replace(/[^0-9]/g, '').replace(/^0+/, '').length <= 15 ? n : text
}

const iso = (text: string) => {
  const t = text.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00')
  const d = new Date(t)
  return Number.isNaN(d.getTime()) ? text : d.toISOString()
}

const plain = (v: unknown): Json => {
  if (Array.isArray(v)) return v.map(plain)
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString()
  if (Buffer.isBuffer(v)) return `\\x${v.toString('hex')}`
  if (typeof v === 'number' && !Number.isFinite(v)) return String(v)
  return v !== null && typeof v === 'object' ? JSON.stringify(v) : (v as Json)
}

/** Reads a value's text as JSON the model and charts can use: numbers, booleans, ISO times; anything else as its text. */
function parser(oid: number): (text: string) => Json {
  if (oid === INT8 || oid === NUMERIC) return exactNumber
  if (oid === TIMESTAMPTZ) return iso
  if (oid === TIMESTAMP) return (t) => t.replace(' ', 'T')
  if (FLOATS.includes(oid)) return (t) => (Number.isFinite(Number(t)) ? Number(t) : t)
  const standard = pg.types.getTypeParser(oid) as (text: string) => unknown
  if (NATIVE.includes(oid)) return (t) => standard(t) as Json
  return (t) => {
    if (!t.startsWith('{')) return t
    const v = standard(t)
    return Array.isArray(v) ? plain(v) : t
  }
}

export const resultTypes = { getTypeParser: (oid: number) => parser(oid) }

const names = new Map(Object.entries(pg.types.builtins).map(([name, oid]) => [Number(oid), name.toLowerCase()]))
export const typeName = (oid: number): string | undefined => names.get(oid)
