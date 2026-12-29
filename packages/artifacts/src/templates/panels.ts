import type { ArtifactQueryResult } from '@mp/api'
import { ValidationError } from '@mp/core'
import { LIVE_LIMITS, type LiveQuery, type QueryRequest, refreshSeconds } from '../live.ts'
import { escapeHtml } from './text.ts'
import { isObj } from './types.ts'

/**
 * Live panels of a `data` page (docs/spec.md#live-data): each draws a saved query, with filters people set. The page
 * (kit.js, `bootPanels`) runs them by id; what a panel's query is stays on the server.
 */

export const PANEL_TYPES = [
  'table',
  'stat',
  'gauge',
  'bar',
  'line',
  'area',
  'stacked-bar',
  'hbar',
  'pie',
  'doughnut',
  'scatter',
] as const
export type PanelType = (typeof PANEL_TYPES)[number]

export const FILTER_TYPES = ['period', 'date', 'datetime', 'select', 'text', 'number'] as const
export type FilterType = (typeof FILTER_TYPES)[number]
const TONES = ['good', 'warn', 'bad', 'neutral'] as const

/** What a period filter offers: where the time starts, up to now. */
const PERIODS = ['now-24h', 'now-7d', 'now-30d', 'now-90d', 'now-365d']

type Option = { value: string | number; label: string }

export interface DashboardFilter {
  name: string
  label: string
  type: FilterType
  /** The value it starts with; null: all. */
  default: string | number | null
  /** Whether "all" (no value) is a choice. */
  all?: boolean
  options?: Option[]
  /** The options are this saved query's rows: the first column, and its label in the second when there is one. */
  optionsFrom?: string
}

export interface DashboardPanel {
  id: string
  title: string
  subtitle?: string
  type: PanelType
  query: string
  args?: Record<string, unknown>
  /** Which filter gives each parameter its value: made at publishing. */
  bind?: Record<string, string>
  /** Columns of the result. Default: the first is x, every other number is a y. */
  x?: string
  y?: string[]
  /** One series per value of this column (then one y). */
  series?: string
  /** stat, gauge: the column of the first row. Default: its first number. */
  value?: string
  /** stat: a column with the change. */
  delta?: string
  columns?: { key: string; label?: string; type?: string; format?: string }[]
  format?: string
  unit?: string
  min?: number
  max?: number
  thresholds?: { value: number; tone: (typeof TONES)[number] }[]
  stacked?: boolean
  /** Of 12. */
  width: number
  height?: number
}

export interface Dashboard {
  filters: DashboardFilter[]
  panels: DashboardPanel[]
  /** Seconds between updates while the page is open. */
  refresh: number
}

const WIDTHS: Partial<Record<PanelType, number>> = { table: 12, stat: 3, gauge: 3, pie: 4, doughnut: 4 }
const NAMED_WIDTHS: Record<string, number> = { full: 12, half: 6, third: 4, quarter: 3 }
/** The runtime name of a filter's options query. */
const optionsId = (filter: string) => `options.${filter}`

const text = (v: unknown, max: number) => (v === undefined || v === null || v === '' ? undefined : String(v).slice(0, max))
const listOf = (v: unknown, where: string): unknown[] => {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v)) throw new ValidationError(`${where} is a list`)
  return v
}
const number = (v: unknown, where: string): number | undefined => {
  if (v === undefined) return undefined
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new ValidationError(`${where} is a number`)
  return v
}

function normalizeFilter(raw: unknown, i: number): DashboardFilter {
  const w = `filters[${i}]`
  if (!isObj(raw)) throw new ValidationError(`${w} is { name, type, label?, default?, options? }`)
  const name = String(raw.name ?? '')
  if (!/^[A-Za-z_]\w{0,63}$/.test(name)) throw new ValidationError(`${w}.name is letters, digits and _`)
  const type = String(raw.type ?? 'select') as FilterType
  if (!FILTER_TYPES.includes(type)) throw new ValidationError(`${w}.type is one of ${FILTER_TYPES.join(', ')}`)
  const label = text(raw.label, 60) ?? name.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase())
  const optionsFrom = text(raw.optionsFrom, 64)
  let options =
    raw.options === undefined
      ? undefined
      : listOf(raw.options, `${w}.options`).map((o): Option => {
          const v = isObj(o) ? o.value : o
          if (typeof v !== 'string' && typeof v !== 'number')
            throw new ValidationError(`${w}.options are texts, numbers or { value, label }`)
          return { value: v, label: text(isObj(o) ? o.label : undefined, 100) ?? String(v) }
        })
  if (type === 'period') options ??= PERIODS.map((value) => ({ value, label: value }))
  if (type === 'select' && !options?.length && !optionsFrom)
    throw new ValidationError(`${w}: a select needs options, or optionsFrom (a saved query whose first column is the values)`)
  const given = raw.default
  if (given !== undefined && given !== null && typeof given !== 'string' && typeof given !== 'number')
    throw new ValidationError(`${w}.default is a text or a number`)
  const all = raw.all === true || (given === undefined && (!!optionsFrom || !options))
  const start = given ?? (all ? null : type === 'period' ? 'now-30d' : options![0]!.value)
  if (options && start !== null && !options.some((o) => o.value === start)) {
    if (type !== 'period') throw new ValidationError(`${w}.default is not one of its options`)
    options = [{ value: start, label: String(start) }, ...options]
  }
  return {
    name,
    label,
    type,
    default: start,
    ...(all ? { all: true } : {}),
    ...(options ? { options } : {}),
    ...(optionsFrom ? { optionsFrom } : {}),
  }
}

