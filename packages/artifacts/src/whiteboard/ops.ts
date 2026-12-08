import { randomBytes } from 'node:crypto'
import { ValidationError } from '@mp/core'
import {
  type Box,
  type RecordMap,
  center,
  childrenOf,
  contentBounds,
  descendantsOf,
  isBinding,
  isShape,
  originOf,
  pageBox,
  union,
} from './geometry.ts'
import { type Direction, type LayoutStyle, layoutNodes } from './layout.ts'
import {
  type BoardRecord,
  COLORS,
  DASHES,
  FILLS,
  FONTS,
  GEOS,
  NOTE_SIZE,
  PAGE_ID,
  type ShapeRecord,
  SIZES,
  indexBetween,
  newArrowBinding,
  newShape,
  richText,
  validateRecord,
} from './tl.ts'
import { shortId } from './view.ts'

/**
 * What the employee does to a board (`whiteboard.apply`), as pure functions of the board's records: each op becomes
 * records to put and ids to remove, checked against tldraw's schema. Coordinates are page coordinates; a shape inside a
 * frame or group is placed relative to it here. The board hub applies the result like anyone's edit.
 */

export const MAX_OPS = 200
export const MAX_TEXT = 4000

export type BoardOp = Record<string, unknown> & { op: string }

export interface OpsResult {
  put: BoardRecord[]
  remove: string[]
  /** Shape ids the batch made, by the `id` the employee gave (or their own). */
  created: string[]
  /** One line per op, for the change's summary. */
  summary: string[]
  /** Shapes it made or changed (for the employee's cursor and selection). */
  touched: string[]
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/

/** `abc` or `shape:abc` → `shape:abc`. */
export const shapeIdOf = (ref: string) => (ref.startsWith('shape:') ? ref : `shape:${ref}`)

const newKey = () => randomBytes(9).toString('base64url')

class Work {
  readonly map: Map<string, BoardRecord>
  readonly put = new Set<string>()
  readonly removed = new Set<string>()
  constructor(current: RecordMap) {
    this.map = new Map(current)
  }
  get(id: string) {
    return this.map.get(id)
  }
  set(r: BoardRecord) {
    this.map.set(r.id, r)
    this.put.add(r.id)
    this.removed.delete(r.id)
  }
  del(id: string) {
    if (!this.map.has(id)) return
    this.map.delete(id)
    this.put.delete(id)
    this.removed.add(id)
  }
}

/** Applies ops to a board's records. Throws `ValidationError` naming the op that can't be done. */
export function applyOps(current: RecordMap, ops: unknown, opts: { newId?: () => string } = {}): OpsResult {
  if (!Array.isArray(ops) || !ops.length) throw new ValidationError('ops is a list of operations ({ op: "create", … })')
  if (ops.length > MAX_OPS) throw new ValidationError(`at most ${MAX_OPS} ops at once`)
  const w = new Work(current)
  const created: string[] = []
  const touched = new Set<string>()
  const summary: string[] = []
  const fresh = (want?: unknown) => {
    if (want !== undefined) {
      if (typeof want !== 'string' || !ID_RE.test(want.replace(/^shape:/, '')))
        throw new ValidationError(`id ${String(want)}: letters, digits, _ and -, at most 64`)
      const id = shapeIdOf(want)
      if (w.get(id)) throw new ValidationError(`${shortId(id)} is already on the board: pick another id, or change that one`)
      return id
    }
    return `shape:${opts.newId ? opts.newId() : newKey()}`
  }
  ops.forEach((raw, i) => {
    const where = `ops[${i}]`
    try {
      if (!isObj(raw) || typeof raw.op !== 'string') throw new ValidationError('each op is { op: "…", … }')
      const line = applyOne(w, raw as BoardOp, { fresh, created, touched })
      if (line) summary.push(line)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      throw new ValidationError(`${where} (${isObj(raw) ? String(raw.op) : '?'}): ${msg}`)
    }
  })
  const put: BoardRecord[] = []
  for (const id of w.put) {
    const rec = w.get(id)
    if (!rec) continue
    put.push(validateRecord(rec, current.get(id) ?? null))
  }
  return {
    put,
    remove: [...w.removed].filter((id) => current.has(id)),
    created,
    summary,
    touched: [...touched].filter((id) => w.get(id)),
  }
}

interface Ctx {
  fresh: (want?: unknown) => string
  created: string[]
  touched: Set<string>
}

const num = (v: unknown, name: string): number | undefined => {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > 1e7) throw new ValidationError(`${name} is a number`)
  return v
}
const pos = (v: unknown, name: string): number | undefined => {
  const n = num(v, name)
  if (n !== undefined && n <= 0) throw new ValidationError(`${name} is more than 0`)
  return n
}
const text = (v: unknown, name = 'text'): string | undefined => {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string') throw new ValidationError(`${name} is text`)
  if (v.length > MAX_TEXT) throw new ValidationError(`${name} is at most ${MAX_TEXT} characters`)
  return v
}
const oneOf = (v: unknown, name: string, values: readonly string[]): string | undefined => {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string' || !values.includes(v)) throw new ValidationError(`${name} is one of ${values.join(', ')}`)
  return v
}

