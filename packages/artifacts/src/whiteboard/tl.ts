import { ValidationError } from '@mp/core'
import {
  DefaultColorStyle,
  DefaultDashStyle,
  DefaultFillStyle,
  DefaultFontStyle,
  DefaultSizeStyle,
  GeoShapeGeoStyle,
  createTLSchema,
  toRichText,
} from '@tldraw/tlschema'
import { getIndexAbove, getIndexBetween } from '@tldraw/utils'

/**
 * The whiteboard's records, as tldraw keeps them (docs/spec.md#whiteboards): the same schema the board in the page
 * uses (`@tldraw/tlschema`), so whatever the server makes or takes is checked the way the editor checks it. Only the
 * document's records live on the server: the document, pages, shapes, bindings (arrows' ends) and assets. Cameras,
 * selections and cursors stay in each page (cursors travel as presence).
 */

/** A tldraw record, loosely: the schema checks the rest. */
export interface BoardRecord {
  id: string
  typeName: string
  [k: string]: unknown
}

export interface ShapeRecord extends BoardRecord {
  typeName: 'shape'
  type: string
  x: number
  y: number
  rotation: number
  index: string
  parentId: string
  isLocked: boolean
  opacity: number
  meta: Record<string, unknown>
  props: Record<string, any>
}

export interface BindingRecord extends BoardRecord {
  typeName: 'binding'
  type: string
  fromId: string
  toId: string
  props: Record<string, any>
  meta: Record<string, unknown>
}

export const BOARD_SCHEMA = createTLSchema()

/** The record types the server keeps: the document's. */
export const DOCUMENT_TYPES = new Set(['document', 'page', 'shape', 'binding', 'asset'])

export const PAGE_ID = 'page:page'
export const DOCUMENT_ID = 'document:document'

export const COLORS = DefaultColorStyle.values as readonly string[]
export const FILLS = DefaultFillStyle.values as readonly string[]
export const DASHES = DefaultDashStyle.values as readonly string[]
export const SIZES = DefaultSizeStyle.values as readonly string[]
export const FONTS = DefaultFontStyle.values as readonly string[]
export const GEOS = GeoShapeGeoStyle.values as readonly string[]

/** A note's side at scale 1 (tldraw's `NOTE_SIZE`). */
export const NOTE_SIZE = 200

/** The serialized schema of the bundled tldraw: stored with the board, so a page can migrate older records. */
export const boardSchemaJson = () => BOARD_SCHEMA.serialize()

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** Checks a record against tldraw's schema; throws `ValidationError` saying what's wrong. */
export function validateRecord<T extends BoardRecord>(rec: unknown, before?: BoardRecord | null): T {
  if (!isObj(rec) || typeof rec.id !== 'string' || typeof rec.typeName !== 'string')
    throw new ValidationError('a board record has an id and a typeName')
  if (!DOCUMENT_TYPES.has(rec.typeName)) throw new ValidationError(`${rec.typeName} records are not kept on the board`)
  if (!rec.id.startsWith(`${rec.typeName}:`)) throw new ValidationError(`${rec.id} is not a ${rec.typeName} id`)
  try {
    return BOARD_SCHEMA.validateRecord(
      {} as never,
      rec as never,
      before ? 'updateRecord' : 'createRecord',
      (before ?? null) as never,
    ) as unknown as T
  } catch (e) {
    throw new ValidationError(`${rec.id}: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`)
  }
}

/** Rich text (tldraw's TipTap document) of plain text: a paragraph per line. */
export const richText = (text: string) => toRichText(text)

/** The plain text of rich text: paragraphs as lines, other nodes' text in order. */
export function plainText(rt: unknown): string {
  const walk = (n: unknown): string => {
    if (!isObj(n)) return ''
    if (typeof n.text === 'string') return n.text
    const kids = Array.isArray(n.content) ? n.content.map(walk) : []
    if (n.type === 'doc') return kids.join('\n')
    if (n.type === 'hardBreak') return '\n'
    return kids.join(n.type === 'bulletList' || n.type === 'orderedList' ? '\n' : '')
  }
  return walk(rt)
}

