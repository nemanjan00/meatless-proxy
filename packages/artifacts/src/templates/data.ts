import { ValidationError } from '@mp/core'
import { renderMarkdown } from './markdown.ts'
import { byline, header, shell } from './page.ts'
import { type Dashboard, normalizeDashboard, panelsData, panelsHtml } from './panels.ts'
import { escapeHtml, formatDate, formatNumber } from './text.ts'
import { isObj, type PreparedTemplate, type RenderContext, specOf, type TemplateInput } from './types.ts'

/**
 * The `data` type: a dashboard or report from a JSON spec. Stats, charts, tables and sections, and every number with
 * where it came from (`source`). With `live`, the page reads `data/spec` from its database and the employee updates
 * the numbers there (`artifacts.data`) without publishing again. `panels` draw saved queries of the employee's databases,
 * and update themselves (panels.ts).
 */

export const CHART_TYPES = ['bar', 'line', 'area', 'pie', 'doughnut', 'scatter', 'stacked-bar', 'hbar'] as const
export type ChartType = (typeof CHART_TYPES)[number]
const COLUMN_TYPES = ['text', 'number', 'currency', 'percent', 'date', 'boolean'] as const

export type Source = string | { label?: string; url?: string }

export interface DataStat {
  id?: string
  label: string
  value: number | string
  unit?: string
  format?: string
  delta?: number | string
  deltaFormat?: string
  deltaLabel?: string
  tone?: 'good' | 'bad' | 'neutral'
  source?: Source
  hint?: string
}
export interface DataChart {
  id?: string
  title: string
  subtitle?: string
  type: ChartType
  labels: (string | number)[]
  series: { name: string; values: (number | null | { x: number; y: number })[] }[]
  source?: Source
  format?: string
  stacked?: boolean
  height?: number
}
export interface DataColumn {
  key: string
  label: string
  type?: (typeof COLUMN_TYPES)[number]
  format?: string
}
export interface DataTable {
  id?: string
  title?: string
  columns: DataColumn[]
  rows: unknown[][]
  source?: Source
}
export interface DataSpec {
  title?: string
  subtitle?: string
  intro?: string
  /** ISO: the moment the numbers are as of. */
  asOf?: string
  stats: DataStat[]
  charts: DataChart[]
  tables: DataTable[]
  sections: { title?: string; markdown: string }[]
  live?: boolean
  /** Live panels and their filters. */
  dashboard?: Dashboard
}

const str = (v: unknown, max = 500) => (v === undefined || v === null ? undefined : String(v).slice(0, max))
const list = (v: unknown, where: string): unknown[] => {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v)) throw new ValidationError(`${where} is a list`)
  return v
}

