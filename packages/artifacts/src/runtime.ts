import { randomBytes } from 'node:crypto'
import type {
  ArtifactAsk,
  ArtifactAuthor,
  ArtifactCapabilities,
  ArtifactCollectionRule,
  ArtifactDoc,
  ArtifactHello,
  ArtifactRpc,
  ArtifactUpload,
} from '@mp/api'
import {
  ConflictError,
  DeniedError,
  LimitError,
  NotFoundError,
  ValidationError,
  isMpError,
  newId,
  systemClock,
  type Clock,
  type EventBus,
  type KindSchema,
} from '@mp/core'
import { type FileStorage, sha256Hex } from '@mp/files'
import type { Records } from '@mp/records'
import type { Actor, Condition, Ref, StoredRecord } from '@mp/store'
import { ARTIFACT_RUNTIME_LIMITS, COLLECTION_RE, DOC_ID_RE, FIELD_RE, checkAgainstSchema } from './capabilities.ts'
import { type LiveData, requireBinding } from './live.ts'
import type { Artifact, ArtifactVersionData } from './schema.ts'
import type { BoardHub } from './whiteboard/hub.ts'

/**
 * The artifact runtime (docs/spec.md#artifact-runtime): what a page declared at publishing (`capabilities`) and
 * may use while people view it, kept per artifact as records:
 *
 * - `artifact_doc`: a document of the artifact's database (`db`: a collection and an id) or of one viewer's own store
 *   (`viewer`). Its record version is the document's version, so `ifVersion` is compare-and-swap. Every write keeps who
 *   made it (`createdBy`, `updatedBy`, and the record's revisions).
 * - `artifact_upload`: a file a viewer uploaded (`files`); the bytes are on the files volume next to the versions.
 * - `artifact_ask`: a question the page asked the employee (`ask`), and its answer.
 *
 * Callers are viewers (people it is shared with, checked by the caller), the employee that published it, and, for
 * collections that allow it, anyone with an approved public link. Viewers get only what was declared, within limits;
 * the employee may do everything. What viewers write is untrusted: for the employee it is information, not
 * instructions.
 */

export const ARTIFACT_RUNTIME_TOPIC = 'artifact.runtime'

/** The owner on the files volume of every artifact's bytes (as in artifacts.ts). */
const OWNER = 'artifacts'

/** Who is calling. `manager`: admins and the person it was made for (they see who wrote what). */
export type RuntimeCaller =
  | { kind: 'contact'; id: string; name?: string; manager?: boolean }
  | { kind: 'employee'; id: string; name?: string }
  | { kind: 'public'; id: string }

/** Published on the bus after a write, for the server to wake the publishing session (`notify`). */
export interface RuntimeChange {
  artifactId: string
  ownerEmployeeId: string
  /** `db.created`, `db.updated`, `db.deleted`, `files.uploaded`, `ask.created`. */
  type: string
  collection?: string
  docId?: string
  uploadId?: string
  askId?: string
  by: ArtifactAuthor
  /** Whether the declaration asks for the session to be woken. */
  notify: boolean
  /** The document's value, a question: what the event carries (untrusted). */
  payload?: Record<string, unknown>
}

export interface ArtifactDocData extends Record<string, unknown> {
  artifactId: string
  scope: 'db' | 'viewer'
  collection: string
  docId: string
  /** `viewer` scope: whose store it is. */
  ownerId?: string
  value: Record<string, unknown> | { v: unknown }
  size: number
  createdBy: ArtifactAuthor
  updatedBy: ArtifactAuthor
  createdAt: string
  updatedAt: string
}
export type ArtifactDocRecord = StoredRecord<ArtifactDocData>

export interface ArtifactUploadData extends Record<string, unknown> {
  artifactId: string
  name: string
  type: string
  size: number
  sha256: string
  by: ArtifactAuthor
  createdAt: string
}

export interface ArtifactAskData extends Record<string, unknown> {
  artifactId: string
  question: string
  status: 'pending' | 'answered'
  answer?: string
  by: ArtifactAuthor
  answeredBy?: string
  createdAt: string
  answeredAt?: string
}

const authorFields = [
  { name: 'kind', type: 'string' as const, required: true },
  { name: 'id', type: 'string' as const, required: true },
  { name: 'name', type: 'string' as const },
]

export const artifactDocSchema: KindSchema = {
  kind: 'artifact_doc',
  prefix: 'adc',
  description: "A document of an artifact's database, or of one viewer's own store, written by its page or its employee.",
  core: [
    { name: 'artifactId', type: 'ref', ref: 'artifact', required: true },
    { name: 'scope', type: 'enum', values: ['db', 'viewer'], required: true },
    { name: 'collection', type: 'string', required: true },
    { name: 'docId', type: 'string', required: true },
    { name: 'ownerId', type: 'string' },
    { name: 'value', type: 'json', required: true },
    { name: 'size', type: 'number', required: true },
    { name: 'createdBy', type: 'object', fields: authorFields, required: true },
    { name: 'updatedBy', type: 'object', fields: authorFields, required: true },
    { name: 'createdAt', type: 'timestamp', required: true },
    { name: 'updatedAt', type: 'timestamp', required: true },
  ],
}

