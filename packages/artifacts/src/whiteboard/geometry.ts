import { type BindingRecord, type BoardRecord, NOTE_SIZE, PAGE_ID, type ShapeRecord, shapeText } from './tl.ts'

/**
 * Where shapes are on the page, for the employee's view of a board and for placing what it adds. tldraw keeps a shape's
 * `x`, `y` relative to its parent (a frame, a group) and measures text in the browser; this is the server's estimate:
 * rotation is ignored and text is sized from its characters.
 */

export interface Box {
  x: number
  y: number
  w: number
  h: number
}

export type RecordMap = ReadonlyMap<string, BoardRecord>

export const isShape = (r: BoardRecord | undefined): r is ShapeRecord => r?.typeName === 'shape'
export const isBinding = (r: BoardRecord | undefined): r is BindingRecord => r?.typeName === 'binding'

const FONT_PX: Record<string, number> = { s: 18, m: 24, l: 36, xl: 44 }

/** A text's size from its characters (the page measures it for real). */
export function textSize(text: string, size = 'm', scale = 1): { w: number; h: number } {
  const px = FONT_PX[size] ?? 24
  const lines = text.split('\n')
  const longest = lines.reduce((n, l) => Math.max(n, l.length), 0)
  return { w: Math.max(px, Math.min(longest * px * 0.55, 640)) * scale, h: lines.length * px * 1.35 * scale }
}

/** A shape's size, in its parent's units. */
export function shapeSize(s: ShapeRecord, records: RecordMap): { w: number; h: number } {
  const p = s.props
  const scale = typeof p.scale === 'number' ? p.scale : 1
  switch (s.type) {
    case 'note':
      return { w: NOTE_SIZE * scale, h: (NOTE_SIZE + (p.growY ?? 0)) * scale }
    case 'geo':
      return { w: p.w * scale, h: (p.h + (p.growY ?? 0)) * scale }
    case 'frame':
      return { w: p.w, h: p.h }
    case 'text': {
      const est = textSize(shapeText(s), p.size, scale)
      return { w: p.autoSize ? est.w : Math.max(p.w * scale, 8), h: est.h }
    }
    case 'arrow': {
      const xs = [p.start?.x ?? 0, p.end?.x ?? 0]
      const ys = [p.start?.y ?? 0, p.end?.y ?? 0]
      return { w: Math.max(1, Math.max(...xs) - Math.min(...xs)), h: Math.max(1, Math.max(...ys) - Math.min(...ys)) }
    }
    case 'group': {
      const kids = childrenOf(records, s.id)
      if (!kids.length) return { w: 1, h: 1 }
      const boxes = kids.map((k) => localBox(k, records))
      const u = union(boxes)!
      return { w: u.x + u.w, h: u.y + u.h }
    }
    default:
      if (typeof p.w === 'number' && typeof p.h === 'number') return { w: p.w * scale, h: p.h * scale }
      return { w: 1, h: 1 }
  }
}

/** A shape's box in its parent's units (an arrow's from its start and end). */
export function localBox(s: ShapeRecord, records: RecordMap): Box {
  const { w, h } = shapeSize(s, records)
  if (s.type === 'arrow') {
    const p = s.props
    return { x: s.x + Math.min(p.start?.x ?? 0, p.end?.x ?? 0), y: s.y + Math.min(p.start?.y ?? 0, p.end?.y ?? 0), w, h }
  }
  return { x: s.x, y: s.y, w, h }
}

/** Where a parent's origin is on the page. */
export function originOf(parentId: string, records: RecordMap): { x: number; y: number } {
  let x = 0
  let y = 0
  let id = parentId
  for (let depth = 0; depth < 50; depth++) {
    const p = records.get(id)
    if (!isShape(p)) break
    x += p.x
    y += p.y
    id = p.parentId
  }
  return { x, y }
}

/** A shape's box on the page. */
export function pageBox(s: ShapeRecord, records: RecordMap): Box {
  const b = localBox(s, records)
  const o = originOf(s.parentId, records)
  return { x: b.x + o.x, y: b.y + o.y, w: b.w, h: b.h }
}

export function union(boxes: Box[]): Box | null {
  if (!boxes.length) return null
  const x0 = Math.min(...boxes.map((b) => b.x))
  const y0 = Math.min(...boxes.map((b) => b.y))
  const x1 = Math.max(...boxes.map((b) => b.x + b.w))
  const y1 = Math.max(...boxes.map((b) => b.y + b.h))
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

export const center = (b: Box) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 })

/** The shapes directly under a parent, in their order. */
export function childrenOf(records: RecordMap, parentId: string): ShapeRecord[] {
  const out: ShapeRecord[] = []
  for (const r of records.values()) if (isShape(r) && r.parentId === parentId) out.push(r)
  return out.sort((a, b) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0))
}

/** Every shape under a parent, at any depth. */
export function descendantsOf(records: RecordMap, parentId: string): ShapeRecord[] {
  const out: ShapeRecord[] = []
  const walk = (id: string) => {
    for (const k of childrenOf(records, id)) {
      out.push(k)
      walk(k.id)
    }
  }
  walk(parentId)
  return out
}

/** Every shape on the page (any depth) with its page box. */
export function allShapes(records: RecordMap): ShapeRecord[] {
  return [...records.values()].filter(isShape)
}

/** The box around everything on the board, or null when it's empty. */
export function contentBounds(records: RecordMap): Box | null {
  return union(
    allShapes(records)
      .filter((s) => s.parentId === PAGE_ID)
      .map((s) => pageBox(s, records)),
  )
}
