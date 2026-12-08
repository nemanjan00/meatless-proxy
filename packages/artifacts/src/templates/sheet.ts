import { ValidationError } from '@mp/core'
import { byline, header, shell } from './page.ts'
import { escapeHtml, parseDelimited, parseNumber } from './text.ts'
import { isObj, type PreparedTemplate, type RenderContext, type TemplateInput } from './types.ts'

/**
 * The `sheet` type: a grid people sort, filter and search, with column stats, formulas (`=SUM(B1:B9)`), CSV and
 * .xlsx downloads, and, when `editable`, cells people change (saved to the artifact's database, `cells`).
 */

export const SHEET_COLUMN_TYPES = ['text', 'number', 'currency', 'percent', 'date', 'boolean'] as const
export type SheetColumnType = (typeof SHEET_COLUMN_TYPES)[number]
export const SHEET_MAX_ROWS = 20_000
export const SHEET_MAX_COLUMNS = 200
const CELL_MAX_CHARS = 10_000
/** Rows the page has in its HTML before kit.js takes over (the rest come from its data). */
const STATIC_ROWS = 100

export type SheetCell = string | number | boolean | null

export interface SheetColumn {
  key: string
  label: string
  type: SheetColumnType
}

export interface Sheet {
  columns: SheetColumn[]
  rows: SheetCell[][]
  /** The column whose value names a row (edits follow the row, not its position). */
  key?: string
  editable?: boolean
}

const isFormula = (v: SheetCell) => typeof v === 'string' && v.startsWith('=')
const BOOL = new Set(['true', 'false', 'yes', 'no'])

/** A column's type from its values: booleans, dates, percentages, money, numbers, else text. Formulas don't count. */
export function inferColumnType(values: SheetCell[]): SheetColumnType {
  const vs = values.filter((v) => v !== null && v !== '' && !isFormula(v))
  if (!vs.length) return values.some(isFormula) ? 'number' : 'text'
  if (vs.every((v) => typeof v === 'boolean' || (typeof v === 'string' && BOOL.has(v.trim().toLowerCase())))) return 'boolean'
  if (vs.every((v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(v.trim())))
    return 'date'
  if (vs.every((v) => typeof v === 'number' || !Number.isNaN(parseNumber(v)))) {
    const strs = vs.filter((v): v is string => typeof v === 'string')
    if (strs.length && strs.every((s) => s.trim().endsWith('%'))) return 'percent'
    if (strs.length && strs.every((s) => /^[-+(]?\s*[$€£¥]|\s*(USD|EUR|GBP)$/i.test(s.trim()))) return 'currency'
    return 'number'
  }
  return 'text'
}

const keyOf = (label: string, i: number, used: Set<string>) => {
  const base =
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40) || `c${i + 1}`
  let k = /^[a-z]/.test(base) ? base : `c_${base}`
  for (let n = 2; used.has(k); n++) k = `${base}_${n}`
  used.add(k)
  return k
}

const cellOf = (v: unknown): SheetCell => {
  if (v === null || v === undefined) return null
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'boolean') return v
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v)
  if (s.length > CELL_MAX_CHARS) throw new ValidationError(`a cell is at most ${CELL_MAX_CHARS} characters`)
  return s
}

/** The header and rows of what the employee gave: CSV/TSV text, JSON rows (objects or lists), or `{ columns, rows }`. */
function grid(input: TemplateInput): { header: string[]; rows: SheetCell[][] } {
  const name = input.fileName?.toLowerCase() ?? ''
  if (/\.(xlsx|xlsm|xls|ods)$/.test(name))
    throw new ValidationError(
      'a sheet can’t be made from a spreadsheet file here (no .xlsx parser in this harness yet): save it as CSV (pandas: df.to_csv) and publish that',
    )
  let content = input.content
  if (typeof content === 'string') {
    const t = content.trim()
    if (!t) throw new ValidationError('a sheet needs content: CSV text, JSON rows, or { columns, rows }')
    if ((t.startsWith('[') || t.startsWith('{')) && !/\.(csv|tsv)$/.test(name)) {
      try {
        content = JSON.parse(t)
      } catch (e) {
        throw new ValidationError(`the sheet’s JSON doesn’t parse: ${(e as Error).message}`)
      }
    } else {
      const delimiter = /\.tsv$/.test(name) || (!/\.csv$/.test(name) && t.split('\n', 1)[0]!.includes('\t')) ? '\t' : ','
      const rows = parseDelimited(content, delimiter, SHEET_MAX_ROWS + 2)
      const [header = [], ...body] = rows
      if (body.length > SHEET_MAX_ROWS) throw new ValidationError(`a sheet has at most ${SHEET_MAX_ROWS} rows`)
      return { header, rows: body.filter((r) => !(r.length === 1 && r[0] === '')).map((r) => r.map(cellOf)) }
    }
  }
  let header: string[]
  let rowsIn: unknown[]
  if (isObj(content) && Array.isArray(content.rows)) {
    rowsIn = content.rows
    if (Array.isArray(content.columns))
      header = content.columns.map((c, i) =>
        typeof c === 'string' ? c : isObj(c) ? String(c.label ?? c.key ?? `Column ${i + 1}`) : String(c),
      )
    else if (isObj(rowsIn[0])) header = Object.keys(rowsIn[0] as object)
    else throw new ValidationError('a sheet’s columns are required when its rows are lists')
    if (Array.isArray(content.columns) && content.columns.every(isObj) && rowsIn.every(isObj)) {
      const keys = content.columns.map((c) => String((c as Record<string, unknown>).key ?? (c as Record<string, unknown>).label))
      rowsIn = rowsIn.map((r) => keys.map((k) => (r as Record<string, unknown>)[k]))
    }
  } else if (Array.isArray(content)) {
    if (!content.length) throw new ValidationError('a sheet needs at least one row')
    if (content.every(isObj)) {
      header = [...new Set(content.flatMap((r) => Object.keys(r as object)))]
      rowsIn = content.map((r) => header.map((k) => (r as Record<string, unknown>)[k]))
    } else if (content.every(Array.isArray)) {
      header = (content[0] as unknown[]).map((h) => String(h ?? ''))
      rowsIn = content.slice(1)
    } else throw new ValidationError('a sheet’s rows are all objects, or all lists (the first one the header)')
  } else throw new ValidationError('a sheet’s content is CSV text, JSON rows, or { columns, rows }')
  if (rowsIn.length > SHEET_MAX_ROWS) throw new ValidationError(`a sheet has at most ${SHEET_MAX_ROWS} rows`)
  const rows = rowsIn.map((r, i) => {
    if (Array.isArray(r)) return r.map(cellOf)
    if (isObj(r)) return header.map((k) => cellOf(r[k]))
    throw new ValidationError(`row ${i + 1} is a list or an object`)
  })
  return { header, rows }
}