/** A shape the op names: `abc` or `shape:abc`. */
function shapeOf(w: Work, ref: unknown, name = 'id'): ShapeRecord {
  if (typeof ref !== 'string' || !ref) throw new ValidationError(`${name} names a shape`)
  const s = w.get(shapeIdOf(ref))
  if (!isShape(s)) throw new ValidationError(`no shape ${shortId(ref)} on the board (whiteboard.read lists them)`)
  return s
}

function idsOf(op: BoardOp): string[] {
  const xs = op.ids ?? (op.id !== undefined ? [op.id] : undefined)
  if (!Array.isArray(xs) || !xs.length || xs.some((x) => typeof x !== 'string'))
    throw new ValidationError('ids (or id) names the shapes')
  return xs as string[]
}

/** The index above every child of a parent. */
function topIndex(w: Work, parentId: string): string {
  const kids = childrenOf(w.map, parentId)
  return indexBetween(kids.length ? kids[kids.length - 1]!.index : null)
}

/** Where to put something new: right of everything, top-aligned. */
function freeSpot(w: Work): { x: number; y: number } {
  const b = contentBounds(w.map)
  if (!b) return { x: 0, y: 0 }
  return { x: Math.round(b.x + b.w + 80), y: Math.round(b.y) }
}

/** Style props an op may set, for a shape type. */
function styleProps(type: string, op: BoardOp): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const color = oneOf(op.color, 'color', COLORS)
  if (color && type !== 'group') out.color = color
  if (type === 'geo' || type === 'arrow') {
    const fill = oneOf(op.fill, 'fill', FILLS)
    if (fill) out.fill = fill
    const dash = oneOf(op.dash, 'dash', DASHES)
    if (dash) out.dash = dash
  }
  if (type === 'geo') {
    const geo = oneOf(op.geo ?? op.shape, 'geo', GEOS)
    if (geo) out.geo = geo
  }
  if (type !== 'frame' && type !== 'group') {
    const size = oneOf(op.size, 'size', SIZES)
    if (size) out.size = size
    const font = oneOf(op.font, 'font', FONTS)
    if (font) out.font = font
  }
  if (type === 'frame') {
    const name = text(op.name ?? op.text, 'name')
    if (name !== undefined) out.name = name
  } else if (type !== 'group') {
    const t = text(op.text)
    if (t !== undefined) out.richText = richText(t)
  }
  return out
}

/** A shape's size from an op, for its type. */
function sizeProps(type: string, op: BoardOp): Record<string, unknown> {
  const wv = pos(op.w, 'w')
  const hv = pos(op.h, 'h')
  if (type === 'geo' || type === 'frame') return { ...(wv ? { w: wv } : {}), ...(hv ? { h: hv } : {}) }
  if (type === 'text' && wv) return { w: wv, autoSize: false }
  if (type === 'note' && wv) return { scale: Math.max(0.25, Math.min(4, wv / NOTE_SIZE)) }
  return {}
}

