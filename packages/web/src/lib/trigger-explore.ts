import type { Json, TriggerFlow, TriggerRange, TriggerStats } from '@mp/api'

/**
 * The Triggers page's state and the pure logic behind it: what the URL says is shown (so a view can be shared),
 * which triggers a filter keeps, the rule in words, and the flow graph's nodes and edges.
 */

export const RANGES: { key: TriggerRange; label: string; hours: number }[] = [
  { key: '24h', label: '24 hours', hours: 24 },
  { key: '7d', label: '7 days', hours: 24 * 7 },
  { key: '30d', label: '30 days', hours: 24 * 30 },
]

/** What happened to events, as the events list filters them. `all` is every event. */
export type Outcome = 'all' | 'matched' | 'unmatched' | 'nowhere' | 'pending'
export const OUTCOMES: Outcome[] = ['unmatched', 'nowhere', 'pending', 'matched', 'all']

export type SubState = 'active' | 'ended' | 'all'

/** Everything the page shows that a link should keep. */
export interface TriggerView {
  range: TriggerRange
  source: string
  type: string
  /** Searches triggers, events and nothing else (subscriptions have their own search). */
  q: string
  /** The selected trigger. `?trigger=` is also what the assistant reads as "the trigger on screen". */
  trigger: string
  /** Only triggers that deliver into this context. */
  context: string
  /** Only enabled triggers. */
  enabled: boolean
  /** Which events the events list shows. */
  outcome: Outcome
  page: number
  /** Subscriptions: a subject system, active or ended, a search and a page. */
  sys: string
  sub: SubState
  sq: string
  spage: number
  /** The flow view folded away. */
  flow: boolean
}

export const DEFAULT_VIEW: TriggerView = {
  range: '7d',
  source: '',
  type: '',
  q: '',
  trigger: '',
  context: '',
  enabled: false,
  outcome: 'unmatched',
  page: 0,
  sys: '',
  sub: 'active',
  sq: '',
  spage: 0,
  flow: true,
}

const int = (v: string | null) => {
  const n = Number(v)
  return Number.isInteger(n) && n > 0 ? n : 0
}

export function readView(p: URLSearchParams): TriggerView {
  const range = p.get('range') as TriggerRange | null
  const outcome = p.get('outcome') as Outcome | null
  const sub = p.get('sub') as SubState | null
  return {
    range: range && RANGES.some((r) => r.key === range) ? range : DEFAULT_VIEW.range,
    source: p.get('source') ?? '',
    type: p.get('type') ?? '',
    q: p.get('q') ?? '',
    trigger: p.get('trigger') ?? '',
    context: p.get('context') ?? '',
    enabled: p.get('enabled') === '1',
    outcome: outcome && OUTCOMES.includes(outcome) ? outcome : DEFAULT_VIEW.outcome,
    page: int(p.get('page')),
    sys: p.get('sys') ?? '',
    sub: sub === 'ended' || sub === 'all' ? sub : 'active',
    sq: p.get('sq') ?? '',
    spage: int(p.get('spage')),
    flow: p.get('flow') !== '0',
  }
}

/** The view as URL parameters, leaving out what is the default (so plain `/triggers` stays plain). */
export function writeView(v: TriggerView, keep?: URLSearchParams): URLSearchParams {
  const out = new URLSearchParams()
  // Parameters this page doesn't own (e.g. the assistant's) survive.
  for (const [k, val] of keep ?? []) if (!(k in DEFAULT_VIEW)) out.set(k, val)
  const set = (k: keyof TriggerView, s: string) => {
    if (s) out.set(k, s)
  }
  if (v.range !== DEFAULT_VIEW.range) set('range', v.range)
  set('source', v.source)
  set('type', v.type)
  set('q', v.q)
  set('trigger', v.trigger)
  set('context', v.context)
  if (v.enabled) set('enabled', '1')
  if (v.outcome !== DEFAULT_VIEW.outcome) set('outcome', v.outcome)
  if (v.page) set('page', String(v.page))
  set('sys', v.sys)
  if (v.sub !== 'active') set('sub', v.sub)
  set('sq', v.sq)
  if (v.spage) set('spage', String(v.spage))
  if (!v.flow) set('flow', '0')
  return out
}

/** A change to the view. Changing what is filtered goes back to the first page of each list. */
export function patchView(v: TriggerView, patch: Partial<TriggerView>): TriggerView {
  const next = { ...v, ...patch }
  if (['range', 'source', 'type', 'q', 'outcome'].some((k) => k in patch) && !('page' in patch)) next.page = 0
  if (['sys', 'sub', 'sq'].some((k) => k in patch) && !('spage' in patch)) next.spage = 0
  // A type belongs to its source.
  if ('source' in patch && !('type' in patch) && patch.source !== v.source) next.type = ''
  return next
}

/** Whether any filter narrows what is shown (for "Clear filters"). */
export const isFiltered = (v: TriggerView) => !!(v.source || v.type || v.q || v.context || v.enabled)

/** `*` and `?` globs, as trigger matches use them. */
export function globMatch(glob: string, value: string): boolean {
  if (!glob || glob === '*') return true
  const re = new RegExp(
    `^${glob
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.')}$`,
  )
  return re.test(value)
}

