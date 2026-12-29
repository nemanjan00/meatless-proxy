import type { ArtifactCapabilities, ArtifactCollectionRule, ArtifactFormField } from '@mp/api'
import { ValidationError } from '@mp/core'

export type { ArtifactCapabilities, ArtifactCollectionRule, ArtifactFormField, ArtifactRpc } from '@mp/api'
export { ARTIFACT_RUNTIME_LIMITS } from '@mp/api'

/** A collection's name: a letter or digit, then letters, digits, `_`, `-` and `.`; at most 64. `_…` is the harness's. */
export const COLLECTION_RE = /^[A-Za-z0-9][\w.-]{0,63}$/
/** A document id, a viewer store key: at most 128 characters, no control characters or `/`. */
export const DOC_ID_RE = /^[\w.:@+-]{1,128}$/
/** A field name of a form or schema, and of `where`/`orderBy` paths (dot-separated). */
export const FIELD_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/

const FIELD_TYPES: readonly ArtifactFormField['type'][] = [
  'text',
  'textarea',
  'email',
  'url',
  'number',
  'date',
  'select',
  'multiselect',
  'checkbox',
  'rating',
]

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** How a list of fields is written, for errors that reject one. */
export const FIELDS_FORMAT = `a non-empty list of fields [{ name, type, label?, required?, options? }] (not JSON Schema), e.g. [{ "name": "title", "type": "text", "required": true }, { "name": "votes", "type": "number" }]; type is one of ${FIELD_TYPES.join(', ')}`

/** A JSON Schema property's type as a field type, or null when it has no field type. */
function fieldTypeOf(p: Record<string, unknown>): ArtifactFormField['type'] | null {
  const items = isObj(p.items) ? p.items : {}
  if (p.type === 'array') return Array.isArray(items.enum) ? 'multiselect' : null
  if (Array.isArray(p.enum)) return 'select'
  if (p.type === 'number' || p.type === 'integer') return 'number'
  if (p.type === 'boolean') return 'checkbox'
  if (p.type === 'string' || p.type === undefined) {
    if (p.format === 'email') return 'email'
    if (p.format === 'uri' || p.format === 'url') return 'url'
    if (p.format === 'date' || p.format === 'date-time') return 'date'
    return 'text'
  }
  return null
}

/**
 * A simple JSON Schema object (`{ type: 'object', properties, required? }`), which models write by habit, as a list of
 * fields: strings (email, uri and date formats), numbers, booleans, enums and arrays of an enum. Anything else (nested
 * objects, arrays of objects) has no field type, and is refused with the format to use.
 */
function fieldsFromJsonSchema(raw: Record<string, unknown>, where: string): unknown[] {
  if (!isObj(raw.properties) || !Object.keys(raw.properties).length) throw new ValidationError(`${where} is ${FIELDS_FORMAT}`)
  const required = new Set(Array.isArray(raw.required) ? raw.required.map(String) : [])
  return Object.entries(raw.properties).map(([name, p]) => {
    const prop = isObj(p) ? p : {}
    const type = fieldTypeOf(prop)
    if (!type)
      throw new ValidationError(
        `${where}.${name}: ${JSON.stringify(prop.type ?? null)} has no field type; ${where} is ${FIELDS_FORMAT}`,
      )
    const options =
      type === 'select' ? prop.enum : type === 'multiselect' ? (prop.items as Record<string, unknown>).enum : undefined
    return {
      name,
      type,
      ...(typeof prop.title === 'string' ? { label: prop.title } : {}),
      ...(typeof prop.description === 'string' ? { help: prop.description } : {}),
      ...(required.has(name) ? { required: true } : {}),
      ...(options ? { options } : {}),
      ...(typeof prop.minimum === 'number' ? { min: prop.minimum } : {}),
      ...(typeof prop.maximum === 'number' ? { max: prop.maximum } : {}),
    }
  })
}

/**
 * Checks and cleans a list of form fields (a form, or a collection's schema). A simple JSON Schema object is taken
 * too, and turned into fields.
 */
