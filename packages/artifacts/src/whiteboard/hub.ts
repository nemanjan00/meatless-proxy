import { randomBytes } from 'node:crypto'
import type { ArtifactAuthor } from '@mp/api'
import {
  DeniedError,
  LimitError,
  ValidationError,
  errorMessage,
  isMpError,
  newId,
  silentLogger,
  systemClock,
  type Clock,
  type EventBus,
  type KindSchema,
  type Logger,
} from '@mp/core'
import type { Records } from '@mp/records'
import type { Actor, StoredRecord } from '@mp/store'
import type { RuntimeCaller } from '../runtime.ts'
import type { Artifact } from '../schema.ts'
import { center, isBinding, isShape, pageBox, union } from './geometry.ts'
import { type OpsResult, applyOps, shapeIdOf } from './ops.ts'
import {
  type BoardRecord,
  DOCUMENT_TYPES,
  type ShapeRecord,
  boardSchemaJson,
  initialRecords,
  shapeText,
  validateRecord,
} from './tl.ts'
import { type BoardView, viewBoard, viewShape } from './view.ts'

/**
 * Whiteboards (docs/spec.md#whiteboards): one board per `whiteboard` artifact, edited live by everyone it is shared
 * with and by its employee. The hub keeps each open board in memory, orders every change (a clock per board), merges
 * concurrent edits field by field, checks every record against tldraw's schema, and persists each record as an
 * `artifact_board_record` (its revisions are the board's history). Pages follow changes from the bus (the server relays
 * `artifact.board` to the artifact's live channel) or by long-polling `board.pull`. One server instance owns a board.
 */

export const BOARD_TOPIC = 'artifact.board'
export const BOARD_PRESENCE_TOPIC = 'artifact.board.presence'

export const BOARD_LIMITS = {
  /** Bytes of one record's JSON (an image pasted inline is an asset record). */
  recordBytes: 512 * 1024,
  /** Records of one board. */
  records: 20_000,
  /** Bytes of all of a board's records. */
  boardBytes: 20 * 1024 * 1024,
  /** Records in one push. */
  pushRecords: 2000,
  /** How long `board.pull` waits for a change at most. */
  maxWaitMs: 25_000,
  /** A cursor nobody moved for this long is dropped. */
  presenceMs: 30_000,
  /** The employee's cursor stays this long after it changed the board. */
  employeePresenceMs: 12_000,
  /** Changes kept for undo, per board. */
  log: 100,
  /** Removed ids remembered per board, for `pull` since a clock (older: the page reloads the board). */
  tombstones: 5000,
} as const

export interface BoardRecordData extends Record<string, unknown> {
  artifactId: string
  recordId: string
  typeName: string
  record: Record<string, unknown>
  size: number
  updatedBy: ArtifactAuthor
  updatedAt: string
}

export interface BoardHeadData extends Record<string, unknown> {
  artifactId: string
  schema: Record<string, unknown>
  seeded: boolean
  records: number
  bytes: number
  updatedAt: string
}

const authorFields = [
  { name: 'kind', type: 'string' as const, required: true },
  { name: 'id', type: 'string' as const, required: true },
  { name: 'name', type: 'string' as const },
]

export const artifactBoardSchema: KindSchema = {
  kind: 'artifact_board',
  prefix: 'abd',
  description: "A whiteboard artifact's board: the tldraw schema its records follow, and its size.",
  core: [
    { name: 'artifactId', type: 'ref', ref: 'artifact', required: true },
    { name: 'schema', type: 'json', required: true },
    { name: 'seeded', type: 'boolean', required: true },
    { name: 'records', type: 'number', required: true },
    { name: 'bytes', type: 'number', required: true },
    { name: 'updatedAt', type: 'timestamp', required: true },
  ],
}

export const artifactBoardRecordSchema: KindSchema = {
  kind: 'artifact_board_record',
  prefix: 'abr',
  description: 'One record of a whiteboard (a shape, an arrow end, a page, an image): its revisions are its history.',
  core: [
    { name: 'artifactId', type: 'ref', ref: 'artifact', required: true },
    { name: 'recordId', type: 'string', required: true },
    { name: 'typeName', type: 'string', required: true },
    { name: 'record', type: 'json', required: true },
    { name: 'size', type: 'number', required: true },
    { name: 'updatedBy', type: 'object', fields: authorFields, required: true },
    { name: 'updatedAt', type: 'timestamp', required: true },
  ],
}

export function defineBoardKinds(records: Records) {
  for (const k of [artifactBoardSchema, artifactBoardRecordSchema]) if (!records.kinds.has(k.kind)) records.kinds.define(k)
}

/** Someone's cursor on a board. */
export interface BoardPresence {
  session: string
  kind: string
  id: string
  name: string
  color: string
  cursor: { x: number; y: number } | null
  selection: string[]
  pageId: string
  at: number
  /** The employee, while it works on the board. */
  employee?: boolean
}

