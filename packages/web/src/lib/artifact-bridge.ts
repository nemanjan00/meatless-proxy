import {
  ARTIFACT_BRIDGE_VERSION,
  ARTIFACT_RPC_OPS,
  ARTIFACT_RUNTIME_LIMITS,
  type ArtifactRpc,
  type ArtifactRpcOp,
  BOARD_RPC_OPS,
} from '@mp/api'

/**
 * The host side of the artifact runtime bridge (docs/spec.md#artifact-runtime). An artifact page (an opaque origin in a
 * sandboxed frame) posts `{ vegan: 1, id, op, args }`; the artifact page of the UI checks each message here before it
 * relays it to `POST /api/artifacts/:id/rpc` as the signed-in viewer. The server checks everything again: this is the
 * first gate, so a page can't make the UI send malformed or oversized requests.
 */

/** What the page asks of the host itself, not the server: its state before a reload with a new version. */
export const HOT_SNAPSHOT = 'hot.snapshot'

export type BridgeRequest =
  | { id: string; rpc: ArtifactRpc; snapshot?: undefined }
  | { id: string; rpc?: undefined; snapshot: { data: unknown } }

export type BridgeParse = { ok: true; req: BridgeRequest } | { ok: false; error: string; id?: string }

const ID_RE = /^[\w-]{1,64}$/
const NAME_MAX = 128
const COLLECTION_RE = /^[A-Za-z0-9][\w.-]{0,63}$/
const FIELD_RE = /^[A-Za-z_][\w.]{0,127}$/
const WHERE_OPS = ['$gt', '$gte', '$lt', '$lte', '$ne', '$in', '$contains']
const QUERY_MAX = 500
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/

const isPlain = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype

/** The JSON bytes of a value, or Infinity when it can't be serialized (cycles, BigInt). */
export function jsonBytes(v: unknown): number {
  try {
    const s = JSON.stringify(v)
    return s === undefined ? 0 : new TextEncoder().encode(s).length
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

class Bad extends Error {}
const bad = (m: string): never => {
  throw new Bad(m)
}

const str = (args: Record<string, unknown>, k: string, max = NAME_MAX, re?: RegExp): string => {
  const v = args[k]
  if (typeof v !== 'string' || !v || v.length > max) bad(`${k} must be a string of 1 to ${max} characters`)
  if (re && !re.test(v as string)) bad(`${k} has characters it may not have`)
  return v as string
}
const optVersion = (args: Record<string, unknown>) => {
  const v = args.ifVersion
  if (v !== undefined && (!Number.isInteger(v) || (v as number) < 0)) bad('ifVersion must be a whole number')
}
const doc = (args: Record<string, unknown>, k: string) => {
  if (!isPlain(args[k])) bad(`${k} must be an object`)
  if (jsonBytes(args[k]) > ARTIFACT_RUNTIME_LIMITS.docBytes) bad(`${k} is over ${ARTIFACT_RUNTIME_LIMITS.docBytes} bytes`)
}

function checkWhere(where: unknown) {
  if (!isPlain(where)) bad('where must be an object')
  const w = where as Record<string, unknown>
  if (Object.keys(w).length > 20) bad('where has at most 20 conditions')
  for (const [field, cond] of Object.entries(w)) {
    if (!FIELD_RE.test(field)) bad(`where field ${field} is not a field name`)
    if (isPlain(cond)) {
      const ks = Object.keys(cond)
      if (!ks.length || ks.some((k) => !WHERE_OPS.includes(k))) bad(`where.${field} uses an operator it doesn't know`)
    }
  }
  if (jsonBytes(w) > 8 * 1024) bad('where is too large')
}

/** Checks the args of one op; throws `Bad` with what's wrong. */
function checkArgs(op: ArtifactRpcOp, a: Record<string, unknown>) {
  switch (op) {
    case 'hello':
    case 'viewer.keys':
    case 'files.list':
    case 'ask.list':
      return
    case 'db.get':
      str(a, 'collection', 64, COLLECTION_RE)
      str(a, 'id')
      return
    case 'db.query':
      str(a, 'collection', 64, COLLECTION_RE)
      if (a.where !== undefined) checkWhere(a.where)
      if (a.orderBy !== undefined) {
        const o = a.orderBy
        if (!isPlain(o) || typeof o.field !== 'string' || !FIELD_RE.test(o.field)) bad('orderBy must be { field, dir? }')
        const d = (o as Record<string, unknown>).dir
        if (d !== undefined && d !== 'asc' && d !== 'desc') bad('orderBy.dir is asc or desc')
      }
      if (a.limit !== undefined && (!Number.isInteger(a.limit) || (a.limit as number) < 1 || (a.limit as number) > QUERY_MAX))
        bad(`limit is 1 to ${QUERY_MAX}`)
      if (a.after !== undefined) str(a, 'after', 512)
      if (a.since !== undefined && (typeof a.since !== 'string' || Number.isNaN(Date.parse(a.since))))
        bad('since must be an ISO time')
      return
    case 'db.set':
      str(a, 'collection', 64, COLLECTION_RE)
      if (a.id !== undefined && a.id !== null) str(a, 'id')
      doc(a, 'value')
      optVersion(a)
      return
    case 'db.update':
      str(a, 'collection', 64, COLLECTION_RE)
      str(a, 'id')
      doc(a, 'patch')
      optVersion(a)
      return
    case 'db.delete':
      str(a, 'collection', 64, COLLECTION_RE)
      str(a, 'id')
      optVersion(a)
      return
    case 'viewer.get':
    case 'viewer.delete':
      str(a, 'key')
      return
    case 'viewer.set':
      str(a, 'key')
      if (!('value' in a)) bad('value is required')
      if (jsonBytes(a.value) > ARTIFACT_RUNTIME_LIMITS.docBytes) bad(`value is over ${ARTIFACT_RUNTIME_LIMITS.docBytes} bytes`)
      return
    case 'files.upload': {
      str(a, 'name', 255)
      if (typeof a.type !== 'string' || a.type.length > 255) bad('type must be a string')
      const b = a.base64
      const max = Math.ceil((ARTIFACT_RUNTIME_LIMITS.fileBytes * 4) / 3) + 4
      if (typeof b !== 'string' || !b) bad('base64 must be the file as base64')
      if ((b as string).length > max) bad(`the file is over ${ARTIFACT_RUNTIME_LIMITS.fileBytes} bytes`)
      if (!BASE64_RE.test(b as string)) bad('base64 is not base64')
      return
    }
    case 'files.get':
    case 'ask.get':
      str(a, 'id')
      return
    case 'ask.create':
      str(a, 'question', ARTIFACT_RUNTIME_LIMITS.questionChars)
      return
    case 'query.run':
      str(a, 'name', 64, COLLECTION_RE)
      if (a.args !== undefined && !isPlain(a.args)) bad('args must be an object')
      if (jsonBytes(a.args ?? {}) > 32 * 1024) bad('args are too large')
      return
    // A whiteboard's calls: shapes the server checks against tldraw's schema; here only their shape and size.
    case 'board.open':
      if (a.session !== undefined) str(a, 'session', 64, ID_RE)
      return
    case 'board.push': {
      str(a, 'session', 64, ID_RE)
      for (const k of ['put', 'patch', 'remove'] as const)
        if (a[k] !== undefined && (!Array.isArray(a[k]) || (a[k] as unknown[]).length > BOARD_PUSH_MAX))
          bad(`${k} is a list of at most ${BOARD_PUSH_MAX}`)
      if (jsonBytes(a) > BOARD_PUSH_BYTES) bad(`a push is at most ${BOARD_PUSH_BYTES} bytes`)
      return
    }
    case 'board.pull':
      if (a.since !== undefined && !Number.isInteger(a.since)) bad('since is a clock')
      if (a.epoch !== undefined) str(a, 'epoch', 64)
      if (a.wait !== undefined && (typeof a.wait !== 'number' || a.wait < 0 || a.wait > 30_000)) bad('wait is 0 to 30000 ms')
      return
    case 'board.presence':
      str(a, 'session', 64, ID_RE)
      if (jsonBytes(a) > 8 * 1024) bad('presence is at most 8 KB')
      return
    case 'board.ask':
      if (a.text !== undefined && (typeof a.text !== 'string' || a.text.length > ARTIFACT_RUNTIME_LIMITS.questionChars))
        bad(`text is at most ${ARTIFACT_RUNTIME_LIMITS.questionChars} characters`)
      if (a.selection !== undefined && (!Array.isArray(a.selection) || a.selection.length > 100))
        bad('selection is at most 100 ids')
      return
    case 'board.undo':
      if (a.change !== undefined) str(a, 'change', 64)
      return
  }
}

/** A whiteboard push: records at most, and bytes at most (an image pasted inline is the big one). */
const BOARD_PUSH_MAX = 2000
const BOARD_PUSH_BYTES = 4 * 1024 * 1024

/** Checks a message from an artifact page. Only well-formed requests for known ops pass. */
export function parseBridgeRequest(data: unknown): BridgeParse {
  if (!isPlain(data) || data.vegan !== ARTIFACT_BRIDGE_VERSION) return { ok: false, error: 'not a bridge message' }
  const id = data.id
  if (typeof id !== 'string' || !ID_RE.test(id)) return { ok: false, error: 'id must be 1 to 64 letters, digits, _ or -' }
  const op = data.op
  const args = data.args === undefined ? {} : data.args
  if (!isPlain(args)) return { ok: false, error: 'args must be an object', id }
  if (op === HOT_SNAPSHOT) return { ok: true, req: { id, snapshot: { data: args.data } } }
  if (typeof op !== 'string' || !(ARTIFACT_RPC_OPS as readonly string[]).includes(op))
    return { ok: false, error: `unknown op ${String(op).slice(0, 40)}`, id }
  try {
    checkArgs(op as ArtifactRpcOp, args)
  } catch (e) {
    if (e instanceof Bad) return { ok: false, error: `${op}: ${e.message}`, id }
    throw e
  }
  return { ok: true, req: { id, rpc: { op, args } as ArtifactRpc } }
}

/** Ops that change something: they count against the tighter write budget. */
export const WRITE_OPS: readonly ArtifactRpcOp[] = [
  'db.set',
  'db.update',
  'db.delete',
  'viewer.set',
  'viewer.delete',
  'files.upload',
  'ask.create',
]

export interface RateLimits {
  /** Requests per window. */
  requests: number
  /** Writes per window. */
  writes: number
  windowMs: number
}

export const BRIDGE_RATE_LIMITS: RateLimits = { requests: 30, writes: 10, windowMs: 10_000 }
/** A whiteboard's calls (cursors, edits as they happen): a budget of their own. */
export const BOARD_RATE_LIMITS: RateLimits = { requests: 250, writes: 120, windowMs: 10_000 }
/** Live queries: a dashboard asks for every panel at once. */
export const QUERY_RATE_LIMITS: RateLimits = { requests: 150, writes: 0, windowMs: 10_000 }

/** A sliding-window limiter for one frame: `take(op)` is false when the page is over its budget. */
export function createRateLimiter(
  limits: RateLimits = BRIDGE_RATE_LIMITS,
  now: () => number = Date.now,
  boardLimits: RateLimits = BOARD_RATE_LIMITS,
) {
  const bucket = (l: RateLimits) => {
    const all: number[] = []
    const writes: number[] = []
    const prune = (xs: number[], t: number) => {
      while (xs.length && xs[0]! <= t - l.windowMs) xs.shift()
    }
    return (write: boolean) => {
      const t = now()
      prune(all, t)
      prune(writes, t)
      if (all.length >= l.requests || (write && writes.length >= l.writes)) return false
      all.push(t)
      if (write) writes.push(t)
      return true
    }
  }
  const page = bucket(limits)
  const board = bucket(boardLimits)
  const queries = bucket(QUERY_RATE_LIMITS)
  return {
    take(op: ArtifactRpcOp): boolean {
      if (BOARD_RPC_OPS.includes(op)) return board(op === 'board.push' || op === 'board.ask' || op === 'board.undo')
      if (op === 'query.run') return queries(false)
      return page(WRITE_OPS.includes(op))
    },
  }
}

/** An error as the page gets it. */
export function bridgeError(e: unknown): { code: string; message: string } {
  const err = e as { code?: unknown; message?: unknown }
  return {
    code: typeof err?.code === 'string' ? err.code : 'error',
    message: typeof err?.message === 'string' ? err.message : String(e),
  }
}
