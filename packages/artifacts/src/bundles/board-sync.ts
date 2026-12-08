/**
 * The page's side of a whiteboard's sync (docs/spec.md#whiteboards), without tldraw: it sends this page's changes in
 * order (one push in flight, the next batched), applies everyone else's, and keeps the two from overwriting each
 * other. The server orders every change (its clock) and answers a push with the records as it has them now (merged
 * field by field with others' changes); a record this page changed and hasn't heard back about yet isn't overwritten
 * by someone else's older version, and someone's newer one is applied once the push is answered.
 */

export type Rec = { id: string; typeName: string; [k: string]: unknown }

/** The record types the server keeps (the document's); cameras, selections and cursors stay in the page. */
export const SYNCED_TYPES = new Set(['document', 'page', 'shape', 'binding', 'asset'])

export interface PushArgs {
  session: string
  put?: Rec[]
  patch?: { id: string; set: Record<string, unknown> }[]
  remove?: string[]
}

export interface Ack {
  epoch: string
  clock: number
  put: Rec[]
  remove: string[]
  rejected: { id: string; reason: string }[]
}

export interface Pull {
  epoch: string
  clock: number
  reset?: boolean
  put: Rec[]
  remove: string[]
}

/** A change someone made, as the server relays it. */
export interface RemoteChange {
  epoch: string
  clock: number
  prev: number
  put: Rec[]
  remove: string[]
  session: string
}

export interface BoardSyncDeps {
  session: string
  push(args: PushArgs): Promise<Ack>
  pull(since: number, epoch: string): Promise<Pull>
  /** Applies records from elsewhere to the page's store (never reported back as local changes). */
  apply(put: Rec[], remove: string[], reset: boolean): void
  /** Something went wrong that the page should say (a push refused, the board unreachable). */
  onError?(message: string): void
  /** Ms to gather changes before pushing. Default 60. */
  batchMs?: number
  setTimer?: (fn: () => void, ms: number) => unknown
}

/** The fields that differ between two versions of a record: `x`, `props.color`, `meta.k` (two levels deep). */
export function diffRecord(from: Rec, to: Rec): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b)
  for (const k of new Set([...Object.keys(from), ...Object.keys(to)])) {
    if (k === 'id' || k === 'typeName') continue
    const a = from[k]
    const b = to[k]
    if (same(a, b)) continue
    const nested = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
    if ((k === 'props' || k === 'meta') && nested(a) && nested(b)) {
      for (const p of new Set([...Object.keys(a), ...Object.keys(b)])) if (!same(a[p], b[p])) out[`${k}.${p}`] = b[p]
    } else out[k] = b
  }
  return out
}

export class BoardSync {
  epoch = ''
  clock = 0
  /** Local changes not sent yet: new or replaced records, field changes, removals. */
  private queue = { put: new Map<string, Rec>(), patch: new Map<string, Record<string, unknown>>(), remove: new Set<string>() }
  /** Ids sent in the push in flight. */
  private inFlight = new Set<string>()
  /** Someone else's version of a record this page is changing: applied after the push, when it's newer. */
  private deferred = new Map<string, { clock: number; rec: Rec | null }>()
  private sending = false
  private timer: unknown = null
  private pulling = false
  private stopped = false

  constructor(private d: BoardSyncDeps) {}

  /** Starts from what `board.open` gave. */
  load(o: { epoch: string; clock: number }) {
    this.epoch = o.epoch
    this.clock = o.clock
  }

  stop() {
    this.stopped = true
  }

  /** Whether this page has changes of its own not answered yet (to the record, or at all). */
  busy(id?: string) {
    if (id === undefined) return this.sending || this.queue.put.size + this.queue.patch.size + this.queue.remove.size > 0
    return this.inFlight.has(id) || this.queue.put.has(id) || this.queue.patch.has(id) || this.queue.remove.has(id)
  }

  /** This page's changes (from the store's listener: the user's, document records only). */
  local(changes: { added?: Rec[]; updated?: [Rec, Rec][]; removed?: Rec[] }) {
    for (const r of changes.added ?? []) {
      if (!SYNCED_TYPES.has(r.typeName)) continue
      this.queue.remove.delete(r.id)
      this.queue.patch.delete(r.id)
      this.queue.put.set(r.id, r)
    }
    for (const [from, to] of changes.updated ?? []) {
      if (!SYNCED_TYPES.has(to.typeName)) continue
      if (this.queue.put.has(to.id)) {
        this.queue.put.set(to.id, to)
        continue
      }
      const set = diffRecord(from, to)
      if (!Object.keys(set).length) continue
      this.queue.patch.set(to.id, { ...(this.queue.patch.get(to.id) ?? {}), ...set })
    }
    for (const r of changes.removed ?? []) {
      if (!SYNCED_TYPES.has(r.typeName)) continue
      const wasNew = this.queue.put.delete(r.id)
      this.queue.patch.delete(r.id)
      if (!wasNew || this.inFlight.has(r.id)) this.queue.remove.add(r.id)
    }
    this.schedule()
  }