/** The parent a new shape goes in (`parent`/`frame`), and the position relative to it. */
function placeIn(w: Work, op: BoardOp, at: { x: number; y: number }) {
  const ref = op.parent ?? op.frame
  if (ref === undefined) return { parentId: PAGE_ID, x: at.x, y: at.y }
  const p = shapeOf(w, ref, 'parent')
  if (p.type !== 'frame' && p.type !== 'group') throw new ValidationError(`${shortId(p.id)} is a ${p.type}: shapes go in frames`)
  const o = originOf(p.id, w.map)
  return { parentId: p.id, x: at.x - o.x, y: at.y - o.y }
}

function createShape(w: Work, op: BoardOp, ctx: Ctx, type: string): ShapeRecord {
  const props = { ...styleProps(type, op), ...sizeProps(type, op) }
  if (type === 'note' && !op.color) props.color = 'yellow'
  if (type === 'geo') {
    if (!props.w) props.w = 180
    if (!props.h) props.h = 90
  }
  if (type === 'frame') {
    if (!props.w) props.w = 640
    if (!props.h) props.h = 400
  }
  const x = num(op.x, 'x')
  const y = num(op.y, 'y')
  const spot = x === undefined || y === undefined ? freeSpot(w) : null
  const at = { x: x ?? spot!.x, y: y ?? spot!.y }
  const place = placeIn(w, op, at)
  const id = ctx.fresh(op.id)
  const s = newShape({ id, type, x: place.x, y: place.y, parentId: place.parentId, index: topIndex(w, place.parentId), props })
  w.set(s)
  ctx.created.push(shortId(id))
  ctx.touched.add(id)
  return s
}

/** An arrow from one shape (or point) to another, bound at both ends to shapes. */
function connect(w: Work, op: BoardOp, ctx: Ctx): ShapeRecord {
  const end = (v: unknown, name: string): { shape?: ShapeRecord; at: { x: number; y: number } } => {
    if (typeof v === 'string') {
      const s = shapeOf(w, v, name)
      return { shape: s, at: center(pageBox(s, w.map)) }
    }
    if (isObj(v) && typeof v.x === 'number' && typeof v.y === 'number') return { at: { x: v.x, y: v.y } }
    throw new ValidationError(`${name} is a shape id or a point { x, y }`)
  }
  const a = end(op.from, 'from')
  const b = end(op.to, 'to')
  const props = styleProps('arrow', op)
  const id = ctx.fresh(op.id)
  const arrow = newShape({
    id,
    type: 'arrow',
    x: a.at.x,
    y: a.at.y,
    index: topIndex(w, PAGE_ID),
    props: { ...props, start: { x: 0, y: 0 }, end: { x: b.at.x - a.at.x || 1, y: b.at.y - a.at.y } },
  })
  if (op.bend !== undefined) arrow.props.bend = num(op.bend, 'bend')
  w.set(arrow)
  const key = id.slice('shape:'.length)
  if (a.shape) w.set(newArrowBinding(`binding:${key}_s`, id, a.shape.id, 'start'))
  if (b.shape) w.set(newArrowBinding(`binding:${key}_e`, id, b.shape.id, 'end'))
  ctx.created.push(shortId(id))
  ctx.touched.add(id)
  return arrow
}

/** Moves a shape so its top-left is at a page position (it stays in its parent). */
function moveTo(w: Work, s: ShapeRecord, x: number, y: number) {
  const o = originOf(s.parentId, w.map)
  w.set({ ...s, x: x - o.x, y: y - o.y })
}