export const artifactUploadSchema: KindSchema = {
  kind: 'artifact_upload',
  prefix: 'aup',
  description: 'A file a viewer uploaded to an artifact (its bytes are on the files volume).',
  titleField: 'name',
  core: [
    { name: 'artifactId', type: 'ref', ref: 'artifact', required: true },
    { name: 'name', type: 'string', required: true },
    { name: 'type', type: 'string', required: true },
    { name: 'size', type: 'number', required: true },
    { name: 'sha256', type: 'string', required: true },
    { name: 'by', type: 'object', fields: authorFields, required: true },
    { name: 'createdAt', type: 'timestamp', required: true },
  ],
}

export const artifactAskSchema: KindSchema = {
  kind: 'artifact_ask',
  prefix: 'aak',
  description: 'A question an artifact page asked the employee that published it, and the answer.',
  core: [
    { name: 'artifactId', type: 'ref', ref: 'artifact', required: true },
    { name: 'question', type: 'text', required: true },
    { name: 'status', type: 'enum', values: ['pending', 'answered'], required: true },
    { name: 'answer', type: 'text' },
    { name: 'by', type: 'object', fields: authorFields, required: true },
    { name: 'answeredBy', type: 'string' },
    { name: 'createdAt', type: 'timestamp', required: true },
    { name: 'answeredAt', type: 'timestamp' },
  ],
}

export const ARTIFACT_RUNTIME_KINDS = ['artifact_doc', 'artifact_upload', 'artifact_ask'] as const

export function defineRuntimeKinds(records: Records) {
  for (const k of [artifactDocSchema, artifactUploadSchema, artifactAskSchema])
    if (!records.kinds.has(k.kind)) records.kinds.define(k)
}

/** Pending questions one viewer may have open at once. */
export const MAX_PENDING_ASKS = 20
/** Uploaded files per artifact. */
export const MAX_UPLOADS = 500
/** Documents a query returns at most. */
export const MAX_QUERY_LIMIT = 500

export interface RuntimeLimits {
  docBytes: number
  collectionDocs: number
  artifactBytes: number
  fileBytes: number
  filesBytes: number
  questionChars: number
}

export interface ArtifactRuntimeDeps {
  records: Records
  storage: FileStorage
  clock?: Clock
  bus?: EventBus
  limits?: Partial<RuntimeLimits>
  /** Queries pages run on the employee's databases (docs/spec.md#live-data). */
  live?: LiveData
  /** Whiteboards' boards: `board.*` calls go there (docs/spec.md#whiteboards). */
  board?: BoardHub
}

export interface QueryOptions {
  where?: Record<string, unknown>
  orderBy?: { field: string; dir?: 'asc' | 'desc' }
  limit?: number
  after?: string
  since?: string
}

/** The documents of a collection as the employee or a manager reads them, with who wrote them. */
export interface CollectionInfo {
  name: string
  docs: number
  bytes: number
}

export interface ArtifactRuntime {
  readonly limits: RuntimeLimits
  /** One runtime call of a page (the bridge, or the artifact origin's own `_mp/rpc`). */
  call(a: Artifact, who: RuntimeCaller, rpc: ArtifactRpc): Promise<unknown>
  /** The collections of an artifact's database, with counts. */
  collections(a: Artifact): Promise<CollectionInfo[]>
  /** Bytes of documents and viewer stores. */
  bytes(a: Artifact): Promise<number>
  /** Every document of a collection (up to `limit`), oldest first, with who wrote it. */
  allDocs(a: Artifact, collection: string, limit?: number): Promise<ArtifactDoc[]>
  /** Every viewer store entry (the employee reads them). */
  viewerEntries(a: Artifact, limit?: number): Promise<{ viewer: string; key: string; value: unknown; updatedAt: string }[]>
  uploads(a: Artifact): Promise<ArtifactUpload[]>
  readUpload(a: Artifact, id: string): Promise<{ upload: ArtifactUpload; bytes: Uint8Array }>
  asks(a: Artifact, q?: { status?: 'pending' | 'answered' }): Promise<ArtifactAsk[]>
  answer(a: Artifact, askId: string, answer: string, employeeId: string): Promise<ArtifactAsk>
  /** Deletes everything the runtime kept for an artifact (when the artifact is deleted). */
  drop(artifactId: string): Promise<void>
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown, name: string, max = 200): string => {
  if (typeof v !== 'string' || !v) throw new ValidationError(`${name} is required`)
  if (v.length > max) throw new ValidationError(`${name} is at most ${max} characters`)
  return v
}
const jsonSize = (v: unknown) => Buffer.byteLength(JSON.stringify(v ?? null))

const OPS: Record<string, string> = {
  $eq: 'eq',
  $ne: 'ne',
  $gt: 'gt',
  $gte: 'gte',
  $lt: 'lt',
  $lte: 'lte',
  $in: 'in',
  $nin: 'nin',
  $contains: 'contains',
  $exists: 'exists',
}