export function normalizeFields(input: unknown, where = 'fields'): ArtifactFormField[] {
  const raw =
    isObj(input) && (input.properties !== undefined || input.type === 'object') ? fieldsFromJsonSchema(input, where) : input
  if (!Array.isArray(raw) || !raw.length) throw new ValidationError(`${where} is ${FIELDS_FORMAT}`)
  if (raw.length > 100) throw new ValidationError(`${where} has at most 100 fields`)
  const seen = new Set<string>()
  return raw.map((f, i) => {
    if (!isObj(f))
      throw new ValidationError(`${where}[${i}] is an object { name, type, label?, required?, … }: ${where} is ${FIELDS_FORMAT}`)
    const name = String(f.name ?? '')
    if (!FIELD_RE.test(name))
      throw new ValidationError(`${where}[${i}].name "${name}" must start with a letter, then letters, digits or _`)
    if (seen.has(name)) throw new ValidationError(`${where} has two fields named ${name}`)
    seen.add(name)
    const type = (f.type ?? 'text') as ArtifactFormField['type']
    if (!FIELD_TYPES.includes(type)) throw new ValidationError(`${where}.${name}: type is one of ${FIELD_TYPES.join(', ')}`)
    const out: ArtifactFormField = { name, type }
    if (f.label !== undefined) out.label = String(f.label).slice(0, 300)
    if (f.required === true) out.required = true
    if (f.placeholder !== undefined) out.placeholder = String(f.placeholder).slice(0, 200)
    if (f.help !== undefined) out.help = String(f.help).slice(0, 500)
    if (type === 'select' || type === 'multiselect') {
      if (!Array.isArray(f.options) || !f.options.length)
        throw new ValidationError(`${where}.${name}: a ${type} needs options (a list of strings)`)
      out.options = f.options.map((o) => String(o).slice(0, 200)).slice(0, 200)
    }
    for (const k of ['min', 'max'] as const)
      if (f[k] !== undefined) {
        const n = Number(f[k])
        if (!Number.isFinite(n)) throw new ValidationError(`${where}.${name}: ${k} must be a number`)
        out[k] = n
      }
    return out
  })
}

/** Checks the capabilities an artifact declares at publishing, and fills in what they mean. */
export function normalizeCapabilities(raw: unknown): ArtifactCapabilities | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isObj(raw)) throw new ValidationError('capabilities is an object, e.g. { db: {}, viewer: {} }')
  // `query` names saved queries: bound at publishing (live.ts), not here.
  const known = ['db', 'viewer', 'files', 'ask', 'board', 'query']
  for (const k of Object.keys(raw))
    if (!known.includes(k)) throw new ValidationError(`unknown capability ${k}: one of ${known.join(', ')}`)
  const out: ArtifactCapabilities = {}
  const flag = (v: unknown) => v === true || isObj(v)
  if (raw.db !== undefined && raw.db !== false) {
    if (!flag(raw.db)) throw new ValidationError('capabilities.db is {} or { notify?, collections? }')
    const db = isObj(raw.db) ? raw.db : {}
    const d: NonNullable<ArtifactCapabilities['db']> = {}
    if (db.notify === true) d.notify = true
    if (db.collections !== undefined) {
      if (!isObj(db.collections)) throw new ValidationError('capabilities.db.collections maps a collection to its rule')
      const cols: Record<string, ArtifactCollectionRule> = {}
      for (const [name, r] of Object.entries(db.collections)) {
        if (!COLLECTION_RE.test(name)) throw new ValidationError(`collection name "${name}": letters, digits, _ . -; at most 64`)
        if (!isObj(r)) throw new ValidationError(`capabilities.db.collections.${name} is a rule object`)
        const rule: ArtifactCollectionRule = {}
        if (r.schema !== undefined) rule.schema = normalizeFields(r.schema, `collections.${name}.schema`)
        if (r.perViewer === true) rule.perViewer = true
        if (r.visibility === 'own') rule.visibility = 'own'
        else if (r.visibility !== undefined && r.visibility !== 'all')
          throw new ValidationError(`collections.${name}.visibility is all or own`)
        if (r.readOnly === true) rule.readOnly = true
        if (r.public === true) {
          if (!rule.schema) throw new ValidationError(`collections.${name}: public submissions need a schema`)
          rule.public = true
        }
        if (r.notify === true) rule.notify = true
        else if (r.notify === false) rule.notify = false
        cols[name] = rule
      }
      d.collections = cols
    }
    out.db = d
  }
  if (raw.viewer !== undefined && raw.viewer !== false) {
    if (!flag(raw.viewer)) throw new ValidationError('capabilities.viewer is {}')
    out.viewer = {}
  }
  if (raw.files !== undefined && raw.files !== false) {
    if (!flag(raw.files)) throw new ValidationError('capabilities.files is {} or { maxBytes?, types?, notify? }')
    const f = isObj(raw.files) ? raw.files : {}
    const files: NonNullable<ArtifactCapabilities['files']> = {}
    if (f.maxBytes !== undefined) {
      const n = Number(f.maxBytes)
      if (!Number.isInteger(n) || n < 1) throw new ValidationError('capabilities.files.maxBytes is a positive integer')
      files.maxBytes = n
    }
    if (f.types !== undefined) {
      if (!Array.isArray(f.types) || f.types.some((t) => typeof t !== 'string'))
        throw new ValidationError('capabilities.files.types is a list like ["image/*", "application/pdf", ".csv"]')
      files.types = (f.types as string[]).slice(0, 50)
    }
    if (f.notify === true) files.notify = true
    out.files = files
  }
  if (raw.ask !== undefined && raw.ask !== false) {
    if (!flag(raw.ask)) throw new ValidationError('capabilities.ask is {}')
    out.ask = {}
  }
  if (raw.board !== undefined && raw.board !== false) {
    if (!flag(raw.board)) throw new ValidationError("capabilities.board is {} or { editors: 'everyone' | 'managers' }")
    const b = isObj(raw.board) ? raw.board : {}
    if (b.editors !== undefined && b.editors !== 'everyone' && b.editors !== 'managers')
      throw new ValidationError('capabilities.board.editors is everyone or managers')
    out.board = b.editors === 'managers' ? { editors: 'managers' } : {}
  }
  return Object.keys(out).length ? out : undefined
}

