/**
 * The kit's sheet engine (`_kit/univer.js`, built by `kit-build.ts`): Univer (Apache-2.0) as the grid and formula
 * engine of `sheet` artifacts, behind `window.kitUniver.mount`. kit.js loads it only for sheets, and falls back to its
 * own grid when it doesn't load. Themed from the kit's tokens (brand indigo, light and dark).
 */
import { UniverSheetsCorePreset } from '@univerjs/preset-sheets-core'
import sheetsCoreEnUS from '@univerjs/preset-sheets-core/locales/en-US'
import { createUniver, defaultTheme, LocaleType, mergeLocales } from '@univerjs/presets'
import '@univerjs/preset-sheets-core/lib/index.css'

type Cell = string | number | boolean | null

export interface UniverMountOptions {
  /** The workbook's (and its one sheet's) name. */
  name: string
  /** Column labels: the first row, frozen. */
  header: string[]
  /** The cells below the header, as stored (`=…` is a formula, references counted from the first data row as row 1). */
  rows: Cell[][]
  dark: boolean
  /** Whether people may change cells (their edits are saved by the caller); `setEditable` changes it later. */
  editable: boolean
  /** Whether to show the toolbar (an editable sheet). Default: `editable`. */
  toolbar?: boolean
  /** A cell someone changed: data row and column (0-based), its new raw value (a formula starts with `=`). */
  onEdit?: (row: number, col: number, value: string) => void
  /** Column widths in pixels, by column. */
  widths?: number[]
}

export interface UniverSheet {
  /** Sets a cell from elsewhere (another viewer's edit) without reporting it back as an edit. */
  setCell(row: number, col: number, value: Cell): void
  setDark(dark: boolean): void
  setEditable(on: boolean): void
  /** The cells as they are now: raw values with formulas (`=…`), and the computed values. */
  grid(): { raw: Cell[][]; values: Cell[][] }
  dispose(): void
}

/** The brand indigo (docs/stylebook.md) as Univer's primary scale. */
const PRIMARY = {
  50: '#f1f1ff',
  100: '#e2e4fb',
  200: '#c6caf5',
  300: '#a6adee',
  400: '#8590e3',
  500: '#5e6ad2',
  600: '#4d58bf',
  700: '#3f489d',
  800: '#31387a',
  900: '#252a5c',
}

/** Formulas are stored with the first data row as row 1; in the workbook the header is row 1. */
export const shiftRows = (formula: string, dr: number) =>
  formula.replace(/"(?:[^"]|"")*"|(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})(?![\w(])/g, (m, d1, col, d2, row) =>
    m.startsWith('"') ? m : `${d1}${col}${d2}${Math.max(1, Number(row) + dr)}`,
  )

const cellOf = (v: Cell): Record<string, unknown> | null => {
  if (v === null || v === '') return null
  if (typeof v === 'string' && v.startsWith('=')) return { f: shiftRows(v, 1) }
  if (typeof v === 'boolean') return { v: v ? 'TRUE' : 'FALSE' }
  return { v }
}

function mount(host: HTMLElement, o: UniverMountOptions): UniverSheet {
  const id = 'sheet1'
  const cols = Math.max(o.header.length, 1)
  const cellData: Record<number, Record<number, Record<string, unknown>>> = { 0: {} }
  o.header.forEach((label, c) => {
    cellData[0]![c] = { v: label, s: 'head' }
  })
  o.rows.forEach((r, i) => {
    const row: Record<number, Record<string, unknown>> = {}
    r.forEach((v, c) => {
      const cell = cellOf(v)
      if (cell) row[c] = cell
    })
    cellData[i + 1] = row
  })
  const { univerAPI } = createUniver({
    locale: LocaleType.EN_US,
    locales: { [LocaleType.EN_US]: mergeLocales(sheetsCoreEnUS) },
    theme: { ...defaultTheme, primary: PRIMARY },
    darkMode: o.dark,
    presets: [
      UniverSheetsCorePreset({
        container: host,
        header: true,
        toolbar: o.toolbar ?? o.editable,
        footer: { sheetBar: false },
      } as never),
    ],
  })
  const columnData: Record<number, { w: number }> = {}
  o.widths?.forEach((w, c) => {
    columnData[c] = { w }
  })
  const wb = univerAPI.createWorkbook({
    id: 'workbook1',
    name: o.name,
    sheetOrder: [id],
    styles: { head: { bl: 1, bg: { rgb: o.dark ? '#141516' : '#f4f4f4' } } },
    sheets: {
      [id]: {
        id,
        name: o.name.slice(0, 31) || 'Sheet1',
        rowCount: Math.max(o.rows.length + 50, 100),
        columnCount: Math.max(cols + 5, 26),
        freeze: { xSplit: 0, ySplit: 1, startRow: 1, startColumn: 0 },
        cellData,
        columnData,
        defaultColumnWidth: 110,
      },
    },
  } as never)
  if (!o.editable) wb.setEditable(false)
  const sheet = () => wb.getActiveSheet()
  let applying = 0

  const rawAt = (row: number, col: number): string => {
    const r = sheet().getRange(row + 1, col)
    const f = r.getFormula()
    if (f) return shiftRows(f, -1)
    const v = r.getRawValue()
    return v === null || v === undefined ? '' : String(v)
  }

  const off = univerAPI.addEvent(
    univerAPI.Event.SheetValueChanged,
    (p: { effectedRanges: { getRow(): number; getColumn(): number; getHeight(): number; getWidth(): number }[] }) => {
      if (applying || !o.onEdit) return
      for (const range of p.effectedRanges ?? []) {
        const r0 = range.getRow()
        const c0 = range.getColumn()
        for (let r = r0; r < r0 + range.getHeight() && r < r0 + 500; r++)
          for (let c = c0; c < c0 + range.getWidth() && c < c0 + 200; c++) if (r > 0) o.onEdit(r - 1, c, rawAt(r - 1, c))
      }
    },
  )

  return {
    setCell(row, col, value) {
      applying++
      try {
        const r = sheet().getRange(row + 1, col)
        if (typeof value === 'string' && value.startsWith('=')) r.setValue(shiftRows(value, 1))
        else r.setValue(value === null ? '' : (value as never))
      } finally {
        applying--
      }
    },
    setDark(dark) {
      univerAPI.toggleDarkMode(dark)
    },
    setEditable(on) {
      wb.setEditable(on)
    },
    grid() {
      const height = Math.max(o.rows.length, sheet().getLastRow())
      const raw: Cell[][] = []
      const values: Cell[][] = []
      for (let r = 0; r < height; r++) {
        raw.push([])
        values.push([])
        for (let c = 0; c < cols; c++) {
          raw[r]!.push(rawAt(r, c) || null)
          const v = sheet()
            .getRange(r + 1, c)
            .getValue()
          values[r]!.push(v === undefined ? null : (v as Cell))
        }
      }
      return { raw, values }
    },
    dispose() {
      off.dispose()
      univerAPI.dispose()
    },
  }
}

;(globalThis as unknown as { kitUniver: unknown }).kitUniver = { mount, shiftRows }