/** `where` of a query as store conditions on the documents' values. */
export function whereConditions(where: Record<string, unknown> | undefined): Condition[] {
  if (where === undefined) return []
  if (!isObj(where)) throw new ValidationError('where is an object: { field: value } or { field: { $gt: 3 } }')
  const out: Condition[] = []
  const keys = Object.keys(where)
  if (keys.length > 20) throw new ValidationError('where has at most 20 conditions')
  for (const key of keys) {
    const path = key.split('.')
    if (path.length > 4 || path.some((p) => !FIELD_RE.test(p))) throw new ValidationError(`where: ${key} is not a field path`)
    const field = `value.${key}`
    const v = where[key]
    if (isObj(v) && Object.keys(v).length && Object.keys(v).every((k) => k.startsWith('$'))) {
      for (const [op, x] of Object.entries(v)) {
        const o = OPS[op]
        if (!o) throw new ValidationError(`where: ${op} is not one of ${Object.keys(OPS).join(', ')}`)
        if ((o === 'in' || o === 'nin') && !Array.isArray(x)) throw new ValidationError(`where: ${op} takes a list`)
        out.push({ field, op: o, value: x } as Condition)
      }
    } else out.push({ field, op: 'eq', value: v } as Condition)
  }
  return out
}

/** The artifact runtime over records and the files volume. */
export function createArtifactRuntime(deps: ArtifactRuntimeDeps): ArtifactRuntime {
  const { records, storage } = deps
  const clock = deps.clock ?? systemClock
  const limits: RuntimeLimits = { ...ARTIFACT_RUNTIME_LIMITS, ...deps.limits }
  defineRuntimeKinds(records)

  const actorOf = (who: RuntimeCaller): Actor =>
    who.kind === 'contact'
      ? { type: 'contact', id: who.id }
      : who.kind === 'employee'
        ? { type: 'system', id: `employee:${who.id}` }
        : { type: 'system', id: `public:${who.id}` }
  const authorOf = (who: RuntimeCaller): ArtifactAuthor => ({
    kind: who.kind,
    id: who.id,
    ...('name' in who && who.name ? { name: who.name } : {}),
  })
  const sameAuthor = (a: ArtifactAuthor, who: RuntimeCaller) => a.kind === who.kind && a.id === who.id

  const caps = (a: Artifact): ArtifactCapabilities => a.data.capabilities ?? {}
  const isViewer = (who: RuntimeCaller) => who.kind !== 'employee'

  /** The declared capability, or `DeniedError` (the employee may always use the database and read the rest). */
  function need(a: Artifact, who: RuntimeCaller, cap: keyof ArtifactCapabilities) {
    if (who.kind === 'employee') return
    if (!caps(a)[cap])
      throw new DeniedError(
        `this artifact didn't declare ${cap}: its employee publishes it again with capabilities: { ${cap}: {} } to use it`,
      )
  }

  const ruleOf = (a: Artifact, collection: string): ArtifactCollectionRule => caps(a).db?.collections?.[collection] ?? {}

  const docKey = (artifactId: string, scope: 'db' | 'viewer', owner: string, collection: string, id: string) =>
    `${artifactId}|${scope}|${owner}|${collection}|${id}`

  const collectionName = (v: unknown) => {
    const c = str(v, 'collection', 64)
    if (!COLLECTION_RE.test(c)) throw new ValidationError(`collection "${c}": letters, digits, _ . - (not starting with _)`)
    return c
  }
  const docId = (v: unknown, name = 'id') => {
    const id = str(v, name, 128)
    if (!DOC_ID_RE.test(id)) throw new ValidationError(`${name} "${id}": letters, digits and _ . : @ + -, at most 128`)
    return id
  }

  /** Whether the caller sees names of who wrote what: managers, the employee, and pages that declared `viewer`. */
  const showsNames = (a: Artifact, who: RuntimeCaller) =>
    who.kind === 'employee' || (who.kind === 'contact' && (who.manager || !!caps(a).viewer))

  const docView = (a: Artifact, r: ArtifactDocRecord, who: RuntimeCaller): ArtifactDoc => {
    const names = showsNames(a, who)
    const by = (x: ArtifactAuthor): ArtifactAuthor =>
      names ? x : { kind: x.kind, id: x.kind === 'contact' && sameAuthor(x, who) ? x.id : 'someone' }
    return {
      id: r.data.docId,
      collection: r.data.collection,
      value: r.data.value as Record<string, unknown>,
      version: r.version,
      createdAt: r.data.createdAt,
      updatedAt: r.data.updatedAt,
      createdBy: by(r.data.createdBy),
      updatedBy: by(r.data.updatedBy),
      mine: sameAuthor(r.data.createdBy, who),
    }
  }

  const sizeOfArtifact = (artifactId: string) =>
    records.store.records.sum('artifact_doc', 'size', [{ field: 'artifactId', op: 'eq', value: artifactId }])

  /** Room for `add` more bytes (and a document, when it is new) before writing. */
  async function room(a: Artifact, scope: 'db' | 'viewer', collection: string, owner: string, add: number, isNew: boolean) {
    if (add > limits.docBytes)
      throw new LimitError(`a document is at most ${limits.docBytes} bytes of JSON (this one is ${add}): store less, or a file`)
    if (isNew) {
      const n = await records.store.records.count('artifact_doc', [
        { field: 'artifactId', op: 'eq', value: a.id },
        { field: 'scope', op: 'eq', value: scope },
        { field: 'collection', op: 'eq', value: collection },
        ...(scope === 'viewer' ? [{ field: 'ownerId', op: 'eq' as const, value: owner }] : []),
      ])
      if (n >= limits.collectionDocs)
        throw new LimitError(
          `${collection} has ${limits.collectionDocs} documents, the most a collection holds: delete some first`,
        )
    }
    if ((await sizeOfArtifact(a.id)) + add > limits.artifactBytes)
      throw new LimitError(`this artifact's data is at its limit of ${limits.artifactBytes} bytes: delete some first`)
  }

  const changed = (a: Artifact, c: Omit<RuntimeChange, 'artifactId' | 'ownerEmployeeId'>) =>
    deps.bus?.publish(ARTIFACT_RUNTIME_TOPIC, { artifactId: a.id, ownerEmployeeId: a.data.ownerEmployeeId, ...c })

  const notifyDb = (a: Artifact, collection: string) => {
    const r = ruleOf(a, collection)
    return r.notify ?? !!caps(a).db?.notify
  }

  // ── The database ─────────────────────────────────────────────────────────

  /** What a viewer may do with a collection. */
  function dbAccess(a: Artifact, who: RuntimeCaller, collection: string, write: boolean) {
    need(a, who, 'db')
    if (!isViewer(who)) return
    const rule = ruleOf(a, collection)
    if (who.kind === 'public') {
      if (!rule.public) throw new DeniedError(`${collection} doesn't take submissions from a public link`)
      if (!write) throw new DeniedError('someone with the public link can only add to it')
    }
    if (write && rule.readOnly) throw new DeniedError(`${collection} is kept by the employee: viewers only read it`)
  }

  async function getDoc(a: Artifact, collection: string, id: string) {
    return records.getByKey<ArtifactDocData>('artifact_doc', docKey(a.id, 'db', '', collection, id))
  }

  /** Whether a viewer may see (and change) this document under its collection's rule. */
  const visibleTo = (a: Artifact, r: ArtifactDocRecord, who: RuntimeCaller) =>
    !isViewer(who) ||
    (who.kind === 'contact' && who.manager) ||
    ruleOf(a, r.data.collection).visibility !== 'own' ||
    sameAuthor(r.data.createdBy, who)

  function checkValue(a: Artifact, who: RuntimeCaller, collection: string, value: unknown, partial = false) {
    if (!isObj(value)) throw new ValidationError('a document is a JSON object')
    const rule = ruleOf(a, collection)
    if (isViewer(who) && rule.schema) return checkAgainstSchema(rule.schema, value, { partial })
    return value
  }

  async function dbSet(
    a: Artifact,
    who: RuntimeCaller,
    args: { collection: unknown; id?: unknown; value: unknown; ifVersion?: unknown },
  ): Promise<ArtifactDoc> {
    const collection = collectionName(args.collection)
    dbAccess(a, who, collection, true)
    const rule = ruleOf(a, collection)
    let id: string
    if (isViewer(who) && rule.perViewer) {
      if (who.kind !== 'contact') throw new DeniedError(`${collection} keeps one document per person: sign in to answer`)
      if (args.id !== undefined && args.id !== null && args.id !== who.id)
        throw new DeniedError(`${collection} keeps one document per person: yours has your id (${who.id})`)
      id = who.id
    } else id = args.id === undefined || args.id === null || args.id === '' ? newId('doc', clock.now()) : docId(args.id)
    const value = checkValue(a, who, collection, args.value)
    const size = jsonSize(value)
    const ifVersion = args.ifVersion === undefined ? undefined : Number(args.ifVersion)
    if (ifVersion !== undefined && !Number.isInteger(ifVersion)) throw new ValidationError('ifVersion is a version number')
    const now = clock.iso()
    const cur = await getDoc(a, collection, id)
    if (cur) {
      if (!visibleTo(a, cur, who)) throw new DeniedError(`${collection}/${id} is someone else's`)
      if (who.kind === 'public') throw new DeniedError('someone with the public link can only add documents')
      if (ifVersion !== undefined && ifVersion !== cur.version)
        throw new ConflictError(`${collection}/${id} is at version ${cur.version}, not ${ifVersion}: read it again`)
      await room(a, 'db', collection, '', size - cur.data.size, false)
      const u = await records.update<ArtifactDocData>(
        'artifact_doc',
        cur.id,
        { value, size, updatedBy: authorOf(who), updatedAt: now },
        { expectedVersion: cur.version, actor: actorOf(who) },
      )
      changed(a, {
        type: 'db.updated',
        collection,
        docId: id,
        by: authorOf(who),
        notify: isViewer(who) && notifyDb(a, collection),
        payload: { value },
      })
      return docView(a, u, who)
    }
    if (ifVersion !== undefined && ifVersion !== 0)
      throw new ConflictError(`${collection}/${id} doesn't exist (ifVersion ${ifVersion}): read it again`)
    await room(a, 'db', collection, '', size, true)
    try {
      const r = await records.create<ArtifactDocData>(
        'artifact_doc',
        {
          artifactId: a.id,
          scope: 'db',
          collection,
          docId: id,
          value,
          size,
          createdBy: authorOf(who),
          updatedBy: authorOf(who),
          createdAt: now,
          updatedAt: now,
        },
        { key: docKey(a.id, 'db', '', collection, id), actor: actorOf(who) },
      )
      changed(a, {
        type: 'db.created',
        collection,
        docId: id,
        by: authorOf(who),
        notify: isViewer(who) && notifyDb(a, collection),
        payload: { value },
      })
      return docView(a, r, who)
    } catch (e) {
      if (isMpError(e, 'conflict')) throw new ConflictError(`${collection}/${id} was just written by someone else: read it again`)
      throw e
    }
  }

  async function dbUpdate(
    a: Artifact,
    who: RuntimeCaller,
    args: { collection: unknown; id: unknown; patch: unknown; ifVersion?: unknown },
  ): Promise<ArtifactDoc> {
    const collection = collectionName(args.collection)
    dbAccess(a, who, collection, true)
    if (who.kind === 'public') throw new DeniedError('someone with the public link can only add documents')
    const id = docId(args.id)
    if (!isObj(args.patch)) throw new ValidationError('patch is a JSON object of the fields to change')
    const cur = await getDoc(a, collection, id)
    if (!cur || !visibleTo(a, cur, who)) throw new NotFoundError('document', `${collection}/${id}`)
    if (isViewer(who) && ruleOf(a, collection).perViewer && !sameAuthor(cur.data.createdBy, who))
      throw new DeniedError(`${collection}/${id} is someone else's`)
    const ifVersion = args.ifVersion === undefined ? undefined : Number(args.ifVersion)
    if (ifVersion !== undefined && ifVersion !== cur.version)
      throw new ConflictError(`${collection}/${id} is at version ${cur.version}, not ${ifVersion}: read it again`)
    checkValue(a, who, collection, args.patch, true)
    const value = checkValue(a, who, collection, { ...(cur.data.value as Record<string, unknown>), ...args.patch })
    const size = jsonSize(value)
    await room(a, 'db', collection, '', size - cur.data.size, false)
    let u: ArtifactDocRecord
    try {
      u = await records.update<ArtifactDocData>(
        'artifact_doc',
        cur.id,
        { value, size, updatedBy: authorOf(who), updatedAt: clock.iso() },
        { expectedVersion: cur.version, actor: actorOf(who) },
      )
    } catch (e) {
      if (isMpError(e, 'conflict')) throw new ConflictError(`${collection}/${id} changed meanwhile: read it again`)
      throw e
    }
    changed(a, {
      type: 'db.updated',
      collection,
      docId: id,
      by: authorOf(who),
      notify: isViewer(who) && notifyDb(a, collection),
      payload: { value },
    })
    return docView(a, u, who)
  }

  async function dbDelete(a: Artifact, who: RuntimeCaller, args: { collection: unknown; id: unknown; ifVersion?: unknown }) {
    const collection = collectionName(args.collection)
    dbAccess(a, who, collection, true)
    if (who.kind === 'public') throw new DeniedError('someone with the public link can only add documents')
    const id = docId(args.id)
    const cur = await getDoc(a, collection, id)
    if (!cur || !visibleTo(a, cur, who)) return { deleted: false }
    if (isViewer(who) && ruleOf(a, collection).perViewer && !sameAuthor(cur.data.createdBy, who))
      throw new DeniedError(`${collection}/${id} is someone else's`)
    if (args.ifVersion !== undefined && Number(args.ifVersion) !== cur.version)
      throw new ConflictError(`${collection}/${id} is at version ${cur.version}, not ${args.ifVersion}: read it again`)
    await records.delete('artifact_doc', cur.id, { actor: actorOf(who) })
    changed(a, {
      type: 'db.deleted',
      collection,
      docId: id,
      by: authorOf(who),
      notify: isViewer(who) && notifyDb(a, collection),
    })
    return { deleted: true }
  }

  async function dbQuery(a: Artifact, who: RuntimeCaller, args: { collection: unknown } & QueryOptions) {
    const collection = collectionName(args.collection)
    dbAccess(a, who, collection, false)
    const limit = Math.min(Math.max(1, Number(args.limit ?? 100) || 100), MAX_QUERY_LIMIT)
    const offset = args.after === undefined ? 0 : Number.parseInt(String(args.after), 10)
    if (!Number.isInteger(offset) || offset < 0) throw new ValidationError('after is the next of the previous page')
    const where: Condition[] = [
      { field: 'artifactId', op: 'eq', value: a.id },
      { field: 'scope', op: 'eq', value: 'db' },
      { field: 'collection', op: 'eq', value: collection },
      ...whereConditions(args.where),
    ]
    if (args.since !== undefined) {
      if (typeof args.since !== 'string' || Number.isNaN(Date.parse(args.since)))
        throw new ValidationError('since is an ISO timestamp')
      where.push({ field: 'updatedAt', op: 'gt', value: new Date(args.since).toISOString() })
    }
    // Viewers of an `own` collection see only what they created.
    if (isViewer(who) && !(who.kind === 'contact' && who.manager) && ruleOf(a, collection).visibility === 'own')
      where.push({ field: 'createdBy.kind', op: 'eq', value: who.kind }, { field: 'createdBy.id', op: 'eq', value: who.id })
    let orderBy = { field: 'createdAt', dir: 'asc' as 'asc' | 'desc' }
    if (args.orderBy !== undefined) {
      if (!isObj(args.orderBy)) throw new ValidationError('orderBy is { field, dir }')
      const f = String(args.orderBy.field ?? '')
      const dir = args.orderBy.dir === 'desc' ? 'desc' : 'asc'
      if (f === 'createdAt' || f === 'updatedAt' || f === 'id') orderBy = { field: f === 'id' ? 'docId' : f, dir }
      else if (f.split('.').every((p) => FIELD_RE.test(p))) orderBy = { field: `value.${f}`, dir }
      else throw new ValidationError(`orderBy: ${f} is not a field`)
    }
    const page = await records.query<ArtifactDocData>('artifact_doc', { where, orderBy, limit, offset })
    const next = offset + page.items.length < page.total ? String(offset + page.items.length) : undefined
    return { docs: page.items.map((r) => docView(a, r, who)), total: page.total, ...(next ? { next } : {}) }
  }

  async function dbGet(a: Artifact, who: RuntimeCaller, args: { collection: unknown; id: unknown }) {
    const collection = collectionName(args.collection)
    dbAccess(a, who, collection, false)
    const r = await getDoc(a, collection, docId(args.id))
    return r && visibleTo(a, r, who) ? docView(a, r, who) : null
  }

  // ── A viewer's own store ─────────────────────────────────────────────────

  function viewerOf(a: Artifact, who: RuntimeCaller): string {
    need(a, who, 'viewer')
    if (who.kind !== 'contact') throw new DeniedError('a viewer store is for people signed in')
    return who.id
  }
  const STORE = 'store'
  const storeKey = (v: unknown) => docId(v, 'key')
  const getEntry = (a: Artifact, owner: string, key: string) =>
    records.getByKey<ArtifactDocData>('artifact_doc', docKey(a.id, 'viewer', owner, STORE, key))

  // ── Files ────────────────────────────────────────────────────────────────

  const uploadView = (r: StoredRecord<ArtifactUploadData>, who: RuntimeCaller, names: boolean): ArtifactUpload => ({
    id: r.id,
    name: r.data.name,
    type: r.data.type,
    size: r.data.size,
    createdAt: r.data.createdAt,
    ...(names ? { by: r.data.by } : {}),
    mine: sameAuthor(r.data.by, who),
  })
  const uploadPath = (artifactId: string, id: string) => `/${artifactId}/_uploads/${id}`

  const typeAllowed = (types: string[] | undefined, mime: string, name: string) =>
    !types?.length ||
    types.some((t) =>
      t.startsWith('.')
        ? name.toLowerCase().endsWith(t.toLowerCase())
        : t.endsWith('/*')
          ? mime.startsWith(t.slice(0, -1))
          : mime === t,
    )

  async function listUploads(a: Artifact) {
    return (
      await records.query<ArtifactUploadData>('artifact_upload', {
        where: { artifactId: a.id },
        orderBy: { field: 'createdAt', dir: 'asc' },
        limit: MAX_UPLOADS,
      })
    ).items
  }

  // ── Questions ────────────────────────────────────────────────────────────

  const askView = (r: StoredRecord<ArtifactAskData>, names: boolean): ArtifactAsk => ({
    id: r.id,
    question: r.data.question,
    status: r.data.status,
    ...(r.data.answer !== undefined ? { answer: r.data.answer } : {}),
    createdAt: r.data.createdAt,
    ...(r.data.answeredAt ? { answeredAt: r.data.answeredAt } : {}),
    ...(names ? { by: r.data.by } : {}),
  })

  async function ownAsk(a: Artifact, who: RuntimeCaller, id: unknown) {
    const r = await records.get<ArtifactAskData>('artifact_ask', str(id, 'id', 64))
    if (!r || r.data.artifactId !== a.id || (isViewer(who) && !sameAuthor(r.data.by, who)))
      throw new NotFoundError('question', String(id))
    return r
  }

  const runtime: ArtifactRuntime = {
    limits,

    async call(a, who, rpc) {
      const args = (isObj(rpc.args) ? rpc.args : {}) as Record<string, unknown>
      switch (rpc.op) {
        case 'hello': {
          const hello: ArtifactHello = {
            artifact: { id: a.id, title: a.data.title, version: a.data.version },
            capabilities: caps(a),
            ...(caps(a).viewer && who.kind === 'contact' ? { viewer: { id: who.id, name: who.name ?? 'Someone' } } : {}),
          }
          return hello
        }
        case 'db.get':
          return dbGet(a, who, args as { collection: unknown; id: unknown })
        case 'db.query':
          return dbQuery(a, who, args as unknown as { collection: unknown } & QueryOptions)
        case 'db.set':
          return dbSet(a, who, args as { collection: unknown; value: unknown })
        case 'db.update':
          return dbUpdate(a, who, args as { collection: unknown; id: unknown; patch: unknown })
        case 'db.delete':
          return dbDelete(a, who, args as { collection: unknown; id: unknown })

        case 'query.run': {
          need(a, who, 'query')
          if (who.kind === 'public') throw new DeniedError('live data is for people signed in: open this from vegan')
          if (args.args !== undefined && !isObj(args.args)) throw new ValidationError('args is { parameter: value }')
          if (!deps.live) throw new ValidationError('live queries are not available here')
          const { versionId } = a.data
          const version = await records.get<ArtifactVersionData>('artifact_version', versionId)
          return deps.live.run({
            scope: versionId,
            employeeId: a.data.ownerEmployeeId,
            name: str(args.name, 'name', 64),
            binding: requireBinding(version?.data.queries, args.name),
            args: (args.args ?? {}) as Record<string, unknown>,
            fresh: args.fresh === true,
            details: who.kind === 'employee' || who.manager === true,
          })
        }

        case 'viewer.get': {
          const r = await getEntry(a, viewerOf(a, who), storeKey(args.key))
          return r ? (r.data.value as { v: unknown }).v : null
        }
        case 'viewer.set': {
          const owner = viewerOf(a, who)
          const key = storeKey(args.key)
          const value = { v: args.value ?? null }
          const size = jsonSize(value)
          const cur = await getEntry(a, owner, key)
          await room(a, 'viewer', STORE, owner, size - (cur?.data.size ?? 0), !cur)
          const now = clock.iso()
          if (cur)
            await records.update<ArtifactDocData>(
              'artifact_doc',
              cur.id,
              { value, size, updatedBy: authorOf(who), updatedAt: now },
              { actor: actorOf(who) },
            )
          else
            await records.create<ArtifactDocData>(
              'artifact_doc',
              {
                artifactId: a.id,
                scope: 'viewer',
                collection: STORE,
                docId: key,
                ownerId: owner,
                value,
                size,
                createdBy: authorOf(who),
                updatedBy: authorOf(who),
                createdAt: now,
                updatedAt: now,
              },
              { key: docKey(a.id, 'viewer', owner, STORE, key), actor: actorOf(who) },
            )
          return { ok: true }
        }
        case 'viewer.delete': {
          const cur = await getEntry(a, viewerOf(a, who), storeKey(args.key))
          if (cur) await records.delete('artifact_doc', cur.id, { actor: actorOf(who) })
          return { deleted: !!cur }
        }
        case 'viewer.keys': {
          const owner = viewerOf(a, who)
          const page = await records.query<ArtifactDocData>('artifact_doc', {
            where: [
              { field: 'artifactId', op: 'eq', value: a.id },
              { field: 'scope', op: 'eq', value: 'viewer' },
              { field: 'ownerId', op: 'eq', value: owner },
            ],
            orderBy: { field: 'docId', dir: 'asc' },
            limit: limits.collectionDocs,
          })
          return page.items.map((r) => r.data.docId)
        }

        case 'files.upload': {
          need(a, who, 'files')
          if (who.kind !== 'contact') throw new DeniedError('uploading is for people signed in')
          const f = caps(a).files ?? {}
          // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it takes out
          const name = str(args.name, 'name', 200).replace(/[/\\\u0000-\u001f]/g, '_')
          const type = typeof args.type === 'string' && args.type ? args.type.slice(0, 100) : 'application/octet-stream'
          if (typeof args.base64 !== 'string') throw new ValidationError('base64 is the file, base64-encoded')
          const max = Math.min(f.maxBytes ?? limits.fileBytes, limits.fileBytes)
          if (args.base64.length > Math.ceil((max * 4) / 3) + 4) throw new LimitError(`a file is at most ${max} bytes`)
          const bytes = new Uint8Array(Buffer.from(args.base64, 'base64'))
          if (bytes.length > max) throw new LimitError(`a file is at most ${max} bytes`)
          if (!typeAllowed(f.types, type, name))
            throw new ValidationError(`${name} (${type}) is not a type this page takes: ${f.types?.join(', ')}`)
          const ups = await listUploads(a)
          if (ups.length >= MAX_UPLOADS) throw new LimitError(`an artifact holds at most ${MAX_UPLOADS} uploads`)
          if (ups.reduce((n, u) => n + u.data.size, 0) + bytes.length > limits.filesBytes)
            throw new LimitError(`this artifact's uploads are at their limit of ${limits.filesBytes} bytes`)
          const id = newId('aup', clock.now())
          await storage.write(OWNER, uploadPath(a.id, id), bytes)
          const r = await records.create<ArtifactUploadData>(
            'artifact_upload',
            {
              artifactId: a.id,
              name,
              type,
              size: bytes.length,
              sha256: sha256Hex(bytes),
              by: authorOf(who),
              createdAt: clock.iso(),
            },
            { id, actor: actorOf(who) },
          )
          changed(a, {
            type: 'files.uploaded',
            uploadId: id,
            by: authorOf(who),
            notify: !!f.notify,
            payload: { name, type, size: bytes.length },
          })
          return uploadView(r, who, showsNames(a, who))
        }
        case 'files.list': {
          need(a, who, 'files')
          return (await listUploads(a)).map((r) => uploadView(r, who, showsNames(a, who)))
        }
        case 'files.get': {
          need(a, who, 'files')
          const { upload, bytes } = await runtime.readUpload(a, str(args.id, 'id', 64))
          return {
            ...upload,
            mine: upload.by ? sameAuthor(upload.by, who) : false,
            base64: Buffer.from(bytes).toString('base64'),
          }
        }

        case 'ask.create': {
          need(a, who, 'ask')
          if (who.kind !== 'contact') throw new DeniedError('asking is for people signed in')
          const question = str(
            typeof args.question === 'string' ? args.question.trim() : args.question,
            'question',
            limits.questionChars,
          )
          const pending = await records.store.records.count('artifact_ask', [
            { field: 'artifactId', op: 'eq', value: a.id },
            { field: 'status', op: 'eq', value: 'pending' },
            { field: 'by.id', op: 'eq', value: who.id },
          ])
          if (pending >= MAX_PENDING_ASKS)
            throw new LimitError(`you have ${MAX_PENDING_ASKS} questions waiting for an answer: wait for some`)
          const r = await records.create<ArtifactAskData>(
            'artifact_ask',
            { artifactId: a.id, question, status: 'pending', by: authorOf(who), createdAt: clock.iso() },
            { actor: actorOf(who) },
          )
          changed(a, { type: 'ask.created', askId: r.id, by: authorOf(who), notify: true, payload: { question } })
          return askView(r, showsNames(a, who))
        }
        case 'ask.get': {
          need(a, who, 'ask')
          return askView(await ownAsk(a, who, args.id), showsNames(a, who))
        }
        case 'ask.list': {
          need(a, who, 'ask')
          const page = await records.query<ArtifactAskData>('artifact_ask', {
            where: [
              { field: 'artifactId', op: 'eq', value: a.id },
              ...(isViewer(who) ? [{ field: 'by.id', op: 'eq' as const, value: who.id }] : []),
            ],
            orderBy: { field: 'createdAt', dir: 'desc' },
            limit: 100,
          })
          return page.items.map((r) => askView(r, showsNames(a, who)))
        }
        default: {
          const op = (rpc as { op: string }).op
          if (op.startsWith('board.') && deps.board) return deps.board.call(a, who, op, args)
          throw new ValidationError(`unknown call ${op}`)
        }
      }
    },

    async collections(a) {
      const rows = await records.store.records.aggregate('artifact_doc', {
        where: [
          { field: 'artifactId', op: 'eq', value: a.id },
          { field: 'scope', op: 'eq', value: 'db' },
        ],
        groupBy: ['collection'],
        sum: ['size'],
      })
      return rows
        .map((r) => ({ name: String(r.group[0]), docs: r.count, bytes: r.sum.size ?? 0 }))
        .sort((x, y) => x.name.localeCompare(y.name))
    },

    bytes: (a) => sizeOfArtifact(a.id),

    async allDocs(a, collection, limit = limits.collectionDocs) {
      const page = await records.query<ArtifactDocData>('artifact_doc', {
        where: [
          { field: 'artifactId', op: 'eq', value: a.id },
          { field: 'scope', op: 'eq', value: 'db' },
          { field: 'collection', op: 'eq', value: collectionName(collection) },
        ],
        orderBy: { field: 'createdAt', dir: 'asc' },
        limit,
      })
      const who: RuntimeCaller = { kind: 'employee', id: a.data.ownerEmployeeId }
      return page.items.map((r) => ({ ...docView(a, r, who), mine: false }))
    },

    async viewerEntries(a, limit = 1000) {
      const page = await records.query<ArtifactDocData>('artifact_doc', {
        where: [
          { field: 'artifactId', op: 'eq', value: a.id },
          { field: 'scope', op: 'eq', value: 'viewer' },
        ],
        orderBy: { field: 'updatedAt', dir: 'desc' },
        limit,
      })
      return page.items.map((r) => ({
        viewer: r.data.ownerId ?? '',
        key: r.data.docId,
        value: (r.data.value as { v: unknown }).v,
        updatedAt: r.data.updatedAt,
      }))
    },

    async uploads(a) {
      const who: RuntimeCaller = { kind: 'employee', id: a.data.ownerEmployeeId }
      return (await listUploads(a)).map((r) => uploadView(r, who, true))
    },

    async readUpload(a, id) {
      const r = await records.get<ArtifactUploadData>('artifact_upload', id)
      if (!r || r.data.artifactId !== a.id) throw new NotFoundError('upload', id)
      const bytes = await storage.read(OWNER, uploadPath(a.id, id))
      return { upload: uploadView(r, { kind: 'employee', id: a.data.ownerEmployeeId }, true), bytes }
    },

    async asks(a, q = {}) {
      const page = await records.query<ArtifactAskData>('artifact_ask', {
        where: { artifactId: a.id, ...(q.status ? { status: q.status } : {}) },
        orderBy: { field: 'createdAt', dir: 'asc' },
        limit: 500,
      })
      return page.items.map((r) => askView(r, true))
    },

    async answer(a, askId, answer, employeeId) {
      const r = await records.get<ArtifactAskData>('artifact_ask', askId)
      if (!r || r.data.artifactId !== a.id) throw new NotFoundError('question', askId)
      const text = String(answer ?? '').trim()
      if (!text) throw new ValidationError('answer is required')
      if (text.length > 20_000) throw new ValidationError('an answer is at most 20000 characters')
      const u = await records.update<ArtifactAskData>(
        'artifact_ask',
        r.id,
        { status: 'answered', answer: text, answeredBy: employeeId, answeredAt: clock.iso() },
        { actor: { type: 'system', id: `employee:${employeeId}` } },
      )
      return askView(u, true)
    },

    async drop(artifactId) {
      for (const kind of ARTIFACT_RUNTIME_KINDS)
        for (;;) {
          const page = await records.query(kind, { where: { artifactId }, limit: 500 })
          if (!page.items.length) break
          for (const r of page.items) await records.delete(kind, r.id)
        }
      await storage.delete(OWNER, `/${artifactId}/_uploads`, { recursive: true }).catch(() => {})
      await deps.board?.drop(artifactId)
    },
  }
  return runtime
}

/** A random id for someone using a public link, from what identifies them to the listener (never stored as is). */
export const publicCallerId = () => `anon_${randomBytes(9).toString('base64url')}`

export type { Ref }