/** Checks and normalizes a sheet: columns with keys and types, rectangular rows, the key column. */
export function normalizeSheet(input: TemplateInput): Sheet {
  const { header, rows } = grid(input)
  const width = Math.max(header.length, ...rows.map((r) => r.length))
  if (!width) throw new ValidationError('a sheet needs at least one column')
  if (width > SHEET_MAX_COLUMNS) throw new ValidationError(`a sheet has at most ${SHEET_MAX_COLUMNS} columns`)
  const used = new Set<string>()
  const square = rows.map((r) => Array.from({ length: width }, (_, i) => r[i] ?? null))
  const opts = input.options ?? {}
  const overrides = Array.isArray(opts.columns) ? opts.columns.filter(isObj) : []
  const columns: SheetColumn[] = Array.from({ length: width }, (_, i) => {
    const label = (header[i] ?? '').trim() || `Column ${i + 1}`
    const key = keyOf(label, i, used)
    const o = overrides.find((c) => c.key === key || c.label === label || c.key === label)
    const type = o?.type !== undefined ? String(o.type) : inferColumnType(square.map((r) => r[i]!))
    if (!(SHEET_COLUMN_TYPES as readonly string[]).includes(type))
      throw new ValidationError(`column ${label}: type is one of ${SHEET_COLUMN_TYPES.join(', ')}`)
    return {
      key,
      label: o?.label !== undefined ? String(o.label).slice(0, 200) : label.slice(0, 200),
      type: type as SheetColumnType,
    }
  })
  const sheet: Sheet = { columns, rows: square }
  if (opts.key !== undefined) {
    const k = columns.find((c) => c.key === opts.key || c.label === opts.key)
    if (!k) throw new ValidationError(`key ${String(opts.key)} is not a column (${columns.map((c) => c.label).join(', ')})`)
    sheet.key = k.key
  }
  if (opts.editable === true) sheet.editable = true
  return sheet
}

export function prepareSheet(input: TemplateInput): PreparedTemplate {
  const sheet = normalizeSheet(input)
  return {
    kind: 'sheet',
    entry: 'sheet.json',
    files: [{ path: 'sheet.json', bytes: new TextEncoder().encode(JSON.stringify(sheet)) }],
    ...(sheet.editable ? { capabilities: { db: { collections: { cells: {} } }, viewer: {} } } : {}),
  }
}

const NUMERIC = new Set(['number', 'currency', 'percent'])

/** The sheet page: the first rows as HTML (kit.js then draws the whole grid from the data). */
export function renderSheet(sheet: Sheet, ctx: RenderContext, opts: { eyebrow?: string; extra?: string[] } = {}): string {
  const cols = sheet.columns
  const head = `<tr><th class="kit-rownum"></th>${cols.map((c) => `<th scope="col"${NUMERIC.has(c.type) ? ' class="kit-n"' : ''}>${escapeHtml(c.label)}</th>`).join('')}</tr>`
  const body = sheet.rows
    .slice(0, STATIC_ROWS)
    .map(
      (r, i) =>
        `<tr><td class="kit-rownum">${i + 1}</td>${r.map((v, j) => `<td${NUMERIC.has(cols[j]!.type) ? ' class="kit-n"' : ''}>${escapeHtml(v === null ? '' : String(v))}</td>`).join('')}</tr>`,
    )
    .join('')
  const rows = sheet.rows.length
  const more = rows > STATIC_ROWS ? `<p class="kit-status">Showing the first ${STATIC_ROWS} of ${rows} rows.</p>` : ''
  const page = `<main class="kit-page kit-wide">
${header({
  title: ctx.title,
  eyebrow: opts.eyebrow,
  lede: ctx.description,
  byline: byline({
    author: ctx.author,
    date: ctx.date,
    version: ctx.version,
    extra: [`<span>${rows.toLocaleString('en-US')} rows · ${cols.length} columns</span>`, ...(opts.extra ?? [])],
  }),
})}
<div data-kit-sheet><div class="kit-scroll kit-sheet-wrap"><table class="kit-table kit-sheet"><thead>${head}</thead><tbody>${body}</tbody></table></div>${more}</div>
</main>`
  return shell({
    title: ctx.title,
    kitBase: ctx.kitBase,
    kind: 'sheet',
    body: page,
    data: sheet,
    capabilities: ctx.capabilities,
    description: ctx.description,
  })
}