/** The triggers a view keeps: by search, source and type (a trigger's globs), context and enabled. */
export function filterTriggers(stats: TriggerStats[], v: Pick<TriggerView, 'q' | 'source' | 'type' | 'context' | 'enabled'>) {
  const q = v.q.trim().toLowerCase()
  return stats.filter((s) => {
    const d = s.trigger.data
    if (v.enabled && !d.enabled) return false
    if (v.context && s.context?.id !== v.context) return false
    if (v.source && !globMatch(d.source, v.source)) return false
    if (v.type && !globMatch(d.type, v.type)) return false
    if (!q) return true
    const hay = [d.name, d.source, d.type, s.context?.title ?? '', s.employee.name, JSON.stringify(d.filters ?? {})]
    return hay.join(' ').toLowerCase().includes(q)
  })
}

const scalar = (v: Json): string => (typeof v === 'string' ? v : JSON.stringify(v))

/** A trigger's filters, one readable line each: `payload.team is PAY`, `payload.thread is empty`. */
export function describeFilters(filters: Record<string, Json> | undefined): string[] {
  return Object.entries(filters ?? {}).map(([k, v]) => {
    const field = k.replace(/^payload\./, '')
    if (v === null) return `${field} is empty`
    if (Array.isArray(v)) return `${field} is one of ${v.map(scalar).join(', ')}`
    if (typeof v === 'object') return `${field} matches ${JSON.stringify(v)}`
    return `${field} is ${scalar(v)}`
  })
}

/** One line for the table: the filters joined, or `any`. */
export const filtersSummary = (filters: Record<string, Json> | undefined) => describeFilters(filters).join(' · ') || 'any'

export interface FlowNode {
  id: string
  label: string
  detail?: string
  count: number
}

export interface FlowGraph {
  sources: (FlowNode & { source: string; type: string; unmatched: number; nowhere: number; matched: number })[]
  /** Sources left out of the top ones. */
  hiddenSources: number
  triggers: (FlowNode & { enabled: boolean; triggerId: string })[]
  contexts: (FlowNode & { sessionId: string })[]
  edges: { from: string; to: string; key: string; count: number; dashed?: boolean }[]
}

export const sourceNodeId = (source: string, type: string) => `src:${source}|${type}`

/**
 * The flow's three columns: the busiest sources (and every source with an edge), the triggers shown and their
 * contexts, and edges weighted by count. Source → trigger edges come from the server's counts; trigger → context
 * from each trigger's context.
 */
export function flowGraph(flow: TriggerFlow, stats: TriggerStats[], top = 10): FlowGraph {
  const shown = new Set(stats.map((s) => s.trigger.id))
  const edges = flow.edges.filter((e) => shown.has(e.triggerId))
  const linked = new Set(edges.map((e) => sourceNodeId(e.source, e.type)))
  const ranked = flow.sources.map((s) => ({ ...s, id: sourceNodeId(s.source, s.type) }))
  const keep = ranked.filter((s, i) => i < top || linked.has(s.id))
  const fires = new Map(flow.triggers.map((t) => [t.triggerId, t.fires]))
  const contexts = new Map<string, FlowGraph['contexts'][number]>()
  const out: FlowGraph = {
    sources: keep.map((s) => ({
      id: s.id,
      label: s.source,
      detail: s.type,
      count: s.events,
      source: s.source,
      type: s.type,
      unmatched: s.unmatched,
      nowhere: s.nowhere,
      matched: s.matched,
    })),
    hiddenSources: ranked.length - keep.length,
    triggers: stats.map((s) => ({
      id: `trg:${s.trigger.id}`,
      triggerId: s.trigger.id,
      label: s.trigger.data.name,
      detail: `${s.trigger.data.source} · ${s.trigger.data.type}`,
      count: fires.get(s.trigger.id) ?? 0,
      enabled: s.trigger.data.enabled,
    })),
    contexts: [],
    edges: edges.map((e) => ({
      from: sourceNodeId(e.source, e.type),
      to: `trg:${e.triggerId}`,
      key: `${sourceNodeId(e.source, e.type)}>${e.triggerId}`,
      count: e.count,
    })),
  }
  for (const s of stats) {
    if (!s.context) continue
    const id = `ctx:${s.context.id}`
    const c = contexts.get(id) ?? { id, sessionId: s.context.id, label: s.context.title, detail: s.employee.name, count: 0 }
    c.count += fires.get(s.trigger.id) ?? 0
    contexts.set(id, c)
    out.edges.push({
      from: `trg:${s.trigger.id}`,
      to: id,
      key: `${s.trigger.id}>${s.context.id}`,
      count: fires.get(s.trigger.id) ?? 0,
      dashed: s.trigger.data.fork === true,
    })
  }
  out.contexts = [...contexts.values()].sort((a, b) => b.count - a.count)
  // Busiest first in each column, so the lines cross less.
  out.triggers.sort((a, b) => b.count - a.count || Number(b.enabled) - Number(a.enabled))
  return out
}

/** The bucket labels of a flow for a chart: hours as `14:00`, days as `May 3`. */
export function bucketLabel(iso: string, interval: 'hour' | 'day'): string {
  const d = new Date(iso)
  if (interval === 'day') return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  return d.toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' })
}

/** The ISO start of a range ending now (for event lists, which take `since`). */
export function rangeSince(range: TriggerRange, now: number = Date.now()): string {
  const hours = RANGES.find((r) => r.key === range)?.hours ?? 24 * 7
  return new Date(now - hours * 3_600_000).toISOString()
}