/** Two declarations merged (a template's own and the employee's): the employee's rules win per collection. */
export function mergeCapabilities(
  a: ArtifactCapabilities | undefined,
  b: ArtifactCapabilities | undefined,
): ArtifactCapabilities | undefined {
  if (!a) return b
  if (!b) return a
  const out: ArtifactCapabilities = { ...a, ...b }
  if (a.db || b.db)
    out.db = {
      ...a.db,
      ...b.db,
      ...(a.db?.collections || b.db?.collections ? { collections: { ...a.db?.collections, ...b.db?.collections } } : {}),
    }
  if (a.query || b.query) out.query = { ...a.query, ...b.query }
  return out
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/

/**
 * A document checked against a schema, on the server: required fields present, types right, options from the list,
 * numbers in range, unknown keys refused. `partial` (an update) checks only the keys given. Returns the cleaned value.
 */
export function checkAgainstSchema(
  fields: ArtifactFormField[],
  value: Record<string, unknown>,
  opts: { partial?: boolean } = {},
): Record<string, unknown> {
  const byName = new Map(fields.map((f) => [f.name, f]))
  for (const k of Object.keys(value))
    if (!byName.has(k)) throw new ValidationError(`${k} is not a field of this form (${fields.map((f) => f.name).join(', ')})`)
  const out: Record<string, unknown> = {}
  for (const f of fields) {
    const label = f.label ?? f.name
    const has = Object.hasOwn(value, f.name)
    const v = value[f.name]
    const empty = v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)
    if (empty) {
      if (f.required && (!opts.partial || has) && f.type !== 'checkbox') throw new ValidationError(`${label} is required`)
      if (f.required && f.type === 'checkbox' && (!opts.partial || has)) throw new ValidationError(`${label} must be checked`)
      if (has) out[f.name] = f.type === 'multiselect' ? [] : f.type === 'checkbox' ? false : null
      continue
    }
    switch (f.type) {
      case 'text':
      case 'textarea':
      case 'email':
      case 'url': {
        if (typeof v !== 'string') throw new ValidationError(`${label} must be text`)
        const max = f.max ?? (f.type === 'textarea' ? 10_000 : 1000)
        if (v.length > max) throw new ValidationError(`${label} is at most ${max} characters`)
        if (f.min !== undefined && v.length < f.min) throw new ValidationError(`${label} is at least ${f.min} characters`)
        if (f.type === 'email' && !EMAIL_RE.test(v)) throw new ValidationError(`${label} must be an email address`)
        if (f.type === 'url' && !/^https?:\/\/\S+$/i.test(v)) throw new ValidationError(`${label} must be an http(s) link`)
        out[f.name] = v
        break
      }
      case 'number':
      case 'rating': {
        const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : Number.NaN
        if (!Number.isFinite(n)) throw new ValidationError(`${label} must be a number`)
        const min = f.min ?? (f.type === 'rating' ? 1 : undefined)
        const max = f.max ?? (f.type === 'rating' ? 5 : undefined)
        if (f.type === 'rating' && !Number.isInteger(n)) throw new ValidationError(`${label} must be a whole number`)
        if (min !== undefined && n < min) throw new ValidationError(`${label} is at least ${min}`)
        if (max !== undefined && n > max) throw new ValidationError(`${label} is at most ${max}`)
        out[f.name] = n
        break
      }
      case 'date':
        if (typeof v !== 'string' || !DATE_RE.test(v) || Number.isNaN(Date.parse(v)))
          throw new ValidationError(`${label} must be a date (YYYY-MM-DD)`)
        out[f.name] = v
        break
      case 'select':
        if (typeof v !== 'string' || !f.options?.includes(v))
          throw new ValidationError(`${label} must be one of ${f.options?.join(', ')}`)
        out[f.name] = v
        break
      case 'multiselect':
        if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !f.options?.includes(x)))
          throw new ValidationError(`${label} must be a list of ${f.options?.join(', ')}`)
        out[f.name] = [...new Set(v as string[])]
        break
      case 'checkbox':
        if (typeof v !== 'boolean') throw new ValidationError(`${label} must be true or false`)
        if (f.required && !v) throw new ValidationError(`${label} must be checked`)
        out[f.name] = v
        break
    }
  }
  return out
}
