import type { ApiEvent, EventGroup, EventSummary } from '@mp/api'
import { ChevronDown, ChevronLeft, ChevronRight, Radio, Search, X } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { EmptyState, ErrorState, LoadingRows } from '@/components/empty.tsx'
import { EventDetail } from '@/components/event-detail.tsx'
import { OutcomeBar, OutcomeCell, OutcomeIcon, SourceIcon, sourceLabel, VolumeChart, WhoCell } from '@/components/event-parts.tsx'
import { SubjectLink } from '@/components/links.tsx'
import { Page } from '@/components/page.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Input } from '@/components/ui/input.tsx'
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet.tsx'
import { useIsMobile } from '@/hooks/use-mobile.ts'
import { useLiveReload, useLoad } from '@/lib/api.tsx'
import { useAuth } from '@/lib/auth.tsx'
import { useEmployees } from '@/lib/employees.tsx'
import {
  CLEARED,
  type EventView,
  eventPreview,
  isFiltered,
  listQuery,
  noiseHidden,
  OUTCOME_LABEL,
  type OutcomeFilter,
  PAGE_SIZE,
  patchView,
  readView,
  subjectNoun,
  summaryQuery,
  typeCounts,
  typeLabel,
  writeView,
} from '@/lib/event-explore.ts'
import { formatDateTime, formatNumber, pluralize, timeAgo } from '@/lib/format.ts'
import { eventSubject } from '@/lib/links.ts'
import { bucketLabel, RANGES } from '@/lib/trigger-explore.ts'
import { cn } from '@/lib/utils.ts'

/**
 * Events (docs/spec.md#web-ui): everything that came in, where it went and why. A strip of counts per outcome (each a
 * filter) and the volume per source over the range (each bucket a filter), filters kept in the URL, a dense list a
 * page at a time (or one row per thread), and a detail panel that explains the routing. Reactions and what was
 * delivered to nobody are noise, hidden unless asked for. Nothing here loads more than a page of events.
 */

function useView(): [EventView, (patch: Partial<EventView>) => void] {
  const [params, setParams] = useSearchParams()
  const view = useMemo(() => readView(params), [params])
  const set = useCallback(
    (patch: Partial<EventView>) => setParams((p) => writeView(patchView(readView(p), patch), p), { replace: true }),
    [setParams],
  )
  return [view, set]
}

// ─── summary strip ──────────────────────────────────────────────────────────

/** The strip's tiles: a short label (the full one is the tooltip) and what it usually is. */
const TILES: { key: OutcomeFilter; short: string; sub: string }[] = [
  { key: 'all', short: 'Events', sub: 'everything that came in' },
  { key: 'session', short: 'To a session', sub: 'followed threads, tags' },
  { key: 'trigger', short: 'Fired a trigger', sub: 'started work' },
  { key: 'unmatched', short: 'To a router', sub: 'nothing matched' },
  { key: 'nowhere', short: 'To nobody', sub: 'own replies, chatter' },
  { key: 'pending', short: 'Waiting', sub: 'not routed yet' },
]