function source(v: unknown, where: string): Source | undefined {
  if (v === undefined || v === null || v === '') return undefined
  if (typeof v === 'string') return v.slice(0, 500)
  if (isObj(v)) {
    const out: { label?: string; url?: string } = {}
    if (v.label !== undefined) out.label = String(v.label).slice(0, 300)
    if (v.url !== undefined) {
      if (typeof v.url !== 'string' || !/^https?:\/\//i.test(v.url)) throw new ValidationError(`${where}.url is an http(s) link`)
      out.url = v.url.slice(0, 2000)
    }
    return out
  }
  throw new ValidationError(`${where} is text, or { label, url }`)
}

const id = (v: unknown, where: string) => {
  if (v === undefined) return undefined
  const s = String(v)
  if (!/^[\w.-]{1,64}$/.test(s)) throw new ValidationError(`${where}.id: letters, digits, _ . -; at most 64`)
  return s
}

/** Checks a dashboard spec and fills in defaults. Errors say exactly which item is wrong. */
export function normalizeDataSpec(raw: Record<string, unknown>): DataSpec {
  const stats = list(raw.stats, 'stats').map((s, i): DataStat => {
    const w = `stats[${i}]`
    if (!isObj(s)) throw new ValidationError(`${w} is { label, value, unit?, delta?, source? }`)
    if (typeof s.label !== 'string' || !s.label.trim()) throw new ValidationError(`${w}.label is required`)
    if (typeof s.value !== 'number' && typeof s.value !== 'string')
      throw new ValidationError(`${w}.value is a number (or text, like "n/a")`)
    if (s.delta !== undefined && typeof s.delta !== 'number' && typeof s.delta !== 'string')
      throw new ValidationError(`${w}.delta is a number or text like "+12%"`)
    if (s.tone !== undefined && !['good', 'bad', 'neutral'].includes(String(s.tone)))
      throw new ValidationError(`${w}.tone is good, bad or neutral`)
    const out: DataStat = { label: s.label.slice(0, 200), value: typeof s.value === 'string' ? s.value.slice(0, 100) : s.value }
    const sid = id(s.id, w)
    if (sid) out.id = sid
    if (s.unit !== undefined) out.unit = String(s.unit).slice(0, 20)
    if (s.format !== undefined) out.format = String(s.format)
    if (s.delta !== undefined) out.delta = s.delta as number | string
    if (s.deltaFormat !== undefined) out.deltaFormat = String(s.deltaFormat)
    if (s.deltaLabel !== undefined) out.deltaLabel = String(s.deltaLabel).slice(0, 100)
    if (s.tone !== undefined) out.tone = s.tone as DataStat['tone']
    const src = source(s.source, `${w}.source`)
    if (src) out.source = src
    if (s.hint !== undefined) out.hint = String(s.hint).slice(0, 300)
    return out
  })
  const charts = list(raw.charts, 'charts').map((c, i): DataChart => {
    const w = `charts[${i}]`
    if (!isObj(c)) throw new ValidationError(`${w} is { title, type, labels, series: [{ name, values }] }`)
    const type = String(c.type ?? 'bar') as ChartType
    if (!CHART_TYPES.includes(type)) throw new ValidationError(`${w}.type is one of ${CHART_TYPES.join(', ')}`)
    const labels = list(c.labels, `${w}.labels`).map((l) => (typeof l === 'number' ? l : String(l).slice(0, 100)))
    const series = list(c.series, `${w}.series`).map((s, j) => {
      const ws = `${w}.series[${j}]`
      if (!isObj(s)) throw new ValidationError(`${ws} is { name, values }`)
      const values = list(s.values, `${ws}.values`).map((v, k) => {
        if (v === null) return null
        if (type === 'scatter') {
          if (Array.isArray(v) && v.length === 2 && v.every((n) => typeof n === 'number'))
            return { x: v[0] as number, y: v[1] as number }
          if (isObj(v) && typeof v.x === 'number' && typeof v.y === 'number') return { x: v.x, y: v.y }
          throw new ValidationError(`${ws}.values[${k}] is [x, y] in a scatter chart`)
        }
        if (typeof v !== 'number' || !Number.isFinite(v)) throw new ValidationError(`${ws}.values[${k}] is a number (or null)`)
        return v
      })
      if (type !== 'scatter' && labels.length && values.length !== labels.length)
        throw new ValidationError(`${ws} has ${values.length} values for ${labels.length} labels`)
      return { name: String(s.name ?? `Series ${j + 1}`).slice(0, 100), values }
    })
    if (!series.length) throw new ValidationError(`${w}.series needs at least one { name, values }`)
    if ((type === 'pie' || type === 'doughnut') && series.length > 1)
      throw new ValidationError(`${w}: a ${type} chart has one series (its slices are the labels)`)
    if (typeof c.title !== 'string' || !c.title.trim()) throw new ValidationError(`${w}.title is required`)
    const out: DataChart = { title: c.title.slice(0, 200), type, labels, series }
    const cid = id(c.id, w)
    if (cid) out.id = cid
    if (c.subtitle !== undefined) out.subtitle = String(c.subtitle).slice(0, 300)
    const src = source(c.source, `${w}.source`)
    if (src) out.source = src
    if (c.format !== undefined) out.format = String(c.format)
    if (c.stacked === true) out.stacked = true
    if (c.height !== undefined) {
      const h = Number(c.height)
      if (!Number.isFinite(h) || h < 120 || h > 800) throw new ValidationError(`${w}.height is 120 to 800 (pixels)`)
      out.height = h
    }
    return out
  })
  const tables = list(raw.tables, 'tables').map((t, i): DataTable => {
    const w = `tables[${i}]`
    if (!isObj(t)) throw new ValidationError(`${w} is { title, columns, rows }`)
    const rowsIn = list(t.rows, `${w}.rows`)
    if (rowsIn.length > 5000) throw new ValidationError(`${w} has more than 5000 rows: publish it as a sheet`)
    let columns: DataColumn[]
    if (t.columns !== undefined)
      columns = list(t.columns, `${w}.columns`).map((c, j) => {
        if (typeof c === 'string') return { key: c, label: c }
        if (!isObj(c) || (c.key === undefined && c.label === undefined))
          throw new ValidationError(`${w}.columns[${j}] is a name, or { key, label, type? }`)
        const type = c.type === undefined ? undefined : String(c.type)
        if (type && !(COLUMN_TYPES as readonly string[]).includes(type))
          throw new ValidationError(`${w}.columns[${j}].type is one of ${COLUMN_TYPES.join(', ')}`)
        return {
          key: String(c.key ?? c.label),
          label: String(c.label ?? c.key).slice(0, 200),
          ...(type ? { type: type as DataColumn['type'] } : {}),
          ...(c.format !== undefined ? { format: String(c.format) } : {}),
        }
      })
    else if (isObj(rowsIn[0])) columns = Object.keys(rowsIn[0] as object).map((k) => ({ key: k, label: k }))
    else throw new ValidationError(`${w}.columns is required when rows are lists`)
    const rows = rowsIn.map((r, j) => {
      if (Array.isArray(r)) return columns.map((_, k) => r[k] ?? null)
      if (isObj(r)) return columns.map((c) => r[c.key] ?? null)
      throw new ValidationError(`${w}.rows[${j}] is a list or an object`)
    })
    // A column with only numbers reads as numbers (right-aligned).
    columns = columns.map((c, k) =>
      c.type ? c : rows.length && rows.every((r) => r[k] === null || typeof r[k] === 'number') ? { ...c, type: 'number' } : c,
    )
    const out: DataTable = { columns, rows }
    const tid = id(t.id, w)
    if (tid) out.id = tid
    if (t.title !== undefined) out.title = String(t.title).slice(0, 200)
    const src = source(t.source, `${w}.source`)
    if (src) out.source = src
    return out
  })
  const sections = list(raw.sections, 'sections').map((s, i) => {
    if (typeof s === 'string') return { markdown: s }
    if (!isObj(s) || typeof s.markdown !== 'string') throw new ValidationError(`sections[${i}] is { title?, markdown }`)
    return { ...(s.title !== undefined ? { title: String(s.title).slice(0, 200) } : {}), markdown: s.markdown }
  })
  // Published before, and read back to change it: the panels are under `dashboard`.
  const dashboard = normalizeDashboard(isObj(raw.dashboard) ? { ...raw.dashboard, ...raw } : raw)
  if (!dashboard && !stats.length && !charts.length && !tables.length && !sections.length && typeof raw.intro !== 'string')
    throw new ValidationError('a data page needs panels, stats, charts, tables or sections')
  const spec: DataSpec = { stats, charts, tables, sections, ...(dashboard ? { dashboard } : {}) }
  if (raw.title !== undefined) spec.title = str(raw.title, 200)!
  if (raw.subtitle !== undefined) spec.subtitle = str(raw.subtitle, 500)!
  if (typeof raw.intro === 'string') spec.intro = raw.intro
  if (raw.asOf !== undefined) spec.asOf = str(raw.asOf, 40)!
  return spec
}

export function prepareData(input: TemplateInput): PreparedTemplate {
  const spec = normalizeDataSpec(specOf(input.content, 'a data page’s content', ValidationError))
  const live = input.options?.live === true
  if (live) spec.live = true
  return {
    kind: 'data',
    entry: 'data.json',
    files: [{ path: 'data.json', bytes: new TextEncoder().encode(JSON.stringify(spec, null, 2)) }],
    ...(live ? { capabilities: { db: { collections: { data: { readOnly: true } } } } } : {}),
    ...(spec.dashboard ? { dashboard: spec.dashboard } : {}),
  }
}

// ── Rendering ─────────────────────────────────────────────────────────────

function sourceHtml(s: Source | undefined, prefix = 'Source: '): string {
  if (!s) return ''
  if (typeof s === 'string') {
    if (/^https?:\/\/\S+$/i.test(s))
      return `<div class="kit-source">${prefix}<a href="${escapeHtml(s)}" target="_blank" rel="noopener noreferrer">${escapeHtml(s.replace(/^https?:\/\//, ''))}</a></div>`
    return `<div class="kit-source">${prefix}${escapeHtml(s)}</div>`
  }
  const label = escapeHtml(s.label ?? s.url ?? '')
  return `<div class="kit-source">${prefix}${s.url ? `<a href="${escapeHtml(s.url)}" target="_blank" rel="noopener noreferrer">${label}</a>` : label}</div>`
}

const cell = (v: unknown, c: DataColumn) => {
  if (v === null || v === undefined) return ''
  if (typeof v === 'number') return escapeHtml(formatNumber(v, c.format ?? (c.type === 'percent' ? 'percent' : undefined)))
  if (typeof v === 'boolean') return v ? 'Yes' : 'No'
  return escapeHtml(typeof v === 'object' ? JSON.stringify(v) : String(v))
}
const numeric = (c: DataColumn) => c.type === 'number' || c.type === 'currency' || c.type === 'percent'

function statHtml(s: DataStat): string {
  const value = typeof s.value === 'number' ? formatNumber(s.value, s.format) : s.value
  let delta = ''
  if (s.delta !== undefined) {
    const n = typeof s.delta === 'number' ? s.delta : Number.parseFloat(String(s.delta).replace(/[^\d.+-]/g, ''))
    const down = typeof s.delta === 'number' ? s.delta < 0 : /^\s*[-−]/.test(String(s.delta))
    const up =
      !down && (typeof s.delta === 'number' ? s.delta > 0 : /^\s*\+/.test(String(s.delta)) || (Number.isFinite(n) && n > 0))
    const tone = s.tone ?? (up ? 'good' : down ? 'bad' : 'neutral')
    const text =
      typeof s.delta === 'number'
        ? `${s.delta > 0 ? '+' : s.delta < 0 ? '−' : ''}${formatNumber(Math.abs(s.delta), s.deltaFormat)}`
        : s.delta
    const arrow = up ? '↑' : down ? '↓' : ''
    delta = `<span class="kit-delta kit-${tone}">${arrow ? `<span aria-hidden="true">${arrow}</span>` : ''}${escapeHtml(text)}</span>`
  }
  const foot =
    delta || s.deltaLabel || s.hint
      ? `<div class="kit-stat-foot">${delta}${s.deltaLabel ? `<span>${escapeHtml(s.deltaLabel)}</span>` : ''}${s.hint ? `<span>${escapeHtml(s.hint)}</span>` : ''}</div>`
      : ''
  return `<div class="kit-stat"${s.id ? ` data-kit-stat="${escapeHtml(s.id)}"` : ''}><div class="kit-stat-label">${escapeHtml(s.label)}</div><div class="kit-stat-value">${escapeHtml(value)}${s.unit ? `<span class="kit-stat-unit">${escapeHtml(s.unit)}</span>` : ''}</div>${foot}${sourceHtml(s.source)}</div>`
}

function chartHtml(c: DataChart, i: number): string {
  // The numbers as a table too: for screen readers, and for anyone without script.
  const round = c.type === 'pie' || c.type === 'doughnut'
  const fallback =
    c.type === 'scatter'
      ? ''
      : `<table class="kit-sr"><caption>${escapeHtml(c.title)}</caption><thead><tr><th></th>${c.series.map((s) => `<th>${escapeHtml(s.name)}</th>`).join('')}</tr></thead><tbody>${c.labels
          .map(
            (l, k) =>
              `<tr><th>${escapeHtml(String(l))}</th>${c.series.map((s) => `<td>${typeof s.values[k] === 'number' ? escapeHtml(formatNumber(s.values[k] as number, c.format)) : ''}</td>`).join('')}</tr>`,
          )
          .join('')}</tbody></table>`
  return `<figure class="kit-card"><h3>${escapeHtml(c.title)}</h3>${c.subtitle ? `<p class="kit-card-sub">${escapeHtml(c.subtitle)}</p>` : ''}<div data-kit-chart="${i}" class="kit-chart-host"><div class="kit-chart${round ? ' kit-round' : ''}"></div></div>${fallback}${sourceHtml(c.source)}</figure>`
}

/** Tables with more rows than this become a grid in the page (AG Grid: sort, filter, search); the first rows are HTML. */
export const GRID_FROM_ROWS = 50

function tableHtml(t: DataTable, index: number): string {
  const head = t.columns.map((c) => `<th scope="col"${numeric(c) ? ' class="kit-n"' : ''}>${escapeHtml(c.label)}</th>`).join('')
  const big = t.rows.length > GRID_FROM_ROWS
  const body = t.rows
    .slice(0, big ? GRID_FROM_ROWS : undefined)
    .map((r) => `<tr>${t.columns.map((c, k) => `<td${numeric(c) ? ' class="kit-n"' : ''}>${cell(r[k], c)}</td>`).join('')}</tr>`)
    .join('')
  return `<div class="kit-card kit-table-card"${big ? ` data-kit-grid="${index}"` : ''}>${t.title ? `<h3>${escapeHtml(t.title)}</h3>` : ''}<div class="kit-scroll"><table class="kit-table"${t.id ? ` data-kit-table="${escapeHtml(t.id)}"` : ''}><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>${big ? `<p class="kit-status">${t.rows.length.toLocaleString('en-US')} rows</p>` : ''}${sourceHtml(t.source)}</div>`
}

/** A dashboard or report page. */
export function renderData(json: string, ctx: RenderContext): string {
  const spec = JSON.parse(json) as DataSpec
  const title = ctx.title || spec.title || 'Report'
  const asOf = formatDate(spec.asOf)
  const parts: string[] = []
  if (spec.intro) parts.push(`<div class="kit-prose kit-intro">${renderMarkdown(spec.intro, { anchors: false }).html}</div>`)
  if (spec.dashboard) parts.push(panelsHtml(spec.dashboard))
  if (spec.stats.length)
    parts.push(
      `<section class="kit-section kit-stats" aria-label="Key numbers"><div class="kit-grid">${spec.stats.map(statHtml).join('')}</div></section>`,
    )
  if (spec.charts.length)
    parts.push(
      `<section class="kit-section" aria-label="Charts"><div class="kit-grid ${spec.charts.length > 1 ? 'kit-2' : 'kit-1'}">${spec.charts.map(chartHtml).join('')}</div></section>`,
    )
  spec.tables.forEach((t, i) => {
    parts.push(`<section class="kit-section">${tableHtml(t, i)}</section>`)
  })
  for (const s of spec.sections)
    parts.push(
      `<section class="kit-section">${s.title ? `<h2>${escapeHtml(s.title)}</h2>` : ''}<div class="kit-prose">${renderMarkdown(s.markdown, { anchors: false }).html}</div></section>`,
    )
  const live = spec.dashboard
    ? '<button class="kit-pill kit-good kit-refresh" type="button" data-kit-refresh title="Update now">Live</button>'
    : spec.live
      ? '<span class="kit-pill kit-good" data-kit-updated>Live</span>'
      : ''
  const body = `<main class="kit-page">
${header({
  title,
  lede: spec.subtitle ?? ctx.description,
  byline: byline({
    author: ctx.author,
    date: ctx.date,
    version: ctx.version,
    extra: asOf ? [`<span>Numbers as of ${escapeHtml(asOf)}</span>`] : [],
  }),
  actions: live,
})}
${parts.join('\n')}
</main>`
  // kit.js gets what it draws (charts) and what it updates live (ids), not the whole page again.
  const data = {
    ...(spec.dashboard ? { dashboard: panelsData(spec.dashboard) } : {}),
    live: !!spec.live,
    charts: spec.charts.map((c) => ({
      ...(c.id ? { id: c.id } : {}),
      title: c.title,
      type: c.type,
      labels: c.labels,
      series: c.series,
      ...(c.format ? { format: c.format } : {}),
      ...(c.stacked ? { stacked: true } : {}),
      ...(c.height ? { height: c.height } : {}),
    })),
    tables: spec.tables.filter((t) => t.id).map((t) => ({ id: t.id, columns: t.columns })),
    // Big tables, whole: the page shows them as grids.
    grids: spec.tables
      .map((t, index) => ({ index, columns: t.columns, rows: t.rows }))
      .filter((g) => g.rows.length > GRID_FROM_ROWS),
  }
  return shell({
    title,
    kitBase: ctx.kitBase,
    kind: 'data',
    body,
    data,
    capabilities: ctx.capabilities,
    description: ctx.description,
  })
}