/** A change to a board, for undo. */
export interface BoardChange {
  id: string
  clock: number
  by: ArtifactAuthor
  at: string
  summary: string
  /** Each record as it was before (null: it didn't exist). */
  before: Map<string, BoardRecord | null>
  undone?: boolean
}

export interface BoardChangeView {
  id: string
  clock: number
  by: ArtifactAuthor
  at: string
  summary: string
  records: number
  undone?: boolean
}

/** What a page pushes: new or replaced records, field changes (`'x'`, `'props.color'`), removals. */
export interface BoardPush {
  session: string
  put?: unknown[]
  patch?: { id: string; set: Record<string, unknown> }[]
  remove?: string[]
}

export interface BoardAck {
  epoch: string
  clock: number
  /** The records of the push as the board has them now (merged with others' changes). */
  put: BoardRecord[]
  /** Ids that are gone (removed here, or by someone else meanwhile). */
  remove: string[]
  rejected: { id: string; reason: string }[]
}

export interface BoardPull {
  epoch: string
  clock: number
  /** Everything, when the page's clock is from another load of the board (or too old). */
  reset?: boolean
  put: BoardRecord[]
  remove: string[]
  presence: BoardPresence[]
}

export interface BoardOpen extends BoardPull {
  schema: Record<string, unknown>
  editable: boolean
  me: { session: string; id: string; name: string; color: string }
  owner: { id: string; name?: string; handles: string[] }
  changes: BoardChangeView[]
}

/** Published after each change: the server relays it to the artifact's live channel. */
export interface BoardEvent {
  artifactId: string
  epoch: string
  clock: number
  prev: number
  put: BoardRecord[]
  remove: string[]
  by: ArtifactAuthor
  session: string
  change?: BoardChangeView
}

export interface BoardPresenceEvent {
  artifactId: string
  presence: BoardPresence[]
  gone: string[]
}

/** A question to the employee from the board: an @mention in a note, or "Ask" with a selection. */
export interface BoardAsk {
  artifactId: string
  by: ArtifactAuthor
  text: string
  shapes: ReturnType<typeof viewShape>[]
  mention: boolean
}

export interface BoardHubDeps {
  records: Records
  clock?: Clock
  bus?: EventBus
  logger?: Logger
  /** The ops the board starts with (the version's `board.json`), applied as the employee on first open. */
  seedOf?: (a: Artifact) => Promise<unknown[] | null>
  /** The owner employee's name and the handles people @mention it by (`ana`, `ana-bot`). */
  ownerOf?: (a: Artifact) => Promise<{ name?: string; handles: string[] }>
  /** Someone asked the employee from the board: the runtime wakes the publishing session. */
  onAsk?: (a: Artifact, ask: BoardAsk) => void
  /** Ms between persisting a board's changes. Default 750. */
  flushMs?: number
}

interface Board {
  artifactId: string
  epoch: string
  clock: number
  records: Map<string, BoardRecord>
  at: Map<string, number>
  removed: Map<string, number>
  /** Tombstones older than this were forgotten: a pull since before it reloads. */
  floor: number
  sizes: Map<string, number>
  bytes: number
  schema: Record<string, unknown>
  seeded: boolean
  headId?: string
  stored: Map<string, string>
  dirty: Map<string, ArtifactAuthor>
  deleted: Set<string>
  presence: Map<string, BoardPresence>
  log: BoardChange[]
  waiters: Set<() => void>
  chain: Promise<unknown>
  timer?: ReturnType<typeof setTimeout>
  flushing: Promise<void>
}

const PALETTE = ['#5e6ad2', '#00a3b8', '#e2641f', '#27a644', '#c9a000', '#b55fd0', '#4ea7fc', '#eb5757']
const colorOf = (id: string) => PALETTE[[...id].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7) % PALETTE.length]!
const sizeOf = (r: unknown) => Buffer.byteLength(JSON.stringify(r))
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** Who may change the board: everyone it is shared with, unless it says only managers (`editors: 'managers'`). */
export function mayEditBoard(a: Artifact, who: RuntimeCaller): boolean {
  if (who.kind === 'employee') return true
  if (who.kind === 'public') return false
  const editors = (a.data.capabilities as { board?: { editors?: string } } | undefined)?.board?.editors
  return editors === 'managers' ? !!who.manager : true
}

const authorOf = (who: RuntimeCaller): ArtifactAuthor => ({
  kind: who.kind,
  id: who.id,
  ...('name' in who && who.name ? { name: who.name } : {}),
})
const actorOf = (who: ArtifactAuthor): Actor =>
  who.kind === 'contact' ? { type: 'contact', id: who.id } : { type: 'system', id: `${who.kind}:${who.id}` }