function SummaryStrip({ s, view, set }: { s: EventSummary; view: EventView; set(p: Partial<EventView>): void }) {
  const range = RANGES.find((r) => r.key === view.range)!.label
  return (
    <div className="grid grid-cols-3 gap-1.5 @3xl:grid-cols-6" data-testid="event-summary" role="tablist" aria-label="Outcome">
      {TILES.map(({ key, short, sub }) => {
        const n = key === 'all' ? s.totals.events : s.totals[key]
        const active = view.outcome === key
        return (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={active}
            data-testid={`stat-${key}`}
            title={key === 'all' ? `Every event in ${range}` : `${OUTCOME_LABEL[key]}: ${sub}`}
            onClick={() => set({ outcome: active && key !== 'all' ? 'all' : key })}
            className={cn(
              'flex min-w-0 flex-col rounded-lg border bg-card px-2.5 py-1.5 text-left transition-quick hover:border-[var(--fg-quaternary)]',
              active && 'border-ring ring-1 ring-ring',
            )}
          >
            <span className="flex items-center gap-1.5 truncate text-micro text-fg-tertiary">
              {key !== 'all' && <OutcomeIcon outcome={key} className="size-3" />}
              <span className="truncate">{key === 'all' ? `${short} · ${view.range}` : short}</span>
            </span>
            <span className="flex items-baseline gap-1.5">
              <span
                className={cn(
                  'text-title1 font-semibold tabular-nums',
                  key === 'unmatched' && n > 0 && 'text-[var(--orange)]',
                  (key === 'nowhere' || key === 'pending') && 'text-fg-secondary',
                )}
              >
                {formatNumber(n)}
              </span>
              {key !== 'all' && s.totals.events > 0 && (
                <span className="text-micro tabular-nums text-fg-quaternary">{Math.round((n / s.totals.events) * 100)}%</span>
              )}
            </span>
            <span className="truncate text-micro text-fg-quaternary @max-4xl:hidden">{sub}</span>
          </button>
        )
      })}
    </div>
  )
}

// ─── filters ────────────────────────────────────────────────────────────────

const select =
  'h-7 min-w-0 max-w-40 rounded-md border border-input bg-transparent px-1.5 text-mini text-fg-secondary dark:bg-input/30'

function Chip({ children, onClear, label }: { children: ReactNode; onClear(): void; label: string }) {
  return (
    <span className="inline-flex h-7 max-w-64 items-center gap-1 rounded-md border bg-secondary pr-1 pl-2 text-mini text-fg-secondary">
      <span className="truncate">{children}</span>
      <button type="button" aria-label={label} onClick={onClear} className="shrink-0 p-0.5 hover:text-foreground">
        <X className="size-3.5" />
      </button>
    </span>
  )
}

function FilterBar({ view, set, s }: { view: EventView; set(p: Partial<EventView>): void; s: EventSummary | undefined }) {
  const { employees } = useEmployees()
  const [q, setQ] = useState(view.q)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // The URL can change the search (back, a link): follow it.
  useEffect(() => setQ(view.q), [view.q])
  const sources = (s?.sources ?? []).map((x) => x.source)
  if (view.source && !sources.includes(view.source)) sources.unshift(view.source)
  const types = (s?.types ?? []).filter((t) => t.source === view.source)
  if (view.type && !types.some((t) => t.type === view.type)) types.unshift({ source: view.source, type: view.type, count: 0 })
  return (
    <>
      <div className="relative w-full sm:w-56">
        <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-fg-quaternary" />
        <Input
          aria-label="Search events"
          placeholder="Search text, people, ids…"
          value={q}
          onChange={(e) => {
            const v = e.target.value
            setQ(v)
            if (timer.current) clearTimeout(timer.current)
            timer.current = setTimeout(() => set({ q: v.trim() }), 300)
          }}
          className="h-7 pl-7 text-mini"
        />
      </div>
      <select aria-label="Source" value={view.source} onChange={(e) => set({ source: e.target.value })} className={select}>
        <option value="">Any source</option>
        {sources.map((x) => (
          <option key={x} value={x}>
            {sourceLabel(x)}{' '}
            {s?.sources.find((y) => y.source === x) ? `(${formatNumber(s.sources.find((y) => y.source === x)!.count)})` : ''}
          </option>
        ))}
      </select>
      <select
        aria-label="Event type"
        value={view.type}
        disabled={!view.source}
        onChange={(e) => set({ type: e.target.value })}
        className={select}
      >
        <option value="">Any type</option>
        {types.map((t) => (
          <option key={t.type} value={t.type}>
            {typeLabel(t.type)} {t.count ? `(${formatNumber(t.count)})` : ''}
          </option>
        ))}
      </select>
      <select
        aria-label="Handled by employee"
        value={view.employee}
        onChange={(e) => set({ employee: e.target.value })}
        className={select}
      >
        <option value="">Any employee</option>
        {employees.map((e) => (
          <option key={e.id} value={e.id}>
            {e.data.name}
          </option>
        ))}
      </select>
      {view.subject && (
        <Chip label="Every subject" onClear={() => set({ subject: '' })}>
          {view.subject === 'none' ? 'no subject' : `only ${view.subject.replace(/^[^:]+:/, '')}`}
        </Chip>
      )}
      {view.at && s && (
        <Chip label="The whole range" onClear={() => set({ at: '' })}>
          {bucketLabel(view.at, s.interval)}
        </Chip>
      )}
      {isFiltered(view) && (
        <Button
          size="xs"
          variant="ghost"
          onClick={() => {
            setQ('')
            set(CLEARED)
          }}
        >
          Clear filters
        </Button>
      )}
    </>
  )
}