/** Removes shapes with what is inside them, and the arrow ends bound to them. */
function removeShapes(w: Work, ids: string[]) {
  const gone = new Set<string>()
  for (const id of ids) {
    gone.add(id)
    for (const d of descendantsOf(w.map, id)) gone.add(d.id)
  }
  for (const r of [...w.map.values()]) if (isBinding(r) && (gone.has(r.fromId) || gone.has(r.toId))) w.del(r.id)
  for (const id of gone) w.del(id)
  return gone.size
}

/** Moves shapes into a new parent, keeping where they are on the page. */
function reparent(w: Work, shapes: ShapeRecord[], parentId: string) {
  const o = originOf(parentId, w.map)
  let below: string | null = null
  for (const s of shapes) {
    const b = pageBox(s, w.map)
    const index = indexBetween(below)
    below = index
    const local =
      s.type === 'arrow'
        ? { x: s.x + originOf(s.parentId, w.map).x - o.x, y: s.y + originOf(s.parentId, w.map).y - o.y }
        : { x: b.x - o.x, y: b.y - o.y }
    w.set({ ...s, parentId, index, ...local })
  }
}

function applyOne(w: Work, op: BoardOp, ctx: Ctx): string {
  switch (op.op) {
    case 'create':
    case 'add': {
      const type = String(op.type ?? 'note')
      if (type === 'arrow') {
        connect(w, op, ctx)
        return 'added an arrow'
      }
      if (!['note', 'text', 'geo', 'frame'].includes(type))
        throw new ValidationError('type is note, text, geo, frame or arrow (connect makes arrows too)')
      const s = createShape(w, op, ctx, type)
      const t = String(op.text ?? op.name ?? '').slice(0, 40)
      return `added a ${type === 'geo' ? String(s.props.geo) : type}${t ? ` “${t}”` : ''}`
    }
    case 'connect':
      connect(w, op, ctx)
      return `connected ${String(op.from)} → ${String(op.to)}`
    case 'move': {
      const ids = idsOf(op)
      const dx = num(op.dx, 'dx')
      const dy = num(op.dy, 'dy')
      const x = num(op.x, 'x')
      const y = num(op.y, 'y')
      if (dx === undefined && dy === undefined && x === undefined && y === undefined)
        throw new ValidationError('move takes x and y (where it goes) or dx and dy (by how much)')
      if ((x !== undefined || y !== undefined) && ids.length > 1)
        throw new ValidationError('x and y move one shape; dx and dy move several')
      for (const ref of ids) {
        const s = shapeOf(w, ref)
        const b = pageBox(s, w.map)
        moveTo(w, s, x ?? b.x + (dx ?? 0), y ?? b.y + (dy ?? 0))
        ctx.touched.add(s.id)
      }
      return `moved ${ids.length === 1 ? ids[0] : `${ids.length} shapes`}`
    }
    case 'resize': {
      const s = shapeOf(w, op.id)
      const props = sizeProps(s.type, op)
      if (!Object.keys(props).length)
        throw new ValidationError(`a ${s.type} resizes with w${s.type === 'text' || s.type === 'note' ? '' : ' and h'}`)
      w.set({ ...s, props: { ...s.props, ...props } })
      ctx.touched.add(s.id)
      return `resized ${shortId(s.id)}`
    }
    case 'update':
    case 'restyle':
    case 'edit': {
      const ids = idsOf(op)
      for (const ref of ids) {
        const s = shapeOf(w, ref)
        const props = { ...styleProps(s.type, op), ...sizeProps(s.type, op) }
        if (!Object.keys(props).length)
          throw new ValidationError('nothing to change: text, color, fill, dash, size, font, geo, w, h')
        w.set({ ...s, props: { ...s.props, ...props } })
        ctx.touched.add(s.id)
      }
      return `changed ${ids.length === 1 ? ids[0] : `${ids.length} shapes`}`
    }
    case 'delete':
    case 'remove': {
      const ids = idsOf(op).map((ref) => shapeOf(w, ref).id)
      const n = removeShapes(w, ids)
      return `deleted ${n === 1 ? shortId(ids[0]!) : `${n} shapes`}`
    }
    case 'group': {
      const shapes = idsOf(op).map((ref) => shapeOf(w, ref))
      if (shapes.length < 2) throw new ValidationError('a group has at least two shapes')
      const parentId = shapes[0]!.parentId
      if (shapes.some((s) => s.parentId !== parentId)) throw new ValidationError('the shapes of a group are in the same frame')
      const box = union(shapes.map((s) => pageBox(s, w.map)))!
      const o = originOf(parentId, w.map)
      const id = ctx.fresh(op.id)
      w.set(newShape({ id, type: 'group', x: box.x - o.x, y: box.y - o.y, parentId, index: topIndex(w, parentId) }))
      reparent(w, shapes, id)
      ctx.created.push(shortId(id))
      ctx.touched.add(id)
      return `grouped ${shapes.length} shapes`
    }
    case 'ungroup': {
      const g = shapeOf(w, op.id)
      if (g.type !== 'group') throw new ValidationError(`${shortId(g.id)} is a ${g.type}, not a group`)
      const kids = childrenOf(w.map, g.id)
      reparent(w, kids, g.parentId)
      w.del(g.id)
      return `ungrouped ${shortId(g.id)}`
    }
    case 'frame': {
      const shapes = idsOf(op).map((ref) => shapeOf(w, ref))
      const pad = num(op.padding, 'padding') ?? 40
      const box = union(shapes.map((s) => pageBox(s, w.map)))!
      const id = ctx.fresh(op.frameId ?? op.as)
      const name = text(op.name ?? op.text, 'name') ?? ''
      const frame = newShape({
        id,
        type: 'frame',
        x: box.x - pad,
        y: box.y - pad,
        index: topIndex(w, PAGE_ID),
        props: { w: box.w + pad * 2, h: box.h + pad * 2, name },
      })
      w.set(frame)
      reparent(w, shapes, id)
      ctx.created.push(shortId(id))
      ctx.touched.add(id)
      return `framed ${shapes.length} shapes${name ? ` as “${name}”` : ''}`
    }
    case 'layout':
      return layout(w, op, ctx)
    default:
      throw new ValidationError(
        'op is one of create, connect, move, resize, update, delete, group, ungroup, frame, layout (and undo)',
      )
  }
}

