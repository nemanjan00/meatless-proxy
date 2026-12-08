import type { ApiEvent, Subscription, SubscriptionSummary, TriggerFlow, TriggerStats } from '@mp/api'
import {
  AlertTriangle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleDashed,
  CircleOff,
  Link2,
  Plus,
  Radio,
  Search,
  Workflow,
  X,
  Zap,
} from 'lucide-react'
import { type ReactNode, useCallback, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { ConnectorLayer, useConnectors } from '@/components/connectors.tsx'
import { type DataColumn, DataTable } from '@/components/data-table.tsx'
import { EmptyState, ErrorState, LoadingRows } from '@/components/empty.tsx'
import { SubjectLink } from '@/components/links.tsx'
import { CardRow } from '@/components/card-row.tsx'
import { FilterBar as SharedFilterBar } from '@/components/filter-bar.tsx'
import { ANY, BarSelect } from '@/components/knowledge-ui.tsx'
import { NewTriggerDialog, type TriggerDraft } from '@/components/new-trigger-dialog.tsx'
import { RangePicker } from '@/components/range-picker.tsx'
import { EventName, SourceName, TermHint, TermLabel } from '@/components/term.tsx'
import { Page, SectionTitle } from '@/components/page.tsx'
import { EmployeeAvatar } from '@/components/people.tsx'
import { Sparkline } from '@/components/sparkline.tsx'
import { TriggerDetail } from '@/components/trigger-detail.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Input } from '@/components/ui/input.tsx'
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet.tsx'
import { Switch } from '@/components/ui/switch.tsx'
import { useApi, useLiveReload, useLoad } from '@/lib/api.tsx'
import { useAuth } from '@/lib/auth.tsx'
import { useEmployees } from '@/lib/employees.tsx'
import { formatDateTime, formatNumber, pluralize, timeAgo } from '@/lib/format.ts'
import { CONCEPTS, eventLabel, sourceLabel, subscriptionRole, systemLabel } from '@/lib/glossary.ts'
import { eventSubject } from '@/lib/links.ts'
import { eventTitle, routingOutcome } from '@/lib/routing.ts'
import {
  filterTriggers,
  filtersSummary,
  flowGraph,
  type Outcome,
  patchView,
  RANGES,
  rangeSince,
  readView,
  sourceNodeId,
  type TriggerView,
  writeView,
} from '@/lib/trigger-explore.ts'
import { useIsMobile } from '@/hooks/use-mobile.ts'
import { cn } from '@/lib/utils.ts'

/**
 * Triggers (docs/spec.md#web-ui): what comes in, what it starts, and what falls through. A summary strip of
 * clickable counts, filters kept in the URL, the triggers as a sortable table with a detail panel, the flow from
 * sources through triggers to contexts (counted by the server over the range), the events that matched nothing,
 * and the subscriptions grouped by system and session. Nothing here loads more than a page of records.
 */

/** Events per page in the events list. */
export const EVENTS_PAGE = 25
/** Subscribed sessions per page. */
export const SESSIONS_PAGE = 20
/** Subscriptions shown per session before "show all". */
const SUBS_SHOWN = 4

const OUTCOME_INFO: Record<Outcome, { label: string; empty: string }> = {
  unmatched: {
    label: CONCEPTS.unmatched.label,
    empty: 'Every event in this range matched a rule, or wasn’t meant for anyone.',
  },
  nowhere: {
    label: CONCEPTS.nowhere.label,
    empty:
      'Nothing was dropped in this range. Events delivered to nobody are sessions’ own replies and people talking among themselves.',
  },
  pending: { label: 'Waiting', empty: 'Every event has been routed.' },
  matched: { label: 'Matched a rule', empty: 'No event matched a trigger, a subscription or a tag in this range.' },
  all: { label: 'All', empty: 'No events in this range.' },
}

function useView(): [TriggerView, (patch: Partial<TriggerView>) => void] {
  const [params, setParams] = useSearchParams()
  const view = useMemo(() => readView(params), [params])
  const set = useCallback(
    (patch: Partial<TriggerView>) => setParams((p) => writeView(patchView(readView(p), patch), p), { replace: true }),
    [setParams],
  )
  return [view, set]
}

// ─── summary strip ──────────────────────────────────────────────────────────

function Stat({
  label,
  value,
  sub,
  active,
  tone,
  onClick,
  testId,
}: {
  label: string
  value: ReactNode
  sub?: ReactNode
  active?: boolean
  tone?: 'warn' | 'muted'
  onClick(): void
  testId: string
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      data-testid={testId}
      className={cn(
        'flex min-w-0 flex-col rounded-lg border bg-card px-3 py-2 text-left transition-quick hover:border-[var(--fg-quaternary)]',
        active && 'border-ring ring-1 ring-ring',
      )}
    >
      <span className="truncate text-micro text-fg-tertiary">{label}</span>
      <span
        className={cn(
          'text-title1 font-semibold tabular-nums',
          tone === 'warn' && 'text-[var(--orange)]',
          tone === 'muted' && 'text-fg-secondary',
        )}
      >
        {value}
      </span>
      {sub && <span className="truncate text-micro text-fg-quaternary">{sub}</span>}
    </button>
  )
}

function SummaryStrip({
  flow,
  view,
  set,
  scrollTo,
}: {
  flow: TriggerFlow
  view: TriggerView
  set(p: Partial<TriggerView>): void
  scrollTo(id: string): void
}) {
  const t = flow.totals
  const range = RANGES.find((r) => r.key === view.range)!.label
  const outcome = (o: Outcome) => {
    set({ outcome: o })
    scrollTo('trigger-events-section')
  }
  return (
    <div className="grid grid-cols-2 gap-2 @lg:grid-cols-4 @5xl:grid-cols-8" data-testid="trigger-summary">
      <Stat
        testId="stat-24h"
        label="Events · 24h"
        value={formatNumber(t.last24h)}
        active={view.range === '24h'}
        onClick={() => set({ range: '24h' })}
      />
      <Stat
        testId="stat-7d"
        label="Events · 7d"
        value={formatNumber(t.last7d)}
        active={view.range === '7d'}
        onClick={() => set({ range: '7d' })}
      />
      <Stat
        testId="stat-matched"
        label="Matched a rule"
        value={formatNumber(t.matched)}
        sub={`${formatNumber(t.triggerFires)} trigger fires · ${range}`}
        active={view.outcome === 'matched'}
        onClick={() => outcome('matched')}
      />
      <Stat
        testId="stat-unmatched"
        label="Unmatched"
        value={formatNumber(t.unmatched)}
        sub="went to intake"
        tone={t.unmatched ? 'warn' : undefined}
        active={view.outcome === 'unmatched'}
        onClick={() => outcome('unmatched')}
      />
      <Stat
        testId="stat-nowhere"
        label="Delivered to nobody"
        value={formatNumber(t.nowhere)}
        sub="replies, conversation"
        tone="muted"
        active={view.outcome === 'nowhere'}
        onClick={() => outcome('nowhere')}
      />
      <Stat
        testId="stat-pending"
        label="Waiting to route"
        value={formatNumber(t.pending)}
        tone="muted"
        active={view.outcome === 'pending'}
        onClick={() => outcome('pending')}
      />
      <Stat
        testId="stat-triggers"
        label="Active triggers"
        value={`${flow.triggerCount.enabled}/${flow.triggerCount.total}`}
        active={view.enabled}
        onClick={() => {
          set({ enabled: !view.enabled })
          scrollTo('trigger-table-section')
        }}
      />
      <Stat
        testId="stat-subscriptions"
        label="Follows"
        value={formatNumber(flow.subscriptionCount.active)}
        sub={`active, of ${formatNumber(flow.subscriptionCount.total)}`}
        onClick={() => {
          set({ sub: 'active' })
          scrollTo('subscriptions-section')
        }}
      />
    </div>
  )
}

// ─── filters ────────────────────────────────────────────────────────────────

function FilterBar({
  view,
  set,
  flow,
}: {
  view: TriggerView
  set(p: Partial<TriggerView>): void
  flow: TriggerFlow | undefined
}) {
  const [q, setQ] = useState(view.q)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const sources = [...new Set((flow?.sources ?? []).map((s) => s.source))].sort()
  if (view.source && !sources.includes(view.source)) sources.unshift(view.source)
  const types = [...new Set((flow?.sources ?? []).filter((s) => s.source === view.source).map((s) => s.type))].sort()
  if (view.type && !types.includes(view.type)) types.unshift(view.type)
  const active = [view.source, view.type, view.context, view.enabled].filter(Boolean).length
  return (
    <SharedFilterBar
      search={
        <div className="relative w-full sm:w-56">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-fg-quaternary" />
          <Input
            aria-label="Search triggers and events"
            placeholder="Search triggers and events"
            value={q}
            onChange={(e) => {
              const v = e.target.value
              setQ(v)
              if (timer.current) clearTimeout(timer.current)
              timer.current = setTimeout(() => set({ q: v }), 250)
            }}
            className="h-7 pl-7 text-mini"
          />
        </div>
      }
      active={active}
      searching={!!view.q}
      onClear={() => {
        setQ('')
        set({ source: '', type: '', q: '', context: '', enabled: false })
      }}
    >
      <BarSelect
        label="Source"
        value={view.source || ANY}
        onChange={(v) => set({ source: v === ANY ? '' : v })}
        options={[{ value: ANY, label: 'Any source' }, ...sources.map((x) => ({ value: x, label: sourceLabel(x) }))]}
      />
      {view.source && (
        <BarSelect
          label="Event type"
          value={view.type || ANY}
          onChange={(v) => set({ type: v === ANY ? '' : v })}
          options={[{ value: ANY, label: 'Any event' }, ...types.map((x) => ({ value: x, label: eventLabel(x) }))]}
        />
      )}
      {view.context && (
        <span className="inline-flex h-7 items-center gap-1 rounded-md border bg-secondary pr-1 pl-2 text-mini text-fg-secondary">
          sent to: {flow?.contexts.find((c) => c.sessionId === view.context)?.title ?? view.context}
          <button type="button" aria-label="Any context" onClick={() => set({ context: '' })} className="p-0.5">
            <X className="size-3.5" />
          </button>
        </span>
      )}
    </SharedFilterBar>
  )
}

// ─── triggers table ─────────────────────────────────────────────────────────

/** Where a trigger sends events, in the glossary's words: intake, an ongoing session, or a separate session per event. */
function targetText(stat: TriggerStats, intakeIds: Set<string>): string {
  if (stat.context && intakeIds.has(stat.context.id)) return CONCEPTS.intake.label
  if (stat.trigger.data.fork) return `${CONCEPTS.fork.label}${stat.context ? ` (from ${stat.context.title})` : ''}`
  return stat.context?.title ?? 'nowhere'
}

interface TriggerRow {
  stat: TriggerStats
  fires: number
  lastAt: string | null
  series: number[]
}

function TriggersTable({
  rows,
  selected,
  onSelect,
  onToggle,
  rangeLabel,
  intakeIds,
}: {
  intakeIds: Set<string>
  rows: TriggerRow[]
  selected: string
  onSelect(id: string): void
  onToggle(row: TriggerRow, on: boolean): void
  rangeLabel: string
}) {
  const { can } = useAuth()
  const admin = can('admin')
  const columns = useMemo<DataColumn<TriggerRow>[]>(
    () => [
      {
        id: 'name',
        header: 'Trigger',
        value: (r) => r.stat.trigger.data.name.toLowerCase(),
        cell: (r) => (
          <span className="flex min-w-0 items-center gap-1.5">
            <Zap
              className={cn('size-3.5 shrink-0', r.stat.trigger.data.enabled ? 'text-[var(--yellow)]' : 'text-fg-quaternary')}
            />
            <span className={cn('truncate', r.stat.trigger.data.enabled ? 'text-foreground' : 'text-fg-tertiary')}>
              {r.stat.trigger.data.name}
            </span>
          </span>
        ),
        className: 'max-w-0 w-[24%] @max-2xl:w-auto',
      },
      {
        id: 'match',
        header: 'When',
        value: (r) => `${sourceLabel(r.stat.trigger.data.source)} ${eventLabel(r.stat.trigger.data.type)}`,
        cell: (r) => (
          <span
            className="block truncate text-micro text-fg-tertiary"
            title={`${r.stat.trigger.data.source} · ${r.stat.trigger.data.type}`}
          >
            {sourceLabel(r.stat.trigger.data.source)} · {eventLabel(r.stat.trigger.data.type)}
          </span>
        ),
        className: 'max-w-0 w-[18%] @max-2xl:hidden',
      },
      {
        id: 'filters',
        header: 'Filters',
        value: (r) => filtersSummary(r.stat.trigger.data.filters),
        cell: (r) => (
          <span
            className="block truncate font-mono text-micro text-fg-quaternary"
            title={filtersSummary(r.stat.trigger.data.filters)}
          >
            {filtersSummary(r.stat.trigger.data.filters)}
          </span>
        ),
        className: 'max-w-0 w-[16%] @max-5xl:hidden',
      },
      {
        id: 'context',
        header: 'Sends to',
        value: (r) => targetText(r.stat, intakeIds),
        cell: (r) => (
          <span className="flex min-w-0 items-center gap-1 text-fg-tertiary" title={r.stat.context?.title}>
            <Workflow className="size-3.5 shrink-0" />
            <span className="truncate">{targetText(r.stat, intakeIds)}</span>
          </span>
        ),
        className: 'max-w-0 w-[18%] @max-3xl:hidden',
      },
      {
        id: 'employee',
        header: 'Employee',
        value: (r) => r.stat.employee.name,
        cell: (r) => (
          <span className="flex min-w-0 items-center gap-1.5 text-fg-tertiary">
            <EmployeeAvatar name={r.stat.employee.name} className="size-4" />
            <span className="truncate">{r.stat.employee.name}</span>
          </span>
        ),
        className: 'max-w-0 w-[12%] @max-4xl:hidden',
      },
      {
        id: 'fires',
        header: 'Fires',
        value: (r) => r.fires,
        cell: (r) => formatNumber(r.fires),
        align: 'right',
        className: 'w-16',
      },
      {
        id: 'activity',
        header: 'Activity',
        value: (r) => r.fires,
        sortable: false,
        cell: (r) => <Sparkline values={r.series} label={`${pluralize(r.fires, 'fire')} over ${rangeLabel}`} />,
        className: 'w-24 @max-md:hidden',
      },
      {
        id: 'last',
        header: 'Last fired',
        value: (r) => r.stat.lastFiredAt ?? '',
        cell: (r) => (
          <span
            className="text-micro text-fg-quaternary"
            title={r.stat.lastFiredAt ? formatDateTime(r.stat.lastFiredAt) : undefined}
          >
            {r.stat.lastFiredAt ? timeAgo(r.stat.lastFiredAt) : 'never'}
          </span>
        ),
        align: 'right',
        className: 'w-20 @max-md:hidden',
      },
      {
        id: 'enabled',
        header: 'On',
        value: (r) => (r.stat.trigger.data.enabled ? 1 : 0),
        cell: (r) =>
          admin ? (
            // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: keeps the row's click from selecting
            <span onClick={(e) => e.stopPropagation()}>
              <Switch
                checked={r.stat.trigger.data.enabled}
                aria-label={`Enable ${r.stat.trigger.data.name}`}
                onCheckedChange={(on) => onToggle(r, on)}
              />
            </span>
          ) : (
            <span className="text-micro text-fg-tertiary">{r.stat.trigger.data.enabled ? 'on' : 'off'}</span>
          ),
        align: 'right',
        className: 'w-14',
      },
    ],
    [admin, onToggle, rangeLabel, intakeIds],
  )
  return (
    <DataTable
      card={(r) => {
        const d = r.stat.trigger.data
        return (
          <CardRow
            icon={<Zap className={d.enabled ? 'text-[var(--yellow)]' : 'text-fg-quaternary'} />}
            title={<span className={d.enabled ? 'text-foreground' : 'text-fg-tertiary'}>{d.name}</span>}
            selected={r.stat.trigger.id === selected}
            trailing={
              admin ? (
                // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: keeps the card's tap from selecting
                <span onClick={(e) => e.stopPropagation()}>
                  <Switch checked={d.enabled} aria-label={`Enable ${d.name}`} onCheckedChange={(on) => onToggle(r, on)} />
                </span>
              ) : (
                <span className="text-micro text-fg-tertiary">{d.enabled ? 'on' : 'off'}</span>
              )
            }
            meta={[
              <span key="w" title={`${d.source} · ${d.type}`}>
                {sourceLabel(d.source)} · {eventLabel(d.type)}
              </span>,
              <span key="t">
                → {targetText(r.stat, intakeIds)} · {r.stat.employee.name}
              </span>,
              <span key="f">
                {pluralize(r.fires, 'fire')} in {rangeLabel} · last {r.stat.lastFiredAt ? timeAgo(r.stat.lastFiredAt) : 'never'}
              </span>,
            ]}
          />
        )
      }}
      rows={rows}
      columns={columns}
      rowKey={(r) => r.stat.trigger.id}
      selectedKey={selected || null}
      rowTestId="trigger-row"
      onRowClick={(r) => onSelect(r.stat.trigger.id)}
      initialSort={[{ id: 'fires', desc: true }]}
      className="table-fixed"
    />
  )
}

// ─── flow ───────────────────────────────────────────────────────────────────

function FlowNodeButton({
  anchor,
  active,
  dim,
  onClick,
  children,
  title,
}: {
  anchor: string
  active?: boolean
  dim?: boolean
  onClick(): void
  children: ReactNode
  title?: string
}) {
  return (
    <button
      type="button"
      data-anchor={anchor}
      onClick={onClick}
      title={title}
      aria-pressed={active}
      className={cn(
        'w-full rounded-md border bg-card px-2 py-1 text-left transition-quick hover:border-[var(--fg-quaternary)]',
        active && 'border-ring ring-1 ring-ring',
        dim && 'opacity-55',
      )}
    >
      {children}
    </button>
  )
}

/** A bar split into matched, unmatched and dropped. */
function OutcomeBar({
  matched,
  unmatched,
  nowhere,
  total,
}: {
  matched: number
  unmatched: number
  nowhere: number
  total: number
}) {
  const pct = (n: number) => `${total ? (n / total) * 100 : 0}%`
  return (
    <span className="mt-1 flex h-1 w-full overflow-hidden rounded-full bg-level-3" aria-hidden="true">
      <span style={{ width: pct(matched) }} className="bg-[var(--chart-1)]" />
      <span style={{ width: pct(unmatched) }} className="bg-[var(--orange)]" />
      <span style={{ width: pct(nowhere) }} className="bg-[var(--fg-quaternary)]" />
    </span>
  )
}

function FlowView({
  flow,
  stats,
  view,
  set,
}: {
  flow: TriggerFlow
  stats: TriggerStats[]
  view: TriggerView
  set(p: Partial<TriggerView>): void
}) {
  const box = useRef<HTMLDivElement>(null)
  const [allSources, setAllSources] = useState(false)
  const graph = useMemo(() => flowGraph(flow, stats, allSources ? 1000 : 10), [flow, stats, allSources])
  const sel = view.trigger ? `trg:${view.trigger}` : ''
  const srcSel = view.source && view.type ? sourceNodeId(view.source, view.type) : ''
  const ctxSel = view.context ? `ctx:${view.context}` : ''
  const hot = new Set<string>()
  for (const e of graph.edges) if ([sel, srcSel, ctxSel].some((x) => x && (e.from === x || e.to === x))) hot.add(e.key)
  const connectors = graph.edges.map((e) => ({ from: e.from, to: e.to, key: e.key, hot: hot.has(e.key), dashed: e.dashed }))
  const lines = useConnectors(box, connectors, graph)
  const maxSource = Math.max(1, ...graph.sources.map((s) => s.count))
  if (!graph.sources.length && !graph.triggers.length)
    return (
      <EmptyState
        className="py-8"
        text="No events in this range and no triggers yet. Events arrive from integrations (Settings → Integrations) and webhooks; triggers send them to an employee."
      />
    )
  return (
    <div className="overflow-x-auto">
      <div ref={box} className="relative min-w-[720px]" data-testid="trigger-map">
        <ConnectorLayer {...lines} />
        <div className="relative grid grid-cols-3 gap-x-20 px-1 py-2">
          <div className="flex flex-col gap-1.5" data-testid="flow-sources">
            <span className="mb-1 text-micro font-medium text-fg-tertiary">Where from · what happened</span>
            {graph.sources.map((s) => (
              <FlowNodeButton
                key={s.id}
                anchor={s.id}
                active={s.id === srcSel}
                onClick={() => (s.id === srcSel ? set({ source: '', type: '' }) : set({ source: s.source, type: s.type }))}
                title={`${formatNumber(s.matched)} matched · ${formatNumber(s.unmatched)} unmatched · ${formatNumber(s.nowhere)} to nobody`}
              >
                <span className="flex items-center gap-1.5">
                  <Radio className="size-3 shrink-0 text-fg-tertiary" />
                  <SourceName source={s.source} className="truncate text-micro text-fg-secondary" />
                  <EventName type={s.type} className="truncate text-micro text-fg-tertiary" />
                  <span className="ml-auto shrink-0 text-tiny tabular-nums text-fg-secondary">{formatNumber(s.count)}</span>
                </span>
                <span style={{ width: `${Math.max(8, (s.count / maxSource) * 100)}%` }} className="block">
                  <OutcomeBar matched={s.matched} unmatched={s.unmatched} nowhere={s.nowhere} total={s.count} />
                </span>
              </FlowNodeButton>
            ))}
            {(graph.hiddenSources > 0 || allSources) && (
              <button
                type="button"
                className="self-start text-micro text-fg-tertiary hover:text-foreground"
                onClick={() => setAllSources(!allSources)}
              >
                {allSources ? 'Show the busiest' : `${graph.hiddenSources} quieter sources`}
              </button>
            )}
          </div>
          <div className="flex flex-col justify-center gap-1.5" data-testid="flow-triggers">
            <span className="mb-1 text-micro font-medium text-fg-tertiary">Trigger · fires</span>
            {graph.triggers.map((t) => (
              <FlowNodeButton
                key={t.id}
                anchor={t.id}
                active={t.id === sel}
                dim={!t.enabled}
                onClick={() => set({ trigger: view.trigger === t.triggerId ? '' : t.triggerId })}
              >
                <span className="flex items-center gap-1.5">
                  <Zap className={cn('size-3 shrink-0', t.enabled ? 'text-[var(--yellow)]' : 'text-fg-quaternary')} />
                  <span className="truncate text-mini text-foreground">{t.label}</span>
                  <span className="ml-auto shrink-0 rounded-sm bg-level-3 px-1 text-tiny tabular-nums text-fg-secondary">
                    {formatNumber(t.count)}
                  </span>
                </span>
              </FlowNodeButton>
            ))}
          </div>
          <div className="flex flex-col justify-center gap-1.5" data-testid="flow-contexts">
            <span className="mb-1 flex items-center gap-1 text-micro font-medium text-fg-tertiary">
              Sent to · employee <TermHint concept="delivery" />
            </span>
            {graph.contexts.map((c) => (
              <FlowNodeButton
                key={c.id}
                anchor={c.id}
                active={c.id === ctxSel}
                onClick={() => set({ context: view.context === c.sessionId ? '' : c.sessionId })}
              >
                <span className="flex items-center gap-1.5">
                  <Workflow className="size-3 shrink-0 text-fg-tertiary" />
                  <span className="truncate text-mini text-fg-secondary">{c.label}</span>
                  <span className="ml-auto shrink-0 text-tiny tabular-nums text-fg-quaternary">{formatNumber(c.count)}</span>
                </span>
                <span className="block truncate pl-[18px] text-micro text-fg-quaternary">{c.detail}</span>
              </FlowNodeButton>
            ))}
          </div>
        </div>
      </div>
      <p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-micro text-fg-quaternary">
        <span className="inline-flex items-center gap-1">
          <span className="size-2 rounded-full bg-[var(--chart-1)]" /> matched
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="size-2 rounded-full bg-[var(--orange)]" /> unmatched (went to intake)
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="size-2 rounded-full bg-[var(--fg-quaternary)]" /> to nobody
        </span>
        <span>dashed: a separate session per event · click a node to filter</span>
      </p>
    </div>
  )
}

// ─── events ─────────────────────────────────────────────────────────────────

function Pager({
  page,
  total,
  per,
  onPage,
  noun,
}: {
  page: number
  total: number
  per: number
  onPage(p: number): void
  noun: string
}) {
  const pages = Math.ceil(total / per)
  if (pages <= 1) return null
  return (
    <div className="flex items-center justify-end gap-1 px-2 py-1.5 text-micro text-fg-tertiary" data-testid={`${noun}-pager`}>
      <span className="tabular-nums">
        {formatNumber(page * per + 1)}–{formatNumber(Math.min(total, (page + 1) * per))} of {formatNumber(total)}
      </span>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={`Previous ${noun}`}
        disabled={page === 0}
        onClick={() => onPage(page - 1)}
      >
        <ChevronLeft />
      </Button>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={`Next ${noun}`}
        disabled={page + 1 >= pages}
        onClick={() => onPage(page + 1)}
      >
        <ChevronRight />
      </Button>
    </div>
  )
}

function EventRow({ e, onCreate }: { e: ApiEvent; onCreate?: (d: TriggerDraft) => void }) {
  const outcome = routingOutcome(e)
  const subject = eventSubject(e)
  const title = eventTitle(e)
  return (
    <div className="group flex h-9 items-center gap-2 px-2 text-mini hover:bg-secondary/60" data-testid="event-row">
      {outcome === 'unmatched' ? (
        <AlertTriangle className="size-3.5 shrink-0 text-[var(--orange)]" />
      ) : outcome === 'nowhere' ? (
        <CircleOff className="size-3.5 shrink-0 text-fg-quaternary" />
      ) : outcome === 'pending' ? (
        <CircleDashed className="size-3.5 shrink-0 text-fg-quaternary" />
      ) : (
        <Radio className="size-3.5 shrink-0 text-fg-tertiary" />
      )}
      <SourceName source={e.data.source} className="w-24 shrink-0 truncate text-micro text-fg-tertiary max-sm:hidden" />
      <EventName type={e.data.type} className="w-36 shrink-0 truncate text-micro text-fg-tertiary max-md:hidden" />
      <Link to={`/lineage/${e.id}`} className="min-w-0 flex-1 truncate text-fg-secondary hover:text-foreground hover:underline">
        {title ?? e.data.subject?.ref ?? e.data.type}
      </Link>
      {subject && title && (
        <span className="hidden max-w-[30%] shrink-0 truncate text-micro xl:inline-flex">
          <SubjectLink subject={subject} eventId={e.id} />
        </span>
      )}
      {onCreate && outcome === 'unmatched' && (
        <button
          type="button"
          className="hidden shrink-0 text-micro text-[#828fff] hover:underline group-hover:inline"
          onClick={() => onCreate({ source: e.data.source, type: e.data.type })}
        >
          Create a trigger
        </button>
      )}
      <span className="w-14 shrink-0 text-right text-micro text-fg-quaternary" title={formatDateTime(e.data.receivedAt)}>
        {timeAgo(e.data.receivedAt)}
      </span>
    </div>
  )
}

function EventsSection({
  view,
  set,
  flow,
  since,
  reloadKey,
  onCreate,
}: {
  view: TriggerView
  set(p: Partial<TriggerView>): void
  flow: TriggerFlow | undefined
  since: string
  reloadKey: number
  onCreate?: (d: TriggerDraft) => void
}) {
  const routed = view.outcome === 'all' ? undefined : view.outcome === 'pending' ? 'false' : view.outcome
  const list = useLoad(
    (a) =>
      a.listEvents({
        ...(routed ? { routed } : {}),
        ...(view.source ? { source: view.source } : {}),
        ...(view.type ? { type: view.type } : {}),
        ...(view.q ? { q: view.q } : {}),
        // Waiting events are listed whenever they came in.
        ...(view.outcome === 'pending' ? {} : { since }),
        limit: EVENTS_PAGE,
        offset: view.page * EVENTS_PAGE,
      }),
    [routed, view.source, view.type, view.q, view.outcome, view.page, since, reloadKey],
  )
  const counts: Partial<Record<Outcome, number>> = flow
    ? {
        unmatched: flow.totals.unmatched,
        nowhere: flow.totals.nowhere,
        pending: flow.totals.pending,
        matched: flow.totals.matched,
        all: flow.totals.events,
      }
    : {}
  // The unmatched source·types, busiest first: each a one-click "create a trigger".
  const unmatchedKinds = (flow?.sources ?? []).filter((s) => s.unmatched > 0).sort((a, b) => b.unmatched - a.unmatched)
  const shown = list.data?.items ?? []
  return (
    <section id="trigger-events-section" data-testid="trigger-events-section" className="scroll-mt-4">
      <SectionTitle className="mb-2">Events · what came in and where it went</SectionTitle>
      <div className="mb-2 flex flex-wrap gap-1" role="tablist" aria-label="Which events">
        {(['unmatched', 'nowhere', 'pending', 'matched', 'all'] as Outcome[]).map((o) => (
          <button
            key={o}
            type="button"
            role="tab"
            aria-selected={view.outcome === o}
            onClick={() => set({ outcome: o })}
            className={cn(
              'inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-mini text-fg-tertiary hover:text-foreground',
              view.outcome === o && 'border-ring bg-accent-tint text-foreground',
            )}
          >
            {o === 'unmatched' && <AlertTriangle className="size-3.5 text-[var(--orange)]" />}
            {OUTCOME_INFO[o].label}
            {counts[o] !== undefined && (
              <span className="text-tiny tabular-nums text-fg-quaternary">{formatNumber(counts[o]!)}</span>
            )}
          </button>
        ))}
      </div>
      {view.outcome === 'unmatched' && unmatchedKinds.length > 0 && (
        <div
          className="mb-2 flex flex-col gap-1 rounded-lg border border-[var(--orange)]/30 bg-[var(--orange)]/5 px-3 py-2"
          data-testid="unmatched-kinds"
        >
          <p className="text-micro text-fg-secondary">
            No trigger, follow or tag took these, so the employee’s intake read each one. A trigger for the ones that keep coming
            sends them straight to the right session.
          </p>
          <div className="flex flex-wrap gap-1.5">
            {unmatchedKinds.slice(0, 6).map((s) => (
              <span
                key={`${s.source}|${s.type}`}
                className="inline-flex items-center gap-1.5 rounded-md border bg-card px-2 py-0.5 text-micro"
              >
                <button
                  type="button"
                  className="text-fg-secondary hover:underline"
                  title={`${s.source} · ${s.type}`}
                  onClick={() => set({ source: s.source, type: s.type })}
                >
                  {sourceLabel(s.source)} · {eventLabel(s.type)}
                </button>
                <span className="tabular-nums text-[var(--orange)]">{formatNumber(s.unmatched)}</span>
                {onCreate && (
                  <button
                    type="button"
                    className="inline-flex items-center gap-0.5 text-[#828fff] hover:underline"
                    onClick={() => onCreate({ source: s.source, type: s.type })}
                  >
                    <Plus className="size-3" /> trigger
                  </button>
                )}
              </span>
            ))}
          </div>
        </div>
      )}
      <div className="rounded-xl border bg-card" data-testid={view.outcome === 'unmatched' ? 'unmatched' : 'events-list'}>
        {list.error && !list.data ? (
          <ErrorState error={list.error} retry={list.reload} />
        ) : !list.data ? (
          <LoadingRows rows={4} />
        ) : shown.length === 0 ? (
          <EmptyState
            className="py-8"
            text={view.q || view.source ? 'No events match these filters.' : OUTCOME_INFO[view.outcome].empty}
          />
        ) : (
          <>
            <div className="divide-y divide-transparent py-1">
              {shown.map((e) => (
                <EventRow key={e.id} e={e} {...(onCreate ? { onCreate } : {})} />
              ))}
            </div>
            <Pager page={view.page} total={list.data.total} per={EVENTS_PAGE} onPage={(p) => set({ page: p })} noun="events" />
          </>
        )}
      </div>
    </section>
  )
}

// ─── subscriptions ──────────────────────────────────────────────────────────

function SubscriptionsSection({
  view,
  set,
  reloadKey,
}: {
  view: TriggerView
  set(p: Partial<TriggerView>): void
  reloadKey: number
}) {
  const { currentId } = useEmployees()
  const [sq, setSq] = useState(view.sq)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [open, setOpen] = useState<Set<string>>(new Set())
  const active = view.sub === 'all' ? undefined : view.sub === 'active' ? 'true' : 'false'
  const summary = useLoad(
    (a) =>
      a.subscriptionSummary({
        ...(view.sys ? { system: view.sys } : {}),
        ...(active ? { active } : {}),
        ...(view.sq ? { q: view.sq } : {}),
        ...(currentId ? { employeeId: currentId } : {}),
        limit: SESSIONS_PAGE,
        offset: view.spage * SESSIONS_PAGE,
      }),
    [view.sys, active, view.sq, view.spage, currentId, reloadKey],
  )
  const ids = (summary.data?.sessions.items ?? []).map((g) => g.sessionId)
  const subs = useLoad(
    (a): Promise<Subscription[]> =>
      ids.length
        ? a.subscriptions({ sessionIds: ids.join(','), ...(view.sys ? { system: view.sys } : {}), ...(active ? { active } : {}) })
        : Promise.resolve([]),
    [ids.join(','), view.sys, active],
  )
  const bySession = useMemo(() => {
    const m = new Map<string, Subscription[]>()
    for (const s of subs.data ?? []) m.set(s.data.sessionId, [...(m.get(s.data.sessionId) ?? []), s])
    return m
  }, [subs.data])
  const s: SubscriptionSummary | undefined = summary.data
  const allCount = (s?.systems ?? []).reduce(
    (n, x) => n + (view.sub === 'ended' ? x.ended : view.sub === 'active' ? x.active : x.active + x.ended),
    0,
  )
  return (
    <section id="subscriptions-section" data-testid="subscriptions-section" className="scroll-mt-4">
      <SectionTitle className="mb-2">
        <TermLabel concept="subscription">Follows</TermLabel> · events about a thread, issue or merge request go straight to the
        session following it
      </SectionTitle>
      <div className="mb-2 flex flex-wrap items-center gap-1">
        <button
          type="button"
          onClick={() => set({ sys: '' })}
          aria-pressed={!view.sys}
          className={cn(
            'inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-mini text-fg-tertiary hover:text-foreground',
            !view.sys && 'border-ring bg-accent-tint text-foreground',
          )}
        >
          All systems <span className="text-tiny tabular-nums text-fg-quaternary">{formatNumber(allCount)}</span>
        </button>
        {(s?.systems ?? []).map((x) => (
          <button
            key={x.system}
            type="button"
            onClick={() => set({ sys: view.sys === x.system ? '' : x.system })}
            aria-pressed={view.sys === x.system}
            className={cn(
              'inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-mini text-fg-tertiary hover:text-foreground',
              view.sys === x.system && 'border-ring bg-accent-tint text-foreground',
            )}
          >
            {systemLabel(x.system)}
            <span className="text-tiny tabular-nums text-fg-quaternary">
              {formatNumber(view.sub === 'ended' ? x.ended : view.sub === 'active' ? x.active : x.active + x.ended)}
            </span>
          </button>
        ))}
        <span className="mx-1 h-4 w-px bg-border max-sm:hidden" />
        <BarSelect
          label="Active or ended"
          value={view.sub}
          onChange={(v) => set({ sub: v as TriggerView['sub'] })}
          options={[
            { value: 'active', label: 'Active' },
            { value: 'ended', label: 'Ended' },
            { value: 'all', label: 'Active and ended' },
          ]}
        />
        <div className="relative ml-auto w-full sm:w-56">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-fg-quaternary" />
          <Input
            aria-label="Search subscriptions"
            placeholder="Session, channel, issue…"
            value={sq}
            onChange={(e) => {
              const v = e.target.value
              setSq(v)
              if (timer.current) clearTimeout(timer.current)
              timer.current = setTimeout(() => set({ sq: v }), 250)
            }}
            className="h-7 pl-7 text-mini"
          />
        </div>
      </div>
      <div className="rounded-xl border bg-card" data-testid="subscription-groups">
        {summary.error && !s ? (
          <ErrorState error={summary.error} retry={summary.reload} />
        ) : !s ? (
          <LoadingRows rows={4} />
        ) : s.sessions.items.length === 0 ? (
          <EmptyState
            className="py-8"
            text={
              view.sq || view.sys || view.sub !== 'active'
                ? 'No subscriptions match these filters.'
                : 'No session follows anything. A session follows the threads, issues and merge requests it works on; their events then reach it without a trigger.'
            }
          />
        ) : (
          <>
            <div className="flex h-8 items-center px-3 text-micro text-fg-quaternary">
              {pluralize(s.total, 'follow')} in {pluralize(s.sessions.total, 'session')}
            </div>
            {s.sessions.items.map((g) => {
              const list = bySession.get(g.sessionId) ?? []
              const expanded = open.has(g.sessionId)
              const visible = expanded ? list : list.slice(0, SUBS_SHOWN)
              return (
                <div key={g.sessionId} className="border-t py-1" data-testid="subscription-group">
                  <div className="flex h-8 items-center gap-2 px-3 text-mini">
                    <Workflow className="size-3.5 shrink-0 text-fg-tertiary" />
                    <Link
                      to={`/sessions/${g.sessionId}`}
                      className="min-w-0 truncate text-fg-secondary hover:text-foreground hover:underline"
                    >
                      {g.title ?? g.sessionId}
                    </Link>
                    <span className="shrink-0 text-tiny tabular-nums text-fg-quaternary">
                      {g.count}
                      {g.active !== g.count && view.sub === 'all' ? ` · ${g.active} active` : ''}
                    </span>
                    <span className="ml-auto shrink-0 text-micro text-fg-quaternary">{timeAgo(g.latestAt)}</span>
                  </div>
                  {visible.map((x) => (
                    <div key={x.id} className="flex h-7 items-center gap-2 pr-3 pl-8 text-micro">
                      <Link2 className="size-3 shrink-0 text-fg-quaternary" />
                      <span className="w-20 shrink-0 truncate text-fg-quaternary" title={x.data.subject.system}>
                        {systemLabel(x.data.subject.system)}
                      </span>
                      <span className="min-w-0 truncate">
                        <SubjectLink subject={x.data.subject} sessionId={x.data.sessionId} />
                      </span>
                      <span className="ml-auto shrink-0 text-fg-quaternary" title={subscriptionRole(x.data.primary).explain}>
                        {subscriptionRole(x.data.primary).label}
                        {!x.data.active && ' · ended'}
                      </span>
                    </div>
                  ))}
                  {list.length > SUBS_SHOWN && (
                    <button
                      type="button"
                      className="ml-8 flex h-6 items-center gap-1 text-micro text-fg-tertiary hover:text-foreground"
                      onClick={() =>
                        setOpen((o) => {
                          const n = new Set(o)
                          if (n.has(g.sessionId)) n.delete(g.sessionId)
                          else n.add(g.sessionId)
                          return n
                        })
                      }
                    >
                      <ChevronDown className={cn('size-3', expanded && 'rotate-180')} />
                      {expanded ? 'Show fewer' : `${list.length - SUBS_SHOWN} more`}
                    </button>
                  )}
                </div>
              )
            })}
            <div className="border-t">
              <Pager
                page={view.spage}
                total={s.sessions.total}
                per={SESSIONS_PAGE}
                onPage={(p) => set({ spage: p })}
                noun="sessions"
              />
            </div>
          </>
        )}
      </div>
    </section>
  )
}

// ─── the page ───────────────────────────────────────────────────────────────

function Collapsible({
  id,
  title,
  open,
  onToggle,
  children,
}: {
  id: string
  title: ReactNode
  open: boolean
  onToggle(): void
  children: ReactNode
}) {
  return (
    <section id={id} className="scroll-mt-4">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="mb-2 flex items-center gap-1 text-micro font-medium text-fg-tertiary hover:text-foreground"
      >
        <ChevronDown className={cn('size-3.5 transition-transform', !open && '-rotate-90')} />
        {title}
      </button>
      {open && <div className="rounded-xl border bg-card p-3">{children}</div>}
    </section>
  )
}

export function TriggersPage() {
  const [view, set] = useView()
  const api = useApi()
  const { can } = useAuth()
  const { currentId } = useEmployees()
  const mobile = useIsMobile()
  const [reloadKey, setReloadKey] = useState(0)
  const [draft, setDraft] = useState<TriggerDraft | null>(null)
  const stats = useLoad((a) => a.triggers(), [reloadKey])
  const flow = useLoad(
    (a) =>
      a.triggerFlow({
        range: view.range,
        ...(currentId ? { employeeId: currentId } : {}),
        ...(view.source ? { source: view.source } : {}),
        ...(view.type ? { type: view.type } : {}),
      }),
    [view.range, currentId, view.source, view.type, reloadKey],
  )
  // Events and trigger changes reload everything at most every 5 seconds.
  useLiveReload(['events', 'records:trigger', 'records:subscription'], () => setReloadKey((k) => k + 1), undefined, 5000)
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new start when the range or the data changes, not every render
  const since = useMemo(() => rangeSince(view.range), [view.range, reloadKey])

  const mine = useMemo(() => (stats.data ?? []).filter((s) => !currentId || s.employee.id === currentId), [stats.data, currentId])
  const shown = useMemo(() => filterTriggers(mine, view), [mine, view])
  const rows = useMemo<TriggerRow[]>(() => {
    const per = new Map((flow.data?.triggers ?? []).map((t) => [t.triggerId, t]))
    return shown.map((stat) => {
      const p = per.get(stat.trigger.id)
      return { stat, fires: p?.fires ?? 0, lastAt: p?.lastAt ?? null, series: p?.series ?? [] }
    })
  }, [shown, flow.data])
  const selected = mine.find((s) => s.trigger.id === view.trigger) ?? null
  const { employees } = useEmployees()
  const intakeIds = useMemo(
    () => new Set(employees.map((e) => e.data.routerSessionId).filter((x): x is string => !!x)),
    [employees],
  )
  const rangeLabel = RANGES.find((r) => r.key === view.range)!.label
  const scrollTo = (id: string) => document.getElementById(id)?.scrollIntoView?.({ block: 'start' })
  const onToggle = useCallback(
    async (r: TriggerRow, on: boolean) => {
      try {
        await api.updateRecord('trigger', r.stat.trigger.id, { enabled: on }, r.stat.trigger.version)
        toast(`${r.stat.trigger.data.name} ${on ? 'enabled' : 'disabled'}`)
      } catch (e) {
        toast(`Couldn't change ${r.stat.trigger.data.name}`, { description: e instanceof Error ? e.message : String(e) })
      }
      setReloadKey((k) => k + 1)
    },
    [api],
  )
  const onCreate = can('admin')
    ? (d: TriggerDraft) => setDraft({ ...d, ...(currentId ? { employeeId: currentId } : {}) })
    : undefined

  const detail = selected && (
    <TriggerDetail
      key={selected.trigger.id}
      stat={selected}
      flow={flow.data}
      since={flow.data?.since ?? since}
      onClose={() => set({ trigger: '' })}
      onChanged={() => setReloadKey((k) => k + 1)}
    />
  )

  const error = stats.error ?? flow.error
  return (
    <Page
      title="Triggers"
      icon={<Zap />}
      actions={
        <>
          <RangePicker ranges={RANGES} value={view.range} onChange={(range) => set({ range })} />
          {onCreate && (
            <Button size="sm" variant="outline" onClick={() => onCreate({})}>
              <Plus /> <span className="max-sm:hidden">New trigger</span>
            </Button>
          )}
        </>
      }
      filters={<FilterBar view={view} set={set} flow={flow.data} />}
      className="flex"
    >
      <div className="@container min-w-0 flex-1 overflow-auto">
        {error && !stats.data && !flow.data ? (
          <ErrorState
            error={error}
            retry={() => {
              stats.reload()
              flow.reload()
            }}
          />
        ) : !stats.data || !flow.data ? (
          <LoadingRows />
        ) : (
          <div className="flex flex-col gap-6 px-4 py-4 md:px-6">
            <SummaryStrip flow={flow.data} view={view} set={set} scrollTo={scrollTo} />
            <section id="trigger-table-section" className="scroll-mt-4" data-testid="trigger-table">
              <SectionTitle className="mb-2">
                Triggers · {shown.length === mine.length ? mine.length : `${shown.length} of ${mine.length}`} · fires in{' '}
                {rangeLabel}
              </SectionTitle>
              <div className="rounded-xl border bg-card px-2 max-md:border-0 max-md:bg-transparent max-md:px-0">
                {mine.length === 0 ? (
                  <EmptyState
                    className="py-8"
                    text="No triggers yet. A trigger sends events of one kind (a Linear task, a message in a channel, a failed pipeline) to an employee’s context."
                    action={
                      onCreate && (
                        <Button size="sm" onClick={() => onCreate({})}>
                          <Plus /> New trigger
                        </Button>
                      )
                    }
                  />
                ) : shown.length === 0 ? (
                  <EmptyState className="py-8" text="No trigger matches these filters." />
                ) : (
                  <TriggersTable
                    intakeIds={intakeIds}
                    rows={rows}
                    selected={view.trigger}
                    onSelect={(id) => set({ trigger: view.trigger === id ? '' : id })}
                    onToggle={onToggle}
                    rangeLabel={rangeLabel}
                  />
                )}
              </div>
            </section>
            <Collapsible
              id="trigger-flow-section"
              title={`Event flow · where from → trigger → sent to · ${rangeLabel}`}
              open={view.flow}
              onToggle={() => set({ flow: !view.flow })}
            >
              <FlowView flow={flow.data} stats={shown} view={view} set={set} />
            </Collapsible>
            <EventsSection
              view={view}
              set={set}
              flow={flow.data}
              since={flow.data.since}
              reloadKey={reloadKey}
              {...(onCreate ? { onCreate } : {})}
            />
            <SubscriptionsSection view={view} set={set} reloadKey={reloadKey} />
          </div>
        )}
      </div>
      {detail && !mobile && (
        <aside className="flex w-[380px] shrink-0 flex-col border-l bg-level-1 max-lg:w-[320px]">{detail}</aside>
      )}
      {mobile && (
        <Sheet open={!!detail} onOpenChange={(o) => !o && set({ trigger: '' })}>
          <SheetContent side="bottom" className="h-[85svh] gap-0 p-0" aria-describedby={undefined}>
            <SheetTitle className="sr-only">{selected?.trigger.data.name ?? 'Trigger'}</SheetTitle>
            {detail}
          </SheetContent>
        </Sheet>
      )}
      <NewTriggerDialog
        open={!!draft}
        onOpenChange={(o) => !o && setDraft(null)}
        {...(draft ? { draft } : {})}
        sources={(flow.data?.sources ?? []).map((s) => ({ source: s.source, type: s.type }))}
        onCreated={(t) => {
          setReloadKey((k) => k + 1)
          set({ trigger: t.id })
        }}
      />
    </Page>
  )
}