function normalizePanel(raw: unknown, i: number): DashboardPanel {
  const w = `panels[${i}]`
  if (!isObj(raw)) throw new ValidationError(`${w} is { title, type, query, … }`)
  const type = String(raw.type ?? 'table') as PanelType
  if (!PANEL_TYPES.includes(type)) throw new ValidationError(`${w}.type is one of ${PANEL_TYPES.join(', ')}`)
  const title = text(raw.title, 200)?.trim()
  if (!title) throw new ValidationError(`${w}.title is required`)
  if (typeof raw.query !== 'string' || !raw.query)
    throw new ValidationError(`${w}.query is the name of a saved query: keep it first with queries.save`)
  if (raw.args !== undefined && !isObj(raw.args)) throw new ValidationError(`${w}.args is { parameter: value or "{{filter}}" }`)
  const width = typeof raw.width === 'string' ? NAMED_WIDTHS[raw.width] : (raw.width ?? WIDTHS[type] ?? 6)
  if (!Number.isInteger(width) || (width as number) < 2 || (width as number) > 12)
    throw new ValidationError(`${w}.width is 2 to 12 (of 12), or full, half, third, quarter`)
  const height = number(raw.height, `${w}.height`)
  if (height !== undefined && (height < 80 || height > 1000)) throw new ValidationError(`${w}.height is 80 to 1000 (pixels)`)
  const y = raw.y === undefined ? undefined : (Array.isArray(raw.y) ? raw.y : [raw.y]).map(String)
  const thresholds = listOf(raw.thresholds, `${w}.thresholds`).map((t, j) => {
    if (!isObj(t) || typeof t.value !== 'number' || !TONES.includes(t.tone as never))
      throw new ValidationError(`${w}.thresholds[${j}] is { value, tone: ${TONES.join(' | ')} }`)
    return { value: t.value, tone: t.tone as (typeof TONES)[number] }
  })
  const columns = listOf(raw.columns, `${w}.columns`).map((c, j) => {
    if (typeof c === 'string') return { key: c }
    if (!isObj(c) || typeof c.key !== 'string')
      throw new ValidationError(`${w}.columns[${j}] is a column name, or { key, label?, type?, format? }`)
    return {
      key: c.key,
      ...(c.label !== undefined ? { label: String(c.label).slice(0, 200) } : {}),
      ...(c.type !== undefined ? { type: String(c.type) } : {}),
      ...(c.format !== undefined ? { format: String(c.format) } : {}),
    }
  })
  const [min, max] = [number(raw.min, `${w}.min`), number(raw.max, `${w}.max`)]
  if (type === 'gauge' && (min ?? 0) >= (max ?? 100))
    throw new ValidationError(`${w}: max must be more than min (default 0 to 100)`)
  const optional = Object.fromEntries(
    (['subtitle', 'x', 'series', 'value', 'delta', 'format', 'unit'] as const).flatMap((k) => {
      const v = text(raw[k], k === 'subtitle' ? 300 : 200)
      return v === undefined ? [] : [[k, v]]
    }),
  )
  return {
    id: `p${i + 1}`,
    title,
    type,
    query: raw.query,
    ...(raw.args && Object.keys(raw.args as object).length ? { args: raw.args as Record<string, unknown> } : {}),
    ...optional,
    ...(y ? { y } : {}),
    ...(columns.length ? { columns } : {}),
    ...(thresholds.length ? { thresholds: thresholds.sort((a, b) => a.value - b.value) } : {}),
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    ...(raw.stacked === true ? { stacked: true } : {}),
    width: width as number,
    ...(height !== undefined ? { height } : {}),
  }
}

/** The live part of a `data` spec, or undefined when it has no panels. */
export function normalizeDashboard(raw: Record<string, unknown>): Dashboard | undefined {
  const panels = listOf(raw.panels, 'panels').map(normalizePanel)
  const filters = listOf(raw.filters, 'filters').map(normalizeFilter)
  if (!panels.length) {
    if (filters.length) throw new ValidationError('filters are for panels: add panels, each drawing a saved query')
    return undefined
  }
  const names = filters.map((f) => f.name)
  const twice = names.find((n, i) => names.indexOf(n) !== i)
  if (twice) throw new ValidationError(`there are two filters named ${twice}`)
  return { filters, panels, refresh: refreshSeconds(raw.refresh, 'refresh') }
}

