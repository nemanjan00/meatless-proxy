import { createRequire } from 'node:module'
import { ValidationError } from '@mp/core'
import { shiftRows } from './formulas.ts'
import { byline, header, shell } from './page.ts'
import { escapeHtml, parseDelimited, parseNumber } from './text.ts'
import { isObj, type PreparedTemplate, type RenderContext, type TemplateInput } from './types.ts'

/**
 * The `sheet` type: a spreadsheet (Univer in the page, the kit's own grid when it doesn't load) with formulas
 * (`=SUM(B1:B9)`), CSV and .xlsx downloads, and, when `editable`, cells people change (saved to the artifact's
 * database, `cells`). An .xlsx (or .xls, .ods) file publishes as a sheet too: its first sheet (or `options.sheet`),
 * read with SheetJS, formulas kept.
 */

type XlsxLib = typeof import('xlsx')
let xlsxLib: XlsxLib | null = null
/** SheetJS, loaded the first time a spreadsheet file is published. */
const xlsx = (): XlsxLib => (xlsxLib ??= createRequire(import.meta.url)('xlsx') as XlsxLib)

/** A formula's row references moved by `dr` (strings left alone): the file's header row is not a data row here. */
export const shiftFormulaRows = (formula: string, dr: number) =>
  formula.replace(/"(?:[^"]|"")*"|(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})(?![\w(])/g, (m, d1, col, d2, row) =>
    m.startsWith('"') ? m : `${d1}${col}${d2}${Math.max(1, Number(row) + dr)}`,
  )

/** The header and rows of a spreadsheet file's sheet: values as they are, formulas as `=…`, dates as ISO dates. */
export function readSpreadsheet(bytes: Uint8Array, sheet?: unknown): { header: string[]; rows: SheetCell[][] } {
  const X = xlsx()
  let wb: ReturnType<XlsxLib['read']>
  try {
    wb = X.read(bytes, { type: 'array', cellFormula: true, cellDates: true, dense: false })
  } catch (e) {
    throw new ValidationError(`the spreadsheet can't be read: ${(e as Error).message}`)
  }
  const names = wb.SheetNames
  const name =
    sheet === undefined
      ? names[0]
      : typeof sheet === 'number'
        ? names[sheet]
        : names.find((n) => n.toLowerCase() === String(sheet).toLowerCase())
  if (!name)
    throw new ValidationError(`no sheet ${sheet === undefined ? '' : String(sheet)} in the file: it has ${names.join(', ')}`)
  const ws = wb.Sheets[name]!
  if (!ws['!ref']) return { header: [], rows: [] }
  const range = X.utils.decode_range(ws['!ref'])
  if (range.e.r - range.s.r > SHEET_MAX_ROWS) throw new ValidationError(`a sheet has at most ${SHEET_MAX_ROWS} rows`)
  const read = (r: number): SheetCell[] => {
    const out: SheetCell[] = []
    for (let c = range.s.c; c <= range.e.c; c++) {
      const cell = ws[X.utils.encode_cell({ r, c })] as { t?: string; v?: unknown; f?: string; w?: string } | undefined
      if (!cell) out.push(null)
      else if (cell.f && r > range.s.r) out.push(`=${shiftFormulaRows(cell.f, -(range.s.r + 1))}`)
      else if (cell.v instanceof Date) out.push(cell.v.toISOString().replace(/T00:00:00(\.000)?Z$/, ''))
      else if (cell.t === 'e') out.push(cell.w ?? '#ERROR!')
      else out.push(cellOf(cell.v))
    }
    return out
  }
  const header = read(range.s.r).map((v) => (v === null ? '' : String(v)))
  const rows: SheetCell[][] = []
  for (let r = range.s.r + 1; r <= range.e.r; r++) rows.push(read(r))
  // Trailing empty rows are layout, not data.
  while (rows.length && rows[rows.length - 1]!.every((v) => v === null || v === '')) rows.pop()
  return { header, rows }
}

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
  // Bytes (from any realm: a Uint8Array, or a view of one).
  const bytes = ArrayBuffer.isView(input.content)
    ? new Uint8Array(input.content.buffer, input.content.byteOffset, input.content.byteLength)
    : null
  if (/\.(xlsx|xlsm|xls|ods)$/.test(name) || bytes) {
    if (!bytes) throw new ValidationError('a spreadsheet file is published by its path')
    return readSpreadsheet(bytes, input.options?.sheet)
  }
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

const csvCell = (v: SheetCell) => {
  const s = v === null || v === undefined ? '' : String(v)
  return /[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/**
 * A sheet as CSV (RFC 4180, CRLF, with a BOM so Excel reads it as UTF-8): the header, then the rows, formulas kept
 * and their rows moved down one for the header, as the sheet's own CSV button writes them. A sheet's download: live,
 * the viewer's Download gave the sheet's sheet.json, and a person asked for a CSV said it didn't work.
 */
export function sheetCsv(sheet: Sheet): string {
  const rows = sheet.rows.map((r) =>
    sheet.columns.map((_, c) => {
      const v = r[c]
      return isFormula(v ?? null) ? shiftRows(v as string, 1) : (v ?? null)
    }),
  )
  return `\ufeff${[sheet.columns.map((c) => c.label), ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n')}`
}

/** The sheet page: the first rows as HTML (kit.js then draws the whole grid from the data). */
export function renderSheet(
  sheet: Sheet,
  ctx: RenderContext,
  opts: { eyebrow?: string; extra?: string[]; table?: boolean } = {},
): string {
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
    // A file's table is read-only: a grid (AG Grid) rather than a spreadsheet.
    data: opts.table ? { ...sheet, table: true } : sheet,
    capabilities: ctx.capabilities,
    description: ctx.description,
  })
}