/** Sets a field of a record by path: `x`, `props.color`, `meta.note`. */
export function setPath(rec: BoardRecord, path: string, value: unknown): BoardRecord {
  const parts = path.split('.')
  if (!parts.length || parts.length > 2 || parts.some((p) => !/^[A-Za-z_][\w]{0,63}$/.test(p)))
    throw new ValidationError(`${path} is not a field of a record`)
  if (parts[0] === 'id' || parts[0] === 'typeName') throw new ValidationError(`${path} can't change`)
  if (parts.length === 1) return { ...rec, [parts[0]!]: value }
  const head = rec[parts[0]!]
  if (!isObj(head)) throw new ValidationError(`${parts[0]} is not an object of ${rec.id}`)
  const next = { ...head }
  if (value === undefined) delete next[parts[1]!]
  else next[parts[1]!] = value
  return { ...rec, [parts[0]!]: next }
}

const MENTION_TYPES = new Set(['note', 'text', 'geo'])

export interface BoardHub {
  /** A runtime call of a page: `board.open`, `board.push`, `board.pull`, `board.presence`, `board.ask`, `board.undo`. */
  call(a: Artifact, who: RuntimeCaller, op: string, args: Record<string, unknown>): Promise<unknown>
  /** The board as the employee reads it. */
  read(a: Artifact): Promise<BoardView & { clock: number; changes: BoardChangeView[] }>
  /** Ops as the employee, applied like anyone's edit, with its cursor shown while it works. */
  apply(
    a: Artifact,
    employee: { id: string; name?: string },
    ops: unknown,
  ): Promise<{ change: string | null; summary: string[]; created: string[]; removed: number; clock: number }>
  /** Undoes a change (the last one of `by` without an id), skipping records changed since. */
  undo(a: Artifact, who: RuntimeCaller, changeId?: string): Promise<{ change: string | null; restored: number; skipped: number }>
  /** Persists what is pending (tests, shutdown). */
  flush(artifactId?: string): Promise<void>
  /** Deletes a board (the artifact was deleted). */
  drop(artifactId: string): Promise<void>
  /** Forgets boards in memory (they are reloaded from the store when opened again). */
  unload(): Promise<void>
}