/**
 * Places nodes as a grid, a flow or a graph, making the ones that aren't on the board yet (`{ text, type?, color? }`)
 * and moving the ones that are (`{ id }` of an existing shape), then draws the edges as arrows and, with `frame`,
 * puts it all in a named frame.
 */
function layout(w: Work, op: BoardOp, ctx: Ctx): string {
  if (!Array.isArray(op.nodes) || !op.nodes.length) throw new ValidationError('layout takes nodes: [{ text } or { id }, …]')
  if (op.nodes.length > MAX_OPS) throw new ValidationError(`at most ${MAX_OPS} nodes`)
  const style = (oneOf(op.style ?? 'grid', 'style', ['grid', 'flow', 'graph', 'tree']) ?? 'grid') as LayoutStyle
  const direction = (oneOf(op.direction ?? 'right', 'direction', ['right', 'down']) ?? 'right') as Direction
  const keyOf = new Map<string, string>() // node key (its given id or position) → shape id
  const items: { key: string; shape: ShapeRecord; existing: boolean }[] = []
  op.nodes.forEach((n, i) => {
    if (typeof n === 'string') n = { text: n }
    if (!isObj(n)) throw new ValidationError(`nodes[${i}] is { text } or { id }`)
    const node = n as BoardOp
    const ref = typeof node.id === 'string' ? node.id : undefined
    const exists = ref ? w.get(shapeIdOf(ref)) : undefined
    let s: ShapeRecord
    if (isShape(exists)) s = exists
    else {
      const type = String(node.type ?? 'note')
      if (!['note', 'text', 'geo', 'frame'].includes(type))
        throw new ValidationError(`nodes[${i}].type is note, text, geo or frame`)
      s = createShape(w, { ...node, op: 'create', x: 0, y: 0 }, ctx, type)
    }
    const key = ref ?? String(node.key ?? i)
    keyOf.set(key, s.id)
    keyOf.set(shortId(s.id), s.id)
    items.push({ key, shape: s, existing: isShape(exists) })
  })
  const edgesIn = Array.isArray(op.edges) ? op.edges : []
  const edges = edgesIn.map((e, i) => {
    if (
      !isObj(e) ||
      (typeof e.from !== 'string' && typeof e.from !== 'number') ||
      (typeof e.to !== 'string' && typeof e.to !== 'number')
    )
      throw new ValidationError(`edges[${i}] is { from, to, text? } (node ids, or their positions in nodes)`)
    const f = keyOf.get(String(e.from)) ?? (w.get(shapeIdOf(String(e.from))) ? shapeIdOf(String(e.from)) : undefined)
    const t = keyOf.get(String(e.to)) ?? (w.get(shapeIdOf(String(e.to))) ? shapeIdOf(String(e.to)) : undefined)
    if (!f || !t) throw new ValidationError(`edges[${i}]: ${!f ? e.from : e.to} is not a node or a shape`)
    return { from: f, to: t, text: text(e.text, `edges[${i}].text`) }
  })
  if (style === 'flow' && !edgesIn.length && op.connect !== false)
    for (let i = 1; i < items.length; i++) edges.push({ from: items[i - 1]!.shape.id, to: items[i]!.shape.id, text: undefined })
  const sized = items.map((it) => {
    const b = pageBox(w.get(it.shape.id) as ShapeRecord, w.map)
    return { key: it.shape.id, w: b.w, h: b.h }
  })
  const x = num(op.x, 'x')
  const y = num(op.y, 'y')
  const fresh = new Set(items.filter((it) => !it.existing).map((it) => it.shape.id))
  const start =
    x !== undefined && y !== undefined ? { x, y } : freeSpot(new Work(new Map([...w.map].filter(([id]) => !fresh.has(id)))))
  const framed = op.frame !== undefined
  const pad = framed ? 60 : 0
  const at = layoutNodes(sized, {
    style,
    direction,
    x: start.x + pad,
    y: start.y + pad,
    ...(op.gap !== undefined ? { gap: num(op.gap, 'gap')! } : {}),
    ...(op.columns !== undefined ? { columns: pos(op.columns, 'columns')! } : {}),
    edges: edges.map((e) => ({ from: e.from, to: e.to })),
  })
  for (const it of items) {
    const p = at.get(it.shape.id)!
    moveTo(w, w.get(it.shape.id) as ShapeRecord, Math.round(p.x), Math.round(p.y))
    ctx.touched.add(it.shape.id)
  }
  const arrows = edges.map((e) => connect(w, { op: 'connect', from: e.from, to: e.to, ...(e.text ? { text: e.text } : {}) }, ctx))
  if (framed) {
    const name = text(op.frame === true ? '' : op.frame, 'frame') ?? ''
    const boxes: Box[] = items.map((it) => pageBox(w.get(it.shape.id) as ShapeRecord, w.map))
    const box = union(boxes)!
    const id = ctx.fresh(op.frameId)
    w.set(
      newShape({
        id,
        type: 'frame',
        x: box.x - pad,
        y: box.y - pad,
        index: topIndex(w, PAGE_ID),
        props: { w: box.w + pad * 2, h: box.h + pad * 2, name },
      }),
    )
    // The nodes and their arrows go in the frame (above its background).
    reparent(
      w,
      [...items.map((it) => w.get(it.shape.id) as ShapeRecord), ...arrows.map((a) => w.get(a.id) as ShapeRecord)].filter(
        (s) => s.parentId === PAGE_ID,
      ),
      id,
    )
    ctx.created.push(shortId(id))
    ctx.touched.add(id)
  }
  return `laid out ${items.length} nodes as a ${style}${edges.length ? ` with ${edges.length} arrows` : ''}`
}