  private schedule() {
    if (this.timer || this.stopped) return
    const set = this.d.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
    this.timer = set(() => {
      this.timer = null
      void this.flush()
    }, this.d.batchMs ?? 60)
  }

  /** Sends what is queued (one push at a time, in order). Resolves when nothing is left. */
  async flush(): Promise<void> {
    if (this.sending || this.stopped) return
    const q = this.queue
    if (!q.put.size && !q.patch.size && !q.remove.size) return
    this.queue = { put: new Map(), patch: new Map(), remove: new Set() }
    const args: PushArgs = {
      session: this.d.session,
      ...(q.put.size ? { put: [...q.put.values()] } : {}),
      ...(q.patch.size ? { patch: [...q.patch].map(([id, set]) => ({ id, set })) } : {}),
      ...(q.remove.size ? { remove: [...q.remove] } : {}),
    }
    this.inFlight = new Set([...q.put.keys(), ...q.patch.keys(), ...q.remove])
    this.sending = true
    try {
      const ack = await this.d.push(args)
      this.answered(ack)
    } catch (e) {
      // Not taken: what the board has wins (pull it again); the change is lost, and the page says so.
      this.d.onError?.(e instanceof Error ? e.message : String(e))
      this.inFlight.clear()
      this.sending = false
      await this.catchUp(true)
      return
    }
    this.sending = false
    if (this.queue.put.size || this.queue.patch.size || this.queue.remove.size) return this.flush()
  }

  /** A push was answered: the board's versions of what it sent, unless this page changed them again since. */
  private answered(ack: Ack) {
    if (ack.epoch !== this.epoch) {
      this.inFlight.clear()
      void this.catchUp(true)
      return
    }
    const later = (id: string) => this.queue.put.has(id) || this.queue.patch.has(id) || this.queue.remove.has(id)
    const put: Rec[] = []
    const remove: string[] = []
    for (const r of ack.put) if (!later(r.id)) put.push(r)
    for (const id of ack.remove) if (!later(id)) remove.push(id)
    // Someone else's change to these that the server ordered after this push wins.
    for (const id of this.inFlight) {
      const d = this.deferred.get(id)
      if (!d) continue
      this.deferred.delete(id)
      if (d.clock <= ack.clock || later(id)) continue
      const i = put.findIndex((r) => r.id === id)
      if (i >= 0) put.splice(i, 1)
      if (d.rec) put.push(d.rec)
      else remove.push(id)
    }
    if (ack.rejected.length) this.d.onError?.(ack.rejected[0]!.reason)
    this.inFlight.clear()
    if (put.length || remove.length) this.d.apply(put, remove, false)
    if (ack.clock > this.clock && ack.clock === this.clock + 1) this.clock = ack.clock
    else if (ack.clock > this.clock) void this.catchUp(false)
  }

  /** Someone's change, relayed: applied unless it's this page's own or a record this page is changing. */
  remote(c: RemoteChange) {
    if (this.stopped) return
    if (c.epoch !== this.epoch || c.prev > this.clock) return void this.catchUp(c.epoch !== this.epoch)
    if (c.clock <= this.clock) return
    this.clock = c.clock
    if (c.session === this.d.session) return
    this.applyRemote(c.clock, c.put, c.remove, false)
  }

  private applyRemote(clock: number, put: Rec[], remove: string[], reset: boolean) {
    const p: Rec[] = []
    const r: string[] = []
    for (const rec of put) {
      if (this.busy(rec.id)) this.deferred.set(rec.id, { clock, rec })
      else p.push(rec)
    }
    for (const id of remove) {
      if (this.busy(id)) this.deferred.set(id, { clock, rec: null })
      else r.push(id)
    }
    if (p.length || r.length || reset) this.d.apply(p, r, reset)
  }

  /** Pulls what changed since this page's clock (everything with `reset`, or when the server says so). */
  async catchUp(reset: boolean): Promise<void> {
    if (this.pulling || this.stopped) return
    this.pulling = true
    try {
      const got = await this.d.pull(reset ? -1 : this.clock, this.epoch)
      this.epoch = got.epoch
      if (got.reset) {
        // Everything again: this page's unanswered changes stay on top (they'll be answered).
        this.clock = got.clock
        this.applyRemote(got.clock, got.put, [], true)
      } else if (got.clock >= this.clock) {
        this.clock = got.clock
        this.applyRemote(got.clock, got.put, got.remove, false)
      }
    } catch (e) {
      this.d.onError?.(e instanceof Error ? e.message : String(e))
    } finally {
      this.pulling = false
    }
  }

  /** The result of a long poll (`board.pull` with `wait`): the same as catching up. */
  pulled(got: Pull) {
    if (got.epoch !== this.epoch || got.reset) {
      this.epoch = got.epoch
      this.clock = got.clock
      this.applyRemote(got.clock, got.put, [], true)
      return
    }
    if (got.clock <= this.clock && !got.put.length && !got.remove.length) return
    this.clock = Math.max(this.clock, got.clock)
    this.applyRemote(got.clock, got.put, got.remove, false)
  }
}