/** The names of the saved queries a dashboard uses. */
export const dashboardQueries = (d: Dashboard) => [
  ...d.panels.map((p) => p.query),
  ...d.filters.flatMap((f) => (f.optionsFrom ? [f.optionsFrom] : [])),
]

/**
 * Connects filters to the parameters of the panels' queries: an arg `"{{filter}}"`, or a parameter with a filter's
 * name. Everything else given in `args` is fixed. Returns the queries the page needs, with the values they start with.
 */
export function bindDashboard(
  d: Dashboard,
  queries: Map<string, LiveQuery>,
): { dashboard: Dashboard; requests: Record<string, QueryRequest>; first: Record<string, Record<string, unknown>> } {
  const byName = new Map(d.filters.map((f) => [f.name, f]))
  const used = new Set<string>()
  const requests: Record<string, QueryRequest> = {}
  const first: Record<string, Record<string, unknown>> = {}

  const panels = d.panels.map((p) => {
    const args = { ...p.args }
    const bind: Record<string, string> = {}
    for (const param of queries.get(p.query)!.params) {
      const v = args[param.name]
      const filter =
        typeof v === 'string'
          ? /^\{\{\s*(\w+)\s*\}\}$/.exec(v)?.[1]
          : v === undefined && byName.has(param.name)
            ? param.name
            : undefined
      if (!filter) continue
      if (!byName.has(filter)) throw new ValidationError(`${p.title}: there is no filter ${filter}`)
      bind[param.name] = filter
      used.add(filter)
      delete args[param.name]
    }
    const choices = Object.fromEntries(
      Object.entries(bind).flatMap(([param, f]) => {
        const { options, type } = byName.get(f)!
        return options && type === 'select' ? [[param, options.map((o) => o.value)]] : []
      }),
    )
    requests[p.id] = {
      query: p.query,
      args,
      params: Object.keys(bind),
      ...(Object.keys(choices).length ? { choices } : {}),
      refresh: d.refresh,
      maxRows: p.type === 'table' ? LIVE_LIMITS.rows : 2000,
    }
    first[p.id] = Object.fromEntries(Object.entries(bind).map(([param, f]) => [param, byName.get(f)!.default]))
    const { args: _given, ...rest } = p
    return { ...rest, ...(Object.keys(args).length ? { args } : {}), ...(Object.keys(bind).length ? { bind } : {}) }
  })
  const idle = d.filters.find((f) => !used.has(f.name))
  if (idle)
    throw new ValidationError(
      `the filter ${idle.name} changes nothing: no panel's query has a parameter ${idle.name} (or give a panel args { <parameter>: "{{${idle.name}}}" })`,
    )
  for (const f of d.filters)
    if (f.optionsFrom) {
      const id = optionsId(f.name)
      requests[id] = { query: f.optionsFrom, args: {}, params: [], refresh: Math.max(d.refresh, 300), maxRows: 1000 }
      first[id] = {}
    }
  return { dashboard: { ...d, panels }, requests, first }
}

/** Checks the columns a panel names against what its query returned. */
export function checkPanels(d: Dashboard, results: Record<string, ArtifactQueryResult>): void {
  for (const p of d.panels) {
    const have = results[p.id]?.columns
    if (!have) continue
    const named = [p.x, p.series, p.value, p.delta, ...(p.y ?? []), ...(p.columns ?? []).map((c) => c.key)]
    const missing = named.find((c) => c !== undefined && !have.includes(c))
    if (missing)
      throw new ValidationError(`${p.title}: the query ${p.query} has no column ${missing} (it has ${have.join(', ')})`)
  }
}

// ── Rendering ─────────────────────────────────────────────────────────────

export function panelsHtml(d: Dashboard): string {
  const card = (p: DashboardPanel) =>
    `<div class="kit-card kit-panel kit-panel-${p.type}" style="--kit-span:${p.width}" data-kit-panel="${p.id}" aria-busy="true"><div class="kit-panel-head"><h3>${escapeHtml(p.title)}</h3><span class="kit-panel-note" role="status"></span></div>${p.subtitle ? `<p class="kit-card-sub">${escapeHtml(p.subtitle)}</p>` : ''}<div class="kit-panel-body"${p.height ? ` style="--kit-chart-h:${p.height}px"` : ''}></div></div>`
  return `${d.filters.length ? '<form class="kit-filters" data-kit-filters aria-label="Filters"></form>\n' : ''}<section class="kit-section kit-panels" aria-label="Live data">${d.panels.map(card).join('')}</section>`
}

/** What the page's script needs: how to draw, and which filter feeds what. Not the queries, nor values fixed for them. */
export function panelsData(d: Dashboard) {
  return {
    refresh: d.refresh,
    filters: d.filters.map(({ optionsFrom, ...f }) => ({ ...f, ...(optionsFrom ? { optionsQuery: optionsId(f.name) } : {}) })),
    panels: d.panels.map(({ query: _q, args: _a, width: _w, subtitle: _s, ...p }) => p),
  }
}