/** The text of a shape (notes, text, geo labels, arrow labels; a frame's name), or ''. */
export function shapeText(s: ShapeRecord): string {
  if (s.type === 'frame') return String(s.props.name ?? '')
  return s.props.richText ? plainText(s.props.richText) : ''
}

/** A fractional index above `below` (and below `above`, when given): the order of shapes among their siblings. */
export function indexBetween(below: string | null, above: string | null = null): string {
  return above ? getIndexBetween(below as never, above as never) : getIndexAbove(below as never)
}

/** The records of a new board: the document and its one page. */
export function initialRecords(): BoardRecord[] {
  return [
    { id: DOCUMENT_ID, typeName: 'document', gridSize: 10, name: '', meta: {} },
    { id: PAGE_ID, typeName: 'page', name: 'Page 1', index: 'a1', meta: {} },
  ]
}

const BASE = { rotation: 0, isLocked: false, opacity: 1, meta: {} }

const PROPS: Record<string, () => Record<string, unknown>> = {
  note: () => ({
    color: 'yellow',
    richText: toRichText(''),
    size: 'm',
    font: 'draw',
    align: 'middle',
    verticalAlign: 'middle',
    labelColor: 'black',
    growY: 0,
    fontSizeAdjustment: 1,
    url: '',
    scale: 1,
    textLastEditedBy: null,
  }),
  geo: () => ({
    w: 160,
    h: 90,
    geo: 'rectangle',
    dash: 'draw',
    growY: 0,
    url: '',
    scale: 1,
    flipX: false,
    flipY: false,
    color: 'black',
    labelColor: 'black',
    fill: 'none',
    size: 'm',
    font: 'draw',
    align: 'middle',
    verticalAlign: 'middle',
    richText: toRichText(''),
  }),
  text: () => ({
    color: 'black',
    size: 'm',
    w: 8,
    font: 'draw',
    textAlign: 'start',
    autoSize: true,
    scale: 1,
    richText: toRichText(''),
  }),
  frame: () => ({ w: 320, h: 180, name: '', color: 'black' }),
  arrow: () => ({
    kind: 'arc',
    elbowMidPoint: 0.5,
    dash: 'draw',
    size: 'm',
    fill: 'none',
    color: 'black',
    labelColor: 'black',
    bend: 0,
    start: { x: 0, y: 0 },
    end: { x: 2, y: 0 },
    arrowheadStart: 'none',
    arrowheadEnd: 'arrow',
    richText: toRichText(''),
    labelPosition: 0.5,
    font: 'draw',
    scale: 1,
  }),
  group: () => ({}),
}

/** The shape types the employee makes. */
export const SHAPE_TYPES = Object.keys(PROPS)

/** A new shape with tldraw's defaults for its type, and `props` over them. */
export function newShape(o: {
  id: string
  type: string
  x: number
  y: number
  index: string
  parentId?: string
  props?: Record<string, unknown>
  meta?: Record<string, unknown>
}): ShapeRecord {
  const base = PROPS[o.type]
  if (!base) throw new ValidationError(`no shape type ${o.type}: one of ${SHAPE_TYPES.join(', ')}`)
  return {
    id: o.id,
    typeName: 'shape',
    type: o.type,
    x: o.x,
    y: o.y,
    index: o.index,
    parentId: o.parentId ?? PAGE_ID,
    ...BASE,
    meta: o.meta ?? {},
    props: { ...base(), ...(o.props ?? {}) },
  }
}

/** An arrow's end bound to a shape (at its middle, not exact: the arrow meets its outline). */
export function newArrowBinding(id: string, arrowId: string, toId: string, terminal: 'start' | 'end'): BindingRecord {
  return {
    id,
    typeName: 'binding',
    type: 'arrow',
    fromId: arrowId,
    toId,
    meta: {},
    props: { terminal, normalizedAnchor: { x: 0.5, y: 0.5 }, isExact: false, isPrecise: false, snap: 'none' },
  }
}