export function createBoardHub(deps: BoardHubDeps): BoardHub {
  const { records } = deps
  const clock = deps.clock ?? systemClock
  const log = deps.logger ?? silentLogger
  const flushMs = deps.flushMs ?? 750
  defineBoardKinds(records)
  const boards = new Map<string, Promise<Board>>()

  async function loadBoard(a: Artifact): Promise<Board> {
    const board: Board = {
      artifactId: a.id,
      epoch: randomBytes(6).toString('base64url'),
      clock: 0,
      records: new Map(),
      at: new Map(),
      removed: new Map(),
      floor: 0,
      sizes: new Map(),
      bytes: 0,
      schema: boardSchemaJson() as unknown as Record<string, unknown>,
      seeded: false,
      stored: new Map(),
      dirty: new Map(),
      deleted: new Set(),
      presence: new Map(),
      log: [],
      waiters: new Set(),
      chain: Promise.resolve(),
      flushing: Promise.resolve(),
    }
    const head = await records.getByKey<BoardHeadData>('artifact_board', a.id)
    if (head) {
      board.headId = head.id
      board.seeded = head.data.seeded
      board.schema = head.data.schema
    }
    for (let offset = 0; ; offset += 1000) {
      const page = await records.query<BoardRecordData>('artifact_board_record', {
        where: { artifactId: a.id },
        limit: 1000,
        offset,
      })
      for (const r of page.items) {
        const rec = r.data.record as BoardRecord
        board.records.set(rec.id, rec)
        board.sizes.set(rec.id, r.data.size)
        board.bytes += r.data.size
        board.stored.set(rec.id, r.id)
      }
      if (page.items.length < 1000) break
    }
    for (const r of initialRecords()) if (!board.records.has(r.id)) put(board, r)
    return board
  }

  async function boardOf(a: Artifact): Promise<Board> {
    let p = boards.get(a.id)
    if (!p) {
      p = loadBoard(a)
      boards.set(a.id, p)
      p.catch(() => boards.delete(a.id))
    }
    const b = await p
    if (!b.seeded) await serial(b, () => seed(a, b))
    return b
  }

  /** One change at a time per board. */
  function serial<T>(b: Board, fn: () => Promise<T> | T): Promise<T> {
    const run = b.chain.then(fn, fn)
    b.chain = run.catch(() => {})
    return run
  }

  function put(b: Board, rec: BoardRecord) {
    const size = sizeOf(rec)
    b.bytes += size - (b.sizes.get(rec.id) ?? 0)
    b.sizes.set(rec.id, size)
    b.records.set(rec.id, rec)
    b.at.set(rec.id, b.clock)
    b.removed.delete(rec.id)
  }

  function remove(b: Board, id: string) {
    if (!b.records.has(id)) return
    b.bytes -= b.sizes.get(id) ?? 0
    b.sizes.delete(id)
    b.records.delete(id)
    b.at.delete(id)
    b.removed.set(id, b.clock)
    if (b.removed.size > BOARD_LIMITS.tombstones) {
      const oldest = [...b.removed.entries()].sort((x, y) => x[1] - y[1]).slice(0, b.removed.size - BOARD_LIMITS.tombstones)
      for (const [k, c] of oldest) {
        b.removed.delete(k)
        b.floor = Math.max(b.floor, c)
      }
    }
  }

  async function seed(a: Artifact, b: Board) {
    if (b.seeded) return
    b.seeded = true
    const ops = (await deps.seedOf?.(a).catch(() => null)) ?? null
    if (ops?.length) {
      try {
        const res = applyOps(b.records, ops)
        commit(a, b, res.put, res.remove, { kind: 'employee', id: a.data.ownerEmployeeId }, `employee:${a.data.ownerEmployeeId}`)
      } catch (e) {
        log.warn('could not lay out the board it was published with', { artifactId: a.id, err: errorMessage(e) })
      }
    }
    for (const id of b.records.keys()) if (!b.stored.has(id)) b.dirty.set(id, { kind: 'employee', id: a.data.ownerEmployeeId })
    await persist(b)
  }

  // ── Changing a board ───────────────────────────────────────────────────

  /** Applies records and removals as one change: clock, history, persistence, the bus, waiting pulls. */
  function commit(
    a: Artifact,
    b: Board,
    puts: BoardRecord[],
    removes: string[],
    by: ArtifactAuthor,
    session: string,
    summary?: string,
  ): { change: BoardChange | null; removed: string[] } {
    // Removing a shape removes what is inside it and the arrow ends bound to it.
    const gone = new Set(removes.filter((id) => b.records.has(id)))
    let grew = true
    while (grew) {
      grew = false
      for (const r of b.records.values()) {
        if (gone.has(r.id)) continue
        if ((isShape(r) && gone.has(r.parentId)) || (isBinding(r) && (gone.has(r.fromId) || gone.has(r.toId)))) {
          gone.add(r.id)
          grew = true
        }
      }
    }
    for (const r of puts) gone.delete(r.id)
    if (!puts.length && !gone.size) return { change: null, removed: [] }
    const prev = b.clock
    b.clock++
    const before = new Map<string, BoardRecord | null>()
    for (const r of puts) before.set(r.id, b.records.get(r.id) ?? null)
    for (const id of gone) before.set(id, b.records.get(id) ?? null)
    for (const r of puts) {
      put(b, r)
      b.dirty.set(r.id, by)
      b.deleted.delete(r.id)
    }
    for (const id of gone) {
      remove(b, id)
      b.dirty.delete(id)
      b.deleted.add(id)
    }
    const change: BoardChange = {
      id: newId('chg', clock.now()),
      clock: b.clock,
      by,
      at: clock.iso(),
      summary:
        summary ??
        `${puts.length ? `${puts.length} changed` : ''}${puts.length && gone.size ? ', ' : ''}${gone.size ? `${gone.size} removed` : ''}`,
      before,
    }
    b.log.push(change)
    if (b.log.length > BOARD_LIMITS.log) b.log.shift()
    schedule(b)
    const event: BoardEvent = {
      artifactId: a.id,
      epoch: b.epoch,
      clock: b.clock,
      prev,
      put: puts,
      remove: [...gone],
      by,
      session,
      ...(by.kind === 'employee' || summary ? { change: changeView(change) } : {}),
    }
    deps.bus?.publish(BOARD_TOPIC, event)
    wake(b)
    return { change, removed: [...gone] }
  }

  const changeView = (c: BoardChange): BoardChangeView => ({
    id: c.id,
    clock: c.clock,
    by: c.by,
    at: c.at,
    summary: c.summary,
    records: c.before.size,
    ...(c.undone ? { undone: true } : {}),
  })

  function wake(b: Board) {
    const ws = [...b.waiters]
    b.waiters.clear()
    for (const w of ws) w()
  }

  function checkRoom(b: Board, extra: { id: string; size: number }[]) {
    let bytes = b.bytes
    let count = b.records.size
    for (const x of extra) {
      bytes += x.size - (b.sizes.get(x.id) ?? 0)
      if (!b.records.has(x.id)) count++
    }
    if (count > BOARD_LIMITS.records) throw new LimitError(`a board holds at most ${BOARD_LIMITS.records} records`)
    if (bytes > BOARD_LIMITS.boardBytes) throw new LimitError(`a board is at most ${BOARD_LIMITS.boardBytes} bytes`)
  }

  /** A page's edit: each record checked; what can't be taken is answered with the board's own version. */
  async function push(a: Artifact, who: RuntimeCaller, args: BoardPush): Promise<BoardAck> {
    if (!mayEditBoard(a, who)) throw new DeniedError('you can look at this board but not change it')
    const b = await boardOf(a)
    const session = typeof args.session === 'string' ? args.session.slice(0, 64) : `${who.kind}:${who.id}`
    const puts = Array.isArray(args.put) ? args.put : []
    const patches = Array.isArray(args.patch) ? args.patch : []
    const removes = Array.isArray(args.remove) ? args.remove.filter((x): x is string => typeof x === 'string') : []
    if (puts.length + patches.length + removes.length > BOARD_LIMITS.pushRecords)
      throw new LimitError(`at most ${BOARD_LIMITS.pushRecords} records in one push`)
    return serial(b, () => {
      const rejected: { id: string; reason: string }[] = []
      const ok: BoardRecord[] = []
      const seen = new Set<string>()
      const take = (rec: unknown, before: BoardRecord | null) => {
        const id = isObj(rec) && typeof rec.id === 'string' ? rec.id : '?'
        try {
          const v = validateRecord(rec, before)
          if (v.id === 'document:document' && before === null && b.records.has(v.id))
            throw new ValidationError('the board has its document')
          const size = sizeOf(v)
          if (size > BOARD_LIMITS.recordBytes)
            throw new LimitError(
              `${id} is ${size} bytes: a record is at most ${BOARD_LIMITS.recordBytes} (paste a smaller image)`,
            )
          ok.push(v)
          seen.add(v.id)
        } catch (e) {
          rejected.push({ id, reason: errorMessage(e) })
        }
      }
      for (const rec of puts) {
        const id = isObj(rec) && typeof rec.id === 'string' ? rec.id : null
        take(rec, id ? (b.records.get(id) ?? null) : null)
      }
      const gone: string[] = []
      for (const p of patches) {
        if (!isObj(p) || typeof p.id !== 'string' || !isObj(p.set)) {
          rejected.push({ id: '?', reason: 'a patch is { id, set: { field: value } }' })
          continue
        }
        const cur = ok.find((r) => r.id === p.id) ?? b.records.get(p.id)
        if (!cur) {
          // Someone removed it meanwhile: the removal stands.
          gone.push(p.id)
          continue
        }
        try {
          let next = cur
          for (const [path, value] of Object.entries(p.set)) next = setPath(next, path, value)
          const i = ok.findIndex((r) => r.id === p.id)
          if (i >= 0) ok.splice(i, 1)
          take(next, b.records.get(p.id) ?? null)
        } catch (e) {
          rejected.push({ id: p.id, reason: errorMessage(e) })
        }
      }
      try {
        checkRoom(
          b,
          ok.map((r) => ({ id: r.id, size: sizeOf(r) })),
        )
      } catch (e) {
        for (const r of ok) rejected.push({ id: r.id, reason: errorMessage(e) })
        ok.length = 0
      }
      const removable = removes.filter(
        (id) => !seen.has(id) && DOCUMENT_TYPES.has(id.split(':')[0] ?? '') && id !== 'document:document',
      )
      const before = new Map(ok.map((r) => [r.id, b.records.get(r.id) ?? null]))
      const { removed } = commit(a, b, ok, removable, authorOf(who), session)
      mentions(a, who, ok, before)
      // What the page should now have: the board's version of each record it sent, removals it didn't know of.
      const fixPut: BoardRecord[] = [...ok]
      const fixRemove = new Set<string>([...removed, ...gone])
      for (const r of rejected) {
        const cur = b.records.get(r.id)
        if (cur) fixPut.push(cur)
        else if (r.id !== '?') fixRemove.add(r.id)
      }
      if (rejected.length) log.debug('board push: records refused', { artifactId: a.id, rejected: rejected.slice(0, 5) })
      return { epoch: b.epoch, clock: b.clock, put: fixPut, remove: [...fixRemove], rejected }
    })
  }

  /** A note (or text, or label) that now @mentions the employee asks it. */
  function mentions(a: Artifact, who: RuntimeCaller, recs: BoardRecord[], before: Map<string, BoardRecord | null>) {
    if (!deps.onAsk || who.kind !== 'contact') return
    const texts = recs.filter((r): r is ShapeRecord => isShape(r) && MENTION_TYPES.has(r.type))
    if (!texts.length) return
    void (async () => {
      const owner = await deps.ownerOf?.(a).catch(() => null)
      const handles = (owner?.handles ?? []).map((h) => h.replace(/^@/, '').toLowerCase()).filter(Boolean)
      if (!handles.length) return
      const re = new RegExp(`(^|[^\\w@])@(${handles.map((h) => h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'i')
      const b = await boardOf(a)
      for (const s of texts) {
        const now = shapeText(s)
        const was = before.get(s.id)
        if (!re.test(now) || (was && isShape(was) && re.test(shapeText(was)))) continue
        deps.onAsk!(a, { artifactId: a.id, by: authorOf(who), text: now, shapes: [viewShape(s, b.records)], mention: true })
      }
    })().catch((e) => log.warn('board mention check failed', { err: errorMessage(e) }))
  }

  async function pull(
    a: Artifact,
    args: { since?: unknown; epoch?: unknown; wait?: unknown },
    who?: RuntimeCaller,
  ): Promise<BoardPull> {
    const b = await boardOf(a)
    const since = typeof args.since === 'number' && Number.isInteger(args.since) ? args.since : -1
    const wait = Math.min(Math.max(0, Number(args.wait) || 0), BOARD_LIMITS.maxWaitMs)
    const fresh = since >= 0 && args.epoch === b.epoch && since >= b.floor
    if (fresh && wait && b.clock <= since) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(t)
          b.waiters.delete(done)
          resolve()
        }
        const t = setTimeout(done, wait)
        b.waiters.add(done)
      })
    }
    const presence = presenceOf(b, who)
    if (!fresh || since > b.clock)
      return { epoch: b.epoch, clock: b.clock, reset: true, put: [...b.records.values()], remove: [], presence }
    const put: BoardRecord[] = []
    for (const [id, at] of b.at) if (at > since) put.push(b.records.get(id)!)
    const remove: string[] = []
    for (const [id, at] of b.removed) if (at > since) remove.push(id)
    return { epoch: b.epoch, clock: b.clock, put, remove, presence }
  }

  // ── Presence ─────────────────────────────────────────────────────────────

  function presenceOf(b: Board, who?: RuntimeCaller): BoardPresence[] {
    const now = clock.now()
    const out: BoardPresence[] = []
    for (const [k, p] of b.presence) {
      if (now - p.at > (p.employee ? BOARD_LIMITS.employeePresenceMs : BOARD_LIMITS.presenceMs)) b.presence.delete(k)
      else if (!who || p.session !== `${who.kind}:${who.id}`) out.push(p)
    }
    return out
  }

  function setPresence(a: Artifact, b: Board, p: BoardPresence) {
    b.presence.set(p.session, p)
    const e: BoardPresenceEvent = { artifactId: a.id, presence: [p], gone: [] }
    deps.bus?.publish(BOARD_PRESENCE_TOPIC, e)
  }

  async function presence(a: Artifact, who: RuntimeCaller, args: Record<string, unknown>) {
    if (who.kind === 'public') return { ok: false }
    const b = await boardOf(a)
    const session = typeof args.session === 'string' ? args.session.slice(0, 64) : `${who.kind}:${who.id}`
    if (args.gone === true) {
      b.presence.delete(session)
      deps.bus?.publish(BOARD_PRESENCE_TOPIC, { artifactId: a.id, presence: [], gone: [session] } satisfies BoardPresenceEvent)
      return { ok: true }
    }
    const c = args.cursor
    const cursor =
      isObj(c) && typeof c.x === 'number' && typeof c.y === 'number' && Number.isFinite(c.x) && Number.isFinite(c.y)
        ? { x: c.x, y: c.y }
        : null
    const selection = Array.isArray(args.selection)
      ? args.selection.filter((x): x is string => typeof x === 'string' && x.startsWith('shape:')).slice(0, 100)
      : []
    setPresence(a, b, {
      session,
      kind: who.kind,
      id: who.id,
      name: ('name' in who && who.name) || 'Someone',
      color: colorOf(who.id),
      cursor,
      selection,
      pageId: typeof args.pageId === 'string' && args.pageId.startsWith('page:') ? args.pageId : 'page:page',
      at: clock.now(),
    })
    return { ok: true }
  }

  // ── Persisting ───────────────────────────────────────────────────────────

  function schedule(b: Board) {
    if (b.timer) return
    b.timer = setTimeout(() => {
      b.timer = undefined
      persist(b).catch((e) => log.warn('could not save the board', { artifactId: b.artifactId, err: errorMessage(e) }))
    }, flushMs)
    ;(b.timer as { unref?: () => void }).unref?.()
  }

  function persist(b: Board): Promise<void> {
    const run = b.flushing.then(async () => {
      const dirty = [...b.dirty]
      const deleted = [...b.deleted]
      b.dirty.clear()
      b.deleted.clear()
      const now = clock.iso()
      for (const [id, by] of dirty) {
        const rec = b.records.get(id)
        if (!rec) continue
        const data = { record: rec, size: b.sizes.get(id) ?? sizeOf(rec), updatedBy: by, updatedAt: now }
        const storedId = b.stored.get(id)
        try {
          if (storedId) await records.update<BoardRecordData>('artifact_board_record', storedId, data, { actor: actorOf(by) })
          else {
            const r = await records.create<BoardRecordData>(
              'artifact_board_record',
              { artifactId: b.artifactId, recordId: id, typeName: rec.typeName, ...data },
              { key: `${b.artifactId}|${id}`, actor: actorOf(by) },
            )
            b.stored.set(id, r.id)
          }
        } catch (e) {
          if (isMpError(e, 'conflict') || isMpError(e, 'not_found')) {
            const r = await records.getByKey<BoardRecordData>('artifact_board_record', `${b.artifactId}|${id}`)
            if (r) {
              await records.update<BoardRecordData>('artifact_board_record', r.id, data, { actor: actorOf(by) })
              b.stored.set(id, r.id)
            } else {
              const c = await records.create<BoardRecordData>(
                'artifact_board_record',
                { artifactId: b.artifactId, recordId: id, typeName: rec.typeName, ...data },
                { key: `${b.artifactId}|${id}`, actor: actorOf(by) },
              )
              b.stored.set(id, c.id)
            }
          } else throw e
        }
      }
      for (const id of deleted) {
        const storedId = b.stored.get(id)
        b.stored.delete(id)
        if (storedId) await records.delete('artifact_board_record', storedId).catch(() => {})
      }
      const head = { schema: b.schema, seeded: b.seeded, records: b.records.size, bytes: b.bytes, updatedAt: now }
      if (b.headId) await records.update<BoardHeadData>('artifact_board', b.headId, head)
      else {
        const h = await records
          .create<BoardHeadData>('artifact_board', { artifactId: b.artifactId, ...head }, { key: b.artifactId })
          .catch(async (e) => {
            if (!isMpError(e, 'conflict')) throw e
            return (await records.getByKey<BoardHeadData>('artifact_board', b.artifactId)) as StoredRecord<BoardHeadData>
          })
        b.headId = h.id
      }
    })
    b.flushing = run.catch(() => {})
    return run
  }

  // ── The employee ─────────────────────────────────────────────────────────

  function employeePresence(a: Artifact, b: Board, employee: { id: string; name?: string }, touched: string[]) {
    const boxes = touched
      .map((id) => b.records.get(id))
      .filter(isShape)
      .map((s) => pageBox(s, b.records))
    const u = union(boxes)
    setPresence(a, b, {
      session: `employee:${employee.id}`,
      kind: 'employee',
      id: employee.id,
      name: employee.name ?? 'The employee',
      color: '#5e6ad2',
      cursor: u ? center(u) : null,
      selection: touched.slice(0, 100),
      pageId: 'page:page',
      at: clock.now(),
      employee: true,
    })
  }

  async function undo(a: Artifact, who: RuntimeCaller, changeId?: string) {
    if (!mayEditBoard(a, who)) throw new DeniedError('you can look at this board but not change it')
    const b = await boardOf(a)
    return serial(b, async () => {
      const c = changeId
        ? b.log.find((x) => x.id === changeId)
        : [...b.log].reverse().find((x) => !x.undone && x.by.kind === who.kind && x.by.id === who.id)
      if (!c)
        throw new ValidationError(
          changeId ? `no change ${changeId} to undo (only recent changes can be)` : 'nothing of yours to undo',
        )
      if (c.undone) throw new ValidationError(`${c.id} was undone already`)
      const puts: BoardRecord[] = []
      const removes: string[] = []
      let skipped = 0
      for (const [id, was] of c.before) {
        const changedSince = (b.at.get(id) ?? b.removed.get(id) ?? -1) > c.clock
        if (changedSince) {
          skipped++
          continue
        }
        if (was) puts.push(was)
        else if (b.records.has(id)) removes.push(id)
      }
      c.undone = true
      const name = 'name' in who && who.name ? who.name : who.kind === 'employee' ? 'The employee' : 'Someone'
      const r = commit(a, b, puts, removes, authorOf(who), `${who.kind}:${who.id}`, `${name} undid: ${c.summary}`)
      if (who.kind === 'employee')
        employeePresence(
          a,
          b,
          { id: who.id, name },
          puts.map((p) => p.id),
        )
      await persist(b)
      return { change: r.change?.id ?? null, restored: puts.length + removes.length, skipped }
    })
  }

  async function ask(a: Artifact, who: RuntimeCaller, args: Record<string, unknown>) {
    if (who.kind === 'public') throw new DeniedError('sign in to ask the employee')
    const b = await boardOf(a)
    const text = typeof args.text === 'string' ? args.text.trim().slice(0, 4000) : ''
    const ids = Array.isArray(args.selection) ? args.selection.filter((x): x is string => typeof x === 'string').slice(0, 50) : []
    const shapes = ids
      .map((id) => b.records.get(shapeIdOf(id)))
      .filter(isShape)
      .map((s) => viewShape(s, b.records))
    if (!text && !shapes.length) throw new ValidationError('ask with a question, a selection, or both')
    deps.onAsk?.(a, { artifactId: a.id, by: authorOf(who), text, shapes, mention: false })
    return { ok: true }
  }

  return {
    async call(a, who, op, args) {
      if (a.data.kind !== 'whiteboard') throw new ValidationError(`${op} is for whiteboards: this artifact is a ${a.data.kind}`)
      switch (op) {
        case 'board.open': {
          const b = await boardOf(a)
          const owner = (await deps.ownerOf?.(a).catch(() => null)) ?? { handles: [] }
          const session =
            typeof args.session === 'string' && /^[\w:.-]{1,64}$/.test(args.session) ? args.session : `${who.kind}:${who.id}`
          return {
            epoch: b.epoch,
            clock: b.clock,
            put: [...b.records.values()],
            remove: [],
            reset: true,
            presence: presenceOf(b, who),
            schema: b.schema,
            editable: mayEditBoard(a, who),
            me: {
              session,
              id: who.id,
              name: ('name' in who && who.name) || (who.kind === 'public' ? 'Guest' : 'Someone'),
              color: colorOf(who.id),
            },
            owner: { id: a.data.ownerEmployeeId, ...(owner.name ? { name: owner.name } : {}), handles: owner.handles },
            changes: b.log
              .filter((c) => c.by.kind === 'employee')
              .slice(-10)
              .map(changeView),
          } satisfies BoardOpen
        }
        case 'board.push':
          return push(a, who, args as unknown as BoardPush)
        case 'board.pull':
          return pull(a, args, who)
        case 'board.presence':
          return presence(a, who, args)
        case 'board.ask':
          return ask(a, who, args)
        case 'board.undo':
          return undo(a, who, typeof args.change === 'string' ? args.change : undefined)
        default:
          throw new ValidationError(`no board op ${op}`)
      }
    },

    async read(a) {
      if (a.data.kind !== 'whiteboard') throw new ValidationError(`${a.id} is a ${a.data.kind}, not a whiteboard`)
      const b = await boardOf(a)
      return { ...viewBoard(b.records), clock: b.clock, changes: b.log.slice(-10).map(changeView) }
    },

    async apply(a, employee, ops) {
      if (a.data.kind !== 'whiteboard') throw new ValidationError(`${a.id} is a ${a.data.kind}, not a whiteboard`)
      const list = Array.isArray(ops) ? ops : []
      const who: RuntimeCaller = { kind: 'employee', id: employee.id, ...(employee.name ? { name: employee.name } : {}) }
      if (list.length === 1 && isObj(list[0]) && list[0].op === 'undo') {
        const r = await undo(a, who, typeof list[0].change === 'string' ? list[0].change : undefined)
        const b = await boardOf(a)
        return {
          change: r.change,
          summary: [`undid ${r.restored} records${r.skipped ? `, ${r.skipped} changed since were left` : ''}`],
          created: [],
          removed: 0,
          clock: b.clock,
        }
      }
      if (list.some((o) => isObj(o) && o.op === 'undo'))
        throw new ValidationError('undo goes alone: { ops: [{ op: "undo", change? }] }')
      const b = await boardOf(a)
      return serial(b, async () => {
        const res: OpsResult = applyOps(b.records, list)
        checkRoom(
          b,
          res.put.map((r) => ({ id: r.id, size: sizeOf(r) })),
        )
        const by: ArtifactAuthor = { kind: 'employee', id: employee.id, ...(employee.name ? { name: employee.name } : {}) }
        const { change, removed } = commit(
          a,
          b,
          res.put,
          res.remove,
          by,
          `employee:${employee.id}`,
          `${employee.name ?? 'The employee'}: ${res.summary.join('; ')}`.slice(0, 500),
        )
        employeePresence(a, b, employee, res.touched)
        await persist(b)
        return { change: change?.id ?? null, summary: res.summary, created: res.created, removed: removed.length, clock: b.clock }
      })
    },

    undo,

    async flush(artifactId) {
      const list = artifactId ? [boards.get(artifactId)].filter(Boolean) : [...boards.values()]
      for (const p of list) {
        const b = await p!
        await b.chain
        if (b.timer) {
          clearTimeout(b.timer)
          b.timer = undefined
        }
        await persist(b)
      }
    },

    async drop(artifactId) {
      const p = boards.get(artifactId)
      boards.delete(artifactId)
      if (p) {
        const b = await p.catch(() => null)
        if (b?.timer) clearTimeout(b.timer)
        if (b) wake(b)
      }
      for (;;) {
        const page = await records.query('artifact_board_record', { where: { artifactId }, limit: 500 })
        if (!page.items.length) break
        for (const r of page.items) await records.delete('artifact_board_record', r.id).catch(() => {})
      }
      const head = await records.getByKey('artifact_board', artifactId)
      if (head) await records.delete('artifact_board', head.id).catch(() => {})
    },

    async unload() {
      await this.flush()
      for (const p of boards.values()) {
        const b = await p.catch(() => null)
        if (b) wake(b)
      }
      boards.clear()
    },
  }
}