// ─── the list ───────────────────────────────────────────────────────────────

function EventRow({
  e,
  selected,
  onSelect,
  onSubject,
  nested,
}: {
  e: ApiEvent
  selected: boolean
  onSelect(id: string): void
  onSubject?(key: string): void
  nested?: boolean
}) {
  const subject = eventSubject(e)
  const preview = eventPreview(e)
  return (
    // biome-ignore lint/a11y/useSemanticElements: a row holds links and buttons, so it can't be a <button>
    <div
      role="button"
      tabIndex={0}
      data-testid="event-row"
      data-event-id={e.id}
      aria-current={selected || undefined}
      onClick={() => onSelect(e.id)}
      onKeyDown={(k) => {
        if (k.key === 'Enter' || k.key === ' ') {
          k.preventDefault()
          onSelect(e.id)
        }
      }}
      className={cn(
        'group flex h-9 cursor-default items-center gap-2.5 px-3 text-mini outline-none hover:bg-secondary/60 focus-visible:bg-secondary/60',
        nested && 'pl-9',
        selected && 'bg-secondary hover:bg-secondary',
      )}
    >
      <span className="w-12 shrink-0 text-micro tabular-nums text-fg-quaternary" title={formatDateTime(e.data.receivedAt)}>
        {timeAgo(e.data.receivedAt)}
      </span>
      <SourceIcon source={e.data.source} />
      <span className="w-28 shrink-0 truncate text-micro text-fg-tertiary @max-3xl:hidden" title={e.data.type}>
        {typeLabel(e.data.type)}
      </span>
      <WhoCell e={e} className="w-28 shrink-0 @max-2xl:hidden" />
      <span className={cn('min-w-0 flex-1 truncate', preview ? 'text-fg-secondary' : 'text-fg-quaternary')}>
        {preview ?? typeLabel(e.data.type)}
      </span>
      {subject && !nested && (
        // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: keeps the row's click from selecting
        <span className="flex w-40 shrink-0 items-center gap-1 text-micro @max-4xl:hidden" onClick={(x) => x.stopPropagation()}>
          <SubjectLink subject={subject} eventId={e.id} className="min-w-0 truncate" />
          {onSubject && (
            <button
              type="button"
              title={`Only this ${subjectNoun(subject.system)}`}
              aria-label={`Only this ${subjectNoun(subject.system)}`}
              className="hidden shrink-0 text-fg-quaternary hover:text-foreground group-hover:inline"
              onClick={() => onSubject(`${subject.system}:${subject.ref}`)}
            >
              <ChevronRight className="size-3.5" />
            </button>
          )}
        </span>
      )}
      <OutcomeCell e={e} className="w-44 shrink-0 @max-lg:w-auto @max-lg:[&>span:not(:first-child)]:hidden" />
    </div>
  )
}

