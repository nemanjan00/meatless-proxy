import { type RecordMap, allShapes, contentBounds, isBinding, isShape, pageBox } from './geometry.ts'
import { PAGE_ID, type ShapeRecord, shapeText } from './tl.ts'

/**
 * The employee's view of a board (`whiteboard.read`): every shape as compact structured data, positions on the page
 * (rounded), arrows as connections between shapes, frames and groups with what is in them. Ids drop tldraw's `shape:`
 * prefix; `whiteboard.apply` takes them either way.
 */

export interface BoardShapeView {
  id: string
  type: string
  text?: string
  x: number
  y: number
  w: number
  h: number
  color?: string
  geo?: string
  fill?: string
  /** The frame or group it is in. */
  parent?: string
  /** Who last changed its text (an id), when tldraw kept it. */
  by?: string
}

export interface BoardArrowView {
  id: string
  from?: string
  to?: string
  text?: string
  color?: string
}

export interface BoardView {
  shapes: BoardShapeView[]
  arrows: BoardArrowView[]
  frames: { id: string; name: string; children: string[] }[]
  groups: { id: string; children: string[] }[]
  /** The box around everything, or null on an empty board. */
  bounds: { x: number; y: number; w: number; h: number } | null
  counts: Record<string, number>
}

/** `shape:abc` → `abc`. */
export const shortId = (id: string) => id.replace(/^shape:/, '')

const r = (n: number) => Math.round(n)

/** The board as the employee reads it. */
export function viewBoard(records: RecordMap, opts: { limit?: number } = {}): BoardView {
  const shapes = allShapes(records)
  const arrows: BoardArrowView[] = []
  const ends = new Map<string, { from?: string; to?: string }>()
  for (const b of records.values()) {
    if (!isBinding(b) || b.type !== 'arrow') continue
    const e = ends.get(b.fromId) ?? {}
    if (b.props.terminal === 'start') e.from = shortId(b.toId)
    else e.to = shortId(b.toId)
    ends.set(b.fromId, e)
  }
  const counts: Record<string, number> = {}
  const out: BoardShapeView[] = []
  const frames: BoardView['frames'] = []
  const groups: BoardView['groups'] = []
  const sorted = [...shapes].sort((a, b) => {
    const pa = pageBox(a, records)
    const pb = pageBox(b, records)
    return pa.y - pb.y || pa.x - pb.x
  })
  for (const s of sorted) {
    counts[s.type] = (counts[s.type] ?? 0) + 1
    const text = shapeText(s)
    if (s.type === 'arrow') {
      const e = ends.get(s.id) ?? {}
      arrows.push({
        id: shortId(s.id),
        ...(e.from ? { from: e.from } : {}),
        ...(e.to ? { to: e.to } : {}),
        ...(text ? { text } : {}),
        ...(s.props.color && s.props.color !== 'black' ? { color: s.props.color } : {}),
      })
      continue
    }
    const kids = shapes.filter((k) => k.parentId === s.id).map((k) => shortId(k.id))
    if (s.type === 'frame') frames.push({ id: shortId(s.id), name: text, children: kids })
    if (s.type === 'group') groups.push({ id: shortId(s.id), children: kids })
    if (opts.limit !== undefined && out.length >= opts.limit) continue
    const box = pageBox(s, records)
    const parent = records.get(s.parentId)
    out.push({
      id: shortId(s.id),
      type: s.type === 'geo' ? 'geo' : s.type,
      ...(text && s.type !== 'frame' ? { text } : {}),
      x: r(box.x),
      y: r(box.y),
      w: r(box.w),
      h: r(box.h),
      ...(s.props.color ? { color: s.props.color } : {}),
      ...(s.type === 'geo' ? { geo: s.props.geo } : {}),
      ...(s.props.fill && s.props.fill !== 'none' ? { fill: s.props.fill } : {}),
      ...(s.parentId !== PAGE_ID && isShape(parent) ? { parent: shortId(parent.id) } : {}),
      ...(typeof s.props.textLastEditedBy === 'string' && s.props.textLastEditedBy ? { by: s.props.textLastEditedBy } : {}),
    })
  }
  const b = contentBounds(records)
  return {
    shapes: out,
    arrows,
    frames,
    groups,
    bounds: b ? { x: r(b.x), y: r(b.y), w: r(b.w), h: r(b.h) } : null,
    counts,
  }
}

/** One shape, compact, for an event (a selection someone asked about). */
export function viewShape(s: ShapeRecord, records: RecordMap): BoardShapeView {
  const box = pageBox(s, records)
  const text = shapeText(s)
  return {
    id: shortId(s.id),
    type: s.type,
    ...(text ? { text } : {}),
    x: r(box.x),
    y: r(box.y),
    w: r(box.w),
    h: r(box.h),
  }
}