function Pager({ page, total, onPage, noun }: { page: number; total: number; onPage(p: number): void; noun: string }) {
  const pages = Math.ceil(total / PAGE_SIZE)
  if (pages <= 1) return null
  return (
    <div
      className="flex items-center justify-end gap-1 border-t px-3 py-1.5 text-micro text-fg-tertiary"
      data-testid="event-pager"
    >
      <span className="tabular-nums">
        {formatNumber(page * PAGE_SIZE + 1)}–{formatNumber(Math.min(total, (page + 1) * PAGE_SIZE))} of {formatNumber(total)}{' '}
        {noun}
      </span>
      <Button size="icon-xs" variant="ghost" aria-label="Previous page" disabled={page === 0} onClick={() => onPage(page - 1)}>
        <ChevronLeft />
      </Button>
      <Button size="icon-xs" variant="ghost" aria-label="Next page" disabled={page + 1 >= pages} onClick={() => onPage(page + 1)}>
        <ChevronRight />
      </Button>
    </div>
  )
}

/** A group's events, loaded when it opens (the newest 20, with the list's filters). */
function GroupEvents({
  g,
  view,
  since,
  reloadKey,
  selected,
  onSelect,
  onAll,
}: {
  g: EventGroup
  view: EventView
  since: string
  reloadKey: number
  selected: string
  onSelect(id: string): void
  onAll(): void
}) {
  const key = g.subjectKey ?? 'none'
  const list = useLoad(
    (a) => a.listEvents({ ...listQuery({ ...view, page: 0 }, since), subject: key, limit: 20, offset: 0 }),
    [key, since, reloadKey, view.outcome, view.source, view.type, view.employee, view.q, view.at, view.noise],
  )
  if (!list.data) return <LoadingRows rows={Math.min(3, g.count)} />
  return (
    <div className="border-l-2 border-[var(--accent-tint)] bg-level-1/50" data-testid="group-events">
      {list.data.items.map((e) => (
        <EventRow key={e.id} e={e} nested selected={selected === e.id} onSelect={onSelect} />
      ))}
      {list.data.total > list.data.items.length && (
        <button
          type="button"
          onClick={onAll}
          className="flex h-8 w-full items-center pl-9 text-micro text-fg-tertiary hover:text-foreground"
        >
          All {formatNumber(list.data.total)} events of this {subjectNoun(g.subject?.system)} →
        </button>
      )}
    </div>
  )
}

function GroupRow({ g, open, onToggle, children }: { g: EventGroup; open: boolean; onToggle(): void; children: ReactNode }) {
  const subject = g.latest ? eventSubject(g.latest) : undefined
  const latest = g.latest
  const kinds = typeCounts(g.types)
  return (
    <div data-testid="event-group">
      {/* biome-ignore lint/a11y/useSemanticElements: the row holds a link, so it can't be a <button> */}
      <div
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={onToggle}
        onKeyDown={(k) => {
          if (k.key === 'Enter' || k.key === ' ') {
            k.preventDefault()
            onToggle()
          }
        }}
        className="flex h-10 cursor-default items-center gap-2.5 px-3 text-mini outline-none hover:bg-secondary/60 focus-visible:bg-secondary/60"
      >
        <ChevronDown className={cn('size-3.5 shrink-0 text-fg-quaternary transition-transform', !open && '-rotate-90')} />
        {latest && <SourceIcon source={latest.data.source} />}
        <span className="flex w-52 shrink-0 items-center gap-1.5 @max-3xl:w-36">
          {subject ? (
            // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: keeps the row's click from toggling
            <span className="min-w-0 truncate" onClick={(x) => x.stopPropagation()}>
              <SubjectLink subject={subject} {...(latest ? { eventId: latest.id } : {})} />
            </span>
          ) : (
            <span className="truncate text-fg-tertiary">No subject</span>
          )}
        </span>
        <span className="w-12 shrink-0 rounded-sm bg-level-3 px-1 text-center text-tiny tabular-nums text-fg-secondary">
          {formatNumber(g.count)}
        </span>
        <span className="w-20 shrink-0 @max-xl:hidden" title={kinds}>
          <OutcomeBar outcomes={g.outcomes} total={g.count} />
        </span>
        <span className="min-w-0 flex-1 truncate text-fg-secondary">
          {latest?.data.who && <span className="text-fg-tertiary">{latest.data.who.name}: </span>}
          {latest ? (eventPreview(latest) ?? typeLabel(latest.data.type)) : ''}
        </span>
        <span className="w-36 shrink-0 truncate text-micro text-fg-quaternary @max-4xl:hidden">{kinds}</span>
        <span className="w-14 shrink-0 text-right text-micro text-fg-quaternary">{g.latestAt ? timeAgo(g.latestAt) : ''}</span>
      </div>
      {open && children}
    </div>
  )
}

// ─── the page ───────────────────────────────────────────────────────────────

export function EventsPage() {
  const [view, set] = useView()
  const mobile = useIsMobile()
  const { can } = useAuth()
  const [reloadKey, setReloadKey] = useState(0)
  const [stale, setStale] = useState(false)
  const [open, setOpen] = useState<Set<string>>(new Set())
  // New events reload the first page (at most every 5 seconds); further pages say so instead of moving under you.
  const pageRef = useRef(view.page)
  pageRef.current = view.page
  useLiveReload(
    ['events'],
    () => {
      if (pageRef.current === 0) setReloadKey((k) => k + 1)
      else setStale(true)
    },
    undefined,
    5000,
  )
  const summary = useLoad(
    (a) => a.eventSummary(summaryQuery(view)),
    [view.range, view.source, view.type, view.subject, view.employee, view.q, reloadKey],
  )
  // The range's start as the server counts it (its clock, its first bucket), so the list and the counts agree.
  const since = summary.data?.range === view.range ? summary.data.since : ''
  const q = listQuery(view, since)
  const qKey = JSON.stringify(q)
  const list = useLoad((a) => (view.group || !since ? Promise.resolve(null) : a.listEvents(q)), [qKey, view.group, reloadKey])
  const groups = useLoad((a) => (view.group && since ? a.eventGroups(q) : Promise.resolve(null)), [qKey, view.group, reloadKey])
  const rows = list.data?.items ?? []
  const s = summary.data

  // j / k move through the list, Escape closes the panel.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (e.key === 'Escape' && view.event) set({ event: '' })
      if ((e.key === 'j' || e.key === 'k') && rows.length && !view.group) {
        const i = rows.findIndex((r) => r.id === view.event)
        const next = e.key === 'j' ? Math.min(rows.length - 1, i + 1) : Math.max(0, i < 0 ? 0 : i - 1)
        set({ event: rows[next]!.id })
        document.querySelector(`[data-event-id="${rows[next]!.id}"]`)?.scrollIntoView?.({ block: 'nearest' })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [rows, view.event, view.group, set])

  const select = useCallback((id: string) => set({ event: id }), [set])
  const onSubject = useCallback((key: string) => set({ subject: key, group: false }), [set])
  const hidden = noiseHidden(view)
  const noiseCount = s && hidden ? (view.outcome === 'all' ? s.noise.events : s.noise[view.outcome]) : 0
  const total = view.group ? (groups.data?.events ?? 0) : (list.data?.total ?? 0)
  const loading = view.group ? !groups.data : !list.data
  const error = view.group ? groups.error : list.error
  const empty = view.group ? groups.data?.items.length === 0 : list.data?.items.length === 0

  const emptyState = () => {
    if (s && s.totals.events === 0 && !isFiltered(view))
      return (
        <EmptyState
          className="py-12"
          text={`No events in the last ${RANGES.find((r) => r.key === view.range)!.label}. Events are what Slack, GitLab, Linear, Telegram, chat, schedules and webhooks send in: each is stored, then routed to the sessions following its thread, to a trigger, or to a router.`}
          action={
            can('admin') ? (
              <Button size="sm" variant="secondary" asChild>
                <Link to="/settings/integrations">Set up an integration</Link>
              </Button>
            ) : undefined
          }
        />
      )
    if (hidden && noiseCount > 0 && !view.at)
      return (
        <EmptyState
          className="py-12"
          text="Only noise here: reactions, and messages nobody got (employees’ own replies, people talking among themselves)."
          action={
            <Button size="sm" variant="secondary" onClick={() => set({ noise: true })}>
              Show {pluralize(noiseCount, 'hidden event')}
            </Button>
          }
        />
      )
    return (
      <EmptyState
        className="py-12"
        text={view.outcome === 'pending' ? 'Nothing is waiting: every event has been routed.' : 'No events match these filters.'}
        action={
          isFiltered(view) ? (
            <Button size="sm" variant="secondary" onClick={() => set(CLEARED)}>
              Clear filters
            </Button>
          ) : undefined
        }
      />
    )
  }

  const detail = view.event ? (
    <EventDetail
      key={view.event}
      id={view.event}
      reloadKey={reloadKey}
      onClose={() => set({ event: '' })}
      onSelect={select}
      onThread={onSubject}
    />
  ) : null

  return (
    <Page
      title="Events"
      icon={<Radio />}
      actions={
        <fieldset className="m-0 flex rounded-md border p-0.5" aria-label="Range">
          {RANGES.map((r) => (
            <button
              key={r.key}
              type="button"
              aria-pressed={view.range === r.key}
              title={r.label}
              onClick={() => set({ range: r.key })}
              className={cn(
                'h-6 rounded-sm px-2 text-micro text-fg-tertiary hover:text-foreground',
                view.range === r.key && 'bg-secondary text-foreground',
              )}
            >
              {r.key}
            </button>
          ))}
        </fieldset>
      }
      filters={<FilterBar view={view} set={set} s={s} />}
      className="flex"
    >
      <div className="@container min-w-0 flex-1 overflow-auto">
        <div className="flex flex-col gap-3 px-4 py-3 md:px-6">
          {summary.error && !s ? (
            <ErrorState error={summary.error} retry={summary.reload} />
          ) : !s ? (
            <div className="h-[132px]" aria-busy="true" />
          ) : (
            <>
              <SummaryStrip s={s} view={view} set={set} />
              <div className="rounded-lg border bg-card px-3 py-2">
                <VolumeChart
                  summary={s}
                  selected={view.at}
                  onSelect={(b) => set({ at: b })}
                  onSource={(src) => set({ source: view.source === src ? '' : src })}
                />
              </div>
            </>
          )}

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-micro text-fg-tertiary" data-testid="list-bar">
            <span className="font-medium text-fg-secondary">
              {view.group && groups.data
                ? `${pluralize(groups.data.total, 'subject')} · ${pluralize(groups.data.events, 'event')}`
                : pluralize(total, 'event')}
            </span>
            {view.subject ? (
              <span>noise shown in a single {subjectNoun(view.subject.split(':')[0])}</span>
            ) : hidden ? (
              <button
                type="button"
                onClick={() => set({ noise: true })}
                className="hover:text-foreground"
                data-testid="noise-toggle"
                title="Reactions, and messages nobody got: employees’ own replies, people talking among themselves"
              >
                {noiseCount && !view.at ? `${formatNumber(noiseCount)} noise hidden` : 'Noise hidden'} ·{' '}
                <span className="text-[#828fff]">show</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => set({ noise: false })}
                className="hover:text-foreground"
                data-testid="noise-toggle"
              >
                Noise shown · <span className="text-[#828fff]">hide</span>
              </button>
            )}
            {stale && (
              <button
                type="button"
                className="rounded-md bg-accent-tint px-2 py-0.5 text-[#828fff]"
                onClick={() => {
                  setStale(false)
                  set({ page: 0 })
                  setReloadKey((k) => k + 1)
                }}
              >
                New events · back to the newest
              </button>
            )}
            {view.group && (
              <select
                aria-label="Order of subjects"
                value={view.busy ? 'busy' : 'latest'}
                onChange={(e) => set({ busy: e.target.value === 'busy' })}
                className="ml-auto h-7 rounded-md border border-input bg-transparent px-1.5 text-micro text-fg-secondary dark:bg-input/30"
              >
                <option value="latest">Newest activity</option>
                <option value="busy">Most events</option>
              </select>
            )}
            <fieldset className={cn('m-0 flex rounded-md border p-0.5', !view.group && 'ml-auto')} aria-label="Show">
              {[
                { group: false, label: 'Events' },
                { group: true, label: 'By thread' },
              ].map((o) => (
                <button
                  key={o.label}
                  type="button"
                  aria-pressed={view.group === o.group}
                  onClick={() => set({ group: o.group })}
                  className={cn(
                    'h-6 rounded-sm px-2 text-micro text-fg-tertiary hover:text-foreground',
                    view.group === o.group && 'bg-secondary text-foreground',
                  )}
                >
                  {o.label}
                </button>
              ))}
            </fieldset>
          </div>

          <div className="overflow-hidden rounded-xl border bg-card" data-testid={view.group ? 'event-groups' : 'event-list'}>
            {error && loading ? (
              <ErrorState error={error} retry={view.group ? groups.reload : list.reload} />
            ) : loading ? (
              <LoadingRows rows={8} />
            ) : empty ? (
              emptyState()
            ) : view.group ? (
              <>
                <div className="divide-y divide-border/60">
                  {groups.data!.items.map((g) => {
                    const k = g.subjectKey ?? 'none'
                    return (
                      <GroupRow
                        key={k}
                        g={g}
                        open={open.has(k)}
                        onToggle={() =>
                          setOpen((o) => {
                            const n = new Set(o)
                            if (n.has(k)) n.delete(k)
                            else n.add(k)
                            return n
                          })
                        }
                      >
                        <GroupEvents
                          g={g}
                          view={view}
                          since={since}
                          reloadKey={reloadKey}
                          selected={view.event}
                          onSelect={select}
                          onAll={() => onSubject(k)}
                        />
                      </GroupRow>
                    )
                  })}
                </div>
                <Pager page={view.page} total={groups.data!.total} onPage={(p) => set({ page: p })} noun="subjects" />
              </>
            ) : (
              <>
                <div className="py-0.5">
                  {rows.map((e) => (
                    <EventRow key={e.id} e={e} selected={view.event === e.id} onSelect={select} onSubject={onSubject} />
                  ))}
                </div>
                <Pager page={view.page} total={list.data!.total} onPage={(p) => set({ page: p })} noun="events" />
              </>
            )}
          </div>
          {!view.group && rows.length > 0 && (
            <p className="text-micro text-fg-quaternary max-md:hidden">
              <kbd className="font-mono">j</kbd> / <kbd className="font-mono">k</kbd> move through events ·{' '}
              <kbd className="font-mono">Esc</kbd> closes the panel
            </p>
          )}
        </div>
      </div>
      {detail && !mobile && (
        <aside className="flex w-[420px] shrink-0 flex-col border-l bg-level-1 max-lg:w-[360px]">{detail}</aside>
      )}
      {mobile && (
        <Sheet open={!!detail} onOpenChange={(o) => !o && set({ event: '' })}>
          <SheetContent side="bottom" className="h-[85svh] gap-0 p-0" aria-describedby={undefined} showCloseButton={false}>
            <SheetTitle className="sr-only">Event</SheetTitle>
            {detail}
          </SheetContent>
        </Sheet>
      )}
    </Page>
  )
}
